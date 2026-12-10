import type { ApprovalDraft, ApprovalRequester } from '@eosway/lodestar-runtime'

import type { ItemsRecorderLogger, RunStore } from '../store/index.js'

/**
 * 挂起的落地一半：把「有人要批」写成一条待审批的 `function_call`，再让本轮停下来。
 *
 * 与 `store/items-recorder.ts` 的分工：那个记录的是**已经跑过**的调用，这个记录的是
 * **还没跑**的调用。两者都写 `function_call`，差别只在审批列——所以条目表上只有一种形态，
 * 回读时不需要另造一份「等待中」的结构。
 *
 * 三条顺序不能换：
 *   1. 先落库：`approval_status='pending'` 是客户端看到审批卡的唯一来源，abort 之后再写，
 *      读的人会先看到「这一轮结束了」却找不到要批什么；
 *   2. 再置标记 + abort（`suspendForApproval` 里做），收口据此把这次 abort 读成 completed；
 *   3. `request` 正常返回——runtime 等的是「abort 已经交出」，不是「这一轮已经跑完」。
 */
export interface ApprovalSuspender {
  /**
   * 置挂起标记并 abort 本轮；`false` 表示这个 run 已经不在了。
   *
   * `toolCallId` 不是可选的：挂起的正是**这一次**调用，事件流要按它把这一对帧整对滤掉。
   */
  suspendForApproval(runId: string, toolCallId: string): boolean
}

export interface ApprovalRequesterOptions {
  readonly store: RunStore
  readonly suspender: ApprovalSuspender
  readonly runId: string
  readonly logger?: ItemsRecorderLogger
}

export function createApprovalRequester(options: ApprovalRequesterOptions): ApprovalRequester {
  const { store, suspender, runId, logger } = options

  return {
    async request(draft: ApprovalDraft): Promise<void> {
      const run = await store.get(runId)
      const conversationId = run?.conversationId
      if (conversationId === undefined) {
        // 没有会话就没有条目流可挂审批卡，也没有「下一轮」可以接着做——这是装配错误，
        // 不是用户输入问题。抛出去让这一轮落 Failed，比静默 abort 成 completed 好：
        // 后者会让用户以为「在等审批」，而实际上没有任何地方能批。
        throw new Error(`approvalRequester: run 没有会话，无法挂起审批：${runId}`)
      }

      await store.requestApproval({
        conversationId,
        runId,
        callId: draft.toolCallId,
        payload: { name: draft.tool, arguments: draft.argumentsJson },
        expiresAt: draft.expiresAt,
      })

      const suspended = suspender.suspendForApproval(runId, draft.toolCallId)
      if (!suspended) {
        // 追不上就留痕：条目已经写了 pending，但这一轮已经收口，没人会来等它。
        logger?.warn({ runId, toolCallId: draft.toolCallId, failure: 'approvalSuspendMissed' }, '待审批条目已写，但这一轮已经收口，挂起未生效')
      }
    },
  }
}
