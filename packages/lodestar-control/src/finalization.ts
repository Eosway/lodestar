import type { FinalizeRunInput, FinalizeRunResult, PersistenceResult, RecordCancellationInput, RecordCancellationResult, RunId, TrustedScope } from './facts.js'
import type { LifecyclePersistence } from './persistence.js'
import type { ClockPort, ExecutionInstancePort } from './ports.js'
import { STABLE_STOP_MESSAGES, type LifecycleStoppedReason } from './lifecycle.js'

export interface LifecycleFinalization {
  cancel(
    input: Omit<RecordCancellationInput, 'now' | 'audit'> & { readonly audit?: RecordCancellationInput['audit'] }
  ): Promise<PersistenceResult<RecordCancellationResult>>
  cancelAndFinalize(input: {
    readonly scope: TrustedScope
    readonly commandId: string
    readonly runId: RunId
    readonly expectedCheckpointRevision: number
    readonly expectedOwner?: RecordCancellationInput['expectedOwner']
  }): Promise<PersistenceResult<FinalizeRunResult>>
  finalize(input: FinalizeRunInput): Promise<PersistenceResult<FinalizeRunResult>>
  stopped(input: {
    readonly scope: TrustedScope
    readonly commandId: string
    readonly runId: RunId
    readonly expectedCheckpointRevision: number
    readonly expectedOwner?: FinalizeRunInput['expectedOwner']
    readonly reason: LifecycleStoppedReason
  }): Promise<PersistenceResult<FinalizeRunResult>>
}

export function createLifecycleFinalization(deps: {
  readonly clock: ClockPort
  readonly lifecycle: LifecyclePersistence
  readonly executionInstances?: ExecutionInstancePort
}): LifecycleFinalization {
  return {
    cancel(input) {
      const now = deps.clock.now()
      return deps.lifecycle.recordCancellation({
        ...input,
        now,
        audit: input.audit ?? {
          action: 'run.cancel',
          actorId: input.scope.subjectId,
          at: now,
          source: 'subject',
          reason: 'user-cancelled',
          kind: 'run.cancelled',
        },
      })
    },
    async cancelAndFinalize(input) {
      return this.finalize({
        scope: input.scope,
        commandId: input.commandId,
        runId: input.runId,
        expectedCheckpointRevision: input.expectedCheckpointRevision,
        outcome: 'cancelled',
        cancelRequested: true,
        now: deps.clock.now(),
        ...(input.expectedOwner !== undefined ? { expectedOwner: input.expectedOwner } : {}),
        audit: {
          action: 'run.finalize',
          actorId: input.scope.subjectId,
          at: deps.clock.now(),
          source: 'subject',
          reason: 'user-cancelled',
          kind: 'run.finalized',
        },
      })
    },
    finalize(input) {
      const now = input.now ?? deps.clock.now()
      return deps.lifecycle.finalizeRun({
        ...input,
        now,
        ...(input.audit === undefined
          ? {
              audit: {
                action: 'run.finalize',
                actorId: input.scope.subjectId,
                at: now,
                source: 'system',
                reason: input.outcome === 'completed' ? 'completed' : input.outcome === 'failed' ? 'failed' : 'user-cancelled',
                kind: 'run.finalized',
              },
            }
          : {}),
      })
    },
    stopped(input) {
      const message =
        input.reason === 'aborted' && input.expectedOwner === undefined
          ? { code: 'INTERNAL', message: STABLE_STOP_MESSAGES.aborted.message, retryable: false }
          : STABLE_STOP_MESSAGES[input.reason]
      const now = deps.clock.now()
      return this.finalize({
        scope: input.scope,
        commandId: input.commandId,
        runId: input.runId,
        expectedCheckpointRevision: input.expectedCheckpointRevision,
        outcome: 'failed',
        failure: { code: message.code, message: message.message, retryable: message.retryable },
        ...(input.expectedOwner !== undefined ? { expectedOwner: input.expectedOwner } : {}),
        now,
        audit: {
          action: 'run.finalize',
          actorId: input.scope.subjectId,
          at: now,
          source: 'system',
          reason: 'failed',
          kind: 'run.finalized',
        },
      })
    },
  }
}
