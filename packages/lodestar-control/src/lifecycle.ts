import type { EpochMillis, RunFact, TrustedScope } from './facts.js'

export const LIFECYCLE_AUDIT_REASONS = Object.freeze([
  'authority-unavailable',
  'context-lost',
  'expired',
  'revoked',
  'resumed',
  'determinate-result',
  'user-cancelled',
  'completed',
  'failed',
] as const)

export type LifecycleAuditReason = (typeof LIFECYCLE_AUDIT_REASONS)[number]

export type LifecycleStoppedReason = 'model-length' | 'model-error' | 'aborted' | 'invalid-proposal'

export const STABLE_STOP_MESSAGES = {
  'model-length': { code: 'CONTEXT_OVERFLOW', message: 'Model output exceeded the limit.', retryable: false },
  'model-error': { code: 'INTERNAL', message: 'Model execution failed.', retryable: false },
  'invalid-proposal': { code: 'INTERNAL', message: 'Invalid model tool proposal.', retryable: false },
  aborted: { code: 'INTERNAL', message: 'Model execution was aborted.', retryable: false },
} as const

export const INITIAL_AUTHORIZATION_DELAY_MS = 1_800_000

export function initialAuthorizationDeadline(blockedAt: EpochMillis): EpochMillis {
  return blockedAt + INITIAL_AUTHORIZATION_DELAY_MS
}

export function isLifecycleAuditReason(value: string): value is LifecycleAuditReason {
  return (LIFECYCLE_AUDIT_REASONS as readonly string[]).includes(value)
}

export function mapRunStateToFact(status: string): RunFact['state'] {
  switch (status) {
    case 'queued':
      return 'accepted'
    case 'running':
      return 'running'
    case 'waiting':
      return 'waiting'
    case 'completed':
    case 'failed':
      return 'finished'
    case 'cancelled':
      return 'cancelled'
    default:
      throw new Error(`invalid persisted run status ${status}`)
  }
}

export function scopeKey(scope: TrustedScope): string {
  return `${scope.subjectId}\u0000${scope.domainId}`
}

let localCounter = 0

export function localId(prefix: string): string {
  localCounter += 1
  return `${prefix}_${Date.now().toString(36)}_${localCounter.toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

export function localDigest(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  let out = ''
  for (let seed = 0; seed < 8; seed += 1) {
    let hash = 2166136261 ^ Math.imul(seed + 1, 0x9e3779b9)
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index)
      hash = Math.imul(hash, 16777619)
    }
    out += (hash >>> 0).toString(16).padStart(8, '0')
  }
  return out
}
