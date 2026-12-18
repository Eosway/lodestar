import type { AgentSliceDeltaObserver, RedactionMaskOptions } from '@eosway/lodestar-runtime'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

import { composeRedaction, redactText } from '../store/runtime/helpers.js'

/** 瞬态助手文本帧的订阅者；回调不得阻塞或回写持久通道。 */
export type DeltaSubscriber = (frame: TransientDeltaFrame) => void

/** N6 SSE 单帧字节上限（含 `event:`/`data:` 外壳与 JSON 转义后的实际 UTF-8 字节）。 */
export const MAX_SSE_DELTA_FRAME_BYTES = 64 * 1024

/** 统一序列化 `message.delta` SSE 帧；脱敏与大小判定共用同一表示。 */
export function serializeMessageDeltaEvent(frame: TransientDeltaFrame): string {
  return `event: message.delta\ndata: ${JSON.stringify(frame)}\n\n`
}

/** 单帧按实际 SSE 线上字节计量（含事件名、data 前缀、JSON 与空行）。 */
export function measureMessageDeltaEventBytes(frame: TransientDeltaFrame): number {
  return Buffer.byteLength(serializeMessageDeltaEvent(frame), 'utf8')
}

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
        // 单个码点连同帧外壳必然远小于 64KiB；若元数据异常超大导致无法容下，按完整码点发一帧而不拆坏 UTF-16。
        const codePoint = text.codePointAt(start)
        best = start + (codePoint !== undefined && codePoint > 0xffff ? 2 : 1)
      }
      parts.push(text.slice(start, best))
      start = best
    }
    return parts
  }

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
    // B-69：只在完整脱敏后的 final 文本上按实际 SSE 帧字节保守分块；不恢复任何脱敏前增量。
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
