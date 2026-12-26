import type {
  AuthorizationResumeReceipt,
  AuthorizationRoundFact,
  CommandId,
  EpochMillis,
  PersistenceResult,
  RecordAuthorizationBlockInput,
  ResolveAuthorizationDeadlineInput,
  RunId,
  TrustedScope,
} from './facts.js'
import type { AuthorizationPersistence } from './persistence.js'
import type { AuthorityDecision, AuthorityPort, AuthorityRequest, ClockPort } from './ports.js'
import { encodeTargetSegment, type TrustedResourceRequest } from './resource-access.js'
import { localId } from './lifecycle.js'

interface AbortSignalLike {
  readonly aborted: boolean
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: 'abort', listener: () => void): void
}

export interface ResumeContextEntry {
  readonly contextRef: string
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly roundId: string
  readonly requestRevision: number
  readonly validUntil: EpochMillis
  revoked: boolean
}

export interface ResumeContextLedger {
  mint(input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly roundId: string
    readonly requestRevision: number
    readonly validUntil: EpochMillis
  }): ResumeContextEntry
  read(contextRef: string): ResumeContextEntry | undefined
  list(): readonly ResumeContextEntry[]
  revoke(contextRef: string): void
  revokeRun(scope: TrustedScope, runId: RunId): void
  clear(): void
}

/** Process-local authorization context references; never persisted or exposed to HTTP. */
export function createResumeContextLedger(): ResumeContextLedger {
  const entries = new Map<string, ResumeContextEntry>()
  return {
    mint(input) {
      const entry: ResumeContextEntry = {
        contextRef: localId('ctx'),
        scope: input.scope,
        runId: input.runId,
        roundId: input.roundId,
        requestRevision: input.requestRevision,
        validUntil: input.validUntil,
        revoked: false,
      }
      entries.set(entry.contextRef, entry)
      return entry
    },
    read(contextRef) {
      return entries.get(contextRef)
    },
    list() {
      return [...entries.values()]
    },
    revoke(contextRef) {
      const entry = entries.get(contextRef)
      if (entry !== undefined) entry.revoked = true
    },
    revokeRun(scope, runId) {
      for (const entry of entries.values()) {
        if (entry.scope.subjectId === scope.subjectId && entry.scope.domainId === scope.domainId && entry.runId === runId) entry.revoked = true
      }
    },
    clear() {
      entries.clear()
    },
  }
}

export interface ResumeAuthorizationCommand {
  readonly runId: RunId
  readonly roundId: string
  readonly requestRevision: number
  readonly commandId: CommandId
}

const RESUME_FIELDS = ['command.roundId', 'command.requestRevision', 'reply.runId', 'reply.roundId', 'reply.acceptedRevision', 'reply.deadline'] as const

function validFieldSuperset(decision: Extract<AuthorityDecision, { outcome: 'granted' }>, required: readonly string[]): boolean {
  if (!Array.isArray(decision.fieldScope)) return false
  const fields = new Set(decision.fieldScope)
  return required.every((field) => fields.has(field))
}

export const CONTEXT_READ_FIELDS = [
  'context.runId',
  'context.conversationId',
  'context.throughSequence',
  'context.routes',
  'context.entries',
  'entry.sequence',
  'entry.entryId',
  'entry.runId',
  'entry.kind',
  'entry.text',
  'entry.toolCalls',
  'entry.toolCallId',
  'entry.operationId',
  'entry.isError',
  'entry.truncated',
] as const

export const MODEL_REQUEST_FIELDS = ['request.modelRef', 'request.contextDigest', 'request.toolCatalogRevision'] as const

export interface LifecycleModelAuthorityValues {
  readonly modelRef: string
  readonly contextDigest: string
  readonly toolCatalogRevision: string
}

export interface LifecycleModelAuthorityRequest extends AuthorityRequest {
  readonly purpose: 'model'
  readonly action: 'model.request'
  readonly request: LifecycleModelAuthorityValues
}

export function contextContentTarget(runId: string): string {
  return `/runs/${encodeTargetSegment(runId)}/context/content`
}

export function modelRequestTarget(runId: string, attemptId: string): string {
  return `/runs/${encodeTargetSegment(runId)}/model/attempts/${encodeTargetSegment(attemptId)}`
}

async function authorizeRequest(
  authority: AuthorityPort,
  input: {
    readonly ctx: TrustedResourceRequest
    readonly fields: readonly string[]
    readonly now: EpochMillis
    readonly signal?: AbortSignalLike
    readonly onPending?: (promise: Promise<unknown>) => void
  },
  request: AuthorityRequest
): Promise<{ readonly ok: true; readonly proofRef: string; readonly validUntil: EpochMillis } | { readonly ok: false; readonly reason: string }> {
  const current = (): boolean => {
    try {
      return input.ctx.isCurrent()
    } catch {
      return false
    }
  }
  if (!current() || input.signal?.aborted === true) return { ok: false, reason: 'not-current' }
  let decision: AuthorityDecision
  try {
    const pending = authority.authorize(request)
    input.onPending?.(pending)
    decision =
      input.signal === undefined
        ? await pending
        : await new Promise<AuthorityDecision>((resolve, reject) => {
            const signal = input.signal
            if (signal === undefined || signal.aborted) {
              resolve({ outcome: 'denied', reason: 'not-current' })
              return
            }
            const onAbort = (): void => resolve({ outcome: 'denied', reason: 'not-current' })
            signal.addEventListener('abort', onAbort, { once: true })
            pending.then(
              (value) => {
                signal.removeEventListener('abort', onAbort)
                resolve(value)
              },
              (error: unknown) => {
                signal.removeEventListener('abort', onAbort)
                reject(error instanceof Error ? error : new Error('authority failed'))
              }
            )
          })
  } catch {
    return { ok: false, reason: 'denied' }
  }
  if (input.signal?.aborted) return { ok: false, reason: 'not-current' }
  if (decision.outcome !== 'granted') return { ok: false, reason: decision.outcome }
  const decisionScope = (decision as { readonly scope?: { readonly subjectId?: unknown; readonly domainId?: unknown } }).scope
  if (
    decisionScope === undefined ||
    decisionScope.subjectId !== input.ctx.scope.subjectId ||
    decisionScope.domainId !== input.ctx.scope.domainId ||
    typeof decision.proofRef !== 'string' ||
    decision.proofRef.length === 0 ||
    !Number.isSafeInteger(decision.validUntil) ||
    input.now >= decision.validUntil ||
    !validFieldSuperset(decision, input.fields)
  ) {
    return { ok: false, reason: 'insufficient-proof' }
  }
  if (!current()) return { ok: false, reason: 'not-current' }
  return { ok: true, proofRef: decision.proofRef, validUntil: decision.validUntil }
}

export async function authorizeFullProof(
  authority: AuthorityPort,
  input: {
    readonly ctx: TrustedResourceRequest
    readonly purpose: 'read' | 'subscribe' | 'model' | 'tool' | 'verification' | 'host-write'
    readonly action: string
    readonly target: string
    readonly fields: readonly string[]
    readonly now: EpochMillis
    readonly signal?: AbortSignalLike
    readonly onPending?: (promise: Promise<unknown>) => void
  }
): Promise<{ readonly ok: true; readonly proofRef: string; readonly validUntil: EpochMillis } | { readonly ok: false; readonly reason: string }> {
  return authorizeRequest(authority, input, {
    scope: input.ctx.scope,
    purpose: input.purpose,
    action: input.action,
    target: input.target,
    fieldScope: input.fields,
    authorizationRef: input.ctx.authorizationRef,
    now: input.now,
  })
}

export async function authorizeContextReadProof(
  authority: AuthorityPort,
  input: {
    readonly ctx: TrustedResourceRequest
    readonly runId: string
    readonly now: EpochMillis
    readonly signal?: AbortSignalLike
    readonly onPending?: (promise: Promise<unknown>) => void
  }
): Promise<{ readonly ok: true; readonly proofRef: string; readonly validUntil: EpochMillis } | { readonly ok: false; readonly reason: string }> {
  return authorizeFullProof(authority, {
    ctx: input.ctx,
    purpose: 'model',
    action: 'context.read-content',
    target: contextContentTarget(input.runId),
    fields: CONTEXT_READ_FIELDS,
    now: input.now,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ...(input.onPending === undefined ? {} : { onPending: input.onPending }),
  })
}

export async function authorizeModelProof(
  authority: AuthorityPort,
  input: {
    readonly ctx: TrustedResourceRequest
    readonly runId: string
    readonly attemptId: string
    readonly request: LifecycleModelAuthorityValues
    readonly now: EpochMillis
    readonly signal?: AbortSignalLike
    readonly onPending?: (promise: Promise<unknown>) => void
  }
): Promise<{ readonly ok: true; readonly proofRef: string; readonly validUntil: EpochMillis } | { readonly ok: false; readonly reason: string }> {
  const { modelRef, contextDigest, toolCatalogRevision } = input.request
  if (
    typeof modelRef !== 'string' ||
    modelRef.length === 0 ||
    typeof contextDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(contextDigest) ||
    typeof toolCatalogRevision !== 'string' ||
    !/^[0-9a-f]{64}$/.test(toolCatalogRevision)
  ) {
    return { ok: false, reason: 'invalid-request' }
  }
  const request: LifecycleModelAuthorityRequest = {
    scope: input.ctx.scope,
    purpose: 'model',
    action: 'model.request',
    target: modelRequestTarget(input.runId, input.attemptId),
    fieldScope: MODEL_REQUEST_FIELDS,
    authorizationRef: input.ctx.authorizationRef,
    now: input.now,
    request: { modelRef, contextDigest, toolCatalogRevision },
  }
  return authorizeRequest(
    authority,
    {
      ctx: input.ctx,
      fields: MODEL_REQUEST_FIELDS,
      now: input.now,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.onPending === undefined ? {} : { onPending: input.onPending }),
    },
    request
  )
}

export interface LifecycleAuthorization {
  recordBlock(input: RecordAuthorizationBlockInput): Promise<PersistenceResult<AuthorizationRoundFact>>
  resolveDeadline(input: ResolveAuthorizationDeadlineInput): Promise<PersistenceResult<import('./facts.js').AuthorizationDeadlineResolution>>
  resume(
    ctx: TrustedResourceRequest,
    command: ResumeAuthorizationCommand
  ): Promise<PersistenceResult<AuthorizationResumeReceipt> | { readonly ok: false; readonly failure: { readonly kind: string; readonly message: string } }>
  ledger: ResumeContextLedger
  closeRunContexts(scope: TrustedScope, runId?: RunId): void
}

export function createLifecycleAuthorization(deps: {
  readonly clock: ClockPort
  readonly signal?: AbortSignalLike
  readonly authority: AuthorityPort
  readonly authorization: AuthorizationPersistence
  readonly lifecycle: import('./persistence.js').LifecyclePersistence
  readonly ledger?: ResumeContextLedger
}): LifecycleAuthorization {
  const ledger = deps.ledger ?? createResumeContextLedger()
  return {
    ledger,
    recordBlock: (input) => deps.authorization.recordAuthorizationBlock(input),
    resolveDeadline: (input) => deps.authorization.resolveAuthorizationDeadline(input),
    closeRunContexts(scope, runId) {
      if (runId === undefined) {
        for (const entry of ledger.list()) {
          if (entry.scope.subjectId === scope.subjectId && entry.scope.domainId === scope.domainId) {
            ledger.revoke(entry.contextRef)
          }
        }
      } else {
        ledger.revokeRun(scope, runId)
      }
    },
    async resume(ctx, command) {
      if (!ctx.isCurrent()) return { ok: false, failure: { kind: 'invalid-precondition', message: 'request is not current' } }
      const state = await deps.lifecycle.readLifecycleRunState({ scope: ctx.scope, runId: command.runId })
      if (!state.ok) return state
      const round = state.value.openRound
      if (round === undefined || round.id !== command.roundId) {
        return { ok: false, failure: { kind: 'invalid-precondition', message: 'authorization round not found' } }
      }
      if (deps.clock.now() >= round.deadline) {
        return { ok: false, failure: { kind: 'invalid-precondition', message: 'authorization deadline expired' } }
      }
      if (round.status === 'open') {
        if (round.revision !== command.requestRevision) {
          return { ok: false, failure: { kind: 'invalid-precondition', message: 'authorization round revision mismatch' } }
        }
      } else if (round.status !== 'resumed' && round.status !== 'claimed') {
        return { ok: false, failure: { kind: 'invalid-precondition', message: 'authorization round is not open' } }
      } else if (round.revision !== command.requestRevision + 1 || round.acceptedRevision !== round.revision) {
        return { ok: false, failure: { kind: 'invalid-precondition', message: 'authorization replay revision mismatch' } }
      }
      const matchingContext = ledger
        .list()
        .find(
          (candidate) =>
            !candidate.revoked &&
            candidate.scope.subjectId === ctx.scope.subjectId &&
            candidate.scope.domainId === ctx.scope.domainId &&
            candidate.runId === command.runId &&
            candidate.roundId === command.roundId &&
            candidate.requestRevision === command.requestRevision &&
            deps.clock.now() < candidate.validUntil
        )
      if (matchingContext === undefined) {
        return { ok: false, failure: { kind: 'invalid-precondition', message: 'authorization context is unavailable' } }
      }
      const now = deps.clock.now()
      const proof = await authorizeFullProof(deps.authority, {
        ctx,
        purpose: 'read',
        action: 'authorization.resume',
        target: `/runs/${command.runId}/authorization/${command.roundId}`,
        fields: RESUME_FIELDS,
        now,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      })
      if (!proof.ok) return { ok: false, failure: { kind: 'invalid-precondition', message: proof.reason } }
      if (deps.signal?.aborted === true) {
        return { ok: false, failure: { kind: 'invalid-precondition', message: 'authorization shutdown' } }
      }
      const commitNow = deps.clock.now()
      const stillCurrent = (() => {
        try {
          return ctx.isCurrent()
        } catch {
          return false
        }
      })()
      if (!stillCurrent || commitNow >= round.deadline || commitNow >= proof.validUntil || commitNow >= matchingContext.validUntil) {
        return { ok: false, failure: { kind: 'invalid-precondition', message: 'authorization proof is no longer current' } }
      }
      const result = await deps.lifecycle.resumeAuthorization({
        scope: ctx.scope,
        commandId: command.commandId,
        runId: command.runId,
        round: { roundId: command.roundId, revision: command.requestRevision, deadline: round.deadline },
        acceptedRevision: command.requestRevision + 1,
        grant: { proofRef: proof.proofRef, validUntil: proof.validUntil },
        contextRef: matchingContext.contextRef,
        contextValidUntil: matchingContext.validUntil,
        now: commitNow,
        audit: {
          action: 'authorization.resume',
          actorId: ctx.scope.subjectId,
          at: commitNow,
          source: 'system',
          reason: 'resumed',
          kind: 'authorization.resumed',
          roundId: command.roundId,
          roundRevision: command.requestRevision + 1,
        },
      })
      if (!result.ok) return result
      return result
    },
  }
}
