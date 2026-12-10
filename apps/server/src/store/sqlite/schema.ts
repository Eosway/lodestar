import type { DatabaseSync } from 'node:sqlite'

import { TERMINAL_STATUSES } from '@eosway/lodestar-spec'

import { StoreBusyError } from '../errors.js'

export const DEFAULT_BUSY_TIMEOUT_MS = 5000
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6

/**
 * `runs.conversation_id` 部分唯一索引里的终态字面量。
 *
 * 手抄四个状态会让 `expired` 之类的增补静默漏掉——漏掉的那天，一个跑了超时的 run 会
 * 永远占着会话的「活跃」名额，用户再也开不了下一轮。词汇表只有一个真相（spec）。
 */
const TERMINAL_LITERALS = TERMINAL_STATUSES.map((status) => `'${status}'`).join(', ')

/** PRAGMA 与迁移：失败时由构造函数还锁并原样抛出。 */
export function initSchema(db: DatabaseSync, busyTimeoutMs: number, onDestructive?: DestructiveMigrationSink): void {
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
        conversation_id TEXT,
        archived_at TEXT,
        trigger_item_id TEXT,
        previous_run_id TEXT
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

      -- 多轮会话：只存不注入。表里**不存**页面清单（routes）——那是每轮提交的运行期选项，
      -- 存下来就等于让会话绑死某个前端版本。
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        title TEXT,
        created_at TEXT NOT NULL,
        archived_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_actor_created ON conversations(actor_id, created_at DESC);

      -- 会话消息：(conversation_id, seq) 即「会话内唯一序号」，顺序由存储层连续分配。
      -- run_id 只是溯源指针，**不加外键**：消息属于会话，不随 run 归档/清理消失，
      -- 归属关系只在 conversation_id 上。
      CREATE TABLE IF NOT EXISTS conversation_messages (
        conversation_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        run_id TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, seq),
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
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
        provider_call_id TEXT,
        model_visible_text TEXT,
        model_visible_bytes INTEGER,
        model_visible_truncated INTEGER,
        result_projection TEXT,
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
        consumed_at TEXT,
        -- 发起这次确认时的入参快照，已脱敏（与审计的 input_payload 同口径）：
        -- 崩溃或长时间等待后仍能回答「模型当时想写什么」。
        args_redacted TEXT,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_confirmations_run_pending ON confirmations(run_id, requested_at)
        WHERE decision IS NULL;

      -- 会话条目（06 §2.1）：取代 conversation_messages 的真源。
      -- 行上是「要建索引、要当查询条件」的字段（type/role/call_id、四个审批列），
      -- 各自的内容装进 payload 的 JSON——塞进 JSON 就建不出下面这两个唯一索引。
      -- run_id 只是溯源指针（system/summary 无 run），不加外键：条目属于会话，不随 run 归档消失。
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
        approval_decided_by TEXT
      );

      -- 会话级源序唯一：seq 是确定性组装与游标分页的唯一排序真源。
      CREATE UNIQUE INDEX IF NOT EXISTS idx_items_conversation_seq ON items(conversation_id, seq);
      -- 一条 call 至多一条 output：写入用 INSERT OR IGNORE，靠它把「状态已终态、结果还没写」
      -- 的半完成窗口补成幂等（06 §2.5 第 8 条）。
      CREATE UNIQUE INDEX IF NOT EXISTS idx_items_call_output
        ON items(conversation_id, call_id) WHERE type = 'function_call_output';
      -- 待办审批的查询路径：只索引还在等的那几行。
      CREATE INDEX IF NOT EXISTS idx_items_approval_pending
        ON items(conversation_id, seq) WHERE approval_status = 'pending';
    `)
  ensureRunColumns(db)
  ensureInvocationColumns(db, onDestructive)
  ensureConfirmationColumns(db, onDestructive)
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
  // 多轮：老库补列（历史行保持 `NULL` = 不属任何会话），随后无条件重建索引。
  // 索引不能写进上面那段 `db.exec`：老库那时还没有这一列，整段脚本会在这里炸掉。
  if (!columns.has('conversation_id')) db.exec('ALTER TABLE runs ADD COLUMN conversation_id TEXT')
  // 执行记录与会话条目的关联列（06 §2.3）：可空、老库补列时为 NULL（不做回填）。
  if (!columns.has('trigger_item_id')) db.exec('ALTER TABLE runs ADD COLUMN trigger_item_id TEXT')
  if (!columns.has('previous_run_id')) db.exec('ALTER TABLE runs ADD COLUMN previous_run_id TEXT')
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_conversation_active ON runs(conversation_id)
      WHERE conversation_id IS NOT NULL AND status NOT IN (${TERMINAL_LITERALS})`)
}

export function ensureInvocationColumns(db: DatabaseSync, onDestructive?: DestructiveMigrationSink): void {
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
    // provider 给的调用 id：老库补列时历史行为 NULL，读回即 undefined（不回填、不伪造）。
    ['provider_call_id', 'TEXT'],
    // 模型当轮看到的正文：老库补列时历史行为 NULL，读回即 undefined（不回填、不伪造）。
    ['model_visible_text', 'TEXT'],
    ['model_visible_bytes', 'INTEGER'],
    ['model_visible_truncated', 'INTEGER'],
    // 工具结果的结构投影：补列不补值，老行 NULL 即 `undefined`（不回填、不伪造）。
    ['result_projection', 'TEXT'],
  ]
  for (const [name, type] of additions) {
    if (!columns.has(name)) db.exec(`ALTER TABLE tool_invocations ADD COLUMN ${name} ${type}`)
  }
  // 老库降级：`purpose` 恒为 'unknown'、无人读，字段已从契约里删掉。
  // 留着这一列只会让后来的人以为它有来源；DROP 比留个 NULL 列诚实。
  if (columns.has('purpose')) dropColumn(db, 'tool_invocations', 'purpose', onDestructive)
}

/** 一条将在开库过程中执行的破坏性结构迁移：语句原文 + 受影响行数。 */
export interface DestructiveMigration {
  readonly statement: string
  readonly table: string
  readonly column: string
  /** 按「该列非 NULL 的行数」计的受影响面：DROP 之后这些值就没了。 */
  readonly affectedRows: number
}

/** 破坏性迁移的可见性出口：在语句执行**之前**被调用，让「只想看看」的人也知道库被改过。 */
export type DestructiveMigrationSink = (migration: DestructiveMigration) => void

/** 只读地数一数这一列有多少非 NULL 值；数不出来（表不存在等）按 0 处理，不能挡住迁移本身。 */
function countNonNull(db: DatabaseSync, table: string, column: string): number {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IS NOT NULL`).get() as unknown as { n?: unknown } | undefined
    return Number(row?.n ?? 0)
  } catch {
    return 0
  }
}

/** 老库补 `args_redacted`：只加列不回填，幂等、重复执行不报错。 */
export function ensureConfirmationColumns(db: DatabaseSync, onDestructive?: DestructiveMigrationSink): void {
  const columns = new Set((db.prepare('PRAGMA table_info(confirmations)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
  if (!columns.has('args_redacted')) db.exec('ALTER TABLE confirmations ADD COLUMN args_redacted TEXT')
  // 0.3.0 起确认接口没有理由字段，这一列无人写、无人读，字段已从契约里删掉。
  // 与 `tool_invocations.purpose` 同一处置：DROP 比留个恒为 NULL 的列诚实。
  // 老行里的 `decision = 'comment'` 不受影响——那是取值，不是这一列。
  if (columns.has('comment')) dropColumn(db, 'confirmations', 'comment', onDestructive)
}

/**
 * 执行一条 `DROP COLUMN`，先把「要丢什么」交出去。
 *
 * 这是不可逆的结构迁移：`--dry-run` 也照样走这里（它要读同一份数据，必须开库）。
 * 所以告警必须在 `exec` **之前**发出，行数也在这一列还在的时候数——DROP 之后就没有数可数了。
 */
function dropColumn(db: DatabaseSync, table: string, column: string, onDestructive?: DestructiveMigrationSink): void {
  const statement = `ALTER TABLE ${table} DROP COLUMN ${column}`
  onDestructive?.({ statement, table, column, affectedRows: countNonNull(db, table, column) })
  db.exec(statement)
}

function isBusyError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown }).errcode
  return errcode === SQLITE_BUSY || errcode === SQLITE_LOCKED
}

/** 锁等待超时换成可判别错误；其他错误原样抛出，不改既有语义。 */
export function toStoreError(operation: string, error: unknown): unknown {
  return isBusyError(error) ? new StoreBusyError(operation, error) : error
}
