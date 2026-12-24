import { randomUUID } from 'node:crypto'

import type { FastifyInstance } from 'fastify'
import {
  createAdmission,
  createResourceAccess,
  type AdmissionApplication,
  type AuthorityPort,
  type ClockPort,
  type ResourceAccessApplication,
} from '@eosway/lodestar-control'
import { isGovernedSqliteStore, openGovernedSqliteStore } from '@eosway/lodestar-persistence/sqlite'

import type { CapabilitiesView } from '../capabilities.js'
import { GovernedEventDelivery } from '../http/event-delivery.js'
import { createGovernedResourceDtoMapper, createGovernedResourceEndpoints, type GovernedHttpCapabilities } from '../http/resource-endpoints.js'
import { createScopedRuntimeHttpServer, type ScopedRuntimeHttpOptions } from '../http/runtime-routes.js'
import type { GovernanceHost } from '../identity.js'
import type { ServerLogger } from '../logging.js'
import type { RuntimeFaultHooks } from '../run/fault-hooks.js'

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
