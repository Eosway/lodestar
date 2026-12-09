import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { AuditSink, ConfirmationGate, RuntimeContext, RuntimeTask, ToolRegistry, Transport } from '@eosway/lodestar-runtime'
import type { SseEnvelope, RouteHint, TaskStatus } from '@eosway/lodestar-spec'
import { EventTranslator, createAgent } from '@eosway/lodestar-runtime'

import type { RequestIdentity } from './identity.js'
import { withRouteSection } from './prompt.js'
import { createConfirmationGate, type ConfirmationSessions } from './run/confirm-gate.js'
import type { RunHubLogger, RunTask } from './run/index.js'
import { resolveTerminalOutcome } from './run/terminal.js'

/** 一次提交带来的运行期选项；不落库，只活在这一轮。 */
export interface AgentRunOptions {
  /** 客户端声明的可跳转页面：进 system prompt，并在 `runTool` 里当白名单。 */
  readonly routes?: readonly RouteHint[]
  /**
   * 这一轮所属的会话；只用来给 `run.start` 事件填一个**真实**的会话 id（缺省时沿用 runId）。
   *
   * 刻意不读会话历史：本轮「只存不注入」。带上 id 不等于带上上下文，
   * 把历史拼进 prompt 是另一张卡的事，不是这里顺手的事。
   */
  readonly conversationId?: string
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
  /** 读取 run 的实时状态；缺省时沿用静态 status。 */
  readonly readStatus?: (runId: string) => TaskStatus | undefined
  /** 会话内确认的记账方；缺省时 gate 不接，缺令牌的写调用照旧立刻报 `CONFIRMATION_REQUIRED`。 */
  readonly confirmations?: ConfirmationSessions
  /** 异常留痕出口；缺省不记录。形状与 `RunHub` 共用，避免出现第二种日志约定。 */
  readonly logger?: RunHubLogger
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

    const agent = createAgent({ streamFn: options.streamFn, model: options.model, systemPrompt, ctx })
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

    // 会话 id 用真实的那个（缺省退回 runId）：协议字段早已存在，但多轮落地前它恒等于 runId，
    // 客户端没法据此把同一会话的几轮串起来。
    emit(translator.emit('run.start', { conversationId: runOptions?.conversationId ?? runId, actor: { id: identity.actor.id, name: identity.actor.name } }))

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
