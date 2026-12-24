mod store;
mod worker;

use std::{env, net::IpAddr, path::PathBuf, time::Duration};

use anyhow::{Context, Result, ensure};
use reqwest::{Client, StatusCode, Url, redirect::Policy};
use tokio::time::sleep;
use uuid::Uuid;
use wireyn_protocol::{SyncRequest, SyncResponse, VERSION};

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
) -> Result<T> {
    tokio::pin!(operation);
    if let Some(current) = worker {
        tokio::select! {
            output = &mut operation => return Ok(output),
            done = current.pump(db) => done?,
        }
        *worker = None;
    }
    Ok(operation.await)
}

fn main() -> Result<()> {
    let token = env::var("WIREYN_NODE_TOKEN").context("缺少 WIREYN_NODE_TOKEN")?;
    ensure!(!token.trim().is_empty(), "WIREYN_NODE_TOKEN 不能为空");
    tokio::runtime::Runtime::new()?.block_on(run(token))
}

async fn run(token: String) -> Result<()> {
    let server = Server::from_env(token)?;
    let root = env::var_os("WIREYN_ROOT").context("缺少 WIREYN_ROOT")?;
    ensure!(!root.is_empty(), "WIREYN_ROOT 不能为空");
    let root = PathBuf::from(root)
        .canonicalize()
        .context("无法访问 WIREYN_ROOT")?;
    ensure!(root.is_dir(), "WIREYN_ROOT 必须是目录");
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

    loop {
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
        let request = SyncRequest {
            version: VERSION,
            instance_id: server.instance_id.clone(),
            capabilities: ["managed", "steer", "interrupt", "approval"]
                .map(String::from)
                .into(),
            // Replaying a finished run must not consume its one-shot actions.
            active_run: worker.as_ref().map(|w| w.run_id.clone()),
            events,
        };
        let response = match while_running(&mut worker, &mut db, server.sync(&request)).await? {
            Ok(Some(body)) => body,
            Ok(None) => {
                eprintln!("节点授权已撤销，停止运行");
                if let Some(active) = &mut worker {
                    active.revoke(&mut db).await?;
                }
                return Ok(());
            }
            Err(error) => {
                eprintln!("同步失败，{retry} 秒后重试: {error:#}");
                while_running(&mut worker, &mut db, sleep(Duration::from_secs(retry))).await?;
                retry = (retry * 2).min(30);
                continue;
            }
        };
        retry = 1;
        let valid = db.acknowledge(&request.events, response.ack)?;
        if !valid {
            eprintln!("忽略与本批事件不匹配的 ack，保留待发送事件");
        }
        if let Some(job) = response.job {
            if worker.is_some() {
                eprintln!("节点已有活动任务，忽略额外派发");
            } else if db.begin(&job)? {
                worker = Some(Worker::start(job, root.clone()));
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
            while_running(&mut worker, &mut db, sleep(Duration::from_millis(500))).await?;
        }
    }
}
