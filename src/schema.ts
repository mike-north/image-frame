export const SCHEMA = `
  CREATE TABLE IF NOT EXISTS key_pair (
    id INTEGER PRIMARY KEY CHECK (id = 1), public_key TEXT NOT NULL, private_key TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS connections (
    backend TEXT PRIMARY KEY,
    sealed TEXT NOT NULL,
    listed_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS frames (
    frame_id TEXT PRIMARY KEY,
    backend TEXT NOT NULL,
    device_id TEXT NOT NULL,
    present INTEGER NOT NULL DEFAULT 1,
    name TEXT NOT NULL,
    model TEXT NOT NULL,
    room TEXT,
    width INTEGER,
    height INTEGER,
    online INTEGER,
    battery INTEGER,
    firmware TEXT,
    image_key TEXT,
    changed_at INTEGER,
    changed_by TEXT,
    rested_from INTEGER,
    polled_at INTEGER NOT NULL DEFAULT 0,
    seen_at INTEGER,
    UNIQUE (backend, device_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tasks (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL UNIQUE,
    frame_id TEXT NOT NULL,
    request_id TEXT UNIQUE,
    etag TEXT NOT NULL,
    reference TEXT,
    kind TEXT NOT NULL,
    image TEXT,
    state TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    not_before INTEGER NOT NULL DEFAULT 0,
    failing_since INTEGER,
    sent_at INTEGER,
    ended_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    baseline_key TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS tasks_by_frame ON tasks (frame_id, seq);
  CREATE TABLE IF NOT EXISTS calls (backend TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS calls_by_time ON calls (backend, at);
  CREATE TABLE IF NOT EXISTS setup_links (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS api_keys (
    hash TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tries (name TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
`;
