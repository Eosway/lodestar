import type { StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type {
  ApprovalRequester,
  AuditSink,
  ConfirmationGate,
  RuntimeContext,
  RuntimeTask,
  ToolCallRecorder,
  ToolRegistry,
  ToolResultRecorder,
  Transport,
} from '@eosway/lodestar-runtime'
import type { SseEnvelope, RouteHint, TaskStatus } from '@eosway/lodestar-spec'
import { EventTranslator, createAgent } from '@eosway/lodestar-runtime'

import type { RequestIdentity } from './identity.js'
import type { LoadedHistory } from './run/history-source.js'
import type { ConversationItems } from './run/items-source.js'
import { withRouteSection } from './prompt.js'
import { createConfirmationGate, type ConfirmationSessions } from './run/confirm-gate.js'
import type { RunHubLogger, RunTask } from './run/index.js'
import { resumeApprovedCall, type ApprovalResumeOptions } from './run/approval-resume.js'
import { resolveTerminalOutcome } from './run/terminal.js'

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
  /** 会话内确认的记账方；缺省时 gate 不接，缺令牌的写调用照旧立刻报 `CONFIRMATION_REQUIRED`。 */
  readonly confirmations?: ConfirmationSessions
  /** 异常留痕出口；缺省不记录。形状与 `RunHub` 共用，避免出现第二种日志约定。 */
  readonly logger?: RunHubLogger
  /**
   * 历史注入的接线：**只有开关打开时才给**，缺省等于「不注入」（与加这个键之前逐字节相同）。
   *
   * 把「怎么读」留给调用方（`load`）、把「怎么切」留给 runtime（`maxBytes`），runner 只做一件事：
   * 读失败就降级成没有历史。读库的异常不该让一轮跑不起来——历史是派生数据，与
   * `#recordConversation` 同一条原则。
   */
  readonly history?: {
    readonly maxBytes: number
    readonly load: (conversationId: string) => Promise<LoadedHistory>
  }
  /**
   * 会话条目注入的接线：同样**只有开关打开时才给**。
   *
   * 与 `history` 的分工：条目是落库事实，历史是它的上一代投影。两者都给时 `createAgent`
   * 以条目为准（`create-agent.ts` 的优先级注释），所以装配只要给其中一个就够——今天给的是
   * 这个，`history` 那条要到收缩步才删。
   */
  readonly items?: {
    readonly load: (conversationId: string) => Promise<ConversationItems>
  }
  /**
   * 思考档位；不给就沿用 pi 的缺省（`off`），`initialState` 里不会出现这个键。
   *
   * 只有一种情况会传：部署方显式要了「思考」且配了可用的写法（`LODESTAR_MODEL_THINKING_FORMAT`）。
   * 装配层负责那件事，runner 只做透传——档位本身与历史一样是进程级配置，不是每轮的选项。
   */
  readonly thinkingLevel?: ThinkingLevel
}

/**
 * 读这一轮要注入的历史；`undefined` 表示「不注入」。
 *
 * 三件事任一不成立就返回 `undefined`，而且都不是错误：没接线（开关关着）、没有会话、
 * 读失败。第四条——读到了但一轮都没有——同样不传键：runtime 那边「没有历史」的唯一表达
 * 就是**没有** `history`，空数组会被它当调用错误拒掉。
 */
async function loadHistoryOf(
  wiring: AgentRunnerOptions['history'],
  conversationId: string | undefined,
  runId: string,
  logger: RunHubLogger | undefined
): Promise<(LoadedHistory & { readonly maxBytes: number }) | undefined> {
  if (wiring === undefined || conversationId === undefined) return undefined

  try {
    const loaded = await wiring.load(conversationId)
    return loaded.turns.length === 0 ? undefined : { ...loaded, maxBytes: wiring.maxBytes }
  } catch (error) {
    // 与 `#recordConversation` 同一条原则：派生数据出错只留痕，不改这一轮的任何结果。
    logger?.warn({ err: error, runId, conversationId, failure: 'historyLoad' }, '读取会话历史失败：本轮按没有历史继续')
    return undefined
  }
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
    const systemPrompt = withRouteSection(options.systemPrompt, routes, hasNavigateTool)

    const gate: ConfirmationGate | undefined =
      options.confirmations === undefined ? undefined : createConfirmationGate({ runId, sessions: options.confirmations, sink: translator, emit, signal })

    const ctx: RuntimeContext = {
      steps: { next: () => (step += 1) },
      maxToolCalls: options.maxToolCalls,
      confirmationSecret: options.confirmationSecret,
      confirmation: gate,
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
    if (resumed?.resumed === true) {
      attempted += 1
      if (resumed.succeeded) succeeded += 1
    }

    // 历史在 `createAgent` 之前读：它既进 `initialState.messages`，也进 `run.start` 的载荷，
    // 两处必须是同一份数字。读失败或一轮都没有时是 `undefined`——那时一个键都不写。
    const history = await loadHistoryOf(options.history, runOptions?.conversationId, runId, options.logger)
    // 条目优先于历史（`createAgent` 的优先级注释）：装配只给其中一个，切换点在 `compose.ts`。
    const items = await loadItemsOf(options.items, runOptions?.conversationId, runId, options.logger)

    // 装不下就不建 agent：`createAgent` 会抛 `RangeError('context_overflow')`，但那时上游请求
    // 的组装已经开始了。在这里停住，能保证「溢出这一轮一个字节都不发出去」。
    if (items?.overflow === true) throw new RangeError('context_overflow')

    const agent = createAgent({
      streamFn: options.streamFn,
      model: options.model,
      systemPrompt,
      ctx,
      ...(items === undefined ? {} : { initialItems: items.items }),
      ...(history === undefined ? {} : { history: { turns: history.turns, maxBytes: history.maxBytes } }),
      ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
    })
    const onAbort = (): void => agent.abort()
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    agent.subscribe((event) => {
      for (const envelope of translator.translate(event)) {
        if (envelope.type === 'tool.end') {
          attempted += 1
          if ((envelope.payload as { ok?: boolean }).ok === true) succeeded += 1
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
        // 注入时留痕：轮数与丢弃数。**不放字节数**——字节裁断发生在 runtime 里，
        // 服务端报一个估算就是假精确（decision 53 §3）。
        ...(history === undefined ? {} : { history: { turns: history.turns.length, dropped: history.dropped } }),
      })
    )

    // 终态只在收口处算一次：正常 resolve 与抛错走同一条路径，免得两处各写一遍再分叉。
    const emitTerminal = (error?: unknown): void => {
      const outcome = resolveTerminalOutcome({ aborted: signal.aborted, reason: signal.reason, attempted, succeeded, error })
      if (outcome.error !== undefined) {
        emit(translator.emit('error', { code: outcome.error.code, message: outcome.error.message, retryable: false }))
      }
      // `reason` 只在有值时出现：正常收口的 `completed`/`failed` 载荷必须逐字节不变，
      // 多一个 `reason: undefined` 就不再是同一份协议（spec 侧它是可选键，不是空值键）。
      emit(translator.emit('run.end', outcome.reason === undefined ? { status: outcome.status } : { status: outcome.status, reason: outcome.reason }))
    }

    try {
      await agent.prompt(input)
      emitTerminal()
    } catch (error) {
      // 中止后 `prompt()` 再抛错：终态仍由中止原因决定（`cancelled`/`timeout`），
      // 但这条异常不能静默丢弃——否则「取消时到底发生了什么」在日志里没有痕迹。
      // 正常收口的 cancelled 不刷日志，只有这一支留痕。
      if (signal.aborted) {
        // 以 `err`（不是 `error`）记录：pino 的 err 序列化器只认这个键，
        // 用普通键会被深度递归展开——自定义属性原样落盘，同时 type/message/stack 反而丢掉。
        options.logger?.warn({ runId, reason: signal.reason, err: error }, '运行被中止后 agent 循环抛错，终态按中止原因收口')
      }
      emitTerminal(error)
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
}
