import { createFetchTransport, type Transport } from '@eosway/lodestar-runtime'
import { type RegisteredTool, type ToolRegistry } from '@eosway/lodestar-capset'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import type { FastifyInstance } from 'fastify'
import type { LifecycleGovernedSqliteStore } from '@eosway/lodestar-persistence/sqlite'

/** 装载产物的类型从装载函数本身取：装配与装卸载必须共用同一份定义，不从第二个入口再声明一次。 */
export type LoadedCapset = Awaited<ReturnType<typeof loadCapsetFromDisk>>

import type { CapabilitiesView } from '../capabilities.js'
import type { WriteToolsMode } from '../env/index.js'
import { createRuntimeHttpServer } from '../http/runtime-routes.js'
import { createDevIdentityResolver, createHeaderIdentityResolver, type IdentityResolver, type RequestIdentity } from '../identity.js'
import type { ServerLogger } from '../logging.js'
import { createModelService } from '../model.js'
import { BASE_SYSTEM_PROMPT } from '../prompt.js'
import type { RuntimeFaultHooks } from '../run/fault-hooks.js'
import { DeltaBus } from '../run/delta-bus.js'
import type { AgentSliceDriver } from '@eosway/lodestar-runtime'
import { createRunCoordinator, type CoordinatorBudgets, type RunCoordinator, type RunCoordinatorOptions } from '../run/coordinator/index.js'
import { WaitService } from '../run/waits/index.js'
import type { RuntimeStore, WaitInputReplayStore } from '../store/runtime/index.js'
import { wireWriteTools, type WithheldTool } from '../write-tools.js'
import type { GovernanceHost } from '../identity.js'
import { createRunCredentialBindings } from './run-credentials.js'
import { createGovernedLifecycleRuntime } from './governance.js'
import type { ServerSettings } from './settings.js'

export type { ServerLogger }

type CoordinatorStreamFn = RunCoordinatorOptions['streamFn']
type CoordinatorModel = RunCoordinatorOptions['model']

/** 仅测试/嵌入方显式注入的代码级覆盖项；生产 bootstrap 不接收也不传递它。 */
export interface CoordinatorRuntimeOverrides {
  readonly driver?: AgentSliceDriver
  readonly streamFn?: CoordinatorStreamFn
  readonly budgets?: CoordinatorBudgets
  readonly now?: () => string
  readonly generateId?: (prefix: string) => string
  readonly createTransport?: (identity: RequestIdentity) => Transport
  readonly faultHooks?: RuntimeFaultHooks
  readonly resolveRecoveryIdentity?: (actorId: string) => RequestIdentity | undefined
  /** 仅测试注入：压缩恢复/到期驱动周期，生产使用 settings.approvalSweepMs。 */
  readonly recoveryIntervalMs?: number
}

export interface ComposeInput {
  /** 已解析的配置。`compose` 不读 env、不重解析——否则「空白回退」这类 warning 会被算两次。 */
  readonly settings: ServerSettings
  readonly capset: LoadedCapset
  /** 唯一的运行时聚合仓储；旧 RunStore 不参与装配。 */
  readonly store: RuntimeStore & WaitInputReplayStore
  readonly logger: ServerLogger
  /** 仅测试/嵌入方的代码级 DI；生产 bootstrap 从不传入。 */
  readonly runtime?: CoordinatorRuntimeOverrides
}

/** 唯一装配产物：协调器路径的全部依赖，测试不需要起端口也不需要模型。 */
export interface Composed {
  readonly activePaths: readonly ['coordinator']
  readonly settings: ServerSettings
  readonly runtimeStore: RuntimeStore
  readonly coordinator: RunCoordinator
  readonly waits: WaitService
  readonly deltaBus: DeltaBus
  /** 已装配、未 listen 的服务（默认注册 N1–N14 运行时产品面路由；旧路由不注册/404）。 */
  readonly app: FastifyInstance
  readonly registry: ToolRegistry
  readonly withheld: readonly WithheldTool[]
  readonly writeTools: readonly RegisteredTool[]
  readonly writeToolsMode: WriteToolsMode
  readonly identity: IdentityResolver
  readonly createTransport: (identity: RequestIdentity) => Transport
  readonly capabilities: CapabilitiesView
  readonly model: CoordinatorModel
  readonly streamFn: CoordinatorStreamFn
  readonly runTimeoutMs: number
  readonly maxToolCalls: number
  /** B-7：停周期任务 → 关 HTTP/SSE → 释放 runtimeStore 连接与库锁；幂等。 */
  readonly close: () => Promise<void>
}

/**
 * 单一装配工厂：只产出协调器路径，不存在 legacy 分支或路径开关。
 * 不读 `process.env`、不建库、不 listen、不注册信号；需要 RuntimeStore 由调用方打开并拥有。
 */
export async function compose(input: ComposeInput): Promise<Composed> {
  const { settings, capset, logger } = input
  const candidateStore = input.store as unknown as { readonly access?: unknown; readonly admission?: unknown; readonly subscribeRunCommits?: unknown }
  if (candidateStore.access !== undefined && candidateStore.admission !== undefined && candidateStore.subscribeRunCommits !== undefined) {
    throw new Error('ordinary compose refuses a governance handle')
  }
  const runtimeStore = input.store
  const runtime = input.runtime ?? {}

  const wire = wireWriteTools(capset, settings.writeToolsMode, { logger })
  const { registry, withheld, writeTools } = wire

  if (settings.writeToolsMode === 'off') {
    logger.info(
      { dimension: 'writeTools', mode: 'off', withheld: withheld.map((entry) => entry.tool) },
      withheld.length === 0 ? '写侧：关闭（本 capset 没有写类工具）' : `写侧：关闭（已从注册表扣下 ${withheld.length} 个写类工具，模型看不到）`
    )
  } else {
    logger.warn(
      { dimension: 'writeTools', mode: 'on', tools: writeTools.map((tool) => tool.manifest.name) },
      '写侧：开启（写类工具可用，能否落地仍取决于确认闸门与权限头）'
    )
  }
  const secretState = settings.confirmationSecretState
  if (writeTools.length > 0 && secretState !== 'configured') {
    logger.warn(
      { dimension: 'confirmation', tools: writeTools.map((tool) => tool.manifest.name), secret: secretState },
      '写工具确认密钥未就绪，审批与执行将 fail-closed'
    )
  }
  for (const diagnostic of capset.diagnostics) {
    logger.warn({ kind: diagnostic.kind, source: diagnostic.source, tool: diagnostic.tool, reason: diagnostic.reason }, 'capset diagnostic')
  }
  if (capset.kind === 'index') {
    logger.info(
      {
        capset: `${capset.manifest.name}@${capset.manifest.version}`,
        members: capset.members.length,
        tools: registry.names().length,
      },
      'capset composed'
    )
  }

  const identity: IdentityResolver =
    settings.identityMode === 'dev'
      ? createDevIdentityResolver({
          id: settings.devIdentity.id,
          name: settings.devIdentity.name,
          permissions: [...settings.devIdentity.permissions],
          authorization: settings.devIdentity.authorization,
        })
      : createHeaderIdentityResolver()

  const defaultTransport = (requestIdentity: RequestIdentity): Transport =>
    createFetchTransport({ baseUrl: settings.backendBaseUrl, authorization: () => requestIdentity.authorization })
  const createTransport = runtime.createTransport ?? defaultTransport
  const service = createModelService(settings.model)
  const streamFn = runtime.streamFn ?? service.streamFn
  const deltaBus = new DeltaBus()
  const unsubscribeEventsCommitted = runtimeStore.subscribeEventsCommitted?.((actorId, runId, lastSeq) => {
    deltaBus.notifyEventsCommitted(actorId, runId, lastSeq)
  })

  const coordinatorOptions: RunCoordinatorOptions = {
    store: runtimeStore,
    registry,
    createTransport,
    model: service.model,
    streamFn,
    ...(settings.model.thinking === undefined ? {} : { thinkingLevel: settings.model.thinking }),
    systemPrompt: BASE_SYSTEM_PROMPT,
    maxContextBytes: settings.contextMaxBytes,
    maxToolCalls: settings.maxToolCalls,
    ...(runtime.budgets === undefined ? {} : { budgets: runtime.budgets }),
    ...(runtime.driver === undefined ? {} : { driver: runtime.driver }),
    ...(runtime.now === undefined ? {} : { now: runtime.now }),
    ...(runtime.generateId === undefined ? {} : { generateId: runtime.generateId }),
    ...(runtime.faultHooks === undefined ? {} : { faultHooks: runtime.faultHooks }),
    ...(runtime.resolveRecoveryIdentity === undefined ? {} : { resolveRecoveryIdentity: runtime.resolveRecoveryIdentity }),
    ...(settings.confirmationSecret === undefined ? {} : { confirmationSecret: settings.confirmationSecret }),
    approvalTtlMs: settings.approvalTtlMs,
    inputWaitTtlMs: settings.approvalTtlMs,
    deltaBus,
  }
  const coordinator = createRunCoordinator(coordinatorOptions)
  const waits = new WaitService({
    store: runtimeStore,
    registry,
    coordinator,
    ...(runtime.now === undefined ? {} : { now: runtime.now }),
    ...(runtime.generateId === undefined ? {} : { generateId: runtime.generateId }),
    inputWaitTtlMs: settings.approvalTtlMs,
    approvalTtlMs: settings.approvalTtlMs,
    defaultApprovalTtlMs: settings.approvalTtlMs,
    ...(runtime.faultHooks === undefined ? {} : { faultHooks: runtime.faultHooks }),
  })

  const app = createRuntimeHttpServer({
    identity,
    store: runtimeStore,
    waits,
    logger,
    deltaBus,
    capabilities: wire.capabilities,
    ...(runtime.now === undefined ? {} : { now: runtime.now }),
    ...(runtime.generateId === undefined ? {} : { generateId: runtime.generateId }),
    ...(runtime.faultHooks === undefined ? {} : { faultHooks: runtime.faultHooks }),
  })

  const intervalMs = runtime.recoveryIntervalMs ?? settings.approvalSweepMs
  let ticking = false
  let closed = false
  let activeTick: Promise<unknown> | undefined
  const timer =
    intervalMs > 0
      ? setInterval(() => {
          if (ticking || closed) return
          ticking = true
          const tick = coordinator
            .recover()
            .then(() => waits.sweepExpired())
            .catch(() => {
              logger.warn({ dimension: 'recovery', trigger: 'periodic' }, '周期恢复扫描失败')
            })
            .finally(() => {
              ticking = false
              if (activeTick === tick) activeTick = undefined
            })
          activeTick = tick
        }, intervalMs)
      : undefined
  timer?.unref?.()

  let closePromise: Promise<void> | undefined
  const close = async (): Promise<void> => {
    if (closePromise !== undefined) return closePromise
    closed = true
    closePromise = (async () => {
      if (timer !== undefined) clearInterval(timer)
      let failure: unknown
      // B-02：先等待在途周期 tick，再停/等协调器（abort 活动模型与工具信号、关闭等待块），
      // 随后 app.close() 通过 preClose 结束所有 SSE 连接，最后才释放 store 锁。
      if (activeTick !== undefined) {
        try {
          await activeTick
        } catch (error) {
          failure ??= error
        }
      }
      try {
        await coordinator.close()
      } catch (error) {
        failure ??= error
      }
      try {
        await app.close()
      } catch (error) {
        failure ??= error
      }
      try {
        unsubscribeEventsCommitted?.()
      } catch (error) {
        failure ??= error
      }
      try {
        runtimeStore.close()
      } catch (error) {
        failure ??= error
      }
      if (failure !== undefined) throw failure
    })()
    return closePromise
  }

  return {
    activePaths: ['coordinator'],
    settings,
    runtimeStore,
    coordinator,
    waits,
    deltaBus,
    app,
    registry,
    withheld,
    writeTools,
    writeToolsMode: settings.writeToolsMode,
    identity,
    createTransport,
    capabilities: wire.capabilities,
    model: service.model,
    streamFn,
    runTimeoutMs: settings.runTimeoutMs,
    maxToolCalls: settings.maxToolCalls,
    close,
  }
}

export interface ComposeGovernedInput {
  readonly settings: ServerSettings
  readonly store: LifecycleGovernedSqliteStore
  readonly host: GovernanceHost
  readonly logger: ServerLogger
  readonly capset: LoadedCapset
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
  const extended = input as ComposeGovernedInput & {
    readonly businessAttemptBindings?: import('./governance.js').GovernedLifecycleRuntimeOptions['businessAttemptBindings']
    readonly identityResolver?: import('./governance.js').GovernedLifecycleRuntimeOptions['identityResolver']
  }
  const modelService = createModelService(input.settings.model)
  const businessAttemptBindings = extended.businessAttemptBindings ?? createRunCredentialBindings({ clock: input.host.clock, logger: input.logger })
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
    businessAttemptBindings,
    ...(extended.identityResolver === undefined ? {} : { identityResolver: extended.identityResolver }),
  })
}
