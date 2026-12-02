import type { ErrorCode, SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'

export interface RunSummary {
  readonly id: string
  readonly taskId?: string
  readonly ownerId: string
  readonly ownerName?: string
  readonly status: TaskStatus
  readonly input: string
  readonly createdAt: string
  readonly startedAt?: string
  readonly endedAt?: string
  readonly errorCode?: ErrorCode
}

export interface ToolInvocationSummary {
  readonly id: string
  readonly runId: string
  readonly taskId?: string
  readonly stepIndex?: number
  readonly purpose?: string
  readonly capset?: string
  readonly capsetVersion?: string
  readonly tool: string
  readonly argsHash: string
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly elapsedMs: number
  readonly createdAt: string
}

export interface RunDetail {
  readonly run: RunSummary
  readonly invocations: readonly ToolInvocationSummary[]
}

export interface EventQuery {
  readonly after?: number
  readonly limit?: number
}

/**
 * 历史事件（`GET /runs/:runId/events/history` 的 `items`）。
 *
 * 字段与 SSE 帧同源（都从 spec 的 `SseEnvelope` 派生），但历史记录**没有**协议版本 `v`，
 * 也没有 SSE 帧里可选的 `taskId`：服务端返回的是持久化记录，`v` 只在实时流上补齐。
 */
export type RunEventItem = Pick<SseEnvelope, 'runId' | 'seq' | 'type' | 'at' | 'payload'>

export interface EventPage {
  readonly items: readonly RunEventItem[]
  readonly nextAfter: number | null
  /**
   * run 的权威状态（库里 `runs.status`）。
   *
   * `nextAfter === null && isTerminal(status)` → 不会再有新事件；
   * `nextAfter === null && !isTerminal(status)` → 当前页已到最新，后续事件仍会产生。
   */
  readonly status: TaskStatus
}

export interface InvocationQuery {
  readonly tool?: string
  readonly ok?: boolean
  readonly limit?: number
  readonly offset?: number
}

export interface InvocationPage {
  readonly items: readonly ToolInvocationSummary[]
  readonly total: number
}

export interface RunListFilter {
  readonly status?: TaskStatus
  readonly limit?: number
}

export interface RunListResponse {
  readonly items: readonly RunSummary[]
}

export interface CreateRunResponse {
  readonly runId: string
  /** 命中提交层幂等键时返回 true，此时 runId 是已有任务。 */
  readonly replayed?: boolean
}

export type HeaderProvider = () => HeadersInit | Promise<HeadersInit>

export interface RequestOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface CreateRunOptions extends RequestOptions {
  readonly idempotencyKey?: string
}

export interface LodestarClientOptions {
  readonly baseUrl: string
  readonly headers?: HeaderProvider
  readonly fetch?: typeof fetch
}

export interface ReconnectOptions {
  readonly maxAttempts?: number
  readonly initialDelayMs?: number
  readonly maxDelayMs?: number
}

export interface SubscribeEventsOptions {
  readonly signal?: AbortSignal
  readonly lastEventId?: string | number
  readonly onEvent: (event: SseEnvelope) => void
  readonly onEnd?: () => void
  /** 默认关闭；开启后在可重试错误/提前 EOF 时携带 Last-Event-ID 重连。 */
  readonly reconnect?: boolean | ReconnectOptions
}
