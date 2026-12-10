import type { DatabaseSync } from 'node:sqlite'

import type { Item } from '@eosway/lodestar-spec'

import type { ItemFilter } from '../../types.js'
import { mapItem, serializePayload, type ItemRow } from '../rows.js'

/**
 * `items` 表的读语句与一条写语句。
 *
 * 与 `confirmations.ts` 同一个切分理由：这一组语句共享「会话内按 `seq` 排」这一个语义，
 * 放在 400 行的通用 store 里会被淹没。写仍然走注入的 `runWrite`（错误归一只有一个入口）。
 *
 * 三条唯一约束（主键 / `(conversation_id, seq)` / `function_call_output` 的
 * `(conversation_id, call_id)`）靠 `INSERT OR IGNORE` 一次性兜住——这里不预检，
 * 预检与写入之间的窗口正是要多进程并发时出错的地方。
 */
export interface ItemStatements {
  readonly db: DatabaseSync
  readonly runWrite: (operation: string, write: () => void) => void
}

/** 写一条条目；返回是否真的插入（三种唯一约束任一冲突都返回 `false`）。 */
export function insertItem(deps: ItemStatements, item: Item): boolean {
  let inserted = false
  deps.runWrite('appendItem', () => {
    const result = deps.db
      .prepare(
        `INSERT OR IGNORE INTO items (id, conversation_id, run_id, seq, type, role, call_id, payload,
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
    inserted = Number(result.changes) > 0
  })
  return inserted
}

/** 读条目：`seq > afterSeq`（游标）、`type IN (...)`（子集）、`LIMIT ?`（页大小），一律 `seq` 升序。 */
export function listItems(deps: ItemStatements, conversationId: string, filter: ItemFilter = {}): readonly Item[] {
  const conditions = ['conversation_id = ?']
  const parameters: Array<string | number> = [conversationId]

  if (filter.afterSeq !== undefined) {
    conditions.push('seq > ?')
    parameters.push(filter.afterSeq)
  }
  // `types: []` 是「一个类型都不要」而不是「不筛」：空数组必须落成 `IN ()` 的等价语义，
  // 否则调用方要格外区分 `undefined` 与 `[]`，那种区分迟早被写错成「返回全部」。
  if (filter.types !== undefined) {
    if (filter.types.length === 0) return []
    conditions.push(`type IN (${filter.types.map(() => '?').join(', ')})`)
    parameters.push(...filter.types)
  }

  let sql = `SELECT * FROM items WHERE ${conditions.join(' AND ')} ORDER BY seq ASC`
  if (filter.limit !== undefined) {
    sql += ' LIMIT ?'
    parameters.push(Math.max(0, Math.trunc(filter.limit)))
  }

  const rows = deps.db.prepare(sql).all(...parameters) as unknown as ItemRow[]
  return rows.map(mapItem)
}

export function selectItem(deps: ItemStatements, conversationId: string, itemId: string): Item | undefined {
  const row = deps.db.prepare('SELECT * FROM items WHERE conversation_id = ? AND id = ?').get(conversationId, itemId) as unknown as ItemRow | undefined
  return row ? mapItem(row) : undefined
}

export function countPendingApprovals(deps: ItemStatements, conversationId: string): number {
  const row = deps.db.prepare("SELECT COUNT(*) AS n FROM items WHERE conversation_id = ? AND approval_status = 'pending'").get(conversationId) as unknown as
    { n?: unknown } | undefined
  return Number(row?.n ?? 0)
}
