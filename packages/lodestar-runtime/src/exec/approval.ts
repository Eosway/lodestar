import type { RegisteredTool } from '../registry.js'

import type { ApprovalRequester, ToolCall } from './contracts.js'

/**
 * 资产没写 `confirmation.ttlSeconds` 时的确认时限（毫秒）。
 *
 * 唯一来源：`ApprovalDraft.expiresAt` 是它唯一的消费者。以前这个字面量住在 `contracts.ts`，
 * 因为 runtime 还要按它「等人」——等人这条路没了，它就只是挂起时的时限，跟着消费者搬到这里。
 */
const DEFAULT_APPROVAL_TTL_MS = 120_000

/**
 * 到确认处就该结束本轮吗。
 *
 * 三个条件同时成立才挂起：工具声明了必须确认、这次调用还没有令牌、宿主提供了挂起接缝。
 * **令牌那个条件不能省**：批准后的续做（新 run 带着令牌重放同一次调用）如果再挂起，
 * 就会永远停在同一个地方——人批过一次，模型却再也走不过去。
 *
 * 返回 requester 而不是布尔，是为了让调用方不必对同一个字段做第二次收窄（也不用 `!`）。
 */
export function approvalRequesterFor(
  tool: RegisteredTool,
  call: ToolCall,
  ctx: { readonly approvalRequester?: ApprovalRequester }
): ApprovalRequester | undefined {
  if (tool.manifest.confirmation?.required !== true) return undefined
  if (call.confirmationToken !== undefined) return undefined
  return ctx.approvalRequester
}

/**
 * 挂起的截止时刻（epoch ms）：只看资产声明的 `ttlSeconds`，缺省用 `DEFAULT_APPROVAL_TTL_MS`。
 *
 * 不读环境变量：TTL 的配置键随 sweeper 一起进 `env/`，那是另一张卡。`now` 由 ctx 注入，
 * 测试与线上用同一个算式。
 */
export function approvalExpiresAt(tool: RegisteredTool, now: number): number {
  const ttlSeconds = tool.manifest.confirmation?.ttlSeconds
  return now + (ttlSeconds === undefined ? DEFAULT_APPROVAL_TTL_MS : ttlSeconds * 1000)
}
