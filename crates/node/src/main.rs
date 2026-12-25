mod store;
mod worker;

use std::{
    collections::{HashSet, VecDeque},
    env,
    net::IpAddr,
    path::PathBuf,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use reqwest::{Client, StatusCode, Url, redirect::Policy};
use tokio::sync::mpsc;
use tokio::time::{Instant, sleep};
use uuid::Uuid;
use wireyn_codex::AuthorizedRoots;
use wireyn_protocol::{
    Event, ExternalThreadSummary, Outcome, SyncRequest, SyncResponse, ThreadReadRequest,
    ThreadReadResult, VERSION,
};

use store::Store;
use worker::Worker;

struct Server {
    client: Client,
    endpoint: Url,
    token: String,
    instance_id: String,
}

impl Server {
    fn from_env(token: String) -> Result<Self> {
        let base = match env::var("WIREYN_SERVER") {
            Ok(value) => value,
            Err(env::VarError::NotPresent) => "http://127.0.0.1:8787".into(),
            Err(error) => return Err(error).context("WIREYN_SERVER"),
        };
        let mut endpoint = Url::parse(&base).context("WIREYN_SERVER 无效")?;
        ensure!(
            endpoint.username().is_empty()
                && endpoint.password().is_none()
                && endpoint.query().is_none()
                && endpoint.fragment().is_none(),
            "WIREYN_SERVER 不能包含凭据、查询参数或片段"
        );
        let host = endpoint.host_str().context("WIREYN_SERVER 缺少主机名")?;
        let loopback = host == "localhost"
            || host
                .trim_matches(&['[', ']'][..])
                .parse::<IpAddr>()
                .is_ok_and(|addr| addr.is_loopback());
        ensure!(
            endpoint.scheme() == "https" || (endpoint.scheme() == "http" && loopback),
            "WIREYN_SERVER 仅允许 HTTPS 或本机回环 HTTP"
        );
        let mut client = Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(15));
        if endpoint.scheme() == "http" {
            client = client.no_proxy();
            if host == "localhost" {
                client = client.resolve("localhost", ([127, 0, 0, 1], 0).into());
            }
        }
        endpoint
            .path_segments_mut()
            .ok()
            .context("服务器地址无效")?
            .pop_if_empty()
            .extend(["v1", "sync"]);
        Ok(Self {
            client: client.build()?,
            endpoint,
            token,
            instance_id: Uuid::new_v4().to_string(),
        })
    }

    async fn sync(&self, request: &SyncRequest) -> Result<Option<SyncResponse>> {
        let response = self
            .client
            .post(self.endpoint.clone())
            .bearer_auth(&self.token)
            .json(request)
            .send()
            .await?;
        match response.status() {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Ok(None),
            status => ensure!(status.is_success(), "同步返回 HTTP {status}"),
        }
        let body: SyncResponse = response.json().await?;
        Ok((!body.revoked).then_some(body))
    }
}

// Never cancel an in-flight POST when events arrive. A response may contain
// commands that the server has already consumed.
async fn while_running<T>(
    worker: &mut Option<Worker>,
    db: &mut Store,
    operation: impl Future<Output = T>,
) -> Result<(T, bool)> {
    tokio::pin!(operation);
    if let Some(current) = worker {
        tokio::select! {
            output = &mut operation => return Ok((output, false)),
            done = current.pump(db) => done?,
        }
        *worker = None;
        return Ok((operation.await, true));
    }
    Ok((operation.await, false))
}

fn spawn_list_threads(
    roots: AuthorizedRoots,
    tx: mpsc::Sender<Option<Vec<ExternalThreadSummary>>>,
) {
    tokio::spawn(async move {
        match wireyn_codex::list_threads(&roots, 100).await {
            Ok(list) => {
                let _ = tx.send(Some(list)).await;
            }
            Err(err) => {
                eprintln!("读取 Codex 会话列表失败: {err:#}");
                let _ = tx.send(None).await;
            }
        }
    });
}

fn spawn_read_thread(
    roots: AuthorizedRoots,
    req: ThreadReadRequest,
    tx: mpsc::Sender<ThreadReadResult>,
) {
    tokio::spawn(async move {
        let result = match wireyn_codex::read_thread(&roots, &req.thread_id).await {
            Ok(detail) => ThreadReadResult {
                request_id: req.request_id,
                thread_id: req.thread_id,
                detail: Some(detail),
                error: None,
            },
            Err(err) => ThreadReadResult {
                request_id: req.request_id,
                thread_id: req.thread_id,
                detail: None,
                error: Some(format!("{err:#}")),
            },
        };
        let _ = tx.send(result).await;
    });
}

fn start_queued_reads(
    roots: &AuthorizedRoots,
    queue: &mut VecDeque<ThreadReadRequest>,
    active_reads: &mut usize,
    tx: &mpsc::Sender<ThreadReadResult>,
) {
    while *active_reads < 2 {
        let Some(req) = queue.pop_front() else {
            break;
        };
        *active_reads += 1;
        spawn_read_thread(roots.clone(), req, tx.clone());
    }
}

fn main() -> Result<()> {
    let token = env::var("WIREYN_NODE_TOKEN").context("缺少 WIREYN_NODE_TOKEN")?;
    ensure!(!token.trim().is_empty(), "WIREYN_NODE_TOKEN 不能为空");
    tokio::runtime::Runtime::new()?.block_on(run(token))
}

async fn run(token: String) -> Result<()> {
    let server = Server::from_env(token)?;
    let roots = AuthorizedRoots::from_env()?;
    let workspaces = roots.workspaces();
    let path = env::var_os("WIREYN_NODE_DB")
        .map(PathBuf::from)
        .unwrap_or_else(|| "data/node.sqlite".into());
    ensure!(
        !path.as_os_str().is_empty() && path != std::path::Path::new(":memory:"),
        "WIREYN_NODE_DB 必须是持久化数据库路径"
    );
    let mut db = Store::open(&path)?;
    let mut worker: Option<Worker> = None;
    let mut retry = 1;

    let (threads_tx, mut threads_rx) = mpsc::channel::<Option<Vec<ExternalThreadSummary>>>(2);
    let (reads_tx, mut reads_rx) = mpsc::channel::<ThreadReadResult>(8);
    let mut seen_reads: HashSet<String> = HashSet::new();
    let mut read_queue: VecDeque<ThreadReadRequest> = VecDeque::new();
    let mut active_reads: usize = 0;
    let mut list_in_flight = false;
    let mut next_refresh_at = Instant::now();
    let mut pending_threads: Option<Vec<ExternalThreadSummary>> = None;
    let mut pending_reads: Vec<ThreadReadResult> = Vec::new();

    loop {
        while let Ok(list) = threads_rx.try_recv() {
            list_in_flight = false;
            if let Some(list) = list {
                pending_threads = Some(list);
            }
        }
        while let Ok(res) = reads_rx.try_recv() {
            active_reads = active_reads.saturating_sub(1);
            pending_reads.push(res);
        }
        start_queued_reads(&roots, &mut read_queue, &mut active_reads, &reads_tx);

        if worker.is_none() && !list_in_flight && Instant::now() >= next_refresh_at {
            list_in_flight = true;
            next_refresh_at = Instant::now() + Duration::from_secs(30);
            spawn_list_threads(roots.clone(), threads_tx.clone());
        }

        let mut events = db.batch()?;
        // Publish the terminal event only once the executor has released its slot.
        if let Some(active) = &worker
            && active.finished
            && events.last().is_some_and(|e| {
                e.run_id == active.run_id
                    && matches!(e.event, wireyn_protocol::Event::Finished { .. })
            })
        {
            events.pop();
        }
        let sent_threads = pending_threads.take();
        let sent_reads = std::mem::take(&mut pending_reads);
        let request = SyncRequest {
            version: VERSION,
            instance_id: server.instance_id.clone(),
            capabilities: [
                "managed",
                "steer",
                "interrupt",
                "approval",
                "history",
                "resume",
            ]
            .map(String::from)
            .into(),
            // Replaying a finished run must not consume its one-shot actions.
            active_run: worker.as_ref().map(|w| w.run_id.clone()),
            events,
            workspaces: workspaces.clone(),
            threads: sent_threads.clone(),
            thread_reads: sent_reads.clone(),
        };
        let (sync_outcome, finished_worker) =
            while_running(&mut worker, &mut db, server.sync(&request)).await?;
        if finished_worker {
            next_refresh_at = Instant::now();
        }
        let response = match sync_outcome {
            Ok(Some(body)) => body,
            Ok(None) => {
                eprintln!("节点授权已撤销，停止运行");
                if let Some(active) = &mut worker {
                    active.revoke(&mut db).await?;
                }
                return Ok(());
            }
            Err(error) => {
                // Keep unsent metadata/read results for the next successful sync.
                if pending_threads.is_none() {
                    pending_threads = sent_threads;
                }
                if !sent_reads.is_empty() {
                    let mut combined = sent_reads;
                    combined.append(&mut pending_reads);
                    pending_reads = combined;
                }
                eprintln!("同步失败，{retry} 秒后重试: {error:#}");
                let (_, finished) =
                    while_running(&mut worker, &mut db, sleep(Duration::from_secs(retry))).await?;
                if finished {
                    next_refresh_at = Instant::now();
                }
                retry = (retry * 2).min(30);
                continue;
            }
        };
        retry = 1;
        let valid = db.acknowledge(&request.events, response.ack)?;
        if !valid {
            eprintln!("忽略与本批事件不匹配的 ack，保留待发送事件");
        }
        if response.refresh_threads && !list_in_flight {
            list_in_flight = true;
            next_refresh_at = Instant::now() + Duration::from_secs(30);
            spawn_list_threads(roots.clone(), threads_tx.clone());
        }
        for req in response.thread_reads {
            if seen_reads.len() > 512 {
                seen_reads.clear();
            }
            if seen_reads.insert(req.request_id.clone()) {
                read_queue.push_back(req);
            }
        }
        start_queued_reads(&roots, &mut read_queue, &mut active_reads, &reads_tx);
        if let Some(job) = response.job {
            if worker.is_some() {
                eprintln!("节点已有活动任务，忽略额外派发");
            } else if db.begin(&job)? {
                match roots.resolve(job.workspace.as_deref()) {
                    Ok(resolved_root) => {
                        worker = Some(Worker::start(job, resolved_root));
                    }
                    Err(err) => {
                        eprintln!("拒绝执行工作目录无效的任务 {}: {err:#}", job.task_id);
                        db.push(
                            &job.run_id,
                            &Event::Finished {
                                status: Outcome::Failed,
                                message: "任务需要明确、可访问且已授权的绝对目录".into(),
                            },
                        )?;
                    }
                }
            }
        }
        if let Some(active) = &mut worker {
            for action in response.actions {
                active.enqueue(action);
            }
        }
        let advanced = valid
            && request
                .events
                .first()
                .is_some_and(|e| response.ack >= e.seq);
        if !advanced {
            let (_, finished) =
                while_running(&mut worker, &mut db, sleep(Duration::from_millis(500))).await?;
            if finished {
                next_refresh_at = Instant::now();
            }
        }
    }
}
