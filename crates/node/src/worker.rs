use std::{
    collections::{HashSet, VecDeque},
    path::PathBuf,
};

use anyhow::Result;
use tokio::{sync::mpsc, task::JoinHandle};
use wireyn_protocol::{Action, Event, Job, Outcome};

use crate::store::Store;

pub struct Worker {
    pub run_id: String,
    task_id: String,
    runner: JoinHandle<Result<()>>,
    actions: mpsc::Sender<Action>,
    pending: VecDeque<Action>,
    seen: HashSet<String>,
    events: mpsc::Receiver<Event>,
    stream_closed: bool,
    pub finished: bool,
}

impl Worker {
    pub fn start(job: Job, root: PathBuf) -> Self {
        let (actions, rx) = mpsc::channel(32);
        let (tx, events) = mpsc::channel(128);
        Self {
            run_id: job.run_id.clone(),
            task_id: job.task_id.clone(),
            runner: tokio::spawn(async move { wireyn_codex::run(job, root, rx, tx).await }),
            actions,
            pending: VecDeque::new(),
            seen: HashSet::new(),
            events,
            stream_closed: false,
            finished: false,
        }
    }

    pub fn enqueue(&mut self, action: Action) {
        if !self.finished
            && action.run_id == self.run_id
            && action.task_id == self.task_id
            && self.seen.insert(action.id.clone())
        {
            self.pending.push_back(action);
        }
    }

    fn record(&mut self, db: &mut Store, event: Event) -> Result<()> {
        if !self.finished {
            db.push(&self.run_id, &event)?;
            if matches!(event, Event::Finished { .. }) {
                self.finished = true;
                self.pending.clear();
            }
        }
        Ok(())
    }

    fn drain(&mut self, db: &mut Store) -> Result<()> {
        self.events.close();
        while let Ok(event) = self.events.try_recv() {
            self.record(db, event)?;
        }
        Ok(())
    }

    // All state survives cancellation when a sync request completes first.
    pub async fn pump(&mut self, db: &mut Store) -> Result<()> {
        let actions = self.actions.clone();
        loop {
            tokio::select! {
                result = &mut self.runner => {
                    self.drain(db)?;
                    if !self.finished {
                        let message = match result {
                            Ok(Ok(())) => "执行器退出时未报告完成状态",
                            Ok(Err(error)) => {
                                eprintln!("Codex 执行失败: {error:#}");
                                "Codex 执行失败，结果未知"
                            }
                            Err(_) => "Codex 执行器异常退出，结果未知",
                        };
                        self.record(db, Event::Finished {
                            status: Outcome::Unknown, message: message.into(),
                        })?;
                    }
                    return Ok(());
                }
                event = self.events.recv(), if !self.stream_closed => {
                    match event {
                        Some(event) => self.record(db, event)?,
                        None => self.stream_closed = true,
                    }
                }
                permit = actions.reserve(), if !self.pending.is_empty() => {
                    match permit {
                        Ok(permit) => permit.send(self.pending.pop_front().unwrap()),
                        Err(_) => self.pending.clear(),
                    }
                }
            }
        }
    }

    pub async fn revoke(&mut self, db: &mut Store) -> Result<()> {
        self.runner.abort();
        let _ = (&mut self.runner).await;
        self.drain(db)?;
        self.record(
            db,
            Event::Finished {
                status: Outcome::Unknown,
                message: "节点授权已撤销，执行结果未知".into(),
            },
        )
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.runner.abort();
    }
}
