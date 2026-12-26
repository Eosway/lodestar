import type { ClaimRunInput, ExecutionOwner, ReleaseRunInput, RunId, TrustedScope } from './facts.js'
import type { SchedulingPersistence } from './persistence.js'
import type { ClockPort } from './ports.js'

export interface LifecycleSchedulerDependencies {
  readonly clock: ClockPort
  readonly scheduling: SchedulingPersistence
  readonly instanceId: string
  readonly nextEpoch?: (scope: TrustedScope, runId: RunId) => number
}

export interface LifecycleScheduler {
  claim(
    scope: TrustedScope,
    runId: RunId,
    expectedCheckpointRevision: number,
    options?: {
      readonly expectedOwner?: ExecutionOwner | null
      readonly previousOwnerInactive?: boolean
      readonly authorizationGate?: ClaimRunInput['authorizationGate']
    }
  ): ReturnType<SchedulingPersistence['claimRun']>
  release(scope: TrustedScope, runId: RunId, expectedCheckpointRevision: number, owner: ExecutionOwner): ReturnType<SchedulingPersistence['releaseRun']>
}

/**
 * Thin owner/epoch driver over the injected narrow scheduling port. All CAS
 * decisions stay in the persistence transaction.
 */
export function createLifecycleScheduler(deps: LifecycleSchedulerDependencies): LifecycleScheduler {
  let epoch = 0
  return {
    claim(scope, runId, expectedCheckpointRevision, options) {
      epoch += 1
      const owner: ExecutionOwner = {
        instanceId: deps.instanceId,
        epoch: options?.expectedOwner?.epoch !== undefined ? options.expectedOwner.epoch + 1 : epoch,
      }
      const input: ClaimRunInput = {
        scope,
        commandId: `claim_${runId}_${owner.epoch}`,
        runId,
        expectedCheckpointRevision,
        owner,
        now: deps.clock.now(),
        ...(options?.expectedOwner !== undefined ? { expectedOwner: options.expectedOwner } : {}),
        ...(options?.previousOwnerInactive !== undefined ? { previousOwnerInactive: options.previousOwnerInactive } : {}),
        ...(options?.authorizationGate !== undefined ? { authorizationGate: options.authorizationGate } : {}),
      }
      return deps.scheduling.claimRun(input)
    },
    release(scope, runId, expectedCheckpointRevision, owner) {
      const input: ReleaseRunInput = {
        scope,
        commandId: `release_${runId}_${owner.epoch}`,
        runId,
        expectedCheckpointRevision,
        owner,
        expectedOwner: owner,
        now: deps.clock.now(),
      }
      return deps.scheduling.releaseRun(input)
    },
  }
}
