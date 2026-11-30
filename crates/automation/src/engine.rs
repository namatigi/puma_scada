//! Runs commands for events, schedules and operators; keeps recipe sets;
//! writes reports.

use crate::conditions::{event_fires, schedule_due};
use crate::recipes::{RecipeStore, ValueSet};
use crate::report::{self, Document, Row, Stats};
use chrono::{Datelike, Local, NaiveDate, Timelike};
use moviclone_historian::Historian;
use moviclone_model::{Command, ElementKind, Project, RecipeOp};
use moviclone_tagdb::{now_ms, Quality, TagStore, Value};
use serde::Serialize;
use serde_json::{json, Value as Json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, watch};

/// Report files kept per report name; older ones are removed.
const KEEP_REPORTS: usize = 200;

pub struct Engine {
    project: Arc<Project>,
    store: Arc<TagStore>,
    historian: Option<Arc<Historian>>,
    pub recipes: RecipeStore,
    reports_dir: PathBuf,
}

/// A report written to the data folder.
#[derive(Debug, Clone, Serialize)]
pub struct ReportFile {
    pub file: String,
    pub url: String,
    pub report: String,
    pub created: i64,
}

/// What a recipe apply wrote.
#[derive(Debug, Clone, Serialize)]
pub struct FieldResult {
    pub field: String,
    pub tag: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Engine {
    pub fn open(project: &Project, store: Arc<TagStore>, historian: Option<Arc<Historian>>, data_dir: &Path) -> Arc<Self> {
        Arc::new(Self {
            project: Arc::new(project.clone()),
            store,
            historian,
            recipes: RecipeStore::new(data_dir.join("recipes")),
            reports_dir: data_dir.join("reports"),
        })
    }

    pub fn project(&self) -> &Project {
        &self.project
    }

    pub fn reports_dir(&self) -> &Path {
        &self.reports_dir
    }

    /// Watches events and schedules until `stop`.
    pub async fn run(self: Arc<Self>, mut stop: watch::Receiver<bool>) {
        let events = &self.project.automation.events;
        let schedules = &self.project.automation.schedules;
        if events.is_empty() && schedules.is_empty() {
            let _ = stop.wait_for(|s| *s).await;
            return;
        }
        // Event index by tag, and the last good value each event saw.
        let mut by_tag: HashMap<u32, Vec<usize>> = HashMap::new();
        let mut last: HashMap<usize, Value> = HashMap::new();
        for (i, e) in events.iter().enumerate().filter(|(_, e)| e.enabled) {
            if let Some(id) = self.store.id(&e.tag) {
                by_tag.entry(id).or_default().push(i);
                let s = self.store.get(id);
                if s.quality == Quality::Good {
                    last.insert(i, s.value);
                }
            }
        }
        let mut changes = self.store.subscribe();
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let mut fired_on: HashMap<usize, NaiveDate> = HashMap::new();
        tracing::info!(events = by_tag.values().map(Vec::len).sum::<usize>(), schedules = schedules.len(), "automation started");
        loop {
            tokio::select! {
                _ = stop.wait_for(|s| *s) => break,
                change = changes.recv() => match change {
                    Ok(c) => {
                        let Some(list) = by_tag.get(&c.id) else { continue };
                        if c.sample.quality != Quality::Good { continue }
                        for &i in list {
                            let e = &events[i];
                            let fire = last.get(&i).is_some_and(|prev| event_fires(e.when, e.limit, prev, &c.sample.value));
                            last.insert(i, c.sample.value.clone());
                            if fire {
                                tracing::info!(event = %e.name, tag = %e.tag, value = %c.sample.value, "event");
                                self.clone().spawn_commands(e.commands.clone(), format!("event {}", e.name));
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Missed changes: take the current values without firing.
                        for (&id, list) in &by_tag {
                            let s = self.store.get(id);
                            for &i in list.iter().filter(|_| s.quality == Quality::Good) {
                                last.insert(i, s.value.clone());
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                },
                _ = tick.tick() => {
                    let now = Local::now();
                    let minute = now.hour() * 60 + now.minute();
                    let weekday = now.weekday().num_days_from_monday();
                    for (i, s) in schedules.iter().enumerate() {
                        if schedule_due(s, minute, weekday) && fired_on.get(&i) != Some(&now.date_naive()) {
                            fired_on.insert(i, now.date_naive());
                            tracing::info!(schedule = %s.name, at = %s.at, "schedule");
                            self.clone().spawn_commands(s.commands.clone(), format!("schedule {}", s.name));
                        }
                    }
                }
            }
        }
        tracing::debug!("automation stopped");
    }

    fn spawn_commands(self: Arc<Self>, commands: Vec<Command>, reason: String) {
        tokio::spawn(async move {
            for c in &commands {
                if let Err(e) = self.execute(c, None, &reason).await {
                    tracing::warn!(%reason, "command failed: {e}");
                }
            }
        });
    }

    /// Runs a command on the server (events, schedules, operator buttons).
    /// Screens cannot open here; showing a recipe is the HMI's.
    pub async fn execute(&self, c: &Command, who: Option<&str>, reason: &str) -> Result<Json, String> {
        match c {
            Command::WriteTag { tag, value, mode } => {
                let id = self.store.id(tag).ok_or_else(|| format!("tag {tag:?} does not exist"))?;
                let r = self.store.write_mode(id, Value::Text(value.clone()), *mode).await.map_err(|e| e.to_string());
                moviclone_auth::audit::record(who, "write", tag, Some(format!("{value} ({mode:?}), {reason}").to_lowercase()), "automation", r.is_ok());
                r?;
                tracing::info!(%tag, %value, ?mode, user = who.unwrap_or("-"), %reason, "write by automation");
                Ok(json!({ "ok": true }))
            }
            Command::Report { report, tags, .. } => {
                let f = self.generate_report(report, tags, who, reason)?;
                Ok(json!({ "ok": true, "report": f }))
            }
            Command::Recipe { recipe, op: RecipeOp::Apply, set: Some(set) } => {
                let results = self.apply_recipe(recipe, set, who).await?;
                Ok(json!({ "ok": results.iter().all(|r| r.ok), "results": results }))
            }
            Command::Recipe { recipe, op: RecipeOp::SaveCurrent, set: Some(set) } => {
                self.capture_recipe(recipe, set, who)?;
                Ok(json!({ "ok": true }))
            }
            Command::OpenScreen { .. } | Command::Recipe { .. } => {
                tracing::debug!(%reason, "command has no effect on the server: {c:?}");
                Ok(json!({ "ok": true, "skipped": true }))
            }
        }
    }

    // ---------------------------------------------------------------- recipes

    pub async fn apply_recipe(&self, recipe: &str, set: &str, who: Option<&str>) -> Result<Vec<FieldResult>, String> {
        let r = self.project.automation.recipe(recipe).ok_or_else(|| format!("recipe {recipe:?} does not exist"))?;
        let values = self.recipes.get(recipe, set)?.ok_or_else(|| format!("recipe {recipe:?} has no value set {set:?}"))?;
        let mut out = Vec::new();
        for f in &r.fields {
            let Some(v) = values.values.get(&f.name) else { continue };
            let res = match self.store.id(&f.tag) {
                None => Err(format!("tag {:?} does not exist", f.tag)),
                Some(id) => self.store.write(id, json_value(v)).await.map_err(|e| e.to_string()),
            };
            out.push(FieldResult { field: f.name.clone(), tag: f.tag.clone(), ok: res.is_ok(), error: res.err() });
        }
        let failed = out.iter().filter(|r| !r.ok).count();
        tracing::info!(%recipe, %set, user = who.unwrap_or("-"), written = out.len() - failed, failed, "recipe applied");
        Ok(out)
    }

    /// Stores the current values of the recipe's tags as `set`.
    pub fn capture_recipe(&self, recipe: &str, set: &str, who: Option<&str>) -> Result<ValueSet, String> {
        let r = self.project.automation.recipe(recipe).ok_or_else(|| format!("recipe {recipe:?} does not exist"))?;
        let mut v = ValueSet { saved_by: who.map(str::to_string), saved_at: now_ms(), ..Default::default() };
        for f in &r.fields {
            if let Some(s) = self.store.get_by_name(&f.tag) {
                v.values.insert(f.name.clone(), serde_json::to_value(&s.value).unwrap_or(Json::Null));
            }
        }
        self.recipes.save(recipe, set, v.clone())?;
        tracing::info!(%recipe, %set, user = who.unwrap_or("-"), "recipe set captured from the current values");
        Ok(v)
    }

    // ---------------------------------------------------------------- reports

    /// Writes a report document and returns where it is. `tags` (from the
    /// command) override the layout's; a report only listed by name in
    /// project.toml uses the command's tags.
    pub fn generate_report(&self, name: &str, tags: &[String], who: Option<&str>, reason: &str) -> Result<ReportFile, String> {
        let p = &self.project;
        let layout = p.automation.report(name);
        if layout.is_none() && !p.meta.reports.iter().any(|r| r == name) {
            return Err(format!("report {name:?} does not exist"));
        }
        let tags: Vec<String> = if tags.is_empty() { layout.map(|l| l.tags.clone()).unwrap_or_default() } else { tags.to_vec() };
        let hours = layout.and_then(|l| l.history_hours).unwrap_or(24);
        let now = now_ms();
        let from = now - i64::from(hours) * 3_600_000;
        let series = self
            .historian
            .as_ref()
            .and_then(|h| h.query(&tags, from, now, 2000).map_err(|e| tracing::debug!("report history: {e:#}")).ok())
            .unwrap_or_default();
        let units = display_units(p);
        let rows = tags
            .iter()
            .map(|t| {
                let def = p.tag(t);
                let sample = self.store.get_by_name(t);
                let value = match &sample {
                    Some(s) => match &s.value {
                        Value::Float(f) => report::number(*f),
                        Value::Text(s) => s.clone(),
                        v => v.to_string(),
                    },
                    None => "—".into(),
                };
                let quality = sample.map(|s| format!("{:?}", s.quality).to_lowercase()).unwrap_or_else(|| "missing".into());
                let stats = series.iter().find(|s| &s.tag == t).and_then(|s| Stats::of(s.points.iter().filter_map(|pt| pt.1)));
                Row {
                    tag: t.clone(),
                    description: def.and_then(|d| d.description.clone()).unwrap_or_default(),
                    value,
                    unit: units.get(t.as_str()).cloned().unwrap_or_default(),
                    quality,
                    stats,
                }
            })
            .collect();
        let local = Local::now();
        let html = report::render(&Document {
            title: layout.and_then(|l| l.title.as_deref()).unwrap_or(name),
            report: name,
            description: layout.and_then(|l| l.description.as_deref()),
            site: p.meta.site.as_deref(),
            project: &p.meta.name,
            generated: &local.format("%Y-%m-%d %H:%M:%S").to_string(),
            by: who,
            reason,
            period: Some(format!("the last {hours} h")),
            rows,
        });
        std::fs::create_dir_all(&self.reports_dir).map_err(|e| format!("cannot create {}: {e}", self.reports_dir.display()))?;
        let stem: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' }).collect();
        let file = format!("{stem}-{}.html", local.format("%Y%m%d-%H%M%S-%3f"));
        std::fs::write(self.reports_dir.join(&file), html).map_err(|e| format!("cannot write the report: {e}"))?;
        prune(&self.reports_dir, &stem);
        tracing::info!(report = %name, %file, user = who.unwrap_or("-"), %reason, "report written");
        Ok(ReportFile { url: format!("/api/reports/files/{file}"), file, report: name.to_string(), created: now })
    }

    /// Report files, newest first.
    pub fn report_files(&self) -> Vec<ReportFile> {
        let mut out: Vec<ReportFile> = std::fs::read_dir(&self.reports_dir)
            .into_iter()
            .flatten()
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let file = e.file_name().to_string_lossy().into_owned();
                let stem = file.strip_suffix(".html")?;
                let report = stem.rsplitn(4, '-').nth(3).unwrap_or(stem).to_string();
                let created = e.metadata().ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64;
                Some(ReportFile { url: format!("/api/reports/files/{file}"), file, report, created })
            })
            .collect();
        out.sort_by(|a, b| b.created.cmp(&a.created));
        out
    }
}

/// A recipe value from JSON (numbers, booleans, text).
fn json_value(v: &Json) -> Value {
    match v {
        Json::Bool(b) => Value::Bool(*b),
        Json::Number(n) => n.as_i64().map(Value::Int).or_else(|| n.as_f64().map(Value::Float)).unwrap_or(Value::Null),
        Json::String(s) => Value::Text(s.clone()),
        _ => Value::Null,
    }
}

/// Unit of the first display bound to each tag.
fn display_units(p: &Project) -> HashMap<&str, String> {
    let mut out = HashMap::new();
    for s in &p.screens {
        for e in &s.elements {
            if let ElementKind::Display { tag: Some(t), unit: Some(u), .. } = &e.kind {
                out.entry(t.as_str()).or_insert_with(|| u.clone());
            }
        }
    }
    out
}

fn prune(dir: &Path, stem: &str) {
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with(&format!("{stem}-")))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    if files.len() <= KEEP_REPORTS {
        return;
    }
    files.sort();
    for (_, p) in &files[..files.len() - KEEP_REPORTS] {
        let _ = std::fs::remove_file(p);
    }
}
