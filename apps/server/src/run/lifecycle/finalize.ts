import type { AssistantPrivateState, RedactionMaskOptions, SessionEntry } from '@eosway/lodestar-runtime'
import type { RunEvent, RunView } from '@eosway/lodestar-spec'

import type { RuntimeStore } from '../../store/runtime/index.js'
import { triggerFault, type RuntimeFaultHooks } from '../fault-hooks.js'

/** 权威最终答复条目：无工具调用的 assistant_message，与 Run 终态、持久事件同事务提交。 */
export interface FinalAnswerEntryInput {
  readonly entryId: string
  readonly conversationId: string
  readonly createdAt: string
  readonly text: string
  readonly privateState?: AssistantPrivateState
}

export interface FinalizeRunWithAnswerInput {
  readonly actorId: string
  readonly runId: string
  readonly at: string
  /** 为空字符串时保持旧语义：Run 终态不写 answer 字段。 */
  readonly answer: string
  readonly entry: FinalAnswerEntryInput
  readonly redaction?: RedactionMaskOptions
  /** 仅测试注入的故障点钩子；生产不传。 */
  readonly faultHooks?: RuntimeFaultHooks
}

export interface FinalizeRunWithAnswerResult {
  readonly entry: SessionEntry
  readonly run: RunView
  readonly terminalEvent: RunEvent
  /** 同事务提交的全部持久事件（顺序：message.completed、entry.appended、run.finished）。 */
  readonly events: readonly RunEvent[]
}

/**
 * 运行收口的唯一入口：最终答复会话条目、Run 终态与持久事件一次事务提交。
 *
 * 失败/取消终态不经过本函数（无最终答复）。任一步抛错整批回滚，不留条目/事件/终态残留；
 * 重复收口由 updateRunStatus 的终态互斥拒绝并回滚先写的条目。
 */
export function finalizeRunWithAnswer(store: RuntimeStore, input: FinalizeRunWithAnswerInput): FinalizeRunWithAnswerResult {
  triggerFault(input.faultHooks, 'before_terminal_commit')
  return store.transaction((): FinalizeRunWithAnswerResult => {
    const appended = store.appendSessionEntry(
      input.actorId,
      {
        id: input.entry.entryId,
        conversationId: input.entry.conversationId,
        createdAt: input.entry.createdAt,
        runId: input.runId,
        kind: 'assistant_message',
        text: input.entry.text,
        toolCalls: [],
        ...(input.entry.privateState === undefined ? {} : { privateState: input.entry.privateState }),
      },
      input.redaction === undefined ? undefined : { redaction: input.redaction }
    )
    const completed = store.updateRunStatus(input.actorId, input.runId, {
      status: 'completed',
      at: input.at,
      ...(input.answer.length > 0 ? { answer: input.answer } : {}),
    })
    return {
      entry: appended.entry,
      run: completed.run,
      terminalEvent: completed.event,
      events: [...appended.events, completed.event],
    }
  })
}
