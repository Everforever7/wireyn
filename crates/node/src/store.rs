use std::{fs, path::Path, time::Duration};

use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use wireyn_protocol::{Envelope, Event, Job, Outcome};

pub struct Store(Connection);

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)?;
        }
        let mut db = Connection::open(path)?;
        db.busy_timeout(Duration::ZERO)?;
        // Keep SQLite's exclusive lock for the entire connection lifetime.
        let mode: String = db.query_row("PRAGMA locking_mode=EXCLUSIVE", [], |row| row.get(0))?;
        ensure!(mode == "exclusive", "无法独占节点数据库");
        let journal: String = db
            .query_row("PRAGMA journal_mode=DELETE", [], |row| row.get(0))
            .context("无法设置节点数据库日志模式，请检查是否已有节点运行")?;
        ensure!(journal == "delete", "节点数据库必须支持持久化回滚日志");
        db.execute_batch(
            "PRAGMA synchronous=FULL;
             BEGIN EXCLUSIVE;
             CREATE TABLE IF NOT EXISTS runs (
                 run_id TEXT PRIMARY KEY,
                 task_id TEXT NOT NULL,
                 seq INTEGER NOT NULL DEFAULT 0,
                 finished INTEGER NOT NULL DEFAULT 0
             );
             CREATE UNIQUE INDEX IF NOT EXISTS one_running ON runs(finished)
                 WHERE finished=0;
             CREATE TABLE IF NOT EXISTS outbox (
                 run_id TEXT NOT NULL,
                 seq INTEGER NOT NULL,
                 event TEXT NOT NULL,
                 PRIMARY KEY(run_id, seq)
             );
             COMMIT;",
        )
        .context("无法独占或初始化节点数据库，请检查是否已有节点运行")?;

        let tx = db.transaction()?;
        let unfinished: Option<String> = tx
            .query_row("SELECT run_id FROM runs WHERE finished=0", [], |row| {
                row.get(0)
            })
            .optional()?;
        if let Some(id) = unfinished {
            append(
                &tx,
                &id,
                &Event::Gap {
                    reason: "节点重启，部分事件可能丢失".into(),
                },
            )?;
            append(
                &tx,
                &id,
                &Event::Finished {
                    status: Outcome::Unknown,
                    message: "节点重启前任务未结束，执行结果未知".into(),
                },
            )?;
        }
        tx.commit()?;
        Ok(Self(db))
    }

    // Retain run IDs after acknowledgement to prevent executing the same run twice.
    pub fn begin(&self, job: &Job) -> Result<bool> {
        Ok(self.0.execute(
            "INSERT INTO runs(run_id, task_id) VALUES (?1, ?2)
             ON CONFLICT(run_id) DO NOTHING",
            params![job.run_id, job.task_id],
        )? == 1)
    }

    pub fn push(&mut self, id: &str, event: &Event) -> Result<()> {
        let tx = self.0.transaction()?;
        append(&tx, id, event)?;
        tx.commit()?;
        Ok(())
    }

    pub fn batch(&self) -> Result<Vec<Envelope>> {
        let mut stmt = self.0.prepare(
            "SELECT r.task_id, o.run_id, o.seq, o.event
             FROM outbox o JOIN runs r ON r.run_id=o.run_id
             WHERE o.run_id=(SELECT run_id FROM outbox ORDER BY rowid LIMIT 1)
             ORDER BY o.seq LIMIT 64",
        )?;
        let mut rows = stmt.query([])?;
        let mut events = Vec::new();
        let mut bytes = 0;
        while let Some(row) = rows.next()? {
            let json = row.get_ref(3)?.as_str()?;
            bytes += json.len();
            // Keep large output bursts below the server's request body limit.
            // Always allow a single event through without splitting its sequence.
            if bytes > 1024 * 1024 && !events.is_empty() {
                break;
            }
            events.push(Envelope {
                task_id: row.get(0)?,
                run_id: row.get(1)?,
                seq: row.get(2)?,
                event: serde_json::from_str(json)?,
            });
        }
        Ok(events)
    }

    pub fn acknowledge(&self, sent: &[Envelope], ack: i64) -> Result<bool> {
        let Some(last) = sent.last() else {
            return Ok(ack == 0);
        };
        // New events may have been committed while this request was in flight.
        if ack < sent[0].seq - 1 || ack > last.seq {
            return Ok(false);
        }
        self.0.execute(
            "DELETE FROM outbox WHERE run_id=?1 AND seq<=?2",
            params![last.run_id, ack],
        )?;
        Ok(true)
    }
}

fn append(db: &Connection, id: &str, event: &Event) -> Result<()> {
    let finished = matches!(event, Event::Finished { .. });
    // A single oversized upstream item must not block all later event uploads.
    // Never truncate an approval into something a user might still authorize.
    let mut body = serde_json::to_string(event)?;
    if body.len() > 8 * 1024 * 1024 {
        body = serde_json::to_string(&if finished {
            Event::Finished {
                status: Outcome::Unknown,
                message: "终态消息超出大小限制".into(),
            }
        } else {
            Event::Gap {
                reason: "上游单条事件超过 8 MiB，已省略".into(),
            }
        })?;
    }
    let changed = db.execute(
        "UPDATE runs SET seq=seq+1, finished=?2 WHERE run_id=?1 AND finished=0",
        params![id, finished],
    )?;
    ensure!(changed == 1, "事件没有对应的活动任务");
    db.execute(
        "INSERT INTO outbox(run_id, seq, event)
         SELECT run_id, seq, ?2 FROM runs WHERE run_id=?1",
        params![id, body],
    )?;
    Ok(())
}
