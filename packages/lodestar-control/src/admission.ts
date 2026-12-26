/**
 * P02-20 governed conversation creation, Run admission and receipt replay.
 *
 * Policy decisions remain in control; the injected persistence port owns the
 * synchronous SQLite conditional transaction.
 */
import type { CommandId, ContentDigest, ConversationId, EpochMillis, NormalizedRouteHint, RunId, TrustedScope } from './facts.js'
import type { GovernedAccessPersistence, GovernedAdmissionPersistence, GovernedAdmissionTarget, ReceiptRecord, ReceiptTarget } from './persistence.js'
import type { AuthorityDecision, AuthorityPort, ClockPort } from './ports.js'
import type { AccessLease, ApplicationFailure, ApplicationResult, TrustedResourceRequest } from './resource-access.js'

export type CreateConversationCommand = {
  readonly commandId: CommandId
  readonly title: string
  readonly requestDigest: ContentDigest
  readonly now: EpochMillis
}

export type RunAdmissionCommand = {
  readonly commandId: CommandId
  readonly target: GovernedAdmissionTarget
  readonly text: string
  readonly requestDigest: ContentDigest
  readonly now: EpochMillis
  readonly routes?: readonly NormalizedRouteHint[] | null
}

export type CreatedConversation = {
  readonly conversationId: ConversationId
  readonly title: string
  readonly createdAt: EpochMillis
}

export type AcceptedRun = { readonly runId: RunId; readonly conversationId: ConversationId }
export type AdmissionOutcome<T> = {
  readonly kind: 'committed' | 'replayed'
  readonly receipt: T
  readonly wakeScheduler: false
}
export type ReceiptConflict = { readonly kind: 'idempotency-conflict' }

export interface AdmissionApplication {
  inspectExistingRunTarget(ctx: TrustedResourceRequest, id: ConversationId): Promise<ApplicationResult<true>>
  checkRunAdmission(ctx: TrustedResourceRequest, command: RunAdmissionCommand): Promise<ApplicationResult<true>>
  createConversation(
    ctx: TrustedResourceRequest,
    command: CreateConversationCommand
  ): Promise<ApplicationResult<AdmissionOutcome<CreatedConversation>, ReceiptConflict>>
  acceptRun(
    ctx: TrustedResourceRequest,
    command: RunAdmissionCommand
  ): Promise<ApplicationResult<AdmissionOutcome<AcceptedRun>, ReceiptConflict | { readonly kind: 'archived' }>>
}

export interface AdmissionDependencies {
  readonly authority: AuthorityPort
  readonly clock: ClockPort
  readonly access: GovernedAccessPersistence
  readonly admission: GovernedAdmissionPersistence
}

const RUN_ACCEPT_FIELDS = ['command.input', 'command.routes', 'command.conversationId', 'reply.runId', 'reply.conversationId', 'reply.replayed'] as const
const CREATE_FIELDS = ['command.title', 'reply.conversationId', 'reply.title', 'reply.createdAt'] as const
const CREATE_REPLAY_FIELDS = ['reply.conversationId', 'reply.title', 'reply.createdAt'] as const
const RUN_REPLAY_CONVERSATION_FIELDS = ['reply.conversationId'] as const
const RUN_REPLAY_FIELDS = ['reply.runId', 'reply.conversationId', 'reply.replayed'] as const

function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function validDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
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

function fieldProof(granted: unknown, required: readonly string[]): boolean {
  if (!Array.isArray(granted) || !granted.every((item) => typeof item === 'string' && item.length > 0)) return false
  const set = new Set(granted)
  return required.every((field) => set.has(field))
}

function notFound(resource: 'collection' | 'conversation' | 'run' | 'wait'): ApplicationFailure {
  return { kind: 'not-found', resource }
}

export function createAdmission(deps: AdmissionDependencies): AdmissionApplication {
  const now = (): EpochMillis => deps.clock.now()
  interface LeaseMeta {
    readonly validUntil: number
    readonly ctx: TrustedResourceRequest
    readonly action: string
    readonly target: string
    readonly components?: readonly AccessLease[]
  }
  const leaseMeta = new WeakMap<object, LeaseMeta>()

  function makeLease(ctx: TrustedResourceRequest, action: string, target: string, validUntil: number, components?: readonly AccessLease[]): AccessLease {
    const lease: AccessLease = Object.freeze({
      validUntil,
      isCurrent: () => {
        if (!ctx.isCurrent() || now() >= validUntil) return false
        if (components === undefined) return true
        return components.every((component) => rawUsable(component, ctx))
      },
    })
    leaseMeta.set(lease, { validUntil, ctx, action, target, ...(components === undefined ? {} : { components }) })
    return lease
  }

  function rawUsable(lease: AccessLease, ctx: TrustedResourceRequest): boolean {
    if (typeof lease !== 'object' || lease === null) return false
    const meta = leaseMeta.get(lease as object)
    if (meta === undefined || meta.ctx !== ctx) return false
    if (lease.validUntil !== meta.validUntil) return false
    if (!lease.isCurrent() || now() >= meta.validUntil) return false
    if (meta.components !== undefined && !meta.components.every((component) => rawUsable(component, ctx))) return false
    return true
  }

  function usable(lease: AccessLease, ctx?: TrustedResourceRequest, action?: string, target?: string): boolean {
    if (typeof lease !== 'object' || lease === null) return false
    const meta = leaseMeta.get(lease as object)
    if (meta === undefined) return false
    if (ctx !== undefined && meta.ctx !== ctx) return false
    if (action !== undefined && meta.action !== action) return false
    if (target !== undefined && meta.target !== target) return false
    if (ctx === undefined) return rawUsable(lease, meta.ctx)
    return rawUsable(lease, ctx)
  }

  async function authorize(
    ctx: TrustedResourceRequest,
    purpose: 'read',
    action: string,
    target: string,
    fields: readonly string[]
  ): Promise<AccessLease | null> {
    if (typeof ctx !== 'object' || ctx === null) return null
    const scope = (ctx as { readonly scope?: unknown }).scope
    const authorizationRef = (ctx as { readonly authorizationRef?: unknown }).authorizationRef
    const isCurrent = (ctx as { readonly isCurrent?: unknown }).isCurrent
    if (!isScope(scope) || !validScope(scope as TrustedScope) || !nonEmpty(authorizationRef) || typeof isCurrent !== 'function') return null
    try {
      if (!(isCurrent as () => boolean).call(ctx)) return null
    } catch {
      return null
    }
    let decision: AuthorityDecision
    try {
      decision = await deps.authority.authorize({
        scope: scope as TrustedScope,
        purpose,
        action,
        target,
        fieldScope: [...fields],
        authorizationRef: authorizationRef as string,
        now: now(),
      })
    } catch {
      return null
    }
    try {
      if (!isPlainObject(decision) || decision.outcome !== 'granted') return null
      if (!isScope(decision.scope) || !sameScope(decision.scope, scope as TrustedScope)) return null
      if (typeof decision.validUntil !== 'number' || !Number.isFinite(decision.validUntil) || decision.validUntil <= now()) return null
      if (!nonEmpty(decision.proofRef)) return null
      if (!fieldProof(decision.fieldScope, fields)) return null
    } catch {
      return null
    }
    try {
      if (!(isCurrent as () => boolean).call(ctx)) return null
    } catch {
      return null
    }
    const validUntil = (decision as unknown as { validUntil: number }).validUntil
    return makeLease(ctx, action, target, validUntil)
  }

  function combineLeases(ctx: TrustedResourceRequest, leases: readonly AccessLease[]): AccessLease {
    if (!leases.every((lease) => usable(lease, ctx))) {
      return Object.freeze({ validUntil: 0, isCurrent: () => false })
    }
    const validUntil = Math.min(...leases.map((lease) => lease.validUntil))
    return makeLease(ctx, 'combined', 'combined', validUntil, leases)
  }

  function mapFailure(
    failure: { readonly kind: string },
    resource: 'conversation' | 'run'
  ): ApplicationFailure | ReceiptConflict | { readonly kind: 'archived' } {
    if (failure.kind === 'not-found' || failure.kind === 'scope-mismatch' || failure.kind === 'not-authorized') {
      return notFound(resource)
    }
    return { kind: 'internal' }
  }

  async function runTargetAccess(ctx: TrustedResourceRequest, id: ConversationId): Promise<boolean> {
    if (typeof ctx !== 'object' || ctx === null || !isScope((ctx as { scope?: unknown }).scope)) return false
    let result
    try {
      result = await deps.access.readResourceAccess({ scope: ctx.scope, target: { kind: 'conversation', conversationId: id } })
    } catch {
      return false
    }
    if (!result.ok) return false
    return (
      isPlainObject(result.value) &&
      result.value.admitted === true &&
      isScope(result.value.scope) &&
      sameScope(result.value.scope, ctx.scope) &&
      result.value.kind === 'conversation' &&
      isPlainObject(result.value.conversation) &&
      result.value.conversation.id === id &&
      isPlainObject(result.value.conversation.binding) &&
      result.value.conversation.binding.state === 'bound' &&
      isScope(result.value.conversation.binding.scope) &&
      sameScope(result.value.conversation.binding.scope, ctx.scope)
    )
  }

  function validReceiptTarget(value: unknown, kind: 'conversation.create' | 'run.accept'): value is ReceiptTarget {
    if (!isPlainObject(value) || value.kind !== kind || !nonEmpty(value.conversationId)) return false
    if (kind === 'conversation.create') {
      return value.runId === undefined && Object.keys(value).every((key) => key === 'kind' || key === 'conversationId')
    }
    return nonEmpty(value.runId) && Object.keys(value).every((key) => key === 'kind' || key === 'conversationId' || key === 'runId')
  }

  function validReceiptRecord(
    record: unknown,
    kind: 'conversation.create' | 'run.accept',
    target: ReceiptTarget,
    ctx: TrustedResourceRequest,
    commandId: CommandId
  ): record is ReceiptRecord {
    if (!isPlainObject(record) || !isPlainObject(record.target) || !isPlainObject(record.receipt)) return false
    if (record.target.kind !== kind || record.target.conversationId !== target.conversationId) return false
    const receipt = record.receipt
    if (
      !nonEmpty(receipt.id) ||
      !isScope(receipt.scope) ||
      !sameScope(receipt.scope, ctx.scope) ||
      !nonEmpty(receipt.commandId) ||
      receipt.commandId !== commandId ||
      !validDigest(receipt.requestDigest) ||
      typeof receipt.committedAt !== 'number' ||
      !Number.isInteger(receipt.committedAt) ||
      receipt.committedAt < 0 ||
      !isPlainObject(receipt.target)
    ) {
      return false
    }
    if (kind === 'conversation.create') {
      return (
        record.target.kind === 'conversation.create' &&
        record.target.conversationId === target.conversationId &&
        record.target.runId === undefined &&
        Object.keys(record.target).every((key) => key === 'kind' || key === 'conversationId') &&
        receipt.target.conversationId === target.conversationId &&
        receipt.target.runId === undefined &&
        nonEmpty(record.title) &&
        record.title.length <= 100 &&
        typeof record.createdAt === 'number' &&
        Number.isFinite(record.createdAt)
      )
    }
    return (
      target.kind === 'run.accept' &&
      record.target.kind === 'run.accept' &&
      record.target.runId === target.runId &&
      record.target.conversationId === target.conversationId &&
      Object.keys(record.target).every((key) => key === 'kind' || key === 'conversationId' || key === 'runId') &&
      receipt.target.conversationId === target.conversationId &&
      receipt.target.runId === target.runId &&
      receipt.target.waitId === undefined &&
      receipt.target.operationId === undefined &&
      Object.keys(receipt.target).every((key) => key === 'conversationId' || key === 'runId')
    )
  }

  async function authorizeRunCommand(
    ctx: TrustedResourceRequest,
    command: RunAdmissionCommand
  ): Promise<{ ok: true; leases: AccessLease[]; target: ReceiptTarget } | { ok: false; failure: ApplicationFailure }> {
    if (typeof command !== 'object' || command === null || typeof command.target !== 'object' || command.target === null) {
      return { ok: false, failure: notFound('conversation') }
    }
    if (!validDigest(command.requestDigest) || typeof command.text !== 'string' || command.text.length === 0) {
      return { ok: false, failure: notFound('conversation') }
    }
    if (command.target.kind === 'existing-conversation') {
      if (!nonEmpty(command.target.conversationId)) return { ok: false, failure: notFound('conversation') }
      const lease = await authorize(ctx, 'read', 'run.accept', `/conversations/${encodeSegment(command.target.conversationId)}/runs`, RUN_ACCEPT_FIELDS)
      if (lease === null) return { ok: false, failure: notFound('conversation') }
      if (!(await runTargetAccess(ctx, command.target.conversationId))) return { ok: false, failure: notFound('conversation') }
      if (!usable(lease)) return { ok: false, failure: notFound('conversation') }
      return {
        ok: true,
        leases: [lease],
        target: { kind: 'run.accept', conversationId: command.target.conversationId, runId: '' },
      }
    }
    if (!nonEmpty(command.target.title) || command.target.title.length > 100) {
      return { ok: false, failure: notFound('conversation') }
    }
    const runLease = await authorize(ctx, 'read', 'run.accept', '/conversations/new/runs', RUN_ACCEPT_FIELDS)
    if (runLease === null) return { ok: false, failure: notFound('conversation') }
    const createLease = await authorize(ctx, 'read', 'conversation.create', '/conversations/new', ['command.title'])
    if (createLease === null) return { ok: false, failure: notFound('conversation') }
    if (!usable(runLease) || !usable(createLease)) return { ok: false, failure: notFound('conversation') }
    return {
      ok: true,
      leases: [runLease, createLease],
      target: { kind: 'run.accept', conversationId: '', runId: '' },
    }
  }

  async function replayCreate(
    ctx: TrustedResourceRequest,
    command: CreateConversationCommand,
    initialLease: AccessLease,
    knownTarget?: ReceiptTarget
  ): Promise<ApplicationResult<AdmissionOutcome<CreatedConversation>, ReceiptConflict>> {
    let target = knownTarget ?? null
    if (target === null) {
      let targetResult
      try {
        targetResult = await deps.access.findReceiptTarget({ scope: ctx.scope, kind: 'conversation.create', commandId: command.commandId })
      } catch {
        return { kind: 'internal' }
      }
      if (!targetResult.ok) return mapFailure(targetResult.failure, 'conversation') as ApplicationFailure | ReceiptConflict
      target = targetResult.value
    }
    if (target === null) return notFound('conversation')
    if (!validReceiptTarget(target, 'conversation.create')) return notFound('conversation')
    const replayLease = await authorize(
      ctx,
      'read',
      'conversation.create.replay',
      `/conversations/${encodeSegment(target.conversationId)}`,
      CREATE_REPLAY_FIELDS
    )
    if (replayLease === null) return notFound('conversation')
    if (!usable(initialLease) || !usable(replayLease)) return notFound('conversation')
    let recordResult
    try {
      recordResult = await deps.access.readReceipt({
        scope: ctx.scope,
        kind: 'conversation.create',
        commandId: command.commandId,
        expectedTarget: target,
      })
    } catch {
      return { kind: 'internal' }
    }
    if (!recordResult.ok) return mapFailure(recordResult.failure, 'conversation') as ApplicationFailure | ReceiptConflict
    if (!validReceiptRecord(recordResult.value, 'conversation.create', target, ctx, command.commandId)) return { kind: 'internal' }
    if (recordResult.value.target.kind !== 'conversation.create') return { kind: 'internal' }
    const record = recordResult.value as Extract<ReceiptRecord, { target: { kind: 'conversation.create' } }>
    if (!usable(initialLease) || !usable(replayLease)) return notFound('conversation')
    if (record.receipt.requestDigest !== command.requestDigest) return { kind: 'idempotency-conflict' }
    return {
      kind: 'ok',
      value: {
        kind: 'replayed',
        receipt: {
          conversationId: target.conversationId,
          title: record.title,
          createdAt: record.createdAt,
        },
        wakeScheduler: false,
      },
      lease: combineLeases(ctx, [initialLease, replayLease]),
    }
  }

  async function replayRun(
    ctx: TrustedResourceRequest,
    command: RunAdmissionCommand,
    commandLeases: readonly AccessLease[],
    knownTarget?: ReceiptTarget
  ): Promise<ApplicationResult<AdmissionOutcome<AcceptedRun>, ReceiptConflict | { readonly kind: 'archived' }>> {
    let target = knownTarget ?? null
    if (target === null) {
      let targetResult
      try {
        targetResult = await deps.access.findReceiptTarget({ scope: ctx.scope, kind: 'run.accept', commandId: command.commandId })
      } catch {
        return { kind: 'internal' }
      }
      if (!targetResult.ok) return mapFailure(targetResult.failure, 'run') as ApplicationFailure | ReceiptConflict
      target = targetResult.value
    }
    if (target === null || !validReceiptTarget(target, 'run.accept')) return notFound('run')
    if (target.kind !== 'run.accept') return notFound('run')
    if (!commandLeases.every((lease) => usable(lease))) return notFound('run')
    const conversationLease = await authorize(
      ctx,
      'read',
      'run.accept.replay.conversation',
      `/conversations/${encodeSegment(target.conversationId)}`,
      RUN_REPLAY_CONVERSATION_FIELDS
    )
    if (conversationLease === null) return notFound('run')
    if (!usable(conversationLease) || !commandLeases.every((lease) => usable(lease))) return notFound('run')
    const runLease = await authorize(ctx, 'read', 'run.accept.replay.run', `/runs/${encodeSegment(target.runId)}`, RUN_REPLAY_FIELDS)
    if (runLease === null) return notFound('run')
    if (!usable(runLease) || !usable(conversationLease) || !commandLeases.every((lease) => usable(lease))) return notFound('run')
    let recordResult
    try {
      recordResult = await deps.access.readReceipt({
        scope: ctx.scope,
        kind: 'run.accept',
        commandId: command.commandId,
        expectedTarget: target,
      })
    } catch {
      return { kind: 'internal' }
    }
    if (!recordResult.ok) return mapFailure(recordResult.failure, 'run') as ApplicationFailure | ReceiptConflict
    if (!validReceiptRecord(recordResult.value, 'run.accept', target, ctx, command.commandId)) return { kind: 'internal' }
    if (!usable(runLease) || !usable(conversationLease) || !commandLeases.every((lease) => usable(lease))) return notFound('run')
    if (recordResult.value.receipt.requestDigest !== command.requestDigest) return { kind: 'idempotency-conflict' }
    return {
      kind: 'ok',
      value: {
        kind: 'replayed',
        receipt: { runId: target.runId, conversationId: target.conversationId },
        wakeScheduler: false,
      },
      lease: combineLeases(ctx, [...commandLeases, conversationLease, runLease]),
    }
  }

  const app: AdmissionApplication = {
    async inspectExistingRunTarget(ctx, id) {
      if (!nonEmpty(id)) return notFound('conversation')
      const lease = await authorize(ctx, 'read', 'run.accept', `/conversations/${encodeSegment(id)}/runs`, RUN_ACCEPT_FIELDS)
      if (lease === null) return notFound('conversation')
      if (!(await runTargetAccess(ctx, id))) return notFound('conversation')
      if (!usable(lease, ctx, 'run.accept', `/conversations/${encodeSegment(id)}/runs`)) return notFound('conversation')
      return { kind: 'ok', value: true, lease }
    },

    async checkRunAdmission(ctx, command) {
      const auth = await authorizeRunCommand(ctx, command)
      if (!auth.ok) return auth.failure
      if (!auth.leases.every((lease) => usable(lease))) return notFound('conversation')
      const combined = combineLeases(ctx, auth.leases)
      if (!usable(combined, ctx)) return notFound('conversation')
      return { kind: 'ok', value: true, lease: combined }
    },

    async createConversation(ctx, command) {
      if (typeof command !== 'object' || command === null) return notFound('conversation')
      if (!validDigest(command.requestDigest) || !nonEmpty(command.title) || command.title.length > 100) {
        return notFound('conversation')
      }
      if (!nonEmpty(command.commandId)) return notFound('conversation')
      const lease = await authorize(ctx, 'read', 'conversation.create', '/conversations/new', CREATE_FIELDS)
      if (lease === null || !usable(lease)) return notFound('conversation')
      let targetResult
      try {
        targetResult = await deps.access.findReceiptTarget({ scope: ctx.scope, kind: 'conversation.create', commandId: command.commandId })
      } catch {
        return { kind: 'internal' }
      }
      if (!targetResult.ok) return mapFailure(targetResult.failure, 'conversation') as ApplicationFailure | ReceiptConflict
      if (targetResult.value !== null) return replayCreate(ctx, command, lease, targetResult.value)
      if (!usable(lease, ctx, 'conversation.create', '/conversations/new')) return notFound('conversation')
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (!usable(lease, ctx, 'conversation.create', '/conversations/new')) return notFound('conversation')
        let writeResult
        try {
          writeResult = await deps.admission.createConversation({
            scope: ctx.scope,
            commandId: command.commandId,
            now: command.now,
            title: command.title,
            requestDigest: command.requestDigest,
          })
        } catch {
          return { kind: 'internal' }
        }
        if (!writeResult.ok) return mapFailure(writeResult.failure, 'conversation') as ApplicationFailure | ReceiptConflict
        if (writeResult.value.kind === 'committed') {
          if (!usable(lease, ctx, 'conversation.create', '/conversations/new')) return notFound('conversation')
          const value = writeResult.value.value
          if (
            !isPlainObject(value) ||
            !isPlainObject(value.conversation) ||
            !nonEmpty(value.conversation.id) ||
            typeof value.conversation.createdAt !== 'number' ||
            !Number.isFinite(value.conversation.createdAt) ||
            !isPlainObject(value.conversation.binding) ||
            value.conversation.binding.state !== 'bound' ||
            !isScope(value.conversation.binding.scope) ||
            !sameScope(value.conversation.binding.scope, ctx.scope)
          ) {
            return { kind: 'internal' }
          }
          return {
            kind: 'ok',
            value: {
              kind: 'committed',
              receipt: {
                conversationId: value.conversation.id,
                title: command.title,
                createdAt: value.conversation.createdAt,
              },
              wakeScheduler: false,
            },
            lease,
          }
        }
        const replay = await replayCreate(ctx, command, lease)
        if (replay.kind !== 'not-found' || attempt === 1) return replay
      }
      return { kind: 'internal' }
    },

    async acceptRun(ctx, command) {
      const auth = await authorizeRunCommand(ctx, command)
      if (!auth.ok) return auth.failure
      const commandLease = combineLeases(ctx, auth.leases)
      let targetResult
      try {
        targetResult = await deps.access.findReceiptTarget({ scope: ctx.scope, kind: 'run.accept', commandId: command.commandId })
      } catch {
        return { kind: 'internal' }
      }
      if (!targetResult.ok) return mapFailure(targetResult.failure, 'run') as ApplicationFailure | ReceiptConflict
      if (targetResult.value !== null) {
        if (!validReceiptTarget(targetResult.value, 'run.accept')) return notFound('run')
        return replayRun(ctx, command, auth.leases, targetResult.value)
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (!usable(commandLease, ctx)) return notFound('run')
        let writeResult
        try {
          writeResult = await deps.admission.acceptRun({
            scope: ctx.scope,
            commandId: command.commandId,
            target: command.target,
            text: command.text,
            request: { requestDigest: command.requestDigest },
            now: command.now,
            ...(command.routes === undefined ? {} : { routes: command.routes }),
          })
        } catch {
          return { kind: 'internal' }
        }
        if (!writeResult.ok) return mapFailure(writeResult.failure, 'run') as ApplicationFailure | ReceiptConflict
        if (writeResult.value.kind === 'archived') {
          if (!usable(commandLease, ctx)) return notFound('run')
          return { kind: 'archived' }
        }
        if (writeResult.value.kind === 'committed') {
          if (!usable(commandLease, ctx)) return notFound('run')
          const value = writeResult.value.value
          if (
            !isPlainObject(value) ||
            !isPlainObject(value.run) ||
            !nonEmpty(value.run.id) ||
            !nonEmpty(value.run.conversationId) ||
            !isScope(value.run.scope) ||
            !sameScope(value.run.scope, ctx.scope) ||
            !isPlainObject(value.conversation) ||
            !nonEmpty(value.conversation.id) ||
            value.run.conversationId !== value.conversation.id ||
            !isPlainObject(value.conversation.binding) ||
            value.conversation.binding.state !== 'bound' ||
            !isScope(value.conversation.binding.scope) ||
            !sameScope(value.conversation.binding.scope, ctx.scope)
          ) {
            return { kind: 'internal' }
          }
          return {
            kind: 'ok',
            value: {
              kind: 'committed',
              receipt: {
                runId: value.run.id,
                conversationId: value.conversation.id,
              },
              wakeScheduler: false,
            },
            lease: commandLease,
          }
        }
        const replay = await replayRun(ctx, command, auth.leases)
        if (replay.kind !== 'not-found' || attempt === 1) return replay
      }
      return { kind: 'internal' }
    },
  }
  return app
}
