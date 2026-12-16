import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

import { newItemId, type Item, type ItemPayload } from '@eosway/lodestar-spec'

import { SUPERSEDED_APPROVAL_OUTPUT, type ItemFilter } from '../../types.js'
import { mapItem, serializePayload, type ItemRow } from '../rows.js'

/**
 * `items` 表的读语句与一条写语句。
 *
 * 切分理由与其他语句组相同：这一组语句共享「会话内按 `seq` 排」这一个语义，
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
           created_at, completed_at, approval_status, approval_expires_at, approval_decided_at, approval_decided_by, source_item_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        item.approval_decided_by,
        // 幂等锚必须随条目落库：不写这一列，`(conversation_id, source_item_id)` 的唯一索引就形同虚设
        // （两条都写 NULL），「同一来源只能有一条调用」就只剩应用层那道查。
        item.source_item_id ?? null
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

/** 按 `(conversationId, callId)` 取那条 output 条目：调用方的 id 是 provider 给的，条目 id 是我们铸的。 */
export function selectOutputByCallId(deps: ItemStatements, conversationId: string, callId: string): Item | undefined {
  const row = deps.db
    .prepare("SELECT * FROM items WHERE conversation_id = ? AND call_id = ? AND type = 'function_call_output'")
    .get(conversationId, callId) as unknown as ItemRow | undefined
  return row ? mapItem(row) : undefined
}

export function selectItem(deps: ItemStatements, conversationId: string, itemId: string): Item | undefined {
  const row = deps.db.prepare('SELECT * FROM items WHERE conversation_id = ? AND id = ?').get(conversationId, itemId) as unknown as ItemRow | undefined
  return row ? mapItem(row) : undefined
}

/**
 * 写一条待审批的 `function_call`：同 `(conversation_id, call_id)` 已有则只更新审批列。
 *
 * 两条语句不是「先查再写」的竞态：整段在调用方的事务里跑（`BEGIN IMMEDIATE`），
 * 期间别的连接进不来。返回落定的那一行——调用方要拿它的 `id`/`seq` 去回包。
 */
export function upsertApprovalItem(
  deps: ItemStatements,
  draft: { conversationId: string; runId: string; callId: string; payload: ItemPayload; expiresAt: number }
): ItemRow | undefined {
  const existing = deps.db.prepare('SELECT seq FROM items WHERE conversation_id = ? AND call_id = ?').get(draft.conversationId, draft.callId) as unknown as
    { seq?: unknown } | undefined

  if (existing !== undefined) {
    deps.db
      .prepare("UPDATE items SET approval_status = 'pending', approval_expires_at = ? WHERE conversation_id = ? AND call_id = ?")
      .run(draft.expiresAt, draft.conversationId, draft.callId)
    return deps.db.prepare('SELECT * FROM items WHERE conversation_id = ? AND call_id = ?').get(draft.conversationId, draft.callId) as unknown as
      ItemRow | undefined
  }

  const last = deps.db.prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM items WHERE conversation_id = ?').get(draft.conversationId) as unknown as {
    next: number
  }
  deps.db
    .prepare(
      `INSERT INTO items (id, conversation_id, run_id, seq, type, role, call_id, payload,
         created_at, completed_at, approval_status, approval_expires_at, approval_decided_at, approval_decided_by)
       VALUES (?, ?, ?, ?, 'function_call', NULL, ?, ?, ?, NULL, 'pending', ?, NULL, NULL)`
    )
    .run(
      newItemId('function_call', randomUUID()),
      draft.conversationId,
      draft.runId,
      Number(last.next),
      draft.callId,
      serializePayload(draft.payload),
      Date.now(),
      draft.expiresAt
    )
  return deps.db.prepare('SELECT * FROM items WHERE conversation_id = ? AND call_id = ?').get(draft.conversationId, draft.callId) as unknown as
    ItemRow | undefined
}

export function countPendingApprovals(deps: ItemStatements, conversationId: string): number {
  const row = deps.db.prepare("SELECT COUNT(*) AS n FROM items WHERE conversation_id = ? AND approval_status = 'pending'").get(conversationId) as unknown as
    { n?: unknown } | undefined
  return Number(row?.n ?? 0)
}

/**
 * 这一 run 里「有 `function_call`、没有配对 `function_call_output`」的调用 id，按源序。
 *
 * 用 `NOT IN` 子查询而不是取回两半再在 JS 里比对：判定与结果在同一个快照里算出来，
 * 中间不会有人插一条 output 让「该补的」变成「补重了」。
 */
export function selectDanglingCalls(deps: ItemStatements, input: { conversationId: string; runId: string }): readonly string[] {
  const rows = deps.db
    .prepare(
      `SELECT call_id FROM items
        WHERE conversation_id = ? AND run_id = ? AND type = 'function_call' AND call_id IS NOT NULL
          AND call_id NOT IN (
            SELECT call_id FROM items
             WHERE conversation_id = ? AND type = 'function_call_output' AND call_id IS NOT NULL
          )
        ORDER BY seq ASC`
    )
    .all(input.conversationId, input.runId, input.conversationId) as unknown as Array<{ call_id: string }>
  return rows.map((row) => row.call_id)
}

/**
 * 一批会话的待批条数与最后活动时刻：一条 `GROUP BY` 拿全部，**不是**逐行回查。
 *
 * 列表端点最多 200 行，N+1 在这里是 200 次往返；而这两个数本来就能在同一张表上
 * 一次算出来。占位符按 id 个数生成（SQLite 的参数上限远高于 200）。
 *
 * 没有条目的会话不会出现（`GROUP BY` 只给有行的组）：调用方据此回落到 `createdAt`。
 */
export function selectConversationActivity(
  deps: ItemStatements,
  conversationIds: readonly string[]
): ReadonlyMap<string, { pendingApprovalCount: number; lastItemAt: number | undefined }> {
  const activity = new Map<string, { pendingApprovalCount: number; lastItemAt: number | undefined }>()
  if (conversationIds.length === 0) return activity

  const placeholders = conversationIds.map(() => '?').join(', ')
  const rows = deps.db
    .prepare(
      `SELECT conversation_id AS id,
              SUM(CASE WHEN approval_status = 'pending' THEN 1 ELSE 0 END) AS pending,
              MAX(created_at) AS last_at
         FROM items
        WHERE conversation_id IN (${placeholders})
        GROUP BY conversation_id`
    )
    .all(...conversationIds) as unknown as Array<{ id: string; pending?: unknown; last_at?: unknown }>

  for (const row of rows) {
    activity.set(row.id, {
      pendingApprovalCount: Number(row.pending ?? 0),
      // `MAX` 在没有行时是 NULL，但 `GROUP BY` 的组至少有一行，所以这里只会是数字。
      lastItemAt: row.last_at === null || row.last_at === undefined ? undefined : Number(row.last_at),
    })
  }
  return activity
}

/**
 * 按 `(conversationId, id, type)` 取一条待裁决的 `function_call`。
 *
 * 三个条件一起进 SQL 而不是查到再判：判据 4（越权）要的是「拿不到就是不存在」，
 * 把归属判断留在调用方会让「忘了判」这种错变成一次静默的越权读。
 */
export function selectApprovalTarget(deps: ItemStatements, input: { conversationId: string; itemId: string }): ItemRow | undefined {
  return deps.db
    .prepare("SELECT * FROM items WHERE conversation_id = ? AND id = ? AND type = 'function_call'")
    .get(input.conversationId, input.itemId) as unknown as ItemRow | undefined
}

/** 条件更新审批列：只有仍在 `pending` 的那一行会被改动，返回是否真的改动。 */
export function decideApprovalRow(deps: ItemStatements, input: { itemId: string; decision: 'approve' | 'reject'; actorId: string; now: string }): boolean {
  const result = deps.db
    .prepare("UPDATE items SET approval_status = ?, approval_decided_at = ?, approval_decided_by = ? WHERE id = ? AND approval_status = 'pending'")
    .run(input.decision === 'approve' ? 'approved' : 'rejected', Date.parse(input.now) || Date.now(), input.actorId, input.itemId)
  return Number(result.changes) > 0
}

/** 由某条条目触发的那一轮（幂等续做时回查它）。 */
export function selectRunByTriggerItem(deps: ItemStatements, itemId: string): string | undefined {
  const row = deps.db.prepare('SELECT id FROM runs WHERE trigger_item_id = ? ORDER BY created_at ASC').get(itemId) as unknown as { id?: unknown } | undefined
  const id = row?.id
  return typeof id === 'string' ? id : undefined
}

/** 待批且已过期的那些 `function_call`：sweeper 一轮的输入。按会话与源序排，结果稳定。 */
export function selectExpiredPendingApprovals(deps: ItemStatements, now: number): readonly ItemRow[] {
  return deps.db
    .prepare(
      "SELECT * FROM items WHERE type = 'function_call' AND approval_status = 'pending' AND approval_expires_at IS NOT NULL AND approval_expires_at <= ? ORDER BY conversation_id ASC, seq ASC"
    )
    .all(now) as unknown as ItemRow[]
}

/**
 * 该会话里仍处于 `pending` 的 `function_call`（按 `seq` 升序）。
 *
 * 新表单提交生效时要作废的就是这一批：同一会话同时只允许有一条 pending 调用，
 * 否则旧的待批条目在过期前仍能被批准、按旧参数执行——用户改过的值就被绕过了。
 */
export function selectPendingApprovalCalls(deps: ItemStatements, conversationId: string): readonly ItemRow[] {
  return deps.db
    .prepare("SELECT * FROM items WHERE conversation_id = ? AND type = 'function_call' AND approval_status = 'pending' ORDER BY seq ASC")
    .all(conversationId) as unknown as ItemRow[]
}

/** 条件更新成 `expired`：0 行即已被别人定过，调用方据此整条跳过。 */
export function expireApprovalRow(deps: ItemStatements, input: { itemId: string; now: number }): boolean {
  const result = deps.db
    .prepare(
      "UPDATE items SET approval_status = 'expired', approval_decided_at = ?, approval_decided_by = 'system' WHERE id = ? AND approval_status = 'pending'"
    )
    .run(input.now, input.itemId)
  return Number(result.changes) > 0
}

/**
 * 写一条 `function_call_output`（`(conversation_id, call_id)` 已存在则什么都不做）。
 *
 * 列名与值各有 14 个，必须一一对齐——这里曾经多给一个 `NULL`，而那条路只在 sqlite 上跑，
 * 内存实现全绿掩盖了它。要改这段，先想清楚 `role`/四个审批列为什么是 `NULL`。
 */
export function insertOutputIgnore(
  deps: ItemStatements,
  input: { conversationId: string; runId: string | null; callId: string; payload: string; at: number }
): boolean {
  const result = deps.db
    .prepare(
      `INSERT OR IGNORE INTO items (id, conversation_id, run_id, seq, type, role, call_id, payload,
         created_at, completed_at, approval_status, approval_expires_at, approval_decided_at, approval_decided_by)
       VALUES (?, ?, ?, (SELECT COALESCE(MAX(seq), -1) + 1 FROM items WHERE conversation_id = ?),
         'function_call_output', NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`
    )
    .run(
      newItemId('function_call_output', randomUUID()),
      input.conversationId,
      input.runId,
      input.conversationId,
      input.callId,
      input.payload,
      input.at,
      input.at
    )
  return Number(result.changes) > 0
}

/**
 * 人填表 → 待批调用：两条条目在同一事务里写（调用方已开 `BEGIN IMMEDIATE`）。
 *
 * 幂等靠**库**不靠内存：`(conversation_id, call_id)` 命中既有调用时，顺着它的
 * `source_item_id` 找回那条提交，原样交回，不写新行。锚是库里的列，所以换一个进程、
 * 换一个 store 实例照样成立——这正是 F4 要求「换实例验证」的原因。
 *
 * 新建时还会先把该会话里旧的 pending `function_call` 作废（`expired` + `decided_by='system'` +
 * 一条 `CONFIRMATION_SUPERSEDED` 的 output），与新两行在同一个事务里（调用方已开 `BEGIN IMMEDIATE`）。
 * 幂等命中（`inserted:false`）**不作废任何东西**：重放不是新的提交，否则刚建的 pending 会被自己扫掉。
 *
 * 返回 `undefined` 表示「调用在、提交不在」（脏数据）：调用方据此报错，而不是伪造一条提交。
 */
export function insertFormCallRows(
  deps: ItemStatements,
  input: { conversationId: string; tool: string; values: Record<string, unknown>; callId: string; callPayload: ItemPayload; expiresAt: number }
): { form: ItemRow; call: ItemRow; inserted: boolean } | undefined {
  const existing = deps.db
    .prepare("SELECT * FROM items WHERE conversation_id = ? AND call_id = ? AND type = 'function_call'")
    .get(input.conversationId, input.callId) as unknown as ItemRow | undefined

  if (existing !== undefined) {
    const sourceId = existing.source_item_id ?? null
    if (sourceId === null) return undefined
    const form = deps.db.prepare('SELECT * FROM items WHERE conversation_id = ? AND id = ?').get(input.conversationId, sourceId) as unknown as
      ItemRow | undefined
    return form === undefined ? undefined : { form, call: existing, inserted: false }
  }

  const now = Date.now()

  // 新提交生效前先作废该会话里旧的待批调用（幂等命中在函数开头已早退，走不到这里）：
  // 此刻新条目尚未插入，选到的就是「旧的那些」。条件是 `WHERE id=? AND approval_status='pending'`，
  // 已被别人拍板的行不会被误改。逐条补一条 `function_call_output`（`INSERT OR IGNORE`，同 call_id
  // 已有结果就不插），保持「每条 function_call 要么有 output、要么 pending」的配对不变式。
  // 顶层 `code` 是给面板投影的（它只认 `function_call_output.payload` 顶层），`output` 字符串是给模型看的：两份各司其职，内容都不动。
  const supersededPayload = serializePayload({ output: SUPERSEDED_APPROVAL_OUTPUT, is_error: true, code: 'CONFIRMATION_SUPERSEDED' })
  for (const stale of selectPendingApprovalCalls(deps, input.conversationId)) {
    if (!expireApprovalRow(deps, { itemId: stale.id, now })) continue
    insertOutputIgnore(deps, {
      conversationId: input.conversationId,
      runId: stale.run_id,
      callId: stale.call_id ?? '',
      payload: supersededPayload,
      at: now,
    })
  }

  // 先拿写锁再读末号：deferred 事务下两个并发提交会读到同一个末号，后写的那个撞唯一索引。
  const last = deps.db.prepare('SELECT COALESCE(MAX(seq), -1) AS top FROM items WHERE conversation_id = ?').get(input.conversationId) as unknown as {
    top: number
  }
  const formSeq = Number(last.top) + 1
  const formId = newItemId('form_submission', randomUUID())

  deps.db
    .prepare(
      `INSERT INTO items (id, conversation_id, run_id, seq, type, role, call_id, payload,
         created_at, completed_at, approval_status, approval_expires_at, approval_decided_at, approval_decided_by, source_item_id)
       VALUES (?, ?, NULL, ?, 'form_submission', NULL, NULL, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL)`
    )
    .run(formId, input.conversationId, formSeq, serializePayload({ tool: input.tool, values: input.values }), now)

  deps.db
    .prepare(
      `INSERT INTO items (id, conversation_id, run_id, seq, type, role, call_id, payload,
         created_at, completed_at, approval_status, approval_expires_at, approval_decided_at, approval_decided_by, source_item_id)
       VALUES (?, ?, NULL, ?, 'function_call', NULL, ?, ?, ?, NULL, 'pending', ?, NULL, NULL, ?)`
    )
    .run(
      newItemId('function_call', randomUUID()),
      input.conversationId,
      formSeq + 1,
      input.callId,
      serializePayload(input.callPayload),
      now,
      input.expiresAt,
      formId
    )

  const form = deps.db.prepare('SELECT * FROM items WHERE conversation_id = ? AND id = ?').get(input.conversationId, formId) as unknown as ItemRow
  const call = deps.db
    .prepare("SELECT * FROM items WHERE conversation_id = ? AND call_id = ? AND type = 'function_call'")
    .get(input.conversationId, input.callId) as unknown as ItemRow
  return { form, call, inserted: true }
}
