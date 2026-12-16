import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { TERMINAL_STATUSES, newItemId, type Item, type TaskStatus } from '@eosway/lodestar-spec'

import { acquireDatabaseLock, type DbLock, type DbLockLogger } from '../../db-lock.js'
import { RunAlreadyTerminalError } from '../errors.js'
import { EXPIRED_APPROVAL_OUTPUT } from '../types.js'
import type {
  ApprovalDecisionInput,
  ApprovalDecisionOutcome,
  ApprovalItemDraft,
  ApprovalOutputInput,
  ConversationActivity,
  DanglingCloseOut,
  ConversationFilter,
  ConversationRecord,
  InvocationFilter,
  InvocationPage,
  FormCallInput,
  FormCallResult,
  ItemDraft,
  ItemFilter,
  PruneOptions,
  PrunePlan,
  PruneResult,
  RunEventRecord,
  RunFilter,
  RunRecord,
  RunStore,
  RunUsage,
  ToolInvocationRecord,
  ToolResultRecord,
} from '../types.js'
import { planPrune, pruneRuns } from './prune.js'
import { invocationWhere, pagingClause, terminalSlots } from './queries.js'
import { rebuildLegacyDatabase } from './rebuild.js'
import {
  mapConversation,
  mapItem,
  serializePayload,
  mapEvent,
  mapInvocation,
  mapRun,
  type ConversationRow,
  type EventRow,
  type InvocationRow,
  type RunRow,
} from './rows.js'
import { DEFAULT_BUSY_TIMEOUT_MS, initSchema, toStoreError, type DestructiveMigrationSink } from './schema.js'
import {
  countPendingApprovals,
  decideApprovalRow,
  expireApprovalRow,
  insertItem,
  insertOutputIgnore,
  listItems,
  selectApprovalTarget,
  selectExpiredPendingApprovals,
  selectConversationActivity,
  selectDanglingCalls,
  insertFormCallRows,
  selectItem,
  selectOutputByCallId,
  selectRunByTriggerItem,
  upsertApprovalItem,
  type ItemStatements,
} from './statements/items.js'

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
  /**
   * 破坏性结构迁移（`DROP COLUMN`）的可见性出口，在语句执行**之前**调用。
   *
   * 开库本身就会跑迁移，`--dry-run` 也一样——不接这个出口，清理脚本会一边丢掉老列里的值、
   * 一边告诉运维「未做任何修改」。
   *
   * **sink 抛错会中止迁移（fail closed，那条 `DROP` 不执行）**：它跑在 `db.exec` 之前，
   * 异常沿构造函数抛出、库与锁一并回滚。别在这里做「尽力而为」的事——它是这条迁移路径上的
   * 一部分，不是旁路通知。
   */
  readonly onDestructiveMigration?: DestructiveMigrationSink
  /**
   * 开库期告警的出口：今天只有一条——「这是 items 之前的旧库，按 D9 整库重建」。
   *
   * 与 `lock` 分开传，是因为它们的生命周期不同：锁只在打开时用一次，而这条 warn 属于
   * 「数据没了」级别的事故线索，不该因为有人关掉了库锁就一起消失。
   */
  readonly logger?: DbLockLogger
  /**
   * 旧库（items 之前的结构）是否允许整库重建；缺省 **`false`**——拒绝启动并把判定特征报出来。
   *
   * 缺省拒绝是因为 `0.3.0` 不迁移（decision 06 §D9）：`latest` 上还是 `0.2.0`，升级用户的会话与
   * 审批记录不该被一次启动悄悄清空。要重建必须显式写 `LODESTAR_DB_RESET=1`。
   *
   * 只读工具同样传 `false`（或干脆不传）：它们开库是为了看数据，顺手清空再打印「未做任何修改」
   * 是最坏的一种结局。不是 `true` 时旧库抛 `LegacySchemaError`，一行都不删。
   */
  readonly allowRebuild?: boolean
}

function ensureParent(path: string): void {
  if (path === ':memory:') return
  mkdirSync(dirname(path), { recursive: true })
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
      // 重建必须排在 `initSchema` 之前：后者的建表段是 `CREATE TABLE IF NOT EXISTS`，
      // 旧库先建出同名新表就再也判不出「这是旧库」了。
      // 缺省**拒绝**重建：静默删库是最难查的一类事故（`latest` 上还是 0.2.0，升级用户的会话不能被一次启动清空）。
      // 只有显式传 `true` 的调用方（`LODESTAR_DB_RESET=1` 的启动路径）才会删表重建。
      rebuildLegacyDatabase(this.#db, { dbPath: path, logger: options.logger, allowRebuild: options.allowRebuild === true })
      initSchema(this.#db, busyTimeoutMs, options.onDestructiveMigration)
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

  async create(run: RunRecord): Promise<void> {
    this.#write('create', () => {
      this.#db
        .prepare(
          `INSERT INTO runs (id, conversation_id, actor_id, status, error_code, trigger_item_id, previous_run_id, idempotency_key, model, created_at, started_at, ended_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          run.id,
          run.conversationId ?? null,
          run.actorId,
          run.status,
          run.errorCode ?? null,
          run.triggerItemId ?? null,
          run.previousRunId ?? null,
          run.idempotencyKey ?? null,
          run.model ?? null,
          run.createdAt,
          run.startedAt ?? null,
          run.endedAt ?? null,
          run.archivedAt ?? null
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

    if (filter.actorId !== undefined) {
      clauses.push('actor_id = ?')
      params.push(filter.actorId)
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
  async findByIdempotencyKey(actorId: string, key: string): Promise<RunRecord | undefined> {
    const row = this.#db.prepare('SELECT * FROM runs WHERE actor_id = ? AND idempotency_key = ?').get(actorId, key) as unknown as RunRow | undefined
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
  async finalize(
    runId: string,
    status: TaskStatus,
    patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode' | 'needsInput'>> = {}
  ): Promise<boolean> {
    const terminalSlots = TERMINAL_STATUSES.map(() => '?').join(', ')
    let changes = 0
    this.#write('finalize', () => {
      changes = Number(
        this.#db
          .prepare(
            `UPDATE runs SET status = ?, started_at = COALESCE(?, started_at), ended_at = COALESCE(?, ended_at), error_code = COALESCE(?, error_code), needs_input = ?
           WHERE id = ? AND status NOT IN (${terminalSlots})`
          )
          .run(
            status,
            patch.startedAt ?? null,
            patch.endedAt ?? null,
            patch.errorCode ?? null,
            patch.needsInput === true ? 1 : null,
            runId,
            ...TERMINAL_STATUSES
          ).changes
      )
    })

    if (changes > 0) return true
    if (!this.#exists(runId)) throw new Error(`run 不存在：${runId}`)
    return false
  }

  /**
   * 用量五列一起写。单条 `UPDATE`，命中 0 行即抛错：这一行本来就该在，
   * 写不进去说明接线错了——静默吞掉会让「token 永远是空」伪装成「网关没报」。
   */
  async recordUsage(runId: string, usage: RunUsage): Promise<void> {
    let changes = 0
    this.#write('recordUsage', () => {
      changes = Number(
        this.#db
          .prepare(
            `UPDATE runs SET usage_input = ?, usage_output = ?, usage_cache_read = ?, usage_cache_write = ?, model_calls = ?
           WHERE id = ?`
          )
          .run(usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.modelCalls, runId).changes
      )
    })

    if (changes === 0) throw new Error(`run not found: ${runId}`)
  }

  /**
   * 读用量；`model_calls` 为 NULL 即「从未记录」。
   *
   * 判据只用这一列：它是 `recordUsage` 唯一必写的字段，四个 token 数各自可能合法地是 NULL
   * （网关不报 cache），拿它们判存在性会把「报了但没有 cache」误判成「没记录」。
   */
  async usage(runId: string): Promise<RunUsage | undefined> {
    const row = this.#db
      .prepare('SELECT usage_input, usage_output, usage_cache_read, usage_cache_write, model_calls FROM runs WHERE id = ?')
      .get(runId) as unknown as
      | {
          usage_input: number | null
          usage_output: number | null
          usage_cache_read: number | null
          usage_cache_write: number | null
          model_calls: number | null
        }
      | undefined
    if (row === undefined || row.model_calls === null) return undefined

    return {
      input: row.usage_input,
      output: row.usage_output,
      cacheRead: row.usage_cache_read,
      cacheWrite: row.usage_cache_write,
      modelCalls: row.model_calls,
    }
  }

  #exists(runId: string): boolean {
    return this.#db.prepare('SELECT 1 AS hit FROM runs WHERE id = ?').get(runId) !== undefined
  }

  async createConversation(record: ConversationRecord): Promise<void> {
    this.#write('createConversation', () => {
      this.#db
        .prepare('INSERT INTO conversations (id, actor_id, title, created_at, archived_at) VALUES (?, ?, ?, ?, ?)')
        .run(record.id, record.actorId, record.title ?? null, record.createdAt, record.archivedAt ?? null)
    })
  }

  async getConversation(conversationId: string): Promise<ConversationRecord | undefined> {
    const row = this.#db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId) as unknown as ConversationRow | undefined
    return row ? mapConversation(row) : undefined
  }

  /**
   * 单条 `UPDATE`：没有「先读再写」的窗口，两次并发改名各自原子落地，后者覆盖前者（改名本就是这个语义）。
   *
   * 归属判定与写入在同一条语句里（`AND actor_id = ?`）：不匹配就是零行命中、返回 `false`，
   * 不先读一遍再比——那样读与写之间会留一个换主窗口。
   */
  async renameConversation(conversationId: string, title: string, actorId: string): Promise<boolean> {
    let changed = false
    this.#write('renameConversation', () => {
      const result = this.#db.prepare('UPDATE conversations SET title = ? WHERE id = ? AND actor_id = ?').run(title, conversationId, actorId)
      changed = Number(result.changes) > 0
    })
    return changed
  }

  async archiveConversation(conversationId: string, actorId: string, archived: boolean): Promise<boolean> {
    let changed = false
    this.#write('archiveConversation', () => {
      const result = this.#db
        .prepare('UPDATE conversations SET archived_at = ? WHERE id = ? AND actor_id = ?')
        .run(archived ? new Date().toISOString() : null, conversationId, actorId)
      changed = Number(result.changes) > 0
    })
    return changed
  }

  async listConversations(filter: ConversationFilter = {}): Promise<readonly ConversationRecord[]> {
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (filter.actorId !== undefined) {
      clauses.push('actor_id = ?')
      params.push(filter.actorId)
    }
    // 与 `list` 同口径：归档即逻辑删除，默认不出现在列表里。
    if (filter.includeArchived !== true) clauses.push('archived_at IS NULL')

    const limit = Math.max(0, Math.min(filter.limit ?? 50, 200))
    params.push(limit)
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.#db.prepare(`SELECT * FROM conversations ${where} ORDER BY created_at DESC LIMIT ?`).all(...params) as unknown as ConversationRow[]

    return rows.map(mapConversation)
  }

  /**
   * 判据与部分唯一索引 `idx_runs_conversation_active` 完全一致（同一条 `NOT IN (终态)`），
   * 否则会出现「查询说空闲、索引说占用」——预检放过、写入却撞索引。
   */
  async findActiveRunByConversation(conversationId: string): Promise<RunRecord | undefined> {
    const row = this.#db
      .prepare(`SELECT * FROM runs WHERE conversation_id = ? AND status NOT IN (${terminalSlots()}) ORDER BY created_at ASC, id ASC LIMIT 1`)
      .get(conversationId, ...TERMINAL_STATUSES) as unknown as RunRow | undefined
    return row ? mapRun(row) : undefined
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
          `INSERT INTO tool_invocations (id, run_id, step_index, capset, capset_version, tool, args_hash, ok, code, actor_id, actor_name, risk_level, reason, http_status, elapsed_ms, created_at, input_payload, output_payload, provider_call_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.runId,
          record.stepIndex,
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
          record.outputPayload === undefined ? null : JSON.stringify(record.outputPayload),
          // 只在有值时写该列：空串不是 id，写进去只会在读侧被当成伪造值。
          record.providerCallId === undefined || record.providerCallId === '' ? null : record.providerCallId
        )
    })
  }

  /**
   * 回填模型可见正文：按 (run_id, provider_call_id) 定位那一行，后到者覆盖。
   *
   * 找不到行不抛错——这是旁路数据，审计行可能还没落，回填失败不该影响 run 的终态。
   */
  async recordToolResult(record: ToolResultRecord): Promise<void> {
    this.#write('recordToolResult', () => {
      this.#db
        .prepare(
          `UPDATE tool_invocations
              SET model_visible_text = ?, model_visible_bytes = ?, model_visible_truncated = ?, result_projection = ?
            WHERE run_id = ? AND provider_call_id = ?`
        )
        .run(
          record.text,
          record.bytes,
          record.truncated ? 1 : 0,
          // 没有投影就写 NULL：空串会被读侧当脏数据，NULL 才是「没记」。
          record.projection === undefined ? null : JSON.stringify(record.projection),
          record.runId,
          record.providerCallId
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

  async appendItem(item: Item): Promise<boolean> {
    return insertItem(this.#items(), item)
  }

  async items(conversationId: string, filter: ItemFilter = {}): Promise<readonly Item[]> {
    return listItems(this.#items(), conversationId, filter)
  }

  async itemById(conversationId: string, itemId: string): Promise<Item | undefined> {
    return selectItem(this.#items(), conversationId, itemId)
  }

  async pendingApprovalCount(conversationId: string): Promise<number> {
    return countPendingApprovals(this.#items(), conversationId)
  }

  /** 一条 `GROUP BY` 拿到整页的两个派生字段（列表端点不许 N+1）。 */
  async conversationActivity(conversationIds: readonly string[]): Promise<ReadonlyMap<string, ConversationActivity>> {
    return selectConversationActivity(this.#items(), conversationIds)
  }

  /**
   * 给这一 run 的悬空调用补 output：查与写在同一个事务里。
   *
   * 「先查再写」而不是「直接 `INSERT OR IGNORE` 一批」：唯一索引能挡住重复，但挡不住
   * 「本该补的调用顺序」——先查出来的那批按源序排，补出来的条目也按源序落在后面。
   */
  async closeDanglingCalls(input: DanglingCloseOut): Promise<readonly Item[]> {
    let written: readonly Item[] = []
    this.#write('closeDanglingCalls', () => {
      written = this.#transaction(() => {
        const dangling = selectDanglingCalls(this.#items(), { conversationId: input.conversationId, runId: input.runId })
        if (dangling.length === 0) return []
        const payload = serializePayload({
          output: input.output,
          is_error: true,
          ...(input.code === undefined ? {} : { code: input.code }),
        })
        const at = Date.now()
        const closed: Item[] = []
        for (const callId of dangling) {
          insertOutputIgnore(this.#items(), { conversationId: input.conversationId, runId: input.runId, callId, payload, at })
          const row = selectOutputByCallId(this.#items(), input.conversationId, callId)
          if (row !== undefined) closed.push(row)
        }
        return closed
      })
    })
    return written
  }

  /**
   * 草稿写入：`BEGIN IMMEDIATE` 里取 `MAX(seq)+1` 再插。
   *
   * 先拿写锁再读末号（与 `#insertItemDraft` 同一条理由）：deferred 事务下两个并发写会读到同一个
   * 末号，后写的那个撞 `(conversation_id, seq)` 唯一索引——这一轮历史就少一句。
   * `id` 用 `randomUUID()` 铸：`newItemId` 只校验后缀形状，而 UUID 的连字符在字符集里。
   */
  async appendItemDraft(draft: ItemDraft): Promise<Item> {
    let created: Item | undefined
    this.#write('appendItemDraft', () => {
      created = this.#transaction(() => this.#insertItemDraft(draft))
    })
    if (created === undefined) throw new Error(`appendItemDraft: 写入未发生：${draft.conversationId}`)
    return created
  }

  /**
   * 落一条待审批的 `function_call`：`(conversationId, callId)` 已有则只更新审批列。
   *
   * 查与写在同一个事务里（`BEGIN IMMEDIATE`）：分两次开事务的话，两个并发请求会各自
   * 看到「不存在」然后撞 `(conversation_id, call_id)` 的唯一约束——那本该是一次合并。
   */
  async requestApproval(draft: ApprovalItemDraft): Promise<Item> {
    let written: Item | undefined
    this.#write('requestApproval', () => {
      written = this.#transaction(() => {
        const row = upsertApprovalItem(this.#items(), draft)
        if (row === undefined) throw new Error(`requestApproval: 写入未发生：${draft.conversationId}/${draft.callId}`)
        return mapItem(row)
      })
    })
    if (written === undefined) throw new Error(`requestApproval: 写入未发生：${draft.conversationId}/${draft.callId}`)
    return written
  }

  /**
   * 人填表 → 待批调用：同一事务写两条，`seq` 连续（form 在前、call 在后）。
   *
   * 幂等命中判在**库里**（`(conversation_id, call_id)`）：换一个进程、换一个 store 实例，
   * 判据都一样成立。分两次写的话第二步失败会留下孤立提交，事后没有信号能把它补回来（M3）。
   *
   * 新建时同一事务里还会把该会话其余 pending 的 `function_call` 作废（`expired` +
   * `approval_decided_by='system'` + 一条 `CONFIRMATION_SUPERSEDED` 的 output，见 `insertFormCallRows`）；
   * 幂等命中（`created:false`）不动任何条目。
   */
  async createFormCall(input: FormCallInput): Promise<FormCallResult> {
    let result: FormCallResult | undefined
    this.#write('createFormCall', () => {
      result = this.#transaction(() => {
        const rows = insertFormCallRows(this.#items(), {
          conversationId: input.conversationId,
          tool: input.tool,
          values: input.values,
          callId: input.callId,
          callPayload: {
            name: input.tool,
            arguments: JSON.stringify(input.values),
            ...(input.summary === undefined ? {} : { summary: input.summary }),
            ...(input.card === undefined ? {} : { card: input.card }),
          },
          expiresAt: input.expiresAt,
        })
        if (rows === undefined) throw new Error(`createFormCall: 调用已存在但没有对应的提交条目：${input.conversationId}/${input.callId}`)
        return { formItem: mapItem(rows.form), callItem: mapItem(rows.call), created: rows.inserted }
      })
    })
    if (result === undefined) throw new Error(`createFormCall: 写入未发生：${input.conversationId}/${input.callId}`)
    return result
  }
  /**
   * 落一次审批裁决并建出续做的那一轮，同一事务（判据 5 的幂等续做就靠这一条）。
   *
   * 三步的顺序不能换：读条目定归属 → 条件更新（`pending` 才算数）→ 建 run。第三步失败时
   * 第一步的结论已提交，调用方重试会落到 `already_decided` 并回查这条条目触发的那一轮，
   * 因此不会出现「已批准但永远没有续做」。
   */
  async decideApprovalAndCreateRun(input: ApprovalDecisionInput): Promise<ApprovalDecisionOutcome> {
    let result: ApprovalDecisionOutcome | undefined
    this.#write('decideApprovalAndCreateRun', () => {
      result = this.#transaction(() => {
        const target = selectApprovalTarget(this.#items(), { conversationId: input.conversationId, itemId: input.itemId })
        if (target === undefined) return { outcome: 'not_found' } as const

        const applied = decideApprovalRow(this.#items(), {
          itemId: input.itemId,
          decision: input.decision,
          actorId: input.actorId,
          now: input.now,
        })
        if (!applied) {
          const existing = selectRunByTriggerItem(this.#items(), input.itemId)
          return existing === undefined ? ({ outcome: 'already_decided' } as const) : ({ outcome: 'already_decided', runId: existing } as const)
        }

        const previousRunId = target.run_id ?? null
        this.#db
          .prepare(
            `INSERT INTO runs (id, conversation_id, actor_id, status, created_at, trigger_item_id, previous_run_id)
           VALUES (?, ?, ?, 'Created', ?, ?, ?)`
          )
          .run(input.runId, input.conversationId, input.actorId, input.now, input.itemId, previousRunId)
        return { outcome: 'created' } as const
      })
    })
    if (result === undefined) throw new Error(`decideApprovalAndCreateRun: 写入未发生：${input.itemId}`)
    return result
  }

  /** 续做那次调用的结果：`function_call_output` + 原条目的 `completed_at`，同一事务。 */
  async recordApprovalOutput(input: ApprovalOutputInput): Promise<boolean> {
    let inserted = false
    this.#write('recordApprovalOutput', () => {
      inserted = this.#transaction(() => {
        const at = Date.parse(input.completedAt) || Date.now()
        const written = insertOutputIgnore(this.#items(), {
          conversationId: input.conversationId,
          runId: input.runId,
          callId: input.callId,
          payload: serializePayload({
            output: input.output,
            is_error: input.isError,
            ...(input.truncated === true ? { truncated: true } : {}),
            ...(input.code === undefined ? {} : { code: input.code }),
          }),
          at,
        })
        // `completed_at` 与 output 同生同死：只有一半的条目在重放时要么像「还在等结果」，
        // 要么像一条没有正文的交换。
        this.#db.prepare('UPDATE items SET completed_at = ? WHERE id = ? AND completed_at IS NULL').run(at, input.itemId)
        return written
      })
    })
    return inserted
  }

  /**
   * 到期扫描：每条过期条目一个事务（条件更新 + 写结果）。
   *
   * 事务粒度是**一条**而不是整轮：一条被别人抢先定过时只需要跳过它，不该把这一轮里
   * 其它已经可以收掉的条目一起回滚。
   */
  async expireDueApprovals(now: number): Promise<number> {
    let expired = 0
    this.#write('expireDueApprovals', () => {
      for (const row of selectExpiredPendingApprovals(this.#items(), now)) {
        this.#transaction(() => {
          if (!expireApprovalRow(this.#items(), { itemId: row.id, now })) return
          insertOutputIgnore(this.#items(), {
            conversationId: row.conversation_id,
            runId: row.run_id,
            callId: row.call_id ?? '',
            // 顶层 `code` 给面板投影（它只认 payload 顶层），`output` 字符串给模型看、逐字节不动。
            payload: serializePayload({ output: EXPIRED_APPROVAL_OUTPUT, is_error: true, code: 'CONFIRMATION_EXPIRED' }),
            at: now,
          })
          expired += 1
        })
      }
    })
    return expired
  }

  /** 会话与它的首条 `system` 同一事务：只有会话没有 system 等于当场破掉不变式 1。 */
  async createConversationWithSystem(record: ConversationRecord, draft: ItemDraft): Promise<Item> {
    if (draft.conversationId !== record.id) {
      throw new Error(`createConversationWithSystem: 草稿指向的会话不符：${draft.conversationId} ≠ ${record.id}`)
    }
    if (draft.type !== 'system') throw new Error(`createConversationWithSystem: 首条条目必须是 system，收到 ${draft.type}`)

    let created: Item | undefined
    this.#write('createConversationWithSystem', () => {
      created = this.#transaction(() => {
        this.#db
          .prepare('INSERT INTO conversations (id, actor_id, title, created_at, archived_at) VALUES (?, ?, ?, ?, ?)')
          .run(record.id, record.actorId, record.title ?? null, record.createdAt, record.archivedAt ?? null)
        return this.#insertItemDraft(draft)
      })
    })
    if (created === undefined) throw new Error(`createConversationWithSystem: 写入未发生：${record.id}`)
    return created
  }

  /** 事务包裹：提交失败与回滚失败都不顶掉原始错误（与 `prune` 同口径）。 */
  #transaction<T>(body: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = body()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK')
      } catch {
        // 回滚失败时事务已被 SQLite 自行结束，按原始错误上报。
      }
      throw error
    }
  }

  /** 事务内的分配 + 插入；调用方必须已经开了事务。 */
  #insertItemDraft(draft: ItemDraft): Item {
    const last = this.#db.prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM items WHERE conversation_id = ?').get(draft.conversationId) as unknown as {
      next: number
    }
    const item: Item = {
      id: newItemId(draft.type, randomUUID()),
      conversation_id: draft.conversationId,
      run_id: draft.runId,
      // `seq` 从 0 开始：首条 `system` 就是 0。items 的 seq 是源序，源序的第一条就是第一条。
      seq: Number(last.next),
      type: draft.type,
      role: draft.role ?? null,
      call_id: draft.callId ?? null,
      payload: draft.payload,
      created_at: Date.now(),
      completed_at: null,
      approval_status: null,
      approval_expires_at: null,
      approval_decided_at: null,
      approval_decided_by: null,
    }
    // 不走 `INSERT OR IGNORE`：这条路上冲突是真的错了（并发算错 seq，或 id 撞车），
    // 静默丢弃只会让「历史少一句」变成不可观测的事实。
    this.#db
      .prepare(
        `INSERT INTO items (id, conversation_id, run_id, seq, type, role, call_id, payload,
           created_at, completed_at, approval_status, approval_expires_at, approval_decided_at, approval_decided_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        item.id,
        item.conversation_id,
        item.run_id,
        item.seq,
        item.type,
        item.role,
        item.call_id,
        serializePayload(item.payload),
        item.created_at,
        item.completed_at,
        item.approval_status,
        item.approval_expires_at,
        item.approval_decided_at,
        item.approval_decided_by
      )
    return item
  }

  /** 四条 `items` 语句需要的依赖：库句柄 + 写路径归一（错误归一只有一个入口）。 */
  #items(): ItemStatements {
    return { db: this.#db, runWrite: (operation, write) => this.#write(operation, write) }
  }

  /** 归档清理；判据与事务都在 `prune.ts`，这里只交出连接、时钟与写入口。 */
  async prune(before: string, options: PruneOptions = {}): Promise<PruneResult> {
    return pruneRuns({ db: this.#db, now: new Date().toISOString(), runWrite: (operation, write) => this.#write(operation, write) }, before, options)
  }

  /** 与 `prune` 同一判据的只读计数，见 `prune.ts`。 */
  async prunePlan(before: string, options: PruneOptions = {}): Promise<PrunePlan> {
    return planPrune(this.#db, before, options)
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
