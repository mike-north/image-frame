import type { Sql } from "./host.ts";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS key_pair (
    id INTEGER PRIMARY KEY CHECK (id = 1), public_key TEXT NOT NULL, private_key TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS connections (
    backend TEXT PRIMARY KEY,
    sealed TEXT NOT NULL,
    listed_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, sealed TEXT NOT NULL) STRICT;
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
    listed_extra TEXT,
    status_extra TEXT,
    silent INTEGER,
    offline_since INTEGER,
    failing_since INTEGER,
    salt TEXT,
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
    baseline_key TEXT,
    extra TEXT,
    extra_etag TEXT,
    send_before INTEGER,
    error_code TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS tasks_by_frame ON tasks (frame_id, seq);
  CREATE INDEX IF NOT EXISTS tasks_under_way ON tasks (frame_id) WHERE ended_at IS NULL;
  CREATE TABLE IF NOT EXISTS calls (backend TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS calls_by_time ON calls (backend, at);
  CREATE TABLE IF NOT EXISTS setup_links (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS api_keys (
    hash TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS latest (
    id INTEGER PRIMARY KEY CHECK (id = 1), asked_at INTEGER NOT NULL, answer TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tries (name TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS tries_by_name ON tries (name, at);
  CREATE INDEX IF NOT EXISTS tries_by_time ON tries (at);
  CREATE TABLE IF NOT EXISTS used (what TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS troubles (
    backend TEXT NOT NULL,
    -- Empty for the list of frames, which is about all of them.
    device_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    since INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    PRIMARY KEY (backend, device_id)
  ) STRICT;
`;

/** Columns that a relay set up with an older version doesn't have yet. Only ever add to this list. */
const ADDED = [
  ["frames", "listed_extra TEXT"],
  ["frames", "status_extra TEXT"],
  ["frames", "silent INTEGER"],
  ["frames", "salt TEXT"],
  ["frames", "offline_since INTEGER"],
  ["frames", "failing_since INTEGER"],
  ["tasks", "extra TEXT"],
  ["tasks", "extra_etag TEXT"],
  ["tasks", "send_before INTEGER"],
  ["tasks", "error_code TEXT"],
] as const;

/** Makes the tables, or brings those of an older version up to date without touching what they hold. */
export function setUpTables(sql: Sql): void {
  sql.exec(SCHEMA);
  for (const [table, column] of ADDED) {
    const names = sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray();
    if (names.some(({ name }) => name === column.split(" ")[0])) continue;
    sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    // The last look is the earliest time that is known of a frame that is offline already.
    if (column.startsWith("offline_since ")) {
      sql.exec("UPDATE frames SET offline_since = seen_at WHERE online = 0");
    }
  }
}
