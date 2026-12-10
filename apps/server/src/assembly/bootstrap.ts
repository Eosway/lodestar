import type { Writable } from 'node:stream'

import { CapsetLoadError } from '@eosway/lodestar-runtime'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-runtime/node'
import type { FastifyInstance } from 'fastify'

import { DatabaseLockedError } from '../db-lock.js'
import { databaseLocation, DEFAULT_LOG_LEVEL, EnvError, LOG_LEVEL, readEnum, type EnvSource } from '../env/index.js'
import { exitProcess } from '../exit.js'
import { createLogger, type ServerLogger } from '../logging.js'
import type { ReconcileScheduler } from '../reconcile-loop.js'
import { loadSchemas } from '../schemas.js'
import { scopeLog } from '../scope-policy.js'
import { SqliteRunStore } from '../store/index.js'
import { compose, type Composed, type LoadedCapset } from './compose.js'
import { readSettings, type ServerSettings } from './settings.js'

/** 监听实现：测试注入假实现，生产用 fastify 自己的。 */
export type ListenFn = (app: FastifyInstance, options: { readonly port: number; readonly host: string }) => Promise<string>

export interface BootstrapDeps {
  readonly logger?: ServerLogger
  readonly listen?: ListenFn
  /** 注入装载结果：启动链路的测试不该依赖磁盘上的 capset 夹具。 */
  readonly loadCapset?: (settings: ServerSettings) => Promise<LoadedCapset>
  /** 注入库工厂：用来断言「半成品回收失败不许盖掉原始错误」。 */
  readonly openStore?: (databasePath: string) => SqliteRunStore
  /** 测试里关掉信号注册：`process.once` 会挂住句柄。 */
  readonly signals?: boolean
  /** 注入定时器：周期对账的用例不该等真实时钟。 */
  readonly scheduler?: ReconcileScheduler
}

export interface Bootstrapped {
  readonly composed: Composed
  readonly address: string
  readonly close: () => Promise<void>
}

/**
 * 启动边界：读配置 → 建库 → 装载 capset → `compose` → listen → 信号。
 *
 * 配置错误以 `EnvError` 抛出（此时还没建库）；装载错误打完成本盘点后原样抛出。
 * 退出码与最终文案由 `main.ts` 决定，本函数只抛错、不退出进程（退出的唯一落点是 `env/exit.ts`）。
 */
export async function bootstrap(env: EnvSource, deps: BootstrapDeps = {}): Promise<Bootstrapped> {
  // 日志级别先按「尽力解析」拿到：配置非法的报错要靠这个 logger 打出来，
  // 而严格校验在 `readSettings` 里（那时才允许抛 `EnvError`）。
  const logger = deps.logger ?? createLogger({ level: readEnum(env, LOG_LEVEL) ?? DEFAULT_LOG_LEVEL })
  const parsed = readSettings(env)
  const { settings } = parsed

  // 空白按「未配置」回退：回退本身不危险，静默才危险，所以每条都留一行 warn。
  for (const warning of parsed.warnings) logger.warn({ dimension: 'settings' }, warning)

  let store: SqliteRunStore | undefined
  let app: FastifyInstance | undefined
  let started: Composed | undefined
  try {
    // 旧库是否允许整库重建，只有 `LODESTAR_DB_RESET` 一个真源（`settings.dbReset` 就是它的解析结果）。
    // 缺省拒绝：`0.3.0` 不迁移，`latest` 上还是 `0.2.0`，升级用户的会话不能被一次启动清空。
    const openStore = deps.openStore ?? ((databasePath: string) => new SqliteRunStore(databasePath, { lock: logger, logger, allowRebuild: settings.dbReset }))
    store = openStore(settings.databasePath)
    const opened = store

    const load =
      deps.loadCapset ??
      ((loaded: ServerSettings) => loadCapsetFromDisk({ dir: loaded.capsetDir, schemas: loadSchemas(), dataScopePolicy: loaded.scopePolicy }))

    const capset = await load(settings).catch((error: unknown) => {
      if (!(error instanceof CapsetLoadError)) throw error

      // 装载失败也要先把范围盘点打出来：require 拦下的正是「哪些端点没表态」，
      // 只留一句「共 N 处问题」等于让人去翻文件。
      if (error.dataScopes !== undefined) {
        const entry = scopeLog(error.dataScopes)
        logger[entry.level](entry.fields, entry.message)
      }

      logger.error({ err: error, issues: error.issues }, '包加载失败')
      throw error
    })

    const built = await compose({ settings, capset, store: opened, logger, ...(deps.scheduler === undefined ? {} : { scheduler: deps.scheduler }) })
    started = built
    app = built.app

    const listen: ListenFn = deps.listen ?? ((server, options) => server.listen(options))
    const address = await listen(built.app, { port: settings.port, host: settings.host })

    // 用注入的 logger（而不是 `app.log`）：启动行是「这次启动发生了什么」，
    // 与请求无关；走注入 logger 才能被测试与运维的同一个采集口看到。
    const location = databaseLocation(settings.databasePath)
    logger.info(
      {
        address,
        identityMode: settings.identityMode,
        capset: `${capset.manifest.name}@${capset.manifest.version}`,
        tools: built.registry.names().length,
        // 绝对路径 + 原样配置值 + cwd：相对路径那条日志等于没说（同一台机器上两条启动命令就是两个库）。
        databasePath: location.absolute,
        configuredDatabasePath: location.configured,
        cwd: location.cwd,
        host: settings.host,
      },
      'lodestar-server listening'
    )

    let shuttingDown = false
    const close = async (): Promise<void> => {
      if (shuttingDown) return
      shuttingDown = true

      // 三件事必须都试一遍：`app.close()` 抛错时如果直接往外抛，hub 还在跑任务、库句柄还开着，
      // 而 `shuttingDown` 已置位，再调一次会直接 return——等于永远关不掉（Windows 上表现为 db 文件 EPERM）。
      // 只保留第一个错误往外抛：后续失败的「关闭也失败了」不该盖掉真正的起因。
      let failure: unknown
      // 先停周期对账：库马上要关，定时器再 tick 一次只会拿到已关闭的句柄。
      // `stop()` 幂等且不等待在飞的一轮（那一轮会自己失败并被丢弃），所以可以放在最前面。
      try {
        built.reconcileLoop.stop()
      } catch (error) {
        failure = error
      }
      // 审批到期扫描同一个理由：库马上要关，它再 tick 一次只会拿到已关闭的句柄。
      try {
        built.approvalSweeper.stop()
      } catch (error) {
        failure ??= error
      }
      try {
        await built.app.close()
      } catch (error) {
        failure = error
      }
      try {
        await built.hub.shutdown()
      } catch (error) {
        failure ??= error
      }
      try {
        opened.close()
      } catch (error) {
        failure ??= error
      }
      if (failure !== undefined) throw failure
    }

    if (deps.signals !== false) {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => {
          logger.info({ signal }, 'lodestar-server shutting down')
          void close()
        })
      }
    }

    return { composed: built, address, close }
  } catch (error) {
    // 半成品回收：`compose` / `listen` 抛错时，已建的库与已 listen 的 app 必须关掉，
    // 否则 Windows 上会留下锁住的 db 句柄（测试里见过 EBUSY）。
    // 回收失败只吞掉——原始错误才是要报出去的那条，不能被「关闭也失败了」盖掉。
    // 周期对账必须先停：`compose` 已经起来了但 listen 失败时，定时器还在这条库上 tick。
    try {
      started?.reconcileLoop.stop()
    } catch {
      // 停不掉的定时器没有补救动作，原始错误优先。
    }
    try {
      started?.approvalSweeper.stop()
    } catch {
      // 同上：两个定时器各自尽力停，原始错误优先。
    }
    if (app !== undefined) await app.close().catch(() => {})
    await releaseQuietly(store)
    throw error
  }
}

/** 尽力关掉已开的库：失败不抛，调用方正在往外抛原始错误。 */
async function releaseQuietly(store: SqliteRunStore | undefined): Promise<void> {
  if (store === undefined) return
  try {
    store.close()
  } catch {
    // 库句柄已经坏了（例如构造中途失败）：没有可补救的动作，也不该覆盖原始错误。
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
 *
 * 走 stderr（fd 2）而不是默认 stdout：`logger.error` 的级别不会改变流向，
 * 而启动失败属于错误路径，不该依赖读者知道去哪个流里找。
 * `EnvError` 只打一行（字段 + 文案），不打堆栈——配置错没有堆栈可看。
 */
export function reportStartupFailure(error: unknown, deps: StartupFailureDeps = {}): never {
  const logger = createLogger({ level: 'error', destination: deps.destination ?? process.stderr })
  if (error instanceof EnvError) logger.error(error.fields ?? {}, error.message)
  // 库被占用不是配置错，但同样是「启动就该失败」：文案要直接出现在 stderr 首行，不能埋进 err 对象里。
  else if (error instanceof DatabaseLockedError) logger.error({ lockPath: error.lockPath, pid: error.pid, holder: error.holder }, error.message)
  else logger.error({ err: error }, '启动失败')

  const exit: (code: number) => never = deps.exit ?? exitProcess
  exit(1)
}
