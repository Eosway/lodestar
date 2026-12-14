import type { AuditEvent, AuditSink } from '@eosway/lodestar-runtime'
import type { ErrorCode } from '@eosway/lodestar-spec'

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

/**
 * 写完之后再把这次调用的成败告诉别人。
 *
 * 目前只有一个消费者：`items-recorder` 要用它给 `function_call_output` 定 `is_error`，
 * 并把它写进条目的顶层 `code`（面板靠它区分「被驳回」与「工具失败」——两者都写
 * `is_error: true`，只有码不同）。
 *
 * 成败与码在这里是**已经判定的事实**（`AuditEvent.ok` / `AuditEvent.code`），不是重新推断的——
 * 两个地方各推一次，迟早出现「条目说成功、审计说失败」。
 */
export interface AuditOutcomeHook {
  (runId: string, toolCallId: string, ok: boolean, code?: ErrorCode): void
}

/** 把 runTool 的审计事件写入 RunStore 的工具调用表。 */
export class RunStoreAuditSink implements AuditSink {
  readonly #store: RunStore
  readonly #lookup: AuditToolCallLookup | undefined
  readonly #onOutcome: AuditOutcomeHook | undefined

  constructor(store: RunStore, lookup?: AuditToolCallLookup, onOutcome?: AuditOutcomeHook) {
    this.#store = store
    this.#lookup = lookup
    this.#onOutcome = onOutcome
  }

  async write(event: AuditEvent): Promise<void> {
    if (!event.taskId) return

    const providerCallId = this.#lookup?.toolCallIdOf(event.taskId, event.stepIndex)

    await this.#store.appendToolInvocation({
      id: event.id,
      runId: event.taskId,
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

    // 成败在 `appendToolInvocation` 之后交出去：写库失败时不该让条目侧先知道一个「成功」。
    if (providerCallId !== undefined) this.#onOutcome?.(event.taskId, providerCallId, event.ok, event.code)
  }
}
