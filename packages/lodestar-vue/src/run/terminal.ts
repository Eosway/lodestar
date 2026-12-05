import type { ConfirmationOutcome } from '@eosway/lodestar-client/contract'

import type { LodestarTerminal, LodestarTerminalStatus } from '../types.js'

/** 服务端可能记录下来的四种结论；409 的 body 里带的 `decision` 只会是其中之一。 */
const CONFIRMATION_OUTCOMES: readonly ConfirmationOutcome[] = ['confirm', 'comment', 'cancel', 'expired']

/** 从 409 的 body 里取服务端既有结论；拿不到就返回 `undefined`（服务端个别竞态确实不给）。 */
export function outcomeOf(details: unknown): ConfirmationOutcome | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const decision = (details as { decision?: unknown }).decision
  return typeof decision === 'string' && (CONFIRMATION_OUTCOMES as readonly string[]).includes(decision) ? (decision as ConfirmationOutcome) : undefined
}

/** 解析 `expiresAt`；缺失或非法返回 `null`——不抛错，界面自行决定不显示倒计时。 */
export function parseExpiry(expiresAt: unknown): number | null {
  if (typeof expiresAt !== 'string') return null
  const at = Date.parse(expiresAt)
  return Number.isFinite(at) ? at : null
}

/**
 * 仅用于渲染：取终态的展示值，不区分权威性。
 *
 * 硬性禁止用它判断「是否已确认」——它把权威与未权威压成同一个字符串，正是那个信息的销毁点。
 * 任何据此行动的判断（关面板、上报成功、通知用户、写业务状态）都必须先窄化 `terminal.authoritative`。
 */
export function terminalStatusOf(terminal: LodestarTerminal | undefined): LodestarTerminalStatus | undefined {
  if (terminal === undefined) return undefined
  return terminal.authoritative ? terminal.status : terminal.provisionalStatus
}
