import { createFetchTransport, type RegisteredTool, type ToolRegistry, type ToolResultRecorder, type Transport } from '@eosway/lodestar-runtime'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-runtime/node'
import type { FastifyInstance } from 'fastify'

/** 装载产物的类型从装载函数本身取：装配与装卸载必须共用同一份定义，不从第二个入口再声明一次。 */
export type LoadedCapset = Awaited<ReturnType<typeof loadCapsetFromDisk>>

import { createAgentRunner, type AgentRunOptions, type AgentRunnerOptions } from '../agent-runner.js'
import { loadConversationItems } from '../run/items-source.js'
import { createApprovalRequester } from '../run/approval-requester.js'
import type { CapabilitiesView } from '../capabilities.js'
import type { WriteToolsMode } from '../env/index.js'
import { createHttpServer } from '../http/index.js'
import { createDevIdentityResolver, createHeaderIdentityResolver, type IdentityResolver, type RequestIdentity } from '../identity.js'
import type { ServerLogger } from '../logging.js'
import { createModelService } from '../model.js'
import { BASE_SYSTEM_PROMPT } from '../prompt.js'
import { startReconcileLoop, type ReconcileLoop, type ReconcileScheduler } from '../reconcile-loop.js'
import { startApprovalSweeper, type ApprovalSweeper } from '../run/approval-sweeper.js'
import { RunHub, type RunTask } from '../run/index.js'
import { scopeLog } from '../scope-policy.js'
import type { RunStore } from '../store/index.js'
import { createItemsRecorder, createToolResultRecorder } from '../store/index.js'
import { RunStoreAuditSink } from '../store-audit.js'
import { wireWriteTools, type WithheldTool } from '../write-tools.js'
import { composeCoordinatorPath, type CoordinatorComposeInput, type CoordinatorComposed } from './coordinator-compose.js'
import type { ServerSettings } from './settings.js'

export type { ServerLogger }

export interface ComposeInput {
  /** 已解析的配置。`compose` 不读 env、不重解析——否则「空白回退」这类 warning 会被算两次。 */
  readonly settings: ServerSettings
  readonly capset: LoadedCapset
  readonly store: RunStore
  readonly logger: ServerLogger
  /** 注入定时器：周期对账与审批到期扫描的用例都不该等真实时钟。 */
  readonly scheduler?: ReconcileScheduler
  /** 注入时钟：审批到期判据是绝对时刻，用例要能直接把它拨过去。 */
  readonly now?: () => number
  /** 运行路径开关：缺省 / 'legacy' 走旧路径；仅测试装配显式传 'coordinator'。 */
  readonly runtimePath?: 'legacy'
}

/** 装配产物：全部依赖都在这里，测试不需要起端口也不需要模型。 */
export interface Composed {
  readonly runtimePath: 'legacy'
  /** 当前激活的运行路径集合（单一工厂始终只激活一条）。 */
  readonly activePaths: readonly ['legacy']
  readonly legacyPathActive: true
  readonly settings: ServerSettings
  readonly store: RunStore
  readonly hub: RunHub
  readonly run: (runId: string, identity: RequestIdentity, runOptions?: AgentRunOptions) => RunTask
  /** runner 实际拿到的配置：断言「审计 sink / 注册表 / 确认会话」接线用的就是它。 */
  readonly runnerOptions: AgentRunnerOptions
  /** 已装配、未 listen 的服务。 */
  readonly app: FastifyInstance
  readonly registry: ToolRegistry
  readonly withheld: readonly WithheldTool[]
  readonly writeTools: readonly RegisteredTool[]
  readonly writeToolsMode: WriteToolsMode
  readonly identity: IdentityResolver
  readonly createTransport: (identity: RequestIdentity) => Transport
  readonly audit: RunStoreAuditSink
  readonly confirmationSecret?: string
  readonly capabilities: CapabilitiesView
  readonly runTimeoutMs: number
  readonly maxToolCalls: number
  /** 周期对账句柄：关停链路里要 `stop()`，否则定时器会在库关掉之后继续 tick。 */
  readonly reconcileLoop: ReconcileLoop
  /** 审批到期扫描句柄：与对账同批启停（同一个理由：库关掉之后不许再 tick）。 */
  readonly approvalSweeper: ApprovalSweeper
}

/**
 * 纯装配：注入 capset、store、logger 与 env，产出全部运行期组件。
 *
 * 不读 `process.env`、不建库、不 listen、不注册信号——这样测试才能造出
 * 「含写工具 / 含 degraded 诊断 / 预置非终态 run」的夹具，并直接断言接线。
 */
export function compose(input: CoordinatorComposeInput): Promise<CoordinatorComposed>
export function compose(input: ComposeInput): Promise<Composed>
export async function compose(input: ComposeInput | CoordinatorComposeInput): Promise<Composed | CoordinatorComposed> {
  const { settings, capset, store, logger } = input

  // 扣下发生在注册表交给模型之前：注册表、写类清单、能力面三处都取自 `wire`，这是唯一入口。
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

  // 密钥状态只写分类：`secretProblem` 原文带字节数，等于把「密钥多长」写进日志，
  // 而运维要判断的只是「配没配、是不是超了」。
  const secretState = settings.confirmationSecretState
  if (writeTools.length > 0) {
    // 验签已就绪，铸牌未接入：目前没有入口能产出可信令牌，写工具调用必然停在
    // CONFIRMATION_REQUIRED（无令牌）或 CONFIRMATION_INVALID（有令牌但验不过/缺密钥）。
    logger.warn(
      {
        dimension: 'confirmation',
        tools: writeTools.map((tool) => tool.manifest.name),
        secret: secretState,
      },
      '确认令牌验签已就绪，铸牌尚未接入：写工具调用拿不到可信令牌，会被闸门拦下'
    )
  } else if (withheld.length > 0) {
    // 与「capset 本来就没有写工具」区分开：这里的写工具是被开关拿掉的，不是不存在。
    logger.info({ dimension: 'confirmation', withheld: withheld.map((entry) => entry.tool) }, '写侧关闭：写工具未进入注册表，确认令牌验签不会参与')
  } else if (secretState !== 'configured') {
    logger.info({ dimension: 'confirmation', secret: secretState }, '当前 capset 没有写工具，确认令牌验签未被使用')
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
    for (const member of capset.members) {
      logger.info({ dir: member.dir, member: `${member.manifest.name}@${member.manifest.version}`, tools: member.toolCount }, 'capset member loaded')
    }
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

  // 同一把密钥既用来验也用来铸：铸牌在 runtime、验签在 runner 一侧，口径由 `signConfirmation` 统一。
  const secret = settings.confirmationSecret

  const createTransport = (requestIdentity: RequestIdentity): Transport =>
    createFetchTransport({ baseUrl: settings.backendBaseUrl, authorization: () => requestIdentity.authorization })

  const service = createModelService(settings.model)
  // D3 单一工厂：路径选择只在这里发生；coordinator 分支必须先于旧路径任何写入（含启动对账），
  // 不得构造 RunHub/旧 runner/旧审计/HTTP，也不得触发旧库 reconcile/finalize。
  // W5c 只改这里的默认选择与参数连接，不复制装配逻辑。
  if (input.runtimePath === 'coordinator') {
    return composeCoordinatorPath({
      settings,
      logger,
      registry: wire.registry,
      withheld: wire.withheld,
      writeTools: wire.writeTools,
      capabilities: wire.capabilities,
      identity,
      createTransport,
      model: service.model,
      streamFn: service.streamFn,
      systemPrompt: BASE_SYSTEM_PROMPT,
      runtimeStore: input.runtimeStore,
      ...(input.runtime === undefined ? {} : { runtime: input.runtime }),
    })
  }

  const hub = new RunHub({
    store,
    logger,
    // 「可能要批」只有装配方答得出来（它手里才有工具清单）。Hub 用它决定要不要把
    // `tool.start` 先压住：这类调用有可能会整对消失（挂起时工具一次都没跑）。
    requiresApproval: (toolName: string) => registry.get(toolName)?.manifest.confirmation?.required === true,
  })
  // 启动即收口：上一个进程留下的非终态 run 必须在这里收掉，不能指望「第一次请求时再说」。
  const startupReconcile = await hub.reconcile()
  logger.info(
    { dimension: 'reconcile', trigger: 'startup', settled: startupReconcile.settled, remainingAtLeast: startupReconcile.remainingAtLeast },
    '启动对账完成'
  )
  // 之后按周期继续收：孤儿 run 不只在重启后出现，客户端在「创建阶段被中止」也会留下它。
  // 定时器放在装配的**最后**（`createHttpServer` 之后）：排上之后的任何一步抛错，
  // 都会把它留成一个没人停的定时器——而 `bootstrap` 那时候还拿不到 `Composed`。

  const scopeEntry = scopeLog(capset.dataScopes)
  logger[scopeEntry.level](scopeEntry.fields, scopeEntry.message)

  // 模型可见正文的回传通道：按 runId 造 recorder，runtime 在工具 settle 之后回调它，
  // 存储按 (runId, providerCallId) 回填 `tool_invocations.model_visible_*`。
  // 正文**不进**事件流、也不从审计事件取（审计写在 clamp 之前，看不到模型实际收到的那份）。
  // 条目流那一侧：`function_call` 与 `function_call_output` 由同一个串行队列写，
  // 一次调用两条记录因此不会换序。
  // 确认卡的摘要与类别由这里从注册表取给 recorder：recorder 不认识 registry（它只管落库），
  // 而「这个工具的确认策略是什么」只有装配方答得出来。
  const items = createItemsRecorder({
    store,
    logger,
    onAppended: (item) => hub.itemAppended(item),
    confirmationOf: (tool) => registry.get(tool)?.manifest.confirmation,
  })
  const toolResultRecorder = (runId: string): ToolResultRecorder => {
    // 两条出口共用一次回调：`tool_invocations` 的正文列与 `items` 的 output 条目要写同一份
    // 模型可见文本，各自再取一次就会分叉。
    const invocations = createToolResultRecorder(store, runId)
    const outputs = items.toolResult(runId)
    return {
      // 八个形参一个都不能少：runtime 按 `ToolResultRecorder` 的完整形状调用
      // （`tool-adapter.ts` 的成功臂传 `projection` / `timing` / `chart`，缺参失败臂传 `missing`），
      // 而 TS 允许实现方少声明形参——少写一个不会编译报错，只会让那个实参在**这一层**静默消失。
      // 这条线上丢过两个字段：`timing` 让工具耗时恒为 0，`chart` 让历史重放画不出图；
      // 第 8 个 `missing` 丢了，刷新后的缺参表单同样重建不出来。
      // `invocations`（`tool_invocations`）没有这一列，只递 7 个；`outputs`（条目载荷）才落它。
      recordModelVisibleText(toolCallId, text, bytes, truncated, projection, timing, chart, missing): void {
        invocations.recordModelVisibleText(toolCallId, text, bytes, truncated, projection, timing, chart)
        outputs.recordModelVisibleText(toolCallId, text, bytes, truncated, projection, timing, chart, missing)
      },
    }
  }
  // 审计行要带上 provider 的调用 id 才能回放成 `function_call` 对；id 由 `ToolCallRecorder`
  // 在调用执行前直接记下，所以查表也问它——不再去事件流里数第 N 条 `tool.start`。
  // 第三、四个参数把这次调用的成败与错误码交给条目流：`is_error` 与 `tool.end.ok` 必须是
  // 同一个事实；`code` 是同一个事实的另一半（面板靠它区分「被驳回」与「工具失败」）。
  const audit = new RunStoreAuditSink(store, { toolCallIdOf: (runId, stepIndex) => items.toolCallIdOf(runId, stepIndex) }, (runId, toolCallId, ok, code) =>
    items.noteOutcome(runId, toolCallId, ok, code)
  )

  const runnerOptions: AgentRunnerOptions = {
    // 扣下写工具之后的注册表：runner 用它生成 system prompt 与工具清单，写类工具的
    // 名字与描述都不会出现在模型眼前（这正是「扣下要发生在交给模型之前」的落点）。
    registry,
    createTransport,
    audit,
    task: { status: 'Running', granularity: 'C2' },
    model: service.model,
    streamFn: service.streamFn,
    // 与新建会话写下的那条 `seq=0` system 同源（`prompt.ts` 的 `BASE_SYSTEM_PROMPT`）。
    systemPrompt: BASE_SYSTEM_PROMPT,
    maxToolCalls: settings.maxToolCalls,
    // 同一把密钥既用来验也用来铸：铸牌在 Hub、验签在 runtime，口径由 `signConfirmation` 统一。
    confirmationSecret: secret,
    readStatus: (runId) => hub.status(runId),
    logger,
    // 会话条目注入：模型的上下文只由条目投影，所以这条接线恒在（没有开关）。
    // 上下文上限：与 HTTP 预检用同一个数（`LODESTAR_CONTEXT_MAX_BYTES`），否则两边各说各话。
    items: { load: (conversationId: string) => loadConversationItems(store, conversationId, settings.contextMaxBytes) },
    // 同一个数也要交给 `createAgent` 的 `budget.maxBytes`：只给预检不给组装，
    // env 调大于缺省时预检放行、真组装仍被 262144 兜住（等于没生效）。
    contextMaxBytes: settings.contextMaxBytes,
    // 模型可见正文与工具调用的条目：装配恒注入（没有开关）——不注入只是测试里的装配形态，不是部署选项。
    toolResultRecorder,
    toolCallRecorder: (runId: string) => items.toolCall(runId),
    // 本轮的用量（`0.4.0` 包一部件①）：runner 在 `prompt()` 返回后算好，装配层只负责写进 `runs`。
    // 没有别的写入口——所以这一行丢掉，线上 token 会永远是空，而所有单测仍然绿（0.3.3 的 `elapsedMs` 事故）。
    recordUsage: (runId, usage) => store.recordUsage(runId, usage),
    // 需要人批的调用：把「有人要批」写成待批条目，再让这一轮停在原地（Hub 置标记后 abort，
    // 收口把这次 abort 读成 completed）。Hub 先建好，所以这里能直接问它要 `suspendForApproval`。
    approvalRequester: (runId: string) =>
      createApprovalRequester({
        store,
        suspender: hub,
        runId,
        logger,
        // 资产显式写了 `ttlSeconds` 就听资产的，否则听 `LODESTAR_APPROVAL_TTL_MS`：
        // runtime 递来的 `draft.expiresAt` 已经把两者拍成了一个时刻，反推不出来源。
        approvalTtlMs: settings.approvalTtlMs,
        manifestTtlMs: (toolName: string) => {
          const seconds = registry.get(toolName)?.manifest.confirmation?.ttlSeconds
          return seconds === undefined ? undefined : seconds * 1000
        },
        // 同一个查询函数给第二个消费点：挂起那条路（`tool-adapter.ts:64-74` 先 return）走不到
        // `recordToolCall`，待批条目的摘要只能在这里补。渲染仍只有 `renderSummary` 一处。
        confirmationOf: (tool) => registry.get(tool)?.manifest.confirmation,
      }),
    // 续做要读那条被触发的条目、写它的 output、再铸一枚新令牌：密钥与库都在这里，
    // runner 因此一次 env 都不用读（与 `confirmationSecret` 同一条分工）。
    approval: { store, ...(secret === undefined ? {} : { secret }), logger },
    // 思考档位：只有部署方显式要了「思考」才出现这个键，否则 `initialState` 里连它的影子都没有
    // （等价于 pi 的缺省 `off`，但装配可以逐字节复述「没有这个开关」）。
    ...(settings.model.thinking === undefined ? {} : { thinkingLevel: settings.model.thinking }),
  }

  const run = createAgentRunner(runnerOptions)

  const app = createHttpServer({
    hub,
    identity,
    // routes 不落库：它只在这一轮里活得下去，交给 runner 拼 prompt 与白名单。
    createTask: (runId, identity, taskOptions) => run(runId, identity, taskOptions),
    logger,
    runTimeoutMs: settings.runTimeoutMs,
    contextMaxBytes: settings.contextMaxBytes,
    // 运维要能看出「这些工具是被开关扣下的」，而不是只看到工具少了。
    // 能力面在 `wireWriteTools` 里装配：工具清单取过滤后的注册表，诊断含 missing 与 degraded。
    capabilities: wire.capabilities,
    // 表单提交端点要判「有没有这个工具」、查权限、并按资产校验入参：给注册表的只读视图，
    // 让 HTTP 层不必认识 RuntimeContext（它只要 get(name)、权限清单与两份声明）。
    tools: {
      get: (name) => {
        const tool = registry.get(name)
        if (tool === undefined) return undefined
        return { permissions: tool.manifest.permissions, validateInput: tool.validateInput, confirmation: tool.manifest.confirmation }
      },
    },
    // 与审批侧同一个默认时限：两边各算一个数会让两种待批卡按不同节奏过期。
    approvalTtlMs: settings.approvalTtlMs,
  })

  // 装配的最后一步：从这里到 `return` 之间没有任何可能抛错的调用，所以「定时器已排上
  // 却没人停」这个窗口在结构上不存在（`compose` 抛错时定时器一定还没排）。
  const reconcileLoop = startReconcileLoop({
    reconcile: () => hub.reconcile(),
    intervalMs: settings.reconcileIntervalMs,
    logger,
    ...(input.scheduler === undefined ? {} : { scheduler: input.scheduler }),
  })
  if (settings.reconcileIntervalMs > 0) {
    logger.info({ dimension: 'reconcile', intervalMs: settings.reconcileIntervalMs }, '周期对账已启用')
  }

  // 审批到期扫描：**独立**定时器，不挂在 reconcile 那个闭包上——对账按「有活跃 run 才扫」跳过空窗，
  // 而待批条目恰恰出现在空窗里（那一轮早就停下来等人了）。
  const approvalSweeper = startApprovalSweeper({
    store,
    intervalMs: settings.approvalSweepMs,
    logger,
    ...(input.scheduler === undefined ? {} : { scheduler: input.scheduler }),
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  logger.info({ dimension: 'approval', intervalMs: settings.approvalSweepMs, ttlMs: settings.approvalTtlMs }, '审批到期扫描已启用')

  return {
    runtimePath: 'legacy',
    activePaths: ['legacy'],
    legacyPathActive: true,
    settings,
    store,
    hub,
    run,
    runnerOptions,
    app,
    registry,
    withheld,
    writeTools,
    writeToolsMode: settings.writeToolsMode,
    identity,
    createTransport,
    audit,
    confirmationSecret: secret,
    capabilities: wire.capabilities,
    runTimeoutMs: settings.runTimeoutMs,
    maxToolCalls: settings.maxToolCalls,
    reconcileLoop,
    approvalSweeper,
  }
}
