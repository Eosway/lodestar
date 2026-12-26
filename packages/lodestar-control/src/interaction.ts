import type { CommandId, RunId, TrustedScope, WaitId } from './facts.js'
import type { InteractionPersistence } from './persistence.js'
import type { ClockPort } from './ports.js'
import type { PersistenceResult, RecordWaitInput, RecordWaitResult, ResolveWaitInput, ResolveWaitResult, ResolveWaitInput as ResolveInput } from './facts.js'
import type { LifecycleWaitSpec } from './facts.js'

export interface LifecycleInteraction {
  recordWait(input: RecordWaitInput): Promise<PersistenceResult<RecordWaitResult>>
  resolveWait(input: ResolveWaitInput): Promise<PersistenceResult<ResolveWaitResult>>
  submitInput(input: {
    readonly scope: TrustedScope
    readonly commandId: CommandId
    readonly runId: RunId
    readonly waitId: WaitId
    readonly inputRevision: number
    readonly values: Readonly<Record<string, string>>
    readonly submittedBy: string
    readonly nextWait?: LifecycleWaitSpec | null
  }): Promise<PersistenceResult<ResolveWaitResult>>
  decide(input: {
    readonly scope: TrustedScope
    readonly commandId: CommandId
    readonly runId: RunId
    readonly waitId: WaitId
    readonly inputRevision: number
    readonly action: 'approve' | 'reject'
    readonly actorId: string
  }): Promise<PersistenceResult<ResolveWaitResult>>
}

export function createLifecycleInteraction(deps: { readonly clock: ClockPort; readonly interaction: InteractionPersistence }): LifecycleInteraction {
  return {
    recordWait: (input) => deps.interaction.recordWait(input),
    resolveWait: (input) => deps.interaction.resolveWait(input),
    submitInput(input) {
      const resolveInput: ResolveInput = {
        scope: input.scope,
        commandId: input.commandId,
        runId: input.runId,
        waitId: input.waitId,
        expectedInputRevision: input.inputRevision,
        decision: {
          kind: 'submit',
          submissionId: `inp_${input.commandId}`,
          values: input.values,
          submittedBy: input.submittedBy,
        },
        now: deps.clock.now(),
        ...(input.nextWait !== undefined ? { nextWait: input.nextWait } : {}),
      }
      return deps.interaction.resolveWait(resolveInput)
    },
    decide(input) {
      const resolveInput: ResolveInput = {
        scope: input.scope,
        commandId: input.commandId,
        runId: input.runId,
        waitId: input.waitId,
        expectedInputRevision: input.inputRevision,
        decision:
          input.action === 'approve'
            ? { kind: 'approve', submissionId: '', approvedBy: input.actorId }
            : { kind: 'reject', submissionId: '', rejectedBy: input.actorId },
        now: deps.clock.now(),
      }
      return deps.interaction.resolveWait(resolveInput)
    },
  }
}
