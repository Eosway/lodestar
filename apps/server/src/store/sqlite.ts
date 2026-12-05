import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { TERMINAL_STATUSES, type ErrorCode, type SseEventType, type TaskStatus } from '@eosway/lodestar-spec'

import { acquireDatabaseLock, type DbLock, type DbLockLogger } from '../db-lock.js'
import { RunAlreadyTerminalError, StoreBusyError } from './errors.js'
import type {
  ConfirmationDecisionKind,
  ConfirmationRecord,
  InvocationFilter,
  InvocationPage,
  PruneOptions,
  PrunePlan,
  PruneResult,
  RunEventRecord,
  RunFilter,
  RunRecord,
  RunStore,
  ToolInvocationRecord,
} from './types.js'

interface RunRow {
  readonly id: string
  readonly task_id: string | null
  readonly owner_id: string
  readonly owner_name: string | null
  readonly status: string
  readonly input: string
  readonly created_at: string
  readonly started_at: string | null
  readonly ended_at: string | null
  readonly error_code: string | null
  readonly idempotency_key: string | null
  readonly archived_at: string | null
}

interface EventRow {
  readonly run_id: string
  readonly seq: number
  readonly type: string
  readonly at: string
  readonly payload: string
}

interface InvocationRow {
  readonly id: string
  readonly run_id: string
  readonly task_id: string | null
  readonly step_index: number | null
  readonly purpose: string | null
  readonly capset: string | null
  readonly capset_version: string | null
  readonly tool: string
  readonly args_hash: string
  readonly ok: number
  readonly code: string | null
  readonly actor_id: string | null
  readonly actor_name: string | null
  readonly risk_level: string | null
  readonly reason: string | null
  readonly http_status: number | null
  readonly elapsed_ms: number
  readonly created_at: string
  readonly input_payload: string | null
  readonly output_payload: string | null
}

interface ConfirmationRow {
  readonly confirmation_id: string
  readonly run_id: string
  readonly step_index: number
  readonly tool: string
  readonly args_hash: string
  readonly actor_id: string
  readonly risk_level: string
  readonly summary: string | null
  readonly requested_at: string
  readonly expires_at: string
  readonly decided_at: string | null
  readonly decision: string | null
  readonly comment: string | null
  readonly consumed_at: string | null
  readonly args_redacted: string | null
}

function mapRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    taskId: row.task_id ?? row.id,
    ownerId: row.owner_id,
    ownerName: row.owner_name ?? undefined,
    status: row.status as TaskStatus,
    input: row.input,
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
    errorCode: (row.error_code as ErrorCode | null) ?? undefined,
    idempotencyKey: row.idempotency_key ?? undefined,
    archivedAt: row.archived_at ?? undefined,
  }
}

function mapEvent(row: EventRow): RunEventRecord {
  return {
    runId: row.run_id,
    seq: Number(row.seq),
    type: row.type as SseEventType,
    at: row.at,
    payload: JSON.parse(row.payload) as unknown,
  }
}

function mapConfirmation(row: ConfirmationRow): ConfirmationRecord {
  return {
    id: row.confirmation_id,
    runId: row.run_id,
    stepIndex: Number(row.step_index),
    tool: row.tool,
    argsHash: row.args_hash,
    actorId: row.actor_id,
    riskLevel: row.risk_level,
    summary: row.summary ?? undefined,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at ?? undefined,
    decision: (row.decision as ConfirmationDecisionKind | null) ?? undefined,
    comment: row.comment ?? undefined,
    consumedAt: row.consumed_at ?? undefined,
    // 与 `input_payload` 同口径：坏 JSON / NULL 一律降级为 `undefined`，读记录不能因为一行脏数据就抛。
    argsRedacted: parseJsonColumn(row.args_redacted ?? null),
  }
}

function mapInvocation(row: InvocationRow): ToolInvocationRecord {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id ?? undefined,
    stepIndex: row.step_index === null ? 0 : Number(row.step_index),
    purpose: row.purpose ?? undefined,
    capset: row.capset ?? undefined,
    capsetVersion: row.capset_version ?? undefined,
    tool: row.tool,
    argsHash: row.args_hash,
    ok: row.ok === 1,
    code: (row.code as ErrorCode | null) ?? undefined,
    actorId: row.actor_id ?? undefined,
    actorName: row.actor_name ?? undefined,
    riskLevel: row.risk_level ?? undefined,
    reason: row.reason ?? undefined,
    httpStatus: row.http_status === null ? undefined : Number(row.http_status),
    elapsedMs: Number(row.elapsed_ms),
    createdAt: row.created_at,
    inputPayload: parseInputPayload(row.input_payload),
    outputPayload: parseOutputPayload(row.output_payload),
  }
}

/**
 * `TEXT` 列里的 JSON 反序列化：坏 JSON、空串、`NULL` 一律降级为 `undefined`。
 *
 * 审计读取不能因为一行脏数据就整页 500——写入路径由我们控制，但库可能被手工改过或老版本写过。
 */
function parseJsonColumn(raw: string | null): unknown {
  if (raw === null || raw === '') return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/** 载荷的形状校验：`{ value, truncated? }` 对不上就当没有，别把半截数据喂给调用方。 */
function parseInputPayload(raw: string | null): ToolInvocationRecord['inputPayload'] {
  const parsed = parseJsonColumn(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  if (!('value' in parsed)) return undefined

  const candidate = parsed as { value: unknown; truncated?: unknown }
  // 老行没有 `truncated`：按未截断处理，而不是丢掉整条载荷。
  return { value: candidate.value, truncated: candidate.truncated === true }
}

/** 输出载荷多一层 `mode` 校验：`{ mode, value, truncated? }` 对不上就当没有。 */
function parseOutputPayload(raw: string | null): ToolInvocationRecord['outputPayload'] {
  const parsed = parseJsonColumn(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined

  const candidate = parsed as { mode?: unknown; value?: unknown; truncated?: unknown }
  if (candidate.mode !== 'summary' && candidate.mode !== 'full') return undefined
  if (!('value' in candidate)) return undefined
  return { mode: candidate.mode, value: candidate.value, truncated: candidate.truncated === true }
}

function invocationWhere(runId: string, filter: Pick<InvocationFilter, 'tool' | 'ok'>): { where: string; params: Array<string | number> } {
  const clauses = ['run_id = ?']
  const params: Array<string | number> = [runId]

  if (filter.tool !== undefined) {
    clauses.push('tool = ?')
    params.push(filter.tool)
  }
  if (filter.ok !== undefined) {
    clauses.push('ok = ?')
    params.push(filter.ok ? 1 : 0)
  }

  return { where: `WHERE ${clauses.join(' AND ')}`, params }
}

/**
 * `LIMIT/OFFSET` 片段。
 *
 * SQLite 不接受「只有 OFFSET 没有 LIMIT」，因此只有 offset 时补 `LIMIT -1`（不限条数）；
 * 两个都缺省时不生成子句，让查询保持最短。
 */
function pagingClause(filter: InvocationFilter): { sql: string; params: number[] } {
  const offset = Math.max(0, filter.offset ?? 0)
  if (filter.limit === undefined && offset === 0) return { sql: '', params: [] }

  const limit = filter.limit === undefined ? -1 : Math.max(0, filter.limit)
  return { sql: 'LIMIT ? OFFSET ?', params: [limit, offset] }
}

function terminalSlots(): string {
  return TERMINAL_STATUSES.map(() => '?').join(', ')
}

/**
 * `prune` 与 `prunePlan` 共用的归档候选集判据：早于截止时间、尚未归档，默认再限终态。
 *
 * 两边共用同一个构造函数，保证「dry-run 说会归档多少」与「实际归档多少」不会各算一套。
 */
function pruneScope(before: string, options: PruneOptions): { sql: string; params: Array<string | number> } {
  const clauses = ['created_at < ?', 'archived_at IS NULL']
  const params: Array<string | number> = [before]
  if (options.includeActive !== true) {
    clauses.push(`status IN (${terminalSlots()})`)
    params.push(...TERMINAL_STATUSES)
  }
  return { sql: clauses.join(' AND '), params }
}

/**
 * 事件候选集判据：早于截止时间，默认再限终态。
 *
 * 与 `pruneScope` 的差别是**不看 `archived_at`**：上一次被归档、但当时第二步没有跑完的 run，
 * 它的事件仍要被这次清掉（自愈）；反过来，状态闸必须与归档候选集完全一致，否则默认模式会
 * 删掉非终态 run 的事件——那等于把 decision 27 的第二道闸一次放开、此后永久有效。
 */
function pruneEventScope(before: string, options: PruneOptions): { sql: string; params: Array<string | number> } {
  const clauses = ['created_at < ?']
  const params: Array<string | number> = [before]
  if (options.includeActive !== true) {
    clauses.push(`status IN (${terminalSlots()})`)
    params.push(...TERMINAL_STATUSES)
  }
  return { sql: clauses.join(' AND '), params }
}

function ensureParent(path: string): void {
  if (path === ':memory:') return
  mkdirSync(dirname(path), { recursive: true })
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000
const SQLITE_BUSY = 5
const SQLITE_LOCKED = 6

export interface SqliteRunStoreOptions {
  /** 写锁等待上限（毫秒）；缺省 5000，0 表示立刻失败。 */
  readonly busyTimeoutMs?: number
  /**
   * 库锁：缺省开启（`${databasePath}.lock`），传 `false` 关掉。
   *
   * 传 logger 才能看到「接管陈旧锁」那句 warn；不传就是静默接管（测试装配常见）。
   * 内存装配（`MemoryRunStore`）不参与——它没有「同一个库」可争。
   */
  readonly lock?: false | DbLockLogger
}

function isBusyError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown }).errcode
  return errcode === SQLITE_BUSY || errcode === SQLITE_LOCKED
}

/** 锁等待超时换成可判别错误；其他错误原样抛出，不改既有语义。 */
function toStoreError(operation: string, error: unknown): unknown {
  return isBusyError(error) ? new StoreBusyError(operation, error) : error
}

/**
 * 所有写路径的唯一入口：同步执行单条语句，并把锁等待超时归一成 `StoreBusyError`。
 *
 * 单条语句本身原子，所以这里不开事务；本方法不提供跨语句原子性，
 * 需要「多条写入要么全落要么全不落」时应另加显式事务方法，而不是依赖调用顺序。
 *
 * 回调返回 Promise 或 thenable 时直接报错：调用方会以为写已完成，实际语句还没跑完，
 * 锁等待与「先写后读」的顺序保证都会失效。判定按结构来（看 `then` 是不是函数），
 * 不按 `instanceof Promise`——后者漏掉 thenable 与跨 realm 的 PromiseLike。
 */
export function runWrite(operation: string, write: () => void): void {
  let pending: unknown
  try {
    pending = (write as () => unknown)()
  } catch (error) {
    throw toStoreError(operation, error)
  }
  if (isThenable(pending)) throw new Error(`写回调必须是同步的：${operation} 返回了 Promise 或 thenable`)
}

function isThenable(value: unknown): boolean {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function'
}

/**
 * SQLite RunStore：单机第一阶段实现。
 *
 * 使用 node:sqlite，不引入原生扩展依赖；接口保持异步，后续可换 PostgreSQL/MySQL。
 */
export class SqliteRunStore implements RunStore {
  readonly #db: DatabaseSync
  readonly #lock: DbLock | undefined

  constructor(path: string, options: SqliteRunStoreOptions = {}) {
    ensureParent(path)
    // 先抢锁再开库：抢不到就什么都不留下（连一次建表都不该发生）。
    this.#lock = options.lock === false ? undefined : acquireDatabaseLock(path, { logger: options.lock === undefined ? undefined : options.lock })
    try {
      this.#db = new DatabaseSync(path)
    } catch (error) {
      // 开库失败要把刚抢到的锁还回去，否则这份库会被一把没人持有的锁挡住。
      this.#lock?.release()
      throw error
    }
    const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS))
    try {
      this.#initSchema(busyTimeoutMs)
    } catch (error) {
      // 初始化（PRAGMA / 建表 / 补列）失败也要还锁：否则这把锁挡住的下一个进程就是**自己**的第二次启动。
      // 收尾本身再失败也不能顶掉原始错误——那个才是要报给运维的原因；次生错误挂在非枚举字段上。
      const swallow = (secondary: unknown): void => {
        Object.defineProperty(error, 'cleanupError', { value: secondary, configurable: true, enumerable: false, writable: true })
      }
      try {
        this.#db.close()
      } catch (closeError) {
        swallow(closeError)
      }
      try {
        this.#lock?.release()
      } catch (releaseError) {
        swallow(releaseError)
      }
      throw error
    }
  }

  /** PRAGMA 与迁移：失败时由构造函数还锁并原样抛出。 */
  #initSchema(busyTimeoutMs: number): void {
    this.#db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    this.#db.exec('PRAGMA foreign_keys = ON')
    this.#db.exec('PRAGMA journal_mode = WAL')
    this.#db.exec(`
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
    this.#ensureRunColumns()
    this.#ensureInvocationColumns()
    this.#ensureConfirmationColumns()
  }

  /** 当前连接实际生效的写锁等待上限，读自 `PRAGMA busy_timeout`。 */
  get busyTimeoutMs(): number {
    const row = this.#db.prepare('PRAGMA busy_timeout').get() as unknown as { timeout: number }
    return Number(row.timeout)
  }

  /**
   * 所有写路径的统一执行入口，见模块级 `runWrite`：同步执行单条语句、
   * 把锁等待超时归一成 `StoreBusyError`、拒绝异步回调。
   */
  #write(operation: string, write: () => void): void {
    runWrite(operation, write)
  }

  #ensureRunColumns(): void {
    const columns = new Set((this.#db.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
    if (!columns.has('task_id')) this.#db.exec('ALTER TABLE runs ADD COLUMN task_id TEXT')
    // 只补列，不重建表：老库里的行与索引都保持原样，`NULL` 即「未归档」。
    if (!columns.has('archived_at')) this.#db.exec('ALTER TABLE runs ADD COLUMN archived_at TEXT')
    if (!columns.has('idempotency_key')) {
      this.#db.exec('ALTER TABLE runs ADD COLUMN idempotency_key TEXT')
      this.#db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(owner_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL`)
    }
  }

  #ensureInvocationColumns(): void {
    const columns = new Set((this.#db.prepare('PRAGMA table_info(tool_invocations)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
    const additions: Array<[string, string]> = [
      ['actor_id', 'TEXT'],
      ['actor_name', 'TEXT'],
      ['risk_level', 'TEXT'],
      ['reason', 'TEXT'],
      ['http_status', 'INTEGER'],
      ['task_id', 'TEXT'],
      ['step_index', 'INTEGER'],
      ['purpose', 'TEXT'],
      ['capset', 'TEXT'],
      ['capset_version', 'TEXT'],
      // 审计载荷：TEXT 存 JSON。老库补列时历史行为 NULL，读回即 undefined。
      ['input_payload', 'TEXT'],
      ['output_payload', 'TEXT'],
    ]
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.#db.exec(`ALTER TABLE tool_invocations ADD COLUMN ${name} ${type}`)
    }
  }

  /** 老库补 `args_redacted`：只加列不回填，幂等、重复执行不报错。 */
  #ensureConfirmationColumns(): void {
    const columns = new Set((this.#db.prepare('PRAGMA table_info(confirmations)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
    if (!columns.has('args_redacted')) this.#db.exec('ALTER TABLE confirmations ADD COLUMN args_redacted TEXT')
  }

  async create(run: RunRecord): Promise<void> {
    this.#write('create', () => {
      this.#db
        .prepare(
          `INSERT INTO runs (id, task_id, owner_id, owner_name, status, input, created_at, started_at, ended_at, error_code, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          run.id,
          run.taskId,
          run.ownerId,
          run.ownerName ?? null,
          run.status,
          run.input,
          run.createdAt,
          run.startedAt ?? null,
          run.endedAt ?? null,
          run.errorCode ?? null,
          run.idempotencyKey ?? null
        )
    })
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    const row = this.#db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow | undefined
    return row ? mapRun(row) : undefined
  }

  async list(filter: RunFilter = {}): Promise<readonly RunRecord[]> {
    const clauses: string[] = []
    const params: Array<string | number> = []

    if (filter.ownerId !== undefined) {
      clauses.push('owner_id = ?')
      params.push(filter.ownerId)
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    // 归档即逻辑删除：默认不出现在列表里，`includeArchived` 才一起查。
    if (filter.includeArchived !== true) clauses.push('archived_at IS NULL')
    // 供 reconcile 取尽「还没收口的 run」：不能靠「最新 N 条」的窗口，归档后行只增不减。
    if (filter.nonTerminal === true) {
      clauses.push(`status NOT IN (${terminalSlots()})`)
      params.push(...TERMINAL_STATUSES)
    }
    // 排除本进程在跑的 run：必须进 WHERE，不能取回后再跳过（跳过的行仍占分页窗口）。
    if (filter.excludeIds !== undefined && filter.excludeIds.length > 0) {
      clauses.push(`id NOT IN (${filter.excludeIds.map(() => '?').join(', ')})`)
      params.push(...filter.excludeIds)
    }

    const limit = Math.max(0, Math.min(filter.limit ?? 50, 200))
    params.push(limit)
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.#db.prepare(`SELECT * FROM runs ${where} ORDER BY created_at DESC LIMIT ?`).all(...params) as unknown as RunRow[]

    return rows.map(mapRun)
  }

  /**
   * 幂等键随归档行一起保留，这是刻意的：归档后同键重试应当 replay 回同一个 run，
   * 而不是因为「行没了」新建一个 run、把副作用再跑一遍。所以 `prune` 不清
   * `idempotency_key`，唯一索引 `idx_runs_idempotency` 也不动。
   */
  async findByIdempotencyKey(ownerId: string, key: string): Promise<RunRecord | undefined> {
    const row = this.#db.prepare('SELECT * FROM runs WHERE owner_id = ? AND idempotency_key = ?').get(ownerId, key) as unknown as RunRow | undefined
    return row ? mapRun(row) : undefined
  }

  /**
   * 判定与写入是同一条 UPDATE：`NOT IN (终态)` 保证已终态的 run 不会被回退成非终态。
   *
   * 命中 0 行时区分两种原因：run 不存在抛 `run 不存在：<id>`（与 `finalize` 一致），
   * run 已终态抛 `RunAlreadyTerminalError`（业务上的正常拒绝）。未传的 patch 字段保持库里原值。
   *
   * 写入成功即返回，不回读：回读失败若从这里抛出去，调用方（`#transition`）会把它当成
   * 「迁移失败」，进而把已经成功的 run 收口成 Failed。需要结果就自己再 `get`。
   */
  async updateStatus(runId: string, status: TaskStatus, patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}): Promise<void> {
    const terminalSlots = TERMINAL_STATUSES.map(() => '?').join(', ')
    let changes = 0
    this.#write('updateStatus', () => {
      changes = Number(
        this.#db
          .prepare(
            `UPDATE runs SET status = ?, started_at = COALESCE(?, started_at), ended_at = COALESCE(?, ended_at), error_code = COALESCE(?, error_code)
           WHERE id = ? AND status NOT IN (${terminalSlots})`
          )
          .run(status, patch.startedAt ?? null, patch.endedAt ?? null, patch.errorCode ?? null, runId, ...TERMINAL_STATUSES).changes
      )
    })

    if (changes === 0) {
      if (!this.#exists(runId)) throw new Error(`run 不存在：${runId}`)
      throw new RunAlreadyTerminalError(runId)
    }
  }

  /**
   * 判定与写入是同一条 UPDATE：`NOT IN (终态)` 命中 0 行即已写过终态。
   * 未传的 patch 字段保持原值（与内存实现一致）；run 不存在时抛错。
   */
  async finalize(runId: string, status: TaskStatus, patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}): Promise<boolean> {
    const terminalSlots = TERMINAL_STATUSES.map(() => '?').join(', ')
    let changes = 0
    this.#write('finalize', () => {
      changes = Number(
        this.#db
          .prepare(
            `UPDATE runs SET status = ?, started_at = COALESCE(?, started_at), ended_at = COALESCE(?, ended_at), error_code = COALESCE(?, error_code)
           WHERE id = ? AND status NOT IN (${terminalSlots})`
          )
          .run(status, patch.startedAt ?? null, patch.endedAt ?? null, patch.errorCode ?? null, runId, ...TERMINAL_STATUSES).changes
      )
    })

    if (changes > 0) return true
    if (!this.#exists(runId)) throw new Error(`run 不存在：${runId}`)
    return false
  }

  #exists(runId: string): boolean {
    return this.#db.prepare('SELECT 1 AS hit FROM runs WHERE id = ?').get(runId) !== undefined
  }

  async createConfirmation(record: ConfirmationRecord): Promise<void> {
    this.#write('createConfirmation', () => {
      this.#db
        .prepare(
          `INSERT INTO confirmations (confirmation_id, run_id, step_index, tool, args_hash, actor_id, risk_level, summary, requested_at, expires_at, args_redacted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.runId,
          record.stepIndex,
          record.tool,
          record.argsHash,
          record.actorId,
          record.riskLevel,
          record.summary ?? null,
          record.requestedAt,
          record.expiresAt,
          // 传进来时已经是脱敏后的值（Hub 侧只脱敏一次）；这里只做序列化。
          record.argsRedacted === undefined ? null : JSON.stringify(record.argsRedacted)
        )
    })
  }

  async pendingConfirmationById(confirmationId: string): Promise<ConfirmationRecord | undefined> {
    const row = this.#db.prepare('SELECT * FROM confirmations WHERE confirmation_id = ? AND decision IS NULL').get(confirmationId) as
      ConfirmationRow | undefined
    return row ? mapConfirmation(row) : undefined
  }

  async listPendingConfirmations(runId: string): Promise<readonly ConfirmationRecord[]> {
    const rows = this.#db
      .prepare('SELECT * FROM confirmations WHERE run_id = ? AND decision IS NULL ORDER BY requested_at ASC')
      .all(runId) as unknown as ConfirmationRow[]
    return rows.map(mapConfirmation)
  }

  /**
   * 判定与写入同一条 UPDATE：`decision IS NULL` 命中 0 行即别人先裁决了。
   *
   * 命中 0 行时回读一次，把「已经确认过/已超时」的那行交给调用方，端点据此回 409 并说明原因；
   * 行不存在则 `record` 为 `undefined`（404）。
   */
  async decideConfirmation(
    confirmationId: string,
    decision: ConfirmationDecisionKind,
    decidedAt: string,
    comment?: string
  ): Promise<{ readonly applied: boolean; readonly record?: ConfirmationRecord }> {
    let changes = 0
    this.#write('decideConfirmation', () => {
      changes = Number(
        this.#db
          .prepare('UPDATE confirmations SET decision = ?, decided_at = ?, comment = ? WHERE confirmation_id = ? AND decision IS NULL')
          .run(decision, decidedAt, comment ?? null, confirmationId).changes
      )
    })

    const row = this.#db.prepare('SELECT * FROM confirmations WHERE confirmation_id = ?').get(confirmationId) as unknown as ConfirmationRow | undefined
    return { applied: changes > 0, record: row ? mapConfirmation(row) : undefined }
  }

  async consumeConfirmation(confirmationId: string, consumedAt: string): Promise<boolean> {
    let changes = 0
    this.#write('consumeConfirmation', () => {
      changes = Number(
        this.#db.prepare('UPDATE confirmations SET consumed_at = ? WHERE confirmation_id = ? AND consumed_at IS NULL').run(consumedAt, confirmationId).changes
      )
    })
    return changes > 0
  }

  async appendEvent(event: RunEventRecord): Promise<void> {
    this.#write('appendEvent', () => {
      this.#db
        .prepare('INSERT INTO run_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)')
        .run(event.runId, event.seq, event.type, event.at, JSON.stringify(event.payload))
    })
  }

  async events(runId: string, afterSeq = 0, limit?: number): Promise<readonly RunEventRecord[]> {
    const statement =
      limit === undefined
        ? this.#db.prepare('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC')
        : this.#db.prepare('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')

    const rows = (limit === undefined ? statement.all(runId, afterSeq) : statement.all(runId, afterSeq, Math.max(0, limit))) as unknown as EventRow[]
    return rows.map(mapEvent)
  }

  async appendToolInvocation(record: ToolInvocationRecord): Promise<void> {
    this.#write('appendToolInvocation', () => {
      this.#db
        .prepare(
          `INSERT INTO tool_invocations (id, run_id, task_id, step_index, purpose, capset, capset_version, tool, args_hash, ok, code, actor_id, actor_name, risk_level, reason, http_status, elapsed_ms, created_at, input_payload, output_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.runId,
          record.taskId ?? null,
          record.stepIndex,
          record.purpose ?? null,
          record.capset ?? null,
          record.capsetVersion ?? null,
          record.tool,
          record.argsHash,
          record.ok ? 1 : 0,
          record.code ?? null,
          record.actorId ?? null,
          record.actorName ?? null,
          record.riskLevel ?? null,
          record.reason ?? null,
          record.httpStatus ?? null,
          record.elapsedMs,
          record.createdAt,
          record.inputPayload === undefined ? null : JSON.stringify(record.inputPayload),
          record.outputPayload === undefined ? null : JSON.stringify(record.outputPayload)
        )
    })
  }

  async toolInvocations(runId: string, filter: InvocationFilter = {}): Promise<readonly ToolInvocationRecord[]> {
    const { where, params } = invocationWhere(runId, filter)
    const paging = pagingClause(filter)

    const rows = this.#db
      .prepare(`SELECT * FROM tool_invocations ${where} ORDER BY created_at ASC, id ASC ${paging.sql}`)
      .all(...params, ...paging.params) as unknown as InvocationRow[]
    return rows.map(mapInvocation)
  }

  async countInvocations(runId: string, filter: Pick<InvocationFilter, 'tool' | 'ok'> = {}): Promise<number> {
    const { where, params } = invocationWhere(runId, filter)
    const row = this.#db.prepare(`SELECT COUNT(*) AS n FROM tool_invocations ${where}`).get(...params) as unknown as { n: number }
    return Number(row.n)
  }

  /**
   * `total` 用标量子查询，与本页 `items` 在同一条语句里求值，因此来自同一快照。
   *
   * 不能写成 `COUNT(*) OVER ()`：窗口只在有行时才有值，`offset` 越界那一页会读出
   * `total: 0`，翻过末页后界面显示「共 0 条」。窗口版还会让每页物化整个 run 的匹配行再排序
   * （`USE TEMP B-TREE FOR ORDER BY`），标量子查询只按 `run_id` 走一次索引。
   */
  async invocationsPage(runId: string, filter: InvocationFilter = {}): Promise<InvocationPage> {
    const { where, params } = invocationWhere(runId, filter)
    const paging = pagingClause(filter)

    const rows = this.#db
      .prepare(
        `SELECT *, (SELECT COUNT(*) FROM tool_invocations ${where}) AS total FROM tool_invocations ${where} ORDER BY created_at ASC, id ASC ${paging.sql}`
      )
      .all(...params, ...params, ...paging.params) as unknown as Array<InvocationRow & { total: number }>

    return { items: rows.map(mapInvocation), total: rows.length === 0 ? await this.countInvocations(runId, filter) : Number(rows[0]?.total) }
  }

  /**
   * 逻辑删除：先给早于 `before` 的 run 打 `archived_at`，再删掉候选 run 的事件。
   *
   * 两步在同一 `BEGIN IMMEDIATE` 事务里：中断要么落在「什么都没做」，要么落在「都做完」，
   * 不会留下「`archived_at` 已写、事件还在」的中间态（decision 27 §2）。异常原样抛出，
   * 锁等待超时仍由 `#write` 归一成 `StoreBusyError`。
   *
   * 注意两条语句的判据**不同源**：`UPDATE` 用 `pruneScope`（未归档 + 状态闸），
   * `DELETE` 用 `pruneEventScope`（状态闸 + 不看是否已归档，用来补删上次中断的残事件）。
   * `runs` 行与 `tool_invocations` 都不删：详情与审计仍可读，外键也不会级联。
   */
  async prune(before: string, options: PruneOptions = {}): Promise<PruneResult> {
    const archivedAt = new Date().toISOString()
    const scope = pruneScope(before, options)
    const eventScope = pruneEventScope(before, options)
    let archivedRuns = 0
    let deletedEvents = 0

    this.#write('prune', () => {
      this.#db.exec('BEGIN IMMEDIATE')
      try {
        archivedRuns = Number(this.#db.prepare(`UPDATE runs SET archived_at = ? WHERE ${scope.sql}`).run(archivedAt, ...scope.params).changes)
        deletedEvents = Number(
          this.#db.prepare(`DELETE FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE ${eventScope.sql})`).run(...eventScope.params).changes
        )
        this.#db.exec('COMMIT')
      } catch (error) {
        try {
          this.#db.exec('ROLLBACK')
        } catch (rollbackError) {
          // SQLite 在多数错误下已经自行回滚，这里只是兜底，所以不让 ROLLBACK 的异常覆盖原始错误。
          // 但也不静默丢弃：把它挂到即将抛出的原始错误上（不改抛出类型，`StoreBusyError` 等语义不变），
          // 排查时能看到「回滚也失败了」这一事实。真走到「ROLLBACK 失败且事务仍开着」说明连接状态
          // 已不可信，属需要人工介入的异常。
          //
          // `rollbackError` 取 message 且可枚举：pino / JSON.stringify 只吃可枚举属性，
          // 挂原始对象会让这条信息在日志里消失。需要堆栈时读非枚举的 `rollbackErrorCause`。
          //
          // 已知限制：pino 不展开 `StoreBusyError.cause`，所以将来这条错误若经由
          // `runHubLogger.error({ err: error })` 输出，`rollbackError` 仍会丢。今天 `prune` 只走 CLI，暂不可达。
          //
          // 用打桩 `DatabaseSync.prototype.exec` 可覆盖这条路径，当前仓库里没有用例。
          if (error !== null && typeof error === 'object') {
            const message = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
            try {
              Object.defineProperty(error, 'rollbackError', { value: message, configurable: true, enumerable: true })
              Object.defineProperty(error, 'rollbackErrorCause', { value: rollbackError, configurable: true, enumerable: false })
            } catch {
              // 附加信息尽力而为：原始错误若被 freeze（今天不可达，`node:sqlite` 抛的是普通 Error），
              // defineProperty 会抛 TypeError——那会把真正的原始错误顶掉，比丢一条附加信息严重得多。
            }
          }
        }
        throw error
      }
    })

    return { archivedRuns, deletedEvents }
  }

  /**
   * 与 `prune` 同一判据的只读计数；不写库，供 dry-run 先看影响面。
   *
   * `runs` / `byStatus` / `activeRuns` 描述「将被归档的 run」，用 `pruneScope`；
   * `events` 描述「将被删事件所属的 run」，用 `pruneEventScope`——两者不同源是有意的，
   * 自愈场景下「待删的残事件」不属于本次归档候选集。
   */
  async prunePlan(before: string, options: PruneOptions = {}): Promise<PrunePlan> {
    const scope = pruneScope(before, options)
    const eventScope = pruneEventScope(before, options)
    const rows = this.#db.prepare(`SELECT status, COUNT(*) AS n FROM runs WHERE ${scope.sql} GROUP BY status`).all(...scope.params) as unknown as Array<{
      status: string
      n: number
    }>

    const byStatus: Partial<Record<TaskStatus, number>> = {}
    let runs = 0
    for (const row of rows) {
      byStatus[row.status as TaskStatus] = Number(row.n)
      runs += Number(row.n)
    }

    const counted = this.#db
      .prepare(`SELECT COUNT(*) AS n FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE ${eventScope.sql})`)
      .get(...eventScope.params) as unknown as {
      n: number
    }

    const activeRuns =
      options.includeActive === true
        ? (this.#db
            .prepare(
              `SELECT id, status FROM runs WHERE created_at < ? AND archived_at IS NULL AND status NOT IN (${terminalSlots()})
               ORDER BY created_at ASC`
            )
            .all(before, ...TERMINAL_STATUSES) as unknown as Array<{ id: string; status: string }>)
        : []

    return {
      runs,
      events: Number(counted.n),
      byStatus,
      activeRuns: activeRuns.map((row) => ({ id: row.id, status: row.status as TaskStatus })),
    }
  }

  close(): void {
    try {
      this.#db.close()
    } finally {
      // 库关没关成功，锁都要还：留着它就等于宣布「这个库永远有人在写」。
      this.#lock?.release()
    }
  }
}
