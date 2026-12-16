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
        -- 用量（0.4.0 包一）：可空——「没有这个数」与「数是 0」不是一回事，
        -- 上游网关不报 cache 时必须留 NULL，写 0 会被读成「缓存完全没命中」。
        usage_input INTEGER,
        usage_output INTEGER,
        usage_cache_read INTEGER,
        usage_cache_write INTEGER,
        model_calls INTEGER,
        -- 「缺必填参数、等用户补字段」收的口：1 才表示等用户补字段，NULL 即不是。
        needs_input INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_runs_actor_created ON runs(actor_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs(status, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(actor_id, idempotency_key)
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

      -- 会话条目（06 §2.1）：会话内容的唯一真源。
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
        approval_decided_by TEXT,
        -- 由哪条 form_submission 生成了这条调用：表单提交的幂等锚（I2）。
        -- 只在「人填表 → 待批调用」这一路有值，其余条目恒 NULL。
        source_item_id TEXT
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
      -- 表单提交的幂等锚：同一个 source_item_id 在同一会话里至多一条。
      -- 部分索引（WHERE ... IS NOT NULL）：绝大多数条目没有来源，不该进索引。
      CREATE UNIQUE INDEX IF NOT EXISTS idx_items_source
        ON items(conversation_id, source_item_id) WHERE source_item_id IS NOT NULL;
    `)
  ensureRunColumns(db)
  ensureInvocationColumns(db, onDestructive)
  ensureItemColumns(db)
}

/**
 * 老库补列：只补、不回填。
 *
 * 与 `ensureRunColumns` 同一个理由——重建会丢掉整库数据，补列不会；
 * 老行 `source_item_id` 为 `NULL` 即「这条不是表单提交生成的」，语义天然成立。
 */
export function ensureItemColumns(db: DatabaseSync): void {
  const columns = new Set((db.prepare('PRAGMA table_info(items)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
  if (!columns.has('source_item_id')) db.exec('ALTER TABLE items ADD COLUMN source_item_id TEXT')
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_items_source
      ON items(conversation_id, source_item_id) WHERE source_item_id IS NOT NULL`)
}

export function ensureRunColumns(db: DatabaseSync): void {
  const columns = new Set((db.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
  // 只补列，不重建表：老库里的行与索引都保持原样，`NULL` 即「未归档」。
  // 缺 `actor_id` 的库走不到这里（`rebuild.ts` 在 `initSchema` 之前整库重建）。
  if (!columns.has('archived_at')) db.exec('ALTER TABLE runs ADD COLUMN archived_at TEXT')
  if (!columns.has('conversation_id')) db.exec('ALTER TABLE runs ADD COLUMN conversation_id TEXT')
  // 执行记录与会话条目的关联列（06 §2.3）：可空、老库补列时为 NULL（不做回填）。
  if (!columns.has('trigger_item_id')) db.exec('ALTER TABLE runs ADD COLUMN trigger_item_id TEXT')
  if (!columns.has('previous_run_id')) db.exec('ALTER TABLE runs ADD COLUMN previous_run_id TEXT')
  if (!columns.has('model')) db.exec('ALTER TABLE runs ADD COLUMN model TEXT')
  // 用量五列：只补列、不回填。`model_calls` 为 NULL 即「这一轮从未记录过用量」——
  // 它是 `recordUsage` 唯一必写的字段，所以能当存在性判据（四个 token 数各自可能合法地为 NULL）。
  if (!columns.has('usage_input')) db.exec('ALTER TABLE runs ADD COLUMN usage_input INTEGER')
  if (!columns.has('usage_output')) db.exec('ALTER TABLE runs ADD COLUMN usage_output INTEGER')
  if (!columns.has('usage_cache_read')) db.exec('ALTER TABLE runs ADD COLUMN usage_cache_read INTEGER')
  if (!columns.has('usage_cache_write')) db.exec('ALTER TABLE runs ADD COLUMN usage_cache_write INTEGER')
  if (!columns.has('model_calls')) db.exec('ALTER TABLE runs ADD COLUMN model_calls INTEGER')
  // 老库补列、不回填：老行没有这个事实，NULL 即「不是缺参收口」（与 error_code 同一约定）。
  if (!columns.has('needs_input')) db.exec('ALTER TABLE runs ADD COLUMN needs_input INTEGER')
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
  // 老库降级：两个字段已从契约里删掉，留着只会让后来的人以为它们有来源。
  // DROP 比留个 NULL 列诚实。
  if (columns.has('purpose')) dropColumn(db, 'tool_invocations', 'purpose', onDestructive)
  // `task_id` 与 `run_id` 恒为同一个值（第一阶段 1:1），且 executions 已不再是任务维度。
  if (columns.has('task_id')) dropColumn(db, 'tool_invocations', 'task_id', onDestructive)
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

/**
 * 删一张表，先把「要丢什么」交出去。
 *
 * 与 `dropColumn` 同一处置：告警在 `exec` 之前发出，行数在表还在的时候数。
 * 只用于「整张表已从契约里删掉」的收缩步，不做数据搬迁。
 */
export function dropTable(db: DatabaseSync, table: string, onDestructive?: DestructiveMigrationSink): void {
  const statement = `DROP TABLE IF EXISTS ${table}`
  onDestructive?.({ statement, table, column: '*', affectedRows: countRows(db, table) })
  db.exec(statement)
}

/** 只读地数一张表有多少行；表不存在按 0 处理。 */
function countRows(db: DatabaseSync, table: string): number {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as unknown as { n?: unknown } | undefined
    return Number(row?.n ?? 0)
  } catch {
    return 0
  }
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
