//! Studio (editor) backend. Protocol: `docs/PROTOCOL.md`.
//!
//! ```ignore
//! let (reload_tx, reload_rx) = tokio::sync::watch::channel(0u64);
//! let app = axum::Router::new().merge(moviclone_studio::routes(project_dir, reload_tx));
//! // reload_rx changes after every successful save -> runtime reloads, clients get {"type":"reload"}
//! ```
//!
//! | Route | Writes |
//! |---|---|
//! | `GET /api/studio/project` | – returns `{"project":Project|null,"diagnostics":[…]}` |
//! | `PUT /api/studio/screens/{name}` body Screen | `screens/<name>.toml` |
//! | `DELETE /api/studio/screens/{name}` | removes the file it was loaded from |
//! | `PUT /api/studio/tags` body `[Tag…]` | `tags.toml` |
//! | `PUT /api/studio/alarms` body `[Alarm…]` | `alarms.toml` (removed when empty) |
//! | `PUT /api/studio/automation` body Automation | `automation.toml` (removed when empty) |
//! | `PUT /api/studio/texts` body Texts | `texts.toml` (removed when empty) |
//! | `PUT /api/studio/meta` body ProjectMeta | `project.toml` |
//! | `PUT /api/studio/drivers/{name}` body Driver | the existing `drivers/<name>.toml` it was loaded from |
//!
//! Every route needs a signed-in user (`moviclone_auth`; sign-in and user
//! management are its `/api/auth/…` routes): any role may read the project,
//! engineers and administrators may save.
//!
//! Every body is deserialized into the model types before anything is written,
//! so a save can never produce a file the runtime refuses to load. Saves answer
//! `{"ok":true,"file":"…","diagnostics":[…]}` with the whole project re-validated;
//! refusals answer 4xx with `{"ok":false,"error":"…"}`. A project with errors is
//! still saved (engineers save work in progress); the diagnostics say what is wrong.
//! Screen names that differ only in letter case are refused with 409, because
//! they would share one file on Windows (see `screen_files`).
//!
//! `GET` also returns `"versions"` (one per edited file, see `versions`). A save
//! or delete with an `If-Match: "<version>"` header is refused with 409
//! (`{"ok":false,"conflict":true,"version":"<current>","error":…}`) when the file
//! changed since that version, so a studio window holding an old copy cannot
//! overwrite newer work. Successful saves answer the file's new `"version"`.

mod diag;
mod files;
mod names;
mod screen_files;
pub mod versions;

pub use moviclone_auth::{Auth, Role, Signed};
use moviclone_auth::AuthError;

pub use diag::{snapshot, DiagnosticJson, Snapshot, LOAD_ERROR_CODE};
pub use files::write_atomic;
pub use names::check_screen_name;
pub use screen_files::{file_for_delete, file_for_save, Refusal};

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as UrlPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use axum::{Json, Router};
use moviclone_model::{Alarm, Automation, DriverConfig, ProjectMeta, Screen, Tag, Texts};
use serde::de::DeserializeOwned;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

/// Largest accepted request body. Petrogas' biggest screen is ~40 kB as JSON.
pub const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone)]
struct AppState {
    root: Arc<PathBuf>,
    reload: Arc<watch::Sender<u64>>,
    /// One save at a time: each save reads the folder back for diagnostics,
    /// and two interleaved saves would report each other's half-state.
    write_lock: Arc<Mutex<()>>,
    auth: Arc<Auth>,
}

impl moviclone_auth::HasAuth for AppState {
    fn auth(&self) -> &Arc<Auth> {
        &self.auth
    }
}

/// The studio API, rooted at `project_dir`; requests are checked against the
/// sessions of `auth` (mount `moviclone_auth::routes(auth)` for signing in).
/// `reload_tx` is bumped after every successful save so the runtime can reload
/// the project.
pub fn routes(project_dir: PathBuf, auth: Arc<Auth>, reload_tx: watch::Sender<u64>) -> Router {
    let state = AppState {
        root: Arc::new(project_dir),
        reload: Arc::new(reload_tx),
        write_lock: Arc::new(Mutex::new(())),
        auth,
    };
    Router::new()
        .route("/api/studio/project", get(get_project))
        .route("/api/studio/screens/:name", put(put_screen).delete(delete_screen))
        .route("/api/studio/tags", put(put_tags))
        .route("/api/studio/alarms", put(put_alarms))
        .route("/api/studio/automation", put(put_automation))
        .route("/api/studio/texts", put(put_texts))
        .route("/api/studio/meta", put(put_meta))
        .route("/api/studio/drivers/:name", put(put_driver))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state)
}

// ---------------------------------------------------------------- errors

#[derive(Debug)]
enum ApiError {
    BadRequest(String),
    NotFound(String),
    Conflict(String),
    /// The file changed since the version the client based its edit on.
    Stale { message: String, current: String },
    Internal(String),
    Auth(AuthError),
}

impl From<AuthError> for ApiError {
    fn from(e: AuthError) -> Self {
        ApiError::Auth(e)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        if let ApiError::Auth(e) = self {
            return e.into_response();
        }
        if let ApiError::Stale { message, current } = self {
            let body = json!({ "ok": false, "conflict": true, "version": current, "error": message });
            return (StatusCode::CONFLICT, Json(body)).into_response();
        }
        let (status, msg) = match self {
            ApiError::BadRequest(m) => (StatusCode::BAD_REQUEST, m),
            ApiError::NotFound(m) => (StatusCode::NOT_FOUND, m),
            ApiError::Conflict(m) => (StatusCode::CONFLICT, m),
            ApiError::Internal(m) => {
                tracing::error!("studio: {m}");
                (StatusCode::INTERNAL_SERVER_ERROR, m)
            }
            ApiError::Stale { .. } | ApiError::Auth(_) => unreachable!("answered above"),
        };
        (status, Json(json!({ "ok": false, "error": msg }))).into_response()
    }
}

fn parse_body<T: DeserializeOwned>(body: &Bytes, what: &str) -> Result<T, ApiError> {
    serde_json::from_slice(body).map_err(|e| ApiError::BadRequest(format!("invalid {what}: {e}")))
}

/// Runs a save on the blocking pool under the write lock, then re-validates
/// the project and bumps the reload counter.
async fn save<T, F>(
    state: AppState,
    who: Signed,
    what: &'static str,
    expected: Option<String>,
    target: T,
    op: F,
) -> Result<Json<serde_json::Value>, ApiError>
where
    T: FnOnce(&Path) -> Result<PathBuf, ApiError> + Send + 'static,
    F: FnOnce(&Path, &Path) -> Result<(), ApiError> + Send + 'static,
{
    who.require(Role::Engineer, "saving")?;
    let root = state.root.clone();
    let lock = state.write_lock.clone();
    let (file, version, snap) = tokio::task::spawn_blocking(move || {
        let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let path = target(&root)?;
        // Checked under the write lock, so no other save can slip in between.
        if let Some(expected) = expected {
            let current = versions::of_file(&path);
            if current != expected {
                return Err(ApiError::Stale {
                    message: format!(
                        "{} changed on disk after you opened it (another studio window, a hand edit or a re-import); nothing was saved",
                        diag::relative(&root, &path)
                    ),
                    current,
                });
            }
        }
        op(&root, &path)?;
        Ok::<_, ApiError>((diag::relative(&root, &path), versions::of_file(&path), snapshot(&root)))
    })
    .await
    .map_err(|e| ApiError::Internal(format!("save task failed: {e}")))??;

    state.reload.send_modify(|n| *n = n.wrapping_add(1));
    let errors = snap.diagnostics.iter().filter(|d| d.severity == "error").count();
    tracing::info!(user = %who.name, file = %file, what, errors, diagnostics = snap.diagnostics.len(), "studio saved");
    moviclone_auth::audit::record(Some(&who.name), "studio-save", &file, (errors > 0).then(|| format!("{errors} error(s)")), "studio", true);
    Ok(Json(json!({ "ok": true, "file": file, "version": version, "diagnostics": snap.diagnostics })))
}

/// The version a save was based on, from `If-Match`; `None` means "do not check".
fn expected_version(headers: &HeaderMap) -> Option<String> {
    headers.get(axum::http::header::IF_MATCH).and_then(|v| v.to_str().ok()).and_then(versions::parse_if_match)
}

// ---------------------------------------------------------------- handlers

async fn get_project(State(state): State<AppState>, _me: Signed) -> Result<Json<serde_json::Value>, ApiError> {
    let root = state.root.clone();
    let snap = tokio::task::spawn_blocking(move || snapshot(&root))
        .await
        .map_err(|e| ApiError::Internal(format!("load task failed: {e}")))?;
    let versions = versions::of_project(&state.root, snap.loaded.as_ref().map(|(_, map)| map));
    let project = snap.loaded.map(|(p, _)| p);
    Ok(Json(json!({ "project": project, "versions": versions, "diagnostics": snap.diagnostics })))
}

impl From<Refusal> for ApiError {
    fn from(r: Refusal) -> Self {
        match r {
            Refusal::Conflict(m) => ApiError::Conflict(m),
            Refusal::NotFound(m) => ApiError::NotFound(m),
        }
    }
}

async fn put_screen(
    State(state): State<AppState>,
    me: Signed,
    UrlPath(name): UrlPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    check_screen_name(&name).map_err(ApiError::BadRequest)?;
    let screen: Screen = parse_body(&body, "screen")?;
    if screen.name != name {
        return Err(ApiError::BadRequest(format!(
            "screen name in the body ({:?}) differs from the URL ({name:?}); rename by saving the new name and deleting the old one",
            screen.name
        )));
    }
    if !(screen.width.is_finite() && screen.height.is_finite() && screen.width > 0.0 && screen.height > 0.0) {
        return Err(ApiError::BadRequest("screen width and height must be positive numbers".into()));
    }
    let target = move |root: &Path| Ok(file_for_save(root, &name)?);
    save(state, me, "screen", expected_version(&headers), target, move |_, path| {
        files::write_screen(path, &screen).map_err(ApiError::Internal)
    })
    .await
}

async fn delete_screen(
    State(state): State<AppState>,
    me: Signed,
    UrlPath(name): UrlPath<String>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    check_screen_name(&name).map_err(ApiError::BadRequest)?;
    let target = {
        let name = name.clone();
        move |root: &Path| Ok(file_for_delete(root, &name)?)
    };
    save(state, me, "screen deleted", expected_version(&headers), target, move |_, path| match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Err(ApiError::NotFound(format!("screen {name:?} does not exist")))
        }
        Err(e) => Err(ApiError::Internal(format!("cannot remove {}: {e}", path.display()))),
    })
    .await
}

async fn put_tags(
    State(state): State<AppState>,
    me: Signed,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let tags: Vec<Tag> = parse_body(&body, "tag list")?;
    save(state, me, "tags", expected_version(&headers), |root| Ok(files::tags_file(root)), move |root, _| {
        files::write_tags(root, tags).map_err(ApiError::Internal)
    })
    .await
}

async fn put_alarms(
    State(state): State<AppState>,
    me: Signed,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let alarms: Vec<Alarm> = parse_body(&body, "alarm list")?;
    save(state, me, "alarms", expected_version(&headers), |root| Ok(files::alarms_file(root)), move |root, _| {
        files::write_alarms(root, alarms).map_err(ApiError::Internal)
    })
    .await
}

async fn put_automation(
    State(state): State<AppState>,
    me: Signed,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let a: Automation = parse_body(&body, "automation (events, recipes, reports, schedules)")?;
    save(state, me, "automation", expected_version(&headers), |root| Ok(files::automation_file(root)), move |root, _| {
        files::write_automation(root, &a).map_err(ApiError::Internal)
    })
    .await
}

async fn put_texts(
    State(state): State<AppState>,
    me: Signed,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let t: Texts = parse_body(&body, "texts")?;
    save(state, me, "texts", expected_version(&headers), |root| Ok(files::texts_file(root)), move |root, _| {
        files::write_texts(root, &t).map_err(ApiError::Internal)
    })
    .await
}

async fn put_meta(
    State(state): State<AppState>,
    me: Signed,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let meta: ProjectMeta = parse_body(&body, "project settings")?;
    if meta.name.trim().is_empty() {
        return Err(ApiError::BadRequest("project name is empty".into()));
    }
    save(state, me, "project settings", expected_version(&headers), |root| Ok(files::project_file(root)), move |root, _| {
        files::write_meta(root, &meta).map_err(ApiError::Internal)
    })
    .await
}

/// The file holding driver `name`: the one the project loader read it from, or
/// `drivers/<name>.toml` when that exists (a project that does not load).
/// Drivers are only edited here, never created: tags and stations refer to them.
fn driver_file(root: &Path, name: &str) -> Result<PathBuf, ApiError> {
    if let Some((_, map)) = snapshot(root).loaded {
        return map
            .drivers
            .get(name)
            .cloned()
            .ok_or_else(|| ApiError::NotFound(format!("driver {name:?} does not exist")));
    }
    let path = files::default_driver_file(root, name);
    if path.is_file() {
        Ok(path)
    } else {
        Err(ApiError::NotFound(format!("driver {name:?} does not exist")))
    }
}

/// Refuses settings no driver can run with; everything else (station names,
/// unit ids, tags pointing at removed stations) is reported by the diagnostics.
fn check_driver(config: &DriverConfig) -> Result<(), ApiError> {
    let DriverConfig::ModbusTcp(m) = config;
    if !moviclone_model::valid_host(&m.host) {
        return Err(ApiError::BadRequest(format!(
            "host {:?} is not an IP address or host name (e.g. 192.168.1.20, without http:// or a port)",
            m.host
        )));
    }
    if m.port == 0 {
        return Err(ApiError::BadRequest("port must be 1-65535".into()));
    }
    if m.poll_ms == 0 || m.timeout_ms == 0 {
        return Err(ApiError::BadRequest("poll and timeout must be positive numbers of milliseconds".into()));
    }
    if let Some(s) = m.stations.iter().find(|s| s.name.trim().is_empty()) {
        return Err(ApiError::BadRequest(format!("a station (unit id {}) has no name", s.unit_id)));
    }
    Ok(())
}

async fn put_driver(
    State(state): State<AppState>,
    me: Signed,
    UrlPath(name): UrlPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let mut value: serde_json::Value = parse_body(&body, "driver")?;
    let Some(obj) = value.as_object_mut() else {
        return Err(ApiError::BadRequest("invalid driver: expected an object".into()));
    };
    // The project JSON flattens the file name into the driver; the file does not hold it.
    match obj.remove("name") {
        Some(serde_json::Value::String(n)) if n != name => {
            return Err(ApiError::BadRequest(format!(
                "driver name in the body ({n:?}) differs from the URL ({name:?}); drivers cannot be renamed here"
            )))
        }
        Some(serde_json::Value::String(_)) | None => {}
        Some(_) => return Err(ApiError::BadRequest("invalid driver: name must be a string".into())),
    }
    let config: DriverConfig =
        serde_json::from_value(value).map_err(|e| ApiError::BadRequest(format!("invalid driver: {e}")))?;
    check_driver(&config)?;
    let target = move |root: &Path| driver_file(root, &name);
    save(state, me, "driver", expected_version(&headers), target, move |_, path| {
        files::write_driver(path, &config).map_err(ApiError::Internal)
    })
    .await
}
