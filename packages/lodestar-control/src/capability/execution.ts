import type {
  AuthorizationClosureCondition,
  CapabilityRef,
  ContentDigest,
  LifecycleEvidenceRule,
  LifecyclePendingCallFact,
  OperationConclusion,
  TrustedScope,
} from '../facts.js'
import type { LifecyclePersistence } from '../persistence.js'
import type { AuthorityPort, BoundReadPort, CapabilityResolver, ClockPort, ConfirmedWritePort, OutboundPermissionBinding } from '../ports.js'
import { authorizeFullProof } from '../authorization.js'
import { localDigest, localId } from '../lifecycle.js'
import type { SecretInputPort } from './secret-input.js'
import { provableEvidenceRule, sameEvidenceRule } from './preparation.js'
import type { TrustedResourceRequest } from '../resource-access.js'

export interface LifecycleOperationResult {
  readonly kind: 'succeeded' | 'failed' | 'unknown'
  readonly text: string
  readonly isError?: boolean
  readonly truncated?: boolean
}

export interface LifecycleOperationExecutor {
  execute(input: {
    readonly scope: TrustedScope
    readonly runId: string
    readonly operationId: string
    readonly toolName: string
    readonly inputRevision: number
    readonly capabilityRevision: string
    readonly bindingRevision: string
    readonly arguments: Readonly<Record<string, unknown>>
    readonly attemptId: string
    /**
     * Additive private execution permission: the real proofRef/validUntil just
     * obtained by control for this operation, plus live currency checks. Hosts
     * performing an actual outbound must require these fields and re-check
     * them immediately before sending; synthetic/test executors may ignore them.
     */
    readonly permission?: OutboundPermissionBinding
    readonly isCurrent?: () => boolean
    readonly checkCurrent?: () => Promise<boolean>
  }): Promise<LifecycleOperationResult>
}

const OPERATION_FIELDS = [
  'request.action',
  'request.target',
  'request.arguments',
  'request.capabilityRevision',
  'request.bindingRevision',
  'result.content',
] as const

export interface LifecycleExecutionSummary {
  readonly executed: number
  readonly notExecuted: number
  readonly unknown: number
  readonly executedOperationIds: readonly string[]
  readonly deferred?: boolean
}

const ABORTED = Symbol('aborted')
const VERIFICATION_PLAN_WINDOW_MS = 300_000
const VERIFICATION_PLAN_MAX_ATTEMPTS = 3

function dispatchCurrencyCurrent(ctx: TrustedResourceRequest): boolean {
  try {
    return ctx.isCurrent() === true
  } catch {
    return false
  }
}

type DispatchEvidenceRule =
  { readonly kind: 'operation-result' } | { readonly kind: 'bound-read'; readonly readCapabilityRef: CapabilityRef; readonly verificationRevision: string }

/**
 * The pending-call rule projection is only usable when it names a provable
 * closed-set rule; a missing, malformed or branch-mixed projection proves
 * nothing and must never fall back to an operation-result default.
 */
function pendingEvidenceRule(call: LifecyclePendingCallFact): LifecycleEvidenceRule | undefined {
  const rule = call.evidenceRule
  if (rule === undefined || rule === null || typeof rule !== 'object') return undefined
  if (rule.kind === 'operation-result') return rule.readCapabilityRef === undefined ? { kind: 'operation-result' } : undefined
  if (rule.kind !== 'bound-read') return undefined
  return provableEvidenceRule({ kind: 'bound-read', readCapabilityRef: rule.readCapabilityRef })
}

/**
 * A dispatch-stage resolution is only provable when every axis matches the
 * frozen plan: the same capability and revision, the frozen binding revision,
 * the exact planned input digest and an evidence rule exactly equal to the
 * persisted original rule. A bound-read declaration without a read capability
 * is unprovable, not an operation-result fallback.
 */
function provableDispatchRule(
  value: unknown,
  call: LifecyclePendingCallFact,
  inputDigest: ContentDigest,
  originalRule: LifecycleEvidenceRule
): DispatchEvidenceRule | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as { readonly capabilityRef?: unknown; readonly revision?: unknown; readonly requestMapping?: unknown }
  if (record.capabilityRef !== call.capabilityRef) return undefined
  if (record.revision !== call.capabilityRevision) return undefined
  const mapping = record.requestMapping
  if (typeof mapping !== 'object' || mapping === null || Array.isArray(mapping)) return undefined
  const bindingRevision = (mapping as { readonly bindingRevision?: unknown }).bindingRevision
  const normalizedInputDigest = (mapping as { readonly normalizedInputDigest?: unknown }).normalizedInputDigest
  if (typeof bindingRevision !== 'string' || bindingRevision.length === 0) return undefined
  if (bindingRevision !== call.bindingRevision) return undefined
  if (normalizedInputDigest !== inputDigest) return undefined
  const candidate = (value as { readonly evidenceRule?: unknown }).evidenceRule
  if (!sameEvidenceRule(originalRule, candidate)) return undefined
  const rule = provableEvidenceRule(candidate)
  if (rule === undefined) return undefined
  if (rule.kind === 'operation-result') return { kind: 'operation-result' }
  return { kind: 'bound-read', readCapabilityRef: rule.readCapabilityRef, verificationRevision: bindingRevision }
}

interface AbortSignalLike {
  readonly aborted: boolean
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: 'abort', listener: () => void): void
}

/**
 * Execute ready calls of an already committed batch in order. Confirmed writes
 * first consume their durable write qualification, go through the isolated
 * confirmed-write port, and settle through recordWriteOutcome. Every outbound
 * is preceded by a current authority proof and followed by a persistence
 * transaction. A determinate unknown blocks all later calls, which are
 * recorded as internal not-executed without outbound.
 */
export async function executeLifecycleCalls(input: {
  readonly ctx: TrustedResourceRequest
  readonly runId: string
  readonly clock: ClockPort
  readonly authority: AuthorityPort
  readonly lifecycle: LifecyclePersistence
  readonly executor: LifecycleOperationExecutor
  readonly batchId: string
  readonly calls: readonly LifecyclePendingCallFact[]
  readonly owner?: import('../facts.js').ExecutionOwner
  readonly expectedCheckpointRevision?: number
  readonly confirmedWrite?: ConfirmedWritePort
  readonly secretInputs?: SecretInputPort
  readonly boundRead?: BoundReadPort
  readonly resolver?: CapabilityResolver
  readonly capsetRef?: string
  readonly deadline?: number
  readonly authorizationRound?: import('../facts.js').AuthorizationRoundFact
  readonly signal?: AbortSignalLike
  readonly checkCurrent?: () => Promise<boolean>
  readonly onPending?: (promise: Promise<unknown>) => void
  readonly businessAttemptBindings?: import('../ports.js').BusinessAttemptBindingPort
}): Promise<LifecycleExecutionSummary> {
  let executed = 0
  let notExecuted = 0
  let unknown = 0
  const executedIds: string[] = []
  let blocked = false
  let checkpoint = input.expectedCheckpointRevision ?? 0
  const concluded = new Set<LifecyclePendingCallFact>(
    input.calls.filter((candidate) => candidate.conclusion === 'succeeded' || candidate.conclusion === 'failed')
  )
  if (input.owner === undefined || input.expectedCheckpointRevision === undefined) {
    return { executed, notExecuted, unknown, executedOperationIds: executedIds }
  }
  const owner = input.owner
  const aborted = (): boolean => input.signal?.aborted === true
  const acquireAttempt = async (request: {
    readonly purpose: 'business-read' | 'confirmed-write' | 'bound-read'
    readonly attemptId: string
    readonly operationId: string
    readonly dispatchId?: string
  }): Promise<{ readonly release: () => void } | 'deferred'> => {
    const port = input.businessAttemptBindings
    if (port === undefined) {
      const { ControlConfigurationError } = await import('../ports.js')
      throw new ControlConfigurationError('business_attempt_binding_port_required')
    }
    const result = await port.acquire({
      scope: { subjectId: input.ctx.scope.subjectId, domainId: input.ctx.scope.domainId },
      runId: input.runId as never,
      purpose: request.purpose,
      attemptId: request.attemptId as never,
      operationId: request.operationId as never,
      ...(request.dispatchId === undefined ? {} : { dispatchId: request.dispatchId as never }),
    })
    if (result.kind === 'deferred') return 'deferred'
    return { release: result.release }
  }
  const markDeferred = async (): Promise<void> => {
    if (input.owner === undefined) return
    try {
      await input.lifecycle.releaseRun({
        scope: input.ctx.scope,
        commandId: `defer_release_${input.runId}_${input.owner.epoch}`,
        runId: input.runId as never,
        expectedCheckpointRevision: checkpoint,
        owner: input.owner,
        expectedOwner: input.owner,
        now: input.clock.now(),
      })
    } catch {
      // Deferring must not turn a missing credential into a persisted failure.
    }
  }
  const race = async <T>(promise: Promise<T>): Promise<T | typeof ABORTED> => {
    input.onPending?.(promise)
    const signal = input.signal
    if (signal === undefined) return promise
    if (signal.aborted) return ABORTED
    return new Promise<T | typeof ABORTED>((resolve, reject) => {
      const onAbort = (): void => resolve(ABORTED)
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          reject(error instanceof Error ? error : new Error('execution failed'))
        }
      )
    })
  }

  const closureForResult = (
    call: LifecyclePendingCallFact,
    nextCheckpoint: number,
    now: number
  ): { readonly resultRef: string; readonly closure: AuthorizationClosureCondition } | undefined => {
    const round = input.authorizationRound
    if (round === undefined || round.acceptedRevision === undefined) return undefined
    if (round.status !== 'resumed' && round.status !== 'claimed') return undefined
    if (round.nextStep !== 'operation.execute') return undefined
    if (round.revision !== round.acceptedRevision) return undefined
    if (input.deadline !== undefined && now >= input.deadline) return undefined
    if (now >= round.deadline) return undefined
    if (
      !input.calls.every(
        (candidate) => candidate === call || concluded.has(candidate) || candidate.conclusion === 'succeeded' || candidate.conclusion === 'failed'
      )
    ) {
      return undefined
    }
    const resultRef = localId('audit')
    return {
      resultRef,
      closure: {
        round: { roundId: round.id, revision: round.revision, deadline: round.deadline },
        acceptedRevision: round.acceptedRevision,
        authorizedStepId: round.nextStep,
        executionAuthorizationRevision: round.acceptedRevision,
        outcome: 'determinate',
        resultRef,
        nextProgress: { checkpointRevision: nextCheckpoint, eventSequence: 0 },
      },
    }
  }

  const recordOrdinary = async (
    call: LifecyclePendingCallFact,
    conclusion: OperationConclusion,
    text: string,
    resultDigest: string,
    extra: { readonly attemptId?: string; readonly isError?: boolean; readonly truncated?: boolean } = {}
  ): Promise<boolean> => {
    const now = input.clock.now()
    const closure = conclusion === 'succeeded' || conclusion === 'failed' ? closureForResult(call, checkpoint + 1, now) : undefined
    const persisted = await input.lifecycle.recordOrdinaryResult({
      scope: input.ctx.scope,
      commandId: `exec_${call.operationId}_${conclusion}`,
      runId: input.runId,
      owner,
      expectedCheckpointRevision: checkpoint,
      operationId: call.operationId,
      attemptId: extra.attemptId ?? `attempt_${call.operationId}_1`,
      batchId: input.batchId,
      batchAutoAllowed: true,
      resultDigest,
      conclusion,
      resultText: text,
      ...(closure === undefined ? {} : { resultRef: closure.resultRef, authorizationClosure: closure.closure }),
      isError: extra.isError ?? conclusion !== 'succeeded',
      truncated: extra.truncated ?? false,
      inputRevision: call.inputRevision,
      capabilityRevision: call.capabilityRevision,
      bindingRevision: call.bindingRevision,
      nextProgress: { checkpointRevision: checkpoint + 1, eventSequence: 0 },
      now,
    })
    if (!persisted.ok) return false
    if (conclusion === 'succeeded' || conclusion === 'failed') concluded.add(call)
    checkpoint += 1
    return true
  }

  const settleUnknownDispatch = async (dispatchId: string): Promise<void> => {
    const persisted = await input.lifecycle.recordWriteOutcome({
      scope: input.ctx.scope,
      commandId: `outcome_${dispatchId}_unknown`,
      dispatchId,
      expectedCheckpointRevision: checkpoint,
      nextProgress: { checkpointRevision: checkpoint + 1, eventSequence: 0 },
      outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: input.clock.now() },
      now: input.clock.now(),
    })
    if (persisted.ok) {
      checkpoint = persisted.value.progress.checkpointRevision
      unknown += 1
      blocked = true
    }
  }

  for (const call of input.calls) {
    if (aborted()) break
    if (input.checkCurrent !== undefined && !(await input.checkCurrent())) break
    if (aborted()) break
    if (!input.ctx.isCurrent()) break
    if (input.deadline !== undefined && input.clock.now() >= input.deadline) break
    if (call.conclusion !== undefined) continue
    if (blocked) {
      if (call.operationStatus !== 'ready') continue
      const persisted = await recordOrdinary(
        call,
        'not-executed',
        '该调用未执行。',
        localDigest({ operationId: call.operationId, conclusion: 'not-executed' }),
        { isError: true, truncated: false }
      )
      if (persisted) notExecuted += 1
      continue
    }
    if (call.operationStatus === 'dispatching') {
      if (call.dispatchId !== undefined) {
        await settleUnknownDispatch(call.dispatchId)
      } else {
        const persisted = await recordOrdinary(call, 'unknown', '操作结果不明。', localDigest({ operationId: call.operationId, conclusion: 'unknown' }), {
          isError: true,
          truncated: false,
        })
        if (persisted) unknown += 1
        blocked = true
      }
      continue
    }
    if (call.operationStatus !== 'ready') continue

    const confirmed = call.approval !== undefined || call.dispatchId !== undefined
    if (call.dispatchId !== undefined) {
      await settleUnknownDispatch(call.dispatchId)
      continue
    }
    if (confirmed && call.approval === undefined) {
      const persisted = await recordOrdinary(
        call,
        'not-executed',
        '该调用未执行。',
        localDigest({ operationId: call.operationId, conclusion: 'not-executed' }),
        { isError: true }
      )
      if (persisted) notExecuted += 1
      blocked = true
      continue
    }

    const approval = call.approval
    const now = input.clock.now()
    const proof = await authorizeFullProof(input.authority, {
      ctx: input.ctx,
      purpose: 'tool',
      action: 'operation.execute',
      target: `/runs/${input.runId}/operations/${call.operationId}/execute`,
      toolName: call.toolName,
      fields: OPERATION_FIELDS,
      now,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (aborted()) break
    if (!proof.ok) break
    if (!input.ctx.isCurrent()) break
    if (input.deadline !== undefined && input.clock.now() >= input.deadline) break
    const attemptId = `attempt_${call.operationId}_1`
    const parsedArguments = call.executionArgs !== undefined ? (JSON.parse(call.executionArgs) as Record<string, unknown>) : {}

    const secret = call.secretInput
    const secretIdentity =
      secret?.generation === undefined
        ? undefined
        : {
            scope: input.ctx.scope,
            runId: input.runId,
            operationId: call.operationId,
            inputRevision: call.inputRevision,
            generation: secret.generation,
            paths: secret.paths,
          }
    if (secret !== undefined && (approval === undefined || secretIdentity === undefined || !input.secretInputs?.has(secretIdentity))) break
    if (approval !== undefined) {
      if (secretIdentity !== undefined && input.secretInputs !== undefined) {
        try {
          if (
            input.lifecycle.digestSecretInput?.(
              {
                ...secretIdentity,
                action: approval.action,
                target: approval.target,
                capabilityRevision: call.capabilityRevision,
                bindingRevision: call.bindingRevision,
              },
              parsedArguments
            ) !== call.argsDigest
          )
            break
        } catch {
          break
        }
      }
      if (input.confirmedWrite === undefined) break
      if (aborted()) break
      const originalRule = pendingEvidenceRule(call)
      if (originalRule === undefined) break
      if (typeof call.argsDigest !== 'string' || call.argsDigest.length === 0) break
      const dispatchInputDigest = call.argsDigest as ContentDigest
      if (approval.normalizedInputDigest !== dispatchInputDigest) break
      if (!Number.isFinite(approval.approvalDeadline)) break
      const dispatchResolver = input.resolver
      if (dispatchResolver === undefined || dispatchResolver === null || typeof dispatchResolver.resolve !== 'function') break
      let resolution: Awaited<ReturnType<CapabilityResolver['resolve']>> | typeof ABORTED
      try {
        resolution = await race(
          dispatchResolver.resolve({
            capsetRef: input.capsetRef ?? 'lifecycle',
            capabilityRef: call.capabilityRef as never,
            capabilityRevision: call.capabilityRevision,
            mode: 'dispatch',
            inputDigest: dispatchInputDigest as never,
          })
        )
      } catch {
        break
      }
      if (resolution === ABORTED || aborted()) break
      if (!dispatchCurrencyCurrent(input.ctx)) break
      if (resolution.outcome !== 'resolved') break
      const rule = provableDispatchRule(resolution.value, call, dispatchInputDigest, originalRule)
      if (rule === undefined) break
      const nowAfterResolve = input.clock.now()
      if (input.deadline !== undefined && nowAfterResolve >= input.deadline) break
      if (nowAfterResolve >= approval.approvalDeadline) break
      if (nowAfterResolve >= proof.validUntil) break
      const boundPlan =
        rule.kind === 'bound-read'
          ? {
              readCapabilityRef: rule.readCapabilityRef,
              verificationRevision: rule.verificationRevision,
              boundReadTarget: approval.target,
            }
          : undefined
      const dispatchId = `dispatch_${call.operationId}`
      if (input.checkCurrent !== undefined && !(await input.checkCurrent())) break
      if (aborted()) break
      const writeBinding = await acquireAttempt({
        purpose: 'confirmed-write',
        attemptId,
        operationId: call.operationId,
        dispatchId,
      })
      if (writeBinding === 'deferred') {
        await markDeferred()
        return { executed, notExecuted, unknown, executedOperationIds: executedIds, deferred: true }
      }
      let secretPin: ReturnType<SecretInputPort['pin']>
      try {
        if (secretIdentity !== undefined) {
          secretPin = input.secretInputs?.pin(secretIdentity, attemptId)
          if (secretPin?.current() !== true) break
        }
        const dispatchAt = input.clock.now()
        if (input.deadline !== undefined && dispatchAt >= input.deadline) break
        if (dispatchAt >= approval.approvalDeadline) break
        if (dispatchAt >= proof.validUntil) break
        const verificationDeadline = dispatchAt + VERIFICATION_PLAN_WINDOW_MS
        if (boundPlan !== undefined && (!Number.isSafeInteger(dispatchAt) || dispatchAt < 0 || !Number.isSafeInteger(verificationDeadline))) break
        const verifyPlan = boundPlan === undefined ? undefined : { ...boundPlan, maxAttempts: VERIFICATION_PLAN_MAX_ATTEMPTS, verificationDeadline }
        const consumed = await input.lifecycle.consumeWriteDispatch({
          scope: input.ctx.scope,
          commandId: `dispatch_${call.operationId}`,
          runId: input.runId,
          owner,
          operationId: call.operationId,
          expectedCheckpointRevision: checkpoint,
          expectedInputRevision: call.inputRevision,
          capabilityRevision: call.capabilityRevision,
          bindingRevision: call.bindingRevision,
          approval,
          waitId: approval.waitId,
          permissionRef: proof.proofRef,
          permissionValidUntil: proof.validUntil,
          actualAction: approval.action,
          actualTarget: approval.target,
          requestDigest: approval.normalizedInputDigest,
          dispatchId,
          now: dispatchAt,
          ...(verifyPlan === undefined ? {} : { verifyPlan }),
        })
        if (!consumed.ok) break
        checkpoint += 1
        if (aborted()) return { executed, notExecuted, unknown, executedOperationIds: executedIds }
        if (!consumed.value.newlyConsumed) {
          await settleUnknownDispatch(consumed.value.dispatch.dispatchId)
          continue
        }
        const currentAfterConsume =
          !input.ctx.isCurrent() ||
          (input.deadline !== undefined && input.clock.now() >= input.deadline) ||
          (input.checkCurrent !== undefined && !(await input.checkCurrent()))
        if (aborted()) return { executed, notExecuted, unknown, executedOperationIds: executedIds }
        if (currentAfterConsume || (secretIdentity !== undefined && secretPin?.current() !== true)) {
          await settleUnknownDispatch(consumed.value.dispatch.dispatchId)
          continue
        }
        if (aborted()) return { executed, notExecuted, unknown, executedOperationIds: executedIds }
        let outcome: LifecycleOperationResult
        try {
          {
            const pendingDispatch = input.confirmedWrite.dispatch({
              permission: {
                permissionRef: proof.proofRef,
                scope: input.ctx.scope,
                purpose: 'confirmed-write',
                target: approval.target,
                requestDigest: approval.normalizedInputDigest,
                attemptId,
                dispatchId: consumed.value.dispatch.dispatchId,
                approval,
                validUntil: proof.validUntil,
              },
              payloadDigest: approval.normalizedInputDigest,
              now: input.clock.now(),
              dispatchQualification: consumed.value.dispatch,
            })
            input.onPending?.(pendingDispatch)
            const receipt = await race(pendingDispatch)
            if (receipt === ABORTED || aborted()) return { executed, notExecuted, unknown, executedOperationIds: executedIds }
            outcome =
              receipt.requestDigest === approval.normalizedInputDigest && receipt.attemptId === attemptId
                ? {
                    kind: 'succeeded',
                    text: receipt.evidenceRef ?? 'confirmed-write dispatched',
                    isError: false,
                    truncated: false,
                  }
                : { kind: 'unknown', text: '操作结果不明。', isError: true, truncated: false }
          }
        } catch {
          outcome = { kind: 'unknown', text: '操作结果不明。', isError: true, truncated: false }
        }
        if (aborted()) return { executed, notExecuted, unknown, executedOperationIds: executedIds }
        let currentAfterDispatch = input.ctx.isCurrent() && (input.deadline === undefined || input.clock.now() < input.deadline)
        if (currentAfterDispatch && input.checkCurrent !== undefined) {
          currentAfterDispatch = await input.checkCurrent()
        }
        if (aborted()) return { executed, notExecuted, unknown, executedOperationIds: executedIds }
        executed += 1
        executedIds.push(call.operationId)
        if (outcome.kind === 'unknown') {
          unknown += 1
          blocked = true
        }
        const closure =
          currentAfterDispatch && (outcome.kind === 'succeeded' || outcome.kind === 'failed')
            ? closureForResult(call, checkpoint + 1, input.clock.now())
            : undefined
        const settled = await input.lifecycle.recordWriteOutcome({
          scope: input.ctx.scope,
          commandId: `outcome_${consumed.value.dispatch.dispatchId}`,
          dispatchId: consumed.value.dispatch.dispatchId,
          expectedCheckpointRevision: checkpoint,
          nextProgress: { checkpointRevision: currentAfterDispatch ? checkpoint + 1 : checkpoint, eventSequence: 0 },
          ...(closure === undefined ? {} : { resultRef: closure.resultRef, authorizationClosure: closure.closure }),
          outcome: { status: outcome.kind, conclusion: outcome.kind, recordedAt: input.clock.now() },
          now: input.clock.now(),
        })
        if (!settled.ok) break
        if (outcome.kind === 'succeeded' || outcome.kind === 'failed') concluded.add(call)
        checkpoint = settled.value.progress.checkpointRevision
        continue
      } finally {
        secretPin?.release()
        writeBinding?.release()
      }
    }

    if (!input.ctx.isCurrent()) break
    if (input.deadline !== undefined && input.clock.now() >= input.deadline) break
    if (input.checkCurrent !== undefined && !(await input.checkCurrent())) break
    if (aborted()) break
    const readBinding = await acquireAttempt({
      purpose: 'business-read',
      attemptId,
      operationId: call.operationId,
    })
    if (readBinding === 'deferred') {
      await markDeferred()
      return { executed, notExecuted, unknown, executedOperationIds: executedIds, deferred: true }
    }
    try {
      if (input.lifecycle.beginCallExecution !== undefined) {
        const begun = await input.lifecycle.beginCallExecution({
          scope: input.ctx.scope,
          runId: input.runId,
          operationId: call.operationId,
          owner,
          expectedCheckpointRevision: checkpoint,
          now: input.clock.now(),
        })
        if (!begun.ok) break
      }
      if (aborted()) return { executed, notExecuted, unknown, executedOperationIds: executedIds }
      const operationPermission: OutboundPermissionBinding = {
        permissionRef: proof.proofRef,
        scope: { subjectId: input.ctx.scope.subjectId, domainId: input.ctx.scope.domainId },
        purpose: 'business-read',
        target: `/runs/${input.runId}/operations/${call.operationId}/execute`,
        requestDigest: localDigest({ toolName: call.toolName, arguments: parsedArguments }) as ContentDigest,
        attemptId,
        validUntil: proof.validUntil,
      }
      const pendingExecute = input.executor.execute({
        scope: input.ctx.scope,
        runId: input.runId,
        operationId: call.operationId,
        toolName: call.toolName,
        inputRevision: call.inputRevision,
        capabilityRevision: call.capabilityRevision,
        bindingRevision: call.bindingRevision,
        arguments: parsedArguments,
        attemptId,
        permission: operationPermission,
        isCurrent: () => {
          try {
            return input.ctx.isCurrent() === true
          } catch {
            return false
          }
        },
        ...(input.checkCurrent === undefined ? {} : { checkCurrent: input.checkCurrent }),
      })
      input.onPending?.(pendingExecute)
      const outcome = await race(pendingExecute)
      if (outcome === ABORTED || aborted()) return { executed, notExecuted, unknown, executedOperationIds: executedIds }
      executed += 1
      executedIds.push(call.operationId)
      if (outcome.kind === 'unknown') {
        unknown += 1
        blocked = true
      }
      const conclusion: OperationConclusion = outcome.kind
      const persisted = await recordOrdinary(
        call,
        conclusion,
        outcome.text,
        localDigest({
          operationId: call.operationId,
          attemptId,
          arguments: call.executionArgs ?? null,
          conclusion,
          resultText: outcome.text,
          isError: outcome.isError ?? conclusion !== 'succeeded',
          truncated: outcome.truncated ?? false,
        }),
        {
          attemptId,
          isError: outcome.isError ?? outcome.kind !== 'succeeded',
          truncated: outcome.truncated ?? false,
        }
      )
      if (!persisted) break
    } finally {
      readBinding?.release()
    }
  }
  return { executed, notExecuted, unknown, executedOperationIds: executedIds }
}
