/**
 * Control-owned external and execution ports.
 *
 * These interfaces are neutral: no HTTP, SQLite, Pi, provider SDK, or runtime
 * implementation types appear here. The server composition root adapts the
 * host and runtime to these shapes in a later batch.
 */
import type {
  ApprovalBinding,
  AttemptId,
  CapabilityRef,
  CapabilityRevision,
  CommandReceipt,
  CommittedAssistantMessage,
  CommittedToolResult,
  ContentDigest,
  ConversationId,
  DispatchId,
  EpochMillis,
  ExecutionOwner,
  OperationId,
  PermissionRef,
  ProofRef,
  ProgressPosition,
  RunId,
  TrustedScope,
  TurnBatchId,
  TurnCompletion,
  WaitId,
  WriteDispatchFact,
} from './facts.js'

export interface ClockPort {
  now(): EpochMillis
}

export interface ExecutionInstancePort {
  isActive(instanceId: string): Promise<boolean>
}

/** A04-4 private host execution authority; never exposed to HTTP/SDK clients. */
export interface RunExecutionAuthorizationBinding {
  readonly scope: TrustedScope
  readonly runId: RunId
  /** Round-scoped binding (round revocation / reauthorize). Absent for no-round D4-1 checks. */
  readonly roundId?: string
  readonly requestRevision?: number
  /** Actual pending step for returned runs; omitted for never-claimed queued runs. */
  readonly pendingStep?: string
  readonly checkpointRevision: number
  /** D4-1 no-round binding fields. */
  readonly eventSequence?: number
  readonly noRound?: 'queued' | 'returned'
  readonly admissionSequence?: number
  readonly queueHeadRunId?: RunId | null
  readonly ownerEpoch?: number
  readonly startedAt?: string
  readonly openWaitCount?: number
}

export type RunExecutionAuthorizationDecision =
  | {
      readonly outcome: 'granted'
      readonly scope: TrustedScope
      readonly runId: RunId
      readonly roundId?: string
      readonly requestRevision?: number
      readonly pendingStep?: string
      readonly checkpointRevision: number
      readonly proofRef: ProofRef
      readonly grantValidUntil: EpochMillis
    }
  | {
      readonly outcome: 'revoked'
      readonly scope: TrustedScope
      readonly runId: RunId
      readonly reason?: string
      readonly roundId?: string
      readonly requestRevision?: number
      readonly pendingStep?: string
      readonly checkpointRevision?: number
      readonly proofRef?: ProofRef
      readonly validUntil?: EpochMillis
      readonly eventSequence?: number
      readonly noRound?: 'queued' | 'returned'
      readonly admissionSequence?: number
      readonly queueHeadRunId?: RunId | null
      readonly ownerEpoch?: number
      readonly startedAt?: string
      readonly openWaitCount?: number
    }
  | { readonly outcome: 'unavailable'; readonly scope: TrustedScope; readonly runId: RunId; readonly reason?: string }

export interface RunExecutionAuthorityPort {
  authorizeRunExecution(input: RunExecutionAuthorizationBinding & { readonly now: EpochMillis }): Promise<RunExecutionAuthorizationDecision>
}

export interface CommittedNotification {
  readonly scope: TrustedScope
  readonly conversationId?: ConversationId
  readonly runId?: RunId
  readonly eventSequence: number
  readonly committedAt: EpochMillis
}

export interface TerminalNotification {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly status: 'completed' | 'failed' | 'cancelled'
}

export interface NotificationPort {
  notifyCommitted(notification: CommittedNotification): Promise<void>
  notifyTerminal?(notification: TerminalNotification): Promise<void>
}

export type AuthorizationPurpose = 'read' | 'subscribe' | 'model' | 'tool' | 'verification' | 'host-write'

export interface AuthorityRequest {
  readonly scope: TrustedScope
  readonly purpose: AuthorizationPurpose
  readonly action: string
  readonly target: string
  readonly fieldScope?: readonly string[]
  readonly authorizationRef?: ProofRef
  readonly now: EpochMillis
  /**
   * Actual persisted tool name for Control's `operation.execute` request.
   * Present only for that tool execution request; per-tool hosts must fail
   * closed when this field is missing, non-string, empty or unknown.
   */
  readonly toolName?: string
}

export type AuthorityDecision =
  | {
      readonly outcome: 'granted'
      readonly scope: TrustedScope
      readonly validUntil: EpochMillis
      readonly proofRef: ProofRef
      readonly fieldScope?: readonly string[]
    }
  | { readonly outcome: 'denied'; readonly reason: string }
  | { readonly outcome: 'unverifiable'; readonly reason: string }

export interface AuthorityPort {
  authorize(request: AuthorityRequest): Promise<AuthorityDecision>
}

export interface CapabilityResolutionRequest {
  readonly capsetRef: string
  readonly capabilityRef: CapabilityRef
  readonly capabilityRevision: CapabilityRevision
  readonly mode: 'preparation' | 'dispatch' | 'verification'
  readonly inputDigest: ContentDigest
}

export interface CapabilityResolution {
  readonly capabilityRef: CapabilityRef
  readonly revision: CapabilityRevision
  readonly preparableFields: readonly string[]
  readonly confirmationRequired: boolean
  readonly requestMapping: {
    readonly bindingRevision: string
    readonly normalizedInputDigest: ContentDigest
  }
  readonly evidenceRule: { readonly kind: 'operation-result' } | { readonly kind: 'bound-read'; readonly readCapabilityRef: CapabilityRef }
}

export type CapabilityResolutionResult =
  | { readonly outcome: 'resolved'; readonly value: CapabilityResolution }
  | { readonly outcome: 'missing' }
  | { readonly outcome: 'incompatible'; readonly reason: string }

export interface CapabilityResolver {
  resolve(request: CapabilityResolutionRequest): Promise<CapabilityResolutionResult>
}

export interface RuntimeExecutionStart {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly owner: ExecutionOwner
  readonly committedProgress: ProgressPosition
  readonly permissionRef: PermissionRef
  /** P02-30 lifecycle attempt binding; absent for P02-10 baseline callers. */
  readonly capabilityRevision?: string
  readonly contextDigest?: ContentDigest
}

export interface RuntimeTurnHandoff {
  readonly batchId: TurnBatchId
  readonly assistant: CommittedAssistantMessage
  readonly results: readonly CommittedToolResult[]
  readonly completion: TurnCompletion
  readonly waitingPlan?: {
    readonly waitId: WaitId
    readonly operationIds: readonly OperationId[]
    readonly orderedToolCallIds: readonly string[]
  }
  readonly stopReason?: string
  /** P02-30 lifecycle handoff discriminator; baseline handoffs omit it. */
  readonly lifecycleKind?: 'proposal' | 'stopped'
  readonly stoppedReason?: 'model-length' | 'model-error' | 'aborted' | 'invalid-proposal'
}

export type RuntimeExecutionOutcome =
  | { readonly kind: 'turn-handoff'; readonly handoff: RuntimeTurnHandoff }
  | { readonly kind: 'waiting'; readonly waitId: WaitId; readonly operationIds: readonly OperationId[] }
  | { readonly kind: 'stopped'; readonly reason: string }
  | { readonly kind: 'terminal'; readonly finalAnswer?: string }

export interface RuntimeContinuationDecision {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly batchId: TurnBatchId
  readonly receipt: CommandReceipt
  readonly continuation: 'continue' | 'stop'
}

export interface RuntimeExecutionPort {
  startOrResume(input: RuntimeExecutionStart): Promise<RuntimeExecutionOutcome>
  deliverContinuation(decision: RuntimeContinuationDecision): Promise<void>
}

export type OutboundPurpose = 'model' | 'business-read' | 'confirmed-write' | 'bound-read' | 'host-action'

export interface OutboundPermissionBinding {
  readonly permissionRef: PermissionRef
  readonly scope: TrustedScope
  readonly purpose: OutboundPurpose
  readonly target: string
  readonly requestDigest: ContentDigest
  readonly attemptId: AttemptId
  readonly dispatchId?: DispatchId
  readonly approval?: ApprovalBinding
  readonly validUntil: EpochMillis
}

export interface OutboundRequest {
  readonly permission: OutboundPermissionBinding
  readonly payloadDigest: ContentDigest
  readonly now: EpochMillis
}

export interface BoundReadAttribution {
  readonly operationId: OperationId
  readonly dispatchId: DispatchId
  readonly target: string
  readonly requestDigest: ContentDigest
  readonly serialNumber?: string
  readonly priorSerialNumber?: string
}

export interface OutboundReceipt {
  readonly requestDigest: ContentDigest
  readonly attemptId: AttemptId
  readonly receivedAt: EpochMillis
  readonly responseDigest?: ContentDigest
  readonly evidenceRef?: string
  readonly attribution?: BoundReadAttribution
}

export interface ModelOutboundPort {
  send(request: OutboundRequest): Promise<OutboundReceipt>
}

export interface BusinessReadPort {
  read(request: OutboundRequest): Promise<OutboundReceipt>
}

export interface ConfirmedWritePort {
  dispatch(request: OutboundRequest & { readonly dispatchQualification: WriteDispatchFact }): Promise<OutboundReceipt>
}

export interface BoundReadPort {
  readBound(
    request: OutboundRequest & {
      readonly originalOperationId: OperationId
      readonly readCapabilityRef: CapabilityRef
    }
  ): Promise<OutboundReceipt>
}

export type HostAction =
  | { readonly kind: 'navigate'; readonly target: string }
  | { readonly kind: 'draft'; readonly target: string; readonly draftDigest: ContentDigest }
  | {
      readonly kind: 'field-suggestion'
      readonly target: string
      readonly field: string
      readonly valueDigest: ContentDigest
    }
  | {
      readonly kind: 'write'
      readonly target: string
      readonly requestDigest: ContentDigest
      readonly qualification: WriteDispatchFact
    }

export type AdmissionGateToken = string & { readonly __brand: 'AdmissionGateToken' }

export type BusinessAttemptBindingHandle = string & { readonly __brand: 'BusinessAttemptBindingHandle' }

export interface BusinessAttemptBindingRequest {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly purpose: 'business-read' | 'confirmed-write' | 'bound-read'
  readonly attemptId: AttemptId
  readonly dispatchId?: DispatchId
  readonly operationId?: OperationId
}

export type BusinessAttemptBindingResult =
  | { readonly kind: 'deferred'; readonly reason: 'credential-unavailable' }
  | { readonly kind: 'ready'; readonly handle: BusinessAttemptBindingHandle; readonly release: () => void }

export interface BusinessAttemptBindingDiscard {
  readonly attemptId?: AttemptId
  readonly handle?: BusinessAttemptBindingHandle
  readonly terminateDispatch?: boolean
}

export interface BusinessAttemptBindingPort {
  acquire(request: BusinessAttemptBindingRequest): Promise<BusinessAttemptBindingResult>
  release(handle: BusinessAttemptBindingHandle): void
  discardVerification?(scope: TrustedScope, runId: RunId, dispatchId: DispatchId, discard?: BusinessAttemptBindingDiscard): void
}

export class ControlConfigurationError extends Error {
  readonly code: 'business_attempt_binding_port_required'

  constructor(code: 'business_attempt_binding_port_required' = 'business_attempt_binding_port_required') {
    super(`control configuration error: ${code}`)
    this.name = 'ControlConfigurationError'
    this.code = code
  }
}

export interface HostActionPort {
  perform(request: { readonly permission: OutboundPermissionBinding; readonly action: HostAction; readonly now: EpochMillis }): Promise<OutboundReceipt>
}
