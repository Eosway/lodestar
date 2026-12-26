import type { PendingVerificationFact, RecoveryPageRun, TrustedScope } from './facts.js'
import type { LifecyclePersistence } from './persistence.js'
import type { ClockPort } from './ports.js'

export interface RecoveryCursorState {
  readonly afterRunId?: string
}

export interface RecoveryScanResult {
  readonly runs: readonly RecoveryPageRun[]
  readonly pendingVerification: readonly PendingVerificationFact[]
}

/** Bounded, single-flight friendly recovery page scanner with process-only cursors. */
export function createLifecycleRecovery(deps: { readonly clock: ClockPort; readonly lifecycle: LifecyclePersistence; readonly limit?: number }): {
  scan(scope: TrustedScope): Promise<RecoveryScanResult>
  reset(): void
  readonly cursor: RecoveryCursorState
} {
  const limit = Math.min(100, Math.max(1, deps.limit ?? 100))
  const cursors = new Map<string, { afterRunId?: string; pendingAfter?: string }>()
  let lastKey: string | undefined
  const cursorFor = (scope: TrustedScope): { afterRunId?: string; pendingAfter?: string } => {
    const key = `${scope.subjectId}\u0000${scope.domainId}`
    lastKey = key
    let state = cursors.get(key)
    if (state === undefined) {
      state = {}
      cursors.set(key, state)
    }
    return state
  }
  return {
    get cursor() {
      const state = lastKey === undefined ? undefined : cursors.get(lastKey)
      return state?.afterRunId === undefined ? {} : { afterRunId: state.afterRunId }
    },
    reset() {
      cursors.clear()
      lastKey = undefined
    },
    async scan(scope) {
      const state = cursorFor(scope)
      let afterRunId = state.afterRunId
      let pendingAfter = state.pendingAfter
      const runs: RecoveryPageRun[] = []
      const pendingVerification: PendingVerificationFact[] = []
      for (let page = 0; page < 4; page += 1) {
        const result = await deps.lifecycle.readRecoveryPage({ scope, ...(afterRunId !== undefined ? { afterRunId } : {}), limit })
        if (!result.ok) break
        runs.push(...result.value.runs)
        if (result.value.nextAfterRunId === null) {
          state.afterRunId = undefined
          break
        }
        afterRunId = result.value.nextAfterRunId
        state.afterRunId = afterRunId
      }
      for (let page = 0; page < 4; page += 1) {
        const result = await deps.lifecycle.readPendingVerificationPage({
          scope,
          ...(pendingAfter !== undefined ? { afterDispatchId: pendingAfter as never } : {}),
          limit,
        })
        if (!result.ok) break
        pendingVerification.push(...result.value)
        if (result.value.length < limit) {
          state.pendingAfter = undefined
          break
        }
        pendingAfter = result.value[result.value.length - 1]?.dispatchId
        state.pendingAfter = pendingAfter
      }
      void deps.clock
      return { runs, pendingVerification }
    },
  }
}
