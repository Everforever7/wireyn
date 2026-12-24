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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_thread_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct WorkspaceInfo {
    pub path: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ExternalThreadSummary {
    pub thread_id: String,
    pub title: String,
    pub preview: String,
    pub cwd: String,
    pub updated_at: i64,
    pub created_at: i64,
    pub originator: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub git_branch: Option<String>,
    pub status: String,
    pub active_warning: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ExternalThreadItem {
    pub role: String,
    pub text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ExternalThreadTurn {
    pub turn_id: String,
    pub status: String,
    pub items: Vec<ExternalThreadItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ExternalThreadDetail {
    pub summary: ExternalThreadSummary,
    pub turns: Vec<ExternalThreadTurn>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ThreadReadRequest {
    pub request_id: String,
    pub thread_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ThreadReadResult {
    pub request_id: String,
    pub thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<ExternalThreadDetail>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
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
    #[serde(default)]
    pub workspaces: Vec<WorkspaceInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threads: Option<Vec<ExternalThreadSummary>>,
    #[serde(default)]
    pub thread_reads: Vec<ThreadReadResult>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct SyncResponse {
    pub ack: i64,
    pub job: Option<Job>,
    pub actions: Vec<Action>,
    pub revoked: bool,
    #[serde(default)]
    pub refresh_threads: bool,
    #[serde(default)]
    pub thread_reads: Vec<ThreadReadRequest>,
}
