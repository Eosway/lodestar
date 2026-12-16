import type { StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type {
  ApprovalRequester,
  AuditSink,
  RuntimeContext,
  RuntimeTask,
  ToolCallRecorder,
  ToolRegistry,
  ToolResultRecorder,
  Transport,
} from '@eosway/lodestar-runtime'
import type { Item, RouteHint, SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'
import { DEFAULT_ASSEMBLE_BUDGET, EventTranslator, createAgent } from '@eosway/lodestar-runtime'

import type { RequestIdentity } from './identity.js'
import type { ConversationItems } from './run/items-source.js'
import { renderRouteSection } from './prompt.js'
import type { RunHubLogger, RunTask } from './run/index.js'
import { resumeApprovedCall, type ApprovalResumeOptions } from './run/approval-resume.js'
import { resolveTerminalOutcome } from './run/terminal.js'
import type { RunUsage } from './store/types.js'

/** 一次提交带来的运行期选项；不落库，只活在这一轮。 */
export interface AgentRunOptions {
  /** 客户端声明的可跳转页面：进 system prompt，并在 `runTool` 里当白名单。 */
  readonly routes?: readonly RouteHint[]
  /**
   * 这一轮所属的会话；只用来给 `run.start` 事件填一个**真实**的会话 id（缺省时沿用 runId），
   * 以及——开关打开时——用它去读这个会话的历史。开关与预算是进程级配置，不在这里。
   */
  readonly conversationId?: string
  /** 这一轮由哪条待批调用触发（人对它拍了板）；缺省是普通的用户提交。 */
  readonly triggerItemId?: string
}

export interface AgentRunnerOptions {
  readonly registry: ToolRegistry
  readonly createTransport: (identity: RequestIdentity) => Transport
  readonly audit: AuditSink
  readonly task: Omit<RuntimeTask, 'id'>
  readonly model: Model<Api>
  readonly streamFn: StreamFn
  readonly systemPrompt: string
  /** 单次 run 的工具调用上限；缺省由调用方决定。 */
  readonly maxToolCalls?: number
  /** 确认令牌的 HMAC 密钥；未配置时写工具的令牌一律验签失败（不静默放行）。 */
  readonly confirmationSecret?: string
  /**
   * 模型可见工具正文的落库出口：**按 runId 造一个**，因为 `RuntimeContext` 是每次 run 建的。
   *
   * 缺省不给：那时 ctx 上连这个键都没有，与加这个功能之前是同一个对象形状。
   * 回调由 runtime 在工具 settle 之后调用，异常由这边的实现自己吞——它不该影响这次调用。
   */
  readonly toolResultRecorder?: (runId: string) => ToolResultRecorder
  /**
   * 工具调用本身的落库出口（`function_call` 条目）：同样按 runId 造。
   *
   * 由 runtime 在工具**执行之前**同步调用，所以实现必须是「同步入队、异步写」——
   * 在这里 await 库会拖慢每一次工具调用，抛错则会把它整个中断。
   */
  readonly toolCallRecorder?: (runId: string) => ToolCallRecorder
  /**
   * 到确认处挂起的出口：**按 runId 造**，因为它要 abort 的正是这一轮的 controller。
   *
   * 缺省不给时，需要确认的工具仍走旧路径（`runTool` 里的确认闸等人答复），行为逐字节不变。
   */
  readonly approvalRequester?: (runId: string) => ApprovalRequester
  /**
   * 裁决续做的接线：给人批过的那次调用补上执行与结果。
   *
   * 缺省不给时，带 `triggerItemId` 的轮次只照常组装上下文（那条 `function_call` 没有 output）
   * ——那是没装配的形态，不是部署选项。
   */
  readonly approval?: ApprovalResumeOptions
  /** 读取 run 的实时状态；缺省时沿用静态 status。 */
  readonly readStatus?: (runId: string) => TaskStatus | undefined
  /** 异常留痕出口；缺省不记录。形状与 `RunHub` 共用，避免出现第二种日志约定。 */
  readonly logger?: RunHubLogger
  /**
   * 会话条目注入的接线：给不给由装配决定，缺省等于「不注入」。
   *
   * 条目是会话内容的唯一真源：模型的上下文只由它们投影出来，`system` 提示词也是其中一条。
   */
  readonly items?: {
    readonly load: (conversationId: string) => Promise<ConversationItems>
  }
  /**
   * 一轮上下文的上限（字节）：交给 `createAgent` 的 `budget.maxBytes`。
   *
   * 与 `items.load` 里算 `overflow` 用的是**同一个数、同一个来源**（装配层给）。
   * 不传就沿用 runtime 缺省；传小而不给 `createAgent` 的话，预检拒了、真组装却放行，
   * 反过来（env 调大）则预检放行、真组装仍被缺省兜住——两种分叉都是缺陷。
   */
  readonly contextMaxBytes?: number
  /**
   * 思考档位；不给就沿用 pi 的缺省（`off`），`initialState` 里不会出现这个键。
   *
   * 只有一种情况会传：部署方显式要了「思考」且配了可用的写法（`LODESTAR_MODEL_THINKING_FORMAT`）。
   * 装配层负责那件事，runner 只做透传——档位本身与历史一样是进程级配置，不是每轮的选项。
   */
  readonly thinkingLevel?: ThinkingLevel
  /**
   * 这一轮的用量落库出口；不传就当「这个部署不记用量」。
   *
   * 为什么给回调而不是直接给 store：runner 只被告知「把这一轮的数写下去」，写哪、怎么写是装配层的事
   * （与 `toolResultRecorder`/`toolCallRecorder` 同一约定——它们也都是按 runId 造出来的出口）。
   */
  readonly recordUsage?: (runId: string, usage: RunUsage) => Promise<void>
}

/**
 * 读这一轮的会话条目；`undefined` 表示「没有可注入的条目」。
 *
 * 与 `loadHistoryOf` 同一套降级：没接线、没有会话、读失败、一条都没有——都不传 `initialItems`。
 * 差别只在「读失败」的后果：条目是权威的会话内容，读不到时这一轮按**没有上下文**跑（而不是
 * 拿一份可能过期的历史顶上），并把失败留在日志里。
 */
async function loadItemsOf(
  wiring: AgentRunnerOptions['items'],
  conversationId: string | undefined,
  runId: string,
  logger: RunHubLogger | undefined
): Promise<ConversationItems | undefined> {
  if (wiring === undefined || conversationId === undefined) return undefined

  try {
    const loaded = await wiring.load(conversationId)
    return loaded.items.length === 0 ? undefined : loaded
  } catch (error) {
    logger?.warn({ err: error, runId, conversationId, failure: 'itemsLoad' }, '读取会话条目失败：本轮按没有上下文继续')
    return undefined
  }
}

/** 用量里要累加的四个数；`pi` 的 `Usage` 还有 `totalTokens`/`cost`，本卡只落这四个（见 `RunUsage`）。 */
interface UsageTotals {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly modelCalls: number
}

/**
 * 统计这一轮的用量：只数 `prompt()` 之后**新增**的 assistant 消息。
 *
 * 为什么必须切片：注入的历史投影里也有 assistant 消息，它们的 `usage` 是 `ELIDED_USAGE`
 * （全零，见 `packages/lodestar-runtime/src/loop/assemble.ts:58-65`）。不切片的话，第二轮起
 * `modelCalls` 会随历史轮数系统性虚高，而四个 token 数却看着正常——一半对一半错，最难查。
 *
 * 一条新增都没有时**不写**：五个列保持 NULL，读侧据此省略 `usage` 键。写 0 会被读成
 * 「确实调过模型、用量是 0」，那是另一种谎（见 `RunUsage` 的注释）。
 */
function usageOf(agent: { readonly state?: { readonly messages: readonly AgentMessageLike[] } }, before: number): UsageTotals | undefined {
  const added = (agent.state?.messages ?? []).slice(before).filter((message) => message.role === 'assistant')
  if (added.length === 0) return undefined

  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  for (const message of added) {
    input += message.usage?.input ?? 0
    output += message.usage?.output ?? 0
    cacheRead += message.usage?.cacheRead ?? 0
    cacheWrite += message.usage?.cacheWrite ?? 0
  }
  return { input, output, cacheRead, cacheWrite, modelCalls: added.length }
}

/** `pi` 的 assistant 消息里本卡用到的两个字段；不引 runtime 内部类型，读的是一个结构。 */
interface AgentMessageLike {
  readonly role?: string
  readonly usage?: { readonly input?: number; readonly output?: number; readonly cacheRead?: number; readonly cacheWrite?: number }
}

/**
 * 把这一轮的用量写下去；**必须在终态落库之前**调用（`run.end` 到达后立刻读要能读到）。
 *
 * 写失败只 warn、不上抛：用量是观测数据，不是这一轮的产出——因为记不上账就把一次成功的 run
 * 收口成 Failed，是拿观测去改业务结论。真正该被发现的接线错误由 store 层的 `recordUsage`
 * 自己抛（run 不存在），在测试里直接验。
 */
async function recordUsageOf(
  wiring: AgentRunnerOptions['recordUsage'],
  agent: { readonly state?: { readonly messages: readonly AgentMessageLike[] } },
  before: number,
  runId: string,
  logger: RunHubLogger | undefined
): Promise<void> {
  if (wiring === undefined) return
  const usage = usageOf(agent, before)
  // 一次上游响应都没发生：五个列保持 NULL，读侧省略 `usage` 键（不写 0，理由见 `usageOf`）。
  if (usage === undefined) return

  try {
    await wiring(runId, usage)
  } catch (error) {
    logger?.warn({ err: error, runId, failure: 'usageWrite' }, '写入本轮用量失败：这一轮的数字缺一行，但不影响收口')
  }
}

/**
 * 这一轮的条目里若没有 `system`，补一条本部署的基础提示词。
 *
 * 为什么补：模型的上下文只由条目投影，`system` 也是其中一条。会话里那条 `seq=0` 的 system
 * 是新建会话时写下的；**没有会话的独立提交**没有任何条目，不补就等于让模型裸跑。
 * 已经有 system 的会话不补第二条——组装会把多条 system 合并成一段，重复注入是污染。
 *
 * `seq` 取 `-1`：它排在所有落库条目之前。这个条目**不落库**（没有会话就没有 `items` 行）。
 */
function withSystemItem(items: readonly Item[], runId: string, conversationId: string | undefined, content: string): readonly Item[] {
  if (items.some((item) => item.type === 'system')) return items
  const system: Item = {
    id: `sys_${runId}`,
    conversation_id: conversationId ?? runId,
    run_id: null,
    seq: -1,
    type: 'system',
    role: null,
    call_id: null,
    payload: { content },
    created_at: 0,
    completed_at: null,
    approval_status: null,
    approval_expires_at: null,
    approval_decided_at: null,
    approval_decided_by: null,
  }
  return [system, ...items]
}

/**
 * 把一个 runId 变成可执行的任务：
 *   run.start → pi 循环（翻译成产品事件）→ run.end
 *
 * run 边界在这里定义，所以不交给 pi 的 agent_start / agent_end。
 */
export function createAgentRunner(options: AgentRunnerOptions): (runId: string, identity: RequestIdentity, runOptions?: AgentRunOptions) => RunTask {
  // 注册表是进程级的，问一次就够：有没有能执行「跳转」的工具，决定要不要往 prompt 里列页面。
  const hasNavigateTool = options.registry.values().some((tool) => tool.manifest.kind === 'ui.navigate')

  return (runId, identity, runOptions) => async (input: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal) => {
    const translator = new EventTranslator({ runId, taskId: runId, registry: options.registry })

    let step = 0

    const routes = runOptions?.routes
    // 每次运行各自一份 prompt：页面清单只属于这一轮，进程级常量里放不下它。
    const systemPrompt = options.systemPrompt

    const ctx: RuntimeContext = {
      steps: { next: () => (step += 1) },
      maxToolCalls: options.maxToolCalls,
      confirmationSecret: options.confirmationSecret,
      statusProvider: () => options.readStatus?.(runId) ?? options.task.status,
      registry: options.registry,
      transport: options.createTransport(identity),
      audit: options.audit,
      // 不传就不加键：ctx 保持现有形状（`toolResultRecorder` 在 runtime 侧是可选的）。
      ...(options.toolResultRecorder === undefined ? {} : { toolResultRecorder: options.toolResultRecorder(runId) }),
      ...(options.toolCallRecorder === undefined ? {} : { toolCallRecorder: options.toolCallRecorder(runId) }),
      ...(options.approvalRequester === undefined ? {} : { approvalRequester: options.approvalRequester(runId) }),
      actor: identity.actor,
      task: { id: runId, status: options.task.status, granularity: options.task.granularity },
      signal,
      // 白名单只放 path：`runTool` 判的是「能不能跳」，标题与参数提示只对 prompt 有意义。
      // 只区分「没声明」与「声明了」：`[]` 是声明了「一个页面都没有」，必须原样传下去（fail closed），
      // 不能在这里归一成「没声明」，否则前端菜单为空时会变成随便跳。
      ...(routes === undefined ? {} : { routes: routes.map((route) => route.path) }),
      // 前端平面的出口接在事件流上：`ui.navigate` 由 runTool 在工具调用内部产出，
      // 翻译器只负责给它一个 seq。接在这里而不是翻译层，是因为翻译层看的是 pi 的事件，
      // 而「该不该跳转」是工具语义，只有 runTool 知道。
      navigate: (payload) => {
        emit(translator.emit('ui.navigate', payload))
      },
    }

    let attempted = 0
    let succeeded = 0
    /**
     * 其中「因为缺必填参数」失败的次数。
     *
     * 只认结构化字段：`tool.end.payload.missing` 是非空数组、`ok !== true`，**且**
     * `payload.reason === 'INPUT_SCHEMA_VIOLATION'`。**不解析错误文案**——
     * 文案改一次措辞，判定就漂一次；而 `missing` 是 ajv 从 `params.missingProperty` 直接给的。
     *
     * 第二道闸（`reason`）是护栏：`details.missing` 不是入参缺参专属的字段——权限拒绝也带
     * 一个叫 `missing` 的数组（里面是权限名，如 `pump:read`）。只按形状认，会把一次
     * `PERMISSION_DENIED / MISSING_PERMISSION` 错读成「等你补字段」并让这一轮以 `completed` 收口。
     */
    let missingFailures = 0

    // 裁决续做：这一轮若是「人批了/驳了某次调用」触发的，先把那次调用结掉再组装上下文。
    // 顺序不能换——先组装的话，条目里还没有那条 output，模型会以为这次调用仍在等结果。
    const resumed = await resumeApprovedCall({
      wiring: options.approval,
      runId,
      conversationId: runOptions?.conversationId,
      triggerItemId: runOptions?.triggerItemId,
      actorId: identity.actor.id,
      ctx,
      translator,
      emit,
    })
    // 只有「工具真被跑过」才进调用账本：被驳回那次没有执行，记进来的话
    // `resolveRunStatus` 会把这一轮判成 Failed（驳回是预期内的业务结果，不是失败）。
    if (resumed?.resumed === true && resumed.executed) {
      attempted += 1
      if (resumed.succeeded) succeeded += 1
    }

    const items = await loadItemsOf(options.items, runOptions?.conversationId, runId, options.logger)

    // 装不下就不建 agent：`createAgent` 会抛 `RangeError('context_overflow')`，但那时上游请求
    // 的组装已经开始了。在这里停住，能保证「溢出这一轮一个字节都不发出去」。
    if (items?.overflow === true) throw new RangeError('context_overflow')

    const agent = createAgent({
      streamFn: options.streamFn,
      model: options.model,
      ctx,
      // 与预检同一个上限：`maxExchanges` 仍取 runtime 缺省（本卡不开放）。
      budget: { ...DEFAULT_ASSEMBLE_BUDGET, maxBytes: options.contextMaxBytes ?? DEFAULT_ASSEMBLE_BUDGET.maxBytes },
      initialItems: withSystemItem(items?.items ?? [], runId, runOptions?.conversationId, systemPrompt),
      ...(routes === undefined || routes.length === 0 || !hasNavigateTool ? {} : { routes: renderRouteSection(routes) }),
      ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
    })
    const onAbort = (): void => agent.abort()
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    agent.subscribe((event) => {
      for (const envelope of translator.translate(event)) {
        if (envelope.type === 'tool.end') {
          attempted += 1
          const payload = envelope.payload as { ok?: boolean; missing?: unknown; reason?: unknown }
          if (payload.ok === true) succeeded += 1
          // 缺参只认「入参 schema 校验失败」那一种 reason：别的失败就算带着 `missing` 数组（权限拒绝
          // 的 `details.missing` 是权限名清单）也不算缺参，否则会把拒绝当成「等你补字段」。
          else if (payload.reason === 'INPUT_SCHEMA_VIOLATION' && Array.isArray(payload.missing) && payload.missing.length > 0) missingFailures += 1
        }
        emit(envelope)
      }
    })

    // 会话 id 只在真有会话时出现，**不拿 runId 顶替**：协议里它是「这一轮所属的会话」，
    // 不是「这次运行」的别名。顶上去等于对客户端说谎——互不相关的两次提交会被读成同一串对话，
    // 而真正的多轮会话（同一 conversationId）反而看不出区别。
    emit(
      translator.emit('run.start', {
        ...(runOptions?.conversationId === undefined ? {} : { conversationId: runOptions.conversationId }),
        actor: { id: identity.actor.id, name: identity.actor.name },
      })
    )

    // 终态只在收口处算一次：正常 resolve 与抛错走同一条路径，免得两处各写一遍再分叉。
    const emitTerminal = (error?: unknown): void => {
      const outcome = resolveTerminalOutcome({ aborted: signal.aborted, reason: signal.reason, attempted, succeeded, missingFailures, error })
      if (outcome.error !== undefined) {
        emit(translator.emit('error', { code: outcome.error.code, message: outcome.error.message, retryable: false }))
      }
      // `needsInput` 只在「缺参收口」那一支出现：成功/失败/取消都不带这个键
      // （带 `false` 也会让 `Object.hasOwn` 为真，面板就得猜「false 是什么意思」）。
      emit(translator.emit('run.end', { status: outcome.status, ...(outcome.needsInput === true ? { needsInput: true } : {}) }))
    }

    // 切片基线取在 `prompt()` **之前**：`initialItems` 投影出来的历史消息已经在 `state.messages` 里，
    // 它们的 `usage` 是全零的 `ELIDED_USAGE`（`assemble.ts:58-65`），必须排除在新账之外。
    const messagesBefore = agent.state?.messages.length ?? 0

    try {
      await agent.prompt(input)
      // 用量写在终态之前：`run.end` 一旦被放行，读侧立刻就要能读到这一轮的 token。
      await recordUsageOf(options.recordUsage, agent, messagesBefore, runId, options.logger)
      // 上游模型失败时 pi **不抛错**：provider 把失败记在 assistant 消息上
      // （`stopReason='error'` + `errorMessage`，见 `pi-ai/dist/api/openai-completions.js`），
      // Agent 在 `turn_end` 把它汇总进 `state.errorMessage`（`pi-agent-core/dist/agent.js:424`），
      // 而每次 run 开始时它会先被清成 `undefined`（同文件 `:357`），所以正常成功的回合读不到值。
      // 不读它，一次「228ms 结束、零调用」的上游 401 就会被判成 Completed。
      // `?.` 不是防御性噪音：`createAgent` 在测试里会被整体替换成只实现 `prompt` 的桩，
      // 那些桩没有 `state`。读不到就等于「这一轮没有上游错误」。
      const upstreamError = agent.state?.errorMessage
      emitTerminal(upstreamError)
    } catch (error) {
      // 中止后 `prompt()` 再抛错：终态仍由中止原因决定（`cancelled`/`timeout`），
      // 但这条异常不能静默丢弃——否则「取消时到底发生了什么」在日志里没有痕迹。
      // 正常收口的 cancelled 不刷日志，只有这一支留痕。
      if (signal.aborted) {
        // 以 `err`（不是 `error`）记录：pino 的 err 序列化器只认这个键，
        // 用普通键会被深度递归展开——自定义属性原样落盘，同时 type/message/stack 反而丢掉。
        options.logger?.warn({ runId, reason: signal.reason, err: error }, '运行被中止后 agent 循环抛错，终态按中止原因收口')
      }
      // 失败/中止也可能已经花掉 token（模型答了第一段、第二段 429 失败是常态）：
      // 这一支同样先落用量，再收口。仍是「先写账、后写终态」。
      await recordUsageOf(options.recordUsage, agent, messagesBefore, runId, options.logger)
      emitTerminal(error)
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
}
