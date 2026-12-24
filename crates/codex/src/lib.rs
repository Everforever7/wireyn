use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{ChildStdin, ChildStdout, Command as Process};
use tokio::sync::mpsc::{Receiver, Sender};
use tokio::time::{interval, timeout};
use uuid::Uuid;
use wireyn_protocol::{Action, Command, Event, Job, Outcome, now};

const APPROVAL_SECONDS: i64 = 300;
const COMMAND: &str = "item/commandExecution/requestApproval";
const FILE: &str = "item/fileChange/requestApproval";

struct Rpc {
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
    early: VecDeque<Value>,
    next_id: u64,
}

impl Rpc {
    async fn write(&mut self, message: Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(&message)?;
        bytes.push(b'\n');
        timeout(Duration::from_secs(5), self.stdin.write_all(&bytes))
            .await
            .context("Codex stdin stalled")??;
        Ok(())
    }

    async fn read(&mut self) -> Result<Value> {
        let line = self
            .stdout
            .next_line()
            .await
            .context("reading Codex stdout")?
            .context("Codex disconnected before turn completion")?;
        serde_json::from_str(&line).context("invalid Codex JSON line")
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<u64> {
        let id = self.next_id;
        self.next_id += 1;
        self.write(json!({"id":id, "method":method, "params":params}))
            .await?;
        Ok(id)
    }

    async fn start(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = self.request(method, params).await?;
        timeout(Duration::from_secs(60), async {
            loop {
                let mut msg = self.read().await?;
                // Server requests have their own ID space. A fast turn may even
                // finish before the turn/start response supplies its ID.
                if msg.get("method").is_none() && msg["id"] == id {
                    if let Some(error) = msg.get("error") {
                        bail!("{method} failed: {error}");
                    }
                    return msg
                        .get_mut("result")
                        .map(Value::take)
                        .with_context(|| format!("missing {method} result"));
                }
                if method == "turn/start" {
                    self.early.push_back(msg);
                } else if msg.get("id").is_some() && msg.get("method").is_some() {
                    self.reject(&msg).await?;
                }
            }
        })
        .await
        .with_context(|| format!("{method} timed out"))?
    }

    async fn decide(&mut self, id: &Value, allow: bool) -> Result<()> {
        let decision = if allow { "accept" } else { "decline" };
        self.write(json!({"id":id, "result":{"decision":decision}}))
            .await
    }

    async fn reject(&mut self, msg: &Value) -> Result<()> {
        match msg["method"].as_str() {
            Some(COMMAND | FILE) => self.decide(&msg["id"], false).await,
            _ => {
                self.write(json!({"id":msg["id"], "error":{
                    "code":-32601, "message":"Unsupported Codex server request"
                }}))
                .await
            }
        }
    }
}

struct Approval {
    rpc_id: Value,
    expires_at: i64,
}

struct Turn {
    thread: String,
    id: String,
    pending: HashMap<String, Approval>,
    streamed: HashSet<String>,
    controls: HashMap<u64, &'static str>,
    events: Sender<Event>,
}

impl Turn {
    async fn resolve(&mut self, rpc: &mut Rpc, key: String, decision: Option<bool>) -> Result<()> {
        let Some(approval) = self.pending.remove(&key) else {
            return Ok(());
        };
        // None means Codex already withdrew the request.
        if let Some(allow) = decision {
            rpc.decide(&approval.rpc_id, allow && now() < approval.expires_at)
                .await?;
        }
        self.events
            .send(Event::Resolved { approval_id: key })
            .await?;
        Ok(())
    }

    async fn action(&mut self, rpc: &mut Rpc, command: Command) -> Result<()> {
        let (method, params) = match command {
            Command::Respond { approval_id, allow } => {
                return self.resolve(rpc, approval_id, Some(allow)).await;
            }
            Command::Steer { text, turn_id } if turn_id == self.id => (
                "turn/steer",
                json!({"threadId":self.thread, "expectedTurnId":self.id, "input":input(&text)}),
            ),
            Command::Interrupt { turn_id } if turn_id == self.id => (
                "turn/interrupt",
                json!({"threadId":self.thread, "turnId":self.id}),
            ),
            _ => return Ok(()),
        };
        let id = rpc.request(method, params).await?;
        self.controls.insert(id, method);
        Ok(())
    }

    async fn receive(&mut self, rpc: &mut Rpc, msg: Value) -> Result<Option<Event>> {
        let Some(method) = msg["method"].as_str() else {
            if let Some(name) = msg["id"].as_u64().and_then(|id| self.controls.remove(&id))
                && let Some(error) = msg.get("error")
            {
                self.events
                    .send(Event::Notice {
                        text: format!("{name}: {error}"),
                    })
                    .await?;
            }
            return Ok(None);
        };
        let p = &msg["params"];
        let same_thread = p["threadId"] == self.thread.as_str();
        let same_turn = same_thread && p["turnId"] == self.id.as_str();
        if let Some(id) = msg.get("id") {
            if same_turn && matches!(method, COMMAND | FILE) {
                ensure!(id.is_string() || id.is_i64(), "invalid approval request ID");
                if !self.pending.values().any(|a| a.rpc_id == *id) {
                    let approval_id = Uuid::new_v4().to_string();
                    let expires_at = now() + APPROVAL_SECONDS;
                    self.pending.insert(
                        approval_id.clone(),
                        Approval {
                            rpc_id: id.clone(),
                            expires_at,
                        },
                    );
                    self.events
                        .send(Event::Approval {
                            approval_id,
                            expires_at,
                            details: json!({"method":method, "params":p}),
                        })
                        .await?;
                }
            } else {
                rpc.reject(&msg).await?;
            }
            return Ok(None);
        }
        match method {
            "serverRequest/resolved" if same_thread => {
                let key = self
                    .pending
                    .iter()
                    .find(|(_, a)| a.rpc_id == p["requestId"])
                    .map(|(key, _)| key.clone());
                if let Some(key) = key {
                    self.resolve(rpc, key, None).await?;
                }
            }
            "item/agentMessage/delta" if same_turn => {
                if let Some(delta) = p["delta"].as_str().filter(|s| !s.is_empty()) {
                    if let Some(id) = p["itemId"].as_str() {
                        self.streamed.insert(id.to_owned());
                    }
                    self.events
                        .send(Event::Output {
                            text: delta.to_owned(),
                        })
                        .await?;
                }
            }
            "item/completed" if same_turn && p["item"]["type"] == "agentMessage" => {
                let item = &p["item"];
                if !item["id"]
                    .as_str()
                    .is_some_and(|id| self.streamed.remove(id))
                    && let Some(text) = item["text"].as_str().filter(|s| !s.is_empty())
                {
                    self.events
                        .send(Event::Output {
                            text: text.to_owned(),
                        })
                        .await?;
                }
            }
            "turn/completed" if same_thread && p["turn"]["id"] == self.id.as_str() => {
                let turn = &p["turn"];
                let status = match turn["status"].as_str() {
                    Some("completed") => Outcome::Completed,
                    Some("failed") => Outcome::Failed,
                    Some("interrupted") => Outcome::Interrupted,
                    _ => bail!("unrecognized Codex turn status: {}", turn["status"]),
                };
                let message = turn["error"]["message"]
                    .as_str()
                    .or_else(|| turn["status"].as_str())
                    .unwrap_or_default()
                    .to_owned();
                return Ok(Some(Event::Finished { status, message }));
            }
            _ => {}
        }
        Ok(None)
    }

    async fn drive(
        &mut self,
        rpc: &mut Rpc,
        job: &Job,
        actions: &mut Receiver<Action>,
    ) -> Result<Event> {
        let mut seen = HashSet::new();
        let mut tick = interval(Duration::from_millis(250));
        loop {
            ensure!(
                !actions.is_closed() && !self.events.is_closed(),
                "node disconnected"
            );
            let msg = if let Some(msg) = rpc.early.pop_front() {
                msg
            } else {
                tokio::select! {
                    _ = self.events.closed() => bail!("event channel closed"),
                    _ = tick.tick() => {
                        let expired: Vec<_> = self.pending.iter()
                            .filter(|(_, a)| a.expires_at <= now())
                            .map(|(key, _)| key.clone()).collect();
                        for key in expired {
                            self.resolve(rpc, key, Some(false)).await?;
                        }
                        continue;
                    }
                    action = actions.recv() => {
                        let action = action.context("action channel closed")?;
                        ensure!(!actions.is_closed(), "action channel closed");
                        if action.task_id == job.task_id && action.run_id == job.run_id
                            && seen.insert(action.id) {
                            self.action(rpc, action.command).await?;
                        }
                        continue;
                    }
                    msg = rpc.read() => msg?,
                }
            };
            if let Some(done) = self.receive(rpc, msg).await? {
                return Ok(done);
            }
        }
    }
}

fn input(text: &str) -> Value {
    json!([{"type":"text", "text":text, "text_elements":[]}])
}

fn required_id(value: &Value) -> Result<String> {
    Ok(value
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .context("Codex returned an empty or missing ID")?
        .to_owned())
}

async fn check_workspace(started: &Value, root: &std::path::Path) -> Result<()> {
    let cwd = started["cwd"]
        .as_str()
        .context("Codex did not confirm the workspace")?;
    ensure!(
        tokio::fs::canonicalize(cwd).await? == root,
        "Codex changed workspace"
    );
    ensure!(
        started["sandbox"]["type"] == "workspaceWrite",
        "Codex did not confirm workspace-write"
    );
    ensure!(
        started["approvalPolicy"] == "on-request",
        "Codex did not confirm on-request"
    );
    ensure!(
        started["approvalsReviewer"] == "user",
        "Codex did not confirm user review"
    );
    Ok(())
}

fn resolve_codex_bin() -> PathBuf {
    resolve_codex_bin_from(
        std::env::var_os("WIREYN_CODEX_BIN").as_deref(),
        std::env::var_os("PATH").as_deref(),
        std::env::var_os("APPDATA").as_deref(),
    )
}

#[cfg(windows)]
fn npm_native_codex(dir: &std::path::Path) -> Option<PathBuf> {
    let (pkg, triple) = if cfg!(target_arch = "aarch64") {
        ("codex-win32-arm64", "aarch64-pc-windows-msvc")
    } else {
        ("codex-win32-x64", "x86_64-pc-windows-msvc")
    };
    let nested = dir
        .join("node_modules")
        .join("@openai")
        .join("codex")
        .join("node_modules")
        .join("@openai")
        .join(pkg)
        .join("vendor")
        .join(triple)
        .join("bin")
        .join("codex.exe");
    if nested.is_file() {
        return Some(nested);
    }
    let hoisted = dir
        .join("node_modules")
        .join("@openai")
        .join(pkg)
        .join("vendor")
        .join(triple)
        .join("bin")
        .join("codex.exe");
    if hoisted.is_file() {
        return Some(hoisted);
    }
    None
}

fn resolve_codex_bin_from(
    override_bin: Option<&std::ffi::OsStr>,
    path_env: Option<&std::ffi::OsStr>,
    appdata: Option<&std::ffi::OsStr>,
) -> PathBuf {
    if let Some(raw) = override_bin {
        let trimmed = raw.to_string_lossy();
        let trimmed = trimmed.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    {
        if let Some(paths) = path_env {
            for dir in std::env::split_paths(paths) {
                let exe = dir.join("codex.exe");
                if exe.is_file() {
                    return exe;
                }
                let cmd = dir.join("codex.cmd");
                if cmd.is_file()
                    && let Some(native) = npm_native_codex(&dir)
                {
                    return native;
                }
            }
        }
        if let Some(appdata) = appdata {
            let npm_dir = PathBuf::from(appdata).join("npm");
            if let Some(native) = npm_native_codex(&npm_dir) {
                return native;
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (path_env, appdata);
    }
    PathBuf::from("codex")
}

/// Own one app-server process for a single job. Only a confirmed terminal
/// notification yields Finished. The caller records an unknown result on error.
pub async fn run(
    job: Job,
    root: PathBuf,
    mut actions: Receiver<Action>,
    events: Sender<Event>,
) -> Result<()> {
    let root = tokio::fs::canonicalize(root)
        .await
        .context("resolve Codex workspace")?;
    let cwd = root.to_str().context("Codex workspace path is not UTF-8")?;
    ensure!(
        !actions.is_closed() && !events.is_closed(),
        "node disconnected"
    );
    let mut child = Process::new(resolve_codex_bin())
        .arg("app-server")
        // Never pass Wireyn credentials to the model's tools.
        .env_remove("WIREYN_ADMIN_TOKEN")
        .env_remove("WIREYN_NODE_TOKEN")
        .env_remove("WIREYN_PAIRING_CODE")
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .context("start codex app-server")?;
    let mut rpc = Rpc {
        stdin: child.stdin.take().context("missing Codex stdin")?,
        stdout: BufReader::new(child.stdout.take().context("missing Codex stdout")?).lines(),
        early: VecDeque::new(),
        next_id: 1,
    };
    rpc.start(
        "initialize",
        json!({
            "clientInfo":{"name":"wireyn", "title":"Wireyn", "version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":false}
        }),
    )
    .await?;
    rpc.write(json!({"method":"initialized"})).await?;
    let started = rpc
        .start(
            "thread/start",
            json!({
                "cwd":cwd, "sandbox":"workspace-write", "approvalPolicy":"on-request",
                "approvalsReviewer":"user"
            }),
        )
        .await?;
    check_workspace(&started, &root).await?;
    let thread = required_id(&started["thread"]["id"])?;
    events
        .send(Event::Started {
            thread_id: thread.clone(),
        })
        .await?;
    ensure!(
        !actions.is_closed() && !events.is_closed(),
        "node disconnected"
    );
    let result = rpc
        .start(
            "turn/start",
            json!({
                "threadId":thread, "input":input(&job.prompt), "cwd":cwd,
                "approvalPolicy":"on-request", "sandboxPolicy":{"type":"workspaceWrite"}
            }),
        )
        .await?;
    let id = required_id(&result["turn"]["id"])?;
    events
        .send(Event::Turn {
            turn_id: id.clone(),
        })
        .await?;
    let mut turn = Turn {
        thread,
        id,
        events,
        pending: HashMap::new(),
        streamed: HashSet::new(),
        controls: HashMap::new(),
    };
    let result = turn.drive(&mut rpc, &job, &mut actions).await;
    // Deny all outstanding requests before waiting on the node's event queue.
    for approval in turn.pending.values() {
        if rpc.decide(&approval.rpc_id, false).await.is_err() {
            break;
        }
    }
    drop(rpc);
    drop(child);
    for approval_id in turn.pending.into_keys() {
        turn.events.send(Event::Resolved { approval_id }).await?;
    }
    turn.events.send(result?).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn override_bin_takes_precedence() {
        let got = resolve_codex_bin_from(
            Some(std::ffi::OsStr::new("  C:\\custom\\codex.exe  ")),
            None,
            None,
        );
        assert_eq!(got, PathBuf::from("C:\\custom\\codex.exe"));
    }

    #[cfg(windows)]
    #[test]
    fn resolves_npm_nested_and_hoisted_native_codex() {
        let root = std::env::temp_dir().join(format!("wireyn-codex-test-{}", Uuid::new_v4()));
        let npm_dir = root.join("npm");
        let (pkg, triple) = if cfg!(target_arch = "aarch64") {
            ("codex-win32-arm64", "aarch64-pc-windows-msvc")
        } else {
            ("codex-win32-x64", "x86_64-pc-windows-msvc")
        };
        let nested_exe = npm_dir
            .join("node_modules")
            .join("@openai")
            .join("codex")
            .join("node_modules")
            .join("@openai")
            .join(pkg)
            .join("vendor")
            .join(triple)
            .join("bin")
            .join("codex.exe");
        std::fs::create_dir_all(nested_exe.parent().unwrap()).unwrap();
        std::fs::write(&npm_dir.join("codex.cmd"), b"@echo off\n").unwrap();
        std::fs::write(&nested_exe, b"stub").unwrap();

        let path_env = std::env::join_paths([&npm_dir]).unwrap();
        assert_eq!(
            resolve_codex_bin_from(None, Some(&path_env), None),
            nested_exe
        );

        // Hoisted layout fallback via APPDATA/npm when PATH does not contain it.
        std::fs::remove_file(&nested_exe).unwrap();
        let hoisted_exe = npm_dir
            .join("node_modules")
            .join("@openai")
            .join(pkg)
            .join("vendor")
            .join(triple)
            .join("bin")
            .join("codex.exe");
        std::fs::create_dir_all(hoisted_exe.parent().unwrap()).unwrap();
        std::fs::write(&hoisted_exe, b"stub").unwrap();

        assert_eq!(
            resolve_codex_bin_from(None, None, Some(root.as_os_str())),
            hoisted_exe
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
