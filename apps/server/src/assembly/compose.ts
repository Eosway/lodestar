import type { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import type { LifecycleGovernedSqliteStore } from '@eosway/lodestar-persistence/sqlite'
import type { FastifyInstance } from 'fastify'

import type { GovernanceHost } from '../identity.js'
import type { ServerLogger } from '../logging.js'
import { createModelService } from '../model.js'
import { createGovernedLifecycleRuntime } from './governance.js'
import type { ServerSettings } from './settings.js'

export type LoadedCapset = Awaited<ReturnType<typeof loadCapsetFromDisk>>

export interface ComposeGovernedInput {
  readonly settings: ServerSettings
  readonly store: LifecycleGovernedSqliteStore
  readonly host: GovernanceHost
  readonly logger: ServerLogger
  readonly capset: LoadedCapset
  readonly businessAttemptBindings?: import('@eosway/lodestar-control').BusinessAttemptBindingPort
  readonly identityResolver?: import('../identity.js').IdentityResolver
}

export interface GovernedComposed {
  readonly app: FastifyInstance
  readonly recoverInitial: () => Promise<void>
  readonly startRecoveryLoop: () => void
  readonly close: () => Promise<void>
}

/**
 * Private normal-startup governance composition. The caller owns the already
 * opened lifecycle store and its lock; this function never opens or closes it.
 */
export async function composeGoverned(input: ComposeGovernedInput): Promise<GovernedComposed> {
  const candidate = input as unknown as Record<string, unknown>
  for (const key of ['runtime', 'createTransport', 'streamFn', 'driver'] as const) {
    if (Object.hasOwn(candidate, key) && candidate[key] !== undefined) {
      throw new Error(`governed compose refuses override: ${key}`)
    }
  }
  const modelService = createModelService(input.settings.model)
  return createGovernedLifecycleRuntime({
    store: input.store,
    host: input.host,
    databasePath: input.settings.databasePath,
    modelService,
    capset: input.capset,
    outbound: {
      backendBaseUrl: input.settings.backendBaseUrl,
      modelBaseUrl: input.settings.model.baseUrl,
      writeToolsMode: input.settings.writeToolsMode,
    },
    logger: input.logger,
    recoveryIntervalMs: input.settings.approvalSweepMs,
    ...(input.businessAttemptBindings === undefined ? {} : { businessAttemptBindings: input.businessAttemptBindings }),
    ...(input.identityResolver === undefined ? {} : { identityResolver: input.identityResolver }),
  })
}
