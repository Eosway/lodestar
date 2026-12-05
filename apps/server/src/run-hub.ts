import { randomUUID } from 'node:crypto'

import { isTerminal, type ErrorCode, type RiskLevel, type SseEnvelope, type TaskStatus } from '@eosway/lodestar-spec'
import type { ConfirmationBinding, ConfirmationDecision } from '@eosway/lodestar-runtime'

import { assertRunTransition } from './run-state.js'
import { StoreBusyError, type ConfirmationRecord, type RunEventRecord, type RunFilter, type RunRecord, type RunStore } from './store/index.js'

export type RunTask = (input: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal) => Promise<void>

export interface RunStartOptions {
  /** 墙钟上限；缺省或非正数表示不限制。 */
  readonly timeoutMs?: number
  /** 提交层幂等键；同 owner 下唯一。 */
  readonly idempotencyKey?: string
}

export type CancelOutcome = 'accepted' | 'not_found' | 'finished'

/** run.end 载荷里的终态；它只是即时视图，库里的 runs.status 才是权威终态。 */
type RunEndStatus = 'completed' | 'failed' | 'cancelled'

export interface RunOwner {
  readonly id: string
  readonly name?: string
}

/** 事件的草稿：`seq` 由 `#run` 里的 emit 唯一分配，调用方不该也知道怎么编号。 */
type RunEventDraft = Omit<SseEnvelope, 'seq'>

interface RunState {
  readonly id: string
  readonly owner: RunOwner
  readonly events: SseEnvelope[]
  readonly listeners: Set<(event: SseEnvelope) => void>
  readonly endListeners: Set<() => void>
  readonly controller: AbortController
  /** 仍在等人确认的调用；run 结束或被取消时必须把它们全部结掉，否则那次调用永远等下去。 */
  readonly pending: Map<string, PendingConfirmation>
  status: TaskStatus
  stopReason?: 'cancelled' | 'timeout'
  /** 已发出的 run.end 终态（即时视图）；取消不得改写它。 */
  runEndStatus?: RunEndStatus
  /** 收口只执行一次。 */
  finalizing?: Promise<void>
  /** 本次收口要写的目标终态，供写入失败时定位与兜底。 */
  terminalTarget?: TaskStatus
  eventWrites: Promise<void>
  writeError?: unknown
  /**
   * 墙钟剩余预算（毫秒）；`undefined` 表示不限时。
   *
   * 等待人工确认期间暂停并扣减：人看卡片的时间不该算进 run 的执行预算，
   * 否则闸门会在用户还没看完时就把这次调用判成超时。
   */
  budgetMs?: number
  /** 本段墙钟的截止时刻；暂停后清空。 */
  deadline?: number
  /** 当前墙钟定时器；暂停后清空。 */
  timer?: ReturnType<typeof setTimeout>
  /** `#run` 里那唯一的 emit 闭包：让类方法（如 `#expirePending`）也能发事件，而不是另开一条通道。 */
  emit?: (draft: RunEventDraft) => void
  finished: Promise<void>
  done: boolean
}

export interface RunSubscription {
  readonly replay: readonly SseEnvelope[]
  readonly done: boolean
  attach(onEvent: (event: SseEnvelope) => void, onEnd: () => void): void
  unsubscribe(): void
}

/**
 * `reconcile` 的翻页安全上限：正常情况下每轮都会把上轮取到的非终态 run 收口掉，
 * 一轮或多轮后即取空；只有 `finalize` 静默失效（写了不落库）时才会一直取到同一批，
 * 这时宁可留下未收口的 run 并告警，也不要卡死在启动路径上。
 *
 * 容量：`RECONCILE_MAX_ROUNDS(100) × limit(200)` = 单次启动最多收口 2 万条。
 * 真到这个量说明积压异常，或者 `finalize` 正在失效——两种情况都不该靠加大上限解决。
 */
const RECONCILE_MAX_ROUNDS = 100

/** `reconcile` 每轮取的条数；与上面的上限一起决定单次启动的收口容量。 */
const RECONCILE_PAGE_SIZE = 200

/** 达上限告警里带多少个 run id 做样本（够定位，又不至于把日志灌满）。 */
const RECONCILE_SAMPLE_SIZE = 5

/**
 * 一次 `reconcile`（一次「取尽」）的产物：收口了多少条、还剩多少条。
 *
 * `remainingAtLeast` 与告警字段同名同义：受 `RECONCILE_PAGE_SIZE` 限制，`> 0` 时只说「至少这么多」，
 * 是下限而不是精确值；`0` 表示这一次确实取空了。
 */
export interface ReconcileReport {
  /** 按 `finalize` 的回报记为「已收口」的 run 数（库谎报时这个数也会跟着谎报——它记的不是事后普查）。 */
  readonly settled: number
  /** 收口后仍为非终态的条数（下限口径，见上）。 */
  readonly remainingAtLeast: number
  /** 本次分页跑了几轮：正常收尽时是实际轮数，达到安全上限时等于 `RECONCILE_MAX_ROUNDS`。 */
  readonly rounds: number
}

/** 确认等待的缺省时长；调用方给了 `expiresAt` 就按它算。 */
const DEFAULT_CONFIRMATION_TTL_MS = 120_000

/** 摘要在事件里给人看：工具名 + 前两个参数键名，参数值一律不进来（那是 `args` 的活）。 */
function defaultSummary(request: ConfirmationRequestView): string {
  const keys = Object.keys(request.args).slice(0, 2)
  return keys.length === 0 ? `调用 ${request.tool}` : `调用 ${request.tool}（${keys.join('、')}）`
}

/**
 * 只依赖 `error(context, message)` / `warn(context, message)` 形状（pino 的 logger 直接满足），便于单测注入。
 */
export interface RunHubLogger {
  error(context: Record<string, unknown>, message: string): void
  warn(context: Record<string, unknown>, message: string): void
}

export interface RunHubOptions {
  readonly store: RunStore
  /** 终态写入失败等异常的上报出口；缺省不记录。 */
  readonly logger?: RunHubLogger
  /** 会话内确认的装配；缺省时没人接 gate，`confirmation.required` 也就发不出去。 */
  readonly confirmations?: ConfirmationWiring
}

/**
 * 确认会话需要的两件外部能力。
 *
 * 铸牌与脱敏都不属于 Hub 的职责：Hub 只管「谁在等、等到什么时候、结果写哪儿」，
 * 令牌格式留在 runtime（`signConfirmation`）、脱敏留在 `redact()`。这样 Hub 的单测
 * 不需要密钥，也不会因为验签规则变化而连带改测试。
 */
export interface ConfirmationWiring {
  /** 等多久算超时；缺省 120 秒。调用方给的 `expiresAt` 优先。 */
  readonly ttlMs?: number
  /** 铸牌；`ttlMinutes` 是令牌 `exp` 的口径（分钟），与验签侧一致。 */
  readonly mint: (binding: ConfirmationBinding, ttlMinutes: number) => string
  /** 入参脱敏。**必填**：没有脱敏器就不该进入等待——rgs_redacted 与事件载荷共用它的结果。 */
  readonly redactArgs: (args: Record<string, unknown>) => unknown
  /** 给人看的一句话；收到的入参**已脱敏**。返回 `undefined` 时退回「工具名 + 参数键名」。 */
  readonly summarize?: (input: ConfirmationRequestView & { readonly argsRedacted: unknown }) => string | undefined
}

/** `beginConfirmation` 收下的材料：与 runtime 的 `ConfirmationRequest` 同源。 */
export interface ConfirmationRequestView {
  readonly runId: string
  readonly stepIndex: number
  readonly tool: string
  readonly riskLevel: RiskLevel
  readonly args: Record<string, unknown>
  readonly argsHash: string
  readonly actorId: string
}

/** 已经开始等待的那次确认：事件里要用的字段与 `wait` 一起交回给调用方。 */
export interface ConfirmationSession {
  readonly confirmationId: string
  readonly stepIndex: number
  readonly tool: string
  readonly riskLevel: RiskLevel
  readonly argsRedacted: unknown
  readonly summary: string
  readonly expiresAt: string
  readonly wait: Promise<ConfirmationDecision>
}

/**
 * 裁决结果。`already_decided` 同时覆盖「已确认/已退回/已取消」与「已过期」——
 * 对外不区分「你的 run 不存在」与「这条确认不是你的」（也不区分确认是否属于别的 run），
 * 以免泄露别人有这条记录。
 */
export type DecideOutcome = 'accepted' | 'confirmation_not_found' | 'already_decided' | 'unavailable'

export interface DecideResult {
  readonly outcome: DecideOutcome
  /** 已经裁决过时带回当时的结论，端点据此告诉用户「已确认/已过期」，而不是含糊的 409。 */
  readonly decision?: ConfirmationRecord['decision']
  readonly expiresAt?: string
}

interface PendingConfirmation {
  readonly id: string
  readonly runId: string
  readonly stepIndex: number
  readonly tool: string
  readonly argsHash: string
  readonly actorId: string
  readonly riskLevel: string
  readonly expiresAt: string
  readonly ttlMinutes: number
  readonly settle: (decision: ConfirmationDecision) => void
  timer?: ReturnType<typeof setTimeout>
}

function toEnvelope(record: RunEventRecord): SseEnvelope {
  return {
    v: 1,
    seq: record.seq,
    runId: record.runId,
    type: record.type,
    at: record.at,
    payload: record.payload,
  }
}

/**
 * `toEnvelope` 的逆：把内存缓冲里的 SSE 帧压回持久化记录形状。
 *
 * 逐字段显式搬运、不用对象展开，避免 `v` 混进历史端点；历史与 SSE 两条路径
 * 因此拿到同一种记录形状（`RunEventRecord` 由 `SseEnvelope` 派生）。
 */
function toRecord(envelope: SseEnvelope): RunEventRecord {
  return {
    runId: envelope.runId,
    seq: envelope.seq,
    type: envelope.type,
    at: envelope.at,
    payload: envelope.payload,
  }
}

/** 内存订阅 + 持久化 run 记录。 */
export class RunHub {
  readonly #runs = new Map<string, RunState>()
  readonly #store: RunStore
  readonly #logger: RunHubLogger | undefined
  readonly #confirmations: ConfirmationWiring | undefined

  constructor(options: RunHubOptions) {
    this.#store = options.store
    this.#logger = options.logger
    this.#confirmations = options.confirmations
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
   * 读本进程内存里的历史事件；返回 `undefined` 表示该 run 不在本进程，调用方应读库。
   *
   * 「读内存还是读库」这个判据**只**在这里，调用方不要自己查 `has()`：
   * 内存缓冲是库的超集（`emit` 先入缓冲再排队落库），且 run 从 `#runs` 消失发生在
   * `eventWrites` 与终态写入之后，所以读内存既不会漏事件，也不会与库交接出空隙。
   *
   * 多实例部署时别的进程的活跃 run 会走读库那条路，此时存在落库滞后；第一阶段单实例。
   */
  readHistory(runId: string, afterSeq = 0, limit?: number): readonly RunEventRecord[] | undefined {
    const state = this.#runs.get(runId)
    if (state === undefined) return undefined

    const items = state.events
      .filter((event) => event.seq > afterSeq)
      .sort((left, right) => left.seq - right.seq)
      .map(toRecord)

    return limit === undefined ? items : items.slice(0, Math.max(0, limit))
  }

  async start(runId: string, input: string, owner: RunOwner, task: RunTask, options: RunStartOptions = {}): Promise<boolean> {
    if (this.#runs.has(runId)) return false

    await this.#store.create({
      id: runId,
      taskId: runId,
      ownerId: owner.id,
      ownerName: owner.name,
      status: 'Created',
      input,
      createdAt: new Date().toISOString(),
      idempotencyKey: options.idempotencyKey,
    })

    const state: RunState = {
      id: runId,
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

    state.finished = this.#run(state, input, task)
    void state.finished.catch(() => {})
    return true
  }

  async subscribe(runId: string, viewerId: string, afterSeq = 0): Promise<RunSubscription | undefined> {
    const run = await this.#store.get(runId)
    if (!run || run.ownerId !== viewerId) return undefined

    const state = this.#runs.get(runId)
    const replay = state ? state.events.filter((event) => event.seq > afterSeq) : (await this.#store.events(runId, afterSeq)).map(toEnvelope)

    if (!state || state.done || isTerminal(run.status)) {
      return { replay, done: true, attach: () => {}, unsubscribe: () => {} }
    }

    let attached = false
    let onEventRef: ((event: SseEnvelope) => void) | undefined
    let onEndRef: (() => void) | undefined

    return {
      replay,
      done: false,
      attach(onEvent, onEnd) {
        if (attached) return
        attached = true
        onEventRef = onEvent
        onEndRef = onEnd
        state.listeners.add(onEvent)
        state.endListeners.add(onEnd)

        const lastSeq = replay.at(-1)?.seq ?? afterSeq
        for (const event of state.events) {
          if (event.seq > lastSeq) onEvent(event)
        }
        if (state.done) onEnd()
      },
      unsubscribe() {
        if (onEventRef) state.listeners.delete(onEventRef)
        if (onEndRef) state.endListeners.delete(onEndRef)
      },
    }
  }

  /**
   * 启动时对账：本进程无法恢复的非终态 run 收敛为 Failed。
   *
   * 写终态一律走 `finalize`（终态写入的唯一入口）：返回 `false` 说明列表与写入之间有
   * 别人先写了终态，这属于「已收敛」，不是错误。
   *
   * 用 `nonTerminal` 过滤而不是「最新 200 条」：归档只打标记、行只增不减，
   * 靠时间窗口翻页永远够不到最早卡住的那条 run。过滤后每轮取到的都是「还没收口的」，
   * 收口后自然掉出集合，循环必然收敛；安全上限只用来防 `finalize` 失效导致的死循环。
   *
   * 隐式契约：这里依赖 `RunStore` 实现支持 `RunFilter.nonTerminal`。第三方实现若忽略该过滤，
   * 每轮都会拿回同一批（已收口但仍在窗口里的）run，于是跑满上限后安全降级——
   * 收不了口，但不会死循环，且会留下带 run id 采样的告警供人工处理。
   *
   * 只收「本进程管不到」的 run：`#runs` 里在飞的 run 有自己的 `AbortController` 与收口路径，
   * 对账把它们判死会让库里 Failed、内存 Running、一条 `run.end` 都不落。排除走查询过滤
   * （`excludeIds`），不是取回后跳过——后者仍占 `nonTerminal` 页，会跑满上限并打假告警。
   */
  async reconcile(): Promise<ReconcileReport> {
    let settled = 0

    for (let round = 0; round < RECONCILE_MAX_ROUNDS; round += 1) {
      const runs = await this.#store.list(this.#reconcileFilter())
      if (runs.length === 0) return { settled, remainingAtLeast: 0, rounds: round }

      for (const run of runs) {
        const written = await this.#store.finalize(run.id, 'Failed', { endedAt: new Date().toISOString(), errorCode: 'INTERNAL' })
        if (written) settled += 1
      }
    }

    // 轮数用尽后再看一次「实际还剩谁」：每轮取批次都在 finalize 之前，直接拿最后一批当
    // 余量会把刚收口的 run 也报进去（全部收口了照样告警，采样全指向已收口 run）。
    // 这里必须重新查库，告警才能指向真正需要人工介入的那几条。
    const left = await this.#store.list(this.#reconcileFilter())
    if (left.length === 0) return { settled, remainingAtLeast: 0, rounds: RECONCILE_MAX_ROUNDS }

    this.#logger?.warn(
      {
        rounds: RECONCILE_MAX_ROUNDS,
        // 受 page size 限制：真实余量超过 200 时这里只报「至少 200」，是下限而不是精确值。
        // 要精确值需要另做计数查询，这里刻意不做——告警的作用是「让人去查」，不是出报表。
        remainingAtLeast: left.length,
        // 只取样本：告警要能指向「查哪几条」，不需要把 200 个 id 全打出来。
        sample: left.slice(0, RECONCILE_SAMPLE_SIZE).map((run) => run.id),
      },
      'reconcile 达到安全上限仍未取尽非终态 run：可能有 finalize 未生效的 run，需要人工介入'
    )

    return { settled, remainingAtLeast: left.length, rounds: RECONCILE_MAX_ROUNDS }
  }

  /**
   * 对账的取数条件：非终态、含归档、排除本进程在飞的 run。
   *
   * 排除列表每轮现取（不是开头取一次）：轮间可能有 run 起跑或收口，取快照会让
   * 「刚刚启动的 run」漏出排除名单、被当成孤儿判死。整段同步执行，两次取之间没有
   * 让出点，所以同一个 tick 内「取名单」与「查库」之间不会插入新的 run。
   */
  #reconcileFilter(): RunFilter {
    return {
      limit: RECONCILE_PAGE_SIZE,
      includeArchived: true,
      nonTerminal: true,
      excludeIds: [...this.#runs.keys()],
    }
  }

  /**
   * 开始等一次确认：进入 `AwaitingConfirmation`、落一条记录、发事件所需字段一并交回。
   *
   * 返回 `undefined` 表示这次等待没能开始（run 已中止或已不在执行态）——调用方应把它
   * 当成「取消」，而不是抛错：用户点了取消之后，运行时不该再为一次确认去打扰人。
   */
  async beginConfirmation(request: ConfirmationRequestView & { readonly expiresAt?: string }): Promise<ConfirmationSession | undefined> {
    const state = this.#runs.get(request.runId)
    if (state === undefined) throw new Error(`run 不在本进程：${request.runId}`)
    if (state.controller.signal.aborted || state.done) return undefined

    // 没有接缝就不进入等待：脱敏器与铸牌都从这里来，缺了它们只能先把原始入参
    // 透进事件与 `args_redacted`——那等于在「redacted」的列名下写原文。
    const wiring = this.#confirmations
    if (wiring === undefined) {
      this.#logger?.warn({ runId: request.runId, stepIndex: request.stepIndex }, '确认接缝未配置：不进入等待，按取消处理')
      return undefined
    }

    const now = Date.now()
    const ttlMs = Math.max(0, wiring.ttlMs ?? DEFAULT_CONFIRMATION_TTL_MS)
    const expiresAt = request.expiresAt ?? new Date(now + ttlMs).toISOString()
    // 令牌的 exp 是分钟口径（与 `verifyConfirmation` 的 `Math.floor(now/60000)` 一致），
    // 至少取 1 分钟：0 会让刚铸出来的牌立刻被判过期。
    const ttlMinutes = Math.max(1, Math.ceil((Date.parse(expiresAt) - now) / 60_000))

    // 一个 run 同时只能有一张待决卡片。并发的第二次 `begin` 与第一次之间只隔着一个 `await`，
    // 光靠 `#transition` 的读-判-写挡不住（与 decision 24 同类的竞态）。不共享第一张卡：
    // 卡片绑定的是具体 stepIndex 与入参，借给另一次调用等于让一次批准覆盖两次调用。
    if (state.pending.size > 0) {
      this.#logger?.warn({ runId: request.runId, stepIndex: request.stepIndex }, 'run 已有待决确认：不再挂第二张卡，按取消处理')
      return undefined
    }

    try {
      await this.#transition(request.runId, 'AwaitingConfirmation')
    } catch (error) {
      this.#logger?.warn({ err: error, runId: request.runId, stepIndex: request.stepIndex }, '确认请求无法进入等待：状态迁移失败')
      return undefined
    }

    // 上面那次检查与这里之间隔着一次 `await`：并发的第二次 `begin` 可能在同一处通过检查后
    // 一起走到这里。`state.pending.set` 在下面同步发生，所以这道检查能保证只有一张卡。
    if (state.pending.size > 0) return undefined

    const confirmationId = randomUUID()
    const argsRedacted = wiring.redactArgs(request.args)
    // 摘要必须用**脱敏后**的入参来渲染：模板里要是写了 `{{token}}`，渲染原文等于把敏感值送进事件流。
    const summary = wiring.summarize?.({ ...request, argsRedacted }) ?? defaultSummary(request)
    const requestedAt = new Date().toISOString()

    let settle: ((decision: ConfirmationDecision) => void) | undefined
    const wait = new Promise<ConfirmationDecision>((resolve) => {
      settle = resolve
    })

    const pending: PendingConfirmation = {
      id: confirmationId,
      runId: request.runId,
      stepIndex: request.stepIndex,
      tool: request.tool,
      argsHash: request.argsHash,
      actorId: request.actorId,
      riskLevel: request.riskLevel,
      expiresAt,
      ttlMinutes,
      // `settle` 在 Promise 构造里同步赋值，这里用非空断言是安全的。
      settle: (decision) => settle?.(decision),
    }
    state.pending.set(confirmationId, pending)
    // 人在看卡片：墙钟停在这里，等待结束后按剩余预算恢复。
    this.#pauseTimeout(state)

    try {
      await this.#store.createConfirmation({
        id: confirmationId,
        runId: request.runId,
        stepIndex: request.stepIndex,
        tool: request.tool,
        argsHash: request.argsHash,
        actorId: request.actorId,
        riskLevel: request.riskLevel,
        summary,
        requestedAt,
        expiresAt,
        // 已经算好的脱敏值直接落库：这里再脱敏一次会把 `***` 变成 `***`（看起来一样）或
        // 把 `{ token: '***' }` 的键名再遮一遍，两种都是错。脱敏只在 `argsRedacted` 那一处做。
        argsRedacted,
      })
    } catch (error) {
      // 落表失败等于这张卡没发出去：按「没人等」结掉，顺带按剩余预算恢复墙钟。
      this.#releasePending(state, confirmationId)
      await this.#resumeAfterConfirmation(state)
      throw error
    }

    const timer = setTimeout(
      () => {
        void this.#expirePending(request.runId, confirmationId)
      },
      Math.max(0, Date.parse(expiresAt) - Date.now())
    )
    // 定时器不该把进程留住：测试与 CLI 里一次两分钟的等待不该变成退出阻塞。
    timer.unref?.()
    pending.timer = timer

    return { confirmationId, stepIndex: request.stepIndex, tool: request.tool, riskLevel: request.riskLevel, argsRedacted, summary, expiresAt, wait }
  }

  /**
   * 人的答复：确认 / 提意见退回 / 取消。
   *
   * 取消**不在这里收口**：只把 `{kind:'cancelled'}` 交回 runtime，终态由既有取消路径写，
   * 否则两条路径会撞上「终态只写一次」的条件 UPDATE。
   */
  async decideConfirmation(
    runId: string,
    confirmationId: string,
    decision: 'confirm' | 'comment' | 'cancel',
    viewerId: string,
    comment?: string
  ): Promise<DecideResult> {
    const run = await this.#store.get(runId)
    // 不区分「run 不存在」「不是你的 run」「确认不属于这个 run」：一律 404 同一种文案。
    if (!run || run.ownerId !== viewerId) return { outcome: 'confirmation_not_found' }

    const state = this.#runs.get(runId)
    const pending = state?.pending.get(confirmationId)
    if (state === undefined || pending === undefined) {
      // 本进程没有等待者，但记录可能还在库里：查库区分「已经裁决过」与「查无此确认」。
      //
      // 先比归属、再谈写入：这个分支以前直接 `decideConfirmation(id,'expired')`，于是拿别人 run 的
      // confirmationId 打自己的路径，就能把别人的确认改成 expired——而且对方进程里的等待者还以为
      // 「别人已裁决」，定时器到点直接 return，那条 run 会卡在 AwaitingConfirmation 直到人工取消。
      // `pendingConfirmationById` 只读不写，归属不符与「查无此确认」返回同一个 404，不泄露归属。
      const pendingRecord = await this.#store.pendingConfirmationById(confirmationId)
      if (pendingRecord !== undefined && pendingRecord.runId !== runId) return { outcome: 'confirmation_not_found' }

      // 走到这里只剩两种情况：记录确属本 run 且没人等（重启前留下的遗留行，按超时结掉才诚实），
      // 或者记录已经不在「在等」集合里。后者的条件 UPDATE 不会改任何东西，靠回读区分结论。
      const probe = await this.#store.decideConfirmation(confirmationId, 'expired', new Date().toISOString())
      if (!probe.applied) {
        if (probe.record === undefined || probe.record.runId !== runId) return { outcome: 'confirmation_not_found' }
        return { outcome: 'already_decided', decision: probe.record.decision }
      }
      return { outcome: 'already_decided', decision: 'expired' }
    }
    if (this.#confirmations === undefined) return { outcome: 'unavailable' }

    // 已经过了有效期就不要再接受「确认」：令牌铸出来的 exp 只会更早，交付过去必然验不过。
    // 先把它结掉，并如实回报「已过期」，而不是让用户以为点了确认就生效。
    if (Date.parse(pending.expiresAt) <= Date.now()) {
      await this.#expirePending(runId, confirmationId)
      return { outcome: 'already_decided', decision: 'expired' }
    }

    // 先铸牌再写裁决：铸牌失败（密钥没配好）时记录仍是「在等」，修好配置还能重试一次，
    // 而不是留下一条「已确认但没人能验」的死记录。
    let minted: string | undefined
    if (decision === 'confirm') {
      try {
        minted = this.#confirmations.mint(
          { runId: pending.runId, stepIndex: pending.stepIndex, toolName: pending.tool, argsHash: pending.argsHash, actorId: pending.actorId },
          pending.ttlMinutes
        )
      } catch (error) {
        this.#logger?.error({ err: error, runId, confirmationId }, '确认令牌铸牌失败：密钥不可用')
        return { outcome: 'unavailable' }
      }
    }

    const nowIso = new Date().toISOString()
    const kind = decision === 'confirm' ? 'confirm' : decision === 'comment' ? 'comment' : 'cancel'
    let applied: Awaited<ReturnType<RunStore['decideConfirmation']>>
    try {
      applied = await this.#store.decideConfirmation(confirmationId, kind, nowIso, comment)
    } catch (error) {
      // 撞锁等写入失败：记录仍是「在等」，这次不交付令牌（第一枚从未出门，不是可利用漏洞），
      // 也不能报 500——那是「服务器出错」，而事实是「这次没写进去，可以再试一次」。
      this.#logger?.error({ err: error, runId, confirmationId }, '确认裁决写入失败：本次未交付，记录仍在等待')
      return { outcome: 'unavailable' }
    }
    // 并发裁决：库里先写进去的那次说了算，本次不再铸牌、不再交付。
    if (!applied.applied) return { outcome: 'already_decided', decision: applied.record?.decision }

    this.#releasePending(state, confirmationId)
    await this.#resumeAfterConfirmation(state)

    if (minted !== undefined) {
      // 令牌交回调用方的时刻即视为「用过」：记录 hereby 只用于事后判断，
      // 真正的验签在 runtime，重复交付由裁决的条件 UPDATE 拦住。
      try {
        await this.#store.consumeConfirmation(confirmationId, nowIso)
      } catch (error) {
        this.#logger?.warn({ err: error, runId, confirmationId }, '确认记录标记已使用失败')
      }
      pending.settle({ kind: 'token', token: minted })
    } else if (decision === 'comment') {
      pending.settle({ kind: 'rejected', comment })
    } else {
      pending.settle({ kind: 'cancelled' })
      // 先让 runtime 拿到「取消」，再由既有取消路径收口；顺序反了会先 abort 再结 Promise，
      // 效果一样但更难解释，这里保持因果顺序。
      void this.cancel(runId, viewerId)
    }

    return { outcome: 'accepted', decision: kind, expiresAt: pending.expiresAt }
  }

  /** 超时：写 `expired` 记录并让 runtime 拿到 `expired`，由它把这次调用判成失败。 */
  async #expirePending(runId: string, confirmationId: string): Promise<void> {
    const state = this.#runs.get(runId)
    const pending = state?.pending.get(confirmationId)
    if (state === undefined || pending === undefined) {
      return
    }

    try {
      const result = await this.#store.decideConfirmation(confirmationId, 'expired', new Date().toISOString())
      // 人在最后一刻确认了：以库里的结论为准，这次超时什么都不做。
      if (!result.applied) return
    } catch (error) {
      // 写不进去也照样结束这次等待：不结，那条调用会永远停在 wait 上。
      // 代价是库里留一条永远 decision IS NULL 的行（挂在随后收口的 run 上），
      // 而它也是唯一能让下面这行事件发两次的路径——正常路径靠上面的条件 UPDATE 仲裁。
      this.#logger?.warn({ err: error, runId, confirmationId }, '确认超时写入失败，仍按超时结束这次等待')
    }

    // 先让事件流说话，再让那次调用以 `CONFIRMATION_EXPIRED` 失败返回：
    // 前端据此收起弹窗，而不是等用户点一下才「迟到地」知道过期。
    // 只在单条确认到期时发；run 级超时与取消由 `run.end` 表达，不在这里重复说一遍。
    state.emit?.({
      v: 1,
      runId,
      type: 'confirmation.expired',
      at: new Date().toISOString(),
      payload: { confirmationId, stepIndex: pending.stepIndex, tool: pending.tool },
    })

    this.#releasePending(state, confirmationId)
    await this.#resumeAfterConfirmation(state)
    pending.settle({ kind: 'expired' })
  }

  /**
   * run 被取消或超时时把还在等的确认全部结掉。
   *
   * 这是「悬空 Promise」的唯一出口：任务正卡在 gate 的 `await` 上，abort 不会替它落地；
   * 不结它，那次调用永远等下去，循环不结束、SSE 也不收尾，收口更等不到。
   * 两个中止入口（`cancel()` 与超时定时器）都主动调它——不留「收口时再兜一次」的分支，
   * 因为那条分支没有任何用例能咬住，只会变成下一个人以为存在的保证。
   */
  async #clearPending(state: RunState, decision: ConfirmationDecision, reason: 'cancelled' | 'expired'): Promise<void> {
    if (state.pending.size === 0) return

    const kind = reason === 'expired' ? 'expired' : 'cancel'
    for (const [id, pending] of [...state.pending]) {
      this.#releasePending(state, id)
      try {
        await this.#store.decideConfirmation(id, kind, new Date().toISOString())
      } catch (error) {
        this.#logger?.warn({ err: error, runId: state.id, confirmationId: id }, '确认记录随 run 收口时写入失败')
      }
      pending.settle(decision)
    }
  }

  #releasePending(state: RunState, confirmationId: string): void {
    const pending = state.pending.get(confirmationId)
    if (pending?.timer !== undefined) clearTimeout(pending.timer)
    state.pending.delete(confirmationId)

    // 最后一张卡结掉才恢复墙钟：等待是暂停，不是取消。`#resumeTimeout` 自己会挡住
    // 收口与中止路径（`#clearPending` 也会走到这里），所以这里不写条件分支。
    if (state.pending.size === 0) this.#resumeTimeout(state)
  }

  /**
   * 武装墙钟：从当前剩余预算起算。
   *
   * 预算只在两种情况下变化：启动时按 `timeoutMs` 设定、等待确认时暂停扣减。
   */
  #armTimeout(state: RunState): void {
    if (state.budgetMs === undefined || state.timer !== undefined) return

    state.deadline = Date.now() + state.budgetMs
    const timer = setTimeout(() => {
      state.timer = undefined
      state.deadline = undefined
      state.stopReason ??= 'timeout'
      state.controller.abort('timeout')
      // 与取消同理：任务正卡在确认的 `await` 上，abort 不会替它落地。
      // 这里必须主动结掉，否则收口永远等不到那个已经中止的任务。
      void this.#clearPending(state, { kind: 'expired' }, 'expired')
    }, state.budgetMs)
    // 定时器不该把进程留住：测试与 CLI 里一次两分钟的等待不该变成退出阻塞。
    timer.unref?.()
    state.timer = timer
  }

  /** 暂停墙钟：把剩余预算扣到 `budgetMs`，未武装（或已暂停）时什么也不做。 */
  #pauseTimeout(state: RunState): void {
    if (state.timer === undefined) return

    clearTimeout(state.timer)
    state.timer = undefined
    if (state.deadline !== undefined) state.budgetMs = Math.max(0, state.deadline - Date.now())
    state.deadline = undefined
  }

  /**
   * 恢复墙钟：按剩余预算重新起算。
   *
   * 收口与中止路径**不许**恢复——给已经结束的 run 重新武装定时器，只会在 `done` 之后再补一次
   * 超时 abort 与第二次终态。判据写在这里而不是靠调用方「记得别调」。
   */
  #resumeTimeout(state: RunState): void {
    if (state.done || state.controller.signal.aborted) return
    this.#armTimeout(state)
  }

  /** 等待结束后回到 Running；run 已经不在执行态时静默跳过（收口路径会处理终态）。 */
  async #resumeAfterConfirmation(state: RunState): Promise<void> {
    if (state.status !== 'AwaitingConfirmation' || state.done) return
    try {
      await this.#transition(state.id, 'Running')
    } catch (error) {
      this.#logger?.warn({ err: error, runId: state.id }, '确认结束后回到 Running 失败')
    }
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

  async #run(state: RunState, input: string, task: RunTask): Promise<void> {
    let failed = false

    // 序号只在这里分配：任务侧（`EventTranslator`）也有一份自己的计数，两处各发会撞，
    // 而 `run_events` 的主键是 `(run_id, seq)`——撞号会让 appendEvent 抛约束错，
    // 整条 run 被当成「事件落库失败」收成 Failed。调用方因此只交草稿，不带 seq。
    const emit = (draft: RunEventDraft): void => {
      const envelope: SseEnvelope = { ...draft, seq: state.events.length + 1 }
      state.events.push(envelope)
      state.eventWrites = state.eventWrites.then(async () => {
        try {
          await this.#store.appendEvent({
            runId: envelope.runId,
            seq: envelope.seq,
            type: envelope.type,
            at: envelope.at,
            payload: envelope.payload,
          })
        } catch (error) {
          state.writeError = error
        }
      })

      if (envelope.type === 'run.end') {
        const status = (envelope.payload as { status?: unknown } | undefined)?.status
        if (status === 'completed' || status === 'failed' || status === 'cancelled') state.runEndStatus ??= status
        if (status === 'failed') failed = true
      }

      for (const listener of [...state.listeners]) {
        try {
          listener(envelope)
        } catch {
          state.listeners.delete(listener)
        }
      }
    }

    state.emit = emit

    // 墙钟从预算起算；等待人工确认时会被 `#pauseTimeout` 扣到剩余值，恢复时接着用。
    this.#armTimeout(state)

    try {
      await this.#transition(state.id, 'Planning')
      await this.#transition(state.id, 'Running', { startedAt: new Date().toISOString() })
      await task(input, emit, state.controller.signal)
    } catch (error) {
      failed = true
      emit({
        v: 1,
        runId: state.id,
        type: 'error',
        at: new Date().toISOString(),
        payload: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error), retryable: false },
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
    if (end === 'cancelled' || (end === undefined && state.stopReason === 'cancelled')) {
      await this.#finish(state, 'Cancelled', { endedAt })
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
    if (await this.#store.finalize(state.id, status, patch)) state.status = status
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
      if (await this.#store.finalize(state.id, 'Failed', { endedAt: new Date().toISOString(), errorCode: 'INTERNAL' })) state.status = 'Failed'
    } catch (fallbackError) {
      // 兜底也失败时不再写内存视图：库里没有终态，内存里写个 Failed 只会骗过读它的人，
      // 真正的收敛交给重启后的 reconcile。
      this.#logger?.error({ err: fallbackError, runId: state.id, target: 'Failed' }, '兜底终态写入仍失败')
    }
  }
}
