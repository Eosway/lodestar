/**
 * 0.4.0 运行时重设计的新公开契约（W1a）：
 * run / operation / wait 状态词表、对外 DTO、持久业务事件与瞬态帧。
 *
 * 与旧契约（status.ts / events.ts / items.ts）并存到 W5d；唯一例外是旧四值
 * `RUN_STATUSES`/`RunStatus`（原 items.ts）由本文件的新六值同名接管。
 * 本文件只依赖 spec 既有类型，不引入 pi、runtime 或 server 内部类型。
 */

import type { ConfirmationCard } from './confirmation.js'
import type { ErrorCode } from './errors.js'
import type { ToolChartPayload } from './events.js'
import type { RiskLevel, ToolKind } from './kind.js'
import type { RouteHint } from './routes.js'

// ---------------------------------------------------------------------------
// 1. 状态词表与谓词
// ---------------------------------------------------------------------------

/** 新 run 状态：严格六值小写；`waiting` 非终态，不含 `cancelling`，不含 `expired`。 */
export const RUN_STATUSES = ['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled'] as const

export type RunStatus = (typeof RUN_STATUSES)[number]

export const RUN_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'] as const

export type RunTerminalStatus = (typeof RUN_TERMINAL_STATUSES)[number]

export function isRunStatus(value: unknown): value is RunStatus {
  return typeof value === 'string' && (RUN_STATUSES as readonly string[]).includes(value)
}

/** 独立谓词：只认 RUN_TERMINAL_STATUSES，不复用旧任务状态机。 */
export function isRunTerminal(status: RunStatus): status is RunTerminalStatus {
  return (RUN_TERMINAL_STATUSES as readonly string[]).includes(status)
}

/** Operation 十态。`unknown` 非终态：待只读核验/人工处置，永不自动重投。 */
export const OPERATION_STATUSES = [
  'awaiting_input',
  'awaiting_approval',
  'ready',
  'dispatching',
  'succeeded',
  'failed',
  'rejected',
  'expired',
  'cancelled',
  'unknown',
] as const

export type OperationStatus = (typeof OPERATION_STATUSES)[number]

/** 终态五值，不含 `unknown`。 */
export const OPERATION_TERMINAL_STATUSES = ['succeeded', 'failed', 'rejected', 'expired', 'cancelled'] as const

export type OperationTerminalStatus = (typeof OPERATION_TERMINAL_STATUSES)[number]

export function isOperationStatus(value: unknown): value is OperationStatus {
  return typeof value === 'string' && (OPERATION_STATUSES as readonly string[]).includes(value)
}

export function isOperationTerminal(status: OperationStatus): status is OperationTerminalStatus {
  return (OPERATION_TERMINAL_STATUSES as readonly string[]).includes(status)
}

/** 可被分发器领取的状态（读工具可从 ready 直接 dispatching）。 */
export const OPERATION_DISPATCHABLE_STATUSES = ['ready'] as const

export const WAIT_KINDS = ['input', 'approval'] as const

export type WaitKind = (typeof WAIT_KINDS)[number]

export const WAIT_STATUSES = ['open', 'submitted', 'approved', 'rejected', 'expired', 'cancelled'] as const

export type WaitStatus = (typeof WAIT_STATUSES)[number]

export function isWaitTerminal(status: WaitStatus): status is Exclude<WaitStatus, 'open'> {
  return status !== 'open'
}

export const DECISION_ACTIONS = ['approve', 'reject'] as const

export type DecisionAction = (typeof DECISION_ACTIONS)[number]

// ---------------------------------------------------------------------------
// 2. RunView / RunSnapshot
// ---------------------------------------------------------------------------

export interface RunFailure {
  /** 任务级领域码（UPPER_SNAKE，ErrorCode），不是路由级 wire 码。 */
  readonly code: ErrorCode
  readonly message: string
  readonly retryable: boolean
}

/** 公开授权投影：只含公开块定位、当前申请修订和原截止，不含内部轮/上下文/凭据。 */
export interface RunAuthorizationView {
  readonly state: 'required' | 'accepted'
  readonly blockId: string
  readonly requestRevision: number
  readonly deadline: string
}

export interface RunView {
  /** runId（run_…）。 */
  readonly id: string
  /** 无会话的一轮一跑时缺键（不写 null）。 */
  readonly conversationId?: string
  /** run 归属（身份头 actor.id），不是决定者。 */
  readonly actorId: string
  readonly status: RunStatus
  readonly createdAt: string
  readonly updatedAt: string
  /** 首次取得执行位进入 running 时出现。 */
  readonly startedAt?: string
  /** 仅终态（completed/failed/cancelled）出现。 */
  readonly endedAt?: string
  /** 当前 open 等待数（≥0；0 也必须有）。 */
  readonly waitingCount: number
  /** 只读游标：该 run 已提交持久事件的最大 seq；0 表示尚无事件；delta 不推进它。 */
  readonly lastEventSeq: number
  /** 仅 completed 且已有最终答复时出现。 */
  readonly answer?: string
  /** 仅 failed 时出现；unknown 写阻断时必为 OPERATION_OUTCOME_UNKNOWN / retryable:false。 */
  readonly failure?: RunFailure
  /** 取消请求已被接受时出现；保留到终态（run.status/run.finished/快照同样携带）。 */
  readonly cancelRequestedAt?: string
  /** 有当前公开阻塞块时出现；终局后省略。 */
  readonly authorization?: RunAuthorizationView
}

export interface RunSnapshot {
  readonly run: RunView
  /** 该 run 的等待按 createdAt 升序、同刻按 id 升序；含已闭合。 */
  readonly waits: readonly WaitView[]
  /** 该 run 的操作按 createdAt 升序、同刻按 id 升序。 */
  readonly operations: readonly OperationView[]
  /** 与 run.lastEventSeq 同值；同一读快照的事务一致性由服务端保证。 */
  readonly lastEventSeq: number
}

// ---------------------------------------------------------------------------
// 3. OperationView / OperationOutcome
// ---------------------------------------------------------------------------

export interface OperationResultView {
  /** 模型可见结果的对外安全摘要（已脱敏；不保证是全文）。 */
  readonly summary?: string
  /** 有界图表投影（≤200 点、≤32KiB，沿用 ToolChartPayload）。 */
  readonly chart?: ToolChartPayload
  readonly elapsedMs?: number
  readonly waitMs?: number
}

export type OperationOutcome =
  | { readonly kind: 'succeeded'; readonly outbound: true; readonly auditId?: string; readonly result?: OperationResultView }
  | {
      readonly kind: 'failed'
      /**
       * false = 确定未出站（含本地授权拒绝、取消/依赖未知跳过等）；
       * true = 可能已出站或已出站且有明确确定性业务失败证据。
       */
      readonly outbound: boolean
      readonly code: ErrorCode
      readonly reason: string
      readonly retryable: boolean
      readonly auditId?: string
    }
  | { readonly kind: 'rejected'; readonly outbound: false; readonly decisionId: string }
  | { readonly kind: 'expired'; readonly outbound: false; readonly waitId: string }
  | { readonly kind: 'cancelled'; readonly outbound: false }
  | {
      readonly kind: 'unknown'
      readonly outbound: true
      /** 结果不明；只能核验/人工处置，不得自动重发；永不映射为 failed。 */
      readonly reason: 'transport_lost' | 'recovery_unconfirmed' | 'response_unverifiable'
      readonly auditId?: string
    }

export interface OperationView {
  /** operationId（op_…）。 */
  readonly id: string
  readonly runId: string
  readonly toolName: string
  readonly toolKind: ToolKind
  /**
   * 规范稳定 toolCallId（服务端签发、run 内唯一）。
   * 只用于工具卡与模型调用槽的严格绑定；不参与资格、幂等或 proof。
   * 模型工具调用产生的 Operation 必有，宿主内部无模型调用的 Operation 可缺。
   */
  readonly toolCallId?: string
  /** 未知工具缺键；不得填 'R0'。 */
  readonly riskLevel?: RiskLevel
  readonly status: OperationStatus
  /** 正整数，单调递增；每次补参/输入变更 +1。 */
  readonly inputVersion: number
  /** 已脱敏的参数摘要（原文不出现）；未知时可缺。 */
  readonly argsSummary?: Record<string, unknown>
  /** confirmationArgsDigest 同源摘要（SHA-256 hex）。 */
  readonly argsDigest?: string
  readonly createdAt: string
  readonly updatedAt: string
  /** status 为 awaiting_input/awaiting_approval 时必有：当前 open 等待。 */
  readonly waitId?: string
  /** 已有登记决定（approved/rejected）时出现。 */
  readonly decisionId?: string
  /** 决定者 actorId；与 decisionId 同现。 */
  readonly decisionActorId?: string
  /** status ∈ {succeeded,failed,rejected,expired,cancelled,unknown} 时必有；其余状态缺省。 */
  readonly outcome?: OperationOutcome
}

// ---------------------------------------------------------------------------
// 4. WaitView
// ---------------------------------------------------------------------------

export interface WaitFormFieldView {
  /** 缺失字段路径（顶层字段名；嵌套按点分路径，与入参校验 missing 口径一致）。 */
  readonly path: string
  readonly label?: string
  /** 补参等待列出的字段恒为 true。 */
  readonly required: true
  /** Lodestar 输入 schema 的结构子集；不含 $ref 外链、不含服务端内部键。 */
  readonly schema: Readonly<Record<string, unknown>>
  /** 敏感字段标记：值不回显、不写日志、不进事件。 */
  readonly secret?: true
}

export interface WaitFormView {
  /** 缺失字段名清单（去重、按入参校验报告顺序）；与模型侧 missing 同源。 */
  readonly missing: readonly string[]
  readonly fields: readonly WaitFormFieldView[]
}

export interface WaitViewBase {
  /** waitId（wait_…）。 */
  readonly id: string
  /** 读模型带 runId；写回执（DecisionView / InputSubmissionView）不带。 */
  readonly runId: string
  readonly operationId: string
  readonly toolName: string
  readonly status: WaitStatus
  /** 等待绑定的 Operation 输入版本。 */
  readonly inputVersion: number
  readonly createdAt: string
  /** 绝对截止时刻（ISO-8601 UTC）；人工等待期限，不计入活动执行超时。 */
  readonly expiresAt: string
  /** status !== 'open' 时必有。 */
  readonly resolvedAt?: string
}

export interface InputWaitView extends WaitViewBase {
  readonly kind: 'input'
  readonly status: 'open' | 'submitted' | 'expired' | 'cancelled'
  readonly form: WaitFormView
}

export interface ApprovalWaitView extends WaitViewBase {
  readonly kind: 'approval'
  readonly status: 'open' | 'approved' | 'rejected' | 'expired' | 'cancelled'
  readonly toolKind: ToolKind
  readonly riskLevel: RiskLevel
  /** 操作者可见的风险说明（已脱敏/已渲染的 summary；模板与渲染由 W3b 定）。 */
  readonly summary: string
  /** 已脱敏的入参纯数据快照，与审计 input 同一套 redact；原文不出现。 */
  readonly argsRedacted: Readonly<Record<string, unknown>>
  /** 当前版本为单次决定（一次批准只放行该 inputVersion）。 */
  readonly decisionRule: 'single_actor'
  /** status 为 approved/rejected 时必有。 */
  readonly decisionId?: string
  /** 卡片类别（来自资产 confirmation.card，可选）。 */
  readonly card?: ConfirmationCard
}

export type WaitView = InputWaitView | ApprovalWaitView

// ---------------------------------------------------------------------------
// 5. DecisionView / InputSubmissionView（禁含 runId / resumedRunId）
// ---------------------------------------------------------------------------

export interface DecisionView {
  /** decisionId（dec_…）。 */
  readonly id: string
  readonly waitId: string
  readonly operationId: string
  /** 决定绑定的 Operation 输入版本；一次批准只放行该版本。 */
  readonly inputVersion: number
  /** 'approve' | 'reject'。 */
  readonly action: DecisionAction
  /** 决定者（来自身份头，不取自 body）；proof 的 actorId 取此值。 */
  readonly actorId: string
  readonly actorName?: string
  /** 不可变；同决定重放返回同一 DecisionView。 */
  readonly decidedAt: string
}

export interface DecisionRequest {
  /** 仅 'approve' | 'reject'。 */
  readonly decision: DecisionAction
}

/** 补参等待提交字段值后的回执：只产生操作输入新版本并重新校验，不等于执行、不创建新 run。 */
export interface InputSubmissionView {
  /** submissionId（inp_…）。 */
  readonly id: string
  /** 被提交的 input 等待。 */
  readonly waitId: string
  readonly operationId: string
  /** 提交产生的新版本号（= 提交前 +1）。 */
  readonly inputVersion: number
  readonly operationStatus: 'awaiting_input' | 'awaiting_approval' | 'ready'
  /** 仅 operationStatus === 'awaiting_input' 时出现：重新校验后仍缺的字段（去重、原序）。 */
  readonly missing?: readonly string[]
  readonly submittedAt: string
  /** actorId（来自身份头）。 */
  readonly submittedBy: string
}

export interface InputSubmitRequest {
  /** 必须是该 wait 当前绑定的 inputVersion（乐观并发）；命中不可变幂等记录时先按幂等规则处理。 */
  readonly inputVersion: number
  /** 要补/覆盖的字段值（顶层字段名 → 值）；允许部分字段；只产生操作输入版本，不直接执行。 */
  readonly values: Readonly<Record<string, unknown>>
}

/**
 * N3 400 `invalid_wait_input` 的唯一结构化 details：仅 schema 字段校验产出 errors 非空时出现，
 * 不携带 reason/runId/waitId；shape 错误保持纯 `{error}`。
 */
export interface InvalidWaitInputDetails {
  /** 缺失字段点分路径（与 WaitFormFieldView.path 同口径，按 required 声明顺序去重）。 */
  readonly missing: readonly string[]
  /** 字段错误（RFC 6901 JSON Pointer 相对本次 values；固定/脱敏短文本，不回显提交值）。 */
  readonly errors: readonly {
    readonly path: string
    readonly message: string
    readonly keyword?: string
  }[]
}

// ---------------------------------------------------------------------------
// 6. SessionEntryView（对外投影；持久条目类型由 W1b 定义）
// ---------------------------------------------------------------------------

export const SESSION_ENTRY_VIEW_KINDS = ['user_input', 'assistant_message', 'tool_result', 'system_revision', 'summary'] as const

export type SessionEntryViewKind = (typeof SESSION_ENTRY_VIEW_KINDS)[number]

export interface SessionEntryViewBase {
  /** entryId（entry_…）。 */
  readonly id: string
  readonly conversationId: string
  /** 归属 run（run_…）；会话级、非 run 所有的条目（若有）缺键。 */
  readonly runId?: string
  /** 会话内持久条目序（严格递增）；与 run 事件 seq 是两套独立序号。 */
  readonly seq: number
  readonly createdAt: string
}

export interface AssistantToolCallView {
  readonly operationId: string
  /** 仅用于把工具卡挂回模型消息调用槽；不参与资格、幂等、proof 绑定。 */
  readonly toolCallId?: string
  readonly toolName: string
  readonly toolKind: ToolKind
  /** 已脱敏的参数（敏感字段掩码；原文不出现）。 */
  readonly arguments: Readonly<Record<string, unknown>>
}

/** 用户经 wait input form 提交的单个字段；普通值与 masked 值严格两态。 */
export type ToolUserSuppliedInputFieldView =
  { readonly path: string; readonly value: unknown } | { readonly path: string; readonly masked: true; readonly value: '***' }

/**
 * `tool_result` 的宿主执行元数据快照（owner-visible、已脱敏）。
 *
 * 固定四键完整/预览：via/inputVersion/fields/truncated；极端 skeleton 才带三个降级 flags 且 fields 暂空。
 * 它属于用户来源的不可信数据，不是系统指令、授权、批准、确认或 proof。
 */
export interface ToolUserSuppliedInputsView {
  readonly via: 'lodestar_wait_form'
  readonly inputVersion: number
  readonly fields: readonly ToolUserSuppliedInputFieldView[]
  readonly truncated: boolean
  readonly fieldsComplete?: false
  readonly fieldPathsTruncated?: true
  readonly omittedFieldCount?: number
}

export interface UserInputEntryView extends SessionEntryViewBase {
  readonly kind: 'user_input'
  readonly text: string
}

export interface AssistantMessageEntryView extends SessionEntryViewBase {
  readonly kind: 'assistant_message'
  /** 仅用户可见正文；隐藏推理（reasoning/encrypted_content）永不出现。 */
  readonly text: string
  /** 这条已完成助手消息发出的工具调用（按出现顺序；operationId 关联真实操作）。 */
  readonly toolCalls: readonly AssistantToolCallView[]
}

export interface ToolResultEntryView extends SessionEntryViewBase {
  readonly kind: 'tool_result'
  /** 对应真实 Operation；pi 占位错误不得入条目。 */
  readonly operationId: string
  /**
   * 操作结局；只允许已确定或有明确定义的结局五值。
   * 未解决 unknown 写操作若原批正式配对，则以 failed + OPERATION_OUTCOME_UNKNOWN 表示无可用确定结果；
   * Operation 本身仍保留 unknown，待独立核验收敛。
   */
  readonly status: 'succeeded' | 'failed' | 'rejected' | 'expired' | 'cancelled'
  readonly text: string
  readonly truncated: boolean
  readonly isError: boolean
  /** 失败/拒绝/到期/取消的任务级结局码；可能派发且未确证时允许 OPERATION_OUTCOME_UNKNOWN。 */
  readonly code?: ErrorCode
  /** 有界图表投影（若操作成功且资产声明 ui.chart）。 */
  readonly chart?: ToolChartPayload
  /** 宿主生成的 wait-form 提交快照；无 input submission 时缺省；仅 owner-visible、已脱敏。 */
  readonly userSuppliedInputs?: ToolUserSuppliedInputsView
}

export interface SystemRevisionEntryView extends SessionEntryViewBase {
  readonly kind: 'system_revision'
  /** 单调递增修订号。 */
  readonly revision: number
  /** 仅列变动的 section 标识与顺序；不暴露提示词正文。 */
  readonly changedSections: readonly { readonly id: string; readonly order: number }[]
  readonly toolsAdded?: readonly string[]
  readonly toolsRemoved?: readonly string[]
}

export interface SummaryEntryView extends SessionEntryViewBase {
  readonly kind: 'summary'
  readonly summaryId: string
  /** 覆盖的会话条目序号范围与条数（原条目仍保留）。 */
  readonly fromSeq: number
  readonly toSeq: number
  readonly coversCount: number
  /** 压缩策略标识（由 W1b 定义词表）。 */
  readonly strategy: string
  readonly generatedAt: string
  readonly model?: string
}

export type SessionEntryView = UserInputEntryView | AssistantMessageEntryView | ToolResultEntryView | SystemRevisionEntryView | SummaryEntryView

// ---------------------------------------------------------------------------
// 7. 持久业务事件（恰 10 类）与载荷
// ---------------------------------------------------------------------------

export const RUN_EVENT_VERSION = 2

export const RUN_EVENT_TYPES = [
  /** run 非终态（queued/running/waiting）；取消请求被接受时以当前非终态 status 补发一次带 cancelRequestedAt 的 run.status。 */
  'run.status',
  /** run 进入终态（completed/failed/cancelled）的唯一终局事件。 */
  'run.finished',
  /** 已完成助手消息提交为持久条目。 */
  'message.completed',
  /** Operation 首次出现或状态/结局变化（含新等待绑定的版本变化）。 */
  'operation.updated',
  /** 新等待创建（open）。 */
  'wait.opened',
  /** 等待闭合（submitted/approved/rejected/expired/cancelled）。 */
  'wait.closed',
  /** 不可变决定落账。 */
  'decision.recorded',
  /** 补参提交落账（产生新的 inputVersion）。 */
  'input.submitted',
  /** 会话条目追加的元数据通知（不带工具正文）。 */
  'entry.appended',
  /** 前端平面工具产出的跳转指令已发布（持久；与 Operation 成功同事务）。 */
  'ui.navigate.issued',
] as const

export type RunEventType = (typeof RUN_EVENT_TYPES)[number]

export interface RunEventEnvelope<T = unknown> {
  readonly v: typeof RUN_EVENT_VERSION
  /** 同一 run 内严格递增（+1、无重复无空洞），发件箱同事务分配。 */
  readonly seq: number
  /** 流路由字段；payload 内不得再放 runId 作为「续做」指向。 */
  readonly runId: string
  readonly type: RunEventType
  /** 提交时刻（ISO-8601 UTC）。 */
  readonly at: string
  readonly payload: T
}

export interface RunStatusPayload {
  /** 只表达非终态（queued/running/waiting），不表达终态/结算。 */
  readonly status: 'queued' | 'running' | 'waiting'
  readonly waitingCount: number
  /** 取消请求被接受时出现；以当前非终态 status 补发一次 run.status。 */
  readonly cancelRequestedAt?: string
  /** 当前公开授权投影；无当前块时省略（省略即清旧值）。 */
  readonly authorization?: RunAuthorizationView
}

export interface RunFinishedPayload {
  readonly status: RunTerminalStatus
  readonly answer?: string
  readonly failure?: RunFailure
  readonly cancelRequestedAt?: string
}

/** v2 stream-ready 控制帧；仅描述本次已授权固定窗口，不合成终局。 */
export interface StreamReadyControl {
  readonly v: 2
  readonly type: 'stream-ready'
  readonly runId: string
  readonly throughSeq: number
  readonly terminal: boolean
}

export interface MessageCompletedView {
  readonly entryId: string
  readonly messageId: string
  /** 完整可见正文；隐藏推理不出现。 */
  readonly text: string
  /** 该已完成消息没有工具调用时缺键；出现时每项含 operationId，toolCallId? 仅用于挂卡。 */
  readonly toolCalls?: readonly { readonly operationId: string; readonly toolCallId?: string }[]
}

export interface OperationUpdatedView {
  readonly operation: OperationView
}

export interface WaitOpenedView {
  readonly wait: WaitView
}

export interface WaitClosedView {
  readonly wait: WaitView
}

export interface DecisionRecordedView {
  /** DecisionView 本身无 runId；信封 runId 仅路由。 */
  readonly decision: DecisionView
}

export interface InputSubmittedView {
  /** InputSubmissionView 本身无 runId；信封 runId 仅路由。 */
  readonly submission: InputSubmissionView
}

export interface EntryAppendedView {
  readonly entryId: string
  /** 会话条目序（与 SessionEntryView.seq 同口径，供客户端作为 N9 afterSeq）；不是 run 事件序。 */
  readonly seq: number
  readonly kind: SessionEntryViewKind
}

export interface UiNavigateIssuedView {
  /** 稳定关联操作。 */
  readonly operationId: string
  /** 仅用于挂卡。 */
  readonly toolCallId?: string
  readonly route: string
  readonly query?: Record<string, string | number>
}

export interface UiHighlightIssuedView {
  readonly operationId: string
  /** 仅用于挂卡。 */
  readonly toolCallId?: string
  /** 前端注册的稳定目标键。 */
  readonly target: string
}

export interface UiToastIssuedView {
  readonly operationId: string
  /** 仅用于挂卡。 */
  readonly toolCallId?: string
  /** 已校验的纯文本。 */
  readonly text: string
}

export interface RunEventPayloadMap {
  'run.status': RunStatusPayload
  'run.finished': RunFinishedPayload
  'message.completed': MessageCompletedView
  'operation.updated': OperationUpdatedView
  'wait.opened': WaitOpenedView
  'wait.closed': WaitClosedView
  'decision.recorded': DecisionRecordedView
  'input.submitted': InputSubmittedView
  'entry.appended': EntryAppendedView
  'ui.navigate.issued': UiNavigateIssuedView
}

export type RunEvent = {
  [K in keyof RunEventPayloadMap]: RunEventEnvelope<RunEventPayloadMap[K]> & { readonly type: K }
}[keyof RunEventPayloadMap]

/**
 * 瞬态帧四成员判别联合：不属于 RunEventEnvelope，不在 RUN_EVENT_TYPES/RunEventPayloadMap/RunEvent 中；
 * 无 seq/at/id/retry，不经发件箱、不落库、不进快照与回放、不推进 lastEventSeq。
 * 不含参数、结果、thinking、secret 或 proof。
 */
export type TransientDeltaFrame =
  | {
      readonly v: 2
      readonly type: 'message.delta'
      readonly runId: string
      readonly messageId: string
      readonly text: string
      /** 可选：仅模型 driver 的瞬态诊断，不入持久空间。 */
      readonly attemptId?: string
    }
  | {
      readonly v: 2
      readonly type: 'tool.call.generated'
      readonly runId: string
      /** 服务端签发的真实执行尝试 id（模型 attempt_* / host_dispatch dispatch_*）。 */
      readonly attemptId: string
      readonly messageId: string
      /** 规范稳定值，严格等于 OperationView.toolCallId；不是 provider 原始 id。 */
      readonly toolCallId: string
      /** 助手消息内非负整数顺序，仅作占位排序。 */
      readonly index: number
      /** 必须命中本次 loadout 的已登记工具名。 */
      readonly toolName: string
      /** 可选：仅来自服务端权威目录的标题。 */
      readonly title?: string
    }
  | {
      readonly v: 2
      readonly type: 'ui.highlight.issued'
      readonly runId: string
      /** 服务端签发的真实执行尝试 id；无真实尝试上下文不得发布。 */
      readonly attemptId: string
      readonly operationId: string
      readonly toolCallId?: string
      readonly target: string
    }
  | {
      readonly v: 2
      readonly type: 'ui.toast.issued'
      readonly runId: string
      /** 服务端签发的真实执行尝试 id；无真实尝试上下文不得发布。 */
      readonly attemptId: string
      readonly operationId: string
      readonly toolCallId?: string
      readonly text: string
    }

// ---------------------------------------------------------------------------
// 8. HTTP 路由的响应/请求 DTO（N1–N9 的路由实现属 W3b）
// ---------------------------------------------------------------------------

/** N1 GET /runs/:runId/waits 的 200 响应；外层不再放 runId。 */
export interface WaitListResponse {
  readonly lastEventSeq: number
  readonly waits: readonly WaitView[]
}

/** N9 GET /conversations/:conversationId/entries 的 200 响应；nextAfterSeq 是唯一允许 null 的公开字段。 */
export interface EntriesPageResponse {
  readonly entries: readonly SessionEntryView[]
  readonly nextAfterSeq: number | null
}

/** N7 POST /runs 的请求体（逻辑 run 入口）。 */
export interface CreateRunRequest {
  readonly input: string
  readonly routes?: readonly RouteHint[]
  readonly conversationId?: string
}

/** N7 POST /runs 的 202 响应。 */
export interface CreateRunResponse {
  /** 逻辑 run 身份（必以 run_ 开头）。 */
  readonly runId: string
  readonly conversationId?: string
  /** 幂等重放时出现。 */
  readonly replayed?: true
}

/** N8 POST /runs/:runId/cancel 的 202 响应：不得返回 status:'cancelling' 或任何第七态。 */
export interface CancelRunResponse {
  readonly runId: string
  readonly accepted: true
  readonly cancelRequestedAt: string
}

/** 第 15 个共享路由 POST /runs/:runId/reauthorize 的请求体。 */
export interface ReauthorizeRequest {
  readonly blockId: string
  readonly requestRevision: number
}

/** 续权接纳 202 响应；只返回公开定位与修订，不含内部上下文或凭据。 */
export interface ReauthorizeResponse {
  readonly runId: string
  readonly blockId: string
  readonly requestRevision: number
  readonly acceptedRevision: number
  readonly deadline: string
}

/** 显式补交业务凭据的请求体；只用于服务端互斥解析，旧 ReauthorizeRequest 不变。 */
export interface ResumeCredentialsRequest {
  readonly kind: 'resume-credentials'
}

/** 显式补交业务凭据的 202 响应；不含 token 或内部上下文。 */
export interface ResumeCredentialsResponse {
  readonly runId: string
  readonly accepted: true
}

/**
 * §3.3 的 9 个新 wire 错误码（类型层清单，供 W3b 写入 client 的 WIRE_ERROR_CODES；
 * 运行时码表与 GOLDEN 属 W3b 写域，spec 不持有 wire 码表）。
 */
export type WaitWireErrorCode =
  | 'wait_not_found'
  | 'wait_already_decided'
  | 'wait_already_submitted'
  | 'wait_expired'
  | 'wait_cancelled'
  | 'wait_kind_mismatch'
  | 'wait_input_version_conflict'
  | 'invalid_wait_input'
  | 'idempotency_key_conflict'
  | 'run_not_resumable'
  | 'stale_authorization_revision'
  | 'reauthorization_not_required'
  | 'authorization_context_lost'
  | 'authorization_revoked'
  | 'authorization_unavailable'
  | 'event_cursor_out_of_range'
