//! Alarm notification by email (`[email]` in project.toml).
//!
//! When an alarm activates (and, for rules with `cleared = true`, when it
//! clears) every rule whose `severity` it reaches and whose `area` matches gets
//! a message. Events arriving within a few seconds go out as one message per
//! recipient. The SMTP password is a `secret://name` reference, read from the
//! environment variable `MOVICLONE_SECRET_<NAME>`; it is never logged.

use crate::state::{AlarmEvent, EventKind};
use crate::AlarmEngine;
use lettre::message::Mailbox;
use lettre::transport::smtp::authentication::Credentials;
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
use moviclone_model::{Alarm, EmailRule, EmailSecurity, EmailSettings, Project, SecretRef};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::watch;

/// How long to collect events into one message.
pub const BATCH: Duration = Duration::from_secs(5);

/// Environment variable of a `secret://name`: `MOVICLONE_SECRET_<NAME>`.
pub fn secret_var(secret: &SecretRef) -> String {
    let name: String = secret.name().chars().map(|c| if c == '-' || c == '.' { '_' } else { c.to_ascii_uppercase() }).collect();
    format!("MOVICLONE_SECRET_{name}")
}

/// Who gets this event, per the rules.
pub fn recipients<'a>(rules: &'a [EmailRule], alarm: &Alarm, event: EventKind) -> Vec<&'a str> {
    let mut out: Vec<&str> = rules
        .iter()
        .filter(|r| match event {
            EventKind::Activated => true,
            EventKind::Cleared => r.cleared,
            _ => false,
        })
        .filter(|r| alarm.severity >= r.severity)
        .filter(|r| r.area.as_deref().map_or(true, |a| alarm.area.as_deref() == Some(a)))
        .flat_map(|r| r.to.iter().map(String::as_str))
        .collect();
    out.sort_unstable();
    out.dedup();
    out
}

/// Subject and plain-text body of one message.
pub fn compose(site: &str, items: &[(Alarm, AlarmEvent)]) -> (String, String) {
    let active = items.iter().filter(|(_, e)| e.event == EventKind::Activated).count();
    let subject = match (items.len(), items.first()) {
        (1, Some((a, e))) => format!("[{site}] {} {}: {}", sev(a), if e.event == EventKind::Activated { "alarm" } else { "cleared" }, a.message),
        _ => format!("[{site}] {active} alarm(s), {} cleared", items.len() - active),
    };
    let mut body = format!("{site}\n\n");
    for (a, e) in items {
        body.push_str(&format!(
            "{}  {:<9} {:<8} {}\n    {}{}  value {}\n\n",
            utc_time(e.ts),
            if e.event == EventKind::Activated { "ACTIVE" } else { "CLEARED" },
            sev(a),
            a.name,
            a.message,
            a.area.as_deref().map(|x| format!("  (area {x})")).unwrap_or_default(),
            e.value
        ));
    }
    body.push_str("Sent by the Moviclone runtime. Acknowledge alarms in the HMI.\n");
    (subject, body)
}

fn sev(a: &Alarm) -> String {
    format!("{:?}", a.severity).to_uppercase()
}

/// `YYYY-MM-DD hh:mm:ss UTC` (civil date from days since 1970, H. Hinnant).
fn utc_time(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02} UTC", rem / 3600, rem % 3600 / 60, rem % 60)
}

pub struct Mailer {
    transport: AsyncSmtpTransport<Tokio1Executor>,
    from: Mailbox,
}

impl Mailer {
    pub fn new(s: &EmailSettings) -> anyhow::Result<Self> {
        let builder = match s.security {
            EmailSecurity::Starttls => AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&s.server)?,
            EmailSecurity::Tls => AsyncSmtpTransport::<Tokio1Executor>::relay(&s.server)?,
            EmailSecurity::None => AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&s.server),
        };
        let mut builder = builder.port(s.port).timeout(Some(Duration::from_secs(20)));
        if let Some(user) = &s.username {
            let password = match &s.password {
                Some(sec) => {
                    let var = secret_var(sec);
                    std::env::var(&var).map_err(|_| anyhow::anyhow!("secret://{} is not set: provide it in the environment variable {var}", sec.name()))?
                }
                None => String::new(),
            };
            builder = builder.credentials(Credentials::new(user.clone(), password));
        }
        let from: Mailbox = s.from.parse().map_err(|e| anyhow::anyhow!("[email] from = {:?}: {e}", s.from))?;
        Ok(Self { transport: builder.build(), from })
    }

    pub async fn send(&self, to: &str, subject: &str, body: &str) -> anyhow::Result<()> {
        let to: Mailbox = to.parse().map_err(|e| anyhow::anyhow!("{to:?} is not an email address: {e}"))?;
        let msg = Message::builder().from(self.from.clone()).to(to).subject(subject).body(body.to_string())?;
        self.transport.send(msg).await?;
        Ok(())
    }
}

/// Mails alarm events until `stop`.
pub async fn run(engine: Arc<AlarmEngine>, project: Project, settings: EmailSettings, mut stop: watch::Receiver<bool>) {
    let mailer = match Mailer::new(&settings) {
        Ok(m) => m,
        Err(e) => return tracing::error!("alarm emails are off: {e:#}"),
    };
    let defs: BTreeMap<String, Alarm> = project.alarms.iter().map(|a| (a.name.clone(), a.clone())).collect();
    let site = project.meta.site.clone().unwrap_or_else(|| project.meta.name.clone());
    let mut rx = engine.subscribe();
    tracing::info!(server = %settings.server, rules = settings.rules.len(), "alarm emails on");
    loop {
        let first = tokio::select! {
            _ = stop.wait_for(|s| *s) => return,
            r = rx.recv() => r,
        };
        let mut batch = Vec::new();
        match first {
            Ok(e) => batch.push(e),
            Err(RecvError::Lagged(n)) => tracing::warn!("alarm emails skipped {n} events"),
            Err(RecvError::Closed) => return,
        }
        let deadline = tokio::time::sleep(BATCH);
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                _ = &mut deadline => break,
                r = rx.recv() => match r {
                    Ok(e) => batch.push(e),
                    Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => break,
                },
            }
        }
        // Per recipient, the events their rules ask for.
        let mut per: BTreeMap<String, Vec<(Alarm, AlarmEvent)>> = BTreeMap::new();
        for e in batch {
            let Some(def) = defs.get(&e.name) else { continue };
            for to in recipients(&settings.rules, def, e.event) {
                per.entry(to.to_string()).or_default().push((def.clone(), e.clone()));
            }
        }
        for (to, items) in per {
            let (subject, body) = compose(&site, &items);
            match mailer.send(&to, &subject, &body).await {
                Ok(()) => {
                    tracing::info!(%to, events = items.len(), "alarm email sent");
                    moviclone_auth::audit::record(None, "alarm-email", &to, Some(subject), "alarms", true);
                }
                Err(e) => {
                    tracing::warn!(%to, "alarm email not sent: {e:#}");
                    moviclone_auth::audit::record(None, "alarm-email", &to, Some(format!("{subject}: {e}")), "alarms", false);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use moviclone_model::AlarmSeverity;
    use moviclone_tagdb::Value;

    fn alarm(name: &str, severity: &str, area: Option<&str>) -> Alarm {
        let area = area.map(|a| format!("area = \"{a}\"\n")).unwrap_or_default();
        let text = format!("name = \"{name}\"\ntag = \"T\"\nwhen = \"above\"\nlimit = 1.0\nseverity = \"{severity}\"\nmessage = \"{name} high\"\n{area}");
        toml::from_str(&text).unwrap()
    }

    #[test]
    fn rules_pick_recipients_and_messages_read_well() {
        let rules = vec![
            EmailRule { to: vec!["ops@x.tz".into()], severity: AlarmSeverity::High, area: None, cleared: false },
            EmailRule { to: vec!["manifold@x.tz".into(), "ops@x.tz".into()], severity: AlarmSeverity::Low, area: Some("Manifold".into()), cleared: true },
        ];
        let crit = alarm("A", "critical", Some("Manifold"));
        let low = alarm("B", "low", Some("Tanks"));
        assert_eq!(recipients(&rules, &crit, EventKind::Activated), ["manifold@x.tz", "ops@x.tz"]);
        assert_eq!(recipients(&rules, &crit, EventKind::Cleared), ["manifold@x.tz", "ops@x.tz"]);
        assert!(recipients(&rules, &low, EventKind::Activated).is_empty(), "low and in another area");
        assert!(recipients(&rules, &crit, EventKind::Acked).is_empty());
        let ev = AlarmEvent { ts: 1_796_000_000_000, name: "A".into(), event: EventKind::Activated, value: Value::Float(131.5), user: None, comment: None };
        let (subject, body) = compose("Kurasini", &[(crit.clone(), ev.clone())]);
        assert_eq!(subject, "[Kurasini] CRITICAL alarm: A high");
        assert!(body.contains("ACTIVE") && body.contains("131.5") && body.contains("2026-11-30 00:53:20 UTC"), "{body}");
        let (subject, _) = compose("Kurasini", &[(crit.clone(), ev.clone()), (crit, AlarmEvent { event: EventKind::Cleared, ..ev })]);
        assert_eq!(subject, "[Kurasini] 1 alarm(s), 1 cleared");
        assert_eq!(secret_var(&SecretRef::new("smtp-main").unwrap()), "MOVICLONE_SECRET_SMTP_MAIN");
    }

    #[tokio::test]
    async fn mailer_refuses_a_missing_password_and_a_bad_sender() {
        let mut s = EmailSettings {
            server: "smtp.example.invalid".into(),
            port: 587,
            security: EmailSecurity::Starttls,
            from: "SCADA <scada@example.invalid>".into(),
            username: Some("scada".into()),
            password: Some(SecretRef::new("moviclone-test-unset-secret").unwrap()),
            rules: vec![],
        };
        let e = Mailer::new(&s).err().expect("no password").to_string();
        assert!(e.contains("MOVICLONE_SECRET_MOVICLONE_TEST_UNSET_SECRET"), "{e}");
        s.username = None;
        s.from = "not an address".into();
        assert!(Mailer::new(&s).is_err());
        s.from = "scada@example.invalid".into();
        assert!(Mailer::new(&s).is_ok());
    }
}
