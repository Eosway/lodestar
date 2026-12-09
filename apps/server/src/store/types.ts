import { CONFIRMATION_DECISIONS, type ConfirmationRecordKind, type ErrorCode, type SseEnvelope, type TaskStatus } from '@eosway/lodestar-spec'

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
  /**
   * 这一轮所属的会话；缺省表示独立提交（历史里没有它的位置）。
   *
   * 「不传就自动建会话」是刻意不做的：会话由服务端铸 id、由客户端显式续接，
   * run 与 session 的对应关系必须能从请求里看出来，不能靠推断。
   */
  readonly conversationId?: string
  /** 归档时间；有值即已逻辑删除。行仍在（详情与审计可读），但事件已清理、列表默认不展示。 */
  readonly archivedAt?: string
}

/** 会话消息的角色。只有「人说的」与「助手说的」：工具调用不是一轮对话的内容。 */
export const MESSAGE_ROLES = ['user', 'assistant'] as const

export type MessageRole = (typeof MESSAGE_ROLES)[number]

/** 一次多轮会话。`title` 只给人看，服务端不解析它。 */
export interface ConversationRecord {
  readonly id: string
  /** 归属 actor：会话是私有的，`GET` 系列端点按它限定。 */
  readonly actorId: string
  readonly title?: string
  readonly createdAt: string
  readonly archivedAt?: string
}

/** 会话里的一条消息；`seq` 是会话内序号（从 1 开始），与 run 内的事件序号同构。 */
export interface ConversationMessageRecord {
  readonly conversationId: string
  readonly seq: number
  readonly role: MessageRole
  readonly content: string
  /** 产出这一轮的 run；**溯源指针**而不是归属关系——消息属于会话，不随 run 归档消失。 */
  readonly runId?: string
  readonly createdAt: string
}

/** 写消息的草稿：`seq` 由存储层连续分配，调用方不知道也不该猜。 */
export type ConversationMessageDraft = Omit<ConversationMessageRecord, 'seq' | 'conversationId'>

export interface ConversationFilter {
  readonly actorId?: string
  readonly limit?: number
  /** 为真才把已归档的会话一起列出来；缺省只看未归档（与 `RunFilter` 同口径）。 */
  readonly includeArchived?: boolean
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
  /**
   * `audit.logInput: true` 时落下的**脱敏后**入参；缺省为 `undefined`（该工具不记入参，或该行是老数据）。
   *
   * 存储层是 TEXT 列（JSON 文本），读回时坏 JSON / 空串一律降级为 `undefined`：一行脏数据不该让整页 500。
   * `truncated` 缺失（老行）按 `false` 处理。
   */
  readonly inputPayload?: { readonly value: unknown; readonly truncated: boolean }
  /** `audit.logOutput !== false` 时落下的输出：`summary` 给 `{ keys, bytes, keysTruncated }`，`full` 给脱敏值。 */
  readonly outputPayload?: { readonly mode: 'summary' | 'full'; readonly value: unknown; readonly truncated: boolean }
  /**
   * provider 给这次调用的 id（pi 的 `toolCallId`）。
   *
   * 与同 run 事件流里 `tool.start` / `tool.end` 的 `toolCallId` **同源**：回放要拿它把
   * `function_call` 与 `function_call_output` 配起来，所以这个值必须是上游给的那一个，
   * 不能在存储侧另造（步号顶替会让回放拼出两条互不相认的消息）。
   *
   * 缺省为 `undefined`：老行没有这一列，直接调 `runTool` 的嵌入方也没有 provider id。
   */
  readonly providerCallId?: string
}

export interface RunFilter {
  readonly ownerId?: string
  readonly status?: TaskStatus
  readonly limit?: number
  /** 为真才把已归档的 run 一起列出来；缺省只看未归档。 */
  readonly includeArchived?: boolean
  /**
   * 只列尚未收口的 run（`status` 不在终态集合里）。
   *
   * 专供 `reconcile` 这类「找出还没写终态的 run」的场景：归档只打标记、行只增不减，
   * 靠「最新 N 条」的窗口翻页永远够不到最早卡住的那条。
   */
  readonly nonTerminal?: boolean
  /**
   * 排除这些 run id。
   *
   * `reconcile` 用它把**本进程正在跑**的 run 排除在「没收口的孤儿」之外：
   * 进程内的 run 有自己的 `AbortController` 与 `run.end` 收口路径，被对账判死会得到
   * 「库里 Failed、内存 Running、一条 run.end 都没有」的三方不一致。
   * 排除必须发生在查询里而不是取回后 `continue`——被跳过的行仍占着 `nonTerminal` 页，
   * 会跑满分页上限并打一条假告警。
   */
  readonly excludeIds?: readonly string[]
}

/** 清理选项。 */
export interface PruneOptions {
  /** 为真才连非终态 run 一起归档：会丢掉仍在执行的 run 的上下文，脚本必须二次确认。 */
  readonly includeActive?: boolean
}

/** 清理结果；`tool_invocations` 不在其中，审计记录一律保留。 */
export interface PruneResult {
  readonly archivedRuns: number
  readonly deletedEvents: number
}

/** dry-run 计划：与 `prune` 同一判据的只读估算，不写库。 */
export interface PrunePlan {
  readonly runs: number
  readonly events: number
  readonly byStatus: Partial<Record<TaskStatus, number>>
  /** `includeActive` 会放行的非终态 run；未传该选项时为空数组。 */
  readonly activeRuns: readonly { readonly id: string; readonly status: TaskStatus }[]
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

/**
 * 人工确认的裁决词表：**唯一真相源在 `@eosway/lodestar-spec`**（`spec/src/confirmation.ts`），这里只转出，不再手写。
 *
 * 词表分两套，混用就会把旧词重新变成可写值：
 * - 写侧 {@link ConfirmationWriteDecision} = spec 的 `CONFIRMATION_DECISIONS` 三值（`confirm`/`reject`/`expired`），
 *   `expired` 只能由服务端在超时时写入；
 * - 读侧 {@link ConfirmationDecisionKind} = spec 的 `ConfirmationRecordKind` 五值，多出 0.2.x 旧行里的
 *   `comment`/`cancel`——已经落库的行读不出来就会在界面上变成「未知结论」。
 */
export { CONFIRMATION_DECISIONS }

/** 写库参数：今天的三个写词。旧行的 `comment`/`cancel` 不是可写值，写入口不许接受。 */
export type ConfirmationWriteDecision = (typeof CONFIRMATION_DECISIONS)[number]

/** 读库返回：记录全集五值（写词表 + 只读旧词）。 */
export type ConfirmationDecisionKind = ConfirmationRecordKind

/**
 * 一次「等待确认」的持久化记录。
 *
 * 落库不是为了回放（令牌本身无状态、可自证），而是为了让「谁在等、等多久、结果如何」
 * 能在重启后仍然可查：进程如果在等待期间挂掉，这行就是那条悬空的证据。
 */
export interface ConfirmationRecord {
  readonly id: string
  readonly runId: string
  /** run 内的调用序号；与审计记录、令牌绑定用的是同一个数。 */
  readonly stepIndex: number
  readonly tool: string
  readonly argsHash: string
  readonly actorId: string
  readonly riskLevel: string
  /** 给人看的一句话；`summaryTemplate` 渲染结果或 `tool` 加参数摘要。 */
  readonly summary?: string
  /**
   * 发起这次确认时的入参快照，**已脱敏**（与审计 `inputPayload` 同口径）。
   *
   * 留着它是为了在进程崩溃或长时间等待后仍能回答「模型当时想写什么」——
   * 等待期间那次调用还没有 `tool_invocations` 行（行是返回后才写的）。
   */
  readonly argsRedacted?: unknown
  readonly requestedAt: string
  readonly expiresAt: string
  readonly decidedAt?: string
  readonly decision?: ConfirmationDecisionKind
  /** 令牌被真正拿去做那次调用时打的时间；只用于事后判断「确认过但没用上」。 */
  readonly consumedAt?: string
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
  /**
   * 逻辑删除：给创建时间早于 `before` 的 run 打 `archived_at`，并删掉这些 run 的事件。
   *
   * - 只标记，不删 `runs` 行，也不删 `tool_invocations`：审计是这条记录的持续价值，删了就无法回溯；
   * - 默认只归档 `TERMINAL_STATUSES`，非终态 run 要显式传 `includeActive`；
   * - 已归档的 run 不在候选集里，重复调用是幂等的（第二次 `archivedRuns` 为 0）。
   */
  prune(before: string, options?: PruneOptions): Promise<PruneResult>
  /** 与 `prune` 同一判据的只读计数，供 dry-run 先看影响面。 */
  prunePlan(before: string, options?: PruneOptions): Promise<PrunePlan>
  /** 记一条等待确认；`id` 是主键，重复写入应抛错而不是覆盖已有裁决。 */
  createConfirmation(record: ConfirmationRecord): Promise<void>
  /**
   * 按 id 取**尚未裁决**的那行；已裁决（含超时）或不存在都返回 `undefined`。
   *
   * 「尚未裁决」不等于「仍在等待」：run 被取消时这张卡不会补写裁决（取消不是人的处置），
   * 于是它会一直停在未裁决状态——那行仍会被这个方法返回，但它永远不会有人等。
   * 调用方判断「还有人在等」要看 run 是否还活着，不能只看这个方法有没有返回记录。
   */
  pendingConfirmationById(confirmationId: string): Promise<ConfirmationRecord | undefined>
  /** 列出某个 run 里还没裁决的确认，按请求时间升序。 */
  listPendingConfirmations(runId: string): Promise<readonly ConfirmationRecord[]>
  /**
   * 写裁决：仅当该行尚未裁决时生效（判定与写入同一条语句）。
   *
   * 返回写入后的行与是否真的写入：`applied=false` 且 `record` 有值＝别人先裁决了，
   * 调用方据此回 409 并告诉用户「已经确认过/已过期」，而不是把它当成成功。
   * 入参用 {@link ConfirmationWriteDecision}（三值）：`comment`/`cancel` 是只读旧词，写不进来。
   */
  decideConfirmation(
    confirmationId: string,
    decision: ConfirmationWriteDecision,
    decidedAt: string
  ): Promise<{ readonly applied: boolean; readonly record?: ConfirmationRecord }>
  /** 标记令牌已被使用；同一确认只应该被消费一次，重复消费返回 `false`。 */
  consumeConfirmation(confirmationId: string, consumedAt: string): Promise<boolean>
  /** 建一个会话。`id` 是主键，重复写入抛错而不是静默覆盖（与 `create` 同口径）。 */
  createConversation(record: ConversationRecord): Promise<void>
  getConversation(conversationId: string): Promise<ConversationRecord | undefined>
  /** 列会话：`actorId` 缺省列全部；按 `createdAt` 倒序，limit 默认 50、上限 200（与 `list` 同口径）。 */
  listConversations(filter?: ConversationFilter): Promise<readonly ConversationRecord[]>
  /**
   * 追加消息：`seq` 由实现连续分配（`MAX(seq)+1`），多条一次写入要么全落要么全不落。
   *
   * 会话不存在时抛 `会话不存在：<id>`——消息不能挂在一个不存在的会话上，
   * 这与「run 不存在就拒绝写事件」是同一条约束。返回带 `seq` 的已写入记录。
   */
  appendMessages(conversationId: string, messages: readonly ConversationMessageDraft[]): Promise<readonly ConversationMessageRecord[]>
  /** 读会话消息：只返回 `seq > afterSeq` 的，按 seq 升序。 */
  conversationMessages(conversationId: string, afterSeq?: number, limit?: number): Promise<readonly ConversationMessageRecord[]>
  /**
   * 该会话里**尚未收口**的 run，按 `createdAt` 升序取第一条；没有则 `undefined`。
   *
   * 它是「一个会话同时最多一轮」的判据来源：sqlite 靠部分唯一索引兜底，内存实现靠查询，
   * 两者因此给出同一个答案。已归档不影响判定——归档只打标记，行仍能继续跑。
   */
  findActiveRunByConversation(conversationId: string): Promise<RunRecord | undefined>
}
