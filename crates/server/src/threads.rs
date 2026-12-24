use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::time::timeout;
use uuid::Uuid;
use wireyn_protocol::{ExternalThreadDetail, ExternalThreadSummary, WorkspaceInfo, now};

use crate::{
    App,
    activity::{self, ActivityDetail, CreateActivityInput},
    auth::Principal,
    error::ApiError,
    store,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DeviceThreadsResponse {
    pub device_id: String,
    pub device_name: String,
    pub device_online: bool,
    pub capabilities: Vec<String>,
    pub workspaces: Vec<WorkspaceInfo>,
    pub threads: Vec<ExternalThreadSummary>,
    pub synced_at: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Default)]
pub struct DeviceThreadsQuery {
    pub cwd: Option<String>,
    pub q: Option<String>,
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ResumeThreadRequest {
    pub request_id: String,
    pub prompt: String,
    pub session_id: Option<String>,
    pub title: Option<String>,
    #[serde(default)]
    pub force_if_active: bool,
    #[serde(default = "default_true")]
    pub notify_on_complete: bool,
}

fn default_true() -> bool {
    true
}

pub fn load_device_workspaces(db: &Connection, device_id: &str) -> Result<Vec<WorkspaceInfo>, ApiError> {
    let mut stmt = db.prepare(
        "SELECT path, name FROM device_workspaces WHERE device_id = ?1 ORDER BY rowid ASC",
    )?;
    let mut rows = stmt.query([device_id])?;
    let mut out = Vec::new();
    while let Some(r) = rows.next()? {
        out.push(WorkspaceInfo {
            path: r.get(0)?,
            name: r.get(1)?,
        });
    }
    Ok(out)
}

pub fn load_device_threads(
    db: &Connection,
    device_id: &str,
    cwd: Option<&str>,
    q: Option<&str>,
) -> Result<DeviceThreadsResponse, ApiError> {
    let online_cutoff = now() - store::ONLINE;
    let dev_row: Option<(String, bool, String)> = db
        .query_row(
            "SELECT name, (revoked = 0 AND last_seen >= ?1), capabilities
             FROM devices WHERE id = ?2",
            params![online_cutoff, device_id],
            |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?)),
        )
        .optional()?;
    let Some((device_name, device_online, caps_json)) = dev_row else {
        return Err(ApiError::not_found("device not found"));
    };
    let capabilities: Vec<String> = serde_json::from_str(&caps_json).unwrap_or_default();
    let workspaces = load_device_workspaces(db, device_id)?;
    let synced_at = store::get_meta(db, &format!("threads_synced_at:{device_id}"))?
        .and_then(|s| s.parse::<i64>().ok());

    let cwd_filter = cwd.map(str::trim).filter(|s| !s.is_empty());
    let q_filter = q
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("%{}%", s.to_lowercase()));

    let mut stmt = db.prepare(
        "SELECT thread_id, title, preview, cwd, updated_at, created_at,
                originator, model, git_branch, status, active_warning
         FROM device_threads
         WHERE device_id = ?1
           AND (?2 IS NULL OR LOWER(cwd) = LOWER(?2))
           AND (?3 IS NULL OR LOWER(title) LIKE ?3 OR LOWER(preview) LIKE ?3 OR LOWER(cwd) LIKE ?3)
         ORDER BY updated_at DESC",
    )?;
    let mut rows = stmt.query(params![device_id, cwd_filter, q_filter.as_deref()])?;
    let mut threads = Vec::new();
    while let Some(r) = rows.next()? {
        threads.push(ExternalThreadSummary {
            thread_id: r.get(0)?,
            title: r.get(1)?,
            preview: r.get(2)?,
            cwd: r.get(3)?,
            updated_at: r.get(4)?,
            created_at: r.get(5)?,
            originator: r.get(6)?,
            model: r.get(7)?,
            git_branch: r.get(8)?,
            status: r.get(9)?,
            active_warning: r.get::<_, i64>(10)? != 0,
        });
    }

    Ok(DeviceThreadsResponse {
        device_id: device_id.to_owned(),
        device_name,
        device_online,
        capabilities,
        workspaces,
        threads,
        synced_at,
    })
}

pub fn get_thread_summary(
    db: &Connection,
    device_id: &str,
    thread_id: &str,
) -> Result<ExternalThreadSummary, ApiError> {
    db.query_row(
        "SELECT thread_id, title, preview, cwd, updated_at, created_at,
                originator, model, git_branch, status, active_warning
         FROM device_threads WHERE device_id = ?1 AND thread_id = ?2",
        params![device_id, thread_id],
        |r| {
            Ok(ExternalThreadSummary {
                thread_id: r.get(0)?,
                title: r.get(1)?,
                preview: r.get(2)?,
                cwd: r.get(3)?,
                updated_at: r.get(4)?,
                created_at: r.get(5)?,
                originator: r.get(6)?,
                model: r.get(7)?,
                git_branch: r.get(8)?,
                status: r.get(9)?,
                active_warning: r.get::<_, i64>(10)? != 0,
            })
        },
    )
    .optional()?
    .ok_or_else(|| ApiError::not_found("thread not found on device"))
}

pub fn get_cached_thread_detail(
    db: &Connection,
    device_id: &str,
    thread_id: &str,
    max_age_secs: i64,
) -> Result<Option<ExternalThreadDetail>, ApiError> {
    let cutoff = now() - max_age_secs;
    let json: Option<String> = db
        .query_row(
            "SELECT detail_json FROM thread_read_requests
             WHERE device_id = ?1 AND thread_id = ?2
               AND status = 'completed' AND updated_at >= ?3 AND detail_json IS NOT NULL
             ORDER BY updated_at DESC LIMIT 1",
            params![device_id, thread_id, cutoff],
            |r| r.get(0),
        )
        .optional()?;
    match json {
        Some(raw) => Ok(Some(
            serde_json::from_str(&raw).map_err(ApiError::internal)?,
        )),
        None => Ok(None),
    }
}

pub async fn list_with_optional_refresh(
    app: &App,
    device_id: String,
    query: DeviceThreadsQuery,
) -> Result<DeviceThreadsResponse, ApiError> {
    let did = device_id.clone();
    let initial = app
        .query_raw(move |db| load_device_threads(db, &did, None, None))
        .await?;

    if query.refresh && initial.device_online && initial.capabilities.iter().any(|c| c == "history") {
        let prev_synced = initial.synced_at.unwrap_or(0);
        let did = device_id.clone();
        app.query_raw(move |db| {
            store::set_meta(db, &format!("refresh_threads:{did}"), "1").map_err(ApiError::from)
        })
        .await?;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            let notified = app.thread_notify.notified();
            let did = device_id.clone();
            let cur = app
                .query_raw(move |db| {
                    store::get_meta(db, &format!("threads_synced_at:{did}"))
                        .map(|o| o.and_then(|s| s.parse::<i64>().ok()).unwrap_or(0))
                        .map_err(ApiError::from)
                })
                .await?;
            if cur > prev_synced {
                break;
            }
            let remain = deadline.saturating_duration_since(tokio::time::Instant::now());
            if timeout(remain.min(Duration::from_millis(500)), notified)
                .await
                .is_err()
            {
                // Re-check once on timeout edge.
            }
        }
    }

    let cwd = query.cwd;
    let q = query.q;
    app.query_raw(move |db| load_device_threads(db, &device_id, cwd.as_deref(), q.as_deref()))
        .await
}

pub async fn read_thread_on_demand(
    app: &App,
    device_id: String,
    thread_id: String,
) -> Result<ExternalThreadDetail, ApiError> {
    let (did, tid) = (device_id.clone(), thread_id.clone());
    let (cached, online, has_history) = app
        .query_raw(move |db| {
            let _summary = get_thread_summary(db, &did, &tid)?;
            let cached = get_cached_thread_detail(db, &did, &tid, 10)?;
            let (online, caps_json): (bool, String) = db.query_row(
                "SELECT (revoked = 0 AND last_seen >= ?1), capabilities FROM devices WHERE id = ?2",
                params![now() - store::ONLINE, &did],
                |r| Ok((r.get::<_, i64>(0)? != 0, r.get(1)?)),
            )?;
            let caps: Vec<String> = serde_json::from_str(&caps_json).unwrap_or_default();
            Ok((cached, online, caps.iter().any(|c| c == "history")))
        })
        .await?;

    if let Some(detail) = cached {
        return Ok(detail);
    }
    if !online || !has_history {
        return Err(ApiError::service_unavailable(
            "device_unavailable",
            "device is offline or does not support history reading",
        ));
    }

    let req_id = Uuid::new_v4().to_string();
    let (rid, did, tid) = (req_id.clone(), device_id.clone(), thread_id.clone());
    app.query_raw(move |db| {
        let ts = now();
        db.execute(
            "INSERT INTO thread_read_requests(request_id, device_id, thread_id, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'pending', ?4, ?4)",
            params![rid, did, tid, ts],
        )?;
        Ok(())
    })
    .await?;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    while tokio::time::Instant::now() < deadline {
        let notified = app.thread_notify.notified();
        let rid = req_id.clone();
        let row: (String, Option<String>, Option<String>) = app
            .query_raw(move |db| {
                db.query_row(
                    "SELECT status, detail_json, error FROM thread_read_requests WHERE request_id = ?1",
                    [rid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .map_err(ApiError::from)
            })
            .await?;
        match row.0.as_str() {
            "completed" => {
                let raw = row.1.ok_or_else(|| ApiError::internal(anyhow::anyhow!("missing thread detail")))?;
                return serde_json::from_str(&raw).map_err(ApiError::internal);
            }
            "failed" => {
                return Err(ApiError::conflict(
                    row.2.unwrap_or_else(|| "failed to read thread".to_owned()),
                ));
            }
            _ => {}
        }
        let remain = deadline.saturating_duration_since(tokio::time::Instant::now());
        let _ = timeout(remain.min(Duration::from_millis(500)), notified).await;
    }

    Err(ApiError::gateway_timeout(
        "thread_read_timeout",
        "timed out waiting for device to return thread history",
    ))
}

pub fn resume_thread(
    db: &mut Connection,
    device_id: &str,
    thread_id: &str,
    req: ResumeThreadRequest,
    principal: &Principal,
) -> Result<ActivityDetail, ApiError> {
    let request_id = req.request_id.trim();
    let prompt = req.prompt.trim();
    if request_id.is_empty() || request_id.len() > 128 {
        return Err(ApiError::bad_request("request_id must be 1..=128 bytes"));
    }
    if prompt.is_empty() || prompt.len() > 65_536 {
        return Err(ApiError::bad_request("prompt must be 1..=65536 bytes"));
    }
    let session_id = req.session_id.as_deref().unwrap_or("main");
    let session_mode: Option<String> = db
        .query_row("SELECT mode FROM sessions WHERE id = ?1", [session_id], |r| {
            r.get(0)
        })
        .optional()?;
    let Some(mode) = session_mode else {
        return Err(ApiError::not_found("session not found"));
    };
    if mode == "temporary" {
        return Err(ApiError::conflict(
            "temporary sessions cannot resume persistent Codex threads",
        ));
    }

    // Idempotency: if this request_id already created a resumed activity, return it directly.
    if let Some(existing_aid) = db
        .query_row(
            "SELECT ar.activity_id FROM activity_runs ar
             JOIN tasks t ON t.id = ar.task_id
             WHERE t.request_id = ?1",
            [request_id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        return activity::get_activity(db, &existing_aid);
    }

    let (revoked, caps_json): (bool, String) = db
        .query_row(
            "SELECT revoked != 0, capabilities FROM devices WHERE id = ?1",
            [device_id],
            |r| Ok((r.get::<_, i64>(0)? != 0, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("device not found"))?;
    if revoked {
        return Err(ApiError::conflict("device is revoked"));
    }
    let caps: Vec<String> = serde_json::from_str(&caps_json).unwrap_or_default();
    if !caps.iter().any(|c| c == "resume") {
        return Err(ApiError::conflict("device does not support resuming threads"));
    }

    let summary = get_thread_summary(db, device_id, thread_id)?;
    if summary.active_warning && !req.force_if_active {
        return Err(ApiError::conflict_code(
            "thread_possibly_active",
            "该会话可能正在桌面端活跃，继续写入可能产生冲突；请确认后再重试（force_if_active=true）。",
        ));
    }

    let client_id = match principal {
        Principal::Owner => None,
        Principal::Client { id, .. } => Some(id.as_str()),
    };
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&summary.title);

    activity::create_activity_with_request(
        db,
        request_id,
        CreateActivityInput {
            session_id: session_id.to_owned(),
            source_message_id: None,
            title: title.to_owned(),
            goal: prompt.to_owned(),
            done_criteria: String::new(),
            constraints: vec![],
            auth_scope: json!({
                "source": "resume_thread",
                "client_id": client_id,
                "device_id": device_id,
                "stop_auto_advance": false
            }),
            device_id: device_id.to_owned(),
            prompt: prompt.to_owned(),
            workspace: Some(summary.cwd),
            resume_thread_id: Some(summary.thread_id),
            budget_max_runs: 1,
            notify_on_complete: req.notify_on_complete,
        },
    )
}
