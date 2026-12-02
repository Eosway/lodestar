import type { ErrorCode, SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'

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

/**
 * 已持久化的 SSE 事件。
 *
 * 从 `SseEnvelope` 派生而不是另写一份字段表：与线上形状的差别**只有**协议版本 `v`
 * 与 SSE 帧可选的 `taskId`。这样「历史记录」与「SSE 帧」不可能各改各的而后悄悄漂移。
 */
export type RunEventRecord = Omit<SseEnvelope, 'v' | 'taskId'>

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

/** 审计分页：`total` 是本页同一快照下的匹配总数，不会出现「本页 3 条、总数 4 条」。 */
export interface InvocationPage {
  readonly items: readonly ToolInvocationRecord[]
  readonly total: number
}

export interface RunStore {
  create(run: RunRecord): Promise<void>
  get(runId: string): Promise<RunRecord | undefined>
  list(filter?: RunFilter): Promise<readonly RunRecord[]>
  findByIdempotencyKey(ownerId: string, key: string): Promise<RunRecord | undefined>
  /**
   * 改状态：已终态的 run 不可回退（判定与写入必须原子，不得先读后全量覆盖）。
   * 目标状态本身可以是终态，但写终态应优先走 `finalize`（「终态只写一次」的唯一入口）。
   * 命中 0 行时两种原因要分开：run 不存在抛 `run 不存在：<id>`，已是终态抛 `RunAlreadyTerminalError`。
   * patch 里未传的字段保持库里原值。
   *
   * 返回 `void`：写入成功即完成，本方法不再回读。需要结果就自己再 `get` 一次——
   * 回读失败若被塞进写入路径，就成了「写成功却报写失败」，会把成功的 run 收口成 Failed。
   */
  updateStatus(runId: string, status: TaskStatus, patch?: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>>): Promise<void>
  /**
   * 写终态：仅当当前状态不是终态时生效，返回是否真的写入。
   * 判定与写入在同一条语句（或同一段同步代码）内完成，保证终态只写一次。
   * patch 里未传的字段保持库里原值；run 不存在时抛错而不是静默返回 false。
   */
  finalize(runId: string, status: TaskStatus, patch?: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>>): Promise<boolean>
  appendEvent(event: RunEventRecord): Promise<void>
  events(runId: string, afterSeq?: number, limit?: number): Promise<readonly RunEventRecord[]>
  appendToolInvocation(record: ToolInvocationRecord): Promise<void>
  /** 不分页的原始列表，仅供内部（错误码回溯、详情端点）使用。 */
  toolInvocations(runId: string, filter?: InvocationFilter): Promise<readonly ToolInvocationRecord[]>
  /** 不分页的匹配条数；与 `toolInvocations` 是两次独立查询，分页端点请用 `invocationsPage`。 */
  countInvocations(runId: string, filter?: Pick<InvocationFilter, 'tool' | 'ok'>): Promise<number>
  /**
   * 审计分页：`items` 与 `total` 必须来自同一快照。
   * 实现不得用「先查 items 再查 count」拼出来，否则并发写入时两者会对不上。
   */
  invocationsPage(runId: string, filter?: InvocationFilter): Promise<InvocationPage>
  /** 删除创建时间早于 `before` 的 run 及其事件、调用记录，返回删除的 run 数。 */
  prune(before: string): Promise<number>
}
