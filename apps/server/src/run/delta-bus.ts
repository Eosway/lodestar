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

/** 脱敏稳定前缀的固定尾部 holdback：覆盖手机号/身份证/未完成敏感键前缀。 */
const STABLE_TAIL_HOLD_BACK = 16
const SENSITIVE_MARKER = /(?:Bearer|password|passwd|passcode|secret|token|api[_-]?key|authorization|cookie|密码|口令|密钥|秘钥|私钥|凭据|凭证|令牌)/gi

function stableRedactedPrefix(redacted: string, redaction: RedactionMaskOptions): string {
  let longestSecret = 0
  for (const value of redaction.secretValues ?? []) {
    if (typeof value === 'string' && value.length > longestSecret) longestSecret = value.length
  }
  // H-02：裸回显的 secretValues 完整匹配前不能把任何前缀移出 holdback；长度按 redactText 使用的 UTF-16 计量。
  const holdBack = Math.max(STABLE_TAIL_HOLD_BACK, longestSecret - 1)
  let cut = Math.max(0, redacted.length - holdBack)
  SENSITIVE_MARKER.lastIndex = 0
  let match = SENSITIVE_MARKER.exec(redacted)
  while (match !== null) {
    if (match.index < cut) cut = match.index
    match = SENSITIVE_MARKER.exec(redacted)
  }
  return redacted.slice(0, cut)
}

function hasActiveSecretValues(redaction: RedactionMaskOptions): boolean {
  for (const value of redaction.secretValues ?? []) {
    if (typeof value === 'string' && value.length > 0) return true
  }
  return false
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
 * B-6：把 driver 的原始 text_delta 照持久 assistant 文本同一 redactText 边界脱敏，
 * 只发稳定前缀；尾部可能形成敏感模式的字符留在 holdback，消息结束时 flush 补齐。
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
    const redaction = resolveRedaction()
    // H-02-r1：短 secret 的替换会扩张 redacted 文本，任何按 redacted 长度做的 holdback 都可能右移越过 raw 安全边界。
    // 判定存在非空 secretValues 时，该消息只累积 raw，非 final 不释放任何字符，flush 时一次输出完整 redacted。
    if (!final && hasActiveSecretValues(redaction)) return
    const redacted = redactText(state.raw, redaction)
    let base = state.emitted
    if (!redacted.startsWith(base)) {
      if (!final) return
      // 同一条消息中途新引入 secretValues 时已发前缀不可撤回：不继续输出未脱敏内容，也不静默丢弃最终文本；
      // 保守补发完整 redacted（可能与此前已发的普通前缀重复，但不能让 flush 无输出）。
      base = ''
    }
    const stable = final ? redacted : stableRedactedPrefix(redacted, redaction)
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
