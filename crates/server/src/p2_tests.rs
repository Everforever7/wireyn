use std::{
    collections::BTreeMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};

use anyhow::Result;
use rusqlite::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, mpsc, watch};
use wireyn_protocol::*;

use crate::{
    App, auth, build_router, chat,
    llm::{
        self, ChatRequest, GoalDecision, LlmBackend, LlmCompletion, LlmConfig, ModelInfo, ToolCall,
        ToolFunctionCall,
    },
    reconciler, store,
};

type ProbeRecord = Arc<Mutex<Option<(String, Option<String>)>>>;

struct MockLlm {
    config: RwLock<LlmConfig>,
    stream_chunks: Vec<String>,
    delay: Duration,
    tool_call_on_first: Mutex<Option<ToolCall>>,
    goal_decision: Mutex<Option<GoalDecision>>,
    last_probe: ProbeRecord,
}

impl MockLlm {
    fn new(chunks: Vec<&str>) -> Self {
        Self {
            config: RwLock::new(LlmConfig::mock(
                vec![
                    ModelInfo {
                        id: "mock-fast".to_owned(),
                        label: "Mock Fast".to_owned(),
                        provider: "openai-compatible".to_owned(),
                        supports_streaming: true,
                        supports_tools: true,
                        available: true,
                    },
                    ModelInfo {
                        id: "mock-pro".to_owned(),
                        label: "Mock Pro".to_owned(),
                        provider: "openai-compatible".to_owned(),
                        supports_streaming: true,
                        supports_tools: true,
                        available: true,
                    },
                ],
                Some("mock-fast"),
            )),
            stream_chunks: chunks.into_iter().map(str::to_owned).collect(),
            delay: Duration::from_millis(5),
            tool_call_on_first: Mutex::new(None),
            goal_decision: Mutex::new(None),
            last_probe: Arc::new(Mutex::new(None)),
        }
    }

    fn with_delay(mut self, d: Duration) -> Self {
        self.delay = d;
        self
    }

    fn with_tool_call(self, call: ToolCall) -> Self {
        *self.tool_call_on_first.lock().unwrap() = Some(call);
        self
    }

    fn with_goal_decision(self, decision: GoalDecision) -> Self {
        *self.goal_decision.lock().unwrap() = Some(decision);
        self
    }
}

impl LlmBackend for MockLlm {
    fn config(&self) -> LlmConfig {
        self.config.read().unwrap().clone()
    }

    fn update_config(&self, next: LlmConfig) {
        *self.config.write().unwrap() = next;
    }

    fn probe_models(
        &self,
        base_url: String,
        api_key: Option<String>,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<ModelInfo>>> + Send + '_>> {
        let last_probe = self.last_probe.clone();
        Box::pin(async move {
            *last_probe.lock().unwrap() = Some((base_url, api_key));
            Ok(vec![ModelInfo {
                id: "probed-1".to_owned(),
                label: "probed-1".to_owned(),
                provider: "openai-compatible".to_owned(),
                supports_streaming: true,
                supports_tools: true,
                available: true,
            }])
        })
    }

    fn stream_chat(
        &self,
        request: ChatRequest,
        chunk_tx: mpsc::Sender<String>,
        mut abort_rx: watch::Receiver<bool>,
    ) -> Pin<Box<dyn Future<Output = Result<LlmCompletion>> + Send + '_>> {
        let maybe_call = if !request.tools.is_empty() {
            self.tool_call_on_first.lock().unwrap().take()
        } else {
            None
        };
        let chunks = self.stream_chunks.clone();
        let delay = self.delay;
        Box::pin(async move {
            if let Some(call) = maybe_call {
                return Ok(LlmCompletion {
                    text: String::new(),
                    tool_calls: vec![call],
                    aborted: false,
                });
            }
            let mut text = String::new();
            for chunk in chunks {
                let aborted = tokio::select! {
                    _ = abort_rx.wait_for(|v| *v) => true,
                    _ = tokio::time::sleep(delay) => false,
                };
                if aborted {
                    return Ok(LlmCompletion {
                        text,
                        tool_calls: vec![],
                        aborted: true,
                    });
                }
                text.push_str(&chunk);
                let _ = chunk_tx.send(chunk).await;
            }
            Ok(LlmCompletion {
                text,
                tool_calls: vec![],
                aborted: false,
            })
        })
    }

    fn evaluate_goal(
        &self,
        _model: String,
        _prompt: String,
    ) -> Pin<Box<dyn Future<Output = Result<GoalDecision>> + Send + '_>> {
        let dec = self
            .goal_decision
            .lock()
            .unwrap()
            .take()
            .unwrap_or(GoalDecision::Done {
                summary: "目标已达成".to_owned(),
            });
        Box::pin(async move { Ok(dec) })
    }
}

async fn spawn_test_server(
    llm: Arc<dyn LlmBackend>,
) -> Result<(String, String, Arc<Mutex<Connection>>, Arc<Notify>)> {
    let conn = Connection::open_in_memory()?;
    store::init(&conn)?;
    let db = Arc::new(Mutex::new(conn));
    let notify = Arc::new(Notify::new());
    let owner_token = "test-owner-token-0123456789abcdef0123456789";
    let app = App {
        db: db.clone(),
        secret: Sha256::digest(owner_token.as_bytes()).into(),
        llm,
        hub: chat::GenerationHub::new(),
        notify: notify.clone(),
        thread_notify: Arc::new(Notify::new()),
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    tokio::spawn(async move {
        let _ = axum::serve(listener, build_router(app)).await;
    });
    Ok((format!("http://{addr}"), owner_token.to_owned(), db, notify))
}

#[test]
fn sse_and_goal_decision_parsing() -> Result<()> {
    let mut text = String::new();
    let mut calls = BTreeMap::new();
    let (d1, done1) = llm::parse_sse_line(
        "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}",
        &mut text,
        &mut calls,
    )?;
    assert_eq!(d1.as_deref(), Some("你好"));
    assert!(!done1);
    let (d2, done2) = llm::parse_sse_line(
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"c1\",\"function\":{\"name\":\"list_\",\"arguments\":\"{\\\"session_only\\\":\"}}]}}]}",
        &mut text,
        &mut calls,
    )?;
    assert!(d2.is_none() && !done2);
    llm::parse_sse_line(
        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"name\":\"activities\",\"arguments\":\"true}\"}}]}}]}",
        &mut text,
        &mut calls,
    )?;
    let (_, done3) = llm::parse_sse_line("data: [DONE]", &mut text, &mut calls)?;
    assert!(done3);
    assert_eq!(text, "你好");
    assert_eq!(calls.len(), 1);

    assert_eq!(
        llm::parse_goal_decision("{\"decision\":\"done\",\"summary\":\"ok\"}")?,
        GoalDecision::Done {
            summary: "ok".to_owned()
        }
    );
    assert_eq!(
        llm::parse_goal_decision(
            "```json\n{\"decision\":\"continue\",\"next_prompt\":\"fix tests\",\"summary\":\"step 2\"}\n```"
        )?,
        GoalDecision::Continue {
            next_prompt: "fix tests".to_owned(),
            summary: "step 2".to_owned()
        }
    );
    assert_eq!(
        llm::parse_goal_decision("{\"decision\":\"needs_user\",\"reason\":\"need input\"}")?,
        GoalDecision::NeedsUser {
            reason: "need input".to_owned()
        }
    );
    Ok(())
}

#[tokio::test]
async fn client_auth_scopes_and_revocation() -> Result<()> {
    let llm: Arc<dyn LlmBackend> = Arc::new(MockLlm::new(vec!["ok"]));
    let (base, owner, db, _notify) = spawn_test_server(llm).await?;
    let http = reqwest::Client::new();

    // Issue limited client pairing code (chat + activity only, no approve / devices:manage).
    let issued: Value = http
        .post(format!("{base}/v1/clients/pairing"))
        .bearer_auth(&owner)
        .json(&json!({ "scopes": ["chat", "activity", "devices:read"] }))
        .send()
        .await?
        .json()
        .await?;
    let code = issued["code"].as_str().unwrap();

    // Pair once succeeds.
    let paired: Value = http
        .post(format!("{base}/v1/clients/pair"))
        .json(&json!({ "code": code, "name": "Phone" }))
        .send()
        .await?
        .json()
        .await?;
    let client_id = paired["client_id"].as_str().unwrap().to_owned();
    let client_token = paired["token"].as_str().unwrap().to_owned();

    // Reuse fails.
    let reuse = http
        .post(format!("{base}/v1/clients/pair"))
        .json(&json!({ "code": code, "name": "Phone2" }))
        .send()
        .await?;
    assert_eq!(reuse.status(), 409);

    // Allowed: identity read.
    let ident = http
        .get(format!("{base}/v1/identity"))
        .bearer_auth(&client_token)
        .send()
        .await?;
    assert_eq!(ident.status(), 200);

    // Forbidden: device pairing without devices:manage.
    let denied_pair = http
        .post(format!("{base}/v1/pairing"))
        .bearer_auth(&client_token)
        .send()
        .await?;
    assert_eq!(denied_pair.status(), 403);

    // Expired client code rejected.
    let exp_code = {
        let conn = db.lock().unwrap();
        let (c, _, _) = auth::issue_client(&conn, &["chat".to_owned()])?;
        conn.execute("UPDATE client_pairing_codes SET expires_at = ?1", [now()])?;
        c
    };
    let exp_resp = http
        .post(format!("{base}/v1/clients/pair"))
        .json(&json!({ "code": exp_code, "name": "Old" }))
        .send()
        .await?;
    assert_eq!(exp_resp.status(), 409);

    // Revoke blocks access with 401.
    let rev = http
        .delete(format!("{base}/v1/clients/{client_id}"))
        .bearer_auth(&owner)
        .send()
        .await?;
    assert_eq!(rev.status(), 200);
    let after_rev = http
        .get(format!("{base}/v1/identity"))
        .bearer_auth(&client_token)
        .send()
        .await?;
    assert_eq!(after_rev.status(), 401);
    Ok(())
}

#[tokio::test]
async fn identity_sessions_and_temporary_isolation() -> Result<()> {
    let llm: Arc<dyn LlmBackend> = Arc::new(MockLlm::new(vec!["你好！"]));
    let (base, owner, db, _notify) = spawn_test_server(llm).await?;
    let http = reqwest::Client::new();

    // Update identity.
    let updated: Value = http
        .patch(format!("{base}/v1/identity"))
        .bearer_auth(&owner)
        .json(&json!({ "name": "Mina", "persona": "concise" }))
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(updated["name"], "Mina");
    assert_eq!(updated["version"], 2);

    // Main session cannot be archived or deleted.
    assert_eq!(
        http.patch(format!("{base}/v1/sessions/main"))
            .bearer_auth(&owner)
            .json(&json!({ "archived": true }))
            .send()
            .await?
            .status(),
        409
    );
    assert_eq!(
        http.delete(format!("{base}/v1/sessions/main"))
            .bearer_auth(&owner)
            .send()
            .await?
            .status(),
        409
    );

    // Create temporary session and send message containing secret marker.
    let temp: Value = http
        .post(format!("{base}/v1/sessions"))
        .bearer_auth(&owner)
        .json(&json!({ "mode": "temporary", "title": "私密聊天" }))
        .send()
        .await?
        .json()
        .await?;
    let temp_id = temp["id"].as_str().unwrap();

    let send = http
        .post(format!("{base}/v1/sessions/{temp_id}/messages"))
        .bearer_auth(&owner)
        .json(&json!({ "request_id": "t1", "text": "SECRET_MARKER_XYZ" }))
        .send()
        .await?;
    assert_eq!(send.status(), 200);

    // Search MUST exclude temporary sessions.
    let found: Value = http
        .get(format!("{base}/v1/sessions?q=SECRET_MARKER_XYZ"))
        .bearer_auth(&owner)
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(found.as_array().unwrap().len(), 0);

    // Temporary session cannot delegate persistent task.
    let (dev_id, _) = {
        let mut conn = db.lock().unwrap();
        let code = auth::issue(&conn)?;
        auth::pair(&mut conn, &code, "PC")?
    };
    {
        let mut conn = db.lock().unwrap();
        let err = crate::activity::create_activity(
            &mut conn,
            crate::activity::CreateActivityInput {
                session_id: temp_id.to_owned(),
                source_message_id: None,
                title: "Blocked".to_owned(),
                goal: "Should fail".to_owned(),
                done_criteria: String::new(),
                constraints: vec![],
                auth_scope: json!({}),
                device_id: dev_id,
                prompt: "do work".to_owned(),
                workspace: None,
                resume_thread_id: None,
                budget_max_runs: 1,
                notify_on_complete: true,
            },
        );
        assert!(err.is_err());
    }

    // Deleting temporary session cascades messages.
    let del = http
        .delete(format!("{base}/v1/sessions/{temp_id}"))
        .bearer_auth(&owner)
        .send()
        .await?;
    assert_eq!(del.status(), 200);
    let remaining: i64 = db.lock().unwrap().query_row(
        "SELECT COUNT(1) FROM messages WHERE session_id = ?1",
        [temp_id],
        |r| r.get(0),
    )?;
    assert_eq!(remaining, 0);

    // Clear main session advances cleared_before_seq.
    let main_msg = http
        .post(format!("{base}/v1/sessions/main/messages"))
        .bearer_auth(&owner)
        .json(&json!({ "request_id": "m1", "text": "hello main" }))
        .send()
        .await?;
    assert_eq!(main_msg.status(), 200);
    let cleared: Value = http
        .post(format!("{base}/v1/sessions/main/clear"))
        .bearer_auth(&owner)
        .send()
        .await?
        .json()
        .await?;
    assert!(cleared["cleared_before_seq"].as_i64().unwrap() >= 2);
    Ok(())
}

#[tokio::test]
async fn streaming_sse_idempotency_abort_and_model_unavailable() -> Result<()> {
    let llm: Arc<dyn LlmBackend> =
        Arc::new(MockLlm::new(vec!["第", "一", "段"]).with_delay(Duration::from_millis(20)));
    let (base, owner, _db, _notify) = spawn_test_server(llm).await?;
    let http = reqwest::Client::new();

    // Unavailable explicit model returns 422 model_unavailable.
    let bad_model = http
        .post(format!("{base}/v1/sessions/main/messages"))
        .bearer_auth(&owner)
        .json(&json!({ "request_id": "badm", "text": "hi", "model": "nonexistent" }))
        .send()
        .await?;
    assert_eq!(bad_model.status(), 422);
    let bad_body: Value = bad_model.json().await?;
    assert_eq!(bad_body["error"]["code"], "model_unavailable");

    // Send message and verify idempotency.
    let first: Value = http
        .post(format!("{base}/v1/sessions/main/messages"))
        .bearer_auth(&owner)
        .json(&json!({ "request_id": "idem-1", "text": "stream test" }))
        .send()
        .await?
        .json()
        .await?;
    let second: Value = http
        .post(format!("{base}/v1/sessions/main/messages"))
        .bearer_auth(&owner)
        .json(&json!({ "request_id": "idem-1", "text": "stream test" }))
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(
        first["assistant_message"]["id"],
        second["assistant_message"]["id"]
    );

    // Same request_id with different text returns 409.
    assert_eq!(
        http.post(format!("{base}/v1/sessions/main/messages"))
            .bearer_auth(&owner)
            .json(&json!({ "request_id": "idem-1", "text": "DIFFERENT" }))
            .send()
            .await?
            .status(),
        409
    );

    // Subscribe to SSE and verify snapshot -> delta -> done.
    let msg_id = first["assistant_message"]["id"].as_str().unwrap();
    let sse_text = http
        .get(format!("{base}/v1/sessions/main/messages/{msg_id}/stream"))
        .bearer_auth(&owner)
        .send()
        .await?
        .text()
        .await?;
    assert!(sse_text.contains("event: snapshot"));
    assert!(sse_text.contains("event: done"));
    assert!(sse_text.contains("第一段"));

    // Verify after_change catch-up returns updated message.
    let page: Value = http
        .get(format!("{base}/v1/sessions/main/messages?after_change=0"))
        .bearer_auth(&owner)
        .send()
        .await?
        .json()
        .await?;
    let msgs = page["messages"].as_array().unwrap();
    assert!(
        msgs.iter()
            .any(|m| m["id"] == msg_id && m["status"] == "completed")
    );

    // Abort flow on a slower generation.
    let slow_llm: Arc<dyn LlmBackend> = Arc::new(
        MockLlm::new(vec!["part1", "part2", "part3", "part4"])
            .with_delay(Duration::from_millis(80)),
    );
    let (base2, owner2, _db2, _n2) = spawn_test_server(slow_llm).await?;
    let resp: Value = http
        .post(format!("{base2}/v1/sessions/main/messages"))
        .bearer_auth(&owner2)
        .json(&json!({ "request_id": "abort-1", "text": "slow" }))
        .send()
        .await?
        .json()
        .await?;
    let slow_id = resp["assistant_message"]["id"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;
    let aborted: Value = http
        .post(format!("{base2}/v1/sessions/main/messages/{slow_id}/abort"))
        .bearer_auth(&owner2)
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(aborted["status"], "aborted");
    Ok(())
}

#[tokio::test]
async fn p2c_activity_lifecycle_approval_dedup_report_and_legacy() -> Result<()> {
    let tool_call = ToolCall {
        id: "call_del_1".to_owned(),
        kind: "function".to_owned(),
        function: ToolFunctionCall {
            name: "delegate_activity".to_owned(),
            arguments: json!({
                "device_id": "home-pc",
                "workspace": "/projects/save",
                "title": "检查存档问题",
                "goal": "定位并修复重复提交",
                "done_criteria": "定位问题并说明结果",
                "prompt": "检查并修复存档逻辑",
                "notify_on_complete": true
            })
            .to_string(),
        },
    };
    let llm: Arc<dyn LlmBackend> = Arc::new(
        MockLlm::new(vec!["好，我去查一下，完成后告诉你。"])
            .with_tool_call(tool_call)
            .with_goal_decision(GoalDecision::Done {
                summary: "已定位并修复重复提交".to_owned(),
            }),
    );
    let (base, owner, db, _notify) = spawn_test_server(llm.clone()).await?;
    let http = reqwest::Client::new();

    // Pair device and create a legacy orphan P1 task first.
    let (dev_id, _) = {
        let mut conn = db.lock().unwrap();
        let code = auth::issue(&conn)?;
        let (id, tok) = auth::pair(&mut conn, &code, "Home PC")?;
        conn.execute("UPDATE devices SET id = 'home-pc' WHERE id = ?1", [&id])?;
        let id = "home-pc".to_owned();
        store::submit(&conn, "legacy-req", &id, "旧版P1独立任务")?;
        (id, tok)
    };

    // Issue a client WITHOUT approve scope to verify scope enforcement on approval response.
    let no_approve_token = {
        let mut conn = db.lock().unwrap();
        let (code, _, _) = auth::issue_client(&conn, &["chat".to_owned(), "activity".to_owned()])?;
        let (_, tok) = auth::pair_client(&mut conn, &code, "Viewer")?;
        tok
    };

    // Send chat message that delegates via tool call.
    let send: Value = http
        .post(format!("{base}/v1/sessions/main/messages"))
        .bearer_auth(&owner)
        .json(&json!({ "request_id": "del-msg-1", "text": "帮我检查存档问题" }))
        .send()
        .await?
        .json()
        .await?;
    let asst_id = send["assistant_message"]["id"].as_str().unwrap();

    // Wait for generation to finish linking the activity.
    tokio::time::sleep(Duration::from_millis(120)).await;
    let msgs_page: Value = http
        .get(format!("{base}/v1/sessions/main/messages?after_change=0"))
        .bearer_auth(&owner)
        .send()
        .await?
        .json()
        .await?;
    let asst = msgs_page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == asst_id)
        .unwrap();
    let act_id = asst["activity_id"].as_str().unwrap().to_owned();

    // Verify legacy orphan P1 task appears in activity list without fabricating main chat messages.
    let act_list: Value = http
        .get(format!("{base}/v1/activities"))
        .bearer_auth(&owner)
        .send()
        .await?
        .json()
        .await?;
    assert!(
        act_list["activities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["is_legacy"] == true)
    );

    // Simulate node picking up the delegated task and emitting an Approval.
    let (task_id, run_id) = {
        let mut conn = db.lock().unwrap();
        // Cancel legacy task so sync picks up the delegated task next.
        conn.execute(
            "UPDATE tasks SET state = 'cancelled' WHERE request_id = 'legacy-req'",
            [],
        )?;
        let sync1 = store::sync(
            &mut conn,
            &dev_id,
            SyncRequest {
                version: VERSION,
                instance_id: "pc1".into(),
                capabilities: vec![
                    "managed".into(),
                    "history".into(),
                    "approval".into(),
                    "steer".into(),
                    "interrupt".into(),
                ],
                active_run: None,
                events: vec![],
                workspaces: vec![],
                threads: None,
                thread_reads: vec![],
            },
        )?;
        let job = sync1.job.unwrap();
        let sync2 = store::sync(
            &mut conn,
            &dev_id,
            SyncRequest {
                version: VERSION,
                instance_id: "pc1".into(),
                capabilities: vec![
                    "managed".into(),
                    "approval".into(),
                    "steer".into(),
                    "interrupt".into(),
                ],
                active_run: Some(job.run_id.clone()),
                events: vec![
                    Envelope {
                        task_id: job.task_id.clone(),
                        run_id: job.run_id.clone(),
                        seq: 1,
                        event: Event::Started {
                            thread_id: "th1".into(),
                        },
                    },
                    Envelope {
                        task_id: job.task_id.clone(),
                        run_id: job.run_id.clone(),
                        seq: 2,
                        event: Event::Approval {
                            approval_id: "ap1".into(),
                            details: json!({ "command": "cargo test" }),
                            expires_at: now() + 120,
                        },
                    },
                ],
                workspaces: vec![],
                threads: None,
                thread_reads: vec![],
            },
        )?;
        assert_eq!(sync2.ack, 2);
        (job.task_id, job.run_id)
    };

    reconciler::reconcile_once(&db, &llm).await?;
    let detail: Value = http
        .get(format!("{base}/v1/activities/{act_id}"))
        .bearer_auth(&owner)
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(detail["state"], "needs_attention");
    assert_eq!(detail["pending"][0]["approval_id"], "ap1");

    // Client without approve scope gets 403.
    assert_eq!(
        http.post(format!("{base}/v1/activities/{act_id}/actions"))
            .bearer_auth(&no_approve_token)
            .json(&json!({
                "request_id": "ap-deny-scope",
                "action": { "type": "respond", "approval_id": "ap1", "allow": true }
            }))
            .send()
            .await?
            .status(),
        403
    );

    // Owner approval succeeds.
    assert_eq!(
        http.post(format!("{base}/v1/activities/{act_id}/actions"))
            .bearer_auth(&owner)
            .json(&json!({
                "request_id": "ap-ok",
                "action": { "type": "respond", "approval_id": "ap1", "allow": true }
            }))
            .send()
            .await?
            .status(),
        200
    );

    // Finish task cleanly and run reconciler TWICE to prove report deduplication.
    {
        let mut conn = db.lock().unwrap();
        store::sync(
            &mut conn,
            &dev_id,
            SyncRequest {
                version: VERSION,
                instance_id: "pc1".into(),
                capabilities: vec!["managed".into(), "approval".into()],
                active_run: Some(run_id.clone()),
                events: vec![
                    Envelope {
                        task_id: task_id.clone(),
                        run_id: run_id.clone(),
                        seq: 3,
                        event: Event::Output {
                            text: "fixed duplicate submit".into(),
                        },
                    },
                    Envelope {
                        task_id,
                        run_id,
                        seq: 4,
                        event: Event::Finished {
                            status: Outcome::Completed,
                            message: "ok".into(),
                        },
                    },
                ],
                workspaces: vec![],
                threads: None,
                thread_reads: vec![],
            },
        )?;
    }

    reconciler::reconcile_once(&db, &llm).await?;
    reconciler::reconcile_once(&db, &llm).await?;

    let final_detail: Value = http
        .get(format!("{base}/v1/activities/{act_id}"))
        .bearer_auth(&owner)
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(final_detail["state"], "completed");
    assert_eq!(final_detail["summary"], "已定位并修复重复提交");

    // Exactly ONE report message delivered back into main session.
    let report_count: i64 = db.lock().unwrap().query_row(
        "SELECT COUNT(1) FROM messages WHERE session_id = 'main' AND request_id LIKE 'report:%'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(report_count, 1);
    Ok(())
}

#[tokio::test]
async fn p2c_multi_step_continuation_respects_budget_and_halts_on_interrupt() -> Result<()> {
    let llm: Arc<dyn LlmBackend> = Arc::new(MockLlm::new(vec!["ok"]).with_goal_decision(
        GoalDecision::Continue {
            next_prompt: "step 2 work".to_owned(),
            summary: "继续第二步".to_owned(),
        },
    ));
    let (_base, _owner, db, _notify) = spawn_test_server(llm.clone()).await?;
    let dev_id = {
        let mut conn = db.lock().unwrap();
        let code = auth::issue(&conn)?;
        let (id, _) = auth::pair(&mut conn, &code, "PC")?;
        let detail = crate::activity::create_activity(
            &mut conn,
            crate::activity::CreateActivityInput {
                session_id: "main".to_owned(),
                source_message_id: None,
                title: "多步任务".to_owned(),
                goal: "完成全部步骤".to_owned(),
                done_criteria: "全部完成".to_owned(),
                constraints: vec![],
                auth_scope: json!({ "stop_auto_advance": false }),
                device_id: id.clone(),
                prompt: "step 1 work".to_owned(),
                workspace: None,
                resume_thread_id: None,
                budget_max_runs: 2,
                notify_on_complete: true,
            },
        )?;
        // Dispatch and complete step 1.
        let job = store::sync(
            &mut conn,
            &id,
            SyncRequest {
                version: VERSION,
                instance_id: "pc1".into(),
                capabilities: vec!["managed".into()],
                active_run: None,
                events: vec![],
                workspaces: vec![],
                threads: None,
                thread_reads: vec![],
            },
        )?
        .job
        .unwrap();
        store::sync(
            &mut conn,
            &id,
            SyncRequest {
                version: VERSION,
                instance_id: "pc1".into(),
                capabilities: vec!["managed".into()],
                active_run: Some(job.run_id.clone()),
                events: vec![Envelope {
                    task_id: job.task_id,
                    run_id: job.run_id,
                    seq: 1,
                    event: Event::Finished {
                        status: Outcome::Completed,
                        message: "step1 done".into(),
                    },
                }],
                workspaces: vec![],
                threads: None,
                thread_reads: vec![],
            },
        )?;
        let _ = detail;
        id
    };

    reconciler::reconcile_once(&db, &llm).await?;
    // Step 2 should have been enqueued under the SAME activity!
    let (runs_used, step_count): (i64, i64) = {
        let conn = db.lock().unwrap();
        let ru: i64 = conn.query_row("SELECT runs_used FROM activities", [], |r| r.get(0))?;
        let sc: i64 = conn.query_row("SELECT COUNT(1) FROM activity_runs", [], |r| r.get(0))?;
        (ru, sc)
    };
    assert_eq!(runs_used, 2);
    assert_eq!(step_count, 2);

    // Complete step 2 -> budget exhausted (2/2), so MUST NOT enqueue step 3.
    {
        let mut conn = db.lock().unwrap();
        let job2 = store::sync(
            &mut conn,
            &dev_id,
            SyncRequest {
                version: VERSION,
                instance_id: "pc1".into(),
                capabilities: vec!["managed".into()],
                active_run: None,
                events: vec![],
                workspaces: vec![],
                threads: None,
                thread_reads: vec![],
            },
        )?
        .job
        .unwrap();
        store::sync(
            &mut conn,
            &dev_id,
            SyncRequest {
                version: VERSION,
                instance_id: "pc1".into(),
                capabilities: vec!["managed".into()],
                active_run: Some(job2.run_id.clone()),
                events: vec![Envelope {
                    task_id: job2.task_id,
                    run_id: job2.run_id,
                    seq: 1,
                    event: Event::Finished {
                        status: Outcome::Interrupted,
                        message: "stopped".into(),
                    },
                }],
                workspaces: vec![],
                threads: None,
                thread_reads: vec![],
            },
        )?;
    }

    reconciler::reconcile_once(&db, &llm).await?;
    let (state, step_count_after): (String, i64) = {
        let conn = db.lock().unwrap();
        let st: String = conn.query_row("SELECT state FROM activities", [], |r| r.get(0))?;
        let sc: i64 = conn.query_row("SELECT COUNT(1) FROM activity_runs", [], |r| r.get(0))?;
        (st, sc)
    };
    assert_eq!(state, "interrupted");
    assert_eq!(step_count_after, 2);
    Ok(())
}

#[tokio::test]
async fn codex_history_list_read_and_resume_guard() -> Result<()> {
    let llm: Arc<dyn LlmBackend> = Arc::new(MockLlm::new(vec!["ok"]));
    let (base, owner, db, _notify) = spawn_test_server(llm).await?;
    let http = reqwest::Client::new();

    // Pair node with history + resume capabilities and sync two authorized workspaces + threads.
    let (dev_id, dev_token) = {
        let mut conn = db.lock().unwrap();
        let code = auth::issue(&conn)?;
        auth::pair(&mut conn, &code, "MultiRoot PC")?
    };
    let roots = || {
        vec![
            WorkspaceInfo {
                path: r"S:\Projects\wireyn".into(),
                name: "wireyn".into(),
            },
            WorkspaceInfo {
                path: r"S:\Projects\other".into(),
                name: "other".into(),
            },
        ]
    };
    let idle_thread = ExternalThreadSummary {
        thread_id: "th-idle".into(),
        title: "重构存档逻辑".into(),
        preview: "排查重复提交".into(),
        cwd: r"S:\Projects\wireyn".into(),
        updated_at: now() - 3600,
        created_at: now() - 7200,
        originator: "Codex Desktop".into(),
        model: Some("gpt-5".into()),
        git_branch: Some("main".into()),
        status: "notLoaded".into(),
        active_warning: false,
    };
    let active_thread = ExternalThreadSummary {
        thread_id: "th-active".into(),
        title: "桌面正在跑的任务".into(),
        preview: "正在运行".into(),
        cwd: r"S:\Projects\other".into(),
        updated_at: now(),
        created_at: now() - 60,
        originator: "Codex Desktop".into(),
        model: None,
        git_branch: None,
        status: "loaded".into(),
        active_warning: true,
    };
    {
        let mut conn = db.lock().unwrap();
        store::sync(
            &mut conn,
            &dev_id,
            SyncRequest {
                version: VERSION,
                instance_id: "pc-mr".into(),
                capabilities: vec![
                    "managed".into(),
                    "history".into(),
                    "resume".into(),
                    "approval".into(),
                ],
                active_run: None,
                events: vec![],
                workspaces: roots(),
                threads: Some(vec![idle_thread.clone(), active_thread.clone()]),
                thread_reads: vec![],
            },
        )?;
    }

    // List devices includes workspaces.
    let devs: Value = http
        .get(format!("{base}/v1/devices"))
        .bearer_auth(&owner)
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(devs[0]["workspaces"].as_array().unwrap().len(), 2);

    // Filter threads by cwd and keyword.
    let filtered: Value = http
        .get(format!(
            "{base}/v1/devices/{dev_id}/threads?cwd=S%3A%5CProjects%5Cwireyn&q=%E5%AD%98%E6%A1%A3"
        ))
        .bearer_auth(&owner)
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(filtered["threads"].as_array().unwrap().len(), 1);
    assert_eq!(filtered["threads"][0]["thread_id"], "th-idle");

    // On-demand read round-trip via simulated /v1/sync responder.
    let http_node = reqwest::Client::new();
    let base_c = base.clone();
    let dev_tok_c = dev_token.clone();
    let idle_c = idle_thread.clone();
    let responder = tokio::spawn(async move {
        for _ in 0..20 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let resp: SyncResponse = http_node
                .post(format!("{base_c}/v1/sync"))
                .bearer_auth(&dev_tok_c)
                .json(&SyncRequest {
                    version: VERSION,
                    instance_id: "pc-mr".into(),
                    capabilities: vec!["managed".into(), "history".into(), "resume".into()],
                    active_run: None,
                    events: vec![],
                    workspaces: roots(),
                    threads: None,
                    thread_reads: vec![],
                })
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if let Some(read_req) = resp.thread_reads.first() {
                http_node
                    .post(format!("{base_c}/v1/sync"))
                    .bearer_auth(&dev_tok_c)
                    .json(&SyncRequest {
                        version: VERSION,
                        instance_id: "pc-mr".into(),
                        capabilities: vec!["managed".into(), "history".into(), "resume".into()],
                        active_run: None,
                        events: vec![],
                        workspaces: roots(),
                        threads: None,
                        thread_reads: vec![ThreadReadResult {
                            request_id: read_req.request_id.clone(),
                            thread_id: read_req.thread_id.clone(),
                            detail: Some(ExternalThreadDetail {
                                summary: idle_c.clone(),
                                turns: vec![ExternalThreadTurn {
                                    turn_id: "turn-1".into(),
                                    status: "completed".into(),
                                    items: vec![ExternalThreadItem {
                                        role: "assistant".into(),
                                        text: "历史回复内容".into(),
                                    }],
                                }],
                                truncated: false,
                            }),
                            error: None,
                        }],
                    })
                    .send()
                    .await
                    .unwrap();
                break;
            }
        }
    });

    let detail: Value = http
        .get(format!("{base}/v1/devices/{dev_id}/threads/th-idle"))
        .bearer_auth(&owner)
        .send()
        .await?
        .json()
        .await?;
    responder.await?;
    assert_eq!(detail["turns"][0]["items"][0]["text"], "历史回复内容");

    // Active thread guard: 409 thread_possibly_active without force_if_active.
    let blocked = http
        .post(format!(
            "{base}/v1/devices/{dev_id}/threads/th-active/resume"
        ))
        .bearer_auth(&owner)
        .json(&json!({ "request_id": "res-act-1", "prompt": "continue" }))
        .send()
        .await?;
    assert_eq!(blocked.status(), 409);
    let blocked_json: Value = blocked.json().await?;
    assert_eq!(blocked_json["error"]["code"], "thread_possibly_active");

    // Temporary session cannot resume persistent Codex threads.
    let temp: Value = http
        .post(format!("{base}/v1/sessions"))
        .bearer_auth(&owner)
        .json(&json!({ "mode": "temporary" }))
        .send()
        .await?
        .json()
        .await?;
    let temp_id = temp["id"].as_str().unwrap();
    let temp_res = http
        .post(format!("{base}/v1/devices/{dev_id}/threads/th-idle/resume"))
        .bearer_auth(&owner)
        .json(&json!({ "request_id": "res-temp", "prompt": "hi", "session_id": temp_id }))
        .send()
        .await?;
    assert_eq!(temp_res.status(), 409);

    // Force resuming creates an Activity + P1 job carrying workspace and resume_thread_id.
    let forced = http
        .post(format!(
            "{base}/v1/devices/{dev_id}/threads/th-active/resume"
        ))
        .bearer_auth(&owner)
        .json(&json!({
            "request_id": "res-act-ok",
            "prompt": "接着排查",
            "force_if_active": true
        }))
        .send()
        .await?;
    assert_eq!(forced.status(), 200);
    let forced_json: Value = forced.json().await?;
    assert!(forced_json["id"].as_str().is_some());

    let job = {
        let mut conn = db.lock().unwrap();
        store::sync(
            &mut conn,
            &dev_id,
            SyncRequest {
                version: VERSION,
                instance_id: "pc-mr".into(),
                capabilities: vec!["managed".into(), "history".into(), "resume".into()],
                active_run: None,
                events: vec![],
                workspaces: roots(),
                threads: None,
                thread_reads: vec![],
            },
        )?
        .job
        .unwrap()
    };
    assert_eq!(job.workspace.as_deref(), Some(r"S:\Projects\other"));
    assert_eq!(job.resume_thread_id.as_deref(), Some("th-active"));
    Ok(())
}

#[tokio::test]
async fn healthz_is_accessible_without_auth() -> Result<()> {
    let llm = Arc::new(MockLlm::new(vec!["ok"]));
    let (base, _owner, _db, _notify) = spawn_test_server(llm).await?;
    let resp = reqwest::Client::new()
        .get(format!("{base}/healthz"))
        .send()
        .await?;
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await?;
    assert_eq!(body, json!({ "status": "ok" }));
    Ok(())
}

#[tokio::test]
async fn model_config_crud_persistence_scope_and_probe_key_isolation() -> Result<()> {
    let llm = Arc::new(MockLlm::new(vec!["ok"]));
    let last_probe = llm.last_probe.clone();
    let (base, owner, db, _notify) = spawn_test_server(llm).await?;
    let http = reqwest::Client::new();

    // Create a chat-only client and a clients:manage client.
    let chat_pair_code: Value = http
        .post(format!("{base}/v1/clients/pairing"))
        .bearer_auth(&owner)
        .json(&json!({ "scopes": ["chat"] }))
        .send()
        .await?
        .json()
        .await?;
    let chat_token: String = http
        .post(format!("{base}/v1/clients/pair"))
        .json(&json!({ "code": chat_pair_code["code"], "name": "chat-only" }))
        .send()
        .await?
        .json::<Value>()
        .await?["token"]
        .as_str()
        .unwrap()
        .to_owned();

    let admin_pair_code: Value = http
        .post(format!("{base}/v1/clients/pairing"))
        .bearer_auth(&owner)
        .json(&json!({ "scopes": ["chat", "clients:manage"] }))
        .send()
        .await?
        .json()
        .await?;
    let admin_token: String = http
        .post(format!("{base}/v1/clients/pair"))
        .json(&json!({ "code": admin_pair_code["code"], "name": "admin-web" }))
        .send()
        .await?
        .json::<Value>()
        .await?["token"]
        .as_str()
        .unwrap()
        .to_owned();

    // chat-only client is forbidden from managing or probing model config.
    assert_eq!(
        http.get(format!("{base}/v1/models/config"))
            .bearer_auth(&chat_token)
            .send()
            .await?
            .status(),
        403
    );
    assert_eq!(
        http.put(format!("{base}/v1/models/config"))
            .bearer_auth(&chat_token)
            .json(&json!({ "base_url": "https://api.example.com/v1", "models": ["m1"] }))
            .send()
            .await?
            .status(),
        403
    );
    assert_eq!(
        http.post(format!("{base}/v1/models/probe"))
            .bearer_auth(&chat_token)
            .json(&json!({ "base_url": "https://api.example.com/v1" }))
            .send()
            .await?
            .status(),
        403
    );

    // Save config with secret key; verify raw key is never returned.
    let saved_text = http
        .put(format!("{base}/v1/models/config"))
        .bearer_auth(&admin_token)
        .json(&json!({
            "base_url": "https://llm-a.example.com/v1/",
            "api_key": "sk-super-secret-value",
            "models": ["alpha", "beta", "alpha"],
            "default_model": "beta"
        }))
        .send()
        .await?
        .text()
        .await?;
    assert!(!saved_text.contains("sk-super-secret-value"));
    let saved: Value = serde_json::from_str(&saved_text)?;
    assert_eq!(saved["source"], "db");
    assert_eq!(saved["configured"], true);
    assert_eq!(saved["has_api_key"], true);
    assert_eq!(saved["base_url"], "https://llm-a.example.com/v1");
    assert_eq!(saved["default_model"], "beta");

    // GET /v1/models immediately reflects the live update.
    let models_resp: Value = http
        .get(format!("{base}/v1/models"))
        .bearer_auth(&chat_token)
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(models_resp["default_model"], "beta");
    assert_eq!(models_resp["models"].as_array().unwrap().len(), 2);

    // Probe same base_url reuses saved key.
    let probe_same: Value = http
        .post(format!("{base}/v1/models/probe"))
        .bearer_auth(&admin_token)
        .json(&json!({ "base_url": "https://llm-a.example.com/v1/", "use_saved_key": true }))
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(probe_same["ok"], true);
    assert_eq!(
        *last_probe.lock().unwrap(),
        Some((
            "https://llm-a.example.com/v1".to_owned(),
            Some("sk-super-secret-value".to_owned())
        ))
    );

    // Probe different base_url must NOT leak saved key.
    let _probe_other: Value = http
        .post(format!("{base}/v1/models/probe"))
        .bearer_auth(&admin_token)
        .json(&json!({ "base_url": "https://evil.example.com/v1", "use_saved_key": true }))
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(
        *last_probe.lock().unwrap(),
        Some(("https://evil.example.com/v1".to_owned(), None))
    );

    // Empty api_key preserves saved key.
    let preserved: Value = http
        .put(format!("{base}/v1/models/config"))
        .bearer_auth(&admin_token)
        .json(&json!({
            "base_url": "https://llm-a.example.com/v1",
            "api_key": "",
            "models": ["alpha"],
            "default_model": "alpha"
        }))
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(preserved["has_api_key"], true);
    assert_eq!(preserved["default_model"], "alpha");

    // Reloading from SQLite restores persisted config cleanly.
    {
        let conn = db.lock().unwrap();
        let reloaded = llm::LlmConfig::load_from_db_or_env(&conn);
        assert_eq!(reloaded.source, "db");
        assert!(reloaded.has_api_key());
        assert_eq!(reloaded.available_ids(), vec!["alpha"]);
        assert_eq!(reloaded.default_model(None).as_deref(), Some("alpha"));
    }

    // clear_api_key removes saved secret.
    let cleared: Value = http
        .put(format!("{base}/v1/models/config"))
        .bearer_auth(&admin_token)
        .json(&json!({
            "base_url": "https://llm-a.example.com/v1",
            "clear_api_key": true,
            "models": ["alpha"],
            "default_model": "alpha"
        }))
        .send()
        .await?
        .json()
        .await?;
    assert_eq!(cleared["has_api_key"], false);
    Ok(())
}
