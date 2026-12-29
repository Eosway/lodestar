import type { Writable } from 'node:stream'

import { CapsetLoadError } from '@eosway/lodestar-capset'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import { openLifecycleGovernedSqliteStore, type LifecycleGovernedSqliteStore } from '@eosway/lodestar-persistence/sqlite'
import type { FastifyInstance } from 'fastify'

import { DatabaseLockedError } from '../../../../src/db-lock.js'
import { databaseLocation, EnvError, type EnvSource } from '../../../../src/env/index.js'
import { exitProcess } from '../../../../src/exit.js'
import type { GovernanceHost } from '../../../../src/identity.js'
import { createLogger, type ServerLogger } from '../../../../src/logging.js'
import { loadSchemas } from '../../../../src/schemas.js'
import { scopeLog } from '../../../../src/scope-policy.js'
import { openRuntimeStore, type RuntimeStore, type WaitInputReplayStore } from '../../../../src/store/runtime/index.js'
import { composeGoverned, type GovernedComposed } from '../../../../src/assembly/compose.js'
import { compose, type Composed, type LoadedCapset } from './compose.js'
import { createRunCredentialBindings } from '../../../../src/assembly/run-credentials.js'
import { readSettings, type ParsedSettings, type ServerSettings } from '../../../../src/assembly/settings.js'

type RuntimeSettings = ParsedSettings['settings']

/** 监听实现：测试注入假实现，生产用 fastify 自己的。 */
export type ListenFn = (app: FastifyInstance, options: { readonly port: number; readonly host: string }) => Promise<string>

export interface BootstrapDeps {
  readonly logger?: ServerLogger
  readonly listen?: ListenFn
  /** 注入装载结果：启动链路的测试不该依赖磁盘上的 capset 夹具。 */
  readonly loadCapset?: (settings: ServerSettings) => Promise<LoadedCapset>
  /** 注入运行时仓储工厂（W5c 不再构造旧仓储实现，也不接收 runtime 覆盖）。 */
  readonly openStore?: (databasePath: string) => RuntimeStore & WaitInputReplayStore
  /** 测试里关掉信号注册：`process.once` 会挂住句柄。 */
  readonly signals?: boolean
}

export interface GovernedBootstrapDeps {
  readonly logger?: ServerLogger
  readonly listen?: ListenFn
  readonly signals?: boolean
  readonly loadCapset?: (settings: ServerSettings) => Promise<LoadedCapset>
  readonly governed: { readonly governanceHost?: GovernanceHost }
}

export interface Bootstrapped {
  readonly composed: Composed
  readonly address: string
  readonly close: () => Promise<void>
}

export interface GovernedBootstrapped {
  readonly mode: 'governed'
  readonly activePaths: readonly ['lifecycle']
  readonly address: string
  readonly close: () => Promise<void>
}

function missingGovernanceHost(): EnvError {
  return new EnvError('LODESTAR_RUNTIME_MODE=governed 需要可信 GovernanceHost', { variable: 'LODESTAR_RUNTIME_MODE' })
}

/**
 * 启动边界：解析模式 → ordinary 走原 runtime 仓储/coordinator，governed 走唯一 lifecycle store。
 *
 * ordinary 只使用 runtime_* 表；治理分支由 bootstrap 独占唯一 store 与锁，恢复成功后才 listen。
 */
export function bootstrap(env: EnvSource, deps?: BootstrapDeps): Promise<Bootstrapped>
export function bootstrap(env: EnvSource, deps: GovernedBootstrapDeps): Promise<GovernedBootstrapped>
export async function bootstrap(env: EnvSource, deps: BootstrapDeps | GovernedBootstrapDeps = {}): Promise<Bootstrapped | GovernedBootstrapped> {
  const parsed = readSettings(env)
  const { settings } = parsed
  if (deps.logger === undefined) {
    deps = { ...deps, logger: createLogger({ level: settings.logLevel }) }
  }
  const logger = deps.logger as ServerLogger
  for (const warning of parsed.warnings) logger.warn({ dimension: 'settings' }, warning)

  if (settings.runtimeMode === 'ordinary') return startOrdinary(settings, deps)
  const host = 'governed' in deps ? deps.governed.governanceHost : undefined
  if (host === undefined) throw missingGovernanceHost()
  return startGoverned(settings, host, deps)
}

async function startOrdinary(settings: RuntimeSettings, deps: BootstrapDeps | GovernedBootstrapDeps): Promise<Bootstrapped> {
  const ordinaryDeps = deps as BootstrapDeps
  const logger = ordinaryDeps.logger ?? createLogger({ level: settings.logLevel })
  let store: (RuntimeStore & WaitInputReplayStore) | undefined
  let started: Composed | undefined
  try {
    const openStore = ordinaryDeps.openStore ?? ((databasePath: string) => openRuntimeStore(databasePath, { logger }))
    store = openStore(settings.databasePath)
    const opened = store

    const load =
      ordinaryDeps.loadCapset ??
      ((loaded: ServerSettings) => loadCapsetFromDisk({ dir: loaded.capsetDir, schemas: loadSchemas(), dataScopePolicy: loaded.scopePolicy }))

    const capset = await load(settings).catch((error: unknown) => {
      if (!(error instanceof CapsetLoadError)) throw error
      if (error.dataScopes !== undefined) {
        const entry = scopeLog(error.dataScopes)
        logger[entry.level](entry.fields, entry.message)
      }
      logger.error({ err: error, issues: error.issues }, '包加载失败')
      throw error
    })

    const built = await compose({ settings, capset, store: opened, logger })
    started = built

    // B-7/E2：接管持久状态必须先于对外提供 HTTP；恢复失败则关闭仓储并中止启动。
    await built.coordinator.recover()

    const listen: ListenFn = ordinaryDeps.listen ?? ((server, options) => server.listen(options))
    const address = await listen(built.app, { port: settings.port, host: settings.host })

    const location = databaseLocation(settings.databasePath)
    logger.info(
      {
        address,
        identityMode: settings.identityMode,
        capset: `${capset.manifest.name}@${capset.manifest.version}`,
        tools: built.registry.names().length,
        databasePath: location.absolute,
        configuredDatabasePath: location.configured,
        cwd: location.cwd,
        host: settings.host,
      },
      'lodestar-server listening'
    )

    const close = async (): Promise<void> => {
      await built.close()
    }

    if (ordinaryDeps.signals !== false) {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => {
          logger.info({ signal }, 'lodestar-server shutting down')
          void close().catch((error: unknown) => reportStartupFailure(error))
        })
      }
    }

    return { composed: built, address, close }
  } catch (error) {
    if (started !== undefined) await started.close().catch(() => undefined)
    await releaseQuietly(store)
    throw error
  }
}

async function startGoverned(settings: RuntimeSettings, host: GovernanceHost, deps: BootstrapDeps | GovernedBootstrapDeps): Promise<GovernedBootstrapped> {
  const logger = deps.logger ?? createLogger({ level: settings.logLevel })
  let store: LifecycleGovernedSqliteStore | undefined
  let governed: GovernedComposed | undefined
  try {
    store = openLifecycleGovernedSqliteStore(settings.databasePath)
    const openedStore = store
    const load =
      deps.loadCapset ??
      ((loaded: ServerSettings) => loadCapsetFromDisk({ dir: loaded.capsetDir, schemas: loadSchemas(), dataScopePolicy: loaded.scopePolicy }))
    const capset = await load(settings).catch((error: unknown) => {
      if (error instanceof CapsetLoadError) logger.error({ err: error, issues: error.issues }, '包加载失败')
      throw error
    })
    const businessAttemptBindings = createRunCredentialBindings({ clock: host.clock, logger })
    const composed = await composeGoverned({ settings, store: openedStore, host, logger, capset, businessAttemptBindings })
    governed = composed
    {
      const store = openedStore
      const governed = composed
      const listen: ListenFn = deps.listen ?? ((server, options) => server.listen(options))
      const listenOptions = { port: settings.port, host: settings.host }
      await governed.recoverInitial()
      const address = await listen(governed.app, listenOptions)
      governed.startRecoveryLoop()

      const location = databaseLocation(settings.databasePath)
      logger.info(
        {
          address,
          runtimeMode: 'governed',
          databasePath: location.absolute,
          configuredDatabasePath: location.configured,
          cwd: location.cwd,
          host: settings.host,
        },
        'lodestar-server listening'
      )

      const signalHandlers: Array<{ readonly signal: 'SIGINT' | 'SIGTERM'; readonly handler: () => void }> = []
      let closePromise: Promise<void> | undefined
      const close = (): Promise<void> => {
        if (closePromise !== undefined) return closePromise
        for (const entry of signalHandlers) process.removeListener(entry.signal, entry.handler)
        signalHandlers.length = 0
        closePromise = (async () => {
          try {
            await governed.close()
          } finally {
            store.close()
          }
        })()
        return closePromise
      }

      if (deps.signals !== false) {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) {
          const handler = (): void => {
            logger.info({ signal }, 'lodestar-server shutting down')
            void close().catch((error: unknown) => reportStartupFailure(error))
          }
          signalHandlers.push({ signal, handler })
          process.once(signal, handler)
        }
      }

      return { mode: 'governed', activePaths: ['lifecycle'], address, close }
    }
  } catch (error) {
    if (governed !== undefined) await governed.close()
    await releaseQuietly(store)
    throw error
  }
}

/** 尽力关掉已开的仓储：失败不抛，调用方正在往外抛原始错误。 */
async function releaseQuietly(store: { close(): void } | undefined): Promise<void> {
  if (store === undefined) return
  try {
    store.close()
  } catch {
    // 库句柄已经坏了：没有可补救的动作，也不该覆盖原始错误。
  }
}

export interface StartupFailureDeps {
  /** 启动失败的输出通道。默认 fd 2：只收 stderr 的部署也必须看得见。 */
  readonly destination?: Writable
  /** 退出函数；测试注入以免真的结束进程。 */
  readonly exit?: (code: number) => never
}

/**
 * 启动失败的出口：进程退出码只有 1 与 0，文案里必须点名是哪个变量。
 * 走 stderr（fd 2）而不是默认 stdout；`EnvError` 只打一行（字段 + 文案），不打堆栈。
 */
export function reportStartupFailure(error: unknown, deps: StartupFailureDeps = {}): never {
  const logger = createLogger({ level: 'error', destination: deps.destination ?? process.stderr })
  if (error instanceof EnvError) logger.error(error.fields ?? {}, error.message)
  else if (error instanceof DatabaseLockedError) logger.error({ lockPath: error.lockPath, pid: error.pid, holder: error.holder }, error.message)
  else logger.error({ err: error }, '启动失败')

  const exit: (code: number) => never = deps.exit ?? exitProcess
  exit(1)
}
