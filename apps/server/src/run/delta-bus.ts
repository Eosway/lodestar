import type { AgentSliceDeltaObserver, RedactionMaskOptions } from '@eosway/lodestar-runtime'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

import { composeRedaction, redactText } from '../store/runtime/helpers.js'

/** 瞬态助手文本帧的订阅者；回调不得阻塞或回写持久通道。 */
export type DeltaSubscriber = (frame: TransientDeltaFrame) => void

interface Subscription {
  readonly actorId: string
  readonly callback: DeltaSubscriber
}

/**
 * D3/B-6：进程内 message.delta 扇出总线。
 *
 * 订阅与发布都按 (actorId, runId) 精确匹配；总线不落库、不参与 seq，
 * 仅承载已由协调器脱敏后的瞬态帧。
 */
export class DeltaBus {
  readonly #subscriptions = new Map<string, Set<Subscription>>()
  readonly #closed = new Set<string>()
  readonly #maxClosed = 1024

  subscribe(actorId: string, runId: string, callback: DeltaSubscriber): () => void {
    const key = `${actorId}:${runId}`
    if (this.#closed.has(key)) return () => undefined
    let set = this.#subscriptions.get(key)
    if (set === undefined) {
      set = new Set()
      this.#subscriptions.set(key, set)
    }
    const subscription: Subscription = { actorId, callback }
    set.add(subscription)
    return () => {
      const current = this.#subscriptions.get(key)
      if (current === undefined) return
      current.delete(subscription)
      if (current.size === 0) this.#subscriptions.delete(key)
    }
  }

  publish(actorId: string, runId: string, frame: TransientDeltaFrame): void {
    const key = `${actorId}:${runId}`
    if (this.#closed.has(key)) return
    const set = this.#subscriptions.get(key)
    if (set === undefined) return
    for (const subscription of [...set]) {
      try {
        subscription.callback(frame)
      } catch {
        // 单个慢/坏订阅者不能影响其它订阅者与持久通道。
      }
    }
  }

  /** 终态或模型结束后关闭该 run 的瞬态通道；不保存任何帧。 */
  closeRun(actorId: string, runId: string): void {
    const key = `${actorId}:${runId}`
    this.#subscriptions.delete(key)
    this.#closed.add(key)
    if (this.#closed.size > this.#maxClosed) {
      const oldest = this.#closed.values().next().value
      if (oldest !== undefined) this.#closed.delete(oldest)
    }
  }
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
}

/**
 * B-6/H-02-r2：按 messageId 缓冲整条消息的原始 text_delta，直到协调器在安全点调用 flush 时
 * 一次性用 redactText 全量脱敏输出。不得在 redaction 集合仍可能变化时提前释放任何前缀
 * （同消息稍后创建含 secret:true 字段的 Operation 会补登记 secretValues）。
 */
export type DeltaRedactionSource = RedactionMaskOptions | (() => RedactionMaskOptions)

export function createRedactingDeltaObserver(bus: DeltaBus, actorId: string, runId: string, redactionSource?: DeltaRedactionSource): RedactingDeltaObserver {
  // M-01：瞬态 delta 与持久 assistant 共用 run 级 redaction（含运行期 secretFieldPaths 的字面值）；
  // 每次发布重新解析，覆盖同一 driver 调用内新建立 Operation/补参后才出现的 secret。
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

  const emitStable = (state: MessageDeltaState, final: boolean): void => {
    // H-02-r2：本轮后续可能在 tool boundary 登记新的 secret，非 final 一律不释放任何字符。
    if (!final) return
    const redaction = resolveRedaction()
    const redacted = redactText(state.raw, redaction)
    let base = state.emitted
    if (!redacted.startsWith(base)) {
      // 防御性 fail-closed：若调用方在外部改写过 emitted，不能因前缀不匹配而静默丢弃最终脱敏文本。
      base = ''
    }
    const stable = redacted
    if (stable.length <= base.length) return
    const text = stable.slice(base.length)
    state.emitted = stable
    const frame: TransientDeltaFrame = {
      v: 2,
      type: 'message.delta',
      runId,
      messageId: state.messageId,
      text,
      ...(state.lastFrame.attemptId === undefined ? {} : { attemptId: state.lastFrame.attemptId }),
    }
    bus.publish(actorId, runId, frame)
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
      if (frame.runId !== runId || typeof frame.text !== 'string' || frame.text.length === 0) return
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

  return { observer, flush }
}
