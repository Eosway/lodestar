import type {
  AssistantToolCallView,
  InvalidWaitInputDetails,
  OperationView,
  SessionEntryView,
  ToolResultEntryView,
  WaitView,
} from '@eosway/lodestar-client/contract'
import { LodestarError } from '@eosway/lodestar-client/contract'

import type { LodestarMessage, LodestarToolState, LodestarUiError } from '../types.js'

export interface ToolHistoryCall {
  readonly operationId: string
  readonly toolCallId?: string
  readonly toolName: string
  readonly toolKind: AssistantToolCallView['toolKind']
  readonly arguments: Readonly<Record<string, unknown>>
}

export interface ToolHistoryResult {
  readonly operationId: string
  readonly status: ToolResultEntryView['status']
  readonly text: string
  readonly truncated: boolean
  readonly isError: boolean
  readonly code?: string
  readonly chart?: ToolResultEntryView['chart']
}

export interface ConversationProjection {
  readonly messages: LodestarMessage[]
  readonly calls: ToolHistoryCall[]
  readonly results: ToolHistoryResult[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidWaitInputDetails(body: unknown): InvalidWaitInputDetails | undefined {
  if (!isRecord(body) || !isRecord(body.details)) return undefined
  const inner = body.details
  if (!Array.isArray(inner.missing) || !inner.missing.every((item) => typeof item === 'string')) return undefined
  if (!Array.isArray(inner.errors)) return undefined
  const errors: Array<{ readonly path: string; readonly message: string; readonly keyword?: string }> = []
  for (const item of inner.errors) {
    if (!isRecord(item) || typeof item.path !== 'string' || typeof item.message !== 'string') return undefined
    if (item.keyword !== undefined && typeof item.keyword !== 'string') return undefined
    errors.push({
      path: item.path,
      message: item.message,
      ...(item.keyword === undefined ? {} : { keyword: item.keyword }),
    })
  }
  return { missing: [...inner.missing], errors }
}

export function uiError(caught: unknown): LodestarUiError {
  if (caught instanceof LodestarError) {
    const details = caught.code === 'invalid_wait_input' ? invalidWaitInputDetails(caught.details) : undefined
    return {
      code: caught.code,
      message: caught.message,
      ...(details === undefined ? {} : { details }),
    }
  }
  if (caught instanceof Error) return { message: caught.message }
  return { message: String(caught) }
}

/**
 * N9 条目是会话历史与工具卡正文的持久来源；流式 delta 与 SSE 缓存都不在这里。
 */
export function projectEntries(entries: readonly SessionEntryView[]): ConversationProjection {
  const ordered = [...entries].sort((left, right) => left.seq - right.seq)
  const messages: LodestarMessage[] = []
  const calls: ToolHistoryCall[] = []
  const results: ToolHistoryResult[] = []

  for (const entry of ordered) {
    if (entry.kind === 'user_input') {
      messages.push({
        id: entry.id,
        role: 'user',
        text: entry.text,
        ...(entry.runId === undefined ? {} : { runId: entry.runId }),
        seq: entry.seq,
        createdAt: entry.createdAt,
        conversationId: entry.conversationId,
      })
      continue
    }
    if (entry.kind === 'assistant_message') {
      messages.push({
        id: entry.id,
        messageId: entry.id,
        role: 'assistant',
        text: entry.text,
        ...(entry.runId === undefined ? {} : { runId: entry.runId }),
        seq: entry.seq,
        createdAt: entry.createdAt,
        conversationId: entry.conversationId,
        toolCalls: entry.toolCalls,
      })
      for (const call of entry.toolCalls) {
        calls.push({
          operationId: call.operationId,
          ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }),
          toolName: call.toolName,
          toolKind: call.toolKind,
          arguments: call.arguments,
        })
      }
      continue
    }
    if (entry.kind === 'tool_result') {
      results.push({
        operationId: entry.operationId,
        status: entry.status,
        text: entry.text,
        truncated: entry.truncated,
        isError: entry.isError,
        ...(entry.code === undefined ? {} : { code: entry.code }),
        ...(entry.chart === undefined ? {} : { chart: entry.chart }),
      })
    }
  }

  return { messages, calls, results }
}

interface MutableToolState {
  id: string
  operationId: string
  toolName: string
  toolKind?: LodestarToolState['toolKind']
  status: LodestarToolState['status']
  outcome?: OperationView['outcome']
  inputVersion?: number
  argsSummary?: Readonly<Record<string, unknown>>
  arguments?: Readonly<Record<string, unknown>>
  waitId?: string
  waitStatus?: LodestarToolState['waitStatus']
  wait?: WaitView
  form?: LodestarToolState['form']
  expiresAt?: string
  createdAt?: string
  updatedAt?: string
  resultText?: string
  resultStatus?: LodestarToolState['resultStatus']
  resultIsError?: boolean
  resultTruncated?: boolean
  code?: string
  chart?: LodestarToolState['chart']
  summary?: string
  elapsedMs?: number
  waitMs?: number
}

/**
 * 真实 Operation 是工具执行状态的权威；N9 仅补充持久正文。
 * 只有工具调用、没有任何 Operation 或工具结果时，状态是 unknown，不得猜成 running 或 failed。
 */
export function buildToolStates(
  operations: readonly OperationView[],
  waits: readonly WaitView[],
  projection: Pick<ConversationProjection, 'calls' | 'results'>
): LodestarToolState[] {
  const states = new Map<string, MutableToolState>()

  for (const call of projection.calls) {
    states.set(call.operationId, {
      id: call.operationId,
      operationId: call.operationId,
      toolName: call.toolName,
      toolKind: call.toolKind,
      status: 'unknown',
      arguments: call.arguments,
    })
  }

  for (const result of projection.results) {
    const existing = states.get(result.operationId) ?? {
      id: result.operationId,
      operationId: result.operationId,
      toolName: result.operationId,
      status: result.status as LodestarToolState['status'],
    }
    existing.status = result.status as LodestarToolState['status']
    existing.resultText = result.text
    existing.resultStatus = result.status
    existing.resultIsError = result.isError
    existing.resultTruncated = result.truncated
    if (result.code !== undefined) existing.code = result.code
    if (result.chart !== undefined) existing.chart = result.chart
    states.set(result.operationId, existing)
  }

  for (const wait of waits) {
    const existing = states.get(wait.operationId)
    const state: MutableToolState =
      existing ??
      ({
        id: wait.operationId,
        operationId: wait.operationId,
        toolName: wait.toolName,
        status: wait.kind === 'input' ? 'awaiting_input' : 'awaiting_approval',
      } satisfies MutableToolState)
    state.toolName = wait.toolName
    state.status = state.outcome === undefined && existing === undefined ? (wait.kind === 'input' ? 'awaiting_input' : 'awaiting_approval') : state.status
    state.wait = wait
    state.waitStatus = wait.status
    state.waitId = wait.id
    state.inputVersion = wait.inputVersion
    state.expiresAt = wait.expiresAt
    state.createdAt = wait.createdAt
    if (wait.kind === 'approval') state.toolKind = wait.toolKind
    if (wait.kind === 'input' && wait.status === 'open') state.form = wait.form
    states.set(wait.operationId, state)
  }

  for (const operation of operations) {
    const existing = states.get(operation.id)
    const state: MutableToolState =
      existing ??
      ({
        id: operation.id,
        operationId: operation.id,
        toolName: operation.toolName,
        toolKind: operation.toolKind,
        status: operation.status,
      } satisfies MutableToolState)
    state.toolName = operation.toolName
    state.toolKind = operation.toolKind
    state.status = operation.status
    state.inputVersion = operation.inputVersion
    state.createdAt = operation.createdAt
    state.updatedAt = operation.updatedAt
    if (operation.argsSummary !== undefined) state.argsSummary = operation.argsSummary
    if (operation.waitId !== undefined) state.waitId = operation.waitId
    if (operation.outcome !== undefined) {
      state.outcome = operation.outcome
      if (operation.outcome.kind === 'failed') {
        state.code = operation.outcome.code
      } else if (operation.outcome.kind === 'unknown') {
        // unknown 保留独立状态与原因；绝不映射成 failed 的工具结果。
        state.status = 'unknown'
      } else if (operation.outcome.kind === 'succeeded' && operation.outcome.result !== undefined) {
        const result = operation.outcome.result
        if (result.summary !== undefined) state.summary = result.summary
        if (result.chart !== undefined) state.chart = result.chart
        if (result.elapsedMs !== undefined) state.elapsedMs = result.elapsedMs
        if (result.waitMs !== undefined) state.waitMs = result.waitMs
      }
    }
    states.set(operation.id, state)
  }

  return [...states.values()]
}
