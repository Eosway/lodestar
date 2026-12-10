import { Buffer } from 'node:buffer'

import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { JsonObject, TextContent, ThinkingContent, ToolCall } from '@earendil-works/pi-ai'
import type { Item, ItemPayload } from '@eosway/lodestar-spec'

/**
 * items → 模型可见消息的唯一出口。
 *
 * 模型可见面从散文改成 items 之后，上下文不再由 runtime 逐轮拼装、而是由这批条目投影出来：
 * 这里只做「把落库事实翻译成 pi 能吃的消息」，不做任何语义压缩——要不要摘要、摘要覆盖到哪，
 * 是更上游的决定，落成 `summary` 条目后在这里只影响 `bytes`，不进 `messages`。
 *
 * 输入一律不改写（条目是事实，投影是视图），输出对同一批条目逐字节可复现：没有墙钟、
 * 没有随机、没有 `undefined` 键，来源标记写死成 `lodestar-items`。
 */

export interface AssembleBudget {
  /** 最多带几轮交换（交换 = 一条 user message 到下一个 user message 之前）。 */
  readonly maxExchanges: number
  /** 模型可见面的 UTF-8 字节上限。 */
  readonly maxBytes: number
}

export interface AssembleResult {
  readonly messages: readonly AgentMessage[]
  /** 因为超预算或自身不合不变式而被整块丢掉的交换数。 */
  readonly droppedExchanges: number
  /** `JSON.stringify(messages)` 的 UTF-8 字节数，加上被丢在消息之外的 `summary` 条目。 */
  readonly bytes: number
  /** 裁到只剩最新一个交换仍超 `maxBytes`：`messages` 只含 system，由调用方转 `CONTEXT_OVERFLOW`。 */
  readonly overflow: boolean
}

export interface AssembleOptions {
  /** 工具路由表：拼在合并后 system 内容的末尾，不落库、不产生 item。 */
  readonly routes?: string
  readonly budget?: AssembleBudget
  /** 是否把 `reasoning` 条目注入上下文；默认不注入（`06` §2.2）。 */
  readonly includeReasoning?: boolean
}

/**
 * 缺省预算。`maxBytes` **按 UTF-8 计**，262144 ≈ 256 KiB（中文约 8.7 万字）：这是「单次请求的
 * 条目载荷上限」，不是模型的上下文窗口——窗口另由服务端的 `CONTEXT_OVERFLOW` 兜底。
 *
 * 取值依据实测：一轮真实查数（4 个工具交换）≈ 36.6 KB，其中单条结果自身就有上限
 * `DEFAULT_RESULT_LIMITS.maxBytes`（8 KiB）。原先的 8192 来自「散文历史注入」时代，装不下
 * 一条真实交换，会让任何查过数据的会话第二轮必然 413。
 */
export const DEFAULT_ASSEMBLE_BUDGET: AssembleBudget = { maxExchanges: 6, maxBytes: 262_144 }

/** 组装出的消息不是本次模型产出，用固定来源标记让它在转录里可辨认。 */
const ITEM_ORIGIN = { api: 'lodestar-items', provider: 'lodestar', model: 'items' } as const

// 组装是投影，不是产出：时间戳与用量固定，结果不随墙钟或计费漂移。
const PROJECTED_TIMESTAMP = 0
const ELIDED_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

type ContentPart = TextContent | ThinkingContent | ToolCall

interface AssistantGroup {
  readonly parts: ContentPart[]
  timestamp: number
}

interface PreparedExchange {
  readonly messages: readonly AgentMessage[]
  readonly summaryBytes: number
}

/**
 * 把条目投影成模型消息。
 *
 * system 条目合并成一条（`06` 不变式 1）。这**偏离** pi 的默认分支：pi 只在 provider
 * `supportsMidConvoSystemMessages=false` 时才把中途的 system 消息折进首条
 * （`@earendil-works/pi-ai/dist/utils/transcript.js:96-100`）；这里无条件合并，因为
 * Lodestar 的 system 条目本来就是「同一份提示词的增量」，不是中途改口。
 */
export function toModelItems(items: readonly Item[], options: AssembleOptions = {}): AssembleResult {
  const budget = options.budget ?? DEFAULT_ASSEMBLE_BUDGET
  const ordered = [...items].sort((left, right) => left.seq - right.seq)
  const systemMessage = buildSystemMessage(ordered, options.routes)
  const head: AgentMessage[] = systemMessage === undefined ? [] : [systemMessage]
  const names = callNames(ordered)
  const includeReasoning = options.includeReasoning === true

  const kept: PreparedExchange[] = []
  let droppedExchanges = 0
  for (const exchange of splitExchanges(ordered)) {
    const prepared = prepareExchange(exchange, names, includeReasoning)
    if (prepared === undefined) {
      // 不合不变式（悬空 call / 坏入参）的交换整块丢：切开它只会造出更坏的消息。
      droppedExchanges += 1
      continue
    }
    kept.push(prepared)
  }

  while (kept.length > budget.maxExchanges) {
    kept.shift()
    droppedExchanges += 1
  }

  let bytes = measure(head, kept)
  while (bytes > budget.maxBytes && kept.length > 1) {
    kept.shift()
    droppedExchanges += 1
    bytes = measure(head, kept)
  }

  if (bytes > budget.maxBytes) {
    // 只剩最新一个交换仍超预算：放弃上下文而不是截断它，让调用方按 CONTEXT_OVERFLOW 处理。
    return {
      messages: head,
      droppedExchanges: droppedExchanges + kept.length,
      bytes: measure(head, []),
      overflow: true,
    }
  }

  return {
    messages: [...head, ...kept.flatMap((exchange) => exchange.messages)],
    droppedExchanges,
    bytes,
    overflow: false,
  }
}

/** 合并后的 system 消息：段间空行，routes 追加在末尾且与正文隔一行。 */
function buildSystemMessage(items: readonly Item[], routes: string | undefined): AgentMessage | undefined {
  const sections: string[] = []
  for (const item of items) {
    if (item.type !== 'system') continue
    const text = contentOf(item.payload)
    if (text !== '') sections.push(text)
  }
  if (routes !== undefined && routes !== '') sections.push(routes)
  if (sections.length === 0) return undefined

  return { role: 'system', content: sections.join('\n\n'), timestamp: PROJECTED_TIMESTAMP }
}

/**
 * 交换边界是 user message：一轮之内 call 与它的 output、reasoning、summary 都算同一块。
 * 首个 user message 之前的内容（开场 assistant 问候之类）自成一块，同样可被整块丢。
 */
function splitExchanges(items: readonly Item[]): Item[][] {
  const exchanges: Item[][] = []
  let current: Item[] = []
  for (const item of items) {
    if (item.type === 'system') continue
    if (item.type === 'message' && item.role === 'user' && current.length > 0) {
      exchanges.push(current)
      current = []
    }
    current.push(item)
  }
  if (current.length > 0) exchanges.push(current)
  return exchanges
}

/** call_id → 工具名。toolResult 消息只带 `call_id`，工具名得从配对的 call 条目上取。 */
function callNames(items: readonly Item[]): ReadonlyMap<string, string> {
  const names = new Map<string, string>()
  for (const item of items) {
    if (item.type !== 'function_call') continue
    const call = callPayload(item.payload)
    if (call === undefined || item.call_id === null) continue
    names.set(item.call_id, call.name)
  }
  return names
}

/**
 * 把一个交换翻译成消息；返回 `undefined` 表示这一块不可用（调用方整块丢弃并计数）。
 *
 * 两种不可用：call 的入参不是 JSON 对象（pi 要求 `arguments` 是对象，字符串塞不进去），
 * 以及 call 没有配对 output 且不在待批状态（`06` 不变式 3 的半截调用）。
 */
function prepareExchange(exchange: readonly Item[], names: ReadonlyMap<string, string>, includeReasoning: boolean): PreparedExchange | undefined {
  const outputs = new Set<string>()
  for (const item of exchange) {
    if (item.type === 'function_call_output' && item.call_id !== null) outputs.add(item.call_id)
  }

  const calls = new Map<string, ToolCall>()
  for (const item of exchange) {
    if (item.type !== 'function_call') continue
    const call = callPayload(item.payload)
    if (call === undefined) return undefined
    const args = parseArguments(call.arguments)
    if (args === undefined) return undefined
    if (item.call_id !== null && !outputs.has(item.call_id) && item.approval_status !== 'pending') return undefined
    if (item.call_id !== null) calls.set(item.call_id, { type: 'toolCall', id: item.call_id, name: call.name, arguments: args })
  }

  const messages: AgentMessage[] = []
  let summaryBytes = 0
  let group: AssistantGroup | undefined

  const flush = (): void => {
    if (group === undefined) return
    if (group.parts.length > 0) {
      messages.push({
        role: 'assistant',
        content: group.parts,
        ...ITEM_ORIGIN,
        usage: ELIDED_USAGE,
        // 组装出来的回答不是本次流式产出，停止原因只作占位：provider 读的是 content。
        stopReason: 'stop',
        timestamp: group.timestamp,
      })
    }
    group = undefined
  }
  const append = (part: ContentPart, timestamp: number): void => {
    group ??= { parts: [], timestamp }
    group.parts.push(part)
  }

  for (const item of exchange) {
    switch (item.type) {
      case 'message': {
        const text = contentOf(item.payload)
        if (item.role === 'user') {
          flush()
          messages.push({ role: 'user', content: text, timestamp: item.created_at })
        } else {
          append({ type: 'text', text }, item.created_at)
        }
        break
      }
      case 'reasoning': {
        if (!includeReasoning) break
        const thinking = thinkingOf(item.payload)
        if (thinking !== undefined) append(thinking, item.created_at)
        break
      }
      case 'function_call': {
        const call = item.call_id === null ? undefined : calls.get(item.call_id)
        if (call !== undefined) append(call, item.created_at)
        break
      }
      case 'function_call_output': {
        const toolName = item.call_id === null ? undefined : names.get(item.call_id)
        // 没有配对 call 的 output 造不出 pi 的 toolResult（它必须带工具名，且必须紧跟自己的 call）。
        if (toolName === undefined || item.call_id === null) break
        flush()
        messages.push({
          role: 'toolResult',
          toolCallId: item.call_id,
          toolName,
          content: [{ type: 'text', text: outputOf(item.payload) }],
          isError: isErrorOf(item.payload),
          timestamp: item.created_at,
        })
        break
      }
      case 'summary': {
        // summary 是落库事实，不进模型输入；但它占的字节不能白占预算。
        summaryBytes += Buffer.byteLength(JSON.stringify(item.payload), 'utf8')
        break
      }
      default:
        break
    }
  }
  flush()

  return { messages, summaryBytes }
}

function measure(head: readonly AgentMessage[], exchanges: readonly PreparedExchange[]): number {
  const messages = [...head, ...exchanges.flatMap((exchange) => exchange.messages)]
  let bytes = Buffer.byteLength(JSON.stringify(messages), 'utf8')
  for (const exchange of exchanges) bytes += exchange.summaryBytes
  return bytes
}

/** `arguments` 在条目里是 JSON 字符串原样，pi 要的是对象：解析不了就不该进上下文。 */
function parseArguments(text: string): JsonObject | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  return parsed as JsonObject
}

function contentOf(payload: ItemPayload): string {
  return 'content' in payload ? payload.content : ''
}

function callPayload(payload: ItemPayload): { name: string; arguments: string } | undefined {
  return 'arguments' in payload ? payload : undefined
}

function outputOf(payload: ItemPayload): string {
  return 'output' in payload ? payload.output : ''
}

function isErrorOf(payload: ItemPayload): boolean {
  return 'is_error' in payload ? payload.is_error : false
}

function thinkingOf(payload: ItemPayload): ThinkingContent | undefined {
  if ('encrypted_content' in payload) return buildThinking(payload.summary, payload.encrypted_content)
  if ('summary' in payload) return buildThinking(payload.summary, undefined)
  return undefined
}

function buildThinking(text: string | undefined, signature: string | undefined): ThinkingContent | undefined {
  const thinking = text ?? ''
  if (thinking === '' && signature === undefined) return undefined
  return signature === undefined ? { type: 'thinking', thinking } : { type: 'thinking', thinking, thinkingSignature: signature }
}
