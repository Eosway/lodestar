import { createWaitInputSecrets } from './wait-input-secrets.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { hostname as osHostname } from 'node:os'

import type { FastifyInstance } from 'fastify'
import {
  createAdmission,
  createLifecycleApplication,
  createResumeContextLedger,
  createResourceAccess,
  type AdmissionApplication,
  type AdmissionGateToken,
  type AuthorityPort,
  type BusinessAttemptBindingPort,
  type ClockPort,
  type LifecycleOperationExecutor,
  type LifecyclePersistence,
  type LifecycleWaitCommandResult,
  type PersistenceResult,
  type RunId,
  type TrustedScope,
  type LifecycleToolDefinition,
  type ResourceAccessApplication,
  type TrustedResourceRequest,
} from '@eosway/lodestar-control'
import type { CompiledCapset } from '@eosway/lodestar-capset'
import { isGovernedSqliteStore, type LifecycleGovernedSqliteStore } from '@eosway/lodestar-persistence/sqlite'
import type { InputSubmissionView, DecisionView, CancelRunResponse } from '@eosway/lodestar-spec'
import type { GovernedHttpLifecycleCommands } from '../http/resource-endpoints.js'

import type { CapabilitiesView } from '../capabilities.js'
import {
  boundedAuthority,
  executionAuthorityFromHost,
  ownerInstanceStates,
  parseOwnerInstanceId,
  probeProcessBounded,
  readHeldDatabaseLock,
  sameDatabaseLock,
} from './governance-support.js'
import { GovernedEventDelivery } from '../http/event-delivery.js'
import { createGovernedResourceDtoMapper, createGovernedResourceEndpoints, type GovernedHttpCapabilities } from '../http/resource-endpoints.js'
import { createScopedRuntimeHttpServer, type ScopedRuntimeHttpOptions } from '../http/scoped-runtime-routes.js'
import type { GovernanceHost, IdentityErrorCode, IdentityResolver, OutboundAuthorizationInput } from '../identity.js'
import type { ServerLogger } from '../logging.js'
import type { RuntimeFaultHooks } from '../run/fault-hooks.js'
import { createPersistentPiModelExecution, type ClaimLifecycleModelGrant } from './lifecycle-driver.js'
import { createCapsetTooling } from './capset-resolver.js'
import { sha256Hex } from '../protocol/json.js'
import type { ModelService } from '../model.js'
import type { WriteToolsMode } from '../env/index.js'
import { createBusinessOutbound, pendingContextFromFact, type PendingVerificationContext } from '../outbound/business.js'
import { createControlledHttpEgress } from '../outbound/http.js'
import { createResumeIdempotencyCache, directedPrecheck, pendingVerificationWorkable } from './resume-credentials.js'
import type { RunCredentialBindings } from './run-credentials.js'
import { wireWriteTools } from '../write-tools.js'
export interface GovernedLifecycleRuntimeOptions {
  readonly businessAttemptBindings?: BusinessAttemptBindingPort
  readonly identityResolver?: IdentityResolver
}

const MODEL_REQUEST_PROOF_FIELDS = ['request.modelRef', 'request.contextDigest', 'request.toolCatalogRevision'] as const

function parseModelRequestTarget(target: string): { readonly runId: RunId; readonly attemptId: string } | undefined {
  const match = /^\/runs\/([^/]+)\/model\/attempts\/([^/]+)$/.exec(target)
  if (match === null) return undefined
  return { runId: decodeURIComponent(match[1]!) as RunId, attemptId: decodeURIComponent(match[2]!) }
}

function hasModelRequestProofFields(fieldScope: readonly string[] | undefined): boolean {
  return Array.isArray(fieldScope) && MODEL_REQUEST_PROOF_FIELDS.every((field) => fieldScope.includes(field))
}

interface ModelGrantRecord {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly attemptId: string
  readonly permissionRef: string
  readonly validUntil: number
  claimed: boolean
}

export interface ModelGrantController {
  authority(base: AuthorityPort): AuthorityPort
  readonly claimModelGrant: ClaimLifecycleModelGrant
  clear(): void
}

/** Internal normal-startup model grant registry; not re-exported from any barrel. */
export function createModelGrantController(clock: ClockPort): ModelGrantController {
  const modelGrants = new Map<string, ModelGrantRecord>()
  return {
    authority(base) {
      return {
        async authorize(request) {
          const decision = await base.authorize(request)
          if (decision.outcome === 'granted' && request.purpose === 'model' && request.action === 'model.request') {
            const target = parseModelRequestTarget(request.target)
            if (
              target !== undefined &&
              decision.scope.subjectId === request.scope.subjectId &&
              decision.scope.domainId === request.scope.domainId &&
              hasModelRequestProofFields(decision.fieldScope)
            ) {
              const now = clock.now()
              if (
                typeof decision.proofRef === 'string' &&
                decision.proofRef.length > 0 &&
                Number.isSafeInteger(decision.validUntil) &&
                decision.validUntil > now
              ) {
                const existing = modelGrants.get(target.attemptId)
                if (existing === undefined || existing.validUntil <= now) {
                  modelGrants.set(target.attemptId, {
                    scope: { subjectId: request.scope.subjectId, domainId: request.scope.domainId },
                    runId: target.runId,
                    attemptId: target.attemptId,
                    permissionRef: decision.proofRef,
                    validUntil: decision.validUntil,
                    claimed: false,
                  })
                }
              }
            }
          }
          return decision
        },
      }
    },
    claimModelGrant(input) {
      const grant = modelGrants.get(input.attemptId)
      if (grant === undefined) return undefined
      if (grant.scope.subjectId !== input.scope.subjectId || grant.scope.domainId !== input.scope.domainId) return undefined
      if (grant.runId !== input.runId) return undefined
      if (input.permissionRef !== undefined && grant.permissionRef !== input.permissionRef) return undefined
      if (grant.validUntil <= clock.now()) return undefined
      if (grant.claimed) return undefined
      grant.claimed = true
      let consumed = false
      return {
        consume() {
          if (consumed) return false
          if (grant.validUntil <= clock.now()) return false
          consumed = true
          return true
        },
        binding: {
          scope: { subjectId: grant.scope.subjectId, domainId: grant.scope.domainId },
          runId: grant.runId,
          attemptId: grant.attemptId,
          permissionRef: grant.permissionRef,
          validUntil: grant.validUntil,
        },
      }
    },
    clear() {
      modelGrants.clear()
    },
  }
}

export interface GovernedLifecycleRuntimeOptions {
  readonly store: LifecycleGovernedSqliteStore
  readonly host: GovernanceHost
  readonly databasePath: string
  readonly modelService: ModelService
  readonly capset: CompiledCapset
  readonly outbound: {
    readonly backendBaseUrl: string
    readonly modelBaseUrl: string
    readonly authorization?: (input: OutboundAuthorizationInput) => string | undefined | Promise<string | undefined>
    readonly writeToolsMode: WriteToolsMode
  }
  readonly logger?: ServerLogger
  readonly capabilities?: CapabilitiesView
  readonly heartbeatMs?: number
  readonly pollMs?: number
  readonly authorityTimeoutMs?: number
  readonly faultHooks?: RuntimeFaultHooks
  readonly recoveryIntervalMs: number
  readonly isAttemptCurrent?: (scope: { readonly subjectId: string; readonly domainId: string }, runId: string, attemptId: string) => boolean
}

export interface GovernedLifecycleRuntime {
  readonly app: FastifyInstance
  readonly delivery: GovernedEventDelivery
  recoverInitial(): Promise<void>
  startRecoveryLoop(): void
  close(): Promise<void>
}

/**
 * P01 private normal-startup governance assembly. It borrows an already-open
 * lifecycle store from bootstrap, uses the real model service, and owns only
 * the recovery/HTTP lifecycle. The caller owns the store and lock.
 */
export function createGovernedLifecycleRuntime(options: GovernedLifecycleRuntimeOptions): GovernedLifecycleRuntime {
  const candidateOptions = options as unknown as Record<string, unknown>
  for (const key of ['runtime', 'createTransport', 'streamFn', 'driver'] as const) {
    if (Object.hasOwn(candidateOptions, key) && candidateOptions[key] !== undefined) {
      throw new Error(`governed lifecycle refuses override: ${key}`)
    }
  }
  const store = options.store
  if (!isGovernedSqliteStore(store)) throw new Error('lifecycle governed SQLite brand check failed')
  const raw = store.lifecycle
  if (raw === undefined) throw new Error('lifecycle persistence port is missing')
  const rawListRecoveryScopes = raw.listRecoveryScopes
  const rawReadExpiredWaits = raw.readExpiredWaits
  if (rawListRecoveryScopes === undefined || rawReadExpiredWaits === undefined) {
    throw new Error('lifecycle persistence cannot perform initial recovery')
  }
  const currentHost = osHostname()
  const instanceId = JSON.stringify([currentHost, process.pid, randomUUID()])
  ownerInstanceStates.set(instanceId, 'active')
  const heldLock = readHeldDatabaseLock(options.databasePath)
  let stopped = false
  const defaultOwnerLiveness: import('@eosway/lodestar-control').ExecutionInstancePort = {
    async isActive(ownerInstanceId: string): Promise<boolean> {
      const parsed = parseOwnerInstanceId(ownerInstanceId)
      if (parsed === undefined) return true
      if (parsed.hostname !== currentHost) return true
      if (parsed.pid === process.pid && ownerInstanceStates.get(ownerInstanceId) === 'drained') return false
      if (stopped || heldLock === undefined) return true
      if (heldLock.hostname !== currentHost || heldLock.pid !== process.pid) return true
      const currentLock = readHeldDatabaseLock(options.databasePath)
      if (currentLock === undefined || !sameDatabaseLock(currentLock, heldLock)) return true
      const probe = await probeProcessBounded(parsed.pid)
      if (probe !== 'dead') return true
      if (parsed.pid === process.pid) return true
      return false
    },
  }

  const timeoutMs = Math.min(1000, Math.max(1, Math.trunc(options.authorityTimeoutMs ?? 1000)))
  const clock = options.host.clock
  const bounded = boundedAuthority(options.host.authority, timeoutMs)
  const grantController = createModelGrantController(clock)
  const authority: AuthorityPort = grantController.authority(bounded)
  const claimModelGrant: ClaimLifecycleModelGrant = grantController.claimModelGrant

  const initialRecoveryContext = new AsyncLocalStorage<{ active: boolean }>()
  const checkInitialRead = <T>(method: string, strict: boolean, result: PersistenceResult<T>): PersistenceResult<T> => {
    if (strict && !result.ok) throw new Error(`initial recovery ${method} failed: ${result.failure.kind}`)
    return result
  }
  const listRecoveryScopes: NonNullable<LifecyclePersistence['listRecoveryScopes']> = async () => {
    const token = initialRecoveryContext.getStore()
    const result = await rawListRecoveryScopes.call(raw)
    const strict = token?.active === true
    return checkInitialRead('listRecoveryScopes', strict, result)
  }
  const readExpiredWaits: NonNullable<LifecyclePersistence['readExpiredWaits']> = async (input) => {
    const token = initialRecoveryContext.getStore()
    const result = await rawReadExpiredWaits.call(raw, input)
    const strict = token?.active === true
    return checkInitialRead('readExpiredWaits', strict, result)
  }
  const readRecoveryPage: LifecyclePersistence['readRecoveryPage'] = async (input) => {
    const token = initialRecoveryContext.getStore()
    const result = await raw.readRecoveryPage(input)
    const strict = token?.active === true
    return checkInitialRead('readRecoveryPage', strict, result)
  }
  const pendingVerificationContexts = new Map<string, PendingVerificationContext>()
  const readPendingVerificationPage: LifecyclePersistence['readPendingVerificationPage'] = async (input) => {
    const token = initialRecoveryContext.getStore()
    const result = await raw.readPendingVerificationPage(input)
    if (result.ok) {
      for (const item of result.value) {
        if (pendingVerificationContexts.size >= 1024) pendingVerificationContexts.clear()
        pendingVerificationContexts.set(item.dispatchId, pendingContextFromFact(input.scope, item))
      }
    }
    const strict = token?.active === true
    return checkInitialRead('readPendingVerificationPage', strict, result)
  }
  const readLifecycleRunState: LifecyclePersistence['readLifecycleRunState'] = async (input) => {
    const token = initialRecoveryContext.getStore()
    const result = await raw.readLifecycleRunState(input)
    const strict = token?.active === true
    return checkInitialRead('readLifecycleRunState', strict && !result.ok && result.failure.kind === 'storage-failure', result)
  }
  const strictLifecycle: LifecyclePersistence & {
    readonly listRecoveryScopes: NonNullable<LifecyclePersistence['listRecoveryScopes']>
    readonly readExpiredWaits: NonNullable<LifecyclePersistence['readExpiredWaits']>
  } = {
    ...raw,
    listRecoveryScopes,
    readExpiredWaits,
    readRecoveryPage,
    readPendingVerificationPage,
    readLifecycleRunState,
  }

  const resourceAccess: ResourceAccessApplication = createResourceAccess({
    authority,
    clock,
    access: { readResourceAccess: (input) => store.access.readResourceAccess(input) },
    conversations: store.conversations,
    runs: store.runs,
    internal: store.internal,
  })
  const admission: AdmissionApplication = createAdmission({
    authority,
    clock,
    access: store.access,
    admission: store.admission,
  })
  type BindingHooks = BusinessAttemptBindingPort & {
    bind?(scope: TrustedScope, runId: RunId, authorization: string): void
    resolve?(input: {
      readonly scope: TrustedScope
      readonly runId: RunId | string
      readonly purpose?: 'business-read' | 'confirmed-write' | 'bound-read'
      readonly attemptId: string
    }): string | undefined
    onRunTerminal?(scope: TrustedScope, runId: RunId, status?: 'completed' | 'failed' | 'cancelled', qualifiedDispatchIds?: readonly string[]): void
    recordRejection?(input: {
      readonly scope: TrustedScope
      readonly runId: RunId
      readonly purpose?: 'business-read' | 'confirmed-write' | 'bound-read'
      readonly attemptId?: string
      readonly dispatchId?: string
      readonly operationId?: string
    }): boolean | void
    invalidate?(scope?: TrustedScope, runId?: RunId): void
    close?(): void
  }
  const businessAttemptBindings = options.businessAttemptBindings
  if (businessAttemptBindings === undefined) {
    throw new Error('business_attempt_bindings_required')
  }
  const formSecrets = createWaitInputSecrets(() => clock.now())
  const runCredentials = businessAttemptBindings as BindingHooks & Partial<RunCredentialBindings>
  const identityResolver = options.identityResolver
  const resumeIdempotency = createResumeIdempotencyCache({ now: () => clock.now() })
  const wire = wireWriteTools(options.capset, options.outbound.writeToolsMode, { logger: options.logger })
  const tooling = createCapsetTooling({ capset: options.capset, registry: wire.registry })
  const definitions: readonly LifecycleToolDefinition[] = tooling.definitions
  const egress = createControlledHttpEgress({
    baseUrl: options.outbound.backendBaseUrl,
    authorization: (input) => {
      if (input.purpose !== 'business-read' && input.purpose !== 'confirmed-write' && input.purpose !== 'bound-read') return undefined
      if (input.runId === undefined) return undefined
      if (typeof runCredentials.resolve !== 'function') return undefined
      return runCredentials.resolve({
        scope: input.scope,
        runId: input.runId,
        purpose: input.purpose,
        attemptId: input.attemptId,
      })
    },
    clock,
  })
  const business = createBusinessOutbound({
    tooling,
    lifecycle: strictLifecycle,
    egress,
    clock,
    pendingVerification: (dispatchId) => pendingVerificationContexts.get(dispatchId),
    attemptCredentials: businessAttemptBindings,
    formSecrets,
    recordAuthorizationRejected: (input) => {
      if (typeof runCredentials.recordRejection === 'function') {
        runCredentials.recordRejection(input)
      }
    },
  })
  const modelExecution = createPersistentPiModelExecution({
    definitions,
    clock,
    redactFormSecret: formSecrets.redact,
    modelService: options.modelService,
    claimModelGrant,
    modelOutbound: { baseUrl: options.outbound.modelBaseUrl, clock },
    preview: {
      literals: formSecrets.preview,
      offer: ({ scope, runId }, attemptId, frame) => {
        delivery.offer(scope, runId, attemptId, frame)
      },
      observe(binding, eventSequence, invalidate) {
        const { scope, runId, permissionRef, validUntil } = binding
        const stopCommits = store.subscribeRunCommits({ scope, runId }, (lastSeq) => {
          if (lastSeq > eventSequence) invalidate()
        })
        try {
          const stopModelProof = options.host.observeInvalidation?.({ scope, runId, proofRef: permissionRef }, invalidate)
          const timer = setTimeout(invalidate, Math.min(2_147_483_647, validUntil - clock.now()))
          timer.unref()
          return () => {
            clearTimeout(timer)
            try {
              stopModelProof?.()
            } finally {
              stopCommits()
            }
          }
        } catch (error) {
          stopCommits()
          throw error
        }
      },
    },
  })
  const operationExecutor: LifecycleOperationExecutor = business.operationExecutor
  const resumeLedger = createResumeContextLedger()
  const lifecycleApp = createLifecycleApplication({
    clock,
    sha256Hex,
    authority,
    lifecycle: strictLifecycle,
    scheduler: strictLifecycle,
    interaction: strictLifecycle,
    authorization: strictLifecycle,
    modelExecution,
    operationExecutor,
    resolver: tooling.resolver,
    definitions,
    capsetRef: 'lifecycle',
    ...(executionAuthorityFromHost(options.host) === undefined ? {} : { executionAuthority: executionAuthorityFromHost(options.host) }),
    confirmedWrite: business.confirmedWrite,
    boundRead: business.boundRead,
    instanceId,
    secretInputs: formSecrets,
    executionInstances: defaultOwnerLiveness,
    notifications: {
      async notifyCommitted() {},
      async notifyTerminal(notification) {
        modelExecution.closePreview(notification)
        formSecrets.clear(notification)
        if (typeof runCredentials.onRunTerminal !== 'function') return
        const dispatchIds: string[] = []
        const seen = new Set<string>()
        let afterDispatchId: string | undefined
        for (let page = 0; page < 2048; page += 1) {
          const result = await strictLifecycle.readPendingVerificationPage({
            scope: notification.scope,
            ...(afterDispatchId === undefined ? {} : { afterDispatchId }),
            limit: 50,
          })
          if (!result.ok) break
          for (const item of result.value) {
            if (item.runId !== notification.runId || seen.has(item.dispatchId)) continue
            seen.add(item.dispatchId)
            if (pendingVerificationWorkable(item, clock.now())) dispatchIds.push(item.dispatchId)
          }
          if (result.value.length < 50) break
          const last = result.value[result.value.length - 1]
          if (last === undefined || last.dispatchId === afterDispatchId) break
          afterDispatchId = last.dispatchId
        }
        runCredentials.onRunTerminal(notification.scope, notification.runId, notification.status, dispatchIds)
      },
    },
    businessAttemptBindings,
    ledger: resumeLedger,
  })

  let draining = false
  let closed = false
  const serverGates = new Map<string, AdmissionGateToken>()
  const requestAuthorizations = new WeakMap<object, string>()
  let gateSequence = 0
  class AdmissionGateBusyError extends Error {
    readonly kind = 'busy'
    constructor() {
      super('admission_gate_busy')
    }
  }
  const gateKey = (scope: TrustedScope, runId: string): string => `${scope.subjectId}\u0000${scope.domainId}\u0000${runId}`
  const beginAdmissionGate = (scope: TrustedScope, runId: RunId): AdmissionGateToken => {
    if (closed || draining) throw new AdmissionGateBusyError()
    const key = gateKey(scope, runId)
    if (serverGates.has(key)) throw new AdmissionGateBusyError()
    gateSequence += 1
    const token = `gate_${gateSequence}_${randomUUID()}` as AdmissionGateToken
    if (!lifecycleApp.registerAdmissionGate(scope, runId, token)) throw new AdmissionGateBusyError()
    serverGates.set(key, token)
    return token
  }
  const endAdmissionGate = (scope: TrustedScope, runId: RunId, token: AdmissionGateToken): void => {
    const key = gateKey(scope, runId)
    if (serverGates.get(key) === token) serverGates.delete(key)
    lifecycleApp.releaseAdmissionGate(scope, runId, token)
    lifecycleApp.drainPendingWake(scope, runId)
  }
  const authorizationFor = (ctx: TrustedResourceRequest): string | undefined => requestAuthorizations.get(ctx as object)
  const publishCredential = (scope: TrustedScope, runId: RunId, ctx: TrustedResourceRequest): void => {
    const authorization = authorizationFor(ctx)
    if (authorization === undefined) return
    if (typeof runCredentials.bind === 'function') runCredentials.bind(scope, runId, authorization)
  }
  let recoveryTimer: ReturnType<typeof setInterval> | undefined
  let recoveryTask: Promise<void> | undefined
  let initialRecovery: Promise<void> | undefined
  const knownScopes = new Map<string, TrustedScope>()
  const scopeKey = (scope: TrustedScope): string => `${scope.subjectId}\u0000${scope.domainId}`

  const cleanupVerificationBindings = async (): Promise<void> => {
    if (closed) return
    const readCleanup = strictLifecycle.readVerificationCleanupFact
    const collect = runCredentials.verificationCleanupReferences
    const retire = runCredentials.retireVerificationCleanupReferences
    if (typeof readCleanup !== 'function' || typeof collect !== 'function' || typeof retire !== 'function') return
    const references = collect.call(runCredentials)
    if (references.length === 0) return
    const groups = new Map<
      string,
      {
        readonly scope: TrustedScope
        readonly runId: RunId
        readonly dispatchId: string
        readonly references: Array<(typeof references)[number]>
      }
    >()
    for (const reference of references) {
      const key = `${reference.scope.subjectId}\u0000${reference.scope.domainId}\u0000${reference.runId}\u0000${reference.dispatchId}`
      const existing = groups.get(key)
      if (existing === undefined) {
        groups.set(key, {
          scope: reference.scope,
          runId: reference.runId,
          dispatchId: reference.dispatchId,
          references: [reference],
        })
      } else {
        existing.references.push(reference)
      }
    }
    for (const group of groups.values()) {
      if (closed) return
      let result: Awaited<ReturnType<typeof readCleanup>>
      try {
        result = await readCleanup.call(strictLifecycle, {
          scope: group.scope,
          runId: group.runId,
          dispatchId: group.dispatchId as never,
        })
      } catch {
        continue
      }
      if (closed) return
      if (!result.ok || result.value === null) continue
      const fact = result.value
      const now = clock.now()
      const terminal =
        fact.attempts >= fact.maxAttempts ||
        now >= fact.verificationDeadline ||
        (fact.callConclusion !== undefined && fact.callConclusion !== 'unknown') ||
        fact.operationOutcomeKind === 'succeeded' ||
        fact.operationOutcomeKind === 'failed'
      if (!terminal) continue
      try {
        retire.call(runCredentials, group.scope, group.runId, group.dispatchId as never, group.references)
      } catch {
        // Cleanup retirement must not fail the recovery pass.
      }
    }
  }
  const recoverOnce = async (): Promise<void> => {
    await cleanupVerificationBindings()
    if (closed) return
    const discovered = await strictLifecycle.listRecoveryScopes()
    if (discovered.ok) {
      for (const scope of discovered.value) {
        knownScopes.set(scopeKey(scope), { subjectId: scope.subjectId, domainId: scope.domainId })
      }
    }
    for (const scope of knownScopes.values()) {
      await lifecycleApp.driveFromRecovery(scope)
    }
  }
  const recoverInitial = (): Promise<void> => {
    if (initialRecovery === undefined) {
      const token = { active: true }
      initialRecovery = initialRecoveryContext.run(token, async () => {
        try {
          await recoverOnce()
        } finally {
          token.active = false
        }
      })
    }
    return initialRecovery
  }
  const startRecovery = (): Promise<void> => {
    if (recoveryTask !== undefined) return recoveryTask
    const task = recoverOnce()
    recoveryTask = task
    void task.then(
      () => {
        if (recoveryTask === task) recoveryTask = undefined
      },
      () => {
        if (recoveryTask === task) recoveryTask = undefined
      }
    )
    return task
  }
  const periodicRecovery = (): void => {
    if (closed) return
    void startRecovery().catch(() => {
      options.logger?.warn({ dimension: 'recovery', trigger: 'periodic' }, '周期恢复扫描失败')
    })
  }
  const startRecoveryLoop = (): void => {
    if (recoveryTimer !== undefined || closed) return
    const intervalMs = options.recoveryIntervalMs
    if (!(intervalMs > 0)) return
    recoveryTimer = setInterval(periodicRecovery, intervalMs)
    recoveryTimer.unref?.()
  }

  const requestWaitWake = (ctx: TrustedResourceRequest, runId: RunId, token: AdmissionGateToken, value: LifecycleWaitCommandResult): void => {
    if (value.kind === 'committed' && value.resolve.nextWait === undefined && value.wakeScheduler !== false && ctx.isCurrent()) {
      lifecycleApp.requestWake(ctx.scope, runId, token, ctx)
    }
  }
  const lifecycleCommands: GovernedHttpLifecycleCommands & {
    resumeCredentials(
      ctx: TrustedResourceRequest,
      input: { readonly runId: RunId; readonly commandId: string }
    ): Promise<
      | { readonly kind: 'ok'; readonly value: { readonly runId: string; readonly accepted: true } }
      | { readonly kind: 'not-found'; readonly resource: 'run' }
      | { readonly kind: 'conflict'; readonly code: 'run_not_resumable' }
      | { readonly kind: 'internal' }
    >
  } = {
    submitRun: async (ctx, command) => {
      if (closed || draining) throw new AdmissionGateBusyError()
      const result = await admission.acceptRun(ctx, command)
      if (result.kind !== 'ok') return result
      const runId = result.value.receipt.runId
      if (result.value.kind === 'replayed') {
        if (closed || draining || !ctx.isCurrent()) return result
        const token = beginAdmissionGate(ctx.scope, runId)
        try {
          // Replayed admission never publishes credentials or requests a wake.
        } finally {
          endAdmissionGate(ctx.scope, runId, token)
        }
        return result
      }
      if (closed || draining || !ctx.isCurrent()) return result
      const token = beginAdmissionGate(ctx.scope, runId)
      try {
        publishCredential(ctx.scope, runId, ctx)
        lifecycleApp.requestWake(ctx.scope, runId, token, ctx)
        void lifecycleApp.drive(ctx.scope, runId, ctx).catch(() => {})
      } finally {
        endAdmissionGate(ctx.scope, runId, token)
      }
      return result
    },
    submitWaitInput: async (ctx, input) => {
      const runId = input.runId as RunId
      const token = beginAdmissionGate(ctx.scope, runId)
      try {
        const result = await lifecycleApp.submitWaitInput(ctx, input)
        if (result.kind !== 'ok') {
          if (result.kind === 'not-found') return { kind: 'not-found', resource: result.resource }
          if (result.kind === 'conflict') return { kind: 'conflict', code: result.code as never }
          return { kind: 'internal' }
        }
        const value = result.value
        if (value.kind === 'committed' && ctx.isCurrent()) publishCredential(ctx.scope, runId, ctx)
        requestWaitWake(ctx, runId, token, value)
        const view: InputSubmissionView = {
          id: `inp_${input.commandId}`,
          waitId: value.waitId,
          operationId: value.operationId,
          inputVersion: value.inputVersion,
          operationStatus: value.operationStatus as InputSubmissionView['operationStatus'],
          submittedAt: value.submittedAt,
          submittedBy: value.submittedBy,
        }
        return { kind: 'ok', value: view, created: value.kind === 'committed' }
      } finally {
        endAdmissionGate(ctx.scope, runId, token)
      }
    },
    decideWait: async (ctx, input) => {
      const runId = input.runId as RunId
      const token = beginAdmissionGate(ctx.scope, runId)
      try {
        const result = await lifecycleApp.decideWait(ctx, input)
        if (result.kind !== 'ok') {
          if (result.kind === 'not-found') return { kind: 'not-found', resource: result.resource }
          if (result.kind === 'conflict') return { kind: 'conflict', code: result.code as never }
          return { kind: 'internal' }
        }
        const value = result.value
        if (value.kind === 'committed' && ctx.isCurrent()) publishCredential(ctx.scope, runId, ctx)
        requestWaitWake(ctx, runId, token, value)
        const view: DecisionView = {
          id: value.decisionId ?? `dec_${input.commandId}`,
          waitId: value.waitId,
          operationId: value.operationId,
          inputVersion: input.inputVersion,
          action: value.action ?? input.decision,
          actorId: value.actorId ?? input.actorId,
          decidedAt: value.submittedAt,
        }
        return { kind: 'ok', value: view, created: value.kind === 'committed' }
      } finally {
        endAdmissionGate(ctx.scope, runId, token)
      }
    },
    cancelRun: async (ctx, input) => {
      const runId = input.runId as RunId
      const token = beginAdmissionGate(ctx.scope, runId)
      try {
        const result = await lifecycleApp.cancelRun(ctx, input)
        if (result.kind !== 'ok') {
          if (result.kind === 'not-found') return { kind: 'not-found', resource: 'run' }
          if (result.kind === 'conflict') return { kind: 'conflict', code: result.code as never }
          return { kind: 'internal' }
        }
        modelExecution.closePreview({ scope: ctx.scope, runId })
        formSecrets.clear({ scope: ctx.scope, runId })
        const view: CancelRunResponse = {
          runId: result.value.runId,
          accepted: true,
          cancelRequestedAt: result.value.cancelRequestedAt,
        }
        return { kind: 'ok', value: view }
      } finally {
        endAdmissionGate(ctx.scope, runId, token)
      }
    },
    reauthorizeRun: async (ctx, input) => {
      const runId = input.runId as RunId
      const token = beginAdmissionGate(ctx.scope, runId)
      try {
        const result = await lifecycleApp.reauthorize(ctx, input)
        if (result.kind === 'not-found') return { kind: 'not-found', resource: 'run' }
        if (result.kind === 'conflict') return { kind: 'conflict', code: result.code }
        if (result.kind === 'authorization_revoked') return { kind: 'authorization-revoked' }
        if (result.kind === 'authorization_unavailable') return { kind: 'authorization-unavailable' }
        if (result.kind !== 'accepted') return { kind: 'internal' }
        if (result.replayed !== true && ctx.isCurrent()) publishCredential(ctx.scope, runId, ctx)
        if (result.replayed !== true && result.wakeScheduler !== false && ctx.isCurrent()) {
          lifecycleApp.requestWake(ctx.scope, runId, token, ctx)
        }
        return {
          kind: 'ok',
          value: {
            runId: result.value.runId,
            blockId: result.value.blockId,
            requestRevision: result.value.requestRevision,
            acceptedRevision: result.value.acceptedRevision,
            deadline: result.value.deadline,
          },
          wakeScheduler: result.wakeScheduler,
        }
      } finally {
        endAdmissionGate(ctx.scope, runId, token)
      }
    },
    resumeCredentials: async (ctx, input) => {
      if (!ctx.isCurrent()) return { kind: 'not-found', resource: 'run' }
      const runId = input.runId as RunId
      const token = beginAdmissionGate(ctx.scope, runId)
      try {
        const cached = resumeIdempotency.get(ctx.scope, runId, 'resume-credentials', input.commandId)
        if (cached !== undefined) return { kind: 'ok', value: { runId, accepted: true as const } }
        const eligible = await directedPrecheck({
          lifecycle: strictLifecycle,
          clock,
          scope: ctx.scope,
          runId,
        })
        if (!ctx.isCurrent()) return { kind: 'not-found', resource: 'run' }
        if (eligible.kind === 'not-found') return { kind: 'not-found', resource: 'run' }
        if (eligible.kind === 'not-resumable') return { kind: 'conflict', code: 'run_not_resumable' }
        publishCredential(ctx.scope, runId, ctx)
        lifecycleApp.requestWake(ctx.scope, runId, token, ctx, eligible.verifyDispatches)
        resumeIdempotency.set(ctx.scope, runId, 'resume-credentials', input.commandId, { runId, accepted: true })
        return { kind: 'ok', value: { runId, accepted: true as const } }
      } finally {
        endAdmissionGate(ctx.scope, runId, token)
      }
    },
  }
  const capabilities: GovernedHttpCapabilities = Object.freeze({
    listConversations: resourceAccess.listConversations,
    readConversationDetail: resourceAccess.readConversationDetail,
    inspectConversationPatch: resourceAccess.inspectConversationPatch,
    renameConversation: resourceAccess.renameConversation,
    archiveConversation: resourceAccess.archiveConversation,
    authorizeEntries: resourceAccess.authorizeEntries,
    readEntries: resourceAccess.readEntries,
    readRunDetail: resourceAccess.readRunDetail,
    readRunSnapshot: resourceAccess.readRunSnapshot,
    listRunWaits: resourceAccess.listRunWaits,
    inspectWaitInput: resourceAccess.inspectWaitInput,
    inspectWaitDecision: resourceAccess.inspectWaitDecision,
    inspectRunCancel: resourceAccess.inspectRunCancel,
    authorizeRunReauthorize: resourceAccess.authorizeRunReauthorize,
    authorizeCapabilities: resourceAccess.authorizeCapabilities,
    checkEventStream: resourceAccess.checkEventStream,
    readRunEvents: resourceAccess.readRunEvents,
    authorizeEventDelivery: resourceAccess.authorizeEventDelivery,
    inspectExistingRunTarget: admission.inspectExistingRunTarget,
    checkRunAdmission: admission.checkRunAdmission,
    createConversation: admission.createConversation,
    lifecycleCommands,
  })
  const mapper = createGovernedResourceDtoMapper(options.capabilities ?? wire.capabilities)
  const endpoints = createGovernedResourceEndpoints({
    resolveTrustedRequest: async (request, signal) => {
      const trackLifecycleCurrent = (scope: TrustedScope, context: TrustedResourceRequest, rawAuthorization: string | undefined) => {
        const wrapped: TrustedResourceRequest = {
          ...context,
          isCurrent: () => {
            let current: boolean
            try {
              current = !closed && context.isCurrent()
            } catch {
              current = false
            }
            if (!current && !closed && typeof runCredentials.invalidate === 'function') {
              runCredentials.invalidate(scope)
            }
            return current
          },
        }
        if (rawAuthorization !== undefined) requestAuthorizations.set(wrapped as object, rawAuthorization)
        return { kind: 'trusted' as const, context: wrapped }
      }
      if (identityResolver !== undefined) {
        try {
          const identity = identityResolver.resolve(request.raw)
          const scope: TrustedScope = {
            subjectId: identity.actor.id as never,
            domainId: 'default' as never,
          }
          knownScopes.set(scopeKey(scope), scope)
          return trackLifecycleCurrent(
            scope,
            {
              scope,
              authorizationRef: `header-user:${encodeURIComponent(identity.actor.id)}` as never,
              isCurrent: () => !closed,
            },
            identity.authorization
          )
        } catch (error) {
          const candidate = typeof error === 'object' && error !== null && 'code' in error ? (error as { readonly code: unknown }).code : undefined
          const code: IdentityErrorCode =
            candidate === 'missing_identity' || candidate === 'missing_credential' || candidate === 'missing_permissions' || candidate === 'invalid_identity'
              ? candidate
              : 'invalid_identity'
          return { kind: 'identity-error', code }
        }
      }
      const resolved = await options.host.resolveTrustedRequest(request, signal)
      if (resolved.kind === 'trusted') {
        knownScopes.set(scopeKey(resolved.context.scope), resolved.context.scope)
        const rawHeader = request.raw.headers.authorization
        const rawAuthorization = typeof rawHeader === 'string' && rawHeader.trim().length > 0 ? rawHeader : undefined
        return trackLifecycleCurrent(resolved.context.scope, resolved.context, rawAuthorization)
      }
      return resolved
    },
    capabilities,
    mapper,
    now: () => clock.now(),
    newCommandId: () => `cmd_${randomUUID()}`,
  })
  const observeInvalidation = options.host.observeInvalidation
  const wrappedHost: GovernanceHost = {
    ...options.host,
    observeInvalidation(input, listener) {
      const subscribe = observeInvalidation
      if (subscribe === undefined) return () => {}
      return subscribe(input, () => {
        // This observer closes a subscription proof. If it also clears existing
        // run literals, stop their previews before changing the redaction inputs.
        formSecrets.invalidate(input.scope, input.runId, modelExecution.closePreview)
        if (typeof runCredentials.invalidate === 'function') runCredentials.invalidate(input.scope, input.runId)
        lifecycleApp.revokeResumeContext(input.scope, input.runId)
        if (input.runId !== undefined) {
          void lifecycleApp.drive(input.scope, input.runId).catch(() => {})
        }
        listener()
      })
    },
  }
  const delivery = new GovernedEventDelivery({
    authorityTimeoutMs: timeoutMs,
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    isAttemptCurrent: options.isAttemptCurrent ?? modelExecution.isAttemptCurrent,
    observeInvalidation: (input, listener) => wrappedHost.observeInvalidation(input, listener),
    observeRunCommits: (input, listener) =>
      store.subscribeRunCommits(input, (lastSeq) => {
        listener(lastSeq)
      }),
  })
  const httpOptions: ScopedRuntimeHttpOptions = {
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.faultHooks === undefined ? {} : { faultHooks: options.faultHooks }),
    now: () => clock.now(),
  }
  const app = createScopedRuntimeHttpServer(endpoints, delivery, httpOptions)
  app.addHook('preHandler', async (request, reply) => {
    const mutating = request.method === 'POST' || request.method === 'PATCH'
    if (mutating) {
      if (draining) return reply.code(503).send()
    }
  })

  let closePromise: Promise<void> | undefined
  const close = async (): Promise<void> => {
    if (closePromise !== undefined) return closePromise
    closePromise = (async () => {
      draining = true
      closed = true
      if (recoveryTimer !== undefined) {
        clearInterval(recoveryTimer)
        recoveryTimer = undefined
      }
      modelExecution.closePreviews()
      delivery.clear()
      lifecycleApp.close()
      const httpClosing = app.close()
      const drainingWork = (async () => {
        if (initialRecovery !== undefined) await Promise.allSettled([initialRecovery])
        if (recoveryTask !== undefined) await Promise.allSettled([recoveryTask])
        const drain = lifecycleApp.drain?.()
        if (drain !== undefined) await drain
        const settled = lifecycleApp.whenSettled?.()
        if (settled !== undefined) await settled
        const release = lifecycleApp.releaseOwners?.()
        if (release !== undefined) await release
        if (lifecycleApp.hasActiveOwners?.() === true) throw new Error('governed owners remain active')
      })()
      try {
        await Promise.all([httpClosing, drainingWork])
      } finally {
        serverGates.clear()
        formSecrets.close()
        if (typeof runCredentials.close === 'function') runCredentials.close()
        grantController.clear()
        knownScopes.clear()
        pendingVerificationContexts.clear()
        stopped = true
        ownerInstanceStates.set(instanceId, 'drained')
      }
    })()
    return closePromise
  }

  return { app, delivery, recoverInitial, startRecoveryLoop, close }
}
