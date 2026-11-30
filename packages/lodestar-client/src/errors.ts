import { ERROR_CODES, isRetryable, type ErrorCode } from '@eosway/lodestar-spec'

export type LodestarErrorCode = ErrorCode | 'UNAUTHENTICATED' | 'NETWORK_ERROR' | 'STREAM_ERROR' | 'ABORTED' | 'HTTP_ERROR'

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

function bodyCode(details: unknown): ErrorCode | undefined {
  if (typeof details !== 'object' || details === null || !('code' in details)) return undefined
  const code = (details as { code?: unknown }).code
  return typeof code === 'string' && (ERROR_CODES as readonly string[]).includes(code) ? (code as ErrorCode) : undefined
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
  const retryable = bodyRetryable(details) ?? (specCode ? isRetryable(specCode) : status === 429 || status >= 500)
  return new LodestarError(code, message, { status, retryable, details })
}
