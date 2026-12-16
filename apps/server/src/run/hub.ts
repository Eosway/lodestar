import { describeError, isTerminal, type ErrorCode, type Item, type TaskStatus } from '@eosway/lodestar-spec'

import { assertRunTransition } from './transitions.js'
import { StoreBusyError, type RunEventRecord, type RunRecord, type RunStore } from '../store/index.js'
import type { CancelOutcome, RunHubContext, RunHubOptions, RunEventDraft, RunOwner, RunStartOptions, RunState, RunSubscription, RunTask } from './contracts.js'
import { createEmit, readHistory as readHistoryIn, releaseTerminalEvent, subscribe as subscribeIn } from './events.js'
import { type ReconcileReport, reconcile as reconcileIn } from './reconcile.js'
import { armTimeout, resumeTimeout as resumeTimeoutIn } from './wallclock.js'

export type { CancelOutcome, RunHubLogger, RunHubOptions, RunOwner, RunStartOptions, RunSubscription, RunTask } from './contracts.js'
export type { ReconcileReport } from './reconcile.js'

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

/**
 * 会话标题的规则集中在这里：**一个产出点、一个判定点**，`http/routes-conversations.ts` 与 hub 共用，
 * 否则「什么算默认标题」与「怎么生成默认标题」会在两处各写一遍然后慢慢分家。
 */
const TITLE_MAX_CHARS = 20
/**
 * 语义回落的分隔符：句读与空白。
 *
 * 为什么是**回落**而不是按词切：中文没有词边界，按词切要引一个分词器（多一份依赖、多一套
 * 口径），而标题只是「第一眼信息」。在已有片段的最后一个断点处收住，就能把
 * `新增一台测试设备，sn=DEMO-202…` 变成 `新增一台测试设备…`——后半截是参数，本来就不是话。
 */
const TITLE_BREAK_CHARS = /[。，、；：,.;:!?！？\s]/u
/**
 * 回落候选的最短长度（码点）：再短就只剩「好的」「新增」这类不含信息的片段，
 * 那还不如硬截——两种都是残句，至少硬截的那一种长度够让人看出在说什么。
 */
const TITLE_FALLBACK_MIN_CHARS = 8
/** 标题末尾要抹掉的标点：截断处常见的是句读，留着会让省略号看起来像「原文就是这样」。 */
const TITLE_TRAILING_PUNCTUATION = /[。，、；：,.;:!?！？]+$/u
/** 默认标题的形态：`新会话 YYYY-MM-DD HH:mm`（`POST /conversations` 不传标题时由服务端铸）。 */
const DEFAULT_TITLE_PATTERN = /^新会话 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u

/** 缺省标题：「新会话」+ 服务端本地时间（分钟级）。 */
export function defaultConversationTitle(at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `新会话 ${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/** 当前标题是否还是「创建时那个默认值」：只有这种标题才允许被首轮输入改写。 */
export function isDefaultConversationTitle(title: string | undefined): boolean {
  return title !== undefined && DEFAULT_TITLE_PATTERN.test(title)
}

/**
 * 在已取的 ≤20 码点片段里，回落到**最后一个**分隔符之前。
 *
 * 取最后一个而不是第一个：切口之前的整句都还是人话，第一个分隔符常常只是「好的，」。
 * 候选短到不含信息（< 8 码点）时退回原片段——回落与硬截都是残句，别让标题更没用。
 */
function fallbackHead(clipped: string, minChars: number): string {
  const codePoints = Array.from(clipped)
  let lastBreak = -1
  for (let index = codePoints.length - 1; index >= 0; index -= 1) {
    if (TITLE_BREAK_CHARS.test(codePoints[index] ?? '')) {
      lastBreak = index
      break
    }
  }
  if (lastBreak < 0) return clipped
  const candidate = codePoints.slice(0, lastBreak).join('')
  return Array.from(candidate).length >= minChars ? candidate : clipped
}

/**
 * 从首轮输入算会话标题：去首尾空白 → 连续空白折叠成一个空格 → 截到 20 字 → **回落到最后一个断点** →
 * 去掉末尾标点 → 截过就补 `…`。
 *
 * 全空白（或截断后只剩标点）返回 `undefined`：此时没有可用的标题，调用方保持原样。
 *
 * 「更长」按**折叠后**的长度判：标题本身就是折叠后取前 20 字，折叠后只有 17 字就一个字符都没切掉——
 * 这时补 `…` 是在骗人。省略号只表示「有内容被切掉了」，所以它必须对应真实的截断，
 * 而不是「原文里有首尾空白」。
 *
 * 长度与截断都按**码点**算（`Array.from`），不按 UTF-16 码元：`slice(0, 20)` 会把
 * 「19 个 a + 😀」切成 19 个 a 加一个孤立的高位代理项，那个标题在客户端渲染出来是 ``。
 */
export function conversationTitleFromInput(input: string): string | undefined {
  const collapsed = input.trim().replace(/\s+/gu, ' ')
  if (collapsed === '') return undefined

  const codePoints = Array.from(collapsed)
  const truncated = codePoints.length > TITLE_MAX_CHARS
  const clipped = codePoints.slice(0, TITLE_MAX_CHARS).join('')
  // 回落在**切口**上：没被切过就没有断点可回，整句标题一个字都不该动。
  const sampled = truncated ? fallbackHead(clipped, TITLE_FALLBACK_MIN_CHARS) : clipped
  const head = sampled.replace(TITLE_TRAILING_PUNCTUATION, '').trim()
  if (head === '') return undefined

  return truncated ? `${head}…` : head
}

/** 内存订阅 + 持久化 run 记录。 */
export class RunHub {
  readonly #runs = new Map<string, RunState>()
  readonly #store: RunStore
  readonly #logger: RunHubContext['logger']
  /** 工具清单里的「可能要批」：装配方给，缺省一律不要批（也就不会压任何帧）。 */
  readonly #requiresApproval: RunHubOptions['requiresApproval']
  readonly #ctx: RunHubContext

  constructor(options: RunHubOptions) {
    this.#store = options.store
    this.#logger = options.logger
    this.#requiresApproval = options.requiresApproval

    // 子模块拿的是同一份状态（`runs` 是同一个 Map）与三个转发回调，
    // 这样私有实现不必为了跨模块调用而变成公开方法。
    this.#ctx = {
      store: this.#store,
      logger: this.#logger,
      runs: this.#runs,
      transition: (runId, to, patch) => this.#transition(runId, to, patch),
      resumeTimeout: (state) => resumeTimeoutIn(this.#ctx, state),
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

  readHistory(runId: string, afterSeq = 0, limit?: number): readonly RunEventRecord[] | undefined {
    return readHistoryIn(this.#runs, runId, afterSeq, limit)
  }

  async start(runId: string, input: string, owner: RunOwner, task: RunTask, options: RunStartOptions = {}): Promise<boolean> {
    if (this.#runs.has(runId)) return false

    // 审批那条路已经把行写好了（裁决与建 run 同一事务），这里再建一次会撞主键。
    if (options.rowCreated !== true) {
      await this.#store.create({
        id: runId,
        actorId: owner.id,
        status: 'Created',
        createdAt: new Date().toISOString(),
        idempotencyKey: options.idempotencyKey,
        conversationId: options.conversationId,
        triggerItemId: options.triggerItemId,
        previousRunId: options.previousRunId,
      })
    }

    const state: RunState = {
      id: runId,
      conversationId: options.conversationId,
      owner,
      controller: new AbortController(),
      status: 'Created',
      events: [],
      listeners: new Set(),
      endListeners: new Set(),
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
    if (options.triggerItemId === undefined) {
      await this.#appendMessageItem(state, 'user', input)
      await this.#deriveConversationTitle(state, input)
    }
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
  /**
   * 首轮输入顺带把「默认标题」换成一句人看得懂的话。
   *
   * 只改一次：会话一旦有了真标题（用户改过名，或上一轮已经截过），这里就什么都不做——
   * 每轮都改会让列表标题随着对话内容跳动，用户改过的名字也会被下一句话覆盖。
   * 读不到会话、写失败都只留痕：标题是展示层的东西，不该影响这一轮怎么跑。
   */
  async #deriveConversationTitle(state: RunState, input: string): Promise<void> {
    const conversationId = state.conversationId
    if (conversationId === undefined) return
    try {
      const conversation = await this.#store.getConversation(conversationId)
      if (conversation === undefined || !isDefaultConversationTitle(conversation.title)) return
      const title = conversationTitleFromInput(input)
      if (title === undefined) return
      // 归属取这一轮的 owner：标题派生是替说话的人改会话，不是无条件写。
      await this.#store.renameConversation(conversationId, title, state.owner.id)
    } catch (error) {
      this.#logger?.warn({ err: error, runId: state.id, conversationId, failure: 'titleWrite' }, '会话标题派生失败：这一轮的标题保持原样')
    }
  }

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
    if (!run || run.actorId !== viewerId) return 'not_found'

    const state = this.#runs.get(runId)
    // 收口已开始或 run.end 已发出时，取消不得再改写终态。
    if (!state || state.done || state.finalizing !== undefined || state.runEndStatus !== undefined || isTerminal(run.status)) return 'finished'

    if (state.stopReason === undefined) {
      state.stopReason = 'cancelled'
      state.controller.abort('cancelled')
    }
    return 'accepted'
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

    // 这个包装只做一件事：压住「可能要批」的 `tool.start`，等这一对的结果决定发还是不发。
    // 挂起与中止都不在这里做——挂起由 `suspendForApproval` 自己 abort，中止只有取消与墙钟两个入口。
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
      // 没有 run.end 也要认 abort 收口的真相：人取消是「任务被中止」，任务若没来得及发
      // run.end（或事件没写进去），绝不能落成 Completed。
      // `timeout` 不在这里：它有独立的失败语义，由下面那支写 Failed/TIMEOUT。
      await this.#finish(state, 'Cancelled', { endedAt })
      return
    }
    // 等超时是「超时」，不是「失败」：它有自己的终态，也带着自己的错误码语义（无 errorCode）。
    // 状态机里没有 `Running → Expired` 这条边，所以这里不迁移中间态、直接落终态——
    // 与 Cancelled / Failed 同路（那两条同样只写终态，`#finish` 本就不经 `assertRunTransition`）。
    //
    // `expired` 只剩历史路径：保留兼容已落库的旧 run.end，新写入不再产生这个终态。
    if (end === 'expired') {
      await this.#finish(state, 'Expired', { endedAt })
      return
    }
    if (state.stopReason === 'timeout') {
      await this.#finish(state, 'Failed', { endedAt, errorCode: 'TIMEOUT' })
      return
    }
    if (end === 'failed' || failed) {
      // 事件里已经说明了原因（上游 401/限流/宕机）就用它：`#failureCode` 只看得到工具调用的
      // 失败码，而这类失败一次工具都没跑过，落库的 INTERNAL 会把「上游凭据错」记成「我们自己崩了」。
      await this.#finish(state, 'Failed', { endedAt, errorCode: state.errorCode ?? (await this.#failureCode(state.id)) })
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
    // 先写这一轮的 assistant 条目，再落终态：任何看见终态的人（库轮询、`run.finished`、测试探针）
    // 都该能立刻读到它。写失败只留痕不改终态（`#recordConversation` 自己的约定）。
    await this.#recordConversation(state, status)
    // 悬空调用的收口必须排在终态**之前**：终态一落库，面板就可能立刻读 items，
    // 那一刻还没补上 output 的调用会显示成「正在执行」。
    await this.#closeOutDanglingCalls(state, status)
    // 只有「缺参收口」这一支把 `needsInput: true` 交给存储：成功/失败/取消一律不带这个键。
    const finalPatch = state.needsInput === true && status === 'Completed' ? { ...patch, needsInput: true } : patch
    if (await this.#store.finalize(state.id, status, finalPatch)) state.status = status
    // `run.end` 到这里才出门：看到它的订阅者立刻读条目，读到的必须已经是这一轮的答复。
    // 无论上面写没写成功都放行——事件流不能因为库那边失败而永远收不了尾。
    releaseTerminalEvent(state)
  }

  /**
   * 把这一轮的助手答复落进会话条目流。
   *
   * 用户那一问在 `start` 里就写了（那时已经确定）；这一句要等收口，因为它是这一轮的产出。
   * 两个时刻、同一种草稿，所以都走 `#appendMessageItem`。
   *
   * **只写「助手真的说过的话」**（产品不变量）：会话视图承载的是「用户说的 + 助手最终说的」，
   * 一轮的成败由状态位与卡片表达，不许伪装成助手发言。所以两种情况下这里**一条都不写**：
   * - 未完成（Cancelled/Expired/Failed）：那句「本轮未完成…」是状态文案，不是助手说的话；
   * - 完成了但一个字也没说：替它编一句「本轮没有文字答复。」等于凭空造一次发言。
   * 两种情况下收口、事件、终态都不受影响——条目是派生数据，终态是权威。
   *
   * 写失败**只留痕、绝不改终态**：终态是库里的事实（权威），条目是派生数据；
   * 让一次条目写入失败把已完成的 run 判成 Failed，等于用派生数据回写权威。
   */
  async #recordConversation(state: RunState, status: TaskStatus): Promise<void> {
    const conversationId = state.conversationId
    if (conversationId === undefined) return
    if (status !== 'Completed') return

    const answer = this.#answerText(state)
    // 空白答复与「没说话」是同一件事：落一条空 message 只会让下一轮读到一条没人说过的发言。
    if (answer.trim() === '') return

    if (state.itemsRecorded !== true) {
      state.itemsRecorded = true
      await this.#appendMessageItem(state, 'assistant', answer)
    }
  }

  /**
   * 这一轮没能正常收尾时，替卡在半路的那次工具调用补一条结果。
   *
   * 为什么必须做：一轮被中止时，`runTool` 那次调用**永远等不到** `recordModelVisibleText`，
   * 条目流里就只剩一条 `function_call`。投影只能按「没有 output = 正在执行」画，
   * 于是历史上被取消的调用会永远转圈。
   *
   * 码的分配有讲究：被中止/过期写 `RUN_CANCELLED`（「模型没拿到结果」是条目层的事实）；
   * `Failed` 不写码——那一轮的失败原因已在 run 上，条目再挂一个「中止码」会把
   * 「工具报了错」与「没跑完」混成同一件事。
   *
   * 失败只留痕：它是派生数据的补写，不该把已经写成的终态改掉（与 `#recordConversation` 同一条约定）。
   */
  async #closeOutDanglingCalls(state: RunState, status: TaskStatus): Promise<void> {
    const conversationId = state.conversationId
    if (conversationId === undefined || status === 'Completed') return

    const cancelled = status === 'Cancelled' || status === 'Expired'
    const code = cancelled ? ('RUN_CANCELLED' as const) : undefined
    const output = JSON.stringify({ ok: false, code: cancelled ? 'RUN_CANCELLED' : 'RUN_FAILED' })

    try {
      const closed = await this.#store.closeDanglingCalls({
        conversationId,
        runId: state.id,
        output,
        ...(code === undefined ? {} : { code }),
      })
      // 通告排在写入之后：发出去的那一刻 `GET /items` 必须已经能读到这条。
      for (const item of closed) this.itemAppended(item)
    } catch (error) {
      this.#logger?.warn({ err: error, runId: state.id, conversationId, failure: 'toolCloseOut' }, '悬空工具调用收口失败：历史里那次调用会一直显示为执行中')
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
      }
    } catch (fallbackError) {
      // 兜底也失败时不再写内存视图：库里没有终态，内存里写个 Failed 只会骗过读它的人，
      // 真正的收敛交给重启后的 reconcile。
      this.#logger?.error({ err: fallbackError, runId: state.id, target: 'Failed' }, '兜底终态写入仍失败')
    }
  }
}
