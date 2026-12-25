use crate::auth;
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;
use wireyn_protocol::*;

pub const ONLINE: i64 = 20;
pub fn init(db: &Connection) -> Result<()> {
    auth::init(db)?;
    db.execute_batch(include_str!("schema.sql"))?;
    // Safe additive migrations for existing P1/P2 task databases.
    let mut has_workspace = false;
    let mut has_resume = false;
    {
        let mut stmt = db.prepare("PRAGMA table_info(tasks)")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let col: String = row.get(1)?;
            if col == "workspace" {
                has_workspace = true;
            } else if col == "resume_thread_id" {
                has_resume = true;
            }
        }
    }
    if !has_workspace {
        db.execute("ALTER TABLE tasks ADD COLUMN workspace TEXT", [])?;
    }
    if !has_resume {
        db.execute("ALTER TABLE tasks ADD COLUMN resume_thread_id TEXT", [])?;
    }
    Ok(())
}

pub fn next_change_seq(db: &Connection) -> Result<i64> {
    let seq: String = db.query_row(
        "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
         WHERE key = 'change_seq' RETURNING value",
        [],
        |r| r.get(0),
    )?;
    Ok(seq.parse()?)
}

pub fn current_change_seq(db: &Connection) -> Result<i64> {
    let seq: String = db
        .query_row("SELECT value FROM meta WHERE key = 'change_seq'", [], |r| {
            r.get(0)
        })
        .optional()?
        .unwrap_or_else(|| "0".to_owned());
    Ok(seq.parse()?)
}

pub fn get_meta(db: &Connection, key: &str) -> Result<Option<String>> {
    Ok(db
        .query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
        .optional()?)
}

pub fn set_meta(db: &Connection, key: &str, value: &str) -> Result<()> {
    db.execute(
        "INSERT INTO meta(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

fn id() -> String {
    Uuid::new_v4().to_string()
}

#[cfg(test)]
pub fn submit(db: &Connection, request: &str, device: &str, prompt: &str) -> Result<String> {
    submit_with_options(db, request, device, prompt, None, None)
}

pub fn submit_with_options(
    db: &Connection,
    request: &str,
    device: &str,
    prompt: &str,
    workspace: Option<&str>,
    resume_thread_id: Option<&str>,
) -> Result<String> {
    ensure!(
        !request.trim().is_empty()
            && request.len() <= 128
            && !prompt.trim().is_empty()
            && prompt.len() <= 65536
    );
    let existing = db
        .query_row(
            "SELECT id,device_id,prompt,workspace,resume_thread_id FROM tasks WHERE request_id=?",
            [request],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .optional()?;
    if let Some((task, d, p, w, rt)) = existing {
        ensure!(
            d == device
                && p == prompt
                && w.as_deref() == workspace
                && rt.as_deref() == resume_thread_id
        );
        return Ok(task);
    }
    let task = id();
    ensure!(
        db.execute(
            "INSERT INTO tasks(id,request_id,device_id,run_id,prompt,created,workspace,resume_thread_id)
 SELECT ?1,?2,id,?3,?4,?5,?7,?8 FROM devices WHERE id=?6 AND revoked=0",
            params![task, request, id(), prompt, now(), device, workspace, resume_thread_id]
        )? == 1
    );
    Ok(task)
}

pub fn action(db: &mut Connection, task: &str, key: &str, cmd: &Command) -> Result<()> {
    ensure!(!key.trim().is_empty() && key.len() <= 128);
    let tx = db.transaction()?;
    let body = serde_json::to_string(cmd)?;
    let prior = tx
        .query_row(
            "SELECT t.id,a.body FROM actions a JOIN tasks t USING(run_id) WHERE a.id=?",
            [key],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?;
    if let Some((t, b)) = prior {
        ensure!(t == task && b == body);
        return Ok(());
    }
    let (run,turn,caps):(String,Option<String>,String)=tx.query_row(
 "SELECT run_id,turn_id,capabilities FROM tasks t JOIN devices d ON t.device_id=d.id
 WHERE t.id=? AND t.state='running' AND t.instance=d.instance_id AND d.revoked=0 AND d.last_seen>=?",
 params![task,now()-ONLINE],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    let mut expires = now() + 60;
    let required = match cmd {
        Command::Respond { approval_id, .. } => {
            let deadline:i64=tx.query_row("UPDATE approvals SET state='submitted' WHERE run_id=? AND id=? AND state='pending' AND expires>? RETURNING expires",params![run,approval_id,now()],|r|r.get(0))?;
            expires = deadline;
            "approval"
        }
        Command::Steer { turn_id, text } => {
            ensure!(
                !text.trim().is_empty() && text.len() <= 65536 && turn.as_ref() == Some(turn_id)
            );
            "steer"
        }
        Command::Interrupt { turn_id } => {
            ensure!(turn.as_ref() == Some(turn_id));
            "interrupt"
        }
    };
    ensure!(
        serde_json::from_str::<Vec<String>>(&caps)?
            .iter()
            .any(|c| c == required)
    );
    tx.execute(
        "INSERT INTO actions(id,run_id,body,expires) VALUES (?,?,?,?)",
        params![key, run, body, expires],
    )?;
    tx.commit()?;
    Ok(())
}

fn record(db: &Connection, device: &str, env: &Envelope) -> Result<i64> {
    let Envelope {
        run_id: run,
        task_id: task,
        seq,
        event,
    } = env;
    let (cursor, state): (i64, String) = db.query_row(
        "SELECT cursor,state FROM tasks WHERE id=? AND run_id=? AND device_id=?",
        params![task, run, device],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let body = serde_json::to_string(event)?;
    ensure!(*seq > 0);
    if *seq <= cursor {
        let old: String = db.query_row(
            "SELECT body FROM events WHERE run_id=? AND seq=?",
            params![run, seq],
            |r| r.get(0),
        )?;
        ensure!(old == body);
        return Ok(cursor);
    }
    ensure!(matches!(
        state.as_str(),
        "dispatched" | "running" | "unknown"
    ));
    if *seq != cursor + 1 {
        return Ok(cursor);
    }
    db.execute("INSERT INTO events VALUES (?,?,?)", params![run, seq, body])?;
    db.execute(
        "UPDATE tasks SET cursor=?,state='running' WHERE run_id=?",
        params![seq, run],
    )?;
    match event {
        Event::Started { thread_id } => {
            db.execute(
                "UPDATE tasks SET thread_id=? WHERE run_id=?",
                params![thread_id, run],
            )?;
        }
        Event::Turn { turn_id } => {
            db.execute(
                "UPDATE tasks SET turn_id=? WHERE run_id=?",
                params![turn_id, run],
            )?;
        }
        Event::Approval {
            approval_id,
            expires_at,
            ..
        } => {
            db.execute(
                "INSERT INTO approvals(run_id,id,expires) VALUES (?,?,?)",
                params![run, approval_id, expires_at],
            )?;
        }
        Event::Resolved { approval_id } => {
            db.execute(
                "UPDATE approvals SET state='resolved' WHERE run_id=? AND id=?",
                params![run, approval_id],
            )?;
        }
        Event::Finished { status, .. } => {
            let state = match status {
                Outcome::Completed => "completed",
                Outcome::Failed => "failed",
                Outcome::Interrupted => "interrupted",
                Outcome::Unknown => "unknown",
            };
            db.execute(
                "UPDATE tasks SET state=? WHERE run_id=?",
                params![state, run],
            )?;
            db.execute(
                "UPDATE approvals SET state='closed' WHERE run_id=? AND state!='resolved'",
                [run],
            )?;
        }
        _ => {}
    }
    Ok(*seq)
}

pub fn sync(db: &mut Connection, device: &str, req: SyncRequest) -> Result<SyncResponse> {
    ensure!(req.version == VERSION && !req.instance_id.is_empty() && req.events.len() <= 1024);
    let tx = db.transaction()?;
    let instance = &req.instance_id;
    ensure!(
        tx.execute(
            "UPDATE devices SET last_seen=?,instance_id=?,capabilities=? WHERE id=? AND revoked=0
             AND (instance_id=?2 OR last_seen<?5)",
            params![
                now(),
                instance,
                serde_json::to_string(&req.capabilities)?,
                device,
                now() - ONLINE
            ]
        )? == 1
    );
    let now_ts = now();
    let mut reply = SyncResponse {
        ack: 0,
        job: None,
        actions: vec![],
        revoked: false,
        refresh_threads: false,
        thread_reads: vec![],
    };
    let has_history = req.capabilities.iter().any(|c| c == "history");
    // The node sends its complete root set on every heartbeat. Invalidate the
    // previous snapshot immediately, even if the new scan hasn't finished yet.
    let previous = crate::threads::load_device_workspaces(&tx, device)
        .map_err(|err| anyhow::anyhow!("cannot load device workspaces: {err:?}"))?;
    if previous != req.workspaces {
        tx.execute("DELETE FROM device_threads WHERE device_id = ?1", [device])?;
        tx.execute(
            "DELETE FROM thread_read_requests WHERE device_id = ?1",
            [device],
        )?;
        tx.execute(
            "DELETE FROM meta WHERE key = ?1",
            [format!("threads_synced_at:{device}")],
        )?;
        tx.execute(
            "DELETE FROM device_workspaces WHERE device_id = ?1",
            [device],
        )?;
        for ws in &req.workspaces {
            if !ws.path.trim().is_empty() {
                tx.execute(
                    "INSERT OR REPLACE INTO device_workspaces(device_id, path, name) VALUES (?1, ?2, ?3)",
                    params![device, ws.path.trim(), ws.name.trim()],
                )?;
            }
        }
    }
    if let Some(threads) = req.threads.as_ref()
        && has_history
        && !req.workspaces.is_empty()
    {
        tx.execute("DELETE FROM device_threads WHERE device_id = ?1", [device])?;
        for th in threads.iter().take(200) {
            tx.execute(
                "INSERT OR REPLACE INTO device_threads (
                    device_id, thread_id, title, preview, cwd, updated_at, created_at,
                    originator, model, git_branch, status, active_warning, synced_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    device,
                    th.thread_id,
                    th.title,
                    th.preview,
                    th.cwd,
                    th.updated_at,
                    th.created_at,
                    th.originator,
                    th.model,
                    th.git_branch,
                    th.status,
                    i64::from(th.active_warning),
                    now_ts
                ],
            )?;
        }
        set_meta(
            &tx,
            &format!("threads_synced_at:{device}"),
            &now_ts.to_string(),
        )?;
        set_meta(&tx, &format!("refresh_threads:{device}"), "0")?;
    }
    tx.execute(
        "DELETE FROM thread_read_requests WHERE device_id = ?1 AND updated_at < ?2",
        params![device, now_ts - 3600],
    )?;
    for res in &req.thread_reads {
        let (status, detail_json, error) = if let Some(detail) = &res.detail {
            ensure!(
                res.error.is_none(),
                "thread read result cannot contain both detail and error"
            );
            ensure!(
                detail.summary.thread_id == res.thread_id,
                "thread read detail does not match result thread_id"
            );
            ("completed", Some(serde_json::to_string(detail)?), None)
        } else {
            (
                "failed",
                None,
                Some(
                    res.error
                        .as_deref()
                        .unwrap_or("failed to read thread")
                        .to_owned(),
                ),
            )
        };
        let updated = tx.execute(
            "UPDATE thread_read_requests
             SET status = ?3, detail_json = ?4, error = ?5, updated_at = ?6
             WHERE request_id = ?1 AND device_id = ?2 AND thread_id = ?7
               AND status IN ('pending', 'dispatched')",
            params![
                res.request_id,
                device,
                status,
                detail_json,
                error,
                now_ts,
                res.thread_id
            ],
        )?;
        if updated == 0 {
            let prior = tx
                .query_row(
                    "SELECT status, detail_json, error FROM thread_read_requests
                     WHERE request_id = ?1 AND device_id = ?2 AND thread_id = ?3",
                    params![res.request_id, device, res.thread_id],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    },
                )
                .optional()?;
            // A late response to a purged request must never block node heartbeats.
            if let Some(prior) = prior {
                ensure!(
                    prior == (status.to_owned(), detail_json, error),
                    "thread read result does not match its request"
                );
            }
        }
    }
    let refresh_key = format!("refresh_threads:{device}");
    if get_meta(&tx, &refresh_key)?.as_deref() == Some("1") {
        reply.refresh_threads = true;
    }
    if has_history {
        let mut stmt = tx.prepare(
            "SELECT request_id, thread_id FROM thread_read_requests
             WHERE device_id = ?1 AND created_at >= ?2
               AND (status = 'pending' OR (status = 'dispatched' AND updated_at <= ?3))
             ORDER BY created_at ASC LIMIT 4",
        )?;
        let mut rows = stmt.query(params![device, now_ts - 30, now_ts - 3])?;
        let mut pending_reads = Vec::new();
        while let Some(row) = rows.next()? {
            pending_reads.push(ThreadReadRequest {
                request_id: row.get(0)?,
                thread_id: row.get(1)?,
            });
        }
        drop(rows);
        drop(stmt);
        for read_req in &pending_reads {
            tx.execute(
                "UPDATE thread_read_requests SET status = 'dispatched', updated_at = ?2 WHERE request_id = ?1",
                params![read_req.request_id, now_ts],
            )?;
        }
        reply.thread_reads = pending_reads;
    }
    for env in &req.events {
        ensure!(env.run_id == req.events[0].run_id);
        reply.ack = record(&tx, device, env)?;
    }
    if let Some(run) = req.active_run {
        let mut stmt = tx.prepare(
            "SELECT a.id,t.id,a.body FROM actions a JOIN tasks t USING(run_id)
 WHERE t.device_id=? AND t.instance=? AND t.run_id=? AND t.state='running'
 AND a.delivered=0 AND a.expires>? ORDER BY a.rowid LIMIT 32",
        )?;
        let mut rows = stmt.query(params![device, instance, run, now()])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let command: Command = serde_json::from_str(&row.get::<_, String>(2)?)?;
            tx.execute("UPDATE actions SET delivered=1 WHERE id=?", [&id])?;
            if let Command::Respond { approval_id, .. } = &command {
                let pending: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM approvals
                     WHERE id=? AND run_id=? AND state='submitted' AND expires>?)",
                    params![approval_id, run, now()],
                    |r| r.get(0),
                )?;
                if !pending {
                    continue;
                }
            }
            reply.actions.push(Action {
                id,
                task_id: row.get(1)?,
                run_id: run.clone(),
                command,
            });
        }
    } else if req.events.is_empty() && req.capabilities.iter().any(|s| s == "managed") {
        // A lost dispatch response is ambiguous. Never automatically enqueue it again.
        tx.execute("UPDATE tasks SET state='unknown' WHERE device_id=? AND state IN ('dispatched','running')",[device])?;
        reply.job = tx
            .query_row(
                "UPDATE tasks SET state='dispatched',instance=?1
 WHERE id=(SELECT id FROM tasks WHERE device_id=?2 AND state='queued'
   AND (workspace IS NULL OR ?3)
   AND (resume_thread_id IS NULL OR ?4)
   ORDER BY rowid LIMIT 1)
 RETURNING id,run_id,prompt,workspace,resume_thread_id",
                params![
                    instance,
                    device,
                    has_history,
                    req.capabilities.iter().any(|s| s == "resume")
                ],
                |r| {
                    Ok(Job {
                        task_id: r.get(0)?,
                        run_id: r.get(1)?,
                        prompt: r.get(2)?,
                        workspace: r.get(3)?,
                        resume_thread_id: r.get(4)?,
                    })
                },
            )
            .optional()?;
    }
    tx.commit()?;
    Ok(reply)
}

pub fn revoke(db: &mut Connection, device: &str) -> Result<()> {
    let tx = db.transaction()?;
    ensure!(auth::revoke(&tx, device)?);
    tx.execute(
        "DELETE FROM thread_read_requests WHERE device_id = ?",
        [device],
    )?;
    tx.execute("DELETE FROM device_threads WHERE device_id = ?", [device])?;
    tx.execute(
        "DELETE FROM device_workspaces WHERE device_id = ?",
        [device],
    )?;
    tx.execute("UPDATE tasks SET state=CASE state WHEN 'queued' THEN 'cancelled' ELSE 'unknown' END WHERE device_id=? AND state IN ('queued','dispatched','running')",[device])?;
    tx.execute("UPDATE approvals SET state='closed' WHERE run_id IN (SELECT run_id FROM tasks WHERE device_id=?) AND state IN ('pending','submitted')",[device])?;
    tx.commit()?;
    Ok(())
}
