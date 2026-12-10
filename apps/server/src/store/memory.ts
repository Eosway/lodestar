import { randomUUID } from 'node:crypto'

import { isTerminal, newItemId } from '@eosway/lodestar-spec'
import type { Item } from '@eosway/lodestar-spec'

import { RunAlreadyTerminalError } from './errors.js'
import { EXPIRED_APPROVAL_OUTPUT } from './types.js'
import type {
  ConfirmationRecord,
  ConfirmationWriteDecision,
  ConversationFilter,
  ConversationMessageDraft,
  ConversationMessageRecord,
  ConversationRecord,
  InvocationFilter,
  InvocationPage,
  ApprovalDecisionInput,
  ApprovalDecisionOutcome,
  ApprovalItemDraft,
  ApprovalOutputInput,
  ItemDraft,
  ItemFilter,
  PruneOptions,
  PrunePlan,
  PruneResult,
  RunEventRecord,
  RunFilter,
  RunRecord,
  RunStore,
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
  return { ...item, payload: clonePayload(item.payload) ?? item.payload }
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
  readonly #events = new Map<string, RunEventRecord[]>()
  readonly #invocations = new Map<string, ToolInvocationRecord[]>()
  readonly #idempotency = new Map<string, string>()
  readonly #confirmations = new Map<string, ConfirmationRecord>()
  readonly #conversations = new Map<string, ConversationRecord>()
  readonly #messages = new Map<string, ConversationMessageRecord[]>()
  readonly #items = new Map<string, Item[]>()

  async create(run: RunRecord): Promise<void> {
    if (this.#runs.has(run.id)) throw new Error(`run 已存在：${run.id}`)
    if (run.idempotencyKey !== undefined) {
      // 与 sqlite 的 `idx_runs_idempotency` 对齐：`(ownerId, idempotencyKey)` 唯一。
      // 内存实现曾经更宽松，导致 `POST /runs` 的「撞唯一键后回读」分支只有 SQLite 能走到。
      const key = `${run.ownerId}\u0000${run.idempotencyKey}`
      if (this.#idempotency.has(key)) throw new Error(`幂等键已被占用：${run.ownerId}/${run.idempotencyKey}`)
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
          (filter.ownerId === undefined || run.ownerId === filter.ownerId) &&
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
  async findByIdempotencyKey(ownerId: string, key: string): Promise<RunRecord | undefined> {
    const runId = this.#idempotency.get(`${ownerId}\u0000${key}`)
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
  async finalize(runId: string, status: RunRecord['status'], patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}): Promise<boolean> {
    const current = this.#runs.get(runId)
    if (!current) throw new Error(`run 不存在：${runId}`)
    if (isTerminal(current.status)) return false

    this.#runs.set(runId, { ...current, ...patch, status })
    return true
  }

  async appendEvent(event: RunEventRecord): Promise<void> {
    const events = this.#events.get(event.runId)
    if (!events) throw new Error(`run 不存在：${event.runId}`)
    if (events.some((item) => item.seq === event.seq)) throw new Error(`事件 seq 重复：${event.runId}#${event.seq}`)
    events.push(copyEvent(event))
  }

  async createConfirmation(record: ConfirmationRecord): Promise<void> {
    if (this.#runs.get(record.runId) === undefined) throw new Error(`run 不存在：${record.runId}`)
    if (this.#confirmations.has(record.id)) throw new Error(`确认记录重复：${record.id}`)
    this.#confirmations.set(record.id, { ...record })
  }

  async pendingConfirmationById(confirmationId: string): Promise<ConfirmationRecord | undefined> {
    const record = this.#confirmations.get(confirmationId)
    return record === undefined || record.decision !== undefined ? undefined : { ...record }
  }

  async listPendingConfirmations(runId: string): Promise<readonly ConfirmationRecord[]> {
    return [...this.#confirmations.values()]
      .filter((record) => record.runId === runId && record.decision === undefined)
      .sort((left, right) => left.requestedAt.localeCompare(right.requestedAt))
      .map((record) => ({ ...record }))
  }

  async decideConfirmation(
    confirmationId: string,
    decision: ConfirmationWriteDecision,
    decidedAt: string
  ): Promise<{ readonly applied: boolean; readonly record?: ConfirmationRecord }> {
    const current = this.#confirmations.get(confirmationId)
    if (current === undefined) return { applied: false, record: undefined }
    if (current.decision !== undefined) return { applied: false, record: { ...current } }

    const next: ConfirmationRecord = { ...current, decision, decidedAt }
    this.#confirmations.set(confirmationId, next)
    return { applied: true, record: { ...next } }
  }

  async consumeConfirmation(confirmationId: string, consumedAt: string): Promise<boolean> {
    const current = this.#confirmations.get(confirmationId)
    if (current === undefined || current.consumedAt !== undefined) return false
    this.#confirmations.set(confirmationId, { ...current, consumedAt })
    return true
  }

  async createConversation(record: ConversationRecord): Promise<void> {
    if (this.#conversations.has(record.id)) throw new Error(`会话已存在：${record.id}`)
    this.#conversations.set(record.id, { ...record })
    this.#messages.set(record.id, [])
  }

  async getConversation(conversationId: string): Promise<ConversationRecord | undefined> {
    const record = this.#conversations.get(conversationId)
    return record === undefined ? undefined : { ...record }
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
   * 与 sqlite 的 `BEGIN IMMEDIATE` 包住「读末号 + 逐条写入」同义：
   * 读 `MAX(seq)` 与 `push` 之间没有 await，因此不会两条消息抢到同一个 `seq`。
   */
  async appendMessages(conversationId: string, messages: readonly ConversationMessageDraft[]): Promise<readonly ConversationMessageRecord[]> {
    if (!this.#conversations.has(conversationId)) throw new Error(`会话不存在：${conversationId}`)

    const stored = this.#messages.get(conversationId) ?? []
    let seq = stored.length === 0 ? 0 : stored[stored.length - 1].seq

    const written: ConversationMessageRecord[] = []
    for (const message of messages) {
      seq += 1
      written.push({ conversationId, seq, role: message.role, content: message.content, runId: message.runId, createdAt: message.createdAt })
    }

    stored.push(...written.map((message) => ({ ...message })))
    this.#messages.set(conversationId, stored)
    return written
  }

  async conversationMessages(conversationId: string, afterSeq = 0, limit?: number): Promise<readonly ConversationMessageRecord[]> {
    const items = (this.#messages.get(conversationId) ?? [])
      .filter((message) => message.seq > afterSeq)
      .sort((left, right) => left.seq - right.seq)
      .map((message) => ({ ...message }))

    return limit === undefined ? items : items.slice(0, Math.max(0, limit))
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
      taskId: input.runId,
      ownerId: input.actorId,
      status: 'Created',
      input: '',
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
      payload: { output: input.output, is_error: input.isError, ...(input.truncated === true ? { truncated: true } : {}) },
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
              payload: { output: EXPIRED_APPROVAL_OUTPUT, is_error: true },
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
