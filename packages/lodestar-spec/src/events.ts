import type { ErrorCode } from './errors.js'
import type { ItemType } from './items.js'
import type { RiskLevel, ToolKind } from './kind.js'
import type { TaskStatus } from './status.js'
import type { UiChartKind } from './ui.js'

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
  'confirmation.required',
  'confirmation.expired',
  'ui.navigate',
  'error',
  'run.end',
  'item.appended',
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
  toolCallId?: string
  toolName: string
  kind?: ToolKind
  argsSummary?: Record<string, unknown>
}

/**
 * 一张图的**有界投影**：只有画图需要的点，没有上游响应的其它字段。
 *
 * 它是给界面画的，**不是审计载荷**：不进 `tool_invocations`、不进审计、不参与脱敏判定。
 * 与 `outputPayload` 的区别是用途不同——后者是「这次调用看到了什么」，会落库；这里是
 * 「把这份结果画成图要哪些数」。
 *
 * 它**会**随 `function_call_output` 条目一起落库（否则历史会话重放画不出图），所以「后端不保存」
 * 是过期说法：保存的是这张有界投影（≤200 点、≤32 KiB），不是上游响应本身。
 */
export interface ToolChartPayload {
  readonly kind: UiChartKind
  readonly title?: string
  readonly x: readonly (string | number)[]
  readonly series: readonly { readonly name: string; readonly y: readonly (number | null)[] }[]
  readonly xLabel?: string
  readonly yLabel?: string
  /** 原始点数超过上限、已截断到前 N 个点时出现（`true` 而非布尔，缺省即没截断）。 */
  readonly truncated?: true
}

export interface ToolEndPayload {
  toolCallId?: string
  toolName: string
  ok: boolean
  /**
   * 工具结果的可视化投影；只有资产声明了 `ui.chart` 且这次响应能取出全部点时才有。
   *
   * 定位：**给界面画的，不是审计载荷**——不进 `tool_invocations`、不进审计。
   * 取不到就整个字段缺省，绝不发一张空图（空坐标系比没有图更糟）。
   */
  chart?: ToolChartPayload
  /** 出站与核验的墙钟耗时，**不含**确认等待；等人那一段单独记在 `waitMs`。 */
  elapsedMs?: number
  /**
   * 确认等待时长：从发起确认到人给出答复（或被取消/超时）的那一段。
   *
   * 没有确认的调用恒为 `0`；有确认但等待被取消/超时，也照实记等过多久。
   * 与 `elapsedMs` 相加才是这次调用的端到端时间——分开放是因为两者回答不同的问题：
   * `elapsedMs` 是「工具真跑了多久」，`waitMs` 是「其中有多少时间在等人」。把等待算进
   * `elapsedMs` 会让审计把人的反应时间记成系统的慢。
   */
  waitMs?: number
  /** 仅失败时出现：失败码，省掉回查审计表那一步。 */
  code?: ErrorCode
  /** 仅失败时出现：短原因，与审计记录里的 `reason` 同源。 */
  reason?: string
  /**
   * 仅「缺必填字段」时出现：缺了哪几个（去重、保 Ajv 报告的顺序）。
   *
   * **类型错没有这个键**：把「传错类型」当成「没填」，用户看到的就是「明明填了却说我没填」。
   * 键缺失与空数组意义不同——空数组意味着「查过、没缺」，缺键意味着「这次失败不是缺参」。
   */
  missing?: readonly string[]
}

export interface TaskUpdatePayload {
  status: TaskStatus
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

/**
 * 等待确认的请求。客户端据此弹窗，并把 `confirmationId` 回传给确认端点。
 *
 * `stepIndex` 与审计记录同源；令牌绑定它，所以弹出与回传必须是同一轮的号。
 */
export interface ConfirmationRequiredPayload {
  confirmationId: string
  stepIndex: number
  tool: string
  riskLevel: RiskLevel
  /** 已脱敏的入参快照，与审计记录里的 `inputPayload` 走同一套 redact；原文不出现在事件流里。 */
  argsRedacted: unknown
  summary: string
  expiresAt: string
}

/**
 * 单条确认到期的通知。客户端据此收起弹窗——**不要**由前端按本地时钟判定过期，
 * 那会给同一事实造第二个真相源，而前端时钟还可能与服务端不一致。
 *
 * run 级超时与取消不发这个事件：它们由 `run.end` 表达，再说一遍等于同一件事说两遍。
 */
export interface ConfirmationExpiredPayload {
  confirmationId: string
  stepIndex: number
  tool: string
}

/**
 * 页面跳转指令；由前端执行，运行时只下发。
 *
 * 键名是 `query` 不是 `params`：我们只支持 query string（`?id=A1`），而 Vue Router 的 `params`
 * 专指路径段参数（`/alarm/:id`）。用错名字会让面板写出「route 写对了、参数永远为空」的代码。
 */
export interface UiNavigatePayload {
  /**
   * 产生这条指令的那次工具调用。面板按它把跳转挂到对应的工具卡上（卡以 `toolCallId` 索引），
   * 也是「同一轮跳同一页两次」能被区分开的唯一依据。
   *
   * 它与同轮 `tool.start` / `tool.end` 的 `toolCallId` 是同一个值——**不要**另造一个
   * `navigationId`：两个 id 描述的是同一件事，多一个就多一处对不齐的机会。
   */
  toolCallId: string
  route: string
  query?: Record<string, string | number>
}

export interface ErrorPayload {
  code: ErrorCode
  message: string
  retryable: boolean
}

export const RUN_END_STATUSES = ['completed', 'failed', 'cancelled', 'expired'] as const

export type RunEndStatus = (typeof RUN_END_STATUSES)[number]

export interface RunStartPayload {
  /**
   * 有会话时是那个会话的 id；一轮一跑（没有会话）时**这个键不出现**，不写 `null`、也不拿 `runId` 顶。
   *
   * 同一会话的几轮共享它，客户端据此把几轮串起来。但**不得用 `runId` 充当会话 id**：
   * `runId` 标识的是一次执行，不是会话——顶替之后客户端会拿一个不存在的会话去续轮。
   */
  conversationId?: string
  actor?: { id: string; name?: string }
  /**
   * 本轮注入了多少历史轮次；未注入时**不出现该键**（不是 `0`，也不是 `{}`）。
   *
   * `dropped` 只数「被轮数/条数上限挡在历史外的轮数」；注入文本里另有
   * `（更早的 N 轮已省略）`，那是 runtime 按字节裁断丢的轮，**两个数不是一回事**，
   * 消费方不得相加或互相替代。
   */
  history?: { turns: number; dropped: number }
}

export interface RunEndPayload {
  /**
   * 终态。拒绝、停止、确认卡到期在会话形态里由 `status='cancelled'` 一条表达——
   * 不再有 `reason` 词表：谁结束的这件事在条目流里（用户消息、审批裁决），不重复记一遍。
   */
  status: RunEndStatus
  answer?: string
  /**
   * 这一轮唯一的失败是缺参，等用户把字段补齐就能继续。
   *
   * 语义比 `status` 窄：状态仍是 `failed`（这一轮确实没跑成），但服务端不再把终态特例
   * 当成一种新状态，而是用一个布尔位说「补上参数再来」。缺键即不是这个情形。
   */
  needsInput?: boolean
}

/**
 * 一条新条目落库的通知：只说「有东西进了会话」，**不带正文**。
 *
 * 为什么只有四个字段：工具结果正文不得广播给所有 SSE 订阅者（`06` §3）。订阅者拿到 `id` 与 `seq`
 * 之后按需回 `GET /items` 取自己有权看的那条，正文的可见性由那一步决定；如果把正文放进事件，
 * 广播就等于把所有工具输出一次性发给所有订阅者，事后再收回已经不可能。
 *
 * `seq` 是为了让消费方发现缺口（`seq` 严格递增无空洞，`06` §2.5-5）；`type` 让面板在拿到正文前
 * 就知道该把它挂到哪一类卡上。
 */
export interface ItemAppendedPayload {
  conversationId: string
  id: string
  seq: number
  type: ItemType
  /**
   * 谁说的话。**只在 `type === 'message'` 时出现**：其余类型的 `role` 列恒 `null`，
   * 写进去等于凭空多一个字段（`06` §2.2 的 role 只对 message 有意义）。
   */
  readonly role?: 'user' | 'assistant'
}

export interface SsePayloadMap {
  'run.start': RunStartPayload
  'message.delta': MessageDeltaPayload
  'message.end': MessageDeltaPayload
  'tool.start': ToolStartPayload
  'tool.end': ToolEndPayload
  'task.update': TaskUpdatePayload
  'approval.required': ApprovalRequiredPayload
  'confirmation.required': ConfirmationRequiredPayload
  'confirmation.expired': ConfirmationExpiredPayload
  'ui.navigate': UiNavigatePayload
  error: ErrorPayload
  'run.end': RunEndPayload
  'item.appended': ItemAppendedPayload
}

export type LodestarEvent = {
  [K in keyof SsePayloadMap]: SseEnvelope<SsePayloadMap[K]> & { type: K }
}[keyof SsePayloadMap]
