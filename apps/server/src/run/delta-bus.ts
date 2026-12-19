import type { AgentSliceDeltaObserver, RedactionMaskOptions } from '@eosway/lodestar-runtime'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

import { composeRedaction, redactText } from '../store/runtime/helpers.js'

/** 瞬态帧订阅者；回调不得阻塞或回写持久通道。 */
export type DeltaSubscriber = (frame: TransientDeltaFrame) => void

/** N6 SSE 单帧字节上限（含 `event:`/`data:` 外壳与 JSON 转义后的实际 UTF-8 字节）。 */
export const MAX_SSE_DELTA_FRAME_BYTES = 64 * 1024
/** 每订阅者待发瞬态队列的字节上限（另加 raw.writableLength 也要计入）。 */
export const MAX_SSE_PENDING_BYTES = 256 * 1024
/** 每订阅者待发瞬态队列的帧数上限。 */
export const MAX_SSE_PENDING_FRAMES = 256
/** 服务端签发的执行尝试 id（模型 attempt_* / host_dispatch dispatch_*）。 */
export const EXECUTION_ATTEMPT_ID_PATTERN = /^(?:attempt|dispatch)_[A-Za-z0-9_-]{1,120}$/
const TOOL_CALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

/** 统一序列化任意瞬态帧：`event:` 名严格等于帧 type，data 为单行 JSON，无 id/retry。 */
export function serializeTransientEvent(frame: TransientDeltaFrame): string {
  return `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`
}

/** 单帧按实际 SSE 线上字节计量（含事件名、data 前缀、JSON 与空行）。 */
export function measureTransientEventBytes(frame: TransientDeltaFrame): number {
  return Buffer.byteLength(serializeTransientEvent(frame), 'utf8')
}

/** 兼容旧调用名：按帧自身 type 序列化（message.delta 帧行为不变）。 */
export function serializeMessageDeltaEvent(frame: TransientDeltaFrame): string {
  return serializeTransientEvent(frame)
}

/** 兼容旧调用名：按帧自身 type 计量。 */
export function measureMessageDeltaEventBytes(frame: TransientDeltaFrame): number {
  return measureTransientEventBytes(frame)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return false
  }
  return true
}

function isValidAttemptId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && EXECUTION_ATTEMPT_ID_PATTERN.test(value)
}

/** 服务端边界：只转发结构合法、无 seq/at/id/retry 等持久字段的四类瞬态帧。 */
export function isValidTransientFrame(value: unknown): value is TransientDeltaFrame {
  if (!isRecord(value) || value.v !== 2 || typeof value.type !== 'string' || !isNonEmptyString(value.runId)) return false
  switch (value.type) {
    case 'message.delta':
      return (
        hasOnlyKeys(value, ['v', 'type', 'runId', 'messageId', 'text', 'attemptId']) &&
        isNonEmptyString(value.messageId) &&
        typeof value.text === 'string' &&
        (value.attemptId === undefined || isValidAttemptId(value.attemptId))
      )
    case 'tool.call.generated':
      return (
        hasOnlyKeys(value, ['v', 'type', 'runId', 'attemptId', 'messageId', 'toolCallId', 'index', 'toolName', 'title']) &&
        isValidAttemptId(value.attemptId) &&
        isNonEmptyString(value.messageId) &&
        typeof value.toolCallId === 'string' &&
        TOOL_CALL_ID_PATTERN.test(value.toolCallId) &&
        typeof value.index === 'number' &&
        Number.isSafeInteger(value.index) &&
        value.index >= 0 &&
        isNonEmptyString(value.toolName) &&
        (value.title === undefined || typeof value.title === 'string')
      )
    case 'ui.highlight.issued':
      return (
        hasOnlyKeys(value, ['v', 'type', 'runId', 'attemptId', 'operationId', 'toolCallId', 'target']) &&
        isValidAttemptId(value.attemptId) &&
        isNonEmptyString(value.operationId) &&
        (value.toolCallId === undefined || isNonEmptyString(value.toolCallId)) &&
        isNonEmptyString(value.target)
      )
    case 'ui.toast.issued':
      return (
        hasOnlyKeys(value, ['v', 'type', 'runId', 'attemptId', 'operationId', 'toolCallId', 'text']) &&
        isValidAttemptId(value.attemptId) &&
        isNonEmptyString(value.operationId) &&
        (value.toolCallId === undefined || isNonEmptyString(value.toolCallId)) &&
        typeof value.text === 'string' &&
        value.text.length > 0
      )
    default:
      return false
  }
}

/** 订阅者提供的预留回执；实际提交（commit）在 Operation 结算成功后进行。 */
export interface DeltaChannelReservation {
  commit(frame: TransientDeltaFrame, bytes: number): void
  cancel(): void
}

/** N6 SSE 连接实现的每订阅者有界队列/背压通道。 */
export interface DeltaChannel {
  /** 同步入队；返回 false 表示队列已满/连接已坏，总线会移除该订阅并触发 overflow。 */
  deliver(frame: TransientDeltaFrame, bytes: number): boolean
  /** 先确认容量并预留；无容量返回 undefined。 */
  reserve?(bytes: number): DeltaChannelReservation | undefined
  /** 清理尚未发出的指定 attempt 瞬态帧。 */
  clearAttempt?(attemptId: string): void
  /** 溢出时由总线异步安排关闭该连接（不得在发布栈内重入）。 */
  overflow?(): void
}

interface Subscription {
  readonly channel: DeltaChannel
}

/** 一次已成功预留的 UI 瞬态命令；commit 时投递，cancel 时释放容量。 */
export interface DeltaTransientReservation {
  commit(): void
  cancel(): void
}

interface WakeWaiter {
  readonly resolve: () => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly cleanup: () => void
}

/**
 * 通用瞬态帧总线（B-6）：按 actorId → runId → 订阅者嵌套 Map 精确扇出，不广播、不落库。
 *
 * 同时持有按 (actorId,runId) 分区的持久事件提交版本/wake 等待者：store 在最外层事务
 * COMMIT 成功后调用 notifyEventsCommitted；N6 读完 outbox 后据此即时醒来（无携带事件）。
 */
export class DeltaBus {
  readonly #subscriptions = new Map<string, Map<string, Set<Subscription>>>()
  readonly #closed = new Map<string, Set<string>>()
  readonly #maxClosed = 1024
  readonly #closedOrder: Array<{ readonly actorId: string; readonly runId: string }> = []
  readonly #attempts = new Map<string, Map<string, Set<string>>>()
  readonly #eventVersions = new Map<string, Map<string, number>>()
  readonly #eventWaiters = new Map<string, Map<string, Set<WakeWaiter>>>()

  #closedSet(actorId: string): Set<string> | undefined {
    return this.#closed.get(actorId)
  }

  #isClosed(actorId: string, runId: string): boolean {
    return this.#closedSet(actorId)?.has(runId) === true
  }

  #markClosed(actorId: string, runId: string): void {
    let set = this.#closed.get(actorId)
    if (set === undefined) {
      set = new Set()
      this.#closed.set(actorId, set)
    }
    if (set.has(runId)) return
    set.add(runId)
    this.#closedOrder.push({ actorId, runId })
    if (this.#closedOrder.length > this.#maxClosed) {
      const oldest = this.#closedOrder.shift()
      if (oldest !== undefined) {
        const actorClosed = this.#closed.get(oldest.actorId)
        actorClosed?.delete(oldest.runId)
        if (actorClosed !== undefined && actorClosed.size === 0) this.#closed.delete(oldest.actorId)
      }
    }
  }

  #subscriptionSet(actorId: string, runId: string): Set<Subscription> | undefined {
    return this.#subscriptions.get(actorId)?.get(runId)
  }

  #removeSubscription(actorId: string, runId: string, subscription: Subscription): void {
    const byRun = this.#subscriptions.get(actorId)
    const set = byRun?.get(runId)
    if (set === undefined) return
    set.delete(subscription)
    if (set.size === 0) {
      byRun?.delete(runId)
      if (byRun !== undefined && byRun.size === 0) this.#subscriptions.delete(actorId)
    }
  }

  subscribe(actorId: string, runId: string, callback: DeltaSubscriber): () => void {
    return this.subscribeChannel(actorId, runId, this.#legacyChannel(callback))
  }

  subscribeChannel(actorId: string, runId: string, channel: DeltaChannel): () => void {
    if (this.#isClosed(actorId, runId)) return () => undefined
    let byRun = this.#subscriptions.get(actorId)
    if (byRun === undefined) {
      byRun = new Map()
      this.#subscriptions.set(actorId, byRun)
    }
    let set = byRun.get(runId)
    if (set === undefined) {
      set = new Set()
      byRun.set(runId, set)
    }
    const subscription: Subscription = { channel }
    set.add(subscription)
    return () => {
      this.#removeSubscription(actorId, runId, subscription)
    }
  }

  #legacyChannel(callback: DeltaSubscriber): DeltaChannel {
    return {
      deliver: (frame) => {
        try {
          callback(frame)
        } catch {
          // 单订阅者异常不影响其它订阅者。
        }
        return true
      },
      reserve: () => {
        let active = true
        return {
          commit: (frame) => {
            if (!active) return
            active = false
            try {
              callback(frame)
            } catch {
              // ignore
            }
          },
          cancel: () => {
            active = false
          },
        }
      },
    }
  }

  /** 发布已校验的瞬态帧到同 actor/run 的全部订阅者；有界队列拒绝时立即移除并异步关闭该订阅。 */
  publish(actorId: string, runId: string, frame: TransientDeltaFrame): void {
    if (this.#isClosed(actorId, runId)) return
    if (!isValidTransientFrame(frame) || frame.runId !== runId) return
    if (frame.attemptId !== undefined && !this.isAttemptActive(actorId, runId, frame.attemptId)) return
    const set = this.#subscriptionSet(actorId, runId)
    if (set === undefined) return
    const bytes = measureTransientEventBytes(frame)
    for (const subscription of [...set]) {
      let accepted: boolean
      try {
        accepted = subscription.channel.deliver(frame, bytes)
      } catch {
        accepted = false
      }
      if (!accepted) {
        this.#removeSubscription(actorId, runId, subscription)
        try {
          subscription.channel.overflow?.()
        } catch {
          // 溢出处理失败只影响该连接。
        }
      }
    }
  }

  /**
   * 为 highlight/toast 这类必须确认在线消费者的瞬态命令预留容量。
   * 只向 Queue 可接收的订阅者预留；无任何可接收订阅者返回 undefined。
   */
  reserveTransient(actorId: string, runId: string, frame: TransientDeltaFrame): DeltaTransientReservation | undefined {
    if (this.#isClosed(actorId, runId)) return undefined
    if (!isValidTransientFrame(frame) || frame.runId !== runId) return undefined
    if (frame.attemptId !== undefined && !this.isAttemptActive(actorId, runId, frame.attemptId)) return undefined
    const set = this.#subscriptionSet(actorId, runId)
    if (set === undefined) return undefined
    const bytes = measureTransientEventBytes(frame)
    if (bytes > MAX_SSE_DELTA_FRAME_BYTES) return undefined
    const reservations: DeltaChannelReservation[] = []
    for (const subscription of [...set]) {
      const reserve = subscription.channel.reserve
      if (typeof reserve !== 'function') continue
      let token: DeltaChannelReservation | undefined
      try {
        token = reserve.call(subscription.channel, bytes)
      } catch {
        token = undefined
      }
      if (token !== undefined) reservations.push(token)
    }
    if (reservations.length === 0) return undefined
    let finished = false
    return {
      commit: () => {
        if (finished) return
        finished = true
        for (const token of reservations) {
          try {
            token.commit(frame, bytes)
          } catch {
            // 订阅已断开等竞争不影响已发出的命令语义。
          }
        }
      },
      cancel: () => {
        if (finished) return
        finished = true
        for (const token of reservations) {
          try {
            token.cancel()
          } catch {
            // ignore
          }
        }
      },
    }
  }

  /** 开始一个真实执行尝试（模型 attempt_* 或 host_dispatch dispatch_*）。 */
  beginAttempt(actorId: string, runId: string, attemptId: string): boolean {
    if (!isValidAttemptId(attemptId) || this.#isClosed(actorId, runId)) return false
    let byRun = this.#attempts.get(actorId)
    if (byRun === undefined) {
      byRun = new Map()
      this.#attempts.set(actorId, byRun)
    }
    let set = byRun.get(runId)
    if (set === undefined) {
      set = new Set()
      byRun.set(runId, set)
    }
    set.add(attemptId)
    return true
  }

  isAttemptActive(actorId: string, runId: string, attemptId: string): boolean {
    return this.#attempts.get(actorId)?.get(runId)?.has(attemptId) === true
  }

  /** 结束一个执行尝试：此后迟到帧被拒绝，各订阅者清理该 attempt 尚未发出的瞬态帧。 */
  clearAttempt(actorId: string, runId: string, attemptId: string): void {
    const byRun = this.#attempts.get(actorId)
    const set = byRun?.get(runId)
    set?.delete(attemptId)
    if (set !== undefined && set.size === 0) {
      byRun?.delete(runId)
      if (byRun !== undefined && byRun.size === 0) this.#attempts.delete(actorId)
    }
    const subscriptions = this.#subscriptionSet(actorId, runId)
    if (subscriptions === undefined) return
    for (const subscription of [...subscriptions]) {
      try {
        subscription.channel.clearAttempt?.(attemptId)
      } catch {
        // ignore
      }
    }
  }

  /** 终态/模型结束后关闭该 run 的瞬态通道与尝试；唤醒等待者使其读取最终持久事件并退出。 */
  closeRun(actorId: string, runId: string): void {
    const set = this.#subscriptions.get(actorId)?.get(runId)
    if (set !== undefined) {
      this.#subscriptions.get(actorId)?.delete(runId)
      const byRun = this.#subscriptions.get(actorId)
      if (byRun !== undefined && byRun.size === 0) this.#subscriptions.delete(actorId)
    }
    this.#attempts.get(actorId)?.delete(runId)
    this.#markClosed(actorId, runId)
    this.#resolveWaiters(actorId, runId)
  }

  /** 持久事件 COMMIT 成功后：只推进版本并唤醒等待者，不携带事件内容。 */
  notifyEventsCommitted(actorId: string, runId: string, _lastSeq: number): void {
    if (this.#isClosed(actorId, runId)) {
      this.#resolveWaiters(actorId, runId)
      return
    }
    let byRun = this.#eventVersions.get(actorId)
    if (byRun === undefined) {
      byRun = new Map()
      this.#eventVersions.set(actorId, byRun)
    }
    byRun.set(runId, (byRun.get(runId) ?? 0) + 1)
    this.#resolveWaiters(actorId, runId)
  }

  eventVersion(actorId: string, runId: string): number {
    return this.#eventVersions.get(actorId)?.get(runId) ?? 0
  }

  #resolveWaiters(actorId: string, runId: string): void {
    const byRun = this.#eventWaiters.get(actorId)
    const waiters = byRun?.get(runId)
    if (waiters === undefined) return
    byRun?.delete(runId)
    if (byRun !== undefined && byRun.size === 0) this.#eventWaiters.delete(actorId)
    for (const waiter of [...waiters]) waiter.cleanup()
  }

  /**
   * 等待该 (actorId, runId) 的持久事件版本变化或超时。调用前取得的 version 若已过期立即返回
   * （signal-before-wait 不丢）；可被 AbortSignal 取消（连接关闭时清理 waiter/timer）。
   */
  waitForEvents(actorId: string, runId: string, version: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true || this.eventVersion(actorId, runId) !== version) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      let settled = false
      const timer = setTimeout(() => finish(), Math.max(1, timeoutMs))
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (waiter !== undefined) this.#removeWakeWaiter(actorId, runId, waiter)
        resolve()
      }
      const onAbort = (): void => finish()
      signal?.addEventListener('abort', onAbort, { once: true })
      // 已关闭的 run 不会再收到事件通知：仅保留有界超时/终止信号唤醒，
      // 避免 N6 在 run 仍非终态但瞬态通道已关闭时同步自旋饿死定时器。
      let waiter: WakeWaiter | undefined
      if (!this.#isClosed(actorId, runId)) {
        waiter = {
          resolve: () => finish(),
          timer,
          cleanup: () => finish(),
        }
        waitersAdd(this.#eventWaiters, actorId, runId, waiter)
      }
      timer.unref?.()
    })
  }

  #removeWakeWaiter(actorId: string, runId: string, waiter: WakeWaiter): void {
    const byRun = this.#eventWaiters.get(actorId)
    const waiters = byRun?.get(runId)
    waiters?.delete(waiter)
    if (waiters !== undefined && waiters.size === 0) {
      byRun?.delete(runId)
      if (byRun !== undefined && byRun.size === 0) this.#eventWaiters.delete(actorId)
    }
  }
}

function waitersAdd(target: Map<string, Map<string, Set<WakeWaiter>>>, actorId: string, runId: string, waiter: WakeWaiter): void {
  let byRun = target.get(actorId)
  if (byRun === undefined) {
    byRun = new Map()
    target.set(actorId, byRun)
  }
  let set = byRun.get(runId)
  if (set === undefined) {
    set = new Set()
    byRun.set(runId, set)
  }
  set.add(waiter)
}

interface MessageDeltaState {
  readonly messageId: string
  raw: string
  emitted: string
  lastFrame: TransientDeltaFrame
}

export interface RedactingDeltaObserver {
  readonly observer: AgentSliceDeltaObserver
  flush(): void
  /** 当前/指定 toolCallId 对应的真实模型执行尝试 id；无则 undefined。 */
  resolveAttemptId(toolCallId?: string): string | undefined
  currentAttemptId(): string | undefined
}

export interface RedactingDeltaObserverOptions {
  /** 本次 model 可见 loadout 的工具名 → 已规范化权威标题（可为 undefined）；未登记工具帧会被丢弃。 */
  readonly knownTools?: ReadonlyMap<string, string | undefined>
}

export type DeltaRedactionSource = RedactionMaskOptions | (() => RedactionMaskOptions)

/**
 * B-6/H-02-r2：按 messageId 缓冲整条消息的原始 text_delta，只在安全点 flush 全量脱敏输出；
 * tool.call.generated 立即校验并转发（仅 allowlist 工具名 + 权威 title），并登记模型 attempt。
 */
export function createRedactingDeltaObserver(
  bus: DeltaBus,
  actorId: string,
  runId: string,
  redactionSource?: DeltaRedactionSource,
  options: RedactingDeltaObserverOptions = {}
): RedactingDeltaObserver {
  const resolveRedaction = (): RedactionMaskOptions => {
    try {
      if (typeof redactionSource === 'function') return redactionSource()
      return redactionSource ?? composeRedaction()
    } catch {
      return composeRedaction()
    }
  }
  const states = new Map<string, MessageDeltaState>()
  let activeMessageId: string | undefined
  const toolAttempts = new Map<string, string>()
  let lastAttemptId: string | undefined

  const buildFrame = (state: MessageDeltaState, text: string): TransientDeltaFrame => ({
    v: 2,
    type: 'message.delta',
    runId,
    messageId: state.messageId,
    text,
    ...(state.lastFrame.attemptId === undefined ? {} : { attemptId: state.lastFrame.attemptId }),
  })

  const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff
  const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff
  const alignDown = (text: string, index: number): number => {
    if (index > 0 && index < text.length && isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1))) {
      return index - 1
    }
    return index
  }

  const splitRedactedText = (state: MessageDeltaState, text: string): string[] => {
    const parts: string[] = []
    let start = 0
    const fits = (end: number): boolean => measureMessageDeltaEventBytes(buildFrame(state, text.slice(start, end))) <= MAX_SSE_DELTA_FRAME_BYTES
    while (start < text.length) {
      if (fits(text.length)) {
        parts.push(text.slice(start))
        break
      }
      let low = start + 1
      let high = text.length
      let best = start
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        const end = alignDown(text, mid)
        if (end <= start) {
          low = mid + 1
          continue
        }
        if (fits(end)) {
          best = end
          low = mid + 1
        } else {
          high = mid - 1
        }
      }
      if (best <= start) {
        const codePoint = text.codePointAt(start)
        best = start + (codePoint !== undefined && codePoint > 0xffff ? 2 : 1)
      }
      parts.push(text.slice(start, best))
      start = best
    }
    return parts
  }

  const emitStable = (state: MessageDeltaState, final: boolean): void => {
    if (!final) return
    const redaction = resolveRedaction()
    const redacted = redactText(state.raw, redaction)
    let base = state.emitted
    if (!redacted.startsWith(base)) base = ''
    const stable = redacted
    if (stable.length <= base.length) return
    const text = stable.slice(base.length)
    state.emitted = stable
    for (const part of splitRedactedText(state, text)) {
      bus.publish(actorId, runId, buildFrame(state, part))
    }
  }

  const flushMessage = (messageId: string): void => {
    const state = states.get(messageId)
    if (state === undefined) return
    emitStable(state, true)
    states.delete(messageId)
    if (activeMessageId === messageId) activeMessageId = undefined
  }

  const flush = (): void => {
    for (const messageId of [...states.keys()]) flushMessage(messageId)
  }

  const observer: AgentSliceDeltaObserver = {
    onDelta(frame: TransientDeltaFrame): void {
      if (!isValidTransientFrame(frame) || frame.runId !== runId) return
      if (frame.type === 'tool.call.generated') {
        const knownTools = options.knownTools
        if (knownTools === undefined || !knownTools.has(frame.toolName)) return
        if (frame.title !== knownTools.get(frame.toolName)) return
        if (!bus.beginAttempt(actorId, runId, frame.attemptId)) return
        lastAttemptId = frame.attemptId
        toolAttempts.set(frame.toolCallId, frame.attemptId)
        bus.publish(actorId, runId, frame)
        return
      }
      if (frame.type !== 'message.delta') return
      if (frame.text.length === 0) return
      if (frame.attemptId !== undefined) {
        if (!bus.beginAttempt(actorId, runId, frame.attemptId)) return
        lastAttemptId = frame.attemptId
      }
      if (activeMessageId !== undefined && activeMessageId !== frame.messageId) flushMessage(activeMessageId)
      activeMessageId = frame.messageId
      let state = states.get(frame.messageId)
      if (state === undefined) {
        state = { messageId: frame.messageId, raw: '', emitted: '', lastFrame: frame }
        states.set(frame.messageId, state)
      }
      state.lastFrame = frame
      state.raw += frame.text
      emitStable(state, false)
    },
  }

  return {
    observer,
    flush,
    resolveAttemptId(toolCallId?: string): string | undefined {
      if (toolCallId !== undefined) {
        const found = toolAttempts.get(toolCallId)
        if (found !== undefined) return found
      }
      return lastAttemptId
    },
    currentAttemptId(): string | undefined {
      return lastAttemptId
    },
  }
}
