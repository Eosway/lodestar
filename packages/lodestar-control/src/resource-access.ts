/**
 * P02-20 governed resource access application logic.
 *
 * Pure policy: fixed action/field matrix, current authority proofs, scoped
 * persistence facts and leases. No HTTP, SQLite, network or global clock.
 */
import type { CommittedContextInputs, ConversationId, EpochMillis, ProofRef, RunId, WaitId } from './facts.js'
import type {
  EntriesQuery,
  EventsQuery,
  GovernedAccessPersistence,
  GovernedConversationPersistence,
  GovernedInternalReadPersistence,
  GovernedRunReadPersistence,
  GovernedResourceFacts,
  GovernedResourceQuery,
  EntryWindow,
  RunDetailProjection,
  ScopedEventWindow,
  ScopedRunSnapshot,
  ScopedWaitList,
  ConversationDetailProjection,
  ConversationProjection,
  RenamedConversation,
  ArchivedConversation,
  RecoveryFact,
  ConversationListQuery,
} from './persistence.js'
import type { AuthorityDecision, AuthorityPort, AuthorizationPurpose, ClockPort } from './ports.js'
import type { TrustedScope } from './facts.js'

export interface TrustedResourceRequest {
  readonly scope: TrustedScope
  readonly authorizationRef: ProofRef
  isCurrent(): boolean
}

export interface AccessLease {
  readonly validUntil: EpochMillis
  isCurrent(): boolean
}

/** P02-30 shared lease check; callers keep their own context/field proof rules. */
export function leaseStillCurrent(lease: AccessLease, now: EpochMillis): boolean {
  return lease.isCurrent() && Number.isSafeInteger(lease.validUntil) && now < lease.validUntil
}

export type MissingResource = 'collection' | 'conversation' | 'run' | 'wait'
export type ApplicationFailure =
  { readonly kind: 'not-found'; readonly resource: MissingResource } | { readonly kind: 'cursor-out-of-range' } | { readonly kind: 'internal' }
export type ApplicationResult<T, Failure = never> = { readonly kind: 'ok'; readonly value: T; readonly lease: AccessLease } | ApplicationFailure | Failure

export type EntriesAccess = { readonly conversationId: ConversationId; readonly lease: AccessLease }
export type EventStreamAccess = { readonly runId: RunId; readonly lease: AccessLease }

export type PersistedEventType =
  | 'run.status'
  | 'run.finished'
  | 'message.completed'
  | 'operation.updated'
  | 'wait.opened'
  | 'wait.closed'
  | 'decision.recorded'
  | 'input.submitted'
  | 'entry.appended'
  | 'ui.navigate.issued'

export const PERSISTED_EVENT_TYPES: ReadonlySet<string> = new Set<PersistedEventType>([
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

export type EventDelivery =
  | { readonly kind: 'persisted'; readonly type: PersistedEventType }
  | { readonly kind: 'transient'; readonly type: 'message.delta' | 'tool.call.generated' }
  | { readonly kind: 'transient'; readonly type: 'ui.highlight.issued' | 'ui.toast.issued'; readonly operationId: string; readonly toolCallId: string }
  | { readonly kind: 'ready' }
  | { readonly kind: 'heartbeat' }

export type StreamDeliveryResult = { readonly kind: 'allowed'; readonly validUntil: number; isCurrent(): boolean } | { readonly kind: 'stop' }

export interface ResourceAccessApplication {
  listConversations(ctx: TrustedResourceRequest, query: ConversationListQuery): Promise<ApplicationResult<readonly ConversationProjection[]>>
  readConversationDetail(ctx: TrustedResourceRequest, id: ConversationId): Promise<ApplicationResult<ConversationDetailProjection>>
  inspectConversationPatch(ctx: TrustedResourceRequest, id: ConversationId): Promise<ApplicationResult<true>>
  renameConversation(ctx: TrustedResourceRequest, id: ConversationId, title: string): Promise<ApplicationResult<RenamedConversation>>
  archiveConversation(
    ctx: TrustedResourceRequest,
    id: ConversationId,
    archived: boolean
  ): Promise<ApplicationResult<ArchivedConversation, { readonly kind: 'busy' }>>
  authorizeEntries(ctx: TrustedResourceRequest, id: ConversationId): Promise<ApplicationResult<EntriesAccess>>
  readEntries(ctx: TrustedResourceRequest, access: EntriesAccess, query: EntriesQuery): Promise<ApplicationResult<EntryWindow>>
  readRunDetail(ctx: TrustedResourceRequest, id: RunId): Promise<ApplicationResult<RunDetailProjection>>
  readRunSnapshot(ctx: TrustedResourceRequest, id: RunId): Promise<ApplicationResult<ScopedRunSnapshot>>
  listRunWaits(ctx: TrustedResourceRequest, id: RunId): Promise<ApplicationResult<ScopedWaitList>>
  inspectWaitInput(ctx: TrustedResourceRequest, id: RunId, waitId: WaitId): Promise<ApplicationResult<true>>
  inspectWaitDecision(ctx: TrustedResourceRequest, id: RunId, waitId: WaitId): Promise<ApplicationResult<true>>
  inspectRunCancel(ctx: TrustedResourceRequest, id: RunId): Promise<ApplicationResult<true>>
  authorizeRunReauthorize(ctx: TrustedResourceRequest, id: RunId): Promise<ApplicationResult<true>>
  authorizeCapabilities(ctx: TrustedResourceRequest): Promise<ApplicationResult<true>>
  checkEventStream(ctx: TrustedResourceRequest, id: RunId): Promise<ApplicationResult<EventStreamAccess>>
  readRunEvents(ctx: TrustedResourceRequest, access: EventStreamAccess, query: EventsQuery): Promise<ApplicationResult<ScopedEventWindow>>
  authorizeEventDelivery(ctx: TrustedResourceRequest, access: EventStreamAccess, frame: EventDelivery): Promise<ApplicationResult<true>>
  readCommittedContextInputs(ctx: TrustedResourceRequest, id: RunId): Promise<ApplicationResult<CommittedContextInputs>>
  inspectRecovery(ctx: TrustedResourceRequest, id: RunId): Promise<ApplicationResult<RecoveryFact>>
}

export interface ResourceAccessDependencies {
  readonly authority: AuthorityPort
  readonly clock: ClockPort
  readonly access: Pick<GovernedAccessPersistence, 'readResourceAccess'>
  readonly conversations: GovernedConversationPersistence
  readonly runs: GovernedRunReadPersistence
  readonly internal: GovernedInternalReadPersistence
}

export const CS_FIELDS = [
  'conversation.id',
  'conversation.title',
  'conversation.createdAt',
  'conversation.updatedAt',
  'conversation.pendingApprovalCount',
  'conversation.pendingInputCount',
  'conversation.pendingWaitCount',
  'conversation.archivedAt',
] as const
export const R_FIELDS = [
  'run.id',
  'run.conversationId',
  'run.actorId',
  'run.status',
  'run.createdAt',
  'run.updatedAt',
  'run.startedAt',
  'run.endedAt',
  'run.waitingCount',
  'run.lastEventSeq',
  'run.answer',
  'run.failure',
  'run.cancelRequestedAt',
  'run.authorization',
] as const
export const W_FIELDS = [
  'wait.id',
  'wait.runId',
  'wait.operationId',
  'wait.toolName',
  'wait.kind',
  'wait.status',
  'wait.inputVersion',
  'wait.createdAt',
  'wait.expiresAt',
  'wait.resolvedAt',
  'wait.form',
  'wait.toolKind',
  'wait.riskLevel',
  'wait.summary',
  'wait.argsRedacted',
  'wait.decisionRule',
  'wait.decisionId',
  'wait.card',
] as const
export const O_FIELDS = [
  'operation.id',
  'operation.runId',
  'operation.toolName',
  'operation.toolKind',
  'operation.toolCallId',
  'operation.riskLevel',
  'operation.status',
  'operation.inputVersion',
  'operation.argsSummary',
  'operation.argsDigest',
  'operation.createdAt',
  'operation.updatedAt',
  'operation.waitId',
  'operation.decisionId',
  'operation.decisionActorId',
  'operation.outcome',
] as const
export const D_FIELDS = [
  'decision.id',
  'decision.waitId',
  'decision.operationId',
  'decision.inputVersion',
  'decision.action',
  'decision.actorId',
  'decision.actorName',
  'decision.decidedAt',
] as const
export const I_FIELDS = [
  'submission.id',
  'submission.waitId',
  'submission.operationId',
  'submission.inputVersion',
  'submission.operationStatus',
  'submission.missing',
  'submission.submittedAt',
  'submission.submittedBy',
] as const
export const E_FIELDS = [
  'entry.id',
  'entry.conversationId',
  'entry.runId',
  'entry.seq',
  'entry.createdAt',
  'entry.kind',
  'entry.text',
  'entry.toolCalls',
  'entry.operationId',
  'entry.status',
  'entry.truncated',
  'entry.isError',
  'entry.code',
  'entry.chart',
  'entry.userSuppliedInputs',
  'entry.revision',
  'entry.changedSections',
  'entry.toolsAdded',
  'entry.toolsRemoved',
  'entry.summaryId',
  'entry.fromSeq',
  'entry.toSeq',
  'entry.coversCount',
  'entry.strategy',
  'entry.generatedAt',
  'entry.model',
] as const
export const G_FIELDS = [
  'event.id',
  'event.v',
  'event.seq',
  'event.runId',
  'event.type',
  'event.at',
  'event.payload',
  'transient.v',
  'transient.runId',
  'transient.type',
  'ready.v',
  'ready.type',
  'ready.runId',
  'ready.throughSeq',
  'ready.terminal',
  'heartbeat.comment',
] as const

const P_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'run.status': [
    'payload.run.status.status',
    'payload.run.status.waitingCount',
    'payload.run.status.cancelRequestedAt',
    'payload.run.status.authorization.state',
    'payload.run.status.authorization.blockId',
    'payload.run.status.authorization.requestRevision',
    'payload.run.status.authorization.deadline',
  ],
  'run.finished': ['payload.run.finished.status', 'payload.run.finished.answer', 'payload.run.finished.failure', 'payload.run.finished.cancelRequestedAt'],
  'message.completed': [
    'payload.message.completed.entryId',
    'payload.message.completed.messageId',
    'payload.message.completed.text',
    'payload.message.completed.toolCalls',
  ],
  'operation.updated': ['payload.operation.updated.operation', ...O_FIELDS],
  'wait.opened': ['payload.wait.opened.wait', ...W_FIELDS],
  'wait.closed': ['payload.wait.closed.wait', ...W_FIELDS],
  'decision.recorded': ['payload.decision.recorded.decision', ...D_FIELDS],
  'input.submitted': ['payload.input.submitted.submission', ...I_FIELDS],
  'entry.appended': ['payload.entry.appended.entryId', 'payload.entry.appended.seq', 'payload.entry.appended.kind'],
  'ui.navigate.issued': [
    'payload.ui.navigate.issued.operationId',
    'payload.ui.navigate.issued.toolCallId',
    'payload.ui.navigate.issued.route',
    'payload.ui.navigate.issued.query',
  ],
}

const T_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'message.delta': ['transient.message.delta.attemptId', 'transient.message.delta.messageId', 'transient.message.delta.text'],
  'tool.call.generated': [
    'transient.tool.call.generated.attemptId',
    'transient.tool.call.generated.messageId',
    'transient.tool.call.generated.toolCallId',
    'transient.tool.call.generated.index',
    'transient.tool.call.generated.toolName',
    'transient.tool.call.generated.title',
  ],
  'ui.highlight.issued': [
    'transient.ui.highlight.issued.attemptId',
    'transient.ui.highlight.issued.operationId',
    'transient.ui.highlight.issued.toolCallId',
    'transient.ui.highlight.issued.target',
  ],
  'ui.toast.issued': [
    'transient.ui.toast.issued.attemptId',
    'transient.ui.toast.issued.operationId',
    'transient.ui.toast.issued.toolCallId',
    'transient.ui.toast.issued.text',
  ],
}

export const COMPLETE_STREAM_FIELDS: readonly string[] = [...G_FIELDS, ...Object.values(P_FIELDS).flat(), ...Object.values(T_FIELDS).flat()]

/** RFC 3986 percent-encoding of a single path segment (UTF-8, uppercase hex). */
export function encodeTargetSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

const T = {
  conversations: '/conversations',
  newConversation: '/conversations/new',
  capabilities: '/capabilities',
  conversation: (id: ConversationId): string => `/conversations/${encodeTargetSegment(id)}`,
  entries: (id: ConversationId): string => `/conversations/${encodeTargetSegment(id)}/entries`,
  conversationRuns: (id: ConversationId): string => `/conversations/${encodeTargetSegment(id)}/runs`,
  newConversationRuns: '/conversations/new/runs',
  run: (id: RunId): string => `/runs/${encodeTargetSegment(id)}`,
  runSnapshot: (id: RunId): string => `/runs/${encodeTargetSegment(id)}/snapshot`,
  runWaits: (id: RunId): string => `/runs/${encodeTargetSegment(id)}/waits`,
  waitInput: (id: RunId, waitId: WaitId): string => `/runs/${encodeTargetSegment(id)}/waits/${encodeTargetSegment(waitId)}/input`,
  waitDecision: (id: RunId, waitId: WaitId): string => `/runs/${encodeTargetSegment(id)}/waits/${encodeTargetSegment(waitId)}/decision`,
  runCancel: (id: RunId): string => `/runs/${encodeTargetSegment(id)}/cancel`,
  runReauthorize: (id: RunId): string => `/runs/${encodeTargetSegment(id)}/reauthorize`,
  runAuthorizationExecute: (id: RunId, roundId: string): string => `/runs/${encodeTargetSegment(id)}/authorization/${encodeTargetSegment(roundId)}/execute`,
  runEvents: (id: RunId): string => `/runs/${encodeTargetSegment(id)}/events`,
  runContext: (id: RunId): string => `/runs/${encodeTargetSegment(id)}/context`,
  runRecovery: (id: RunId): string => `/runs/${encodeTargetSegment(id)}/recovery`,
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function sameScope(left: TrustedScope, right: TrustedScope): boolean {
  return left.subjectId === right.subjectId && left.domainId === right.domainId
}

function validScope(scope: TrustedScope): boolean {
  return nonEmpty(scope.subjectId) && nonEmpty(scope.domainId)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScope(value: unknown): value is TrustedScope {
  return isPlainObject(value) && nonEmpty(value.subjectId) && nonEmpty(value.domainId)
}

function requiredFieldsPresent(required: readonly string[], granted: unknown): boolean {
  if (!Array.isArray(granted)) return false
  if (!granted.every((entry) => typeof entry === 'string' && entry.length > 0)) return false
  const set = new Set(granted)
  return required.every((field) => set.has(field))
}

function failureFor(resource: MissingResource): ApplicationFailure {
  return { kind: 'not-found', resource }
}

function readIsCurrentFlag(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  let method: unknown
  try {
    method = (value as { readonly isCurrent?: unknown }).isCurrent
  } catch {
    return false
  }
  if (typeof method !== 'function') return false
  try {
    return Boolean((method as () => unknown).call(value))
  } catch {
    return false
  }
}

export function createResourceAccess(deps: ResourceAccessDependencies): ResourceAccessApplication {
  const now = (): EpochMillis => deps.clock.now()
  interface LeaseMeta {
    readonly validUntil: number
    readonly ctx: TrustedResourceRequest
    readonly action: string
    readonly target: string
    readonly components?: readonly AccessLease[]
  }
  const leaseMeta = new WeakMap<object, LeaseMeta>()
  interface EntriesMeta {
    readonly ctx: TrustedResourceRequest
    readonly conversationId: ConversationId
    readonly lease: AccessLease
  }
  interface StreamMeta {
    readonly ctx: TrustedResourceRequest
    readonly runId: RunId
    readonly lease: AccessLease
  }
  const entriesMeta = new WeakMap<object, EntriesMeta>()
  const streamMeta = new WeakMap<object, StreamMeta>()

  function makeLease(ctx: TrustedResourceRequest, action: string, target: string, validUntil: number, components?: readonly AccessLease[]): AccessLease {
    const lease: AccessLease = Object.freeze({
      validUntil,
      isCurrent: () => {
        if (!readIsCurrentFlag(ctx) || now() >= validUntil) return false
        if (components === undefined) return true
        return components.every((component) => rawLeaseUsable(component, ctx))
      },
    })
    leaseMeta.set(lease, { validUntil, ctx, action, target, ...(components === undefined ? {} : { components }) })
    return lease
  }

  function rawLeaseUsable(lease: AccessLease, ctx: TrustedResourceRequest): boolean {
    if (typeof lease !== 'object' || lease === null) return false
    const meta = leaseMeta.get(lease as object)
    if (meta === undefined || meta.ctx !== ctx) return false
    if (lease.validUntil !== meta.validUntil) return false
    if (!readIsCurrentFlag(lease) || now() >= meta.validUntil) return false
    if (meta.components !== undefined && !meta.components.every((component) => rawLeaseUsable(component, ctx))) return false
    return true
  }

  function usableLease(lease: AccessLease, ctx: TrustedResourceRequest, action?: string, target?: string): boolean {
    if (typeof lease !== 'object' || lease === null) return false
    const meta = leaseMeta.get(lease as object)
    if (meta === undefined || meta.ctx !== ctx) return false
    if (action !== undefined && meta.action !== action) return false
    if (target !== undefined && meta.target !== target) return false
    return rawLeaseUsable(lease, ctx)
  }

  function combineLeases(ctx: TrustedResourceRequest, leases: readonly AccessLease[]): AccessLease | null {
    if (!leases.every((lease) => rawLeaseUsable(lease, ctx))) return null
    const validUntil = Math.min(...leases.map((lease) => lease.validUntil))
    if (!(now() < validUntil)) return null
    return makeLease(ctx, 'combined', 'combined', validUntil, leases)
  }

  function isValidDecision(decision: unknown, ctx: TrustedResourceRequest, fields: readonly string[]): decision is AuthorityDecision {
    if (!isPlainObject(decision) || decision.outcome !== 'granted') return false
    if (!isScope(decision.scope) || !sameScope(decision.scope, ctx.scope)) return false
    if (typeof decision.validUntil !== 'number' || !Number.isFinite(decision.validUntil)) return false
    if (decision.validUntil <= now()) return false
    if (!nonEmpty(decision.proofRef)) return false
    return requiredFieldsPresent(fields, decision.fieldScope)
  }

  interface AuthorizeAttempt {
    readonly lease: AccessLease | null
    readonly currentnessFailed: boolean
  }

  function authorizeAttempt(
    ctx: TrustedResourceRequest,
    purpose: AuthorizationPurpose,
    action: string,
    target: string,
    fields: readonly string[]
  ): Promise<AuthorizeAttempt> {
    return (async () => {
      if (typeof ctx !== 'object' || ctx === null) return { lease: null, currentnessFailed: false }
      const scope = (ctx as { readonly scope?: unknown }).scope
      const authorizationRef = (ctx as { readonly authorizationRef?: unknown }).authorizationRef
      if (!isScope(scope) || !validScope(scope as TrustedScope) || !nonEmpty(authorizationRef)) {
        return { lease: null, currentnessFailed: false }
      }
      if (!readIsCurrentFlag(ctx)) return { lease: null, currentnessFailed: true }
      const requestedAt = now()
      let decision: AuthorityDecision
      try {
        decision = await deps.authority.authorize({
          scope: scope as TrustedScope,
          purpose,
          action,
          target,
          fieldScope: [...fields],
          authorizationRef: authorizationRef as string,
          now: requestedAt,
        })
      } catch {
        return { lease: null, currentnessFailed: false }
      }
      try {
        if (!isValidDecision(decision, ctx, fields)) return { lease: null, currentnessFailed: false }
      } catch {
        return { lease: null, currentnessFailed: false }
      }
      if (!readIsCurrentFlag(ctx)) return { lease: null, currentnessFailed: true }
      const validUntil = (decision as unknown as { validUntil: number }).validUntil
      return { lease: makeLease(ctx, action, target, validUntil), currentnessFailed: false }
    })()
  }

  function authorize(
    ctx: TrustedResourceRequest,
    purpose: AuthorizationPurpose,
    action: string,
    target: string,
    fields: readonly string[]
  ): Promise<AccessLease | null> {
    return authorizeAttempt(ctx, purpose, action, target, fields).then((attempt) => attempt.lease)
  }

  function validConversationFact(value: unknown, scope: TrustedScope, expectedId?: string): boolean {
    if (!isPlainObject(value) || !nonEmpty(value.id) || (expectedId !== undefined && value.id !== expectedId)) return false
    if (!isPlainObject(value.binding) || value.binding.state !== 'bound' || !isScope(value.binding.scope)) return false
    if (!sameScope(value.binding.scope, scope)) return false
    return typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) && Number.isInteger(value.sequence) && Number(value.sequence) >= 0
  }

  function validRunFact(value: unknown, scope: TrustedScope, expectedId?: string, expectedConversationId?: string): boolean {
    if (!isPlainObject(value) || !nonEmpty(value.id) || (expectedId !== undefined && value.id !== expectedId)) return false
    if (!nonEmpty(value.conversationId) || (expectedConversationId !== undefined && value.conversationId !== expectedConversationId)) return false
    if (!isScope(value.scope) || !sameScope(value.scope, scope)) return false
    if (!['accepted', 'running', 'waiting', 'finished', 'cancelled'].includes(String(value.state))) return false
    if (!Number.isInteger(value.admissionSequence) || Number(value.admissionSequence) < 1) return false
    if (!Number.isInteger(value.checkpointRevision) || Number(value.checkpointRevision) < 0) return false
    return typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
  }

  async function readFacts(
    ctx: TrustedResourceRequest,
    target: GovernedResourceQuery['target'],
    resource: MissingResource
  ): Promise<{ ok: true; facts: GovernedResourceFacts } | { ok: false; failure: ApplicationFailure }> {
    let result
    try {
      result = await deps.access.readResourceAccess({ scope: ctx.scope, target })
    } catch {
      return { ok: false, failure: { kind: 'internal' } }
    }
    if (!result.ok) {
      if (result.failure.kind === 'not-found' || result.failure.kind === 'scope-mismatch' || result.failure.kind === 'not-authorized') {
        if (target.kind === 'wait') return { ok: false, failure: failureFor('wait') }
        return { ok: false, failure: failureFor(resource) }
      }
      return { ok: false, failure: { kind: 'internal' } }
    }
    const facts = result.value
    if (!isPlainObject(facts) || !isScope(facts.scope)) {
      return { ok: false, failure: failureFor(resource) }
    }
    if (!sameScope(facts.scope, ctx.scope) || facts.admitted !== true || facts.kind !== target.kind) {
      return { ok: false, failure: failureFor(resource) }
    }
    if (target.kind === 'conversation') {
      if (!validConversationFact(facts.conversation, ctx.scope, target.conversationId)) {
        return { ok: false, failure: failureFor(resource) }
      }
    } else {
      if (facts.admittedRun !== true) return { ok: false, failure: failureFor(resource) }
      if (!validConversationFact(facts.conversation, ctx.scope)) return { ok: false, failure: failureFor(resource) }
      if (!validRunFact(facts.run, ctx.scope, target.runId, facts.conversation.id)) {
        return { ok: false, failure: failureFor(resource) }
      }
      if (target.kind === 'wait') {
        if (facts.waitId !== target.waitId || !nonEmpty(facts.operationId)) {
          return { ok: false, failure: failureFor(resource) }
        }
      }
    }
    return { ok: true, facts }
  }

  async function waitFailure(ctx: TrustedResourceRequest, runId: RunId, runLease: AccessLease | null): Promise<ApplicationFailure> {
    if (runLease === null || !usableLease(runLease, ctx, 'run.wait-target.inspect', T.run(runId))) return failureFor('run')
    const runFacts = await readFacts(ctx, { kind: 'run', runId }, 'run')
    if (!runFacts.ok) return runFacts.failure
    if (!usableLease(runLease, ctx, 'run.wait-target.inspect', T.run(runId))) return failureFor('run')
    return failureFor('wait')
  }

  async function authorizeRead(
    ctx: TrustedResourceRequest,
    purpose: AuthorizationPurpose,
    action: string,
    target: string,
    fields: readonly string[],
    resource: MissingResource
  ): Promise<{ ok: true; lease: AccessLease } | { ok: false; failure: ApplicationFailure }> {
    const lease = await authorize(ctx, purpose, action, target, fields)
    if (lease === null) return { ok: false, failure: failureFor(resource) }
    return { ok: true, lease }
  }

  function mapPersistenceError(failure: { readonly kind: string; readonly message?: string }, resource: MissingResource): ApplicationFailure {
    if (failure.kind === 'not-found' || failure.kind === 'scope-mismatch' || failure.kind === 'not-authorized') {
      return failureFor(resource)
    }
    if (failure.kind === 'conflict' && failure.message === 'event cursor out of range') return { kind: 'cursor-out-of-range' }
    return { kind: 'internal' }
  }

  const app: ResourceAccessApplication = {
    async listConversations(ctx, query) {
      if (typeof query !== 'object' || query === null) return { kind: 'internal' }
      const auth = await authorizeRead(ctx, 'read', 'conversation.list', T.conversations, ['list.items', ...CS_FIELDS], 'collection')
      if (!auth.ok) return auth.failure
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200) return { kind: 'internal' }
      let result
      try {
        result = await deps.conversations.listConversations({ scope: ctx.scope, includeArchived: query.includeArchived, limit: query.limit })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'collection')
      if (!usableLease(auth.lease, ctx, 'conversation.list', T.conversations)) return failureFor('collection')
      return { kind: 'ok', value: result.value, lease: auth.lease }
    },

    async readConversationDetail(ctx, id) {
      const lease = await authorize(ctx, 'read', 'conversation.detail', T.conversation(id), ['detail.conversation', 'conversation.activeRunId', ...CS_FIELDS])
      if (lease === null) return failureFor('conversation')
      if (!usableLease(lease, ctx, 'conversation.detail', T.conversation(id))) return failureFor('conversation')
      let result
      try {
        result = await deps.conversations.readConversationDetail({ scope: ctx.scope, conversationId: id })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'conversation')
      if (!usableLease(lease, ctx, 'conversation.detail', T.conversation(id))) return failureFor('conversation')
      return { kind: 'ok', value: result.value, lease }
    },

    async inspectConversationPatch(ctx, id) {
      const lease = await authorize(ctx, 'read', 'conversation.patch.inspect', T.conversation(id), ['conversation.id'])
      if (lease === null) return failureFor('conversation')
      const facts = await readFacts(ctx, { kind: 'conversation', conversationId: id }, 'conversation')
      if (!facts.ok) return facts.failure
      if (!usableLease(lease, ctx, 'conversation.patch.inspect', T.conversation(id))) return failureFor('conversation')
      return { kind: 'ok', value: true, lease }
    },

    async renameConversation(ctx, id, title) {
      if (typeof title !== 'string' || title.length === 0) return { kind: 'internal' }
      const lease = await authorize(ctx, 'read', 'conversation.rename', T.conversation(id), ['command.title', 'reply.conversationId', 'reply.title'])
      if (lease === null) return failureFor('conversation')
      if (!usableLease(lease, ctx, 'conversation.rename', T.conversation(id))) return failureFor('conversation')
      let result
      try {
        result = await deps.conversations.renameConversation({ scope: ctx.scope, conversationId: id, title })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'conversation')
      if (!usableLease(lease, ctx, 'conversation.rename', T.conversation(id))) return failureFor('conversation')
      return { kind: 'ok', value: result.value, lease }
    },

    async archiveConversation(ctx, id, archived) {
      if (typeof archived !== 'boolean') return { kind: 'internal' }
      const lease = await authorize(ctx, 'read', 'conversation.archive', T.conversation(id), ['command.archived', 'reply.conversationId', 'reply.archivedAt'])
      if (lease === null) return failureFor('conversation')
      if (!usableLease(lease, ctx, 'conversation.archive', T.conversation(id))) return failureFor('conversation')
      let result
      try {
        result = await deps.conversations.archiveConversation({ scope: ctx.scope, conversationId: id, archived, now: now() })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'conversation')
      if (!usableLease(lease, ctx, 'conversation.archive', T.conversation(id))) return failureFor('conversation')
      if (result.value.kind === 'busy') return { kind: 'busy' }
      return { kind: 'ok', value: result.value.value, lease }
    },

    async authorizeEntries(ctx, id) {
      const lease = await authorize(ctx, 'read', 'conversation.entries', T.entries(id), ['page.entries', 'page.nextAfterSeq', ...E_FIELDS])
      if (lease === null) return failureFor('conversation')
      const facts = await readFacts(ctx, { kind: 'conversation', conversationId: id }, 'conversation')
      if (!facts.ok) return facts.failure
      if (!usableLease(lease, ctx, 'conversation.entries', T.entries(id))) return failureFor('conversation')
      const access: EntriesAccess = Object.freeze({ conversationId: id, lease })
      entriesMeta.set(access, { ctx, conversationId: id, lease })
      return { kind: 'ok', value: access, lease }
    },

    async readEntries(ctx, access, query) {
      if (typeof access !== 'object' || access === null) return failureFor('conversation')
      if (typeof query !== 'object' || query === null) return { kind: 'internal' }
      const meta = entriesMeta.get(access as object)
      if (
        meta === undefined ||
        meta.ctx !== ctx ||
        !nonEmpty(access.conversationId) ||
        meta.conversationId !== access.conversationId ||
        meta.lease !== access.lease ||
        !usableLease(meta.lease, ctx, 'conversation.entries', T.entries(meta.conversationId))
      ) {
        return failureFor('conversation')
      }
      if (!Number.isInteger(query.afterSeq) || query.afterSeq < 0 || !Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200) {
        return { kind: 'internal' }
      }
      let result
      try {
        result = await deps.conversations.readEntries({
          scope: ctx.scope,
          conversationId: meta.conversationId,
          afterSeq: query.afterSeq,
          limit: query.limit,
          purpose: 'user-history',
        })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'conversation')
      if (!usableLease(meta.lease, ctx, 'conversation.entries', T.entries(meta.conversationId))) return failureFor('conversation')
      return { kind: 'ok', value: result.value, lease: meta.lease }
    },

    async readRunDetail(ctx, id) {
      const lease = await authorize(ctx, 'read', 'run.detail', T.run(id), R_FIELDS)
      if (lease === null) return failureFor('run')
      if (!usableLease(lease, ctx, 'run.detail', T.run(id))) return failureFor('run')
      let result
      try {
        result = await deps.runs.readRunDetail({ scope: ctx.scope, runId: id })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'run')
      if (!usableLease(lease, ctx, 'run.detail', T.run(id))) return failureFor('run')
      return { kind: 'ok', value: result.value, lease }
    },

    async readRunSnapshot(ctx, id) {
      const lease = await authorize(ctx, 'read', 'run.snapshot', T.runSnapshot(id), [
        'snapshot.run',
        'snapshot.waits',
        'snapshot.operations',
        'snapshot.lastEventSeq',
        ...R_FIELDS,
        ...W_FIELDS,
        ...O_FIELDS,
      ])
      if (lease === null) return failureFor('run')
      if (!usableLease(lease, ctx, 'run.snapshot', T.runSnapshot(id))) return failureFor('run')
      let result
      try {
        result = await deps.runs.readRunSnapshot({ scope: ctx.scope, runId: id })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'run')
      if (!usableLease(lease, ctx, 'run.snapshot', T.runSnapshot(id))) return failureFor('run')
      return { kind: 'ok', value: result.value, lease }
    },

    async listRunWaits(ctx, id) {
      const lease = await authorize(ctx, 'read', 'run.waits', T.runWaits(id), ['list.waits', 'list.lastEventSeq', ...W_FIELDS])
      if (lease === null) return failureFor('run')
      if (!usableLease(lease, ctx, 'run.waits', T.runWaits(id))) return failureFor('run')
      let result
      try {
        result = await deps.runs.listRunWaits({ scope: ctx.scope, runId: id })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'run')
      if (!usableLease(lease, ctx, 'run.waits', T.runWaits(id))) return failureFor('run')
      return { kind: 'ok', value: result.value, lease }
    },

    async inspectWaitInput(ctx, id, waitId) {
      const runAttempt = await authorizeAttempt(ctx, 'read', 'run.wait-target.inspect', T.run(id), ['run.id'])
      const runLease = runAttempt.lease
      if (runLease === null) return failureFor('run')
      const waitAttempt = await authorizeAttempt(ctx, 'read', 'wait.input', T.waitInput(id, waitId), ['command.values', ...I_FIELDS])
      const waitLease = waitAttempt.lease
      if (waitLease === null) {
        if (waitAttempt.currentnessFailed) return failureFor('run')
        return waitFailure(ctx, id, runLease)
      }
      const facts = await readFacts(ctx, { kind: 'wait', runId: id, waitId }, 'wait')
      if (!facts.ok) {
        if (facts.failure.kind === 'internal') return facts.failure
        return waitFailure(ctx, id, runLease)
      }
      if (!usableLease(runLease, ctx, 'run.wait-target.inspect', T.run(id))) return failureFor('run')
      if (!usableLease(waitLease, ctx, 'wait.input', T.waitInput(id, waitId))) return waitFailure(ctx, id, runLease)
      const combined = combineLeases(ctx, [runLease, waitLease])
      if (combined === null) return waitFailure(ctx, id, runLease)
      return { kind: 'ok', value: true, lease: combined }
    },

    async inspectWaitDecision(ctx, id, waitId) {
      const runAttempt = await authorizeAttempt(ctx, 'read', 'run.wait-target.inspect', T.run(id), ['run.id'])
      const runLease = runAttempt.lease
      if (runLease === null) return failureFor('run')
      const waitAttempt = await authorizeAttempt(ctx, 'read', 'wait.decision', T.waitDecision(id, waitId), ['command.decision', ...D_FIELDS])
      const waitLease = waitAttempt.lease
      if (waitLease === null) {
        if (waitAttempt.currentnessFailed) return failureFor('run')
        return waitFailure(ctx, id, runLease)
      }
      const facts = await readFacts(ctx, { kind: 'wait', runId: id, waitId }, 'wait')
      if (!facts.ok) {
        if (facts.failure.kind === 'internal') return facts.failure
        return waitFailure(ctx, id, runLease)
      }
      if (!usableLease(runLease, ctx, 'run.wait-target.inspect', T.run(id))) return failureFor('run')
      if (!usableLease(waitLease, ctx, 'wait.decision', T.waitDecision(id, waitId))) return waitFailure(ctx, id, runLease)
      const combined = combineLeases(ctx, [runLease, waitLease])
      if (combined === null) return waitFailure(ctx, id, runLease)
      return { kind: 'ok', value: true, lease: combined }
    },

    async inspectRunCancel(ctx, id) {
      const lease = await authorize(ctx, 'read', 'run.cancel', T.runCancel(id), ['reply.runId', 'reply.accepted', 'reply.cancelRequestedAt'])
      if (lease === null) return failureFor('run')
      const facts = await readFacts(ctx, { kind: 'run', runId: id }, 'run')
      if (!facts.ok) return facts.failure
      if (!usableLease(lease, ctx, 'run.cancel', T.runCancel(id))) return failureFor('run')
      return { kind: 'ok', value: true, lease }
    },

    async authorizeRunReauthorize(ctx, id) {
      const lease = await authorize(ctx, 'read', 'run.reauthorize', T.runReauthorize(id), [
        'command.blockId',
        'command.requestRevision',
        'command.kind',
        'reply.runId',
        'reply.blockId',
        'reply.requestRevision',
        'reply.acceptedRevision',
        'reply.deadline',
        'reply.accepted',
      ])
      if (lease === null) return failureFor('run')
      const facts = await readFacts(ctx, { kind: 'run', runId: id }, 'run')
      if (!facts.ok) return facts.failure
      if (!usableLease(lease, ctx, 'run.reauthorize', T.runReauthorize(id))) return failureFor('run')
      return { kind: 'ok', value: true, lease }
    },

    async authorizeCapabilities(ctx) {
      const lease = await authorize(ctx, 'read', 'capability.list', T.capabilities, [
        'catalog.tools',
        'tool.name',
        'tool.title',
        'tool.kind',
        'tool.ui',
        'tool.inputSchema',
      ])
      if (lease === null) return failureFor('collection')
      if (!usableLease(lease, ctx, 'capability.list', T.capabilities)) return failureFor('collection')
      return { kind: 'ok', value: true, lease }
    },

    async checkEventStream(ctx, id) {
      const lease = await authorize(ctx, 'subscribe', 'run.events', T.runEvents(id), COMPLETE_STREAM_FIELDS)
      if (lease === null) return failureFor('run')
      const facts = await readFacts(ctx, { kind: 'run', runId: id }, 'run')
      if (!facts.ok) return facts.failure
      if (!usableLease(lease, ctx, 'run.events', T.runEvents(id))) return failureFor('run')
      const access: EventStreamAccess = Object.freeze({ runId: id, lease })
      streamMeta.set(access, { ctx, runId: id, lease })
      return { kind: 'ok', value: access, lease }
    },

    async readRunEvents(ctx, access, query) {
      if (typeof access !== 'object' || access === null) return failureFor('run')
      if (typeof query !== 'object' || query === null) return { kind: 'internal' }
      const bound = streamMeta.get(access as object)
      if (bound === undefined || bound.ctx !== ctx || !nonEmpty(access.runId) || bound.runId !== access.runId || bound.lease !== access.lease) {
        return failureFor('run')
      }
      if (
        !Number.isInteger(query.afterSequence) ||
        query.afterSequence < 0 ||
        !Number.isInteger(query.limit) ||
        query.limit < 1 ||
        query.limit > 200 ||
        (query.throughSequence !== undefined && (!Number.isInteger(query.throughSequence) || query.throughSequence < 0))
      ) {
        return { kind: 'internal' }
      }
      const reuseLease = (query as { readonly reuseLease?: unknown }).reuseLease === true
      const lease = reuseLease ? bound.lease : await authorize(ctx, 'subscribe', 'run.events', T.runEvents(bound.runId), COMPLETE_STREAM_FIELDS)
      if (lease === null) return failureFor('run')
      if (!usableLease(lease, ctx, 'run.events', T.runEvents(bound.runId))) return failureFor('run')
      let result
      try {
        result = await deps.runs.readRunEvents({
          scope: ctx.scope,
          runId: bound.runId,
          afterSequence: query.afterSequence,
          limit: query.limit,
          ...(query.throughSequence !== undefined ? { throughSequence: query.throughSequence } : {}),
        })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'run')
      if (!usableLease(lease, ctx, 'run.events', T.runEvents(bound.runId))) return failureFor('run')
      if (query.afterSequence > result.value.lastEventSeq) return { kind: 'cursor-out-of-range' }
      return { kind: 'ok', value: result.value, lease }
    },

    async authorizeEventDelivery(ctx, access, frame) {
      if (typeof access !== 'object' || access === null) return failureFor('run')
      const bound = streamMeta.get(access as object)
      if (bound === undefined || bound.ctx !== ctx || !nonEmpty(access.runId) || bound.runId !== access.runId || bound.lease !== access.lease) {
        return failureFor('run')
      }
      if (!isPlainObject(frame) || typeof frame.kind !== 'string') return { kind: 'internal' }
      let fields: readonly string[]
      if (frame.kind === 'ready') {
        if (Object.keys(frame).some((key) => key !== 'kind')) return { kind: 'internal' }
        fields = ['ready.v', 'ready.type', 'ready.runId', 'ready.throughSeq', 'ready.terminal']
      } else if (frame.kind === 'heartbeat') {
        if (Object.keys(frame).some((key) => key !== 'kind')) return { kind: 'internal' }
        fields = ['heartbeat.comment']
      } else if (frame.kind === 'persisted') {
        if (Object.keys(frame).some((key) => key !== 'kind' && key !== 'type')) return { kind: 'internal' }
        if (typeof frame.type !== 'string' || !PERSISTED_EVENT_TYPES.has(frame.type)) return { kind: 'internal' }
        const specific = P_FIELDS[frame.type]
        if (specific === undefined) return { kind: 'internal' }
        fields = ['event.id', 'event.v', 'event.seq', 'event.runId', 'event.type', 'event.at', 'event.payload', ...specific]
      } else {
        if (frame.kind !== 'transient') return { kind: 'internal' }
        if (typeof frame.type !== 'string') return { kind: 'internal' }
        if (!Object.prototype.hasOwnProperty.call(T_FIELDS, frame.type)) return { kind: 'internal' }
        const isUi = frame.type === 'ui.highlight.issued' || frame.type === 'ui.toast.issued'
        if (isUi) {
          if (
            Object.keys(frame).some((key) => key !== 'kind' && key !== 'type' && key !== 'operationId' && key !== 'toolCallId') ||
            !nonEmpty(frame.operationId) ||
            !nonEmpty(frame.toolCallId)
          ) {
            return { kind: 'internal' }
          }
        } else if (Object.keys(frame).some((key) => key !== 'kind' && key !== 'type')) {
          return { kind: 'internal' }
        }
        const specific = T_FIELDS[frame.type]
        if (specific === undefined) return { kind: 'internal' }
        fields = ['transient.v', 'transient.runId', 'transient.type', ...specific]
      }
      const lease = await authorize(ctx, 'subscribe', 'run.events', T.runEvents(bound.runId), fields)
      if (lease === null) return failureFor('run')
      if (!usableLease(lease, ctx, 'run.events', T.runEvents(bound.runId))) return failureFor('run')
      if (frame.kind === 'transient' && (frame.type === 'ui.highlight.issued' || frame.type === 'ui.toast.issued')) {
        let check
        try {
          check = await deps.runs.checkTransientOperation({
            scope: ctx.scope,
            runId: bound.runId,
            operationId: frame.operationId,
            toolCallId: frame.toolCallId,
          })
        } catch {
          return { kind: 'internal' }
        }
        if (!check.ok) return mapPersistenceError(check.failure, 'run')
        if (check.value !== true) return failureFor('run')
        if (!usableLease(lease, ctx, 'run.events', T.runEvents(bound.runId))) return failureFor('run')
      }
      return { kind: 'ok', value: true, lease }
    },

    async readCommittedContextInputs(ctx, id) {
      const lease = await authorize(ctx, 'model', 'context.read', T.runContext(id), [
        'context.runId',
        'context.lastSequence',
        'context.entries',
        'entry.sequence',
        'entry.kind',
        'entry.digest',
        'entry.runId',
        'entry.toolCallId',
      ])
      if (lease === null) return failureFor('run')
      const facts = await readFacts(ctx, { kind: 'run', runId: id }, 'run')
      if (!facts.ok) return facts.failure
      if (!usableLease(lease, ctx, 'context.read', T.runContext(id))) return failureFor('run')
      const conversationId = facts.facts.kind === 'run' ? facts.facts.conversation.id : facts.facts.conversation?.id
      if (!nonEmpty(conversationId)) return failureFor('run')
      let result
      try {
        result = await deps.internal.readCommittedContextInputs({
          scope: ctx.scope,
          runId: id,
          conversationId,
          purpose: 'model-context',
        })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'run')
      if (!usableLease(lease, ctx, 'context.read', T.runContext(id))) return failureFor('run')
      const context = result.value
      if (
        !isPlainObject(context) ||
        Object.keys(context).some((key) => key !== 'runId' && key !== 'scope' && key !== 'committedEntries' && key !== 'lastSequence') ||
        context.runId !== id ||
        !isScope(context.scope) ||
        !sameScope(context.scope, ctx.scope) ||
        !Array.isArray(context.committedEntries) ||
        !Number.isInteger(context.lastSequence) ||
        Number(context.lastSequence) < 0
      ) {
        return { kind: 'internal' }
      }
      for (const entry of context.committedEntries) {
        if (
          !isPlainObject(entry) ||
          Object.keys(entry).some((key) => key !== 'sequence' && key !== 'kind' && key !== 'digest' && key !== 'runId' && key !== 'toolCallId') ||
          !Number.isInteger(entry.sequence) ||
          Number(entry.sequence) < 1 ||
          (entry.kind !== 'assistant' && entry.kind !== 'tool-result' && entry.kind !== 'answer') ||
          !nonEmpty(entry.digest) ||
          (entry.runId !== undefined && !nonEmpty(entry.runId)) ||
          (entry.toolCallId !== undefined && !nonEmpty(entry.toolCallId))
        ) {
          return { kind: 'internal' }
        }
      }
      return { kind: 'ok', value: result.value, lease }
    },

    async inspectRecovery(ctx, id) {
      const lease = await authorize(ctx, 'read', 'recovery.inspect', T.runRecovery(id), ['recovery.runId', 'recovery.admitted'])
      if (lease === null) return failureFor('run')
      const facts = await readFacts(ctx, { kind: 'run', runId: id }, 'run')
      if (!facts.ok) return facts.failure
      if (!usableLease(lease, ctx, 'recovery.inspect', T.runRecovery(id))) return failureFor('run')
      let result
      try {
        result = await deps.internal.inspectRecovery({ scope: ctx.scope, runId: id })
      } catch {
        return { kind: 'internal' }
      }
      if (!result.ok) return mapPersistenceError(result.failure, 'run')
      if (!usableLease(lease, ctx, 'recovery.inspect', T.runRecovery(id))) return failureFor('run')
      if (!isPlainObject(result.value) || result.value.runId !== id || result.value.admitted !== true) {
        return { kind: 'internal' }
      }
      return { kind: 'ok', value: result.value, lease }
    },
  }
  return app
}
