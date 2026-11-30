import type { ErrorCode, SseEventType, TaskStatus } from '@eosway/lodestar-spec'

/** 一次 run 的最小持久化记录。 */
export interface RunRecord {
  readonly id: string
  readonly ownerId: string
  readonly ownerName?: string
  readonly status: TaskStatus
  readonly input: string
  readonly createdAt: string
  readonly startedAt?: string
  readonly endedAt?: string
  readonly errorCode?: ErrorCode
}

/** 已持久化的 SSE 事件；v 字段由协议版本统一补齐。 */
export interface RunEventRecord {
  readonly runId: string
  readonly seq: number
  readonly type: SseEventType
  readonly at: string
  readonly payload: unknown
}

/** 工具调用记录；一次失败重试会产生多条。 */
export interface ToolInvocationRecord {
  readonly id: string
  readonly runId: string
  readonly tool: string
  readonly argsHash: string
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly actorId?: string
  readonly actorName?: string
  readonly riskLevel?: string
  readonly reason?: string
  readonly httpStatus?: number
  readonly elapsedMs: number
  readonly createdAt: string
}

export interface RunFilter {
  readonly ownerId?: string
  readonly status?: TaskStatus
  readonly limit?: number
}

export interface RunStore {
  create(run: RunRecord): Promise<void>
  get(runId: string): Promise<RunRecord | undefined>
  list(filter?: RunFilter): Promise<readonly RunRecord[]>
  updateStatus(runId: string, status: TaskStatus, patch?: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>>): Promise<RunRecord>
  appendEvent(event: RunEventRecord): Promise<void>
  events(runId: string, afterSeq?: number): Promise<readonly RunEventRecord[]>
  appendToolInvocation(record: ToolInvocationRecord): Promise<void>
  toolInvocations(runId: string): Promise<readonly ToolInvocationRecord[]>
}
