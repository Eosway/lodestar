import type { AuditEvent, AuditSink } from '@eosway/lodestar-runtime'

import type { RunStore } from './store/index.js'

/**
 * 把 runTool 的审计事件写入 RunStore 的工具调用表。
 *
 * 审计事件本身不带 provider 的调用 id（`AuditEvent` 没有这个字段，那是 runtime 的契约），
 * 而回放需要它把 `function_call` 与 `function_call_output` 配对。所以这里向调用方要一个
 * **查表**：按 (runId, stepIndex) 取这次调用的 `toolCallId`——来源必须是事件流里那个 id，
 * 不是在这里另造的东西（步号顶替会让回放拼出两条互不相认的消息）。
 *
 * 查不到就留空：老 run、直接调 `runTool` 的嵌入方本来就没有 provider id，编一个比空着更糟。
 */
export interface AuditToolCallLookup {
  toolCallIdOf(runId: string, stepIndex: number): string | undefined
}

/** 把 runTool 的审计事件写入 RunStore 的工具调用表。 */
export class RunStoreAuditSink implements AuditSink {
  readonly #store: RunStore
  readonly #lookup: AuditToolCallLookup | undefined

  constructor(store: RunStore, lookup?: AuditToolCallLookup) {
    this.#store = store
    this.#lookup = lookup
  }

  async write(event: AuditEvent): Promise<void> {
    if (!event.taskId) return

    const providerCallId = this.#lookup?.toolCallIdOf(event.taskId, event.stepIndex)

    await this.#store.appendToolInvocation({
      id: event.id,
      runId: event.taskId,
      taskId: event.taskId,
      stepIndex: event.stepIndex,
      capset: event.capset,
      capsetVersion: event.capsetVersion,
      tool: event.tool,
      argsHash: event.inputHash,
      ok: event.ok,
      code: event.code,
      actorId: event.actorId,
      actorName: event.actorName,
      riskLevel: event.riskLevel,
      reason: event.reason,
      httpStatus: event.httpStatus,
      elapsedMs: event.elapsedMs,
      createdAt: event.at,
      inputPayload: event.input,
      outputPayload: event.output,
      ...(providerCallId === undefined ? {} : { providerCallId }),
    })
  }
}
