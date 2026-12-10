import {
  CONFIRMATION_DECISIONS,
  type ConfirmationRecordKind,
  type ErrorCode,
  type Item,
  type ItemPayload,
  type ItemType,
  type SseEnvelope,
  type TaskStatus,
} from '@eosway/lodestar-spec'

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
  /**
   * 这一轮是「人对某条待批调用做了裁决」触发的：指向那条 `function_call` 条目。
   *
   * 有它就意味着**本轮没有新的用户输入**（`input` 是空的）：模型接着上一轮被打断的那次
   * 调用往下走，而不是回答一个新问题。
   */
  readonly triggerItemId?: string
  /** 被这次裁决中断的那一轮；从被触发的条目上抄下来，便于一次查询就串起因果。 */
  readonly previousRunId?: string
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

/**
 * 读条目的筛选：三者都可省，省略即「不筛」。
 *
 * `afterSeq` 是**游标**（只返回 `seq > afterSeq` 的），`limit` 是页大小，`types` 只在视图需要
 * 「仅 message」这类子集时才给——顺序始终按 `seq` 升序，排序不接受调用方指定。
 */
export interface ItemFilter {
  readonly afterSeq?: number
  readonly limit?: number
  readonly types?: readonly ItemType[]
}

/**
 * 条目的草稿：`seq`、`id`、`created_at` 由存储层铸，其余由调用方给。
 *
 * `role` 只在 `message` 上有意义、`callId` 只在 `function_call*` 上有意义，其余类型留空——
 * 这里不按 `type` 做判别联合：判别要靠 `type` 字面量，而草稿多半是运行期拼出来的。
 */
export interface ItemDraft {
  readonly conversationId: string
  /** 产生它的那一轮；`system` / `summary` 不是某一轮产生的，传 `null`。 */
  readonly runId: string | null
  readonly type: ItemType
  readonly role?: 'user' | 'assistant'
  readonly callId?: string
  readonly payload: ItemPayload
}

/**
 * 一次「等人批」的调用要落的条目。
 *
 * 与 `ItemDraft` 的区别：审批列在这里一次性定下来（`approval_status='pending'` 与截止时刻），
 * 而正常写入路径的条目审批列恒为空。合成一个草稿类型会让「这条到底在等人吗」变成调用方
 * 填不填字段的约定，而约定会漂。
 */
export interface ApprovalItemDraft {
  readonly conversationId: string
  /** 发起审批的那一轮；审批本身不属于未来那一轮。 */
  readonly runId: string
  /** pi 的调用 id，也就是 `function_call` 条目的 `call_id`。 */
  readonly callId: string
  readonly payload: ItemPayload
  /** 截止时刻（epoch ms）：过期由 sweeper 处理，这里只记下来。 */
  readonly expiresAt: number
}

/**
 * 一次审批裁决要做的整件事：改审批列 + 建这一轮 run。
 *
 * 合成一个方法与一个事务，是因为不变式 3 要求「裁决落地」与「续做那一轮存在」同时成立：
 * 先改列再建 run 的两段写法里，第二步失败会留下一条「已批准但没有 run」的条目，
 * 用户重试时会被告知「已经决定过了」却永远等不到续做。
 */
export interface ApprovalDecisionInput {
  readonly conversationId: string
  readonly itemId: string
  readonly decision: 'approve' | 'reject'
  readonly actorId: string
  /** 调用方先铸好：铸牌与写 run 要用同一个 id。 */
  readonly runId: string
  /** ISO 时刻。 */
  readonly now: string
}

export type ApprovalDecisionOutcome =
  | { readonly outcome: 'created' }
  | { readonly outcome: 'not_found' }
  /** 已经有人先决定了；`runId` 是当时建出来的那一轮（查得到才带）。 */
  | { readonly outcome: 'already_decided'; readonly runId?: string }

/**
 * 续做出来的那次调用的结果落库：`function_call_output` + 原 `function_call` 的 `completed_at`。
 *
 * 两条写必须同一个事务：只有 output 没有 `completed_at` 的条目在重放时会被当成「还在等结果」，
 * 而只有 `completed_at` 没有 output 的会变成一条没有正文的交换。
 */
export interface ApprovalOutputInput {
  readonly conversationId: string
  readonly runId: string
  /** 被续做的那条 `function_call` 条目。 */
  readonly itemId: string
  readonly callId: string
  readonly output: string
  readonly isError: boolean
  readonly truncated?: boolean
  readonly completedAt: string
}

/**
 * 到期裁决写回的结果正文：没有执行、也不会执行的那次调用，模型只能看到这一点。
 *
 * 与服务端确认链路的码同一套词表（`CONFIRMATION_EXPIRED`），不是这个文件自造的。
 */
export const EXPIRED_APPROVAL_OUTPUT = '{"ok":false,"code":"CONFIRMATION_EXPIRED"}'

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
  /**
   * 模型当轮**看到的**那段工具结果正文（clamp 之后、发进对话的那一份）。
   *
   * 与 `outputPayload` 不是一回事：后者是「这次调用看到了什么」，用于审计、只会按摘要/脱敏形态存在；
   * 这里是回放要原样喂回模型的那一段，所以既不做脱敏也不重新序列化——重新序列化等于换了一份文本。
   *
   * 缺省为 `undefined`：没注入 `ToolResultRecorder`、老行、或该次调用没有结果正文。
   */
  readonly modelVisibleText?: string
  /** `modelVisibleText` 的真实 UTF-8 字节数（不是字符数）；clamp 按字符切，多字节内容会大于字符数。 */
  readonly modelVisibleBytes?: number
  /** 这个正文是否被 clamp 截断过（**只**来自 clamp 的判定，不是这里再切一刀）。 */
  readonly modelVisibleTruncated?: boolean
  /**
   * 该次工具结果的结构投影（见 `ToolResultRecord.projection`）；缺省为 `undefined`（老行、没注入 recorder、
   * 或 runtime 那一侧还没给）。历史注入只认这一列，正文列不进历史。
   */
  readonly resultProjection?: ToolResultProjectionView
}

/** 按 `providerCallId` 回填模型可见正文的入参：一次工具调用 settle 之后由 runtime 回调。 */
/**
 * 工具结果的最小语义投影：只回答「对象是谁、结果几条」。
 *
 * 形状与 runtime 的 `ToolResultProjection` 逐字段相同，但**不 import 它的类型**——理由同
 * `HistoryStepView`：那条投影是 runtime 在 adapter 里从结构生成的，服务端只负责搬运与落库；
 * 少一条 import 就少一条「对方改形状把这边拖下水」的耦合，而形状对不上时读侧会整条丢掉（fail soft）。
 */
export interface ToolResultProjectionView {
  /**
   * `query` / `write`：按工具 manifest 的 kind 判，不按结果内容猜。
   *
   * 收成这两个字面量而不是 `string`：runtime 的 `ToolResultProjection` 就是这个联合，
   * 放宽成 `string` 会让 `HistoryStepView` 反过来 assign 不进 `HistoryTurn`（下一轮注入那头会红）。
   */
  readonly action: 'query' | 'write'
  /** 结果条数；给不出就不带这个键。 */
  readonly count?: number
  /** 指代锚点：runtime 侧已截到 64/32 字符、最多 5 个；这里原样搬，不再二次裁剪。 */
  readonly entities: readonly { readonly id: string; readonly name?: string }[]
}

export interface ToolResultRecord {
  readonly runId: string
  /**
   * 步 1 落下的那个 provider 调用 id。
   *
   * 用它而不是步号：步号是「第几次调用」，要靠顺序对齐；provider id 是那次调用本身的标识，
   * 重复回调、乱序回调都能落到同一行。
   */
  readonly providerCallId: string
  readonly text: string
  /** 真实 UTF-8 字节数，由调用方算好——这一列的意义就是「不经二次截断的实测值」。 */
  readonly bytes: number
  readonly truncated: boolean
  /**
   * 同一刻从结构生成的投影；没有就留空。
   *
   * **不许在这里补算**：投影的唯一来源是 adapter 那一刻的结构，回放时补算等于重新猜一遍。
   */
  readonly projection?: ToolResultProjectionView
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
  /**
   * 回填一次调用的模型可见正文（`UPDATE … WHERE run_id = ? AND provider_call_id = ?`）。
   *
   * 同一 `providerCallId` 重复回调**后到者覆盖**：runtime 那边只在 settle 之后回调一次，
   * 但重试/重复收口都可能再调一遍，覆盖比「只认第一次」更不容易留下半份数据。
   *
   * 找不到那一行（该 run 的审计行还没落、或 provider id 对不上）不抛错：这是旁路数据，
   * 回填失败不该把一次成功的 run 弄成 Failed。调用方可以自己 `toolInvocations` 复核。
   */
  recordToolResult(record: ToolResultRecord): Promise<void>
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
  /**
   * 写一条会话条目：`INSERT OR IGNORE`，返回**是否真的插入了**。
   *
   * 三条唯一约束（主键 `id`、`(conversation_id, seq)`、`(conversation_id, call_id)` 的
   * `function_call_output`）任一冲突都返回 `false` 而不是抛错：这是「半完成窗口可被下一次
   * tick 幂等补上」的前提（`06` §2.5 第 8 条）。调用方靠返回值区分「补上了」与「早就在了」。
   */
  appendItem(item: Item): Promise<boolean>
  /** 读条目：按 `seq` 升序，`afterSeq` 是游标，`limit` 是页大小。 */
  items(conversationId: string, filter?: ItemFilter): Promise<readonly Item[]>
  /** 按 `(conversationId, itemId)` 取一条：会话不匹配即 `undefined`（跨会话拿不到别人的条目）。 */
  itemById(conversationId: string, itemId: string): Promise<Item | undefined>
  /** 该会话里还在等审批的条目数：`POST /runs` 的 409 `conversation_busy` 与面板禁用同源。 */
  pendingApprovalCount(conversationId: string): Promise<number>
  /**
   * 写一条**草稿**条目：`seq` 与 `id` 由实现分配，调用方不知道也不该猜。
   *
   * 与 `appendItem` 的分工：后者接收完整记录、靠 `INSERT OR IGNORE` 做幂等补写（S5 的半完成
   * 窗口）；这条是正常写入路径，冲突就是真错误，所以它抛错而不是回 `false`。
   * 分配与插入在同一事务里（`BEGIN IMMEDIATE`），并发写不会撞 `(conversation_id, seq)`。
   */
  appendItemDraft(draft: ItemDraft): Promise<Item>
  /**
   * 落一条待审批的 `function_call`：`(conversationId, callId)` 上已有条目就只更新审批列。
   *
   * 「已存在」不是异常：同一个调用被重复请求（重放、或半完成窗口后的补写）时，
   * `(conversation_id, call_id)` 的唯一约束不允许插第二条，而现场要的是「这条还是在等人」，
   * 所以更新那两列并把原条目交回去。不新铸 `seq`，源序不动。
   */
  requestApproval(draft: ApprovalItemDraft): Promise<Item>
  /**
   * 建会话与写它的首条 `system` 条目，**同一事务**。
   *
   * 两件事必须同生同死：只有会话没有 `system` 会当场打破 `06` §2.5 不变式 1，而且之后
   * 没有任何一条路径能分辨「这条会话是忘了写 system」还是「system 被删了」，也就补不回来。
   */
  createConversationWithSystem(record: ConversationRecord, draft: ItemDraft): Promise<Item>
  /**
   * 落一次审批裁决并建出续做的那一轮，**同一事务**。
   *
   * 守卫顺序是判据的一部分：条目不存在（含「不是本会话的」「类型不是 `function_call`」）→
   * `not_found`；条件 `UPDATE`（`WHERE approval_status='pending'`）影响 0 行 → 已有人先决定，
   * 回查「由这条条目触发的那一轮」把它的 id 带回去，重试因此是幂等的（不变式 9）。
   *
   * 拒绝也要写 `approval_decided_at`/`approval_decided_by`（不变式 4）：那两列记的是
   * 「谁在什么时候拍过板」，与拍板的结果是什么无关。
   */
  decideApprovalAndCreateRun(input: ApprovalDecisionInput): Promise<ApprovalDecisionOutcome>
  /**
   * 续做出来的那次调用的结果：写 `function_call_output` 并给原 `function_call` 补 `completed_at`，
   * 同一事务。output 那条靠 `(conversation_id, call_id)` 唯一约束幂等（`INSERT OR IGNORE`）。
   */
  recordApprovalOutput(input: ApprovalOutputInput): Promise<boolean>
  /**
   * 把到期的待批条目收成 `expired`，并给每条补一条 `CONFIRMATION_EXPIRED` 结果。
   *
   * 每条条目一个事务：条件更新（`WHERE approval_status='pending'`）与结果写入同生同死。
   * 0 行改动说明别人已经定过（人批了、或另一个进程先扫到），那条整条跳过——
   * 「状态改了但没有结果」和「有结果但状态还是 pending」都是坏账，所以两者不拆开写。
   *
   * 返回这一轮真正收掉的条数。
   */
  expireDueApprovals(now: number): Promise<number>
}
