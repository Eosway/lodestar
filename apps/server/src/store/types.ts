import { type ConfirmationCard, type ErrorCode, type Item, type ItemPayload, type ItemType, type SseEnvelope, type TaskStatus } from '@eosway/lodestar-spec'

/** 一次 run 的最小持久化记录。 */
export interface RunRecord {
  readonly id: string
  /** 归属 actor：`runs` 是执行记录，按它限定可见性。 */
  readonly actorId: string
  readonly status: TaskStatus
  /** 这一轮用的模型名；审计与回溯用，装配层写入。 */
  readonly model?: string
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
   * 这一轮是「缺必填参数、等用户补字段」收的口：`true` 才落库（`needs_input = 1`），其余情况**不设键**。
   * 终态仍是 `completed`——它是模型该向用户追问的信号，不是失败。
   */
  readonly needsInput?: boolean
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

/**
 * 一轮的模型用量（`0.4.0` 包一部件①）。
 *
 * 四个 token 数可 `null`：上游网关不报某一项时**留 NULL 而不是 0**——0 是「报了，就是 0」
 * （例如缓存完全没命中），两者在评测里是不同的结论，混掉会让 cache 命中率永远偏低。
 *
 * `modelCalls` 必填：它是「这一轮真实发出了几次上游请求」，恒可知，也是这一行
 * 「记录过用量没有」的判据（NULL 即从未记录）。
 */
export interface RunUsage {
  readonly input: number | null
  readonly output: number | null
  readonly cacheRead: number | null
  readonly cacheWrite: number | null
  readonly modelCalls: number
}

/** 一次多轮会话。`title` 只给人看，服务端不解析它。 */
export interface ConversationRecord {
  readonly id: string
  /** 归属 actor：会话是私有的，`GET` 系列端点按它限定。 */
  readonly actorId: string
  readonly title?: string
  readonly createdAt: string
  readonly archivedAt?: string
}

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
 * 人填表 → 待批调用：一次写入两条条目（I2 幂等、M3 同生同死）。
 *
 * 为什么是一个存储方法而不是两次 `appendItemDraft`：两条必须同事务。
 * 只有 form 没有 call，面板上就会出现一张「提交成功、但从没发起过调用」的卡；
 * 只有 call 没有 form，则回放时看不出这次调用是人填表来的，也查不到原始值。
 */
export interface FormCallInput {
  readonly conversationId: string
  /** 还没有 run：批准时才建那一轮。 */
  readonly runId: null
  readonly tool: string
  /** 人填的原始值：**含敏感字段**，不进日志。 */
  readonly values: Record<string, unknown>
  /** 服务端生成的调用 id（客户端的同名入参必须被拒绝，I1）。 */
  readonly callId: string
  readonly summary?: string
  readonly card?: ConfirmationCard
  readonly expiresAt: number
  /**
   * 幂等键（`Idempotency-Key` 头）。
   *
   * 它**不是**幂等锚：锚是落库的 `source_item_id`。这里只用来在同一次提交被重发时
   * 找回既有条目——真正保证「不重复」的是 `(conversation_id, source_item_id)` 上的唯一索引，
   * 换一个进程、换一个 store 实例都成立（M2 就是用新实例验这一点的）。
   */
  readonly clientKey?: string
}

export interface FormCallResult {
  readonly formItem: Item
  readonly callItem: Item
  /** `false` 表示这次提交命中了既有条目（幂等重放），没有写新行。 */
  readonly created: boolean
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
  /**
   * 这次结果的错误码（`USER_REJECTED`、工具自己的码……）。
   *
   * 它落在条目 payload 的**顶层**（不是 `output` 那个 JSON 字符串内部）：面板只读顶层，
   * 靠它区分「人驳回的」与「工具失败」——两者都 `is_error: true`。
   * 没有确定的码时**省略这个键**，不要拿 `INTERNAL` 凑。
   */
  readonly code?: ErrorCode
  readonly truncated?: boolean
  readonly completedAt: string
}

/**
 * 到期裁决写回的结果正文：没有执行、也不会执行的那次调用，模型只能看到这一点。
 *
 * 与服务端确认链路的码同一套词表（`CONFIRMATION_EXPIRED`），不是这个文件自造的。
 */
export const EXPIRED_APPROVAL_OUTPUT = '{"ok":false,"code":"CONFIRMATION_EXPIRED"}'

/**
 * 被新的表单提交顶掉的待批调用写回的结果正文（同一会话里新提交生效时，旧的 pending 当场作废）。
 *
 * 与 `EXPIRED_APPROVAL_OUTPUT` 同形，但它不是「等到超时」——是「用户重新填写后被取代」，
 * 所以码不同（`CONFIRMATION_SUPERSEDED`）。它是条目输出文本（给模型看的那份）；同名码自 s9a 起
 * 也在 spec 的 `ERROR_CODES` 里（条目层结局码，`ERROR_HTTP_STATUS` 409），但不出现在任何 wire `error` 字面量里。
 */
export const SUPERSEDED_APPROVAL_OUTPUT = '{"ok":false,"code":"CONFIRMATION_SUPERSEDED"}'

export interface ConversationFilter {
  readonly actorId?: string
  readonly limit?: number
  /** 为真才把已归档的会话一起列出来；缺省只看未归档（与 `RunFilter` 同口径）。 */
  readonly includeArchived?: boolean
}

/**
 * 一轮没能正常收尾时，替它剩下的悬空调用补一条结果。
 *
 * 「悬空」＝这一 run 里有 `function_call` 条目、却永远等不到配对的 `function_call_output`
 * ——被中止的那次调用就是这种。不补的话，投影只能按「没有 output = 正在执行」画，
 * 历史里那次调用会永远转圈。
 */
export interface DanglingCloseOut {
  readonly conversationId: string
  readonly runId: string
  /** 写进 `output` 的那段 JSON 原文（`{"ok":false,"code":"RUN_CANCELLED"}` 这类）。 */
  readonly output: string
  /**
   * 条目层的中止码：只在「本轮被中止、根本没拿到结果」时给（`Cancelled`/`Expired`）。
   * `Failed` 不给——失败本身已在 run 上有错误码，再给条目一个含混的「中止码」会让
   * 「模型没看到结果」与「工具报了错」混成一件事。
   */
  readonly code?: ErrorCode
}

/**
 * 会话列表要的两个派生字段，一次聚合拿到（不许按行回查：列表最多 200 行）。
 *
 * `lastItemAt` 是 `MAX(items.created_at)`（epoch ms）；一条条目都没有时缺省，
 * 由调用方回落到会话自己的 `createdAt`——存储层不替它编时间。
 */
export interface ConversationActivity {
  /** 该会话里 `approval_status === 'pending'` 的条目数；0 是正常值，不是「没查到」。 */
  readonly pendingApprovalCount: number
  readonly lastItemAt?: number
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
  readonly actorId?: string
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

export interface RunStore {
  create(run: RunRecord): Promise<void>
  get(runId: string): Promise<RunRecord | undefined>
  list(filter?: RunFilter): Promise<readonly RunRecord[]>
  findByIdempotencyKey(actorId: string, key: string): Promise<RunRecord | undefined>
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
  finalize(runId: string, status: TaskStatus, patch?: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode' | 'needsInput'>>): Promise<boolean>
  /**
   * 写这一轮的用量（五列一起写）。
   *
   * 单独一个方法而不是塞进 `finalize` 的 patch：用量由 runner 在模型返回后算出，而终态由 hub
   * 收口时算——两者在不同的层，合并会把取消/超时/失败三条收口路径都拖进来（漏一条就「失败轮没有
   * token」，而且不会报错）。run 不存在时抛错：这一行本来就该在，写不进去说明接线错了。
   */
  recordUsage(runId: string, usage: RunUsage): Promise<void>
  /**
   * 读用量；从未记录过（`model_calls` 为 NULL）返回 `undefined`。
   *
   * 不并进 `RunRecord`：`runs` 的行映射（`rows.ts`）服务于列表与详情，而用量只有详情端点读一次；
   * 让它单独一条查询，比给每次 `list()` 都多带五个永远用不上的字段划算。
   */
  usage(runId: string): Promise<RunUsage | undefined>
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
  /** 建一个会话。`id` 是主键，重复写入抛错而不是静默覆盖（与 `create` 同口径）。 */
  createConversation(record: ConversationRecord): Promise<void>
  getConversation(conversationId: string): Promise<ConversationRecord | undefined>
  /**
   * 改会话标题：命中一行返回 `true`，会话不存在或不属于 `actorId` 返回 `false`（且不写）。
   *
   * 归属是写入判据的一部分，不是调用方的前置检查：`WHERE id = ? AND actor_id = ?` 一条语句里
   * 同时判「存在」与「归谁」，读与写之间会话被换主也不会越权改写。
   *
   * 只写照传进来的字符串（去空白与长度校验都在 HTTP 边界），存储层不再二次改写——
   * 两次规范化会在「用户按了改名但看到的还是旧标题」这种时候互相掩盖。
   */
  renameConversation(conversationId: string, title: string, actorId: string): Promise<boolean>
  /**
   * 归档 / 取消归档一个会话（软删：`archived_at` 有值即视为已删，列表默认过滤）。
   *
   * 返回是否命中了这一行。`actorId` 是**判据的一部分**：别人的会话一律改不动，
   * 与 `renameConversation` 的 `AND actor_id = ?` 同一口径——否则拿到 id 就能删别人的会话。
   */
  archiveConversation(conversationId: string, actorId: string, archived: boolean): Promise<boolean>
  /** 列会话：`actorId` 缺省列全部；按 `createdAt` 倒序，limit 默认 50、上限 200（与 `list` 同口径）。 */
  listConversations(filter?: ConversationFilter): Promise<readonly ConversationRecord[]>
  /**
   * 一批会话的派生字段：待批条数与该会话最后一条条目的时刻。
   *
   * 为什么是「一批」而不是「一个」：`GET /conversations` 一次最多返回 200 行，
   * 逐行回查就是 N+1。实现必须用一条 `GROUP BY` 聚合（sqlite）或一次内存遍历（memory），
   * 传进来的 id 里查不到条目的那些**不出现在返回值里**（调用方按「没有条目」处理）。
   */
  conversationActivity(conversationIds: readonly string[]): Promise<ReadonlyMap<string, ConversationActivity>>
  /**
   * 给这一 run 里所有悬空的 `function_call` 补一条 `function_call_output`，返回**这次真的写进去的**。
   *
   * 三条约束：
   * - **幂等**：已有 output 的调用先查出来跳过，不靠唯一索引抛错来兜（同一 run 收口两次
   *   不该多出条目，也不该往外抛）；
   * - **只补没结果的**：真跑过并有结果的调用一个字节都不动；
   * - 一次事务写完，调用方（hub）在写终态**之前**调它，这样任何看见终态的人读 items
   *   都能看到已收口的调用。
   */
  closeDanglingCalls(input: DanglingCloseOut): Promise<readonly Item[]>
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
   * 人填表 → 待批调用：**同一事务**写两条条目，`seq` 连续（form 在前、call 在后）。
   *
   * - `form_submission` 条目 `run_id=null`（还没有 run），`payload={tool, values}`；
   * - `function_call` 条目 `approval_status='pending'`、`source_item_id` 指向前者；
   * - 同一会话里已有 `clientKey` 对应的条目 → 不写新行，返回既有两条且 `created:false`。
   *
   * 「两条要么都写、要么都不写」是这方法存在的理由：分两次写时第二步失败会留下孤立的
   * 提交条目（用户看到「已提交」却永远不会有人批），而事后没有任何信号能把它补回来。
   */
  createFormCall(input: FormCallInput): Promise<FormCallResult>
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
