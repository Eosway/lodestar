import type { DatabaseSync } from 'node:sqlite'

import { TERMINAL_STATUSES, type TaskStatus } from '@eosway/lodestar-spec'

import type { PruneOptions, PrunePlan, PruneResult } from '../types.js'
import { pruneEventScope, pruneScope, terminalSlots } from './queries.js'

export interface PruneDeps {
  readonly db: DatabaseSync
  /** 归档时间戳：由调用方给，便于测试固定。 */
  readonly now: string
  /** 写入口（`runWrite`）：锁等待超时归一、拒绝异步回调。 */
  readonly runWrite: (operation: string, write: () => void) => void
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
export function pruneRuns(deps: PruneDeps, before: string, options: PruneOptions = {}): PruneResult {
  const archivedAt = deps.now
  const scope = pruneScope(before, options)
  const eventScope = pruneEventScope(before, options)
  let archivedRuns = 0
  let deletedEvents = 0

  deps.runWrite('prune', () => {
    deps.db.exec('BEGIN IMMEDIATE')
    try {
      archivedRuns = Number(deps.db.prepare(`UPDATE runs SET archived_at = ? WHERE ${scope.sql}`).run(archivedAt, ...scope.params).changes)
      deletedEvents = Number(
        deps.db.prepare(`DELETE FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE ${eventScope.sql})`).run(...eventScope.params).changes
      )
      deps.db.exec('COMMIT')
    } catch (error) {
      try {
        deps.db.exec('ROLLBACK')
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
export function planPrune(db: DatabaseSync, before: string, options: PruneOptions = {}): PrunePlan {
  const scope = pruneScope(before, options)
  const eventScope = pruneEventScope(before, options)
  const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM runs WHERE ${scope.sql} GROUP BY status`).all(...scope.params) as unknown as Array<{
    status: string
    n: number
  }>

  const byStatus: Partial<Record<TaskStatus, number>> = {}
  let runs = 0
  for (const row of rows) {
    byStatus[row.status as TaskStatus] = Number(row.n)
    runs += Number(row.n)
  }

  const counted = db
    .prepare(`SELECT COUNT(*) AS n FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE ${eventScope.sql})`)
    .get(...eventScope.params) as unknown as {
    n: number
  }

  const activeRuns =
    options.includeActive === true
      ? (db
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
