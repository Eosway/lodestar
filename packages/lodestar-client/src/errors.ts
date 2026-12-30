import { ERROR_CODES, HTTP_ERROR_NUMBERS, isRetryable, type ErrorCode, type HttpErrorCode } from '@eosway/lodestar-spec'

export type WireErrorCode = Exclude<HttpErrorCode, 'not_found' | 'INTERNAL'>

export const WIRE_ERROR_CODES: readonly WireErrorCode[] = (Object.keys(HTTP_ERROR_NUMBERS) as HttpErrorCode[]).filter(
  (code): code is WireErrorCode => code !== 'not_found' && code !== 'INTERNAL'
)

export type LodestarErrorCode = ErrorCode | HttpErrorCode | 'UNAUTHENTICATED' | 'NETWORK_ERROR' | 'STREAM_ERROR' | 'ABORTED' | 'HTTP_ERROR'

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
