//! Audit trail: who did what, when. One JSON line per action in
//! `<data>/audit/<yyyy-mm>.jsonl` (append-only; a new file each month).
//!
//! Recorded: tag writes (HMI, OPC UA, events and schedules), alarm
//! acknowledgements and shelving, recipe sets saved, applied, captured and
//! deleted, reports generated, studio saves, sign-ins (and refused ones),
//! sign-outs, password changes and user management.
//!
//! The runtime calls [`install`] once; every crate then calls [`record`]. Without
//! `install` (unit tests, tools) recording does nothing.
//!
//! `GET /api/audit?from=MS&to=MS&user=…&action=…&limit=500` (engineers and
//! administrators) answers the newest entries first.

use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    /// Milliseconds since the Unix epoch.
    pub ts: i64,
    /// Signed-in user; `None` for the runtime itself (events, schedules) or
    /// anonymous clients.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    /// e.g. `write`, `alarm-ack`, `recipe-apply`, `sign-in`.
    pub action: String,
    /// What it was done to: a tag, alarm, recipe set, file, user.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Where it came from: `hmi`, `opcua`, `studio`, `event`, `schedule`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source: String,
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    pub ok: bool,
}

fn yes() -> bool {
    true
}
fn is_true(b: &bool) -> bool {
    *b
}

pub struct AuditLog {
    dir: PathBuf,
    lock: Mutex<()>,
}

static LOG: OnceLock<AuditLog> = OnceLock::new();

/// Starts recording into `dir` (created when missing). Later calls are ignored.
pub fn install(dir: PathBuf) -> std::io::Result<()> {
    fs::create_dir_all(&dir)?;
    let _ = LOG.set(AuditLog { dir, lock: Mutex::new(()) });
    Ok(())
}

pub fn installed() -> Option<&'static AuditLog> {
    LOG.get()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Records one action (does nothing before [`install`]).
pub fn record(user: Option<&str>, action: &str, target: &str, detail: Option<String>, source: &str, ok: bool) {
    if let Some(log) = LOG.get() {
        log.append(&Entry {
            ts: now_ms(),
            user: user.map(str::to_string),
            action: action.into(),
            target: target.into(),
            detail,
            source: source.into(),
            ok,
        });
    }
}

/// The month file an entry at `ts` goes to: `yyyy-mm.jsonl` (UTC).
fn month_file(ts: i64) -> String {
    let days = ts.div_euclid(86_400_000);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}.jsonl")
}

impl AuditLog {
    pub fn open(dir: &Path) -> std::io::Result<Self> {
        fs::create_dir_all(dir)?;
        Ok(Self { dir: dir.to_path_buf(), lock: Mutex::new(()) })
    }

    pub fn append(&self, e: &Entry) {
        let _g = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let path = self.dir.join(month_file(e.ts));
        let line = match serde_json::to_string(e) {
            Ok(l) => l,
            Err(err) => return tracing::warn!("audit entry not written: {err}"),
        };
        let res = OpenOptions::new().create(true).append(true).open(&path).and_then(|mut f| writeln!(f, "{line}"));
        if let Err(err) = res {
            tracing::warn!(file = %path.display(), "audit entry not written: {err}");
        }
    }

    /// Entries in `[from, to]`, newest first, at most `limit`, optionally only
    /// one user's or one action's (a prefix: `alarm` matches `alarm-ack`).
    pub fn read(&self, from: i64, to: i64, user: Option<&str>, action: Option<&str>, limit: usize) -> Vec<Entry> {
        let _g = self.lock.lock().unwrap_or_else(|p| p.into_inner());
        let mut files: Vec<PathBuf> = fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
            .filter(|p| {
                let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                name >= month_file(from).as_str() && name <= month_file(to).as_str()
            })
            .collect();
        files.sort();
        let mut out = Vec::new();
        for f in files.iter().rev() {
            let Ok(file) = fs::File::open(f) else { continue };
            let mut month: Vec<Entry> = BufReader::new(file)
                .lines()
                .map_while(Result::ok)
                .filter_map(|l| serde_json::from_str::<Entry>(&l).ok())
                .filter(|e| e.ts >= from && e.ts <= to)
                .filter(|e| user.map_or(true, |u| e.user.as_deref().is_some_and(|x| x.eq_ignore_ascii_case(u))))
                .filter(|e| action.map_or(true, |a| e.action.starts_with(a)))
                .collect();
            month.reverse();
            out.extend(month);
            if out.len() >= limit {
                break;
            }
        }
        out.truncate(limit);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn month_files_and_reading_back() {
        assert_eq!(month_file(0), "1970-01.jsonl");
        assert_eq!(month_file(1_795_996_800_000), "2026-11.jsonl");
        assert_eq!(month_file(1_796_083_199_000), "2026-11.jsonl", "30 Nov 23:59:59 UTC");
        let dir = std::env::temp_dir().join(format!("mc-audit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let log = AuditLog::open(&dir).unwrap();
        let e = |ts, user: &str, action: &str| Entry { ts, user: Some(user.into()), action: action.into(), target: "T".into(), detail: None, source: "hmi".into(), ok: true };
        log.append(&e(1_000, "kim", "write"));
        log.append(&e(2_000, "lee", "alarm-ack"));
        log.append(&e(3_000_000_000_000, "kim", "alarm-shelve"));
        let all = log.read(0, i64::MAX, None, None, 10);
        assert_eq!(all.iter().map(|x| x.ts).collect::<Vec<_>>(), [3_000_000_000_000, 2_000, 1_000], "newest first");
        assert_eq!(log.read(0, i64::MAX, Some("KIM"), None, 10).len(), 2);
        assert_eq!(log.read(0, i64::MAX, None, Some("alarm"), 10).len(), 2);
        assert_eq!(log.read(0, 1_500, None, None, 10).len(), 1);
        assert_eq!(log.read(0, i64::MAX, None, None, 1).len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
