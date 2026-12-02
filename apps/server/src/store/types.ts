import type { ErrorCode, SseEventType, TaskStatus } from '@eosway/lodestar-spec'

/** 一次 run 的最小持久化记录。 */
export interface RunRecord {
  readonly id: string
  /** 任务标识；第一阶段与 id 相同，独立保留以便后续 Task 1:N Run。 */
  readonly taskId: string
  readonly ownerId: string
  readonly ownerName?: string
  readonly status: TaskStatus
  readonly input: string
  readonly createdAt: string
  readonly startedAt?: string
  readonly endedAt?: string
  readonly errorCode?: ErrorCode
  /** 提交层幂等键；同 owner 下唯一。 */
  readonly idempotencyKey?: string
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
  readonly taskId?: string
  /** run 内的调用序号，从 1 开始。 */
  readonly stepIndex: number
  /** 步骤目的；第一阶段固定为 unknown。 */
  readonly purpose?: string
  /** 工具来源能力集与版本。 */
  readonly capset?: string
  readonly capsetVersion?: string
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

/** 审计查询条件；`ok` 与 `tool` 服务端过滤，`limit/offset` 用于分页。 */
export interface InvocationFilter {
  readonly tool?: string
  readonly ok?: boolean
  readonly limit?: number
  readonly offset?: number
}

export interface RunStore {
  create(run: RunRecord): Promise<void>
  get(runId: string): Promise<RunRecord | undefined>
  list(filter?: RunFilter): Promise<readonly RunRecord[]>
  findByIdempotencyKey(ownerId: string, key: string): Promise<RunRecord | undefined>
  updateStatus(runId: string, status: TaskStatus, patch?: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>>): Promise<RunRecord>
  /**
   * 写终态：仅当当前状态不是终态时生效，返回是否真的写入。
   * 判定与写入在同一条语句（或同一段同步代码）内完成，保证终态只写一次。
   * patch 里未传的字段保持库里原值；run 不存在时抛错而不是静默返回 false。
   */
  finalize(runId: string, status: TaskStatus, patch?: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>>): Promise<boolean>
  appendEvent(event: RunEventRecord): Promise<void>
  events(runId: string, afterSeq?: number, limit?: number): Promise<readonly RunEventRecord[]>
  appendToolInvocation(record: ToolInvocationRecord): Promise<void>
  toolInvocations(runId: string, filter?: InvocationFilter): Promise<readonly ToolInvocationRecord[]>
  countInvocations(runId: string, filter?: Pick<InvocationFilter, 'tool' | 'ok'>): Promise<number>
  /** 删除创建时间早于 `before` 的 run 及其事件、调用记录，返回删除的 run 数。 */
  prune(before: string): Promise<number>
}
