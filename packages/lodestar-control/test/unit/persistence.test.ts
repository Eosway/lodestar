import { describe, expect, it } from 'vitest'

import type * as F from '../../src/facts.js'
import type {
  AdmissionPersistence,
  AuthorizationPersistence,
  ControlQueries,
  InteractionPersistence,
  OperationPersistence,
  ProgressPersistence,
  SchedulingPersistence,
} from '../../src/persistence.js'

type Result<T> = F.PersistenceResult<T>

function ok<T>(value: T): Result<T> {
  return { ok: true, value }
}

function fail<T>(kind: F.PersistenceFailureKind, message: string, actual?: unknown): Result<T> {
  return { ok: false, failure: actual === undefined ? { kind, message } : { kind, message, actual } }
}

function expectOk<T>(result: Result<T>): T {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.failure.message)
  return result.value
}

function expectFail<T>(result: Result<T>, kind?: F.PersistenceFailureKind): F.PersistenceFailure {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('expected persistence failure')
  if (kind !== undefined) expect(result.failure.kind).toBe(kind)
  return result.failure
}

function digestOf(value: unknown): F.ContentDigest {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? 'undefined')
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `digest-${(hash >>> 0).toString(16)}`
}

interface IdempotentRecord {
  readonly digest: F.ContentDigest
  readonly receipt: F.CommandReceipt
  readonly value: unknown
}

class MemoryControlStore
  implements
    AdmissionPersistence,
    SchedulingPersistence,
    InteractionPersistence,
    AuthorizationPersistence,
    OperationPersistence,
    ProgressPersistence,
    ControlQueries
{
  readonly conversations = new Map<F.ConversationId, F.ConversationFact>()
  readonly runs = new Map<F.RunId, F.RunFact>()
  readonly progressByRun = new Map<F.RunId, F.ProgressPosition>()
  readonly events: F.CommittedEvent[] = []
  readonly waits = new Map<F.WaitId, F.WaitFact>()
  readonly authorizationRounds = new Map<F.RunId, F.AuthorizationRoundFact[]>()
  readonly operations = new Map<F.OperationId, F.OperationResultFact>()
  readonly dispatches = new Map<F.DispatchId, F.WriteDispatchFact>()
  readonly dispatchByOperation = new Map<F.OperationId, F.DispatchId>()
  readonly attempts = new Map<F.AttemptId, F.VerificationAttemptFact>()
  readonly attemptIdsByOperation = new Map<F.OperationId, F.AttemptId[]>()
  readonly attemptEvidence = new Set<F.AttemptId>()
  readonly entries = new Map<F.ConversationId, F.CommittedEntry[]>()
  readonly audit: F.AuditFact[] = []
  readonly receipts = new Map<string, IdempotentRecord>()
  wakeCount = 0
  failNextStorage = false
  private eventSequence = 0
  private admissionSequence = 0

  private idemKey(scope: F.TrustedScope, commandId: F.CommandId, target: string): string {
    return [scope.subjectId, scope.domainId, target, commandId].join('\u0000')
  }

  private replay<T>(key: string, digest: F.ContentDigest): Result<T> | null {
    const record = this.receipts.get(key)
    if (!record) return null
    if (record.digest !== digest) return fail('idempotency-conflict', 'same command id used with a different payload')
    return ok(record.value as T)
  }

  private remember(key: string, digest: F.ContentDigest, receipt: F.CommandReceipt, value: unknown): void {
    this.receipts.set(key, { digest, receipt, value })
  }

  private storageFailure<T>(): Result<T> | null {
    if (!this.failNextStorage) return null
    this.failNextStorage = false
    return fail('storage-failure', 'simulated storage failure')
  }

  private addEvent(
    scope: F.TrustedScope,
    kind: string,
    at: F.EpochMillis,
    ids: {
      readonly conversationId?: F.ConversationId
      readonly runId?: F.RunId
    }
  ): F.CommittedEvent {
    this.eventSequence += 1
    const event: F.CommittedEvent = {
      id: `event-${this.eventSequence}`,
      scope,
      sequence: this.eventSequence,
      kind,
      committedAt: at,
      ...(ids.conversationId === undefined ? {} : { conversationId: ids.conversationId }),
      ...(ids.runId === undefined ? {} : { runId: ids.runId }),
    }
    this.events.push(event)
    return event
  }

  private receipt(
    scope: F.TrustedScope,
    commandId: F.CommandId,
    target: F.CommandTarget,
    digest: F.ContentDigest,
    committedAt: F.EpochMillis
  ): F.CommandReceipt {
    return {
      id: `receipt:${scope.subjectId}:${scope.domainId}:${commandId}`,
      scope,
      commandId,
      target,
      requestDigest: digest,
      committedAt,
    }
  }

  private runOrFail(runId: F.RunId, scope: F.TrustedScope): Result<F.RunFact> {
    const run = this.runs.get(runId)
    if (!run) return fail('not-found', `run ${runId} was not found`)
    if (run.scope.subjectId !== scope.subjectId || run.scope.domainId !== scope.domainId) {
      return fail('scope-mismatch', 'run does not belong to the trusted scope')
    }
    return ok(run)
  }

  private progressOf(runId: F.RunId): F.ProgressPosition {
    return (
      this.progressByRun.get(runId) ?? {
        checkpointRevision: 0,
        eventSequence: 0,
        waitSequence: 0,
        operationSequence: 0,
      }
    )
  }

  private setProgress(runId: F.RunId, progress: F.ProgressPosition): void {
    this.progressByRun.set(runId, progress)
  }

  restart(): MemoryControlStore {
    const next = new MemoryControlStore()
    const copyMap = <K, V>(source: Map<K, V>, target: Map<K, V>): void => {
      for (const [key, value] of source) target.set(key, value)
    }
    copyMap(this.conversations, next.conversations)
    copyMap(this.runs, next.runs)
    copyMap(this.progressByRun, next.progressByRun)
    copyMap(this.waits, next.waits)
    copyMap(this.authorizationRounds, next.authorizationRounds)
    copyMap(this.operations, next.operations)
    copyMap(this.dispatches, next.dispatches)
    copyMap(this.dispatchByOperation, next.dispatchByOperation)
    copyMap(this.attempts, next.attempts)
    copyMap(this.attemptIdsByOperation, next.attemptIdsByOperation)
    copyMap(this.entries, next.entries)
    copyMap(this.receipts, next.receipts)
    next.events.push(...this.events)
    next.audit.push(...this.audit)
    for (const attemptId of this.attemptEvidence) next.attemptEvidence.add(attemptId)
    next.wakeCount = this.wakeCount
    next.eventSequence = this.eventSequence
    next.admissionSequence = this.admissionSequence
    return next
  }

  private latestRound(runId: F.RunId): F.AuthorizationRoundFact | undefined {
    return this.authorizationRounds.get(runId)?.at(-1)
  }

  private replaceRound(runId: F.RunId, next: F.AuthorizationRoundFact): void {
    const rounds = this.authorizationRounds.get(runId) ?? []
    const index = rounds.findIndex((round) => round.id === next.id)
    if (index < 0) {
      this.authorizationRounds.set(runId, [...rounds, next])
      return
    }
    const copy = [...rounds]
    copy[index] = next
    this.authorizationRounds.set(runId, copy)
  }

  private validateClosure(
    runId: F.RunId,
    scope: F.TrustedScope,
    closure: F.AuthorizationClosureCondition,
    nextProgress: F.ProgressPosition,
    now: F.EpochMillis
  ): Result<F.AuthorizationRoundFact> {
    const runResult = this.runOrFail(runId, scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const latest = this.latestRound(runId)
    if (!latest || latest.id !== closure.round.roundId || latest.revision !== closure.round.revision || latest.deadline !== closure.round.deadline) {
      return fail('conflict', 'authorization closure does not match the current round')
    }
    if (latest.status !== 'resumed' && latest.status !== 'claimed') {
      return fail('conflict', 'authorization round is not in a closable state', latest)
    }
    if (closure.outcome !== 'determinate') {
      return fail('invalid-precondition', 'authorization closure requires a determinate outcome')
    }
    if (closure.acceptedRevision !== latest.acceptedRevision || closure.executionAuthorizationRevision !== latest.acceptedRevision) {
      return fail('invalid-precondition', 'authorization closure revision does not match the accepted revision')
    }
    if (closure.authorizedStepId !== latest.nextStep) {
      return fail('invalid-precondition', 'authorization closure step is not the pending authorized step')
    }
    if (closure.nextProgress.checkpointRevision !== nextProgress.checkpointRevision || closure.nextProgress.eventSequence !== nextProgress.eventSequence) {
      return fail('invalid-precondition', 'authorization closure must commit the next checkpoint together')
    }
    const closed: F.AuthorizationRoundFact = {
      ...latest,
      status: 'closed',
      closeReason: 'determinate-result',
      closedAt: now,
      revision: latest.revision + 1,
    }
    this.replaceRound(runId, closed)
    return ok(closed)
  }

  async createConversation(input: F.CreateConversationInput): Promise<Result<F.CreateConversationResult>> {
    const key = this.idemKey(input.scope, input.commandId, 'create-conversation')
    const digest = digestOf({ method: 'createConversation', scope: input.scope })
    const existing = this.replay<F.CreateConversationResult>(key, digest)
    if (existing) {
      if (!existing.ok) return existing
      return ok({ ...existing.value, wakeScheduler: false })
    }
    const failure = this.storageFailure<F.CreateConversationResult>()
    if (failure) return failure
    const conversationId = `conv:${input.scope.subjectId}:${input.scope.domainId}:${input.commandId}`
    if (this.conversations.has(conversationId)) {
      return fail('conflict', 'conversation already exists')
    }
    const conversation: F.ConversationFact = {
      id: conversationId,
      binding: { state: 'bound', scope: input.scope },
      createdAt: input.now,
      sequence: 0,
    }
    this.conversations.set(conversationId, conversation)
    const event = this.addEvent(input.scope, 'conversation.created', input.now, { conversationId })
    const receipt = this.receipt(input.scope, input.commandId, { conversationId }, digest, input.now)
    this.wakeCount += 1
    const result: F.CreateConversationResult = { conversation, receipt, event, wakeScheduler: true }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async acceptRun(input: F.AcceptRunInput): Promise<Result<F.AcceptRunResult>> {
    let existingConversation: F.ConversationFact | undefined
    if (input.target.kind === 'existing-conversation') {
      existingConversation = this.conversations.get(input.target.conversationId)
      if (!existingConversation) return fail('not-found', 'conversation was not found')
      if (existingConversation.binding.state === 'unbound') {
        return fail('invalid-precondition', 'existing unbound conversation cannot be bound or taken over')
      }
      if (existingConversation.binding.state === 'historical-readonly') {
        return fail('invalid-precondition', 'historical read-only conversation cannot be accepted')
      }
      if (existingConversation.binding.scope.subjectId !== input.scope.subjectId || existingConversation.binding.scope.domainId !== input.scope.domainId) {
        return fail('scope-mismatch', 'conversation does not belong to the trusted scope')
      }
    }
    const targetKey = input.target.kind === 'new-conversation' ? 'new-conversation' : `existing:${input.target.conversationId}`
    const key = this.idemKey(input.scope, input.commandId, `admission:${targetKey}`)
    const digest = digestOf({
      method: 'acceptRun',
      scope: input.scope,
      target: input.target,
      request: input.request.requestDigest,
    })
    const replay = this.replay<F.AcceptRunResult>(key, digest)
    if (replay) {
      if (!replay.ok) return replay
      return ok({ ...replay.value, events: [], wakeScheduler: false })
    }
    const failure = this.storageFailure<F.AcceptRunResult>()
    if (failure) return failure
    let conversation = existingConversation
    if (!conversation) {
      const conversationId = `conv:${input.scope.subjectId}:${input.scope.domainId}:${input.commandId}`
      if (this.conversations.has(conversationId)) return fail('conflict', 'conversation already exists')
      conversation = {
        id: conversationId,
        binding: { state: 'bound', scope: input.scope },
        createdAt: input.now,
        sequence: 0,
      }
      this.conversations.set(conversationId, conversation)
    }
    const runId = `run:${input.scope.subjectId}:${input.scope.domainId}:${input.commandId}:${targetKey}`
    if (this.runs.has(runId)) return fail('conflict', 'run already exists')
    this.admissionSequence += 1
    const run: F.RunFact = {
      id: runId,
      conversationId: conversation.id,
      scope: input.scope,
      state: 'accepted',
      admissionSequence: this.admissionSequence,
      checkpointRevision: 0,
      createdAt: input.now,
    }
    this.runs.set(runId, run)
    const events: F.CommittedEvent[] = []
    if (!existingConversation) {
      events.push(this.addEvent(input.scope, 'conversation.created', input.now, { conversationId: conversation.id }))
    }
    events.push(this.addEvent(input.scope, 'run.accepted', input.now, { conversationId: conversation.id, runId }))
    const progress: F.ProgressPosition = {
      checkpointRevision: 0,
      eventSequence: events[events.length - 1]!.sequence,
      waitSequence: 0,
      operationSequence: 0,
    }
    this.setProgress(runId, progress)
    const receipt = this.receipt(input.scope, input.commandId, { conversationId: conversation.id, runId }, digest, input.now)
    this.wakeCount += 1
    const result: F.AcceptRunResult = {
      conversation,
      run,
      progress,
      receipt,
      events,
      wakeScheduler: true,
    }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async claimRun(input: F.ClaimRunInput): Promise<Result<F.ClaimRunResult>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    if (run.state === 'cancelled' || run.state === 'finished') {
      return fail('invalid-precondition', 'terminal run cannot be claimed')
    }
    if (run.owner && (run.owner.instanceId !== input.owner.instanceId || run.owner.epoch !== input.owner.epoch)) {
      return fail('conflict', 'run is owned by another active execution instance')
    }
    const key = this.idemKey(input.scope, input.commandId, `run:${input.runId}`)
    const digest = digestOf({ method: 'claimRun', input })
    const replay = this.replay<F.ClaimRunResult>(key, digest)
    if (replay) return replay
    if (run.checkpointRevision !== input.expectedCheckpointRevision) {
      return fail('conflict', 'checkpoint revision changed')
    }
    let authorizationRound = this.latestRound(input.runId)
    if (authorizationRound) {
      if (authorizationRound.status === 'closed') {
        if (authorizationRound.closeReason === 'deadline-expired') {
          return fail('deadline-expired', 'authorization deadline already won', authorizationRound)
        }
      } else if (authorizationRound.status === 'open') {
        return fail('not-authorized', 'authorization is blocked and has not been resumed')
      } else if (authorizationRound.status === 'claimed') {
        return fail('conflict', 'authorization step was already claimed', authorizationRound)
      } else {
        if (input.now >= authorizationRound.deadline) {
          return fail('deadline-expired', 'authorization deadline reached before claim', authorizationRound)
        }
        if (
          input.authorizationGate &&
          (input.authorizationGate.roundId !== authorizationRound.id ||
            input.authorizationGate.revision !== authorizationRound.revision ||
            input.authorizationGate.deadline !== authorizationRound.deadline)
        ) {
          return fail('conflict', 'authorization gate does not match the open round', authorizationRound)
        }
        authorizationRound = { ...authorizationRound, status: 'claimed', claimedBy: input.owner }
        this.replaceRound(input.runId, authorizationRound)
      }
    } else if (input.authorizationGate) {
      return fail('conflict', 'authorization gate supplied without an open round')
    }
    const failure = this.storageFailure<F.ClaimRunResult>()
    if (failure) return failure
    const nextRun: F.RunFact = { ...run, state: 'running', owner: input.owner }
    this.runs.set(input.runId, nextRun)
    const event = this.addEvent(input.scope, 'run.claimed', input.now, {
      conversationId: run.conversationId,
      runId: input.runId,
    })
    const progress = this.progressOf(input.runId)
    const receipt = this.receipt(input.scope, input.commandId, { conversationId: run.conversationId, runId: input.runId }, digest, input.now)
    const result: F.ClaimRunResult = {
      run: nextRun,
      progress,
      receipt,
      event,
      ...(authorizationRound === undefined ? {} : { authorizationRound }),
    }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async releaseRun(input: F.ReleaseRunInput): Promise<Result<F.ReleaseRunResult>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    if (!run.owner || run.owner.instanceId !== input.owner.instanceId || run.owner.epoch !== input.owner.epoch) {
      return fail('not-authorized', 'execution owner does not match')
    }
    const key = this.idemKey(input.scope, input.commandId, `run:${input.runId}`)
    const digest = digestOf({ method: 'releaseRun', input })
    const replay = this.replay<F.ReleaseRunResult>(key, digest)
    if (replay) return replay
    if (run.checkpointRevision !== input.expectedCheckpointRevision) return fail('conflict', 'checkpoint revision changed')
    const failure = this.storageFailure<F.ReleaseRunResult>()
    if (failure) return failure
    const nextRun: F.RunFact = { ...run, owner: undefined, state: 'accepted' }
    this.runs.set(input.runId, nextRun)
    const event = this.addEvent(input.scope, 'run.released', input.now, {
      conversationId: run.conversationId,
      runId: input.runId,
    })
    const receipt = this.receipt(input.scope, input.commandId, { conversationId: run.conversationId, runId: input.runId }, digest, input.now)
    const result: F.ReleaseRunResult = { run: nextRun, progress: this.progressOf(input.runId), receipt, event }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async recordWait(input: F.RecordWaitInput): Promise<Result<F.RecordWaitResult>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    if (!run.owner || run.owner.instanceId !== input.owner.instanceId || run.owner.epoch !== input.owner.epoch) {
      return fail('not-authorized', 'execution owner does not match')
    }
    if (run.checkpointRevision !== input.expectedCheckpointRevision) return fail('conflict', 'checkpoint revision changed')
    const key = this.idemKey(input.scope, input.commandId, `wait:${input.runId}`)
    const digest = digestOf({ method: 'recordWait', input })
    const replay = this.replay<F.RecordWaitResult>(key, digest)
    if (replay) return replay
    const failure = this.storageFailure<F.RecordWaitResult>()
    if (failure) return failure
    const waitSequence = this.progressOf(input.runId).waitSequence ?? 0
    const wait: F.WaitFact = {
      id: `wait:${input.scope.subjectId}:${input.scope.domainId}:${input.commandId}`,
      scope: input.scope,
      runId: input.runId,
      operationId: input.operationId,
      kind: input.kind,
      state: 'open',
      inputRevision: input.inputRevision,
      waitSequence: waitSequence + 1,
      createdAt: input.now,
      ...(input.approvalDeadline === undefined ? {} : { deadline: input.approvalDeadline }),
    }
    this.waits.set(wait.id, wait)
    const nextRun: F.RunFact = { ...run, state: 'waiting' }
    this.runs.set(input.runId, nextRun)
    const progress: F.ProgressPosition = {
      ...this.progressOf(input.runId),
      waitSequence: waitSequence + 1,
    }
    this.setProgress(input.runId, progress)
    const event = this.addEvent(input.scope, 'wait.recorded', input.now, {
      conversationId: run.conversationId,
      runId: input.runId,
    })
    const receipt = this.receipt(
      input.scope,
      input.commandId,
      { conversationId: run.conversationId, runId: input.runId, waitId: wait.id, operationId: input.operationId },
      digest,
      input.now
    )
    const result: F.RecordWaitResult = { wait, run: nextRun, progress, receipt, event, wakeScheduler: false }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async resolveWait(input: F.ResolveWaitInput): Promise<Result<F.ResolveWaitResult>> {
    const wait = this.waits.get(input.waitId)
    if (!wait) return fail('not-found', 'wait was not found')
    if (wait.scope.subjectId !== input.scope.subjectId || wait.scope.domainId !== input.scope.domainId) {
      return fail('scope-mismatch', 'wait does not belong to the trusted scope')
    }
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const key = this.idemKey(input.scope, input.commandId, `wait:${input.waitId}`)
    const digest = digestOf({ method: 'resolveWait', input })
    const replay = this.replay<F.ResolveWaitResult>(key, digest)
    if (replay) return replay
    if (wait.state !== 'open') return fail('conflict', 'wait is no longer open')
    if (wait.inputRevision !== input.expectedInputRevision) return fail('conflict', 'wait input revision changed')
    if (wait.runId !== input.runId) return fail('invalid-precondition', 'wait belongs to another run')
    const failure = this.storageFailure<F.ResolveWaitResult>()
    if (failure) return failure
    const resolved: F.WaitFact = {
      ...wait,
      state: input.decision.kind === 'expire' ? 'expired' : 'resolved',
      resolvedAt: input.now,
      submissionId: input.decision.kind === 'expire' ? undefined : input.decision.submissionId,
      inputRevision: input.decision.kind === 'submit' ? wait.inputRevision + 1 : wait.inputRevision,
    }
    this.waits.set(wait.id, resolved)
    const run = runResult.value
    const nextRun: F.RunFact = { ...run, state: 'accepted' }
    this.runs.set(input.runId, nextRun)
    const event = this.addEvent(input.scope, 'wait.resolved', input.now, {
      conversationId: run.conversationId,
      runId: input.runId,
    })
    const receipt = this.receipt(input.scope, input.commandId, { conversationId: run.conversationId, runId: input.runId, waitId: wait.id }, digest, input.now)
    const result: F.ResolveWaitResult = {
      wait: resolved,
      run: nextRun,
      progress: this.progressOf(input.runId),
      receipt,
      event,
      wakeScheduler: input.decision.kind !== 'expire',
    }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async readAuthorizationState(input: { readonly scope: F.TrustedScope; readonly runId: F.RunId }): Promise<Result<F.AuthorizationRoundFact | null>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    return ok(this.latestRound(input.runId) ?? null)
  }

  async recordAuthorizationBlock(input: F.RecordAuthorizationBlockInput): Promise<Result<F.AuthorizationRoundFact>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    if (run.state === 'cancelled' || run.state === 'finished') {
      return fail('invalid-precondition', 'terminal run cannot record an authorization block')
    }
    const key = this.idemKey(input.scope, input.commandId, `auth-block:${input.runId}`)
    const digest = digestOf({ method: 'recordAuthorizationBlock', input })
    const replay = this.replay<F.AuthorizationRoundFact>(key, digest)
    if (replay) return replay
    const failure = this.storageFailure<F.AuthorizationRoundFact>()
    if (failure) return failure
    const latest = this.latestRound(input.runId)
    const receiptTarget: F.CommandTarget = { runId: input.runId }
    if (input.expectedRound === null) {
      if (latest && latest.status !== 'closed') {
        return fail('conflict', 'concurrent authorization block already recorded the first deadline', latest)
      }
      if (input.deadline <= input.blockedAt) {
        return fail('invalid-precondition', 'authorization deadline must be after the block time')
      }
      if (input.expectedProgress.checkpointRevision !== run.checkpointRevision || input.expectedProgress.pendingStep.length === 0) {
        return fail('invalid-precondition', 'authorization block does not match the current progress')
      }
      const round: F.AuthorizationRoundFact = {
        id: `auth:${input.scope.subjectId}:${input.scope.domainId}:${input.runId}:${input.commandId}`,
        scope: input.scope,
        runId: input.runId,
        revision: 1,
        firstBlockedAt: input.blockedAt,
        deadline: input.deadline,
        status: 'open',
        nextStep: input.expectedProgress.pendingStep,
        progress: input.expectedProgress,
      }
      this.replaceRound(input.runId, round)
      this.audit.push(input.audit)
      const receipt = this.receipt(input.scope, input.commandId, receiptTarget, digest, input.blockedAt)
      this.remember(key, digest, receipt, round)
      return ok(round)
    }
    if (!latest) return fail('not-found', 'authorization round was not found')
    if (latest.status === 'closed') return fail('conflict', 'closed authorization round cannot be re-blocked', latest)
    if (latest.status === 'claimed') return fail('claimed', 'claimed authorization step is preserved', latest)
    if (latest.id !== input.expectedRound.roundId || latest.revision !== input.expectedRound.revision || latest.deadline !== input.expectedRound.deadline) {
      return fail('conflict', 'authorization round revision or deadline changed', latest)
    }
    if (input.deadline !== latest.deadline) {
      return fail('invalid-precondition', 're-blocking must keep the original deadline')
    }
    if (
      input.expectedProgress.checkpointRevision !== latest.progress.checkpointRevision ||
      input.expectedProgress.pendingStep !== latest.progress.pendingStep ||
      run.checkpointRevision !== input.expectedProgress.checkpointRevision
    ) {
      return fail('conflict', 're-blocking requires no durable progress')
    }
    const updated: F.AuthorizationRoundFact = {
      id: latest.id,
      scope: latest.scope,
      runId: latest.runId,
      revision: latest.revision + 1,
      firstBlockedAt: latest.firstBlockedAt,
      deadline: latest.deadline,
      status: 'open',
      nextStep: input.expectedProgress.pendingStep,
      progress: input.expectedProgress,
    }
    this.replaceRound(input.runId, updated)
    this.audit.push(input.audit)
    const receipt = this.receipt(input.scope, input.commandId, receiptTarget, digest, input.blockedAt)
    this.remember(key, digest, receipt, updated)
    return ok(updated)
  }

  async resumeAuthorization(input: F.ResumeAuthorizationInput): Promise<Result<F.AuthorizationResumeReceipt>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    if (run.state === 'cancelled' || run.state === 'finished') {
      return fail('invalid-precondition', 'terminal run cannot be resumed')
    }
    const latest = this.latestRound(input.runId)
    if (!latest || latest.id !== input.round.roundId || latest.revision !== input.round.revision || latest.deadline !== input.round.deadline) {
      return fail('conflict', 'authorization round does not match the current round')
    }
    if (latest.status === 'closed') return fail('deadline-expired', 'authorization round is closed', latest)
    if (latest.status === 'claimed') return fail('claimed', 'authorization step was already claimed', latest)
    if (input.now >= latest.deadline) return fail('deadline-expired', 'authorization deadline has passed', latest)
    if (!input.grant || input.grant.validUntil <= input.now) {
      return fail('not-authorized', 'current authority has not granted a valid authorization')
    }
    if (input.contextValidUntil <= input.now) {
      return fail('invalid-precondition', 'execution context is no longer valid')
    }
    if (input.acceptedRevision <= latest.revision) {
      return fail('invalid-precondition', 'accepted revision must advance the block revision')
    }
    const key = this.idemKey(input.scope, input.commandId, `auth-resume:${input.runId}:${latest.id}`)
    const digest = digestOf({ method: 'resumeAuthorization', input })
    const existing = this.receipts.get(key)
    if (existing) {
      if (existing.digest !== digest) {
        return fail('idempotency-conflict', 'same command id used with a different payload')
      }
      const receipt = existing.value as F.AuthorizationResumeReceipt
      return ok({ ...receipt, wakeScheduler: false })
    }
    const failure = this.storageFailure<F.AuthorizationResumeReceipt>()
    if (failure) return failure
    const receipt: F.AuthorizationResumeReceipt = {
      id: `receipt:${input.scope.subjectId}:${input.scope.domainId}:${input.commandId}`,
      scope: input.scope,
      runId: input.runId,
      roundId: latest.id,
      requestRevision: latest.revision,
      acceptedRevision: input.acceptedRevision,
      deadline: latest.deadline,
      contextRef: input.contextRef,
      committedAt: input.now,
      wakeScheduler: true,
    }
    const resumed: F.AuthorizationRoundFact = {
      ...latest,
      status: 'resumed',
      acceptedRevision: input.acceptedRevision,
      acceptedReceiptId: receipt.id,
      acceptanceContextRef: input.contextRef,
    }
    this.replaceRound(input.runId, resumed)
    this.audit.push(input.audit)
    const commandReceipt = this.receipt(input.scope, input.commandId, { runId: input.runId, authorizationRoundId: latest.id }, digest, input.now)
    this.remember(key, digest, commandReceipt, receipt)
    return ok(receipt)
  }

  async resolveAuthorizationDeadline(input: F.ResolveAuthorizationDeadlineInput): Promise<Result<F.AuthorizationDeadlineResolution>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    const latest = this.latestRound(input.runId)
    if (!latest || latest.id !== input.round.roundId || latest.revision !== input.round.revision || latest.deadline !== input.round.deadline) {
      return fail('conflict', 'authorization round does not match the current round')
    }
    const key = this.idemKey(input.scope, input.commandId, `auth-deadline:${input.runId}:${latest.id}`)
    const digest = digestOf({ method: 'resolveAuthorizationDeadline', input })
    const replay = this.replay<F.AuthorizationDeadlineResolution>(key, digest)
    if (replay) return replay
    if (input.now < latest.deadline) return fail('invalid-precondition', 'authorization deadline is not due')
    if (latest.status === 'closed') return fail('conflict', 'authorization round is already closed', latest)
    if (latest.status === 'claimed' || latest.claimedBy) {
      return fail('claimed', 'claimed authorization step preserves its facts for reconciliation', latest)
    }
    const failure = this.storageFailure<F.AuthorizationDeadlineResolution>()
    if (failure) return failure
    const closed: F.AuthorizationRoundFact = {
      ...latest,
      status: 'closed',
      closeReason: 'deadline-expired',
      closedAt: input.now,
      revision: latest.revision + 1,
    }
    this.replaceRound(input.runId, closed)
    this.audit.push(input.audit)
    const event = this.addEvent(input.scope, 'authorization.deadline-resolved', input.now, {
      conversationId: run.conversationId,
      runId: input.runId,
    })
    const receipt = this.receipt(input.scope, input.commandId, { runId: input.runId, authorizationRoundId: latest.id }, digest, input.now)
    const resolution: F.AuthorizationDeadlineResolution = { round: closed, closed: true, at: input.now, receipt, event }
    this.remember(key, digest, receipt, resolution)
    return ok(resolution)
  }

  async recordOrdinaryResult(input: F.RecordOrdinaryResultInput): Promise<Result<F.RecordOrdinaryResultResult>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    if (!input.batchAutoAllowed) {
      return fail('invalid-precondition', 'the batch was not wholly eligible for automatic execution')
    }
    const key = this.idemKey(input.scope, input.commandId, `ordinary:${input.operationId}`)
    const digest = digestOf({ method: 'recordOrdinaryResult', input })
    const replay = this.replay<F.RecordOrdinaryResultResult>(key, digest)
    if (replay) return replay
    if (this.operations.has(input.operationId)) {
      return fail('conflict', 'operation result is already recorded', this.operations.get(input.operationId))
    }
    const failure = this.storageFailure<F.RecordOrdinaryResultResult>()
    if (failure) return failure
    const resultFact: F.OperationResultFact = {
      operationId: input.operationId,
      scope: input.scope,
      runId: input.runId,
      attemptId: input.attemptId,
      conclusion: 'succeeded',
      resultRef: input.resultDigest,
      recordedAt: input.now,
      ...(input.evidenceRef === undefined ? {} : { evidenceRef: input.evidenceRef }),
    }
    this.operations.set(input.operationId, resultFact)
    const run = runResult.value
    const event = this.addEvent(input.scope, 'operation.result-recorded', input.now, {
      conversationId: run.conversationId,
      runId: input.runId,
    })
    const receipt = this.receipt(input.scope, input.commandId, { runId: input.runId, operationId: input.operationId }, digest, input.now)
    const result: F.RecordOrdinaryResultResult = { result: resultFact, receipt, event }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async consumeWriteDispatch(input: F.ConsumeWriteDispatchInput): Promise<Result<F.ConsumeWriteDispatchResult>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    if (run.state === 'cancelled' || run.state === 'finished') {
      return fail('invalid-precondition', 'terminal run cannot dispatch a write')
    }
    if (!run.owner || run.owner.instanceId !== input.owner.instanceId || run.owner.epoch !== input.owner.epoch) {
      return fail('not-authorized', 'execution owner does not match')
    }
    if (input.now >= input.approval.approvalDeadline) {
      return fail('deadline-expired', 'approval deadline has passed')
    }
    if (input.now >= input.permissionValidUntil) {
      return fail('not-authorized', 'execution permission is no longer valid')
    }
    if (
      input.approval.action !== input.actualAction ||
      input.approval.target !== input.actualTarget ||
      input.approval.capabilityRevision !== input.capabilityRevision ||
      input.approval.bindingRevision !== input.bindingRevision
    ) {
      return fail('invalid-precondition', 'approval binding does not match the actual request')
    }
    const key = this.idemKey(input.scope, input.commandId, `dispatch:${input.operationId}`)
    const digest = digestOf({ method: 'consumeWriteDispatch', input })
    const existing = this.receipts.get(key)
    if (existing) {
      if (existing.digest !== digest) {
        return fail('idempotency-conflict', 'same command id used with a different payload')
      }
      const replayResult = existing.value as F.ConsumeWriteDispatchResult
      return ok({
        isWinner: false,
        newlyConsumed: false,
        dispatch: replayResult.dispatch,
        receipt: replayResult.receipt,
      })
    }
    if (run.checkpointRevision !== input.expectedCheckpointRevision) {
      return fail('conflict', 'checkpoint revision changed')
    }
    if (this.dispatchByOperation.has(input.operationId) || this.dispatches.has(input.dispatchId)) {
      return fail('conflict', 'write qualification was already consumed')
    }
    const failure = this.storageFailure<F.ConsumeWriteDispatchResult>()
    if (failure) return failure
    const dispatch: F.WriteDispatchFact = {
      dispatchId: input.dispatchId,
      operationId: input.operationId,
      scope: input.scope,
      runId: input.runId,
      owner: input.owner,
      inputRevision: input.expectedInputRevision,
      capabilityRevision: input.capabilityRevision,
      bindingRevision: input.bindingRevision,
      requestDigest: input.requestDigest,
      actualAction: input.actualAction,
      actualTarget: input.actualTarget,
      approval: input.approval,
      permissionRef: input.permissionRef,
      consumedAt: input.now,
      qualificationConsumed: true,
    }
    this.dispatches.set(dispatch.dispatchId, dispatch)
    this.dispatchByOperation.set(dispatch.operationId, dispatch.dispatchId)
    const event = this.addEvent(input.scope, 'write.dispatch-consumed', input.now, {
      conversationId: run.conversationId,
      runId: input.runId,
    })
    const receipt = this.receipt(
      input.scope,
      input.commandId,
      { runId: input.runId, operationId: input.operationId, dispatchId: dispatch.dispatchId },
      digest,
      input.now
    )
    const result: F.ConsumeWriteDispatchResult = {
      isWinner: true,
      newlyConsumed: true,
      dispatch,
      receipt,
      event,
    }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async recordWriteOutcome(input: F.RecordWriteOutcomeInput): Promise<Result<F.RecordWriteOutcomeResult>> {
    const dispatch = this.dispatches.get(input.dispatchId)
    if (!dispatch) return fail('not-found', 'write dispatch was not found')
    if (dispatch.scope.subjectId !== input.scope.subjectId || dispatch.scope.domainId !== input.scope.domainId) {
      return fail('scope-mismatch', 'dispatch does not belong to the trusted scope')
    }
    const runResult = this.runOrFail(dispatch.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    const key = this.idemKey(input.scope, input.commandId, `write-outcome:${input.dispatchId}`)
    const digest = digestOf({ method: 'recordWriteOutcome', input })
    const replay = this.replay<F.RecordWriteOutcomeResult>(key, digest)
    if (replay) return replay
    if (dispatch.settled) return fail('conflict', 'dispatch already has a settled outcome', dispatch.settled)
    if (run.checkpointRevision !== input.expectedCheckpointRevision) {
      return fail('conflict', 'checkpoint revision changed')
    }
    const failure = this.storageFailure<F.RecordWriteOutcomeResult>()
    if (failure) return failure
    let authorizationRound: F.AuthorizationRoundFact | undefined
    if (input.authorizationClosure) {
      const closure = this.validateClosure(dispatch.runId, input.scope, input.authorizationClosure, input.nextProgress, input.now)
      if (!closure.ok) return fail(closure.failure.kind, closure.failure.message, closure.failure.actual)
      authorizationRound = closure.value
    }
    const conclusion: F.OperationConclusion = input.outcome.status === 'succeeded' ? 'succeeded' : input.outcome.status === 'failed' ? 'failed' : 'unknown'
    const settled: F.WriteOutcomeFact = { ...input.outcome, conclusion }
    this.dispatches.set(dispatch.dispatchId, { ...dispatch, settled })
    const operation: F.OperationResultFact = {
      operationId: dispatch.operationId,
      scope: dispatch.scope,
      runId: dispatch.runId,
      attemptId: `dispatch-attempt:${dispatch.dispatchId}`,
      conclusion,
      recordedAt: input.now,
      dispatchId: dispatch.dispatchId,
      ...(input.outcome.evidenceRef === undefined ? {} : { evidenceRef: input.outcome.evidenceRef }),
    }
    this.operations.set(operation.operationId, operation)
    const progress: F.ProgressPosition = {
      ...input.nextProgress,
      operationSequence: (this.progressOf(dispatch.runId).operationSequence ?? 0) + 1,
    }
    this.setProgress(dispatch.runId, progress)
    this.runs.set(dispatch.runId, { ...run, checkpointRevision: progress.checkpointRevision })
    const event = this.addEvent(input.scope, 'write.outcome-recorded', input.now, {
      conversationId: run.conversationId,
      runId: dispatch.runId,
    })
    const receipt = this.receipt(
      input.scope,
      input.commandId,
      { runId: dispatch.runId, operationId: dispatch.operationId, dispatchId: dispatch.dispatchId },
      digest,
      input.now
    )
    const result: F.RecordWriteOutcomeResult = {
      operation,
      progress,
      receipt,
      event,
      ...(authorizationRound === undefined ? {} : { authorizationRound }),
    }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async claimVerificationAttempt(input: F.ClaimVerificationAttemptInput): Promise<Result<F.ClaimVerificationAttemptResult>> {
    const dispatch = this.dispatches.get(input.dispatchId)
    if (!dispatch) return fail('not-found', 'write dispatch was not found')
    if (dispatch.scope.subjectId !== input.scope.subjectId || dispatch.scope.domainId !== input.scope.domainId) {
      return fail('scope-mismatch', 'dispatch does not belong to the trusted scope')
    }
    if (dispatch.operationId !== input.operationId) {
      return fail('invalid-precondition', 'dispatch does not match the operation')
    }
    if (input.now >= input.deadline) return fail('deadline-expired', 'verification attempt deadline has passed')
    const key = this.idemKey(input.scope, input.commandId, `verification-claim:${input.operationId}`)
    const digest = digestOf({ method: 'claimVerificationAttempt', input })
    const replay = this.replay<F.ClaimVerificationAttemptResult>(key, digest)
    if (replay) return replay
    if (input.maxAttempts <= 0 || input.expectedAttempts >= input.maxAttempts) {
      return fail('conflict', 'verification attempt budget is exhausted')
    }
    const ids = this.attemptIdsByOperation.get(input.operationId) ?? []
    if (ids.length !== input.expectedAttempts) {
      return fail('conflict', 'verification attempts changed concurrently')
    }
    const failure = this.storageFailure<F.ClaimVerificationAttemptResult>()
    if (failure) return failure
    const attemptNumber = ids.length + 1
    const attempt: F.VerificationAttemptFact = {
      attemptId: `verify:${input.operationId}:${input.verificationRevision}:${attemptNumber}`,
      scope: input.scope,
      operationId: input.operationId,
      dispatchId: input.dispatchId,
      verificationRevision: input.verificationRevision,
      attemptNumber,
      boundReadTarget: input.boundReadTarget,
      permissionRef: input.permissionRef,
      deadline: input.deadline,
      claimedAt: input.now,
    }
    this.attempts.set(attempt.attemptId, attempt)
    this.attemptIdsByOperation.set(input.operationId, [...ids, attempt.attemptId])
    const receipt = this.receipt(input.scope, input.commandId, { operationId: input.operationId, dispatchId: input.dispatchId }, digest, input.now)
    const result: F.ClaimVerificationAttemptResult = { attempt, receipt }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async recordVerificationEvidence(input: F.RecordVerificationEvidenceInput): Promise<Result<F.RecordVerificationEvidenceResult>> {
    const attempt = this.attempts.get(input.attemptId)
    if (!attempt) return fail('not-found', 'verification attempt was not found')
    if (attempt.scope.subjectId !== input.scope.subjectId || attempt.scope.domainId !== input.scope.domainId) {
      return fail('scope-mismatch', 'verification attempt does not belong to the trusted scope')
    }
    if (attempt.operationId !== input.operationId || attempt.dispatchId !== input.dispatchId) {
      return fail('invalid-precondition', 'verification attempt does not match the operation or dispatch')
    }
    const key = this.idemKey(input.scope, input.commandId, `verification-evidence:${input.attemptId}`)
    const digest = digestOf({ method: 'recordVerificationEvidence', input })
    const replay = this.replay<F.RecordVerificationEvidenceResult>(key, digest)
    if (replay) return replay
    if (this.attemptEvidence.has(input.attemptId)) {
      return fail('conflict', 'verification evidence was already recorded for this attempt')
    }
    if (input.now >= attempt.deadline) return fail('deadline-expired', 'verification attempt deadline has passed')
    if (input.conclusion === 'succeeded' && !input.matchedOperation) {
      return fail('invalid-precondition', 'unmatched observations cannot be concluded as this operation success')
    }
    const failure = this.storageFailure<F.RecordVerificationEvidenceResult>()
    if (failure) return failure
    this.attemptEvidence.add(input.attemptId)
    const operation: F.OperationResultFact = {
      operationId: input.operationId,
      scope: input.scope,
      runId: this.dispatches.get(input.dispatchId)?.runId ?? '',
      attemptId: input.attemptId,
      conclusion: input.conclusion,
      evidenceRef: input.evidenceDigest,
      recordedAt: input.now,
      dispatchId: input.dispatchId,
    }
    this.operations.set(input.operationId, operation)
    this.setProgress(operation.runId, input.nextProgress)
    const event = this.addEvent(input.scope, 'verification.evidence-recorded', input.now, {
      runId: operation.runId,
    })
    const receipt = this.receipt(input.scope, input.commandId, { operationId: input.operationId, dispatchId: input.dispatchId }, digest, input.now)
    const result: F.RecordVerificationEvidenceResult = {
      operation,
      evidenceRef: input.evidenceDigest,
      progress: input.nextProgress,
      receipt,
      event,
    }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async commitTurn(input: F.CommitTurnInput): Promise<Result<F.CommitTurnResult>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    if (!run.owner || run.owner.instanceId !== input.owner.instanceId || run.owner.epoch !== input.owner.epoch) {
      return fail('not-authorized', 'execution owner does not match')
    }
    if (run.state === 'cancelled' || run.state === 'finished') {
      return fail('invalid-precondition', 'terminal run cannot commit a turn')
    }
    const key = this.idemKey(input.scope, input.commandId, `turn:${input.runId}:${input.batchId}`)
    const digest = digestOf({ method: 'commitTurn', input })
    const existing = this.receipts.get(key)
    if (existing) {
      if (existing.digest !== digest) return fail('idempotency-conflict', 'same command id used with a different payload')
      const replay = existing.value as F.CommitTurnResult
      return ok({ ...replay, events: [] })
    }
    if (run.checkpointRevision !== input.expectedCheckpointRevision) {
      return fail('conflict', 'checkpoint revision changed')
    }
    if (
      input.expectedProgress.checkpointRevision !== run.checkpointRevision ||
      input.expectedProgress.eventSequence !== this.progressOf(input.runId).eventSequence
    ) {
      return fail('conflict', 'progress position changed')
    }
    const toolCallIds = new Set(input.assistant.toolCallIds)
    const resultIds = new Set<string>()
    for (const result of input.results) {
      if (!toolCallIds.has(result.toolCallId) || resultIds.has(result.toolCallId)) {
        return fail('invalid-precondition', 'tool results must match the original assistant calls uniquely')
      }
      resultIds.add(result.toolCallId)
    }
    const failure = this.storageFailure<F.CommitTurnResult>()
    if (failure) return failure
    let authorizationRound: F.AuthorizationRoundFact | undefined
    if (input.authorizationClosure) {
      const closure = this.validateClosure(input.runId, input.scope, input.authorizationClosure, input.nextProgress, input.now)
      if (!closure.ok) return fail(closure.failure.kind, closure.failure.message, closure.failure.actual)
      authorizationRound = closure.value
    }
    const events: F.CommittedEvent[] = []
    const entries = this.entries.get(run.conversationId) ?? []
    const nextEntries: F.CommittedEntry[] = [...entries]
    for (const toolCallId of input.assistant.toolCallIds) {
      nextEntries.push({
        sequence: nextEntries.length + 1,
        kind: 'assistant',
        digest: input.assistant.contentDigest,
        runId: input.runId,
        toolCallId,
      })
    }
    for (const result of input.results) {
      nextEntries.push({
        sequence: nextEntries.length + 1,
        kind: 'tool-result',
        digest: result.resultRef,
        runId: input.runId,
        toolCallId: result.toolCallId,
      })
    }
    this.entries.set(run.conversationId, nextEntries)
    this.setProgress(input.runId, input.nextProgress)
    const nextRun: F.RunFact = {
      ...run,
      checkpointRevision: input.nextProgress.checkpointRevision,
      state: input.completion === 'waiting' ? 'waiting' : run.state,
    }
    this.runs.set(input.runId, nextRun)
    events.push(
      this.addEvent(input.scope, 'turn.committed', input.now, {
        conversationId: run.conversationId,
        runId: input.runId,
      })
    )
    const receipt = this.receipt(input.scope, input.commandId, { conversationId: run.conversationId, runId: input.runId }, digest, input.now)
    const result: F.CommitTurnResult = {
      progress: input.nextProgress,
      receipt,
      events,
      continuation: input.completion === 'tool-turn' ? 'continue' : 'stop',
      ...(authorizationRound === undefined ? {} : { authorizationRound }),
    }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async recordCancellation(input: F.RecordCancellationInput): Promise<Result<F.RecordCancellationResult>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    const key = this.idemKey(input.scope, input.commandId, `cancel:${input.runId}`)
    const digest = digestOf({ method: 'recordCancellation', input })
    const replay = this.replay<F.RecordCancellationResult>(key, digest)
    if (replay) return replay
    if (run.checkpointRevision !== input.expectedCheckpointRevision) {
      return fail('conflict', 'checkpoint revision changed')
    }
    if (run.state === 'cancelled' || run.state === 'finished') {
      return fail('invalid-precondition', 'run is already terminal')
    }
    const failure = this.storageFailure<F.RecordCancellationResult>()
    if (failure) return failure
    const nextRun: F.RunFact = { ...run, state: 'cancelled' }
    this.runs.set(input.runId, nextRun)
    const event = this.addEvent(input.scope, 'run.cancelled', input.now, {
      conversationId: run.conversationId,
      runId: input.runId,
    })
    const receipt = this.receipt(input.scope, input.commandId, { conversationId: run.conversationId, runId: input.runId }, digest, input.now)
    const result: F.RecordCancellationResult = {
      run: nextRun,
      progress: this.progressOf(input.runId),
      receipt,
      event,
    }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async finalizeRun(input: F.FinalizeRunInput): Promise<Result<F.FinalizeRunResult>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const run = runResult.value
    const key = this.idemKey(input.scope, input.commandId, `finalize:${input.runId}`)
    const digest = digestOf({ method: 'finalizeRun', input })
    const replay = this.replay<F.FinalizeRunResult>(key, digest)
    if (replay) return replay
    if (run.checkpointRevision !== input.expectedCheckpointRevision) {
      return fail('conflict', 'checkpoint revision changed')
    }
    if (run.state === 'cancelled' || run.state === 'finished') {
      return fail('invalid-precondition', 'run is already terminal')
    }
    if (input.expectedOwner && (!run.owner || run.owner.instanceId !== input.expectedOwner.instanceId || run.owner.epoch !== input.expectedOwner.epoch)) {
      return fail('not-authorized', 'execution owner does not match')
    }
    const failure = this.storageFailure<F.FinalizeRunResult>()
    if (failure) return failure
    const events: F.CommittedEvent[] = []
    const nextRun: F.RunFact = {
      ...run,
      state: 'finished',
      terminalOutcome: input.outcome,
      ...(input.finalAnswer === undefined ? {} : { finalAnswer: input.finalAnswer }),
    }
    this.runs.set(input.runId, nextRun)
    const entries = this.entries.get(run.conversationId) ?? []
    if (input.finalAnswer !== undefined) {
      this.entries.set(run.conversationId, [
        ...entries,
        {
          sequence: entries.length + 1,
          kind: 'answer',
          digest: digestOf(input.finalAnswer),
          runId: input.runId,
        },
      ])
    }
    events.push(
      this.addEvent(input.scope, 'run.finalized', input.now, {
        conversationId: run.conversationId,
        runId: input.runId,
      })
    )
    const progress: F.ProgressPosition = {
      ...this.progressOf(input.runId),
      eventSequence: events[events.length - 1]!.sequence,
    }
    this.setProgress(input.runId, progress)
    const receipt = this.receipt(input.scope, input.commandId, { conversationId: run.conversationId, runId: input.runId }, digest, input.now)
    const result: F.FinalizeRunResult = { run: nextRun, progress, receipt, events }
    this.remember(key, digest, receipt, result)
    return ok(result)
  }

  async readResourceAccess(input: {
    readonly purpose: 'resource-access'
    readonly scope: F.TrustedScope
    readonly conversationId?: F.ConversationId
    readonly runId?: F.RunId
  }): Promise<Result<F.ResourceAccessSnapshot>> {
    if (input.conversationId) {
      const conversation = this.conversations.get(input.conversationId)
      if (!conversation) return fail('not-found', 'conversation was not found')
      if (
        conversation.binding.state !== 'bound' ||
        conversation.binding.scope.subjectId !== input.scope.subjectId ||
        conversation.binding.scope.domainId !== input.scope.domainId
      ) {
        return fail('scope-mismatch', 'conversation is not visible in the trusted scope')
      }
      const run = input.runId ? this.runs.get(input.runId) : undefined
      if (input.runId && !run) return fail('not-found', 'run was not found')
      if (run && (run.scope.subjectId !== input.scope.subjectId || run.scope.domainId !== input.scope.domainId)) {
        return fail('scope-mismatch', 'run is not visible in the trusted scope')
      }
      return ok({
        scope: input.scope,
        admitted: true,
        conversation,
        ...(run === undefined ? {} : { run }),
      })
    }
    if (input.runId) {
      const runResult = this.runOrFail(input.runId, input.scope)
      if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
      const conversation = this.conversations.get(runResult.value.conversationId)
      return ok({
        scope: input.scope,
        admitted: true,
        ...(conversation === undefined ? {} : { conversation }),
        run: runResult.value,
      })
    }
    return ok({ scope: input.scope, admitted: false })
  }

  async readRunSnapshot(input: {
    readonly purpose: 'run-view' | 'resource-access' | 'model-context' | 'recovery'
    readonly scope: F.TrustedScope
    readonly runId: F.RunId
  }): Promise<Result<F.RunSnapshot>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    return ok({ run: runResult.value, progress: this.progressOf(input.runId) })
  }

  async readRunEvents(input: {
    readonly purpose: 'event-window'
    readonly scope: F.TrustedScope
    readonly runId: F.RunId
    readonly afterSequence?: number
    readonly limit?: number
  }): Promise<Result<F.RunEventWindow>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    const all = this.events.filter((event) => event.runId === input.runId)
    const after = input.afterSequence ?? 0
    const filtered = all.filter((event) => event.sequence > after).slice(0, input.limit ?? all.length)
    const nextSequence = filtered.length > 0 ? filtered[filtered.length - 1]!.sequence : after
    return ok({ runId: input.runId, scope: input.scope, events: filtered, nextSequence })
  }

  async readConversationPage(input: {
    readonly purpose: 'user-history'
    readonly scope: F.TrustedScope
    readonly conversationId: F.ConversationId
    readonly afterSequence?: number
    readonly limit?: number
  }): Promise<Result<F.ConversationPage>> {
    const conversation = this.conversations.get(input.conversationId)
    if (!conversation) return fail('not-found', 'conversation was not found')
    if (
      conversation.binding.state !== 'bound' ||
      conversation.binding.scope.subjectId !== input.scope.subjectId ||
      conversation.binding.scope.domainId !== input.scope.domainId
    ) {
      return fail('scope-mismatch', 'conversation history is not visible in the trusted scope')
    }
    const all = this.entries.get(input.conversationId) ?? []
    const after = input.afterSequence ?? 0
    const filtered = all.filter((entry) => entry.sequence > after).slice(0, input.limit ?? all.length)
    const nextSequence = filtered.length > 0 ? filtered[filtered.length - 1]!.sequence : null
    return ok({
      conversationId: input.conversationId,
      scope: input.scope,
      entries: filtered,
      nextSequence,
    })
  }

  async readCommittedContextInputs(input: {
    readonly purpose: 'model-context'
    readonly scope: F.TrustedScope
    readonly runId: F.RunId
    readonly conversationId: F.ConversationId
  }): Promise<Result<F.CommittedContextInputs>> {
    const runResult = this.runOrFail(input.runId, input.scope)
    if (!runResult.ok) return fail(runResult.failure.kind, runResult.failure.message)
    if (runResult.value.conversationId !== input.conversationId) {
      return fail('invalid-precondition', 'run does not belong to the requested conversation')
    }
    const conversation = this.conversations.get(input.conversationId)
    if (!conversation || conversation.binding.state !== 'bound') {
      return fail('not-authorized', 'committed context requires a bound conversation')
    }
    if (conversation.binding.scope.subjectId !== input.scope.subjectId || conversation.binding.scope.domainId !== input.scope.domainId) {
      return fail('scope-mismatch', 'conversation context is not visible in the trusted scope')
    }
    const all = this.entries.get(input.conversationId) ?? []
    return ok({
      runId: input.runId,
      scope: input.scope,
      committedEntries: all,
      lastSequence: all.length > 0 ? all[all.length - 1]!.sequence : 0,
    })
  }

  async readRecoveryCandidates(input: {
    readonly purpose: 'recovery'
    readonly scope: F.TrustedScope
    readonly limit?: number
  }): Promise<Result<F.RecoveryCandidates>> {
    const runIds = [...this.runs.values()]
      .filter(
        (run) =>
          run.scope.subjectId === input.scope.subjectId && run.scope.domainId === input.scope.domainId && run.state !== 'cancelled' && run.state !== 'finished'
      )
      .slice(0, input.limit ?? Number.MAX_SAFE_INTEGER)
      .map((run) => run.id)
    const pendingOperations = [...this.operations.values()].filter(
      (operation) =>
        operation.scope.subjectId === input.scope.subjectId && operation.scope.domainId === input.scope.domainId && operation.conclusion === 'unknown'
    )
    return ok({ scope: input.scope, runIds, pendingOperations })
  }
}

function makePorts(store: MemoryControlStore): {
  readonly admission: AdmissionPersistence
  readonly scheduling: SchedulingPersistence
  readonly interaction: InteractionPersistence
  readonly authorization: AuthorizationPersistence
  readonly operation: OperationPersistence
  readonly progress: ProgressPersistence
  readonly queries: ControlQueries
  readonly store: MemoryControlStore
} {
  return {
    admission: {
      createConversation: (input) => store.createConversation(input),
      acceptRun: (input) => store.acceptRun(input),
    },
    scheduling: {
      claimRun: (input) => store.claimRun(input),
      releaseRun: (input) => store.releaseRun(input),
    },
    interaction: {
      recordWait: (input) => store.recordWait(input),
      resolveWait: (input) => store.resolveWait(input),
    },
    authorization: {
      readAuthorizationState: (input) => store.readAuthorizationState(input),
      recordAuthorizationBlock: (input) => store.recordAuthorizationBlock(input),
      resumeAuthorization: (input) => store.resumeAuthorization(input),
      resolveAuthorizationDeadline: (input) => store.resolveAuthorizationDeadline(input),
    },
    operation: {
      recordOrdinaryResult: (input) => store.recordOrdinaryResult(input),
      consumeWriteDispatch: (input) => store.consumeWriteDispatch(input),
      recordWriteOutcome: (input) => store.recordWriteOutcome(input),
      claimVerificationAttempt: (input) => store.claimVerificationAttempt(input),
      recordVerificationEvidence: (input) => store.recordVerificationEvidence(input),
    },
    progress: {
      commitTurn: (input) => store.commitTurn(input),
      recordCancellation: (input) => store.recordCancellation(input),
      finalizeRun: (input) => store.finalizeRun(input),
    },
    queries: {
      readResourceAccess: (input) => store.readResourceAccess(input),
      readRunSnapshot: (input) => store.readRunSnapshot(input),
      readRunEvents: (input) => store.readRunEvents(input),
      readConversationPage: (input) => store.readConversationPage(input),
      readCommittedContextInputs: (input) => store.readCommittedContextInputs(input),
      readRecoveryCandidates: (input) => store.readRecoveryCandidates(input),
    },
    store,
  }
}

const scopeA: F.TrustedScope = { subjectId: 'subject-a', domainId: 'domain-a' }
const scopeB: F.TrustedScope = { subjectId: 'subject-b', domainId: 'domain-b' }
const ownerA: F.ExecutionOwner = { instanceId: 'instance-1', epoch: 1 }
const t0 = 1_000_000

async function acceptedRun(store: MemoryControlStore, scope: F.TrustedScope = scopeA): Promise<F.AcceptRunResult> {
  return expectOk(
    await store.acceptRun({
      scope,
      commandId: 'accept-1',
      target: { kind: 'new-conversation' },
      request: { requestDigest: 'request-1' },
      now: t0,
    })
  )
}

function authorizationInput(run: F.AcceptRunResult, deadline = t0 + 10_000): F.RecordAuthorizationBlockInput {
  return {
    scope: run.run.scope,
    commandId: 'auth-block-1',
    runId: run.run.id,
    expectedRound: null,
    expectedProgress: { checkpointRevision: run.run.checkpointRevision, pendingStep: 'step-1' },
    blockedAt: t0 + 100,
    deadline,
    reason: 'authority unavailable',
    audit: { action: 'authorization.block', actorId: run.run.scope.subjectId, at: t0 + 100 },
  }
}

function roundRef(round: F.AuthorizationRoundFact): F.AuthorizationRoundRef {
  return { roundId: round.id, revision: round.revision, deadline: round.deadline }
}

function resumeInput(run: F.AcceptRunResult, round: F.AuthorizationRoundFact, overrides: Partial<F.ResumeAuthorizationInput> = {}): F.ResumeAuthorizationInput {
  return {
    scope: run.run.scope,
    commandId: 'auth-resume-1',
    runId: run.run.id,
    round: roundRef(round),
    acceptedRevision: round.revision + 1,
    grant: { proofRef: 'proof-1', validUntil: t0 + 10_000 },
    contextRef: 'context-1',
    contextValidUntil: t0 + 9_000,
    now: t0 + 200,
    audit: { action: 'authorization.resume', actorId: run.run.scope.subjectId, at: t0 + 200 },
    ...overrides,
  }
}

describe('control persistence ports and contract doubles', () => {
  it('binds a new conversation and run atomically, and replays the same command without a second wake', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    const accepted = expectOk(
      await ports.admission.acceptRun({
        scope: scopeA,
        commandId: 'accept-new',
        target: { kind: 'new-conversation' },
        request: { requestDigest: 'request-new' },
        now: t0,
      })
    )
    expect(accepted.conversation.binding).toEqual({ state: 'bound', scope: scopeA })
    expect(accepted.run.scope).toEqual(scopeA)
    expect(accepted.run.state).toBe('accepted')
    expect(accepted.events.map((event) => event.kind)).toEqual(['conversation.created', 'run.accepted'])
    expect(accepted.wakeScheduler).toBe(true)
    expect(store.wakeCount).toBe(1)

    const replay = expectOk(
      await ports.admission.acceptRun({
        scope: scopeA,
        commandId: 'accept-new',
        target: { kind: 'new-conversation' },
        request: { requestDigest: 'request-new' },
        now: t0,
      })
    )
    expect(replay.run.id).toBe(accepted.run.id)
    expect(replay.receipt.id).toBe(accepted.receipt.id)
    expect(replay.wakeScheduler).toBe(false)
    expect(replay.events).toEqual([])
    expect(store.wakeCount).toBe(1)
    expect(store.runs.size).toBe(1)
    expect(store.events).toHaveLength(2)
  })

  it('creates only a new bound conversation and never converts an existing unbound record', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    const derivedId = `conv:${scopeA.subjectId}:${scopeA.domainId}:create-existing`
    store.conversations.set(derivedId, {
      id: derivedId,
      binding: { state: 'unbound' },
      createdAt: t0,
      sequence: 0,
    })
    const blocked = await ports.admission.createConversation({
      scope: scopeA,
      commandId: 'create-existing',
      now: t0,
    })
    expectFail(blocked, 'conflict')
    expect(store.conversations.get(derivedId)?.binding.state).toBe('unbound')

    const created = expectOk(
      await ports.admission.createConversation({
        scope: scopeA,
        commandId: 'create-new',
        now: t0,
      })
    )
    expect(created.conversation.binding).toEqual({ state: 'bound', scope: scopeA })
    expect(created.wakeScheduler).toBe(true)
    const replay = expectOk(
      await ports.admission.createConversation({
        scope: scopeA,
        commandId: 'create-new',
        now: t0 + 1,
      })
    )
    expect(replay.conversation.id).toBe(created.conversation.id)
    expect(replay.wakeScheduler).toBe(false)
    expect(store.wakeCount).toBe(1)
  })

  it('rejects unbound, historical-readonly, and cross-scope existing conversations without side effects', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    store.conversations.set('unbound-conv', {
      id: 'unbound-conv',
      binding: { state: 'unbound' },
      createdAt: t0,
      sequence: 0,
    })
    store.conversations.set('history-conv', {
      id: 'history-conv',
      binding: { state: 'historical-readonly', scope: scopeA },
      createdAt: t0,
      sequence: 0,
    })
    const foreign = await acceptedRun(store, scopeB)
    const before = {
      conversations: JSON.stringify([...store.conversations]),
      runs: store.runs.size,
      events: store.events.length,
      receipts: store.receipts.size,
      wakes: store.wakeCount,
    }
    const unbound = await ports.admission.acceptRun({
      scope: scopeA,
      commandId: 'accept-unbound',
      target: { kind: 'existing-conversation', conversationId: 'unbound-conv' },
      request: { requestDigest: 'request-u' },
      now: t0,
    })
    expectFail(unbound, 'invalid-precondition')
    const history = await ports.admission.acceptRun({
      scope: scopeA,
      commandId: 'accept-history',
      target: { kind: 'existing-conversation', conversationId: 'history-conv' },
      request: { requestDigest: 'request-h' },
      now: t0,
    })
    expectFail(history, 'invalid-precondition')
    const mismatch = await ports.admission.acceptRun({
      scope: scopeA,
      commandId: 'accept-mismatch',
      target: { kind: 'existing-conversation', conversationId: foreign.conversation.id },
      request: { requestDigest: 'request-m' },
      now: t0,
    })
    expectFail(mismatch, 'scope-mismatch')
    expect(JSON.stringify([...store.conversations])).toBe(before.conversations)
    expect(store.runs.size).toBe(before.runs)
    expect(store.events.length).toBe(before.events)
    expect(store.receipts.size).toBe(before.receipts)
    expect(store.wakeCount).toBe(before.wakes)
    expect(store.runs.has('unbound-conv')).toBe(false)
    expect(store.conversations.get('unbound-conv')?.binding.state).toBe('unbound')
  })

  it('detects idempotency conflicts and checks scope before reading a receipt', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    const first = expectOk(
      await ports.admission.acceptRun({
        scope: scopeA,
        commandId: 'same-command',
        target: { kind: 'new-conversation' },
        request: { requestDigest: 'request-a' },
        now: t0,
      })
    )
    const conflict = await ports.admission.acceptRun({
      scope: scopeA,
      commandId: 'same-command',
      target: { kind: 'new-conversation' },
      request: { requestDigest: 'request-different' },
      now: t0,
    })
    expectFail(conflict, 'idempotency-conflict')
    const otherScope = expectOk(
      await ports.admission.acceptRun({
        scope: scopeB,
        commandId: 'same-command',
        target: { kind: 'new-conversation' },
        request: { requestDigest: 'request-b' },
        now: t0,
      })
    )
    expect(otherScope.run.id).not.toBe(first.run.id)
    expect(otherScope.receipt.id).not.toBe(first.receipt.id)

    const foreignRun = await acceptedRun(store, scopeB)
    const beforeReceipts = store.receipts.size
    const mismatch = await ports.admission.acceptRun({
      scope: scopeA,
      commandId: 'accept-1',
      target: { kind: 'existing-conversation', conversationId: foreignRun.conversation.id },
      request: { requestDigest: 'request-1' },
      now: t0,
    })
    expectFail(mismatch, 'scope-mismatch')
    expect(store.receipts.size).toBe(beforeReceipts)
  })

  it('keeps storage failure separate and leaves no side effects; stable command replay reads back the receipt', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    store.failNextStorage = true
    const failed = await ports.admission.acceptRun({
      scope: scopeA,
      commandId: 'storage-fail',
      target: { kind: 'new-conversation' },
      request: { requestDigest: 'request-storage' },
      now: t0,
    })
    expectFail(failed, 'storage-failure')
    expect(store.conversations.size).toBe(0)
    expect(store.runs.size).toBe(0)
    expect(store.events).toHaveLength(0)
    expect(store.wakeCount).toBe(0)

    const committed = expectOk(
      await ports.admission.acceptRun({
        scope: scopeA,
        commandId: 'ack-retry',
        target: { kind: 'new-conversation' },
        request: { requestDigest: 'request-ack' },
        now: t0,
      })
    )
    const readBack = expectOk(
      await ports.admission.acceptRun({
        scope: scopeA,
        commandId: 'ack-retry',
        target: { kind: 'new-conversation' },
        request: { requestDigest: 'request-ack' },
        now: t0,
      })
    )
    expect(readBack.receipt).toEqual(committed.receipt)
    expect(readBack.run.id).toBe(committed.run.id)
    expect(store.wakeCount).toBe(1)
    expect(store.events).toHaveLength(2)
  })

  it('keeps authorization blocked and preserves the first deadline across duplicate observations and re-blocks', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    const run = await acceptedRun(store)
    const first = expectOk(await ports.authorization.recordAuthorizationBlock(authorizationInput(run)))
    expect(first.status).toBe('open')
    expect(first.deadline).toBe(t0 + 10_000)
    expect(first.revision).toBe(1)
    const duplicate = await ports.authorization.recordAuthorizationBlock({
      ...authorizationInput(run),
      commandId: 'auth-block-2',
      deadline: t0 + 99_000,
    })
    const duplicateFailure = expectFail(duplicate, 'conflict')
    expect((duplicateFailure.actual as F.AuthorizationRoundFact).deadline).toBe(t0 + 10_000)
    expect(store.authorizationRounds.get(run.run.id)).toHaveLength(1)

    const resumed = expectOk(await ports.authorization.resumeAuthorization(resumeInput(run, first)))
    expect(resumed.deadline).toBe(first.deadline)
    expect(resumed.wakeScheduler).toBe(true)
    const updated = expectOk(await ports.authorization.readAuthorizationState({ scope: scopeA, runId: run.run.id }))
    expect(updated?.status).toBe('resumed')
    expect(updated?.deadline).toBe(first.deadline)

    const reblock = expectOk(
      await ports.authorization.recordAuthorizationBlock({
        ...authorizationInput(run),
        commandId: 'auth-reblock',
        expectedRound: roundRef(updated!),
        blockedAt: t0 + 300,
      })
    )
    expect(reblock.id).toBe(updated!.id)
    expect(reblock.deadline).toBe(first.deadline)
    expect(reblock.firstBlockedAt).toBe(first.firstBlockedAt)
    expect(reblock.revision).toBe(2)
    expect(reblock.status).toBe('open')
    const oldReplay = await ports.authorization.resumeAuthorization(resumeInput(run, updated!))
    expectFail(oldReplay, 'conflict')
  })

  it('accepts, replays, and expires authorization resumption without extending the deadline', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    const run = await acceptedRun(store)
    const round = expectOk(await ports.authorization.recordAuthorizationBlock(authorizationInput(run)))
    const input = resumeInput(run, round)
    const first = expectOk(await ports.authorization.resumeAuthorization(input))
    const replay = expectOk(await ports.authorization.resumeAuthorization(input))
    expect(replay.id).toBe(first.id)
    expect(replay.wakeScheduler).toBe(false)
    expect(replay.deadline).toBe(round.deadline)
    expect(store.audit.filter((entry) => entry.action === 'authorization.resume')).toHaveLength(1)

    const lateReplay = await ports.authorization.resumeAuthorization({ ...input, now: round.deadline })
    expectFail(lateReplay, 'deadline-expired')
    const invalidContext = await ports.authorization.resumeAuthorization({
      ...input,
      commandId: 'auth-resume-context',
      contextValidUntil: t0 + 200,
      now: t0 + 200,
    })
    expectFail(invalidContext, 'invalid-precondition')
    const noGrant = await ports.authorization.resumeAuthorization({
      ...input,
      commandId: 'auth-resume-nogrant',
      grant: null,
    })
    expectFail(noGrant, 'not-authorized')
  })

  it('keeps persisted authorization round and resumption state across a restart without extending deadlines', async () => {
    const store = new MemoryControlStore()
    const accepted = await acceptedRun(store)
    const round = expectOk(await makePorts(store).authorization.recordAuthorizationBlock(authorizationInput(accepted)))
    const input = resumeInput(accepted, round)
    const first = expectOk(await makePorts(store).authorization.resumeAuthorization(input))
    const restarted = store.restart()
    const restartedPorts = makePorts(restarted)
    const state = expectOk(await restartedPorts.authorization.readAuthorizationState({ scope: scopeA, runId: accepted.run.id }))
    expect(state?.status).toBe('resumed')
    expect(state?.deadline).toBe(round.deadline)
    const replay = expectOk(await restartedPorts.authorization.resumeAuthorization(input))
    expect(replay.id).toBe(first.id)
    expect(replay.wakeScheduler).toBe(false)
    expect(replay.deadline).toBe(round.deadline)
    const reblock = expectOk(
      await restartedPorts.authorization.recordAuthorizationBlock({
        ...authorizationInput(accepted),
        commandId: 'auth-reblock-after-restart',
        expectedRound: roundRef(state!),
        blockedAt: t0 + 300,
      })
    )
    expect(reblock.id).toBe(round.id)
    expect(reblock.deadline).toBe(round.deadline)
    expect(reblock.revision).toBe(2)
  })

  it('covers representative wait, ordinary result, cancellation, and finalization commands', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    const run = await acceptedRun(store)
    expectOk(
      await ports.scheduling.claimRun({
        scope: scopeA,
        commandId: 'claim-wait',
        runId: run.run.id,
        expectedCheckpointRevision: run.run.checkpointRevision,
        owner: ownerA,
        now: t0 + 100,
      })
    )
    const wait = expectOk(
      await ports.interaction.recordWait({
        scope: scopeA,
        commandId: 'wait-1',
        runId: run.run.id,
        owner: ownerA,
        expectedCheckpointRevision: 0,
        operationId: 'operation-wait-1',
        kind: 'input',
        inputRevision: 1,
        formFields: ['endTime'],
        now: t0 + 150,
      })
    )
    expect(wait.wait.state).toBe('open')
    expect(wait.run.state).toBe('waiting')
    const resolved = expectOk(
      await ports.interaction.resolveWait({
        scope: scopeA,
        commandId: 'wait-resolve-1',
        runId: run.run.id,
        waitId: wait.wait.id,
        expectedInputRevision: 1,
        decision: { kind: 'submit', submissionId: 'submit-1', values: { endTime: '2026-12-24 10:00:00' }, submittedBy: scopeA.subjectId },
        now: t0 + 200,
      })
    )
    expect(resolved.wait.state).toBe('resolved')
    expect(resolved.wait.inputRevision).toBe(2)
    expect(resolved.wakeScheduler).toBe(true)

    const blockedOrdinary = await ports.operation.recordOrdinaryResult({
      scope: scopeA,
      commandId: 'ordinary-blocked',
      runId: run.run.id,
      operationId: 'operation-read-1',
      attemptId: 'attempt-read-1',
      batchId: 'batch-1',
      batchAutoAllowed: false,
      resultDigest: 'result-read-1',
      now: t0 + 250,
    })
    expectFail(blockedOrdinary, 'invalid-precondition')
    expect(store.operations.has('operation-read-1')).toBe(false)

    const ordinary = expectOk(
      await ports.operation.recordOrdinaryResult({
        scope: scopeA,
        commandId: 'ordinary-1',
        runId: run.run.id,
        operationId: 'operation-read-1',
        attemptId: 'attempt-read-1',
        batchId: 'batch-1',
        batchAutoAllowed: true,
        resultDigest: 'result-read-1',
        now: t0 + 260,
      })
    )
    expect(ordinary.result.conclusion).toBe('succeeded')
    const finalized = expectOk(
      await ports.progress.finalizeRun({
        scope: scopeA,
        commandId: 'finalize-1',
        runId: run.run.id,
        expectedCheckpointRevision: 0,
        outcome: 'completed',
        finalAnswer: 'done',
        expectedOwner: ownerA,
        now: t0 + 300,
      })
    )
    expect(finalized.run.state).toBe('finished')
    expect(finalized.run.finalAnswer).toBe('done')
    expect(finalized.events.map((event) => event.kind)).toEqual(['run.finalized'])
    const finalizeReplay = expectOk(
      await ports.progress.finalizeRun({
        scope: scopeA,
        commandId: 'finalize-1',
        runId: run.run.id,
        expectedCheckpointRevision: 0,
        outcome: 'completed',
        finalAnswer: 'done',
        expectedOwner: ownerA,
        now: t0 + 300,
      })
    )
    expect(finalizeReplay.receipt.id).toBe(finalized.receipt.id)
    expect(store.events.filter((event) => event.kind === 'run.finalized')).toHaveLength(1)

    const other = expectOk(
      await ports.admission.acceptRun({
        scope: scopeA,
        commandId: 'accept-cancel',
        target: { kind: 'new-conversation' },
        request: { requestDigest: 'request-cancel' },
        now: t0,
      })
    )
    const cancelled = expectOk(
      await ports.progress.recordCancellation({
        scope: scopeA,
        commandId: 'cancel-1',
        runId: other.run.id,
        expectedCheckpointRevision: 0,
        reason: 'user cancelled',
        now: t0 + 350,
        audit: { action: 'run.cancel', actorId: scopeA.subjectId, at: t0 + 350 },
      })
    )
    expect(cancelled.run.state).toBe('cancelled')
  })

  it('resolves deadline/claim races and closes a round only on a determinate result with the next checkpoint', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    const run = await acceptedRun(store)
    const round = expectOk(await ports.authorization.recordAuthorizationBlock(authorizationInput(run)))
    expectFail(
      await ports.scheduling.claimRun({
        scope: scopeA,
        commandId: 'claim-blocked',
        runId: run.run.id,
        expectedCheckpointRevision: run.run.checkpointRevision,
        owner: ownerA,
        now: t0 + 200,
      }),
      'not-authorized'
    )
    const resumed = expectOk(await ports.authorization.resumeAuthorization(resumeInput(run, round)))
    expect(resumed.deadline).toBe(round.deadline)
    const beforeDeadline = expectOk(
      await ports.scheduling.claimRun({
        scope: scopeA,
        commandId: 'claim-before',
        runId: run.run.id,
        expectedCheckpointRevision: run.run.checkpointRevision,
        owner: ownerA,
        now: t0 + 500,
        authorizationGate: { roundId: round.id, revision: round.revision, deadline: round.deadline },
      })
    )
    expect(beforeDeadline.authorizationRound?.status).toBe('claimed')
    expectFail(
      await ports.authorization.resolveAuthorizationDeadline({
        scope: scopeA,
        commandId: 'deadline-claimed',
        runId: run.run.id,
        round: roundRef(round),
        now: round.deadline,
        audit: { action: 'authorization.deadline', actorId: scopeA.subjectId, at: round.deadline },
      }),
      'claimed'
    )
    expect(store.authorizationRounds.get(run.run.id)?.[0]?.status).toBe('claimed')

    const run2 = expectOk(
      await ports.admission.acceptRun({
        scope: scopeA,
        commandId: 'accept-2',
        target: { kind: 'new-conversation' },
        request: { requestDigest: 'request-2' },
        now: t0,
      })
    )
    const round2 = expectOk(await ports.authorization.recordAuthorizationBlock(authorizationInput(run2)))
    expectFail(
      await ports.scheduling.claimRun({
        scope: scopeA,
        commandId: 'claim-at-deadline',
        runId: run2.run.id,
        expectedCheckpointRevision: run2.run.checkpointRevision,
        owner: ownerA,
        now: round2.deadline,
      }),
      'not-authorized'
    )
    const claimedResume = expectOk(await ports.authorization.resumeAuthorization(resumeInput(run2, round2)))
    expect(claimedResume.deadline).toBe(round2.deadline)
    const resolved = expectOk(
      await ports.authorization.resolveAuthorizationDeadline({
        scope: scopeA,
        commandId: 'deadline-resolve',
        runId: run2.run.id,
        round: roundRef(round2),
        now: round2.deadline,
        audit: { action: 'authorization.deadline', actorId: scopeA.subjectId, at: round2.deadline },
      })
    )
    expect(resolved.closed).toBe(true)
    expect(resolved.round.closeReason).toBe('deadline-expired')
    expectFail(
      await ports.scheduling.claimRun({
        scope: scopeA,
        commandId: 'claim-after-deadline',
        runId: run2.run.id,
        expectedCheckpointRevision: run2.run.checkpointRevision,
        owner: ownerA,
        now: round2.deadline + 1,
      }),
      'deadline-expired'
    )

    const run3 = expectOk(
      await ports.admission.acceptRun({
        scope: scopeA,
        commandId: 'accept-3',
        target: { kind: 'new-conversation' },
        request: { requestDigest: 'request-3' },
        now: t0,
      })
    )
    const round3 = expectOk(await ports.authorization.recordAuthorizationBlock(authorizationInput(run3)))
    const resumed3 = expectOk(await ports.authorization.resumeAuthorization(resumeInput(run3, round3, { commandId: 'auth-resume-3', now: t0 + 200 })))
    expect(resumed3.deadline).toBe(round3.deadline)
    expectOk(
      await ports.scheduling.claimRun({
        scope: scopeA,
        commandId: 'claim-closing',
        runId: run3.run.id,
        expectedCheckpointRevision: run3.run.checkpointRevision,
        owner: ownerA,
        now: t0 + 250,
        authorizationGate: { roundId: round3.id, revision: round3.revision, deadline: round3.deadline },
      })
    )
    const nextProgress: F.ProgressPosition = {
      checkpointRevision: 1,
      eventSequence: 1,
      waitSequence: 0,
      operationSequence: 0,
    }
    const turn = expectOk(
      await ports.progress.commitTurn({
        scope: scopeA,
        commandId: 'commit-closing',
        runId: run3.run.id,
        owner: ownerA,
        expectedProgress: run3.progress,
        expectedCheckpointRevision: run3.run.checkpointRevision,
        batchId: 'batch-1',
        assistant: { messageId: 'assistant-1', toolCallIds: ['call-1'], contentDigest: 'digest-a', createdAt: t0 + 300 },
        results: [
          {
            toolCallId: 'call-1',
            operationId: 'operation-1',
            resultRef: 'result-1',
            conclusion: 'succeeded',
            committedAt: t0 + 300,
          },
        ],
        completion: 'tool-turn',
        nextProgress,
        now: t0 + 300,
        authorizationClosure: {
          round: roundRef(round3),
          acceptedRevision: 2,
          authorizedStepId: 'step-1',
          executionAuthorizationRevision: 2,
          outcome: 'determinate',
          resultRef: 'result-1',
          nextProgress,
        },
      })
    )
    expect(turn.authorizationRound?.status).toBe('closed')
    expect(turn.authorizationRound?.closeReason).toBe('determinate-result')
    expect(turn.continuation).toBe('continue')
    const nextRound = expectOk(
      await ports.authorization.recordAuthorizationBlock({
        scope: scopeA,
        commandId: 'auth-new-round',
        runId: run3.run.id,
        expectedRound: null,
        expectedProgress: { checkpointRevision: 1, pendingStep: 'step-2' },
        blockedAt: t0 + 400,
        deadline: t0 + 20_000,
        reason: 'new loss after determinate step',
        audit: { action: 'authorization.block', actorId: scopeA.subjectId, at: t0 + 400 },
      })
    )
    expect(nextRound.id).not.toBe(round3.id)
    expect(nextRound.deadline).toBe(t0 + 20_000)
  })

  it('routes write qualification, outcome, and verification through narrow operation ports', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    const run = await acceptedRun(store)
    expectOk(
      await ports.scheduling.claimRun({
        scope: scopeA,
        commandId: 'claim-op',
        runId: run.run.id,
        expectedCheckpointRevision: run.run.checkpointRevision,
        owner: ownerA,
        now: t0 + 100,
      })
    )
    const approval: F.ApprovalBinding = {
      confirmedBy: scopeA.subjectId,
      action: 'device.add',
      target: 'device-1',
      normalizedInputDigest: 'input-1',
      capabilityRevision: 'rev-1',
      bindingRevision: 'binding-1',
      semantics: 'confirmed-write',
      confirmedAt: t0 + 150,
      approvalDeadline: t0 + 5_000,
    }
    const dispatchInput: F.ConsumeWriteDispatchInput = {
      scope: scopeA,
      commandId: 'dispatch-1',
      runId: run.run.id,
      owner: ownerA,
      operationId: 'operation-write-1',
      expectedCheckpointRevision: 0,
      expectedInputRevision: 1,
      capabilityRevision: 'rev-1',
      bindingRevision: 'binding-1',
      approval,
      permissionRef: 'permission-1',
      permissionValidUntil: t0 + 4_000,
      actualAction: 'device.add',
      actualTarget: 'device-1',
      requestDigest: 'request-write-1',
      dispatchId: 'dispatch-id-1',
      now: t0 + 200,
      audit: { action: 'write.dispatch', actorId: scopeA.subjectId, at: t0 + 200 },
    }
    const winner = expectOk(await ports.operation.consumeWriteDispatch(dispatchInput))
    expect(winner.isWinner).toBe(true)
    expect(winner.newlyConsumed).toBe(true)
    const replay = expectOk(await ports.operation.consumeWriteDispatch(dispatchInput))
    expect(replay.isWinner).toBe(false)
    expect(replay.newlyConsumed).toBe(false)
    expect(replay.dispatch.dispatchId).toBe(winner.dispatch.dispatchId)
    expect(store.dispatches.size).toBe(1)
    const second = await ports.operation.consumeWriteDispatch({
      ...dispatchInput,
      commandId: 'dispatch-2',
      dispatchId: 'dispatch-id-2',
    })
    expectFail(second, 'conflict')
    const expiredApproval = await ports.operation.consumeWriteDispatch({
      ...dispatchInput,
      commandId: 'dispatch-expired',
      operationId: 'operation-write-2',
      dispatchId: 'dispatch-id-3',
      now: approval.approvalDeadline,
    })
    expectFail(expiredApproval, 'deadline-expired')
    const wrongBinding = await ports.operation.consumeWriteDispatch({
      ...dispatchInput,
      commandId: 'dispatch-wrong-binding',
      operationId: 'operation-write-3',
      dispatchId: 'dispatch-id-4',
      actualTarget: 'device-other',
    })
    expectFail(wrongBinding, 'invalid-precondition')
    expect(store.dispatches.size).toBe(1)

    const outcome = expectOk(
      await ports.operation.recordWriteOutcome({
        scope: scopeA,
        commandId: 'outcome-1',
        dispatchId: winner.dispatch.dispatchId,
        outcome: { status: 'succeeded', responseDigest: 'response-1', evidenceRef: 'evidence-1', recordedAt: t0 + 300, conclusion: 'succeeded' },
        expectedCheckpointRevision: 0,
        nextProgress: { checkpointRevision: 1, eventSequence: 0, waitSequence: 0, operationSequence: 1 },
        now: t0 + 300,
      })
    )
    expect(outcome.operation.conclusion).toBe('succeeded')
    const late = await ports.operation.recordWriteOutcome({
      scope: scopeA,
      commandId: 'outcome-late',
      dispatchId: winner.dispatch.dispatchId,
      outcome: { status: 'failed', evidenceRef: 'evidence-2', recordedAt: t0 + 400, conclusion: 'failed' },
      expectedCheckpointRevision: 1,
      nextProgress: { checkpointRevision: 2, eventSequence: 0, waitSequence: 0, operationSequence: 2 },
      now: t0 + 400,
    })
    expectFail(late, 'conflict')
    const attempt = expectOk(
      await ports.operation.claimVerificationAttempt({
        scope: scopeA,
        commandId: 'verify-claim-1',
        operationId: 'operation-write-1',
        dispatchId: winner.dispatch.dispatchId,
        capabilityRevision: 'rev-1',
        verificationRevision: 'verify-rev-1',
        expectedAttempts: 0,
        maxAttempts: 2,
        permissionRef: 'permission-read-1',
        boundReadTarget: 'device-1',
        deadline: t0 + 5_000,
        permissionValidUntil: t0 + 4_000,
        now: t0 + 500,
      })
    )
    expect(attempt.attempt.boundReadTarget).toBe('device-1')
    const unmatched = await ports.operation.recordVerificationEvidence({
      scope: scopeA,
      commandId: 'verify-evidence-bad',
      attemptId: attempt.attempt.attemptId,
      operationId: 'operation-write-1',
      dispatchId: winner.dispatch.dispatchId,
      verificationRevision: 'verify-rev-1',
      evidenceDigest: 'evidence-bad',
      conclusion: 'succeeded',
      matchedOperation: false,
      nextProgress: { checkpointRevision: 2, eventSequence: 0, waitSequence: 0, operationSequence: 2 },
      now: t0 + 600,
    })
    expectFail(unmatched, 'invalid-precondition')
    const evidence = expectOk(
      await ports.operation.recordVerificationEvidence({
        scope: scopeA,
        commandId: 'verify-evidence-1',
        attemptId: attempt.attempt.attemptId,
        operationId: 'operation-write-1',
        dispatchId: winner.dispatch.dispatchId,
        verificationRevision: 'verify-rev-1',
        evidenceDigest: 'evidence-good',
        conclusion: 'succeeded',
        matchedOperation: true,
        nextProgress: { checkpointRevision: 2, eventSequence: 0, waitSequence: 0, operationSequence: 2 },
        now: t0 + 600,
      })
    )
    expect(evidence.operation.conclusion).toBe('succeeded')
  })

  it('keeps interaction and authorization writes narrow and never cross-callable at the type or object level', () => {
    const interactionKeys = Object.keys(makePorts(new MemoryControlStore()).interaction).sort()
    const authorizationKeys = Object.keys(makePorts(new MemoryControlStore()).authorization).sort()
    expect(interactionKeys).toEqual(['recordWait', 'resolveWait'])
    expect(authorizationKeys).toEqual(['readAuthorizationState', 'recordAuthorizationBlock', 'resolveAuthorizationDeadline', 'resumeAuthorization'])
    type InteractionKey = keyof InteractionPersistence
    type AuthorizationKey = keyof AuthorizationPersistence
    type NoAuthorizationWriteOnInteraction =
      Extract<'recordAuthorizationBlock' | 'resumeAuthorization' | 'resolveAuthorizationDeadline', InteractionKey> extends never ? true : false
    type NoInteractionWriteOnAuthorization = Extract<'recordWait' | 'resolveWait', AuthorizationKey> extends never ? true : false
    const noAuthorizationWriteOnInteraction: NoAuthorizationWriteOnInteraction = true
    const noInteractionWriteOnAuthorization: NoInteractionWriteOnAuthorization = true
    expect(noAuthorizationWriteOnInteraction).toBe(true)
    expect(noInteractionWriteOnAuthorization).toBe(true)
  })

  it('scopes control queries and never exposes execution qualification through history reads', async () => {
    const store = new MemoryControlStore()
    const ports = makePorts(store)
    const run = await acceptedRun(store)
    expectOk(
      await ports.scheduling.claimRun({
        scope: scopeA,
        commandId: 'claim-query',
        runId: run.run.id,
        expectedCheckpointRevision: run.run.checkpointRevision,
        owner: ownerA,
        now: t0 + 100,
      })
    )
    const snapshot = expectOk(
      await ports.queries.readRunSnapshot({
        purpose: 'run-view',
        scope: scopeA,
        runId: run.run.id,
      })
    )
    expect(snapshot.run.id).toBe(run.run.id)
    const forbidden = await ports.queries.readConversationPage({
      purpose: 'user-history',
      scope: scopeB,
      conversationId: run.conversation.id,
    })
    expectFail(forbidden, 'scope-mismatch')
    const page = expectOk(
      await ports.queries.readConversationPage({
        purpose: 'user-history',
        scope: scopeA,
        conversationId: run.conversation.id,
      })
    )
    expect('executionOwner' in page).toBe(false)
    expect('credential' in page).toBe(false)
    const context = expectOk(
      await ports.queries.readCommittedContextInputs({
        purpose: 'model-context',
        scope: scopeA,
        runId: run.run.id,
        conversationId: run.conversation.id,
      })
    )
    expect(context.runId).toBe(run.run.id)
    expectFail(
      await ports.queries.readCommittedContextInputs({
        purpose: 'model-context',
        scope: scopeB,
        runId: run.run.id,
        conversationId: run.conversation.id,
      }),
      'scope-mismatch'
    )
  })
})
