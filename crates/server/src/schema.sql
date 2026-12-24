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
 created INTEGER NOT NULL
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
