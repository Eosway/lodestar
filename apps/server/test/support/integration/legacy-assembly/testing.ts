import { randomBytes } from 'node:crypto'
import { createServer as createNetServer } from 'node:net'

import type { Actor, Transport } from '@eosway/lodestar-runtime'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'

import { compose, type Composed } from './compose.js'
import { readSettings, type ServerSettings } from '../../../../src/assembly/settings.js'
import type { ServerLogger } from '../../../../src/logging.js'
import { createLogger } from '../../../../src/logging.js'
import { loadSchemas } from '../../../../src/schemas.js'
import { openRuntimeStore, type RuntimeStore, type WaitInputReplayStore } from '../../../../src/store/runtime/index.js'

export interface InProcessModelConfig {
  readonly baseUrl: string
  readonly apiKey: string
  readonly modelId: string
  readonly reasoning?: boolean
  readonly contextWindow?: number
  readonly maxTokens?: number
}

export interface InProcessLimits {
  readonly runTimeoutMs?: number
  readonly maxToolCalls?: number
  readonly contextMaxBytes?: number
  readonly approvalTtlMs?: number
  readonly approvalSweepMs?: number
  /** 周期恢复间隔；缺省 0，只做启动时一次 recover。 */
  readonly reconcileIntervalMs?: number
}

export interface InProcessOverrides {
  readonly now?: () => string
  readonly generateId?: (prefix: string) => string
  readonly createTransport?: (identity: { readonly actor: Actor; readonly authorization?: string }) => Transport
  readonly budgets?: {
    readonly transportRetries?: number
    readonly maxModelStepRetries?: number
    readonly maxCompressionAttempts?: number
  }
  readonly recoveryIntervalMs?: number
}

export interface StartInProcessRuntimeOptions {
  readonly capsetDir: string
  readonly databasePath: string
  readonly backendBaseUrl: string
  readonly model: InProcessModelConfig
  readonly writeToolsMode?: 'off' | 'on'
  readonly scopePolicy?: 'require' | 'off'
  readonly limits?: InProcessLimits
  readonly overrides?: InProcessOverrides
  readonly host?: string
  readonly port?: number
}

export interface DispatchingOperationReading {
  readonly operationId: string
  readonly argsSummary: Readonly<Record<string, unknown>> | undefined
}

export interface InProcessRuntime {
  readonly baseUrl: string
  readonly port: number
  dispatchingOperations(actorId: string, runId: string): readonly DispatchingOperationReading[]
  close(): Promise<void>
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

/** Node fetch/undici rejects these ports before sending; a random listener must avoid them. */
const FETCH_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

function isFetchBlockedPort(port: number): boolean {
  return !Number.isInteger(port) || port < 1 || port > 65535 || FETCH_BLOCKED_PORTS.has(port)
}

function requireNonBlank(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`in-process runtime requires a non-empty ${field}`)
  return value
}

function validateOptions(options: StartInProcessRuntimeOptions): void {
  if (typeof options !== 'object' || options === null) throw new Error('in-process runtime options are required')
  requireNonBlank(options.capsetDir, 'capsetDir')
  requireNonBlank(options.databasePath, 'databasePath')
  requireNonBlank(options.backendBaseUrl, 'backendBaseUrl')
  if (typeof options.model !== 'object' || options.model === null) throw new Error('in-process runtime requires a non-empty model')
  requireNonBlank(options.model.baseUrl, 'model.baseUrl')
  requireNonBlank(options.model.apiKey, 'model.apiKey')
  requireNonBlank(options.model.modelId, 'model.modelId')
  if (options.writeToolsMode !== undefined && options.writeToolsMode !== 'off' && options.writeToolsMode !== 'on') {
    throw new Error('in-process runtime writeToolsMode must be off or on')
  }
  if (options.scopePolicy !== undefined && options.scopePolicy !== 'require' && options.scopePolicy !== 'off') {
    throw new Error('in-process runtime scopePolicy must be require or off')
  }
  if (options.host !== undefined && (typeof options.host !== 'string' || !LOOPBACK_HOSTS.has(options.host))) {
    throw new Error('in-process runtime host must be one of 127.0.0.1, ::1, localhost')
  }
  if (options.port !== undefined) {
    if (typeof options.port !== 'number' || !Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
      throw new Error('in-process runtime port must be an integer between 0 and 65535')
    }
    if (options.port > 0 && isFetchBlockedPort(options.port)) {
      throw new Error(`in-process runtime requested port ${options.port} is blocked by fetch`)
    }
  }
}

function buildSettings(options: StartInProcessRuntimeOptions, host: string, requestedPort: number): ServerSettings {
  const limits = options.limits ?? {}
  const env: Record<string, string | undefined> = {
    BACKEND_BASE_URL: options.backendBaseUrl,
    CAPSET_DIR: options.capsetDir,
    MODEL_BASE_URL: options.model.baseUrl,
    MODEL_API_KEY: options.model.apiKey,
    MODEL_ID: options.model.modelId,
    HOST: host,
    PORT: requestedPort === 0 ? '8080' : String(requestedPort),
    IDENTITY_MODE: 'header',
    LODESTAR_DB_PATH: options.databasePath,
    LODESTAR_SCOPE_POLICY: options.scopePolicy ?? 'require',
    LODESTAR_WRITE_TOOLS: options.writeToolsMode ?? 'off',
    LOG_LEVEL: 'silent',
  }
  if (options.model.reasoning !== undefined) env.MODEL_REASONING = options.model.reasoning ? 'true' : 'false'
  if (options.model.contextWindow !== undefined) env.MODEL_CONTEXT_WINDOW = String(options.model.contextWindow)
  if (options.model.maxTokens !== undefined) env.MODEL_MAX_TOKENS = String(options.model.maxTokens)
  if (limits.runTimeoutMs !== undefined) env.LODESTAR_RUN_TIMEOUT_MS = String(limits.runTimeoutMs)
  if (limits.maxToolCalls !== undefined) env.LODESTAR_MAX_TOOL_CALLS = String(limits.maxToolCalls)
  if (limits.contextMaxBytes !== undefined) env.LODESTAR_CONTEXT_MAX_BYTES = String(limits.contextMaxBytes)
  if (limits.approvalTtlMs !== undefined) env.LODESTAR_APPROVAL_TTL_MS = String(limits.approvalTtlMs)
  if (limits.approvalSweepMs !== undefined) env.LODESTAR_APPROVAL_SWEEP_MS = String(limits.approvalSweepMs)
  if (limits.reconcileIntervalMs !== undefined) env.LODESTAR_RECONCILE_INTERVAL_MS = String(limits.reconcileIntervalMs)

  const parsed = readSettings(env)
  const confirmationSecret = randomBytes(32).toString('base64url')
  return {
    ...parsed.settings,
    host,
    port: requestedPort,
    identityMode: 'header',
    logLevel: 'silent',
    confirmationSecret,
    confirmationSecretState: 'configured',
    devIdentity: { id: 'in-process-runtime', permissions: [] },
  }
}

function silentLogger(): ServerLogger {
  return createLogger({ level: 'silent' })
}

function probeLoopbackPort(host: string): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createNetServer()
    const cleanup = (): void => {
      probe.off('listening', onListening)
      probe.off('error', onError)
    }
    const onError = (error: Error): void => {
      cleanup()
      rejectPort(error)
    }
    const onListening = (): void => {
      cleanup()
      const address = probe.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      probe.close((error) => (error !== undefined ? rejectPort(error) : resolvePort(port)))
    }
    probe.once('error', onError)
    probe.once('listening', onListening)
    probe.listen(0, host)
  })
}

async function findFetchSafeLoopbackPort(host: string): Promise<number> {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const port = await probeLoopbackPort(host)
    if (!isFetchBlockedPort(port)) return port
  }
  throw new Error('could not bind a loopback port outside the WHATWG fetch blocked-port list')
}

function boundPort(app: Composed['app'], fallback: number): number {
  const address = app.server.address()
  const port = typeof address === 'object' && address !== null ? address.port : fallback
  if (isFetchBlockedPort(port)) throw new Error(`in-process runtime bound a fetch-blocked port ${String(port)}`)
  return port
}

async function listenRuntime(app: Composed['app'], host: string, requestedPort: number): Promise<number> {
  if (requestedPort > 0) {
    await app.listen({ host, port: requestedPort })
    return boundPort(app, requestedPort)
  }
  let lastError: unknown
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const port = await findFetchSafeLoopbackPort(host)
    try {
      await app.listen({ host, port })
      return boundPort(app, port)
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EADDRINUSE') {
        lastError = error
        continue
      }
      throw error
    }
  }
  throw lastError ?? new Error('could not bind a fetch-safe loopback port')
}

function baseUrlFor(host: string, port: number): string {
  return `http://${host === '::1' ? '[::1]' : host}:${port}`
}

function cloneAndFreeze<T>(value: T): T {
  if (Array.isArray(value)) return Object.freeze(value.map((item) => cloneAndFreeze(item))) as T
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, key, { value: cloneAndFreeze(item), enumerable: true, writable: true, configurable: true })
    }
    return Object.freeze(out) as T
  }
  return value
}

/**
 * Starts the real server runtime in-process for embedding and evaluation.
 * The returned handle exposes only the loopback HTTP address, a minimal read-only
 * dispatching-operation view, and an idempotent close boundary.
 */
export async function startInProcessRuntime(options: StartInProcessRuntimeOptions): Promise<InProcessRuntime> {
  validateOptions(options)
  const host = options.host ?? '127.0.0.1'
  const requestedPort = options.port ?? 0
  const settings = buildSettings(options, host, requestedPort)
  const logger = silentLogger()
  let store: (RuntimeStore & WaitInputReplayStore) | undefined
  let composed: Composed | undefined

  try {
    store = openRuntimeStore(settings.databasePath, { logger })
    const capset = await loadCapsetFromDisk({ dir: options.capsetDir, schemas: loadSchemas(), dataScopePolicy: settings.scopePolicy })
    const overrides = options.overrides ?? {}
    const runtimeOverrides = {
      ...(overrides.now === undefined ? {} : { now: overrides.now }),
      ...(overrides.generateId === undefined ? {} : { generateId: overrides.generateId }),
      ...(overrides.createTransport === undefined ? {} : { createTransport: overrides.createTransport }),
      ...(overrides.budgets === undefined ? {} : { budgets: overrides.budgets }),
      recoveryIntervalMs: overrides.recoveryIntervalMs ?? options.limits?.reconcileIntervalMs ?? 0,
    }
    composed = await compose({ settings, capset, store, logger, runtime: runtimeOverrides })
    await composed.coordinator.recover()
    const port = await listenRuntime(composed.app, host, requestedPort)
    const baseUrl = baseUrlFor(host, port)
    const activeStore = store
    const activeComposed = composed
    let closed = false
    let closePromise: Promise<void> | undefined
    const close = (): Promise<void> => {
      if (closePromise === undefined) {
        closed = true
        closePromise = activeComposed.close()
      }
      return closePromise
    }
    const dispatchingOperations = (actorId: string, runId: string): readonly DispatchingOperationReading[] => {
      if (closed) throw new Error('in-process runtime is closed')
      let operations
      try {
        operations = activeStore.listOperations(actorId, runId)
      } catch {
        return Object.freeze([])
      }
      const readings: DispatchingOperationReading[] = []
      for (const operation of operations) {
        if (operation.status !== 'dispatching') continue
        readings.push(Object.freeze({ operationId: operation.id, argsSummary: cloneAndFreeze(operation.argsSummary) }))
      }
      return Object.freeze(readings)
    }
    return Object.freeze({ baseUrl, port, dispatchingOperations, close })
  } catch (error) {
    if (composed !== undefined) await composed.close().catch(() => undefined)
    else if (store !== undefined) {
      try {
        store.close()
      } catch {
        // Preserve the original startup error.
      }
    }
    throw error
  }
}
