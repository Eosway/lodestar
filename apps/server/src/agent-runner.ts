import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { AuditSink, RuntimeContext, RuntimeTask, ScopeCheck, ToolRegistry, Transport } from '@eosway/lodestar-runtime'
import type { SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'
import { EventTranslator, createAgent } from '@eosway/lodestar-runtime'

import type { RequestIdentity } from './identity.js'
import type { RunTask } from './run-hub.js'

/** 有工具调用且全部失败时，任务没有产出可验证的业务结果。 */
export function resolveRunStatus(attempted: number, succeeded: number): 'completed' | 'failed' {
  return attempted > 0 && succeeded === 0 ? 'failed' : 'completed'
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
  /** 读取 run 的实时状态；缺省时沿用静态 status。 */
  readonly readStatus?: (runId: string) => TaskStatus | undefined
  /** 资源范围策略：`enforce` 要求提供 scope，`ignore` 表示本阶段不做范围判定。 */
  readonly scopePolicy?: 'enforce' | 'ignore'
  readonly scope?: ScopeCheck
}

/**
 * 把一个 runId 变成可执行的任务：
 *   run.start → pi 循环（翻译成产品事件）→ run.end
 *
 * run 边界在这里定义，所以不交给 pi 的 agent_start / agent_end。
 */
export function createAgentRunner(options: AgentRunnerOptions): (runId: string, identity: RequestIdentity) => RunTask {
  if (options.scopePolicy === 'enforce' && options.scope === undefined) {
    throw new Error('scopePolicy=enforce 时必须提供 scope')
  }

  return (runId, identity) => async (input: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal) => {
    const translator = new EventTranslator({ runId, taskId: runId, registry: options.registry })

    let step = 0
    const ctx: RuntimeContext = {
      steps: { next: () => (step += 1) },
      maxToolCalls: options.maxToolCalls,
      statusProvider: () => options.readStatus?.(runId) ?? options.task.status,
      scope: options.scope,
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

    try {
      await agent.prompt(input)
      emit(translator.emit('run.end', { status: resolveRunStatus(attempted, succeeded) }))
    } catch (error) {
      const reason = signal.reason as unknown
      if (reason === 'cancelled') {
        emit(translator.emit('run.end', { status: 'cancelled' }))
      } else if (reason === 'timeout') {
        emit(translator.emit('error', { code: 'TIMEOUT', message: '运行超时，已终止', retryable: false }))
        emit(translator.emit('run.end', { status: 'failed' }))
      } else {
        emit(translator.emit('error', { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error), retryable: false }))
        emit(translator.emit('run.end', { status: 'failed' }))
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
}
