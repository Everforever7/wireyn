use crate::{auth, store};
use rusqlite::Connection;
use wireyn_protocol::*;

#[test]
fn dispatch_and_replay() -> anyhow::Result<()> {
    let mut db = Connection::open_in_memory()?;
    store::init(&db)?;
    let code = auth::issue(&db)?;
    let (id, _) = auth::pair(&mut db, &code, "pc")?;
    let task = store::submit(&db, "same", &id, "hello")?;
    assert_eq!(task, store::submit(&db, "same", &id, "hello")?);
    assert!(store::submit(&db, "same", &id, "other").is_err());
    let mut req = SyncRequest {
        version: VERSION,
        instance_id: "pc1".into(),
        capabilities: vec!["managed".into(), "approval".into()],
        active_run: None,
        events: vec![],
        workspaces: vec![],
        threads: None,
        thread_reads: vec![],
    };
    let job = store::sync(&mut db, &id, req.clone())?.job.unwrap();
    req.active_run = Some(job.run_id.clone());
    let event = |seq, event| Envelope {
        task_id: task.clone(),
        run_id: job.run_id.clone(),
        seq,
        event,
    };
    let approval = |id: &str, expires_at| Event::Approval {
        approval_id: id.into(),
        expires_at,
        details: serde_json::json!({}),
    };
    let respond = |id: &str| Command::Respond {
        approval_id: id.into(),
        allow: true,
    };
    let first = event(1, approval("old", now() - 1));
    let second = event(2, approval("current", now() + 120));
    req.events = vec![second.clone()];
    assert_eq!(store::sync(&mut db, &id, req.clone())?.ack, 0);
    req.events = vec![first, second];
    for _ in 0..2 {
        assert_eq!(store::sync(&mut db, &id, req.clone())?.ack, 2);
    }
    assert!(store::action(&mut db, &task, "a", &respond("old")).is_err());
    store::action(&mut db, &task, "b", &respond("current"))?;
    store::action(&mut db, &task, "b", &respond("current"))?;
    assert!(store::action(&mut db, &task, "c", &respond("current")).is_err());
    let state = crate::snapshot(&db, &task, 1)?;
    assert_eq!(state["events"][0]["seq"], 2);
    assert_eq!(state["events"][0]["event"]["type"], "approval");
    assert_eq!(state["pending"], serde_json::json!([]));
    let mut other = req.clone();
    other.instance_id = "pc2".into();
    assert!(store::sync(&mut db, &id, other).is_err());
    req.events.clear();
    assert_eq!(store::sync(&mut db, &id, req.clone())?.actions.len(), 1);
    assert!(store::sync(&mut db, &id, req.clone())?.actions.is_empty());
    req.active_run = None;
    assert!(store::sync(&mut db, &id, req.clone())?.job.is_none());
    store::revoke(&mut db, &id)?;
    assert!(store::sync(&mut db, &id, req).is_err());
    assert!(store::submit(&db, "new", &id, "new").is_err());
    Ok(())
}

#[test]
fn bind_addr_defaults_to_localhost_and_parses_override() -> anyhow::Result<()> {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    assert_eq!(
        crate::resolve_bind_addr(None)?,
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    );
    assert_eq!(
        crate::resolve_bind_addr(Some("  "))?,
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    );
    assert_eq!(
        crate::resolve_bind_addr(Some("0.0.0.0"))?,
        IpAddr::V4(Ipv4Addr::UNSPECIFIED)
    );
    assert_eq!(
        crate::resolve_bind_addr(Some("::1"))?,
        IpAddr::V6(Ipv6Addr::LOCALHOST)
    );
    assert!(crate::resolve_bind_addr(Some("not-an-ip")).is_err());
    Ok(())
}

#[test]
fn admin_token_rejects_example_and_blank_values() {
    for value in ["", "replace-with-random-32-plus-ascii-chars", "short"] {
        assert!(crate::validate_admin_token(value).is_err());
    }
    assert!(crate::validate_admin_token(&uuid::Uuid::new_v4().simple().to_string()).is_ok());
}

#[test]
fn client_profile_preserves_exact_scopes_and_checks_revocation() -> anyhow::Result<()> {
    use crate::{ApiError, Principal, auth, client_profile};
    let mut db = rusqlite::Connection::open_in_memory()?;
    auth::init(&db)?;
    let (code, _, _) = auth::issue_client(&db, &["activity".into()])?;
    let (client, token) = auth::pair_client(&mut db, &code, "Viewer")?;
    let viewer = auth::authenticate_client(&db, &token)?.unwrap();
    assert_eq!(
        client_profile(&db, viewer.clone()).unwrap(),
        serde_json::json!({
            "kind": "client", "client_id": client.client_id, "name": "Viewer", "scopes": ["activity"]
        })
    );
    assert!(matches!(
        client_profile(&db, Principal::Owner),
        Err(ApiError::Forbidden(_))
    ));
    auth::revoke_client(&db, &client.client_id)?;
    assert!(matches!(
        client_profile(&db, viewer),
        Err(ApiError::Unauthorized(_))
    ));
    Ok(())
}
