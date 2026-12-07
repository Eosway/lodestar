import type { DatabaseSync } from 'node:sqlite'

import { StoreBusyError } from '../errors.js'

export const DEFAULT_BUSY_TIMEOUT_MS = 5000
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6

/** PRAGMA 与迁移：失败时由构造函数还锁并原样抛出。 */
export function initSchema(db: DatabaseSync, busyTimeoutMs: number): void {
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        owner_id TEXT NOT NULL,
        owner_name TEXT,
        status TEXT NOT NULL,
        input TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        error_code TEXT,
        idempotency_key TEXT,
        archived_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_runs_owner_created ON runs(owner_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs(status, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(owner_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS run_events (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (run_id, seq),
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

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
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      -- 审计分页固定按 run_id 过滤、按 (created_at, id) 排序；索引末尾带 id 让排序也走索引。
      CREATE INDEX IF NOT EXISTS idx_invocations_run_created ON tool_invocations(run_id, created_at, id);

      -- 等待确认的请求：裁决列全为 NULL 即「仍在等」，条件 UPDATE 靠它保证只裁决一次。
      CREATE TABLE IF NOT EXISTS confirmations (
        confirmation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        tool TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        summary TEXT,
        requested_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_at TEXT,
        decision TEXT,
        comment TEXT,
        consumed_at TEXT,
        -- 发起这次确认时的入参快照，已脱敏（与审计的 input_payload 同口径）：
        -- 崩溃或长时间等待后仍能回答「模型当时想写什么」。
        args_redacted TEXT,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_confirmations_run_pending ON confirmations(run_id, requested_at)
        WHERE decision IS NULL;
    `)
  ensureRunColumns(db)
  ensureInvocationColumns(db)
  ensureConfirmationColumns(db)
}

export function ensureRunColumns(db: DatabaseSync): void {
  const columns = new Set((db.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
  if (!columns.has('task_id')) db.exec('ALTER TABLE runs ADD COLUMN task_id TEXT')
  // 只补列，不重建表：老库里的行与索引都保持原样，`NULL` 即「未归档」。
  if (!columns.has('archived_at')) db.exec('ALTER TABLE runs ADD COLUMN archived_at TEXT')
  if (!columns.has('idempotency_key')) {
    db.exec('ALTER TABLE runs ADD COLUMN idempotency_key TEXT')
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(owner_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL`)
  }
}

export function ensureInvocationColumns(db: DatabaseSync): void {
  const columns = new Set((db.prepare('PRAGMA table_info(tool_invocations)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
  const additions: Array<[string, string]> = [
    ['actor_id', 'TEXT'],
    ['actor_name', 'TEXT'],
    ['risk_level', 'TEXT'],
    ['reason', 'TEXT'],
    ['http_status', 'INTEGER'],
    ['task_id', 'TEXT'],
    ['step_index', 'INTEGER'],
    ['capset', 'TEXT'],
    ['capset_version', 'TEXT'],
    // 审计载荷：TEXT 存 JSON。老库补列时历史行为 NULL，读回即 undefined。
    ['input_payload', 'TEXT'],
    ['output_payload', 'TEXT'],
  ]
  for (const [name, type] of additions) {
    if (!columns.has(name)) db.exec(`ALTER TABLE tool_invocations ADD COLUMN ${name} ${type}`)
  }
  // 老库降级：`purpose` 恒为 'unknown'、无人读，字段已从契约里删掉。
  // 留着这一列只会让后来的人以为它有来源；DROP 比留个 NULL 列诚实。
  if (columns.has('purpose')) db.exec('ALTER TABLE tool_invocations DROP COLUMN purpose')
}

/** 老库补 `args_redacted`：只加列不回填，幂等、重复执行不报错。 */
export function ensureConfirmationColumns(db: DatabaseSync): void {
  const columns = new Set((db.prepare('PRAGMA table_info(confirmations)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
  if (!columns.has('args_redacted')) db.exec('ALTER TABLE confirmations ADD COLUMN args_redacted TEXT')
}

function isBusyError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown }).errcode
  return errcode === SQLITE_BUSY || errcode === SQLITE_LOCKED
}

/** 锁等待超时换成可判别错误；其他错误原样抛出，不改既有语义。 */
export function toStoreError(operation: string, error: unknown): unknown {
  return isBusyError(error) ? new StoreBusyError(operation, error) : error
}
