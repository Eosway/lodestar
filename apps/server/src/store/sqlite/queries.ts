import { TERMINAL_STATUSES } from '@eosway/lodestar-spec'

import type { InvocationFilter, PruneOptions } from '../types.js'

export function invocationWhere(runId: string, filter: Pick<InvocationFilter, 'tool' | 'ok'>): { where: string; params: Array<string | number> } {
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
export function pagingClause(filter: InvocationFilter): { sql: string; params: number[] } {
  const offset = Math.max(0, filter.offset ?? 0)
  if (filter.limit === undefined && offset === 0) return { sql: '', params: [] }

  const limit = filter.limit === undefined ? -1 : Math.max(0, filter.limit)
  return { sql: 'LIMIT ? OFFSET ?', params: [limit, offset] }
}

export function terminalSlots(): string {
  return TERMINAL_STATUSES.map(() => '?').join(', ')
}

/**
 * `prune` 与 `prunePlan` 共用的归档候选集判据：早于截止时间、尚未归档，默认再限终态。
 *
 * 两边共用同一个构造函数，保证「dry-run 说会归档多少」与「实际归档多少」不会各算一套。
 */
export function pruneScope(before: string, options: PruneOptions): { sql: string; params: Array<string | number> } {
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
export function pruneEventScope(before: string, options: PruneOptions): { sql: string; params: Array<string | number> } {
  const clauses = ['created_at < ?']
  const params: Array<string | number> = [before]
  if (options.includeActive !== true) {
    clauses.push(`status IN (${terminalSlots()})`)
    params.push(...TERMINAL_STATUSES)
  }
  return { sql: clauses.join(' AND '), params }
}
