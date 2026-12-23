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
  OperationPersistence,
  ProgressPersistence,
  RecoveryCandidatesQueryInput,
  ResourceAccessQueryInput,
  RunEventWindowQueryInput,
  RunSnapshotQueryInput,
  SchedulingPersistence,
} from './persistence.js'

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
