import { randomUUID } from 'node:crypto'

import { isTerminal, newItemId } from '@eosway/lodestar-spec'
import type { Item } from '@eosway/lodestar-spec'

import { RunAlreadyTerminalError } from './errors.js'
import { EXPIRED_APPROVAL_OUTPUT, SUPERSEDED_APPROVAL_OUTPUT } from './types.js'
import type {
  ConversationActivity,
  ConversationFilter,
  DanglingCloseOut,
  ConversationRecord,
  InvocationFilter,
  InvocationPage,
  ApprovalDecisionInput,
  ApprovalDecisionOutcome,
  ApprovalItemDraft,
  ApprovalOutputInput,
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
} from './types.js'

function copyRun(run: RunRecord): RunRecord {
  return { ...run }
}

function copyEvent(event: RunEventRecord): RunEventRecord {
  return { ...event }
}

/** 条目也走 JSON 往返：payload 与 sqlite 里那列 TEXT 的读回形状必须一致。 */
function copyItem(item: Item): Item {
  // source_item_id 恒写出（sqlite 的行总有这一列）：两个实现逐条 	oEqual 比对，
  // 少一个键就是分叉，而分叉最终会变成「内存里绿、sqlite 里红」那种最难查的偏差。
  return { ...item, payload: clonePayload(item.payload) ?? item.payload, source_item_id: item.source_item_id ?? null }
}

/** `idx_items_call_output` 的内存版判据：同一会话里 `function_call_output` 的 `call_id` 唯一。 */
function isSameCallOutput(existing: Item, callId: string): boolean {
  return existing.type === 'function_call_output' && existing.call_id !== null && existing.call_id === callId
}

function copyInvocation(record: ToolInvocationRecord): ToolInvocationRecord {
  // 载荷走 JSON 往返而不是浅拷贝：与 sqlite 的「写 TEXT、读 JSON」对齐，
  // 否则两个实现会在 `undefined` 属性、数组空位这些细节上各说各话。
  return {
    ...record,
    inputPayload: clonePayload(record.inputPayload),
    outputPayload: clonePayload(record.outputPayload),
  }
}

/** 与 sqlite 的序列化语义对齐；不可序列化的值（函数等）退化为原引用，审计写入不该因此失败。 */
function clonePayload<T>(value: T | undefined): T | undefined {
  if (value === undefined) return undefined
  try {
    return JSON.parse(JSON.stringify(value)) as T
  } catch {
    return value
  }
}

/** 内存实现：用于单测与本地运行；进程退出即丢。 */
/** 去掉投影字段：`readonly` 属性不能 `delete`，只能重建一份（值为 `undefined` 不算「没有」）。 */
function stripProjection(record: ToolInvocationRecord): ToolInvocationRecord {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'resultProjection')) as unknown as ToolInvocationRecord
}
export class MemoryRunStore implements RunStore {
  readonly #runs = new Map<string, RunRecord>()
  /**
   * 用量与 run 分开存：`RunRecord` 不承担它（见 `RunStore.usage` 的注释），而内存实现要
   * 保持与 sqlite「同一行、同一契约」——所以键仍按 runId，只是另一张表。
   */
  readonly #usage = new Map<string, RunUsage>()
  readonly #events = new Map<string, RunEventRecord[]>()
  readonly #invocations = new Map<string, ToolInvocationRecord[]>()
  readonly #idempotency = new Map<string, string>()
  readonly #conversations = new Map<string, ConversationRecord>()
  readonly #items = new Map<string, Item[]>()

  async create(run: RunRecord): Promise<void> {
    if (this.#runs.has(run.id)) throw new Error(`run 已存在：${run.id}`)
    if (run.idempotencyKey !== undefined) {
      // 与 sqlite 的 `idx_runs_idempotency` 对齐：`(actorId, idempotencyKey)` 唯一。
      // 内存实现曾经更宽松，导致 `POST /runs` 的「撞唯一键后回读」分支只有 SQLite 能走到。
      const key = `${run.actorId}\u0000${run.idempotencyKey}`
      if (this.#idempotency.has(key)) throw new Error(`幂等键已被占用：${run.actorId}/${run.idempotencyKey}`)
      this.#idempotency.set(key, run.id)
    }
    // 与 sqlite 的 `idx_runs_conversation_active` 对齐：一个会话同时最多一个非终态 run。
    // 直写终态的行不占位——索引的 WHERE 也把终态排除在外。
    if (run.conversationId !== undefined && !isTerminal(run.status) && this.#activeConversationRun(run.conversationId) !== undefined) {
      throw new Error(`会话正在执行：${run.conversationId}`)
    }
    this.#runs.set(run.id, copyRun(run))
    this.#events.set(run.id, [])
    this.#invocations.set(run.id, [])
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    const run = this.#runs.get(runId)
    return run ? copyRun(run) : undefined
  }

  async list(filter: RunFilter = {}): Promise<readonly RunRecord[]> {
    const limit = filter.limit ?? 50
    return [...this.#runs.values()]
      .filter(
        (run) =>
          (filter.actorId === undefined || run.actorId === filter.actorId) &&
          (filter.status === undefined || run.status === filter.status) &&
          (filter.nonTerminal !== true || !isTerminal(run.status)) &&
          (filter.excludeIds === undefined || !filter.excludeIds.includes(run.id)) &&
          (filter.includeArchived === true || run.archivedAt === undefined)
      )
      .sort((left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0))
      .slice(0, Math.max(0, limit))
      .map(copyRun)
  }

  /** 幂等键随归档行保留是刻意的（与 sqlite 同契约）：同键重试应 replay 回同一个 run，而不是新建一个重跑副作用。 */
  async findByIdempotencyKey(actorId: string, key: string): Promise<RunRecord | undefined> {
    const runId = this.#idempotency.get(`${actorId}\u0000${key}`)
    if (runId === undefined) return undefined

    const run = this.#runs.get(runId)
    return run ? copyRun(run) : undefined
  }

  /** 与 sqlite 实现同一契约：终态不可回退，run 不存在抛错、已终态抛 `RunAlreadyTerminalError`；返回 void，不回读。 */
  async updateStatus(runId: string, status: RunRecord['status'], patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}): Promise<void> {
    const current = this.#runs.get(runId)
    if (!current) throw new Error(`run 不存在：${runId}`)
    if (isTerminal(current.status)) throw new RunAlreadyTerminalError(runId)

    this.#runs.set(runId, { ...current, ...patch, status })
  }

  /** 判定与写入之间没有 await，内存实现里天然原子。 */
  async finalize(
    runId: string,
    status: RunRecord['status'],
    patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode' | 'needsInput'>> = {}
  ): Promise<boolean> {
    const current = this.#runs.get(runId)
    if (!current) throw new Error(`run 不存在：${runId}`)
    if (isTerminal(current.status)) return false

    this.#runs.set(runId, { ...current, ...patch, status })
    return true
  }

  /** 与 sqlite 同一契约：run 不存在抛错（不静默吞掉一次接线错误），重复写后到者覆盖。 */
  async recordUsage(runId: string, usage: RunUsage): Promise<void> {
    if (!this.#runs.has(runId)) throw new Error(`run not found: ${runId}`)
    this.#usage.set(runId, { ...usage })
  }

  async usage(runId: string): Promise<RunUsage | undefined> {
    const usage = this.#usage.get(runId)
    return usage === undefined ? undefined : { ...usage }
  }

  async appendEvent(event: RunEventRecord): Promise<void> {
    const events = this.#events.get(event.runId)
    if (!events) throw new Error(`run 不存在：${event.runId}`)
    if (events.some((item) => item.seq === event.seq)) throw new Error(`事件 seq 重复：${event.runId}#${event.seq}`)
    events.push(copyEvent(event))
  }

  async createConversation(record: ConversationRecord): Promise<void> {
    if (this.#conversations.has(record.id)) throw new Error(`会话已存在：${record.id}`)
    this.#conversations.set(record.id, { ...record })
  }

  async getConversation(conversationId: string): Promise<ConversationRecord | undefined> {
    const record = this.#conversations.get(conversationId)
    return record === undefined ? undefined : { ...record }
  }

  /** 与 sqlite 的 `UPDATE … WHERE id = ? AND actor_id = ?` 等价：命中返回 `true`，没有该会话或归属不符返回 `false`。 */
  async renameConversation(conversationId: string, title: string, actorId: string): Promise<boolean> {
    const record = this.#conversations.get(conversationId)
    // 不匹配即不改：与 sqlite 的 `AND actor_id = ?` 同一判据，别人的会话改名返回 false。
    if (record === undefined || record.actorId !== actorId) return false
    this.#conversations.set(conversationId, { ...record, title })
    return true
  }

  async archiveConversation(conversationId: string, actorId: string, archived: boolean): Promise<boolean> {
    const record = this.#conversations.get(conversationId)
    // 与 sqlite 的 `AND actor_id = ?` 同一判据：别人的会话改不动。
    if (record === undefined || record.actorId !== actorId) return false
    // 取消归档写 `undefined`（键缺席）而不是空串：列表按「有没有值」过滤，
    // 空串会被判成「已归档」——那就是「点了恢复却永远看不到它」。
    this.#conversations.set(conversationId, {
      ...record,
      ...(archived ? { archivedAt: new Date().toISOString() } : { archivedAt: undefined }),
    })
    return true
  }

  /** 排序与 sqlite 的 `ORDER BY created_at DESC` 对齐；同毫秒的两行顺序不承诺（列表是浏览，不是分页游标）。 */
  async listConversations(filter: ConversationFilter = {}): Promise<readonly ConversationRecord[]> {
    const limit = Math.max(0, Math.min(filter.limit ?? 50, 200))
    return [...this.#conversations.values()]
      .filter(
        (record) => (filter.actorId === undefined || record.actorId === filter.actorId) && (filter.includeArchived === true || record.archivedAt === undefined)
      )
      .sort((left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0))
      .slice(0, limit)
      .map((record) => ({ ...record }))
  }

  /**
   * 与 sqlite 的 `INSERT OR IGNORE` 等价：主键冲突或「同一会话同一 `call_id` 的第二条
   * `function_call_output`」都返回 `false`，抛错会让调用方以为写失败而重试。
   *
   * 存进去的是 JSON 往返过的一份：与 sqlite「写 TEXT、读 JSON」对齐，
   * 否则两个实现会在 `undefined` 属性、非 JSON 值这些细节上各说各话。
   */
  async appendItem(item: Item): Promise<boolean> {
    const stored = this.#items.get(item.conversation_id) ?? []
    if (stored.some((existing) => existing.id === item.id)) return false
    const callId = item.call_id
    if (item.type === 'function_call_output' && callId !== null && stored.some((existing) => isSameCallOutput(existing, callId))) {
      return false
    }

    stored.push(copyItem(item))
    this.#items.set(item.conversation_id, stored)
    return true
  }

  /** 与 sqlite 的 `ORDER BY seq ASC` 同序；`afterSeq`/`types`/`limit` 的语义也照它。 */
  async items(conversationId: string, filter: ItemFilter = {}): Promise<readonly Item[]> {
    const types = filter.types
    // 空数组是「一个类型都不要」，与 sqlite 那条 `IN ()` 早退同义。
    if (types !== undefined && types.length === 0) return []

    const rows = (this.#items.get(conversationId) ?? [])
      .filter((item) => filter.afterSeq === undefined || item.seq > filter.afterSeq)
      .filter((item) => types === undefined || types.includes(item.type))
      .sort((left, right) => left.seq - right.seq)
      .map(copyItem)

    return filter.limit === undefined ? rows : rows.slice(0, Math.max(0, Math.trunc(filter.limit)))
  }

  async itemById(conversationId: string, itemId: string): Promise<Item | undefined> {
    const found = (this.#items.get(conversationId) ?? []).find((item) => item.id === itemId)
    return found === undefined ? undefined : copyItem(found)
  }

  async pendingApprovalCount(conversationId: string): Promise<number> {
    return (this.#items.get(conversationId) ?? []).filter((item) => item.approval_status === 'pending').length
  }

  /**
   * 给悬空调用补 output（内存版：查与写之间没有 await，天然在一个「事务」里）。
   *
   * 判定与 sqlite 逐条对齐：只看同一 `run_id` 的 `function_call`、按 `seq` 升序、
   * 已经有 output 的 `call_id` 跳过。
   */
  async closeDanglingCalls(input: DanglingCloseOut): Promise<readonly Item[]> {
    const stored = this.#items.get(input.conversationId) ?? []
    const answered = new Set(stored.filter((item) => item.type === 'function_call_output').map((item) => item.call_id))
    const dangling = stored
      .filter((item) => item.type === 'function_call' && item.run_id === input.runId && item.call_id !== null && !answered.has(item.call_id))
      .map((item) => item.call_id as string)

    const closed: Item[] = []
    for (const callId of dangling) {
      const item = this.#nextItem({
        conversationId: input.conversationId,
        runId: input.runId,
        type: 'function_call_output',
        callId,
        payload: { output: input.output, is_error: true, ...(input.code === undefined ? {} : { code: input.code }) },
      })
      stored.push(copyItem(item))
      closed.push(item)
    }
    if (closed.length > 0) this.#items.set(input.conversationId, stored)
    return closed
  }

  /**
   * 一次遍历算完一批会话的两个派生字段。
   *
   * 与 sqlite 的 `GROUP BY` 同语义：没有条目的会话不出现在返回值里；`lastItemAt` 取
   * `created_at` 的最大值（不是最后一条的 `seq`——并行工具下两者会分叉）。
   */
  async conversationActivity(conversationIds: readonly string[]): Promise<ReadonlyMap<string, ConversationActivity>> {
    const activity = new Map<string, { pendingApprovalCount: number; lastItemAt: number | undefined }>()
    for (const conversationId of conversationIds) {
      const items = this.#items.get(conversationId)
      if (items === undefined || items.length === 0) continue
      let pending = 0
      let lastItemAt: number | undefined
      for (const item of items) {
        if (item.approval_status === 'pending') pending += 1
        if (lastItemAt === undefined || item.created_at > lastItemAt) lastItemAt = item.created_at
      }
      activity.set(conversationId, { pendingApprovalCount: pending, lastItemAt })
    }
    return activity
  }

  /**
   * 草稿写入：分配 `seq` 后插入。
   *
   * 「读末号 + 写入」之间**没有 await**，JS 单线程因此不会有两个调用交错读到同一个末号——
   * 这正是 sqlite 那边 `BEGIN IMMEDIATE` 要保的东西，这里靠同步完成同一件事。
   * 存 JSON 往返过的一份，与 `appendItem` 一致（两个实现不能在 `undefined` 属性上各说各话）。
   */
  async appendItemDraft(draft: ItemDraft): Promise<Item> {
    const item = this.#nextItem(draft)
    const stored = this.#items.get(draft.conversationId) ?? []
    stored.push(copyItem(item))
    this.#items.set(draft.conversationId, stored)
    return item
  }

  /**
   * 人填表 → 待批调用（内存版）：同一个同步块写两条，`seq` 连续。
   *
   * 没有 await 就没有「两步之间被插进来」：与 sqlite 的 `BEGIN IMMEDIATE` 等价。
   * 幂等判据与 sqlite 逐条对齐——先在既有条目里按 `call_id` 找，命中就顺 `source_item_id`
   * 找回提交原样返回，`created:false`；这一步必须与库里那条路给出同一个答案，
   * 否则「换实例」的用例只在 sqlite 上绿（M2 就是冲这个来的）。
   */
  async createFormCall(input: FormCallInput): Promise<FormCallResult> {
    const stored = this.#items.get(input.conversationId) ?? []
    const existing = stored.find((item) => item.type === 'function_call' && item.call_id === input.callId)
    if (existing !== undefined) {
      const sourceId = existing.source_item_id ?? null
      const form = sourceId === null ? undefined : stored.find((item) => item.id === sourceId)
      if (form === undefined) throw new Error(`createFormCall: 调用已存在但没有对应的提交条目：${input.conversationId}/${input.callId}`)
      return { formItem: copyItem(form), callItem: copyItem(existing), created: false }
    }

    // 新提交生效前，先把该会话里旧的 pending `function_call` 全部作废（同步循环、整段无 await，
    // 与 sqlite 那边同一事务等价）：旧的若还能被批准，用户改过的参数就被绕过了。
    // 逐条补一条 `CONFIRMATION_SUPERSEDED` 的 output，保持配对不变式；已有同 call_id 的 output 就不补。
    const now = Date.now()
    for (const stale of [...stored]) {
      if (stale.type !== 'function_call' || stale.approval_status !== 'pending') continue
      const index = stored.indexOf(stale)
      if (index < 0) continue
      stored[index] = { ...stale, approval_status: 'expired', approval_decided_at: now, approval_decided_by: 'system' }
      const callId = stale.call_id
      if (callId !== null && !stored.some((entry) => entry.type === 'function_call_output' && entry.call_id === callId)) {
        stored.push(
          this.#nextItem({
            conversationId: input.conversationId,
            runId: stale.run_id,
            type: 'function_call_output',
            callId,
            // 顶层 `code` 给面板投影（它只认 payload 顶层），`output` 字符串给模型看、逐字节不动。
            payload: { output: SUPERSEDED_APPROVAL_OUTPUT, is_error: true, code: 'CONFIRMATION_SUPERSEDED' },
          })
        )
      }
    }

    // 先把提交塞进会话，再铸调用：#nextItem 按现有最大 seq 取下一个，两步都基于同一份快照
    // 就会铸出同一个 seq（sqlite 那边的 MAX(seq) 是逐句重算的，不会犯这个错）。
    const formItem = this.#nextItem({
      conversationId: input.conversationId,
      runId: null,
      type: 'form_submission',
      payload: { tool: input.tool, values: input.values },
    })
    const withForm = [...stored, copyItem(formItem)]
    this.#items.set(input.conversationId, withForm)

    const callItem: Item = {
      ...this.#nextItem({
        conversationId: input.conversationId,
        runId: null,
        type: 'function_call',
        callId: input.callId,
        payload: {
          name: input.tool,
          arguments: JSON.stringify(input.values),
          ...(input.summary === undefined ? {} : { summary: input.summary }),
          ...(input.card === undefined ? {} : { card: input.card }),
        },
      }),
      approval_status: 'pending',
      approval_expires_at: input.expiresAt,
      source_item_id: formItem.id,
    }

    this.#items.set(input.conversationId, [...withForm, copyItem(callItem)])
    return { formItem, callItem, created: true }
  }
  /**
   * 落一次审批裁决并建出续做的那一轮（内存版：单线程，没有「两步之间被人插进来」这回事）。
   *
   * 判断与 sqlite 版逐条对齐，包括「已决定时回查由这条条目触发的那一轮」，否则两实现在
   * 幂等续做上会给出不同答案。
   */
  async decideApprovalAndCreateRun(input: ApprovalDecisionInput): Promise<ApprovalDecisionOutcome> {
    // 与 sqlite 的主键约束对齐：同一个 runId 不能建两轮。少了这一句，内存实现会把「建 run 失败」
    // 这一条路径整条吃掉——那正是判据 5（失败后回滚、重试幂等）要测的东西。
    if (this.#runs.has(input.runId)) throw new Error(`run 已存在：${input.runId}`)
    const stored = this.#items.get(input.conversationId) ?? []
    const target = stored.find((item) => item.id === input.itemId && item.type === 'function_call')
    if (target === undefined) return { outcome: 'not_found' }

    if (target.approval_status !== 'pending') {
      const existing = [...this.#runs.values()].find((run) => run.triggerItemId === input.itemId)
      return existing === undefined ? { outcome: 'already_decided' } : { outcome: 'already_decided', runId: existing.id }
    }

    const index = stored.indexOf(target)
    stored[index] = {
      ...target,
      approval_status: input.decision === 'approve' ? 'approved' : 'rejected',
      approval_decided_at: Date.parse(input.now) || Date.now(),
      approval_decided_by: input.actorId,
    }

    // 与 `create()` 一样把两个附表的空数组备好：`appendEvent` 按 `#events` 判断 run 是否存在。
    this.#events.set(input.runId, [])
    this.#invocations.set(input.runId, [])
    this.#runs.set(input.runId, {
      id: input.runId,
      actorId: input.actorId,
      status: 'Created',
      createdAt: input.now,
      conversationId: input.conversationId,
      triggerItemId: input.itemId,
      ...(target.run_id === null ? {} : { previousRunId: target.run_id }),
    })
    return { outcome: 'created' }
  }

  /** 续做那次调用的结果：`function_call_output` + 原条目 `completed_at`。 */
  async recordApprovalOutput(input: ApprovalOutputInput): Promise<boolean> {
    const stored = this.#items.get(input.conversationId) ?? []
    // `(conversationId, callId)` 是 output 的唯一键：已在就什么都不改（与 `INSERT OR IGNORE` 同义）。
    const existing = stored.find((item) => item.type === 'function_call_output' && item.call_id === input.callId)
    if (existing !== undefined) return false

    const item = this.#nextItem({
      conversationId: input.conversationId,
      runId: input.runId,
      type: 'function_call_output',
      callId: input.callId,
      payload: {
        output: input.output,
        is_error: input.isError,
        ...(input.truncated === true ? { truncated: true } : {}),
        ...(input.code === undefined ? {} : { code: input.code }),
      },
    })
    stored.push(item)
    const callIndex = stored.findIndex((entry) => entry.id === input.itemId)
    if (callIndex >= 0) stored[callIndex] = { ...stored[callIndex], completed_at: Date.parse(input.completedAt) || Date.now() }
    this.#items.set(input.conversationId, stored)
    return true
  }

  /**
   * 到期扫描（内存版）：判断与 sqlite 版逐条对齐。
   *
   * 一次 `await` 都没有，所以「条件更新 + 写结果」在这里天然是原子的；sqlite 那边
   * 靠一条一行的事务保证同一件事。已被别人定过的行整条跳过——两实现都必须做到，
   * 否则「approve 与到期同时发生」会写出两条互相矛盾的结果。
   */
  async expireDueApprovals(now: number): Promise<number> {
    let expired = 0
    for (const [conversationId, stored] of [...this.#items]) {
      for (const item of [...stored]) {
        if (item.type !== 'function_call' || item.approval_status !== 'pending') continue
        const expiresAt = item.approval_expires_at
        if (expiresAt === null || expiresAt > now) continue

        const index = stored.indexOf(item)
        if (index < 0) continue
        stored[index] = { ...item, approval_status: 'expired', approval_decided_at: now, approval_decided_by: 'system' }
        const callId = item.call_id
        const hasOutput = callId !== null && stored.some((entry) => entry.type === 'function_call_output' && entry.call_id === callId)
        if (!hasOutput && callId !== null) {
          stored.push(
            this.#nextItem({
              conversationId,
              runId: item.run_id,
              type: 'function_call_output',
              callId,
              payload: { output: EXPIRED_APPROVAL_OUTPUT, is_error: true, code: 'CONFIRMATION_EXPIRED' },
            })
          )
        }
        expired += 1
      }
      this.#items.set(conversationId, stored)
    }
    return expired
  }

  /** 落一条待审批的 `function_call`：同 `callId` 已有就只更新审批列，不新铸 `seq`。 */
  async requestApproval(draft: ApprovalItemDraft): Promise<Item> {
    const stored = this.#items.get(draft.conversationId) ?? []
    const index = stored.findIndex((item) => item.call_id === draft.callId)
    if (index >= 0) {
      const updated: Item = { ...stored[index], approval_status: 'pending', approval_expires_at: draft.expiresAt }
      stored[index] = updated
      return copyItem(updated)
    }

    const item = this.#nextItem({
      conversationId: draft.conversationId,
      runId: draft.runId,
      type: 'function_call',
      callId: draft.callId,
      payload: draft.payload,
    })
    const withApproval: Item = { ...item, approval_status: 'pending', approval_expires_at: draft.expiresAt }
    stored.push(copyItem(withApproval))
    this.#items.set(draft.conversationId, stored)
    return withApproval
  }

  /** 会话与它的首条 system 同一「事务」：这里没有 await，两步之间没有别人能插进来。 */
  async createConversationWithSystem(record: ConversationRecord, draft: ItemDraft): Promise<Item> {
    if (draft.conversationId !== record.id) {
      throw new Error(`createConversationWithSystem: 草稿指向的会话不符：${draft.conversationId} ≠ ${record.id}`)
    }
    if (draft.type !== 'system') throw new Error(`createConversationWithSystem: 首条条目必须是 system，收到 ${draft.type}`)
    if (this.#conversations.has(record.id)) throw new Error(`会话已存在：${record.id}`)

    const item = this.#nextItem(draft)
    this.#conversations.set(record.id, { ...record })
    this.#items.set(record.id, [copyItem(item)])
    return item
  }

  /** 铸 `seq`（会话内从 0 起）与 `id`；只造对象，不落库。 */
  #nextItem(draft: ItemDraft): Item {
    const stored = this.#items.get(draft.conversationId) ?? []
    const seq = stored.length === 0 ? 0 : Math.max(...stored.map((item) => item.seq)) + 1
    return {
      id: newItemId(draft.type, randomUUID()),
      conversation_id: draft.conversationId,
      run_id: draft.runId,
      seq,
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
      // 恒写出这个键（sqlite 的行总有它）：两个实现逐条 	oEqual 比对，少一个键就是分叉。
      source_item_id: null,
    }
  }

  async findActiveRunByConversation(conversationId: string): Promise<RunRecord | undefined> {
    const run = this.#activeConversationRun(conversationId)
    return run === undefined ? undefined : copyRun(run)
  }

  /** 排序与 sqlite 的 `ORDER BY created_at ASC, id ASC` 对齐：两条非终态 run 时取更早的那条。 */
  #activeConversationRun(conversationId: string): RunRecord | undefined {
    return [...this.#runs.values()]
      .filter((run) => run.conversationId === conversationId && !isTerminal(run.status))
      .sort((left, right) => {
        if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
      })[0]
  }

  async events(runId: string, afterSeq = 0, limit?: number): Promise<readonly RunEventRecord[]> {
    const events = (this.#events.get(runId) ?? [])
      .filter((event) => event.seq > afterSeq)
      .sort((left, right) => left.seq - right.seq)
      .map(copyEvent)

    return limit === undefined ? events : events.slice(0, Math.max(0, limit))
  }

  async appendToolInvocation(record: ToolInvocationRecord): Promise<void> {
    const invocations = this.#invocations.get(record.runId)
    if (!invocations) throw new Error(`run 不存在：${record.runId}`)
    invocations.push(copyInvocation(record))
  }

  async recordToolResult(record: ToolResultRecord): Promise<void> {
    const invocations = this.#invocations.get(record.runId)
    // 行还没落（或 provider id 对不上）就什么都不做：旁路数据不该抛错。
    if (!invocations) return
    const index = invocations.findIndex((item) => item.providerCallId === record.providerCallId)
    if (index < 0) return
    const current = invocations[index]
    if (current === undefined) return
    // 后到者覆盖：重复回调、乱序回调都落到同一行，最后写下的那一份为准。
    invocations[index] = {
      ...current,
      modelVisibleText: record.text,
      modelVisibleBytes: record.bytes,
      modelVisibleTruncated: record.truncated,
    }
    // 与 sqlite 的 `SET result_projection = ?` 同语义：这一次没给投影就把旧值清掉，
    // 否则「后到者覆盖」在两个实现里会各说各话（契约测试是双跑同一组断言）。
    invocations[index] = record.projection === undefined ? stripProjection(invocations[index]) : { ...invocations[index], resultProjection: record.projection }
  }

  async toolInvocations(runId: string, filter: InvocationFilter = {}): Promise<readonly ToolInvocationRecord[]> {
    const items = this.#matching(runId, filter)

    const offset = Math.max(0, filter.offset ?? 0)
    const sliced = filter.limit === undefined ? items.slice(offset) : items.slice(offset, offset + Math.max(0, filter.limit))
    return sliced.map(copyInvocation)
  }

  async countInvocations(runId: string, filter: Pick<InvocationFilter, 'tool' | 'ok'> = {}): Promise<number> {
    return this.#matching(runId, filter).length
  }

  /** 一次同步遍历算完 `items` 与 `total`，中间没有 await，不存在并发插队的窗口。 */
  async invocationsPage(runId: string, filter: InvocationFilter = {}): Promise<InvocationPage> {
    const items = this.#matching(runId, filter)

    const offset = Math.max(0, filter.offset ?? 0)
    const sliced = filter.limit === undefined ? items.slice(offset) : items.slice(offset, offset + Math.max(0, filter.limit))
    return { items: sliced.map(copyInvocation), total: items.length }
  }

  #matching(runId: string, filter: Pick<InvocationFilter, 'tool' | 'ok'>): ToolInvocationRecord[] {
    return (
      (this.#invocations.get(runId) ?? [])
        .filter((record) => (filter.tool === undefined || record.tool === filter.tool) && (filter.ok === undefined || record.ok === filter.ok))
        // `id` 是次级键，和 sqlite 的 `ORDER BY created_at ASC, id ASC` 对齐：同毫秒的两行
        // 若只按 `createdAt` 比，`limit=1` 时两个实现返回的**条目本身**就会不同（不只是边界）。
        .sort((left, right) => {
          if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
          return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
        })
    )
  }

  /**
   * 与 sqlite 实现同一语义：只标记归档、只删事件，`tool_invocations` 与 run 行都留着。
   *
   * 删事件的判据是「早于截止时间 + 与归档候选集相同的状态闸」，**不看 `archivedAt`**：
   * 上次被归档却没删掉事件（中断）的 run 要被补删，但默认模式绝不碰非终态 run 的事件。
   */
  async prune(before: string, options: PruneOptions = {}): Promise<PruneResult> {
    const archivedAt = new Date().toISOString()
    let archivedRuns = 0
    let deletedEvents = 0

    for (const [id, run] of [...this.#runs]) {
      if (run.createdAt >= before || run.archivedAt !== undefined) continue
      if (options.includeActive !== true && !isTerminal(run.status)) continue

      this.#runs.set(id, { ...run, archivedAt })
      archivedRuns += 1
    }

    for (const id of this.#eventCandidates(before, options)) {
      deletedEvents += (this.#events.get(id) ?? []).length
      // 保留空数组而不是删键：sqlite 里 run 行还在就仍能写事件，`appendEvent` 不该因为「清理过」而失败。
      this.#events.set(id, [])
    }

    return { archivedRuns, deletedEvents }
  }

  async prunePlan(before: string, options: PruneOptions = {}): Promise<PrunePlan> {
    const byStatus: Partial<Record<RunRecord['status'], number>> = {}
    const activeRuns: Array<{ id: string; status: RunRecord['status'] }> = []
    let runs = 0

    for (const run of this.#runs.values()) {
      if (run.createdAt >= before || run.archivedAt !== undefined) continue
      if (!isTerminal(run.status)) {
        if (options.includeActive !== true) continue
        activeRuns.push({ id: run.id, status: run.status })
      }

      runs += 1
      byStatus[run.status] = (byStatus[run.status] ?? 0) + 1
    }

    // 事件计数与 `prune` 的删除判据同源（见 `#eventCandidates`），所以 dry-run 报数 = 实删数。
    let events = 0
    for (const id of this.#eventCandidates(before, options)) events += (this.#events.get(id) ?? []).length

    activeRuns.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    return { runs, events, byStatus, activeRuns }
  }

  /** 与 sqlite 的 `pruneEventScope` 同义：早于截止时间，默认再限终态；不看是否已归档。 */
  #eventCandidates(before: string, options: PruneOptions): string[] {
    const ids: string[] = []
    for (const [id, run] of this.#runs) {
      if (run.createdAt >= before) continue
      if (options.includeActive !== true && !isTerminal(run.status)) continue
      if ((this.#events.get(id) ?? []).length === 0) continue
      ids.push(id)
    }
    return ids
  }
}
