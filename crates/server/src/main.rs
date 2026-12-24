mod auth;
mod store;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::{delete, get, post},
};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use wireyn_protocol::{Command, SyncRequest, SyncResponse, now};

#[derive(Clone)]
struct App {
    db: Arc<Mutex<Connection>>,
    secret: [u8; 32],
}
type Api<T> = Result<Json<T>, StatusCode>;
impl App {
    async fn query<T: Send + 'static>(
        &self,
        f: impl FnOnce(&mut Connection) -> anyhow::Result<T> + Send + 'static,
    ) -> Api<T> {
        let db = self.db.clone();
        tokio::task::spawn_blocking(move || {
            let mut db = db.lock().map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            f(&mut db).map(Json).map_err(|e| {
                if e.is::<rusqlite::Error>()
                    && !matches!(
                        e.downcast_ref::<rusqlite::Error>(),
                        Some(rusqlite::Error::QueryReturnedNoRows)
                    )
                {
                    eprintln!("database operation failed: {e}");
                    return StatusCode::INTERNAL_SERVER_ERROR;
                }
                StatusCode::CONFLICT
            })
        })
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    }
}
fn bearer(h: &HeaderMap) -> Result<String, StatusCode> {
    h.get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(String::from)
        .ok_or(StatusCode::UNAUTHORIZED)
}
async fn owner(
    State(app): State<App>,
    request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let hash: [u8; 32] = Sha256::digest(bearer(request.headers())?).into();
    if hash != app.secret {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(next.run(request).await)
}
async fn issue(State(app): State<App>) -> Api<Value> {
    app.query(|db| Ok(json!({"code":auth::issue(db)?}))).await
}
#[derive(Deserialize)]
struct Pair {
    code: String,
    name: String,
}
async fn pair(State(app): State<App>, Json(p): Json<Pair>) -> Api<Value> {
    if p.name.trim().is_empty() || p.name.len() > 128 {
        return Err(StatusCode::BAD_REQUEST);
    }
    app.query(move |db| {
        let (device_id, token) = auth::pair(db, &p.code, p.name.trim())?;
        Ok(json!({"device_id":device_id,"token":token}))
    })
    .await
}
async fn sync(
    State(app): State<App>,
    h: HeaderMap,
    Json(req): Json<SyncRequest>,
) -> Api<SyncResponse> {
    let token = bearer(&h)?;
    let Json(reply) = app
        .query(move |db| {
            auth::authenticate(db, &token)?
                .map(|id| store::sync(db, &id, req))
                .transpose()
        })
        .await?;
    reply.map(Json).ok_or(StatusCode::UNAUTHORIZED)
}
async fn revoke(State(app): State<App>, Path(device): Path<String>) -> Api<Value> {
    app.query(move |db| {
        store::revoke(db, &device)?;
        Ok(json!({"revoked":true}))
    })
    .await
}
#[derive(Deserialize)]
struct Submit {
    device_id: String,
    request_id: String,
    prompt: String,
}
async fn submit(State(app): State<App>, Json(s): Json<Submit>) -> Api<Value> {
    app.query(move |db| {
        Ok(json!({"task_id":store::submit(db,&s.request_id,&s.device_id,&s.prompt)?}))
    })
    .await
}
#[derive(Deserialize)]
struct Control {
    request_id: String,
    command: Command,
}
async fn control(
    State(app): State<App>,
    Path(task): Path<String>,
    Json(c): Json<Control>,
) -> Api<Value> {
    app.query(move |db| {
        store::action(db, &task, &c.request_id, &c.command)?;
        Ok(json!({"accepted":true}))
    })
    .await
}
async fn cancel(State(app): State<App>, Path(task): Path<String>) -> Api<Value> {
    app.query(move |db| {
        anyhow::ensure!(
            db.execute(
                "UPDATE tasks SET state='cancelled' WHERE id=? AND state='queued'",
                [task]
            )? == 1
        );
        Ok(json!({"cancelled":true}))
    })
    .await
}
fn list(db: &Connection, sql: &str, args: impl rusqlite::Params) -> anyhow::Result<Value> {
    let mut stmt = db.prepare(sql)?;
    let mut rows = stmt.query(args)?;
    let mut values = vec![];
    while let Some(row) = rows.next()? {
        values.push(serde_json::from_str::<Value>(&row.get::<_, String>(0)?)?)
    }
    Ok(Value::Array(values))
}
async fn devices(State(app): State<App>) -> Api<Value> {
    app.query(|db|list(db,"SELECT json_object('device_id',id,'name',name,'last_seen',last_seen,
 'revoked',json(iif(revoked,'true','false')),'online',json(iif(revoked=0 AND last_seen>=?,'true','false')),
 'capabilities',json(capabilities)) FROM devices ORDER BY rowid DESC",[now()-store::ONLINE])).await
}
const TASKS:&str="SELECT json_object('task_id',t.id,'run_id',run_id,'device_id',device_id,
 'prompt',prompt,'state',CASE WHEN state IN ('running','dispatched') AND (last_seen<?1 OR instance!=instance_id)
 THEN 'unknown' ELSE state END,'cursor',cursor,'created',created,'thread_id',thread_id,'turn_id',turn_id)
 FROM tasks t JOIN devices d ON d.id=t.device_id";
async fn tasks(State(app): State<App>) -> Api<Value> {
    app.query(|db| {
        list(
            db,
            &format!("{TASKS} ORDER BY t.rowid DESC LIMIT 100"),
            [now() - store::ONLINE],
        )
    })
    .await
}
#[derive(Deserialize, Default)]
struct Page {
    #[serde(default)]
    after: i64,
}
async fn detail(
    State(app): State<App>,
    Path(task): Path<String>,
    Query(page): Query<Page>,
) -> Api<Value> {
    if page.after < 0 {
        return Err(StatusCode::BAD_REQUEST);
    }
    app.query(move |db| snapshot(db, &task, page.after)).await
}

fn snapshot(db: &Connection, task: &str, after: i64) -> anyhow::Result<Value> {
    let mut rows = list(
        db,
        &format!("{TASKS} WHERE t.id=?2"),
        params![now() - store::ONLINE, task],
    )?;
    let Some(mut result) = rows.as_array_mut().and_then(Vec::pop) else {
        anyhow::bail!("unknown task")
    };
    result["events"] = list(
        db,
        "SELECT json_object('seq',seq,'event',json(body)) FROM events JOIN tasks USING(run_id)
         WHERE tasks.id=? AND seq>? ORDER BY seq LIMIT 100",
        params![task, after],
    )?;
    result["pending"] = if result["state"] == "running" {
        list(
            db,
            "SELECT json_object('approval_id',a.id,'expires_at',expires)
             FROM approvals a JOIN tasks t USING(run_id)
             WHERE t.id=? AND a.state='pending' AND expires>? AND t.state='running'",
            params![task, now()],
        )?
    } else {
        json!([])
    };
    Ok(result)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let token = env::var("WIREYN_ADMIN_TOKEN")?;
    anyhow::ensure!(
        token.trim() == token && token.len() >= 32 && token.is_ascii(),
        "use a random ASCII admin token (32+ bytes)"
    );
    let path = PathBuf::from(
        env::var_os("WIREYN_SERVER_DB").unwrap_or_else(|| "data/server.sqlite".into()),
    );
    anyhow::ensure!(!path.as_os_str().is_empty() && path.to_str() != Some(":memory:"));
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?
    }
    let db = Connection::open(path)?;
    store::init(&db)?;
    let app = App {
        db: Arc::new(Mutex::new(db)),
        secret: Sha256::digest(token).into(),
    };
    let router = Router::new()
        .route("/v1/pairing", post(issue))
        .route("/v1/devices", get(devices))
        .route("/v1/devices/{id}", delete(revoke))
        .route("/v1/tasks", get(tasks).post(submit))
        .route("/v1/tasks/{id}", get(detail).delete(cancel))
        .route("/v1/tasks/{id}/actions", post(control))
        .route_layer(middleware::from_fn_with_state(app.clone(), owner))
        .route("/v1/pair", post(pair))
        .route(
            "/v1/sync",
            post(sync).layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .with_state(app);
    let port = env::var("WIREYN_PORT")
        .unwrap_or_else(|_| "8787".into())
        .parse::<u16>()?;
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    eprintln!("Wireyn listening on {}", listener.local_addr()?);
    axum::serve(listener, router).await?;
    Ok(())
}

#[cfg(test)]
mod tests;
