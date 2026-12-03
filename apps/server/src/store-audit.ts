import type { AuditEvent, AuditSink } from '@eosway/lodestar-runtime'

import type { RunStore } from './store/index.js'

/** 把 runTool 的审计事件写入 RunStore 的工具调用表。 */
export class RunStoreAuditSink implements AuditSink {
  readonly #store: RunStore

  constructor(store: RunStore) {
    this.#store = store
  }

  async write(event: AuditEvent): Promise<void> {
    if (!event.taskId) return

    await this.#store.appendToolInvocation({
      id: event.id,
      runId: event.taskId,
      taskId: event.taskId,
      stepIndex: event.stepIndex,
      purpose: event.purpose,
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
    })
  }
}
