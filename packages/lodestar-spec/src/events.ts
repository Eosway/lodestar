import type { ErrorCode } from './errors.js'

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
  toolName: string
  kind: string
  argsSummary?: Record<string, unknown>
}

export interface ToolEndPayload {
  toolName: string
  ok: boolean
  elapsedMs?: number
  resultSummary?: string
}

export interface TaskUpdatePayload {
  status: string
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

export interface RunEndPayload {
  status: string
  answer?: string
}
