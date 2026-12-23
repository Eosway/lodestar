import type {
  ConfirmationCard,
  ConversationDetail,
  ConversationListResponse,
  ConversationSummary,
  DecisionAction,
  DecisionView,
  ErrorCode,
  InputSubmissionView,
  OperationOutcome,
  OperationResultView,
  OperationView,
  RiskLevel,
  RunEvent,
  RunFailure,
  RunSnapshot,
  RunStatus,
  RunView,
  SessionEntryView,
  ToolChartPayload,
  ToolKind,
  UiNavigateIssuedView,
  WaitKind,
  WaitView,
} from '@eosway/lodestar-spec'
import type {
  AssistantPrivateState,
  AssistantToolCallInput,
  RedactionMaskOptions,
  SessionEntry,
  SummaryStrategy,
  SystemSectionRef,
  ToolResultOutcome,
} from '@eosway/lodestar-runtime'

// ---------------------------------------------------------------------------
// 日志：只允许白名单字段，不接受整对象 / 请求体 / DB 行 / SSE 帧
// ---------------------------------------------------------------------------

/** 仓储日志白名单字段；`RuntimeStoreLogger` 的实现只会收到这些键。 */
export interface RuntimeLogFields {
  readonly dimension: 'runtime-store'
  readonly op: string
  readonly code?: string
  readonly runId?: string
  readonly operationId?: string
  readonly waitId?: string
  readonly decisionId?: string
  readonly seq?: number
}

export interface RuntimeStoreLogger {
  warn(fields: RuntimeLogFields, message: string): void
}

/** B-7：顶层写事务 COMMIT 成功后通知本事务涉及的 (actorId, runId, lastSeq)；回滚不通知。 */
export type RuntimeEventsCommittedListener = (actorId: string, runId: string, lastSeq: number) => void

export interface CreateRuntimeStoreOptions {
  readonly logger?: RuntimeStoreLogger
  /** 缺省 true：创建 store 时幂等执行 `ensureRuntimeSchema`（只建新表/索引）。 */
  readonly ensureSchema?: boolean
  /** 仅最外层写事务 COMMIT 成功后同步调用；回调异常不影响已提交结果。 */
  readonly onEventsCommitted?: RuntimeEventsCommittedListener
}

/** 兼容别名：构造期事件提交信号选项。 */
export type RuntimeStoreOptions = CreateRuntimeStoreOptions

export interface OpenRuntimeStoreOptions extends CreateRuntimeStoreOptions {
  readonly busyTimeoutMs?: number
  readonly lock?: false
}

// ---------------------------------------------------------------------------
// runs
// ---------------------------------------------------------------------------

export interface CreateRunInput {
  readonly id: string
  readonly conversationId?: string
  readonly createdAt: string
}

/** W6b：产品会话创建入参（origin 由 store 硬编码为 product，绝不接受调用方覆盖）。 */
export interface CreateConversationInput {
  readonly id: string
  readonly title: string
  readonly createdAt: string
}

export interface ListConversationsQuery {
  readonly limit?: number
  /** 缺省 false：默认不返回已归档会话。 */
  readonly includeArchived?: boolean
}

export interface RunMutationResult {
  readonly run: RunView
  readonly event: RunEvent
}

export interface CancelRunResult {
  readonly run: RunView
  readonly accepted: true
  readonly cancelRequestedAt: string
  readonly events: readonly RunEvent[]
}

export interface UpdateRunStatusInput {
  readonly status: RunStatus
  readonly at: string
  readonly answer?: string
  readonly failure?: RunFailure
  readonly cancelRequestedAt?: string
}

export interface UpdateRunStatusResult {
  readonly run: RunView
  readonly event: RunEvent
}

// ---------------------------------------------------------------------------
// operations
// ---------------------------------------------------------------------------

export interface CreateOperationInput {
  readonly id: string
  readonly runId: string
  readonly toolName: string
  readonly toolKind: ToolKind
  /**
   * 规范稳定 toolCallId：仅来自可信 runtime facts/宿主计划，run 内唯一。
   * 宿主内部无模型调用的 Operation 可缺；HTTP/模型参数永不设置。
   */
  readonly toolCallId?: string
  /** 未知工具缺键；仓储绝不补 'R0'。 */
  readonly riskLevel?: RiskLevel
  /** 初始状态只允许 ready / awaiting_input / awaiting_approval；缺省 ready。 */
  readonly status?: 'ready' | 'awaiting_input' | 'awaiting_approval'
  /** 原始执行入参：只进内部 `execution_args` 列，永不进 DTO/事件/审计/日志。 */
  readonly argsRaw: Readonly<Record<string, unknown>>
  /** 展示用已脱敏摘要；缺省由 `argsRaw` 经 `redactArguments` 派生。 */
  readonly argsSummary?: Readonly<Record<string, unknown>>
  /** 仅内部列；公开 `OperationView.argsDigest` 永不填充。 */
  readonly argsDigest?: string
  /** secret:true 表单字段路径（顶层名或点分路径）；值只进内部参数列。 */
  readonly secretFieldPaths?: readonly string[]
  /** 调用方附加的脱敏选项（额外 secretValues/secretKeys）。 */
  readonly redaction?: RedactionMaskOptions
  readonly createdAt: string
}

export interface OperationMutationResult {
  readonly operation: OperationView
  readonly event: RunEvent
  /** 同事务追加的持久事件（如 `ui.navigate.issued`）；无则缺省。 */
  readonly followUpEvent?: RunEvent
}

export interface SettleOperationInput {
  readonly at: string
  readonly outcome: OperationOutcome
  /** 仅 succeeded 时可带；summary/chart 再经 W1b 脱敏有界构造。 */
  readonly result?: OperationResultView
  /** 调用方附加的脱敏选项（额外 secretValues/secretKeys）。 */
  readonly redaction?: RedactionMaskOptions
  /**
   * 与 Operation 结算同一 `#write` 事务写入的持久页面命令事件。
   * 仅允许 `ui.navigate.issued`，且只能用于 succeeded 的 `ui.location` 操作。
   */
  readonly followUpEvent?: {
    readonly type: 'ui.navigate.issued'
    readonly payload: UiNavigateIssuedView
  }
}

export type ResolvedOperationOutcome = Exclude<OperationOutcome, { readonly kind: 'unknown' }>

export interface ResolveUnknownOperationInput {
  readonly at: string
  /** 必须指向同一 operation 已落库的工具证据行（仅证据补记可转终态）。 */
  readonly evidenceId: string
  readonly outcome: ResolvedOperationOutcome
  /** 调用方附加的脱敏选项（额外 secretValues/secretKeys）。 */
  readonly redaction?: RedactionMaskOptions
}

// ---------------------------------------------------------------------------
// waits / decisions / input submissions
// ---------------------------------------------------------------------------

export interface WaitFormFieldInput {
  readonly path: string
  readonly label?: string
  readonly required?: true
  readonly schema: Readonly<Record<string, unknown>>
  readonly secret?: true
}

export interface WaitFormInput {
  readonly missing: readonly string[]
  readonly fields: readonly WaitFormFieldInput[]
}

export interface OpenWaitInput {
  readonly id: string
  readonly runId: string
  readonly operationId: string
  readonly kind: WaitKind
  readonly createdAt: string
  readonly expiresAt: string
  readonly form?: WaitFormInput
  readonly summary?: string
  /** 审批等待的脱敏参数摘要；公开 openWait 必须显式提供，内部事务化 nextWait/waits 可由 store 以操作 argsSummary 补齐。 */
  readonly argsRedacted?: Readonly<Record<string, unknown>>
  readonly card?: ConfirmationCard
  /** 调用方附加的脱敏选项（额外 secretValues/secretKeys）。 */
  readonly redaction?: RedactionMaskOptions
}

export interface WaitMutationResult {
  readonly wait: WaitView
  readonly operation: OperationView
  readonly events: readonly RunEvent[]
}

export interface DecideWaitInput {
  readonly decisionId: string
  readonly action: DecisionAction
  /** 决定者来自身份头；此处只允许 display name，actorId 取方法入参（身份头）。 */
  readonly actorName?: string
  readonly decidedAt: string
  /** 调用方附加的脱敏选项（额外 secretValues/secretKeys）。 */
  readonly redaction?: RedactionMaskOptions
}

export interface DecideWaitResult {
  readonly decision: DecisionView
  readonly wait: WaitView
  readonly operation: OperationView
  readonly events: readonly RunEvent[]
  readonly replayed: boolean
}

export interface CloseWaitInput {
  readonly status: 'expired' | 'cancelled'
  readonly at: string
}

export interface SubmitWaitInputInput {
  readonly submissionId: string
  /** 可选；出现时必须逐字符等于 wait 绑定的 operationId（≤128）。 */
  readonly idempotencyKey?: string
  readonly inputVersion: number
  readonly values: Readonly<Record<string, unknown>>
  readonly submittedAt: string
  /**
   * 重新校验后的操作状态（由调用方/上层校验器判定）；缺省：`missing` 非空则 awaiting_input，否则 ready。
   * 仅允许 awaiting_input / awaiting_approval / ready 三值。
   */
  readonly operationStatus?: 'awaiting_input' | 'awaiting_approval' | 'ready'
  /** 重新校验后仍缺的字段（仅 operationStatus === 'awaiting_input' 时有意义）。 */
  readonly missing?: readonly string[]
  /** 字段级 schema 校验失败（已脱敏、有界）；非空时 store 在事务内原子拒绝，不写任何新版本。 */
  readonly schemaErrors?: readonly {
    readonly path: string
    readonly message: string
    readonly keyword?: string
  }[]
  /** 内部校验结论：操作是否仍需人工确认；为 true 时服务端强制落 awaiting_approval，绝不落 ready。 */
  readonly needsApproval?: boolean
  /** 新提交字段带来的 secret 路径，与操作既有 secret_fields 取并集。 */
  readonly secretFieldPaths?: readonly string[]
  /** B-03：下一次等待（仍缺参或需人工确认时）与本次提交同事务创建。 */
  readonly nextWait?: OpenWaitInput
  /** 调用方附加的脱敏选项（额外 secretValues/secretKeys）。 */
  readonly redaction?: RedactionMaskOptions
}

export interface SubmitWaitInputResult {
  readonly submission: InputSubmissionView
  readonly wait: WaitView
  readonly operation: OperationView
  readonly events: readonly RunEvent[]
  readonly replayed: boolean
  /** 同事务创建的新等待（若 nextWait 已提交）。 */
  readonly waitOpened?: WaitView
}

// ---------------------------------------------------------------------------
// session entries
// ---------------------------------------------------------------------------

export interface SessionEntryDraftBase {
  readonly id: string
  readonly conversationId: string
  readonly createdAt: string
  readonly runId?: string
}

export type SessionEntryDraft =
  | (SessionEntryDraftBase & { readonly kind: 'user_input'; readonly text: string })
  | (SessionEntryDraftBase & {
      readonly kind: 'assistant_message'
      readonly attempt?: number
      readonly text: string
      readonly toolCalls: readonly AssistantToolCallInput[]
      readonly privateState?: AssistantPrivateState
    })
  | (SessionEntryDraftBase & {
      readonly kind: 'tool_result'
      readonly operationId: string
      readonly status: ToolResultOutcome
      readonly text: string
      readonly truncated?: boolean
      readonly isError?: boolean
      readonly code?: ErrorCode
      readonly chart?: ToolChartPayload
      /** 模型入参非法时的合成失败结果：没有持久 Operation，仍写入同一批次的 tool_result。 */
      readonly syntheticFailure?: true
    })
  | (SessionEntryDraftBase & {
      readonly kind: 'system_revision'
      readonly revision: number
      readonly changedSections: readonly SystemSectionRef[]
      readonly toolsAdded?: readonly string[]
      readonly toolsRemoved?: readonly string[]
    })
  | (SessionEntryDraftBase & {
      readonly kind: 'summary'
      readonly runId: string
      readonly attempt: number
      readonly summaryId: string
      readonly fromSeq: number
      readonly toSeq: number
      readonly coversCount: number
      readonly strategy: SummaryStrategy
      readonly generatedAt: string
      readonly model?: string
      readonly budget: number
      readonly text: string
    })

export interface AppendSessionEntryOptions {
  readonly redaction?: RedactionMaskOptions
}

export interface AppendSessionEntryResult {
  readonly entry: SessionEntry
  readonly events: readonly RunEvent[]
}

export interface EntriesPageQuery {
  readonly afterSeq?: number
  readonly limit?: number
}

export interface EntriesPage {
  readonly entries: readonly SessionEntryView[]
  readonly nextAfterSeq: number | null
}

export interface InternalEntriesPage {
  readonly entries: readonly SessionEntry[]
  readonly nextAfterSeq: number | null
}

export interface ApplyToolBatchEntry {
  readonly draft: SessionEntryDraft
  readonly options?: AppendSessionEntryOptions
}

/** M5：同一事务内批量创建操作或批量提交条目；任一步失败整批回滚。 */
export interface ApplyToolBatchInput {
  readonly operations?: readonly CreateOperationInput[]
  readonly entries?: readonly ApplyToolBatchEntry[]
  /** B-03：与操作/条目同事务创建的等待列表。 */
  readonly waits?: readonly OpenWaitInput[]
}

export interface ApplyToolBatchResult {
  readonly operations: readonly OperationView[]
  readonly entries: readonly SessionEntry[]
  readonly waits: readonly WaitView[]
  readonly events: readonly RunEvent[]
}

/** 宿主审批执行所需的持久记录快照（含内部 argsDigest，绝不经公开 DTO 暴露）。 */
export interface ApprovedOperationSnapshot {
  readonly operation: OperationView
  readonly decision: DecisionView
  readonly wait: WaitView
  readonly run: RunView
  readonly argsDigest: string
}

/** N7 提交幂等记录（跨重启持久化；列名避开 secret/token/proof 等禁用词）。 */
export interface RuntimeRunSubmission {
  readonly actorId: string
  readonly idempotencyKey: string
  readonly bodyDigest: string
  readonly runId: string
  readonly conversationId?: string
  /** 仅排队中尚未写入会话的 keyed run 保留待落账的用户输入文本。 */
  readonly inputText?: string
  readonly entryId?: string
  readonly createdAt: string
}

export interface RecordRunSubmissionInput {
  readonly actorId: string
  readonly idempotencyKey: string
  readonly bodyDigest: string
  readonly runId: string
  readonly conversationId?: string
  readonly inputText?: string
  readonly entryId?: string
  readonly createdAt: string
}

/** M-01：带幂等键的提交受理（同步持久 queued run + 用户输入 + 幂等记录，同事务）。 */
export interface AcceptRunSubmissionInput {
  readonly actorId: string
  readonly idempotencyKey: string
  readonly bodyDigest: string
  readonly runId: string
  readonly conversationId?: string
  readonly text: string
  readonly entryId: string
  readonly createdAt: string
}

export interface AcceptRunSubmissionResult {
  readonly replayed: boolean
  readonly submission: RuntimeRunSubmission
  readonly run: RunView
}

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

export interface ReadRunEventsOptions {
  readonly afterSeq?: number
  readonly limit?: number
}

export interface ReadRunEventsResult {
  readonly events: readonly RunEvent[]
  readonly lastEventSeq: number
}

/** A-07：同一读事务内取事件页、lastEventSeq 与 run 视图，SSE 以此判断终帧不会漏读。 */
export interface ReadRunEventsSnapshotResult extends ReadRunEventsResult {
  readonly run: RunView
}

// ---------------------------------------------------------------------------
// A04-2 checkpoints (internal; not part of the public wire/snapshot contract)
// ---------------------------------------------------------------------------

/** 持久检查点阶段：表示「下一步」，不替代 run.status / operations / waits 权威。 */
export type RunCheckpointPhase = 'reconcile' | 'wait' | 'model' | 'dispatch' | 'finalize' | 'terminal'

export interface RunCheckpointView {
  /** null = 旧版本遗留行（A04-2 只允许受限本地对账，不晋升）。 */
  readonly phase: string | null
  readonly revision: number
}

export interface CheckpointRunView {
  readonly runId: string
  readonly actorId: string
  readonly status: RunStatus
  readonly phase: string | null
  readonly revision: number
  /** 有效会话归属：已绑定 conversation_id 优先，其次同 actor submission 映射。 */
  readonly effectiveConversationId?: string
  readonly createdAt: string
}

export interface ClaimCheckpointResult {
  readonly claimed: boolean
  readonly checkpoint: RunCheckpointView
}

// ---------------------------------------------------------------------------
// audit / tool evidence
// ---------------------------------------------------------------------------

export interface AuditInputCapture {
  readonly value: unknown
  readonly truncated: boolean
}

export interface AuditOutputCapture {
  readonly mode: 'summary' | 'full'
  readonly value: unknown
  readonly truncated: boolean
}

export interface AppendAuditInput {
  readonly id: string
  readonly runId: string
  readonly operationId: string
  readonly inputVersion: number
  readonly createdAt: string
  readonly at: string
  /** 调用方身份头里解析出的 display name（可选）。 */
  readonly actorName?: string
  /** 决定者（与 actorId 分离；审批记录的审计用）。 */
  readonly decidedBy?: string
  readonly attempt?: number
  readonly toolName?: string
  readonly toolKind?: ToolKind
  readonly riskLevel?: RiskLevel
  readonly outbound: boolean
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly reason?: string
  readonly details?: Readonly<Record<string, unknown>>
  readonly httpStatus?: number
  readonly inputHash: string
  /** 仅内部列；公开审计视图不含。 */
  readonly argsDigest?: string
  readonly elapsedMs: number
  readonly waitMs?: number
  readonly capset?: string
  readonly capsetVersion?: string
  readonly providerCallId?: string
  /** `audit.logInput` 同义：true 才落脱敏后的入参。 */
  readonly logInput?: boolean
  readonly rawInput?: unknown
  /** `audit.logOutput` 同义：'summary' 只落键名与字节数，true 落脱敏后的值。 */
  readonly logOutput?: false | 'summary' | true
  readonly rawOutput?: unknown
  readonly redaction?: RedactionMaskOptions
}

export interface RuntimeAuditView {
  readonly id: string
  readonly at: string
  readonly createdAt: string
  readonly runId: string
  readonly operationId: string
  readonly inputVersion: number
  readonly decisionId?: string
  readonly attempt?: number
  readonly actorId: string
  readonly actorName?: string
  readonly decidedBy?: string
  readonly tool: string
  readonly toolKind: ToolKind
  readonly riskLevel?: RiskLevel
  readonly outbound: boolean
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly reason?: string
  readonly details?: Readonly<Record<string, unknown>>
  readonly httpStatus?: number
  readonly inputHash: string
  readonly elapsedMs: number
  readonly waitMs?: number
  readonly capset?: string
  readonly capsetVersion?: string
  readonly providerCallId?: string
  readonly input?: AuditInputCapture
  readonly output?: AuditOutputCapture
}

export const TOOL_EVIDENCE_KINDS = ['result', 'failure', 'unknown', 'recovery'] as const
export type ToolEvidenceKind = (typeof TOOL_EVIDENCE_KINDS)[number]

export interface RecordToolEvidenceInput {
  readonly id: string
  readonly runId: string
  readonly operationId: string
  readonly inputVersion: number
  readonly kind: ToolEvidenceKind
  readonly ok: boolean
  readonly outbound: boolean
  readonly code?: ErrorCode
  readonly reason?: string
  /** 已脱敏、有界（≤8KiB，超限显式截断并置 truncated）；此处只存摘要，不存上游原始响应体。 */
  readonly summary?: string
  readonly chart?: ToolChartPayload
  readonly elapsedMs?: number
  readonly waitMs?: number
  readonly auditId?: string
  readonly createdAt: string
  readonly redaction?: RedactionMaskOptions
}

export interface RuntimeToolEvidenceView {
  readonly id: string
  readonly runId: string
  readonly operationId: string
  readonly inputVersion: number
  readonly kind: ToolEvidenceKind
  readonly ok: boolean
  readonly outbound: boolean
  readonly code?: ErrorCode
  readonly reason?: string
  readonly summary?: string
  readonly truncated?: boolean
  readonly chart?: ToolChartPayload
  readonly elapsedMs?: number
  readonly waitMs?: number
  readonly auditId?: string
  readonly createdAt: string
}

// ---------------------------------------------------------------------------
// 仓储接口
// ---------------------------------------------------------------------------

export interface RuntimeStore {
  /** 释放连接并归还库锁（幂等）。 */
  close(): void
  /** 追加“事件已提交”监听器（COMMIT 成功后回调）；返回取消订阅函数。 */
  subscribeEventsCommitted?(listener: RuntimeEventsCommittedListener): () => void
  /** 生命周期模块专用：将多个已校验存储原语组合为一个 SQLite 写事务（仅同步回调；异常整批回滚）。 */
  transaction<T>(fn: () => T): T
  /** A04-2：读取 Run 检查点（内部；旧 NULL-phase 行 phase=null）。 */
  getCheckpoint(actorId: string, runId: string): RunCheckpointView
  /** A04-2：按持久受理顺序（created_at ASC, rowid ASC）列出全部非终态 Run 的检查点与有效会话。 */
  listCheckpointRuns(): readonly CheckpointRunView[]
  /** A04-2：以 revision 为条件的持久领取 CAS；成功时 revision+1（不改变 phase，不改旧 NULL-phase 行）。 */
  claimCheckpoint(actorId: string, runId: string, expectedRevision: number): ClaimCheckpointResult
  // W6b conversations（产品面与内部投影严格分流）
  createConversation(actorId: string, input: CreateConversationInput): ConversationSummary
  listConversations(actorId: string, query?: ListConversationsQuery): ConversationListResponse
  getConversationDetail(actorId: string, conversationId: string): ConversationDetail
  renameConversation(actorId: string, conversationId: string, title: string): ConversationSummary
  archiveConversation(actorId: string, conversationId: string, archived: boolean, at?: string): ConversationSummary
  setConversationArchived(actorId: string, conversationId: string, archived: boolean, at?: string): ConversationSummary
  // runs
  createRun(actorId: string, input: CreateRunInput): RunMutationResult
  /** 激活排队中的 keyed run：把提交时暂存的 conversationId 绑定到 run 行。 */
  bindRunConversation(actorId: string, runId: string, conversationId: string, at: string): RunView
  /** M-01：带幂等键的提交受理（同事务写 queued run、用户输入条目、submission 记录）。 */
  acceptRunSubmission(input: AcceptRunSubmissionInput): AcceptRunSubmissionResult
  updateRunStatus(actorId: string, runId: string, input: UpdateRunStatusInput): UpdateRunStatusResult
  /** B1：原子接受取消请求；重复取消幂等返回同一时间戳与空事件。 */
  requestCancel(actorId: string, runId: string, at: string): CancelRunResult
  getRun(actorId: string, runId: string): RunView
  getRunSnapshot(actorId: string, runId: string): RunSnapshot
  /** 仅供宿主恢复扫描；按 created_at, id 升序返回全部非终态 run。 */
  listActiveRuns(): readonly RunView[]
  listWaits(actorId: string, runId: string): readonly WaitView[]
  listOperations(actorId: string, runId: string): readonly OperationView[]
  // operations
  createOperation(actorId: string, input: CreateOperationInput): OperationMutationResult
  getOperation(actorId: string, runId: string, operationId: string): OperationView
  /** 内部专用：返回原始执行入参（可能含 secret 表单值）。永不进 DTO/事件/审计/日志。 */
  readOperationExecutionArgs(actorId: string, runId: string, operationId: string): Record<string, unknown>
  /** 内部安全：汇总该 run 全部操作的 secretFieldPaths/execution_args/内部输入供 assistant/delta 脱敏；不返回明文。 */
  readRunRedaction(actorId: string, runId: string): RedactionMaskOptions
  claimOperation(actorId: string, runId: string, operationId: string, at: string): OperationMutationResult
  settleOperation(actorId: string, runId: string, operationId: string, input: SettleOperationInput): OperationMutationResult
  resolveUnknownOperation(actorId: string, runId: string, operationId: string, input: ResolveUnknownOperationInput): OperationMutationResult
  /** 读取已批准操作及其持久 Decision/Wait/Run/argsDigest；未批准返回 undefined。 */
  readApprovedOperation(actorId: string, runId: string, operationId: string): ApprovedOperationSnapshot | undefined
  /** M5：同事务批量创建操作/批量提交条目；任一步失败整批回滚。 */
  applyToolBatch(actorId: string, runId: string, input: ApplyToolBatchInput): ApplyToolBatchResult
  // run submissions（N7 幂等）
  findRunSubmission(actorId: string, idempotencyKey: string): RuntimeRunSubmission | undefined
  findRunSubmissionByRunId(runId: string): RuntimeRunSubmission | undefined
  recordRunSubmission(input: RecordRunSubmissionInput): RuntimeRunSubmission
  // waits
  openWait(actorId: string, input: OpenWaitInput): WaitMutationResult
  getWait(actorId: string, runId: string, waitId: string): WaitView
  decideWait(actorId: string, runId: string, waitId: string, input: DecideWaitInput): DecideWaitResult
  closeWait(actorId: string, runId: string, waitId: string, input: CloseWaitInput): WaitMutationResult
  submitWaitInput(actorId: string, runId: string, waitId: string, input: SubmitWaitInputInput): SubmitWaitInputResult
  // session entries
  appendSessionEntry(actorId: string, draft: SessionEntryDraft, options?: AppendSessionEntryOptions): AppendSessionEntryResult
  listConversationEntriesForActor(actorId: string, conversationId: string, afterSeq?: number, limit?: number): EntriesPage
  listConversationEntriesInternalForActor(actorId: string, conversationId: string, query?: EntriesPageQuery): InternalEntriesPage
  getSessionEntryInternalForActor(actorId: string, conversationId: string, entryId: string): SessionEntry
  // events
  readRunEvents(actorId: string, runId: string, options?: ReadRunEventsOptions): ReadRunEventsResult
  readRunEventsSnapshot(actorId: string, runId: string, options?: ReadRunEventsOptions): ReadRunEventsSnapshotResult
  // audit & tool evidence
  appendAudit(actorId: string, input: AppendAuditInput): RuntimeAuditView
  getAudit(actorId: string, auditId: string): RuntimeAuditView
  listAudits(actorId: string, runId: string): readonly RuntimeAuditView[]
  recordToolEvidence(actorId: string, input: RecordToolEvidenceInput): RuntimeToolEvidenceView
  getToolEvidence(actorId: string, evidenceId: string): RuntimeToolEvidenceView
  listToolEvidence(actorId: string, runId: string, operationId?: string): readonly RuntimeToolEvidenceView[]
}
