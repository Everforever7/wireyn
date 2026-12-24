use crate::{
    activity::{self, PendingEvaluation},
    llm::{GoalDecision, LlmBackend},
    store,
};
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::json;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::Notify, task::JoinSet};

type Db = Arc<Mutex<Connection>>;
const MAX_EVALUATIONS: usize = 4;

// The executable holds an exclusive instance lock before running this transaction.
// Only retry the assessment. Never resubmit the preceding device operation.
pub fn recover(db: &mut Connection) -> Result<()> {
    let tx = db.transaction()?;
    tx.execute(
        "UPDATE activity_runs SET outcome=NULL WHERE outcome='evaluating'",
        [],
    )?;
    let ids = tx
        .prepare("SELECT id FROM messages WHERE status='streaming'")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        let seq = store::next_change_seq(&tx)?;
        tx.execute(
            "UPDATE messages SET status='failed', updated_seq=?1, version=version+1,
                    updated_at=?2 WHERE id=?3",
            params![seq, wireyn_protocol::now(), id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

async fn access<T: Send + 'static>(
    db: &Db,
    f: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
) -> Result<T> {
    let db = db.clone();
    tokio::task::spawn_blocking(move || {
        let mut conn = db
            .lock()
            .map_err(|_| anyhow::anyhow!("database mutex poisoned"))?;
        f(&mut conn)
    })
    .await?
}

async fn scan(db: &Db, capacity: usize) -> Result<Vec<PendingEvaluation>> {
    access(db, move |conn| {
        // Housekeeping does not depend on the model being available.
        if let Err(err) = activity::purge_expired_temporary_sessions(conn) {
            eprintln!("temporary session cleanup failed: {err:#}");
        }
        let batch = activity::sync_activities_from_p1(conn, capacity);
        if let Err(err) = activity::ensure_reports_and_deliver(conn) {
            eprintln!("activity reporting failed: {err:#}");
        }
        batch
    })
    .await
}

#[cfg(test)]
mod stability_tests;

fn needs_user(reason: &str) -> GoalDecision {
    GoalDecision::NeedsUser {
        reason: reason.to_owned(),
    }
}

// Follow-ups, deletion, revocation and interruption can race a slow model call.
fn current(db: &Connection, eval: &PendingEvaluation) -> Result<Option<bool>> {
    let row = db.query_row(
        "SELECT a.auth_scope, a.device_id = ?3 AND d.revoked = 0
            AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.id = a.source_message_id AND m.status='aborted')
            AND NOT EXISTS(SELECT 1 FROM actions WHERE run_id=r.run_id AND json_extract(body,'$.type')='interrupt')
         FROM activities a JOIN activity_runs r ON r.activity_id=a.id
         JOIN devices d ON d.id=a.device_id
         WHERE a.id=?1 AND r.step_no=?2 AND r.outcome='evaluating' AND a.deleted_at IS NULL
         AND NOT EXISTS(SELECT 1 FROM activity_runs newer WHERE newer.activity_id=a.id AND newer.step_no>r.step_no)",
        params![eval.activity_id,eval.step_no,eval.device_id],
        |r| Ok((r.get::<_, String>(0)?,r.get::<_, bool>(1)?))
    ).optional()?;
    let Some((raw, valid)) = row else {
        return Ok(None);
    };
    let scope: serde_json::Value = serde_json::from_str(&raw).unwrap_or_default();
    Ok(Some(
        valid
            && !scope.get("stop_auto_advance").is_some_and(|v| v != false)
            && activity::authorized(db, &scope, &eval.device_id)?,
    ))
}

async fn decide(db: &Db, llm: &dyn LlmBackend, eval: &PendingEvaluation) -> Result<GoalDecision> {
    let e = eval.clone();
    let model = access(db, move |conn| {
        if current(conn, &e)? != Some(true) {
            return Ok(None);
        }
        Ok(Some(store::get_meta(conn, "default_model")?))
    })
    .await?;
    let Some(model) = model.and_then(|m| llm.config().default_model(m.as_deref())) else {
        return Ok(needs_user("无法自动评估目标，请核对结果"));
    };
    let prompt=json!({
        "title":eval.title,"goal":eval.goal,"done_criteria":eval.done_criteria,
        "constraints":eval.constraints,"runs_used":eval.runs_used,"budget_max_runs":eval.budget_max_runs,
        "execution_evidence":eval.evidence
    }).to_string();
    Ok(
        match tokio::time::timeout(Duration::from_secs(95), llm.evaluate_goal(model, prompt)).await
        {
            Ok(Ok(d)) => d,
            _ => needs_user("自动评估失败或超时，请核对结果"),
        },
    )
}

fn apply(conn: &mut Connection, eval: &PendingEvaluation, decision: GoalDecision) -> Result<()> {
    let Some(allowed) = current(conn, eval)? else {
        return Ok(());
    };
    let id = &eval.activity_id;
    let step = eval.step_no;
    if !allowed {
        return activity::apply_goal_needs_user(
            conn,
            id,
            step,
            "授权已变更或自动推进已停止，请核对结果",
        );
    }
    match decision {
        GoalDecision::Done { summary } => activity::apply_goal_done(conn, id, step, &summary),
        GoalDecision::NeedsUser { reason } => {
            activity::apply_goal_needs_user(conn, id, step, &reason)
        }
        GoalDecision::Continue {
            next_prompt,
            summary,
        } => activity::apply_goal_continue(conn, id, step, &eval.device_id, &next_prompt, &summary),
    }
}

async fn evaluate(db: Db, llm: Arc<dyn LlmBackend>, eval: PendingEvaluation) -> Result<()> {
    let decision = decide(&db, llm.as_ref(), &eval)
        .await
        .unwrap_or_else(|_| needs_user("无法确认评估状态，请核对结果"));
    access(&db, move |conn| {
        if let Err(err) = apply(conn, &eval, decision) {
            eprintln!(
                "evaluation {} could not be applied: {err}",
                eval.activity_id
            );
            // The dispatch transaction rolled back. Leave a visible decision instead of retrying work.
            activity::apply_goal_needs_user(
                conn,
                &eval.activity_id,
                eval.step_no,
                "自动推进失败，请核对执行记录",
            )?;
        }
        activity::ensure_reports_and_deliver(conn)?;
        Ok(())
    })
    .await
}

#[cfg(test)]
pub async fn reconcile_once(db: &Db, llm: &Arc<dyn LlmBackend>) -> Result<()> {
    for eval in scan(db, usize::MAX).await? {
        evaluate(db.clone(), llm.clone(), eval).await?;
    }
    access(db, activity::ensure_reports_and_deliver).await?;
    Ok(())
}

pub fn spawn_loop(
    db: Db,
    llm: Arc<dyn LlmBackend>,
    notify: Arc<Notify>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(5));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut workers = JoinSet::new();
        let mut recover_workers = false;
        loop {
            tokio::select! {
                _=notify.notified()=>{},
                _=ticker.tick()=>{},
                Some(result)=workers.join_next(),if !workers.is_empty()=>{
                    if let Err(err)=result.map_err(anyhow::Error::from).and_then(|r|r){
                        recover_workers = true;
                        eprintln!("evaluation worker failed: {err:#}");
                    }
                }
            }
            // After a worker failure, drain active evaluations before reclaiming any orphan.
            if recover_workers && workers.is_empty() {
                recover_workers = access(&db, |conn| {
                    conn.execute(
                        "UPDATE activity_runs SET outcome=NULL WHERE outcome='evaluating'",
                        [],
                    )?;
                    Ok(())
                })
                .await
                .is_err();
            }
            let capacity = if recover_workers {
                0
            } else {
                MAX_EVALUATIONS - workers.len()
            };
            match scan(&db, capacity).await {
                Ok(items) => {
                    for eval in items {
                        workers.spawn(evaluate(db.clone(), llm.clone(), eval));
                    }
                }
                Err(err) => eprintln!("reconciler cycle failed: {err:#}"),
            }
        }
    })
}
