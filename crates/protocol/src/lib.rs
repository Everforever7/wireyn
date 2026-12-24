use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub const VERSION: u32 = 1;
pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Job {
    pub task_id: String,
    pub run_id: String,
    pub prompt: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case", tag = "type")]
pub enum Command {
    Steer { text: String, turn_id: String },
    Interrupt { turn_id: String },
    Respond { approval_id: String, allow: bool },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Action {
    pub id: String,
    pub task_id: String,
    pub run_id: String,
    pub command: Command,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case", tag = "type")]
pub enum Event {
    Started {
        thread_id: String,
    },
    Turn {
        turn_id: String,
    },
    Output {
        text: String,
    },
    Approval {
        approval_id: String,
        details: serde_json::Value,
        expires_at: i64,
    },
    Resolved {
        approval_id: String,
    },
    Finished {
        status: Outcome,
        message: String,
    },
    Gap {
        reason: String,
    },
    Notice {
        text: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Completed,
    Failed,
    Interrupted,
    Unknown,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Envelope {
    pub task_id: String,
    pub run_id: String,
    pub seq: i64,
    pub event: Event,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct SyncRequest {
    pub version: u32,
    pub instance_id: String,
    pub capabilities: Vec<String>,
    pub active_run: Option<String>,
    pub events: Vec<Envelope>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct SyncResponse {
    pub ack: i64,
    pub job: Option<Job>,
    pub actions: Vec<Action>,
    pub revoked: bool,
}
