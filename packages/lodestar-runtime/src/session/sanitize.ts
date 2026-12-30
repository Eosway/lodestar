import { Buffer } from 'node:buffer'

import { ERROR_CODES, TOOL_KINDS, UI_CHART_KINDS, type ErrorCode, type ToolChartPayload, type ToolKind } from '@eosway/lodestar-spec'

import { redact, type RedactionMaskOptions } from '../redact.js'
import { normalizeToolUserSuppliedInputs } from './tool-receipt.js'
import { CHART_MAX_POINT_CHARS } from '../exec/chart.js'
import { validateSummaryCoverage } from './coverage.js'
import {
  ASSISTANT_TEXT_MAX_BYTES,
  EVENT_PAYLOAD_MAX_BYTES,
  SESSION_ENTRY_KINDS,
  SUMMARY_STRATEGIES,
  SUMMARY_TEXT_MAX_BYTES,
  SessionEntryError,
  TOOL_ARGUMENTS_MAX_BYTES,
  TOOL_RESULT_CHART_MAX_BYTES,
  TOOL_RESULT_CHART_MAX_POINTS,
  TOOL_RESULT_CHART_MAX_SERIES,
  TOOL_RESULT_OUTCOMES,
  TOOL_RESULT_TEXT_MAX_BYTES,
  USER_INPUT_MAX_CHARS,
  type AssistantMessageEntry,
  type AssistantPrivateState,
  type AssistantToolCall,
  type SessionEntry,
  type SessionEntryBase,
  type SummaryEntry,
  type SummaryStrategy,
  type SystemRevisionEntry,
  type SystemSectionRef,
  type ToolResultEntry,
  type ToolResultOutcome,
  type ToolUserSuppliedInputs,
  type UserInputEntry,
} from './types.js'
import type { SessionEntryView, AssistantToolCallView } from '@eosway/lodestar-spec'

const TRUNCATED_SUFFIX = '…（截断）'

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function isValidTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value))
}

function assertBase(input: { id: string; conversationId: string; seq: number; createdAt: string; runId?: string }, label: string): SessionEntryBase {
  if (!isNonEmptyString(input.id) || !isNonEmptyString(input.conversationId)) {
    throw new SessionEntryError('invalid_entry', `${label}: id and conversationId must be non-empty strings`)
  }
  if (!isPositiveInteger(input.seq)) throw new SessionEntryError('invalid_entry', `${label}: seq must be a positive integer`)
  if (!isValidTimestamp(input.createdAt)) throw new SessionEntryError('invalid_entry', `${label}: createdAt must be an ISO timestamp`)
  if (input.runId !== undefined && !isNonEmptyString(input.runId)) {
    throw new SessionEntryError('invalid_entry', `${label}: runId must be a non-empty string when present`)
  }
  return {
    id: input.id,
    conversationId: input.conversationId,
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    seq: input.seq,
    createdAt: input.createdAt,
  }
}

/** 只掩码、不截断的 `redact()` 出口；仍返回字符串（用于文本字段再按自身预算处理）。 */
function redactString(text: string, options?: RedactionMaskOptions): string {
  if (typeof text !== 'string') throw new SessionEntryError('invalid_entry', 'text must be a string')
  const result = redact(text, { ...options, maxBytes: Number.MAX_SAFE_INTEGER })
  return typeof result.value === 'string' ? result.value : String(result.value)
}

function clampTextUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (byteLength(text) <= maxBytes) return { text, truncated: false }
  const budget = maxBytes - byteLength(TRUNCATED_SUFFIX)
  if (budget <= 0) return { text: TRUNCATED_SUFFIX, truncated: true }
  let bytes = 0
  let end = 0
  for (const char of text) {
    const size = byteLength(char)
    if (bytes + size > budget) break
    bytes += size
    end += char.length
  }
  return { text: text.slice(0, end) + TRUNCATED_SUFFIX, truncated: true }
}

/**
 * 工具结果正文先掩码，再按 `TOOL_RESULT_TEXT_MAX_BYTES` 截断；截断返回 `truncated: true`。
 * 不追加旧 clamp 的包装对象，不静默截断（调用方必须把 `truncated` 持久/展示出来）。
 */
export function sanitizeToolResultText(text: string, options?: RedactionMaskOptions): { readonly text: string; readonly truncated: boolean } {
  if (typeof text !== 'string') throw new SessionEntryError('invalid_entry', 'tool result text must be a string')
  const masked = redactString(text, options)
  return clampTextUtf8(masked, TOOL_RESULT_TEXT_MAX_BYTES)
}

/**
 * 工具参数脱敏：掩码后序列化超过 8 KiB 时由 `redact()` 截断为字符串，
 * 这里显式包装成 `{ truncated: true, preview }`，保持公开视图/模型槽位要求的 Record 形状。
 */
export function redactArguments(args: Readonly<Record<string, unknown>>, options?: RedactionMaskOptions): Record<string, unknown> {
  if (!isPlainObject(args)) throw new SessionEntryError('invalid_entry', 'tool arguments must be a plain object')
  const result = redact(args, { ...options, maxBytes: TOOL_ARGUMENTS_MAX_BYTES })
  if (isPlainObject(result.value)) return result.value
  const preview = typeof result.value === 'string' ? result.value : String(result.value)
  return { truncated: true, preview }
}

/** 审批等待摘要：渲染后的文本再过同一 `redact()` 出口（secret 值/手机号/凭据形态掩码，不截断）。 */
export function redactApprovalSummary(rendered: string, options?: RedactionMaskOptions): string {
  return redactString(rendered, options)
}

/** 实体投影脱敏：id/name 也走同一 `redact()`，不改变 action/count 语义。 */
export function redactToolProjection<
  T extends { readonly action: 'query' | 'write'; readonly count?: number; readonly entities: readonly { readonly id: string; readonly name?: string }[] },
>(projection: T, options?: RedactionMaskOptions): T {
  const entities = projection.entities.map((entity) => ({
    id: redactString(entity.id, options),
    ...(entity.name === undefined ? {} : { name: redactString(entity.name, options) }),
  }))
  return {
    action: projection.action,
    ...(projection.count === undefined ? {} : { count: projection.count }),
    entities,
  } as unknown as T
}

function trimCodePoints(text: string, maxChars: number): { text: string; trimmed: boolean } {
  const points = Array.from(text)
  if (points.length <= maxChars) return { text, trimmed: false }
  return { text: points.slice(0, maxChars).join(''), trimmed: true }
}

function chartBytes(payload: ToolChartPayload): number {
  return byteLength(JSON.stringify(payload))
}

/**
 * 有界图表投影：全程先过 `redact()`（标题、轴标签、系列名、x 标签都掩码），
 * 再裁剪到 ≤8 系列 / ≤200 点 / ≤32 KiB；任何裁剪都显式带 `truncated: true`。
 * 形状非法抛 `invalid_chart`；单点也放不下时返回 `undefined`（沿用旧 projectChart 不发坏图语义）。
 */
export function sanitizeToolChart(chart: ToolChartPayload, options?: RedactionMaskOptions): ToolChartPayload | undefined {
  if (!isPlainObject(chart)) throw new SessionEntryError('invalid_chart', 'chart must be an object')
  if (!(UI_CHART_KINDS as readonly string[]).includes(chart.kind)) {
    throw new SessionEntryError('invalid_chart', `unsupported chart kind: ${String(chart.kind)}`)
  }
  if (!Array.isArray(chart.x) || !Array.isArray(chart.series)) {
    throw new SessionEntryError('invalid_chart', 'chart.x and chart.series must be arrays')
  }

  const masked = redact(chart, { ...options, maxBytes: Number.MAX_SAFE_INTEGER }).value
  if (!isPlainObject(masked)) throw new SessionEntryError('invalid_chart', 'chart must be a plain object')

  let truncated = chart.truncated === true
  const xs: (string | number)[] = []
  for (const item of masked.x as unknown[]) {
    if (typeof item === 'number' && Number.isFinite(item)) {
      xs.push(item)
    } else if (typeof item === 'string') {
      const trimmed = trimCodePoints(item, CHART_MAX_POINT_CHARS)
      if (trimmed.trimmed) truncated = true
      xs.push(trimmed.text)
    } else {
      throw new SessionEntryError('invalid_chart', 'chart.x entries must be string or finite number')
    }
  }

  const seriesInput = masked.series as unknown[]
  if (seriesInput.length > TOOL_RESULT_CHART_MAX_SERIES) truncated = true
  const series: { name: string; y: (number | null)[] }[] = []
  for (const item of seriesInput.slice(0, TOOL_RESULT_CHART_MAX_SERIES)) {
    if (!isPlainObject(item) || typeof item.name !== 'string' || !Array.isArray(item.y)) {
      throw new SessionEntryError('invalid_chart', 'each chart series must be { name: string, y: array }')
    }
    const y: (number | null)[] = item.y.map((value) => (typeof value === 'number' && Number.isFinite(value) ? value : null))
    series.push({ name: item.name, y })
  }

  if (xs.length > TOOL_RESULT_CHART_MAX_POINTS) truncated = true
  const points = Math.min(xs.length, TOOL_RESULT_CHART_MAX_POINTS)
  for (const entry of series) {
    if (entry.y.length > points) truncated = true
  }

  const optionalString = (key: 'title' | 'xLabel' | 'yLabel'): string | undefined => {
    const value = masked[key]
    if (value === undefined) return undefined
    if (typeof value !== 'string') throw new SessionEntryError('invalid_chart', `chart.${key} must be a string`)
    return value
  }
  const title = optionalString('title')
  const xLabel = optionalString('xLabel')
  const yLabel = optionalString('yLabel')

  const payloadOf = (keep: number): ToolChartPayload => ({
    kind: chart.kind,
    ...(title === undefined ? {} : { title }),
    x: xs.slice(0, keep),
    series: series.map((entry) => ({
      name: entry.name,
      y: Array.from({ length: keep }, (_, index) => entry.y[index] ?? null),
    })),
    ...(xLabel === undefined ? {} : { xLabel }),
    ...(yLabel === undefined ? {} : { yLabel }),
    ...(truncated ? { truncated: true as const } : {}),
  })

  let keep = points
  if (keep === 0) {
    const empty = payloadOf(0)
    return chartBytes(empty) > TOOL_RESULT_CHART_MAX_BYTES ? undefined : empty
  }
  const full = payloadOf(keep)
  const fullBytes = chartBytes(full)
  if (fullBytes > TOOL_RESULT_CHART_MAX_BYTES) {
    truncated = true
    keep = Math.max(1, Math.floor((keep * TOOL_RESULT_CHART_MAX_BYTES) / fullBytes))
    while (keep > 1 && chartBytes(payloadOf(keep)) > TOOL_RESULT_CHART_MAX_BYTES) keep -= 1
  }
  const payload = payloadOf(keep)
  if (chartBytes(payload) > TOOL_RESULT_CHART_MAX_BYTES) return undefined
  if (keep < xs.length) truncated = true
  return truncated && payload.truncated !== true ? { ...payload, truncated: true as const } : payload
}

export function measureSerializedBytes(value: unknown): number {
  const text = JSON.stringify(value)
  return text === undefined ? 0 : byteLength(text)
}

export type EventPayloadValidation =
  | { readonly ok: true; readonly bytes: number; readonly payload: unknown }
  | {
      readonly ok: false
      readonly signal: 'event_payload_too_large' | 'event_payload_unserializable'
      readonly maxBytes: number
      readonly bytes?: number
    }

/**
 * 事件载荷统一校验（供 W1c 在写入事件前调用）：
 * - 先过 `redact()` 掩码（不截断）；
 * - 序列化后 UTF-8 字节数必须 ≤ EVENT_PAYLOAD_MAX_BYTES（96 KiB），超限显式失败；
 * - 只返回可序列化载荷，不返回半截字符串。
 */
export function validateEventPayload(payload: unknown, options?: RedactionMaskOptions): EventPayloadValidation {
  let masked: unknown
  try {
    masked = redact(payload, { ...options, maxBytes: Number.MAX_SAFE_INTEGER }).value
  } catch {
    return { ok: false, signal: 'event_payload_unserializable', maxBytes: EVENT_PAYLOAD_MAX_BYTES }
  }
  let text: string | undefined
  try {
    text = JSON.stringify(masked)
  } catch {
    return { ok: false, signal: 'event_payload_unserializable', maxBytes: EVENT_PAYLOAD_MAX_BYTES }
  }
  const bytes = text === undefined ? 0 : byteLength(text)
  if (bytes > EVENT_PAYLOAD_MAX_BYTES) {
    return { ok: false, signal: 'event_payload_too_large', bytes, maxBytes: EVENT_PAYLOAD_MAX_BYTES }
  }
  return { ok: true, bytes, payload: masked }
}

export interface UserInputEntryInput {
  readonly id: string
  readonly conversationId: string
  readonly seq: number
  readonly createdAt: string
  readonly runId?: string
  readonly text: string
}

/** 用户输入：沿用既有 2000 字符上限（超限拒绝，不截断、不追加省略标记）。 */
export function createUserInputEntry(input: UserInputEntryInput): UserInputEntry {
  const base = assertBase(input, 'user_input')
  if (typeof input.text !== 'string' || input.text.trim().length === 0) {
    throw new SessionEntryError('invalid_entry', 'user_input.text must be a non-empty string')
  }
  if (input.text.length > USER_INPUT_MAX_CHARS) {
    throw new SessionEntryError('user_input_too_large', `user_input.text exceeds ${USER_INPUT_MAX_CHARS} characters`)
  }
  return { ...base, kind: 'user_input', text: input.text }
}

export interface AssistantToolCallInput {
  readonly operationId: string
  readonly toolCallId?: string
  readonly toolName: string
  readonly toolKind: ToolKind
  readonly arguments: Readonly<Record<string, unknown>>
  readonly argsSummary?: Readonly<Record<string, unknown>>
  readonly argsRedacted?: Readonly<Record<string, unknown>>
}

export interface AssistantMessageEntryInput {
  readonly id: string
  readonly conversationId: string
  readonly seq: number
  readonly createdAt: string
  readonly runId?: string
  readonly attempt?: number
  readonly text: string
  readonly toolCalls: readonly AssistantToolCallInput[]
  readonly privateState?: AssistantPrivateState
}

function sanitizePrivateState(privateState: AssistantPrivateState | undefined): AssistantPrivateState | undefined {
  if (privateState === undefined) return undefined
  if (!isPlainObject(privateState)) throw new SessionEntryError('invalid_entry', 'privateState must be a plain object')
  const result: { reasoning?: string; thinkingSignature?: string; encrypted_content?: string } = {}
  for (const key of ['reasoning', 'thinkingSignature', 'encrypted_content'] as const) {
    const value = (privateState as Record<string, unknown>)[key]
    if (value === undefined) continue
    if (typeof value !== 'string') throw new SessionEntryError('invalid_entry', `privateState.${key} must be a string`)
    result[key] = value
  }
  return result
}

function sanitizeToolCall(call: AssistantToolCallInput, options?: RedactionMaskOptions): AssistantToolCall {
  if (!isNonEmptyString(call.operationId)) throw new SessionEntryError('invalid_entry', 'toolCall.operationId must be non-empty')
  if (call.toolCallId !== undefined && !isNonEmptyString(call.toolCallId)) {
    throw new SessionEntryError('invalid_entry', 'toolCall.toolCallId must be non-empty when present')
  }
  if (!isNonEmptyString(call.toolName)) throw new SessionEntryError('invalid_entry', 'toolCall.toolName must be non-empty')
  if (!(TOOL_KINDS as readonly string[]).includes(call.toolKind)) {
    throw new SessionEntryError('invalid_entry', `toolCall.toolKind is not in TOOL_KINDS: ${String(call.toolKind)}`)
  }
  if (!isPlainObject(call.arguments)) throw new SessionEntryError('invalid_entry', 'toolCall.arguments must be a plain object')

  const argumentsRedacted = redactArguments(call.arguments, options)
  const argsRedacted = call.argsRedacted === undefined ? argumentsRedacted : redactArguments(call.argsRedacted, options)
  const argsSummary = call.argsSummary === undefined ? undefined : redactArguments(call.argsSummary, options)
  return {
    operationId: call.operationId,
    ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
    toolName: call.toolName,
    toolKind: call.toolKind,
    arguments: argumentsRedacted,
    ...(argsSummary === undefined ? {} : { argsSummary }),
    argsRedacted,
  }
}

/** 助手消息：可见正文 ≤64 KiB（超限显式抛错，不截断/不伪造完成）；参数/正文过 redact；私有状态分区。 */
export function createAssistantMessageEntry(input: AssistantMessageEntryInput, options?: RedactionMaskOptions): AssistantMessageEntry {
  const base = assertBase(input, 'assistant_message')
  if (input.attempt !== undefined && !isPositiveInteger(input.attempt)) {
    throw new SessionEntryError('invalid_entry', 'assistant_message.attempt must be a positive integer')
  }
  const text = redactString(input.text, options)
  if (byteLength(text) > ASSISTANT_TEXT_MAX_BYTES) {
    throw new SessionEntryError('assistant_text_too_large', `assistant visible text exceeds ${ASSISTANT_TEXT_MAX_BYTES} UTF-8 bytes`)
  }
  if (!Array.isArray(input.toolCalls)) throw new SessionEntryError('invalid_entry', 'assistant_message.toolCalls must be an array')
  const seen = new Set<string>()
  const toolCalls = input.toolCalls.map((call) => {
    const sanitized = sanitizeToolCall(call, options)
    if (seen.has(sanitized.operationId)) {
      throw new SessionEntryError('invalid_entry', `duplicate toolCall operationId: ${sanitized.operationId}`)
    }
    seen.add(sanitized.operationId)
    return sanitized
  })
  const privateState = sanitizePrivateState(input.privateState)
  return {
    ...base,
    kind: 'assistant_message',
    ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    text,
    toolCalls,
    ...(privateState === undefined ? {} : { privateState }),
  }
}

export interface ToolResultEntryInput {
  readonly id: string
  readonly conversationId: string
  readonly seq: number
  readonly createdAt: string
  readonly runId?: string
  readonly operationId: string
  readonly status: ToolResultOutcome
  readonly text: string
  readonly truncated?: boolean
  readonly isError?: boolean
  readonly code?: ErrorCode
  readonly chart?: ToolChartPayload
  readonly userSuppliedInputs?: ToolUserSuppliedInputs
}

function assertCodeAllowed(code: ErrorCode | undefined): void {
  if (code === undefined) return
  if (code === 'OPERATION_OUTCOME_UNKNOWN') {
    throw new SessionEntryError('unknown_outcome_not_allowed', 'OPERATION_OUTCOME_UNKNOWN cannot be recorded on a ToolResultEntry')
  }
  if (!(ERROR_CODES as readonly string[]).includes(code)) {
    throw new SessionEntryError('invalid_entry', `unknown error code: ${String(code)}`)
  }
}

/** 工具结果：结局五值（不含 unknown）；正文/图表脱敏 + 有界；truncated 显式。 */
export function createToolResultEntry(input: ToolResultEntryInput, options?: RedactionMaskOptions): ToolResultEntry {
  const base = assertBase(input, 'tool_result')
  if (!isNonEmptyString(input.operationId)) throw new SessionEntryError('invalid_entry', 'tool_result.operationId must be non-empty')
  if (!(TOOL_RESULT_OUTCOMES as readonly string[]).includes(input.status)) {
    throw new SessionEntryError('unknown_outcome_not_allowed', `tool_result.status must be one of ${TOOL_RESULT_OUTCOMES.join('|')}: ${String(input.status)}`)
  }
  assertCodeAllowed(input.code)
  const sanitizedText = sanitizeToolResultText(input.text, options)
  const chart = input.chart === undefined ? undefined : sanitizeToolChart(input.chart, options)
  const chartDropped = input.chart !== undefined && chart === undefined
  const userSuppliedInputs = input.userSuppliedInputs === undefined ? undefined : normalizeToolUserSuppliedInputs(input.userSuppliedInputs, options)
  return {
    ...base,
    kind: 'tool_result',
    operationId: input.operationId,
    status: input.status,
    text: sanitizedText.text,
    truncated: input.truncated === true || sanitizedText.truncated || chartDropped,
    isError: input.isError ?? input.status !== 'succeeded',
    ...(input.code === undefined ? {} : { code: input.code }),
    ...(chart === undefined ? {} : { chart }),
    ...(userSuppliedInputs === undefined ? {} : { userSuppliedInputs }),
  }
}

export interface SystemRevisionEntryInput {
  readonly id: string
  readonly conversationId: string
  readonly seq: number
  readonly createdAt: string
  readonly runId?: string
  readonly revision: number
  readonly changedSections: readonly SystemSectionRef[]
  readonly toolsAdded?: readonly string[]
  readonly toolsRemoved?: readonly string[]
}

/** 系统提示词修订：只记变动 section 的 id/order 与工具增删，不存提示词正文；空数组省略。 */
export function createSystemRevisionEntry(input: SystemRevisionEntryInput): SystemRevisionEntry {
  const base = assertBase(input, 'system_revision')
  if (!isPositiveInteger(input.revision)) throw new SessionEntryError('invalid_entry', 'system_revision.revision must be a positive integer')
  if (!Array.isArray(input.changedSections)) throw new SessionEntryError('invalid_entry', 'changedSections must be an array')
  const seen = new Set<string>()
  const changedSections = input.changedSections.map((section) => {
    if (!isNonEmptyString(section.id) || !Number.isInteger(section.order)) {
      throw new SessionEntryError('invalid_entry', 'changedSections entries must be { id: non-empty string, order: integer }')
    }
    if (seen.has(section.id)) throw new SessionEntryError('invalid_entry', `duplicate changed section id: ${section.id}`)
    seen.add(section.id)
    return { id: section.id, order: section.order }
  })
  const sanitizeNames = (names: readonly string[] | undefined, label: string): readonly string[] | undefined => {
    if (names === undefined) return undefined
    if (!Array.isArray(names)) throw new SessionEntryError('invalid_entry', `${label} must be an array`)
    const out: string[] = []
    const seenNames = new Set<string>()
    for (const name of names) {
      if (!isNonEmptyString(name)) throw new SessionEntryError('invalid_entry', `${label} entries must be non-empty strings`)
      if (!seenNames.has(name)) {
        seenNames.add(name)
        out.push(name)
      }
    }
    return out.length === 0 ? undefined : out
  }
  const toolsAdded = sanitizeNames(input.toolsAdded, 'toolsAdded')
  const toolsRemoved = sanitizeNames(input.toolsRemoved, 'toolsRemoved')
  if (toolsAdded !== undefined && toolsRemoved !== undefined) {
    const added = new Set(toolsAdded)
    if (toolsRemoved.some((name) => added.has(name))) {
      throw new SessionEntryError('invalid_entry', 'a tool cannot be both added and removed in one revision')
    }
  }
  return {
    ...base,
    kind: 'system_revision',
    revision: input.revision,
    changedSections,
    ...(toolsAdded === undefined ? {} : { toolsAdded }),
    ...(toolsRemoved === undefined ? {} : { toolsRemoved }),
  }
}

export interface SummaryEntryInput {
  readonly id: string
  readonly conversationId: string
  readonly seq: number
  readonly createdAt: string
  readonly runId: string
  readonly attempt: number
  readonly summaryId: string
  readonly fromSeq: number
  readonly toSeq: number
  readonly coversCount: number
  readonly strategy: SummaryStrategy
  readonly generatedAt: string
  readonly model?: string
  readonly budget: number
  readonly text: string
}

/**
 * 摘要条目只能由宿主压缩流程构造（不是 HTTP DTO 构造器）：
 * 先掩码摘要正文、校验体积，再用 `validateSummaryCoverage` 校验覆盖范围后才返回不可变对象。
 */
export function createSummaryEntry(input: SummaryEntryInput, entries: readonly SessionEntry[], options?: RedactionMaskOptions): SummaryEntry {
  const base = assertBase(input, 'summary')
  if (!isNonEmptyString(input.runId)) throw new SessionEntryError('invalid_entry', 'summary.runId must be non-empty')
  if (!isPositiveInteger(input.attempt)) throw new SessionEntryError('invalid_entry', 'summary.attempt must be a positive integer')
  if (!isNonEmptyString(input.summaryId)) throw new SessionEntryError('invalid_entry', 'summary.summaryId must be non-empty')
  if (!isValidTimestamp(input.generatedAt)) throw new SessionEntryError('invalid_entry', 'summary.generatedAt must be an ISO timestamp')
  if (input.model !== undefined && !isNonEmptyString(input.model)) {
    throw new SessionEntryError('invalid_entry', 'summary.model must be a non-empty string when present')
  }
  if (!isPositiveInteger(input.budget)) throw new SessionEntryError('invalid_entry', 'summary.budget must be a positive integer')
  if (!(SUMMARY_STRATEGIES as readonly string[]).includes(input.strategy)) {
    throw new SessionEntryError('summary_coverage_invalid', `invalid_strategy: unknown summary strategy ${String(input.strategy)}`)
  }
  const text = redactString(input.text, options)
  if (byteLength(text) > SUMMARY_TEXT_MAX_BYTES) {
    throw new SessionEntryError('summary_text_too_large', `summary.text exceeds ${SUMMARY_TEXT_MAX_BYTES} UTF-8 bytes`)
  }
  const candidate: SummaryEntry = {
    ...base,
    kind: 'summary',
    runId: input.runId,
    attempt: input.attempt,
    summaryId: input.summaryId,
    fromSeq: input.fromSeq,
    toSeq: input.toSeq,
    coversCount: input.coversCount,
    strategy: input.strategy,
    generatedAt: input.generatedAt,
    ...(input.model === undefined ? {} : { model: input.model }),
    budget: input.budget,
    text,
  }
  const validation = validateSummaryCoverage(candidate, entries)
  if (!validation.ok) {
    throw new SessionEntryError('summary_coverage_invalid', `${validation.reason}: ${validation.detail}`)
  }
  return Object.freeze(candidate)
}

function baseView(entry: SessionEntry): Record<string, unknown> {
  if (!isNonEmptyString(entry.id) || !isNonEmptyString(entry.conversationId) || !isPositiveInteger(entry.seq) || !isValidTimestamp(entry.createdAt)) {
    throw new SessionEntryError('invalid_entry', 'session entry base metadata is invalid')
  }
  return {
    id: entry.id,
    conversationId: entry.conversationId,
    ...(entry.runId === undefined ? {} : { runId: entry.runId }),
    seq: entry.seq,
    createdAt: entry.createdAt,
  }
}

/** 持久条目 → 公开 `SessionEntryView` 白名单投影（不复用通用展开；所有展示字段重新过 redact）。 */
export function toSessionEntryView(entry: SessionEntry, options?: RedactionMaskOptions): SessionEntryView {
  if (!(SESSION_ENTRY_KINDS as readonly string[]).includes(entry.kind)) {
    throw new SessionEntryError('invalid_entry', `unknown session entry kind: ${String((entry as { kind?: unknown }).kind)}`)
  }
  const base = baseView(entry)
  switch (entry.kind) {
    case 'user_input': {
      if (typeof entry.text !== 'string') throw new SessionEntryError('invalid_entry', 'user_input.text must be a string')
      return { ...base, kind: 'user_input', text: entry.text } as unknown as SessionEntryView
    }
    case 'assistant_message': {
      const text = redactString(entry.text, options)
      if (byteLength(text) > ASSISTANT_TEXT_MAX_BYTES) {
        throw new SessionEntryError('assistant_text_too_large', `assistant visible text exceeds ${ASSISTANT_TEXT_MAX_BYTES} UTF-8 bytes`)
      }
      const toolCalls: AssistantToolCallView[] = entry.toolCalls.map((call) => ({
        operationId: call.operationId,
        ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
        toolName: call.toolName,
        toolKind: call.toolKind,
        arguments: redactArguments(call.arguments, options),
      }))
      return { ...base, kind: 'assistant_message', text, toolCalls } as unknown as SessionEntryView
    }
    case 'tool_result': {
      if (!(TOOL_RESULT_OUTCOMES as readonly string[]).includes(entry.status)) {
        throw new SessionEntryError('unknown_outcome_not_allowed', `tool_result.status is not one of the five declared outcomes: ${String(entry.status)}`)
      }
      assertCodeAllowed(entry.code)
      const sanitized = sanitizeToolResultText(entry.text, options)
      const chart = entry.chart === undefined ? undefined : sanitizeToolChart(entry.chart, options)
      const chartDropped = entry.chart !== undefined && chart === undefined
      const userSuppliedInputs = entry.userSuppliedInputs === undefined ? undefined : normalizeToolUserSuppliedInputs(entry.userSuppliedInputs, options)
      return {
        ...base,
        kind: 'tool_result',
        operationId: entry.operationId,
        status: entry.status,
        text: sanitized.text,
        truncated: entry.truncated === true || sanitized.truncated || chartDropped,
        isError: entry.isError === true,
        ...(entry.code === undefined ? {} : { code: entry.code }),
        ...(chart === undefined ? {} : { chart }),
        ...(userSuppliedInputs === undefined ? {} : { userSuppliedInputs }),
      } as unknown as SessionEntryView
    }
    case 'system_revision': {
      const changedSections = entry.changedSections.map((section) => ({ id: section.id, order: section.order }))
      return {
        ...base,
        kind: 'system_revision',
        revision: entry.revision,
        changedSections,
        ...(entry.toolsAdded === undefined || entry.toolsAdded.length === 0 ? {} : { toolsAdded: [...entry.toolsAdded] }),
        ...(entry.toolsRemoved === undefined || entry.toolsRemoved.length === 0 ? {} : { toolsRemoved: [...entry.toolsRemoved] }),
      } as unknown as SessionEntryView
    }
    case 'summary': {
      if (!(SUMMARY_STRATEGIES as readonly string[]).includes(entry.strategy)) {
        throw new SessionEntryError('summary_coverage_invalid', `invalid_strategy: unknown summary strategy ${String(entry.strategy)}`)
      }
      return {
        ...base,
        kind: 'summary',
        summaryId: entry.summaryId,
        fromSeq: entry.fromSeq,
        toSeq: entry.toSeq,
        coversCount: entry.coversCount,
        strategy: entry.strategy,
        generatedAt: entry.generatedAt,
        ...(entry.model === undefined ? {} : { model: entry.model }),
      } as unknown as SessionEntryView
    }
  }
}

export function toSessionEntryViews(entries: readonly SessionEntry[], options?: RedactionMaskOptions): SessionEntryView[] {
  return entries.map((entry) => toSessionEntryView(entry, options))
}
