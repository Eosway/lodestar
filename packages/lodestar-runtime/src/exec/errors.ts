import type { ErrorCode } from '@eosway/lodestar-spec'

let auditSequence = 0

export function nextAuditId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (crypto?.randomUUID) return `audit-${crypto.randomUUID()}`

  auditSequence += 1
  return `audit-${Date.now().toString(36)}-${auditSequence.toString(36)}`
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function transportErrorCode(error: unknown): ErrorCode {
  const name = (error as { name?: unknown } | undefined)?.name
  return name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'UPSTREAM_UNAVAILABLE'
}

export function httpErrorCode(status: number): ErrorCode {
  if (status === 429) return 'RATE_LIMITED'
  if (status === 401 || status === 403) return 'UPSTREAM_UNAUTHORIZED'
  if (status === 404) return 'NOT_FOUND'
  if (status === 409) return 'CONFLICT'
  if (status >= 400 && status < 500) return 'PRECONDITION_FAILED'
  return 'UPSTREAM_UNAVAILABLE'
}
