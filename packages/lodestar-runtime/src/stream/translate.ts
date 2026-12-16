import type { AgentEvent } from '@earendil-works/pi-agent-core'
import {
  ERROR_CODES,
  SSE_PROTOCOL_VERSION,
  type ErrorCode,
  type SseEnvelope,
  type SseEventType,
  type SsePayloadMap,
  type ToolChartPayload,
} from '@eosway/lodestar-spec'

import { hashInput } from '../audit.js'
import type { ToolRegistry } from '../registry.js'
import { readAgentToolDetails } from '../tool-details.js'

export interface TranslateOptions {
  readonly runId: string
  readonly taskId?: string
  /** 用于把工具名映射成 kind；缺省时 tool.start 不带 kind */
  readonly registry?: ToolRegistry
  readonly now?: () => Date
}

const KNOWN_CODES: ReadonlySet<string> = new Set(ERROR_CODES)

/** `tool.end.reason` 只用于在事件流里定位问题，不需要还原成完整审计文本。 */
const MAX_REASON_LENGTH = 200

interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

function isTextBlock(value: unknown): value is TextBlock {
  return typeof value === 'object' && value !== null && (value as { type?: string }).type === 'text' && typeof (value as { text?: unknown }).text === 'string'
}

function firstText(result: unknown): string | undefined {
  const content = (result as { content?: unknown } | null | undefined)?.content
  if (!Array.isArray(content)) return undefined
  return content.filter(isTextBlock)[0]?.text
}

/**
 * 从工具结果里取出确认等待时长。
 *
 * 适配器把 `runTool` 的结果放进工具结果的 `details`（`{ auditId, elapsedMs, waitMs, truncated }`），
 * pi 原样带回 `tool_execution_end.result`。取不到、不是有限数、是负数都按 0 处理——事件里
 * 宁可少一个数字，也不要出现 `waitMs: undefined` 或 `NaN` 这种读方还得再判一次的东西。
 */
function waitMsOf(result: unknown): number {
  const value = readAgentToolDetails(result)?.waitMs
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * 从工具结果里取「出站 + 核验」的耗时。
 *
 * pi 的 `event.durationMs` 是整次工具调用的墙钟，**含确认等待**：一次等了两分钟点确认的
 * `device.add`，事件里会写成 120000ms，而实际出站只花了 200ms。适配器把闸门之后的
 * `runTool` 计时放进 `details.elapsedMs`（`loop/tool-adapter.ts`），有它就用它。
 *
 * 没有 `details.elapsedMs` 时退回 `durationMs`：那是老事件（没有该字段的适配器版本）
 * 与「适配器没跑 `runTool`」两种情形，此时 `durationMs` 至少不会比真实值小。
 * pi 的事件类型把 `durationMs` 标成可选：取不到就写 0（事件里不出现 `NaN`/`undefined`，
 * 读方不必再判一次）。
 */
function elapsedMsOf(result: unknown, durationMs: number | undefined): number {
  const fallback = typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : 0
  const value = readAgentToolDetails(result)?.elapsedMs
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * 从工具结果里取图表投影。
 *
 * 适配器已经把 `runTool` 算好的投影原样放进 `details.chart`（有界：≤200 点），这里只做形状
 * 兜底再放进事件——`details` 是任何工具都能塞东西的自由字段，形状不对就当没声明，
 * 绝不把半个对象塞进 `tool.end`。
 */
function chartOf(result: unknown): ToolChartPayload | undefined {
  const chart: unknown = readAgentToolDetails(result)?.chart
  if (typeof chart !== 'object' || chart === null) return undefined

  const { kind, x, series } = chart as Record<string, unknown>
  if (typeof kind !== 'string' || !Array.isArray(x) || !Array.isArray(series)) return undefined
  return chart as ToolChartPayload
}

/**
 * 从工具错误里取出「错误码 + 短原因」。
 *
 * 适配器把 `!ok` 的工具结果包成 `isError: true` 的返回值（不再抛 `Error`），其中
 * `details` 只有 `waitMs`；`code` 与 `reason` 只出现在拼好的
 * `CODE: reason — details` 文本里，可判别信息只剩这一段。所以这里按
 * `ERROR_CODES` 校验首个 `: ` 之前的内容：只有真正登记过的码才算数，模型正文里
 * 出现冒号不会被误判成错误码。
 *
 * `reason` 取到 ` — ` 之前：那段 details 是给模型纠错用的，事件流里不放，
 * 要完整内容去审计表（`tool_invocations.reason`/`details`）。空原因时不带 `reason` 键，
 * 免得读方拿到一个「有值但没内容」的字段。
 *
 * `missing` 不走文本：它从结果对象的 `details.missingArgs` 读（内核在入参校验失败时放进去的
 * 结构化清单），而且只在 `reason === 'INPUT_SCHEMA_VIOLATION'` 时才认。文本里只有「缺哪个字段」
 * 的散文，抠出来会把「传错类型」误判成「没填」；不看 reason 会把授权层的 `details.missing`
 * （缺的权限名）误当成缺的入参（0.3.7 线上事故）。
 *
 * 本文件私有（不导出）：只被 `EventTranslator` 使用。`index.ts` 用 `export *` 透出本模块，
 * 一旦给它加回 `export`，它就会成为公开 API —— 而它跟着 pi 的事件形态改，不该是契约的一部分。
 */
function toolFailureDetail(result: unknown): { code?: ErrorCode; reason?: string; missing?: readonly string[] } | undefined {
  const text = firstText(result)
  const parsed = text === undefined ? undefined : parseFailureText(text)
  // 缺参清单只在「内核的入参校验失败」这一种失败里认。`details` 是自由字段：授权层往
  // `details.missing` 里放的是缺的权限名（`packages/lodestar-core/src/authorize.ts:35`），
  // 只看键名不看出处，权限被拒就会被报成缺参（0.3.7 线上事故）。
  const missing = parsed?.reason === 'INPUT_SCHEMA_VIOLATION' ? missingFieldsOf(result) : undefined
  if (parsed === undefined) return missing === undefined ? undefined : { missing }
  return missing === undefined ? parsed : { ...parsed, missing }
}

/**
 * 缺参清单：只读结果对象的 `details.missingArgs`，**不解析文本**。
 *
 * 文本里没有「缺哪几个字段」这种结构，从散文里抠会把类型错当成缺参；内核把清单放进
 * `details.missingArgs`（只有入参校验失败才有这个键），这里只做形状校验（非数组、空数组、
 * 非字符串项一律当没有）。调用方另有一道 reason 闸：不是 `INPUT_SCHEMA_VIOLATION` 的失败不看这个键。
 */
function missingFieldsOf(result: unknown): readonly string[] | undefined {
  const details = (result as { details?: unknown } | null | undefined)?.details
  if (typeof details !== 'object' || details === null) return undefined

  const missing = (details as { missingArgs?: unknown }).missingArgs
  if (!Array.isArray(missing) || missing.length === 0) return undefined

  const names = missing.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return names.length === 0 ? undefined : names
}

/** 从拼好的错误正文里认出「错误码 + 短原因」；认不出就是 `undefined`。 */
function parseFailureText(text: string): { code: ErrorCode; reason?: string } | undefined {
  const separator = text.indexOf(': ')
  if (separator <= 0) return undefined

  const code = text.slice(0, separator)
  if (!KNOWN_CODES.has(code)) return undefined

  const reason = text
    .slice(separator + 2)
    .split(' — ')[0]!
    .trim()
  if (reason.length === 0) return { code: code as ErrorCode }

  return { code: code as ErrorCode, reason: reason.length > MAX_REASON_LENGTH ? `${reason.slice(0, MAX_REASON_LENGTH)}…` : reason }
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

  /**
   * 主动发一条事件，用于 run 生命周期。
   *
   * 载荷类型由事件名绑定（`SsePayloadMap`）：`emit('run.start', …)` 少一个必填字段、
   * 或把 `tool.end.ok` 写成字符串，都在编译期就红——spec 里的载荷接口不是文档。
   */
  emit<K extends SseEventType>(type: K, payload: SsePayloadMap[K]): SseEnvelope<SsePayloadMap[K]> {
    this.#seq += 1
    const envelope: SseEnvelope<SsePayloadMap[K]> = {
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

      case 'tool_execution_end': {
        const ok = !event.isError
        // 失败时补 `code`/`reason`，让人不必回查审计表就能在事件流里定位问题；成功事件保持瘦。
        const failure = ok ? undefined : toolFailureDetail(event.result)
        // 图表只在成功时有：失败的调用没有「这份结果」可画。
        const chart = ok ? chartOf(event.result) : undefined
        return [
          this.emit('tool.end', {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ok,
            ...(chart === undefined ? {} : { chart }),
            elapsedMs: elapsedMsOf(event.result, event.durationMs),
            // 确认等待时长由适配器放在工具结果的 details 里带出来；没跑过闸门就是 0。
            waitMs: waitMsOf(event.result),
            ...(failure === undefined ? {} : failure),
          }),
        ]
      }

      default:
        return []
    }
  }
}
