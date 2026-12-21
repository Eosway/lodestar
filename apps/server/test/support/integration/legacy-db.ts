import type { DatabaseSync } from 'node:sqlite'

export const LEGACY_TABLE_NAMES = ['runs', 'run_events', 'tool_invocations', 'items', 'conversations'] as const

/**
 * Legacy five-table DDL fixture for 0.3.x databases (the old store module is gone; only the legacy shape needed by negative tests remains).
 * 只用于验证「旧库只增不毁 / 旧表零写 / 旧 pending 零认领」，不是生产建表路径。
 */
export const LEGACY_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT,
    actor_id TEXT NOT NULL,
    status TEXT NOT NULL,
    error_code TEXT,
    trigger_item_id TEXT,
    previous_run_id TEXT,
    idempotency_key TEXT,
    model TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    ended_at TEXT,
    archived_at TEXT,
    usage_input INTEGER,
    usage_output INTEGER,
    usage_cache_read INTEGER,
    usage_cache_write INTEGER,
    model_calls INTEGER,
    needs_input INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_runs_actor_created ON runs(actor_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs(status, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(actor_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_conversation_active ON runs(conversation_id)
    WHERE conversation_id IS NOT NULL AND status NOT IN ('Completed', 'Failed', 'Cancelled', 'Expired');

  CREATE TABLE IF NOT EXISTS run_events (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    at TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (run_id, seq),
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    title TEXT,
    created_at TEXT NOT NULL,
    archived_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_conversations_actor_created ON conversations(actor_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS tool_invocations (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    args_hash TEXT NOT NULL,
    ok INTEGER NOT NULL,
    code TEXT,
    actor_id TEXT,
    actor_name TEXT,
    risk_level TEXT,
    reason TEXT,
    http_status INTEGER,
    elapsed_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    input_payload TEXT,
    output_payload TEXT,
    provider_call_id TEXT,
    model_visible_text TEXT,
    model_visible_bytes INTEGER,
    model_visible_truncated INTEGER,
    result_projection TEXT,
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_invocations_run_created ON tool_invocations(run_id, created_at, id);

  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    run_id TEXT,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    role TEXT,
    call_id TEXT,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    completed_at INTEGER,
    approval_status TEXT,
    approval_expires_at INTEGER,
    approval_decided_at INTEGER,
    approval_decided_by TEXT,
    source_item_id TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_items_conversation_seq ON items(conversation_id, seq);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_items_call_output
    ON items(conversation_id, call_id) WHERE type = 'function_call_output';
  CREATE INDEX IF NOT EXISTS idx_items_approval_pending
    ON items(conversation_id, seq) WHERE approval_status = 'pending';
  CREATE UNIQUE INDEX IF NOT EXISTS idx_items_source
    ON items(conversation_id, source_item_id) WHERE source_item_id IS NOT NULL;
`

/** 建出旧五表；不创建/修改任何 runtime_* 表。 */
export function createLegacySchema(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(LEGACY_SCHEMA_SQL)
}
