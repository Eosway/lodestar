export type LodestarErrorCode = 'UNAUTHENTICATED' | 'NOT_FOUND' | 'INVALID_REQUEST' | 'NETWORK_ERROR' | 'STREAM_ERROR' | 'ABORTED' | 'HTTP_ERROR'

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

export function errorForStatus(status: number, message: string, details?: unknown): LodestarError {
  if (status === 401) return new LodestarError('UNAUTHENTICATED', message, { status, details })
  if (status === 404) return new LodestarError('NOT_FOUND', message, { status, details })
  if (status === 400 || status === 422) return new LodestarError('INVALID_REQUEST', message, { status, details })
  return new LodestarError('HTTP_ERROR', message, { status, retryable: status === 429 || status >= 500, details })
}
