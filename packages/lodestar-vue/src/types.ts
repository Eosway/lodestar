import type { ArchiveConversationResponse, LodestarClient, RenameConversationResponse } from '@eosway/lodestar-client/contract'
import type { RunEndStatus, RouteHint, TaskStatus, TerminalStatus, ToolChartPayload, UiNavigatePayload } from '@eosway/lodestar-spec'
import type { Ref, ShallowRef } from 'vue'

import type { ApprovalView } from './run/index.js'

/**
 * 运行状态。
 *
 * **不变式**：`status` 只表示「已经过权威确认的状态」——`completed | failed | cancelled | expired`
 * 这四个终态只会由权威校正写入。`run.end` 到达时先落 `verifying`（服务端 `#finalizeRun` 的真实相位），
 * 校正未确认就停在 `verifying`，不会为了「看起来结束」而提前宣布终态。
 * 连接提前断掉（没收到 `run.end`、订阅抛错）同样落 `verifying` 并发一次校正：读不到事件
 * 不等于失败，那一轮的结论一样只能由库给。
 * 要判断「终态是否已确认」，唯一依据是 `terminal.authoritative`。
 */
export type LodestarRunStatus = 'idle' | 'creating' | 'streaming' | 'verifying' | 'completed' | 'failed' | 'stopped' | 'cancelled' | 'expired'

/**
 * 事件流能给出的终态；词表由 spec 的 `RUN_END_STATUSES` 推导，这里不重写。
 *
 * 曾经这里手抄了四个字面量、注释写「与 spec 同值」——注释是唯一的约束，加一个终态时
 * 两边会静默分叉。现在它就是这个类型本身。
 */
export type LodestarTerminalStatus = RunEndStatus

/** 终态尚未经权威读取确认的原因。 */
export type LodestarTerminalUnverifiedReason =
  /** 收口后立刻发起的 `GET /runs/:runId` 还没有返回。 */
  | 'read-in-flight'
  /** 校正请求本身失败（网络、5xx、超时）：事件视图保留，但不知道库里的真相。 */
  | 'record-unavailable'
  /** 库里 `runs.status` 还不是终态：终态写入尚未落地。 */
  | 'record-pending'

/** 事件诉求与库记录不一致的可观测信号。 */
export interface LodestarTerminalDivergence {
  readonly runId: string
  readonly eventStatus: LodestarTerminalStatus
  readonly recordStatus: TaskStatus
}

/** 已由库记录确认的终态：唯一可以作为事实使用的终态形态。 */
export interface LodestarAuthoritativeTerminal {
  readonly authoritative: true
  readonly source: 'record'
  readonly status: LodestarTerminalStatus
  readonly recordedStatus: TerminalStatus
  /** 仅当事件终态与库记录不同时存在。 */
  readonly divergence?: LodestarTerminalDivergence
  /**
   * 这一轮唯一的失败是缺参、等用户补齐即可继续（`GET /runs/:id` 的 `run.needsInput === true`）。
   *
   * **只从记录来**：事件流里的 `run.end.needsInput` 是事件视图的说法，权威形态以库为准——
   * 记录没有这个键就不设键，绝不把事件的值抄进来（记录落库可能晚于 `run.end`）。
   */
  readonly needsInput?: boolean
}

/**
 * 仅来自事件流的终态。故意不叫 `status`：类型层面逼调用方先窄化 `authoritative`，
 * 否则连渲染都读不出字段，避免把未校正的终态当成事实。
 */
export interface LodestarProvisionalTerminal {
  readonly authoritative: false
  readonly source: 'event'
  readonly provisionalStatus: LodestarTerminalStatus
  readonly reason: LodestarTerminalUnverifiedReason
  /** 仅 `reason === 'record-unavailable'` 时有值。 */
  readonly readError?: LodestarUiError
  /**
   * 事件载荷 `run.end.needsInput === true` 时的「缺参、等用户补」。只在 `true` 时设键。
   *
   * 它只是**事件视图**：`provisionalStatus` 仍是那个事件终态（通常是 `completed`），
   * 不另造一个状态；权威结论看 `LodestarAuthoritativeTerminal.needsInput`（以库记录为准）。
   */
  readonly needsInput?: boolean
}

export type LodestarTerminal = LodestarAuthoritativeTerminal | LodestarProvisionalTerminal

export interface LodestarMessage {
  readonly id: string
  readonly role: 'user' | 'assistant'
  text: string
  streaming?: boolean
  /** 这条消息所属的 run；会话开场的 system 条目不会出现在 messages 里，故可能缺失。 */
  readonly runId?: string
  /** 源序（会话内单调递增）：面板靠它与工具卡归并成一条时间轴。 */
  readonly seq?: number
  /** 落库时间（epoch 毫秒）。不要在这里转 ISO 字符串。 */
  readonly createdAtMs?: number
}

export interface LodestarToolState {
  readonly id: string
  /**
   * 这张卡对应的 `function_call` **条目** id——审批端点锚定的就是它
   * （`POST /conversations/:cid/items/:itemId/approval`）。
   *
   * 与 `id` 分开：`id` 是 `call_id ?? 条目 id`（面板拿它做列表键、配 `tool.end`），条目 id 只有条目投影知道。
   * 实时由 `tool.start` 建出的卡没有条目 id，于是这个键**不出现**，条目补读回来认领后再补上。
   */
  readonly itemId?: string
  readonly toolCallId?: string
  readonly name: string
  readonly kind?: string
  /**
   * 工具卡的结局。`unknown` 只由本包在「run 已 Completed、但这张卡没等到 `tool.end`」时写上：
   * 那一刻我们确实不知道它成没成，画成 `error` 会让一次成功收口看起来像出事了。
   * 它是显示层的中性值，不进 spec / SSE 契约。
   */
  status: 'running' | 'ok' | 'error' | 'cancelled' | 'unknown'
  /**
   * 这张卡还在等人拍板（只由条目投影路径写：`approval_status === 'pending'` 且还没有结果）。
   *
   * 不复用 `status`：等待批准**不是**一种执行结局，`status` 仍是 `running`——把状态改成
   * 「等待」「pending」会污染那张按结局取色的表，而已有消费方都在穷举它。
   * 有结果之后这个字段不会出现（条目里 `approval_status` 已不是 pending）。
   */
  awaitingApproval?: boolean
  /** 这张卡所属的 run；条目侧 `run_id` 为 null 时缺失，事件流建出的卡必有。 */
  readonly runId?: string
  /** 源序（会话内单调递增）：面板靠它与消息归并成一条时间轴。 */
  readonly seq?: number
  /** 落库时间（epoch 毫秒）；事件流实时建出的卡可能缺失，面板此时用本地时钟。 */
  readonly createdAtMs?: number
  readonly argsSummary?: Record<string, unknown>
  /**
   * `function_call` 条目的入参原文（JSON 字符串，与 `ApprovalView.arguments` 同源）；只有条目投影带，实时事件流没有它。
   * 缺键、空串、非字符串都不设这个键（不是 `''`）：拿指纹 `argsSummary` 拼一个假的比缺席更糟。
   */
  readonly arguments?: string
  elapsedMs?: number
  /**
   * 失败码（`tool.end.code`），成功时不存在。
   *
   * 它就是 `ToolEndPayload` 里那个字段的投影：库不再让消费方为「这张卡为什么失败」
   * 去事件回调里抄一份自己的 `toolCodes`（`onEvent` 逃生舱已删）。
   */
  code?: string
  /**
   * 这次调用里等人工确认花掉的毫秒（`tool.end.waitMs`）；没等过确认时**不出现**（不是 0）。
   *
   * 选「不出现」而不是「恒为 0」：`waitMs === 0` 与「这条事件没带这个字段」在展示上是两件事，
   * 前者是「问过、没人等」，后者是「不知道」。读的地方写 `tool.waitMs ?? 0` 一句就够。
   */
  waitMs?: number
  /**
   * 这次工具结果的图表投影（`tool.end.chart`），没有就是没声明 `ui.chart` 或取不全。
   *
   * 原样引用事件载荷（已经是有界的 ≤200 点），这里**不深拷贝**：一张图最多 1600 个数字，
   * 但事件到之前它已经在内存里了，再抄一份只会让「面板拿到的图」和「事件里的图」变成两份数据。
   */
  chart?: ToolChartPayload
  /**
   * 工具报缺参时列出的字段名（`tool.end.missing`），只在该数组**非空**时出现。
   *
   * 成功、或事件没带这个键都不设键（不是 `[]`）：空数组与「没缺」同义，
   * 但面板用 `Object.hasOwn` 判「要不要画缺参提示」，两者不能混。
   */
  missing?: readonly string[]
}

export interface LodestarUiError {
  readonly code?: string
  readonly message: string
}

export interface UseLodestarTaskRunOptions {
  readonly onNavigate?: (payload: UiNavigatePayload) => void
  /** 事件终态与库记录不一致时回调；缺省落一条 `console.warn`。回调抛错不影响终态收敛。 */
  readonly onDivergence?: (divergence: LodestarTerminalDivergence) => void
}

/**
 * `start()` 的第二参：这一次提交随 `POST /runs` 带上去的正文数据。
 *
 * 它是**这一次 run 的请求体**，不是 composable 的配置，所以放在调用点：
 * 菜单是异步加载的，配置在构造时给死，第一轮就发不出清单。
 */
export interface StartRunOptions {
  /** 可跳转页面清单：服务端据此写进 system prompt，并在内核里当白名单拦。 */
  readonly routes?: readonly RouteHint[]
  /**
   * 这一轮接在哪个会话里。三级优先：**这里给了就用这里**（切会话是明确意图，哪怕与当前会话不同）；
   * 这里没给就续在**当前会话**（`conversationId`，即上一轮 `run.start` 拿到的那个）；
   * 当前也没有会话时才不带这个键，服务端按独立的一轮处理（与 0.2.0 的单轮行为一致）。
   *
   * 它在 `start()` 的第二参而不是构造配置里：会话可切换，粘一个常量会留脏值（切走之后还往旧 id 发）；
   * 它描述的是**这一次提交的正文**，与 `routes` 同层。会话忙（同一会话还有一轮没结束）时服务端回
   * 409 `conversation_busy`，本包不重试、不把它算成执行失败（见 `LodestarRunStatus` 的 `failed` 语义）。
   */
  readonly conversationId?: string
}

/** `restoreConversation(id, options)` 的第二个参数。 */
export interface RestoreConversationOptions {
  /**
   * 复原之后要不要接着看直播：`true` 时再读一次会话详情，若它在跑（`activeRunId` 存在）
   * 就从记下的游标 `attachRun`。缺省 `false`：只复原历史。
   */
  readonly resume?: boolean
}

/** `attachRun(runId, options)` 的第二个参数。 */
export interface AttachRunOptions {
  /** 显式指定从哪一条之后回放（`SseEnvelope.seq`）；缺省用本会话记下的游标。 */
  readonly lastEventId?: number | string
}

export type UseLodestarTaskRun = (
  client: LodestarClient,
  options?: UseLodestarTaskRunOptions
) => {
  /** 已确认的状态投影：见 `LodestarRunStatus` 的不变式。是否已确认请读 `terminal.authoritative`。 */
  readonly status: Ref<LodestarRunStatus>
  /** 承载「终态是否已确认」；非终态（含 `verifying`）或未校正完成时为未权威分支。 */
  readonly terminal: ShallowRef<LodestarTerminal | undefined>
  readonly runId: Ref<string | undefined>
  /**
   * 当前会话 id：多轮靠它把几轮串起来，也是「下一轮续在哪」的唯一依据。
   *
   * 真源是服务端 `run.start` 事件：载荷带 `conversationId` 就是它，**载荷里没有这个键**就是
   * 「这一轮不属于任何会话」，此时它是 `undefined`（不是 `runId`、也不是空串）——本包不拿别的 id 顶替。
   * 另外两条路径也会改它：`restoreConversation(id)` 成功、`newConversation()` 成功。
   */
  readonly conversationId: Ref<string | undefined>
  readonly messages: Ref<LodestarMessage[]>
  readonly tools: Ref<LodestarToolState[]>
  /**
   * 会话里**最早**一张还在等人的工具调用（由条目投影而来）。
   *
   * 通路是 `GET /items` + `POST …/approval`：载荷原文在条目里（`tool` / `arguments` / `expiresAtMs`），
   * 不经过事件流；审批的唯一入口就是这个状态加 `decideApproval()`。
   *
   * 出现时机：`restoreConversation()` 之后、以及 SSE `item.appended` 触发的增量同步之后。
   * 收口由 `decideApproval()` 完成；到期**不由本地时钟改**——到时是服务端 sweeper 的事，
   * 下次同步会看到 `expired`。`decideApproval` 的 404（`approval_not_found`）也会把它清掉。
   */
  readonly pendingApproval: ShallowRef<ApprovalView | null>
  readonly error: ShallowRef<LodestarUiError | undefined>
  readonly start: (input: string, options?: StartRunOptions) => Promise<void>
  readonly stop: () => void
  /**
   * 停止并复位**这一轮**——**不清 `messages`，也不清 `conversationId`**（0.3.0 起）。
   *
   * 这两样是**会话**的，不是这一轮的：`messages` 要跨轮累积，`conversationId` 是「下一轮续在哪」。
   * 历史上（0.2.0）`reset()` 是「清屏 + 停止」，0.3.0 把会话拆出去之后它只做到后一半——
   * 依赖清屏的调用点请改用 `newConversation()`（开新会话、屏自然空）或 `restoreConversation(id)`
   * （切到已有会话、屏换成它的历史）；只要消息列表清空、仍留在当前会话时，直接清 `messages.value`。
   */
  readonly reset: () => void
  /**
   * 开一个新会话：**只建会话、不发消息**（要发消息接着调 `start()`）。
   *
   * 成功时：作废在飞的一轮（旧流的事件写不进来）→ 清会话状态（`messages` 清空、工具卡清空）→
   * `conversationId` 换成新 id、`status` 回 `idle`、`runId` 清空；返回新会话 id。
   *
   * 失败（网络 / 4xx）**不抛给调用方**：写进 `error` 并返回 `undefined`，会话与跟踪态原样不动——
   * `conversationId` 仍是旧会话（宁可留在旧会话里，也不要挂一个不存在的 id），在飞的一轮也不被作废。
   *
   * **作废的只是本地这一轮**（`generation` 前进 + SSE 订阅断掉），服务端那一轮**会继续跑完**、
   * 把消息落在**旧会话**里：要连服务端一起停，先调 `stop()`（它会 `cancelRun`）再开新会话。
   * 名字不带 `start` 前缀：它不跑一轮，`startNewConversation` 会让人以为会发消息。
   */
  readonly newConversation: () => Promise<string | undefined>
  /**
   * 切到一个已有会话并重建它的消息与工具卡（一次最多 200 条，服务端上限）。
   *
   * 语义是「**切到并重建**」：先作废在飞的一轮（`generation` 前进，旧流与迟到的响应都写不进来），
   * 再清会话状态，然后**读条目**（`GET /conversations/:id/items`，不再读 `/messages`）并按 `seq`
   * 顺序铺进 `messages` / `tools`；有条目还在等审批时顺带填 `pendingApproval`。恢复完**不跟踪任何 run**：
   * `runId` 为 `undefined`、`status` 为 `idle`——恢复的是历史，不是一条正在跑的 run。
   *
   * 失败（404 / 网络 / 畸形响应）不抛给调用方：写进 `error`，`messages` 留空，`status` 保持 `idle`。
   * 更多历史靠调用方翻页，本包不做无限滚动。
   */
  readonly restoreConversation: (conversationId: string, options?: RestoreConversationOptions) => Promise<void>
  /**
   * 把**当前屏**切到一条 run 并订阅它（不换会话），用于「切走再回来接着看直播」。
   *
   * 游标缺省从本会话记下的 `event.seq` 取（只有记下的正是这条 run 才用）；`options.lastEventId`
   * 显式给了就用它。两者都没有时服务端从事件头回放。
   *
   * 屏上还没有会话（`conversationId` 为 `undefined`）时**抛** `Error('attachRun 需要屏上已有一个会话')`：
   * 没有会话，收到的事件就没有落点。面板要先 `restoreConversation`。
   *
   * 这条 run 不属于屏上这个会话时同样**抛**（读 `GET /runs/:runId` 的 `run.conversationId` 判归属），
   * 且不改任何状态：错传别人的 runId 时，回放的 `run.start` 会把 `conversationId` 改掉、整屏被静默换掉。
   *
   * 已终态的 run 也能 attach：订阅会立刻结束且没有 `run.end`，这走既有
   * 「流在 run.end 前结束」路径做一次权威校正，`status` 落库里的终态，`error` 不会留下假故障。
   */
  readonly attachRun: (runId: string, options?: AttachRunOptions) => Promise<void>
  /**
   * 改会话标题：`PATCH /conversations/:id`，body 恰为 `{ title }`。
   *
   * 成功返回服务端落库后的 `{ conversationId, title }`；失败（400 `invalid_title` / 404 /
   * 网络）**不抛给调用方**，写进 `error` 并返回 `undefined`——面板据此决定要不要关掉输入框。
   *
   * 本包没有会话列表状态，所以这里只转发、不同步任何本地列表；**也不动 `conversationId`**
   * （改的是标题，不是当前会话）。列表里那一项的标题由面板拿到返回值后自行改写。
   */
  readonly renameConversation: (conversationId: string, title: string) => Promise<RenameConversationResponse | undefined>
  /**
   * 归档 / 取消归档一个会话（软删），只转发给 client。
   *
   * 与 `renameConversation` 同规矩：失败写进 `error` 并返回 `undefined`，不抛给调用方；
   * 不写任何本地状态，**不动** `conversationId`——归档的是会话本身，不是「切到别的会话」。
   * 要看归档结果，面板自己把列表那一项摘掉/换标签（列表不在本包）。
   *
   * 响应里取消归档**没有** `archivedAt` 键（不是 `null`）：面板判「还在不在归档里」用列表的
   * `archivedAt`，不要拿这个返回值当唯一凭据。
   */
  readonly archiveConversation: (conversationId: string, archived: boolean) => Promise<ArchiveConversationResponse | undefined>
  /**
   * 对 `pendingApproval` 那张工具调用拍板（放行 / 拒绝）。
   *
   * 上行是 `POST /conversations/:id/items/:itemId/approval`，body 恰为 `{ decision }` 一个键。
   * 成功（202）拿到继续跑的那一轮的 `runId`：清 `pendingApproval`，然后**订阅该 run 的事件流**
   * （复用与 `start()` 同一条跟踪路径，事件照常落 `messages` / `tools` / 终态）。
   * 409 `approval_already_decided` 是常态（别人先决了、或已到期）：静默清卡并补一次增量同步，
   * 不写 `error`。404 `approval_not_found`：清卡并把「这张卡已失效」写进 `error`。
   *
   * 没有会话或没有待审批时不发请求、直接返回。
   */
  readonly decideApproval: (decision: 'approve' | 'reject') => Promise<void>
  /** 主动再校正一次终态；校正失败过或 UI 提供「刷新状态」时用。 */
  readonly reconcile: () => Promise<LodestarTerminal | undefined>
}
