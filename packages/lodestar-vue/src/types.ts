import type {
  ArchiveConversationResponse,
  ApprovalWaitView,
  AssistantToolCallView,
  CancelRunResponse,
  CreateRunRequest,
  DecisionAction,
  DecisionView,
  InvalidWaitInputDetails,
  InputSubmissionView,
  InputWaitView,
  LodestarClient,
  OperationOutcome,
  OperationStatus,
  OperationView,
  ReconnectOptions,
  RenameConversationResponse,
  RunFailure,
  RunStatus,
  RunTerminalStatus,
  RunView,
  ToolResultEntryView,
  UiHighlightIssuedView,
  UiNavigateIssuedView,
  UiToastIssuedView,
  WaitFormView,
  WaitStatus,
  WaitView,
} from '@eosway/lodestar-client/contract'
import type { ComputedRef, Ref, ShallowRef } from 'vue'

/** 从 N9 历史或 `message.completed` 落定的持久消息；流式临时气泡不在其中。 */
export interface LodestarMessage {
  /** 条目 id（`entry_…`）或尚未落定的本地用户回显 id。 */
  readonly id: string
  /** `message.completed.messageId` / 助手条目 id；用户消息缺省。 */
  readonly messageId?: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly runId?: string
  readonly seq?: number
  readonly createdAt?: string
  readonly conversationId?: string
  /** 本地回显、尚未被 N9 历史确认的用户输入。 */
  readonly pending?: boolean
  readonly toolCalls?: readonly AssistantToolCallView[]
}

/** `message.delta` 的临时气泡：按 `messageId` 键控，不进入 messages、不推进游标。 */
export interface LodestarStreamingMessage {
  readonly messageId: string
  readonly runId: string
  readonly text: string
  readonly attemptId?: string
}

/** 工具卡是真实 Operation 与 N9 工具条目正文的合并视图，不从 pi 原始事件推断。 */
export interface LodestarToolState {
  /** 与 operationId 同值，便于列表 key。 */
  readonly id: string
  readonly operationId: string
  readonly toolName: string
  readonly toolKind?: OperationView['toolKind']
  readonly status: OperationStatus
  readonly outcome?: OperationOutcome
  readonly inputVersion?: number
  readonly argsSummary?: Readonly<Record<string, unknown>>
  readonly arguments?: Readonly<Record<string, unknown>>
  readonly waitId?: string
  readonly waitStatus?: WaitStatus
  readonly wait?: WaitView
  readonly form?: WaitFormView
  readonly expiresAt?: string
  readonly createdAt?: string
  readonly updatedAt?: string
  /** N9 `tool_result.text` 的持久正文。 */
  readonly resultText?: string
  readonly resultStatus?: ToolResultEntryView['status']
  readonly resultIsError?: boolean
  readonly resultTruncated?: boolean
  readonly code?: string
  readonly chart?: ToolResultEntryView['chart']
  readonly summary?: string
  readonly elapsedMs?: number
  readonly waitMs?: number
}

export interface LodestarUiError {
  readonly code?: string
  readonly message: string
  readonly details?: InvalidWaitInputDetails
}

/** `tool.call.generated` 建立的临时工具占位；只由同 toolCallId 的权威 Operation 接管。 */
export interface LodestarPendingToolCall {
  readonly toolCallId: string
  readonly runId: string
  readonly attemptId: string
  readonly messageId: string
  readonly index: number
  readonly toolName: string
  readonly title?: string
}

export interface StartRunOptions {
  readonly routes?: CreateRunRequest['routes']
  /** 只使用服务端签发/确认的不透明会话 id；不传则 N7 决定是否开新会话。 */
  readonly conversationId?: string
  readonly idempotencyKey?: string
}

/** 恢复会话；`resume` 缺省为 true，只有与会话 active run 建立新一轮订阅。 */
export interface RestoreConversationOptions {
  readonly resume?: boolean
}

export interface AttachRunOptions {
  readonly lastEventId?: string | number
  readonly after?: number
  readonly reconnect?: boolean | ReconnectOptions
}

export interface SubmitFormOptions {
  /** 缺省取当前等待快照里的 inputVersion。 */
  readonly inputVersion?: number
  readonly idempotencyKey?: string
}

export interface UseLodestarTaskRunOptions {
  readonly onNavigate?: (view: UiNavigateIssuedView) => void
  readonly onHighlight?: (view: UiHighlightIssuedView) => void
  readonly onToast?: (view: UiToastIssuedView) => void
}

export interface UseLodestarTaskRun {
  readonly client: LodestarClient
  /** 只取 `RunStatus` 六值；`undefined` 表示尚未接入任何 run，不是第七态。 */
  readonly status: ComputedRef<RunStatus | undefined>
  readonly terminalStatus: ComputedRef<RunTerminalStatus | undefined>
  readonly isTerminal: ComputedRef<boolean>
  readonly run: ShallowRef<RunView | undefined>
  readonly runId: Ref<string | undefined>
  /** 唯一来源是服务端 N7 响应；本包从不生成会话 id。 */
  readonly conversationId: Ref<string | undefined>
  /** 取消请求已被接受且 run 尚未终态；不新增 `cancelling` 状态值。 */
  readonly cancelling: ComputedRef<boolean>
  readonly failure: ComputedRef<RunFailure | undefined>
  readonly lastEventSeq: ComputedRef<number>
  /** 只含持久消息：N9 条目与 `message.completed`。 */
  readonly messages: Ref<LodestarMessage[]>
  /** 只含按 messageId 键控的 delta 临时气泡。 */
  readonly streamingMessages: ComputedRef<LodestarStreamingMessage[]>
  readonly tools: ComputedRef<LodestarToolState[]>
  readonly pendingToolCalls: ComputedRef<LodestarPendingToolCall[]>
  readonly waits: Ref<WaitView[]>
  readonly approvalWaits: ComputedRef<ApprovalWaitView[]>
  readonly inputWaits: ComputedRef<InputWaitView[]>
  readonly operations: Ref<OperationView[]>
  readonly decisions: Ref<Record<string, DecisionView>>
  readonly submissions: Ref<Record<string, InputSubmissionView>>
  readonly waitErrors: Ref<Record<string, LodestarUiError>>
  readonly error: Ref<LodestarUiError | undefined>
  readonly start: (input: string, options?: StartRunOptions) => Promise<void>
  readonly stop: () => void
  readonly cancel: () => Promise<CancelRunResponse | undefined>
  readonly reset: () => void
  readonly attachRun: (runId: string, options?: AttachRunOptions) => Promise<void>
  readonly newConversation: () => Promise<string | undefined>
  readonly restoreConversation: (conversationId: string, options?: RestoreConversationOptions) => Promise<void>
  readonly renameConversation: (conversationId: string, title: string) => Promise<RenameConversationResponse | undefined>
  readonly archiveConversation: (conversationId: string, archived: boolean) => Promise<ArchiveConversationResponse | undefined>
  readonly decideApproval: (waitId: string, decision: DecisionAction) => Promise<DecisionView | undefined>
  readonly submitForm: (waitId: string, values: Readonly<Record<string, unknown>>, options?: SubmitFormOptions) => Promise<InputSubmissionView | undefined>
  readonly reconcile: () => Promise<void>
}

export type {
  ApprovalWaitView,
  DecisionView,
  InputSubmissionView,
  RunStatus,
  RunTerminalStatus,
  UiHighlightIssuedView,
  UiNavigateIssuedView,
  UiToastIssuedView,
}
