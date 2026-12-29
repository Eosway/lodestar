/**
 * Narrow persistence ports owned by control.
 *
 * Each port exposes only the operations its owning module needs. There is no
 * generic transaction callback, table CRUD, database handle, or RuntimeStore
 * surface. A physical adapter may share one transaction executor internally,
 * but callers only receive the narrow interface injected for their module.
 */
import type {
  AcceptRunInput,
  AcceptRunResult,
  AttemptId,
  AuthorizationDeadlineResolution,
  AuthorizationRoundFact,
  AuthorizationResumeReceipt,
  ClaimRunInput,
  ClaimRunResult,
  ClaimVerificationAttemptInput,
  ClaimVerificationAttemptResult,
  CommitTurnInput,
  CommitTurnResult,
  CommittedContextInputs,
  CommandId,
  CommandReceipt,
  ContentDigest,
  ConversationId,
  ConversationFact,
  ConversationPage,
  CreateConversationInput,
  CreateConversationResult,
  FinalizeRunInput,
  FinalizeRunResult,
  EpochMillis,
  OperationId,
  PersistenceResult,
  RecordAuthorizationBlockInput,
  RecordCancellationInput,
  RecordCancellationResult,
  RecordOrdinaryResultInput,
  RecordOrdinaryResultResult,
  RecordVerificationEvidenceInput,
  RecordVerificationEvidenceResult,
  ReadVerificationReceiptInput,
  RecordWaitInput,
  RecordWaitResult,
  RecordWriteOutcomeInput,
  RecordWriteOutcomeResult,
  RecoveryCandidates,
  ReleaseRunInput,
  ReleaseRunResult,
  ResolveAuthorizationDeadlineInput,
  ResolveWaitInput,
  ResolveWaitResult,
  ResourceAccessSnapshot,
  ResumeAuthorizationInput,
  RunFact,
  RunEventWindow,
  RunId,
  RunSnapshot,
  TrustedScope,
  WaitId,
  ConsumeWriteDispatchInput,
  ConsumeWriteDispatchResult,
  ModelContextBody,
  ModelContextBodyInput,
  LifecycleRunState,
  PendingVerificationFact,
  PendingVerificationInput,
  RecordBatchPlanInput,
  RecordBatchPlanResult,
  RecoveryPage,
  RecoveryPageInput,
  VerificationReceiptLocationFact,
} from './facts.js'

export type * from './facts.js'

export interface AdmissionPersistence {
  createConversation(input: CreateConversationInput): Promise<PersistenceResult<CreateConversationResult>>
  acceptRun(input: AcceptRunInput): Promise<PersistenceResult<AcceptRunResult>>
}

export interface SchedulingPersistence {
  claimRun(input: ClaimRunInput): Promise<PersistenceResult<ClaimRunResult>>
  releaseRun(input: ReleaseRunInput): Promise<PersistenceResult<ReleaseRunResult>>
}

export interface InteractionPersistence {
  recordWait(input: RecordWaitInput): Promise<PersistenceResult<RecordWaitResult>>
  resolveWait(input: ResolveWaitInput): Promise<PersistenceResult<ResolveWaitResult>>
}

/**
 * Authorization persistence is intentionally separate from interaction
 * persistence. It owns only authorization facts, blocks, resumptions, and
 * deadline resolution; closing a round on a determinate step is carried by
 * the matching result/progress transaction under its explicit condition.
 */
export interface AuthorizationPersistence {
  readAuthorizationState(input: { readonly scope: TrustedScope; readonly runId: RunId }): Promise<PersistenceResult<AuthorizationRoundFact | null>>
  recordAuthorizationBlock(input: RecordAuthorizationBlockInput): Promise<PersistenceResult<AuthorizationRoundFact>>
  resumeAuthorization(input: ResumeAuthorizationInput): Promise<PersistenceResult<AuthorizationResumeReceipt>>
  readAuthorizationResumeReceipt?(input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly commandId: CommandId
  }): Promise<PersistenceResult<import('./facts.js').AuthorizationResumeReceiptRecord | null>>
  resolveAuthorizationDeadline(input: ResolveAuthorizationDeadlineInput): Promise<PersistenceResult<AuthorizationDeadlineResolution>>
}

export interface OperationPersistence {
  recordOrdinaryResult(input: RecordOrdinaryResultInput): Promise<PersistenceResult<RecordOrdinaryResultResult>>
  consumeWriteDispatch(input: ConsumeWriteDispatchInput): Promise<PersistenceResult<ConsumeWriteDispatchResult>>
  recordWriteOutcome(input: RecordWriteOutcomeInput): Promise<PersistenceResult<RecordWriteOutcomeResult>>
  claimVerificationAttempt(input: ClaimVerificationAttemptInput): Promise<PersistenceResult<ClaimVerificationAttemptResult>>
  recordVerificationEvidence(input: RecordVerificationEvidenceInput): Promise<PersistenceResult<RecordVerificationEvidenceResult>>
}

export interface ProgressPersistence {
  commitTurn(input: CommitTurnInput): Promise<PersistenceResult<CommitTurnResult>>
  recordCancellation(input: RecordCancellationInput): Promise<PersistenceResult<RecordCancellationResult>>
  finalizeRun(input: FinalizeRunInput): Promise<PersistenceResult<FinalizeRunResult>>
  finalizeAuthorization?(input: import('./facts.js').AuthorizationFinalizeInput): Promise<PersistenceResult<import('./facts.js').AuthorizationFinalizeResult>>
}

export interface ResourceAccessQueryInput {
  readonly purpose: 'resource-access'
  readonly scope: TrustedScope
  readonly conversationId?: ConversationId
  readonly runId?: RunId
}

export interface RunSnapshotQueryInput {
  readonly purpose: 'run-view' | 'resource-access' | 'model-context' | 'recovery'
  readonly scope: TrustedScope
  readonly runId: RunId
}

export interface RunEventWindowQueryInput {
  readonly purpose: 'event-window'
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly afterSequence?: number
  readonly limit?: number
}

export interface ConversationPageQueryInput {
  readonly purpose: 'user-history'
  readonly scope: TrustedScope
  readonly conversationId: ConversationId
  readonly afterSequence?: number
  readonly limit?: number
}

export interface CommittedContextQueryInput {
  readonly purpose: 'model-context'
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly conversationId: ConversationId
}

export interface RecoveryCandidatesQueryInput {
  readonly purpose: 'recovery'
  readonly scope: TrustedScope
  readonly limit?: number
}

export interface ControlQueries {
  readResourceAccess(input: ResourceAccessQueryInput): Promise<PersistenceResult<ResourceAccessSnapshot>>
  readRunSnapshot(input: RunSnapshotQueryInput): Promise<PersistenceResult<RunSnapshot>>
  readRunEvents(input: RunEventWindowQueryInput): Promise<PersistenceResult<RunEventWindow>>
  readConversationPage(input: ConversationPageQueryInput): Promise<PersistenceResult<ConversationPage>>
  readCommittedContextInputs(input: CommittedContextQueryInput): Promise<PersistenceResult<CommittedContextInputs>>
  readRecoveryCandidates(input: RecoveryCandidatesQueryInput): Promise<PersistenceResult<RecoveryCandidates>>
}

// ---------------------------------------------------------------------------
// P02-20 governed resource access ports (contract appendix §4.1).
//
// These additions are intentionally private to the persistence port type layer.
// The original 10a interfaces above stay untouched.
// ---------------------------------------------------------------------------

type Scoped = { readonly scope: TrustedScope }
export type ConversationKey = Scoped & { readonly conversationId: ConversationId }
export type RunKey = Scoped & { readonly runId: RunId }
export type WaitKey = RunKey & { readonly waitId: WaitId }
export type ConversationListQuery = { readonly includeArchived: boolean; readonly limit: number }
export type EntriesQuery = { readonly afterSeq: number; readonly limit: number }
export type EventsQuery = { readonly afterSequence: number; readonly limit: number; readonly throughSequence?: number }

export type GovernedCommandKind = 'conversation.create' | 'run.accept'
export type ReceiptKey = Scoped & { readonly kind: GovernedCommandKind; readonly commandId: CommandId }
export type ReceiptTarget =
  | { readonly kind: 'conversation.create'; readonly conversationId: ConversationId }
  | { readonly kind: 'run.accept'; readonly conversationId: ConversationId; readonly runId: RunId }
export type ReceiptRecord =
  | {
      readonly target: Extract<ReceiptTarget, { kind: 'conversation.create' }>
      readonly receipt: CommandReceipt
      readonly title: string
      readonly createdAt: EpochMillis
    }
  | { readonly target: Extract<ReceiptTarget, { kind: 'run.accept' }>; readonly receipt: CommandReceipt }
export type GovernedAdmissionTarget =
  { readonly kind: 'existing-conversation'; readonly conversationId: ConversationId } | { readonly kind: 'new-conversation'; readonly title: string }
export type GovernedCreateConversationInput = CreateConversationInput & { readonly title: string; readonly requestDigest: ContentDigest }
export type GovernedAcceptRunInput = Omit<AcceptRunInput, 'target'> & {
  readonly target: GovernedAdmissionTarget
  readonly text: string
}
export type AdmissionWrite<T> = { readonly kind: 'committed'; readonly value: T } | { readonly kind: 'receipt-exists' }
export type RunAdmissionWrite = AdmissionWrite<AcceptRunResult> | { readonly kind: 'archived' }

export type GovernedResourceTarget =
  | { readonly kind: 'conversation'; readonly conversationId: ConversationId }
  | { readonly kind: 'run'; readonly runId: RunId }
  | { readonly kind: 'wait'; readonly runId: RunId; readonly waitId: WaitId }
export type GovernedResourceQuery = Scoped & { readonly target: GovernedResourceTarget }
export type BoundConversation = ConversationFact & { readonly binding: { readonly state: 'bound'; readonly scope: TrustedScope } }
export type GovernedResourceFacts = ResourceAccessSnapshot &
  (
    | { readonly kind: 'conversation'; readonly conversation: BoundConversation }
    | {
        readonly kind: 'run'
        readonly admitted: true
        readonly conversation: BoundConversation
        readonly run: RunFact
      }
    | {
        readonly kind: 'wait'
        readonly admitted: true
        readonly conversation: BoundConversation
        readonly run: RunFact
        readonly waitId: WaitId
        readonly operationId: OperationId
      }
  )

type ProjectionScalar = string | number | null
export type RunProjectionRow = Readonly<Record<string, ProjectionScalar>>
export type WaitProjectionRow = Readonly<Record<string, ProjectionScalar>>
export type OperationProjectionRow = Readonly<Record<string, ProjectionScalar>>
export type EntryProjectionRow = Readonly<Record<string, ProjectionScalar>>
export type EventProjectionRow = { readonly seq: number; readonly type: string; readonly at: string; readonly payload: string }

export type ConversationProjection = {
  readonly id: ConversationId
  readonly title: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly archivedAt: string | null
  readonly pendingApprovalCount: number
  readonly pendingInputCount: number
}
export type ConversationDetailProjection = ConversationProjection & { readonly activeRunId: RunId | null }
export type RenamedConversation = { readonly conversationId: ConversationId; readonly title: string }
export type ArchivedConversation = { readonly conversationId: ConversationId; readonly archivedAt: string | null }
export type EntryWindow = { readonly entries: readonly EntryProjectionRow[]; readonly nextAfterSeq: number | null }
export type RunDetailProjection = { readonly run: RunProjectionRow; readonly conversationId: ConversationId; readonly waitingCount: number }
export type ScopedWaitList = { readonly waits: readonly WaitProjectionRow[]; readonly lastEventSeq: number }
export type ScopedRunSnapshot = RunDetailProjection & ScopedWaitList & { readonly operations: readonly OperationProjectionRow[] }
export type ScopedEventWindow = {
  readonly events: readonly EventProjectionRow[]
  readonly lastEventSeq: number
  readonly terminal: boolean
}
export type RecoveryFact = { readonly runId: RunId; readonly admitted: true }

export interface GovernedAccessPersistence {
  readResourceAccess(input: GovernedResourceQuery): Promise<PersistenceResult<GovernedResourceFacts>>
  findReceiptTarget(input: ReceiptKey): Promise<PersistenceResult<ReceiptTarget | null>>
  readReceipt(input: ReceiptKey & { readonly expectedTarget: ReceiptTarget }): Promise<PersistenceResult<ReceiptRecord>>
}

export interface GovernedAdmissionPersistence {
  createConversation(input: GovernedCreateConversationInput): Promise<PersistenceResult<AdmissionWrite<CreateConversationResult>>>
  acceptRun(input: GovernedAcceptRunInput): Promise<PersistenceResult<RunAdmissionWrite>>
}

export interface GovernedConversationPersistence {
  listConversations(input: Scoped & ConversationListQuery): Promise<PersistenceResult<readonly ConversationProjection[]>>
  readConversationDetail(input: ConversationKey): Promise<PersistenceResult<ConversationDetailProjection>>
  renameConversation(input: ConversationKey & { readonly title: string }): Promise<PersistenceResult<RenamedConversation>>
  archiveConversation(
    input: ConversationKey & { readonly archived: boolean; readonly now: EpochMillis }
  ): Promise<PersistenceResult<{ readonly kind: 'updated'; readonly value: ArchivedConversation } | { readonly kind: 'busy' }>>
  readEntries(input: ConversationKey & EntriesQuery & { readonly purpose: 'user-history' }): Promise<PersistenceResult<EntryWindow>>
}

export interface GovernedRunReadPersistence {
  readRunDetail(input: RunKey): Promise<PersistenceResult<RunDetailProjection>>
  listRunWaits(input: RunKey): Promise<PersistenceResult<ScopedWaitList>>
  readRunSnapshot(input: RunKey): Promise<PersistenceResult<ScopedRunSnapshot>>
  readRunEvents(input: RunKey & EventsQuery): Promise<PersistenceResult<ScopedEventWindow>>
  checkTransientOperation(input: RunKey & { readonly operationId: OperationId; readonly toolCallId: string }): Promise<PersistenceResult<true>>
}

export interface GovernedInternalReadPersistence {
  readCommittedContextInputs(
    input: RunKey & { readonly conversationId: ConversationId; readonly purpose: 'model-context' }
  ): Promise<PersistenceResult<CommittedContextInputs>>
  inspectRecovery(input: RunKey): Promise<PersistenceResult<RecoveryFact>>
}

// ---------------------------------------------------------------------------
// P02-30 lifecycle governance persistence ports (v2 adapter only).
// ---------------------------------------------------------------------------

export interface VerificationCleanupFact {
  readonly dispatchId: import('./facts.js').DispatchId
  readonly runId: RunId
  readonly operationId: OperationId
  readonly verificationRevision: string
  readonly readCapabilityRef: import('./facts.js').CapabilityRef
  readonly boundReadTarget: string
  readonly maxAttempts: number
  readonly attempts: number
  readonly verificationDeadline: EpochMillis
  readonly callConclusion?: import('./facts.js').OperationConclusion
  readonly operationOutcomeKind?: 'succeeded' | 'failed' | 'unknown' | 'rejected' | 'expired' | 'cancelled'
}

export type { SecretInputDigestBinding } from './capability/secret-input.js'

export interface LifecyclePersistence {
  digestSecretInput?(binding: import('./capability/secret-input.js').SecretInputDigestBinding, args: Readonly<Record<string, unknown>>): string
  readSecretInputReplay?(input: {
    readonly scope: import('./facts.js').TrustedScope
    readonly runId: string
    readonly commandId: string
    readonly waitId: string
  }): Promise<PersistenceResult<import('./facts.js').SecretInputReplayFact | { readonly deadline: number } | null>>
  recoverSecretInput?(input: import('./facts.js').RecoverSecretInput): Promise<PersistenceResult<{ readonly expired: boolean }>>

  beginCallExecution?(input: {
    readonly scope: import('./facts.js').TrustedScope
    readonly runId: string
    readonly operationId: string
    readonly owner: import('./facts.js').ExecutionOwner
    readonly expectedCheckpointRevision: number
    readonly now: number
  }): Promise<PersistenceResult<{ readonly ok: true }>>
  listRecoveryScopes?(): Promise<PersistenceResult<readonly import('./facts.js').TrustedScope[]>>
  readWaitProjection?(input: {
    readonly scope: import('./facts.js').TrustedScope
    readonly runId: import('./facts.js').RunId
    readonly waitId: import('./facts.js').WaitId
  }): Promise<PersistenceResult<{ readonly id: string; readonly operationId: string }>>
  readExpiredWaits?(input: {
    readonly scope: import('./facts.js').TrustedScope
    readonly now: import('./facts.js').EpochMillis
    readonly limit?: number
  }): Promise<
    PersistenceResult<readonly { readonly runId: import('./facts.js').RunId; readonly waitId: import('./facts.js').WaitId; readonly inputVersion: number }[]>
  >
  claimRun(input: ClaimRunInput): Promise<PersistenceResult<ClaimRunResult>>
  releaseRun(input: ReleaseRunInput): Promise<PersistenceResult<ReleaseRunResult>>
  recordBatchPlan(input: RecordBatchPlanInput): Promise<PersistenceResult<RecordBatchPlanResult>>
  recordWait(input: RecordWaitInput): Promise<PersistenceResult<RecordWaitResult>>
  resolveWait(input: ResolveWaitInput): Promise<PersistenceResult<ResolveWaitResult>>
  readAuthorizationState(input: { readonly scope: TrustedScope; readonly runId: RunId }): Promise<PersistenceResult<AuthorizationRoundFact | null>>
  recordAuthorizationBlock(input: RecordAuthorizationBlockInput): Promise<PersistenceResult<AuthorizationRoundFact>>
  resumeAuthorization(input: ResumeAuthorizationInput): Promise<PersistenceResult<AuthorizationResumeReceipt>>
  resolveAuthorizationDeadline(input: ResolveAuthorizationDeadlineInput): Promise<PersistenceResult<AuthorizationDeadlineResolution>>
  recordOrdinaryResult(input: RecordOrdinaryResultInput): Promise<PersistenceResult<RecordOrdinaryResultResult>>
  consumeWriteDispatch(input: ConsumeWriteDispatchInput): Promise<PersistenceResult<ConsumeWriteDispatchResult>>
  recordWriteOutcome(input: RecordWriteOutcomeInput): Promise<PersistenceResult<RecordWriteOutcomeResult>>
  claimVerificationAttempt(input: ClaimVerificationAttemptInput): Promise<PersistenceResult<ClaimVerificationAttemptResult>>
  recordVerificationEvidence(input: RecordVerificationEvidenceInput): Promise<PersistenceResult<RecordVerificationEvidenceResult>>
  commitTurn(input: CommitTurnInput): Promise<PersistenceResult<CommitTurnResult>>
  readTurnCommitReceiptLocation(input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly commandId: CommandId
  }): Promise<PersistenceResult<{ readonly runId: RunId; readonly batchId: CommitTurnInput['batchId'] }>>
  readTurnCommitReceipt(input: CommitTurnInput): Promise<PersistenceResult<CommitTurnResult>>
  readVerificationReceiptLocation(input: {
    readonly scope: TrustedScope
    readonly attemptId: AttemptId
  }): Promise<PersistenceResult<VerificationReceiptLocationFact>>
  readVerificationReceipt(input: ReadVerificationReceiptInput & { readonly scope: TrustedScope }): Promise<PersistenceResult<RecordVerificationEvidenceResult>>
  recordCancellation(input: RecordCancellationInput): Promise<PersistenceResult<RecordCancellationResult>>
  finalizeRun(input: FinalizeRunInput): Promise<PersistenceResult<FinalizeRunResult>>
  finalizeAuthorization?(input: import('./facts.js').AuthorizationFinalizeInput): Promise<PersistenceResult<import('./facts.js').AuthorizationFinalizeResult>>
  readAuthorizationResumeReceipt?(input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly commandId: CommandId
  }): Promise<PersistenceResult<import('./facts.js').AuthorizationResumeReceiptRecord | null>>
  readModelContextBody(input: ModelContextBodyInput): Promise<PersistenceResult<ModelContextBody>>
  readRecoveryPage(input: RecoveryPageInput): Promise<PersistenceResult<RecoveryPage>>
  readPendingVerificationPage(input: PendingVerificationInput): Promise<PersistenceResult<readonly PendingVerificationFact[]>>
  readLifecycleRunState(input: { readonly scope: TrustedScope; readonly runId: RunId }): Promise<PersistenceResult<LifecycleRunState>>
  readVerificationCleanupFact?(input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly dispatchId: import('./facts.js').DispatchId
  }): Promise<PersistenceResult<VerificationCleanupFact | null>>
}
