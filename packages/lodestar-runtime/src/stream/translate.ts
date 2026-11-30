import type { AgentEvent } from '@earendil-works/pi-agent-core'
import { SSE_PROTOCOL_VERSION, type SseEnvelope, type SseEventType } from '@eosway/lodestar-spec'

import { hashInput } from '../audit.js'
import type { ToolRegistry } from '../registry.js'

export interface TranslateOptions {
  readonly runId: string
  readonly taskId?: string
  /** 用于把工具名映射成 kind；缺省时 tool.start 不带 kind */
  readonly registry?: ToolRegistry
  readonly now?: () => Date
}

interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

function isTextBlock(value: unknown): value is TextBlock {
  return typeof value === 'object' && value !== null && (value as { type?: string }).type === 'text' && typeof (value as { text?: unknown }).text === 'string'
}

/** 只取 assistant 消息里的文本块；用户消息与工具结果返回 undefined。 */
function assistantText(message: { role?: string; content?: unknown }): string | undefined {
  if (message.role !== 'assistant') return undefined
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return undefined

  const parts = message.content.filter(isTextBlock).map((block) => block.text)
  return parts.length > 0 ? parts.join('') : undefined
}

/**
 * 把 pi 的 AgentEvent 翻译成产品事件。
 *
 * 只做映射，不做 IO；`run.start` / `run.end` 由调用方在 run 边界上主动发出。
 */
export class EventTranslator {
  readonly #runId: string
  readonly #taskId: string | undefined
  readonly #registry: ToolRegistry | undefined
  readonly #now: () => Date
  #seq = 0

  constructor(options: TranslateOptions) {
    this.#runId = options.runId
    this.#taskId = options.taskId
    this.#registry = options.registry
    this.#now = options.now ?? (() => new Date())
  }

  /** 主动发一条事件，用于 run 生命周期。 */
  emit(type: SseEventType, payload: unknown): SseEnvelope {
    this.#seq += 1
    const envelope: SseEnvelope = {
      v: SSE_PROTOCOL_VERSION,
      seq: this.#seq,
      runId: this.#runId,
      type,
      at: this.#now().toISOString(),
      payload,
    }
    return this.#taskId ? { ...envelope, taskId: this.#taskId } : envelope
  }

  /** 翻译一条 pi 事件；可能产出 0 条或多条产品事件。 */
  translate(event: AgentEvent): SseEnvelope[] {
    switch (event.type) {
      case 'message_update': {
        const inner = event.assistantMessageEvent
        if (inner.type !== 'text_delta') return []
        return [this.emit('message.delta', { text: inner.delta })]
      }

      case 'message_end': {
        const text = assistantText(event.message as { role?: string; content?: unknown })
        return text ? [this.emit('message.end', { text })] : []
      }

      case 'tool_execution_start': {
        const kind = this.#registry?.get(event.toolName)?.manifest.kind
        const args = event.args as Record<string, unknown>
        return [
          this.emit('tool.start', {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ...(kind ? { kind } : {}),
            argsSummary: { hash: hashInput(args), keys: Object.keys(args).slice(0, 8) },
          }),
        ]
      }

      case 'tool_execution_end':
        return [
          this.emit('tool.end', {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ok: !event.isError,
            elapsedMs: event.durationMs,
          }),
        ]

      default:
        return []
    }
  }
}
