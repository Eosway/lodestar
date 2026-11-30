import type { ErrorCode } from '@eosway/lodestar-spec'

/** 判定结果：要么放行，要么给出可判定的拒绝原因。 */
export type Decision =
  { readonly ok: true } | { readonly ok: false; readonly code: ErrorCode; readonly reason: string; readonly details?: Record<string, unknown> }

export function allow(): Decision {
  return { ok: true }
}

export function deny(code: ErrorCode, reason: string, details?: Record<string, unknown>): Decision {
  return details ? { ok: false, code, reason, details } : { ok: false, code, reason }
}
