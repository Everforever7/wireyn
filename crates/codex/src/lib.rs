use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command as Process};
use tokio::sync::mpsc::{Receiver, Sender};
use tokio::time::{interval, timeout};
use uuid::Uuid;
use wireyn_protocol::{
    Action, Command, Event, ExternalThreadDetail, ExternalThreadItem, ExternalThreadSummary,
    ExternalThreadTurn, Job, Outcome, WorkspaceInfo, now,
};

const APPROVAL_SECONDS: i64 = 300;
const ACTIVE_RECENCY_SECONDS: i64 = 120;
const MAX_READ_TURNS: usize = 40;
const MAX_READ_BYTES: usize = 256 * 1024;
const COMMAND: &str = "item/commandExecution/requestApproval";
const FILE: &str = "item/fileChange/requestApproval";

pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(s) = path.to_str() {
            if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{rest}"));
            }
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                return PathBuf::from(rest);
            }
        }
    }
    path.to_path_buf()
}

#[derive(Clone, Debug)]
pub struct AuthorizedRoots {
    /// Canonicalized paths used for security containment checks.
    canonical: Vec<PathBuf>,
    /// Display paths with Windows verbatim prefix stripped.
    display: Vec<PathBuf>,
}

impl AuthorizedRoots {
    pub fn from_env() -> Result<Self> {
        if let Some(raw) = std::env::var_os("WIREYN_ROOTS").filter(|v| !v.is_empty()) {
            let paths: Vec<PathBuf> = std::env::split_paths(&raw)
                .filter(|p| !p.as_os_str().is_empty())
                .collect();
            ensure!(!paths.is_empty(), "WIREYN_ROOTS 不能为空");
            return Self::from_paths(&paths);
        }
        let root = std::env::var_os("WIREYN_ROOT").context("缺少 WIREYN_ROOT 或 WIREYN_ROOTS")?;
        ensure!(!root.is_empty(), "WIREYN_ROOT 不能为空");
        Self::from_paths(&[PathBuf::from(root)])
    }

    pub fn from_paths(paths: &[PathBuf]) -> Result<Self> {
        ensure!(!paths.is_empty(), "至少需要一个授权工作目录");
        let mut canonical = Vec::new();
        let mut display = Vec::new();
        for path in paths {
            let canon = path
                .canonicalize()
                .with_context(|| format!("无法访问授权目录: {}", path.display()))?;
            ensure!(canon.is_dir(), "授权路径必须是目录: {}", path.display());
            if !canonical.iter().any(|existing| existing == &canon) {
                display.push(strip_verbatim_prefix(&canon));
                canonical.push(canon);
            }
        }
        Ok(Self { canonical, display })
    }

    /// Bootstrap only for history RPCs. Never select a task directory here.
    fn history_rpc_dir(&self) -> &Path {
        &self.canonical[0]
    }

    pub fn workspaces(&self) -> Vec<WorkspaceInfo> {
        self.display
            .iter()
            .map(|p| WorkspaceInfo {
                path: p.to_string_lossy().into_owned(),
                name: p
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| p.to_string_lossy().into_owned()),
            })
            .collect()
    }

    pub fn contains(&self, candidate: &Path) -> bool {
        let Ok(canon) = candidate.canonicalize() else {
            return false;
        };
        self.canonical.iter().any(|root| canon.starts_with(root))
    }

    pub fn resolve(&self, requested: Option<&str>) -> Result<PathBuf> {
        let raw = requested
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .context("缺少任务工作目录")?;
        ensure!(Path::new(raw).is_absolute(), "任务工作目录必须是绝对路径");
        let canon = Path::new(raw)
            .canonicalize()
            .with_context(|| format!("无法访问工作目录: {raw}"))?;
        ensure!(canon.is_dir(), "工作目录不是有效目录: {raw}");
        ensure!(
            self.canonical.iter().any(|root| canon.starts_with(root)),
            "工作目录不在节点授权范围内: {raw}"
        );
        Ok(canon)
    }
}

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

async fn spawn_rpc(cwd: &Path) -> Result<(Child, Rpc)> {
    let mut child = Process::new(resolve_codex_bin())
        .arg("app-server")
        // Never pass Wireyn credentials to the model's tools.
        .env_remove("WIREYN_ADMIN_TOKEN")
        .env_remove("WIREYN_NODE_TOKEN")
        .env_remove("WIREYN_PAIRING_CODE")
        .env_remove("WIREYN_CODEX_BIN")
        .current_dir(cwd)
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
    Ok((child, rpc))
}

fn first_line(text: &str, max_chars: usize) -> String {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
        .chars()
        .take(max_chars)
        .collect()
}

pub fn parse_thread_summary(value: &Value) -> Option<ExternalThreadSummary> {
    let thread_id = value["id"].as_str()?.trim();
    let cwd_raw = value["cwd"].as_str()?.trim();
    if thread_id.is_empty() || cwd_raw.is_empty() {
        return None;
    }
    let preview = value["preview"].as_str().unwrap_or("").to_owned();
    let title = value["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            let fallback = first_line(&preview, 80);
            if fallback.is_empty() {
                "未命名会话".to_owned()
            } else {
                fallback
            }
        });
    let updated_at = value["updatedAt"].as_i64().unwrap_or(0);
    let created_at = value["createdAt"].as_i64().unwrap_or(updated_at);
    let status = value["status"]["type"]
        .as_str()
        .unwrap_or("unknown")
        .to_owned();
    let active_warning = status != "notLoaded" || updated_at >= now() - ACTIVE_RECENCY_SECONDS;
    let cwd_clean = strip_verbatim_prefix(Path::new(cwd_raw))
        .to_string_lossy()
        .into_owned();
    Some(ExternalThreadSummary {
        thread_id: thread_id.to_owned(),
        title,
        preview: preview.chars().take(240).collect(),
        cwd: cwd_clean,
        updated_at,
        created_at,
        originator: value["originator"].as_str().unwrap_or("").to_owned(),
        model: value["model"].as_str().map(str::to_owned),
        git_branch: value["gitInfo"]["branch"].as_str().map(str::to_owned),
        status,
        active_warning,
    })
}

fn summarize_item(item: &Value) -> Option<ExternalThreadItem> {
    match item["type"].as_str()? {
        "userMessage" => {
            let mut parts = Vec::new();
            if let Some(arr) = item["content"].as_array() {
                for c in arr {
                    if c["type"] == "text"
                        && let Some(t) = c["text"].as_str()
                    {
                        parts.push(t);
                    }
                }
            }
            let text = parts.join("\n").trim().to_owned();
            (!text.is_empty()).then_some(ExternalThreadItem {
                role: "user".to_owned(),
                text,
            })
        }
        "agentMessage" => {
            let text = item["text"].as_str().unwrap_or("").trim().to_owned();
            (!text.is_empty()).then_some(ExternalThreadItem {
                role: "assistant".to_owned(),
                text,
            })
        }
        "commandExecution" => {
            let cmd = first_line(item["command"].as_str().unwrap_or(""), 120);
            let st = item["status"].as_str().unwrap_or("");
            (!cmd.is_empty()).then_some(ExternalThreadItem {
                role: "tool".to_owned(),
                text: format!("[command {st}] {cmd}"),
            })
        }
        "fileChange" => {
            let st = item["status"].as_str().unwrap_or("");
            Some(ExternalThreadItem {
                role: "tool".to_owned(),
                text: format!("[fileChange {st}]"),
            })
        }
        _ => None,
    }
}

pub fn parse_thread_detail(thread: &Value) -> Result<ExternalThreadDetail> {
    let summary =
        parse_thread_summary(thread).context("invalid Codex thread metadata in thread/read")?;
    let raw_turns = thread["turns"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let mut truncated = false;
    let slice = if raw_turns.len() > MAX_READ_TURNS {
        truncated = true;
        &raw_turns[raw_turns.len() - MAX_READ_TURNS..]
    } else {
        raw_turns
    };

    let mut turns = Vec::new();
    let mut total_bytes = 0usize;
    for turn in slice.iter().rev() {
        let mut items = Vec::new();
        if let Some(raw_items) = turn["items"].as_array() {
            for item in raw_items {
                if let Some(parsed) = summarize_item(item) {
                    total_bytes += parsed.text.len();
                    if total_bytes > MAX_READ_BYTES {
                        truncated = true;
                        break;
                    }
                    items.push(parsed);
                }
            }
        }
        turns.push(ExternalThreadTurn {
            turn_id: turn["id"].as_str().unwrap_or("").to_owned(),
            status: turn["status"].as_str().unwrap_or("").to_owned(),
            items,
        });
        if total_bytes > MAX_READ_BYTES {
            break;
        }
    }
    turns.reverse();
    Ok(ExternalThreadDetail {
        summary,
        turns,
        truncated,
    })
}

pub async fn list_threads(
    roots: &AuthorizedRoots,
    limit: u32,
) -> Result<Vec<ExternalThreadSummary>> {
    let (child, mut rpc) = spawn_rpc(roots.history_rpc_dir()).await?;
    let target = limit.clamp(1, 200) as usize;
    let result = async {
        let mut out: Vec<ExternalThreadSummary> = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let mut params = json!({
                "limit": target,
                "sortKey": "updated_at",
                "sortDirection": "desc",
                "archived": false,
                "useStateDbOnly": true
            });
            if let Some(cursor) = cursor.as_deref() {
                params["cursor"] = json!(cursor);
            }
            let page = rpc.start("thread/list", params).await?;
            if let Some(entries) = page["data"].as_array() {
                for entry in entries {
                    let Some(cwd_raw) = entry["cwd"].as_str() else {
                        continue;
                    };
                    if !roots.contains(Path::new(cwd_raw)) {
                        continue;
                    }
                    if let Some(summary) = parse_thread_summary(entry) {
                        out.push(summary);
                    }
                }
            }
            if out.len() >= target {
                break;
            }
            let Some(next) = page["nextCursor"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                break;
            };
            ensure!(
                cursor.as_deref() != Some(next),
                "Codex thread/list returned a repeated cursor"
            );
            cursor = Some(next.to_owned());
        }
        out.truncate(target);
        Ok(out)
    }
    .await;
    drop(rpc);
    drop(child);
    result
}

pub async fn read_thread(roots: &AuthorizedRoots, thread_id: &str) -> Result<ExternalThreadDetail> {
    let tid = thread_id.trim();
    ensure!(!tid.is_empty(), "thread_id 不能为空");
    let (child, mut rpc) = spawn_rpc(roots.history_rpc_dir()).await?;
    let res = rpc
        .start(
            "thread/read",
            json!({ "threadId": tid, "includeTurns": true }),
        )
        .await;
    drop(rpc);
    drop(child);
    let result = res?;
    let thread = &result["thread"];
    ensure!(
        required_id(&thread["id"])? == tid,
        "Codex returned a different thread"
    );
    let cwd_raw = thread["cwd"]
        .as_str()
        .context("Codex thread/read missing cwd")?;
    ensure!(
        roots.contains(Path::new(cwd_raw)),
        "该会话的工作目录不在节点授权范围内"
    );
    parse_thread_detail(thread)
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
    let display_root = strip_verbatim_prefix(&root);
    let cwd = display_root
        .to_str()
        .context("Codex workspace path is not UTF-8")?;
    ensure!(
        !actions.is_closed() && !events.is_closed(),
        "node disconnected"
    );
    let (child, mut rpc) = spawn_rpc(&root).await?;
    let started = if let Some(ref tid) = job.resume_thread_id {
        let tid = tid.trim();
        ensure!(!tid.is_empty(), "resume_thread_id 不能为空");
        // A resume request supplies a cwd override. Check the stored cwd before
        // applying it so stale history cannot redirect work into another project.
        let current = rpc
            .start(
                "thread/read",
                json!({"threadId": tid, "includeTurns": false}),
            )
            .await?;
        let thread = &current["thread"];
        ensure!(
            required_id(&thread["id"])? == tid,
            "Codex returned a different thread"
        );
        let stored = thread["cwd"].as_str().context("missing thread cwd")?;
        ensure!(
            tokio::fs::canonicalize(stored).await? == root,
            "Codex 会话的工作目录已变化，请刷新项目会话"
        );
        ensure!(
            thread["status"]["type"] != "active",
            "Codex 会话仍在执行，请等待完成后重试"
        );
        let resumed = rpc
            .start(
                "thread/resume",
                json!({
                    "threadId": tid, "cwd": cwd, "sandbox": "workspace-write",
                    "approvalPolicy": "on-request", "approvalsReviewer": "user",
                    "excludeTurns": true
                }),
            )
            .await?;
        ensure!(
            required_id(&resumed["thread"]["id"])? == tid,
            "Codex resumed a different thread ID"
        );
        resumed
    } else {
        rpc.start(
            "thread/start",
            json!({
                "cwd": cwd, "sandbox": "workspace-write", "approvalPolicy": "on-request",
                "approvalsReviewer": "user"
            }),
        )
        .await?
    };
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
        std::fs::write(npm_dir.join("codex.cmd"), b"@echo off\n").unwrap();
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

    #[test]
    fn explicit_target_directory_only() {
        let path = std::env::current_dir().unwrap();
        let roots = AuthorizedRoots::from_paths(std::slice::from_ref(&path)).unwrap();
        for missing in [None, Some(" "), Some(".")] {
            assert!(roots.resolve(missing).is_err());
        }
        assert_eq!(
            roots.resolve(path.to_str()).unwrap(),
            path.canonicalize().unwrap()
        );
    }

    #[test]
    fn authorized_roots_enforce_containment_and_dedup() {
        let base = std::env::temp_dir().join(format!("wireyn-roots-test-{}", Uuid::new_v4()));
        let proj_a = base.join("alpha");
        let proj_a_sub = proj_a.join("sub");
        let proj_b = base.join("beta");
        let outside = base.join("secret");
        std::fs::create_dir_all(&proj_a_sub).unwrap();
        std::fs::create_dir_all(&proj_b).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let roots =
            AuthorizedRoots::from_paths(&[proj_a.clone(), proj_a.clone(), proj_b.clone()]).unwrap();
        assert_eq!(roots.workspaces().len(), 2);
        assert!(roots.contains(&proj_a));
        assert!(roots.contains(&proj_a_sub));
        assert!(roots.contains(&proj_b));
        assert!(!roots.contains(&outside));
        assert!(roots.resolve(Some(proj_a_sub.to_str().unwrap())).is_ok());
        assert!(roots.resolve(Some(outside.to_str().unwrap())).is_err());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn parse_thread_detail_extracts_and_truncates() {
        let mut turns = Vec::new();
        for i in 0..45 {
            turns.push(json!({
                "id": format!("t{i}"),
                "status": "completed",
                "items": [
                    { "type": "userMessage", "content": [{ "type": "text", "text": format!("ask {i}") }] },
                    { "type": "commandExecution", "command": "cargo test", "status": "completed" },
                    { "type": "agentMessage", "text": format!("ans {i}") }
                ]
            }));
        }
        let detail = parse_thread_detail(&json!({
            "id": "th-1",
            "name": "Fix bug",
            "preview": "preview text",
            "cwd": r"\\?\S:\Projects\wireyn",
            "updatedAt": 100,
            "createdAt": 90,
            "originator": "Codex Desktop",
            "status": { "type": "notLoaded" },
            "turns": turns
        }))
        .unwrap();
        assert!(detail.truncated);
        assert_eq!(detail.turns.len(), MAX_READ_TURNS);
        assert_eq!(detail.turns.last().unwrap().turn_id, "t44");
        assert_eq!(detail.turns.last().unwrap().items.len(), 3);
        if cfg!(windows) {
            assert_eq!(detail.summary.cwd, r"S:\Projects\wireyn");
        }
        assert!(!detail.summary.active_warning);
    }

    #[tokio::test]
    #[ignore]
    async fn live_read_only_history_probe() -> Result<()> {
        let roots = AuthorizedRoots::from_paths(&[PathBuf::from(r"S:\Projects\wireyn")])?;
        let list = list_threads(&roots, 5).await?;
        assert!(
            list.iter().all(|t| roots.contains(Path::new(&t.cwd))),
            "list_threads leaked unauthorized cwd"
        );
        if let Some(first) = list.first() {
            let detail = read_thread(&roots, &first.thread_id).await?;
            assert_eq!(detail.summary.thread_id, first.thread_id);
        }
        Ok(())
    }
}
