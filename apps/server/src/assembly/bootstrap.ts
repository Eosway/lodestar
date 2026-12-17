import type { Writable } from 'node:stream'

import { CapsetLoadError } from '@eosway/lodestar-runtime'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-runtime/node'
import type { FastifyInstance } from 'fastify'

import { DatabaseLockedError } from '../db-lock.js'
import { databaseLocation, DEFAULT_LOG_LEVEL, EnvError, LOG_LEVEL, readEnum, type EnvSource } from '../env/index.js'
import { exitProcess } from '../exit.js'
import { createLogger, type ServerLogger } from '../logging.js'
import { loadSchemas } from '../schemas.js'
import { scopeLog } from '../scope-policy.js'
import { openRuntimeStore, type RuntimeStore, type WaitInputReplayStore } from '../store/runtime/index.js'
import { compose, type Composed, type LoadedCapset } from './compose.js'
import { readSettings, type ServerSettings } from './settings.js'

/** 监听实现：测试注入假实现，生产用 fastify 自己的。 */
export type ListenFn = (app: FastifyInstance, options: { readonly port: number; readonly host: string }) => Promise<string>

export interface BootstrapDeps {
  readonly logger?: ServerLogger
  readonly listen?: ListenFn
  /** 注入装载结果：启动链路的测试不该依赖磁盘上的 capset 夹具。 */
  readonly loadCapset?: (settings: ServerSettings) => Promise<LoadedCapset>
  /** 注入运行时仓储工厂（W5c 不再构造旧 SqliteRunStore，也不接收 runtime 覆盖）。 */
  readonly openStore?: (databasePath: string) => RuntimeStore & WaitInputReplayStore
  /** 测试里关掉信号注册：`process.once` 会挂住句柄。 */
  readonly signals?: boolean
}

export interface Bootstrapped {
  readonly composed: Composed
  readonly address: string
  readonly close: () => Promise<void>
}

/**
 * 启动边界：读配置 → 打开 runtime 仓储 → 装载 capset → 唯一 compose → recover → listen → 信号。
 *
 * 只使用 runtime_* 表；旧库文件保持原样（不重建、不迁移、不认领旧 pending、不写旧表）。
 */
export async function bootstrap(env: EnvSource, deps: BootstrapDeps = {}): Promise<Bootstrapped> {
  const logger = deps.logger ?? createLogger({ level: readEnum(env, LOG_LEVEL) ?? DEFAULT_LOG_LEVEL })
  const parsed = readSettings(env)
  const { settings } = parsed
  for (const warning of parsed.warnings) logger.warn({ dimension: 'settings' }, warning)

  let store: (RuntimeStore & WaitInputReplayStore) | undefined
  let started: Composed | undefined
  try {
    const openStore = deps.openStore ?? ((databasePath: string) => openRuntimeStore(databasePath, { logger }))
    store = openStore(settings.databasePath)
    const opened = store

    const load =
      deps.loadCapset ??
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

    const listen: ListenFn = deps.listen ?? ((server, options) => server.listen(options))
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

    if (deps.signals !== false) {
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

/** 尽力关掉已开的 runtime 仓储：失败不抛，调用方正在往外抛原始错误。 */
async function releaseQuietly(store: RuntimeStore | undefined): Promise<void> {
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
