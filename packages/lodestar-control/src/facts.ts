/**
 * Neutral control facts shared by the control ports and persistence adapters.
 *
 * This file owns the fact shapes. It intentionally contains types only: no
 * SQLite rows, HTTP DTOs, Pi/provider message shapes, credentials, or I/O.
 */

export type SubjectId = string
export type DomainId = string
export type ConversationId = string
export type RunId = string
export type OperationId = string
export type WaitId = string
export type DispatchId = string
export type AttemptId = string
export type CommandId = string
export type ReceiptId = string
export type EventId = string
export type TurnBatchId = string
export type AuthorizationRoundId = string
export type ContextRef = string
export type ProofRef = string
export type PermissionRef = string
export type CapabilityRef = string
export type CapabilityRevision = string
export type ContentDigest = string
export type EpochMillis = number
export type Revision = number

export interface TrustedScope {
  readonly subjectId: SubjectId
  readonly domainId: DomainId
}

export interface CommandTarget {
  readonly conversationId?: ConversationId
  readonly runId?: RunId
  readonly waitId?: WaitId
  readonly operationId?: OperationId
  readonly dispatchId?: DispatchId
  readonly authorizationRoundId?: AuthorizationRoundId
}

export interface CommandReceipt {
  readonly id: ReceiptId
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly target: CommandTarget
  readonly requestDigest: ContentDigest
  readonly committedAt: EpochMillis
}

export interface AuditFact {
  readonly action: string
  readonly actorId: SubjectId
  readonly at: EpochMillis
  readonly detail?: string
  readonly kind?: string
  readonly source?: 'subject' | 'system'
  readonly reason?: string
  readonly roundId?: AuthorizationRoundId
  readonly roundRevision?: Revision
}

export interface CommittedEvent {
  readonly id: EventId
  readonly scope: TrustedScope
  readonly conversationId?: ConversationId
  readonly runId?: RunId
  readonly sequence: number
  readonly kind: string
  readonly committedAt: EpochMillis
}

export interface ProgressPosition {
  readonly checkpointRevision: Revision
  readonly eventSequence: number
  readonly waitSequence?: number
  readonly operationSequence?: number
}

export interface ExecutionOwner {
  readonly instanceId: string
  readonly epoch: number
}

export type ConversationBinding =
  | { readonly state: 'bound'; readonly scope: TrustedScope }
  | { readonly state: 'unbound' }
  | { readonly state: 'historical-readonly'; readonly scope: TrustedScope | null }

export interface ConversationFact {
  readonly id: ConversationId
  readonly binding: ConversationBinding
  readonly createdAt: EpochMillis
  readonly sequence: number
}

export interface NormalizedRunRequest {
  readonly requestDigest: ContentDigest
}

export interface NormalizedRouteHint {
  readonly path: string
  readonly title?: string
  readonly query?: readonly string[]
}

export type AdmissionTarget = { readonly kind: 'new-conversation' } | { readonly kind: 'existing-conversation'; readonly conversationId: ConversationId }

export interface CreateConversationInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly now: EpochMillis
}

export interface CreateConversationResult {
  readonly conversation: ConversationFact
  readonly receipt: CommandReceipt
  readonly event: CommittedEvent
  readonly wakeScheduler: boolean
}

export type RunState = 'accepted' | 'running' | 'waiting' | 'cancelled' | 'finished'

export interface RunFact {
  readonly id: RunId
  readonly conversationId: ConversationId
  readonly scope: TrustedScope
  readonly state: RunState
  readonly admissionSequence: number
  readonly checkpointRevision: Revision
  readonly createdAt: EpochMillis
  readonly owner?: ExecutionOwner
  readonly terminalOutcome?: 'completed' | 'failed' | 'cancelled'
  readonly finalAnswer?: string
}

export interface AcceptRunInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly target: AdmissionTarget
  readonly request: NormalizedRunRequest
  readonly now: EpochMillis
  readonly routes?: readonly NormalizedRouteHint[] | null
}

export interface AcceptRunResult {
  readonly conversation: ConversationFact
  readonly run: RunFact
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly events: readonly CommittedEvent[]
  readonly wakeScheduler: boolean
}

export interface AuthorizationGate {
  readonly roundId: AuthorizationRoundId
  readonly revision: Revision
  readonly deadline: EpochMillis
}

export interface AuthorizationRoundRef {
  readonly roundId: AuthorizationRoundId
  readonly revision: Revision
  readonly deadline: EpochMillis
}

export interface AuthorizationProgressRef {
  readonly checkpointRevision: Revision
  readonly pendingStep: string
}

export type AuthorizationRoundStatus = 'open' | 'resumed' | 'claimed' | 'closed'
export type AuthorizationCloseReason = 'deadline-expired' | 'determinate-result'

export interface AuthorizationRoundFact {
  readonly id: AuthorizationRoundId
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly revision: Revision
  readonly firstBlockedAt: EpochMillis
  readonly deadline: EpochMillis
  readonly status: AuthorizationRoundStatus
  readonly nextStep: string
  readonly progress: AuthorizationProgressRef
  readonly acceptedRevision?: Revision
  readonly acceptedReceiptId?: ReceiptId
  readonly acceptanceContextRef?: ContextRef
  readonly claimedBy?: ExecutionOwner
  readonly closedAt?: EpochMillis
  readonly closeReason?: AuthorizationCloseReason
  /** 当前公开阻塞块标识（非终态轮才有）。 */
  readonly blockId?: string
}

export interface PublicAuthorizationProjection {
  readonly state: 'required' | 'accepted'
  readonly blockId: string
  readonly requestRevision: number
  readonly deadline: EpochMillis
}

export interface AuthorizationGrantFact {
  readonly proofRef: ProofRef
  readonly validUntil: EpochMillis
}

export interface RecordAuthorizationBlockInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly expectedRound: AuthorizationRoundRef | null
  readonly expectedProgress: AuthorizationProgressRef
  readonly blockedAt: EpochMillis
  readonly deadline: EpochMillis
  readonly reason: string
  readonly audit: AuditFact
}

export interface AuthorizationResumeReceipt {
  readonly id: ReceiptId
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly roundId: AuthorizationRoundId
  readonly requestRevision: Revision
  readonly acceptedRevision: Revision
  readonly deadline: EpochMillis
  readonly contextRef: ContextRef
  readonly committedAt: EpochMillis
  readonly wakeScheduler: boolean
  readonly blockId?: string
  readonly publicRequestRevision?: Revision
}

export interface ResumeAuthorizationInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly round: AuthorizationRoundRef
  readonly acceptedRevision: Revision
  readonly grant: AuthorizationGrantFact | null
  readonly contextRef: ContextRef
  readonly contextValidUntil: EpochMillis
  readonly now: EpochMillis
  readonly audit: AuditFact
  /** 公开续权可选绑定：只用于公开路由；私有 30 测试保持省略。 */
  readonly publicResume?: { readonly blockId: string; readonly requestRevision: Revision }
  /** 公开路由的历史重取：原回执已存在时允许不再提供新上下文。 */
  readonly replayContextValidUntil?: EpochMillis
}

export interface AuthorizationResumeReceiptRecord {
  readonly roundId: string
  readonly requestRevision: Revision
  readonly acceptedRevision: Revision
  readonly deadline: EpochMillis
  readonly contextRef: ContextRef
  readonly publicResume?: {
    readonly v: 1
    readonly runId: RunId
    readonly blockId: string
    readonly requestRevision: Revision
    readonly acceptedRevision: Revision
    readonly deadline: string
  }
}

export type AuthorizationFinalizeTrigger = 'revoked' | 'deadline'

export type AuthorizationNoRoundDisposition = 'queued' | 'returned'

export interface AuthorizationNoRoundFinalizeFact {
  readonly disposition: AuthorizationNoRoundDisposition
  readonly admissionSequence: number
  readonly queueHeadRunId: RunId | null
  readonly ownerEpoch: number
  readonly startedAt?: string
  readonly openWaitCount: number
  readonly pendingStep?: string
}

export interface AuthorizationFinalizeInput {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly now: EpochMillis
  readonly expectedProgress: ProgressPosition
  readonly ownerEpoch: number
  readonly pendingStep?: string
  readonly round: AuthorizationRoundRef | null
  readonly trigger: AuthorizationFinalizeTrigger
  /** 撤销证明引用（事务内只核已取得的当前性；不持久化原文）。 */
  readonly proofRef?: ProofRef
  readonly proofValidUntil?: EpochMillis
  /** D4-1 无轮撤销的队列/安全交还事实；有轮路径不得携带。 */
  readonly noRound?: AuthorizationNoRoundFinalizeFact
}

export type AuthorizationFinalizeResult =
  | {
      readonly kind: 'finalized'
      readonly run: RunFact
      readonly progress: ProgressPosition
      readonly receipt: CommandReceipt
      readonly events: readonly CommittedEvent[]
      readonly wakeScheduler: boolean
      readonly failureCode: 'AUTHORIZATION_REVOKED' | 'AUTHORIZATION_TIMEOUT' | 'OPERATION_OUTCOME_UNKNOWN'
      readonly causeAuditId: string
    }
  | { readonly kind: 'already-terminal'; readonly run: RunFact }
  | { readonly kind: 'cancelled-pending' }
  | { readonly kind: 'stale'; readonly reason: string }
  | { readonly kind: 'owner-active' }

export interface ResolveAuthorizationDeadlineInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly round: AuthorizationRoundRef
  readonly now: EpochMillis
  readonly audit: AuditFact
}

export interface AuthorizationDeadlineResolution {
  readonly round: AuthorizationRoundFact
  readonly closed: boolean
  readonly at: EpochMillis
  readonly receipt?: CommandReceipt
  readonly event?: CommittedEvent
}

export interface AuthorizationClosureCondition {
  readonly round: AuthorizationRoundRef
  readonly acceptedRevision: Revision
  readonly authorizedStepId: string
  readonly executionAuthorizationRevision: Revision
  readonly outcome: 'determinate' | 'unknown'
  readonly resultRef: string
  readonly nextProgress: ProgressPosition
}

export interface ClaimRunInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly expectedCheckpointRevision: Revision
  readonly owner: ExecutionOwner
  readonly now: EpochMillis
  readonly authorizationGate?: AuthorizationGate | null
  readonly expectedOwner?: ExecutionOwner | null
  readonly previousOwnerInactive?: boolean
  readonly expectedHead?: boolean
}

export interface ClaimRunResult {
  readonly run: RunFact
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly event: CommittedEvent
  readonly authorizationRound?: AuthorizationRoundFact
}

export interface ReleaseRunInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly expectedCheckpointRevision: Revision
  readonly owner: ExecutionOwner
  readonly now: EpochMillis
  readonly expectedOwner?: ExecutionOwner
}

export interface ReleaseRunResult {
  readonly run: RunFact
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly event: CommittedEvent
}

export type WaitKind = 'input' | 'confirmation'
export type WaitState = 'open' | 'resolved' | 'expired'

export interface WaitFact {
  readonly id: WaitId
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly operationId: OperationId
  readonly kind: WaitKind
  readonly state: WaitState
  readonly inputRevision: Revision
  readonly waitSequence: number
  readonly createdAt: EpochMillis
  readonly deadline?: EpochMillis
  readonly submissionId?: string
  readonly resolvedAt?: EpochMillis
}

export interface RecordWaitInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly owner: ExecutionOwner
  readonly expectedCheckpointRevision: Revision
  readonly operationId: OperationId
  readonly kind: WaitKind
  readonly inputRevision: Revision
  readonly formFields?: readonly string[]
  readonly form?: LifecycleWaitSpec['form']
  readonly approvalDeadline?: EpochMillis
  readonly now: EpochMillis
  readonly audit?: AuditFact
}

export interface RecordWaitResult {
  readonly wait: WaitFact
  readonly run: RunFact
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly event: CommittedEvent
  readonly wakeScheduler: boolean
}

export type LifecycleWaitInputValues = Readonly<Record<string, string | number | boolean>>

export type WaitDecision =
  | {
      readonly kind: 'submit'
      readonly submissionId: string
      readonly values: LifecycleWaitInputValues
      readonly submittedBy: SubjectId
    }
  | { readonly kind: 'approve'; readonly submissionId: string; readonly approvedBy: SubjectId }
  | { readonly kind: 'reject'; readonly submissionId: string; readonly rejectedBy: SubjectId }
  | { readonly kind: 'expire'; readonly at: EpochMillis }

export interface ResolveWaitInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly waitId: WaitId
  readonly expectedInputRevision: Revision
  readonly decision: WaitDecision
  readonly now: EpochMillis
  readonly audit?: AuditFact
  readonly nextWait?: LifecycleWaitSpec | null
  readonly approvalBinding?: ApprovalBinding
  readonly submitPreparation?: LifecycleSubmitPreparation
  readonly secretReplayReceiptId?: string
}

export interface SecretInputReplayFact {
  readonly operationId: string
  readonly waitId: string
  readonly receiptId: string
  readonly inputRevision: number
  readonly deadline: number
  readonly generation: string
  readonly paths: readonly string[]
}

export interface RecoverSecretInput {
  readonly scope: TrustedScope
  readonly runId: string
  readonly operationId: string
  readonly checkpoint: number
  readonly inputRevision: number
  readonly expectedOwner?: ExecutionOwner
  readonly previousOwnerInactive: boolean
  readonly now: number
  readonly wait: LifecycleWaitSpec
}

export interface ResolveWaitResult {
  readonly wait: WaitFact
  readonly run: RunFact
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly event: CommittedEvent
  readonly nextWait?: WaitFact
  readonly wakeScheduler: boolean
  readonly decisionId?: string
  readonly operationStatus?: string
  readonly approval?: ApprovalBinding
  readonly replayed?: boolean
}

export type OperationConclusion = 'succeeded' | 'failed' | 'unknown' | 'not-executed'

export interface ApprovalBinding {
  readonly confirmedBy: SubjectId
  readonly action: string
  readonly target: string
  readonly normalizedInputDigest: ContentDigest
  readonly capabilityRevision: CapabilityRevision
  readonly bindingRevision: string
  readonly semantics: string
  readonly confirmedAt: EpochMillis
  readonly approvalDeadline: EpochMillis
  readonly waitId?: WaitId
  readonly inputRevision?: Revision
}

export interface OperationResultFact {
  readonly operationId: OperationId
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly attemptId: AttemptId
  readonly conclusion: OperationConclusion
  readonly resultRef?: string
  readonly evidenceRef?: string
  readonly recordedAt: EpochMillis
  readonly dispatchId?: DispatchId
  readonly resultText?: string
  readonly isError?: boolean
  readonly truncated?: boolean
}

export interface RecordOrdinaryResultInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly owner?: ExecutionOwner
  readonly expectedCheckpointRevision?: Revision
  readonly authorizationClosure?: AuthorizationClosureCondition
  readonly operationId: OperationId
  readonly attemptId: AttemptId
  readonly batchId: TurnBatchId
  readonly batchAutoAllowed: boolean
  readonly resultDigest: ContentDigest
  readonly evidenceRef?: string
  readonly now: EpochMillis
  readonly audit?: AuditFact
  readonly conclusion?: OperationConclusion
  readonly resultRef?: string
  readonly resultText?: string
  readonly isError?: boolean
  readonly truncated?: boolean
  readonly inputRevision?: Revision
  readonly capabilityRevision?: CapabilityRevision
  readonly bindingRevision?: string
  readonly actualAction?: string
  readonly actualTarget?: string
  readonly nextProgress?: ProgressPosition
}

export interface RecordOrdinaryResultResult {
  readonly result: OperationResultFact
  readonly receipt: CommandReceipt
  readonly event: CommittedEvent
}

export interface ConsumeWriteDispatchInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly owner: ExecutionOwner
  readonly operationId: OperationId
  readonly expectedCheckpointRevision: Revision
  readonly expectedInputRevision: Revision
  readonly capabilityRevision: CapabilityRevision
  readonly bindingRevision: string
  readonly approval: ApprovalBinding
  readonly permissionRef: PermissionRef
  readonly permissionValidUntil: EpochMillis
  readonly actualAction: string
  readonly actualTarget: string
  readonly requestDigest: ContentDigest
  readonly dispatchId: DispatchId
  readonly now: EpochMillis
  readonly audit?: AuditFact
  readonly batchId?: TurnBatchId
  readonly waitId?: WaitId
  readonly verifyPlan?: {
    readonly readCapabilityRef?: CapabilityRef
    readonly verificationRevision?: string
    readonly boundReadTarget?: string
    readonly maxAttempts: number
    readonly verificationDeadline?: EpochMillis
  }
}

export interface WriteDispatchFact {
  readonly dispatchId: DispatchId
  readonly operationId: OperationId
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly owner: ExecutionOwner
  readonly inputRevision: Revision
  readonly capabilityRevision: CapabilityRevision
  readonly bindingRevision: string
  readonly requestDigest: ContentDigest
  readonly actualAction: string
  readonly actualTarget: string
  readonly approval: ApprovalBinding
  readonly permissionRef: PermissionRef
  readonly consumedAt: EpochMillis
  readonly qualificationConsumed: true
  readonly settled?: WriteOutcomeFact
}

export interface ConsumeWriteDispatchResult {
  readonly isWinner: boolean
  readonly newlyConsumed: boolean
  readonly dispatch: WriteDispatchFact
  readonly receipt: CommandReceipt
  readonly event?: CommittedEvent
}

export interface WriteOutcomeFact {
  readonly status: 'succeeded' | 'failed' | 'unknown'
  readonly responseDigest?: ContentDigest
  readonly evidenceRef?: string
  readonly recordedAt: EpochMillis
  readonly conclusion: OperationConclusion
}

export interface RecordWriteOutcomeInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly dispatchId: DispatchId
  readonly outcome: WriteOutcomeFact
  readonly expectedCheckpointRevision: Revision
  readonly nextProgress: ProgressPosition
  readonly now: EpochMillis
  readonly authorizationClosure?: AuthorizationClosureCondition
  readonly audit?: AuditFact
  readonly inputRevision?: Revision
  readonly capabilityRevision?: CapabilityRevision
  readonly bindingRevision?: string
  readonly evidenceDigest?: ContentDigest
  readonly resultRef?: string
}

export interface RecordWriteOutcomeResult {
  readonly operation: OperationResultFact
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly event: CommittedEvent
  readonly authorizationRound?: AuthorizationRoundFact
}

export interface ClaimVerificationAttemptInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly operationId: OperationId
  readonly dispatchId: DispatchId
  readonly capabilityRevision: CapabilityRevision
  readonly verificationRevision: string
  readonly expectedAttempts: number
  readonly maxAttempts: number
  readonly permissionRef: PermissionRef
  readonly boundReadTarget: string
  readonly deadline: EpochMillis
  readonly permissionValidUntil: EpochMillis
  readonly now: EpochMillis
  readonly audit?: AuditFact
}

export interface VerificationAttemptFact {
  readonly attemptId: AttemptId
  readonly scope: TrustedScope
  readonly operationId: OperationId
  readonly dispatchId: DispatchId
  readonly verificationRevision: string
  readonly attemptNumber: number
  readonly boundReadTarget: string
  readonly permissionRef: PermissionRef
  readonly deadline: EpochMillis
  readonly permissionValidUntil?: EpochMillis
  readonly claimedAt: EpochMillis
}

export interface ClaimVerificationAttemptResult {
  readonly attempt: VerificationAttemptFact
  readonly receipt: CommandReceipt
}

export interface RecordVerificationEvidenceInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly attemptId: AttemptId
  readonly operationId: OperationId
  readonly dispatchId: DispatchId
  readonly verificationRevision: string
  readonly evidenceDigest: ContentDigest
  readonly conclusion: 'succeeded' | 'failed' | 'unknown'
  readonly matchedOperation: boolean
  readonly nextProgress: ProgressPosition
  readonly now: EpochMillis
  readonly audit?: AuditFact
}

export interface RecordVerificationEvidenceResult {
  readonly operation: OperationResultFact
  readonly evidenceRef: string
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly event: CommittedEvent
}

export interface VerificationReceiptLocationFact {
  readonly runId: RunId
  readonly operationId: OperationId
  readonly dispatchId: DispatchId
  readonly verificationRevision: string
}

export interface ReadVerificationReceiptInput {
  readonly commandId: CommandId
  readonly attemptId: AttemptId
  readonly operationId: OperationId
  readonly dispatchId: DispatchId
  readonly verificationRevision: string
  readonly evidenceDigest: ContentDigest
  readonly conclusion: 'succeeded' | 'failed' | 'unknown'
  readonly matchedOperation: boolean
}

export interface VerificationReceiptProjection {
  readonly operation: OperationResultFact
  readonly evidenceRef: string
  readonly progress: { readonly checkpointRevision: Revision; readonly eventSequence: number }
  readonly receipt: CommandReceipt
  readonly event: CommittedEvent
}

export interface CommittedAssistantMessage {
  readonly messageId: string
  readonly toolCallIds: readonly string[]
  readonly contentDigest: ContentDigest
  readonly createdAt: EpochMillis
}

export interface CommittedToolResult {
  readonly toolCallId: string
  readonly operationId: OperationId
  readonly resultRef: string
  readonly conclusion: OperationConclusion
  readonly committedAt: EpochMillis
}

export interface WaitingPlanRef {
  readonly waitId: WaitId
  readonly operationIds: readonly OperationId[]
  readonly orderedToolCallIds: readonly string[]
}

export type TurnCompletion = 'tool-turn' | 'waiting' | 'terminal' | 'stopped'

export interface CommitTurnInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly owner: ExecutionOwner
  readonly expectedProgress: ProgressPosition
  readonly expectedCheckpointRevision: Revision
  readonly batchId: TurnBatchId
  readonly assistant: CommittedAssistantMessage
  readonly results: readonly CommittedToolResult[]
  readonly completion: TurnCompletion
  readonly waitingPlan?: WaitingPlanRef
  readonly nextProgress: ProgressPosition
  readonly now: EpochMillis
  readonly authorizationClosure?: AuthorizationClosureCondition
  readonly audit?: AuditFact
}

export interface CommitTurnResult {
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly events: readonly CommittedEvent[]
  readonly authorizationRound?: AuthorizationRoundFact
  readonly continuation: 'continue' | 'stop'
}

export interface RecordCancellationInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly expectedCheckpointRevision: Revision
  readonly reason: string
  readonly now: EpochMillis
  readonly audit: AuditFact
  readonly expectedOwner?: ExecutionOwner
  readonly localOnly?: boolean
}

export interface RecordCancellationResult {
  readonly run: RunFact
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly event: CommittedEvent
}

export interface FinalizeRunInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly expectedCheckpointRevision: Revision
  readonly outcome: 'completed' | 'failed' | 'cancelled'
  readonly finalAnswer?: string
  readonly expectedOwner?: ExecutionOwner
  readonly now: EpochMillis
  readonly audit?: AuditFact
  readonly failure?: { readonly code: string; readonly message: string; readonly retryable: boolean }
  readonly cancelRequested?: boolean
  readonly localOnly?: boolean
  readonly localUnknownFinalize?: {
    readonly batchId: TurnBatchId
    readonly dispatchId: DispatchId
    readonly expectedEventSequence: number
  }
}

export interface FinalizeRunResult {
  readonly run: RunFact
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly events: readonly CommittedEvent[]
}

export interface CommittedEntry {
  readonly sequence: number
  readonly kind: 'assistant' | 'tool-result' | 'answer'
  readonly digest: ContentDigest
  readonly runId?: RunId
  readonly toolCallId?: string
}

export interface ConversationPage {
  readonly conversationId: ConversationId
  readonly scope: TrustedScope
  readonly entries: readonly CommittedEntry[]
  readonly nextSequence: number | null
}

export interface RunEventWindow {
  readonly runId: RunId
  readonly scope: TrustedScope
  readonly events: readonly CommittedEvent[]
  readonly nextSequence: number
}

export interface RunSnapshot {
  readonly run: RunFact
  readonly progress: ProgressPosition
}

export interface ResourceAccessSnapshot {
  readonly scope: TrustedScope
  readonly admitted: boolean
  readonly conversation?: ConversationFact
  readonly run?: RunFact
}

export interface CommittedContextInputs {
  readonly runId: RunId
  readonly scope: TrustedScope
  readonly committedEntries: readonly CommittedEntry[]
  readonly lastSequence: number
}

export interface RecoveryCandidates {
  readonly scope: TrustedScope
  readonly runIds: readonly RunId[]
  readonly pendingOperations: readonly OperationResultFact[]
}

export type ControlQueryPurpose = 'resource-access' | 'user-history' | 'model-context' | 'run-view' | 'event-window' | 'recovery'

export type PersistenceFailureKind =
  | 'invalid-precondition'
  | 'conflict'
  | 'not-authorized'
  | 'not-found'
  | 'scope-mismatch'
  | 'idempotency-conflict'
  | 'deadline-expired'
  | 'claimed'
  | 'storage-failure'

export interface PersistenceFailure {
  readonly kind: PersistenceFailureKind
  readonly message: string
  readonly actual?: unknown
}

export type PersistenceResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: PersistenceFailure }

// ---------------------------------------------------------------------------
// P02-30 lifecycle facts (neutral control-owned shapes; no SQL/HTTP/Pi types).
// ---------------------------------------------------------------------------

export type LifecycleAuditKind =
  | 'authorization.blocked'
  | 'authorization.resumed'
  | 'authorization.deadline-expired'
  | 'authorization.determinate'
  | 'authorization.revoked'
  | 'run.cancelled'
  | 'run.finalized'

export type LifecycleEvidenceRuleKind = 'operation-result' | 'bound-read'

/** Immutable evidence rule closed set bound to one operation input revision. */
export type LifecycleEvidenceRule = { readonly kind: 'operation-result' } | { readonly kind: 'bound-read'; readonly readCapabilityRef: CapabilityRef }

/** Pending-call projection of a persisted rule; absence represents a missing rule row. */
export interface LifecyclePendingEvidenceRule {
  readonly kind: LifecycleEvidenceRuleKind
  readonly readCapabilityRef?: CapabilityRef
}

/** One scoped read proof carried by a first-time wait input submission. */
export interface LifecycleSubmitProofFact {
  readonly proofRef: ProofRef
  readonly validUntil: EpochMillis
}

/** Private first-submit proof: original input, both proofs, merged bytes and the next rule. */
export interface LifecycleSubmitPreparation {
  readonly runProof: LifecycleSubmitProofFact
  readonly waitProof: LifecycleSubmitProofFact
  readonly previousInputRevision: Revision
  readonly previousInputDigest: ContentDigest
  readonly previousEvidenceRule: LifecycleEvidenceRule
  readonly nextInputRevision: Revision
  readonly mergedJson: string
  readonly nextInputDigest: ContentDigest
  readonly nextEvidenceRule: LifecycleEvidenceRule
  readonly secretGeneration?: string
}

export interface LifecycleWaitSpec {
  readonly waitId: WaitId
  readonly operationId: OperationId
  readonly kind: WaitKind
  readonly inputRevision: Revision
  readonly deadline?: EpochMillis
  readonly form?: {
    readonly missing: readonly string[]
    readonly fields: readonly Readonly<Record<string, unknown>>[]
  }
  readonly summary?: string
  readonly argsRedacted?: Readonly<Record<string, unknown>>
  readonly card?: string
  readonly decisionRule?: 'single_actor'
}

export interface LifecyclePlannedCallInput {
  readonly toolCallId: string
  readonly operationId: OperationId
  readonly toolName: string
  readonly toolKind: string
  readonly riskLevel: string
  readonly inputRevision: Revision
  readonly argsSummary: string
  readonly argsDigest: ContentDigest
  readonly executionArgs: string
  readonly capabilityRef: string
  readonly capabilityRevision: CapabilityRevision
  readonly bindingRevision: string
  readonly evidenceRule: LifecycleEvidenceRule
  readonly wait?: LifecycleWaitSpec | null
  readonly actualAction?: string
  readonly actualTarget?: string
  readonly secretInputPaths?: readonly string[]
}

export interface RecordBatchPlanInput {
  readonly scope: TrustedScope
  readonly commandId: CommandId
  readonly runId: RunId
  readonly owner: ExecutionOwner
  readonly expectedCheckpointRevision: Revision
  readonly now: EpochMillis
  readonly batchId: TurnBatchId
  readonly assistantEntryId: string
  readonly assistantText: string
  readonly capsetRef: string
  readonly plannedAt: EpochMillis
  readonly calls: readonly LifecyclePlannedCallInput[]
  readonly initialWait?: LifecycleWaitSpec | null
  readonly messageId?: string
}

export interface RecordBatchPlanResult {
  readonly committed: true
  readonly batchId: TurnBatchId
  readonly assistantEntryId: string
  readonly progress: ProgressPosition
  readonly receipt: CommandReceipt
  readonly wait?: WaitFact
  readonly events: readonly CommittedEvent[]
  readonly wakeScheduler: boolean
}

export interface ModelContextBodyEntry {
  readonly id: string
  readonly seq: number
  readonly kind: string
  readonly createdAt: string
  readonly runId?: string
  readonly userText?: string
  readonly assistantText?: string
  readonly assistantToolCalls?: string
  readonly toolOperationId?: string
  readonly toolStatus?: string
  readonly toolText?: string
  readonly toolTruncated?: number
  readonly toolIsError?: number
  readonly toolCode?: string
  readonly toolChart?: string
  readonly toolUserSuppliedInputs?: string
}

export interface ModelContextBodyInput {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly conversationId: ConversationId
  readonly purpose: 'model-context'
  readonly attemptId?: AttemptId
  readonly owner?: ExecutionOwner
  readonly checkpointRevision?: Revision
}

export interface ModelContextBody {
  readonly runId: RunId
  readonly conversationId: ConversationId
  readonly scope: TrustedScope
  readonly throughSequence: number
  readonly routes?: readonly unknown[]
  readonly entries: readonly ModelContextBodyEntry[]
  readonly lastSequence: number
}

export interface RecoveryPageInput {
  readonly scope: TrustedScope
  readonly afterRunId?: RunId
  readonly limit?: number
}

export interface RecoveryPageRun {
  readonly runId: RunId
  readonly admissionSequence: number
  readonly status: string
  readonly checkpointRevision: Revision
  readonly owner?: ExecutionOwner
  readonly openWaitCount: number
  readonly openRound?: AuthorizationRoundFact
}

export interface RecoveryPage {
  readonly runs: readonly RecoveryPageRun[]
  readonly nextAfterRunId: RunId | null
}

export interface PendingVerificationInput {
  readonly scope: TrustedScope
  readonly afterDispatchId?: DispatchId
  readonly limit?: number
}

export interface PendingVerificationFact {
  readonly dispatchId: DispatchId
  readonly runId: RunId
  readonly operationId: OperationId
  readonly inputRevision: Revision
  readonly capabilityRevision: CapabilityRevision
  readonly bindingRevision: string
  readonly verificationRevision?: string
  readonly boundReadTarget?: string
  readonly readCapabilityRef?: CapabilityRef
  readonly maxAttempts: number
  readonly attempts: number
  readonly verificationDeadline?: EpochMillis
  readonly conclusion?: OperationConclusion
}

export interface LifecyclePendingCallFact {
  readonly secretInput?: {
    readonly paths: readonly string[]
    readonly generation?: string
    readonly deadline?: number
  }
  readonly batchId: TurnBatchId
  readonly ordinal: number
  readonly toolCallId: string
  readonly operationId: OperationId
  readonly toolName: string
  readonly toolKind: string
  readonly riskLevel: string | null
  readonly inputRevision: Revision
  readonly argsSummary?: string
  readonly argsDigest?: string
  readonly executionArgs?: string
  readonly capabilityRef: string
  readonly capabilityRevision: CapabilityRevision
  readonly bindingRevision: string
  readonly evidenceRule?: LifecyclePendingEvidenceRule
  readonly conclusion?: OperationConclusion
  readonly resultRef?: string
  readonly operationStatus: string
  readonly approval?: ApprovalBinding
  readonly dispatchId?: DispatchId
  readonly verifiedLate?: boolean
}

export interface LifecycleOpenWaitFact extends WaitFact {
  readonly toolName: string
  readonly toolKind: string
  readonly riskLevel: string | null
  readonly formJson?: string
  readonly summary?: string
  readonly argsRedacted?: string
  readonly cardJson?: string
  readonly deadline: EpochMillis
  readonly rawStatus: string
}

export interface LifecycleRunState {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly conversationId: ConversationId
  readonly status: string
  readonly checkpointRevision: Revision
  readonly eventSequence: number
  readonly admissionSequence?: number
  readonly queueHeadRunId?: RunId | null
  readonly startedAt?: string
  readonly owner?: ExecutionOwner
  readonly ownerEpoch?: number
  readonly cancelRequestedAt?: string
  readonly routes?: readonly NormalizedRouteHint[]
  readonly openWaits: readonly LifecycleOpenWaitFact[]
  readonly openRound?: AuthorizationRoundFact
  readonly calls: readonly LifecyclePendingCallFact[]
  readonly batch?: {
    readonly batchId: TurnBatchId
    readonly assistantEntryId: string
    readonly assistantText: string
    readonly committed: boolean
  }
}
