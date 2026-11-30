//! Cross-file validation and Modbus poll planning.
//!
//! [`check`] resolves every reference in a loaded project (tags, stations,
//! drivers, databases, historians, screens, reports) and reports what does not
//! resolve, with the file it was found in. A project with errors must not be
//! deployed; warnings and notes are advisory.

use moviclone_model::{
    Access, Address, Command, DataType, DriverConfig, ElementKind, ModbusArea, Project, SourceMap,
};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::path::{Path, PathBuf};

mod plan;
pub use plan::{plan_polls, PollJob};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Severity {
    Error,
    Warning,
    Note,
}

impl fmt::Display for Severity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Severity::Error => "error",
            Severity::Warning => "warning",
            Severity::Note => "note",
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Diagnostic {
    pub severity: Severity,
    /// Stable identifier, e.g. `E011`.
    pub code: &'static str,
    pub file: PathBuf,
    /// Path to the item inside the file, e.g. `tag "FM_01_Temp"`.
    pub item: String,
    pub message: String,
}

impl fmt::Display for Diagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}[{}] {}: {}: {}",
            self.severity,
            self.code,
            self.file.display(),
            self.item,
            self.message
        )
    }
}

struct Ctx<'a> {
    p: &'a Project,
    src: &'a SourceMap,
    out: Vec<Diagnostic>,
}

impl Ctx<'_> {
    fn push(&mut self, severity: Severity, code: &'static str, file: PathBuf, item: String, message: String) {
        self.out.push(Diagnostic { severity, code, file, item, message });
    }
}

/// Validates a project. Diagnostics come back sorted: errors first, then by file.
pub fn check(p: &Project, src: &SourceMap) -> Vec<Diagnostic> {
    let mut cx = Ctx { p, src, out: Vec::new() };
    check_tags(&mut cx);
    check_drivers(&mut cx);
    check_data(&mut cx);
    check_screens(&mut cx);
    check_alarms(&mut cx);
    check_automation(&mut cx);
    check_opcua(&mut cx);
    check_email(&mut cx);
    check_texts(&mut cx);
    check_usage(&mut cx);
    let mut out = cx.out;
    out.sort_by(|a, b| (a.severity, &a.file, &a.item).cmp(&(b.severity, &b.file, &b.item)));
    out
}

fn check_range(cx: &mut Ctx, file: &std::path::Path, item: &str, min: f64, max: f64) {
    if min.partial_cmp(&max) != Some(std::cmp::Ordering::Less) {
        cx.push(Severity::Error, "E107", file.to_path_buf(), item.to_string(), format!("min ({min}) must be below max ({max})"));
    }
}

/// The tag of a gauge, bar, slider, switch or list: it exists, and objects
/// that write it (`writes`) have a writable tag of a fitting type.
fn check_object_tag(cx: &mut Ctx, file: &std::path::Path, item: &str, e: &moviclone_model::Element, writes: bool) {
    let Some(tag) = e.tag() else {
        cx.push(Severity::Warning, "W106", file.to_path_buf(), item.to_string(), "no tag is bound".into());
        return;
    };
    let Some(t) = cx.p.tag(tag) else {
        cx.push(Severity::Error, "E034", file.to_path_buf(), item.to_string(), format!("tag {tag:?} does not exist"));
        return;
    };
    if writes && !t.access.writes() {
        cx.push(Severity::Warning, "W106", file.to_path_buf(), item.to_string(), format!("tag {tag:?} is read-only, so operators cannot change it here"));
    }
    let numeric = !matches!(t.data_type, DataType::Bool | DataType::String);
    let fits = match &e.kind {
        ElementKind::Switch { .. } => t.data_type == DataType::Bool || numeric,
        ElementKind::ComboBox { .. } => true,
        _ => numeric,
    };
    if !fits {
        cx.push(Severity::Error, "E106", file.to_path_buf(), item.to_string(), format!("tag {tag:?} is {:?}, which this object cannot show", t.data_type));
    }
}

/// `[element.animation]` and `[element.style]`.
fn check_animation(cx: &mut Ctx, e: &moviclone_model::Element, file: &std::path::Path, item: &str) {
    use moviclone_model::expr;
    let a = &e.animation;
    for (name, src) in a.expressions() {
        match expr::parse(src) {
            Err(err) => cx.push(Severity::Error, "E100", file.to_path_buf(), item.to_string(), format!("animation {name}: {err}")),
            Ok(x) => {
                for t in expr::tags(&x) {
                    if cx.p.tag(&t).is_none() {
                        cx.push(Severity::Error, "E101", file.to_path_buf(), item.to_string(), format!("animation {name}: tag {t:?} does not exist"));
                    }
                }
            }
        }
    }
    if let Some(c) = &a.colors {
        if c.steps.is_empty() {
            cx.push(Severity::Error, "E102", file.to_path_buf(), item.to_string(), "animation colors: no steps".into());
        } else if c.steps.windows(2).any(|w| w[0].at >= w[1].at) {
            cx.push(Severity::Error, "E102", file.to_path_buf(), item.to_string(), "animation colors: steps must go up (at = …)".into());
        }
    }
    let ranges = [
        ("bar", a.bar.as_ref().map(|b| (b.min, b.max))),
        ("move", a.move_by.as_ref().map(|m| (m.min, m.max))),
        ("scale", a.scale.as_ref().map(|s| (s.min, s.max))),
        ("rotate", a.rotate.as_ref().map(|s| (s.min, s.max))),
        ("opacity", a.opacity.as_ref().map(|s| (s.min, s.max))),
    ];
    for (name, r) in ranges {
        if let Some((min, max)) = r {
            if min.partial_cmp(&max) != Some(std::cmp::Ordering::Less) {
                cx.push(Severity::Error, "E103", file.to_path_buf(), item.to_string(), format!("animation {name}: min ({min}) must be below max ({max})"));
            }
        }
    }
    if let Some(o) = &a.opacity {
        if !(0.0..=1.0).contains(&o.from) || !(0.0..=1.0).contains(&o.to) {
            cx.push(Severity::Error, "E103", file.to_path_buf(), item.to_string(), "animation opacity: from and to are between 0 and 1".into());
        }
    }
    if a.text.is_some() && !matches!(e.kind, ElementKind::Label { .. } | ElementKind::Button { .. }) && !e.kind_has_text() {
        cx.push(Severity::Warning, "W104", file.to_path_buf(), item.to_string(), "animation text: this kind of object shows no text".into());
    }
    if e.style.font_size.is_some_and(|f| f.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater)) || e.style.stroke_width.is_some_and(|w| w < 0.0) {
        cx.push(Severity::Error, "E105", file.to_path_buf(), item.to_string(), "style: font_size must be above 0 and stroke_width not below 0".into());
    }
    if e.style.align.as_deref().is_some_and(|al| !["left", "center", "right"].contains(&al)) {
        cx.push(Severity::Error, "E105", file.to_path_buf(), item.to_string(), "style: align is left, center or right".into());
    }
}

/// `texts.toml`, and `@Id` references from screens and alarm messages.
fn check_texts(cx: &mut Ctx) {
    use moviclone_model::texts::text_ref;
    let t = &cx.p.texts;
    let file = cx.src.texts();
    if let Some(d) = &t.default {
        if !t.languages.contains(d) {
            cx.push(Severity::Error, "E122", file.clone(), "default".into(), format!("default language {d:?} is not in languages"));
        }
    }
    for (id, langs) in &t.entries {
        for l in langs.keys().filter(|l| !t.languages.contains(l)) {
            cx.push(Severity::Warning, "W121", file.clone(), format!("text {id:?}"), format!("language {l:?} is not in languages, so it is never shown"));
        }
    }
    let mut missing: Vec<(PathBuf, String, String)> = Vec::new();
    let mut want = |file: PathBuf, item: String, s: &str| {
        if let Some(id) = text_ref(s) {
            if !t.entries.contains_key(id) {
                missing.push((file, item, id.to_string()));
            }
        }
    };
    for s in &cx.p.screens {
        for e in &s.elements {
            let text = match &e.kind {
                ElementKind::Label { text } | ElementKind::Button { text } => Some(text.as_str()),
                ElementKind::Shape { text, .. } => text.as_deref(),
                _ => None,
            };
            if let Some(text) = text {
                want(cx.src.screen(&s.name), format!("element {:?}", e.id), text);
            }
        }
    }
    for a in &cx.p.alarms {
        want(cx.src.alarms(), format!("alarm {:?}", a.name), &a.message);
    }
    for (file, item, id) in missing {
        cx.push(Severity::Warning, "W120", file, item, format!("text @{id} is not in texts.toml, so the id itself is shown"));
    }
}

/// `[email]` in project.toml.
fn check_email(cx: &mut Ctx) {
    let Some(e) = &cx.p.meta.email else { return };
    let file = cx.src.project();
    if e.server.trim().is_empty() {
        cx.push(Severity::Error, "E093", file.clone(), "email".into(), "server is empty".into());
    }
    if !e.from.contains('@') {
        cx.push(Severity::Error, "E093", file.clone(), "email".into(), format!("from = {:?} is not an email address", e.from));
    }
    for r in &e.rules {
        if r.to.is_empty() || r.to.iter().any(|t| !t.contains('@')) {
            cx.push(Severity::Error, "E094", file.clone(), "email".into(), format!("notify.to = {:?} needs email addresses", r.to));
        }
        if let Some(area) = &r.area {
            if !cx.p.alarms.iter().any(|a| a.area.as_deref() == Some(area.as_str())) {
                cx.push(Severity::Warning, "W095", file.clone(), "email".into(), format!("no alarm is in area {area:?}"));
            }
        }
    }
    if e.rules.is_empty() {
        cx.push(Severity::Note, "N096", file, "email".into(), "[email] has no notify rules, so no email is sent".into());
    }
}

/// `[opcua]` in project.toml.
fn check_opcua(cx: &mut Ctx) {
    let Some(o) = &cx.p.meta.opcua else { return };
    let file = cx.src.project();
    if o.listen.parse::<std::net::SocketAddr>().is_err() {
        cx.push(Severity::Error, "E090", file.clone(), "opcua".into(), format!("listen = {:?} is not an address:port such as 0.0.0.0:4840", o.listen));
    }
    if o.enabled && o.allow_unencrypted && o.anonymous {
        cx.push(Severity::Warning, "W091", file.clone(), "opcua".into(),
            "anyone on the network can read every tag over the unencrypted endpoint (anonymous and allow_unencrypted)".into());
    }
    if o.enabled && o.trust_all_clients {
        cx.push(Severity::Warning, "W092", file, "opcua".into(),
            "every client application is trusted (trust_all_clients); users must still sign in".into());
    }
}

fn is_identifier(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn check_tags(cx: &mut Ctx) {
    let file = cx.src.tags();
    let mut seen = HashSet::new();
    let p = cx.p;
    for t in &p.tags {
        let item = format!("tag {:?}", t.name);
        if !is_identifier(&t.name) {
            cx.push(Severity::Error, "E001", file.clone(), item.clone(),
                "tag names must start with a letter or '_' and contain only letters, digits and '_'".into());
        }
        if let Some(sc) = &t.scale {
            if !sc.is_valid() {
                cx.push(Severity::Error, "E017", file.clone(), item.clone(), "scale: raw_min and raw_max must differ and all four numbers be finite".into());
            } else if t.address.is_none() || matches!(t.data_type, DataType::Bool | DataType::String) {
                cx.push(Severity::Warning, "W019", file.clone(), item.clone(), "scale only applies to number tags read from a device; it is ignored here".into());
            }
        }
        if !seen.insert(t.name.as_str()) {
            cx.push(Severity::Error, "E002", file.clone(), item.clone(), "tag name is defined more than once".into());
        }
        if let Some(h) = &t.historian {
            if !p.data.historians.iter().any(|x| &x.name == h) {
                cx.push(Severity::Error, "E020", file.clone(), item.clone(),
                    format!("historian {h:?} is not defined in data.toml"));
            }
        }
        let Some(Address::Modbus(a)) = &t.address else {
            if t.access != Access::Read {
                cx.push(Severity::Warning, "W003", file.clone(), item.clone(),
                    "tag has no device address, so writes stay in memory".into());
            }
            continue;
        };
        let Some(driver) = p.driver(&a.driver) else {
            cx.push(Severity::Error, "E010", file.clone(), item.clone(),
                format!("driver {:?} does not exist (expected drivers/{}.toml)", a.driver, a.driver));
            continue;
        };
        let DriverConfig::ModbusTcp(m) = &driver.config;
        if !m.stations.iter().any(|s| s.name == a.station) {
            let known: Vec<_> = m.stations.iter().map(|s| s.name.as_str()).collect();
            cx.push(Severity::Error, "E011", file.clone(), item.clone(),
                format!("station {:?} does not exist in driver {:?} (stations: {})", a.station, a.driver, known.join(", ")));
        }
        if a.area.is_bit() != (t.data_type == DataType::Bool) {
            cx.push(Severity::Error, "E012", file.clone(), item.clone(),
                format!("a {:?} tag cannot live in the {} area", t.data_type, a.area));
        }
        if t.access.writes() && !a.area.is_writable() {
            cx.push(Severity::Error, "E013", file.clone(), item.clone(),
                format!("the {} area is read-only, but the tag is {:?}", a.area, t.access));
        }
        if a.register == 0 && m.stations.iter().any(|s| s.name == a.station && s.addressing == moviclone_model::Addressing::OneBased) {
            cx.push(Severity::Error, "E014", file.clone(), item.clone(),
                "register 0 is invalid on a station with one-based addressing".into());
        }
    }
    check_overlaps(cx);
}

/// (driver, station, area) → (start, end, tag name) register spans.
type Spans<'a> = BTreeMap<(&'a str, &'a str, ModbusArea), Vec<(u32, u32, &'a str)>>;

/// Two tags reading the same registers usually means a copy-paste slip.
fn check_overlaps(cx: &mut Ctx) {
    let mut by_area: Spans = BTreeMap::new();
    for t in &cx.p.tags {
        if let Some(Address::Modbus(a)) = &t.address {
            let len = t.data_type.registers().unwrap_or(1) as u32;
            by_area
                .entry((a.driver.as_str(), a.station.as_str(), a.area))
                .or_default()
                .push((a.register as u32, a.register as u32 + len, t.name.as_str()));
        }
    }
    let file = cx.src.tags();
    let mut found = Vec::new();
    for ((_, station, area), mut spans) in by_area {
        spans.sort();
        for w in spans.windows(2) {
            let (s0, e0, n0) = w[0];
            let (s1, _, n1) = w[1];
            if s1 < e0 {
                found.push((n1.to_string(), format!(
                    "{area} {s1} on {station} overlaps {n0:?} ({area} {s0}..{})", e0 - 1)));
            }
        }
    }
    for (name, msg) in found {
        cx.push(Severity::Warning, "W015", file.clone(), format!("tag {name:?}"), msg);
    }
}

fn check_drivers(cx: &mut Ctx) {
    for d in &cx.p.drivers {
        let file = cx.src.driver(&d.name);
        let DriverConfig::ModbusTcp(m) = &d.config;
        if !moviclone_model::valid_host(&m.host) {
            cx.push(Severity::Error, "E025", file.clone(), "host".into(),
                format!("{:?} is not an IP address or host name (e.g. 192.168.1.20, without http:// or a port)", m.host));
        }
        if m.port == 0 {
            cx.push(Severity::Error, "E026", file.clone(), "port".into(), "port 0 cannot be connected to (Modbus TCP uses 502)".into());
        }
        let mut names = HashSet::new();
        let mut ids = HashMap::new();
        for s in &m.stations {
            let item = format!("station {:?}", s.name);
            if !names.insert(s.name.as_str()) {
                cx.push(Severity::Error, "E016", file.clone(), item.clone(), "station name is defined more than once".into());
            }
            if let Some(other) = ids.insert(s.unit_id, s.name.as_str()) {
                cx.push(Severity::Warning, "W017", file.clone(), item,
                    format!("unit id {} is also used by station {other:?} on the same connection", s.unit_id));
            }
        }
        if m.poll_ms < 50 {
            cx.push(Severity::Warning, "W018", file, "poll_ms".into(), format!("{} ms is faster than most devices answer", m.poll_ms));
        }
    }
}

fn check_data(cx: &mut Ctx) {
    let file = cx.src.data();
    let p = cx.p;
    let dbs: HashSet<_> = p.data.databases.iter().map(|d| d.name.as_str()).collect();
    for h in &p.data.historians {
        if !dbs.contains(h.database.as_str()) {
            cx.push(Severity::Error, "E022", file.clone(), format!("historian {:?}", h.name),
                format!("database {:?} is not defined", h.database));
        }
    }
    for l in &p.data.loggers {
        let item = format!("logger {:?}", l.name);
        if !dbs.contains(l.database.as_str()) {
            cx.push(Severity::Error, "E022", file.clone(), item.clone(), format!("database {:?} is not defined", l.database));
        }
        if l.columns.is_empty() {
            cx.push(Severity::Warning, "W023", file.clone(), item.clone(), "logger has no columns".into());
        }
        for c in &l.columns {
            if p.tag(&c.tag).is_none() {
                cx.push(Severity::Error, "E021", file.clone(), format!("{item} column {:?}", c.name),
                    format!("tag {:?} does not exist", c.tag));
            }
        }
    }
    for d in &p.data.databases {
        if d.user.is_some() && d.password.is_none() && !d.integrated_auth {
            cx.push(Severity::Warning, "W024", file.clone(), format!("database {:?}", d.name),
                "a user is set but no password secret".into());
        }
    }
}

fn check_screens(cx: &mut Ctx) {
    let p = cx.p;
    if let Some(main) = &p.meta.main_screen {
        if p.screen(main).is_none() {
            cx.push(Severity::Error, "E030", cx.src.project(), "main_screen".into(), format!("screen {main:?} does not exist"));
        }
    }
    let mut names = HashSet::new();
    for s in &p.screens {
        let file = cx.src.screen(&s.name);
        if !names.insert(s.name.as_str()) {
            cx.push(Severity::Error, "E031", file.clone(), format!("screen {:?}", s.name), "screen name is used twice".into());
        }
        let mut ids = HashSet::new();
        let mut unlinked = 0usize;
        let mut editable_read_only = Vec::new();
        for e in &s.elements {
            let item = format!("element {:?}", e.id);
            if !ids.insert(e.id.as_str()) {
                cx.push(Severity::Error, "E032", file.clone(), item.clone(), "element id is used twice on this screen".into());
            }
            if e.x + e.w < 0.0 || e.y + e.h < 0.0 || e.x > s.width || e.y > s.height {
                cx.push(Severity::Warning, "W033", file.clone(), item.clone(),
                    format!("element lies outside the {}x{} screen", s.width, s.height));
            }
            check_animation(cx, e, &file, &item);
            match &e.kind {
                ElementKind::Display { tag: Some(tag), editable, .. } => match p.tag(tag) {
                    None => cx.push(Severity::Error, "E034", file.clone(), item.clone(), format!("tag {tag:?} does not exist")),
                    Some(t) if *editable && !t.access.writes() => editable_read_only.push(e.id.as_str()),
                    _ => {}
                },
                ElementKind::Pipeline { tag, flow_color, flow_min, .. } => {
                    match tag.as_deref().map(|t| (t, p.tag(t))) {
                        Some((t, None)) => {
                            cx.push(Severity::Error, "E034", file.clone(), item.clone(), format!("tag {t:?} does not exist"));
                        }
                        Some((t, Some(def))) if def.data_type == DataType::String => {
                            cx.push(Severity::Warning, "W038", file.clone(), item.clone(),
                                format!("flow tag {t:?} is text; a pipe animates from a number or a bool"));
                        }
                        None if flow_color.is_some() || flow_min.is_some() => {
                            cx.push(Severity::Warning, "W038", file.clone(), item.clone(),
                                "flow colour or threshold is set but the pipe has no tag, so it never animates".into());
                        }
                        _ => {}
                    }
                    if flow_min.is_some_and(|m| !m.is_finite()) {
                        cx.push(Severity::Error, "E038", file.clone(), item.clone(), "flow threshold is not a number".into());
                    }
                }
                ElementKind::Symbol { symbol, tag } => {
                    if !symbol.as_deref().is_some_and(|s| !s.starts_with("movicon:")) {
                        unlinked += 1;
                    }
                    if let Some(tag) = tag.as_ref().filter(|t| p.tag(t).is_none()) {
                        cx.push(Severity::Error, "E034", file.clone(), item.clone(), format!("tag {tag:?} does not exist"));
                    }
                }
                ElementKind::Trend { tags, historian, .. } => {
                    for tag in tags.iter().filter(|t| p.tag(t).is_none()) {
                        cx.push(Severity::Error, "E034", file.clone(), item.clone(), format!("trend tag {tag:?} does not exist"));
                    }
                    if let Some(h) = historian.as_ref().filter(|h| !p.data.historians.iter().any(|x| &x.name == *h)) {
                        cx.push(Severity::Error, "E037", file.clone(), item.clone(), format!("historian {h:?} is not defined in data.toml"));
                    }
                }
                ElementKind::HistoryTable { source } => {
                    let known = p.data.historians.iter().any(|x| &x.name == source) || p.data.loggers.iter().any(|x| &x.name == source);
                    if !known {
                        cx.push(Severity::Error, "E037", file.clone(), item.clone(), format!("no historian or logger is named {source:?}"));
                    }
                }
                ElementKind::Gauge { min, max, bands, .. } | ElementKind::BarGraph { min, max, bands, .. } => {
                    check_range(cx, &file, &item, *min, *max);
                    if bands.windows(2).any(|w| w[0].at >= w[1].at) {
                        cx.push(Severity::Error, "E107", file.clone(), item.clone(), "bands must go up (at = …)".into());
                    }
                    check_object_tag(cx, &file, &item, e, false);
                }
                ElementKind::Slider { min, max, step, .. } => {
                    check_range(cx, &file, &item, *min, *max);
                    if step.is_some_and(|s| s.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater)) {
                        cx.push(Severity::Error, "E107", file.clone(), item.clone(), "step must be above 0".into());
                    }
                    check_object_tag(cx, &file, &item, e, true);
                }
                ElementKind::Switch { .. } | ElementKind::ComboBox { .. } => {
                    check_object_tag(cx, &file, &item, e, true);
                    if let ElementKind::ComboBox { options, .. } = &e.kind {
                        if options.is_empty() {
                            cx.push(Severity::Warning, "W110", file.clone(), item.clone(), "the list has no entries".into());
                        }
                    }
                }
                ElementKind::Chart { tags, min, max, .. } => {
                    check_range(cx, &file, &item, *min, *max);
                    for tag in tags.iter().filter(|t| p.tag(t).is_none()) {
                        cx.push(Severity::Error, "E034", file.clone(), item.clone(), format!("chart tag {tag:?} does not exist"));
                    }
                    if tags.is_empty() {
                        cx.push(Severity::Warning, "W110", file.clone(), item.clone(), "the chart has no tags".into());
                    }
                }
                ElementKind::EmbeddedScreen { screen } => {
                    if screen == &s.name {
                        cx.push(Severity::Error, "E108", file.clone(), item.clone(), "a screen cannot show itself".into());
                    } else if p.screen(screen).is_none() {
                        cx.push(Severity::Error, "E108", file.clone(), item.clone(), format!("screen {screen:?} does not exist"));
                    } else if p.screen(screen).is_some_and(|x| x.elements.iter().any(|y| matches!(&y.kind, ElementKind::EmbeddedScreen { screen } if screen == &s.name))) {
                        cx.push(Severity::Error, "E108", file.clone(), item.clone(), format!("screen {screen:?} shows this screen in turn"));
                    }
                }
                ElementKind::Image { src, .. } if src.trim().is_empty() => {
                    cx.push(Severity::Error, "E109", file.clone(), item.clone(), "the image has no source".into());
                }
                ElementKind::Shape { shape, points, .. } => {
                    let need = match shape {
                        moviclone_model::ShapeKind::Line => 2,
                        moviclone_model::ShapeKind::Polygon => 3,
                        _ => 0,
                    };
                    if points.len() < need {
                        cx.push(Severity::Error, "E109", file.clone(), item.clone(), format!("a {shape:?} needs at least {need} points").to_lowercase());
                    }
                }
                _ => {}
            }
            for c in &e.on_click {
                check_command(cx, &file, &item, c);
            }
        }
        if !editable_read_only.is_empty() {
            cx.push(Severity::Warning, "W035", file.clone(), format!("screen {:?}", s.name), format!(
                "{} display(s) accept operator input but their tags are read-only, so typed values never reach the device: {}",
                editable_read_only.len(), editable_read_only.join(", ")));
        }
        if unlinked > 0 {
            cx.push(Severity::Note, "N036", file, format!("screen {:?}", s.name),
                format!("{unlinked} symbol(s) still use an imported Movicon symbol name or none; map them to Moviclone symbols"));
        }
    }
}

fn check_alarms(cx: &mut Ctx) {
    use moviclone_model::AlarmCondition as C;
    let p = cx.p;
    let file = cx.src.alarms();
    let mut names = HashSet::new();
    for a in &p.alarms {
        let item = format!("alarm {:?}", a.name);
        if !names.insert(a.name.as_str()) {
            cx.push(Severity::Error, "E060", file.clone(), item.clone(), "alarm name is defined more than once".into());
        }
        let Some(t) = p.tag(&a.tag) else {
            cx.push(Severity::Error, "E061", file.clone(), item, format!("tag {:?} does not exist", a.tag));
            continue;
        };
        let boolean = t.data_type == DataType::Bool;
        let fits = match a.condition {
            C::IsTrue | C::IsFalse => boolean,
            C::Above { .. } | C::Below { .. } | C::Equals { .. } => !boolean && t.data_type != DataType::String,
            C::BadQuality => true,
        };
        if !fits {
            cx.push(Severity::Error, "E062", file.clone(), item.clone(),
                format!("condition {:?} does not apply to a {:?} tag", a.condition, t.data_type));
        }
        if a.deadband < 0.0 || a.delay_s < 0.0 {
            cx.push(Severity::Error, "E063", file.clone(), item, "deadband and delay_s must not be negative".into());
        }
    }
}

fn check_command(cx: &mut Ctx, file: &Path, item: &str, c: &Command) {
    let p = cx.p;
    match c {
        Command::OpenScreen { screen } if p.screen(screen).is_none() => {
            cx.push(Severity::Error, "E040", file.to_path_buf(), item.into(), format!("open-screen target {screen:?} does not exist"));
        }
        Command::WriteTag { tag, .. } => match p.tag(tag) {
            None => cx.push(Severity::Error, "E041", file.to_path_buf(), item.into(), format!("write-tag target {tag:?} does not exist")),
            Some(t) if !t.access.writes() => cx.push(Severity::Warning, "W042", file.to_path_buf(), item.into(),
                format!("write-tag targets {tag:?}, which is read-only, so the device is never written")),
            _ => {}
        },
        Command::Report { report, tags, .. } => {
            if !p.meta.reports.contains(report) && p.automation.report(report).is_none() {
                cx.push(Severity::Error, "E043", file.to_path_buf(), item.into(),
                    format!("report {report:?} is neither a report in automation.toml nor listed in project.toml"));
            }
            for t in tags.iter().filter(|t| p.tag(t).is_none()) {
                cx.push(Severity::Error, "E044", file.to_path_buf(), item.into(), format!("report parameter tag {t:?} does not exist"));
            }
        }
        Command::Recipe { recipe, op, set } => {
            if p.automation.recipe(recipe).is_none() {
                cx.push(Severity::Error, "E045", file.to_path_buf(), item.into(), format!("recipe {recipe:?} does not exist in automation.toml"));
            }
            if *op != moviclone_model::RecipeOp::Show && set.as_deref().map_or(true, |s| s.trim().is_empty()) {
                cx.push(Severity::Error, "E046", file.to_path_buf(), item.into(), format!("recipe command {op:?} needs the value set's name (set)"));
            }
        }
        _ => {}
    }
}

/// `automation.toml`: events, recipes, report layouts, schedules.
fn check_automation(cx: &mut Ctx) {
    let p = cx.p;
    let file = cx.src.automation();
    let a = &p.automation;
    let dup = |names: Vec<&str>| -> Vec<String> {
        let mut seen = HashSet::new();
        names.into_iter().filter(|n| !seen.insert(*n)).map(str::to_string).collect()
    };
    for (what, names) in [
        ("event", a.events.iter().map(|e| e.name.as_str()).collect::<Vec<_>>()),
        ("recipe", a.recipes.iter().map(|r| r.name.as_str()).collect()),
        ("report", a.reports.iter().map(|r| r.name.as_str()).collect()),
        ("schedule", a.schedules.iter().map(|s| s.name.as_str()).collect()),
    ] {
        for n in dup(names) {
            cx.push(Severity::Error, "E070", file.clone(), format!("{what} {n:?}"), format!("{what} name is defined more than once"));
        }
    }
    for e in &a.events {
        let item = format!("event {:?}", e.name);
        match p.tag(&e.tag) {
            None => cx.push(Severity::Error, "E071", file.clone(), item.clone(), format!("tag {:?} does not exist", e.tag)),
            Some(t) => {
                use moviclone_model::EventWhen as W;
                let boolean = t.data_type == DataType::Bool;
                let fits = match e.when {
                    W::Changes => true,
                    W::BecomesTrue | W::BecomesFalse => boolean,
                    W::RisesAbove | W::FallsBelow | W::Equals => !boolean && t.data_type != DataType::String,
                };
                if !fits {
                    cx.push(Severity::Error, "E072", file.clone(), item.clone(), format!("when = {:?} does not apply to a {:?} tag", e.when, t.data_type));
                }
            }
        }
        if e.when.needs_limit() && !e.limit.is_some_and(f64::is_finite) {
            cx.push(Severity::Error, "E073", file.clone(), item.clone(), format!("when = {:?} needs a limit", e.when));
        }
        if e.commands.is_empty() {
            cx.push(Severity::Warning, "W074", file.clone(), item.clone(), "the event has no commands".into());
        }
        for c in &e.commands {
            check_server_command(cx, &file, &item, c);
        }
    }
    for r in &a.recipes {
        let item = format!("recipe {:?}", r.name);
        if r.fields.is_empty() {
            cx.push(Severity::Warning, "W075", file.clone(), item.clone(), "the recipe has no fields".into());
        }
        for f in &r.fields {
            match p.tag(&f.tag) {
                None => cx.push(Severity::Error, "E076", file.clone(), item.clone(), format!("field {:?}: tag {:?} does not exist", f.name, f.tag)),
                Some(t) if !t.access.writes() => cx.push(Severity::Warning, "W077", file.clone(), item.clone(),
                    format!("field {:?}: tag {:?} is read-only, so applying the recipe cannot write it", f.name, f.tag)),
                _ => {}
            }
        }
    }
    for r in &a.reports {
        let item = format!("report {:?}", r.name);
        for t in r.tags.iter().filter(|t| p.tag(t).is_none()) {
            cx.push(Severity::Error, "E078", file.clone(), item.clone(), format!("tag {t:?} does not exist"));
        }
    }
    for s in &a.schedules {
        let item = format!("schedule {:?}", s.name);
        if s.minute_of_day().is_none() {
            cx.push(Severity::Error, "E079", file.clone(), item.clone(), format!("at = {:?} is not a time of day as HH:MM", s.at));
        }
        if s.commands.is_empty() {
            cx.push(Severity::Warning, "W074", file.clone(), item.clone(), "the schedule has no commands".into());
        }
        for c in &s.commands {
            check_server_command(cx, &file, &item, c);
        }
    }
}

/// Commands the runtime runs by itself (events, schedules): screens cannot
/// open, a recipe cannot be shown.
fn check_server_command(cx: &mut Ctx, file: &Path, item: &str, c: &Command) {
    match c {
        Command::OpenScreen { .. } | Command::Recipe { op: moviclone_model::RecipeOp::Show, .. } => {
            cx.push(Severity::Warning, "W080", file.to_path_buf(), item.into(),
                "opening a screen or showing a recipe does nothing when the runtime runs the command by itself".into());
        }
        _ => {}
    }
    check_command(cx, file, item, c);
}

fn check_usage(cx: &mut Ctx) {
    let p = cx.p;
    let mut used: HashSet<&str> = HashSet::new();
    for s in &p.screens {
        for e in &s.elements {
            match &e.kind {
                ElementKind::Display { tag: Some(t), .. }
                | ElementKind::Pipeline { tag: Some(t), .. }
                | ElementKind::Symbol { tag: Some(t), .. } => {
                    used.insert(t);
                }
                ElementKind::Trend { tags, .. } | ElementKind::Chart { tags, .. } => used.extend(tags.iter().map(String::as_str)),
                _ => {
                    if let Some(t) = e.tag() {
                        used.insert(t);
                    }
                }
            }
            for c in &e.on_click {
                match c {
                    Command::WriteTag { tag, .. } => {
                        used.insert(tag);
                    }
                    Command::Report { tags, .. } => used.extend(tags.iter().map(String::as_str)),
                    Command::OpenScreen { .. } | Command::Recipe { .. } => {}
                }
            }
        }
    }
    let a = &p.automation;
    used.extend(a.events.iter().map(|e| e.tag.as_str()));
    used.extend(a.recipes.iter().flat_map(|r| r.fields.iter().map(|f| f.tag.as_str())));
    used.extend(a.reports.iter().flat_map(|r| r.tags.iter().map(String::as_str)));
    for l in &p.data.loggers {
        used.extend(l.columns.iter().map(|c| c.tag.as_str()));
    }
    used.extend(p.alarms.iter().map(|a| a.tag.as_str()));
    let animated: HashSet<String> = p.screens.iter().flat_map(|s| s.elements.iter().flat_map(|e| e.animation.tags())).collect();
    let unused: Vec<_> = p
        .tags
        .iter()
        .filter(|t| t.historian.is_none() && !used.contains(t.name.as_str()) && !animated.contains(&t.name))
        .map(|t| t.name.as_str())
        .collect();
    if !unused.is_empty() {
        cx.push(Severity::Note, "N050", cx.src.tags(), "tags".into(), format!(
            "{} tag(s) are not shown, logged or historized anywhere: {}", unused.len(), unused.join(", ")));
    }
    let used_drivers: HashSet<&str> = p.tags.iter().filter_map(|t| t.address.as_ref().map(Address::driver)).collect();
    for d in p.drivers.iter().filter(|d| !used_drivers.contains(d.name.as_str())) {
        cx.push(Severity::Note, "N051", cx.src.driver(&d.name), format!("driver {:?}", d.name), "no tag uses this driver".into());
    }
}

#[cfg(test)]
mod tests;
