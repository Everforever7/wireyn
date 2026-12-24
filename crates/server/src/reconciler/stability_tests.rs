use super::*;
use activity::CreateActivityInput;

fn fixture() -> Result<Connection> {
    let mut db = Connection::open_in_memory()?;
    store::init(&db)?;
    db.execute(
        "INSERT INTO devices(id,name,token_hash,last_seen) VALUES('d','dev','hash',?1)",
        [wireyn_protocol::now()],
    )?;
    db.execute("INSERT INTO clients(id,name,token_hash,scopes,created_at) VALUES('c','client','hash',?1,0)",[json!(["activity"]).to_string()])?;
    activity::create_activity(
        &mut db,
        CreateActivityInput {
            session_id: "main".into(),
            source_message_id: None,
            title: "read".into(),
            goal: "review".into(),
            done_criteria: String::new(),
            constraints: vec!["read only".into()],
            auth_scope: json!({"client_id":"c"}),
            device_id: "d".into(),
            prompt: "check".into(),
            workspace: None,
            resume_thread_id: None,
            budget_max_runs: 1,
            notify_on_complete: false,
        },
    )?;
    db.execute("UPDATE tasks SET state='completed'", [])?;
    db.execute(
        "INSERT INTO events SELECT run_id,1,?1 FROM tasks",
        [json!({"type":"output","text":format!("{}tail","测".repeat(3000))}).to_string()],
    )?;
    Ok(db)
}

fn claim(db: &mut Connection) -> Result<PendingEvaluation> {
    let mut batch = activity::sync_activities_from_p1(db, 1)?;
    assert_eq!(batch.len(), 1);
    Ok(batch.remove(0))
}

fn state(db: &Connection) -> Result<String> {
    Ok(db.query_row("SELECT state FROM activities", [], |r| r.get(0))?)
}

#[test]
fn recovery_keeps_partial_text_and_reclaims_only_evaluation() -> Result<()> {
    let mut db = fixture()?;
    assert!(activity::sync_activities_from_p1(&mut db, 0)?.is_empty());
    let initial = claim(&mut db)?;
    db.execute(
        "INSERT INTO messages(id,session_id,seq,role,text,status,created_at,updated_at,updated_seq)
        VALUES ('m','main',1,'assistant','partial','streaming',0,0,0)",
        [],
    )?;
    let seq = store::current_change_seq(&db)?;
    recover(&mut db)?;
    recover(&mut db)?;
    let message = crate::chat::get_message(&db, "main", "m")?;
    assert_eq!(message.text, "partial");
    assert_eq!(message.status, "failed");
    assert_eq!((message.version, message.updated_seq), (2, seq + 1));
    let retry = claim(&mut db)?;
    assert_eq!(initial.activity_id, retry.activity_id);
    assert!(retry.evidence.ends_with("tail") && retry.evidence.len() <= 8000);
    assert!(activity::sync_activities_from_p1(&mut db, 1)?.is_empty());
    apply(
        &mut db,
        &retry,
        GoalDecision::Done {
            summary: "verified".into(),
        },
    )?;
    assert_eq!(state(&db)?, "completed");
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get::<_, i64>(0))?,
        1
    );
    Ok(())
}

#[test]
fn stale_completion_cannot_override_revocation_or_pause() -> Result<()> {
    for sql in [
        "UPDATE clients SET revoked=1",
        "UPDATE devices SET revoked=1",
    ] {
        let mut db = fixture()?;
        let eval = claim(&mut db)?;
        db.execute(sql, [])?;
        apply(
            &mut db,
            &eval,
            GoalDecision::Done {
                summary: "late".into(),
            },
        )?;
        assert_eq!(state(&db)?, "needs_attention");
        assert_eq!(current(&db, &eval)?, None);
    }
    Ok(())
}

#[test]
fn budget_blocks_new_dispatch_without_claiming_success() -> Result<()> {
    let mut db = fixture()?;
    let eval = claim(&mut db)?;
    apply(
        &mut db,
        &eval,
        GoalDecision::Continue {
            next_prompt: "inspect".into(),
            summary: "partial".into(),
        },
    )?;
    assert_eq!(state(&db)?, "needs_attention");
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get::<_, i64>(0))?,
        1
    );
    Ok(())
}

#[test]
fn deleted_session_hides_legacy_task_and_invalidates_evaluation() -> Result<()> {
    let mut db = fixture()?;
    let eval = claim(&mut db)?;
    let task: String = db.query_row("SELECT id FROM tasks", [], |r| r.get(0))?;
    db.execute("DELETE FROM sessions WHERE id='main'", [])?;
    assert_eq!(current(&db, &eval)?, None);
    assert_eq!(
        db.query_row("SELECT task_id FROM removed_activity_tasks", [], |r| r
            .get::<_, String>(
            0
        ))?,
        task
    );
    assert!(activity::get_activity(&db, &format!("legacy:{task}")).is_err());
    Ok(())
}
