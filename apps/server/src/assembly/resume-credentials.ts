import type { LifecyclePersistence, PendingVerificationFact, RunId, TrustedScope } from '@eosway/lodestar-control'

export interface ResumeEligibilityInput {
  readonly lifecycle: LifecyclePersistence
  readonly clock: { now(): number }
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly pageLimit?: number
}

export type ResumeEligibility =
  | { readonly kind: 'not-found' }
  | { readonly kind: 'not-resumable'; readonly reason: 'terminal-no-verify' | 'no-work' | 'cancelled' }
  | { readonly kind: 'eligible'; readonly reason: 'wait' | 'work' | 'verify'; readonly verifyDispatches: readonly string[] }

const DEFAULT_PAGE_LIMIT = 50
const MAX_PAGES = 2048

export function pendingVerificationWorkable(item: PendingVerificationFact, now: number): boolean {
  if (item.verificationRevision === undefined || item.readCapabilityRef === undefined || item.boundReadTarget === undefined) return false
  if (item.verificationDeadline === undefined || now >= item.verificationDeadline) return false
  if (item.attempts >= item.maxAttempts) return false
  return true
}

export async function findPendingVerifyDispatches(
  input: ResumeEligibilityInput
): Promise<{ readonly kind: 'ok'; readonly dispatches: readonly string[] } | { readonly kind: 'failed' }> {
  const limit = Math.max(1, Math.min(200, input.pageLimit ?? DEFAULT_PAGE_LIMIT))
  const now = input.clock.now()
  const dispatches: string[] = []
  let afterDispatchId: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await input.lifecycle.readPendingVerificationPage({
      scope: input.scope,
      ...(afterDispatchId === undefined ? {} : { afterDispatchId }),
      limit,
    })
    if (!result.ok) return { kind: 'failed' }
    for (const item of result.value) {
      if (item.runId !== input.runId) continue
      if (pendingVerificationWorkable(item, now)) dispatches.push(item.dispatchId)
    }
    if (result.value.length < limit) break
    const last = result.value[result.value.length - 1]
    if (last === undefined || last.dispatchId === afterDispatchId) break
    afterDispatchId = last.dispatchId
  }
  return { kind: 'ok', dispatches }
}

export async function directedPrecheck(input: ResumeEligibilityInput): Promise<ResumeEligibility> {
  const stateResult = await input.lifecycle.readLifecycleRunState({ scope: input.scope, runId: input.runId })
  if (!stateResult.ok) {
    return stateResult.failure.kind === 'not-found' ? { kind: 'not-found' } : { kind: 'not-resumable', reason: 'no-work' }
  }
  const state = stateResult.value
  const verify = await findPendingVerifyDispatches(input)
  if (verify.kind === 'failed') return { kind: 'not-resumable', reason: 'no-work' }
  const dispatches = verify.dispatches
  const now = input.clock.now()
  if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') {
    if (dispatches.length === 0) return { kind: 'not-resumable', reason: 'terminal-no-verify' }
    return { kind: 'eligible', reason: 'verify', verifyDispatches: dispatches }
  }
  if (state.cancelRequestedAt !== undefined) {
    if (dispatches.length > 0) return { kind: 'eligible', reason: 'verify', verifyDispatches: dispatches }
    return { kind: 'not-resumable', reason: 'cancelled' }
  }
  if (state.openWaits.some((wait) => wait.deadline === undefined || now < wait.deadline)) {
    return { kind: 'eligible', reason: 'wait', verifyDispatches: dispatches }
  }
  if (state.openRound !== undefined && state.openRound.status !== 'closed' && now < state.openRound.deadline) {
    return { kind: 'eligible', reason: 'work', verifyDispatches: dispatches }
  }
  if (state.batch !== undefined && !state.batch.committed) {
    return { kind: 'eligible', reason: 'work', verifyDispatches: dispatches }
  }
  if (state.calls.some((call) => call.conclusion === undefined)) {
    return { kind: 'eligible', reason: 'work', verifyDispatches: dispatches }
  }
  if (dispatches.length > 0) {
    return { kind: 'eligible', reason: 'verify', verifyDispatches: dispatches }
  }
  return { kind: 'not-resumable', reason: 'no-work' }
}

export interface ResumeIdempotencyEntry {
  readonly runId: string
  readonly accepted: true
  readonly acceptedAt: number
  readonly expiresAt: number
  readonly branch: string
}

export interface ResumeIdempotencyCacheOptions {
  readonly now: () => number
  readonly ttlMs?: number
  readonly capacity?: number
}

export class ResumeIdempotencyCache {
  readonly #now: () => number
  readonly #ttlMs: number
  readonly #capacity: number
  readonly #entries = new Map<string, ResumeIdempotencyEntry>()

  constructor(options: ResumeIdempotencyCacheOptions) {
    this.#now = options.now
    this.#ttlMs = options.ttlMs ?? 600_000
    this.#capacity = options.capacity ?? 1024
  }

  #key(scope: TrustedScope, runId: string, branch: string, commandId: string): string {
    return `${scope.subjectId}\u0000${scope.domainId}\u0000${runId}\u0000${branch}\u0000${commandId}`
  }

  #prune(now: number): void {
    for (const [key, entry] of this.#entries) {
      if (now >= entry.expiresAt) this.#entries.delete(key)
    }
  }

  get(scope: TrustedScope, runId: string, branch: string, commandId: string): ResumeIdempotencyEntry | undefined {
    const now = this.#now()
    this.#prune(now)
    const entry = this.#entries.get(this.#key(scope, runId, branch, commandId))
    if (entry === undefined || now >= entry.expiresAt) {
      if (entry !== undefined) this.#entries.delete(this.#key(scope, runId, branch, commandId))
      return undefined
    }
    return entry
  }

  set(
    scope: TrustedScope,
    runId: string,
    branch: string,
    commandId: string,
    value: { readonly runId: string; readonly accepted: true }
  ): ResumeIdempotencyEntry {
    const now = this.#now()
    this.#prune(now)
    const key = this.#key(scope, runId, branch, commandId)
    if (!this.#entries.has(key) && this.#entries.size >= this.#capacity) {
      let oldestKey: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [candidateKey, entry] of this.#entries) {
        if (entry.acceptedAt < oldestAt) {
          oldestAt = entry.acceptedAt
          oldestKey = candidateKey
        }
      }
      if (oldestKey !== undefined) this.#entries.delete(oldestKey)
    }
    const entry: ResumeIdempotencyEntry = {
      runId: value.runId,
      accepted: true,
      acceptedAt: now,
      expiresAt: now + this.#ttlMs,
      branch,
    }
    this.#entries.set(key, entry)
    return entry
  }

  clear(): void {
    this.#entries.clear()
  }

  size(): number {
    this.#prune(this.#now())
    return this.#entries.size
  }
}

export function createResumeIdempotencyCache(options: ResumeIdempotencyCacheOptions): ResumeIdempotencyCache {
  return new ResumeIdempotencyCache(options)
}
