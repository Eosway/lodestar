import type { FastifyRequest } from 'fastify'
import type {
  CapabilitiesCatalogView,
  ConversationDetail,
  ConversationListResponse,
  ConversationSummary,
  CreateConversationResponse,
  CreateRunResponse,
  DecisionView,
  EntriesPageResponse,
  InputSubmissionView,
  OperationView,
  RenameConversationResponse,
  ReauthorizeResponse,
  RunSnapshot,
  RunView,
  SessionEntryView,
  WaitListResponse,
  WaitView,
} from '@eosway/lodestar-spec'
import { CONFIRMATION_CARDS, RISK_LEVELS, RUN_STATUSES, SESSION_ENTRY_VIEW_KINDS, TOOL_KINDS, WAIT_STATUSES } from '@eosway/lodestar-spec'
import type {
  AdmissionApplication,
  AcceptedRun,
  AdmissionOutcome,
  ApplicationFailure,
  ApplicationResult,
  ArchivedConversation,
  CommandId,
  ConversationDetailProjection,
  ConversationId,
  ConversationProjection,
  CreateConversationCommand,
  CreatedConversation,
  EntryProjectionRow,
  EntryWindow,
  EventDelivery,
  EventProjectionRow,
  EventStreamAccess,
  GovernedAdmissionTarget,
  LifecycleWaitInputValues,
  MissingResource,
  OperationProjectionRow,
  RenamedConversation,
  ResourceAccessApplication,
  RunAdmissionCommand,
  ReceiptConflict,
  RunDetailProjection,
  RunId,
  RunProjectionRow,
  ScopedEventWindow,
  ScopedRunSnapshot,
  ScopedWaitList,
  TrustedResourceRequest,
  WaitProjectionRow,
} from '@eosway/lodestar-control'
import type { CapabilitiesView } from '../capabilities.js'
import type { IdentityErrorCode } from '../identity.js'
import { WaitServiceError, type WaitWireErrorCode } from './wire-errors.js'
import { requestBodyDigest } from '../protocol/json.js'
import {
  formatDefaultConversationTitle,
  parseCreateConversationBody,
  projectCapabilitiesCatalog,
  validateConversationTitle,
} from './conversation-validation.js'
import { MAX_CONVERSATION_ID, parseRouteHints } from './run-request-validation.js'

export type WireError =
  | { readonly status: 401; readonly body: { readonly error: IdentityErrorCode } }
  | {
      readonly status: 404
      readonly body: { readonly error: 'not_found' | 'conversation_not_found' | 'run_not_found' | 'wait_not_found' }
    }
  | {
      readonly status: 400 | 409 | 413
      readonly body: { readonly error: WaitWireErrorCode | 'invalid_after'; readonly details?: unknown }
    }
  | { readonly status: 403; readonly body: { readonly error: 'authorization_revoked' } }
  | { readonly status: 503; readonly body: { readonly error: 'authorization_unavailable' } }
  | { readonly status: 500; readonly body: { readonly code: 'INTERNAL'; readonly message: 'internal error' } }

export type SendCheck = {
  readonly validUntil: number
  isCurrent(): boolean
  readonly onExpired: Extract<WireError, { status: 404 }>
}

export type HttpResult<T, S> =
  | { readonly kind: 'ok'; readonly status: S; readonly body: T; readonly sendCheck?: SendCheck }
  | ({ readonly kind: 'error'; readonly sendCheck?: SendCheck } & WireError)

export type RequestContext =
  | { readonly mode: 'ordinary'; readonly identity: import('../identity.js').RequestIdentity }
  | { readonly mode: 'governed'; readonly trusted: TrustedResourceRequest }

export type MalformedTarget =
  | { readonly kind: 'identity-only' }
  | { readonly kind: 'conversation-patch'; readonly conversationId: string }
  | { readonly kind: 'wait-input' | 'wait-decision'; readonly runId: string; readonly waitId: string }
  | { readonly kind: 'run-cancel'; readonly runId: string }
  | { readonly kind: 'run-reauthorize'; readonly runId: string }

export function malformedTargetFromRequest(request: FastifyRequest): MalformedTarget {
  const rawUrl = request.raw.url ?? ''
  const path = rawUrl.split('?')[0] ?? ''
  const segments = path
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
  if (segments[0] === 'runs' && segments[1] !== undefined) {
    if (segments[2] === 'waits' && segments[3] !== undefined && (segments[4] === 'input' || segments[4] === 'decision')) {
      return { kind: segments[4] === 'input' ? 'wait-input' : 'wait-decision', runId: segments[1], waitId: segments[3] }
    }
    if (segments[2] === 'cancel' && segments[3] === undefined) return { kind: 'run-cancel', runId: segments[1] }
    if (segments[2] === 'reauthorize' && segments[3] === undefined) return { kind: 'run-reauthorize', runId: segments[1] }
  }
  if (segments[0] === 'conversations' && segments[1] !== undefined && segments[2] === undefined && request.method === 'PATCH') {
    return { kind: 'conversation-patch', conversationId: segments[1] }
  }
  return { kind: 'identity-only' }
}

export function malformedWireCode(request: FastifyRequest): 'invalid_decision' | 'invalid_wait_input' | 'invalid_input' | 'invalid_body' {
  const target = malformedTargetFromRequest(request)
  if (target.kind === 'wait-decision') return 'invalid_decision'
  if (target.kind === 'wait-input') return 'invalid_wait_input'
  const rawUrl = request.raw.url ?? ''
  const path = rawUrl.split('?')[0] ?? ''
  if (request.method === 'POST' && (path === '/conversations' || path === '/conversations/')) return 'invalid_body'
  if (target.kind === 'conversation-patch') return 'invalid_body'
  return 'invalid_input'
}

export function parseSharedNonNegative(raw: unknown, code: 'invalid_after_seq' | 'invalid_limit', fallback: number): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw new WaitServiceError(code, 400)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new WaitServiceError(code, 400)
  return value
}

export function parseSharedIdempotencyHeader(raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') throw new WaitServiceError('invalid_idempotency_key', 400)
  return raw
}

export type StreamAccess = { readonly mode: 'ordinary'; readonly runId: string } | { readonly mode: 'governed'; readonly access: EventStreamAccess }
export type StreamWindow = { readonly events: readonly import('@eosway/lodestar-spec').RunEvent[]; readonly lastEventSeq: number; readonly terminal: boolean }
export type StreamDeliveryResult = { readonly kind: 'allowed'; readonly validUntil: number; isCurrent(): boolean } | { readonly kind: 'stop' }

export interface ResourceEndpoints {
  resolve(request: FastifyRequest, signal: AbortSignal): Promise<HttpResult<RequestContext, 200>>
  inspectMalformed(ctx: RequestContext, target: MalformedTarget): Promise<HttpResult<true, 200>>
  createConversation(ctx: RequestContext, body: unknown): Promise<HttpResult<CreateConversationResponse, 201>>
  listConversations(ctx: RequestContext, query: unknown): Promise<HttpResult<ConversationListResponse, 200>>
  readConversationDetail(ctx: RequestContext, id: string): Promise<HttpResult<ConversationDetail, 200>>
  renameConversation(ctx: RequestContext, id: string, title: string): Promise<HttpResult<RenameConversationResponse, 200>>
  archiveConversation(ctx: RequestContext, id: string, archived: boolean): Promise<HttpResult<import('@eosway/lodestar-spec').ArchiveConversationResponse, 200>>
  inspectConversationPatch(ctx: RequestContext, id: string): Promise<HttpResult<true, 200>>
  readEntries(ctx: RequestContext, id: string, query: unknown): Promise<HttpResult<EntriesPageResponse, 200>>
  submitRun(ctx: RequestContext, body: unknown, idempotencyHeader: unknown): Promise<HttpResult<CreateRunResponse, 202>>
  readRunDetail(ctx: RequestContext, id: string): Promise<HttpResult<RunView, 200>>
  readRunSnapshot(ctx: RequestContext, id: string): Promise<HttpResult<RunSnapshot, 200>>
  listRunWaits(ctx: RequestContext, id: string): Promise<HttpResult<WaitListResponse, 200>>
  submitWaitInput(
    ctx: RequestContext,
    id: string,
    waitId: string,
    body: unknown,
    idempotencyHeader: unknown
  ): Promise<HttpResult<InputSubmissionView, 200 | 201>>
  decideWait(ctx: RequestContext, id: string, waitId: string, body: unknown): Promise<HttpResult<DecisionView, 200 | 201>>
  cancelRun(ctx: RequestContext, id: string, body: unknown): Promise<HttpResult<import('@eosway/lodestar-spec').CancelRunResponse, 202>>
  reauthorize(ctx: RequestContext, id: string, body: unknown, idempotencyHeader: unknown): Promise<HttpResult<ReauthorizeResponse, 202>>
  listCapabilities(ctx: RequestContext): Promise<HttpResult<CapabilitiesCatalogView, 200>>
  checkEventStream(ctx: RequestContext, id: string): Promise<HttpResult<StreamAccess, 200>>
  readRunEvents(ctx: RequestContext, access: StreamAccess, query: unknown, options?: { readonly reuseLease?: boolean }): Promise<HttpResult<StreamWindow, 200>>
  authorizeEventDelivery(ctx: RequestContext, access: StreamAccess, frame: EventDelivery): Promise<StreamDeliveryResult>
}

export type GovernedHttpCapabilities = Readonly<
  Pick<
    ResourceAccessApplication,
    | 'listConversations'
    | 'readConversationDetail'
    | 'inspectConversationPatch'
    | 'renameConversation'
    | 'archiveConversation'
    | 'authorizeEntries'
    | 'readEntries'
    | 'readRunDetail'
    | 'readRunSnapshot'
    | 'listRunWaits'
    | 'inspectWaitInput'
    | 'inspectWaitDecision'
    | 'inspectRunCancel'
    | 'authorizeRunReauthorize'
    | 'authorizeCapabilities'
    | 'checkEventStream'
    | 'readRunEvents'
    | 'authorizeEventDelivery'
  > &
    Pick<AdmissionApplication, 'inspectExistingRunTarget' | 'checkRunAdmission' | 'createConversation'>
> & {
  readonly lifecycleCommands?: GovernedHttpLifecycleCommands
}

export type GovernedCommandFailure =
  | ApplicationFailure
  | { readonly kind: 'conflict'; readonly code: WaitWireErrorCode }
  | { readonly kind: 'idempotency-conflict' }
  | { readonly kind: 'archived' }
  | { readonly kind: 'internal' }

export type GovernedCommandResult<T> = { readonly kind: 'ok'; readonly value: T; readonly created?: boolean } | GovernedCommandFailure

export interface GovernedHttpLifecycleCommands {
  submitRun(
    ctx: TrustedResourceRequest,
    command: RunAdmissionCommand
  ): Promise<ApplicationResult<AdmissionOutcome<AcceptedRun>, ReceiptConflict | { readonly kind: 'archived' }>>
  submitWaitInput(
    ctx: TrustedResourceRequest,
    input: {
      readonly runId: string
      readonly waitId: string
      readonly inputVersion: number
      readonly values: LifecycleWaitInputValues
      readonly submittedBy: string
      readonly commandId: string
    }
  ): Promise<GovernedCommandResult<InputSubmissionView>>
  decideWait(
    ctx: TrustedResourceRequest,
    input: {
      readonly runId: string
      readonly waitId: string
      readonly inputVersion: number
      readonly decision: 'approve' | 'reject'
      readonly actorId: string
      readonly commandId: string
    }
  ): Promise<GovernedCommandResult<DecisionView>>
  cancelRun(
    ctx: TrustedResourceRequest,
    input: { readonly runId: string; readonly commandId: string }
  ): Promise<GovernedCommandResult<import('@eosway/lodestar-spec').CancelRunResponse>>
  reauthorizeRun(
    ctx: TrustedResourceRequest,
    input: { readonly runId: string; readonly blockId: string; readonly requestRevision: number; readonly commandId: string }
  ): Promise<
    | { readonly kind: 'ok'; readonly value: ReauthorizeResponse; readonly wakeScheduler?: boolean }
    | GovernedCommandFailure
    | { readonly kind: 'authorization-revoked' }
    | { readonly kind: 'authorization-unavailable' }
  >
  resumeCredentials?(
    ctx: TrustedResourceRequest,
    input: { readonly runId: string; readonly commandId: string }
  ): Promise<
    | { readonly kind: 'ok'; readonly value: { readonly runId: string; readonly accepted: true } }
    | { readonly kind: 'not-found'; readonly resource: 'run' }
    | { readonly kind: 'conflict'; readonly code: 'run_not_resumable' }
    | { readonly kind: 'internal' }
  >
}

export type ResolveGovernedHttpRequest = (
  request: FastifyRequest,
  signal: AbortSignal
) => Promise<{ readonly kind: 'trusted'; readonly context: TrustedResourceRequest } | { readonly kind: 'identity-error'; readonly code: IdentityErrorCode }>

export type DtoProjection<T> = { readonly kind: 'projected'; readonly value: T } | { readonly kind: 'invalid-projection' }

export interface GovernedResourceDtoMapper {
  conversationList(rows: readonly ConversationProjection[]): DtoProjection<ConversationListResponse>
  conversationDetail(row: ConversationDetailProjection): DtoProjection<ConversationDetail>
  conversationCreated(value: CreatedConversation): DtoProjection<CreateConversationResponse>
  conversationRenamed(value: RenamedConversation): DtoProjection<RenameConversationResponse>
  conversationArchived(value: ArchivedConversation): DtoProjection<import('@eosway/lodestar-spec').ArchiveConversationResponse>
  entries(page: EntryWindow): DtoProjection<EntriesPageResponse>
  runDetail(row: RunDetailProjection): DtoProjection<RunView>
  runSnapshot(row: ScopedRunSnapshot): DtoProjection<RunSnapshot>
  runWaits(row: ScopedWaitList): DtoProjection<WaitListResponse>
  runEvents(runId: RunId, window: ScopedEventWindow): DtoProjection<StreamWindow>
  capabilities(): DtoProjection<CapabilitiesCatalogView>
}

export type GovernedResourceEndpointDependencies = Readonly<{
  resolveTrustedRequest: ResolveGovernedHttpRequest
  capabilities: GovernedHttpCapabilities
  mapper: Readonly<GovernedResourceDtoMapper>
  now: () => number
  newCommandId: () => CommandId
}>

function rowValue(row: Readonly<Record<string, string | number | null>>, key: string): string | number | null | undefined {
  return row[key]
}

const OPERATION_STATUS_SET = new Set([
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
])
const RUN_STATUS_SET = new Set<string>(RUN_STATUSES)
const WAIT_STATUS_SET = new Set<string>(WAIT_STATUSES)
const TOOL_KIND_SET = new Set<string>(TOOL_KINDS)
const RISK_LEVEL_SET = new Set<string>(RISK_LEVELS)
const CONFIRMATION_CARD_SET = new Set<string>(CONFIRMATION_CARDS)
const ENTRY_KIND_SET = new Set<string>(SESSION_ENTRY_VIEW_KINDS)
const RUN_EVENT_TYPE_SET = new Set([
  'run.status',
  'run.finished',
  'message.completed',
  'operation.updated',
  'wait.opened',
  'wait.closed',
  'decision.recorded',
  'input.submitted',
  'entry.appended',
  'ui.navigate.issued',
])

function failProjection(message: string): never {
  throw new Error(`invalid stored projection: ${message}`)
}

function readField(row: object, key: string): unknown {
  return (row as Record<string, unknown>)[key]
}

function requiredString(row: object, key: string): string {
  const value = readField(row, key)
  if (typeof value !== 'string' || value.length === 0) failProjection(key)
  return value
}

function storedString(row: object, key: string, allowEmpty = true): string {
  const value = readField(row, key)
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) failProjection(key)
  return value
}

function optionalStoredString(row: object, key: string): string | undefined {
  const value = readField(row, key)
  if (value === null) return undefined
  if (typeof value !== 'string' || value.length === 0) failProjection(key)
  return value
}

function isoString(row: object, key: string): string {
  const value = requiredString(row, key)
  if (Number.isNaN(Date.parse(value))) failProjection(key)
  return value
}

function optionalIsoString(row: object, key: string): string | undefined {
  const value = readField(row, key)
  if (value === null) return undefined
  if (typeof value !== 'string' || value.length === 0 || Number.isNaN(Date.parse(value))) failProjection(key)
  return value
}

function nonNegativeInt(row: object, key: string, min = 0): number {
  const value = readField(row, key)
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) failProjection(key)
  return value
}

function enumValue<T extends string>(value: unknown, allowed: ReadonlySet<string>, label: string): T {
  if (typeof value !== 'string' || !allowed.has(value)) failProjection(label)
  return value as T
}

function storedJson(row: object, key: string): unknown {
  const raw = readField(row, key)
  if (typeof raw !== 'string') failProjection(key)
  try {
    return JSON.parse(raw) as unknown
  } catch {
    failProjection(key)
  }
}

function optionalStoredJson(row: object, key: string): unknown {
  const raw = readField(row, key)
  if (raw === null) return null
  if (typeof raw !== 'string') failProjection(key)
  try {
    return JSON.parse(raw) as unknown
  } catch {
    failProjection(key)
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertBoundedJson(value: unknown, label: string, depth = 0, state: { nodes: number } = { nodes: 0 }): void {
  state.nodes += 1
  if (state.nodes > 4096 || depth > 12) failProjection(label)
  if (value === null || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) failProjection(label)
    return
  }
  if (typeof value === 'string') {
    if (value.length > 65536) failProjection(label)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) assertBoundedJson(item, label, depth + 1, state)
    return
  }
  if (isPlainRecord(value)) {
    for (const child of Object.values(value)) assertBoundedJson(child, label, depth + 1, state)
    return
  }
  failProjection(label)
}

function checkKeys(value: Record<string, unknown>, required: readonly string[], allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) failProjection(`${label}.${key}`)
  for (const key of required) if (!(key in value)) failProjection(`${label}.${key}`)
}

function projectConversation(row: ConversationProjection): ConversationSummary {
  const pendingApprovalCount = nonNegativeInt(row, 'pendingApprovalCount')
  const pendingInputCount = nonNegativeInt(row, 'pendingInputCount')
  const archivedAt = row.archivedAt === null ? undefined : isoString(row, 'archivedAt')
  const pendingWaitCount = pendingApprovalCount + pendingInputCount
  return {
    id: requiredString(row, 'id'),
    title: requiredString(row, 'title'),
    createdAt: isoString(row, 'createdAt'),
    updatedAt: isoString(row, 'updatedAt'),
    pendingApprovalCount,
    pendingInputCount,
    pendingWaitCount,
    ...(archivedAt === undefined ? {} : { archivedAt }),
  }
}

function projectRun(row: RunProjectionRow, conversationId: ConversationId, waitingCount: number): RunView {
  if (typeof conversationId !== 'string' || conversationId.length === 0) failProjection('conversationId')
  if (typeof waitingCount !== 'number' || !Number.isSafeInteger(waitingCount) || waitingCount < 0) failProjection('waitingCount')
  const status = enumValue<RunView['status']>(rowValue(row, 'status'), RUN_STATUS_SET, 'run.status')
  const failureCode = rowValue(row, 'failure_code')
  const failureMessage = rowValue(row, 'failure_message')
  const failureRetryable = rowValue(row, 'failure_retryable')
  if (failureCode !== null || failureMessage !== null || failureRetryable !== null) {
    if (typeof failureCode !== 'string' || failureCode.length === 0) failProjection('failure_code')
    if (typeof failureMessage !== 'string') failProjection('failure_message')
    if (failureRetryable !== 0 && failureRetryable !== 1) failProjection('failure_retryable')
  }
  const failure =
    typeof failureCode === 'string' && typeof failureMessage === 'string' && (failureRetryable === 0 || failureRetryable === 1)
      ? { code: failureCode as never, message: failureMessage, retryable: failureRetryable === 1 }
      : undefined
  const startedAt = optionalIsoString(row, 'started_at')
  const endedAt = optionalIsoString(row, 'ended_at')
  const cancelRequestedAt = optionalIsoString(row, 'cancel_requested_at')
  const answerRaw = rowValue(row, 'answer')
  let answer: string | undefined
  if (answerRaw !== null && answerRaw !== undefined) {
    if (typeof answerRaw !== 'string') failProjection('answer')
    answer = answerRaw
  }
  if (status === 'failed' && failure === undefined) failProjection('run.failure')
  if (status !== 'failed' && failure !== undefined) failProjection('run.failure')
  const rawAuthorization = readField(row, 'authorization_json')
  let authorization: import('@eosway/lodestar-spec').RunAuthorizationView | undefined
  if (rawAuthorization !== undefined && rawAuthorization !== null) {
    if (typeof rawAuthorization !== 'string') failProjection('run.authorization')
    let parsed: unknown
    try {
      parsed = JSON.parse(rawAuthorization) as unknown
    } catch {
      failProjection('run.authorization')
    }
    if (!isPlainRecord(parsed)) failProjection('run.authorization')
    checkKeys(parsed, ['state', 'blockId', 'requestRevision', 'deadline'], ['state', 'blockId', 'requestRevision', 'deadline'], 'run.authorization')
    if (parsed.state !== 'required' && parsed.state !== 'accepted') failProjection('run.authorization.state')
    if (typeof parsed.blockId !== 'string' || !/^blk_[0-9a-f]{32}$/.test(parsed.blockId)) failProjection('run.authorization.blockId')
    if (typeof parsed.requestRevision !== 'number' || !Number.isSafeInteger(parsed.requestRevision) || parsed.requestRevision < 1)
      failProjection('run.authorization.requestRevision')
    if (typeof parsed.deadline !== 'string' || Number.isNaN(Date.parse(parsed.deadline))) failProjection('run.authorization.deadline')
    if (status === 'completed' || status === 'failed' || status === 'cancelled') failProjection('run.authorization')
    authorization = parsed as unknown as import('@eosway/lodestar-spec').RunAuthorizationView
  }
  return {
    id: requiredString(row, 'id'),
    conversationId,
    actorId: requiredString(row, 'actor_id'),
    status,
    createdAt: isoString(row, 'created_at'),
    updatedAt: isoString(row, 'updated_at'),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
    waitingCount,
    lastEventSeq: nonNegativeInt(row, 'last_event_seq'),
    ...(status === 'completed' && answer !== undefined ? { answer } : {}),
    ...(failure === undefined ? {} : { failure }),
    ...(cancelRequestedAt === undefined ? {} : { cancelRequestedAt }),
    ...(authorization === undefined ? {} : { authorization }),
  }
}

function validateOperationOutcome(value: unknown): OperationView['outcome'] {
  if (!isPlainRecord(value)) failProjection('operation.outcome')
  const kind = value.kind
  switch (kind) {
    case 'succeeded': {
      checkKeys(value, ['kind', 'outbound'], ['kind', 'outbound', 'auditId', 'result'], 'outcome')
      if (value.outbound !== true) failProjection('outcome.outbound')
      if (value.auditId !== undefined && (typeof value.auditId !== 'string' || value.auditId.length === 0)) failProjection('outcome.auditId')
      if (value.result !== undefined) {
        if (!isPlainRecord(value.result)) failProjection('outcome.result')
        checkKeys(value.result, [], ['summary', 'chart', 'elapsedMs', 'waitMs'], 'outcome.result')
        if (value.result.summary !== undefined && typeof value.result.summary !== 'string') failProjection('outcome.result.summary')
        if (value.result.chart !== undefined) {
          if (!isPlainRecord(value.result.chart)) failProjection('outcome.result.chart')
          assertBoundedJson(value.result.chart, 'outcome.result.chart')
        }
        for (const key of ['elapsedMs', 'waitMs'] as const) {
          const metric = value.result[key]
          if (metric !== undefined && (typeof metric !== 'number' || !Number.isFinite(metric) || metric < 0)) failProjection(`outcome.result.${key}`)
        }
      }
      return value as never
    }
    case 'failed': {
      checkKeys(value, ['kind', 'outbound', 'code', 'reason', 'retryable'], ['kind', 'outbound', 'code', 'reason', 'retryable', 'auditId'], 'outcome')
      if (typeof value.outbound !== 'boolean' || typeof value.code !== 'string' || value.code.length === 0) failProjection('outcome.failed')
      if (typeof value.reason !== 'string' || typeof value.retryable !== 'boolean') failProjection('outcome.failed')
      if (value.auditId !== undefined && (typeof value.auditId !== 'string' || value.auditId.length === 0)) failProjection('outcome.auditId')
      return value as never
    }
    case 'rejected':
      checkKeys(value, ['kind', 'outbound', 'decisionId'], ['kind', 'outbound', 'decisionId'], 'outcome')
      if (value.outbound !== false || typeof value.decisionId !== 'string' || value.decisionId.length === 0) failProjection('outcome.rejected')
      return value as never
    case 'expired':
      checkKeys(value, ['kind', 'outbound', 'waitId'], ['kind', 'outbound', 'waitId'], 'outcome')
      if (value.outbound !== false || typeof value.waitId !== 'string' || value.waitId.length === 0) failProjection('outcome.expired')
      return value as never
    case 'cancelled':
      checkKeys(value, ['kind', 'outbound'], ['kind', 'outbound'], 'outcome')
      if (value.outbound !== false) failProjection('outcome.cancelled')
      return value as never
    case 'unknown': {
      checkKeys(value, ['kind', 'outbound', 'reason'], ['kind', 'outbound', 'reason', 'auditId'], 'outcome')
      if (value.outbound !== true) failProjection('outcome.unknown')
      if (value.reason !== 'transport_lost' && value.reason !== 'recovery_unconfirmed' && value.reason !== 'response_unverifiable') {
        failProjection('outcome.unknown.reason')
      }
      if (value.auditId !== undefined && (typeof value.auditId !== 'string' || value.auditId.length === 0)) failProjection('outcome.auditId')
      return value as never
    }
    default:
      failProjection('outcome.kind')
  }
}

function validateOperationViewShape(value: unknown): OperationView {
  if (!isPlainRecord(value)) failProjection('operation')
  checkKeys(
    value,
    ['id', 'runId', 'toolName', 'toolKind', 'status', 'inputVersion', 'createdAt', 'updatedAt'],
    [
      'id',
      'runId',
      'toolName',
      'toolKind',
      'toolCallId',
      'riskLevel',
      'status',
      'inputVersion',
      'argsSummary',
      'argsDigest',
      'createdAt',
      'updatedAt',
      'waitId',
      'decisionId',
      'decisionActorId',
      'outcome',
    ],
    'operation'
  )
  for (const key of ['id', 'runId', 'toolName'] as const) {
    if (typeof value[key] !== 'string' || (value[key] as string).length === 0) failProjection(`operation.${key}`)
  }
  enumValue(value.toolKind, TOOL_KIND_SET, 'operation.toolKind')
  const status = enumValue<OperationView['status']>(value.status, OPERATION_STATUS_SET, 'operation.status')
  for (const key of ['createdAt', 'updatedAt'] as const) {
    if (typeof value[key] !== 'string' || Number.isNaN(Date.parse(value[key] as string))) failProjection(`operation.${key}`)
  }
  if (typeof value.inputVersion !== 'number' || !Number.isSafeInteger(value.inputVersion) || value.inputVersion < 1) failProjection('operation.inputVersion')
  for (const key of ['toolCallId', 'argsDigest', 'waitId', 'decisionId', 'decisionActorId'] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || (value[key] as string).length === 0)) failProjection(`operation.${key}`)
  }
  if (value.riskLevel !== undefined) enumValue(value.riskLevel, RISK_LEVEL_SET, 'operation.riskLevel')
  if (value.argsSummary !== undefined && !isPlainRecord(value.argsSummary)) failProjection('operation.argsSummary')
  const terminal =
    status === 'succeeded' || status === 'failed' || status === 'rejected' || status === 'expired' || status === 'cancelled' || status === 'unknown'
  if ((value.decisionId === undefined) !== (value.decisionActorId === undefined)) failProjection('operation.decision')
  if (terminal && value.outcome === undefined) failProjection('operation.outcome')
  if (!terminal && value.outcome !== undefined) failProjection('operation.outcome')
  if (value.outcome !== undefined) validateOperationOutcome(value.outcome)
  return value as unknown as OperationView
}

function validateWaitViewShape(value: unknown): WaitView {
  if (!isPlainRecord(value)) failProjection('wait')
  const kind = value.kind
  if (kind !== 'input' && kind !== 'approval') failProjection('wait.kind')
  const allowed =
    kind === 'input'
      ? ['id', 'runId', 'operationId', 'toolName', 'kind', 'status', 'inputVersion', 'createdAt', 'expiresAt', 'resolvedAt', 'form']
      : [
          'id',
          'runId',
          'operationId',
          'toolName',
          'kind',
          'status',
          'inputVersion',
          'createdAt',
          'expiresAt',
          'resolvedAt',
          'toolKind',
          'riskLevel',
          'summary',
          'argsRedacted',
          'decisionRule',
          'decisionId',
          'card',
        ]
  const required =
    kind === 'input'
      ? ['id', 'runId', 'operationId', 'toolName', 'kind', 'status', 'inputVersion', 'createdAt', 'expiresAt', 'form']
      : [
          'id',
          'runId',
          'operationId',
          'toolName',
          'kind',
          'status',
          'inputVersion',
          'createdAt',
          'expiresAt',
          'toolKind',
          'riskLevel',
          'summary',
          'argsRedacted',
          'decisionRule',
        ]
  checkKeys(value, required, allowed, 'wait')
  for (const key of ['id', 'runId', 'operationId', 'toolName'] as const) {
    if (typeof value[key] !== 'string' || (value[key] as string).length === 0) failProjection(`wait.${key}`)
  }
  const status = enumValue<string>(value.status, WAIT_STATUS_SET, 'wait.status')
  const statuses = kind === 'input' ? ['open', 'submitted', 'expired', 'cancelled'] : ['open', 'approved', 'rejected', 'expired', 'cancelled']
  if (!statuses.includes(status)) failProjection('wait.status')
  for (const key of ['createdAt', 'expiresAt'] as const) {
    if (typeof value[key] !== 'string' || Number.isNaN(Date.parse(value[key] as string))) failProjection(`wait.${key}`)
  }
  if (typeof value.inputVersion !== 'number' || !Number.isSafeInteger(value.inputVersion) || value.inputVersion < 1) failProjection('wait.inputVersion')
  if (status !== 'open') {
    if (typeof value.resolvedAt !== 'string' || Number.isNaN(Date.parse(value.resolvedAt))) failProjection('wait.resolvedAt')
  } else if (value.resolvedAt !== undefined) {
    failProjection('wait.resolvedAt')
  }
  if (kind === 'input') {
    if (!isPlainRecord(value.form)) failProjection('wait.form')
    checkKeys(value.form, ['missing', 'fields'], ['missing', 'fields'], 'wait.form')
    if (!Array.isArray(value.form.missing) || !value.form.missing.every((item) => typeof item === 'string')) failProjection('wait.form.missing')
    if (!Array.isArray(value.form.fields)) failProjection('wait.form.fields')
    for (const field of value.form.fields) {
      if (!isPlainRecord(field)) failProjection('wait.form.field')
      checkKeys(field, ['path', 'required', 'schema'], ['path', 'label', 'required', 'schema', 'secret'], 'wait.form.field')
      if (typeof field.path !== 'string' || field.path.length === 0 || field.required !== true || !isPlainRecord(field.schema))
        failProjection('wait.form.field')
      assertBoundedJson(field.schema, 'wait.form.field.schema')
      if (field.label !== undefined && typeof field.label !== 'string') failProjection('wait.form.field.label')
      if (field.secret !== undefined && field.secret !== true) failProjection('wait.form.field.secret')
    }
  } else {
    enumValue(value.toolKind, TOOL_KIND_SET, 'wait.toolKind')
    enumValue(value.riskLevel, RISK_LEVEL_SET, 'wait.riskLevel')
    if (typeof value.summary !== 'string') failProjection('wait.summary')
    if (!isPlainRecord(value.argsRedacted)) failProjection('wait.argsRedacted')
    assertBoundedJson(value.argsRedacted, 'wait.argsRedacted')
    if (value.decisionRule !== 'single_actor') failProjection('wait.decisionRule')
    if (status === 'approved' || status === 'rejected') {
      if (typeof value.decisionId !== 'string' || value.decisionId.length === 0) failProjection('wait.decisionId')
    } else if (value.decisionId !== undefined) {
      failProjection('wait.decisionId')
    }
    if (value.card !== undefined) enumValue(value.card, CONFIRMATION_CARD_SET, 'wait.card')
  }
  return value as unknown as WaitView
}

function validateDecisionShape(value: unknown): void {
  if (!isPlainRecord(value)) failProjection('decision')
  checkKeys(
    value,
    ['id', 'waitId', 'operationId', 'inputVersion', 'action', 'actorId', 'decidedAt'],
    ['id', 'waitId', 'operationId', 'inputVersion', 'action', 'actorId', 'actorName', 'decidedAt'],
    'decision'
  )
  for (const key of ['id', 'waitId', 'operationId', 'actorId'] as const) {
    if (typeof value[key] !== 'string' || (value[key] as string).length === 0) failProjection(`decision.${key}`)
  }
  if (value.action !== 'approve' && value.action !== 'reject') failProjection('decision.action')
  if (typeof value.decidedAt !== 'string' || Number.isNaN(Date.parse(value.decidedAt))) failProjection('decision.decidedAt')
  if (typeof value.inputVersion !== 'number' || !Number.isSafeInteger(value.inputVersion) || value.inputVersion < 1) failProjection('decision.inputVersion')
  if (value.actorName !== undefined && typeof value.actorName !== 'string') failProjection('decision.actorName')
}

function validateSubmissionShape(value: unknown): void {
  if (!isPlainRecord(value)) failProjection('submission')
  checkKeys(
    value,
    ['id', 'waitId', 'operationId', 'inputVersion', 'operationStatus', 'submittedAt', 'submittedBy'],
    ['id', 'waitId', 'operationId', 'inputVersion', 'operationStatus', 'missing', 'submittedAt', 'submittedBy'],
    'submission'
  )
  for (const key of ['id', 'waitId', 'operationId', 'submittedBy'] as const) {
    if (typeof value[key] !== 'string' || (value[key] as string).length === 0) failProjection(`submission.${key}`)
  }
  if (typeof value.submittedAt !== 'string' || Number.isNaN(Date.parse(value.submittedAt))) failProjection('submission.submittedAt')
  if (typeof value.inputVersion !== 'number' || !Number.isSafeInteger(value.inputVersion) || value.inputVersion < 1) failProjection('submission.inputVersion')
  if (value.operationStatus !== 'awaiting_input' && value.operationStatus !== 'awaiting_approval' && value.operationStatus !== 'ready') {
    failProjection('submission.operationStatus')
  }
  if (value.missing !== undefined) {
    if (!Array.isArray(value.missing) || !value.missing.every((item) => typeof item === 'string')) failProjection('submission.missing')
  }
}

function validateEventPayload(type: string, payload: unknown): void {
  if (!isPlainRecord(payload)) failProjection('event.payload')
  switch (type) {
    case 'run.status': {
      checkKeys(payload, ['status', 'waitingCount'], ['status', 'waitingCount', 'cancelRequestedAt', 'authorization'], 'payload')
      if (payload.status !== 'queued' && payload.status !== 'running' && payload.status !== 'waiting') failProjection('payload.status')
      if (typeof payload.waitingCount !== 'number' || !Number.isSafeInteger(payload.waitingCount) || payload.waitingCount < 0)
        failProjection('payload.waitingCount')
      if (payload.cancelRequestedAt !== undefined && (typeof payload.cancelRequestedAt !== 'string' || Number.isNaN(Date.parse(payload.cancelRequestedAt))))
        failProjection('payload.cancelRequestedAt')
      if (payload.authorization !== undefined) {
        if (!isPlainRecord(payload.authorization)) failProjection('payload.authorization')
        checkKeys(
          payload.authorization,
          ['state', 'blockId', 'requestRevision', 'deadline'],
          ['state', 'blockId', 'requestRevision', 'deadline'],
          'payload.authorization'
        )
        if (payload.authorization.state !== 'required' && payload.authorization.state !== 'accepted') failProjection('payload.authorization.state')
        if (typeof payload.authorization.blockId !== 'string' || !/^blk_[0-9a-f]{32}$/.test(payload.authorization.blockId))
          failProjection('payload.authorization.blockId')
        if (
          typeof payload.authorization.requestRevision !== 'number' ||
          !Number.isSafeInteger(payload.authorization.requestRevision) ||
          payload.authorization.requestRevision < 1
        )
          failProjection('payload.authorization.requestRevision')
        if (typeof payload.authorization.deadline !== 'string' || Number.isNaN(Date.parse(payload.authorization.deadline)))
          failProjection('payload.authorization.deadline')
      }
      return
    }
    case 'run.finished':
      checkKeys(payload, ['status'], ['status', 'answer', 'failure', 'cancelRequestedAt'], 'payload')
      if (payload.status !== 'completed' && payload.status !== 'failed' && payload.status !== 'cancelled') failProjection('payload.status')
      if (payload.answer !== undefined && typeof payload.answer !== 'string') failProjection('payload.answer')
      if (payload.failure !== undefined) {
        if (!isPlainRecord(payload.failure)) failProjection('payload.failure')
        checkKeys(payload.failure, ['code', 'message', 'retryable'], ['code', 'message', 'retryable'], 'payload.failure')
        if (typeof payload.failure.code !== 'string' || payload.failure.code.length === 0) failProjection('payload.failure.code')
        if (typeof payload.failure.message !== 'string' || typeof payload.failure.retryable !== 'boolean') failProjection('payload.failure')
      }
      if (payload.cancelRequestedAt !== undefined && (typeof payload.cancelRequestedAt !== 'string' || Number.isNaN(Date.parse(payload.cancelRequestedAt))))
        failProjection('payload.cancelRequestedAt')
      return
    case 'message.completed':
      checkKeys(payload, ['entryId', 'messageId', 'text'], ['entryId', 'messageId', 'text', 'toolCalls'], 'payload')
      if (typeof payload.entryId !== 'string' || payload.entryId.length === 0 || typeof payload.messageId !== 'string' || payload.messageId.length === 0)
        failProjection('payload.message.completed')
      if (typeof payload.text !== 'string') failProjection('payload.text')
      if (payload.toolCalls !== undefined) {
        if (!Array.isArray(payload.toolCalls)) failProjection('payload.toolCalls')
        for (const call of payload.toolCalls) {
          if (!isPlainRecord(call)) failProjection('payload.toolCalls')
          checkKeys(call, ['operationId'], ['operationId', 'toolCallId'], 'payload.toolCall')
          if (typeof call.operationId !== 'string' || call.operationId.length === 0) failProjection('payload.toolCall.operationId')
          if (call.toolCallId !== undefined && (typeof call.toolCallId !== 'string' || call.toolCallId.length === 0))
            failProjection('payload.toolCall.toolCallId')
        }
      }
      return
    case 'operation.updated':
      checkKeys(payload, ['operation'], ['operation'], 'payload')
      validateOperationViewShape(payload.operation)
      return
    case 'wait.opened':
    case 'wait.closed':
      checkKeys(payload, ['wait'], ['wait'], 'payload')
      validateWaitViewShape(payload.wait)
      return
    case 'decision.recorded':
      checkKeys(payload, ['decision'], ['decision'], 'payload')
      validateDecisionShape(payload.decision)
      return
    case 'input.submitted':
      checkKeys(payload, ['submission'], ['submission'], 'payload')
      validateSubmissionShape(payload.submission)
      return
    case 'entry.appended':
      checkKeys(payload, ['entryId', 'seq', 'kind'], ['entryId', 'seq', 'kind'], 'payload')
      if (typeof payload.entryId !== 'string' || payload.entryId.length === 0) failProjection('payload.entryId')
      if (typeof payload.seq !== 'number' || !Number.isSafeInteger(payload.seq) || payload.seq < 1) failProjection('payload.seq')
      enumValue(payload.kind, ENTRY_KIND_SET, 'payload.kind')
      return
    case 'ui.navigate.issued':
      checkKeys(payload, ['operationId', 'route'], ['operationId', 'toolCallId', 'route', 'query'], 'payload')
      if (typeof payload.operationId !== 'string' || payload.operationId.length === 0) failProjection('payload.operationId')
      if (typeof payload.route !== 'string' || payload.route.length === 0) failProjection('payload.route')
      if (payload.toolCallId !== undefined && (typeof payload.toolCallId !== 'string' || payload.toolCallId.length === 0)) failProjection('payload.toolCallId')
      if (payload.query !== undefined) {
        if (!isPlainRecord(payload.query)) failProjection('payload.query')
        for (const entry of Object.values(payload.query)) {
          if (typeof entry !== 'string' && typeof entry !== 'number') failProjection('payload.query')
        }
      }
      return
    default:
      failProjection('event.type')
  }
}

function projectOperation(row: OperationProjectionRow): OperationView {
  const status = enumValue<OperationView['status']>(rowValue(row, 'status'), OPERATION_STATUS_SET, 'operation.status')
  const outcomeKind = rowValue(row, 'outcome_kind')
  let outcome: OperationView['outcome']
  if (outcomeKind !== null) {
    if (typeof outcomeKind !== 'string') failProjection('operation.outcome_kind')
    switch (outcomeKind) {
      case 'succeeded': {
        const result: Record<string, unknown> = {}
        if (rowValue(row, 'outcome_result_summary') !== null) result.summary = storedString(row, 'outcome_result_summary')
        if (rowValue(row, 'outcome_result_chart') !== null) result.chart = optionalStoredJson(row, 'outcome_result_chart')
        if (rowValue(row, 'outcome_elapsed_ms') !== null) result.elapsedMs = nonNegativeInt(row, 'outcome_elapsed_ms')
        if (rowValue(row, 'outcome_wait_ms') !== null) result.waitMs = nonNegativeInt(row, 'outcome_wait_ms')
        outcome = validateOperationOutcome({
          kind: 'succeeded',
          outbound: true,
          ...(rowValue(row, 'outcome_audit_id') === null ? {} : { auditId: requiredString(row, 'outcome_audit_id') }),
          ...(Object.keys(result).length === 0 ? {} : { result }),
        })
        break
      }
      case 'failed': {
        const outbound = rowValue(row, 'outcome_outbound')
        const retryable = rowValue(row, 'outcome_retryable')
        if ((outbound !== 0 && outbound !== 1) || (retryable !== 0 && retryable !== 1)) failProjection('operation.outcome.failed')
        outcome = validateOperationOutcome({
          kind: 'failed',
          outbound: outbound === 1,
          code: requiredString(row, 'outcome_code'),
          reason: storedString(row, 'outcome_reason'),
          retryable: retryable === 1,
          ...(rowValue(row, 'outcome_audit_id') === null ? {} : { auditId: requiredString(row, 'outcome_audit_id') }),
        })
        break
      }
      case 'rejected':
        outcome = validateOperationOutcome({
          kind: 'rejected',
          outbound: false,
          decisionId: requiredString(row, 'outcome_decision_id'),
        })
        break
      case 'expired':
        outcome = validateOperationOutcome({ kind: 'expired', outbound: false, waitId: requiredString(row, 'outcome_wait_id') })
        break
      case 'cancelled':
        outcome = validateOperationOutcome({ kind: 'cancelled', outbound: false })
        break
      case 'unknown':
        outcome = validateOperationOutcome({
          kind: 'unknown',
          outbound: true,
          reason: requiredString(row, 'outcome_reason'),
          ...(rowValue(row, 'outcome_audit_id') === null ? {} : { auditId: requiredString(row, 'outcome_audit_id') }),
        })
        break
      default:
        failProjection('operation.outcome_kind')
    }
  }
  const argsSummary = rowValue(row, 'args_summary') === null ? null : storedJson(row, 'args_summary')
  if (argsSummary !== null && !isPlainRecord(argsSummary)) failProjection('operation.args_summary')
  const toolCallId = optionalStoredString(row, 'tool_call_id')
  const riskLevel = optionalStoredString(row, 'risk_level')
  const decisionId = optionalStoredString(row, 'decision_id')
  const decisionActorId = optionalStoredString(row, 'decision_actor_id')
  const waitId = optionalStoredString(row, 'current_wait_id')
  return validateOperationViewShape({
    id: requiredString(row, 'id'),
    runId: requiredString(row, 'run_id'),
    toolName: requiredString(row, 'tool_name'),
    toolKind: enumValue(rowValue(row, 'tool_kind'), TOOL_KIND_SET, 'operation.toolKind'),
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(riskLevel === undefined ? {} : { riskLevel: enumValue(riskLevel, RISK_LEVEL_SET, 'operation.riskLevel') }),
    status,
    inputVersion: nonNegativeInt(row, 'input_version', 1),
    ...(argsSummary === null ? {} : { argsSummary: argsSummary as Record<string, unknown> }),
    createdAt: isoString(row, 'created_at'),
    updatedAt: isoString(row, 'updated_at'),
    ...(waitId === undefined ? {} : { waitId }),
    ...(decisionId === undefined ? {} : { decisionId }),
    ...(decisionActorId === undefined ? {} : { decisionActorId }),
    ...(outcome === undefined ? {} : { outcome }),
  })
}

function projectWait(row: WaitProjectionRow): WaitView {
  const kind = rowValue(row, 'kind')
  if (kind !== 'input' && kind !== 'approval') failProjection('wait.kind')
  const base = {
    id: requiredString(row, 'id'),
    runId: requiredString(row, 'run_id'),
    operationId: requiredString(row, 'operation_id'),
    toolName: requiredString(row, 'tool_name'),
    inputVersion: nonNegativeInt(row, 'input_version', 1),
    createdAt: isoString(row, 'created_at'),
    expiresAt: isoString(row, 'expires_at'),
    ...(rowValue(row, 'resolved_at') === null ? {} : { resolvedAt: optionalIsoString(row, 'resolved_at') }),
  }
  if (kind === 'input') {
    const form = storedJson(row, 'form_json')
    return validateWaitViewShape({ ...base, kind: 'input', status: rowValue(row, 'status'), form })
  }
  const card = rowValue(row, 'card_json') === null ? undefined : optionalStoredJson(row, 'card_json')
  return validateWaitViewShape({
    ...base,
    kind: 'approval',
    status: rowValue(row, 'status'),
    toolKind: rowValue(row, 'tool_kind'),
    riskLevel: rowValue(row, 'risk_level'),
    summary: storedString(row, 'summary'),
    argsRedacted: storedJson(row, 'args_redacted'),
    decisionRule: 'single_actor',
    ...(rowValue(row, 'decision_id') === null ? {} : { decisionId: requiredString(row, 'decision_id') }),
    ...(card === undefined ? {} : { card }),
  })
}

function projectEntry(row: EntryProjectionRow): SessionEntryView {
  const base = {
    id: requiredString(row, 'id'),
    conversationId: requiredString(row, 'conversation_id'),
    seq: nonNegativeInt(row, 'seq', 1),
    createdAt: isoString(row, 'created_at'),
    ...(rowValue(row, 'run_id') === null ? {} : { runId: requiredString(row, 'run_id') }),
  }
  const kind = enumValue<string>(rowValue(row, 'kind'), ENTRY_KIND_SET, 'entry.kind')
  switch (kind) {
    case 'user_input':
      return { ...base, kind: 'user_input', text: storedString(row, 'user_text') }
    case 'assistant_message': {
      const toolCallsRaw = rowValue(row, 'assistant_tool_calls')
      const toolCalls = toolCallsRaw === null ? [] : storedJson(row, 'assistant_tool_calls')
      if (!Array.isArray(toolCalls)) failProjection('entry.assistant_tool_calls')
      for (const call of toolCalls) {
        if (!isPlainRecord(call)) failProjection('entry.assistant_tool_calls')
        checkKeys(
          call,
          ['operationId', 'toolName', 'toolKind', 'arguments'],
          ['operationId', 'toolCallId', 'toolName', 'toolKind', 'arguments'],
          'entry.toolCall'
        )
        if (typeof call.operationId !== 'string' || call.operationId.length === 0) failProjection('entry.toolCall.operationId')
        if (typeof call.toolName !== 'string' || call.toolName.length === 0) failProjection('entry.toolCall.toolName')
        enumValue(call.toolKind, TOOL_KIND_SET, 'entry.toolCall.toolKind')
        if (!isPlainRecord(call.arguments)) failProjection('entry.toolCall.arguments')
        if (call.toolCallId !== undefined && (typeof call.toolCallId !== 'string' || call.toolCallId.length === 0)) failProjection('entry.toolCall.toolCallId')
      }
      return {
        ...base,
        kind: 'assistant_message',
        text: storedString(row, 'assistant_text'),
        toolCalls: toolCalls as never[],
      }
    }
    case 'tool_result': {
      const toolStatus = optionalStoredString(row, 'tool_status')
      if (toolStatus !== 'succeeded' && toolStatus !== 'failed' && toolStatus !== 'rejected' && toolStatus !== 'expired' && toolStatus !== 'cancelled')
        failProjection('entry.tool_status')
      const truncated = rowValue(row, 'tool_truncated')
      const isError = rowValue(row, 'tool_is_error')
      if ((truncated !== 0 && truncated !== 1) || (isError !== 0 && isError !== 1)) failProjection('entry.tool_result')
      const chart = rowValue(row, 'tool_chart') === null ? undefined : optionalStoredJson(row, 'tool_chart')
      const userSuppliedInputs = rowValue(row, 'tool_user_supplied_inputs') === null ? undefined : optionalStoredJson(row, 'tool_user_supplied_inputs')
      if (chart !== undefined) {
        if (!isPlainRecord(chart)) failProjection('entry.tool_chart')
        assertBoundedJson(chart, 'entry.tool_chart')
      }
      if (userSuppliedInputs !== undefined) {
        if (!isPlainRecord(userSuppliedInputs)) failProjection('entry.tool_user_supplied_inputs')
        assertBoundedJson(userSuppliedInputs, 'entry.tool_user_supplied_inputs')
      }
      return {
        ...base,
        kind: 'tool_result',
        operationId: requiredString(row, 'tool_operation_id'),
        status: toolStatus,
        text: storedString(row, 'tool_text'),
        truncated: truncated === 1,
        isError: isError === 1,
        ...(rowValue(row, 'tool_code') === null ? {} : { code: requiredString(row, 'tool_code') as never }),
        ...(chart === undefined ? {} : { chart: chart as never }),
        ...(userSuppliedInputs === undefined ? {} : { userSuppliedInputs: userSuppliedInputs as never }),
      }
    }
    case 'system_revision': {
      const toolsAdded = rowValue(row, 'system_tools_added') === null ? undefined : storedJson(row, 'system_tools_added')
      const toolsRemoved = rowValue(row, 'system_tools_removed') === null ? undefined : storedJson(row, 'system_tools_removed')
      const changedSectionsRaw = rowValue(row, 'system_changed_sections')
      const changedSections = changedSectionsRaw === null ? [] : storedJson(row, 'system_changed_sections')
      if (
        !Array.isArray(changedSections) ||
        !changedSections.every((item) => isPlainRecord(item) && typeof item.id === 'string' && Number.isSafeInteger(item.order))
      )
        failProjection('entry.system_changed_sections')
      for (const list of [toolsAdded, toolsRemoved]) {
        if (list !== undefined && (!Array.isArray(list) || !list.every((item) => typeof item === 'string'))) failProjection('entry.system_tools')
      }
      return {
        ...base,
        kind: 'system_revision',
        revision: nonNegativeInt(row, 'system_revision', 1),
        changedSections: changedSections as never,
        ...(toolsAdded === undefined ? {} : { toolsAdded: toolsAdded as string[] }),
        ...(toolsRemoved === undefined ? {} : { toolsRemoved: toolsRemoved as string[] }),
      }
    }
    case 'summary':
      return {
        ...base,
        kind: 'summary',
        summaryId: requiredString(row, 'summary_id'),
        fromSeq: nonNegativeInt(row, 'summary_from_seq', 1),
        toSeq: nonNegativeInt(row, 'summary_to_seq', 1),
        coversCount: nonNegativeInt(row, 'summary_covers_count', 1),
        strategy: requiredString(row, 'summary_strategy'),
        generatedAt: isoString(row, 'summary_generated_at'),
        ...(rowValue(row, 'summary_model') === null ? {} : { model: requiredString(row, 'summary_model') }),
      }
    default:
      throw new Error('invalid entry kind')
  }
}

export function createGovernedResourceDtoMapper(catalogView: CapabilitiesView | undefined): GovernedResourceDtoMapper {
  const catalog = projectCapabilitiesCatalog(catalogView?.tools ?? [])
  const wrap = <T>(fn: () => T): DtoProjection<T> => {
    try {
      return { kind: 'projected', value: fn() }
    } catch {
      return { kind: 'invalid-projection' }
    }
  }
  return {
    conversationList(rows) {
      return wrap(() => ({ items: rows.map(projectConversation) }))
    },
    conversationDetail(row) {
      return wrap(() => ({
        conversation: {
          ...projectConversation(row),
          ...(row.activeRunId === null ? {} : { activeRunId: row.activeRunId }),
        },
      }))
    },
    conversationCreated(value) {
      return wrap(() => ({
        conversationId: value.conversationId,
        title: value.title,
        createdAt: new Date(value.createdAt).toISOString(),
      }))
    },
    conversationRenamed(value) {
      return wrap(() => ({ conversationId: value.conversationId, title: value.title }))
    },
    conversationArchived(value) {
      return wrap(() => ({
        conversationId: value.conversationId,
        ...(value.archivedAt === null ? {} : { archivedAt: value.archivedAt }),
      }))
    },
    entries(page) {
      return wrap(() => ({ entries: page.entries.map(projectEntry), nextAfterSeq: page.nextAfterSeq }))
    },
    runDetail(row) {
      return wrap(() => projectRun(row.run, row.conversationId, row.waitingCount))
    },
    runSnapshot(row) {
      return wrap(() => ({
        run: projectRun(row.run, row.conversationId, row.waitingCount),
        waits: row.waits.map(projectWait),
        operations: row.operations.map(projectOperation),
        lastEventSeq: row.lastEventSeq,
      }))
    },
    runWaits(row) {
      return wrap(() => ({ waits: row.waits.map(projectWait), lastEventSeq: row.lastEventSeq }))
    },
    runEvents(runId, window) {
      return wrap(() => {
        if (!Array.isArray(window.events)) failProjection('runEvents.events')
        if (typeof window.lastEventSeq !== 'number' || !Number.isSafeInteger(window.lastEventSeq) || window.lastEventSeq < 0)
          failProjection('runEvents.lastEventSeq')
        if (typeof window.terminal !== 'boolean') failProjection('runEvents.terminal')
        const events = window.events.map((event: EventProjectionRow) => {
          if (typeof event !== 'object' || event === null) failProjection('runEvents.event')
          const seq = event.seq
          const type = event.type
          const at = event.at
          if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) failProjection('event.seq')
          enumValue(type, RUN_EVENT_TYPE_SET, 'event.type')
          if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) failProjection('event.at')
          if (typeof event.payload !== 'string') failProjection('event.payload')
          let payload: unknown
          try {
            payload = JSON.parse(event.payload) as unknown
          } catch {
            failProjection('event.payload')
          }
          validateEventPayload(type, payload)
          return {
            v: 2 as const,
            seq,
            runId,
            type: type as never,
            at,
            payload: payload as never,
          }
        })
        return { events, lastEventSeq: window.lastEventSeq, terminal: window.terminal }
      })
    },
    capabilities() {
      return wrap(() => catalog as unknown as CapabilitiesCatalogView)
    },
  }
}

function resourceWireError(resource: MissingResource): Extract<WireError, { status: 404 }> {
  switch (resource) {
    case 'conversation':
      return { status: 404, body: { error: 'conversation_not_found' } }
    case 'run':
      return { status: 404, body: { error: 'run_not_found' } }
    case 'wait':
      return { status: 404, body: { error: 'wait_not_found' } }
    case 'collection':
      return { status: 404, body: { error: 'not_found' } }
  }
}

function sendCheck(lease: { readonly validUntil: number; isCurrent(): boolean }, resource: MissingResource): SendCheck {
  return { validUntil: lease.validUntil, isCurrent: () => lease.isCurrent(), onExpired: resourceWireError(resource) }
}

function internalError(): HttpResult<never, never> {
  return { kind: 'error', status: 500, body: { code: 'INTERNAL', message: 'internal error' } }
}

function commandFailure(result: GovernedCommandFailure, fallback: MissingResource, resource: MissingResource): HttpResult<never, never> {
  if (result.kind === 'not-found') return { kind: 'error', ...resourceWireError(result.resource ?? fallback) }
  if (result.kind === 'conflict') {
    const code: string = result.code
    const wire =
      code === 'wait_deadline_expired'
        ? 'wait_expired'
        : code === 'wait_state_conflict'
          ? 'wait_already_decided'
          : code === 'run_terminal'
            ? 'run_finished'
            : result.code
    return { kind: 'error', status: 409, body: { error: wire } }
  }
  return mapApplicationFailure(result, resource)
}

function closedWaitWireCode(
  row: WaitProjectionRow,
  expectedKind: 'input' | 'approval',
  inputVersion: number | undefined,
  now: number
): WaitWireErrorCode | undefined {
  if (row.kind !== expectedKind) return 'wait_kind_mismatch'
  const status = row.status
  const expiresAt = typeof row.expires_at === 'string' ? Date.parse(row.expires_at) : Number.NaN
  if (status === 'expired' || (status === 'open' && Number.isFinite(expiresAt) && now >= expiresAt)) return 'wait_expired'
  if (status === 'cancelled') return 'wait_cancelled'
  if (expectedKind === 'input') {
    if (inputVersion !== undefined && row.input_version !== inputVersion) return 'wait_input_version_conflict'
    if (status !== 'open') return 'wait_already_submitted'
    return undefined
  }
  if (status === 'approved' || status === 'rejected') return 'wait_already_decided'
  return undefined
}

function mapApplicationFailure(failure: ApplicationFailure | { readonly kind: string }, fallback: MissingResource): HttpResult<never, never> {
  if ('resource' in failure && (failure as ApplicationFailure).kind === 'not-found') {
    return { kind: 'error', ...resourceWireError((failure as { readonly resource: MissingResource }).resource) }
  }
  const kind = (failure as { readonly kind: string }).kind
  if (kind === 'busy') return { kind: 'error', status: 409, body: { error: 'conversation_busy' } }
  if (kind === 'archived') return { kind: 'error', status: 409, body: { error: 'conversation_archived' } }
  if (kind === 'idempotency-conflict') return { kind: 'error', status: 409, body: { error: 'idempotency_key_conflict' } }
  if (kind === 'not-found') return { kind: 'error', ...resourceWireError(fallback) }
  return internalError()
}

function waitServiceErrorResult(error: WaitServiceError): HttpResult<never, never> {
  const status = error.status === 401 || error.status === 404 || error.status === 400 || error.status === 409 || error.status === 413 ? error.status : 400
  if (status === 404) return { kind: 'error', status: 404, body: { error: 'conversation_not_found' } }
  return { kind: 'error', status: status as 400 | 409 | 413, body: { error: error.code, ...(error.details === undefined ? {} : { details: error.details }) } }
}

function validIdempotencyKey(value: string): boolean {
  if (value.trim().length === 0 || value.length > 128) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function validNowEpoch(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value) || value < 0) return undefined
  try {
    const iso = new Date(value).toISOString()
    return Number.isNaN(Date.parse(iso)) ? undefined : iso
  } catch {
    return undefined
  }
}

export function createGovernedResourceEndpoints(deps: GovernedResourceEndpointDependencies): ResourceEndpoints {
  const caps = deps.capabilities
  const mapper = deps.mapper
  const resource = (ctx: RequestContext): TrustedResourceRequest | undefined => (ctx.mode === 'governed' ? ctx.trusted : undefined)
  const governanceFailure = (failure: unknown, fallback: MissingResource): HttpResult<never, never> => {
    if (failure instanceof WaitServiceError) return waitServiceErrorResult(failure)
    if (typeof failure === 'object' && failure !== null && 'kind' in failure) {
      const kind = (failure as { readonly kind: string }).kind
      if (kind === 'cursor-out-of-range') return { kind: 'error', status: 409, body: { error: 'event_cursor_out_of_range' } }
      return mapApplicationFailure(failure as { readonly kind: string }, fallback)
    }
    return internalError()
  }
  const mapDto = <T, S>(
    projection: DtoProjection<T>,
    status: S,
    lease?: { readonly validUntil: number; isCurrent(): boolean },
    res: MissingResource = 'collection'
  ): HttpResult<T, S> => {
    if (projection.kind === 'invalid-projection') return internalError() as HttpResult<T, S>
    return {
      kind: 'ok',
      status,
      body: projection.value,
      ...(lease === undefined ? {} : { sendCheck: sendCheck(lease, res) }),
    }
  }
  const applicationHttp = <T, S>(
    result: ApplicationResult<T>,
    project: (value: T) => DtoProjection<unknown>,
    status: S,
    res: MissingResource
  ): HttpResult<unknown, S> => {
    if (result.kind !== 'ok') return mapApplicationFailure(result, res) as HttpResult<unknown, S>
    return mapDto(project(result.value), status, result.lease, res)
  }

  const endpoints: ResourceEndpoints = {
    async resolve(request, signal) {
      const resolved = await deps.resolveTrustedRequest(request, signal)
      if (resolved.kind === 'identity-error') {
        return { kind: 'error', status: 401, body: { error: resolved.code } }
      }
      return { kind: 'ok', status: 200, body: { mode: 'governed', trusted: resolved.context } }
    },

    async inspectMalformed(ctx, target) {
      const trusted = resource(ctx)
      const fail = (error: unknown, fallback: MissingResource): HttpResult<true, 200> => governanceFailure(error, fallback) as HttpResult<true, 200>
      try {
        if (target.kind === 'identity-only') {
          if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
          return { kind: 'ok', status: 200, body: true }
        }
        if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
        if (target.kind === 'conversation-patch') {
          const result = await caps.inspectConversationPatch(trusted, target.conversationId)
          if (result.kind !== 'ok') return fail(result, 'conversation')
          return { kind: 'ok', status: 200, body: true }
        }
        if (target.kind === 'wait-input') {
          const result = await caps.inspectWaitInput(trusted, target.runId, target.waitId)
          if (result.kind !== 'ok') return fail(result, result.kind === 'not-found' ? result.resource : 'run')
          return { kind: 'ok', status: 200, body: true }
        }
        if (target.kind === 'wait-decision') {
          const result = await caps.inspectWaitDecision(trusted, target.runId, target.waitId)
          if (result.kind !== 'ok') return fail(result, result.kind === 'not-found' ? result.resource : 'run')
          return { kind: 'ok', status: 200, body: true }
        }
        if (target.kind === 'run-reauthorize') {
          const result = await caps.authorizeRunReauthorize(trusted, target.runId)
          if (result.kind !== 'ok') return fail(result, 'run')
          return { kind: 'ok', status: 200, body: true }
        }
        const result = await caps.inspectRunCancel(trusted, target.runId)
        if (result.kind !== 'ok') return fail(result, 'run')
        return { kind: 'ok', status: 200, body: true }
      } catch (error) {
        return fail(error, 'run')
      }
    },

    async createConversation(ctx, body) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const parsed = parseCreateConversationBody(body)
        const nowEpoch = deps.now()
        const nowIso = validNowEpoch(nowEpoch)
        if (nowIso === undefined) return { kind: 'error', status: 400, body: { error: 'invalid_input' } }
        const title = parsed.title === undefined ? validateConversationTitle(formatDefaultConversationTitle(nowIso)) : parsed.title
        const requestDigest = requestBodyDigest(1, { kind: 'conversation.create', title: parsed.title ?? null })
        const command: CreateConversationCommand = {
          commandId: deps.newCommandId(),
          title,
          requestDigest,
          now: nowEpoch,
        }
        const result = await caps.createConversation(trusted, command)
        if (result.kind !== 'ok') return governanceFailure(result, 'conversation') as HttpResult<CreateConversationResponse, 201>
        const mapped = mapper.conversationCreated(result.value.receipt)
        return mapDto(mapped, 201, result.lease, 'conversation') as HttpResult<CreateConversationResponse, 201>
      } catch (error) {
        return governanceFailure(error, 'conversation') as HttpResult<CreateConversationResponse, 201>
      }
    },

    async listConversations(ctx, query) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const raw = (query ?? {}) as Record<string, unknown>
        const limit = parseSharedNonNegative(raw.limit, 'invalid_limit', 50)
        if (limit < 1 || limit > 200) throw new WaitServiceError('invalid_limit', 400)
        let includeArchived = false
        if (raw.includeArchived !== undefined) {
          if (raw.includeArchived !== 'true' && raw.includeArchived !== 'false') throw new WaitServiceError('invalid_include_archived', 400)
          includeArchived = raw.includeArchived === 'true'
        }
        const result = await caps.listConversations(trusted, { includeArchived, limit })
        return applicationHttp(result, (value) => mapper.conversationList(value), 200, 'collection') as HttpResult<ConversationListResponse, 200>
      } catch (error) {
        return governanceFailure(error, 'collection') as HttpResult<ConversationListResponse, 200>
      }
    },

    async readConversationDetail(ctx, id) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const result = await caps.readConversationDetail(trusted, id)
        return applicationHttp(result, (value) => mapper.conversationDetail(value), 200, 'conversation') as HttpResult<ConversationDetail, 200>
      } catch (error) {
        return governanceFailure(error, 'conversation') as HttpResult<ConversationDetail, 200>
      }
    },

    async renameConversation(ctx, id, title) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const validated = validateConversationTitle(title)
        const result = await caps.renameConversation(trusted, id, validated)
        return applicationHttp(result, (value) => mapper.conversationRenamed(value), 200, 'conversation') as HttpResult<RenameConversationResponse, 200>
      } catch (error) {
        return governanceFailure(error, 'conversation') as HttpResult<RenameConversationResponse, 200>
      }
    },

    async archiveConversation(ctx, id, archived) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        if (typeof archived !== 'boolean') return { kind: 'error', status: 400, body: { error: 'invalid_archived' } }
        const result = await caps.archiveConversation(trusted, id, archived)
        if (result.kind === 'busy') return { kind: 'error', status: 409, body: { error: 'conversation_busy' } }
        if (result.kind !== 'ok')
          return governanceFailure(result, 'conversation') as HttpResult<import('@eosway/lodestar-spec').ArchiveConversationResponse, 200>
        return mapDto(mapper.conversationArchived(result.value), 200, result.lease, 'conversation') as HttpResult<
          import('@eosway/lodestar-spec').ArchiveConversationResponse,
          200
        >
      } catch (error) {
        return governanceFailure(error, 'conversation') as HttpResult<import('@eosway/lodestar-spec').ArchiveConversationResponse, 200>
      }
    },

    async inspectConversationPatch(ctx, id) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const result = await caps.inspectConversationPatch(trusted, id)
        if (result.kind !== 'ok') return governanceFailure(result, 'conversation') as HttpResult<true, 200>
        return { kind: 'ok', status: 200, body: true, sendCheck: sendCheck(result.lease, 'conversation') }
      } catch (error) {
        return governanceFailure(error, 'conversation') as HttpResult<true, 200>
      }
    },

    async readEntries(ctx, id, query) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const auth = await caps.authorizeEntries(trusted, id)
        if (auth.kind !== 'ok') return governanceFailure(auth, 'conversation') as HttpResult<EntriesPageResponse, 200>
        const raw = (query ?? {}) as Record<string, unknown>
        const afterSeq = parseSharedNonNegative(raw.afterSeq, 'invalid_after_seq', 0)
        const limit = parseSharedNonNegative(raw.limit, 'invalid_limit', 50)
        if (limit < 1 || limit > 200) throw new WaitServiceError('invalid_limit', 400)
        const result = await caps.readEntries(trusted, auth.value, { afterSeq, limit })
        return applicationHttp(result, (value) => mapper.entries(value), 200, 'conversation') as HttpResult<EntriesPageResponse, 200>
      } catch (error) {
        return governanceFailure(error, 'conversation') as HttpResult<EntriesPageResponse, 200>
      }
    },

    async submitRun(ctx, body, idempotencyHeader) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const raw = body as unknown
        const rawObj = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
        const bodyConversationId =
          rawObj !== undefined && typeof rawObj.conversationId === 'string' && rawObj.conversationId.length > 0 ? rawObj.conversationId : undefined
        if (bodyConversationId !== undefined) {
          const inspect = await caps.inspectExistingRunTarget(trusted, bodyConversationId)
          if (inspect.kind !== 'ok') return governanceFailure(inspect, 'conversation') as HttpResult<CreateRunResponse, 202>
        }
        if (rawObj === undefined) throw new WaitServiceError('invalid_input', 400)
        const allowed = new Set(['input', 'routes', 'conversationId'])
        for (const key of Object.keys(rawObj)) if (!allowed.has(key)) throw new WaitServiceError('invalid_input', 400)
        if (typeof rawObj.input !== 'string' || rawObj.input.trim().length === 0 || rawObj.input.length > 2000) {
          throw new WaitServiceError('invalid_input', 400)
        }
        if (
          rawObj.conversationId !== undefined &&
          (typeof rawObj.conversationId !== 'string' || rawObj.conversationId.trim().length === 0 || rawObj.conversationId.length > MAX_CONVERSATION_ID)
        ) {
          throw new WaitServiceError('invalid_input', 400)
        }
        const routes = parseRouteHints(rawObj.routes, (code, status) => new WaitServiceError(code, status))
        const key = parseSharedIdempotencyHeader(idempotencyHeader)
        if (rawObj.conversationId !== undefined && key === undefined) throw new WaitServiceError('invalid_idempotency_key', 400)
        if (key !== undefined && !validIdempotencyKey(key)) throw new WaitServiceError('invalid_idempotency_key', 400)
        const nowEpoch = deps.now()
        const nowIso = validNowEpoch(nowEpoch)
        if (nowIso === undefined) throw new WaitServiceError('invalid_input', 400)
        const target: GovernedAdmissionTarget =
          rawObj.conversationId === undefined
            ? { kind: 'new-conversation', title: validateConversationTitle(formatDefaultConversationTitle(nowIso)) }
            : { kind: 'existing-conversation', conversationId: rawObj.conversationId as string }
        const requestDigest = requestBodyDigest(1, {
          kind: 'run.accept',
          input: rawObj.input,
          ...(routes === undefined ? {} : { routes }),
          target: target.kind === 'new-conversation' ? { kind: 'new-conversation' } : { kind: 'existing-conversation', conversationId: target.conversationId },
        })
        const command: RunAdmissionCommand = {
          commandId: key ?? deps.newCommandId(),
          target,
          text: rawObj.input,
          requestDigest,
          now: nowEpoch,
          ...(routes === undefined ? {} : { routes }),
        }
        const check = await caps.checkRunAdmission(trusted, command)
        if (check.kind !== 'ok') {
          if (target.kind === 'new-conversation') {
            if (check.kind === 'not-found') return { kind: 'error', status: 404, body: { error: 'not_found' } }
            return internalError() as HttpResult<CreateRunResponse, 202>
          }
          return governanceFailure(check, 'conversation') as HttpResult<CreateRunResponse, 202>
        }
        const commands = caps.lifecycleCommands
        if (commands === undefined) return internalError() as HttpResult<CreateRunResponse, 202>
        const result = await commands.submitRun(trusted, command)
        if (result.kind !== 'ok') {
          return commandFailure(
            result,
            'conversation',
            result.kind === 'not-found' && target.kind === 'new-conversation' ? 'collection' : 'conversation'
          ) as HttpResult<CreateRunResponse, 202>
        }
        const responseBody: CreateRunResponse = {
          runId: result.value.receipt.runId,
          conversationId: result.value.receipt.conversationId,
          ...(result.value.kind === 'replayed' ? { replayed: true as const } : {}),
        }
        return { kind: 'ok', status: 202, body: responseBody }
      } catch (error) {
        return governanceFailure(error, 'conversation') as HttpResult<CreateRunResponse, 202>
      }
    },

    async readRunDetail(ctx, id) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const result = await caps.readRunDetail(trusted, id)
        return applicationHttp(result, (value) => mapper.runDetail(value), 200, 'run') as HttpResult<RunView, 200>
      } catch (error) {
        return governanceFailure(error, 'run') as HttpResult<RunView, 200>
      }
    },

    async readRunSnapshot(ctx, id) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const result = await caps.readRunSnapshot(trusted, id)
        return applicationHttp(result, (value) => mapper.runSnapshot(value), 200, 'run') as HttpResult<RunSnapshot, 200>
      } catch (error) {
        return governanceFailure(error, 'run') as HttpResult<RunSnapshot, 200>
      }
    },

    async listRunWaits(ctx, id) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const result = await caps.listRunWaits(trusted, id)
        return applicationHttp(result, (value) => mapper.runWaits(value), 200, 'run') as HttpResult<WaitListResponse, 200>
      } catch (error) {
        return governanceFailure(error, 'run') as HttpResult<WaitListResponse, 200>
      }
    },

    async submitWaitInput(ctx, id, waitId, body, idempotencyHeader) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const inspect = await caps.inspectWaitInput(trusted, id, waitId)
        if (inspect.kind !== 'ok')
          return governanceFailure(inspect, inspect.kind === 'not-found' ? inspect.resource : 'run') as HttpResult<InputSubmissionView, 200 | 201>
        const key = parseSharedIdempotencyHeader(idempotencyHeader)
        const raw = body
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new WaitServiceError('invalid_wait_input', 400)
        const obj = raw as Record<string, unknown>
        const keys = Object.keys(obj)
        if (keys.length !== 2 || !keys.includes('inputVersion') || !keys.includes('values')) throw new WaitServiceError('invalid_wait_input', 400)
        if (typeof obj.inputVersion !== 'number' || !Number.isSafeInteger(obj.inputVersion) || obj.inputVersion < 1)
          throw new WaitServiceError('invalid_wait_input', 400)
        if (typeof obj.values !== 'object' || obj.values === null || Array.isArray(obj.values)) throw new WaitServiceError('invalid_wait_input', 400)
        if (key !== undefined && (key.length === 0 || key.length > 128)) throw new WaitServiceError('invalid_idempotency_key', 400)
        const values: Record<string, string | number | boolean> = Object.create(null) as Record<string, string | number | boolean>
        for (const [field, value] of Object.entries(obj.values as Record<string, unknown>)) {
          if (typeof value !== 'string' && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) {
            throw new WaitServiceError('invalid_wait_input', 400)
          }
          values[field] = value
        }
        const commands = caps.lifecycleCommands
        if (commands === undefined) return internalError() as HttpResult<InputSubmissionView, 200 | 201>
        const result = await commands.submitWaitInput(trusted, {
          runId: id,
          waitId,
          inputVersion: obj.inputVersion,
          values,
          submittedBy: trusted.scope.subjectId,
          commandId: key ?? deps.newCommandId(),
        })
        if (result.kind !== 'ok') {
          const failureCode: string = result.kind === 'conflict' ? result.code : ''
          if (failureCode === 'invalid_wait_input') return waitServiceErrorResult(new WaitServiceError('invalid_wait_input', 400))
          if (result.kind === 'conflict' && (failureCode === 'run_terminal' || failureCode === 'wait_state_conflict')) {
            const waitState = await caps.listRunWaits(trusted, id)
            if (waitState.kind !== 'ok') return governanceFailure(waitState, 'run') as HttpResult<InputSubmissionView, 200 | 201>
            const row = waitState.value.waits.find((candidate) => candidate.id === waitId)
            if (row === undefined) return { kind: 'error', status: 404, body: { error: 'wait_not_found' } } as HttpResult<InputSubmissionView, 200 | 201>
            const closedCode = closedWaitWireCode(row, 'input', obj.inputVersion, deps.now())
            if (closedCode !== undefined) {
              return commandFailure({ kind: 'conflict', code: closedCode }, 'wait', 'wait') as HttpResult<InputSubmissionView, 200 | 201>
            }
          }
          return commandFailure(result, 'wait', result.kind === 'not-found' ? result.resource : 'wait') as HttpResult<InputSubmissionView, 200 | 201>
        }
        return { kind: 'ok', status: result.created === false ? 200 : 201, body: result.value }
      } catch (error) {
        return governanceFailure(error, 'wait') as HttpResult<InputSubmissionView, 200 | 201>
      }
    },

    async decideWait(ctx, id, waitId, body) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const inspect = await caps.inspectWaitDecision(trusted, id, waitId)
        if (inspect.kind !== 'ok')
          return governanceFailure(inspect, inspect.kind === 'not-found' ? inspect.resource : 'run') as HttpResult<DecisionView, 200 | 201>
        if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new WaitServiceError('invalid_decision', 400)
        const decisionObj = body as Record<string, unknown>
        if (Object.keys(decisionObj).length !== 1) throw new WaitServiceError('invalid_decision', 400)
        const decision = decisionObj.decision
        if (decision !== 'approve' && decision !== 'reject') throw new WaitServiceError('invalid_decision', 400)
        const commands = caps.lifecycleCommands
        if (commands === undefined) return internalError() as HttpResult<DecisionView, 200 | 201>
        const waitState = await caps.listRunWaits(trusted, id)
        if (waitState.kind !== 'ok')
          return governanceFailure(waitState, waitState.kind === 'not-found' ? waitState.resource : 'run') as HttpResult<DecisionView, 200 | 201>
        const waitRow = waitState.value.waits.find((row) => row.id === waitId) as Readonly<Record<string, string | number | null>> | undefined
        if (waitRow === undefined) return { kind: 'error', status: 404, body: { error: 'wait_not_found' } }
        const inputVersion = typeof waitRow.input_version === 'number' ? waitRow.input_version : 1
        const waitStatus = typeof waitRow.status === 'string' ? waitRow.status : ''
        const waitKind = typeof waitRow.kind === 'string' ? waitRow.kind : ''
        if (waitKind === 'approval' && (waitStatus === 'approved' || waitStatus === 'rejected')) {
          const existingAction = waitStatus === 'approved' ? 'approve' : 'reject'
          if (existingAction !== decision) {
            return commandFailure({ kind: 'conflict', code: 'wait_already_decided' }, 'wait', 'wait') as HttpResult<DecisionView, 200 | 201>
          }
          const decisionId = typeof waitRow.decision_id === 'string' ? waitRow.decision_id : undefined
          const decidedAt = typeof waitRow.resolved_at === 'string' ? waitRow.resolved_at : undefined
          const operationId = typeof waitRow.operation_id === 'string' ? waitRow.operation_id : undefined
          const storedInputVersion = typeof waitRow.input_version === 'number' ? waitRow.input_version : undefined
          if (decisionId === undefined || decidedAt === undefined || operationId === undefined || storedInputVersion === undefined) {
            return commandFailure({ kind: 'conflict', code: 'wait_already_decided' }, 'wait', 'wait') as HttpResult<DecisionView, 200 | 201>
          }
          const actorId = typeof waitRow.actor_id === 'string' && waitRow.actor_id.length > 0 ? waitRow.actor_id : trusted.scope.subjectId
          const view: DecisionView = {
            id: decisionId,
            waitId,
            operationId,
            inputVersion: storedInputVersion,
            action: existingAction,
            actorId,
            decidedAt,
          }
          return { kind: 'ok', status: 200, body: view }
        }
        if (waitKind !== 'approval' || waitStatus !== 'open') {
          const closedCode = closedWaitWireCode(waitRow, 'approval', undefined, deps.now())
          if (closedCode !== undefined) {
            return commandFailure({ kind: 'conflict', code: closedCode }, 'wait', 'wait') as HttpResult<DecisionView, 200 | 201>
          }
        }
        const result = await commands.decideWait(trusted, {
          runId: id,
          waitId,
          inputVersion,
          decision,
          actorId: trusted.scope.subjectId,
          commandId: deps.newCommandId(),
        })
        if (result.kind !== 'ok') {
          return commandFailure(result, 'wait', result.kind === 'not-found' ? result.resource : 'wait') as HttpResult<DecisionView, 200 | 201>
        }
        return { kind: 'ok', status: result.created === false ? 200 : 201, body: result.value }
      } catch (error) {
        return governanceFailure(error, 'wait') as HttpResult<DecisionView, 200 | 201>
      }
    },

    async cancelRun(ctx, id, body) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const inspect = await caps.inspectRunCancel(trusted, id)
        if (inspect.kind !== 'ok') return governanceFailure(inspect, 'run') as HttpResult<import('@eosway/lodestar-spec').CancelRunResponse, 202>
        if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body as object).length > 0)) {
          throw new WaitServiceError('invalid_input', 400)
        }
        const commands = caps.lifecycleCommands
        if (commands === undefined) return internalError() as HttpResult<import('@eosway/lodestar-spec').CancelRunResponse, 202>
        const result = await commands.cancelRun(trusted, { runId: id, commandId: deps.newCommandId() })
        if (result.kind !== 'ok') {
          return commandFailure(result, 'run', result.kind === 'not-found' ? result.resource : 'run') as HttpResult<
            import('@eosway/lodestar-spec').CancelRunResponse,
            202
          >
        }
        return { kind: 'ok', status: 202, body: result.value }
      } catch (error) {
        return governanceFailure(error, 'run') as HttpResult<import('@eosway/lodestar-spec').CancelRunResponse, 202>
      }
    },

    async reauthorize(ctx, id, body, idempotencyHeader) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 404, body: { error: 'run_not_found' } }
      try {
        const inspect = await caps.authorizeRunReauthorize(trusted, id)
        if (inspect.kind !== 'ok') return governanceFailure(inspect, 'run') as HttpResult<ReauthorizeResponse, 202>
        const key = parseSharedIdempotencyHeader(idempotencyHeader)
        if (key === undefined || !validIdempotencyKey(key)) throw new WaitServiceError('invalid_idempotency_key', 400)
        if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new WaitServiceError('invalid_body', 400)
        const obj = body as Record<string, unknown>
        const keys = Object.keys(obj)
        const commands = caps.lifecycleCommands
        if (commands === undefined) return { kind: 'error', status: 404, body: { error: 'run_not_found' } }
        if (keys.length === 1 && keys[0] === 'kind' && obj.kind === 'resume-credentials') {
          if (typeof commands.resumeCredentials !== 'function') return { kind: 'error', status: 404, body: { error: 'run_not_found' } }
          const result = await commands.resumeCredentials(trusted, { runId: id, commandId: key })
          if (result.kind !== 'ok') {
            return commandFailure(result, 'run', result.kind === 'not-found' ? result.resource : 'run') as HttpResult<ReauthorizeResponse, 202>
          }
          const check = sendCheck(inspect.lease, 'run')
          return {
            kind: 'ok',
            status: 202,
            body: { runId: result.value.runId, accepted: true as const } as unknown as ReauthorizeResponse,
            sendCheck: check,
          }
        }
        if (keys.length !== 2 || !keys.includes('blockId') || !keys.includes('requestRevision')) {
          throw new WaitServiceError('invalid_body', 400)
        }
        if (typeof obj.blockId !== 'string' || !/^blk_[0-9a-f]{32}$/.test(obj.blockId)) throw new WaitServiceError('invalid_body', 400)
        if (typeof obj.requestRevision !== 'number' || !Number.isSafeInteger(obj.requestRevision) || obj.requestRevision < 1) {
          throw new WaitServiceError('invalid_body', 400)
        }
        const result = await commands.reauthorizeRun(trusted, {
          runId: id,
          blockId: obj.blockId,
          requestRevision: obj.requestRevision,
          commandId: key,
        })
        if (result.kind === 'authorization-revoked') return { kind: 'error', status: 403, body: { error: 'authorization_revoked' } }
        if (result.kind === 'authorization-unavailable') return { kind: 'error', status: 503, body: { error: 'authorization_unavailable' } }
        if (result.kind !== 'ok') {
          return commandFailure(result, 'run', result.kind === 'not-found' ? result.resource : 'run') as HttpResult<ReauthorizeResponse, 202>
        }
        const response = result.value
        const check = sendCheck(inspect.lease, 'run')
        return {
          kind: 'ok',
          status: 202,
          body: response,
          sendCheck: check,
        }
      } catch (error) {
        return governanceFailure(error, 'run') as HttpResult<ReauthorizeResponse, 202>
      }
    },

    async listCapabilities(ctx) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const result = await caps.authorizeCapabilities(trusted)
        if (result.kind !== 'ok') return governanceFailure(result, 'collection') as HttpResult<CapabilitiesCatalogView, 200>
        return mapDto(mapper.capabilities(), 200, result.lease, 'collection') as HttpResult<CapabilitiesCatalogView, 200>
      } catch (error) {
        return governanceFailure(error, 'collection') as HttpResult<CapabilitiesCatalogView, 200>
      }
    },

    async checkEventStream(ctx, id) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        const result = await caps.checkEventStream(trusted, id)
        if (result.kind !== 'ok') return governanceFailure(result, 'run') as HttpResult<StreamAccess, 200>
        return { kind: 'ok', status: 200, body: { mode: 'governed', access: result.value }, sendCheck: sendCheck(result.lease, 'run') }
      } catch (error) {
        return governanceFailure(error, 'run') as HttpResult<StreamAccess, 200>
      }
    },

    async readRunEvents(ctx, access, query, options) {
      const trusted = resource(ctx)
      if (trusted === undefined) return { kind: 'error', status: 401, body: { ['error']: 'missing_identity' } }
      try {
        if (access.mode !== 'governed') return internalError() as HttpResult<StreamWindow, 200>
        const raw = (query ?? {}) as Record<string, unknown>
        const afterSequence = parseSharedNonNegative(raw.after, 'invalid_after_seq', 0)
        const limit = parseSharedNonNegative(raw.limit, 'invalid_limit', 200)
        if (limit < 1 || limit > 200) throw new WaitServiceError('invalid_limit', 400)
        const throughSequence = raw.throughSequence === undefined ? undefined : parseSharedNonNegative(raw.throughSequence, 'invalid_after_seq', 0)
        const result = await caps.readRunEvents(trusted, access.access, {
          afterSequence,
          limit,
          ...(throughSequence === undefined ? {} : { throughSequence }),
          ...(options?.reuseLease === true ? { reuseLease: true } : {}),
        })
        if (result.kind !== 'ok') return governanceFailure(result, 'run') as HttpResult<StreamWindow, 200>
        const projection = mapper.runEvents(access.access.runId, result.value)
        return mapDto(projection, 200, result.lease, 'run') as HttpResult<StreamWindow, 200>
      } catch (error) {
        return governanceFailure(error, 'run') as HttpResult<StreamWindow, 200>
      }
    },

    async authorizeEventDelivery(ctx, access, frame) {
      const trusted = resource(ctx)
      if (trusted === undefined || access.mode !== 'governed') return { kind: 'stop' }
      try {
        const result = await caps.authorizeEventDelivery(trusted, access.access, frame)
        if (result.kind !== 'ok') return { kind: 'stop' }
        const lease = result.lease
        return { kind: 'allowed', validUntil: lease.validUntil, isCurrent: () => lease.isCurrent() }
      } catch {
        return { kind: 'stop' }
      }
    },
  }
  return endpoints
}
