import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { hostname as osHostname } from 'node:os'
import { resolve as resolvePath } from 'node:path'

import type { FastifyInstance } from 'fastify'
import {
  createAdmission,
  createLifecycleApplication,
  createResumeContextLedger,
  createResourceAccess,
  type AdmissionApplication,
  type AuthorityPort,
  type ClockPort,
  type LifecycleModelExecutionPort,
  type LifecycleOperationExecutor,
  type LifecyclePersistence,
  type PersistenceResult,
  type RunId,
  type TrustedScope,
  type LifecycleToolDefinition,
  type ResourceAccessApplication,
} from '@eosway/lodestar-control'
import type { CapabilityResolver } from '@eosway/lodestar-control'
import type { CompiledCapset } from '@eosway/lodestar-runtime'
import {
  isGovernedSqliteStore,
  lockPathFor,
  openGovernedSqliteStore,
  openLifecycleGovernedSqliteStore,
  type LifecycleGovernedSqliteStore,
} from '@eosway/lodestar-persistence/sqlite'
import type { InputSubmissionView, DecisionView, CancelRunResponse } from '@eosway/lodestar-spec'
import type { GovernedHttpLifecycleCommands } from '../http/resource-endpoints.js'

import type { CapabilitiesView } from '../capabilities.js'
import { GovernedEventDelivery } from '../http/event-delivery.js'
import { createGovernedResourceDtoMapper, createGovernedResourceEndpoints, type GovernedHttpCapabilities } from '../http/resource-endpoints.js'
import { createScopedRuntimeHttpServer, type ScopedRuntimeHttpOptions } from '../http/runtime-routes.js'
import type { GovernanceHost, OutboundAuthorizationInput } from '../identity.js'
import type { ServerLogger } from '../logging.js'
import type { RuntimeFaultHooks } from '../run/fault-hooks.js'
import {
  createLifecycleModelExecution,
  createPersistentPiModelExecution,
  type ClaimLifecycleModelGrant,
  type LifecycleSyntheticModel,
} from './lifecycle-driver.js'
import { createCapsetTooling } from './capset-resolver.js'
import { sha256Hex } from '../store/runtime/helpers.js'
import type { ModelService } from '../model.js'
import type { WriteToolsMode } from '../env/index.js'
import { createBusinessOutbound, pendingContextFromFact, type PendingVerificationContext } from '../outbound/business.js'
import { createControlledHttpEgress } from '../outbound/http.js'
import { wireWriteTools } from '../write-tools.js'

const OWNER_LIVENESS_TIMEOUT_MS = 100
const ownerInstanceStates = new Map<string, 'active' | 'drained'>()

interface OwnerInstanceTuple {
  readonly hostname: string
  readonly pid: number
  readonly nonce: string
}

interface HeldDatabaseLock {
  readonly hostname: string
  readonly pid: number
  readonly startedAt: string
}

type OwnerProbe = 'alive' | 'dead' | 'unknown'

function parseOwnerInstanceId(value: string): OwnerInstanceTuple | undefined {
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length !== 3) return undefined
    const [hostname, pid, nonce] = parsed
    if (typeof hostname !== 'string' || hostname.length === 0) return undefined
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined
    if (typeof nonce !== 'string' || nonce.length === 0) return undefined
    return { hostname, pid, nonce }
  } catch {
    return undefined
  }
}

function readHeldDatabaseLock(dbPath: string): HeldDatabaseLock | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPathFor(resolvePath(dbPath)), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const info = parsed as { readonly hostname?: unknown; readonly pid?: unknown; readonly startedAt?: unknown }
    if (typeof info.hostname !== 'string' || typeof info.pid !== 'number' || typeof info.startedAt !== 'string') return undefined
    return { hostname: info.hostname, pid: info.pid, startedAt: info.startedAt }
  } catch {
    return undefined
  }
}

function sameDatabaseLock(left: HeldDatabaseLock, right: HeldDatabaseLock): boolean {
  return left.hostname === right.hostname && left.pid === right.pid && left.startedAt === right.startedAt
}

async function probeProcess(pid: number): Promise<OwnerProbe> {
  try {
    await Promise.resolve().then(() => process.kill(pid, 0))
    return 'alive'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ESRCH') return 'dead'
    if (code === 'EPERM') return 'alive'
    return 'unknown'
  }
}

async function probeProcessBounded(pid: number): Promise<OwnerProbe> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      probeProcess(pid),
      new Promise<OwnerProbe>((resolve) => {
        timer = setTimeout(() => resolve('unknown'), OWNER_LIVENESS_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const executionAuthorityFromHost = (host: GovernanceHost): import('@eosway/lodestar-control').RunExecutionAuthorityPort | undefined => {
  if (typeof host.authorizeRunExecution !== 'function') return undefined
  return {
    async authorizeRunExecution(input) {
      try {
        return await host.authorizeRunExecution!(input)
      } catch {
        return { outcome: 'unavailable', scope: input.scope, runId: input.runId, reason: 'authority-error' }
      }
    },
  }
}

export interface GovernanceAssemblyOptions {
  readonly dbPath: string
  readonly host: GovernanceHost
  readonly logger?: boolean | ServerLogger
  readonly capabilities?: CapabilitiesView
  readonly heartbeatMs?: number
  readonly pollMs?: number
  readonly authorityTimeoutMs?: number
  readonly faultHooks?: RuntimeFaultHooks
  /** Test-only publisher/attempt hooks; 20 has no production publisher. */
  readonly isAttemptCurrent?: (scope: { readonly subjectId: string; readonly domainId: string }, runId: string, attemptId: string) => boolean
}

export interface GovernanceAssembly {
  readonly app: FastifyInstance
  readonly delivery: GovernedEventDelivery
  /** Idempotent close of HTTP server, delivery and the governed SQLite store/lock. */
  close(): Promise<void>
}

function boundedAuthority(authority: AuthorityPort, timeoutMs: number): AuthorityPort {
  return {
    async authorize(request) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const pending = Promise.resolve()
          .then(() => authority.authorize(request))
          .catch(() => ({ outcome: 'unverifiable' as const, reason: 'authority-failure' }))
        return await Promise.race([
          pending,
          new Promise<{ outcome: 'unverifiable'; reason: string }>((resolve) => {
            timer = setTimeout(() => resolve({ outcome: 'unverifiable', reason: 'authority-timeout' }), Math.max(1, timeoutMs))
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}

/**
 * Private P02-20 governance assembly. This is the only server module that
 * value-imports @eosway/lodestar-control; it holds the SQLite close
 * responsibility and hands HTTP only a whitelist of named control methods.
 */
export function createGovernanceAssembly(options: GovernanceAssemblyOptions): GovernanceAssembly {
  const store = openGovernedSqliteStore(options.dbPath)
  try {
    if (!isGovernedSqliteStore(store)) throw new Error('governed SQLite brand check failed')
    const timeoutMs = Math.min(1000, Math.max(1, Math.trunc(options.authorityTimeoutMs ?? 1000)))
    const authority = boundedAuthority(options.host.authority, timeoutMs)
    const clock: ClockPort = options.host.clock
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
    })
    const mapper = createGovernedResourceDtoMapper(options.capabilities)
    const endpoints = createGovernedResourceEndpoints({
      resolveTrustedRequest: (request, signal) => options.host.resolveTrustedRequest(request, signal),
      capabilities,
      mapper,
      now: () => clock.now(),
      newCommandId: () => `cmd_${randomUUID()}`,
    })
    const delivery = new GovernedEventDelivery({
      authorityTimeoutMs: timeoutMs,
      ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
      ...(options.isAttemptCurrent === undefined ? {} : { isAttemptCurrent: options.isAttemptCurrent }),
      observeInvalidation: (input, listener) => options.host.observeInvalidation(input, listener),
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
    let closed = false
    const close = async (): Promise<void> => {
      if (closed) return
      closed = true
      delivery.clear()
      try {
        await app.close()
      } finally {
        store.close()
      }
    }
    app.addHook('onClose', async () => {
      delivery.clear()
      store.close()
    })
    return { app, delivery, close }
  } catch (error) {
    store.close()
    throw error
  }
}

export interface LifecycleGovernanceAssemblyOptions extends GovernanceAssemblyOptions {
  readonly syntheticModel: LifecycleSyntheticModel
  readonly definitions?: readonly LifecycleToolDefinition[]
  readonly syntheticCapabilities?: unknown
  readonly syntheticOutbound?: unknown
  readonly resolver?: import('@eosway/lodestar-control').CapabilityResolver
  /**
   * Explicit synthetic capability registry. When present it is the only
   * source of preparable contracts: a declared tool whose exact
   * `(capabilityRef, capabilityRevision)` is not registered resolves to
   * `missing` and the run stops without any plan or outbound. When absent the
   * registry is derived from `definitions` with the explicit
   * `operation-result` evidence rule.
   */
  readonly capabilityContracts?: readonly SyntheticCapabilityContract[]
  readonly executionInstances?: import('@eosway/lodestar-control').ExecutionInstancePort
  readonly recoveryIntervalMs?: number
  readonly instanceId?: string
}

export interface SyntheticCapabilityContract {
  readonly capabilityRef: string
  readonly capabilityRevision: string
  readonly bindingRevision: string
  readonly preparableFields?: readonly string[]
  readonly confirmationRequired?: boolean
  readonly evidenceRule?: import('@eosway/lodestar-control').CapabilityResolution['evidenceRule']
}

export interface LifecycleGovernanceAssembly extends GovernanceAssembly {
  readonly resumeAuthorization: import('@eosway/lodestar-control').LifecycleApplication['resumeAuthorization']
  readonly mintResumeContext: import('@eosway/lodestar-control').LifecycleApplication['mintResumeContext']
  readonly lifecycle: import('@eosway/lodestar-control').LifecycleApplication
}

interface RegisteredCapabilityContract {
  readonly capabilityRef: string
  readonly capabilityRevision: string
  readonly bindingRevision: string
  readonly preparableFields: readonly string[]
  readonly confirmationRequired: boolean
  readonly evidenceRule: import('@eosway/lodestar-control').CapabilityResolution['evidenceRule']
}

function nonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function registeredContract(candidate: SyntheticCapabilityContract): RegisteredCapabilityContract | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined
  if (!nonEmptyText(candidate.capabilityRef) || !nonEmptyText(candidate.capabilityRevision) || !nonEmptyText(candidate.bindingRevision)) {
    return undefined
  }
  const fields = candidate.preparableFields === undefined ? ['arguments'] : candidate.preparableFields
  if (!Array.isArray(fields) || fields.length === 0 || !fields.every(nonEmptyText) || new Set(fields).size !== fields.length) {
    return undefined
  }
  const confirmationRequired = candidate.confirmationRequired === undefined ? false : candidate.confirmationRequired
  if (typeof confirmationRequired !== 'boolean') return undefined
  const evidenceRule = candidate.evidenceRule === undefined ? ({ kind: 'operation-result' } as const) : candidate.evidenceRule
  if (typeof evidenceRule !== 'object' || evidenceRule === null) return undefined
  if (evidenceRule.kind === 'operation-result') {
    // explicit synthetic operation-result evidence rule
  } else if (!(evidenceRule.kind === 'bound-read' && nonEmptyText(evidenceRule.readCapabilityRef))) {
    return undefined
  }
  return {
    capabilityRef: candidate.capabilityRef,
    capabilityRevision: candidate.capabilityRevision,
    bindingRevision: candidate.bindingRevision,
    preparableFields: [...fields],
    confirmationRequired,
    evidenceRule,
  }
}

function contractKey(capabilityRef: string, capabilityRevision: string): string {
  return `${capabilityRef}\u0000${capabilityRevision}`
}

function sameContract(left: RegisteredCapabilityContract, right: RegisteredCapabilityContract): boolean {
  return (
    left.capabilityRef === right.capabilityRef &&
    left.capabilityRevision === right.capabilityRevision &&
    left.bindingRevision === right.bindingRevision &&
    left.confirmationRequired === right.confirmationRequired &&
    left.preparableFields.length === right.preparableFields.length &&
    left.preparableFields.every((field, index) => field === right.preparableFields[index]) &&
    left.evidenceRule.kind === right.evidenceRule.kind &&
    (left.evidenceRule.kind !== 'bound-read' ||
      (right.evidenceRule.kind === 'bound-read' && left.evidenceRule.readCapabilityRef === right.evidenceRule.readCapabilityRef))
  )
}

/**
 * Fail-closed synthetic capability resolver. Only an exact registered
 * contract resolves; missing configuration, revision drift or an ambiguous
 * duplicate never produces a resolution. Malformed registry entries are
 * dropped instead of being guessed.
 */
function syntheticCapabilityResolver(
  definitions: readonly LifecycleToolDefinition[],
  declared: readonly SyntheticCapabilityContract[] | undefined
): CapabilityResolver {
  const entries = new Map<string, RegisteredCapabilityContract | 'ambiguous'>()
  const knownRefs = new Set<string>()
  const register = (candidate: SyntheticCapabilityContract): void => {
    const contract = registeredContract(candidate)
    if (contract === undefined) return
    const key = contractKey(contract.capabilityRef, contract.capabilityRevision)
    knownRefs.add(contract.capabilityRef)
    const existing = entries.get(key)
    if (existing === undefined) {
      entries.set(key, contract)
      return
    }
    if (existing === 'ambiguous') return
    if (!sameContract(existing, contract)) entries.set(key, 'ambiguous')
  }
  if (declared !== undefined) {
    for (const candidate of declared) register(candidate)
  } else {
    for (const definition of definitions) {
      register({
        capabilityRef: definition.capabilityRef,
        capabilityRevision: definition.capabilityRevision,
        bindingRevision: definition.bindingRevision,
        preparableFields: definition.inputFields !== undefined && definition.inputFields.length > 0 ? [...definition.inputFields] : ['arguments'],
        confirmationRequired: definition.confirmation === true,
        evidenceRule: { kind: 'operation-result' },
      })
    }
  }
  return {
    async resolve(request) {
      const entry = entries.get(contractKey(request.capabilityRef, request.capabilityRevision))
      if (entry === 'ambiguous') return { outcome: 'incompatible', reason: 'ambiguous-capability-contract' }
      if (entry === undefined) {
        return knownRefs.has(request.capabilityRef) ? { outcome: 'incompatible', reason: 'capability-revision-mismatch' } : { outcome: 'missing' }
      }
      return {
        outcome: 'resolved',
        value: {
          capabilityRef: request.capabilityRef,
          revision: request.capabilityRevision,
          preparableFields: [...entry.preparableFields],
          confirmationRequired: entry.confirmationRequired,
          requestMapping: {
            bindingRevision: entry.bindingRevision,
            normalizedInputDigest: request.inputDigest,
          },
          evidenceRule: entry.evidenceRule,
        },
      }
    },
  }
}

/**
 * P02-30 private lifecycle assembly. It opens the fixed v2 SQLite format,
 * composes the synthetic driver/ports and exposes the same 14 governed HTTP
 * routes with named lifecycle commands.
 */
export async function createLifecycleGovernanceAssembly(options: LifecycleGovernanceAssemblyOptions): Promise<LifecycleGovernanceAssembly> {
  const store = openLifecycleGovernedSqliteStore(options.dbPath)
  const currentHost = osHostname()
  const instanceId = options.instanceId ?? JSON.stringify([currentHost, process.pid, randomUUID()])
  const generatedInstanceId = options.instanceId === undefined
  let ownerInstanceRegistered = false
  try {
    let closed = false
    let storeClosed = false
    if (!isGovernedSqliteStore(store)) throw new Error('lifecycle governed SQLite brand check failed')
    if (store.lifecycle === undefined) throw new Error('lifecycle persistence port is missing')
    const heldLock = readHeldDatabaseLock(options.dbPath)
    const defaultOwnerLiveness: import('@eosway/lodestar-control').ExecutionInstancePort = {
      async isActive(ownerInstanceId: string): Promise<boolean> {
        const parsed = parseOwnerInstanceId(ownerInstanceId)
        if (parsed === undefined) return true
        if (parsed.hostname !== currentHost) return true
        if (parsed.pid === process.pid && ownerInstanceStates.get(ownerInstanceId) === 'drained') return false
        if (storeClosed || heldLock === undefined) return true
        if (heldLock.hostname !== currentHost || heldLock.pid !== process.pid) return true
        const currentLock = readHeldDatabaseLock(options.dbPath)
        if (currentLock === undefined || !sameDatabaseLock(currentLock, heldLock)) return true
        const probe = await probeProcessBounded(parsed.pid)
        if (probe !== 'dead') return true
        if (parsed.pid === process.pid) return true
        return false
      },
    }
    if (generatedInstanceId) {
      ownerInstanceStates.set(instanceId, 'active')
      ownerInstanceRegistered = true
    }
    const timeoutMs = Math.min(1000, Math.max(1, Math.trunc(options.authorityTimeoutMs ?? 1000)))
    const authority = boundedAuthority(options.host.authority, timeoutMs)
    const clock: ClockPort = options.host.clock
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
    const definitions = options.definitions ?? []
    const modelExecution: LifecycleModelExecutionPort = createLifecycleModelExecution({
      definitions,
      syntheticModel: options.syntheticModel,
    })
    const operationExecutor: LifecycleOperationExecutor = {
      async execute(input) {
        const synthetic = options.syntheticCapabilities as { readonly execute?: LifecycleOperationExecutor['execute'] } | undefined
        if (synthetic?.execute !== undefined) return synthetic.execute(input)
        return { kind: 'succeeded', text: `ok:${input.toolName}`, isError: false, truncated: false }
      },
    }
    const resumeLedger = createResumeContextLedger()
    const outbound = options.syntheticOutbound as
      | {
          readonly confirmedWrite?: import('@eosway/lodestar-control').ConfirmedWritePort
          readonly boundRead?: import('@eosway/lodestar-control').BoundReadPort
        }
      | undefined
    const lifecycleApp = createLifecycleApplication({
      clock,
      sha256Hex,
      authority,
      lifecycle: store.lifecycle,
      scheduler: store.lifecycle,
      interaction: store.lifecycle,
      authorization: store.lifecycle,
      modelExecution,
      operationExecutor,
      resolver: options.resolver ?? syntheticCapabilityResolver(definitions, options.capabilityContracts),
      definitions,
      capsetRef: 'lifecycle',
      ...(executionAuthorityFromHost(options.host) === undefined ? {} : { executionAuthority: executionAuthorityFromHost(options.host) }),
      ...(outbound?.confirmedWrite === undefined ? {} : { confirmedWrite: outbound.confirmedWrite }),
      ...(outbound?.boundRead === undefined ? {} : { boundRead: outbound.boundRead }),
      instanceId,
      executionInstances: options.executionInstances ?? defaultOwnerLiveness,
      notifications: {
        async notifyCommitted() {},
      },
      ledger: resumeLedger,
    })
    const knownScopes = new Map<string, { readonly subjectId: string; readonly domainId: string }>()
    const observeInvalidation = options.host.observeInvalidation
    const wrappedHost: GovernanceHost = {
      ...options.host,
      observeInvalidation(input, listener) {
        return observeInvalidation(input, () => {
          lifecycleApp.revokeResumeContext(input.scope, input.runId)
          if (input.runId !== undefined) {
            void lifecycleApp.drive(input.scope, input.runId).catch(() => {})
          }
          listener()
        })
      },
    }
    const lifecycleCommands: GovernedHttpLifecycleCommands = {
      submitRun: async (ctx, command) => {
        const result = await admission.acceptRun(ctx, command)
        if (result.kind === 'ok') {
          const runId = result.value.receipt.runId
          if (ctx.isCurrent()) {
            void lifecycleApp.drive(ctx.scope, runId).catch(() => {})
          }
        }
        return result
      },
      submitWaitInput: async (ctx, input) => {
        const result = await lifecycleApp.submitWaitInput(ctx, input)
        if (result.kind !== 'ok') {
          if (result.kind === 'not-found') return { kind: 'not-found', resource: result.resource }
          if (result.kind === 'conflict') return { kind: 'conflict', code: result.code as never }
          return { kind: 'internal' }
        }
        const value = result.value
        const view: InputSubmissionView = {
          id: `inp_${input.commandId}`,
          waitId: value.waitId,
          operationId: value.operationId,
          inputVersion: value.inputVersion,
          operationStatus: value.operationStatus as InputSubmissionView['operationStatus'],
          submittedAt: value.submittedAt,
          submittedBy: value.submittedBy,
        }
        return { kind: 'ok', value: view, created: result.value.kind === 'committed' }
      },
      decideWait: async (ctx, input) => {
        const result = await lifecycleApp.decideWait(ctx, input)
        if (result.kind !== 'ok') {
          if (result.kind === 'not-found') return { kind: 'not-found', resource: result.resource }
          if (result.kind === 'conflict') return { kind: 'conflict', code: result.code as never }
          return { kind: 'internal' }
        }
        const value = result.value
        const view: DecisionView = {
          id: value.decisionId ?? `dec_${input.commandId}`,
          waitId: value.waitId,
          operationId: value.operationId,
          inputVersion: input.inputVersion,
          action: value.action ?? input.decision,
          actorId: value.actorId ?? input.actorId,
          decidedAt: value.submittedAt,
        }
        return { kind: 'ok', value: view, created: result.value.kind === 'committed' }
      },
      cancelRun: async (ctx, input) => {
        const result = await lifecycleApp.cancelRun(ctx, input)
        if (result.kind !== 'ok') {
          if (result.kind === 'not-found') return { kind: 'not-found', resource: 'run' }
          if (result.kind === 'conflict') return { kind: 'conflict', code: result.code as never }
          return { kind: 'internal' }
        }
        const view: CancelRunResponse = {
          runId: result.value.runId,
          accepted: true,
          cancelRequestedAt: result.value.cancelRequestedAt,
        }
        return { kind: 'ok', value: view }
      },
      reauthorizeRun: async (ctx, input) => {
        const result = await lifecycleApp.reauthorize(ctx, input)
        if (result.kind === 'not-found') return { kind: 'not-found', resource: 'run' }
        if (result.kind === 'conflict') return { kind: 'conflict', code: result.code }
        if (result.kind === 'authorization_revoked') return { kind: 'authorization-revoked' }
        if (result.kind === 'authorization_unavailable') return { kind: 'authorization-unavailable' }
        if (result.kind !== 'accepted') return { kind: 'internal' }
        if (result.wakeScheduler && ctx.isCurrent()) {
          void lifecycleApp.drive(ctx.scope, input.runId, ctx).catch(() => {})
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
    const mapper = createGovernedResourceDtoMapper(options.capabilities)
    const endpoints = createGovernedResourceEndpoints({
      resolveTrustedRequest: async (request, signal) => {
        const resolved = await options.host.resolveTrustedRequest(request, signal)
        if (resolved.kind === 'trusted') {
          knownScopes.set(`${resolved.context.scope.subjectId}\u0000${resolved.context.scope.domainId}`, resolved.context.scope)
          const context = resolved.context
          return {
            kind: 'trusted' as const,
            context: {
              ...context,
              isCurrent: () => !closed && context.isCurrent(),
            },
          }
        }
        return resolved
      },
      capabilities,
      mapper,
      now: () => clock.now(),
      newCommandId: () => `cmd_${randomUUID()}`,
    })
    const delivery = new GovernedEventDelivery({
      authorityTimeoutMs: timeoutMs,
      ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
      ...(options.isAttemptCurrent === undefined ? {} : { isAttemptCurrent: options.isAttemptCurrent }),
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
    let timer: ReturnType<typeof setInterval> | undefined
    let recovering = false
    let recoveryTask: Promise<void> | undefined
    let shutdownDrain: Promise<PromiseSettledResult<unknown>[]> | undefined
    const drainBounded = async (): Promise<void> => {
      const pending: Promise<unknown>[] = []
      if (recoveryTask !== undefined) pending.push(recoveryTask)
      const drain = lifecycleApp.drain?.()
      if (drain !== undefined) pending.push(drain)
      if (pending.length === 0) return
      const settled = Promise.allSettled(pending)
      shutdownDrain = settled
      void settled.then(() => {
        shutdownDrain = undefined
      })
      await Promise.race([settled, new Promise<void>((resolve) => setTimeout(resolve, 1_000))])
    }
    const recoveryOnce = async (): Promise<void> => {
      if (recovering) return
      recovering = true
      try {
        if (store.lifecycle.listRecoveryScopes !== undefined) {
          const discovered = await store.lifecycle.listRecoveryScopes()
          if (discovered.ok) {
            for (const scope of discovered.value) {
              knownScopes.set(`${scope.subjectId}\u0000${scope.domainId}`, scope)
            }
          }
        }
        for (const scope of knownScopes.values()) {
          await lifecycleApp.driveFromRecovery(scope)
        }
      } catch {
        // recovery failures are isolated from the server lifecycle
      } finally {
        recovering = false
      }
    }
    const startRecovery = (): Promise<void> => {
      if (recoveryTask !== undefined) return recoveryTask
      const task = recoveryOnce()
      recoveryTask = task
      void task.finally(() => {
        if (recoveryTask === task) recoveryTask = undefined
      })
      return task
    }
    const interval = options.recoveryIntervalMs
    if (interval !== undefined && interval > 0) {
      timer = setInterval(
        () => {
          void startRecovery()
        },
        Math.max(1, Math.trunc(interval))
      )
      timer.unref?.()
    }
    void startRecovery()
    let shutdownTask: Promise<void> | undefined
    let closeTask: Promise<void> | undefined
    let actualDone = false
    let serverClosed = false
    let finishTask: Promise<void> | undefined
    let finishWaitFor: Promise<void> | undefined
    let finishWaitTask: Promise<void> | undefined
    let stopIdleConnectionClose: (() => void) | undefined
    const closeStore = (): void => {
      if (storeClosed) return
      storeClosed = true
      store.close()
    }
    const finish = (): Promise<void> => {
      if (storeClosed) return Promise.resolve()
      if (finishTask !== undefined) return finishTask
      finishTask = (async () => {
        try {
          await shutdownDrain
          if (lifecycleApp.hasPending?.() === true) {
            const settled = lifecycleApp.whenSettled?.()
            if (settled !== undefined) await settled
          }
          const release = lifecycleApp.releaseOwners?.()
          if (release !== undefined) await release
          if (lifecycleApp.hasActiveOwners?.() === true) return
          closeStore()
          if (ownerInstanceRegistered) ownerInstanceStates.set(instanceId, 'drained')
        } catch {
          return
        } finally {
          if (!storeClosed) finishTask = undefined
        }
      })()
      return finishTask
    }
    const finishAfterDrain = async (): Promise<void> => {
      if (shutdownDrain !== undefined || lifecycleApp.hasPending?.() === true) {
        void finish()
        return
      }
      await finish()
    }
    const beginClose = (): void => {
      closed = true
      if (timer !== undefined) clearInterval(timer)
      delivery.clear()
    }
    const startIdleConnectionClose = (): (() => void) => {
      if (stopIdleConnectionClose !== undefined) return stopIdleConnectionClose
      const idleTimer = setInterval(() => {
        try {
          app.server.closeIdleConnections?.()
        } catch {
          // server may already be closed
        }
      }, 20)
      idleTimer.unref?.()
      stopIdleConnectionClose = () => {
        clearInterval(idleTimer)
        stopIdleConnectionClose = undefined
      }
      return stopIdleConnectionClose
    }
    const waitBounded = (task: Promise<void>): Promise<void> =>
      new Promise<void>((resolve) => {
        let settled = false
        const done = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(done, 1_000)
        timer.unref?.()
        void task.then(done, done)
      })
    const finishBounded = (): Promise<void> => {
      const task = finish()
      if (finishWaitFor === task && finishWaitTask !== undefined) return finishWaitTask
      const waited = waitBounded(task)
      finishWaitFor = task
      finishWaitTask = waited
      const clear = (): void => {
        if (finishWaitFor === task) {
          finishWaitFor = undefined
          finishWaitTask = undefined
        }
      }
      void task.then(clear, clear)
      return waited
    }
    const startShutdown = (mode: 'explicit' | 'onClose'): Promise<void> => {
      if (shutdownTask !== undefined) return shutdownTask
      const stopIdle = startIdleConnectionClose()
      const task =
        mode === 'onClose'
          ? (() => {
              serverClosed = true
              lifecycleApp.close()
              const managed = drainBounded()
              return (async () => {
                await managed
                await finishAfterDrain()
              })()
            })()
          : (() => {
              const serverClosing = app.close().catch(() => undefined)
              void serverClosing.then(() => {
                serverClosed = true
              })
              lifecycleApp.close()
              const managed = drainBounded()
              return (async () => {
                await serverClosing
                serverClosed = true
                await managed
                await finishAfterDrain()
              })()
            })()
      shutdownTask = task
        .catch(() => undefined)
        .finally(() => {
          stopIdle()
          actualDone = true
        })
      closeTask = waitBounded(shutdownTask)
      return shutdownTask
    }
    const close = async (): Promise<void> => {
      if (!closed) {
        beginClose()
        startShutdown('explicit')
        await closeTask
        return
      }
      if (closeTask !== undefined && !actualDone) {
        await closeTask
        return
      }
      if (!storeClosed && serverClosed && lifecycleApp.hasPending?.() !== true) await finishBounded()
    }
    app.addHook('onClose', async () => {
      if (closed) return
      beginClose()
      await startShutdown('onClose')
    })
    return {
      app,
      delivery,
      close,
      lifecycle: lifecycleApp,
      resumeAuthorization: async (ctx, command) => {
        const result = await lifecycleApp.resumeAuthorization(ctx, command)
        if (result.kind === 'ok' && result.value.wakeScheduler) {
          void lifecycleApp.drive(ctx.scope, command.runId).catch(() => {})
        }
        return result
      },
      mintResumeContext: lifecycleApp.mintResumeContext,
    }
  } catch (error) {
    store.close()
    if (ownerInstanceRegistered) ownerInstanceStates.delete(instanceId)
    throw error
  }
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
  const wire = wireWriteTools(options.capset, options.outbound.writeToolsMode, { logger: options.logger })
  const tooling = createCapsetTooling({ capset: options.capset, registry: wire.registry })
  const definitions: readonly LifecycleToolDefinition[] = tooling.definitions
  const egress = createControlledHttpEgress({
    baseUrl: options.outbound.backendBaseUrl,
    ...(options.outbound.authorization === undefined ? {} : { authorization: options.outbound.authorization }),
    clock,
  })
  const business = createBusinessOutbound({
    tooling,
    lifecycle: strictLifecycle,
    egress,
    clock,
    pendingVerification: (dispatchId) => pendingVerificationContexts.get(dispatchId),
  })
  const modelExecution: LifecycleModelExecutionPort = createPersistentPiModelExecution({
    definitions,
    modelService: options.modelService,
    claimModelGrant,
    modelOutbound: { baseUrl: options.outbound.modelBaseUrl, clock },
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
    executionInstances: defaultOwnerLiveness,
    notifications: {
      async notifyCommitted() {},
    },
    ledger: resumeLedger,
  })

  let draining = false
  let closed = false
  let recoveryTimer: ReturnType<typeof setInterval> | undefined
  let recoveryTask: Promise<void> | undefined
  let initialRecovery: Promise<void> | undefined
  const knownScopes = new Map<string, TrustedScope>()
  const scopeKey = (scope: TrustedScope): string => `${scope.subjectId}\u0000${scope.domainId}`

  const recoverOnce = async (): Promise<void> => {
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

  const lifecycleCommands: GovernedHttpLifecycleCommands = {
    submitRun: async (ctx, command) => {
      const result = await admission.acceptRun(ctx, command)
      if (result.kind === 'ok') {
        const runId = result.value.receipt.runId
        if (result.value.kind === 'committed' && ctx.isCurrent()) {
          void lifecycleApp.drive(ctx.scope, runId, ctx).catch(() => {})
        }
      }
      return result
    },
    submitWaitInput: async (ctx, input) => {
      const result = await lifecycleApp.submitWaitInput(ctx, input)
      if (result.kind !== 'ok') {
        if (result.kind === 'not-found') return { kind: 'not-found', resource: result.resource }
        if (result.kind === 'conflict') return { kind: 'conflict', code: result.code as never }
        return { kind: 'internal' }
      }
      const value = result.value
      const view: InputSubmissionView = {
        id: `inp_${input.commandId}`,
        waitId: value.waitId,
        operationId: value.operationId,
        inputVersion: value.inputVersion,
        operationStatus: value.operationStatus as InputSubmissionView['operationStatus'],
        submittedAt: value.submittedAt,
        submittedBy: value.submittedBy,
      }
      return { kind: 'ok', value: view, created: result.value.kind === 'committed' }
    },
    decideWait: async (ctx, input) => {
      const result = await lifecycleApp.decideWait(ctx, input)
      if (result.kind !== 'ok') {
        if (result.kind === 'not-found') return { kind: 'not-found', resource: result.resource }
        if (result.kind === 'conflict') return { kind: 'conflict', code: result.code as never }
        return { kind: 'internal' }
      }
      const value = result.value
      const view: DecisionView = {
        id: value.decisionId ?? `dec_${input.commandId}`,
        waitId: value.waitId,
        operationId: value.operationId,
        inputVersion: input.inputVersion,
        action: value.action ?? input.decision,
        actorId: value.actorId ?? input.actorId,
        decidedAt: value.submittedAt,
      }
      return { kind: 'ok', value: view, created: result.value.kind === 'committed' }
    },
    cancelRun: async (ctx, input) => {
      const result = await lifecycleApp.cancelRun(ctx, input)
      if (result.kind !== 'ok') {
        if (result.kind === 'not-found') return { kind: 'not-found', resource: 'run' }
        if (result.kind === 'conflict') return { kind: 'conflict', code: result.code as never }
        return { kind: 'internal' }
      }
      const view: CancelRunResponse = {
        runId: result.value.runId,
        accepted: true,
        cancelRequestedAt: result.value.cancelRequestedAt,
      }
      return { kind: 'ok', value: view }
    },
    reauthorizeRun: async (ctx, input) => {
      const result = await lifecycleApp.reauthorize(ctx, input)
      if (result.kind === 'not-found') return { kind: 'not-found', resource: 'run' }
      if (result.kind === 'conflict') return { kind: 'conflict', code: result.code }
      if (result.kind === 'authorization_revoked') return { kind: 'authorization-revoked' }
      if (result.kind === 'authorization_unavailable') return { kind: 'authorization-unavailable' }
      if (result.kind !== 'accepted') return { kind: 'internal' }
      if (result.wakeScheduler && ctx.isCurrent()) {
        void lifecycleApp.drive(ctx.scope, input.runId, ctx).catch(() => {})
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
  const mapper = createGovernedResourceDtoMapper(options.capabilities)
  const endpoints = createGovernedResourceEndpoints({
    resolveTrustedRequest: async (request, signal) => {
      const resolved = await options.host.resolveTrustedRequest(request, signal)
      if (resolved.kind === 'trusted') {
        knownScopes.set(scopeKey(resolved.context.scope), resolved.context.scope)
        const context = resolved.context
        return {
          kind: 'trusted' as const,
          context: {
            ...context,
            isCurrent: () => !closed && context.isCurrent(),
          },
        }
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
      return observeInvalidation(input, () => {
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
    ...(options.isAttemptCurrent === undefined ? {} : { isAttemptCurrent: options.isAttemptCurrent }),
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
