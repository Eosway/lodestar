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
  ConversationId,
  ConversationPage,
  CreateConversationInput,
  CreateConversationResult,
  FinalizeRunInput,
  FinalizeRunResult,
  PersistenceResult,
  RecordAuthorizationBlockInput,
  RecordCancellationInput,
  RecordCancellationResult,
  RecordOrdinaryResultInput,
  RecordOrdinaryResultResult,
  RecordVerificationEvidenceInput,
  RecordVerificationEvidenceResult,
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
  RunEventWindow,
  RunId,
  RunSnapshot,
  TrustedScope,
  ConsumeWriteDispatchInput,
  ConsumeWriteDispatchResult,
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
