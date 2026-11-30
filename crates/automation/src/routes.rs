//! `/api/recipes…` and `/api/reports…` (docs/PROTOCOL.md). The gateway's
//! sign-in check applies: reading needs a viewer, everything else an operator;
//! the signed-in user (`Actor`) is recorded with saved sets and reports.

use crate::engine::Engine;
use crate::recipes::{check_set_name, ValueSet};
use axum::extract::{Extension, Path, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use moviclone_auth::Actor;
use moviclone_tagdb::now_ms;
use serde::Deserialize;
use serde_json::{json, Value as Json_};
use std::collections::BTreeMap;
use std::sync::Arc;

type St = State<Arc<Engine>>;
type Who = Option<Extension<Actor>>;

pub fn routes(engine: Arc<Engine>) -> Router {
    Router::new()
        .route("/api/recipes", get(list_recipes))
        .route("/api/recipes/:recipe/sets/:set", put(save_set).delete(delete_set))
        .route("/api/recipes/:recipe/sets/:set/apply", post(apply_set))
        .route("/api/recipes/:recipe/capture/:set", post(capture_set))
        .route("/api/reports", get(list_reports))
        .route("/api/reports/:report/generate", post(generate))
        .route("/api/reports/files/:file", get(report_file))
        .with_state(engine)
}

fn who(w: Who) -> Option<String> {
    w.map(|Extension(a)| a.0)
}

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "ok": false, "error": msg.into() }))).into_response()
}

async fn list_recipes(State(e): St) -> Response {
    let mut out = Vec::new();
    for r in &e.project().automation.recipes {
        let fields: Vec<_> = r
            .fields
            .iter()
            .map(|f| {
                let def = e.project().tag(&f.tag);
                json!({ "name": f.name, "tag": f.tag, "unit": f.unit, "type": def.map(|d| d.data_type), "writable": def.is_some_and(|d| d.access.writes()) })
            })
            .collect();
        let sets = match e.recipes.sets(&r.name) {
            Ok(s) => s,
            Err(msg) => return err(StatusCode::INTERNAL_SERVER_ERROR, msg),
        };
        out.push(json!({ "name": r.name, "description": r.description, "fields": fields, "sets": sets }));
    }
    Json(json!({ "ok": true, "recipes": out })).into_response()
}

#[derive(Deserialize)]
struct SetBody {
    values: BTreeMap<String, Json_>,
}

async fn save_set(State(e): St, w: Who, Path((recipe, set)): Path<(String, String)>, Json(body): Json<SetBody>) -> Response {
    let Some(r) = e.project().automation.recipe(&recipe) else { return err(StatusCode::NOT_FOUND, format!("recipe {recipe:?} does not exist")) };
    if let Some(bad) = body.values.keys().find(|k| !r.fields.iter().any(|f| &f.name == *k)) {
        return err(StatusCode::BAD_REQUEST, format!("recipe {recipe:?} has no field {bad:?}"));
    }
    if let Err(m) = check_set_name(&set) {
        return err(StatusCode::BAD_REQUEST, m);
    }
    let user = who(w);
    match e.recipes.save(&recipe, &set, ValueSet { values: body.values, saved_by: user.clone(), saved_at: now_ms() }) {
        Ok(()) => {
            tracing::info!(%recipe, %set, user = user.as_deref().unwrap_or("-"), "recipe set saved");
            moviclone_auth::audit::record(user.as_deref(), "recipe-save", &format!("{recipe}/{set}"), None, "hmi", true);
            Json(json!({ "ok": true })).into_response()
        }
        Err(m) => err(StatusCode::INTERNAL_SERVER_ERROR, m),
    }
}

async fn delete_set(State(e): St, w: Who, Path((recipe, set)): Path<(String, String)>) -> Response {
    let user = who(w);
    match e.recipes.delete(&recipe, &set) {
        Ok(true) => {
            tracing::info!(%recipe, %set, user = user.as_deref().unwrap_or("-"), "recipe set deleted");
            moviclone_auth::audit::record(user.as_deref(), "recipe-delete", &format!("{recipe}/{set}"), None, "hmi", true);
            Json(json!({ "ok": true })).into_response()
        }
        Ok(false) => err(StatusCode::NOT_FOUND, format!("recipe {recipe:?} has no value set {set:?}")),
        Err(m) => err(StatusCode::INTERNAL_SERVER_ERROR, m),
    }
}

async fn apply_set(State(e): St, w: Who, Path((recipe, set)): Path<(String, String)>) -> Response {
    let user = who(w);
    match e.apply_recipe(&recipe, &set, user.as_deref()).await {
        Ok(results) => {
            let bad = results.iter().filter(|r| !r.ok).count();
            moviclone_auth::audit::record(user.as_deref(), "recipe-apply", &format!("{recipe}/{set}"), (bad > 0).then(|| format!("{bad} value(s) not written")), "hmi", bad == 0);
            Json(json!({ "ok": bad == 0, "results": results })).into_response()
        }
        Err(m) => err(StatusCode::NOT_FOUND, m),
    }
}

async fn capture_set(State(e): St, w: Who, Path((recipe, set)): Path<(String, String)>) -> Response {
    let user = who(w);
    match e.capture_recipe(&recipe, &set, user.as_deref()) {
        Ok(v) => {
            moviclone_auth::audit::record(user.as_deref(), "recipe-capture", &format!("{recipe}/{set}"), None, "hmi", true);
            Json(json!({ "ok": true, "set": v })).into_response()
        }
        Err(m) => err(StatusCode::BAD_REQUEST, m),
    }
}

async fn list_reports(State(e): St) -> Response {
    let p = e.project();
    let mut names: Vec<Json_> = p.automation.reports.iter().map(|r| json!({ "name": r.name, "title": r.title, "tags": r.tags, "history_hours": r.history_hours })).collect();
    for n in p.meta.reports.iter().filter(|n| p.automation.report(n).is_none()) {
        names.push(json!({ "name": n }));
    }
    Json(json!({ "ok": true, "reports": names, "files": e.report_files() })).into_response()
}

#[derive(Deserialize, Default)]
struct GenerateBody {
    #[serde(default)]
    tags: Vec<String>,
}

async fn generate(State(e): St, w: Who, Path(report): Path<String>, body: Option<Json<GenerateBody>>) -> Response {
    let tags = body.map(|Json(b)| b.tags).unwrap_or_default();
    let user = who(w);
    let (who_, name) = (user.clone(), report.clone());
    let r = tokio::task::spawn_blocking(move || e.generate_report(&report, &tags, user.as_deref(), "requested from the HMI")).await;
    moviclone_auth::audit::record(who_.as_deref(), "report", &name, None, "hmi", matches!(r, Ok(Ok(_))));
    match r {
        Ok(Ok(f)) => Json(json!({ "ok": true, "report": f })).into_response(),
        Ok(Err(m)) => err(StatusCode::BAD_REQUEST, m),
        Err(m) => err(StatusCode::INTERNAL_SERVER_ERROR, m.to_string()),
    }
}

async fn report_file(State(e): St, Path(file): Path<String>) -> Response {
    // Only plain file names from this folder.
    if file.contains(['/', '\\']) || file.starts_with('.') || !file.ends_with(".html") {
        return err(StatusCode::BAD_REQUEST, "not a report file name");
    }
    match tokio::fs::read(e.reports_dir().join(&file)).await {
        Ok(bytes) => ([(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")], bytes).into_response(),
        Err(_) => err(StatusCode::NOT_FOUND, format!("report file {file:?} does not exist")),
    }
}
