import type { ErrorCode } from './errors.js'
import type { ToolKind } from './kind.js'
import type { TaskStatus } from './status.js'

/**
 * SSE 事件协议。
 *
 * 兼容约束：客户端按空行切分、只取单行 data、把 event: ping 当心跳。
 * 因此每条事件只有一行 data，事件类型放在 JSON 内。
 */

export const SSE_PROTOCOL_VERSION = 1

export const SSE_EVENT_TYPES = [
  'run.start',
  'message.delta',
  'message.end',
  'tool.start',
  'tool.end',
  'task.update',
  'approval.required',
  'ui.navigate',
  'error',
  'run.end',
] as const

export type SseEventType = (typeof SSE_EVENT_TYPES)[number]

export interface SseEnvelope<T = unknown> {
  v: typeof SSE_PROTOCOL_VERSION
  seq: number
  runId: string
  taskId?: string
  type: SseEventType
  at: string
  payload: T
}

export interface MessageDeltaPayload {
  text: string
}

export interface ToolStartPayload {
  toolCallId?: string
  toolName: string
  kind?: ToolKind
  argsSummary?: Record<string, unknown>
}

export interface ToolEndPayload {
  toolCallId?: string
  toolName: string
  ok: boolean
  elapsedMs?: number
  /** 仅失败时出现：失败码，省掉回查审计表那一步。 */
  code?: ErrorCode
  /** 仅失败时出现：短原因，与审计记录里的 `reason` 同源。 */
  reason?: string
  resultSummary?: string
}

export interface TaskUpdatePayload {
  status: TaskStatus
  statusReason?: string
  progress?: {
    total: number
    done: number
    failed: number
    skipped: number
  }
}

export interface ApprovalRequiredPayload {
  tokenId: string
  summary: string
  planVersion: number
  targetCount?: number
  expiresAt: string
}

/** 页面跳转指令；由前端执行，运行时只下发。 */
export interface UiNavigatePayload {
  route: string
  params?: Record<string, string | number>
}

export interface ErrorPayload {
  code: ErrorCode
  message: string
  retryable: boolean
}

export const RUN_END_STATUSES = ['completed', 'failed', 'cancelled', 'expired'] as const

export type RunEndStatus = (typeof RUN_END_STATUSES)[number]

export interface RunStartPayload {
  conversationId: string
  actor?: { id: string; name?: string }
}

export interface RunEndPayload {
  status: RunEndStatus
  answer?: string
}

export interface SsePayloadMap {
  'run.start': RunStartPayload
  'message.delta': MessageDeltaPayload
  'message.end': MessageDeltaPayload
  'tool.start': ToolStartPayload
  'tool.end': ToolEndPayload
  'task.update': TaskUpdatePayload
  'approval.required': ApprovalRequiredPayload
  'ui.navigate': UiNavigatePayload
  error: ErrorPayload
  'run.end': RunEndPayload
}

export type LodestarEvent = {
  [K in keyof SsePayloadMap]: SseEnvelope<SsePayloadMap[K]> & { type: K }
}[keyof SsePayloadMap]
