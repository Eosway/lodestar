import type { ConfirmationRequiredPayload, ErrorCode, Item, ItemPayload, RouteHint, SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'

/**
 * `GET /capabilities` 的响应形状（含诊断）。
 *
 * 形状定义在 spec：它过线、服务端与 client 必须说的是同一份。这里只做转出，不给第二份定义——
 * 两份定义迟早会漂移，而漂移的表现是「面板拿到的字段永远不出现」，没有任何测试会红。
 */
export type { CapabilitiesView, CapabilityToolView, CapsetDiagnosticView, WithheldCapabilityView } from '@eosway/lodestar-spec'

/**
 * 会话条目的形状，原样转出 spec（`packages/lodestar-spec/src/items.ts`）。
 *
 * 不在这里给第二份定义：条目是**存储行**的形状，过线时由 spec 的 `parseItem` 逐字段校验，
 * client 再写一份 interface 只会让两份定义各自漂移，而漂移的表现是「某个字段永远读不到」。
 * 注意 `ItemPayload` 是扁平联合、不是判别联合——`item.type` 收窄不了 `payload`（spec 有明写）。
 */
export type { ApprovalStatus, Item, ItemPayload, ItemType } from '@eosway/lodestar-spec'

/**
 * 几种载荷的窄类型，全部由 spec 的 `ItemPayload` 用 `Extract`/`Pick` **推**出来，不重写任何字段。
 *
 * 用途是读侧映射：拿到 `item.payload`（扁平联合）后，按 `item.type` 自己分支，再把载荷断言成
 * 对应别名即可拿到该类型的字段。别名只是把 `Extract` 的条件写在一处，字段真源仍在 spec。
 *
 * - `FunctionCallPayload`：条件 `{ arguments: string }`。只有 function_call 成员有必需的
 *   `arguments`，其余成员缺这个键 → 不会被选中。
 * - `FunctionCallOutputPayload`：条件 `{ output: string }`。同理只命中 function_call_output。
 * - `MessagePayload`：条件 `{ content: string }` 会同时命中 system / summary（它们的 `content`
 *   也是 string，多出来的键不阻碍可赋值性），所以再 `Pick<'content'>` 收成一个 `{ content: string }`。
 */
export type FunctionCallPayload = Extract<ItemPayload, { arguments: string }>

export type FunctionCallOutputPayload = Extract<ItemPayload, { output: string }>

export type MessagePayload = Pick<Extract<ItemPayload, { content: string }>, 'content'>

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
  /**
   * 归档时间（ISO 字符串）。
   *
   * **未归档时服务端会省略该键**：库里是 `archived_at TEXT` 且映射成 `string | undefined`，
   * JSON 序列化把 `undefined` 整个丢掉，所以线上拿到的对象里根本没有 `archivedAt`（不是 `null`）。
   * 判归档请写 `archivedAt !== undefined`，不要写 `=== null`。
   */
  readonly archivedAt?: string
}

export interface ToolInvocationSummary {
  readonly id: string
  readonly runId: string
  readonly taskId?: string
  readonly stepIndex?: number
  readonly capset?: string
  readonly capsetVersion?: string
  readonly tool: string
  readonly argsHash: string
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly elapsedMs: number
  readonly createdAt: string
  /** 脱敏后的工具入参；只有工具声明了 `audit.logInput: true` 才有。`truncated` 表示已退化成 JSON 字符串。 */
  readonly inputPayload?: { readonly value: unknown; readonly truncated: boolean }
  /**
   * 输出载荷：`summary` 是 `{ keys, bytes, keysTruncated }`，`full` 是脱敏值；只有声明了
   * `audit.logOutput` 才有。`keys` 最多 32 个、`keysTruncated` 表示被截过、`bytes` 恒为原文体积。
   * 新写入的行总是带 `keysTruncated`；本字段引入之前落库的老行没有它，按「未截断」读。
   */
  readonly outputPayload?: { readonly mode: 'summary' | 'full'; readonly value: unknown; readonly truncated: boolean }
}

export interface RunDetail {
  readonly run: RunSummary
  /**
   * 该 run 已归档：`runs.archived_at` 有值，事件已被清理。
   *
   * 服务端 `GET /runs/:runId` 对归档 run **仍返回 200**（刻意保留，供客户端校正终态），但
   * `GET /runs/:runId/events`（含 `/events/history`）会返回 404 `run_archived`。
   *
   * 必填：该端点**总是**返回这个布尔（`archived: run.archivedAt !== undefined`），标可选等于撒谎。
   */
  readonly archived: boolean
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
  /**
   * 是否连已归档的 run 一起列出。服务端默认**不含**归档行；不传与传 `false` 等价（向后兼容）。
   * 线上参数是 `?includeArchived=true|false`。
   */
  readonly includeArchived?: boolean
}

export interface RunListResponse {
  readonly items: readonly RunSummary[]
}

export interface CreateRunResponse {
  readonly runId: string
  /** 命中提交层幂等键时返回 true，此时 runId 是已有任务。 */
  readonly replayed?: boolean
}

/**
 * 按提交键查回一条 run 的结果。
 *
 * 只含「哪条 run、它现在什么状态」——足以让丢了 runId 的客户端决定「还要不要停」，
 * 不足以当发现接口用（服务端按 actor 限定，别人的 run 一律当未命中）。
 */
export interface IdempotencyLookup {
  readonly runId: string
  readonly status: TaskStatus
}

/**
 * 待确认请求。
 *
 * 直接复用 spec 的 `ConfirmationRequiredPayload`（即 `confirmation.required` 事件的载荷），不复制字段：
 * 事件与确认端点共用同一个 `confirmationId`，两处各抄一份迟早会漂移成「弹窗显示 A、提交 B」。
 * `argsRedacted` 是服务端 `redact()` 的产物，类型上只能是 `unknown`——客户端不得二次脱敏或拼装。
 */
export type ConfirmationRequest = ConfirmationRequiredPayload

/**
 * 上行决策：人的两个选择，与端点 `body.decision` 同值。
 *
 * 只有这两个值能上行。`cancel` 已迁出确认接口（结束整轮走 `POST /runs/:id/cancel`）；
 * `comment` 也不是上行值——0.3.0 删掉了别名，拒绝的理由由用户在下一轮对话里用普通消息说。
 * 它仍出现在 `ConfirmationRecordKind` 里，那是**下行**读 0.2.x 旧行的需要。
 */
export type ConfirmationDecision = 'confirm' | 'reject'

/**
 * 服务端**记录**下来的结论，只用于下行（202 的 body 与 409 `confirmation_already_decided` 的 body）。
 *
 * 词表曾定义在 spec（`CONFIRMATION_RECORD_KINDS`，已随确认机制删除）：写词表 `confirm` / `reject` / `expired` 加两个只读旧词
 * `comment` / `cancel`。它**宽于上行两键**——比上行多出的三个值只在下行出现，不会因为这里宽就让
 * `comment` 重新能上行；反过来，跟着上行一起收窄，旧行就会在 UI 上显示成「未知结论」。
 *
 * 收缩步（S11b）里 spec 侧词表已删，这里保留一份**临时**字面量，只为让尚未删除的下行读路径继续编译；
 * `confirmRun` 整条通路在 S11c 删除时一并消失。
 */
export type ConfirmationRecordKind = 'confirm' | 'reject' | 'expired' | 'comment' | 'cancel'

/** 下行结论的别名：保留旧名字，取值与 `ConfirmationRecordKind` 一致。 */
export type ConfirmationOutcome = ConfirmationRecordKind

/**
 * 上行确认的入参：**只有 `decision` 一个键**，`confirmRun` 据此原样拼 body。
 *
 * 理由字段不存在，既不是选填也不是别名：确认是裁决，不是留言；拒绝之后整轮就结束了，
 * 想说明理由就发下一句话。留一个 `comment?` 在这里，等于暗示它还会被送达。
 */
export interface ConfirmRunInput {
  readonly decision: ConfirmationDecision
}

export interface ConfirmRunResponse {
  readonly confirmationId: string
  /** 服务端记录的结论：本次提交时与上行同值，命中 0.2.x 旧行时可能是 `comment` / `cancel`。 */
  readonly decision: ConfirmationRecordKind
  /** 令牌/等待的到期时刻，ISO 字符串；倒计时只用它，客户端不自行推算 TTL。 */
  readonly expiresAt: string
}

/**
 * 一轮会话的摘要（`/conversations` 系列端点里的 `conversation`）。
 *
 * **没有 `actorId`**：会话归属由身份头决定，服务端按 actor 过滤，端点本来就只回答「你自己的」。
 * 把归属字段摆到公开面上，等于暗示它可以被读、被比对、被传回服务端——那条路不存在，
 * 也不该看起来存在（能探出「这个 id 存在但归别人」本身就是信息泄露，服务端连 404 都用同一个码）。
 *
 * `title` / `archivedAt` 未设置时服务端**省略该键**（不是 `null`）：判归档写 `archivedAt !== undefined`。
 */
export interface ConversationSummary {
  readonly id: string
  readonly title?: string
  readonly createdAt: string
  readonly archivedAt?: string
}

/**
 * `GET /conversations/:id` 的响应：摘要包在 `conversation` 里，与 `RunDetail` 同形。
 *
 * `pendingApprovalCount` 是**这个会话**里还在等人的审批数（不是某一轮的）：有新卡进来、
 * 有人决掉、或到期自动关掉，这个数都会变。它只用来点亮角标/入口，**不是**读条目的前提——
 * 具体是哪几条要读 `/items` 自己看。
 */
export interface ConversationDetail {
  readonly conversation: ConversationSummary & { readonly pendingApprovalCount: number }
}

/**
 * `GET /conversations/:id/items` 的续读参数。
 *
 * 与 `ConversationMessagesQuery` 的规则**相反**：条目 `seq` 从 0 起（首条 `system` 就是 `seq=0`），
 * 所以 `afterSeq: 0` 是有效游标、要如实发出；服务端缺省值是「第一条之前」。
 */
export interface ConversationItemsQuery {
  readonly afterSeq?: number
  readonly limit?: number
}

/**
 * `GET /conversations/:id/items` 的响应。
 *
 * `nextAfter` 是**本次最后一条**的 `seq`（不是最后一条可见的），`null` 表示这一页已到末尾。
 * 继续翻页就把 `nextAfter` 原样当下一页的 `afterSeq`：不要自己拿最后一条可见条目的 `seq` 顶替，
 * 有不可见条目时会漏读，还可能反复读到同一页。
 */
export interface ConversationItemsResponse {
  readonly items: readonly Item[]
  readonly nextAfter: number | null
}

/**
 * `POST /conversations/:id/items/:itemId/approval` 的入参。
 *
 * 只有裁决：审批不像确认卡那样接受附带说明，理由不随这次请求上行。
 */
export interface DecideApprovalOptions {
  readonly decision: 'approve' | 'reject'
}

/**
 * 审批裁决的 202 响应。`runId` 是继续跑的那一轮——裁决会让它在同一会话里重新启动。
 */
export interface DecideApprovalResponse {
  readonly runId: string
}

/**
 * `GET /conversations` 的筛选。
 *
 * 两个键缺省时**都不进 query 串**：`limit` 由服务端取 50（上限 200），`includeArchived` 缺省只看未归档。
 * 显式传 `false` 会如实发 `includeArchived=false`——与 `RunListFilter` 同口径，不把 `false` 悄悄省略。
 */
export interface ConversationListFilter {
  readonly limit?: number
  readonly includeArchived?: boolean
}

export interface ConversationListResponse {
  readonly items: readonly ConversationSummary[]
}

/**
 * 会话里的一条消息。
 *
 * `seq` 是**会话内**序号（从 1 开始，连续分配），与 run 内的事件序号同构但不同域：续读下一页用它当
 * `afterSeq`。`runId` 只是溯源指针（这条消息由哪一轮产出），不是归属——消息属于会话，
 * 不随 run 归档消失。
 */
export interface ConversationMessage {
  readonly seq: number
  readonly role: 'user' | 'assistant'
  readonly content: string
  readonly runId?: string
  readonly createdAt: string
}

/**
 * `GET /conversations/:id/messages` 的续读参数。
 *
 * 两个键缺省时**都不进 query 串**；`afterSeq: 0` 与不传同义（0 就是服务端的缺省起点），所以同样不发。
 */
export interface ConversationMessagesQuery {
  readonly afterSeq?: number
  readonly limit?: number
}

/**
 * `GET /conversations/:id/messages` 的响应。
 *
 * 只有 `items`，**没有 `nextAfter`**（与 `EventPage` 不同口径，服务端形状事实如此）。
 * 继续翻页请把本页最后一条的 `seq` 当 `afterSeq` 再要一页，拿到空数组即到头——尾部多一次空请求，
 * 但客户端不必替服务端猜「这一页是不是最后一页」。
 */
export interface ConversationMessagesResponse {
  readonly items: readonly ConversationMessage[]
}

/**
 * `POST /conversations` 的入参。
 *
 * 只有 `title`：归属取自身份头，body 里没有任何能伪造归属的键。不传标题由服务端铸一个带
 * 本地时间的缺省名——不在 client 这里拼，否则同一个会话在两处会有两个名字。
 */
export interface CreateConversationOptions {
  readonly title?: string
}

/** `POST /conversations` 的 201 响应。`conversationId` 与后来的 `run.conversationId` 同值。 */
export interface CreateConversationResponse {
  readonly conversationId: string
  readonly title: string
  readonly createdAt: string
}

export type HeaderProvider = () => HeadersInit | Promise<HeadersInit>

/**
 * 接入方的身份：令牌与身份头需要的信息。
 *
 * 它不描述「哪个 run」，只描述「以谁的身份调」——所以放在 client 层，与 `LodestarClient` 同包：
 * 拼三个请求头是 client 装配的一部分，不是 Vue 绑定的事。
 */
export interface LodestarIdentity {
  /** 裸令牌，原样进 `Authorization`；**不要**自己加 `Bearer `。 */
  readonly token: string
  readonly id: string
  readonly name: string
  /** 缺省或空数组表示「不声明权限」，此时不发 `X-Lodestar-Permissions`。 */
  readonly permissions?: readonly string[]
}

export interface RequestOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface CreateRunOptions extends RequestOptions {
  readonly idempotencyKey?: string
  /**
   * 续接哪个会话：传了就在这个会话里续一轮，不传就是独立提交（与今天的行为一致）。
   *
   * 缺省时**不随 body 发送**该键。服务端要求会话已存在且归本人（否则 404 `conversation_not_found`），
   * 且同一会话同时只能有一轮未结束（否则 409 `conversation_busy`，body 带 `activeRunId`，
   * 若那一轮正等确认卡还带 `confirmationId` / `tool` / `summary`）。
   */
  readonly conversationId?: string
  /**
   * 客户端声明的可跳转页面：服务端拿它拼 system prompt，并在执行时当白名单。
   * 不传就不随 body 发送——与今天的行为完全一致。
   */
  readonly routes?: readonly RouteHint[]
}

export interface LodestarClientOptions {
  readonly baseUrl: string
  readonly headers?: HeaderProvider
  /**
   * 收到 401 时的通知（仅回调：不跳页、不抛、不改写响应）。
   *
   * HTTP 与 SSE 的 401 都会走到这里。回调抛错不影响这次请求——401 仍然按原样抛给调用方，
   * 否则「登录过期」会被报成「网络断了」。401 的真源头是响应，所以它属于 client，不属于 `headers`。
   */
  readonly onUnauthorized?: () => void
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
