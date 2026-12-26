import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS requests (
    id            TEXT PRIMARY KEY,      -- WhatsApp message ID
    parent_id     TEXT REFERENCES requests(id),  -- set for follow-ups
    source        TEXT NOT NULL CHECK (source IN ('text','voice')),
    text          TEXT NOT NULL,
    sent_at       TEXT NOT NULL,         -- WhatsApp timestamp, UTC
    received_at   TEXT NOT NULL,
    state         TEXT NOT NULL CHECK (state IN
                  ('queued','running','waiting','done','failed','expired','cancelled')),
    route         TEXT CHECK (route IN ('direct','builtin','saved_tool','adapted','new_code')),
    summary       TEXT,                  -- short record used for follow-ups
    tokens_used   INTEGER,
    failed_step   TEXT,
    started_at    TEXT,
    finished_at   TEXT,
    attempts      INTEGER NOT NULL DEFAULT 0,
    private_read  INTEGER NOT NULL DEFAULT 0,  -- 1 once it has read a file or email (SR-15)
    changing      INTEGER NOT NULL DEFAULT 0   -- 1 once it has started something that must not be repeated
);

CREATE TABLE IF NOT EXISTS approvals (
    id            INTEGER PRIMARY KEY,
    request_id    TEXT NOT NULL REFERENCES requests(id),
    message_id    TEXT NOT NULL UNIQUE,  -- the message I must reply to
    action        TEXT NOT NULL,         -- what was shown to me
    action_hash   TEXT NOT NULL,
    expires_at    TEXT NOT NULL,
    decision      TEXT CHECK (decision IN ('yes','no','expired')),
    used_at       TEXT
);

CREATE TABLE IF NOT EXISTS tools (
    name          TEXT NOT NULL,
    version       INTEGER NOT NULL,
    description   TEXT NOT NULL,
    files_hash    TEXT NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('active','replaced','broken','disabled')),
    approved_at   TEXT NOT NULL,
    runs          INTEGER NOT NULL DEFAULT 0,
    failures      INTEGER NOT NULL DEFAULT 0,
    last_run_at   TEXT,
    PRIMARY KEY (name, version)
);

CREATE TABLE IF NOT EXISTS audit_log (
    seq           INTEGER PRIMARY KEY AUTOINCREMENT,
    at            TEXT NOT NULL,         -- UTC
    request_id    TEXT REFERENCES requests(id),
    event         TEXT NOT NULL CHECK (event IN
                  ('request','intent','approval','result','blocked','error','stop')),
    tool          TEXT,
    target        TEXT,                  -- file path, account, site or application
    detail        TEXT,                  -- JSON, never credentials
    prev_hash     TEXT NOT NULL,
    hash          TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'the log cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'the log cannot be changed'); END;

-- Messages to send. Saved first, so a reply is never lost when WhatsApp is offline.
CREATE TABLE IF NOT EXISTS outgoing (
    seq           INTEGER PRIMARY KEY AUTOINCREMENT,
    id            TEXT NOT NULL UNIQUE,  -- WhatsApp message ID, chosen here
    request_id    TEXT REFERENCES requests(id),
    message       TEXT NOT NULL,         -- JSON for the bridge
    sent_at       TEXT
);

-- What a request has changed, for failure messages and crash recovery
CREATE TABLE IF NOT EXISTS changes (
    request_id    TEXT NOT NULL REFERENCES requests(id),
    text          TEXT NOT NULL
);

-- Voice notes wait here until they are turned into text, then the recording is deleted
CREATE TABLE IF NOT EXISTS voice_notes (
    id            TEXT PRIMARY KEY,
    sent_at       TEXT NOT NULL,
    reply_to      TEXT,
    audio         BLOB NOT NULL
);

-- Commands that I approved with a code. The body is sealed with control's key.
CREATE TABLE IF NOT EXISTS saved_commands (
    name          TEXT PRIMARY KEY,
    body          BLOB NOT NULL,
    disabled      INTEGER NOT NULL,
    approved_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notes (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Asked every second, and otherwise slower with every request ever made
CREATE INDEX IF NOT EXISTS requests_by_state ON requests (state);
CREATE INDEX IF NOT EXISTS outgoing_unsent ON outgoing (seq) WHERE sent_at IS NULL;
`;

export function openDatabase(folder: string): DatabaseSync {
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(join(folder, "control.db"));
  // FULL: a request is on disk before WhatsApp is told that it was received (QR-04)
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;");
  db.exec(SCHEMA);
  return db;
}

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
