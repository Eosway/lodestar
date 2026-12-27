import { ERROR_CODES, isRetryable, type ErrorCode } from '@eosway/lodestar-spec'

/**
 * 服务端 v0.4 运行时路由级错误码（N1–N14 + 身份头校验）。
 *
 * W5c 切到唯一协调器路径后按最终树一次性重算：旧会话/表单/旧审批/归档/能力路由已退场，
 * 对应码不再发射，也不再列在这里。码表由 `scripts/check-wire-codes.mjs` 守卫：
 * 服务端 N1–N14 能发出的码必须 ⊆ 本表（框架 404 `not_found` 走 ALLOWLIST）。
 */
export const WIRE_ERROR_CODES = [
  'run_finished',
  'run_not_found',
  'missing_identity',
  'missing_credential',
  'missing_permissions',
  'invalid_identity',
  'invalid_decision',
  'conversation_not_found',
  'invalid_limit',
  'invalid_after_seq',
  'invalid_after',
  'invalid_routes',
  'routes_too_large',
  'invalid_idempotency_key',
  'invalid_input',
  'wait_not_found',
  'wait_already_decided',
  'wait_already_submitted',
  'wait_expired',
  'wait_cancelled',
  'wait_kind_mismatch',
  'wait_input_version_conflict',
  'invalid_wait_input',
  'idempotency_key_conflict',
  'invalid_title',
  'invalid_body',
  'invalid_archived',
  'invalid_include_archived',
  'conversation_busy',
  'conversation_archived',
  'run_not_resumable',
  'stale_authorization_revision',
  'reauthorization_not_required',
  'authorization_context_lost',
  'authorization_revoked',
  'authorization_unavailable',
  'event_cursor_out_of_range',
] as const

export type WireErrorCode = (typeof WIRE_ERROR_CODES)[number]

export type LodestarErrorCode = ErrorCode | WireErrorCode | 'UNAUTHENTICATED' | 'NETWORK_ERROR' | 'STREAM_ERROR' | 'ABORTED' | 'HTTP_ERROR'

export interface LodestarErrorOptions {
  readonly status?: number
  readonly retryable?: boolean
  readonly details?: unknown
  readonly cause?: unknown
}

export class LodestarError extends Error {
  readonly code: LodestarErrorCode
  readonly status?: number
  readonly retryable: boolean
  readonly details?: unknown

  constructor(code: LodestarErrorCode, message: string, options: LodestarErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'LodestarError'
    this.code = code
    this.status = options.status
    this.retryable = options.retryable ?? false
    this.details = options.details
  }
}

/**
 * 从错误体里取错误码，两种线上一并认：
 * 任务级错误体用 `code`（spec `ErrorBody`），路由级错误体用 `error`（`apps/server/src/http.ts`）。
 */
function bodyCode(details: unknown): LodestarErrorCode | undefined {
  if (typeof details !== 'object' || details === null) return undefined
  const body = details as { code?: unknown; error?: unknown }
  // 逐个试「第一个能识别的」，而不是「有 `code` 就用 `code`」：
  // 否则未知的 `code` 会把已知的 `error`（例如 404 的 `run_archived`）吞掉，
  // 退化成按状态码猜一个错误码。
  for (const candidate of [body.code, body.error]) {
    if (typeof candidate !== 'string') continue
    if ((ERROR_CODES as readonly string[]).includes(candidate)) return candidate as ErrorCode
    if ((WIRE_ERROR_CODES as readonly string[]).includes(candidate)) return candidate as WireErrorCode
  }
  return undefined
}

function bodyRetryable(details: unknown): boolean | undefined {
  if (typeof details !== 'object' || details === null || !('retryable' in details)) return undefined
  const retryable = (details as { retryable?: unknown }).retryable
  return typeof retryable === 'boolean' ? retryable : undefined
}

export function errorForStatus(status: number, message: string, details?: unknown): LodestarError {
  const code =
    bodyCode(details) ??
    (status === 401
      ? 'UNAUTHENTICATED'
      : status === 403
        ? 'PERMISSION_DENIED'
        : status === 404
          ? 'NOT_FOUND'
          : status === 409
            ? 'CONFLICT'
            : status === 412
              ? 'PRECONDITION_FAILED'
              : status === 429
                ? 'RATE_LIMITED'
                : status === 504
                  ? 'TIMEOUT'
                  : status >= 500
                    ? 'UPSTREAM_UNAVAILABLE'
                    : status === 400 || status === 422
                      ? 'INVALID_ARGUMENT'
                      : 'HTTP_ERROR')
  const specCode = (ERROR_CODES as readonly string[]).includes(code) ? (code as ErrorCode) : undefined
  const retryable =
    code === 'authorization_unavailable' || code === 'authorization_revoked'
      ? false
      : (bodyRetryable(details) ?? (specCode ? isRetryable(specCode) : status === 429 || status >= 500))
  return new LodestarError(code, message, { status, retryable, details })
}
