import type { FastifyInstance } from 'fastify'

import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import { openLifecycleGovernedSqliteStore, type LifecycleGovernedSqliteStore } from '@eosway/lodestar-persistence/sqlite'

import { EnvError, type EnvSource } from '../env/index.js'
import { assertGovernedHost, createGovernedIdentityResolver, type GovernedHost } from '../identity.js'
import { createLogger, type ServerLogger } from '../logging.js'
import { loadSchemas } from '../schemas.js'
import { composeGoverned, type LoadedCapset } from './compose.js'
import type { ServerSettings } from './settings.js'
import { readSettings } from './settings.js'
import { createRunCredentialBindings, type RunCredentialBindings } from './run-credentials.js'
import { createGovernedOrdinaryReceiptCodec } from '../store/runtime/tool-receipt.js'

export type GovernedListenFn = (app: FastifyInstance, options: { readonly port: number; readonly host: string }) => Promise<string>

export interface StartGovernedServerOptions {
  readonly governanceHost: GovernedHost
  readonly logger?: ServerLogger
  readonly listen?: GovernedListenFn
  readonly signals?: boolean
  readonly loadCapset?: (settings: ServerSettings) => Promise<LoadedCapset>
}

export interface StartedGovernedServer {
  readonly mode: 'governed'
  readonly activePaths: readonly ['lifecycle']
  readonly app: FastifyInstance
  readonly address: string
  readonly credentials: RunCredentialBindings
  readonly close: () => Promise<void>
}

const FORBIDDEN_LEGACY_ENV = [
  'LODESTAR_RUNTIME_MODE',
  'IDENTITY_MODE',
  'TRUSTED_GATEWAY',
  'LODESTAR_DEV_ALLOW_PUBLIC',
  'ACTOR_ID',
  'ACTOR_NAME',
  'ACTOR_PERMISSIONS',
  'BACKEND_AUTHORIZATION',
  'LODESTAR_RECONCILE_INTERVAL_MS',
  'LODESTAR_RUN_TIMEOUT_MS',
  'LODESTAR_MAX_TOOL_CALLS',
  'LODESTAR_CONTEXT_MAX_BYTES',
  'LODESTAR_APPROVAL_TTL_MS',
  'LODESTAR_CONFIRMATION_SECRET',
  'LODESTAR_DB_RESET',
] as const

function rejectLegacyEnv(env: EnvSource): void {
  for (const variable of FORBIDDEN_LEGACY_ENV) {
    if (env[variable] !== undefined) {
      throw new EnvError(`governed startup refuses legacy environment variable ${variable}`, { variable })
    }
  }
}

function closeQuietly(store: { close(): void } | undefined): void {
  if (store === undefined) return
  try {
    store.close()
  } catch {
    // Closing on a failed startup must not hide the original error.
  }
}

export async function startGovernedServer(env: EnvSource, options: StartGovernedServerOptions): Promise<StartedGovernedServer> {
  if (options === undefined || options === null || typeof options !== 'object') {
    throw new Error('startGovernedServer requires options with governanceHost')
  }
  assertGovernedHost(options.governanceHost)
  rejectLegacyEnv(env)
  const parsed = readSettings(env, 'governed')
  const settings = parsed.settings
  const logger = options.logger ?? createLogger({ level: settings.logLevel })
  for (const warning of parsed.warnings) logger.warn({ dimension: 'settings' }, warning)

  const load =
    options.loadCapset ??
    ((loaded: ServerSettings) => loadCapsetFromDisk({ dir: loaded.capsetDir, schemas: loadSchemas(), dataScopePolicy: loaded.scopePolicy }))

  let store: LifecycleGovernedSqliteStore | undefined
  let composed: Awaited<ReturnType<typeof composeGoverned>> | undefined
  let credentials: RunCredentialBindings | undefined
  let signalHandlers: Array<{ readonly signal: 'SIGINT' | 'SIGTERM'; readonly handler: () => void }> = []
  let closePromise: Promise<void> | undefined
  let closed = false

  const finishClose = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise
    if (closed) return Promise.resolve()
    closed = true
    for (const entry of signalHandlers) process.removeListener(entry.signal, entry.handler)
    signalHandlers = []
    closePromise = (async () => {
      try {
        if (composed !== undefined) await composed.close()
      } finally {
        credentials?.close()
        closeQuietly(store)
      }
    })()
    return closePromise
  }

  try {
    const capset = await load(settings)
    store = openLifecycleGovernedSqliteStore(settings.databasePath, { ordinaryReceiptCodec: createGovernedOrdinaryReceiptCodec() })
    credentials = createRunCredentialBindings({ clock: options.governanceHost.clock, logger })
    const composedInput = {
      settings,
      store,
      host: options.governanceHost as never,
      logger,
      capset,
      businessAttemptBindings: credentials,
      identityResolver: createGovernedIdentityResolver(),
    }
    composed = await composeGoverned(composedInput as never)
    await composed.recoverInitial()
    const listen: GovernedListenFn = options.listen ?? ((app, listenOptions) => app.listen(listenOptions))
    const address = await listen(composed.app, { port: settings.port, host: settings.host })
    composed.startRecoveryLoop()
    logger.info({ address, runtimeMode: 'governed', host: settings.host }, 'lodestar-server listening')
    if (options.signals !== false) {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        const handler = (): void => {
          logger.info({ signal }, 'lodestar-server shutting down')
          void finishClose().catch((error: unknown) => logger.error({ err: error }, 'shutdown failed'))
        }
        signalHandlers.push({ signal, handler })
        process.once(signal, handler)
      }
    }
    return {
      mode: 'governed',
      activePaths: ['lifecycle'],
      app: composed.app,
      address,
      credentials,
      close: finishClose,
    }
  } catch (error) {
    try {
      if (composed !== undefined) await composed.close()
    } catch {
      // Preserve the startup error.
    }
    credentials?.close()
    closeQuietly(store)
    throw error
  }
}
