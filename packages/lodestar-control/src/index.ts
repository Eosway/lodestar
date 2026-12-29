/**
 * Host assembly entry for @eosway/lodestar-control.
 *
 * P02-10a exports only the neutral facts, narrow ports, and the host port
 * aggregate. It deliberately contains no coordinator, route, runtime adapter,
 * or persistence implementation.
 */
import type {
  AdmissionPersistence,
  AuthorizationPersistence,
  ControlQueries,
  InteractionPersistence,
  OperationPersistence,
  ProgressPersistence,
  SchedulingPersistence,
} from './persistence.js'
import type {
  AuthorityPort,
  BoundReadPort,
  BusinessReadPort,
  CapabilityResolver,
  ClockPort,
  ConfirmedWritePort,
  ExecutionInstancePort,
  HostActionPort,
  ModelOutboundPort,
  NotificationPort,
  RuntimeExecutionPort,
} from './ports.js'

export type * from './facts.js'
export type * from './ports.js'
export type {
  AdmissionPersistence,
  AuthorizationPersistence,
  CommittedContextQueryInput,
  ControlQueries,
  ConversationPageQueryInput,
  InteractionPersistence,
  LifecyclePersistence,
  OperationPersistence,
  ProgressPersistence,
  RecoveryCandidatesQueryInput,
  ResourceAccessQueryInput,
  RunEventWindowQueryInput,
  RunSnapshotQueryInput,
  SchedulingPersistence,
} from './persistence.js'
export type {
  AdmissionWrite,
  ArchivedConversation,
  BoundConversation,
  ConversationDetailProjection,
  ConversationKey,
  ConversationListQuery,
  ConversationProjection,
  EntriesQuery,
  EntryProjectionRow,
  EntryWindow,
  EventProjectionRow,
  EventsQuery,
  GovernedAccessPersistence,
  GovernedAdmissionPersistence,
  GovernedAdmissionTarget,
  GovernedAcceptRunInput,
  GovernedCommandKind,
  GovernedConversationPersistence,
  GovernedCreateConversationInput,
  GovernedInternalReadPersistence,
  GovernedResourceFacts,
  GovernedResourceQuery,
  GovernedResourceTarget,
  GovernedRunReadPersistence,
  OperationProjectionRow,
  ReceiptKey,
  ReceiptRecord,
  ReceiptTarget,
  RecoveryFact,
  RenamedConversation,
  RunAdmissionWrite,
  RunDetailProjection,
  RunKey,
  RunProjectionRow,
  ScopedEventWindow,
  ScopedRunSnapshot,
  ScopedWaitList,
  WaitKey,
  WaitProjectionRow,
} from './persistence.js'
export type { SecretInputIdentity, SecretInputPort } from './capability/secret-input.js'
export { ControlConfigurationError } from './ports.js'
export { createResourceAccess } from './resource-access.js'
export { createAdmission } from './admission.js'
export { createLifecycleApplication } from './lifecycle-application.js'
export { createResumeContextLedger, createLifecycleAuthorization } from './authorization.js'
export { createLifecycleFinalization } from './finalization.js'
export { createLifecycleRecovery } from './recovery.js'
export { createLifecycleScheduler } from './scheduler.js'
export type {
  LifecycleApplication,
  LifecycleApplicationDependencies,
  LifecycleCancelCommandResult,
  LifecycleModelExecutionPort,
  LifecycleModelHandoff,
  LifecycleWaitCommandResult,
  LifecycleWaitDecisionCommand,
  LifecycleWaitInputCommand,
} from './lifecycle-application.js'
export type { LifecycleToolDefinition, LifecycleProposedCall, PreparedCall } from './capability/preparation.js'
export type { LifecycleOperationExecutor, LifecycleOperationResult } from './capability/execution.js'
export type { ResumeAuthorizationCommand, ResumeContextEntry, ResumeContextLedger } from './authorization.js'
export type {
  AccessLease,
  ApplicationFailure,
  ApplicationResult,
  EntriesAccess,
  EventDelivery,
  EventStreamAccess,
  MissingResource,
  ResourceAccessApplication,
  StreamDeliveryResult,
  TrustedResourceRequest,
} from './resource-access.js'
export type {
  AcceptedRun,
  AdmissionApplication,
  AdmissionOutcome,
  CreateConversationCommand,
  CreatedConversation,
  ReceiptConflict,
  RunAdmissionCommand,
} from './admission.js'

export interface ControlPorts {
  readonly admission: AdmissionPersistence
  readonly scheduling: SchedulingPersistence
  readonly interaction: InteractionPersistence
  readonly authorization: AuthorizationPersistence
  readonly operation: OperationPersistence
  readonly progress: ProgressPersistence
  readonly queries: ControlQueries
  readonly authority: AuthorityPort
  readonly capabilityResolver: CapabilityResolver
  readonly runtimeExecution: RuntimeExecutionPort
  readonly modelOutbound: ModelOutboundPort
  readonly businessRead: BusinessReadPort
  readonly confirmedWrite: ConfirmedWritePort
  readonly boundRead: BoundReadPort
  readonly hostAction: HostActionPort
  readonly clock: ClockPort
  readonly executionInstances: ExecutionInstancePort
  readonly notifications: NotificationPort
}
