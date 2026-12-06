import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { AuditSink, ConfirmationGate, RuntimeContext, RuntimeTask, ToolRegistry, Transport } from '@eosway/lodestar-runtime'
import { describeError, type RunEndStatus, type SseEnvelope, type TaskStatus } from '@eosway/lodestar-spec'
import { EventTranslator, createAgent } from '@eosway/lodestar-runtime'

import type { RequestIdentity } from './identity.js'
import { createConfirmationGate, type ConfirmationSessions } from './run/confirm-gate.js'
import type { RunHubLogger, RunTask } from './run/index.js'

/** 有工具调用且全部失败时，任务没有产出可验证的业务结果。 */
export function resolveRunStatus(attempted: number, succeeded: number): 'completed' | 'failed' {
  return attempted > 0 && succeeded === 0 ? 'failed' : 'completed'
}

/** `run.end` 的终态；`error` 有值时要先发一条 `error` 事件再发 `run.end`。 */
export interface TerminalOutcome {
  /** 词表由 spec 的 `RUN_END_STATUSES` 推导：这里再写一遍就是第二个真相。 */
  readonly status: RunEndStatus
  readonly error?: { readonly code: 'TIMEOUT' | 'INTERNAL'; readonly message: string }
}

export interface TerminalInput {
  readonly aborted: boolean
  readonly reason?: unknown
  readonly attempted: number
  readonly succeeded: number
  /** `agent.prompt()` 抛出来的错误；正常 resolve 时为 undefined。 */
  readonly error?: unknown
}

function abortMessage(reason: unknown): string {
  return typeof reason === 'string' && reason.length > 0 ? `运行被中止：${reason}` : '运行被中止'
}

/**
 * 决定一个 run 的终态：**中止原因优先于调用统计**（decision 31）。
 *
 * `agent.abort()` 之后 `agent.prompt()` 是正常 resolve 的，只看调用统计会把取消与
 * 超时都记成 `completed`——一个说成功的即时视图比没有视图更糟。正常路径与异常路径
 * 共用这一个判断，避免两条路径再次分叉。
 */
export function resolveTerminalOutcome(input: TerminalInput): TerminalOutcome {
  if (input.aborted) {
    if (input.reason === 'cancelled') return { status: 'cancelled' }
    if (input.reason === 'timeout') return { status: 'failed', error: { code: 'TIMEOUT', message: '运行超时，已终止' } }
    return { status: 'failed', error: { code: 'INTERNAL', message: abortMessage(input.reason) } }
  }

  if (input.error !== undefined) {
    return { status: 'failed', error: { code: 'INTERNAL', message: describeError(input.error) } }
  }

  return { status: resolveRunStatus(input.attempted, input.succeeded) }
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
export function createAgentRunner(options: AgentRunnerOptions): (runId: string, identity: RequestIdentity) => RunTask {
  return (runId, identity) => async (input: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal) => {
    const translator = new EventTranslator({ runId, taskId: runId, registry: options.registry })

    let step = 0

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
    }

    let attempted = 0
    let succeeded = 0

    const agent = createAgent({ streamFn: options.streamFn, model: options.model, systemPrompt: options.systemPrompt, ctx })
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

    emit(translator.emit('run.start', { conversationId: runId, actor: { id: identity.actor.id, name: identity.actor.name } }))

    // 终态只在收口处算一次：正常 resolve 与抛错走同一条路径，免得两处各写一遍再分叉。
    const emitTerminal = (error?: unknown): void => {
      const outcome = resolveTerminalOutcome({ aborted: signal.aborted, reason: signal.reason, attempted, succeeded, error })
      if (outcome.error !== undefined) {
        emit(translator.emit('error', { code: outcome.error.code, message: outcome.error.message, retryable: false }))
      }
      emit(translator.emit('run.end', { status: outcome.status }))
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
