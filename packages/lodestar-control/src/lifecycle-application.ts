import type { SecretInputPort } from './capability/secret-input.js'
import type {
  AuthorizationClosureCondition,
  AuthorizationResumeReceipt,
  CommandReceipt,
  CommitTurnInput,
  CommitTurnResult,
  CommittedEvent,
  CommittedToolResult,
  ContentDigest,
  ConversationId,
  ExecutionOwner,
  LifecycleEvidenceRule,
  LifecycleOpenWaitFact,
  LifecyclePendingEvidenceRule,
  LifecycleSubmitPreparation,
  LifecycleWaitInputValues,
  LifecycleWaitSpec,
  LifecycleRunState,
  ModelContextBody,
  NormalizedRouteHint,
  OperationResultFact,
  PersistenceResult,
  ProgressPosition,
  ReadVerificationReceiptInput,
  RecordVerificationEvidenceResult,
  ResolveWaitResult,
  RunId,
  TrustedScope,
  VerificationReceiptProjection,
} from './facts.js'
import {
  createLifecycleAuthorization,
  createResumeContextLedger,
  type LifecycleModelAuthorityValues,
  type ReauthorizeCommand,
  type ReauthorizeOutcome,
  type ResumeAuthorizationCommand,
} from './authorization.js'
import { executeLifecycleCalls, type LifecycleOperationExecutor } from './capability/execution.js'
import {
  prepareProposalCalls,
  provableEvidenceRule,
  sameEvidenceRule,
  validateArguments,
  validateResolution,
  type LifecycleProposedCall,
  type LifecycleToolDefinition,
} from './capability/preparation.js'
import { createLifecycleFinalization } from './finalization.js'
import { initialAuthorizationDeadline, localDigest, localId } from './lifecycle.js'
import type { LifecyclePersistence } from './persistence.js'
import type {
  AuthorityPort,
  BoundReadPort,
  CapabilityResolver,
  ClockPort,
  ConfirmedWritePort,
  ExecutionInstancePort,
  NotificationPort,
  RunExecutionAuthorizationBinding,
} from './ports.js'
import { createLifecycleRecovery } from './recovery.js'
import { createLifecycleScheduler } from './scheduler.js'
import { encodeTargetSegment, I_FIELDS, type TrustedResourceRequest } from './resource-access.js'
import { authorizeContextReadProof, authorizeFullProof, authorizeModelProof } from './authorization.js'

export type LifecycleModelHandoff =
  | {
      readonly kind: 'proposal'
      readonly assistant: {
        readonly entryId: string
        readonly text: string
        readonly calls: readonly LifecycleProposedCall[]
      }
      readonly attemptId: string
    }
  | {
      readonly kind: 'stopped'
      readonly reason: 'model-length' | 'model-error' | 'aborted' | 'invalid-proposal'
    }
  | {
      readonly kind: 'pre-send'
      readonly reason: 'prepared-mismatch' | 'actual-mismatch' | 'authority-lost'
    }

export interface LifecyclePreparedModelRequest {
  readonly attemptId: string
  readonly modelRef: string
  readonly contextDigest: string
  readonly toolCatalogRevision: string
}

export type LifecyclePrepareModelResult =
  | { readonly kind: 'prepared'; readonly prepared: LifecyclePreparedModelRequest }
  | { readonly kind: 'stopped'; readonly reason: 'invalid-context' | 'invalid-model' | 'projection-incomplete' }

export type LifecycleBeforeSendResult = { readonly ok: false; readonly reason: 'authority-lost' } | { readonly ok: true; readonly finalGate: () => boolean }

export interface LifecycleModelExecutionPort {
  prepare(input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly context: ModelContextBody
    readonly routes?: readonly NormalizedRouteHint[]
  }): Promise<LifecyclePrepareModelResult>
  startOrResume(input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly prepared: LifecyclePreparedModelRequest
    readonly beforeSend: (values: LifecycleModelAuthorityValues) => Promise<LifecycleBeforeSendResult> | LifecycleBeforeSendResult
  }): Promise<LifecycleModelHandoff>
  deliverContinuation(input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly batchId: string
    readonly receipt: CommandReceipt
    readonly continuation: 'continue' | 'stop'
  }): Promise<void>
  /** P02-45: stop and release the persistent Pi session for a run when this drive cycle ends. */
  stopSession?(input: { readonly scope: TrustedScope; readonly runId: RunId }): Promise<void> | void
}

export interface LifecycleWaitInputCommand {
  readonly runId: RunId
  readonly waitId: string
  readonly inputVersion: number
  readonly values: LifecycleWaitInputValues
  readonly submittedBy: string
  readonly commandId: string
}

export interface LifecycleWaitDecisionCommand {
  readonly runId: RunId
  readonly waitId: string
  readonly inputVersion: number
  readonly decision: 'approve' | 'reject'
  readonly actorId: string
  readonly commandId: string
}

export interface LifecycleWaitCommandResult {
  readonly kind: 'committed' | 'replayed'
  readonly waitId: string
  readonly operationId: string
  readonly inputVersion: number
  readonly operationStatus: string
  readonly submittedAt: string
  readonly submittedBy: string
  readonly decisionId?: string
  readonly action?: 'approve' | 'reject'
  readonly actorId?: string
  readonly wakeScheduler: boolean
  readonly resolve: ResolveWaitResult
}

export interface LifecycleCancelCommandResult {
  readonly runId: RunId
  readonly accepted: true
  readonly cancelRequestedAt: string
  readonly replayed: boolean
}

export interface LifecycleApplicationDependencies {
  readonly secretInputs?: SecretInputPort
  readonly clock: ClockPort
  readonly sha256Hex: (text: string) => string
  readonly authority: AuthorityPort
  readonly lifecycle: LifecyclePersistence
  readonly scheduler: import('./persistence.js').SchedulingPersistence
  readonly interaction: import('./persistence.js').InteractionPersistence
  readonly authorization: import('./persistence.js').AuthorizationPersistence
  readonly modelExecution: LifecycleModelExecutionPort
  readonly operationExecutor: LifecycleOperationExecutor
  readonly resolver: CapabilityResolver
  readonly definitions: readonly LifecycleToolDefinition[]
  readonly instanceId: string
  readonly executionInstances?: ExecutionInstancePort
  readonly notifications?: NotificationPort
  readonly ledger?: ReturnType<typeof createResumeContextLedger>
  readonly confirmedWrite?: ConfirmedWritePort
  readonly boundRead?: BoundReadPort
  readonly capsetRef?: string
  readonly executionAuthority?: import('./ports.js').RunExecutionAuthorityPort
  readonly businessAttemptBindings?: import('./ports.js').BusinessAttemptBindingPort
}

export interface LifecycleApplication {
  readonly instanceId: string
  readonly definitions: readonly LifecycleToolDefinition[]
  drive(scope: TrustedScope, runId: RunId, ctx?: TrustedResourceRequest): Promise<void>
  driveFromRecovery(scope: TrustedScope): Promise<void>
  registerAdmissionGate(scope: TrustedScope, runId: RunId, token: import('./ports.js').AdmissionGateToken): boolean
  releaseAdmissionGate(scope: TrustedScope, runId: RunId, token: import('./ports.js').AdmissionGateToken): boolean
  requestWake(
    scope: TrustedScope,
    runId: RunId,
    token: import('./ports.js').AdmissionGateToken,
    ctx: TrustedResourceRequest,
    verifyDispatches?: readonly string[]
  ): void
  drainPendingWake(scope: TrustedScope, runId: RunId): void
  submitWaitInput(
    ctx: TrustedResourceRequest,
    command: LifecycleWaitInputCommand
  ): Promise<
    | { readonly kind: 'ok'; readonly value: LifecycleWaitCommandResult }
    | { readonly kind: 'not-found'; readonly resource: 'run' | 'wait' }
    | { readonly kind: 'internal' }
    | { readonly kind: 'conflict'; readonly code: string }
  >
  decideWait(
    ctx: TrustedResourceRequest,
    command: LifecycleWaitDecisionCommand
  ): Promise<
    | { readonly kind: 'ok'; readonly value: LifecycleWaitCommandResult }
    | { readonly kind: 'not-found'; readonly resource: 'run' | 'wait' }
    | { readonly kind: 'internal' }
    | { readonly kind: 'conflict'; readonly code: string }
  >
  cancelRun(
    ctx: TrustedResourceRequest,
    input: { readonly runId: RunId; readonly commandId: string }
  ): Promise<
    | { readonly kind: 'ok'; readonly value: LifecycleCancelCommandResult }
    | { readonly kind: 'not-found'; readonly resource: 'run' }
    | { readonly kind: 'internal' }
    | { readonly kind: 'conflict'; readonly code: string }
  >
  resumeAuthorization(
    ctx: TrustedResourceRequest,
    command: ResumeAuthorizationCommand
  ): Promise<
    | { readonly kind: 'ok'; readonly value: AuthorizationResumeReceipt }
    | { readonly kind: 'not-found' }
    | { readonly kind: 'invalid-precondition'; readonly message: string }
  >
  reauthorize(ctx: TrustedResourceRequest, command: ReauthorizeCommand): Promise<ReauthorizeOutcome>
  finalizeAuthorization?(input: import('./facts.js').AuthorizationFinalizeInput): Promise<PersistenceResult<import('./facts.js').AuthorizationFinalizeResult>>
  readCommitTurnReceipt(
    ctx: TrustedResourceRequest,
    input: CommitTurnInput
  ): Promise<
    | { readonly kind: 'ok'; readonly value: CommitTurnResult }
    | { readonly kind: 'not-found' }
    | { readonly kind: 'conflict'; readonly code: string }
    | { readonly kind: 'internal' }
  >
  readVerificationReceipt(
    ctx: TrustedResourceRequest,
    input: ReadVerificationReceiptInput
  ): Promise<
    | { readonly kind: 'ok'; readonly value: VerificationReceiptProjection }
    | { readonly kind: 'not-found' }
    | { readonly kind: 'conflict'; readonly code: string }
    | { readonly kind: 'internal' }
  >
  mintResumeContext(input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly roundId: string
    readonly requestRevision: number
    readonly validUntil: number
  }): string
  revokeResumeContext(scope: TrustedScope, runId?: RunId): void
  close(): void
  drain?(): Promise<void>
  hasPending?(): boolean
  whenSettled?(): Promise<void>
  releaseOwners?(): Promise<void>
  hasActiveOwners?(): boolean
}

const TURN_RECEIPT_READ_FIELDS = [
  'receipt.id',
  'receipt.scope',
  'receipt.scope.subjectId',
  'receipt.scope.domainId',
  'receipt.commandId',
  'receipt.target',
  'receipt.target.runId',
  'receipt.requestDigest',
  'receipt.committedAt',
  'progress.checkpointRevision',
  'progress.eventSequence',
  'continuation',
] as const
const VERIFICATION_RECEIPT_READ_FIELDS = [
  'operation',
  'operation.operationId',
  'operation.scope',
  'operation.scope.subjectId',
  'operation.scope.domainId',
  'operation.runId',
  'operation.dispatchId',
  'operation.attemptId',
  'operation.conclusion',
  'operation.resultRef',
  'operation.evidenceRef',
  'operation.recordedAt',
  'operation.resultText',
  'operation.isError',
  'operation.truncated',
  'evidenceRef',
  'progress',
  'progress.checkpointRevision',
  'progress.eventSequence',
  'receipt',
  'receipt.id',
  'receipt.scope',
  'receipt.scope.subjectId',
  'receipt.scope.domainId',
  'receipt.commandId',
  'receipt.target',
  'receipt.target.runId',
  'receipt.target.operationId',
  'receipt.requestDigest',
  'receipt.committedAt',
  'event',
  'event.id',
  'event.scope',
  'event.scope.subjectId',
  'event.scope.domainId',
  'event.conversationId',
  'event.runId',
  'event.sequence',
  'event.kind',
  'event.committedAt',
] as const

function internalHostContext(scope: TrustedScope, isCurrent: () => boolean): TrustedResourceRequest {
  return { scope, authorizationRef: 'lifecycle-host', isCurrent }
}

function digestText(text: string): string {
  return localDigest(text)
}

const MANAGED_CONTEXT_PROPERTY = '__lodestarManagedContextV1'
const MANAGED_OUTCOMES = ['unknown', 'verified-succeeded', 'verified-failed', 'unattributed-succeeded', 'unattributed-failed'] as const

type ManagedOutcome = (typeof MANAGED_OUTCOMES)[number]
type ManagedProjectionMode = 'current-verified-success' | 'history'

interface ManagedSourcePair {
  readonly sourceRunId: string
  readonly sourceTerminal: boolean
  readonly batchId: string
  readonly assistantEntryId: string
  readonly resultEntryId: string
  readonly ordinal: number
  readonly toolCallId: string
  readonly operationId: string
  readonly dispatchId: string | null
  readonly outcomeAuditId: string | null
  readonly outcome: ManagedOutcome
}

interface ManagedSourceDescriptor {
  readonly v: 1
  readonly kind: 'source'
  readonly scope: { readonly subjectId: string; readonly domainId: string }
  readonly requestRunId: string
  readonly conversationId: string
  readonly owner: { readonly instanceId: string; readonly epoch: number }
  readonly position: { readonly checkpointRevision: number; readonly eventSequence: number }
  readonly throughSequence: number
  readonly pairs: readonly ManagedSourcePair[]
}

interface ManagedProjectionPair {
  readonly sourceRunId: string
  readonly batchId: string
  readonly assistantEntryId: string
  readonly resultEntryId: string
  readonly ordinal: number
  readonly toolCallId: string
  readonly operationId: string
  readonly dispatchId: string | null
  readonly mode: ManagedProjectionMode
  readonly outcome: ManagedOutcome
}

interface ManagedProjectionDescriptor {
  readonly v: 1
  readonly kind: 'projection'
  readonly scope: { readonly subjectId: string; readonly domainId: string }
  readonly requestRunId: string
  readonly conversationId: string
  readonly attemptId: string
  readonly owner: { readonly instanceId: string; readonly epoch: number }
  readonly position: { readonly checkpointRevision: number; readonly eventSequence: number }
  readonly throughSequence: number
  readonly pairs: readonly ManagedProjectionPair[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const names = Object.getOwnPropertyNames(record)
  if (names.length !== keys.length) return false
  return keys.every((key) => Object.hasOwn(record, key))
}

function isFrozenRecordWithKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isPlainRecord(value) || !Object.isFrozen(value) || !hasExactKeys(value, keys)) return false
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || !('value' in descriptor) || descriptor.get !== undefined || descriptor.set !== undefined) return false
    if (descriptor.enumerable !== true || descriptor.writable !== false || descriptor.configurable !== false) return false
  }
  return true
}

function isFrozenArray(value: unknown): value is readonly unknown[] {
  if (!Array.isArray(value) || !Object.isFrozen(value)) return false
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return false
  }
  return Object.keys(value).length === value.length
}

function exactNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function exactSafeNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function managedOutcomeOf(value: unknown): ManagedOutcome | undefined {
  return typeof value === 'string' && (MANAGED_OUTCOMES as readonly string[]).includes(value) ? (value as ManagedOutcome) : undefined
}

function readManagedSource(
  body: ModelContextBody
): { readonly kind: 'absent' } | { readonly kind: 'invalid' } | { readonly kind: 'valid'; readonly descriptor: ManagedSourceDescriptor } {
  const property = Object.getOwnPropertyDescriptor(body, MANAGED_CONTEXT_PROPERTY)
  if (property === undefined) return { kind: 'absent' }
  if (!('value' in property) || property.get !== undefined || property.set !== undefined) return { kind: 'invalid' }
  if (property.enumerable !== false || property.writable !== false || property.configurable !== false) return { kind: 'invalid' }
  const value = property.value
  const topKeys = ['v', 'kind', 'scope', 'requestRunId', 'conversationId', 'owner', 'position', 'throughSequence', 'pairs'] as const
  if (!isFrozenRecordWithKeys(value, topKeys)) return { kind: 'invalid' }
  if (value.v !== 1 || value.kind !== 'source') return { kind: 'invalid' }
  const scope = value.scope
  if (!isFrozenRecordWithKeys(scope, ['subjectId', 'domainId']) || !exactNonEmptyText(scope.subjectId) || !exactNonEmptyText(scope.domainId))
    return { kind: 'invalid' }
  const owner = value.owner
  if (!isFrozenRecordWithKeys(owner, ['instanceId', 'epoch']) || !exactNonEmptyText(owner.instanceId) || !exactSafeNonNegative(owner.epoch) || owner.epoch < 1)
    return { kind: 'invalid' }
  const position = value.position
  if (
    !isFrozenRecordWithKeys(position, ['checkpointRevision', 'eventSequence']) ||
    !exactSafeNonNegative(position.checkpointRevision) ||
    !exactSafeNonNegative(position.eventSequence)
  )
    return { kind: 'invalid' }
  if (!exactNonEmptyText(value.requestRunId) || !exactNonEmptyText(value.conversationId)) return { kind: 'invalid' }
  if (!exactSafeNonNegative(value.throughSequence)) return { kind: 'invalid' }
  if (!isFrozenArray(value.pairs)) return { kind: 'invalid' }
  const pairs: ManagedSourcePair[] = []
  const pairKeys = [
    'sourceRunId',
    'sourceTerminal',
    'batchId',
    'assistantEntryId',
    'resultEntryId',
    'ordinal',
    'toolCallId',
    'operationId',
    'dispatchId',
    'outcomeAuditId',
    'outcome',
  ] as const
  for (const item of value.pairs) {
    if (!isFrozenRecordWithKeys(item, pairKeys)) return { kind: 'invalid' }
    if (!exactNonEmptyText(item.sourceRunId) || typeof item.sourceTerminal !== 'boolean') return { kind: 'invalid' }
    if (!exactNonEmptyText(item.batchId) || !exactNonEmptyText(item.assistantEntryId) || !exactNonEmptyText(item.resultEntryId)) return { kind: 'invalid' }
    if (typeof item.ordinal !== 'number' || !Number.isSafeInteger(item.ordinal) || item.ordinal < 1 || item.ordinal > 256) return { kind: 'invalid' }
    if (!exactNonEmptyText(item.toolCallId) || !exactNonEmptyText(item.operationId)) return { kind: 'invalid' }
    if (item.dispatchId !== null && !exactNonEmptyText(item.dispatchId)) return { kind: 'invalid' }
    if (item.outcomeAuditId !== null && !exactNonEmptyText(item.outcomeAuditId)) return { kind: 'invalid' }
    const outcome = managedOutcomeOf(item.outcome)
    if (outcome === undefined) return { kind: 'invalid' }
    if (item.dispatchId === null && (outcome !== 'unknown' || item.outcomeAuditId === null)) return { kind: 'invalid' }
    pairs.push({
      sourceRunId: item.sourceRunId,
      sourceTerminal: item.sourceTerminal,
      batchId: item.batchId,
      assistantEntryId: item.assistantEntryId,
      resultEntryId: item.resultEntryId,
      ordinal: item.ordinal,
      toolCallId: item.toolCallId,
      operationId: item.operationId,
      dispatchId: item.dispatchId,
      outcomeAuditId: item.outcomeAuditId,
      outcome,
    })
  }
  return {
    kind: 'valid',
    descriptor: {
      v: 1,
      kind: 'source',
      scope: { subjectId: scope.subjectId, domainId: scope.domainId },
      requestRunId: value.requestRunId,
      conversationId: value.conversationId,
      owner: { instanceId: owner.instanceId, epoch: owner.epoch },
      position: { checkpointRevision: position.checkpointRevision, eventSequence: position.eventSequence },
      throughSequence: value.throughSequence,
      pairs,
    },
  }
}

function freezeRecord<T extends object>(record: T): Readonly<T> {
  for (const value of Object.values(record as Record<string, unknown>)) {
    if (typeof value === 'object' && value !== null) freezeNested(value)
  }
  return Object.freeze(record)
}

function freezeNested(value: unknown): void {
  if (typeof value !== 'object' || value === null) return
  if (Array.isArray(value)) {
    for (const item of value) freezeNested(item)
    Object.freeze(value)
    return
  }
  for (const nested of Object.values(value as Record<string, unknown>)) freezeNested(nested)
  Object.freeze(value)
}

function buildManagedPrepareContext(input: {
  readonly body: ModelContextBody
  readonly source: ManagedSourceDescriptor
  readonly runId: RunId
  readonly conversationId: ConversationId
  readonly scope: TrustedScope
  readonly owner: ExecutionOwner
  readonly attemptId: string
  readonly position: { readonly checkpointRevision: number; readonly eventSequence: number }
  readonly currentBatchId: string | undefined
}): ModelContextBody | undefined {
  const { body, source } = input
  if (
    source.scope.subjectId !== input.scope.subjectId ||
    source.scope.domainId !== input.scope.domainId ||
    source.requestRunId !== input.runId ||
    source.conversationId !== input.conversationId ||
    source.owner.instanceId !== input.owner.instanceId ||
    source.owner.epoch !== input.owner.epoch ||
    source.position.checkpointRevision !== input.position.checkpointRevision ||
    source.position.eventSequence !== input.position.eventSequence ||
    source.throughSequence !== body.throughSequence
  ) {
    return undefined
  }
  const entriesById = new Map(body.entries.map((entry) => [entry.id, entry]))
  if (entriesById.size !== body.entries.length) return undefined
  const l28Ids: string[] = []
  for (const entry of body.entries) {
    if (entry.kind !== 'tool_result') continue
    if (entry.toolCode === 'OPERATION_OUTCOME_UNKNOWN') {
      if (entry.toolText !== '操作结果不明。' || entry.toolIsError !== 1 || entry.toolTruncated !== 0) return undefined
      l28Ids.push(entry.id)
    }
  }
  if (l28Ids.length !== source.pairs.length) return undefined
  const coveredResultIds = new Set<string>()
  let previousOrder: readonly [number, number] | undefined
  const projectionPairs: ManagedProjectionPair[] = []
  for (const pair of source.pairs) {
    if (coveredResultIds.has(pair.resultEntryId)) return undefined
    coveredResultIds.add(pair.resultEntryId)
    const assistantEntry = entriesById.get(pair.assistantEntryId)
    const resultEntry = entriesById.get(pair.resultEntryId)
    if (
      assistantEntry === undefined ||
      resultEntry === undefined ||
      assistantEntry.kind !== 'assistant_message' ||
      resultEntry.kind !== 'tool_result' ||
      assistantEntry.runId !== pair.sourceRunId ||
      resultEntry.runId !== pair.sourceRunId ||
      resultEntry.toolOperationId !== pair.operationId ||
      resultEntry.toolCode !== 'OPERATION_OUTCOME_UNKNOWN' ||
      resultEntry.toolText !== '操作结果不明。' ||
      resultEntry.toolIsError !== 1 ||
      resultEntry.toolTruncated !== 0
    ) {
      return undefined
    }
    const order: readonly [number, number] = [assistantEntry.seq, pair.ordinal]
    if (previousOrder !== undefined && (order[0] < previousOrder[0] || (order[0] === previousOrder[0] && order[1] <= previousOrder[1]))) return undefined
    previousOrder = order
    if (assistantEntry.assistantToolCalls === undefined) return undefined
    let parsedCalls: unknown
    try {
      parsedCalls = JSON.parse(assistantEntry.assistantToolCalls)
    } catch {
      return undefined
    }
    if (!Array.isArray(parsedCalls) || pair.ordinal > parsedCalls.length) return undefined
    const rawCall = parsedCalls[pair.ordinal - 1]
    if (!isPlainRecord(rawCall) || rawCall.toolCallId !== pair.toolCallId || rawCall.operationId !== pair.operationId) return undefined
    let mode: ManagedProjectionMode
    if (pair.sourceRunId !== input.runId) {
      if (!pair.sourceTerminal) return undefined
      mode = 'history'
    } else if (pair.sourceTerminal) {
      mode = 'history'
    } else if (pair.batchId === input.currentBatchId) {
      if (pair.outcome !== 'verified-succeeded') return undefined
      mode = 'current-verified-success'
    } else {
      if (pair.outcome === 'unknown') return undefined
      mode = 'history'
    }
    projectionPairs.push({
      sourceRunId: pair.sourceRunId,
      batchId: pair.batchId,
      assistantEntryId: pair.assistantEntryId,
      resultEntryId: pair.resultEntryId,
      ordinal: pair.ordinal,
      toolCallId: pair.toolCallId,
      operationId: pair.operationId,
      dispatchId: pair.dispatchId,
      mode,
      outcome: pair.outcome,
    })
  }
  if (coveredResultIds.size !== l28Ids.length || l28Ids.some((id) => !coveredResultIds.has(id))) return undefined
  if (projectionPairs.length === 0) {
    const plain: ModelContextBody = {
      runId: body.runId,
      conversationId: body.conversationId,
      scope: body.scope,
      throughSequence: body.throughSequence,
      ...(body.routes === undefined ? {} : { routes: body.routes }),
      entries: body.entries,
      lastSequence: body.lastSequence,
    }
    return plain
  }
  const rawDescriptor: ManagedProjectionDescriptor = {
    v: 1,
    kind: 'projection',
    scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
    requestRunId: input.runId,
    conversationId: input.conversationId,
    attemptId: input.attemptId,
    owner: { instanceId: input.owner.instanceId, epoch: input.owner.epoch },
    position: { checkpointRevision: input.position.checkpointRevision, eventSequence: input.position.eventSequence },
    throughSequence: body.throughSequence,
    pairs: projectionPairs,
  }
  const descriptor: ManagedProjectionDescriptor = freezeRecord(rawDescriptor) as ManagedProjectionDescriptor
  const preparedContext = { ...body }
  Object.defineProperty(preparedContext, MANAGED_CONTEXT_PROPERTY, {
    value: descriptor,
    writable: false,
    enumerable: false,
    configurable: false,
  })
  return preparedContext
}

function routeValue(candidate: unknown): { readonly path: string; readonly title?: string; readonly query?: readonly string[] } | undefined {
  if (!isPlainRecord(candidate)) return undefined
  const keys = Object.keys(candidate)
  if (keys.some((key) => key !== 'path' && key !== 'title' && key !== 'query')) return undefined
  if (typeof candidate.path !== 'string') return undefined
  if (candidate.title !== undefined && typeof candidate.title !== 'string') return undefined
  if (candidate.query !== undefined) {
    if (!Array.isArray(candidate.query) || !candidate.query.every((entry) => typeof entry === 'string')) return undefined
  }
  return {
    path: candidate.path,
    ...(candidate.title === undefined ? {} : { title: candidate.title }),
    ...(candidate.query === undefined ? {} : { query: [...(candidate.query as string[])] }),
  }
}

function routeValueEqual(left: unknown, right: unknown): boolean {
  const l = routeValue(left)
  const r = routeValue(right)
  if (l === undefined || r === undefined) return false
  if (l.path !== r.path || l.title !== r.title) return false
  if (l.query === undefined || r.query === undefined) return l.query === r.query
  if (l.query.length !== r.query.length) return false
  for (let index = 0; index < l.query.length; index += 1) if (l.query[index] !== r.query[index]) return false
  return true
}

function routeListsEqual(left: readonly unknown[] | undefined, right: readonly unknown[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) if (!routeValueEqual(left[index], right[index])) return false
  return true
}

function cloneRoutes(value: readonly NormalizedRouteHint[] | undefined): readonly NormalizedRouteHint[] | undefined {
  if (value === undefined) return undefined
  return value.map((entry) => ({
    path: entry.path,
    ...(entry.title === undefined ? {} : { title: entry.title }),
    ...(entry.query === undefined ? {} : { query: [...entry.query] }),
  }))
}

function contextRoutesMatch(stateRoutes: readonly NormalizedRouteHint[] | undefined, context: ModelContextBody): boolean {
  if (stateRoutes === undefined) return !Object.hasOwn(context, 'routes')
  const bodyRoutes = (context as { readonly routes?: unknown }).routes
  return Array.isArray(bodyRoutes) && routeListsEqual(stateRoutes, bodyRoutes)
}

function callEvidenceRule(call: { readonly evidenceRule?: LifecyclePendingEvidenceRule }): LifecycleEvidenceRule | undefined {
  const rule = call.evidenceRule
  if (rule === undefined || rule === null || typeof rule !== 'object') return undefined
  if (rule.kind === 'operation-result') return rule.readCapabilityRef === undefined ? { kind: 'operation-result' } : undefined
  if (rule.kind !== 'bound-read') return undefined
  return provableEvidenceRule({ kind: 'bound-read', readCapabilityRef: rule.readCapabilityRef })
}

function failureMessage(failure: { readonly message: string }): string {
  return failure.message
}

function projectVerificationReceipt(result: RecordVerificationEvidenceResult): VerificationReceiptProjection | undefined {
  const operation = result.operation
  const receipt = result.receipt
  const event = result.event
  const progress = result.progress
  if (
    operation === undefined ||
    operation === null ||
    receipt === undefined ||
    receipt === null ||
    receipt.target === undefined ||
    receipt.target === null ||
    event === undefined ||
    event === null ||
    progress === undefined ||
    progress === null ||
    typeof result.evidenceRef !== 'string'
  ) {
    return undefined
  }
  const projectedOperation: OperationResultFact = {
    operationId: operation.operationId,
    scope: { subjectId: operation.scope.subjectId, domainId: operation.scope.domainId },
    runId: operation.runId,
    ...(operation.dispatchId === undefined ? {} : { dispatchId: operation.dispatchId }),
    attemptId: operation.attemptId,
    conclusion: operation.conclusion,
    ...(operation.resultRef === undefined ? {} : { resultRef: operation.resultRef }),
    ...(operation.evidenceRef === undefined ? {} : { evidenceRef: operation.evidenceRef }),
    recordedAt: operation.recordedAt,
    ...(operation.resultText === undefined ? {} : { resultText: operation.resultText }),
    ...(operation.isError === undefined ? {} : { isError: operation.isError }),
    ...(operation.truncated === undefined ? {} : { truncated: operation.truncated }),
  }
  const projectedReceipt: CommandReceipt = {
    id: receipt.id,
    scope: { subjectId: receipt.scope.subjectId, domainId: receipt.scope.domainId },
    commandId: receipt.commandId,
    target: {
      ...(receipt.target.runId === undefined ? {} : { runId: receipt.target.runId }),
      ...(receipt.target.operationId === undefined ? {} : { operationId: receipt.target.operationId }),
    },
    requestDigest: receipt.requestDigest,
    committedAt: receipt.committedAt,
  }
  const projectedEvent: CommittedEvent = {
    id: event.id,
    scope: { subjectId: event.scope.subjectId, domainId: event.scope.domainId },
    ...(event.conversationId === undefined ? {} : { conversationId: event.conversationId }),
    ...(event.runId === undefined ? {} : { runId: event.runId }),
    sequence: event.sequence,
    kind: event.kind,
    committedAt: event.committedAt,
  }
  return {
    operation: projectedOperation,
    evidenceRef: result.evidenceRef,
    progress: { checkpointRevision: progress.checkpointRevision, eventSequence: progress.eventSequence },
    receipt: projectedReceipt,
    event: projectedEvent,
  }
}

export function createLifecycleApplication(deps: LifecycleApplicationDependencies): LifecycleApplication {
  if (deps.resolver === undefined || deps.resolver === null || typeof (deps.resolver as { resolve?: unknown }).resolve !== 'function') {
    throw new Error('lifecycle application requires a capability resolver')
  }
  let closed = false
  const ledger = deps.ledger ?? createResumeContextLedger()
  const shutdownListeners = new Set<() => void>()
  let shutdownAborted = false
  const shutdownSignal = {
    get aborted(): boolean {
      return shutdownAborted
    },
    addEventListener(_type: 'abort', listener: () => void, _options?: { once?: boolean }): void {
      if (!shutdownAborted) shutdownListeners.add(listener)
    },
    removeEventListener(_type: 'abort', listener: () => void): void {
      shutdownListeners.delete(listener)
    },
  }
  const shutdown = {
    signal: shutdownSignal,
    abort(): void {
      if (shutdownAborted) return
      shutdownAborted = true
      for (const listener of [...shutdownListeners]) listener()
      shutdownListeners.clear()
    },
  }
  const authorization = createLifecycleAuthorization({
    clock: deps.clock,
    authority: deps.authority,
    authorization: deps.authorization,
    lifecycle: deps.lifecycle,
    ledger,
    signal: shutdown.signal,
    ...(deps.executionAuthority === undefined ? {} : { executionAuthority: deps.executionAuthority }),
  })
  const finalization = createLifecycleFinalization({
    clock: deps.clock,
    lifecycle: deps.lifecycle,
    ...(deps.executionInstances === undefined ? {} : { executionInstances: deps.executionInstances }),
  })
  let epochCounter = 0
  const scheduler = createLifecycleScheduler({
    clock: deps.clock,
    scheduling: deps.scheduler,
    instanceId: deps.instanceId,
  })
  const recovery = createLifecycleRecovery({ clock: deps.clock, lifecycle: deps.lifecycle, limit: 100 })
  void recovery
  const activeOwners = new Map<string, ExecutionOwner>()
  const activeOwnerScopes = new Map<string, TrustedScope>()
  const roundExpired = (state: LifecycleRunState): boolean =>
    state.openRound !== undefined && state.openRound.status !== 'closed' && deps.clock.now() >= state.openRound.deadline
  const hostIsCurrent = (context: TrustedResourceRequest): boolean => {
    try {
      return context.isCurrent()
    } catch {
      return false
    }
  }
  type AttemptRoundToken = {
    readonly id: string
    readonly revision: number
    readonly deadline: number
    readonly status: string
  }
  type AttemptBaseline = {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly checkpointRevision: number
    readonly eventSequence: number
    readonly routes: readonly NormalizedRouteHint[] | undefined
    readonly round: AttemptRoundToken | undefined
  }
  const buildAttemptBaseline = (state: LifecycleRunState, scope: TrustedScope, runId: RunId, owner: ExecutionOwner): AttemptBaseline => ({
    scope: { subjectId: scope.subjectId, domainId: scope.domainId },
    runId,
    conversationId: state.conversationId,
    owner: { instanceId: owner.instanceId, epoch: owner.epoch },
    checkpointRevision: state.checkpointRevision,
    eventSequence: state.eventSequence,
    routes: cloneRoutes(state.routes),
    round:
      state.openRound === undefined
        ? undefined
        : { id: state.openRound.id, revision: state.openRound.revision, deadline: state.openRound.deadline, status: state.openRound.status },
  })
  const roundTokenStillValid = (baseline: AttemptRoundToken | undefined, fresh: LifecycleRunState['openRound'], now: number): boolean => {
    if (baseline === undefined) return fresh === undefined
    if (fresh === undefined) return false
    if (fresh.id !== baseline.id || fresh.revision !== baseline.revision || fresh.deadline !== baseline.deadline || fresh.status !== baseline.status) {
      return false
    }
    if (fresh.status !== 'closed' && now >= fresh.deadline) return false
    return true
  }
  const attemptFenceOk = (
    fresh: LifecycleRunState,
    baseline: AttemptBaseline,
    readProofValidUntil: number,
    modelProofValidUntil: number | undefined,
    hostCtx: TrustedResourceRequest
  ): boolean => {
    if (closed || shutdown.signal.aborted) return false
    if (fresh.status === 'completed' || fresh.status === 'failed' || fresh.status === 'cancelled' || fresh.cancelRequestedAt !== undefined) {
      return false
    }
    if (!hostIsCurrent(hostCtx)) return false
    if (fresh.owner === undefined || fresh.owner.instanceId !== baseline.owner.instanceId) return false
    if (fresh.owner.epoch !== baseline.owner.epoch) return false
    if (fresh.checkpointRevision !== baseline.checkpointRevision) return false
    if (fresh.eventSequence !== baseline.eventSequence) return false
    if (fresh.conversationId !== baseline.conversationId) return false
    if (!routeListsEqual(fresh.routes, baseline.routes)) return false
    const now = deps.clock.now()
    if (!roundTokenStillValid(baseline.round, fresh.openRound, now)) return false
    if (now >= readProofValidUntil) return false
    if (modelProofValidUntil !== undefined && now >= modelProofValidUntil) return false
    return true
  }
  const inFlight = new Set<string>()
  const activeDrives = new Set<Promise<void>>()
  const pendingExternal = new Set<Promise<unknown>>()
  const pendingWakes = new Map<string, PendingWake>()
  const currentGates = new Map<string, import('./ports.js').AdmissionGateToken>()
  const cleaning = new Set<string>()
  const cleanupFailed = new Set<string>()
  let draining = false
  const gateKey = (scope: TrustedScope, runId: string): string => `${scope.subjectId}\u0000${scope.domainId}\u0000${runId}`
  const trackPending = (promise: Promise<unknown>): void => {
    pendingExternal.add(promise)
    void promise.then(
      () => pendingExternal.delete(promise),
      () => pendingExternal.delete(promise)
    )
  }
  const ABORTED = Symbol('aborted')
  const raceShutdown = async <T>(promise: Promise<T>): Promise<T | typeof ABORTED> => {
    if (shutdown.signal.aborted) return ABORTED
    trackPending(promise)
    return new Promise<T | typeof ABORTED>((resolve, reject) => {
      const onAbort = (): void => resolve(ABORTED)
      shutdown.signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          shutdown.signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error: unknown) => {
          shutdown.signal.removeEventListener('abort', onAbort)
          reject(error instanceof Error ? error : new Error('operation failed'))
        }
      )
    })
  }

  async function readState(scope: TrustedScope, runId: RunId): Promise<LifecycleRunState | undefined> {
    const result = await deps.lifecycle.readLifecycleRunState({ scope, runId })
    return result.ok ? result.value : undefined
  }

  function nextOwner(previous?: { readonly epoch: number }): ExecutionOwner {
    epochCounter += 1
    return { instanceId: deps.instanceId, epoch: previous === undefined ? epochCounter : previous.epoch + 1 }
  }

  async function blockAuthority(input: {
    scope: TrustedScope
    runId: RunId
    owner: ExecutionOwner
    state: LifecycleRunState
    pendingStep: string
    reason: string
  }): Promise<void> {
    if (closed || shutdown.signal.aborted) return
    const current = await readState(input.scope, input.runId)
    if (current === undefined) return
    if (closed || shutdown.signal.aborted) return
    if (roundExpired(current)) return
    if (current.owner !== undefined && current.owner.instanceId === input.owner.instanceId && current.owner.epoch === input.owner.epoch) {
      const released = await scheduler.release(input.scope, input.runId, current.checkpointRevision, input.owner)
      if (!released.ok) return
      activeOwners.delete(input.runId)
    }
    const after = await readState(input.scope, input.runId)
    if (after === undefined) return
    if (closed || shutdown.signal.aborted) return
    if (roundExpired(after)) return
    const now = deps.clock.now()
    const expectedRound =
      after.openRound === undefined ? null : { roundId: after.openRound.id, revision: after.openRound.revision, deadline: after.openRound.deadline }
    const blockedAt = after.openRound === undefined ? now : now
    const deadline = after.openRound === undefined ? initialAuthorizationDeadline(blockedAt) : after.openRound.deadline
    const result = await authorization.recordBlock({
      scope: input.scope,
      commandId: `block_${input.runId}_${now}`,
      runId: input.runId,
      expectedRound,
      expectedProgress: { checkpointRevision: after.checkpointRevision, pendingStep: input.pendingStep },
      blockedAt,
      deadline,
      reason: input.reason,
      audit: {
        action: 'authorization.block',
        actorId: input.scope.subjectId,
        at: now,
        source: 'system',
        reason: input.reason,
        kind: expectedRound === null ? 'authorization.blocked' : 'authorization.revoked',
        roundId: after.openRound?.id,
        roundRevision: after.openRound === undefined ? 1 : after.openRound.revision + 1,
      },
    })
    if (!result.ok) return
    ledger.mint({
      scope: input.scope,
      runId: input.runId,
      roundId: result.value.id,
      requestRevision: result.value.revision,
      validUntil: result.value.deadline,
    })
  }

  type NoRoundCandidate = {
    readonly disposition: 'queued' | 'returned'
    readonly admissionSequence: number
    readonly queueHeadRunId: RunId | null
    readonly ownerEpoch: number
    readonly startedAt?: string
    readonly openWaitCount: number
    readonly pendingStep?: string
  }

  function noRoundCandidate(state: LifecycleRunState): NoRoundCandidate | undefined {
    if (state.status !== 'queued' && state.status !== 'waiting') return undefined
    if (state.owner !== undefined || state.openRound !== undefined || state.cancelRequestedAt !== undefined) return undefined
    if (typeof state.admissionSequence !== 'number' || state.queueHeadRunId === undefined) return undefined
    const ownerEpoch = state.ownerEpoch ?? 0
    if (ownerEpoch === 0) {
      if (state.status !== 'queued' || state.startedAt !== undefined || state.openWaits.length > 0 || state.calls.length > 0 || state.batch !== undefined) {
        return undefined
      }
      return {
        disposition: 'queued',
        admissionSequence: state.admissionSequence,
        queueHeadRunId: state.queueHeadRunId,
        ownerEpoch: 0,
        openWaitCount: 0,
      }
    }
    if (state.startedAt === undefined) return undefined
    const pendingStep = ((): string | undefined => {
      if (state.openWaits.length > 0) return 'wait.resolve'
      if (state.batch !== undefined && !state.batch.committed) {
        const pendingCall = state.calls.find((call) => call.conclusion === undefined)
        if (pendingCall === undefined) return 'turn.commit'
        if (pendingCall.operationStatus === 'dispatching') return 'operation.reconcile'
        if (pendingCall.operationStatus === 'ready') return 'operation.execute'
        return undefined
      }
      return 'model.request'
    })()
    if (pendingStep === undefined) return undefined
    return {
      disposition: 'returned',
      admissionSequence: state.admissionSequence,
      queueHeadRunId: state.queueHeadRunId,
      ownerEpoch,
      startedAt: state.startedAt,
      openWaitCount: state.openWaits.length,
      pendingStep,
    }
  }

  function noRoundProofCurrent(
    state: LifecycleRunState,
    candidate: NoRoundCandidate,
    decision: Extract<import('./ports.js').RunExecutionAuthorizationDecision, { outcome: 'revoked' }>,
    now: number
  ): boolean {
    if (typeof decision.proofRef !== 'string' || decision.proofRef.length === 0) return false
    if (typeof decision.validUntil !== 'number' || !Number.isSafeInteger(decision.validUntil) || decision.validUntil <= 0 || now >= decision.validUntil) {
      return false
    }
    if (
      decision.scope.subjectId !== state.scope.subjectId ||
      decision.scope.domainId !== state.scope.domainId ||
      decision.runId !== state.runId ||
      decision.noRound !== candidate.disposition ||
      decision.checkpointRevision !== state.checkpointRevision ||
      decision.eventSequence !== state.eventSequence ||
      decision.admissionSequence !== candidate.admissionSequence ||
      (decision.queueHeadRunId ?? null) !== candidate.queueHeadRunId ||
      decision.ownerEpoch !== candidate.ownerEpoch
    ) {
      return false
    }
    if (candidate.disposition === 'queued') {
      return (
        decision.startedAt === undefined &&
        (decision.openWaitCount === undefined || decision.openWaitCount === candidate.openWaitCount) &&
        decision.pendingStep === undefined
      )
    }
    return decision.startedAt === candidate.startedAt && decision.openWaitCount === candidate.openWaitCount && decision.pendingStep === candidate.pendingStep
  }

  async function settleNoRoundAuthorization(scope: TrustedScope, runId: RunId): Promise<'continue' | 'finalized' | 'relocate' | 'stop'> {
    if (closed || shutdown.signal.aborted) return 'stop'
    if (deps.executionAuthority === undefined) return 'continue'
    if (typeof deps.lifecycle.finalizeAuthorization !== 'function') return 'stop'
    const initial = await readState(scope, runId)
    if (closed || shutdown.signal.aborted) return 'stop'
    if (initial === undefined) return 'continue'
    const candidate = noRoundCandidate(initial)
    if (candidate === undefined) return 'continue'
    const binding: RunExecutionAuthorizationBinding = {
      scope: { subjectId: scope.subjectId, domainId: scope.domainId },
      runId,
      checkpointRevision: initial.checkpointRevision,
      eventSequence: initial.eventSequence,
      noRound: candidate.disposition,
      admissionSequence: candidate.admissionSequence,
      queueHeadRunId: candidate.queueHeadRunId,
      ownerEpoch: candidate.ownerEpoch,
      openWaitCount: candidate.openWaitCount,
      ...(candidate.startedAt === undefined ? {} : { startedAt: candidate.startedAt }),
      ...(candidate.pendingStep === undefined ? {} : { pendingStep: candidate.pendingStep }),
    }
    const requestedAt = deps.clock.now()
    let decision: import('./ports.js').RunExecutionAuthorizationDecision
    try {
      const raced = await raceShutdown(deps.executionAuthority.authorizeRunExecution({ ...binding, now: requestedAt }))
      if (raced === ABORTED || closed || shutdown.signal.aborted) return 'stop'
      decision = raced
    } catch {
      return 'stop'
    }
    if (decision.outcome === 'granted') return 'continue'
    if (decision.outcome !== 'revoked') return 'stop'
    const checkedAt = deps.clock.now()
    if (!noRoundProofCurrent(initial, candidate, decision, checkedAt)) return 'stop'
    const finalized = await deps.lifecycle.finalizeAuthorization({
      scope,
      runId,
      now: checkedAt,
      expectedProgress: { checkpointRevision: initial.checkpointRevision, eventSequence: initial.eventSequence },
      ownerEpoch: candidate.ownerEpoch,
      ...(candidate.pendingStep === undefined ? {} : { pendingStep: candidate.pendingStep }),
      round: null,
      trigger: 'revoked',
      proofRef: decision.proofRef,
      proofValidUntil: decision.validUntil,
      noRound: {
        disposition: candidate.disposition,
        admissionSequence: candidate.admissionSequence,
        queueHeadRunId: candidate.queueHeadRunId,
        ownerEpoch: candidate.ownerEpoch,
        openWaitCount: candidate.openWaitCount,
        ...(candidate.startedAt === undefined ? {} : { startedAt: candidate.startedAt }),
        ...(candidate.pendingStep === undefined ? {} : { pendingStep: candidate.pendingStep }),
      },
    })
    if (finalized.ok) {
      if (finalized.value.kind === 'finalized') {
        activeOwners.delete(runId)
        activeOwnerScopes.delete(runId)
        authorization.closeRunContexts(scope, runId)
        return 'finalized'
      }
      if (finalized.value.kind === 'already-terminal') return 'stop'
      if (finalized.value.kind === 'cancelled-pending' || finalized.value.kind === 'owner-active' || finalized.value.kind === 'stale') {
        return 'relocate'
      }
    }
    return 'stop'
  }

  async function settleExpiredAuthorization(
    scope: TrustedScope,
    runId: RunId,
    round: {
      readonly id: string
      readonly revision: number
      readonly deadline: number
      readonly nextStep: string
      readonly progress: { readonly checkpointRevision: number }
    },
    commandId: string
  ): Promise<void> {
    if (closed || shutdown.signal.aborted) return
    if (typeof deps.lifecycle.finalizeAuthorization === 'function') {
      const state = await readState(scope, runId)
      if (state !== undefined && state.owner === undefined) {
        const finalized = await deps.lifecycle.finalizeAuthorization({
          scope,
          runId,
          now: deps.clock.now(),
          expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
          ownerEpoch: state.ownerEpoch ?? 0,
          pendingStep: round.nextStep,
          round: { roundId: round.id, revision: round.revision, deadline: round.deadline },
          trigger: 'deadline',
        })
        if (finalized.ok) {
          if (finalized.value.kind === 'finalized') {
            activeOwners.delete(runId)
            activeOwnerScopes.delete(runId)
            authorization.closeRunContexts(scope, runId)
            return
          }
          if (finalized.value.kind === 'already-terminal' || finalized.value.kind === 'cancelled-pending') return
        }
      }
    }
    const resolved = await authorization.resolveDeadline({
      scope,
      commandId,
      runId,
      round: { roundId: round.id, revision: round.revision, deadline: round.deadline },
      now: deps.clock.now(),
      audit: {
        action: 'authorization.deadline',
        actorId: scope.subjectId,
        at: deps.clock.now(),
        source: 'system',
        reason: 'expired',
        kind: 'authorization.deadline-expired',
        roundId: round.id,
        roundRevision: round.revision,
      },
    })
    if (resolved.ok && resolved.value.closed) {
      await finalizeExpiredAuthorization(scope, runId, { id: round.id, nextStep: round.nextStep, progress: round.progress })
    }
  }

  async function finalizeExpiredAuthorization(
    scope: TrustedScope,
    runId: RunId,
    round: { readonly id: string; readonly nextStep: string; readonly progress: { readonly checkpointRevision: number } }
  ): Promise<void> {
    if (closed || shutdown.signal.aborted) return
    if (typeof deps.lifecycle.finalizeAuthorization !== 'function') return
    const fresh = await readState(scope, runId)
    if (fresh === undefined || closed || shutdown.signal.aborted) return
    if (
      fresh.status === 'completed' ||
      fresh.status === 'failed' ||
      fresh.status === 'cancelled' ||
      fresh.cancelRequestedAt !== undefined ||
      fresh.owner !== undefined
    ) {
      return
    }
    const latest = await deps.lifecycle.readAuthorizationState({ scope, runId })
    if (!latest.ok || latest.value === null) return
    const current = latest.value
    if (current.id !== round.id || current.status !== 'closed' || current.closeReason !== 'deadline-expired') return
    const finalized = await deps.lifecycle.finalizeAuthorization({
      scope,
      runId,
      now: deps.clock.now(),
      expectedProgress: { checkpointRevision: fresh.checkpointRevision, eventSequence: fresh.eventSequence },
      ownerEpoch: fresh.ownerEpoch ?? 0,
      pendingStep: round.nextStep,
      round: { roundId: current.id, revision: current.revision, deadline: current.deadline },
      trigger: 'deadline',
    })
    if (finalized.ok && finalized.value.kind === 'finalized') {
      activeOwners.delete(runId)
      activeOwnerScopes.delete(runId)
      authorization.closeRunContexts(scope, runId)
    }
  }

  async function handoffNextWait(input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly owner: ExecutionOwner
    readonly state: LifecycleRunState
  }): Promise<void> {
    if (closed) return
    const { state } = input
    if (state.batch === undefined || state.batch.committed || state.openWaits.length > 0) return
    const index = state.calls.findIndex((call) => call.conclusion === undefined)
    if (index < 0) return
    const next = state.calls[index]!
    if (next.operationStatus !== 'awaiting_input' && next.operationStatus !== 'awaiting_approval') return
    if (state.calls.slice(0, index).some((call) => call.conclusion === undefined)) return
    if (state.calls.some((call) => call.conclusion === 'unknown')) return
    const definition = deps.definitions.find((entry) => entry.toolName === next.toolName)
    const kind = next.operationStatus === 'awaiting_approval' ? 'confirmation' : 'input'
    const args = kind === 'input' ? parseWaitArguments(next.executionArgs) : undefined
    const check = args === undefined ? undefined : definition?.checkInput?.(waitToolArguments(args))
    const form = check?.kind === 'missing' ? check.form : undefined
    if (kind === 'input' && definition?.checkInput !== undefined && form === undefined) {
      const released = await scheduler.release(input.scope, input.runId, state.checkpointRevision, input.owner)
      if (released.ok) {
        activeOwners.delete(input.runId)
        activeOwnerScopes.delete(input.runId)
      }
      return
    }
    const opened = await deps.lifecycle.recordWait({
      scope: input.scope,
      commandId: `handoff_${state.batch.batchId}_${next.ordinal}_${next.operationId}`,
      runId: input.runId,
      owner: input.owner,
      expectedCheckpointRevision: state.checkpointRevision,
      operationId: next.operationId,
      kind,
      inputRevision: next.inputRevision,
      ...(kind === 'input' ? (form === undefined ? { formFields: definition?.inputFields ?? [] } : { form }) : {}),
      now: deps.clock.now(),
    })
    if (closed) return
    if (!opened.ok) {
      if (opened.failure.kind === 'not-found') return
      const fresh = await readState(input.scope, input.runId)
      if (closed) return
      if (fresh !== undefined && fresh.owner !== undefined && fresh.owner.instanceId === input.owner.instanceId && fresh.owner.epoch === input.owner.epoch) {
        await scheduler.release(input.scope, input.runId, fresh.checkpointRevision, input.owner)
      }
      activeOwners.delete(input.runId)
      activeOwnerScopes.delete(input.runId)
      return
    }
    const released = await scheduler.release(input.scope, input.runId, opened.value.progress.checkpointRevision, input.owner)
    if (released.ok) {
      activeOwners.delete(input.runId)
      activeOwnerScopes.delete(input.runId)
    }
  }

  const requireBusinessBindingPort = async (): Promise<import('./ports.js').BusinessAttemptBindingPort> => {
    if (deps.businessAttemptBindings === undefined) {
      const { ControlConfigurationError } = await import('./ports.js')
      throw new ControlConfigurationError('business_attempt_binding_port_required')
    }
    return deps.businessAttemptBindings
  }
  interface PendingContext {
    readonly ctx: TrustedResourceRequest
    readonly source: 'admission' | 'trusted'
  }
  interface PendingWake {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly qualified: boolean
    readonly trusted?: boolean
    readonly gateToken?: import('./ports.js').AdmissionGateToken
    readonly contexts: readonly PendingContext[]
    readonly independentWithoutCtx: boolean
    readonly verifyDispatches: readonly string[]
  }
  const safeCurrent = (ctx: TrustedResourceRequest): boolean => {
    try {
      return ctx.isCurrent() === true
    } catch {
      return false
    }
  }
  const mergeContext = (
    old: readonly PendingContext[] | undefined,
    ctx: TrustedResourceRequest | undefined,
    source: 'admission' | 'trusted'
  ): PendingContext[] => {
    const list = [...(old ?? [])]
    if (ctx !== undefined && !list.some((entry) => entry.ctx === ctx)) list.push({ ctx, source })
    return list
  }
  const mergeVerifyDispatches = (old: readonly string[] | undefined, incoming: readonly string[] | undefined): readonly string[] => {
    const merged = [...(old ?? [])]
    for (const entry of incoming ?? []) {
      if (typeof entry === 'string' && entry.length > 0 && !merged.includes(entry)) merged.push(entry)
    }
    return merged
  }
  const selectPendingContext = (pending: PendingWake): { readonly ok: true; readonly ctx?: TrustedResourceRequest } | { readonly ok: false } => {
    for (let index = pending.contexts.length - 1; index >= 0; index -= 1) {
      const ctx = pending.contexts[index]!.ctx
      if (safeCurrent(ctx)) return { ok: true, ctx }
    }
    if (pending.independentWithoutCtx) return { ok: true }
    return { ok: false }
  }
  const scheduleTrustedWake = (scope: TrustedScope, runId: RunId, ctx?: TrustedResourceRequest): void => {
    if (closed || draining || shutdown.signal.aborted || cleanupFailed.has(runId)) return
    const key = gateKey(scope, runId)
    const old = pendingWakes.get(key)
    pendingWakes.set(key, {
      scope,
      runId,
      qualified: true,
      trusted: true,
      contexts: mergeContext(old?.contexts, ctx, 'trusted'),
      independentWithoutCtx: old?.independentWithoutCtx === true || ctx === undefined,
      verifyDispatches: old?.verifyDispatches ?? [],
      ...((currentGates.get(key) ?? old?.gateToken) === undefined
        ? {}
        : { gateToken: (currentGates.get(key) ?? old?.gateToken) as import('./ports.js').AdmissionGateToken }),
    })
  }
  const notifyTerminalQuietly = async (scope: TrustedScope, runId: RunId, status: 'completed' | 'failed' | 'cancelled'): Promise<void> => {
    try {
      await deps.notifications?.notifyTerminal?.({ scope, runId, status })
    } catch {
      // Terminal cleanup is best-effort and must not fail the drive result.
    }
  }
  async function startClaimedDrive(
    scope: TrustedScope,
    runId: RunId,
    providedCtx?: TrustedResourceRequest,
    verifyDispatches?: readonly string[]
  ): Promise<void> {
    const taskHolder: { current?: Promise<void> } = {}
    const task: Promise<void> = (async () => {
      try {
        await driveInner(scope, runId, providedCtx)
        if (
          verifyDispatches !== undefined &&
          verifyDispatches.length > 0 &&
          providedCtx !== undefined &&
          safeCurrent(providedCtx) &&
          !closed &&
          !draining &&
          !shutdown.signal.aborted &&
          !cleanupFailed.has(runId)
        ) {
          await recoverPendingVerification(scope, runId, providedCtx, verifyDispatches)
        }
      } finally {
        try {
          try {
            await deps.modelExecution.stopSession?.({ scope, runId })
          } catch {
            cleanupFailed.add(runId)
            pendingWakes.delete(gateKey(scope, runId))
          }
          try {
            const current = await readState(scope, runId)
            if (current === undefined || current.owner === undefined) {
              activeOwners.delete(runId)
              activeOwnerScopes.delete(runId)
            }
            if (current !== undefined && (current.status === 'completed' || current.status === 'failed' || current.status === 'cancelled')) {
              await notifyTerminalQuietly(scope, runId, current.status)
            }
          } catch {
            // Reading terminal state for cleanup is best-effort.
          }
        } finally {
          inFlight.delete(runId)
          cleaning.delete(runId)
          if (taskHolder.current !== undefined) activeDrives.delete(taskHolder.current)
          if (cleanupFailed.has(runId)) {
            pendingWakes.delete(gateKey(scope, runId))
          } else if (!draining && !closed && !shutdown.signal.aborted) {
            drainPendingWake(scope, runId)
          }
        }
      }
    })()
    taskHolder.current = task
    activeDrives.add(task)
    await task
  }
  async function drive(scope: TrustedScope, runId: RunId, providedCtx?: TrustedResourceRequest): Promise<void> {
    if (closed || draining || shutdown.signal.aborted || cleanupFailed.has(runId)) return
    const key = gateKey(scope, runId)
    if (currentGates.has(key) || inFlight.has(runId) || cleaning.has(runId)) {
      scheduleTrustedWake(scope, runId, providedCtx)
      return
    }
    inFlight.add(runId)
    cleaning.add(runId)
    await startClaimedDrive(scope, runId, providedCtx)
  }
  function registerAdmissionGate(scope: TrustedScope, runId: RunId, token: import('./ports.js').AdmissionGateToken): boolean {
    if (closed || draining || shutdown.signal.aborted) return false
    const key = gateKey(scope, runId)
    const current = currentGates.get(key)
    if (current !== undefined) return current === token
    currentGates.set(key, token)
    return true
  }
  function releaseAdmissionGate(scope: TrustedScope, runId: RunId, token: import('./ports.js').AdmissionGateToken): boolean {
    const key = gateKey(scope, runId)
    if (currentGates.get(key) !== token) return false
    currentGates.delete(key)
    const pending = pendingWakes.get(key)
    if (pending !== undefined && pending.gateToken === token) {
      pendingWakes.set(key, { ...pending, qualified: true })
    }
    return true
  }
  function requestWake(
    scope: TrustedScope,
    runId: RunId,
    token: import('./ports.js').AdmissionGateToken,
    ctx: TrustedResourceRequest,
    verifyDispatches?: readonly string[]
  ): void {
    if (closed || draining || shutdown.signal.aborted || cleanupFailed.has(runId)) return
    const key = gateKey(scope, runId)
    if (currentGates.get(key) !== token) return
    const old = pendingWakes.get(key)
    pendingWakes.set(key, {
      scope,
      runId,
      qualified: old?.qualified === true,
      trusted: old?.trusted === true,
      contexts: mergeContext(old?.contexts, ctx, 'admission'),
      independentWithoutCtx: old?.independentWithoutCtx === true,
      verifyDispatches: mergeVerifyDispatches(old?.verifyDispatches, verifyDispatches),
      gateToken: token,
    })
  }
  function drainPendingWake(scope: TrustedScope, runId: RunId): void {
    if (closed || draining || shutdown.signal.aborted || cleanupFailed.has(runId)) return
    const key = gateKey(scope, runId)
    if (currentGates.has(key)) return
    if (inFlight.has(runId) || cleaning.has(runId)) return
    const pending = pendingWakes.get(key)
    if (pending === undefined || pending.qualified !== true) return
    const selected = selectPendingContext(pending)
    const verifyDispatches = pending.verifyDispatches
    pendingWakes.delete(key)
    if (!selected.ok) return
    inFlight.add(runId)
    cleaning.add(runId)
    void startClaimedDrive(scope, runId, selected.ctx, verifyDispatches).catch(() => {})
  }

  const verificationCleanupFactTerminal = async (scopeArg: TrustedScope, runId: string, dispatchId: string): Promise<boolean> => {
    const read = deps.lifecycle.readVerificationCleanupFact
    if (typeof read !== 'function') return false
    let result: Awaited<ReturnType<typeof read>>
    try {
      result = await read({ scope: scopeArg, runId: runId as never, dispatchId: dispatchId as never })
    } catch {
      return false
    }
    if (!result.ok || result.value === null) return false
    const fact = result.value
    const now = deps.clock.now()
    return (
      fact.attempts >= fact.maxAttempts ||
      now >= fact.verificationDeadline ||
      (fact.callConclusion !== undefined && fact.callConclusion !== 'unknown') ||
      fact.operationOutcomeKind === 'succeeded' ||
      fact.operationOutcomeKind === 'failed'
    )
  }

  async function recoverPendingVerification(scope: TrustedScope, runId: RunId, ctx: TrustedResourceRequest, dispatchIds?: readonly string[]): Promise<void> {
    if (closed || !safeCurrent(ctx) || deps.lifecycle.readPendingVerificationPage === undefined) return
    const wanted = dispatchIds === undefined ? undefined : new Set(dispatchIds)
    const seen = new Set<string>()
    const discard = async (item: import('./facts.js').PendingVerificationFact): Promise<void> => {
      if (!(await verificationCleanupFactTerminal(scope, item.runId, item.dispatchId))) return
      if (closed || !safeCurrent(ctx)) return
      try {
        deps.businessAttemptBindings?.discardVerification?.(scope, item.runId, item.dispatchId, { terminateDispatch: true })
      } catch {
        // Targeted verification cleanup must not fail the scan.
      }
    }
    let afterDispatchId: string | undefined
    for (let page = 0; page < 2048; page += 1) {
      if (closed) return
      let result: Awaited<ReturnType<LifecyclePersistence['readPendingVerificationPage']>>
      try {
        result = await deps.lifecycle.readPendingVerificationPage({
          scope,
          ...(afterDispatchId === undefined ? {} : { afterDispatchId }),
          limit: 50,
        })
      } catch {
        return
      }
      if (!result.ok) return
      for (const item of result.value) {
        if (item.runId !== runId) continue
        if (seen.has(item.dispatchId)) continue
        seen.add(item.dispatchId)
        if (wanted !== undefined && !wanted.has(item.dispatchId)) continue
        if (item.verificationRevision === undefined || item.readCapabilityRef === undefined || item.boundReadTarget === undefined) continue
        if (item.verificationDeadline === undefined || deps.clock.now() >= item.verificationDeadline) {
          await discard(item)
          if (closed) return
          continue
        }
        if (item.attempts >= item.maxAttempts) {
          await discard(item)
          if (closed) return
          continue
        }
        if (closed || !safeCurrent(ctx)) return
        await recoverVerification(scope, item, ctx)
      }
      if (result.value.length < 50) break
      const last = result.value[result.value.length - 1]
      if (last === undefined || last.dispatchId === afterDispatchId) break
      afterDispatchId = last.dispatchId
    }
  }

  async function recoverMissingSecret(state: LifecycleRunState, ctx: TrustedResourceRequest): Promise<'none' | 'wait' | 'expired'> {
    const recover = deps.lifecycle.recoverSecretInput
    const vault = deps.secretInputs
    if (recover === undefined || vault === undefined || state.openRound !== undefined || !state.batch || state.batch.committed) return 'none'
    const call = state.calls.find(
      (entry) =>
        entry.conclusion === undefined &&
        entry.secretInput?.generation !== undefined &&
        (entry.operationStatus === 'awaiting_approval' || entry.operationStatus === 'ready') &&
        (state.openWaits.length === 0 || state.openWaits.some((wait) => wait.operationId === entry.operationId && wait.kind === 'confirmation'))
    )
    const secret = call?.secretInput
    if (
      call === undefined ||
      secret?.generation === undefined ||
      secret.deadline === undefined ||
      call.dispatchId !== undefined ||
      (call.operationStatus !== 'awaiting_approval' && call.operationStatus !== 'ready')
    )
      return 'none'
    const { scope, runId } = state
    const identity = { scope, runId, operationId: call.operationId, inputRevision: call.inputRevision, generation: secret.generation, paths: secret.paths }
    if (vault.has(identity)) return 'none'
    const definition = deps.definitions.find((entry) => entry.toolName === call.toolName)
    const expired = deps.clock.now() >= secret.deadline
    if (
      !expired &&
      (definition?.secretInput === undefined ||
        definition.confirmation !== true ||
        JSON.stringify(definition.secretInput.paths) !== JSON.stringify(secret.paths) ||
        definition.capabilityRevision !== call.capabilityRevision ||
        definition.bindingRevision !== call.bindingRevision)
    )
      return 'wait'
    let previousOwnerInactive = false
    if (state.owner !== undefined) {
      const local = activeOwners.get(runId)
      if (local?.instanceId !== state.owner.instanceId || local.epoch !== state.owner.epoch) {
        try {
          if (deps.executionInstances === undefined || (await raceShutdown(deps.executionInstances.isActive(state.owner.instanceId))) !== false) return 'wait'
          previousOwnerInactive = true
        } catch {
          return 'wait'
        }
      }
    }
    if (!safeCurrent(ctx) || closed || shutdown.signal.aborted) return 'wait'
    if (deps.clock.now() < secret.deadline) {
      const access = await authorizeFullProof(deps.authority, {
        ctx,
        purpose: 'read',
        action: 'run.wait-target.inspect',
        target: `/runs/${encodeTargetSegment(runId)}`,
        fields: ['run.id'],
        now: deps.clock.now(),
        signal: shutdown.signal,
        onPending: trackPending,
      })
      if (!access.ok || !safeCurrent(ctx) || deps.clock.now() >= access.validUntil) return 'wait'
      const execution = await authorizeFullProof(deps.authority, {
        ctx,
        purpose: 'tool',
        action: 'operation.execute',
        target: `/runs/${runId}/operations/${call.operationId}/execute`,
        toolName: call.toolName,
        fields: ['request.action', 'request.target', 'request.arguments', 'request.capabilityRevision', 'request.bindingRevision', 'result.content'],
        now: deps.clock.now(),
        signal: shutdown.signal,
        onPending: trackPending,
      })
      if (!execution.ok || !safeCurrent(ctx) || deps.clock.now() >= Math.min(access.validUntil, execution.validUntil)) return 'wait'
    }
    const result = await recover({
      scope,
      runId,
      operationId: call.operationId,
      checkpoint: state.checkpointRevision,
      inputRevision: call.inputRevision,
      ...(state.owner === undefined ? {} : { expectedOwner: state.owner }),
      previousOwnerInactive,
      now: deps.clock.now(),
      wait: {
        waitId: localId('wait'),
        operationId: call.operationId,
        kind: 'input',
        inputRevision: call.inputRevision,
        deadline: secret.deadline,
        form: { missing: secret.paths, fields: definition?.secretInput?.fields ?? [] },
        summary: call.toolName + ' input',
      },
    })
    if (result.ok) {
      vault.discard(identity)
      return result.value.expired ? 'expired' : 'wait'
    }
    return 'wait'
  }

  async function driveInner(scope: TrustedScope, runId: RunId, providedCtx?: TrustedResourceRequest): Promise<void> {
    const hostCtx = providedCtx ?? internalHostContext(scope, () => !closed)
    let noRoundRelocations = 0
    for (let cycle = 0; cycle < 8; cycle += 1) {
      if (closed || !hostCtx.isCurrent()) return
      let state = await readState(scope, runId)
      if (closed) return
      if (state === undefined) return
      if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') return
      if (state.cancelRequestedAt !== undefined) {
        const cancelled = await finalization.finalize({
          scope,
          commandId: `cancel_${runId}`,
          runId,
          expectedCheckpointRevision: state.checkpointRevision,
          ...(state.owner === undefined ? {} : { expectedOwner: state.owner }),
          outcome: 'cancelled',
          cancelRequested: true,
          now: deps.clock.now(),
          audit: {
            action: 'run.finalize',
            actorId: scope.subjectId,
            at: deps.clock.now(),
            source: 'system',
            reason: 'user-cancelled',
            kind: 'run.finalized',
          },
        })
        if (cancelled.ok) {
          activeOwners.delete(runId)
          authorization.closeRunContexts(scope, runId)
        }
        return
      }
      if (state.owner === undefined && state.openRound === undefined) {
        const settled = await settleNoRoundAuthorization(scope, runId)
        if (settled === 'stop' || settled === 'finalized') return
        if (closed || shutdown.signal.aborted) return
        if (settled === 'relocate') {
          if (noRoundRelocations >= 2) return
          noRoundRelocations += 1
          continue
        }
        if (deps.executionAuthority !== undefined) {
          state = (await readState(scope, runId)) ?? state
          if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') return
          if (state.cancelRequestedAt !== undefined) return
        }
      }
      const unknown = state.calls.find((call) => call.conclusion === 'unknown')
      if (unknown !== undefined) {
        if (
          state.owner === undefined &&
          state.batch?.committed === true &&
          state.openWaits.length === 0 &&
          state.openRound === undefined &&
          unknown.dispatchId !== undefined &&
          hostCtx.isCurrent()
        ) {
          const finalized = await finalization.finalize({
            scope,
            commandId: `finalize_unknown_${runId}_${state.batch.batchId}`,
            runId,
            expectedCheckpointRevision: state.checkpointRevision,
            localOnly: true,
            localUnknownFinalize: {
              batchId: state.batch.batchId,
              dispatchId: unknown.dispatchId,
              expectedEventSequence: state.eventSequence,
            },
            outcome: 'failed',
            failure: { code: 'OPERATION_OUTCOME_UNKNOWN', message: '操作结果不明。', retryable: false },
            now: deps.clock.now(),
          })
          if (finalized.ok) {
            activeOwners.delete(runId)
            activeOwnerScopes.delete(runId)
            authorization.closeRunContexts(scope, runId)
          }
        }
        return
      }
      const missingSecret = await recoverMissingSecret(state, hostCtx)
      if (missingSecret === 'wait') return
      if (missingSecret === 'expired') continue
      if (state.openWaits.length > 0) return
      if (state.openRound !== undefined) {
        const now = deps.clock.now()
        if (now >= state.openRound.deadline && state.openRound.status !== 'closed') {
          await settleExpiredAuthorization(scope, runId, state.openRound, `deadline_${runId}`)
          return
        }
      }
      if (state.openRound !== undefined) {
        if (state.openRound.status === 'open') return
        if (state.openRound.status === 'resumed') {
          const hasContext = ledger
            .list()
            .some(
              (entry) =>
                !entry.revoked &&
                entry.scope.subjectId === scope.subjectId &&
                entry.scope.domainId === scope.domainId &&
                entry.runId === runId &&
                entry.roundId === state!.openRound!.id &&
                deps.clock.now() < entry.validUntil
            )
          if (!hasContext) return
        }
      }
      if (
        state.batch !== undefined &&
        !state.batch.committed &&
        state.calls.length > 0 &&
        state.calls.every((call) => call.conclusion === 'not-executed' && call.operationStatus === 'expired')
      ) {
        return
      }
      if (state.owner === undefined) {
        const owner = nextOwner()
        const gate =
          state.openRound !== undefined && (state.openRound.status === 'resumed' || state.openRound.status === 'claimed')
            ? { roundId: state.openRound.id, revision: state.openRound.revision, deadline: state.openRound.deadline }
            : undefined
        const claimed = await deps.lifecycle.claimRun({
          scope,
          commandId: `drive_claim_${runId}_${owner.epoch}`,
          runId,
          expectedCheckpointRevision: state.checkpointRevision,
          owner,
          now: deps.clock.now(),
          ...(gate === undefined ? {} : { authorizationGate: gate }),
        })
        if (!claimed.ok) {
          if (claimed.failure.kind === 'deadline-expired' && state.openRound !== undefined) {
            await settleExpiredAuthorization(scope, runId, state.openRound, `deadline_${runId}`)
          }
          return
        }
        activeOwners.set(runId, claimed.value.run.owner ?? owner)
        activeOwnerScopes.set(runId, scope)
        state = await readState(scope, runId)
        if (closed) return
        if (state === undefined) return
        if (roundExpired(state)) return
      }
      let owner = state.owner
      if (owner === undefined) return
      const localOwner = activeOwners.get(runId)
      if (localOwner === undefined || localOwner.instanceId !== owner.instanceId || localOwner.epoch !== owner.epoch) {
        let active = true
        if (deps.executionInstances !== undefined) {
          try {
            const liveness = await raceShutdown(deps.executionInstances.isActive(owner.instanceId))
            if (liveness === ABORTED) return
            active = liveness
          } catch {
            active = true
          }
        }
        if (active !== false) return
        const takeoverOwner = nextOwner(owner)
        const gate =
          state.openRound !== undefined && (state.openRound.status === 'resumed' || state.openRound.status === 'claimed')
            ? { roundId: state.openRound.id, revision: state.openRound.revision, deadline: state.openRound.deadline }
            : undefined
        const takeover = await deps.lifecycle.claimRun({
          scope,
          commandId: `takeover_claim_${runId}_${takeoverOwner.epoch}`,
          runId,
          expectedCheckpointRevision: state.checkpointRevision,
          owner: takeoverOwner,
          expectedOwner: owner,
          previousOwnerInactive: true,
          now: deps.clock.now(),
          ...(gate === undefined ? {} : { authorizationGate: gate }),
        })
        if (!takeover.ok) return
        activeOwners.set(runId, takeover.value.run.owner ?? takeoverOwner)
        activeOwnerScopes.set(runId, scope)
        state = (await readState(scope, runId)) ?? state
        if (state.owner === undefined) return
        if (state.owner.instanceId !== takeoverOwner.instanceId || state.owner.epoch !== takeoverOwner.epoch) return
        if (roundExpired(state)) return
        owner = state.owner
      }

      // Existing uncommitted batch: execute its ready calls then commit the turn.
      if (state.batch !== undefined && !state.batch.committed) {
        if (roundExpired(state)) return
        const batch = state.batch
        if (state.calls.some((call) => call.conclusion === undefined)) {
          const blockingIndex = state.calls.findIndex(
            (call) => call.conclusion === undefined && call.operationStatus !== 'ready' && call.operationStatus !== 'dispatching'
          )
          const executableCalls = blockingIndex === -1 ? state.calls : state.calls.slice(0, blockingIndex)
          const checkCurrent = async (): Promise<boolean> => {
            if (closed || shutdown.signal.aborted) return false
            const fresh = await readState(scope, runId)
            if (fresh === undefined) return false
            if (fresh.status === 'completed' || fresh.status === 'failed' || fresh.status === 'cancelled') return false
            if (fresh.cancelRequestedAt !== undefined) return false
            if (fresh.owner === undefined || fresh.owner.instanceId !== owner.instanceId || fresh.owner.epoch !== owner.epoch) return false
            if (fresh.openRound !== undefined && fresh.openRound.status !== 'closed' && deps.clock.now() >= fresh.openRound.deadline) return false
            return true
          }
          const summary = await executeLifecycleCalls({
            ctx: hostCtx,
            runId,
            clock: deps.clock,
            authority: deps.authority,
            lifecycle: deps.lifecycle,
            executor: deps.operationExecutor,
            batchId: batch.batchId,
            calls: executableCalls,
            owner,
            expectedCheckpointRevision: state.checkpointRevision,
            ...(deps.confirmedWrite === undefined ? {} : { confirmedWrite: deps.confirmedWrite }),
            ...(deps.boundRead === undefined ? {} : { boundRead: deps.boundRead }),
            resolver: deps.resolver,
            capsetRef: deps.capsetRef ?? 'lifecycle',
            ...(state.openRound === undefined ? {} : { deadline: state.openRound.deadline }),
            ...(state.openRound === undefined ? {} : { authorizationRound: state.openRound }),
            signal: shutdown.signal,
            onPending: trackPending,
            checkCurrent,
            ...(deps.businessAttemptBindings === undefined ? {} : { businessAttemptBindings: deps.businessAttemptBindings }),
            ...(deps.secretInputs === undefined ? {} : { secretInputs: deps.secretInputs }),
          })
          if (closed || shutdown.signal.aborted) return
          if (closed) return
          state = (await readState(scope, runId)) ?? state
          if (closed || shutdown.signal.aborted) return
          if (roundExpired(state)) return
          if (
            state.status === 'completed' ||
            state.status === 'failed' ||
            state.status === 'cancelled' ||
            state.cancelRequestedAt !== undefined ||
            state.owner === undefined ||
            state.owner.instanceId !== owner.instanceId ||
            state.owner.epoch !== owner.epoch
          ) {
            return
          }
          if (state.calls.some((call) => call.conclusion === undefined)) {
            if (summary.executed === 0 && executableCalls.some((call) => call.conclusion === undefined && call.operationStatus === 'ready')) {
              await blockAuthority({ scope, runId, owner, state, pendingStep: 'operation.execute', reason: 'authority-unavailable' })
              return
            }
            await handoffNextWait({ scope, runId, owner, state })
            return
          }
        }
        if (roundExpired(state)) return
        const now = deps.clock.now()
        const results: CommittedToolResult[] = state.calls.map((call) => ({
          toolCallId: call.toolCallId,
          operationId: call.operationId,
          resultRef: call.resultRef ?? '',
          conclusion: call.conclusion ?? 'not-executed',
          committedAt: now,
        }))
        const nextProgress: ProgressPosition = { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence }
        const modelRound = state.openRound
        const modelClosure: AuthorizationClosureCondition | undefined =
          modelRound !== undefined &&
          modelRound.acceptedRevision !== undefined &&
          (modelRound.status === 'resumed' || modelRound.status === 'claimed') &&
          modelRound.revision === modelRound.acceptedRevision &&
          (modelRound.nextStep === 'model.request' || modelRound.nextStep === 'context.read-content') &&
          results.length > 0 &&
          results.every((result) => result.conclusion === 'succeeded' || result.conclusion === 'failed') &&
          results[results.length - 1]!.resultRef.length > 0
            ? {
                round: { roundId: modelRound.id, revision: modelRound.revision, deadline: modelRound.deadline },
                acceptedRevision: modelRound.acceptedRevision,
                authorizedStepId: modelRound.nextStep,
                executionAuthorizationRevision: modelRound.acceptedRevision,
                outcome: 'determinate',
                resultRef: results[results.length - 1]!.resultRef,
                nextProgress,
              }
            : undefined
        const commit = await deps.lifecycle.commitTurn({
          scope,
          commandId: `commit_${batch.batchId}`,
          runId,
          owner,
          expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
          expectedCheckpointRevision: state.checkpointRevision,
          batchId: batch.batchId,
          assistant: {
            messageId: batch.assistantEntryId,
            toolCallIds: state.calls.map((call) => call.toolCallId),
            contentDigest: digestText(batch.assistantText),
            createdAt: now,
          },
          results,
          completion: 'tool-turn',
          nextProgress,
          ...(modelClosure === undefined ? {} : { authorizationClosure: modelClosure }),
          now,
        })
        if (closed) return
        if (!commit.ok) return
        if (commit.value.events.length === 0) {
          const current = await readState(scope, runId)
          if (closed || current === undefined) return
          const holdsOwner = current.owner !== undefined && current.owner.instanceId === owner.instanceId && current.owner.epoch === owner.epoch
          if (!holdsOwner) {
            activeOwners.delete(runId)
            activeOwnerScopes.delete(runId)
            return
          }
          const released = await scheduler.release(scope, runId, current.checkpointRevision, owner)
          if (released.ok) {
            activeOwners.delete(runId)
            activeOwnerScopes.delete(runId)
          }
          return
        }
        if (state.calls.some((call) => call.conclusion === 'unknown')) {
          await scheduler.release(scope, runId, commit.value.progress.checkpointRevision, owner)
          activeOwners.delete(runId)
          return
        }
        await deps.modelExecution.deliverContinuation({
          scope,
          runId,
          batchId: batch.batchId,
          receipt: commit.value.receipt,
          continuation: commit.value.continuation,
        })
        if (state.calls.some((call) => call.conclusion === 'failed')) {
          await finalization.finalize({
            scope,
            commandId: `finalize_${runId}_failed`,
            runId,
            expectedCheckpointRevision: commit.value.progress.checkpointRevision,
            expectedOwner: owner,
            outcome: 'failed',
            failure: { code: 'INTERNAL', message: 'Operation execution failed.', retryable: false },
            now: deps.clock.now(),
          })
          return
        }
        if (commit.value.continuation === 'stop') return
        continue
      }

      // Model attempt: context read proof, prepare, model proof, beforeSend/finalGate and H fences.
      const attemptId = localId(`attempt_${runId}_${cycle}`)
      const now = deps.clock.now()
      if (closed || !hostIsCurrent(hostCtx)) return
      if (roundExpired(state)) return
      const baseline = buildAttemptBaseline(state, scope, runId, owner)
      const readProof = await authorizeContextReadProof(deps.authority, {
        ctx: hostCtx,
        runId,
        now,
        signal: shutdown.signal,
        onPending: trackPending,
      })
      if (closed) return
      if (!readProof.ok) {
        if (closed || shutdown.signal.aborted || !hostIsCurrent(hostCtx)) return
        const deniedState = await readState(scope, runId)
        if (closed || shutdown.signal.aborted) return
        if (deniedState === undefined || !hostIsCurrent(hostCtx)) return
        if (
          deniedState.status === 'completed' ||
          deniedState.status === 'failed' ||
          deniedState.status === 'cancelled' ||
          deniedState.cancelRequestedAt !== undefined ||
          deniedState.owner === undefined ||
          deniedState.owner.instanceId !== owner.instanceId ||
          deniedState.owner.epoch !== owner.epoch ||
          deniedState.checkpointRevision !== baseline.checkpointRevision ||
          deniedState.eventSequence !== baseline.eventSequence ||
          deniedState.conversationId !== baseline.conversationId ||
          !routeListsEqual(deniedState.routes, baseline.routes) ||
          roundExpired(deniedState)
        ) {
          return
        }
        await blockAuthority({ scope, runId, owner, state: deniedState, pendingStep: 'context.read-content', reason: 'authority-unavailable' })
        return
      }
      const afterReadProofState = await readState(scope, runId)
      if (closed || afterReadProofState === undefined) return
      if (!attemptFenceOk(afterReadProofState, baseline, readProof.validUntil, undefined, hostCtx)) return
      const context = await deps.lifecycle.readModelContextBody({
        scope,
        runId,
        conversationId: afterReadProofState.conversationId,
        purpose: 'model-context',
        owner,
        checkpointRevision: baseline.checkpointRevision,
        attemptId,
      })
      if (closed) return
      if (!context.ok) return
      const afterContextState = await readState(scope, runId)
      if (closed || afterContextState === undefined) return
      if (!attemptFenceOk(afterContextState, baseline, readProof.validUntil, undefined, hostCtx)) return
      const body = context.value
      if (!Array.isArray(body.entries)) return
      if (body.scope.subjectId !== scope.subjectId || body.scope.domainId !== scope.domainId) return
      if (body.runId !== runId || body.conversationId !== afterContextState.conversationId) return
      if (!Number.isSafeInteger(body.throughSequence) || !Number.isSafeInteger(body.lastSequence) || body.throughSequence !== body.lastSequence) return
      if (body.throughSequence < 0 || body.lastSequence < 0) return
      if (body.entries.length === 0) {
        if (body.throughSequence !== 0 || body.lastSequence !== 0) return
      } else {
        const lastEntry = body.entries[body.entries.length - 1]
        if (lastEntry === undefined || lastEntry.seq !== body.throughSequence) return
      }
      if (!contextRoutesMatch(afterContextState.routes, body)) return
      const sourceRead = readManagedSource(body)
      if (sourceRead.kind === 'invalid') return
      let prepareContext: ModelContextBody = body
      if (sourceRead.kind === 'valid') {
        const built = buildManagedPrepareContext({
          body,
          source: sourceRead.descriptor,
          runId,
          conversationId: afterContextState.conversationId,
          scope,
          owner,
          attemptId,
          position: { checkpointRevision: baseline.checkpointRevision, eventSequence: baseline.eventSequence },
          currentBatchId: afterContextState.batch?.batchId,
        })
        if (built === undefined) return
        prepareContext = built
      }
      const prepareResult = await raceShutdown(
        deps.modelExecution.prepare({
          scope,
          runId,
          conversationId: afterContextState.conversationId,
          owner,
          committedProgress: { checkpointRevision: baseline.checkpointRevision, eventSequence: baseline.eventSequence },
          attemptId,
          context: prepareContext,
          ...(afterContextState.routes === undefined ? {} : { routes: afterContextState.routes }),
        })
      )
      if (prepareResult === ABORTED || closed) return
      if (prepareResult.kind === 'stopped') return
      const preparedRequest = prepareResult.prepared
      if (
        preparedRequest === null ||
        typeof preparedRequest !== 'object' ||
        preparedRequest.attemptId !== attemptId ||
        typeof preparedRequest.modelRef !== 'string' ||
        preparedRequest.modelRef.length === 0 ||
        typeof preparedRequest.contextDigest !== 'string' ||
        !/^[0-9a-f]{64}$/.test(preparedRequest.contextDigest) ||
        typeof preparedRequest.toolCatalogRevision !== 'string' ||
        !/^[0-9a-f]{64}$/.test(preparedRequest.toolCatalogRevision)
      ) {
        return
      }
      const afterPrepareState = await readState(scope, runId)
      if (closed || afterPrepareState === undefined) return
      if (!attemptFenceOk(afterPrepareState, baseline, readProof.validUntil, undefined, hostCtx)) return
      const modelNow = deps.clock.now()
      if (!hostIsCurrent(hostCtx)) return
      const modelProof = await authorizeModelProof(deps.authority, {
        ctx: hostCtx,
        runId,
        attemptId,
        request: {
          modelRef: preparedRequest.modelRef,
          contextDigest: preparedRequest.contextDigest,
          toolCatalogRevision: preparedRequest.toolCatalogRevision,
        },
        now: modelNow,
        signal: shutdown.signal,
        onPending: trackPending,
      })
      if (closed) return
      const afterModelProofState = await readState(scope, runId)
      if (closed || afterModelProofState === undefined) return
      if (!attemptFenceOk(afterModelProofState, baseline, readProof.validUntil, undefined, hostCtx)) return
      if (!modelProof.ok) {
        await blockAuthority({
          scope,
          runId,
          owner,
          state: afterModelProofState,
          pendingStep: 'model.request',
          reason: 'authority-unavailable',
        })
        return
      }
      if (!attemptFenceOk(afterModelProofState, baseline, readProof.validUntil, modelProof.validUntil, hostCtx)) return
      const preparedHandle = prepareResult.prepared
      let beforeSendCalled = false
      const beforeSend = async (values: LifecycleModelAuthorityValues): Promise<LifecycleBeforeSendResult> => {
        if (beforeSendCalled) return { ok: false, reason: 'authority-lost' }
        beforeSendCalled = true
        if (closed || shutdown.signal.aborted) return { ok: false, reason: 'authority-lost' }
        if (
          values.modelRef !== preparedHandle.modelRef ||
          values.contextDigest !== preparedHandle.contextDigest ||
          values.toolCatalogRevision !== preparedHandle.toolCatalogRevision
        ) {
          return { ok: false, reason: 'authority-lost' }
        }
        if (!hostIsCurrent(hostCtx)) return { ok: false, reason: 'authority-lost' }
        const current = await readState(scope, runId)
        if (closed || shutdown.signal.aborted) return { ok: false, reason: 'authority-lost' }
        if (current === undefined || !attemptFenceOk(current, baseline, readProof.validUntil, modelProof.validUntil, hostCtx)) {
          return { ok: false, reason: 'authority-lost' }
        }
        const capturedOwner: ExecutionOwner = { instanceId: owner.instanceId, epoch: owner.epoch }
        const capturedRound =
          baseline.round === undefined
            ? undefined
            : { id: baseline.round.id, revision: baseline.round.revision, deadline: baseline.round.deadline, status: baseline.round.status }
        const capturedHandle = preparedHandle
        const finalGate = (): boolean => {
          if (closed || shutdown.signal.aborted) return false
          if (!hostIsCurrent(hostCtx)) return false
          const gateNow = deps.clock.now()
          if (gateNow >= readProof.validUntil || gateNow >= modelProof.validUntil) return false
          if (capturedRound !== undefined && capturedRound.status !== 'closed' && gateNow >= capturedRound.deadline) return false
          if (
            capturedRound !== undefined &&
            (current.openRound === undefined ||
              current.openRound.id !== capturedRound.id ||
              current.openRound.revision !== capturedRound.revision ||
              current.openRound.deadline !== capturedRound.deadline)
          ) {
            return false
          }
          if (capturedOwner.instanceId !== owner.instanceId || capturedOwner.epoch !== owner.epoch) return false
          if (capturedHandle.attemptId !== attemptId) return false
          return true
        }
        return { ok: true, finalGate }
      }
      const handoff = await raceShutdown(
        deps.modelExecution.startOrResume({
          scope,
          runId,
          conversationId: afterModelProofState.conversationId,
          owner,
          committedProgress: { checkpointRevision: baseline.checkpointRevision, eventSequence: baseline.eventSequence },
          attemptId,
          prepared: preparedHandle,
          beforeSend,
        })
      )
      if (handoff === ABORTED || closed) return
      if (handoff.kind === 'pre-send') return
      const handoffFence = async (): Promise<LifecycleRunState | undefined> => {
        if (closed || shutdown.signal.aborted) return undefined
        const fresh = await readState(scope, runId)
        if (closed || shutdown.signal.aborted) return undefined
        if (fresh === undefined) return undefined
        if (!attemptFenceOk(fresh, baseline, readProof.validUntil, modelProof.validUntil, hostCtx)) return undefined
        return fresh
      }
      if (handoff.kind === 'stopped') {
        const stoppedState = await handoffFence()
        if (stoppedState === undefined) return
        if (handoff.reason === 'aborted') {
          const fresh = await readState(scope, runId)
          if (fresh?.status === 'cancelled') return
        }
        await finalization.stopped({
          scope,
          commandId: `stop_${runId}_${cycle}`,
          runId,
          expectedCheckpointRevision: stoppedState.checkpointRevision,
          expectedOwner: owner,
          reason: handoff.reason,
        })
        return
      }
      const proposalState = await handoffFence()
      if (proposalState === undefined) return
      if (handoff.assistant.calls.length === 0) {
        const finalized = await finalization.finalize({
          scope,
          commandId: `answer_${runId}_${cycle}`,
          runId,
          expectedCheckpointRevision: proposalState.checkpointRevision,
          expectedOwner: owner,
          outcome: 'completed',
          finalAnswer: handoff.assistant.text,
          now: deps.clock.now(),
        })
        if (finalized.ok) {
          activeOwners.delete(runId)
          authorization.closeRunContexts(scope, runId)
          if (!closed && deps.notifications !== undefined) {
            await deps.notifications.notifyCommitted({
              scope,
              conversationId: proposalState.conversationId,
              runId,
              eventSequence: finalized.value.progress.eventSequence,
              committedAt: finalized.value.receipt.committedAt,
            })
          }
        }
        return
      }
      const prepared = await prepareProposalCalls({
        ctx: hostCtx,
        runId,
        inputRevision: 1,
        proposal: handoff.assistant.calls,
        definitions: deps.definitions,
        resolver: deps.resolver,
        clock: deps.clock,
        signal: shutdown.signal,
        onPending: trackPending,
      })
      if (shutdown.signal.aborted) return
      const afterPrepareProposalState = await handoffFence()
      if (afterPrepareProposalState === undefined) return
      if (roundExpired(afterPrepareProposalState)) return
      if (!prepared.ok) {
        const stopped = await finalization.stopped({
          scope,
          commandId: `invalid_${runId}_${cycle}`,
          runId,
          expectedCheckpointRevision: afterPrepareProposalState.checkpointRevision,
          expectedOwner: owner,
          reason: 'invalid-proposal',
        })
        if (stopped.ok) activeOwners.delete(runId)
        return
      }
      const batchId = localId('batch')
      if (roundExpired(afterPrepareProposalState)) return
      const plannedCalls = prepared.calls.map((entry) => {
        const wait = entry.call.wait
        if (
          wait !== null &&
          wait !== undefined &&
          wait.kind === 'confirmation' &&
          entry.definition.confirmation === true &&
          entry.definition.inputFields !== undefined &&
          entry.definition.inputFields.length > 0
        ) {
          return {
            ...entry.call,
            wait: {
              ...wait,
              kind: 'input' as const,
              form: { missing: [...entry.definition.inputFields], fields: [] },
              summary: `${entry.call.toolName} input`,
            },
          }
        }
        return entry.call
      })
      const initialWait = plannedCalls.find((call) => call.wait !== undefined && call.wait !== null)?.wait ?? null
      const planState = await handoffFence()
      if (planState === undefined) return
      const plan = await deps.lifecycle.recordBatchPlan({
        scope,
        commandId: `plan_${batchId}`,
        runId,
        owner,
        expectedCheckpointRevision: planState.checkpointRevision,
        now: deps.clock.now(),
        batchId,
        assistantEntryId: handoff.assistant.entryId,
        assistantText: handoff.assistant.text,
        capsetRef: 'lifecycle',
        plannedAt: deps.clock.now(),
        calls: plannedCalls,
        initialWait,
      })
      if (closed) return
      if (roundExpired(planState)) return
      if (!plan.ok) {
        if (plan.failure.kind !== 'not-found') {
          const freshState = await readState(scope, runId)
          if (closed || shutdown.signal.aborted) return
          if (freshState === undefined || !hostIsCurrent(hostCtx)) return
          const stopped = await finalization.stopped({
            scope,
            commandId: `invalid_${runId}_${cycle}`,
            runId,
            expectedCheckpointRevision: freshState.checkpointRevision,
            expectedOwner: owner,
            reason: 'invalid-proposal',
          })
          if (stopped.ok) activeOwners.delete(runId)
        }
        return
      }
      if (plan.value.wait !== undefined) {
        await scheduler.release(scope, runId, plan.value.progress.checkpointRevision, owner)
        activeOwners.delete(runId)
        return
      }
      // Next cycle sees the persisted uncommitted batch and executes it.
    }
  }

  type FirstSubmitEvidence =
    | {
        readonly kind: 'ready'
        readonly preparation: LifecycleSubmitPreparation
        readonly confirmationArgs?: Readonly<Record<string, unknown>>
        readonly confirmationRequired: boolean
        readonly secretValues?: LifecycleWaitInputValues
        readonly publishSecret?: () => boolean
      }
    | { readonly kind: 'masked'; readonly resource: 'run' | 'wait' }
    | { readonly kind: 'conflict'; readonly code: 'invalid_wait_input' | 'wait_deadline_expired' | 'wait_state_conflict' }
    | { readonly kind: 'internal' }

  function parseWaitArguments(executionArgs: string | undefined): Record<string, unknown> | undefined {
    if (executionArgs === undefined) return undefined
    try {
      const parsed: unknown = JSON.parse(executionArgs)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      return undefined
    }
    return undefined
  }

  function waitToolArguments(executionArgs: Record<string, unknown>): Record<string, unknown> {
    const args = { ...executionArgs }
    // SQLite keeps the approval target alongside the execution args.
    delete args._action
    delete args._target
    return args
  }

  function partitionWaitValues(values: LifecycleWaitInputValues, paths: readonly string[]) {
    const ordinary: Record<string, string | number | boolean> = Object.create(null)
    const secrets: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(values)) {
      if (paths.includes(key)) {
        if (typeof value !== 'string') return undefined
        secrets[key] = value
      } else {
        ordinary[key] = value
      }
    }
    const stable = JSON.stringify(Object.fromEntries(Object.entries(ordinary).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))))
    return { ordinary, secrets, stable }
  }

  async function prepareFirstSubmit(
    ctx: TrustedResourceRequest,
    state: LifecycleRunState,
    openWait: LifecycleOpenWaitFact,
    submit: LifecycleWaitInputCommand
  ): Promise<FirstSubmitEvidence> {
    const waitingCall = state.calls.find((call) => call.operationId === openWait.operationId)
    if (waitingCall === undefined) return { kind: 'internal' }
    const originalRule = callEvidenceRule(waitingCall)
    const previousInputDigest = waitingCall.argsDigest
    if (originalRule === undefined) return { kind: 'internal' }
    if (typeof previousInputDigest !== 'string' || !/^[0-9a-f]{64}$/.test(previousInputDigest)) return { kind: 'internal' }
    const definition = deps.definitions.find((entry) => entry.toolName === waitingCall.toolName)
    if (definition === undefined) return { kind: 'internal' }
    const scopeAtStart = ctx.scope
    const runProof = await authorizeFullProof(deps.authority, {
      ctx,
      purpose: 'read',
      action: 'run.wait-target.inspect',
      target: `/runs/${encodeTargetSegment(submit.runId)}`,
      fields: ['run.id'],
      now: deps.clock.now(),
      signal: shutdown.signal,
      onPending: trackPending,
    })
    if (closed) return { kind: 'internal' }
    if (!runProof.ok) return { kind: 'masked', resource: 'run' }
    if (!ctx.isCurrent() || deps.clock.now() >= runProof.validUntil) return { kind: 'masked', resource: 'run' }
    const waitProof = await authorizeFullProof(deps.authority, {
      ctx,
      purpose: 'read',
      action: 'wait.input',
      target: `/runs/${encodeTargetSegment(submit.runId)}/waits/${encodeTargetSegment(submit.waitId)}/input`,
      fields: ['command.values', ...I_FIELDS],
      now: deps.clock.now(),
      signal: shutdown.signal,
      onPending: trackPending,
    })
    if (closed) return { kind: 'internal' }
    if (!waitProof.ok) return { kind: 'masked', resource: 'wait' }
    if (!ctx.isCurrent()) return { kind: 'masked', resource: 'run' }
    if (ctx.scope.subjectId !== scopeAtStart.subjectId || ctx.scope.domainId !== scopeAtStart.domainId) {
      return { kind: 'masked', resource: 'run' }
    }
    if (deps.clock.now() >= waitProof.validUntil) return { kind: 'masked', resource: 'wait' }
    const existingArgs = parseWaitArguments(waitingCall.executionArgs)
    if (existingArgs === undefined) return { kind: 'internal' }
    const allowedKeys = new Set<string>()
    let hasProjectedFields = false
    if (openWait.formJson !== undefined) {
      try {
        const form = JSON.parse(openWait.formJson) as { missing?: unknown; fields?: unknown }
        hasProjectedFields = Array.isArray(form.fields) && form.fields.length > 0
        if (Array.isArray(form.missing)) {
          for (const field of form.missing) if (typeof field === 'string') allowedKeys.add(field)
        }
      } catch {
        return { kind: 'internal' }
      }
    }
    if (hasProjectedFields && definition.checkInput === undefined) {
      // 持久事实为非空 fields 却缺 schema checker：新投影分支失败关闭，不退回 fields:[] 旧规则。
      return { kind: 'conflict', code: 'invalid_wait_input' }
    }
    const usesSchema = hasProjectedFields
    const secretPolicy = waitingCall.secretInput === undefined ? undefined : definition.secretInput
    const split = secretPolicy === undefined ? undefined : partitionWaitValues(submit.values, secretPolicy.paths)
    if (
      waitingCall.secretInput !== undefined &&
      (!usesSchema ||
        split === undefined ||
        secretPolicy === undefined ||
        JSON.stringify(waitingCall.secretInput.paths) !== JSON.stringify(secretPolicy.paths) ||
        !secretPolicy.paths.every((path) => allowedKeys.has(path)))
    )
      return { kind: 'conflict', code: 'invalid_wait_input' }
    const values: Record<string, string | number | boolean> = Object.create(null) as Record<string, string | number | boolean>
    for (const [key, value] of Object.entries(split?.ordinary ?? submit.values)) {
      if (typeof value !== 'string' && !(usesSchema && (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))))) {
        return { kind: 'conflict', code: 'invalid_wait_input' }
      }
      if (key.startsWith('_') || /password|secret|token|authorization|cookie|credential|apikey/i.test(key) || !allowedKeys.has(key)) {
        return { kind: 'conflict', code: usesSchema ? 'invalid_wait_input' : 'wait_state_conflict' }
      }
      values[key] = value
    }
    const mergedArgs = { ...existingArgs, ...values }
    const toolArgs = waitToolArguments(mergedArgs)
    if (
      usesSchema &&
      secretPolicy === undefined &&
      (!validateArguments(definition.parameters, toolArgs) || definition.checkInput?.(toolArgs, { mode: 'projected-submit' }).kind !== 'valid')
    ) {
      return { kind: 'conflict', code: 'invalid_wait_input' }
    }
    const mergedJson = JSON.stringify(mergedArgs)
    const nextInputRevision = openWait.inputRevision + 1
    let stage: ReturnType<SecretInputPort['stage']>
    let nextInputDigest: string
    if (secretPolicy !== undefined && split !== undefined) {
      const needles = Object.values(split.secrets).filter((value) => value.length > 0)
      const containsSecret = (value: unknown): boolean => {
        if (typeof value === 'string') return needles.some((secret) => value.includes(secret))
        if (value === null || typeof value !== 'object') return false
        return Object.entries(value).some(([key, item]) => containsSecret(key) || containsSecret(item))
      }
      if (
        !secretPolicy.validate(toolArgs, split.secrets) ||
        containsSecret(mergedArgs) ||
        containsSecret(submit.commandId) ||
        definition.confirmation !== true ||
        definition.target === undefined ||
        definition.bindingRevision !== waitingCall.bindingRevision ||
        definition.capabilityRevision !== waitingCall.capabilityRevision ||
        submit.submittedBy !== ctx.scope.subjectId
      ) {
        return { kind: 'conflict', code: 'invalid_wait_input' }
      }
      const identity = {
        scope: ctx.scope,
        runId: submit.runId,
        operationId: waitingCall.operationId,
        inputRevision: nextInputRevision,
        paths: secretPolicy.paths,
      }
      stage = deps.secretInputs?.stage({
        ...identity,
        waitId: submit.waitId,
        commandId: submit.commandId,
        actorId: submit.submittedBy,
        deadline: openWait.deadline,
        values: split.secrets,
        ordinary: split.stable,
      })
      if (stage === undefined) return { kind: 'conflict', code: 'wait_state_conflict' }
      try {
        if (deps.lifecycle.digestSecretInput === undefined) return { kind: 'internal' }
        nextInputDigest = deps.lifecycle.digestSecretInput(
          {
            ...identity,
            generation: stage.generation,
            action: definition.toolName,
            target: definition.target,
            capabilityRevision: definition.capabilityRevision,
            bindingRevision: definition.bindingRevision,
          },
          mergedArgs
        )
      } catch {
        return { kind: 'conflict', code: 'invalid_wait_input' }
      }
    } else {
      nextInputDigest = await deps.sha256Hex(mergedJson)
    }
    let resolution: Awaited<ReturnType<CapabilityResolver['resolve']>> | typeof ABORTED
    try {
      resolution = await raceShutdown(
        deps.resolver.resolve({
          capsetRef: deps.capsetRef ?? 'lifecycle',
          capabilityRef: waitingCall.capabilityRef as never,
          capabilityRevision: waitingCall.capabilityRevision,
          mode: 'preparation',
          inputDigest: nextInputDigest as never,
        })
      )
    } catch {
      return { kind: 'internal' }
    }
    if (closed || resolution === ABORTED) return { kind: 'internal' }
    if (resolution.outcome !== 'resolved') return { kind: 'internal' }
    const validated = validateResolution(definition, nextInputDigest as ContentDigest, resolution.value)
    if (validated === undefined) return { kind: 'internal' }
    if (
      validated.capabilityRef !== waitingCall.capabilityRef ||
      validated.revision !== waitingCall.capabilityRevision ||
      validated.bindingRevision !== waitingCall.bindingRevision ||
      !sameEvidenceRule(originalRule, validated.evidenceRule)
    ) {
      return { kind: 'internal' }
    }
    const checkedAt = deps.clock.now()
    if (!ctx.isCurrent() || ctx.scope.subjectId !== scopeAtStart.subjectId || ctx.scope.domainId !== scopeAtStart.domainId) {
      return { kind: 'masked', resource: 'run' }
    }
    if (checkedAt >= runProof.validUntil) return { kind: 'masked', resource: 'run' }
    if (checkedAt >= waitProof.validUntil) return { kind: 'masked', resource: 'wait' }
    if (checkedAt >= openWait.deadline) return { kind: 'conflict', code: 'wait_deadline_expired' }
    return {
      kind: 'ready',
      confirmationRequired: validated.confirmationRequired,
      ...(usesSchema
        ? { confirmationArgs: secretPolicy === undefined ? toolArgs : { ...toolArgs, ...Object.fromEntries(secretPolicy.paths.map((path) => [path, '***'])) } }
        : {}),
      ...(stage === undefined || split === undefined ? {} : { secretValues: split.ordinary, publishSecret: stage.publish }),
      preparation: {
        runProof: { proofRef: runProof.proofRef as never, validUntil: runProof.validUntil },
        waitProof: { proofRef: waitProof.proofRef as never, validUntil: waitProof.validUntil },
        previousInputRevision: openWait.inputRevision,
        previousInputDigest: previousInputDigest as ContentDigest,
        previousEvidenceRule: originalRule,
        nextInputRevision,
        mergedJson,
        nextInputDigest: nextInputDigest as ContentDigest,
        nextEvidenceRule: validated.evidenceRule,
        ...(stage === undefined ? {} : { secretGeneration: stage.generation }),
      },
    }
  }

  async function resolveWaitCommand(
    ctx: TrustedResourceRequest,
    kind: 'submit' | 'decision',
    command: LifecycleWaitInputCommand | LifecycleWaitDecisionCommand
  ): Promise<
    | { readonly kind: 'ok'; readonly value: LifecycleWaitCommandResult }
    | { readonly kind: 'not-found'; readonly resource: 'run' | 'wait' }
    | { readonly kind: 'internal' }
    | { readonly kind: 'conflict'; readonly code: string }
  > {
    if (!ctx.isCurrent()) return { kind: 'not-found', resource: 'run' }
    const stateResult = await deps.lifecycle.readLifecycleRunState({ scope: ctx.scope, runId: command.runId })
    if (!stateResult.ok) {
      return stateResult.failure.kind === 'not-found' ? { kind: 'not-found', resource: 'run' } : { kind: 'internal' }
    }
    const state = stateResult.value
    const openWait = state.openWaits.find((candidate) => candidate.id === command.waitId)
    let wait: { readonly id: string; readonly operationId: string } | undefined = openWait
    if (wait === undefined && deps.lifecycle.readWaitProjection !== undefined) {
      const projection = await deps.lifecycle.readWaitProjection({
        scope: ctx.scope,
        runId: command.runId,
        waitId: command.waitId as never,
      })
      if (projection.ok) wait = projection.value
    }
    if (wait === undefined) return { kind: 'not-found', resource: 'wait' }
    const now = deps.clock.now()
    if (openWait !== undefined) {
      if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') {
        return { kind: 'conflict', code: 'run_terminal' }
      }
      const expectedWaitKind = kind === 'submit' ? 'input' : 'confirmation'
      if (openWait.kind !== expectedWaitKind) return { kind: 'conflict', code: 'wait_kind_mismatch' }
      if (openWait.deadline !== undefined && now >= openWait.deadline) {
        return { kind: 'conflict', code: 'wait_deadline_expired' }
      }
      if (state.cancelRequestedAt !== undefined) return { kind: 'conflict', code: 'wait_cancelled' }
      if (kind === 'submit' && command.inputVersion !== openWait.inputRevision) {
        return { kind: 'conflict', code: 'wait_input_version_conflict' }
      }
    }
    const decisionDigest =
      kind === 'submit'
        ? { kind: 'submit' as const, inputVersion: command.inputVersion, values: (command as LifecycleWaitInputCommand).values }
        : { kind: 'decision' as const, decision: (command as LifecycleWaitDecisionCommand).decision, inputVersion: command.inputVersion }
    void decisionDigest
    let nextWait: LifecycleWaitSpec | undefined
    let submitWaitingCall: (typeof state.calls)[number] | undefined
    let submitDefinition: LifecycleToolDefinition | undefined
    let submitArgsRedacted: Record<string, unknown> = {}
    if (kind === 'submit' && openWait !== undefined && openWait.kind === 'input') {
      submitWaitingCall = state.calls.find((call) => call.operationId === openWait.operationId)
      submitDefinition = submitWaitingCall === undefined ? undefined : deps.definitions.find((entry) => entry.toolName === submitWaitingCall?.toolName)
      if (submitWaitingCall !== undefined && typeof submitWaitingCall.executionArgs === 'string') {
        try {
          const parsed: unknown = JSON.parse(submitWaitingCall.executionArgs)
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            submitArgsRedacted = parsed as Record<string, unknown>
          }
        } catch {
          submitArgsRedacted = {}
        }
      }
    }
    let resolved: PersistenceResult<ResolveWaitResult>
    let publishSecret: (() => boolean) | undefined
    let replayInputVersion: number | undefined
    if (kind === 'submit') {
      const submit = command as LifecycleWaitInputCommand
      let submitPreparation: LifecycleSubmitPreparation | undefined
      let storedValues = submit.values
      let replayReceiptId: string | undefined
      const recoverReplay = deps.lifecycle.readSecretInputReplay
      if (recoverReplay !== undefined) {
        const old = await recoverReplay({ scope: ctx.scope, runId: command.runId, commandId: command.commandId, waitId: command.waitId })
        if (!old.ok) return { kind: 'internal' }
        if (old.value !== null) {
          const receipt = old.value
          if (!ctx.isCurrent()) return { kind: 'not-found', resource: 'run' }
          if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') return { kind: 'conflict', code: 'run_terminal' }
          if (state.cancelRequestedAt !== undefined) return { kind: 'conflict', code: 'wait_cancelled' }
          if (now >= receipt.deadline) return { kind: 'conflict', code: 'wait_deadline_expired' }
          if (!('generation' in receipt)) {
            if (openWait === undefined) return { kind: 'conflict', code: 'wait_state_conflict' }
          } else {
            if (receipt.waitId !== command.waitId || receipt.inputRevision !== command.inputVersion + 1) {
              return { kind: 'conflict', code: 'idempotency_key_conflict' }
            }
            const partition = partitionWaitValues(submit.values, receipt.paths)
            if (partition === undefined) return { kind: 'conflict', code: 'idempotency_key_conflict' }
            const replay = deps.secretInputs?.replay({
              ...receipt,
              scope: ctx.scope,
              runId: command.runId,
              commandId: command.commandId,
              actorId: submit.submittedBy,
              values: partition.secrets,
              ordinary: partition.stable,
            })
            if (replay !== 'same') return { kind: 'conflict', code: replay === 'different' ? 'idempotency_key_conflict' : 'wait_state_conflict' }
            replayReceiptId = receipt.receiptId
            replayInputVersion = receipt.inputRevision
            storedValues = partition.ordinary
          }
        }
      }
      if (openWait !== undefined) {
        const evidence = await prepareFirstSubmit(ctx, state, openWait, submit)
        if (evidence.kind === 'masked') return { kind: 'not-found', resource: evidence.resource }
        if (evidence.kind === 'conflict') return { kind: 'conflict', code: evidence.code }
        if (evidence.kind === 'internal') return { kind: 'internal' }
        submitPreparation = evidence.preparation
        storedValues = evidence.secretValues ?? storedValues
        publishSecret = evidence.publishSecret
        if (submitWaitingCall !== undefined && submitDefinition !== undefined && (submitDefinition.confirmation === true || evidence.confirmationRequired)) {
          nextWait = {
            waitId: localId('wait'),
            operationId: submitWaitingCall.operationId,
            kind: 'confirmation',
            inputRevision: openWait.inputRevision,
            ...(openWait.deadline === undefined ? {} : { deadline: openWait.deadline }),
            summary: `${submitWaitingCall.toolName} confirmation`,
            argsRedacted: submitArgsRedacted,
          }
          if (evidence.confirmationArgs !== undefined) {
            nextWait = { ...nextWait, argsRedacted: evidence.confirmationArgs }
          }
        }
      }
      resolved = await deps.interaction.resolveWait({
        scope: ctx.scope,
        commandId: command.commandId,
        runId: command.runId,
        waitId: command.waitId,
        expectedInputRevision: command.inputVersion,
        decision: {
          kind: 'submit',
          submissionId: `inp_${command.commandId}`,
          values: storedValues,
          submittedBy: submit.submittedBy,
        },
        now,
        ...(nextWait === undefined ? {} : { nextWait }),
        ...(submitPreparation === undefined ? {} : { submitPreparation }),
        ...(replayReceiptId === undefined ? {} : { secretReplayReceiptId: replayReceiptId }),
      })
    } else {
      const decision = command as LifecycleWaitDecisionCommand
      const call = state.calls.find((entry) => entry.operationId === wait.operationId)
      if (openWait !== undefined && decision.decision === 'approve' && call?.secretInput !== undefined) {
        const secret = call.secretInput
        if (
          secret.generation === undefined ||
          !deps.secretInputs?.has({
            scope: ctx.scope,
            runId: command.runId,
            operationId: wait.operationId,
            inputRevision: call.inputRevision,
            generation: secret.generation,
            paths: secret.paths,
          })
        )
          return { kind: 'conflict', code: 'wait_state_conflict' }
      }
      resolved = await deps.interaction.resolveWait({
        scope: ctx.scope,
        commandId: command.commandId,
        runId: command.runId,
        waitId: command.waitId,
        expectedInputRevision: command.inputVersion,
        decision:
          decision.decision === 'approve'
            ? { kind: 'approve', submissionId: '', approvedBy: decision.actorId }
            : { kind: 'reject', submissionId: '', rejectedBy: decision.actorId },
        now,
      })
    }
    if (!resolved.ok) {
      if (resolved.failure.kind === 'not-found') return { kind: 'not-found', resource: 'wait' }
      if (resolved.failure.kind === 'conflict') {
        return {
          kind: 'conflict',
          code: resolved.failure.message.includes('different request') ? 'idempotency_key_conflict' : 'wait_state_conflict',
        }
      }
      if (resolved.failure.kind === 'idempotency-conflict') return { kind: 'conflict', code: 'idempotency_key_conflict' }
      if (resolved.failure.kind === 'deadline-expired') return { kind: 'conflict', code: 'wait_deadline_expired' }
      if (resolved.failure.kind === 'invalid-precondition') {
        if (resolved.failure.message.includes('run is terminal')) return { kind: 'conflict', code: 'run_terminal' }
        if (resolved.failure.message.includes('run is cancelled')) return { kind: 'conflict', code: 'wait_cancelled' }
        if (resolved.failure.message.includes('approval wait cannot receive input') || resolved.failure.message.includes('input wait cannot be approved')) {
          return { kind: 'conflict', code: 'wait_kind_mismatch' }
        }
        return {
          kind: 'conflict',
          code: resolved.failure.message.includes('revision') ? 'wait_input_version_conflict' : 'wait_state_conflict',
        }
      }
      return { kind: 'internal' }
    }
    const persisted = resolved.value
    if (persisted.replayed !== true && publishSecret !== undefined) {
      if (!ctx.isCurrent()) return { kind: 'not-found', resource: 'run' }
      if (!publishSecret()) return { kind: 'conflict', code: 'wait_state_conflict' }
    }
    if (kind === 'decision' && persisted.replayed !== true && (command as LifecycleWaitDecisionCommand).decision === 'reject') {
      deps.secretInputs?.discard({ scope: ctx.scope, runId: command.runId, operationId: wait.operationId })
    }
    const after = await readState(ctx.scope, command.runId)
    const operationCall = after?.calls.find((call) => call.operationId === wait.operationId)
    const persistedNextWait = persisted.nextWait
    const result: LifecycleWaitCommandResult = {
      kind: persisted.replayed === true ? 'replayed' : 'committed',
      waitId: command.waitId,
      operationId: wait.operationId,
      inputVersion: replayInputVersion ?? persistedNextWait?.inputRevision ?? operationCall?.inputRevision ?? command.inputVersion + 1,
      operationStatus:
        persisted.operationStatus ??
        (persistedNextWait === undefined ? 'ready' : persistedNextWait.kind === 'confirmation' ? 'awaiting_approval' : 'awaiting_input'),
      submittedAt: new Date(persisted.receipt.committedAt).toISOString(),
      submittedBy: kind === 'submit' ? (command as LifecycleWaitInputCommand).submittedBy : (command as LifecycleWaitDecisionCommand).actorId,
      ...(persisted.decisionId === undefined ? {} : { decisionId: persisted.decisionId }),
      ...(kind === 'decision'
        ? {
            action: (command as LifecycleWaitDecisionCommand).decision,
            actorId: (command as LifecycleWaitDecisionCommand).actorId,
          }
        : {}),
      wakeScheduler: persisted.wakeScheduler,
      resolve: persisted,
    }
    return { kind: 'ok', value: result }
  }

  const verifyingDispatches = new Set<string>()

  async function recoverVerification(scope: TrustedScope, item: import('./facts.js').PendingVerificationFact, ctx?: TrustedResourceRequest): Promise<void> {
    if (closed || verifyingDispatches.has(item.dispatchId)) return
    if (ctx !== undefined && !safeCurrent(ctx)) return
    verifyingDispatches.add(item.dispatchId)
    try {
      await recoverVerificationInner(scope, item, ctx)
    } finally {
      verifyingDispatches.delete(item.dispatchId)
    }
  }

  async function recoverVerificationInner(
    scope: TrustedScope,
    item: import('./facts.js').PendingVerificationFact,
    providedCtx?: TrustedResourceRequest
  ): Promise<void> {
    const attemptId = `verify_${item.dispatchId}_${item.attempts + 1}`
    const bindingHandle: { current?: import('./ports.js').BusinessAttemptBindingHandle } = {}
    let verificationCleanupDone = false
    const cleanupVerification = (terminateDispatch: boolean): void => {
      if (verificationCleanupDone) return
      verificationCleanupDone = true
      const port = deps.businessAttemptBindings
      if (port === undefined || typeof port.discardVerification !== 'function') return
      try {
        port.discardVerification(scope, item.runId, item.dispatchId, {
          attemptId: attemptId as never,
          ...(bindingHandle.current === undefined ? {} : { handle: bindingHandle.current }),
          ...(terminateDispatch ? { terminateDispatch: true } : {}),
        })
      } catch {
        // Verification cleanup must not fail the recovery pass.
      }
    }
    const discardVerificationAttempt = (): void => cleanupVerification(false)
    const discardVerificationDispatch = (): void => cleanupVerification(true)
    const cleanupIfLookupTerminal = async (): Promise<boolean> => {
      if (!(await verificationCleanupFactTerminal(scope, item.runId, item.dispatchId))) return false
      if (closed) return true
      discardVerificationDispatch()
      return true
    }
    const failureCleanup = (failure: { readonly kind: string; readonly message: string }): 'dispatch' | 'attempt' | undefined => {
      if (failure.kind === 'not-found') return 'attempt'
      if (failure.kind === 'invalid-precondition') {
        if (
          failure.message === 'verification budget exhausted' ||
          failure.message === 'call already has a determinate conclusion' ||
          failure.message === 'operation result already determined'
        ) {
          return 'dispatch'
        }
        return undefined
      }
      if (failure.kind === 'conflict') {
        if (failure.message === 'call already has a determinate result' || failure.message === 'operation result is already determined') {
          return 'dispatch'
        }
        return undefined
      }
      if (failure.kind === 'deadline-expired' && failure.message === 'verification plan expired') return 'dispatch'
      return undefined
    }
    const hasCleanupLookup = typeof deps.lifecycle.readVerificationCleanupFact === 'function'
    const cleanupFailure = async (failure: { readonly kind: string; readonly message: string }): Promise<void> => {
      const mode = failureCleanup(failure)
      if (mode === 'attempt') {
        discardVerificationAttempt()
        return
      }
      if (hasCleanupLookup) {
        await cleanupIfLookupTerminal()
        return
      }
      if (mode === 'dispatch') discardVerificationDispatch()
    }
    if (closed || deps.boundRead === undefined) return
    if (providedCtx !== undefined && !safeCurrent(providedCtx)) return
    if (item.verificationRevision === undefined || item.readCapabilityRef === undefined || item.boundReadTarget === undefined) return
    if (item.verificationDeadline === undefined) {
      await cleanupIfLookupTerminal()
      return
    }
    const deadline = item.verificationDeadline
    const now = deps.clock.now()
    if (now >= deadline) {
      await cleanupIfLookupTerminal()
      return
    }
    if (item.attempts >= item.maxAttempts) {
      await cleanupIfLookupTerminal()
      return
    }
    const hostCtx = providedCtx ?? internalHostContext(scope, () => !closed)
    const verifyProof = await authorizeFullProof(deps.authority, {
      ctx: hostCtx,
      purpose: 'verification',
      action: 'operation.verify',
      target: `/runs/${item.runId}/operations/${item.operationId}/dispatches/${item.dispatchId}/verify`,
      fields: ['request.target', 'request.result', 'request.evidence', 'result.content'],
      now,
      signal: shutdown.signal,
      onPending: trackPending,
    })
    if (closed || !verifyProof.ok) return
    if (providedCtx !== undefined && !safeCurrent(providedCtx)) return
    if (closed) return
    if (deps.clock.now() >= deadline) {
      await cleanupIfLookupTerminal()
      return
    }
    if (deps.clock.now() >= verifyProof.validUntil) return
    const readProof = await authorizeFullProof(deps.authority, {
      ctx: hostCtx,
      purpose: 'read',
      action: 'capability.invoke',
      target: `/capabilities/${item.readCapabilityRef}/targets/${encodeURIComponent(item.boundReadTarget)}`,
      fields: ['request.action', 'request.target', 'request.readCapabilityRef', 'request.verificationRevision', 'result.content'],
      now,
      signal: shutdown.signal,
      onPending: trackPending,
    })
    if (closed || !readProof.ok) return
    if (providedCtx !== undefined && !safeCurrent(providedCtx)) return
    if (closed) return
    const proofCheckedAt = deps.clock.now()
    if (proofCheckedAt >= deadline) {
      await cleanupIfLookupTerminal()
      return
    }
    if (proofCheckedAt >= verifyProof.validUntil || proofCheckedAt >= readProof.validUntil) return
    const attemptPermissionValidUntil = Math.min(verifyProof.validUntil, readProof.validUntil)
    if (providedCtx !== undefined && !safeCurrent(providedCtx)) return
    const verificationBinding = await (
      await requireBusinessBindingPort()
    ).acquire({
      scope,
      runId: item.runId,
      purpose: 'bound-read',
      attemptId,
      dispatchId: item.dispatchId,
      operationId: item.operationId,
    })
    if (verificationBinding.kind === 'deferred') return
    bindingHandle.current = verificationBinding.handle
    let claimed!: Awaited<ReturnType<LifecyclePersistence['claimVerificationAttempt']>>
    let claimedAttemptNumber: number | undefined
    let claimedPermissionValidUntil!: number
    const claimedLastAttempt = (): boolean => (claimedAttemptNumber ?? item.attempts + 1) >= item.maxAttempts
    let conclusion: 'succeeded' | 'failed' | 'unknown' = 'unknown'
    let matched = false
    let evidenceDigest!: string
    try {
      if (providedCtx !== undefined && !safeCurrent(providedCtx)) return
      claimed = await deps.lifecycle.claimVerificationAttempt({
        scope,
        commandId: `verify_claim_${attemptId}`,
        operationId: item.operationId,
        dispatchId: item.dispatchId,
        capabilityRevision: item.capabilityRevision,
        verificationRevision: item.verificationRevision,
        expectedAttempts: item.attempts,
        maxAttempts: item.maxAttempts,
        permissionRef: readProof.proofRef,
        boundReadTarget: item.boundReadTarget,
        deadline,
        permissionValidUntil: attemptPermissionValidUntil,
        now: proofCheckedAt,
      })
      if (!claimed.ok) {
        await cleanupFailure(claimed.failure)
        if (!hasCleanupLookup) {
          const nowAfterClaim = deps.clock.now()
          if (nowAfterClaim >= deadline || item.attempts >= item.maxAttempts) discardVerificationDispatch()
        }
        return
      }
      const claimedAt = deps.clock.now()
      claimedAttemptNumber = claimed.value.attempt.attemptNumber
      claimedPermissionValidUntil = claimed.value.attempt.permissionValidUntil ?? attemptPermissionValidUntil
      if (closed) return
      if (claimedAt >= deadline) {
        if (claimedLastAttempt()) discardVerificationDispatch()
        else await cleanupIfLookupTerminal()
        return
      }
      if (claimedAt >= verifyProof.validUntil || claimedAt >= readProof.validUntil || claimedAt >= claimedPermissionValidUntil) {
        if (claimedLastAttempt()) discardVerificationDispatch()
        return
      }
      const requestDigest = localDigest({
        operationId: item.operationId,
        dispatchId: item.dispatchId,
        verificationRevision: item.verificationRevision,
      })
      try {
        if (closed) return
        if (providedCtx !== undefined && !safeCurrent(providedCtx)) {
          if (claimedLastAttempt()) discardVerificationDispatch()
          return
        }
        const receipt = await raceShutdown(
          deps.boundRead.readBound({
            permission: {
              permissionRef: readProof.proofRef,
              scope,
              purpose: 'bound-read',
              target: item.boundReadTarget,
              requestDigest,
              attemptId,
              dispatchId: item.dispatchId,
              validUntil: readProof.validUntil,
            },
            payloadDigest: requestDigest,
            now: deps.clock.now(),
            originalOperationId: item.operationId,
            readCapabilityRef: item.readCapabilityRef,
          })
        )
        if (receipt === ABORTED || closed) {
          if (receipt === ABORTED && claimedLastAttempt()) discardVerificationDispatch()
          return
        }
        const attribution = receipt.attribution
        const serialAttributed =
          attribution === undefined ||
          attribution.serialNumber === undefined ||
          attribution.priorSerialNumber === undefined ||
          attribution.serialNumber !== attribution.priorSerialNumber
        matched =
          receipt.requestDigest === requestDigest &&
          receipt.attemptId === attemptId &&
          typeof receipt.responseDigest === 'string' &&
          /^[0-9a-f]{64}$/.test(receipt.responseDigest) &&
          typeof receipt.evidenceRef === 'string' &&
          receipt.evidenceRef.length > 0 &&
          attribution !== undefined &&
          attribution.operationId === item.operationId &&
          attribution.dispatchId === item.dispatchId &&
          attribution.target === item.boundReadTarget &&
          attribution.requestDigest === requestDigest &&
          serialAttributed
        conclusion = matched ? 'succeeded' : 'unknown'
        evidenceDigest = localDigest({
          attemptId,
          responseDigest: receipt.responseDigest ?? null,
          evidenceRef: receipt.evidenceRef ?? null,
          matched,
        })
      } catch {
        evidenceDigest = localDigest({ attemptId, failed: true })
      }
    } finally {
      verificationBinding.release()
    }
    if (closed) return
    const evidenceState = await readState(scope, item.runId)
    if (closed) return
    const recordAt = deps.clock.now()
    if (recordAt >= deadline) {
      if (claimedLastAttempt()) discardVerificationDispatch()
      else await cleanupIfLookupTerminal()
      return
    }
    if (recordAt >= verifyProof.validUntil || recordAt >= readProof.validUntil || recordAt >= claimedPermissionValidUntil) {
      if (claimedLastAttempt()) discardVerificationDispatch()
      return
    }
    const evidenceNextProgress =
      evidenceState !== undefined && evidenceState.status !== 'completed' && evidenceState.status !== 'failed' && evidenceState.status !== 'cancelled'
        ? conclusion === 'unknown'
          ? { checkpointRevision: evidenceState.checkpointRevision, eventSequence: evidenceState.eventSequence }
          : { checkpointRevision: evidenceState.checkpointRevision + 1, eventSequence: evidenceState.eventSequence }
        : { checkpointRevision: 0, eventSequence: 0 }
    const recorded = await deps.lifecycle.recordVerificationEvidence({
      scope,
      commandId: `verify_${attemptId}`,
      attemptId: claimed.value.attempt.attemptId,
      operationId: item.operationId,
      dispatchId: item.dispatchId,
      verificationRevision: item.verificationRevision,
      evidenceDigest: evidenceDigest as never,
      conclusion,
      matchedOperation: matched,
      nextProgress: evidenceNextProgress,
      now: recordAt,
    })
    if (recorded.ok) {
      const recordedConclusion = recorded.value?.operation?.conclusion ?? conclusion
      if (recordedConclusion === 'succeeded' || recordedConclusion === 'failed' || claimedLastAttempt()) {
        discardVerificationDispatch()
      }
    } else if (claimedLastAttempt()) {
      discardVerificationDispatch()
    } else {
      await cleanupFailure(recorded.failure)
    }
    if (recorded.ok && !closed) await drive(scope, item.runId)
  }

  async function expireDueWaits(scope: TrustedScope): Promise<void> {
    if (deps.lifecycle.readExpiredWaits === undefined) return
    const expired = await deps.lifecycle.readExpiredWaits({ scope, now: deps.clock.now() })
    if (closed) return
    if (!expired.ok) return
    for (const item of expired.value) {
      if (closed) return
      const now = deps.clock.now()
      const resolved = await deps.interaction.resolveWait({
        scope,
        commandId: `wait_expire_${item.waitId}`,
        runId: item.runId,
        waitId: item.waitId,
        expectedInputRevision: item.inputVersion,
        decision: { kind: 'expire', at: now },
        now,
      })
      if (closed) return
      if (resolved.ok && resolved.value.replayed !== true) {
        deps.secretInputs?.discard({ scope, runId: item.runId, operationId: resolved.value.wait.operationId })
        await drive(scope, item.runId)
      }
    }
  }

  const app: LifecycleApplication = {
    instanceId: deps.instanceId,
    definitions: deps.definitions,
    drive,
    async driveFromRecovery(scope) {
      if (closed) return
      await expireDueWaits(scope)
      if (closed) return
      const scanned = await recovery.scan(scope)
      if (closed) return
      for (const run of scanned.runs) {
        if (closed) return
        if (run.openRound !== undefined && run.openRound.status !== 'closed') {
          const now = deps.clock.now()
          if (now >= run.openRound.deadline) {
            await settleExpiredAuthorization(scope, run.runId, run.openRound, `recovery-deadline_${run.runId}`)
            if (closed) return
            continue
          }
        }
        await drive(scope, run.runId)
      }
      for (const pending of scanned.pendingVerification) {
        if (closed) return
        await recoverVerification(scope, pending)
      }
    },
    submitWaitInput: (ctx, command) => resolveWaitCommand(ctx, 'submit', command),
    decideWait: (ctx, command) => resolveWaitCommand(ctx, 'decision', command),
    async cancelRun(ctx, input) {
      if (!ctx.isCurrent()) return { kind: 'not-found', resource: 'run' }
      const stateResult = await deps.lifecycle.readLifecycleRunState({ scope: ctx.scope, runId: input.runId })
      if (!stateResult.ok) {
        return stateResult.failure.kind === 'not-found' ? { kind: 'not-found', resource: 'run' } : { kind: 'internal' }
      }
      const state = stateResult.value
      if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') {
        if (state.status === 'cancelled' && state.cancelRequestedAt !== undefined) {
          return {
            kind: 'ok',
            value: {
              runId: input.runId,
              accepted: true,
              cancelRequestedAt: state.cancelRequestedAt,
              replayed: true,
            },
          }
        }
        return { kind: 'conflict', code: 'run_terminal' }
      }
      const now = deps.clock.now()
      const replayed = state.cancelRequestedAt !== undefined
      const finalized = await deps.lifecycle.finalizeRun({
        scope: ctx.scope,
        commandId: `cancel_${input.runId}`,
        runId: input.runId,
        expectedCheckpointRevision: state.checkpointRevision,
        outcome: 'cancelled',
        cancelRequested: true,
        now,
        ...(state.owner === undefined ? {} : { expectedOwner: state.owner }),
        audit: {
          action: 'run.finalize',
          actorId: ctx.scope.subjectId,
          at: now,
          source: 'subject',
          reason: 'user-cancelled',
          kind: 'run.finalized',
        },
      })
      if (!finalized.ok) {
        const fresh = await deps.lifecycle.readLifecycleRunState({ scope: ctx.scope, runId: input.runId })
        if (fresh.ok && fresh.value.status === 'cancelled' && fresh.value.cancelRequestedAt !== undefined) {
          return {
            kind: 'ok',
            value: {
              runId: input.runId,
              accepted: true,
              cancelRequestedAt: fresh.value.cancelRequestedAt,
              replayed: true,
            },
          }
        }
        if (finalized.failure.kind === 'not-found') return { kind: 'not-found', resource: 'run' }
        if (finalized.failure.kind === 'invalid-precondition' || finalized.failure.kind === 'conflict') {
          return { kind: 'conflict', code: 'run_terminal' }
        }
        return { kind: 'internal' }
      }
      activeOwners.delete(input.runId)
      activeOwnerScopes.delete(input.runId)
      authorization.closeRunContexts(ctx.scope, input.runId)
      if (!replayed) await notifyTerminalQuietly(ctx.scope, input.runId, 'cancelled')
      return {
        kind: 'ok',
        value: {
          runId: input.runId,
          accepted: true,
          cancelRequestedAt: state.cancelRequestedAt ?? new Date(now).toISOString(),
          replayed,
        },
      }
    },
    async resumeAuthorization(ctx, command) {
      if (closed) return { kind: 'not-found' }
      if (!ctx.isCurrent()) return { kind: 'not-found' }
      const result = await authorization.resume(ctx, command)
      if (!result.ok) {
        if (result.failure.kind === 'not-found') return { kind: 'not-found' }
        return { kind: 'invalid-precondition', message: failureMessage(result.failure) }
      }
      return { kind: 'ok', value: result.value }
    },
    async reauthorize(ctx, command) {
      if (closed) return { kind: 'not-found', resource: 'run' }
      if (!ctx.isCurrent()) return { kind: 'not-found', resource: 'run' }
      return authorization.reauthorize(ctx, command)
    },
    async finalizeAuthorization(input) {
      if (typeof deps.lifecycle.finalizeAuthorization !== 'function') {
        return { ok: false, failure: { kind: 'invalid-precondition', message: 'authorization finalization is unavailable' } }
      }
      return deps.lifecycle.finalizeAuthorization(input)
    },
    async readCommitTurnReceipt(ctx, input) {
      if (closed || shutdown.signal.aborted || !ctx.isCurrent()) return { kind: 'not-found' }
      const subjectId = ctx.scope.subjectId
      const domainId = ctx.scope.domainId
      const scope: TrustedScope = { subjectId, domainId }
      if (typeof deps.lifecycle.readTurnCommitReceiptLocation !== 'function' || typeof deps.lifecycle.readTurnCommitReceipt !== 'function') {
        return { kind: 'internal' }
      }
      const location = await deps.lifecycle.readTurnCommitReceiptLocation({
        scope,
        runId: input.runId,
        commandId: input.commandId,
      })
      if (closed || shutdown.signal.aborted || !ctx.isCurrent()) return { kind: 'not-found' }
      if (!location.ok) {
        if (location.failure.kind === 'not-found' || location.failure.kind === 'invalid-precondition') return { kind: 'not-found' }
        return { kind: 'internal' }
      }
      if (location.value.runId !== input.runId) return { kind: 'not-found' }
      const target = `/runs/${encodeURIComponent(input.runId)}/batches/${encodeURIComponent(location.value.batchId)}/receipts/${encodeURIComponent(input.commandId)}`
      const proof = await authorizeFullProof(deps.authority, {
        ctx,
        purpose: 'read',
        action: 'turn.commit.receipt',
        target,
        fields: TURN_RECEIPT_READ_FIELDS,
        now: deps.clock.now(),
        signal: shutdown.signal,
        onPending: trackPending,
      })
      if (!proof.ok) return { kind: 'not-found' }
      const validUntil = proof.validUntil
      const leaseCurrent = (): boolean =>
        !closed &&
        !shutdown.signal.aborted &&
        ctx.isCurrent() &&
        ctx.scope.subjectId === subjectId &&
        ctx.scope.domainId === domainId &&
        deps.clock.now() < validUntil
      if (!leaseCurrent()) return { kind: 'not-found' }
      const read = await deps.lifecycle.readTurnCommitReceipt({ ...input, scope })
      if (!leaseCurrent()) return { kind: 'not-found' }
      if (!read.ok) {
        if (read.failure.kind === 'conflict' || read.failure.kind === 'invalid-precondition') {
          return { kind: 'conflict', code: 'turn_commit_receipt_conflict' }
        }
        if (read.failure.kind === 'not-found') return { kind: 'not-found' }
        return { kind: 'internal' }
      }
      return { kind: 'ok', value: read.value }
    },
    async readVerificationReceipt(ctx, input) {
      if (closed || shutdown.signal.aborted || !ctx.isCurrent()) return { kind: 'not-found' }
      const subjectId = ctx.scope.subjectId
      const domainId = ctx.scope.domainId
      const scope: TrustedScope = { subjectId, domainId }
      if (
        input === undefined ||
        input === null ||
        typeof input.commandId !== 'string' ||
        input.commandId.length === 0 ||
        typeof input.attemptId !== 'string' ||
        input.attemptId.length === 0 ||
        typeof input.operationId !== 'string' ||
        input.operationId.length === 0 ||
        typeof input.dispatchId !== 'string' ||
        input.dispatchId.length === 0 ||
        typeof input.verificationRevision !== 'string' ||
        input.verificationRevision.length === 0 ||
        typeof input.evidenceDigest !== 'string' ||
        !/^[0-9a-f]{64}$/.test(input.evidenceDigest) ||
        (input.conclusion !== 'succeeded' && input.conclusion !== 'failed' && input.conclusion !== 'unknown') ||
        typeof input.matchedOperation !== 'boolean'
      ) {
        return { kind: 'not-found' }
      }
      if (typeof deps.lifecycle.readVerificationReceiptLocation !== 'function' || typeof deps.lifecycle.readVerificationReceipt !== 'function') {
        return { kind: 'internal' }
      }
      const location = await deps.lifecycle.readVerificationReceiptLocation({ scope, attemptId: input.attemptId })
      if (closed || shutdown.signal.aborted || !ctx.isCurrent()) return { kind: 'not-found' }
      if (!location.ok) return { kind: 'not-found' }
      const target = `/runs/${encodeTargetSegment(location.value.runId)}/operations/${encodeTargetSegment(location.value.operationId)}/dispatches/${encodeTargetSegment(location.value.dispatchId)}/verifications/${encodeTargetSegment(input.attemptId)}/receipt`
      const proof = await authorizeFullProof(deps.authority, {
        ctx,
        purpose: 'read',
        action: 'operation.verification.receipt',
        target,
        fields: VERIFICATION_RECEIPT_READ_FIELDS,
        now: deps.clock.now(),
        signal: shutdown.signal,
        onPending: trackPending,
      })
      if (!proof.ok) return { kind: 'not-found' }
      const validUntil = proof.validUntil
      const leaseCurrent = (): boolean =>
        !closed &&
        !shutdown.signal.aborted &&
        ctx.isCurrent() &&
        ctx.scope.subjectId === subjectId &&
        ctx.scope.domainId === domainId &&
        deps.clock.now() < validUntil
      if (!leaseCurrent()) return { kind: 'not-found' }
      const read = await deps.lifecycle.readVerificationReceipt({ ...input, scope })
      if (!leaseCurrent()) return { kind: 'not-found' }
      if (!read.ok) {
        if (read.failure.kind === 'conflict' || read.failure.kind === 'invalid-precondition') {
          return { kind: 'conflict', code: 'verification_receipt_conflict' }
        }
        if (read.failure.kind === 'not-found') return { kind: 'not-found' }
        return { kind: 'internal' }
      }
      const value = projectVerificationReceipt(read.value)
      if (value === undefined) return { kind: 'internal' }
      if (!leaseCurrent()) return { kind: 'not-found' }
      return { kind: 'ok', value }
    },
    mintResumeContext(input) {
      return ledger.mint(input).contextRef
    },
    revokeResumeContext(scope, runId) {
      authorization.closeRunContexts(scope, runId)
    },
    close() {
      draining = true
      closed = true
      shutdown.abort()
      ledger.clear()
      pendingWakes.clear()
      currentGates.clear()
    },
    async drain() {
      while (activeDrives.size > 0) {
        await Promise.allSettled([...activeDrives])
      }
    },
    hasPending() {
      return pendingExternal.size > 0
    },
    async whenSettled() {
      while (pendingExternal.size > 0) {
        await Promise.allSettled([...pendingExternal])
      }
    },
    async releaseOwners() {
      for (const [runId, owner] of [...activeOwners.entries()]) {
        const scope = activeOwnerScopes.get(runId)
        if (scope === undefined) {
          activeOwners.delete(runId)
          activeOwnerScopes.delete(runId)
          continue
        }
        const state = await readState(scope, runId)
        if (state === undefined) continue
        if (state.owner !== undefined && state.owner.instanceId === owner.instanceId && state.owner.epoch === owner.epoch) {
          const released = await scheduler.release(scope, runId, state.checkpointRevision, owner)
          if (!released.ok) continue
        }
        activeOwners.delete(runId)
        activeOwnerScopes.delete(runId)
      }
    },
    hasActiveOwners() {
      return activeOwners.size > 0
    },
    registerAdmissionGate,
    releaseAdmissionGate,
    requestWake,
    drainPendingWake,
  }
  return app
}
