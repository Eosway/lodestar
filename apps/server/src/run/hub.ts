import { describeError, isTerminal, type ErrorCode, type Item, type RunEndReason, type TaskStatus } from '@eosway/lodestar-spec'
import type { ConfirmationReply } from '@eosway/lodestar-runtime'

import { assertRunTransition } from './transitions.js'
import { StoreBusyError, type RunEventRecord, type RunRecord, type RunStore } from '../store/index.js'
import type {
  CancelOutcome,
  ConfirmationRequestView,
  ConfirmationSession,
  DecideResult,
  RunHubContext,
  RunHubOptions,
  RunEventDraft,
  RunOwner,
  RunStartOptions,
  RunState,
  RunSubscription,
  RunTask,
} from './contracts.js'
import { beginConfirmation as beginConfirmationIn, clearPending as clearPendingIn, decideConfirmation as decideConfirmationIn } from './confirmations.js'
import { createEmit, readHistory as readHistoryIn, releaseTerminalEvent, subscribe as subscribeIn } from './events.js'
import { type ReconcileReport, reconcile as reconcileIn } from './reconcile.js'
import { armTimeout, resumeTimeout as resumeTimeoutIn } from './wallclock.js'

export type {
  CancelOutcome,
  ConfirmationRequestView,
  ConfirmationSession,
  DecideResult,
  RunHubLogger,
  RunHubOptions,
  RunOwner,
  RunStartOptions,
  RunSubscription,
  RunTask,
} from './contracts.js'
export type { ReconcileReport } from './reconcile.js'

/**
 * 工具结果里的两个确认级失败码对应的中止来由——**确认级中止的唯一来源**。
 *
 * 驳回与到期都要先把答复（`rejected`/`expired`）交回 runtime，这次调用才以
 * `CONFIRMATION_REJECTED`/`CONFIRMATION_EXPIRED` 收尾；于是中止时机与来由都能从 `tool.end`
 * 的码推出来。不管 hub 有没有参与这次裁决（人点了卡、hub 的定时器到期、还是 runtime 自己等到期），
 * 走的是同一条路径，不需要再挂一个显式标记。
 */
function reasonOfToolEnd(payload: unknown): RunEndReason | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const code = (payload as { code?: unknown }).code
  if (code === 'CONFIRMATION_REJECTED') return 'user_rejected'
  if (code === 'CONFIRMATION_EXPIRED') return 'confirmation_expired'
  return undefined
}
/**
 * 中止来由的整句。
 *
 * `satisfies Record<RunEndReason, string>` 是刻意的：协议新增一个来由词而不补这张表，
 * `pnpm typecheck` 必须红。用 `Partial`、默认值或 `?? '本轮没有完成。'` 兜住，就等于让新词静默变成
 * 「本轮没有完成。」——历史里最该说清的那句话反而最先丢。
 *
 * 每句自带括注与句号：这是要原样写进会话、再被下一轮读回去的一句话，拼接越少越不容易走样。
 */
const INCOMPLETE_REASONS = {
  user_rejected: '用户驳回了确认，本轮结束（user_rejected）。',
  confirmation_expired: '确认等待超时，本轮结束（confirmation_expired）。',
  user_cancelled: '用户结束了任务（user_cancelled）。',
} as const satisfies Record<RunEndReason, string>

/**
 * 没有来由、也没有错误码时按终态回退的整句。
 *
 * 这一档**不带括注**：状态词不是码，拿 `status.toLowerCase()` 顶上去会让历史里出现
 * `（cancelled）` 这种看起来像码、其实谁都没定义过的词。
 */
const INCOMPLETE_STATUSES: Partial<Record<TaskStatus, string>> = {
  Cancelled: '任务被中止，本轮结束。',
  Expired: '任务已过期，本轮结束。',
}

/** 事件载荷里的调用 id：`tool.start`/`tool.end` 都带它，别的一律没有。 */
function toolCallIdOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const id = (payload as { toolCallId?: unknown }).toolCallId
  return typeof id === 'string' ? id : undefined
}

/** 事件载荷里的工具名；只用来问「这个工具要不要批」。 */
function toolNameOf(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const name = (payload as { toolName?: unknown }).toolName
  return typeof name === 'string' ? name : undefined
}

/** 既没有来由也没有码时的兜底整句（同样不括注）。 */
const INCOMPLETE_FALLBACK = '本轮没有完成。'

/** 有错误码时的通用短语：括注里放码本身，具体是什么错由码说。 */
const INCOMPLETE_ERROR = '执行出错'

/**
 * 完成了但一个字也没说时的记录体。
 *
 * 空答复不是「没有内容可记」：下一轮把它读回 prompt 时会渲染成 `上一轮我的回答是：` 后面跟着一片空白，
 * 读的人（模型与用户）分不清那是「任务说完了没话说」还是「记录丢了」。
 */
const EMPTY_ANSWER = '本轮没有文字答复。'

/** 内存订阅 + 持久化 run 记录。 */
export class RunHub {
  readonly #runs = new Map<string, RunState>()
  readonly #store: RunStore
  readonly #logger: RunHubContext['logger']
  readonly #confirmations: RunHubContext['confirmations']
  /** 工具清单里的「可能要批」：装配方给，缺省一律不要批（也就不会压任何帧）。 */
  readonly #requiresApproval: RunHubOptions['requiresApproval']
  readonly #ctx: RunHubContext

  constructor(options: RunHubOptions) {
    this.#store = options.store
    this.#logger = options.logger
    this.#confirmations = options.confirmations
    this.#requiresApproval = options.requiresApproval

    // 子模块拿的是同一份状态（`runs` 是同一个 Map）与三个转发回调，
    // 这样私有实现不必为了跨模块调用而变成公开方法。
    this.#ctx = {
      store: this.#store,
      logger: this.#logger,
      confirmations: this.#confirmations,
      runs: this.#runs,
      transition: (runId, to, patch) => this.#transition(runId, to, patch),
      resumeTimeout: (state) => resumeTimeoutIn(this.#ctx, state),
      clearPending: (state, decision, reason) => this.#clearPending(state, decision, reason),
    }
  }

  get store(): RunStore {
    return this.#store
  }

  has(runId: string): boolean {
    return this.#runs.has(runId)
  }

  /** 当前内存中的任务状态；run 不在本进程时返回 undefined。 */
  status(runId: string): TaskStatus | undefined {
    return this.#runs.get(runId)?.status
  }

  /**
   * 这次调用（`stepIndex` 从 1 起）在事件流里的 `toolCallId`。
   *
   * 来源只能是事件流：`tool.start` 里带着 provider 给的那个 id，与 `stepIndex` 的对应关系是
   * 「同一 run 内第 N 次工具调用的_start_事件」。runtime 的步号是它自己按调用顺序发的，
   * pi 也是按顺序派发的，所以按出现次序取第 N 条 `tool.start` 就是同一次调用。
   *
   * 拿不到就返回 `undefined`（run 不在本进程、事件还没到、或那个 id 本身缺省）——
   * 存储侧据此留空，绝不在这里合成一个。
   */
  toolCallIdAt(runId: string, stepIndex: number): string | undefined {
    if (stepIndex < 1) return undefined
    const state = this.#runs.get(runId)
    if (state === undefined) return undefined

    let seen = 0
    for (const event of state.events) {
      if (event.type !== 'tool.start') continue
      seen += 1
      if (seen !== stepIndex) continue
      const toolCallId = (event.payload as { toolCallId?: unknown }).toolCallId
      return typeof toolCallId === 'string' && toolCallId.length > 0 ? toolCallId : undefined
    }
    return undefined
  }

  readHistory(runId: string, afterSeq = 0, limit?: number): readonly RunEventRecord[] | undefined {
    return readHistoryIn(this.#runs, runId, afterSeq, limit)
  }

  async start(runId: string, input: string, owner: RunOwner, task: RunTask, options: RunStartOptions = {}): Promise<boolean> {
    if (this.#runs.has(runId)) return false

    // 审批那条路已经把行写好了（裁决与建 run 同一事务），这里再建一次会撞主键。
    if (options.rowCreated !== true) {
      await this.#store.create({
        id: runId,
        taskId: runId,
        ownerId: owner.id,
        ownerName: owner.name,
        status: 'Created',
        input,
        createdAt: new Date().toISOString(),
        idempotencyKey: options.idempotencyKey,
        conversationId: options.conversationId,
        triggerItemId: options.triggerItemId,
        previousRunId: options.previousRunId,
      })
    }

    const state: RunState = {
      id: runId,
      input,
      conversationId: options.conversationId,
      owner,
      controller: new AbortController(),
      status: 'Created',
      events: [],
      listeners: new Set(),
      endListeners: new Set(),
      pending: new Map(),
      eventWrites: Promise.resolve(),
      finished: Promise.resolve(),
      done: false,
      budgetMs: options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : undefined,
    }

    this.#runs.set(runId, state)

    // 用户那一问进 `items`：与助手那句分开写，是因为它在这个时刻就已经确定了，
    // 而助手那句要等这一轮收口（`#recordConversation`）。两处都用同一个私有方法铸草稿，
    // 免得「两条 message 的字段该填什么」在两个地方各写一遍然后慢慢分家。
    // 裁决续做的那一轮没有新的用户输入：`input` 是空的，再写一条 user message 会让条目流里
    // 凭空多出一句空话，下一轮组装时模型会看到一条没人说过的发言。
    //
    // `#run` 必须先起：`state.emit` 是在它体内**同步**赋上的，而条目写完要通告
    // `item.appended`——顺序反了，这一轮的 user 条目就没有事件（事件流比条目流少一帧）。
    state.finished = this.#run(state, input, task)
    void state.finished.catch(() => {})
    if (options.triggerItemId === undefined) await this.#appendMessageItem(state, 'user', input)
    return true
  }

  /**
   * 条目写成功后的对外通告：只发形状，不发正文。
   *
   * 为什么载荷里没有 `content`/`output`/`arguments`：这一帧广播给**该 run 的所有订阅者**，
   * 而工具结果正文只该给发起那个工具的人看（与 `events.ts` 里 chart 被排除同一条理由）。
   * 面板要正文去 `GET /items`，事件流只负责说「条目流里多了一条」。
   *
   * 没有活跃 run 时静默跳过：到期扫描写的条目属于一轮早已收口的 run，那时没有任何订阅者，
   * 发了也只是往库里的 `run_events` 补一条没人会读的记录。
   */
  itemAppended(item: Item): void {
    if (item.run_id === null) return
    const state = this.#runs.get(item.run_id)
    if (state === undefined || state.done || state.emit === undefined) return

    const payload: { conversationId: string; id: string; seq: number; type: Item['type']; role?: 'user' | 'assistant' } = {
      conversationId: item.conversation_id,
      id: item.id,
      seq: item.seq,
      type: item.type,
    }
    // `role` 只在 `message` 上有值：其余类型的这一列恒 `null`，写进去等于凭空多一个字段。
    if (item.type === 'message' && item.role !== null) payload.role = item.role

    state.emit({ v: 1, runId: state.id, type: 'item.appended', at: new Date().toISOString(), payload })
  }

  /**
   * 写一条 message 条目（`06` §2.2 的 `{content}` 形状）。
   *
   * 写失败只留痕：`items` 是这一轮的可读副本，不是终态的证据——让它把一次已经跑完的
   * run 判成失败，等于用派生数据回写权威（与 `#recordConversation` 同一条约定）。
   */
  async #appendMessageItem(state: RunState, role: 'user' | 'assistant', content: string): Promise<void> {
    const conversationId = state.conversationId
    if (conversationId === undefined) return
    try {
      const item = await this.#store.appendItemDraft({ conversationId, runId: state.id, type: 'message', role, payload: { content } })
      // 通告排在写入**之后**：发出去的那一刻，`GET /items` 必须已经能读到这一条。
      this.itemAppended(item)
    } catch (error) {
      this.#logger?.warn({ err: error, runId: state.id, conversationId, role, failure: 'itemWrite' }, '会话条目写入失败：这一轮在条目流里少一句')
    }
  }

  async subscribe(runId: string, viewerId: string, afterSeq = 0): Promise<RunSubscription | undefined> {
    return subscribeIn(this.#ctx, runId, viewerId, afterSeq)
  }

  async reconcile(): Promise<ReconcileReport> {
    return reconcileIn(this.#ctx)
  }

  async beginConfirmation(request: ConfirmationRequestView & { readonly expiresAt?: string }): Promise<ConfirmationSession | undefined> {
    return beginConfirmationIn(this.#ctx, request)
  }

  async decideConfirmation(runId: string, confirmationId: string, decision: 'confirm' | 'reject', viewerId: string): Promise<DecideResult> {
    return decideConfirmationIn(this.#ctx, {
      runId,
      confirmationId,
      decision,
      viewerId,
    })
  }

  /** 等待活跃 run 结束；超时后交由调用方决定是否强制退出。 */
  async shutdown(timeoutMs = 5000): Promise<void> {
    const active = [...this.#runs.values()].map((state) => state.finished)
    if (active.length === 0) return
    await Promise.race([Promise.allSettled(active).then(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))])
  }

  /**
   * 状态迁移。写前那次读只用于程序性校验（存在性、状态机合法性），
   * 条件 UPDATE 本身不依赖读的结果，所以**读失败不等于写失败**：
   * 读失败降级成一条提示日志，继续做写入，让写入自己的失败成为判据。
   * （与 review/5 的 A2r 同源：把读失败当成写失败，会把成功的 run 判成 Failed。）
   */
  async #transition(runId: string, to: TaskStatus, patch: Parameters<RunStore['updateStatus']>[2] = {}): Promise<void> {
    let current: RunRecord | undefined
    let readFailed = false
    try {
      current = await this.#store.get(runId)
    } catch (error) {
      readFailed = true
      this.#logger?.warn({ err: error, runId, to, failure: 'readError' }, '状态迁移前读取失败，按条件更新继续：读失败不代表状态没写进去')
    }

    if (!readFailed) {
      if (current === undefined) throw new Error(`run 不存在：${runId}`)
      assertRunTransition(current.status, to)
    }

    await this.#store.updateStatus(runId, to, patch)

    const state = this.#runs.get(runId)
    if (state !== undefined) state.status = to
  }

  /** 失败终态优先采用最后一次工具调用的错误码，取不到再退回 INTERNAL。 */
  async #failureCode(runId: string): Promise<ErrorCode> {
    try {
      const invocations = await this.#store.toolInvocations(runId)
      for (let index = invocations.length - 1; index >= 0; index -= 1) {
        const invocation = invocations[index]
        if (!invocation.ok && invocation.code) return invocation.code
      }
    } catch {
      // 读不到调用记录时退回 INTERNAL
    }
    return 'INTERNAL'
  }

  /**
   * 本轮在确认处挂起：置标记，再 abort 自己的 controller。
   *
   * 顺序是先置标记后 abort：abort 会同步触发任务的 `onAbort`，收口可能在任何一次
   * `await` 之后跑到 `#finalizeRun`；标记若晚一步，那次收口就会把挂起读成「失败」。
   *
   * 返回 `false` 表示这个 run 已经不在内存里（已收口或不在本进程）：调用方据此知道
   * 「没有人会因为我这一下停下来」，而不是以为挂起成功了。
   */
  suspendForApproval(runId: string, toolCallId: string): boolean {
    const state = this.#ctx.runs.get(runId)
    if (state === undefined || state.done || state.finalizing !== undefined) return false
    state.approvalSuspended = true
    state.suspendedCalls ??= new Set<string>()
    state.suspendedCalls.add(toolCallId)
    // 这一对里还没发出去的那一半（`tool.start`）直接丢掉：留着也等不到配对的那一帧。
    state.heldStarts?.delete(toolCallId)
    state.controller.abort('approval_pending')
    return true
  }

  /** 请求取消；只对仍在执行且尚未发出终态的 run 生效。 */
  async cancel(runId: string, viewerId: string): Promise<CancelOutcome> {
    const run = await this.#store.get(runId)
    if (!run || run.ownerId !== viewerId) return 'not_found'

    const state = this.#runs.get(runId)
    // 收口已开始或 run.end 已发出时，取消不得再改写终态。
    if (!state || state.done || state.finalizing !== undefined || state.runEndStatus !== undefined || isTerminal(run.status)) return 'finished'

    if (state.stopReason === undefined) {
      state.stopReason = 'cancelled'
      state.controller.abort('cancelled')
    }
    // 正在等人确认的那次调用必须在这里结掉：abort 不会自动让 gate 的 Promise 落地，
    // 不结它，任务就永远停在那次 `await` 上，收口也永远等不到。
    await this.#clearPending(state, { kind: 'cancelled' }, 'cancelled')
    return 'accepted'
  }

  /** 结掉等待中的确认：转发给 `confirmations.ts`，同时给墙钟定时器一个入口。 */
  async #clearPending(state: RunState, decision: ConfirmationReply, reason: 'cancelled' | 'expired'): Promise<void> {
    return clearPendingIn(this.#ctx, state, decision, reason)
  }

  async #run(state: RunState, input: string, task: RunTask): Promise<void> {
    let failed = false

    const emit = createEmit({
      store: this.#store,
      state,
      onFailed: () => {
        failed = true
      },
    })

    // 驳回/到期的收口挂在工具结果之后：`tool.end` 一落地就 abort，循环的下一轮请求拿到的
    // 是已中止的 signal（不会再执行任何工具），而这一次工具结果仍是 `CONFIRMATION_REJECTED`/
    // `CONFIRMATION_EXPIRED`——abort 再早一步（settle 之后立刻 abort）就会被 gate 的
    // `onAbort` 抢答，改写成 `CANCELLED` 并丢掉驳回理由。
    //
    // 来由只看 `tool.end` 的码（`reasonOfToolEnd`）：两条确认级结局都必须先把答复交回 runtime，
    // 才轮到这次 abort，所以这里不需要第二套显式标记去和它抢。
    const emitAndStopAfterToolResult = (draft: RunEventDraft): void => {
      // 可能要批的工具，开始帧先压着：「挂不挂起」要进到工具执行里问过 requester 才知道，
      // 而这一帧比那更早。后面跑下去了就与 `tool.end` 一起补发，挂起了就整对丢掉。
      const callId = toolCallIdOf(draft.payload)
      if (draft.type === 'tool.start' && callId !== undefined && this.#requiresApproval?.(toolNameOf(draft.payload) ?? '') === true) {
        state.heldStarts ??= new Map<string, RunEventDraft>()
        state.heldStarts.set(callId, draft)
        return
      }
      if (draft.type === 'tool.end' && callId !== undefined) {
        const held = state.heldStarts?.get(callId)
        if (held !== undefined) {
          state.heldStarts?.delete(callId)
          // 先补发开始帧：这一对才还是「先开始、后结束」。
          emit(held)
        }
        // 挂起这一轮没有「工具结果」可言：调用停在等人批之前，工具一次都没执行。
        // 不丢掉这一帧的话，事件流会告诉客户端「有一次调用已经完成」，而条目里它是 pending。
        //
        // 只查不删：中止之后 pi 仍可能为**同一次调用**再翻出一帧 `tool_execution_end`
        // （循环收尾时会补发），删掉标记就让第二帧漏出去。标记留到这一轮结束即可。
        if (state.suspendedCalls?.has(callId) === true) return
      }
      emit(draft)
      if (draft.type !== 'tool.end') return
      const reason = reasonOfToolEnd(draft.payload)
      if (reason === undefined) return
      // 给 `#finalizeRun` 判终态用：`run.end` 只是视图，库里那条才是权威——任务若没来得及发
      // `run.end`，这条来由是唯一还能说明「它是被中止的」的记录。
      state.stopReason ??= reason
      // abort 的来由取**已定下的**那个，而不是这一个码：人的处置（驳回/取消）写进库之后就是
      // 这次 run 的结局，哪怕 gate 那边先按到期结掉了等待——`signal.reason` 会随 abort 一起
      // 落进 `run.end.reason` 与历史记录，界面据此说「你驳回了」还是「等到超时」。
      state.controller.abort(state.stopReason ?? reason)
    }

    state.emit = emitAndStopAfterToolResult

    // 墙钟从预算起算；等待人工确认时会被 `#pauseTimeout` 扣到剩余值，恢复时接着用。
    armTimeout(this.#ctx, state)

    try {
      await this.#transition(state.id, 'Planning')
      await this.#transition(state.id, 'Running', { startedAt: new Date().toISOString() })
      await task(input, emitAndStopAfterToolResult, state.controller.signal)
    } catch (error) {
      failed = true
      emit({
        v: 1,
        runId: state.id,
        type: 'error',
        at: new Date().toISOString(),
        payload: { code: 'INTERNAL', message: describeError(error), retryable: false },
      })
      emit({ v: 1, runId: state.id, type: 'run.end', at: new Date().toISOString(), payload: { status: 'failed' } })
    } finally {
      if (state.timer !== undefined) clearTimeout(state.timer)
      state.timer = undefined
      state.deadline = undefined

      try {
        await state.eventWrites
        if (state.writeError) failed = true
        await this.#settle(state, failed)
      } finally {
        // 兜底：收口路径若在放行之前抛了（`#recoverTerminalWrite` 之外的分支），订阅者也不能
        // 永远等不到终点。正常情况下 `#finish` 已经放过，这里是一次空操作。
        releaseTerminalEvent(state)
        state.done = true
        for (const listener of [...state.endListeners]) {
          try {
            listener()
          } catch {
            // 单个连接异常不能阻断其他订阅者。
          }
        }
        state.listeners.clear()
        state.endListeners.clear()
        this.#runs.delete(state.id)
      }
    }
  }

  /**
   * 终态只写一次；判断依据是已发出的 run.end（即时视图）与取消标记，
   * 写不进库时以库为准：兜底写 Failed 并留痕，绝不让 run 停在 Verifying。
   */
  async #settle(state: RunState, failed: boolean): Promise<void> {
    if (state.finalizing === undefined) state.finalizing = this.#finalizeRun(state, failed)

    try {
      await state.finalizing
    } catch (error) {
      await this.#recoverTerminalWrite(state, error)
    }
  }

  async #finalizeRun(state: RunState, failed: boolean): Promise<void> {
    const endedAt = new Date().toISOString()
    const end = state.runEndStatus

    // 事件没写进库时不能宣称 Completed：库是权威终态，落 Failed 才留下证据。
    if (state.writeError !== undefined) {
      await this.#finish(state, 'Failed', { endedAt, errorCode: 'INTERNAL' })
      return
    }
    if (end === 'cancelled' || (end === undefined && state.stopReason !== undefined && state.stopReason !== 'timeout')) {
      // 没有 run.end 也要认 abort 收口的真相：`cancelled`/`user_rejected`/`confirmation_expired`
      // 都是「任务被中止」，任务若没来得及发 run.end（或事件没写进去），绝不能落成 Completed。
      // `timeout` 不在这里：它有独立的失败语义，由下面那支写 Failed/TIMEOUT。
      await this.#finish(state, 'Cancelled', { endedAt })
      return
    }
    // 等超时是「超时」，不是「失败」：它有自己的终态，也带着自己的错误码语义（无 errorCode）。
    // 状态机里没有 `Running → Expired` 这条边，所以这里不迁移中间态、直接落终态——
    // 与 Cancelled / Failed 同路（那两条同样只写终态，`#finish` 本就不经 `assertRunTransition`）。
    //
    // 确认到期走不到这里：到期现在按「拒绝即结束」收成 Cancelled（带 `confirmation_expired`
    // 来由）。`expired` 只剩 run 级墙钟超时写过的那条历史路径，保留兼容已落库的旧 run.end。
    if (end === 'expired') {
      await this.#finish(state, 'Expired', { endedAt })
      return
    }
    if (state.stopReason === 'timeout') {
      await this.#finish(state, 'Failed', { endedAt, errorCode: 'TIMEOUT' })
      return
    }
    if (end === 'failed' || failed) {
      await this.#finish(state, 'Failed', { endedAt, errorCode: await this.#failureCode(state.id) })
      return
    }

    // 先登记待写目标：即使下面的 Verifying 迁移就失败，上报的目标也是 Completed，而不是兜底值。
    state.terminalTarget = 'Completed'
    await this.#transition(state.id, 'Verifying')
    await this.#finish(state, 'Completed', { endedAt })
  }

  /**
   * 落终态；返回 false 说明库里已有终态（别的写入者先落），此时以库为准。
   *
   * 写成功后不再回读：库里已经有这次写入的终态，多余的读只会引入一种新的失败模式
   * （「读回失败」被上报告成「写入失败」），与 decision 24 的可判别性承诺相冲突。
   */
  async #finish(state: RunState, status: TaskStatus, patch: { endedAt: string; errorCode?: ErrorCode }): Promise<void> {
    state.terminalTarget = status
    // 先写这一轮的两条消息，再落终态：任何看见终态的人（库轮询、`run.finished`、测试探针）
    // 都该能立刻读到它们。写失败只留痕不改终态（`#recordConversation` 自己的约定）。
    await this.#recordConversation(state, status, patch.errorCode)
    if (await this.#store.finalize(state.id, status, patch)) state.status = status
    // `run.end` 到这里才出门：看到它的订阅者立刻读历史，读到的必须已经是这一轮的两条消息。
    // 无论上面写没写成功都放行——事件流不能因为库那边失败而永远收不了尾。
    releaseTerminalEvent(state)
  }

  /**
   * 把这一轮落进会话历史：两条消息（用户的输入 + 助手的答复）。
   *
   * **写与读是两条独立的路**：这里只负责「收口后写下来」，读回来拼进 prompt 是
   * `agent-runner` 那边按开关做的另一件事（`LODESTAR_HISTORY_INJECTION`）。把读塞进这里
   * 就成了隐式行为——测试里每一次收口都会顺带读一次库。
   *
   * 写失败**只留痕、绝不改终态**：终态是库里的事实（权威），历史是派生数据；
   * 让一次消息写入失败把已完成的 run 判成 Failed，等于用派生数据回写权威。
   */
  async #recordConversation(state: RunState, status: TaskStatus, errorCode?: ErrorCode): Promise<void> {
    // 同一轮只写一次：先写者赢，内容以先写的为准。`#finish` 写完后 `finalize` 才可能抛错，
    // 兜底路径再写一遍会留下两条互相矛盾的助手消息（真答复 + 执行出错），下一轮读成两轮。
    if (state.conversationRecorded === true) return

    const conversationId = state.conversationId
    if (conversationId === undefined) return

    const at = new Date().toISOString()
    // 未完成那一档的答复就是一句记录体的话（自带括注与句号），不再加前缀：
    // 这句话会被下一轮原样读回 prompt，任何额外包装都会活成「包装」而不是那一轮的结局。
    const answer = status === 'Completed' ? this.#answerText(state) : this.#incompleteSentence(status, errorCode, state.stopReason)
    // 只调了工具、没吐一个字：写完那两条消息就收口，答复位留空会让下一轮注入出
    // `上一轮我的回答是：` 后面什么都没有的空壳。
    const recorded = answer.trim() === '' ? EMPTY_ANSWER : answer

    try {
      await this.#store.appendMessages(conversationId, [
        { role: 'user', content: state.input, runId: state.id, createdAt: at },
        { role: 'assistant', content: recorded, runId: state.id, createdAt: at },
      ])
      state.conversationRecorded = true
    } catch (error) {
      this.#logger?.warn({ err: error, runId: state.id, conversationId, failure: 'messageWrite' }, '会话消息写入失败：run 终态已写，历史少这一轮')
    }

    // 旧表（`conversation_messages`）继续写，`items` 同时写一份：收缩步才摘掉旧读口。
    // 两条路各有自己的「只写一次」判据，一条失败不该把另一条也拖下水——它们的读者不同。
    if (state.itemsRecorded !== true) {
      state.itemsRecorded = true
      await this.#appendMessageItem(state, 'assistant', recorded)
    }
  }

  /** 最终答复＝这一轮流出的全部 `message.delta` 文本；没有文本就是空串（不编造）。 */
  #answerText(state: RunState): string {
    let text = ''
    for (const event of state.events) {
      if (event.type !== 'message.delta') continue
      const payload = event.payload as { text?: unknown } | undefined
      if (typeof payload?.text === 'string') text += payload.text
    }
    return text
  }

  /**
   * 一句话说清「这一轮为什么没说完」——记录体的整句，自带句号。
   *
   * 中止来由优先于错误码：`Cancelled` 一个词盖住了三种结局（人驳回、确认卡到期、用户取消），
   * 而这句话是要被**下一轮注入**的——重放一句 `cancelled` 等于把「谁停的」抹平成「停了」。
   *
   * 内部标记 `cancelled` 就是协议词 `user_cancelled`（`run.end` 由 `resolveTerminalOutcome`
   * 做同一条映射）：历史句子用协议词，因为读它的是模型与下一轮的人。
   *
   * **措辞的唯一产出点**：四档句子与括注规则都在这里，别处只取用、不再拼接。
   */
  #incompleteSentence(status: TaskStatus, errorCode: ErrorCode | undefined, stopReason: RunState['stopReason']): string {
    const reason = stopReason === 'cancelled' ? 'user_cancelled' : stopReason
    if (reason !== undefined && reason !== 'timeout') return INCOMPLETE_REASONS[reason]
    if (errorCode !== undefined) return `${INCOMPLETE_ERROR}（${errorCode}）。`
    return INCOMPLETE_STATUSES[status] ?? INCOMPLETE_FALLBACK
  }

  /**
   * 终态写失败的兜底：先留痕，再写一次 Failed/INTERNAL。
   *
   * 只在这里说明「终态没写进去」——调用点只有写入抛错这一条路，读失败已在
   * `#transition` 里降级掉，不会再被误报成写入失败。日志里 `failure: 'writeError'`
   * 与读失败的 `failure: 'readError'` 成对，方便按字段筛。
   *
   * 兜底也可能失败（锁还在），此时库里仍停在非终态，由重启后的 reconcile 收敛。
   */
  async #recoverTerminalWrite(state: RunState, error: unknown): Promise<void> {
    const target = state.terminalTarget ?? 'Failed'
    const busy = error instanceof StoreBusyError
    this.#logger?.error(
      { err: error, runId: state.id, target, failure: 'writeError', errorType: busy ? 'STORE_BUSY' : 'OTHER' },
      '终态写入失败，以 Failed/INTERNAL 兜底'
    )

    try {
      if (await this.#store.finalize(state.id, 'Failed', { endedAt: new Date().toISOString(), errorCode: 'INTERNAL' })) {
        state.status = 'Failed'
        // 兜底也是终态：历史里同样要有这一轮（带 INTERNAL），否则面板上这一轮会凭空消失。
        await this.#recordConversation(state, 'Failed', 'INTERNAL')
      }
    } catch (fallbackError) {
      // 兜底也失败时不再写内存视图：库里没有终态，内存里写个 Failed 只会骗过读它的人，
      // 真正的收敛交给重启后的 reconcile。
      this.#logger?.error({ err: fallbackError, runId: state.id, target: 'Failed' }, '兜底终态写入仍失败')
    }
  }
}
