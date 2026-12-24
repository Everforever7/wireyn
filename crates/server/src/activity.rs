use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;
use wireyn_protocol::{Command, now};

use crate::{
    auth::{Principal, SCOPE_ACTIVITY, SCOPE_APPROVE},
    error::ApiError,
    store,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PendingApprovalSummary {
    pub approval_id: String,
    pub task_id: String,
    pub run_id: String,
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActivitySummary {
    pub id: String,
    pub session_id: String,
    pub source_message_id: Option<String>,
    pub title: String,
    pub goal: String,
    pub state: String,
    pub summary: String,
    pub progress: Option<Value>,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub device_online: bool,
    pub task_id: Option<String>,
    pub run_id: Option<String>,
    pub turn_id: Option<String>,
    pub pending_count: usize,
    pub result_version: i64,
    pub notify_on_complete: bool,
    pub is_legacy: bool,
    pub deleted_at: Option<i64>,
    pub version: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub updated_seq: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActivityRunView {
    pub step_no: i64,
    pub task_id: String,
    pub run_id: String,
    pub task_state: String,
    pub cursor: i64,
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    pub prompt: String,
    pub outcome: Option<String>,
    pub summary: String,
    pub artifacts: Value,
    pub created_at: i64,
    pub finished_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActivityDetail {
    #[serde(flatten)]
    pub summary_fields: ActivitySummary,
    pub done_criteria: String,
    pub constraints: Value,
    pub auth_scope: Value,
    pub budget_max_runs: i64,
    pub runs_used: i64,
    pub artifacts: Value,
    pub runs: Vec<ActivityRunView>,
    pub pending: Vec<PendingApprovalSummary>,
    pub available_actions: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ActivitiesPage {
    pub activities: Vec<ActivitySummary>,
    pub latest_change_seq: i64,
}

#[derive(Clone, Debug, Deserialize, Default)]
pub struct ActivitiesQuery {
    pub session_id: Option<String>,
    pub state: Option<String>,
    #[serde(default)]
    pub after_change: i64,
    #[serde(default)]
    pub include_deleted: bool,
    pub include_legacy: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "snake_case", tag = "type")]
pub enum ActivityAction {
    Respond { approval_id: String, allow: bool },
    Steer { turn_id: String, text: String },
    Interrupt { turn_id: String },
    Cancel,
    FollowUp { text: String },
}

pub struct CreateActivityInput {
    pub session_id: String,
    pub source_message_id: Option<String>,
    pub title: String,
    pub goal: String,
    pub done_criteria: String,
    pub constraints: Vec<String>,
    pub auth_scope: Value,
    pub device_id: String,
    pub prompt: String,
    pub workspace: Option<String>,
    pub resume_thread_id: Option<String>,
    pub budget_max_runs: i64,
    pub notify_on_complete: bool,
}

// A follow-up must retain the original target even when the device has multiple roots.
fn submit_next_step(
    db: &Connection,
    activity_id: &str,
    request_id: &str,
    device_id: &str,
    prompt: &str,
) -> Result<String> {
    let (workspace, resume): (Option<String>, Option<String>) = db.query_row(
        "SELECT t.workspace, t.resume_thread_id FROM activity_runs ar
         JOIN tasks t ON t.id = ar.task_id
         WHERE ar.activity_id = ?1 AND ar.step_no = 1 AND t.device_id = ?2",
        params![activity_id, device_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    store::submit_with_options(
        db,
        request_id,
        device_id,
        prompt,
        workspace.as_deref(),
        resume.as_deref(),
    )
}

// Keep activity_runs.prompt raw for replay and repetition checks.
fn worker_prompt(prompt: &str, constraints: &[String], original: Option<&str>) -> String {
    let mut text = prompt.to_owned();
    if let Some(first) = original {
        text.push_str("\n\n首次指令（仅用于界定授权和约束，不要重复执行）：\n");
        text.push_str(first);
    }
    if !constraints.is_empty() {
        text.push_str("\n\n必须遵守以下约束：");
        for rule in constraints {
            text.push_str("\n- ");
            text.push_str(rule);
        }
    }
    if original.is_some() || !constraints.is_empty() {
        text.push_str("\n不得扩大授权范围。如需额外权限或指令有冲突，请停止并请求用户确认。");
    }
    text
}

pub(super) fn authorized(db: &Connection, scope: &Value, device: &str) -> Result<bool> {
    if !scope.is_object() || scope.get("device_id").is_some_and(|id| id != device) {
        return Ok(false);
    }
    match scope.get("client_id") {
        Some(Value::String(id)) => crate::auth::client_has_scope(db, id, SCOPE_ACTIVITY),
        None if scope["source"] == "chat_tool" => Ok(false),
        None | Some(Value::Null) => Ok(true),
        _ => Ok(false),
    }
}

pub fn create_activity(
    db: &mut Connection,
    input: CreateActivityInput,
) -> Result<ActivityDetail, ApiError> {
    let activity_id = Uuid::new_v4().to_string();
    let request_id = format!("activity:{activity_id}:step:1");
    create_activity_inner(db, activity_id, &request_id, input)
}

pub fn create_activity_with_request(
    db: &mut Connection,
    request_id: &str,
    input: CreateActivityInput,
) -> Result<ActivityDetail, ApiError> {
    let activity_id = Uuid::new_v4().to_string();
    create_activity_inner(db, activity_id, request_id, input)
}

fn create_activity_inner(
    db: &mut Connection,
    activity_id: String,
    request_id: &str,
    input: CreateActivityInput,
) -> Result<ActivityDetail, ApiError> {
    let title = input.title.trim();
    let goal = input.goal.trim();
    let prompt = input.prompt.trim();
    if title.is_empty() || goal.is_empty() || prompt.is_empty() {
        return Err(ApiError::bad_request(
            "activity title, goal, and prompt must not be empty",
        ));
    }
    let now_ts = now();
    let tx = db.transaction()?;
    let session_mode: Option<String> = tx
        .query_row(
            "SELECT mode FROM sessions WHERE id = ?1",
            [&input.session_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(mode) = session_mode else {
        return Err(ApiError::not_found("source session not found"));
    };
    if mode == "temporary" {
        return Err(ApiError::conflict(
            "temporary sessions cannot delegate persistent device tasks until P1 redaction is implemented",
        ));
    }
    let device_ok: Option<bool> = tx
        .query_row(
            "SELECT revoked = 0 FROM devices WHERE id = ?1",
            [&input.device_id],
            |r| r.get(0),
        )
        .optional()?;
    match device_ok {
        None => return Err(ApiError::not_found("device not found")),
        Some(false) => return Err(ApiError::conflict("device is revoked")),
        Some(true) => {}
    }

    if !authorized(&tx, &input.auth_scope, &input.device_id)? {
        return Err(ApiError::conflict("device outside activity authorization"));
    }
    let task_prompt = worker_prompt(prompt, &input.constraints, None);
    let task_id = store::submit_with_options(
        &tx,
        request_id,
        &input.device_id,
        &task_prompt,
        input.workspace.as_deref(),
        input.resume_thread_id.as_deref(),
    )
    .map_err(|e| ApiError::conflict(e.to_string()))?;
    let run_id: String =
        tx.query_row("SELECT run_id FROM tasks WHERE id = ?1", [&task_id], |r| {
            r.get(0)
        })?;
    let online: bool = tx.query_row(
        "SELECT revoked = 0 AND last_seen >= ?1 FROM devices WHERE id = ?2",
        params![now_ts - store::ONLINE, &input.device_id],
        |r| r.get(0),
    )?;
    let initial_state = if online { "queued" } else { "waiting_device" };
    let initial_summary = if online {
        "任务已提交，等待设备接收"
    } else {
        "设备离线，任务尚未派发"
    };
    let seq = store::next_change_seq(&tx)?;
    let budget = input.budget_max_runs.clamp(1, 20);
    let constraints_json = serde_json::to_string(&input.constraints).map_err(ApiError::internal)?;
    let auth_scope_json = serde_json::to_string(&input.auth_scope).map_err(ApiError::internal)?;

    tx.execute(
        "INSERT INTO activities (
            id, session_id, source_message_id, title, goal, done_criteria,
            constraints, auth_scope, device_id, state, summary, progress,
            budget_max_runs, runs_used, notify_on_complete, result_version,
            artifacts, deleted_at, version, created_at, updated_at, updated_seq
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6,
            ?7, ?8, ?9, ?10, ?11, NULL,
            ?12, 1, ?13, 0,
            '[]', NULL, 1, ?14, ?14, ?15
         )",
        params![
            activity_id,
            input.session_id,
            input.source_message_id,
            title,
            goal,
            input.done_criteria.trim(),
            constraints_json,
            auth_scope_json,
            input.device_id,
            initial_state,
            initial_summary,
            budget,
            i64::from(input.notify_on_complete),
            now_ts,
            seq,
        ],
    )?;
    tx.execute(
        "INSERT INTO activity_runs (
            activity_id, step_no, task_id, run_id, prompt, outcome, summary, artifacts, created_at, finished_at
         ) VALUES (?1, 1, ?2, ?3, ?4, NULL, ?5, '[]', ?6, NULL)",
        params![activity_id, task_id, run_id, prompt, initial_summary, now_ts],
    )?;
    tx.commit()?;
    get_activity(db, &activity_id)
}

fn load_latest_run(
    db: &Connection,
    activity_id: &str,
) -> Result<Option<(String, String, Option<String>)>> {
    Ok(db
        .query_row(
            "SELECT ar.task_id, ar.run_id, t.turn_id
             FROM activity_runs ar
             JOIN tasks t ON t.id = ar.task_id
             WHERE ar.activity_id = ?1
             ORDER BY ar.step_no DESC
             LIMIT 1",
            [activity_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?)
}

fn load_pending_approvals(
    db: &Connection,
    run_id: &str,
    task_id: &str,
    task_effective_state: &str,
    with_details: bool,
) -> Result<Vec<PendingApprovalSummary>> {
    if task_effective_state != "running" {
        return Ok(vec![]);
    }
    let now_ts = now();
    let mut stmt = db.prepare(
        "SELECT a.id, a.expires
         FROM approvals a
         WHERE a.run_id = ?1 AND a.state = 'pending' AND a.expires > ?2
         ORDER BY a.expires ASC",
    )?;
    let mut rows = stmt.query(params![run_id, now_ts])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let approval_id: String = row.get(0)?;
        let expires_at: i64 = row.get(1)?;
        let details = if with_details {
            find_approval_event_details(db, run_id, &approval_id)?
        } else {
            None
        };
        out.push(PendingApprovalSummary {
            approval_id,
            task_id: task_id.to_owned(),
            run_id: run_id.to_owned(),
            expires_at,
            details,
        });
    }
    Ok(out)
}

fn find_approval_event_details(
    db: &Connection,
    run_id: &str,
    approval_id: &str,
) -> Result<Option<Value>> {
    let body: Option<String> = db
        .query_row(
            "SELECT body FROM events
             WHERE run_id = ?1
               AND json_extract(body, '$.type') = 'approval'
               AND json_extract(body, '$.approval_id') = ?2
             ORDER BY seq DESC
             LIMIT 1",
            params![run_id, approval_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(body) = body else {
        return Ok(None);
    };
    let Ok(event) = serde_json::from_str::<Value>(&body) else {
        return Ok(None);
    };
    Ok(event.get("details").cloned())
}

fn approval_details_allow_response(details: Option<&Value>) -> bool {
    let Some(Value::Object(details)) = details else {
        return false;
    };
    let present = |key: &str| {
        details
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
    };
    // Legacy events carried the command directly. Managed nodes wrap it in RPC parameters.
    match details.get("params") {
        None => present("command"),
        Some(Value::Object(params)) => present("method") && !params.is_empty(),
        _ => false,
    }
}

fn effective_task_state(
    raw_state: &str,
    last_seen: i64,
    instance: Option<&str>,
    current_instance: &str,
    revoked: bool,
) -> String {
    if matches!(raw_state, "running" | "dispatched") {
        let online = !revoked && last_seen >= now() - store::ONLINE;
        let same_instance = instance.is_some_and(|i| i == current_instance);
        if !online || !same_instance {
            return "unknown".to_owned();
        }
    }
    raw_state.to_owned()
}

fn map_activity_row(
    db: &Connection,
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<(ActivitySummary, String, String, Value, i64, i64, Value)> {
    let id: String = row.get(0)?;
    let session_id: String = row.get(1)?;
    let source_message_id: Option<String> = row.get(2)?;
    let title: String = row.get(3)?;
    let goal: String = row.get(4)?;
    let done_criteria: String = row.get(5)?;
    let constraints_json: String = row.get(6)?;
    let auth_scope_json: String = row.get(7)?;
    let device_id: Option<String> = row.get(8)?;
    let state: String = row.get(9)?;
    let summary: String = row.get(10)?;
    let progress_json: Option<String> = row.get(11)?;
    let budget_max_runs: i64 = row.get(12)?;
    let runs_used: i64 = row.get(13)?;
    let notify_on_complete: bool = row.get::<_, i64>(14)? != 0;
    let result_version: i64 = row.get(15)?;
    let artifacts_json: String = row.get(16)?;
    let deleted_at: Option<i64> = row.get(17)?;
    let version: i64 = row.get(18)?;
    let created_at: i64 = row.get(19)?;
    let updated_at: i64 = row.get(20)?;
    let updated_seq: i64 = row.get(21)?;
    let device_name: Option<String> = row.get(22)?;
    let device_online: bool = row.get::<_, i64>(23)? != 0;

    let (task_id, run_id, turn_id, pending_count) = match load_latest_run(db, &id) {
        Ok(Some((tid, rid, turn))) => {
            let eff_state = db
                .query_row(
                    "SELECT t.state, d.last_seen, t.instance, d.instance_id, d.revoked
                     FROM tasks t JOIN devices d ON d.id = t.device_id
                     WHERE t.id = ?1",
                    [&tid],
                    |r| {
                        Ok(effective_task_state(
                            &r.get::<_, String>(0)?,
                            r.get(1)?,
                            r.get::<_, Option<String>>(2)?.as_deref(),
                            &r.get::<_, String>(3)?,
                            r.get::<_, i64>(4)? != 0,
                        ))
                    },
                )
                .unwrap_or_else(|_| "unknown".to_owned());
            let count = load_pending_approvals(db, &rid, &tid, &eff_state, false)
                .map(|v| v.len())
                .unwrap_or(0);
            (Some(tid), Some(rid), turn, count)
        }
        _ => (None, None, None, 0),
    };

    let display_state = if pending_count > 0 && state == "running" {
        "needs_attention".to_owned()
    } else {
        state
    };

    let progress = progress_json.and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let constraints = serde_json::from_str::<Value>(&constraints_json).unwrap_or(Value::Null);
    let auth_scope = serde_json::from_str::<Value>(&auth_scope_json).unwrap_or(Value::Null);
    let artifacts = serde_json::from_str::<Value>(&artifacts_json).unwrap_or(json!([]));

    Ok((
        ActivitySummary {
            id,
            session_id,
            source_message_id,
            title,
            goal,
            state: display_state,
            summary,
            progress,
            device_id,
            device_name,
            device_online,
            task_id,
            run_id,
            turn_id,
            pending_count,
            result_version,
            notify_on_complete,
            is_legacy: false,
            deleted_at,
            version,
            created_at,
            updated_at,
            updated_seq,
        },
        done_criteria,
        constraints_json,
        constraints,
        budget_max_runs,
        runs_used,
        json!({ "auth_scope": auth_scope, "artifacts": artifacts }),
    ))
}

const ACTIVITY_SELECT: &str = "
    SELECT a.id, a.session_id, a.source_message_id, a.title, a.goal, a.done_criteria,
           a.constraints, a.auth_scope, a.device_id, a.state, a.summary, a.progress,
           a.budget_max_runs, a.runs_used, a.notify_on_complete, a.result_version,
           a.artifacts, a.deleted_at, a.version, a.created_at, a.updated_at, a.updated_seq,
           d.name, COALESCE(d.revoked = 0 AND d.last_seen >= ?1, 0)
    FROM activities a
    JOIN sessions s ON s.id = a.session_id
    LEFT JOIN devices d ON d.id = a.device_id
";

pub fn list_activities(db: &Connection, query: &ActivitiesQuery) -> Result<ActivitiesPage> {
    let online_cutoff = now() - store::ONLINE;
    let mut activities = Vec::new();
    let latest_change_seq = store::current_change_seq(db)?;

    if let Some(sid) = query.session_id.as_deref() {
        let mut stmt = db.prepare(&format!(
            "{ACTIVITY_SELECT}
             WHERE a.session_id = ?2 AND a.updated_seq > ?3
               AND (?4 = 1 OR a.deleted_at IS NULL)
             ORDER BY a.updated_seq ASC"
        ))?;
        let mut rows = stmt.query(params![
            online_cutoff,
            sid,
            query.after_change,
            i64::from(query.include_deleted),
        ])?;
        while let Some(row) = rows.next()? {
            let (summary, ..) = map_activity_row(db, row)?;
            if query.state.as_deref().is_none_or(|st| summary.state == st) {
                activities.push(summary);
            }
        }
    } else {
        let mut stmt = db.prepare(&format!(
            "{ACTIVITY_SELECT}
             WHERE s.mode = 'normal' AND a.updated_seq > ?2
               AND (?3 = 1 OR a.deleted_at IS NULL)
             ORDER BY a.updated_seq ASC"
        ))?;
        let mut rows = stmt.query(params![
            online_cutoff,
            query.after_change,
            i64::from(query.include_deleted),
        ])?;
        while let Some(row) = rows.next()? {
            let (summary, ..) = map_activity_row(db, row)?;
            if query.state.as_deref().is_none_or(|st| summary.state == st) {
                activities.push(summary);
            }
        }

        // Legacy orphan P1 tasks appear as read-only historical activities on initial load.
        let include_legacy = query.include_legacy.unwrap_or(query.after_change == 0);
        if include_legacy && query.after_change == 0 {
            let mut stmt = db.prepare(
                "SELECT t.id, t.run_id, t.device_id, d.name,
                        COALESCE(d.revoked = 0 AND d.last_seen >= ?1, 0),
                        t.prompt, t.state, t.created, t.turn_id,
                        d.last_seen, t.instance, d.instance_id, d.revoked
                 FROM tasks t
                 JOIN devices d ON d.id = t.device_id
                 LEFT JOIN activity_runs ar ON ar.task_id = t.id
                 WHERE ar.task_id IS NULL
                   AND NOT EXISTS (SELECT 1 FROM removed_activity_tasks x WHERE x.task_id = t.id)
                 ORDER BY t.rowid DESC
                 LIMIT 50",
            )?;
            let mut rows = stmt.query([online_cutoff])?;
            while let Some(row) = rows.next()? {
                let task_id: String = row.get(0)?;
                let run_id: String = row.get(1)?;
                let device_id: String = row.get(2)?;
                let device_name: String = row.get(3)?;
                let device_online: bool = row.get::<_, i64>(4)? != 0;
                let prompt: String = row.get(5)?;
                let raw_state: String = row.get(6)?;
                let created: i64 = row.get(7)?;
                let turn_id: Option<String> = row.get(8)?;
                let last_seen: i64 = row.get(9)?;
                let instance: Option<String> = row.get(10)?;
                let current_instance: String = row.get(11)?;
                let revoked: bool = row.get::<_, i64>(12)? != 0;

                let mapped_state = effective_task_state(
                    &raw_state,
                    last_seen,
                    instance.as_deref(),
                    &current_instance,
                    revoked,
                );
                let title: String = prompt
                    .lines()
                    .next()
                    .unwrap_or(&prompt)
                    .chars()
                    .take(48)
                    .collect();
                let summary_text = match mapped_state.as_str() {
                    "completed" => "P1 历史任务已完成",
                    "failed" => "P1 历史任务执行失败",
                    "interrupted" => "P1 历史任务已中断",
                    "cancelled" => "P1 历史任务已取消",
                    "unknown" => "P1 历史任务状态待确认",
                    "queued" => "P1 历史任务等待执行",
                    _ => "P1 历史任务",
                };
                if query.state.as_deref().is_some_and(|st| st != mapped_state) {
                    continue;
                }
                activities.push(ActivitySummary {
                    id: format!("legacy:{task_id}"),
                    session_id: "legacy".to_owned(),
                    source_message_id: None,
                    title,
                    goal: prompt,
                    state: mapped_state,
                    summary: summary_text.to_owned(),
                    progress: None,
                    device_id: Some(device_id),
                    device_name: Some(device_name),
                    device_online,
                    task_id: Some(task_id),
                    run_id: Some(run_id),
                    turn_id,
                    pending_count: 0,
                    result_version: 0,
                    notify_on_complete: false,
                    is_legacy: true,
                    deleted_at: None,
                    version: 1,
                    created_at: created,
                    updated_at: created,
                    updated_seq: 0,
                });
            }
        }
    }

    Ok(ActivitiesPage {
        activities,
        latest_change_seq,
    })
}

pub fn get_activity(db: &Connection, id: &str) -> Result<ActivityDetail, ApiError> {
    if let Some(task_id) = id.strip_prefix("legacy:") {
        return get_legacy_activity(db, task_id);
    }
    let online_cutoff = now() - store::ONLINE;
    let row = db
        .query_row(
            &format!("{ACTIVITY_SELECT} WHERE a.id = ?2"),
            params![online_cutoff, id],
            |r| map_activity_row(db, r),
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("activity not found"))?;
    let (mut summary_fields, done_criteria, _, constraints, budget_max_runs, runs_used, extra) =
        row;
    let auth_scope = extra["auth_scope"].clone();
    let artifacts = extra["artifacts"].clone();

    let mut runs = Vec::new();
    let mut stmt = db.prepare(
        "SELECT ar.step_no, ar.task_id, ar.run_id, t.state, t.cursor, t.thread_id, t.turn_id,
                ar.prompt, ar.outcome, ar.summary, ar.artifacts, ar.created_at, ar.finished_at,
                d.last_seen, t.instance, d.instance_id, d.revoked, d.capabilities
         FROM activity_runs ar
         JOIN tasks t ON t.id = ar.task_id
         JOIN devices d ON d.id = t.device_id
         WHERE ar.activity_id = ?1
         ORDER BY ar.step_no ASC",
    )?;
    let mut rows = stmt.query([id])?;
    let mut latest_caps: Vec<String> = Vec::new();
    let mut latest_eff_state = String::new();
    while let Some(r) = rows.next()? {
        let raw_state: String = r.get(3)?;
        let last_seen: i64 = r.get(13)?;
        let instance: Option<String> = r.get(14)?;
        let current_instance: String = r.get(15)?;
        let revoked: bool = r.get::<_, i64>(16)? != 0;
        let caps_json: String = r.get(17)?;
        let eff_state = effective_task_state(
            &raw_state,
            last_seen,
            instance.as_deref(),
            &current_instance,
            revoked,
        );
        latest_eff_state = eff_state.clone();
        latest_caps = serde_json::from_str(&caps_json).unwrap_or_default();
        let art_json: String = r.get(10)?;
        runs.push(ActivityRunView {
            step_no: r.get(0)?,
            task_id: r.get(1)?,
            run_id: r.get(2)?,
            task_state: eff_state,
            cursor: r.get(4)?,
            thread_id: r.get(5)?,
            turn_id: r.get(6)?,
            prompt: r.get(7)?,
            outcome: r.get(8)?,
            summary: r.get(9)?,
            artifacts: serde_json::from_str(&art_json).unwrap_or(json!([])),
            created_at: r.get(11)?,
            finished_at: r.get(12)?,
        });
    }

    let mut pending = Vec::new();
    let mut available_actions = Vec::new();
    if let Some(last) = runs.last() {
        pending = load_pending_approvals(db, &last.run_id, &last.task_id, &latest_eff_state, true)?;
        summary_fields.pending_count = pending.len();
        if !pending.is_empty() && summary_fields.state == "running" {
            summary_fields.state = "needs_attention".to_owned();
        } else if pending.is_empty()
            && summary_fields.state == "needs_attention"
            && latest_eff_state == "running"
        {
            summary_fields.state = "running".to_owned();
            if summary_fields.summary == "有待处理审批，请确认操作" {
                summary_fields.summary = "正在执行".to_owned();
            }
        }
        if !pending.is_empty() && latest_caps.iter().any(|c| c == "approval") {
            available_actions.push("respond".to_owned());
        }
        if latest_eff_state == "queued" {
            available_actions.push("cancel".to_owned());
        }
        if latest_eff_state == "running" && last.turn_id.is_some() {
            if latest_caps.iter().any(|c| c == "steer") {
                available_actions.push("steer".to_owned());
            }
            if latest_caps.iter().any(|c| c == "interrupt") {
                available_actions.push("interrupt".to_owned());
            }
        }
        if matches!(
            latest_eff_state.as_str(),
            "completed" | "failed" | "interrupted" | "unknown" | "cancelled"
        ) && summary_fields.device_id.is_some()
        {
            available_actions.push("follow_up".to_owned());
        }
    }

    Ok(ActivityDetail {
        summary_fields,
        done_criteria,
        constraints,
        auth_scope,
        budget_max_runs,
        runs_used,
        artifacts,
        runs,
        pending,
        available_actions,
    })
}

fn get_legacy_activity(db: &Connection, task_id: &str) -> Result<ActivityDetail, ApiError> {
    let online_cutoff = now() - store::ONLINE;
    let row = db
        .query_row(
            "SELECT t.id, t.run_id, t.device_id, d.name,
                    COALESCE(d.revoked = 0 AND d.last_seen >= ?1, 0),
                    t.prompt, t.state, t.created, t.cursor, t.thread_id, t.turn_id,
                    d.last_seen, t.instance, d.instance_id, d.revoked
             FROM tasks t
             JOIN devices d ON d.id = t.device_id
             WHERE t.id = ?2
               AND NOT EXISTS (SELECT 1 FROM activity_runs ar WHERE ar.task_id = t.id)
               AND NOT EXISTS (SELECT 1 FROM removed_activity_tasks x WHERE x.task_id = t.id)",
            params![online_cutoff, task_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)? != 0,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, i64>(7)?,
                    r.get::<_, i64>(8)?,
                    r.get::<_, Option<String>>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    r.get::<_, i64>(11)?,
                    r.get::<_, Option<String>>(12)?,
                    r.get::<_, String>(13)?,
                    r.get::<_, i64>(14)? != 0,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("legacy activity not found"))?;
    let (
        tid,
        run_id,
        device_id,
        device_name,
        device_online,
        prompt,
        raw_state,
        created,
        cursor,
        thread_id,
        turn_id,
        last_seen,
        instance,
        current_instance,
        revoked,
    ) = row;
    let state = effective_task_state(
        &raw_state,
        last_seen,
        instance.as_deref(),
        &current_instance,
        revoked,
    );
    let title: String = prompt
        .lines()
        .next()
        .unwrap_or(&prompt)
        .chars()
        .take(48)
        .collect();
    Ok(ActivityDetail {
        summary_fields: ActivitySummary {
            id: format!("legacy:{tid}"),
            session_id: "legacy".to_owned(),
            source_message_id: None,
            title,
            goal: prompt.clone(),
            state: state.clone(),
            summary: "P1 历史只读任务".to_owned(),
            progress: None,
            device_id: Some(device_id),
            device_name: Some(device_name),
            device_online,
            task_id: Some(tid.clone()),
            run_id: Some(run_id.clone()),
            turn_id: turn_id.clone(),
            pending_count: 0,
            result_version: 0,
            notify_on_complete: false,
            is_legacy: true,
            deleted_at: None,
            version: 1,
            created_at: created,
            updated_at: created,
            updated_seq: 0,
        },
        done_criteria: String::new(),
        constraints: json!([]),
        auth_scope: json!({}),
        budget_max_runs: 1,
        runs_used: 1,
        artifacts: json!([]),
        runs: vec![ActivityRunView {
            step_no: 1,
            task_id: tid,
            run_id,
            task_state: state,
            cursor,
            thread_id,
            turn_id,
            prompt,
            outcome: None,
            summary: String::new(),
            artifacts: json!([]),
            created_at: created,
            finished_at: None,
        }],
        pending: vec![],
        available_actions: vec![],
    })
}

pub fn perform_action(
    db: &mut Connection,
    activity_id: &str,
    request_id: &str,
    action: &ActivityAction,
    principal: &Principal,
) -> Result<ActivityDetail, ApiError> {
    principal.require_live(db, SCOPE_ACTIVITY)?;
    if activity_id.starts_with("legacy:") {
        return Err(ApiError::conflict(
            "legacy P1 activities are read-only from the P2 activity endpoint",
        ));
    }
    if request_id.trim().is_empty() || request_id.len() > 128 {
        return Err(ApiError::bad_request("invalid request_id"));
    }

    let detail = get_activity(db, activity_id)?;
    if detail.summary_fields.deleted_at.is_some() {
        return Err(ApiError::not_found("activity not found"));
    }
    let last_run = detail
        .runs
        .last()
        .ok_or_else(|| ApiError::conflict("activity has no associated execution run"))?;

    let prior_cancel: Option<String> = db
        .query_row(
            "SELECT activity_id FROM activity_cancellations WHERE request_id=?1",
            [request_id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(previous) = prior_cancel {
        if previous == activity_id && matches!(action, ActivityAction::Cancel) {
            return Ok(detail);
        }
        return Err(ApiError::conflict(
            "request_id already used for cancellation",
        ));
    }

    match action {
        ActivityAction::Respond { approval_id, allow } => {
            principal.require_live(db, SCOPE_APPROVE)?;
            let approval = detail
                .pending
                .iter()
                .find(|p| p.approval_id == *approval_id);
            let Some(approval) = approval else {
                return Err(ApiError::conflict(
                    "approval is expired, already resolved, or belongs to a different run",
                ));
            };
            if approval.expires_at <= now() {
                return Err(ApiError::conflict(
                    "approval is expired, already resolved, or belongs to a different run",
                ));
            }
            if *allow && !approval_details_allow_response(approval.details.as_ref()) {
                return Err(ApiError::conflict(
                    "approval parameters are missing; only rejection is allowed",
                ));
            }
            store::action(
                db,
                &last_run.task_id,
                request_id,
                &Command::Respond {
                    approval_id: approval_id.clone(),
                    allow: *allow,
                },
            )
            .map_err(|e| ApiError::conflict(e.to_string()))?;
        }
        ActivityAction::Steer { turn_id, text } => {
            if text.trim().is_empty() {
                return Err(ApiError::bad_request("steer text must not be empty"));
            }
            store::action(
                db,
                &last_run.task_id,
                request_id,
                &Command::Steer {
                    turn_id: turn_id.clone(),
                    text: text.clone(),
                },
            )
            .map_err(|e| ApiError::conflict(e.to_string()))?;
        }
        ActivityAction::Interrupt { turn_id } => {
            store::action(
                db,
                &last_run.task_id,
                request_id,
                &Command::Interrupt {
                    turn_id: turn_id.clone(),
                },
            )
            .map_err(|e| ApiError::conflict(e.to_string()))?;
            mark_stop_auto_advance(db, activity_id)?;
            bump_activity(
                db,
                activity_id,
                None,
                Some("已请求中断，等待设备确认"),
                None,
            )?;
        }
        ActivityAction::Cancel => {
            let tx = db.transaction()?;
            if tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM actions WHERE id=?1 UNION ALL SELECT 1 FROM tasks WHERE request_id=?1)",
                [request_id], |r| r.get::<_,bool>(0)
            )? {
                return Err(ApiError::conflict("request_id already used for another operation"));
            }
            tx.execute("INSERT INTO activity_cancellations(request_id,activity_id,task_id) VALUES (?1,?2,?3)",
                params![request_id,activity_id,last_run.task_id])?;
            let updated = tx.execute(
                "UPDATE tasks SET state = 'cancelled' WHERE id = ?1 AND state = 'queued'",
                [&last_run.task_id],
            )?;
            if updated != 1 {
                let task_state: Option<String> = tx
                    .query_row(
                        "SELECT state FROM tasks WHERE id = ?1",
                        [&last_run.task_id],
                        |r| r.get(0),
                    )
                    .optional()?;
                if task_state.as_deref() == Some("cancelled") {
                    tx.commit()?;
                    return get_activity(db, activity_id);
                }
                return Err(ApiError::conflict(
                    "only queued tasks can be cancelled; use interrupt for running tasks",
                ));
            }
            let seq = store::next_change_seq(&tx)?;
            let now_ts = now();
            tx.execute(
                "UPDATE activity_runs SET outcome = 'cancelled', finished_at = ?1 WHERE task_id = ?2",
                params![now_ts, &last_run.task_id],
            )?;
            let mut scope = detail.auth_scope.clone();
            if let Some(obj) = scope.as_object_mut() {
                obj.insert("stop_auto_advance".to_owned(), json!(true));
            }
            tx.execute(
                "UPDATE activities
                 SET state = 'cancelled', summary = '任务已取消', auth_scope = ?2,
                     version = version + 1, updated_at = ?3, updated_seq = ?4
                 WHERE id = ?1",
                params![
                    activity_id,
                    serde_json::to_string(&scope).map_err(ApiError::internal)?,
                    now_ts,
                    seq
                ],
            )?;
            tx.commit()?;
        }
        ActivityAction::FollowUp { text } => {
            let text = text.trim();
            if text.is_empty() || text.len() > 65536 {
                return Err(ApiError::bad_request("follow_up text is invalid"));
            }
            let device_id = detail
                .summary_fields
                .device_id
                .as_deref()
                .ok_or_else(|| ApiError::conflict("activity has no paired device"))?;
            if !detail.available_actions.iter().any(|a| a == "follow_up") {
                return Err(ApiError::conflict(
                    "activity still has an active run; use steer or wait for completion",
                ));
            }
            let tx = db.transaction()?;
            if !authorized(&tx, &detail.auth_scope, device_id)? {
                return Err(ApiError::conflict("device outside activity authorization"));
            }
            let constraints: Vec<String> =
                serde_json::from_value(detail.constraints).map_err(ApiError::internal)?;
            let original = detail.runs.first().map(|r| r.prompt.as_str());
            let task_prompt = worker_prompt(text, &constraints, original);
            let existing: Option<(String, Option<String>)> = tx
                .query_row(
                    "SELECT t.id, ar.prompt FROM tasks t LEFT JOIN activity_runs ar ON ar.task_id = t.id
                     AND ar.activity_id = ?2 WHERE t.request_id = ?1",
                    params![request_id, activity_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((_tid, existing_prompt)) = existing {
                if existing_prompt.as_deref() != Some(text) {
                    return Err(ApiError::conflict(
                        "request_id reused with different follow_up text",
                    ));
                }
            } else {
                let next_step = last_run.step_no + 1;
                let task_id =
                    submit_next_step(&tx, activity_id, request_id, device_id, &task_prompt)
                        .map_err(|e| ApiError::conflict(e.to_string()))?;
                let run_id: String =
                    tx.query_row("SELECT run_id FROM tasks WHERE id = ?1", [&task_id], |r| {
                        r.get(0)
                    })?;
                let now_ts = now();
                let seq = store::next_change_seq(&tx)?;
                let mut scope = detail.auth_scope.clone();
                if let Some(obj) = scope.as_object_mut() {
                    obj.insert("stop_auto_advance".to_owned(), json!(false));
                }
                tx.execute(
                    "INSERT INTO activity_runs (
                        activity_id, step_no, task_id, run_id, prompt, outcome, summary, artifacts, created_at, finished_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, '已提交后续指令', '[]', ?6, NULL)",
                    params![activity_id, next_step, task_id, run_id, text, now_ts],
                )?;
                tx.execute(
                    "UPDATE activities
                     SET state = 'waiting_device', summary = '已提交后续指令，等待设备执行',
                         runs_used = runs_used + 1, auth_scope = ?2,
                         budget_max_runs = MAX(budget_max_runs, runs_used + 1),
                         version = version + 1, updated_at = ?3, updated_seq = ?4
                     WHERE id = ?1",
                    params![
                        activity_id,
                        serde_json::to_string(&scope).map_err(ApiError::internal)?,
                        now_ts,
                        seq
                    ],
                )?;
            }
            tx.commit()?;
        }
    }

    get_activity(db, activity_id)
}

fn mark_stop_auto_advance(db: &Connection, activity_id: &str) -> Result<()> {
    let scope_json: String = db.query_row(
        "SELECT auth_scope FROM activities WHERE id = ?1",
        [activity_id],
        |r| r.get(0),
    )?;
    let mut scope: Value = serde_json::from_str(&scope_json).unwrap_or(json!({}));
    if let Some(obj) = scope.as_object_mut() {
        obj.insert("stop_auto_advance".to_owned(), json!(true));
    }
    db.execute(
        "UPDATE activities SET auth_scope = ?2 WHERE id = ?1",
        params![activity_id, serde_json::to_string(&scope)?],
    )?;
    Ok(())
}

pub fn bump_activity(
    db: &Connection,
    activity_id: &str,
    new_state: Option<&str>,
    new_summary: Option<&str>,
    bump_result_version: Option<bool>,
) -> Result<()> {
    let seq = store::next_change_seq(db)?;
    let now_ts = now();
    let (cur_state, cur_summary, cur_res_ver): (String, String, i64) = db.query_row(
        "SELECT state, summary, result_version FROM activities WHERE id = ?1",
        [activity_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let next_state = new_state.unwrap_or(&cur_state);
    let next_summary = new_summary.unwrap_or(&cur_summary);
    let next_res_ver = if bump_result_version.unwrap_or(false) {
        cur_res_ver + 1
    } else {
        cur_res_ver
    };
    if next_state == cur_state && next_summary == cur_summary && next_res_ver == cur_res_ver {
        return Ok(());
    }
    db.execute(
        "UPDATE activities
         SET state = ?2, summary = ?3, result_version = ?4,
             version = version + 1, updated_at = ?5, updated_seq = ?6
         WHERE id = ?1",
        params![
            activity_id,
            next_state,
            next_summary,
            next_res_ver,
            now_ts,
            seq
        ],
    )?;
    Ok(())
}

pub fn has_active_runs_for_session(db: &Connection, session_id: &str) -> Result<bool> {
    let count: i64 = db.query_row(
        "SELECT COUNT(1)
         FROM activities a
         JOIN activity_runs ar ON ar.activity_id = a.id
         JOIN tasks t ON t.id = ar.task_id
         WHERE a.session_id = ?1 AND t.state IN ('queued', 'dispatched', 'running')",
        [session_id],
        |r| r.get(0),
    )?;
    Ok(count > 0)
}

pub fn abort_active_runs_for_session(db: &mut Connection, session_id: &str) -> Result<()> {
    let rows: Vec<(String, String, String, Option<String>)> = {
        let mut stmt = db.prepare(
            "SELECT a.id, t.id, t.state, t.turn_id
             FROM activities a
             JOIN activity_runs ar ON ar.activity_id = a.id
             JOIN tasks t ON t.id = ar.task_id
             WHERE a.session_id = ?1 AND (
                t.state IN ('queued', 'dispatched', 'running')
                OR (t.state = 'completed' AND (ar.outcome IS NULL OR ar.outcome = 'evaluating')
                    AND ar.step_no = (SELECT MAX(step_no) FROM activity_runs WHERE activity_id = a.id))
             )",
        )?;
        let mut r = stmt.query([session_id])?;
        let mut out = Vec::new();
        while let Some(row) = r.next()? {
            out.push((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?));
        }
        out
    };
    for (activity_id, task_id, state, turn_id) in rows {
        mark_stop_auto_advance(db, &activity_id)?;
        if state == "queued" {
            db.execute(
                "UPDATE tasks SET state = 'cancelled' WHERE id = ?1 AND state = 'queued'",
                [&task_id],
            )?;
        } else if state == "running"
            && let Some(tid) = turn_id
        {
            let key = format!("temp-abort:{task_id}:{tid}");
            let _ = store::action(db, &task_id, &key, &Command::Interrupt { turn_id: tid });
        }
    }
    Ok(())
}

#[derive(Clone, Debug)]
pub struct PendingEvaluation {
    pub activity_id: String,
    pub step_no: i64,
    pub device_id: String,
    pub title: String,
    pub goal: String,
    pub done_criteria: String,
    pub constraints: Vec<String>,
    pub evidence: String,
    pub runs_used: i64,
    pub budget_max_runs: i64,
}

/// Sync P1 task/approval/event state into P2 activities without holding locks across awaits.
/// Evaluate even the last permitted run. Budget limits dispatch only.
pub fn sync_activities_from_p1(
    db: &mut Connection,
    capacity: usize,
) -> Result<Vec<PendingEvaluation>> {
    let online_cutoff = now() - store::ONLINE;
    let now_ts = now();
    let tx = db.transaction()?;

    let mut stmt = tx.prepare(
        "SELECT a.id, a.state, a.summary, a.done_criteria, a.budget_max_runs, a.runs_used,
                a.auth_scope, a.device_id, a.title, a.goal, a.result_version,
                ar.step_no, ar.task_id, ar.run_id, ar.outcome,
                t.state, d.last_seen, t.instance, d.instance_id, d.revoked
         FROM activities a
         JOIN activity_runs ar ON ar.activity_id = a.id
         JOIN tasks t ON t.id = ar.task_id
         JOIN devices d ON d.id = t.device_id
         WHERE ar.step_no = (
             SELECT MAX(step_no) FROM activity_runs WHERE activity_id = a.id
         )
         AND a.deleted_at IS NULL",
    )?;
    let mut rows = stmt.query([])?;
    let mut items = Vec::new();
    while let Some(r) = rows.next()? {
        items.push((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, i64>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, Option<String>>(7)?,
            r.get::<_, String>(8)?,
            r.get::<_, String>(9)?,
            r.get::<_, i64>(10)?,
            r.get::<_, i64>(11)?,
            r.get::<_, String>(12)?,
            r.get::<_, String>(13)?,
            r.get::<_, Option<String>>(14)?,
            r.get::<_, String>(15)?,
            r.get::<_, i64>(16)?,
            r.get::<_, Option<String>>(17)?,
            r.get::<_, String>(18)?,
            r.get::<_, i64>(19)? != 0,
        ));
    }
    drop(rows);
    drop(stmt);

    let mut evaluations = Vec::new();

    for (
        activity_id,
        cur_state,
        cur_summary,
        done_criteria,
        budget_max_runs,
        runs_used,
        auth_scope_json,
        device_id,
        title,
        goal,
        cur_res_ver,
        step_no,
        _task_id,
        run_id,
        existing_outcome,
        raw_task_state,
        last_seen,
        instance,
        current_instance,
        revoked,
    ) in items
    {
        let eff_state = effective_task_state(
            &raw_task_state,
            last_seen,
            instance.as_deref(),
            &current_instance,
            revoked,
        );
        let online = !revoked && last_seen >= online_cutoff;
        let has_pending_approval: bool = if eff_state == "running" {
            tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM approvals WHERE run_id = ?1 AND state = 'pending' AND expires > ?2)",
                params![&run_id, now_ts],
                |r| r.get(0),
            )?
        } else {
            false
        };
        let (next_state, next_summary, mark_outcome, bump_result) = match eff_state.as_str() {
            "queued" => (
                "waiting_device",
                if online {
                    "任务已排队，等待设备接收"
                } else {
                    "设备离线，任务尚未派发"
                },
                None,
                false,
            ),
            "dispatched" => ("running", "任务已下发，正在启动", None, false),
            "running" => {
                if has_pending_approval {
                    ("needs_attention", "有待处理审批，请确认操作", None, false)
                } else {
                    ("running", "正在执行", None, false)
                }
            }
            "completed" => {
                if existing_outcome.is_some() || evaluations.len() >= capacity {
                    continue;
                }
                let scope: Value = serde_json::from_str(&auth_scope_json).unwrap_or(Value::Null);
                let (rules, original, aborted): (String, String, bool) = tx.query_row(
                    "SELECT a.constraints, first.prompt, EXISTS(
                        SELECT 1 FROM messages m WHERE m.id = a.source_message_id
                        AND m.session_id = a.session_id AND m.status = 'aborted')
                     FROM activities a JOIN activity_runs first ON first.activity_id = a.id
                     WHERE a.id = ?1 AND first.step_no = 1",
                    [&activity_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?;
                let constraints = serde_json::from_str::<Vec<String>>(&rules);
                let stopped = aborted
                    || scope.get("stop_auto_advance").is_some_and(|v| v != false)
                    || tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM actions WHERE run_id = ?1
                         AND json_extract(body, '$.type') = 'interrupt')",
                        [&run_id],
                        |r| r.get::<_, bool>(0),
                    )?;
                if stopped {
                    (
                        "interrupted",
                        "已停止自动推进，目标达成情况待确认",
                        Some("interrupted"),
                        true,
                    )
                } else if !online {
                    (
                        "unknown",
                        "设备离线或已撤销，结果待核对",
                        Some("unknown"),
                        true,
                    )
                } else if let (Some(did), Ok(mut constraints)) = (device_id, constraints)
                    && authorized(&tx, &scope, &did)?
                {
                    match collect_run_evidence(&tx, &run_id)? {
                        None => ("unknown", "执行事件缺失，请核对结果", Some("unknown"), true),
                        Some(evidence) if evidence.trim().is_empty() => (
                            "needs_attention",
                            "缺少执行证据，请核对结果",
                            Some("needs_attention"),
                            false,
                        ),
                        Some(evidence) => {
                            constraints.push(format!("首次指令（保留原始授权和约束）：{original}"));
                            let done_criteria = if done_criteria.trim().is_empty() {
                                goal.clone()
                            } else {
                                done_criteria
                            };
                            evaluations.push(PendingEvaluation {
                                activity_id: activity_id.clone(),
                                step_no,
                                device_id: did,
                                title,
                                goal,
                                done_criteria,
                                constraints,
                                evidence,
                                runs_used,
                                budget_max_runs,
                            });
                            tx.execute(
                                "UPDATE activity_runs SET outcome = 'evaluating', finished_at = ?1 WHERE activity_id = ?2 AND step_no = ?3",
                                params![now_ts, &activity_id, step_no],
                            )?;
                            continue;
                        }
                    }
                } else {
                    (
                        "needs_attention",
                        "无法核实原始约束或设备授权",
                        Some("needs_attention"),
                        false,
                    )
                }
            }
            "failed" => {
                if existing_outcome.is_some() {
                    continue;
                }
                let reason =
                    latest_finished_message(&tx, &run_id)?.unwrap_or_else(|| "执行失败".to_owned());
                tx.execute(
                    "UPDATE activity_runs SET outcome = 'failed', summary = ?1, finished_at = ?2
                     WHERE activity_id = ?3 AND step_no = ?4",
                    params![&reason, now_ts, &activity_id, step_no],
                )?;
                let seq = store::next_change_seq(&tx)?;
                tx.execute(
                    "UPDATE activities
                     SET state = 'failed', summary = ?2, result_version = result_version + 1,
                         version = version + 1, updated_at = ?3, updated_seq = ?4
                     WHERE id = ?1",
                    params![&activity_id, &reason, now_ts, seq],
                )?;
                continue;
            }
            "interrupted" => {
                if existing_outcome.is_some() {
                    continue;
                }
                ("interrupted", "任务已中断", Some("interrupted"), true)
            }
            "cancelled" => {
                if existing_outcome.is_some() {
                    continue;
                }
                ("cancelled", "任务已取消", Some("cancelled"), false)
            }
            "unknown" => (
                "unknown",
                if revoked {
                    "设备已撤销，执行结果待确认"
                } else {
                    "设备失联或状态待核对，结果未知"
                },
                if raw_task_state == "unknown" && existing_outcome.is_none() {
                    Some("unknown")
                } else {
                    None
                },
                raw_task_state == "unknown" && cur_res_ver == 0 && existing_outcome.is_none(),
            ),
            _ => continue,
        };

        if let Some(outcome) = mark_outcome {
            tx.execute(
                "UPDATE activity_runs SET outcome = ?1, summary = ?2, finished_at = ?3
                 WHERE activity_id = ?4 AND step_no = ?5",
                params![outcome, next_summary, now_ts, &activity_id, step_no],
            )?;
        }

        if next_state != cur_state
            || (mark_outcome.is_some() && next_summary != cur_summary)
            || bump_result
        {
            let seq = store::next_change_seq(&tx)?;
            let next_res_ver = if bump_result {
                cur_res_ver + 1
            } else {
                cur_res_ver
            };
            tx.execute(
                "UPDATE activities
                 SET state = ?2, summary = ?3, result_version = ?4,
                     version = version + 1, updated_at = ?5, updated_seq = ?6
                 WHERE id = ?1",
                params![
                    &activity_id,
                    next_state,
                    next_summary,
                    next_res_ver,
                    now_ts,
                    seq
                ],
            )?;
        }
    }

    tx.commit()?;
    Ok(evaluations)
}

// Read backwards to retain the final answer even for long streamed turns.
// A missing event invalidates the evidence, including gaps outside the retained tail.
fn collect_run_evidence(db: &Connection, run_id: &str) -> Result<Option<String>> {
    const LIMIT: usize = 8000;
    let mut stmt = db.prepare("SELECT body FROM events WHERE run_id = ?1 ORDER BY seq DESC")?;
    let mut rows = stmt.query([run_id])?;
    let mut chunks = Vec::new();
    let mut remaining = LIMIT;
    while let Some(row) = rows.next()? {
        let body: String = row.get(0)?;
        let Ok(event) = serde_json::from_str::<Value>(&body) else {
            return Ok(None);
        };
        let text = match event["type"].as_str() {
            Some("gap") => return Ok(None),
            _ if remaining == 0 => continue,
            Some("output") => event["text"].as_str().unwrap_or_default(),
            Some("finished") => {
                let msg = event["message"].as_str().unwrap_or_default().trim();
                if msg.is_empty()
                    || matches!(
                        msg.to_ascii_lowercase().as_str(),
                        "completed" | "ok" | "done" | "success"
                    )
                {
                    continue;
                }
                msg
            }
            _ => continue,
        };
        let start = text.ceil_char_boundary(text.len().saturating_sub(remaining));
        if start < text.len() {
            chunks.push(text[start..].to_owned());
        }
        remaining = remaining.saturating_sub(text.len());
        if event["type"] == "finished" && remaining > 0 {
            chunks.push("\n".to_owned());
            remaining -= 1;
        }
    }
    chunks.reverse();
    Ok(Some(chunks.concat().trim().to_owned()))
}

fn latest_finished_message(db: &Connection, run_id: &str) -> Result<Option<String>> {
    let mut stmt =
        db.prepare("SELECT body FROM events WHERE run_id = ?1 ORDER BY seq DESC LIMIT 20")?;
    let mut rows = stmt.query([run_id])?;
    while let Some(row) = rows.next()? {
        let body: String = row.get(0)?;
        if let Ok(v) = serde_json::from_str::<Value>(&body)
            && v["type"] == "finished"
        {
            return Ok(v["message"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned));
        }
    }
    Ok(None)
}

pub fn apply_goal_done(
    db: &mut Connection,
    activity_id: &str,
    step_no: i64,
    summary: &str,
) -> Result<()> {
    let tx = db.transaction()?;
    let now_ts = now();
    let seq = store::next_change_seq(&tx)?;
    tx.execute(
        "UPDATE activity_runs SET outcome = 'completed', summary = ?1, finished_at = ?2
         WHERE activity_id = ?3 AND step_no = ?4",
        params![summary, now_ts, activity_id, step_no],
    )?;
    tx.execute(
        "UPDATE activities
         SET state = 'completed', summary = ?2, result_version = result_version + 1,
             version = version + 1, updated_at = ?3, updated_seq = ?4
         WHERE id = ?1",
        params![activity_id, summary, now_ts, seq],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn apply_goal_needs_user(
    db: &mut Connection,
    activity_id: &str,
    step_no: i64,
    reason: &str,
) -> Result<()> {
    let tx = db.transaction()?;
    needs_attention(&tx, activity_id, step_no, reason)?;
    tx.commit()?;
    Ok(())
}

fn needs_attention(tx: &Connection, activity_id: &str, step_no: i64, reason: &str) -> Result<()> {
    let now_ts = now();
    let seq = store::next_change_seq(tx)?;
    tx.execute(
        "UPDATE activity_runs SET outcome = 'needs_attention', summary = ?1, finished_at = ?2
         WHERE activity_id = ?3 AND step_no = ?4",
        params![reason, now_ts, activity_id, step_no],
    )?;
    tx.execute(
        "UPDATE activities
         SET state = 'needs_attention', summary = ?2,
             version = version + 1, updated_at = ?3, updated_seq = ?4
         WHERE id = ?1",
        params![activity_id, reason, now_ts, seq],
    )?;
    Ok(())
}

fn normalized_prompt(prompt: &str) -> String {
    prompt
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

pub fn apply_goal_continue(
    db: &mut Connection,
    activity_id: &str,
    step_no: i64,
    device_id: &str,
    next_prompt: &str,
    summary: &str,
) -> Result<()> {
    let tx = db.transaction()?;
    let now_ts = now();
    let (auth, used, budget, rules, online): (String, i64, i64, String, bool) = tx.query_row(
        "SELECT a.auth_scope, a.runs_used, a.budget_max_runs, a.constraints,
                a.device_id = ?2 AND d.revoked = 0 AND d.last_seen >= ?3
                AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = a.source_message_id
                    AND m.session_id = a.session_id AND m.status = 'aborted')
         FROM activities a JOIN devices d ON d.id = a.device_id WHERE a.id = ?1",
        params![activity_id, device_id, now_ts - store::ONLINE],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
    )?;
    let scope: Value = serde_json::from_str(&auth).unwrap_or(Value::Null);
    let constraints = serde_json::from_str::<Vec<String>>(&rules);
    let next_prompt = next_prompt.trim();
    let prompts = tx
        .prepare("SELECT prompt FROM activity_runs WHERE activity_id = ?1 ORDER BY step_no")?
        .query_map([activity_id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let key = normalized_prompt(next_prompt);
    let task_prompt = if scope.get("stop_auto_advance").is_some_and(|v| v != false) {
        Err("已停止自动推进，目标尚未确认")
    } else if used >= budget {
        Err("已达到自动执行预算上限，目标尚未确认")
    } else if !online || !authorized(&tx, &scope, device_id)? {
        Err("来源消息已中止、设备不可用或授权已失效，请核对后继续")
    } else if next_prompt.is_empty()
        || prompts.iter().any(|p| {
            normalized_prompt(p) == key
                || p.split_once("\n\nProposed first step (subject to the request above):\n")
                    .is_some_and(|(_, step)| normalized_prompt(step) == key)
        })
    {
        Err("下一步为空或重复已有步骤，已暂停自动推进")
    } else if let (Ok(rules), Some(first)) = (constraints, prompts.first()) {
        let text = worker_prompt(next_prompt, &rules, Some(first));
        if text.len() > 65536 {
            Err("完整指令和约束超出设备长度限制，请调整后继续")
        } else {
            Ok(text)
        }
    } else {
        Err("无法恢复原始指令或约束，已暂停自动推进")
    };
    let task_prompt = match task_prompt {
        Ok(prompt) => prompt,
        Err(reason) => {
            needs_attention(&tx, activity_id, step_no, reason)?;
            tx.commit()?;
            return Ok(());
        }
    };
    let next_step = step_no + 1;
    let request_id = format!("activity:{activity_id}:step:{next_step}");
    let task_id = submit_next_step(&tx, activity_id, &request_id, device_id, &task_prompt)?;
    let run_id: String =
        tx.query_row("SELECT run_id FROM tasks WHERE id = ?1", [&task_id], |r| {
            r.get(0)
        })?;
    tx.execute(
        "UPDATE activity_runs SET outcome = 'continued', finished_at = ?1
         WHERE activity_id = ?2 AND step_no = ?3",
        params![now_ts, activity_id, step_no],
    )?;
    tx.execute(
        "INSERT INTO activity_runs (
            activity_id, step_no, task_id, run_id, prompt, outcome, summary, artifacts, created_at, finished_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, '[]', ?7, NULL)",
        params![activity_id, next_step, task_id, run_id, next_prompt, summary, now_ts],
    )?;
    let seq = store::next_change_seq(&tx)?;
    tx.execute(
        "UPDATE activities
         SET state = 'waiting_device', summary = ?2, runs_used = runs_used + 1,
             version = version + 1, updated_at = ?3, updated_seq = ?4
         WHERE id = ?1",
        params![activity_id, summary, now_ts, seq],
    )?;
    tx.commit()?;
    Ok(())
}

/// Queue and deliver deduplicated completion reports back into each activity's source session.
pub fn ensure_reports_and_deliver(db: &mut Connection) -> Result<usize> {
    let now_ts = now();
    let tx = db.transaction()?;
    tx.execute(
        "INSERT OR IGNORE INTO reports (activity_id, result_version, session_id, status, attempts, created_at)
         SELECT a.id, a.result_version, a.session_id, 'pending', 0, ?1
         FROM activities a
         JOIN sessions s ON s.id = a.session_id
         WHERE a.notify_on_complete = 1
           AND a.result_version > 0
           AND a.deleted_at IS NULL
           AND a.state IN ('completed', 'failed', 'interrupted', 'unknown')",
        [now_ts],
    )?;

    let mut stmt = tx.prepare(
        "SELECT r.activity_id, r.result_version, r.session_id, a.title, a.state, a.summary
         FROM reports r
         JOIN activities a ON a.id = r.activity_id
         JOIN sessions s ON s.id = r.session_id
         WHERE r.status IN ('pending', 'failed') AND r.attempts < 5
           AND a.deleted_at IS NULL AND a.result_version = r.result_version
           AND a.state IN ('completed', 'failed', 'interrupted', 'unknown')",
    )?;
    let mut rows = stmt.query([])?;
    let mut pending = Vec::new();
    while let Some(row) = rows.next()? {
        pending.push((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
        ));
    }
    drop(rows);
    drop(stmt);

    let mut delivered = 0usize;
    for (activity_id, result_version, session_id, title, state, summary) in pending {
        let request_id = format!("report:{activity_id}:v{result_version}");
        let existing_msg: Option<String> = tx
            .query_row(
                "SELECT id FROM messages WHERE session_id = ?1 AND request_id = ?2",
                params![&session_id, &request_id],
                |r| r.get(0),
            )
            .optional()?;
        let msg_id = if let Some(id) = existing_msg {
            id
        } else {
            let label = match state.as_str() {
                "completed" => "已完成",
                "failed" => "执行失败",
                "interrupted" => "已中断",
                "unknown" => "结果待确认",
                _ => "状态已更新",
            };
            let cleaned_summary = summary
                .trim()
                .strip_prefix(&format!("{label}："))
                .or_else(|| summary.trim().strip_prefix(&format!("{label}:")))
                .or_else(|| summary.trim().strip_prefix("已完成："))
                .or_else(|| summary.trim().strip_prefix("已完成:"))
                .unwrap_or_else(|| summary.trim());
            let report_text = format!("活动「{title}」{label}：{cleaned_summary}");
            let id = Uuid::new_v4().to_string();
            let next_msg_seq: i64 = tx.query_row(
                "SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE session_id = ?1",
                [&session_id],
                |r| r.get(0),
            )?;
            let change_seq = store::next_change_seq(&tx)?;
            tx.execute(
                "INSERT INTO messages (
                    id, session_id, seq, role, text, status, model, request_id,
                    activity_id, version, created_at, updated_at, updated_seq
                 ) VALUES (?1, ?2, ?3, 'assistant', ?4, 'completed', NULL, ?5, ?6, 1, ?7, ?7, ?8)",
                params![
                    &id,
                    &session_id,
                    next_msg_seq,
                    report_text,
                    &request_id,
                    &activity_id,
                    now_ts,
                    change_seq
                ],
            )?;
            tx.execute(
                "UPDATE sessions SET updated_at = ?2, updated_seq = ?3 WHERE id = ?1",
                params![&session_id, now_ts, change_seq],
            )?;
            id
        };
        tx.execute(
            "UPDATE reports
             SET message_id = ?3, status = 'delivered', attempts = attempts + 1,
                 delivered_at = ?4, last_error = NULL
             WHERE activity_id = ?1 AND result_version = ?2",
            params![&activity_id, result_version, &msg_id, now_ts],
        )?;
        delivered += 1;
    }

    tx.commit()?;
    Ok(delivered)
}

pub fn purge_expired_temporary_sessions(db: &mut Connection) -> Result<usize> {
    let now_ts = now();
    let count = db.execute(
        "DELETE FROM sessions
         WHERE mode = 'temporary' AND expires_at IS NOT NULL AND expires_at <= ?1
           AND NOT EXISTS (
               SELECT 1 FROM activities a
               JOIN activity_runs ar ON ar.activity_id = a.id
               JOIN tasks t ON t.id = ar.task_id
               WHERE a.session_id = sessions.id AND t.state IN ('queued', 'dispatched', 'running')
           )",
        [now_ts],
    )?;
    ensure!(count < usize::MAX);
    Ok(count)
}
