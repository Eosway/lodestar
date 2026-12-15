import type { ApprovalDraft, ApprovalRequester } from '@eosway/lodestar-runtime'
import type { ConfirmationCard } from '@eosway/lodestar-spec'

import type { ItemsRecorderLogger, RunStore } from '../store/index.js'
import { renderSummary } from './summary-template.js'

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
  /** 资产没显式写 `ttlSeconds` 时用的存活时长（毫秒），来自 `LODESTAR_APPROVAL_TTL_MS`。 */
  readonly approvalTtlMs: number
  /**
   * 资产自己声明的 `ttlSeconds`（毫秒）；`undefined` 表示没声明。
   *
   * 由装配方提供（它手里才有工具清单）：runtime 递来的 `draft.expiresAt` 已经把
   * 「manifest 还是运行期默认」拍成了一个绝对时刻，服务端从它反推不出来源，
   * 所以这里重新按名字问一次——**显式声明优先，没声明才用服务端配置**。
   */
  readonly manifestTtlMs?: (toolName: string) => number | undefined
  /** 注入时钟：到期是绝对时刻，测试要能不睡真实时间就检查它。 */
  readonly now?: () => number
  /**
   * 问「这个工具的确认策略是什么」——只为摘要与卡类别。
   *
   * 为什么挂起这条路要单独问一次：runtime 在 `tool-adapter.ts:64-74` 遇到 `approvalRequester`
   * **先 return**，`recordToolCall`（`:79`）根本走不到，所以待批条目的 `function_call` 只能由
   * 这里写。摘要如果不在这条路上也算一遍，面板看到的就永远是 `id=…, sn=…` 原文。
   *
   * 渲染仍然只有一处（`renderSummary`）：这里只负责把结果放进载荷。
   */
  readonly confirmationOf?: (tool: string) => { readonly summaryTemplate?: string; readonly card?: ConfirmationCard } | undefined
}

export function createApprovalRequester(options: ApprovalRequesterOptions): ApprovalRequester {
  const { store, suspender, runId, logger, approvalTtlMs } = options
  const now = options.now ?? (() => Date.now())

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

      // 到期时刻在这里定，不取 `draft.expiresAt`：那一份是 runtime 按「manifest 或它自己的
      // 默认等待时长」拍的绝对时刻，服务端分不出这两种来源，也就没法让配置键真正生效。
      // 规则与卡面一致：资产显式写了 `ttlSeconds` 就听资产的，否则听 `LODESTAR_APPROVAL_TTL_MS`。
      const manifestTtlMs = options.manifestTtlMs?.(draft.tool)
      const ttlMs = manifestTtlMs ?? approvalTtlMs

      const policy = options.confirmationOf?.(draft.tool)
      const summary = policy?.summaryTemplate === undefined ? undefined : renderSummary(policy.summaryTemplate, draft.argumentsJson)
      if (policy?.summaryTemplate !== undefined && summary === undefined) {
        // 与 recorder 侧同一口径：只报「谁、为什么」，**不带参数原文**（可能含设备号、人名、凭据）。
        logger?.warn(
          { tool: draft.tool, reason: 'template-unresolved', failure: 'summaryRender' },
          '待批条目的摘要渲染不出来：模板占位符没有全部命中，条目里不写摘要'
        )
      }

      await store.requestApproval({
        conversationId,
        runId,
        callId: draft.toolCallId,
        payload: {
          name: draft.tool,
          arguments: draft.argumentsJson,
          // 两个键都只在有值时出现：`summary: undefined` 会让 `Object.hasOwn` 为真。
          ...(summary === undefined ? {} : { summary }),
          ...(policy?.card === undefined ? {} : { card: policy.card }),
        },
        expiresAt: now() + ttlMs,
      })

      const suspended = suspender.suspendForApproval(runId, draft.toolCallId)
      if (!suspended) {
        // 追不上就留痕：条目已经写了 pending，但这一轮已经收口，没人会来等它。
        logger?.warn({ runId, toolCallId: draft.toolCallId, failure: 'approvalSuspendMissed' }, '待审批条目已写，但这一轮已经收口，挂起未生效')
      }
    },
  }
}
