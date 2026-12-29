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
import type {
  AuthorityDecision,
  AuthorityPort,
  AuthorityRequest,
  AuthorizationPurpose,
  ClockPort,
  RunExecutionAuthorityPort,
  RunExecutionAuthorizationDecision,
} from './ports.js'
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
  readonly publicResume?: { readonly blockId: string; readonly requestRevision: number }
  readonly grant?: { readonly proofRef: string; readonly validUntil: number }
}

export interface ReauthorizeCommand {
  readonly runId: RunId
  readonly blockId: string
  readonly requestRevision: number
  readonly commandId: CommandId
}

export type ReauthorizeOutcome =
  | {
      readonly kind: 'accepted'
      readonly value: {
        readonly runId: RunId
        readonly blockId: string
        readonly requestRevision: number
        readonly acceptedRevision: number
        readonly deadline: string
        readonly contextRef: string
      }
      readonly wakeScheduler: boolean
      readonly replayed: boolean
    }
  | { readonly kind: 'not-found'; readonly resource: 'run' }
  | {
      readonly kind: 'conflict'
      readonly code:
        'run_not_resumable' | 'idempotency_key_conflict' | 'stale_authorization_revision' | 'reauthorization_not_required' | 'authorization_context_lost'
    }
  | { readonly kind: 'authorization_revoked' }
  | { readonly kind: 'authorization_unavailable' }
  | { readonly kind: 'internal' }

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
  'entry.userSuppliedInputs',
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

type AuthorizeFullProofBase = {
  readonly ctx: TrustedResourceRequest
  readonly target: string
  readonly fields: readonly string[]
  readonly now: EpochMillis
  readonly signal?: AbortSignalLike
  readonly onPending?: (promise: Promise<unknown>) => void
}

type AuthorizeFullProofInput =
  | (AuthorizeFullProofBase & { readonly purpose: 'tool'; readonly action: 'operation.execute'; readonly toolName: string })
  | (AuthorizeFullProofBase & { readonly purpose: Exclude<AuthorizationPurpose, 'tool'>; readonly action: string; readonly toolName?: never })

export async function authorizeFullProof(
  authority: AuthorityPort,
  input: AuthorizeFullProofInput
): Promise<{ readonly ok: true; readonly proofRef: string; readonly validUntil: EpochMillis } | { readonly ok: false; readonly reason: string }> {
  const base: AuthorityRequest = {
    scope: input.ctx.scope,
    purpose: input.purpose,
    action: input.action,
    target: input.target,
    fieldScope: input.fields,
    authorizationRef: input.ctx.authorizationRef,
    now: input.now,
  }
  const request: AuthorityRequest =
    input.purpose === 'tool'
      ? {
          ...base,
          toolName: input.toolName,
        }
      : base
  return authorizeRequest(authority, input, request)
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
  reauthorize(ctx: TrustedResourceRequest, command: ReauthorizeCommand): Promise<ReauthorizeOutcome>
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
  readonly executionAuthority?: RunExecutionAuthorityPort
}): LifecycleAuthorization {
  const ledger = deps.ledger ?? createResumeContextLedger()
  async function maybeFinalizeRevoked(
    state: import('./facts.js').LifecycleRunState,
    decision: Extract<RunExecutionAuthorizationDecision, { outcome: 'revoked' }>,
    round: { readonly id: string; readonly revision: number; readonly deadline: number; readonly nextStep: string }
  ): Promise<void> {
    if (typeof deps.lifecycle.finalizeAuthorization !== 'function') return
    if (
      decision.proofRef === undefined ||
      typeof decision.proofRef !== 'string' ||
      decision.proofRef.length === 0 ||
      typeof decision.validUntil !== 'number' ||
      !Number.isSafeInteger(decision.validUntil) ||
      deps.clock.now() >= decision.validUntil ||
      decision.scope.subjectId !== state.scope.subjectId ||
      decision.scope.domainId !== state.scope.domainId ||
      decision.runId !== state.runId ||
      decision.roundId !== round.id ||
      decision.requestRevision !== round.revision ||
      decision.pendingStep !== round.nextStep ||
      decision.checkpointRevision !== state.checkpointRevision
    ) {
      return
    }
    await deps.lifecycle.finalizeAuthorization({
      scope: state.scope,
      runId: state.runId,
      now: deps.clock.now(),
      expectedProgress: { checkpointRevision: state.checkpointRevision, eventSequence: state.eventSequence },
      ownerEpoch: state.ownerEpoch ?? 0,
      pendingStep: round.nextStep,
      round: { roundId: round.id, revision: round.revision, deadline: round.deadline },
      trigger: 'revoked',
      proofRef: decision.proofRef,
      proofValidUntil: decision.validUntil,
    })
  }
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
        grant: command.grant ?? { proofRef: proof.proofRef, validUntil: proof.validUntil },
        contextRef: matchingContext.contextRef,
        contextValidUntil: matchingContext.validUntil,
        now: commitNow,
        ...(command.publicResume === undefined ? {} : { publicResume: command.publicResume }),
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
    async reauthorize(ctx, command) {
      if (!ctx.isCurrent()) return { kind: 'not-found', resource: 'run' }
      const now = deps.clock.now()
      const stateResult = await deps.lifecycle.readLifecycleRunState({ scope: ctx.scope, runId: command.runId })
      if (!stateResult.ok) {
        return stateResult.failure.kind === 'not-found' ? { kind: 'not-found', resource: 'run' } : { kind: 'internal' }
      }
      const state = stateResult.value
      const latestResult = await deps.lifecycle.readAuthorizationState({ scope: ctx.scope, runId: command.runId })
      if (!latestResult.ok) return { kind: 'internal' }
      const latest = latestResult.value
      if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled' || state.cancelRequestedAt !== undefined) {
        return { kind: 'conflict', code: 'run_not_resumable' }
      }
      const openRound = state.openRound
      if (openRound === undefined) {
        if (latest !== null && latest.status === 'closed' && latest.progress.checkpointRevision === state.checkpointRevision) {
          return { kind: 'conflict', code: 'run_not_resumable' }
        }
        return { kind: 'conflict', code: 'reauthorization_not_required' }
      }
      if (now >= openRound.deadline) return { kind: 'conflict', code: 'run_not_resumable' }
      const existingResult =
        typeof deps.lifecycle.readAuthorizationResumeReceipt === 'function'
          ? await deps.lifecycle.readAuthorizationResumeReceipt({
              scope: ctx.scope,
              runId: command.runId,
              commandId: command.commandId,
            })
          : { ok: true as const, value: null }
      if (!existingResult.ok) return { kind: 'internal' }
      if (existingResult.value !== null) {
        const existing = existingResult.value
        const publicMeta = existing.publicResume
        if (
          publicMeta === undefined ||
          publicMeta.runId !== command.runId ||
          publicMeta.blockId !== command.blockId ||
          publicMeta.requestRevision !== command.requestRevision
        ) {
          return { kind: 'conflict', code: 'idempotency_key_conflict' }
        }
        if (
          latest === null ||
          latest.id !== existing.roundId ||
          latest.status === 'closed' ||
          latest.blockId !== command.blockId ||
          latest.revision !== existing.acceptedRevision
        ) {
          return { kind: 'conflict', code: 'authorization_context_lost' }
        }
        const context = ledger.read(existing.contextRef)
        if (
          context === undefined ||
          context.revoked ||
          context.scope.subjectId !== ctx.scope.subjectId ||
          context.scope.domainId !== ctx.scope.domainId ||
          context.runId !== command.runId ||
          context.roundId !== existing.roundId ||
          context.requestRevision !== command.requestRevision ||
          now >= context.validUntil
        ) {
          return { kind: 'conflict', code: 'authorization_context_lost' }
        }
        if (deps.executionAuthority === undefined) return { kind: 'authorization_unavailable' }
        const decision = await deps.executionAuthority.authorizeRunExecution({
          scope: ctx.scope,
          runId: command.runId,
          roundId: openRound.id,
          requestRevision: command.requestRevision,
          pendingStep: openRound.nextStep,
          checkpointRevision: state.checkpointRevision,
          now,
        })
        if (decision.outcome === 'revoked') {
          await maybeFinalizeRevoked(state, decision, openRound)
          return { kind: 'conflict', code: 'authorization_context_lost' }
        }
        if (decision.outcome !== 'granted') return { kind: 'authorization_unavailable' }
        if (
          decision.scope.subjectId !== ctx.scope.subjectId ||
          decision.scope.domainId !== ctx.scope.domainId ||
          decision.runId !== command.runId ||
          decision.roundId !== openRound.id ||
          decision.requestRevision !== command.requestRevision ||
          decision.pendingStep !== openRound.nextStep ||
          decision.checkpointRevision !== state.checkpointRevision ||
          now >= decision.grantValidUntil
        ) {
          return { kind: 'authorization_unavailable' }
        }
        const resumed = await this.resume(ctx, {
          runId: command.runId,
          roundId: existing.roundId,
          requestRevision: command.requestRevision,
          commandId: command.commandId,
          publicResume: { blockId: command.blockId, requestRevision: command.requestRevision },
          grant: { proofRef: decision.proofRef, validUntil: decision.grantValidUntil },
        })
        if (!resumed.ok) {
          if (resumed.failure.kind === 'not-found') return { kind: 'not-found', resource: 'run' }
          return { kind: 'internal' }
        }
        return {
          kind: 'accepted',
          value: {
            runId: command.runId,
            blockId: command.blockId,
            requestRevision: command.requestRevision,
            acceptedRevision: resumed.value.acceptedRevision,
            deadline: new Date(resumed.value.deadline).toISOString(),
            contextRef: existing.contextRef,
          },
          wakeScheduler: false,
          replayed: true,
        }
      }
      if (openRound.status !== 'open') return { kind: 'conflict', code: 'reauthorization_not_required' }
      if (openRound.blockId !== command.blockId || openRound.revision !== command.requestRevision) {
        return { kind: 'conflict', code: 'stale_authorization_revision' }
      }
      if (deps.executionAuthority === undefined) return { kind: 'authorization_unavailable' }
      const decision: RunExecutionAuthorizationDecision = await deps.executionAuthority.authorizeRunExecution({
        scope: ctx.scope,
        runId: command.runId,
        roundId: openRound.id,
        requestRevision: openRound.revision,
        pendingStep: openRound.nextStep,
        checkpointRevision: state.checkpointRevision,
        now,
      })
      if (decision.outcome === 'revoked') {
        await maybeFinalizeRevoked(state, decision, openRound)
        return { kind: 'authorization_revoked' }
      }
      if (decision.outcome !== 'granted') return { kind: 'authorization_unavailable' }
      if (
        decision.scope.subjectId !== ctx.scope.subjectId ||
        decision.scope.domainId !== ctx.scope.domainId ||
        decision.runId !== command.runId ||
        decision.roundId !== openRound.id ||
        decision.requestRevision !== openRound.revision ||
        decision.pendingStep !== openRound.nextStep ||
        decision.checkpointRevision !== state.checkpointRevision
      ) {
        return { kind: 'authorization_unavailable' }
      }
      const commitNow = deps.clock.now()
      const contextValidUntil = Math.min(openRound.deadline, decision.grantValidUntil)
      if (commitNow >= contextValidUntil) return { kind: 'authorization_unavailable' }
      const minted = ledger.mint({
        scope: ctx.scope,
        runId: command.runId,
        roundId: openRound.id,
        requestRevision: openRound.revision,
        validUntil: contextValidUntil,
      })
      const resumed = await this.resume(ctx, {
        runId: command.runId,
        roundId: openRound.id,
        requestRevision: openRound.revision,
        commandId: command.commandId,
        publicResume: { blockId: command.blockId, requestRevision: command.requestRevision },
        grant: { proofRef: decision.proofRef, validUntil: decision.grantValidUntil },
      })
      if (!resumed.ok) {
        ledger.revoke(minted.contextRef)
        if (resumed.failure.kind === 'not-found') return { kind: 'not-found', resource: 'run' }
        return { kind: 'internal' }
      }
      return {
        kind: 'accepted',
        value: {
          runId: command.runId,
          blockId: command.blockId,
          requestRevision: command.requestRevision,
          acceptedRevision: resumed.value.acceptedRevision,
          deadline: new Date(resumed.value.deadline).toISOString(),
          contextRef: minted.contextRef,
        },
        wakeScheduler: resumed.value.wakeScheduler,
        replayed: false,
      }
    },
  }
}
