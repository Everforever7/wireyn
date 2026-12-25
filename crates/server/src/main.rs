mod activity;
mod auth;
mod chat;
mod error;
mod llm;
mod reconciler;
mod store;
mod threads;
mod web;

use std::{
    env,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::HeaderMap,
    middleware::{self, Next},
    response::Response,
    routing::{delete, get, patch, post},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::Notify;
use wireyn_protocol::{Command, SyncRequest, SyncResponse, now};

use auth::{
    DEFAULT_MOBILE_SCOPES, Principal, SCOPE_ACTIVITY, SCOPE_CHAT, SCOPE_CLIENTS_MANAGE,
    SCOPE_DEVICES_MANAGE, SCOPE_DEVICES_READ,
};
mod streaming;
use error::{ApiError, ApiResult};
use llm::{LlmBackend, OpenAiBackend};
use streaming::stream_message;

#[derive(Clone)]
pub(crate) struct App {
    pub db: Arc<Mutex<Connection>>,
    pub secret: [u8; 32],
    pub llm: Arc<dyn LlmBackend>,
    pub hub: chat::GenerationHub,
    pub notify: Arc<Notify>,
    pub thread_notify: Arc<Notify>,
}

impl App {
    async fn query<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T, ApiError> + Send + 'static,
    ) -> ApiResult<T> {
        let db = self.db.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = db
                .lock()
                .map_err(|_| ApiError::internal(anyhow::anyhow!("database mutex poisoned")))?;
            f(&mut conn).map(Json)
        })
        .await
        .map_err(ApiError::internal)?
    }

    async fn query_raw<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        let db = self.db.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = db
                .lock()
                .map_err(|_| ApiError::internal(anyhow::anyhow!("database mutex poisoned")))?;
            f(&mut conn)
        })
        .await
        .map_err(ApiError::internal)?
    }
}

fn bearer(h: &HeaderMap) -> Result<String, ApiError> {
    h.get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(String::from)
        .ok_or_else(|| ApiError::unauthorized("missing or invalid bearer token"))
}

async fn authenticate_principal(
    State(app): State<App>,
    mut request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let token = bearer(request.headers())?;
    let hash: [u8; 32] = Sha256::digest(token.as_bytes()).into();
    let principal = if auth::constant_time_hash_eq(&hash, &app.secret) {
        Principal::Owner
    } else {
        app.query_raw(move |db| {
            auth::authenticate_client(db, &token)
                .map_err(ApiError::internal)?
                .ok_or_else(|| ApiError::unauthorized("invalid or revoked token"))
        })
        .await?
    };
    request.extensions_mut().insert(principal);
    Ok(next.run(request).await)
}

// ---------- P1 & device routes ----------

async fn issue(State(app): State<App>, Extension(p): Extension<Principal>) -> ApiResult<Value> {
    p.require(SCOPE_DEVICES_MANAGE)?;
    app.query(|db| Ok(json!({"code": auth::issue(db)?}))).await
}

#[derive(Deserialize)]
struct Pair {
    code: String,
    name: String,
}

async fn pair(State(app): State<App>, Json(p): Json<Pair>) -> ApiResult<Value> {
    if p.name.trim().is_empty() || p.name.len() > 128 {
        return Err(ApiError::bad_request("device name must be 1..=128 bytes"));
    }
    app.query(move |db| {
        let (device_id, token) = auth::pair(db, &p.code, p.name.trim())?;
        Ok(json!({"device_id": device_id, "token": token}))
    })
    .await
}

async fn sync(
    State(app): State<App>,
    h: HeaderMap,
    Json(req): Json<SyncRequest>,
) -> ApiResult<SyncResponse> {
    let token = bearer(&h)?;
    let has_thread_update = req.threads.is_some() || !req.thread_reads.is_empty();
    let reply = app
        .query_raw(move |db| {
            auth::authenticate(db, &token)?
                .map(|id| store::sync(db, &id, req))
                .transpose()
                .map_err(ApiError::from)
        })
        .await?;
    let resp = reply.ok_or_else(|| ApiError::unauthorized("invalid or revoked node token"))?;
    app.notify.notify_one();
    if has_thread_update {
        app.thread_notify.notify_waiters();
    }
    Ok(Json(resp))
}

async fn revoke(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(device): Path<String>,
) -> ApiResult<Value> {
    p.require(SCOPE_DEVICES_MANAGE)?;
    let res = app
        .query(move |db| {
            store::revoke(db, &device)?;
            Ok(json!({"revoked": true}))
        })
        .await?;
    app.notify.notify_one();
    Ok(res)
}

#[derive(Deserialize)]
struct Submit {
    device_id: String,
    workspace: Option<String>,
    request_id: String,
    prompt: String,
}

async fn submit(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Json(s): Json<Submit>,
) -> ApiResult<Value> {
    if !p.is_owner() {
        return Err(ApiError::forbidden("owner token required"));
    }
    let workspace = s
        .workspace
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| ApiError::bad_request("workspace is required for a new Codex task"))?
        .to_owned();
    app.query(move |db| {
        Ok(json!({"task_id": store::submit_with_options(db, &s.request_id, &s.device_id, &s.prompt, Some(&workspace), None)?}))
    })
    .await
}

#[derive(Deserialize)]
struct Control {
    request_id: String,
    command: Command,
}

async fn control(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(task): Path<String>,
    Json(c): Json<Control>,
) -> ApiResult<Value> {
    if !p.is_owner() {
        return Err(ApiError::forbidden("owner token required"));
    }
    app.query(move |db| {
        store::action(db, &task, &c.request_id, &c.command)?;
        Ok(json!({"accepted": true}))
    })
    .await
}

async fn cancel(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(task): Path<String>,
) -> ApiResult<Value> {
    if !p.is_owner() {
        return Err(ApiError::forbidden("owner token required"));
    }
    app.query(move |db| {
        let changed = db.execute(
            "UPDATE tasks SET state='cancelled' WHERE id=? AND state='queued'",
            [task],
        )?;
        if changed != 1 {
            return Err(ApiError::conflict("task is not queued or does not exist"));
        }
        Ok(json!({"cancelled": true}))
    })
    .await
}

fn list(db: &Connection, sql: &str, args: impl rusqlite::Params) -> anyhow::Result<Value> {
    let mut stmt = db.prepare(sql)?;
    let mut rows = stmt.query(args)?;
    let mut values = vec![];
    while let Some(row) = rows.next()? {
        values.push(serde_json::from_str::<Value>(&row.get::<_, String>(0)?)?)
    }
    Ok(Value::Array(values))
}

async fn devices(State(app): State<App>, Extension(p): Extension<Principal>) -> ApiResult<Value> {
    p.require(SCOPE_DEVICES_READ)?;
    app.query(|db| {
        let mut items = list(
            db,
            "SELECT json_object('device_id',id,'name',name,'last_seen',last_seen,
 'revoked',json(iif(revoked,'true','false')),'online',json(iif(revoked=0 AND last_seen>=?,'true','false')),
 'capabilities',json(capabilities)) FROM devices ORDER BY rowid DESC",
            [now() - store::ONLINE],
        )?;
        if let Some(arr) = items.as_array_mut() {
            for dev in arr {
                if let Some(id) = dev["device_id"].as_str().map(str::to_owned) {
                    let ws = threads::load_device_workspaces(db, &id)?;
                    dev["workspaces"] = serde_json::to_value(ws).map_err(ApiError::internal)?;
                }
            }
        }
        Ok(items)
    })
    .await
}

async fn get_device_threads(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
    Query(q): Query<threads::DeviceThreadsQuery>,
) -> ApiResult<threads::DeviceThreadsResponse> {
    p.require(SCOPE_ACTIVITY)?;
    p.require(SCOPE_DEVICES_READ)?;
    let resp = threads::list_with_optional_refresh(&app, id, q, p).await?;
    Ok(Json(resp))
}

async fn get_device_thread_detail(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path((id, thread_id)): Path<(String, String)>,
) -> ApiResult<wireyn_protocol::ExternalThreadDetail> {
    p.require(SCOPE_ACTIVITY)?;
    p.require(SCOPE_DEVICES_READ)?;
    let detail = threads::read_thread_on_demand(&app, id, thread_id, p).await?;
    Ok(Json(detail))
}

async fn post_resume_device_thread(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path((id, thread_id)): Path<(String, String)>,
    Json(body): Json<threads::ResumeThreadRequest>,
) -> ApiResult<activity::ActivityDetail> {
    p.require(SCOPE_ACTIVITY)?;
    p.require(SCOPE_DEVICES_READ)?;
    let detail = app
        .query_raw(move |db| threads::resume_thread(db, &id, &thread_id, body, &p))
        .await?;
    app.notify.notify_one();
    Ok(Json(detail))
}

const TASKS: &str = "SELECT json_object('task_id',t.id,'run_id',run_id,'device_id',device_id,
 'prompt',prompt,'state',CASE WHEN state IN ('running','dispatched') AND (last_seen<?1 OR instance!=instance_id)
 THEN 'unknown' ELSE state END,'cursor',cursor,'created',created,'thread_id',thread_id,'turn_id',turn_id)
 FROM tasks t JOIN devices d ON d.id=t.device_id
 WHERE NOT EXISTS (SELECT 1 FROM removed_activity_tasks r WHERE r.task_id=t.id)";

async fn tasks(State(app): State<App>, Extension(p): Extension<Principal>) -> ApiResult<Value> {
    p.require(SCOPE_ACTIVITY)?;
    app.query(|db| {
        Ok(list(
            db,
            &format!("{TASKS} ORDER BY t.rowid DESC LIMIT 100"),
            [now() - store::ONLINE],
        )?)
    })
    .await
}

#[derive(Deserialize, Default)]
struct Page {
    #[serde(default)]
    after: i64,
}

async fn detail(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(task): Path<String>,
    Query(page): Query<Page>,
) -> ApiResult<Value> {
    p.require(SCOPE_ACTIVITY)?;
    if page.after < 0 {
        return Err(ApiError::bad_request("after must be non-negative"));
    }
    app.query(move |db| snapshot(db, &task, page.after)).await
}

pub(crate) fn snapshot(db: &Connection, task: &str, after: i64) -> Result<Value, ApiError> {
    let mut rows = list(
        db,
        &format!("{TASKS} AND t.id=?2"),
        params![now() - store::ONLINE, task],
    )?;
    let Some(mut result) = rows.as_array_mut().and_then(Vec::pop) else {
        return Err(ApiError::not_found("unknown task"));
    };
    result["events"] = list(
        db,
        "SELECT json_object('seq',seq,'event',json(body)) FROM events JOIN tasks USING(run_id)
         WHERE tasks.id=? AND seq>? ORDER BY seq LIMIT 100",
        params![task, after],
    )?;
    result["pending"] = if result["state"] == "running" {
        list(
            db,
            "SELECT json_object('approval_id',a.id,'expires_at',expires)
             FROM approvals a JOIN tasks t USING(run_id)
             WHERE t.id=? AND a.state='pending' AND expires>? AND t.state='running'",
            params![task, now()],
        )?
    } else {
        json!([])
    };
    Ok(result)
}

// ---------- P2 client pairing routes ----------

#[derive(Deserialize, Default)]
struct IssueClientRequest {
    scopes: Option<Vec<String>>,
}

async fn issue_client(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    body: Option<Json<IssueClientRequest>>,
) -> ApiResult<Value> {
    p.require(SCOPE_CLIENTS_MANAGE)?;
    let scopes = body.and_then(|Json(b)| b.scopes).unwrap_or_else(|| {
        DEFAULT_MOBILE_SCOPES
            .iter()
            .map(|s| (*s).to_owned())
            .collect()
    });
    app.query(move |db| {
        for scope in &scopes {
            p.require_live(db, scope)?;
        }
        let (code, valid, expires_at) =
            auth::issue_client(db, &scopes).map_err(|e| ApiError::bad_request(e.to_string()))?;
        Ok(json!({
            "code": code,
            "scopes": valid,
            "expires_at": expires_at,
        }))
    })
    .await
}

async fn pair_client(State(app): State<App>, Json(p): Json<Pair>) -> ApiResult<Value> {
    if p.name.trim().is_empty() || p.name.len() > 128 {
        return Err(ApiError::bad_request("client name must be 1..=128 bytes"));
    }
    app.query(move |db| {
        let (client, token) = auth::pair_client(db, &p.code, p.name.trim())?;
        Ok(json!({
            "client_id": client.client_id,
            "name": client.name,
            "scopes": client.scopes,
            "token": token,
        }))
    })
    .await
}

async fn current_client(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
) -> ApiResult<Value> {
    app.query(move |db| client_profile(db, p)).await
}

fn client_profile(db: &Connection, p: Principal) -> Result<Value, ApiError> {
    let Principal::Client { id, .. } = p else {
        return Err(ApiError::forbidden(
            "a paired client credential is required",
        ));
    };
    let (name, scopes): (String, String) = db
        .query_row(
            "SELECT name, scopes FROM clients WHERE id = ?1 AND revoked = 0",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::unauthorized("client revoked"))?;
    let scopes: Vec<String> = serde_json::from_str(&scopes).map_err(ApiError::internal)?;
    Ok(json!({ "kind": "client", "client_id": id, "name": name, "scopes": scopes }))
}

async fn list_clients(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
) -> ApiResult<Vec<auth::ClientInfo>> {
    p.require(SCOPE_CLIENTS_MANAGE)?;
    app.query(|db| Ok(auth::list_clients(db)?)).await
}

async fn revoke_client(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
) -> ApiResult<Value> {
    p.require(SCOPE_CLIENTS_MANAGE)?;
    app.query(move |db| {
        let ok = auth::revoke_client(db, &id)?;
        if !ok {
            return Err(ApiError::not_found("active client not found"));
        }
        Ok(json!({"revoked": true}))
    })
    .await
}

// ---------- P2 identity & models ----------

async fn get_identity(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
) -> ApiResult<chat::Identity> {
    p.require(SCOPE_CHAT)?;
    app.query(|db| chat::get_identity(db)).await
}

async fn patch_identity(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Json(req): Json<chat::UpdateIdentity>,
) -> ApiResult<chat::Identity> {
    p.require(SCOPE_CHAT)?;
    app.query(move |db| chat::update_identity(db, req)).await
}

async fn get_models(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
) -> ApiResult<Value> {
    p.require(SCOPE_CHAT)?;
    let db_override = app
        .query_raw(|db| store::get_meta(db, "default_model").map_err(ApiError::from))
        .await?;
    let cfg = app.llm.config();
    Ok(Json(json!({
        "configured": cfg.is_configured(),
        "default_model": cfg.default_model(db_override.as_deref()),
        "models": cfg.models,
    })))
}

#[derive(Deserialize)]
struct SetDefaultModel {
    model: String,
}

async fn patch_default_model(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Json(req): Json<SetDefaultModel>,
) -> ApiResult<Value> {
    p.require(SCOPE_CHAT)?;
    let target = req.model.trim().to_owned();
    let available = app.llm.config().available_ids();
    if !available.iter().any(|id| id == &target) {
        return Err(ApiError::model_unavailable(&target, available));
    }
    let target_c = target.clone();
    app.query_raw(move |db| {
        store::set_meta(db, "default_model", &target_c).map_err(ApiError::from)
    })
    .await?;
    Ok(Json(json!({ "default_model": target })))
}

async fn get_model_config(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
) -> ApiResult<Value> {
    p.require(SCOPE_CLIENTS_MANAGE)?;
    let db_override = app
        .query_raw(move |db| {
            p.require_live(db, SCOPE_CLIENTS_MANAGE)?;
            store::get_meta(db, "default_model").map_err(ApiError::from)
        })
        .await?;
    Ok(Json(app.llm.config().public_config(db_override.as_deref())))
}

#[derive(Deserialize)]
struct UpdateModelConfigBody {
    base_url: Option<String>,
    api_key: Option<String>,
    #[serde(default)]
    clear_api_key: bool,
    #[serde(default)]
    models: Vec<String>,
    default_model: Option<String>,
}

async fn put_model_config(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Json(body): Json<UpdateModelConfigBody>,
) -> ApiResult<Value> {
    p.require(SCOPE_CLIENTS_MANAGE)?;
    let base_url = match body.base_url.as_deref().map(str::trim) {
        Some(raw) if !raw.is_empty() => Some(llm::validate_base_url(raw)?),
        _ => None,
    };
    let default_model = body
        .default_model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let models = llm::normalize_model_ids(body.models, default_model.as_deref());
    let effective_default = default_model.or_else(|| models.first().cloned());

    let current = app.llm.config().to_stored();
    let api_key = if body.clear_api_key {
        None
    } else if let Some(k) = body
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(k.to_owned())
    } else {
        current.api_key
    };

    let stored = llm::StoredLlmConfig {
        base_url,
        api_key,
        models,
        default_model: effective_default.clone(),
    };
    let next_cfg = llm::LlmConfig::from_stored(&stored);
    let stored_json = serde_json::to_string(&stored).map_err(ApiError::internal)?;
    let default_for_db = effective_default.clone();
    let next_available = next_cfg.available_ids();
    let response_cfg = next_cfg.clone();

    app.query_raw(move |db| {
        p.require_live(db, SCOPE_CLIENTS_MANAGE)?;
        store::set_meta(db, llm::LLM_CONFIG_META_KEY, &stored_json).map_err(ApiError::from)?;
        if let Some(ref def) = default_for_db
            && next_available.iter().any(|id| id == def)
        {
            store::set_meta(db, "default_model", def).map_err(ApiError::from)?;
        } else {
            db.execute("DELETE FROM meta WHERE key = 'default_model'", [])
                .map_err(ApiError::internal)?;
        }
        Ok(())
    })
    .await?;

    app.llm.update_config(next_cfg);
    Ok(Json(response_cfg.public_config(effective_default.as_deref())))
}

#[derive(Deserialize)]
struct ProbeModelsBody {
    base_url: String,
    api_key: Option<String>,
    use_saved_key: Option<bool>,
}

async fn probe_models(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Json(body): Json<ProbeModelsBody>,
) -> ApiResult<Value> {
    p.require(SCOPE_CLIENTS_MANAGE)?;
    app.query_raw(move |db| p.require_live(db, SCOPE_CLIENTS_MANAGE))
        .await?;
    let normalized = llm::validate_base_url(&body.base_url)?;
    let api_key = body
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            if body.use_saved_key.unwrap_or(true) {
                app.llm.config().api_key_for_same_origin(&normalized)
            } else {
                None
            }
        });
    let models = app
        .llm
        .probe_models(normalized, api_key)
        .await
        .map_err(|e| ApiError::service_unavailable("llm_probe_failed", format!("{e:#}")))?;
    Ok(Json(json!({ "ok": true, "models": models })))
}

// ---------- P2 sessions & messages ----------

async fn list_sessions(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Query(q): Query<chat::SessionsQuery>,
) -> ApiResult<Vec<chat::Session>> {
    p.require(SCOPE_CHAT)?;
    app.query(move |db| chat::list_sessions(db, &q)).await
}

async fn create_session(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Json(req): Json<chat::CreateSession>,
) -> ApiResult<chat::Session> {
    p.require(SCOPE_CHAT)?;
    app.query(move |db| chat::create_session(db, req)).await
}

async fn patch_session(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
    Json(req): Json<chat::UpdateSession>,
) -> ApiResult<chat::Session> {
    p.require(SCOPE_CHAT)?;
    app.query(move |db| chat::update_session(db, &id, req))
        .await
}

#[derive(Deserialize, Default)]
struct DeleteSessionQuery {
    #[serde(default)]
    abort_active: bool,
}

async fn delete_session(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
    Query(q): Query<DeleteSessionQuery>,
) -> ApiResult<Value> {
    p.require(SCOPE_CHAT)?;
    app.query(move |db| {
        p.require_live(db, SCOPE_CHAT)?;
        if q.abort_active {
            p.require_live(db, SCOPE_ACTIVITY)?;
        }
        chat::delete_session(db, &id, q.abort_active)?;
        Ok(json!({ "deleted": true }))
    })
    .await
}

async fn clear_session(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
) -> ApiResult<chat::Session> {
    p.require(SCOPE_CHAT)?;
    app.query(move |db| chat::clear_session(db, &id)).await
}

#[derive(Deserialize, Default)]
struct MessagesQuery {
    #[serde(default)]
    after_change: i64,
    limit: Option<i64>,
}

async fn list_messages(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
    Query(q): Query<MessagesQuery>,
) -> ApiResult<chat::MessagesPage> {
    p.require(SCOPE_CHAT)?;
    if q.after_change < 0 {
        return Err(ApiError::bad_request("after_change must be non-negative"));
    }
    let limit = q.limit.unwrap_or(100);
    app.query(move |db| chat::list_messages(db, &id, q.after_change, limit))
        .await
}

async fn send_message(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
    Json(req): Json<chat::SendMessageRequest>,
) -> ApiResult<chat::SendMessageResponse> {
    p.require(SCOPE_CHAT)?;
    let llm = app.llm.clone();
    let sid = id.clone();
    let (resp, should_generate, model) = app
        .query_raw(move |db| chat::prepare_send_message(db, &sid, &req, &llm))
        .await?;
    if should_generate {
        chat::spawn_generation(app, p, id, resp.assistant_message.id.clone(), model);
    }
    Ok(Json(resp))
}

async fn abort_message(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path((session_id, message_id)): Path<(String, String)>,
) -> ApiResult<chat::Message> {
    p.require(SCOPE_CHAT)?;
    let hub = app.hub.clone();
    app.query(move |db| chat::abort_message_in_db(db, &hub, &session_id, &message_id))
        .await
}

// ---------- P2 activities ----------

async fn list_activities(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Query(q): Query<activity::ActivitiesQuery>,
) -> ApiResult<activity::ActivitiesPage> {
    p.require(SCOPE_ACTIVITY)?;
    app.query(move |db| Ok(activity::list_activities(db, &q)?))
        .await
}

async fn get_activity(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
) -> ApiResult<activity::ActivityDetail> {
    p.require(SCOPE_ACTIVITY)?;
    app.query(move |db| activity::get_activity(db, &id)).await
}

#[derive(Deserialize)]
struct ActivityActionBody {
    request_id: String,
    action: activity::ActivityAction,
}

async fn post_activity_action(
    State(app): State<App>,
    Extension(p): Extension<Principal>,
    Path(id): Path<String>,
    Json(body): Json<ActivityActionBody>,
) -> ApiResult<activity::ActivityDetail> {
    p.require(SCOPE_ACTIVITY)?;
    let detail = app
        .query_raw(move |db| {
            p.require_live(db, SCOPE_ACTIVITY)?;
            activity::perform_action(db, &id, &body.request_id, &body.action, &p)
        })
        .await?;
    app.notify.notify_one();
    Ok(Json(detail))
}

pub(crate) fn resolve_bind_addr(raw: Option<&str>) -> anyhow::Result<std::net::IpAddr> {
    let value = raw.map(str::trim).filter(|s| !s.is_empty());
    match value {
        None => Ok(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)),
        Some(s) => s
            .parse::<std::net::IpAddr>()
            .map_err(|e| anyhow::anyhow!("invalid WIREYN_BIND '{s}': {e}")),
    }
}

async fn healthz() -> Json<Value> {
    Json(json!({"status": "ok"}))
}

// ---------- Router builder ----------

#[cfg(test)]
pub(crate) fn build_router(app: App) -> Router {
    build_router_with_web(app, None)
}

pub(crate) fn build_router_with_web(app: App, web: Option<web::WebAssets>) -> Router {
    let protected = Router::new()
        // P1 device & task management
        .route("/v1/pairing", post(issue))
        .route("/v1/devices", get(devices))
        .route("/v1/devices/{id}", delete(revoke))
        .route("/v1/devices/{id}/threads", get(get_device_threads))
        .route(
            "/v1/devices/{id}/threads/{thread_id}",
            get(get_device_thread_detail),
        )
        .route(
            "/v1/devices/{id}/threads/{thread_id}/resume",
            post(post_resume_device_thread),
        )
        .route("/v1/tasks", get(tasks).post(submit))
        .route("/v1/tasks/{id}", get(detail).delete(cancel))
        .route("/v1/tasks/{id}/actions", post(control))
        // P2 client credential management
        .route("/v1/clients/pairing", post(issue_client))
        .route("/v1/clients/me", get(current_client))
        .route("/v1/clients", get(list_clients))
        .route("/v1/clients/{id}", delete(revoke_client))
        // P2 identity & models
        .route("/v1/identity", get(get_identity).patch(patch_identity))
        .route("/v1/models", get(get_models))
        .route("/v1/models/default", patch(patch_default_model))
        .route(
            "/v1/models/config",
            get(get_model_config).put(put_model_config),
        )
        .route("/v1/models/probe", post(probe_models))
        // P2 sessions & messages
        .route("/v1/sessions", get(list_sessions).post(create_session))
        .route(
            "/v1/sessions/{id}",
            patch(patch_session).delete(delete_session),
        )
        .route("/v1/sessions/{id}/clear", post(clear_session))
        .route(
            "/v1/sessions/{id}/messages",
            get(list_messages).post(send_message),
        )
        .route(
            "/v1/sessions/{id}/messages/{message_id}/stream",
            get(stream_message),
        )
        .route(
            "/v1/sessions/{id}/messages/{message_id}/abort",
            post(abort_message),
        )
        // P2 activities
        .route("/v1/activities", get(list_activities))
        .route("/v1/activities/{id}", get(get_activity))
        .route("/v1/activities/{id}/actions", post(post_activity_action))
        .route_layer(middleware::from_fn_with_state(
            app.clone(),
            authenticate_principal,
        ));

    let router = protected
        .route("/healthz", get(healthz))
        .route("/v1/pair", post(pair))
        .route("/v1/clients/pair", post(pair_client))
        .route(
            "/v1/sync",
            post(sync).layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .with_state(app);
    if let Some(assets) = web {
        router.fallback_service(axum::routing::any(web::serve).with_state(assets))
    } else {
        router
    }
}

fn validate_admin_token(token: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        token.trim() == token
            && token.len() >= 32
            && token.is_ascii()
            && token != "replace-with-random-32-plus-ascii-chars",
        "use a random ASCII admin token (32+ bytes)"
    );
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let token = env::var("WIREYN_ADMIN_TOKEN")?;
    validate_admin_token(&token)?;
    let path = PathBuf::from(
        env::var_os("WIREYN_SERVER_DB").unwrap_or_else(|| "data/server.sqlite".into()),
    );
    anyhow::ensure!(!path.as_os_str().is_empty() && path.to_str() != Some(":memory:"));
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?
    }
    let port = env::var("WIREYN_PORT")
        .unwrap_or_else(|_| "8787".into())
        .parse::<u16>()?;
    let bind = resolve_bind_addr(env::var("WIREYN_BIND").ok().as_deref())?;
    let listener = tokio::net::TcpListener::bind((bind, port)).await?;
    let mut db = Connection::open(&path)?;
    // Guard startup recovery against another server using this database on a different port.
    let mut lock_path = path.canonicalize()?.into_os_string();
    lock_path.push(".server.lock");
    let _instance = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)?;
    _instance
        .try_lock()
        .map_err(|e| anyhow::anyhow!("cannot lock Wireyn database instance: {e}"))?;
    store::init(&db)?;
    reconciler::recover(&mut db)?;
    let llm: Arc<dyn LlmBackend> = Arc::new(OpenAiBackend::new(llm::LlmConfig::load_from_db_or_env(
        &db,
    ))?);
    let db = Arc::new(Mutex::new(db));
    let notify = Arc::new(Notify::new());
    let _reconciler = reconciler::spawn_loop(db.clone(), llm.clone(), notify.clone());
    let app = App {
        db,
        secret: Sha256::digest(token).into(),
        llm,
        hub: chat::GenerationHub::new(),
        notify,
        thread_notify: Arc::new(Notify::new()),
    };
    let web_assets = env::var_os("WIREYN_WEB_DIR")
        .filter(|s| !s.is_empty())
        .map(web::WebAssets::from_dir)
        .transpose()?;
    if let Some(ref assets) = web_assets {
        eprintln!("Wireyn serving web UI from {}", assets.display_info());
    }
    let router = build_router_with_web(app, web_assets);
    eprintln!("Wireyn listening on {}", listener.local_addr()?);
    axum::serve(listener, router).await?;
    Ok(())
}

#[cfg(test)]
mod mobile_stability_tests;
#[cfg(test)]
mod p2_tests;
#[cfg(test)]
mod tests;
