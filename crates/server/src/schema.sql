PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS tasks (
 id TEXT PRIMARY KEY,
 request_id TEXT NOT NULL UNIQUE,
 device_id TEXT NOT NULL REFERENCES devices(id),
 run_id TEXT NOT NULL UNIQUE,
 prompt TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'queued',
 instance TEXT,
 thread_id TEXT,
 turn_id TEXT,
 cursor INTEGER NOT NULL DEFAULT 0,
 created INTEGER NOT NULL,
 workspace TEXT,
 resume_thread_id TEXT
);
CREATE INDEX IF NOT EXISTS queue ON tasks(device_id,state,created);

CREATE TABLE IF NOT EXISTS events (
 run_id TEXT NOT NULL REFERENCES tasks(run_id),
 seq INTEGER NOT NULL,
 body TEXT NOT NULL,
 PRIMARY KEY(run_id,seq)
);
CREATE TABLE IF NOT EXISTS approvals (
 run_id TEXT NOT NULL REFERENCES tasks(run_id),
 id TEXT NOT NULL,
 expires INTEGER NOT NULL,
 state TEXT NOT NULL DEFAULT 'pending',
 PRIMARY KEY(run_id,id)
);
CREATE TABLE IF NOT EXISTS actions (
 id TEXT PRIMARY KEY,
 run_id TEXT NOT NULL REFERENCES tasks(run_id),
 body TEXT NOT NULL,
 expires INTEGER NOT NULL,
 delivered INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS pending ON actions(run_id,delivered);

-- Phase 2 additive schema. All P1 tables above remain unchanged.

CREATE TABLE IF NOT EXISTS meta (
 key TEXT PRIMARY KEY,
 value TEXT NOT NULL
);
INSERT OR IGNORE INTO meta(key, value) VALUES ('change_seq', '0');

CREATE TABLE IF NOT EXISTS identity (
 id TEXT PRIMARY KEY,
 name TEXT NOT NULL,
 persona TEXT NOT NULL,
 avatar_ref TEXT,
 settings TEXT NOT NULL DEFAULT '{}',
 version INTEGER NOT NULL DEFAULT 1,
 updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO identity(id, name, persona, avatar_ref, settings, version, updated_at)
VALUES ('default', 'Wireyn', '', NULL, '{}', 1, 0);

CREATE TABLE IF NOT EXISTS sessions (
 id TEXT PRIMARY KEY,
 identity_id TEXT NOT NULL REFERENCES identity(id),
 title TEXT NOT NULL,
 mode TEXT NOT NULL CHECK(mode IN ('normal','temporary')),
 is_main INTEGER NOT NULL DEFAULT 0,
 archived_at INTEGER,
 model_preference TEXT,
 allow_memory_read INTEGER NOT NULL DEFAULT 0,
 cleared_before_seq INTEGER NOT NULL DEFAULT 0,
 expires_at INTEGER,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 updated_seq INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_main_session ON sessions(is_main) WHERE is_main=1;
CREATE INDEX IF NOT EXISTS sessions_updated ON sessions(updated_seq);

INSERT OR IGNORE INTO sessions(
 id, identity_id, title, mode, is_main, archived_at, model_preference,
 allow_memory_read, cleared_before_seq, expires_at, created_at, updated_at, updated_seq
) VALUES ('main', 'default', '主对话', 'normal', 1, NULL, NULL, 1, 0, NULL, 0, 0, 0);

CREATE TABLE IF NOT EXISTS messages (
 id TEXT PRIMARY KEY,
 session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 seq INTEGER NOT NULL,
 role TEXT NOT NULL CHECK(role IN ('user','assistant','system')),
 text TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('streaming','completed','aborted','failed')),
 model TEXT,
 request_id TEXT,
 activity_id TEXT,
 version INTEGER NOT NULL DEFAULT 1,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 updated_seq INTEGER NOT NULL,
 UNIQUE(session_id, seq)
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_request_id
 ON messages(session_id, request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_updated_seq
 ON messages(session_id, updated_seq);

CREATE TABLE IF NOT EXISTS activities (
 id TEXT PRIMARY KEY,
 session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 source_message_id TEXT,
 title TEXT NOT NULL,
 goal TEXT NOT NULL,
 done_criteria TEXT NOT NULL DEFAULT '',
 constraints TEXT NOT NULL DEFAULT '[]',
 auth_scope TEXT NOT NULL DEFAULT '{}',
 device_id TEXT REFERENCES devices(id),
 state TEXT NOT NULL DEFAULT 'waiting_device',
 summary TEXT NOT NULL DEFAULT '',
 progress TEXT,
 budget_max_runs INTEGER NOT NULL DEFAULT 3,
 runs_used INTEGER NOT NULL DEFAULT 0,
 notify_on_complete INTEGER NOT NULL DEFAULT 1,
 result_version INTEGER NOT NULL DEFAULT 0,
 artifacts TEXT NOT NULL DEFAULT '[]',
 deleted_at INTEGER,
 version INTEGER NOT NULL DEFAULT 1,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 updated_seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS activities_updated_seq ON activities(updated_seq);
CREATE INDEX IF NOT EXISTS activities_session ON activities(session_id, updated_seq);

CREATE TABLE IF NOT EXISTS activity_runs (
 activity_id TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
 step_no INTEGER NOT NULL,
 task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
 run_id TEXT NOT NULL UNIQUE,
 prompt TEXT NOT NULL,
 outcome TEXT,
 summary TEXT NOT NULL DEFAULT '',
 artifacts TEXT NOT NULL DEFAULT '[]',
 created_at INTEGER NOT NULL,
 finished_at INTEGER,
 PRIMARY KEY(activity_id, step_no)
);

-- A replay must not cancel a newer follow-up on the same activity.
CREATE TABLE IF NOT EXISTS activity_cancellations (
 request_id TEXT PRIMARY KEY,
 activity_id TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
 task_id TEXT NOT NULL REFERENCES tasks(id)
);

-- Keep P2 executions out of the legacy P1 listing after a cascading delete.
CREATE TABLE IF NOT EXISTS removed_activity_tasks (
 task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE
);
CREATE TRIGGER IF NOT EXISTS hide_removed_activity_tasks
BEFORE DELETE ON activity_runs
BEGIN
 INSERT OR IGNORE INTO removed_activity_tasks(task_id) VALUES (OLD.task_id);
END;

CREATE TABLE IF NOT EXISTS reports (
 activity_id TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
 result_version INTEGER NOT NULL,
 session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 message_id TEXT,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','failed','skipped')),
 attempts INTEGER NOT NULL DEFAULT 0,
 last_error TEXT,
 created_at INTEGER NOT NULL,
 delivered_at INTEGER,
 PRIMARY KEY(activity_id, result_version)
);

CREATE TABLE IF NOT EXISTS device_workspaces (
 device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
 path TEXT NOT NULL,
 name TEXT NOT NULL,
 PRIMARY KEY(device_id, path)
);

CREATE TABLE IF NOT EXISTS device_threads (
 device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
 thread_id TEXT NOT NULL,
 title TEXT NOT NULL,
 preview TEXT NOT NULL,
 cwd TEXT NOT NULL,
 updated_at INTEGER NOT NULL,
 created_at INTEGER NOT NULL,
 originator TEXT NOT NULL DEFAULT '',
 model TEXT,
 git_branch TEXT,
 status TEXT NOT NULL,
 active_warning INTEGER NOT NULL DEFAULT 0,
 synced_at INTEGER NOT NULL,
 PRIMARY KEY(device_id, thread_id)
);
CREATE INDEX IF NOT EXISTS device_threads_cwd ON device_threads(device_id, cwd, updated_at DESC);
CREATE INDEX IF NOT EXISTS device_threads_updated ON device_threads(device_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS thread_read_requests (
 request_id TEXT PRIMARY KEY,
 device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
 thread_id TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','dispatched','completed','failed')),
 detail_json TEXT,
 error TEXT,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS thread_read_device ON thread_read_requests(device_id, status, created_at);
CREATE INDEX IF NOT EXISTS thread_read_cache
 ON thread_read_requests(device_id, thread_id, status, updated_at DESC);
