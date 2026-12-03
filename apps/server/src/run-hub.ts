import { isTerminal, type ErrorCode, type SseEnvelope, type TaskStatus } from '@eosway/lodestar-spec'

import { assertRunTransition } from './run-state.js'
import { StoreBusyError, type RunEventRecord, type RunStore } from './store/index.js'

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

interface RunState {
  readonly id: string
  readonly owner: RunOwner
  readonly events: SseEnvelope[]
  readonly listeners: Set<(event: SseEnvelope) => void>
  readonly endListeners: Set<() => void>
  readonly controller: AbortController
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

  constructor(options: RunHubOptions) {
    this.#store = options.store
    this.#logger = options.logger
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
      eventWrites: Promise.resolve(),
      finished: Promise.resolve(),
      done: false,
    }
    this.#runs.set(runId, state)

    state.finished = this.#run(state, input, task, options)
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
   */
  async reconcile(): Promise<void> {
    for (let round = 0; round < RECONCILE_MAX_ROUNDS; round += 1) {
      const runs = await this.#store.list({ limit: RECONCILE_PAGE_SIZE, includeArchived: true, nonTerminal: true })
      if (runs.length === 0) return

      for (const run of runs) {
        await this.#store.finalize(run.id, 'Failed', { endedAt: new Date().toISOString(), errorCode: 'INTERNAL' })
      }
    }

    // 轮数用尽后再看一次「实际还剩谁」：每轮取批次都在 finalize 之前，直接拿最后一批当
    // 余量会把刚收口的 run 也报进去（全部收口了照样告警，采样全指向已收口 run）。
    // 这里必须重新查库，告警才能指向真正需要人工介入的那几条。
    const left = await this.#store.list({ limit: RECONCILE_PAGE_SIZE, includeArchived: true, nonTerminal: true })
    if (left.length === 0) return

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
  }

  /** 等待活跃 run 结束；超时后交由调用方决定是否强制退出。 */
  async shutdown(timeoutMs = 5000): Promise<void> {
    const active = [...this.#runs.values()].map((state) => state.finished)
    if (active.length === 0) return
    await Promise.race([Promise.allSettled(active).then(() => undefined), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))])
  }

  async #transition(runId: string, to: TaskStatus, patch: Parameters<RunStore['updateStatus']>[2] = {}): Promise<void> {
    const run = await this.#store.get(runId)
    if (!run) throw new Error(`run 不存在：${runId}`)
    assertRunTransition(run.status, to)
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
    return 'accepted'
  }

  async #run(state: RunState, input: string, task: RunTask, options: RunStartOptions): Promise<void> {
    let failed = false

    const emit = (envelope: SseEnvelope): void => {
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

    const timeoutMs = options.timeoutMs ?? 0
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            state.stopReason ??= 'timeout'
            state.controller.abort('timeout')
          }, timeoutMs)
        : undefined

    try {
      await this.#transition(state.id, 'Planning')
      await this.#transition(state.id, 'Running', { startedAt: new Date().toISOString() })
      await task(input, emit, state.controller.signal)
    } catch (error) {
      failed = true
      emit({
        v: 1,
        seq: state.events.length + 1,
        runId: state.id,
        type: 'error',
        at: new Date().toISOString(),
        payload: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error), retryable: false },
      })
      emit({ v: 1, seq: state.events.length + 1, runId: state.id, type: 'run.end', at: new Date().toISOString(), payload: { status: 'failed' } })
    } finally {
      if (timer !== undefined) clearTimeout(timer)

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
   * 兜底也可能失败（锁还在），此时库里仍停在非终态，由重启后的 reconcile 收敛。
   */
  async #recoverTerminalWrite(state: RunState, error: unknown): Promise<void> {
    const target = state.terminalTarget ?? 'Failed'
    const busy = error instanceof StoreBusyError
    this.#logger?.error({ err: error, runId: state.id, target, errorType: busy ? 'STORE_BUSY' : 'OTHER' }, '终态写入失败，以 Failed/INTERNAL 兜底')

    try {
      if (await this.#store.finalize(state.id, 'Failed', { endedAt: new Date().toISOString(), errorCode: 'INTERNAL' })) state.status = 'Failed'
    } catch (fallbackError) {
      // 兜底也失败时不再写内存视图：库里没有终态，内存里写个 Failed 只会骗过读它的人，
      // 真正的收敛交给重启后的 reconcile。
      this.#logger?.error({ err: fallbackError, runId: state.id, target: 'Failed' }, '兜底终态写入仍失败')
    }
  }
}
