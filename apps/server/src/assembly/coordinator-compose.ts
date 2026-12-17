import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { AgentSliceDriver, ToolRegistry, Transport } from '@eosway/lodestar-runtime'

import type { RequestIdentity } from '../identity.js'
import type { RuntimeFaultHooks } from '../run/fault-hooks.js'
import type { RunCoordinator } from '../run/coordinator/index.js'
import { createRunCoordinator, type CoordinatorBudgets, type RunCoordinatorOptions } from '../run/coordinator/index.js'
import { WaitService } from '../run/waits/index.js'
import type { RuntimeStore } from '../store/runtime/index.js'
import type { WriteToolsMode } from '../env/index.js'
import type { CapabilitiesView } from '../capabilities.js'
import type { WithheldTool } from '../write-tools.js'
import type { RegisteredTool } from '@eosway/lodestar-runtime'
import type { ServerSettings } from './settings.js'
import type { ComposeInput } from './compose.js'
import type { IdentityResolver } from '../identity.js'
import type { ServerLogger } from '../logging.js'

/** 仅测试装配显式注入的覆盖项；生产装配用 W2a 真实 driver 与模型流。 */
export interface CoordinatorRuntimeOverrides {
  readonly driver?: AgentSliceDriver
  readonly streamFn?: StreamFn
  readonly budgets?: CoordinatorBudgets
  readonly now?: () => string
  readonly generateId?: (prefix: string) => string
  readonly createTransport?: (identity: RequestIdentity) => Transport
  readonly faultHooks?: RuntimeFaultHooks
  readonly resolveRecoveryIdentity?: (actorId: string) => RequestIdentity | undefined
}

/** 唯一装配工厂在测试开关下的新路径输入：必须显式给 runtimeStore 与开关值。 */
export interface CoordinatorComposeInput extends Omit<ComposeInput, 'runtimePath'> {
  readonly runtimePath: 'coordinator'
  /** 旧路径仓储；仅用于证明新路径对旧表零写入，协调器路径不调用它。 */
  readonly store: ComposeInput['store']
  readonly runtimeStore: RuntimeStore
  readonly runtime?: CoordinatorRuntimeOverrides
}

export interface CoordinatorComposed {
  readonly runtimePath: 'coordinator'
  readonly activePaths: readonly ['coordinator']
  readonly legacyPathActive: false
  readonly settings: ServerSettings
  readonly runtimeStore: RuntimeStore
  readonly coordinator: RunCoordinator
  readonly waits: WaitService
  readonly registry: ToolRegistry
  readonly withheld: readonly WithheldTool[]
  readonly writeTools: readonly RegisteredTool[]
  readonly writeToolsMode: WriteToolsMode
  readonly identity: IdentityResolver
  readonly createTransport: (identity: RequestIdentity) => Transport
  readonly capabilities: CapabilitiesView
  readonly model: Model<Api>
  readonly streamFn: StreamFn
  readonly runTimeoutMs: number
  readonly maxToolCalls: number
}

export interface ComposeCoordinatorPathArgs {
  readonly settings: ServerSettings
  readonly logger: ServerLogger
  readonly registry: ToolRegistry
  readonly withheld: readonly WithheldTool[]
  readonly writeTools: readonly RegisteredTool[]
  readonly capabilities: CapabilitiesView
  readonly identity: IdentityResolver
  readonly createTransport: (identity: RequestIdentity) => Transport
  readonly model: Model<Api>
  readonly streamFn: StreamFn
  readonly systemPrompt: string
  readonly runtimeStore: RuntimeStore
  readonly runtime?: CoordinatorRuntimeOverrides
}

/**
 * 协调器路径装配：不构造 RunHub、旧 runner、旧审计 sink、HTTP 服务或旧表任何写入者。
 * W5c 切换默认路径时只改工厂选择与参数连接，不改这里的数据流。
 */
export function composeCoordinatorPath(args: ComposeCoordinatorPathArgs): CoordinatorComposed {
  const runtime = args.runtime ?? {}
  const transportFactory = runtime.createTransport ?? args.createTransport
  const coordinatorOptions: RunCoordinatorOptions = {
    store: args.runtimeStore,
    registry: args.registry,
    createTransport: transportFactory,
    model: args.model,
    streamFn: runtime.streamFn ?? args.streamFn,
    ...(args.settings.model.thinking === undefined ? {} : { thinkingLevel: args.settings.model.thinking }),
    systemPrompt: args.systemPrompt,
    maxContextBytes: args.settings.contextMaxBytes,
    maxToolCalls: args.settings.maxToolCalls,
    ...(runtime.budgets === undefined ? {} : { budgets: runtime.budgets }),
    ...(runtime.driver === undefined ? {} : { driver: runtime.driver }),
    ...(runtime.now === undefined ? {} : { now: runtime.now }),
    ...(runtime.generateId === undefined ? {} : { generateId: runtime.generateId }),
    ...(runtime.faultHooks === undefined ? {} : { faultHooks: runtime.faultHooks }),
    ...(runtime.resolveRecoveryIdentity === undefined ? {} : { resolveRecoveryIdentity: runtime.resolveRecoveryIdentity }),
    ...(args.settings.confirmationSecret === undefined ? {} : { confirmationSecret: args.settings.confirmationSecret }),
    approvalTtlMs: args.settings.approvalTtlMs,
  }
  const coordinator = createRunCoordinator(coordinatorOptions)
  const waits = new WaitService({
    store: args.runtimeStore,
    registry: args.registry,
    coordinator,
    now: runtime.now,
    generateId: runtime.generateId,
    ...(runtime.faultHooks === undefined ? {} : { faultHooks: runtime.faultHooks }),
  })
  void args.logger
  return {
    runtimePath: 'coordinator',
    activePaths: ['coordinator'],
    legacyPathActive: false,
    settings: args.settings,
    runtimeStore: args.runtimeStore,
    coordinator,
    waits,
    registry: args.registry,
    withheld: args.withheld,
    writeTools: args.writeTools,
    writeToolsMode: args.settings.writeToolsMode,
    identity: args.identity,
    createTransport: transportFactory,
    capabilities: args.capabilities,
    model: args.model,
    streamFn: runtime.streamFn ?? args.streamFn,
    runTimeoutMs: args.settings.runTimeoutMs,
    maxToolCalls: args.settings.maxToolCalls,
  }
}
