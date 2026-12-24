use crate::{
    activity::{self, ActivityAction, CreateActivityInput},
    auth::Principal,
    chat::UpdateSession,
    store,
};
use anyhow::Result;
use rusqlite::Connection;
use serde_json::json;

#[test]
fn patch_distinguishes_default_model_from_omitted_model() -> Result<()> {
    for (input, expected) in [
        (json!({}), None),
        (json!({"model_preference":null}), Some(None)),
        (
            json!({"model_preference":"custom"}),
            Some(Some("custom".into())),
        ),
    ] {
        assert_eq!(
            serde_json::from_value::<UpdateSession>(input)?.model_preference,
            expected
        );
    }
    Ok(())
}

fn fixture() -> Result<(Connection, String)> {
    let mut db = Connection::open_in_memory()?;
    store::init(&db)?;
    db.execute(
        "INSERT INTO devices(id,name,token_hash,last_seen,instance_id,capabilities)
        VALUES('d','dev','hash',?1,'node','[\"approval\"]')",
        [wireyn_protocol::now()],
    )?;
    let detail = activity::create_activity(
        &mut db,
        CreateActivityInput {
            session_id: "main".into(),
            source_message_id: None,
            title: "read".into(),
            goal: "review".into(),
            done_criteria: String::new(),
            constraints: vec![],
            auth_scope: json!({}),
            device_id: "d".into(),
            prompt: "check".into(),
            workspace: None,
            resume_thread_id: None,
            budget_max_runs: 1,
            notify_on_complete: false,
        },
    )?;
    Ok((db, detail.summary_fields.id))
}

#[test]
fn replayed_cancel_does_not_cancel_follow_up() -> Result<()> {
    let (mut db, id) = fixture()?;
    let cancel = ActivityAction::Cancel;
    activity::perform_action(&mut db, &id, "c1", &cancel, &Principal::Owner)?;
    activity::perform_action(
        &mut db,
        &id,
        "f1",
        &ActivityAction::FollowUp {
            text: "next".into(),
        },
        &Principal::Owner,
    )?;
    activity::perform_action(&mut db, &id, "c1", &cancel, &Principal::Owner)?;
    assert_eq!(
        db.query_row("SELECT state FROM tasks WHERE request_id='f1'", [], |r| {
            r.get::<_, String>(0)
        })?,
        "queued"
    );
    Ok(())
}

#[test]
fn missing_approval_details_still_allow_rejection() -> Result<()> {
    for (details, allowed) in [
        (json!(null), false),
        (json!({"method":"exec","params":{}}), false),
        (json!({"command":"list"}), true),
        (json!({"method":"exec","params":{"command":"list"}}), true),
    ] {
        let (mut db, id) = fixture()?;
        db.execute("UPDATE tasks SET state='running',instance='node'", [])?;
        db.execute(
            "INSERT INTO approvals(run_id,id,expires) SELECT run_id,'a',?1 FROM tasks",
            [wireyn_protocol::now() + 120],
        )?;
        db.execute(
            "INSERT INTO events SELECT run_id,1,?1 FROM tasks",
            [json!({"type":"approval","approval_id":"a","details":details}).to_string()],
        )?;
        db.execute(
            "WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<205)
            INSERT INTO events SELECT run_id,i,'{}' FROM tasks,n",
            [],
        )?;
        let respond = |allow| ActivityAction::Respond {
            approval_id: "a".into(),
            allow,
        };
        assert_eq!(
            activity::perform_action(&mut db, &id, "yes", &respond(true), &Principal::Owner)
                .is_ok(),
            allowed
        );
        if !allowed {
            activity::perform_action(&mut db, &id, "no", &respond(false), &Principal::Owner)?;
        }
    }
    Ok(())
}
