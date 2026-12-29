import { describe, expect, it, vi } from 'vitest'

import {
  createLifecycleApplication,
  createLifecycleAuthorization,
  createLifecycleFinalization,
  createLifecycleRecovery,
  createResumeContextLedger,
  type AuthorityDecision,
  type AuthorityPort,
  type TrustedResourceRequest,
  type TrustedScope,
} from '../../src/index.js'
import { authorizeContextReadProof, authorizeFullProof, authorizeModelProof } from '../../src/authorization.js'
import { buildWaitForCall, prepareProposalCalls } from '../../src/capability/preparation.js'
import { executeLifecycleCalls } from '../../src/capability/execution.js'
import { LIFECYCLE_AUDIT_REASONS, STABLE_STOP_MESSAGES, mapRunStateToFact } from '../../src/lifecycle.js'
import { createLifecycleScheduler } from '../../src/scheduler.js'
import { createLifecycleInteraction } from '../../src/interaction.js'
import { I_FIELDS } from '../../src/resource-access.js'
import { createHash } from 'node:crypto'

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

const scope: TrustedScope = { subjectId: 'subject_a' as never, domainId: 'domain_a' as never }

function ctx(overrides: Partial<TrustedResourceRequest> = {}): TrustedResourceRequest {
  return { scope, authorizationRef: 'auth-ref' as never, isCurrent: () => true, ...overrides }
}

function authority(decide: (request: Parameters<AuthorityPort['authorize']>[0]) => AuthorityDecision): {
  readonly port: AuthorityPort
  readonly calls: Array<Parameters<AuthorityPort['authorize']>[0]>
} {
  const calls: Array<Parameters<AuthorityPort['authorize']>[0]> = []
  return {
    calls,
    port: {
      async authorize(request) {
        calls.push(request)
        return decide(request)
      },
    },
  }
}

function granted(
  request: Parameters<AuthorityPort['authorize']>[0],
  overrides: Partial<Extract<AuthorityDecision, { outcome: 'granted' }>> = {}
): AuthorityDecision {
  return {
    outcome: 'granted',
    scope: request.scope,
    validUntil: request.now + 10_000,
    proofRef: 'proof-1',
    fieldScope: request.fieldScope,
    ...overrides,
  }
}

function fakePrepared(attemptId: string) {
  return {
    attemptId,
    modelRef: '{"api":"openai-completions","model":"synthetic-model","provider":"synthetic"}',
    contextDigest: 'a'.repeat(64),
    toolCatalogRevision: 'b'.repeat(64),
  }
}

type FakeModelStartInput = {
  readonly attemptId: string
  readonly prepared: ReturnType<typeof fakePrepared>
  readonly beforeSend: (values: {
    readonly modelRef: string
    readonly contextDigest: string
    readonly toolCatalogRevision: string
  }) =>
    | Promise<{ readonly ok: false; readonly reason: 'authority-lost' } | { readonly ok: true; readonly finalGate: () => boolean }>
    | { readonly ok: false; readonly reason: 'authority-lost' }
    | { readonly ok: true; readonly finalGate: () => boolean }
}

async function fakeModelGate(input: FakeModelStartInput) {
  const gate = await input.beforeSend({
    modelRef: input.prepared.modelRef,
    contextDigest: input.prepared.contextDigest,
    toolCatalogRevision: input.prepared.toolCatalogRevision,
  })
  if (gate.ok !== true || typeof gate.finalGate !== 'function') {
    return { kind: 'pre-send' as const, reason: 'authority-lost' as const }
  }
  if (gate.finalGate() !== true) return { kind: 'pre-send' as const, reason: 'authority-lost' as const }
  return undefined
}

type TestRunState = {
  runId: string
  conversationId: string
  scope: TrustedScope
  status: string
  checkpointRevision: number
  eventSequence: number
  admissionSequence: number
  owner?: { instanceId: string; epoch: number }
  cancelRequestedAt?: string
  routes?: readonly { path: string; title?: string; query?: readonly string[] }[]
  openWaits: unknown[]
  calls: unknown[]
  openRound?: {
    id: string
    revision: number
    status: string
    deadline: number
    firstBlockedAt: number
    pendingStep: string
    checkpointRevision: number
  }
  batch?: { batchId: string; assistantEntryId: string; assistantText: string; committed: boolean }
}

function makeTestState(overrides: Partial<TestRunState> = {}): TestRunState {
  return {
    runId: 'run_1',
    conversationId: 'conv_1',
    scope,
    status: 'running',
    checkpointRevision: 2,
    eventSequence: 1,
    admissionSequence: 1,
    owner: undefined,
    openWaits: [],
    calls: [],
    ...overrides,
  }
}

function makeTestHarness(
  options: {
    state?: TestRunState
    now?: number
    body?: (input: {
      runId: string
      conversationId: string
      attemptId: string
      owner: { instanceId: string; epoch: number }
      checkpointRevision: number
    }) => unknown
    authority?: (request: Parameters<AuthorityPort['authorize']>[0]) => Promise<AuthorityDecision> | AuthorityDecision
    lifecycleOverrides?: Record<string, unknown>
    modelOverrides?: Record<string, unknown>
    current?: () => boolean
  } = {}
) {
  let now = options.now ?? 5_000
  const state = options.state ?? makeTestState()
  const authorityCalls: Array<Parameters<AuthorityPort['authorize']>[0]> = []
  const prepareCalls: Array<Record<string, unknown>> = []
  const startCalls: Array<Record<string, unknown>> = []
  const beforeSendValues: Array<{ modelRef: string; contextDigest: string; toolCatalogRevision: string }> = []
  const schedulerReleases: unknown[] = []
  const finalizations: Array<Record<string, unknown>> = []
  const recordPlans: Array<Record<string, unknown>> = []
  const notifications: number[] = []
  const clock = { now: () => now }
  const authority: AuthorityPort = {
    async authorize(request) {
      authorityCalls.push(request)
      if (options.authority !== undefined) return await options.authority(request)
      return granted(request)
    },
  }
  const lifecycle: Record<string, unknown> = {
    async readLifecycleRunState() {
      return { ok: true as const, value: state }
    },
    async claimRun(input: { owner: { instanceId: string; epoch: number } }) {
      state.owner = input.owner
      return {
        ok: true as const,
        value: { run: { runId: state.runId, owner: input.owner, status: state.status, checkpointRevision: state.checkpointRevision } },
      }
    },
    async readModelContextBody(input: {
      runId: string
      conversationId: string
      attemptId: string
      owner: { instanceId: string; epoch: number }
      checkpointRevision: number
    }) {
      if (options.body !== undefined) return options.body(input)
      return {
        ok: true as const,
        value: {
          runId: state.runId,
          conversationId: state.conversationId,
          scope: state.scope,
          throughSequence: 0,
          lastSequence: 0,
          entries: [],
        },
      }
    },
    async finalizeRun(input: Record<string, unknown>) {
      finalizations.push(input)
      return {
        ok: true as const,
        value: {
          progress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence + 1 },
          receipt: { committedAt: now },
          events: [],
        },
      }
    },
    async recordBatchPlan(input: Record<string, unknown>) {
      recordPlans.push(input)
      return {
        ok: true as const,
        value: { progress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: state.eventSequence }, wait: undefined },
      }
    },
    ...(options.lifecycleOverrides ?? {}),
  }
  const defaultModel = {
    async prepare(input: { attemptId: string }) {
      prepareCalls.push(input as unknown as Record<string, unknown>)
      return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
    },
    async startOrResume(input: FakeModelStartInput & { attemptId: string }) {
      startCalls.push(input as unknown as Record<string, unknown>)
      const valuesRef = {
        modelRef: input.prepared.modelRef,
        contextDigest: input.prepared.contextDigest,
        toolCatalogRevision: input.prepared.toolCatalogRevision,
      }
      const gate = await input.beforeSend(valuesRef)
      beforeSendValues.push(valuesRef)
      if (gate.ok !== true || typeof gate.finalGate !== 'function' || gate.finalGate() !== true) {
        return { kind: 'pre-send' as const, reason: 'authority-lost' as const }
      }
      return { kind: 'proposal' as const, assistant: { entryId: 'entry_answer', text: 'done', calls: [] }, attemptId: input.attemptId }
    },
    async deliverContinuation() {},
    ...(options.modelOverrides ?? {}),
  }
  const deps = {
    instanceId: 'inst_live',
    definitions: [],
    clock,
    authority,
    lifecycle: lifecycle as never,
    scheduler: {
      async releaseRun(input: Record<string, unknown>) {
        schedulerReleases.push(input)
        state.owner = undefined
        return { ok: true as const, value: {} }
      },
    } as never,
    interaction: {} as never,
    authorization: { closeRunContexts() {} } as never,
    notifications: {
      async notifyCommitted(input: { eventSequence: number }) {
        notifications.push(input.eventSequence)
      },
    },
    modelExecution: defaultModel as never,
    operationExecutor: {} as never,
    resolver: unexpectedResolver,
    sha256Hex,
    businessAttemptBindings: legacyReadyPort(),
  }
  const app = createLifecycleApplication(deps)
  return {
    app,
    state,
    authorityCalls,
    prepareCalls,
    startCalls,
    beforeSendValues,
    schedulerReleases,
    finalizations,
    recordPlans,
    notifications,
    setNow: (value: number) => {
      now = value
    },
    ctx: (current?: () => boolean) => ctx({ isCurrent: options.current ?? current ?? (() => true) }),
  }
}

function managedBodyFor(
  input: { runId: string; conversationId: string; attemptId: string; owner: { instanceId: string; epoch: number }; checkpointRevision: number },
  outcome: 'unknown' | 'verified-succeeded' | 'verified-failed' | 'unattributed-succeeded' | 'unattributed-failed',
  state: TestRunState,
  options: { pairBatchId?: string; sourceRunId?: string; sourceTerminal?: boolean } = {}
) {
  const sourceRunId = options.sourceRunId ?? state.runId
  const pair = Object.freeze({
    sourceRunId,
    sourceTerminal: options.sourceTerminal ?? false,
    batchId: options.pairBatchId ?? 'batch_1',
    assistantEntryId: 'entry_a',
    resultEntryId: 'entry_r',
    ordinal: 1,
    toolCallId: 'tc_1',
    operationId: 'op_1',
    dispatchId: 'dispatch_1',
    outcomeAuditId: 'audit_1',
    outcome,
  })
  const descriptor = Object.freeze({
    v: 1,
    kind: 'source',
    scope: Object.freeze({ subjectId: state.scope.subjectId, domainId: state.scope.domainId }),
    requestRunId: input.runId,
    conversationId: input.conversationId,
    owner: Object.freeze({ instanceId: input.owner.instanceId, epoch: input.owner.epoch }),
    position: Object.freeze({ checkpointRevision: input.checkpointRevision, eventSequence: state.eventSequence }),
    throughSequence: 2,
    pairs: Object.freeze([pair]),
  })
  const assistant = {
    id: 'entry_a',
    seq: 1,
    kind: 'assistant_message',
    createdAt: '2026-12-26T00:00:00.000Z',
    runId: sourceRunId,
    assistantText: '',
    assistantToolCalls: JSON.stringify([{ toolCallId: 'tc_1', operationId: 'op_1', toolName: 'orders.write', toolKind: 'business.command' }]),
  }
  const result = {
    id: 'entry_r',
    seq: 2,
    kind: 'tool_result',
    createdAt: '2026-12-26T00:00:01.000Z',
    runId: sourceRunId,
    toolOperationId: 'op_1',
    toolStatus: 'failed',
    toolText: '操作结果不明。',
    toolTruncated: 0,
    toolIsError: 1,
    toolCode: 'OPERATION_OUTCOME_UNKNOWN',
  }
  const body: Record<string, unknown> = {
    runId: state.runId,
    conversationId: state.conversationId,
    scope: state.scope,
    throughSequence: 2,
    lastSequence: 2,
    entries: [assistant, result],
  }
  Object.defineProperty(body, '__lodestarManagedContextV1', {
    value: descriptor,
    writable: false,
    enumerable: false,
    configurable: false,
  })
  return body
}

const unexpectedResolver = {
  async resolve(): Promise<never> {
    throw new Error('Unexpected capability resolution in this test.')
  },
}

describe('P02-30 lifecycle control helpers', () => {
  it('freezes exactly the nine audit reasons and four stable stopped mappings', () => {
    expect([...LIFECYCLE_AUDIT_REASONS].sort()).toEqual(
      ['authority-unavailable', 'completed', 'context-lost', 'determinate-result', 'expired', 'failed', 'resumed', 'revoked', 'user-cancelled'].sort()
    )
    expect(STABLE_STOP_MESSAGES['model-length']).toEqual({ code: 'CONTEXT_OVERFLOW', message: 'Model output exceeded the limit.', retryable: false })
    expect(STABLE_STOP_MESSAGES['model-error']).toEqual({ code: 'INTERNAL', message: 'Model execution failed.', retryable: false })
    expect(STABLE_STOP_MESSAGES['invalid-proposal']).toEqual({ code: 'INTERNAL', message: 'Invalid model tool proposal.', retryable: false })
    expect(STABLE_STOP_MESSAGES.aborted).toEqual({ code: 'INTERNAL', message: 'Model execution was aborted.', retryable: false })
    expect(mapRunStateToFact('running')).toBe('running')
    expect(mapRunStateToFact('queued')).toBe('accepted')
    expect(mapRunStateToFact('completed')).toBe('finished')
  })

  it('mints, lists, revokes and clears process-local resume context references', () => {
    const ledger = createResumeContextLedger()
    const first = ledger.mint({ scope, runId: 'run_1' as never, roundId: 'round_1', requestRevision: 1, validUntil: 5_000 })
    const second = ledger.mint({ scope, runId: 'run_1' as never, roundId: 'round_1', requestRevision: 2, validUntil: 5_000 })
    expect(first.contextRef).not.toBe(second.contextRef)
    expect(first.contextRef).toMatch(/^ctx_/)
    expect(ledger.list()).toHaveLength(2)
    expect(ledger.read(first.contextRef)?.runId).toBe('run_1')
    ledger.revoke(first.contextRef)
    expect(ledger.read(first.contextRef)?.revoked).toBe(true)
    ledger.revokeRun(scope, 'run_1' as never)
    expect(ledger.list().every((entry) => entry.revoked)).toBe(true)
    ledger.clear()
    expect(ledger.list()).toHaveLength(0)
  })

  it('resumeAuthorization requires a live ledger entry, full current proof fields, and a matching open round', async () => {
    let now = 1_000
    let current = true
    const authCalls: Array<Parameters<AuthorityPort['authorize']>[0]> = []
    const authorityPort: AuthorityPort = {
      async authorize(request) {
        authCalls.push(request)
        return granted(request)
      },
    }
    const lifecycle = {
      async readLifecycleRunState() {
        return {
          ok: true as const,
          value: {
            runId: 'run_1',
            conversationId: 'conv_1',
            scope,
            status: 'waiting',
            checkpointRevision: 1,
            eventSequence: 1,
            admissionSequence: 1,
            openWaits: [],
            calls: [],
            openRound: {
              id: 'round_1',
              revision: 1,
              status: 'open',
              deadline: 5_000,
              firstBlockedAt: 500,
              pendingStep: 'model.request',
              checkpointRevision: 1,
            },
          },
        }
      },
      async resumeAuthorization(input: unknown) {
        return { ok: true as const, value: { ...(input as object), wakeScheduler: false, acceptedRevision: 2 } }
      },
    }
    const ledger = createResumeContextLedger()
    const authorization = createLifecycleAuthorization({
      clock: { now: () => now },
      authority: authorityPort,
      authorization: {} as never,
      lifecycle: lifecycle as never,
      ledger,
    })
    const request = ctx({ isCurrent: () => current })
    const command = { runId: 'run_1' as never, roundId: 'round_1', requestRevision: 1, commandId: 'cmd_1' as never }
    const missing = await authorization.resume(request, command)
    expect(missing.ok).toBe(false)
    expect(authCalls).toHaveLength(0)
    const entry = ledger.mint({ scope, runId: 'run_1' as never, roundId: 'round_1', requestRevision: 1, validUntil: 5_000 })
    now = 1_500
    const ok = await authorization.resume(request, command)
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      const captured = ok.value as unknown as {
        acceptedRevision: number
        audit: { reason: string; source: string; action: string }
        grant: { proofRef: string }
      }
      expect(captured.acceptedRevision).toBe(2)
      expect(captured.audit.reason).toBe('resumed')
      expect(captured.audit.source).toBe('system')
      expect(captured.audit.action).toBe('authorization.resume')
      expect(captured.grant.proofRef).toBe('proof-1')
    }
    expect(authCalls[0]?.action).toBe('authorization.resume')
    expect(authCalls[0]?.target).toBe('/runs/run_1/authorization/round_1')
    expect(Object.hasOwn(authCalls[0]!, 'toolName')).toBe(false)
    expect(new Set(authCalls[0]?.fieldScope)).toEqual(
      new Set(['command.roundId', 'command.requestRevision', 'reply.runId', 'reply.roundId', 'reply.acceptedRevision', 'reply.deadline'])
    )
    current = false
    const notCurrent = await authorization.resume(ctx({ isCurrent: () => current }), command)
    expect(notCurrent.ok).toBe(false)
    current = true
    ledger.revoke(entry.contextRef)
    const revoked = await authorization.resume(request, command)
    expect(revoked.ok).toBe(false)
    now = 6_000
    const expired = await authorization.resume(request, command)
    expect(expired.ok).toBe(false)
  })

  it('rejects partial field proofs, wrong scopes, expired grants and authority denials', async () => {
    const now = 2_000
    const required = ['request.action', 'request.target', 'request.result'] as const
    const partial = authority((request) => granted(request, { fieldScope: ['request.action'] }))
    expect(
      await (
        await import('../../src/authorization.js')
      ).authorizeFullProof(partial.port, {
        ctx: ctx(),
        purpose: 'tool',
        action: 'operation.execute',
        target: '/t',
        toolName: 'device.list',
        fields: required,
        now,
      })
    ).toEqual({ ok: false, reason: 'insufficient-proof' })
    expect(partial.calls).toHaveLength(1)
    expect(Object.hasOwn(partial.calls[0]!, 'toolName')).toBe(true)
    expect(partial.calls[0]?.toolName).toBe('device.list')
    const wrongScope = authority((request) => granted(request, { scope: { subjectId: 'other' as never, domainId: 'domain_a' as never } }))
    expect(
      await (
        await import('../../src/authorization.js')
      ).authorizeFullProof(wrongScope.port, {
        ctx: ctx(),
        purpose: 'tool',
        action: 'operation.execute',
        target: '/t',
        toolName: 'device.list',
        fields: required,
        now,
      })
    ).toEqual({ ok: false, reason: 'insufficient-proof' })
    const expired = authority((request) => granted(request, { validUntil: request.now }))
    expect(
      await (
        await import('../../src/authorization.js')
      ).authorizeFullProof(expired.port, {
        ctx: ctx(),
        purpose: 'tool',
        action: 'operation.execute',
        target: '/t',
        toolName: 'device.list',
        fields: required,
        now,
      })
    ).toEqual({ ok: false, reason: 'insufficient-proof' })
    const denied = authority(() => ({ outcome: 'denied', reason: 'no' }))
    expect(
      await (
        await import('../../src/authorization.js')
      ).authorizeFullProof(denied.port, {
        ctx: ctx(),
        purpose: 'tool',
        action: 'operation.execute',
        target: '/t',
        toolName: 'device.list',
        fields: required,
        now,
      })
    ).toEqual({ ok: false, reason: 'denied' })
    expect(
      await (
        await import('../../src/authorization.js')
      ).authorizeFullProof(authority((request) => granted(request)).port, {
        ctx: ctx({ isCurrent: () => false }),
        purpose: 'tool',
        action: 'operation.execute',
        target: '/t',
        toolName: 'device.list',
        fields: required,
        now,
      })
    ).toEqual({ ok: false, reason: 'not-current' })
  })

  it('scheduler and interaction wrappers delegate with monotonic epochs and exact clock time', async () => {
    const claims: unknown[] = []
    const releases: unknown[] = []
    const scheduler = createLifecycleScheduler({
      clock: { now: () => 4_000 },
      instanceId: 'inst_1',
      scheduling: {
        async claimRun(input: unknown) {
          claims.push(input)
          return { ok: true, value: {} }
        },
        async releaseRun(input: unknown) {
          releases.push(input)
          return { ok: true, value: {} }
        },
      } as never,
    })
    await scheduler.claim(scope, 'run_1' as never, 1)
    await scheduler.claim(scope, 'run_1' as never, 1, { expectedOwner: { instanceId: 'old', epoch: 2 }, previousOwnerInactive: true })
    await scheduler.release(scope, 'run_1' as never, 2, { instanceId: 'inst_1', epoch: 3 })
    expect((claims[0] as { owner: { epoch: number } }).owner.epoch).toBe(1)
    expect((claims[1] as { owner: { epoch: number } }).owner.epoch).toBe(3)
    expect((claims[1] as { previousOwnerInactive: boolean }).previousOwnerInactive).toBe(true)
    expect((releases[0] as { expectedCheckpointRevision: number; now: number }).expectedCheckpointRevision).toBe(2)
    expect((releases[0] as { now: number }).now).toBe(4_000)
    const resolve = vi.fn(async () => ({ ok: true as const, value: {} }))
    const interaction = createLifecycleInteraction({ clock: { now: () => 9_000 }, interaction: { recordWait: vi.fn(), resolveWait: resolve } as never })
    await interaction.submitInput({
      scope,
      commandId: 'cmd_1' as never,
      runId: 'run_1' as never,
      waitId: 'wait_1',
      inputRevision: 1,
      values: { field: 'value' },
      submittedBy: 'actor_a',
    })
    await interaction.decide({
      scope,
      commandId: 'cmd_2' as never,
      runId: 'run_1' as never,
      waitId: 'wait_1',
      inputRevision: 2,
      action: 'approve',
      actorId: 'actor_a',
    })
    expect(resolve).toHaveBeenCalledTimes(2)
    const first = (resolve.mock.calls[0] as unknown[])[0] as { now: number; decision: { kind: string; submissionId: string } }
    expect(first.now).toBe(9_000)
    expect(first.decision).toEqual({ kind: 'submit', submissionId: 'inp_cmd_1', values: { field: 'value' }, submittedBy: 'actor_a' })
    const second = (resolve.mock.calls[1] as unknown[])[0] as { decision: { kind: string } }
    expect(second.decision.kind).toBe('approve')
  })

  it('C1 checks full-field proof matrix, supersets, wildcards, deadline boundaries, timeouts and throwing contexts', async () => {
    const fields = ['command.roundId', 'command.requestRevision', 'reply.runId', 'reply.roundId', 'reply.acceptedRevision', 'reply.deadline'] as const
    const now = 2_000
    const base = {
      ctx: ctx(),
      purpose: 'read' as const,
      action: 'authorization.resume',
      target: '/runs/run_1/authorization/round_1',
      fields,
      now,
    }
    const full = authority((request) => granted(request))
    expect(await authorizeFullProof(full.port, base)).toEqual({ ok: true, proofRef: 'proof-1', validUntil: now + 10_000 })
    expect(full.calls).toHaveLength(1)
    expect(Object.hasOwn(full.calls[0]!, 'toolName')).toBe(false)
    const extra = authority((request) => granted(request, { fieldScope: [...(request.fieldScope ?? []), 'extra.field'] }))
    expect(await authorizeFullProof(extra.port, base)).toEqual({ ok: true, proofRef: 'proof-1', validUntil: now + 10_000 })
    const oneMsBefore = authority((request) => granted(request, { validUntil: request.now + 1 }))
    expect((await authorizeFullProof(oneMsBefore.port, base)).ok).toBe(true)
    const exactDeadline = authority((request) => granted(request, { validUntil: request.now }))
    expect(await authorizeFullProof(exactDeadline.port, base)).toEqual({ ok: false, reason: 'insufficient-proof' })
    for (const field of fields) {
      const missing = authority((request) => granted(request, { fieldScope: (request.fieldScope ?? []).filter((item) => item !== field) }))
      expect(await authorizeFullProof(missing.port, base)).toEqual({ ok: false, reason: 'insufficient-proof' })
    }
    for (const fieldScope of [undefined, [], ['*']]) {
      const invalid = authority((request) => granted(request, fieldScope === undefined ? { fieldScope: undefined } : { fieldScope }))
      expect(await authorizeFullProof(invalid.port, base)).toEqual({ ok: false, reason: 'insufficient-proof' })
    }
    const wrongScope = authority((request) => granted(request, { scope: { subjectId: request.scope.subjectId, domainId: 'other' as never } }))
    expect(await authorizeFullProof(wrongScope.port, base)).toEqual({ ok: false, reason: 'insufficient-proof' })
    const emptyProof = authority((request) => granted(request, { proofRef: '' }))
    expect(await authorizeFullProof(emptyProof.port, base)).toEqual({ ok: false, reason: 'insufficient-proof' })
    const timedOut = authority(() => {
      throw new Error('authority timeout')
    })
    expect(await authorizeFullProof(timedOut.port, base)).toEqual({ ok: false, reason: 'denied' })
    const rejected = authority(() => Promise.reject(new Error('authority unavailable')) as never)
    expect(await authorizeFullProof(rejected.port, base)).toEqual({ ok: false, reason: 'denied' })
    const throwingContext = ctx({
      isCurrent: () => {
        throw new Error('context revoked')
      },
    })
    expect(await authorizeFullProof(full.port, { ...base, ctx: throwingContext })).toEqual({ ok: false, reason: 'not-current' })
    let current = true
    const flips = authority(() => {
      current = false
      return granted({ scope, now, fieldScope: [...fields] } as never)
    })
    expect(await authorizeFullProof(flips.port, { ...base, ctx: ctx({ isCurrent: () => current }) })).toEqual({
      ok: false,
      reason: 'not-current',
    })
  })

  it('C2 re-checks round revision, scope, deadline and replay without granting a new wake', async () => {
    let now = 1_000
    let state: {
      readonly id: string
      readonly revision: number
      readonly status: 'open' | 'resumed' | 'claimed'
      readonly deadline: number
      readonly acceptedRevision?: number
    } = { id: 'round_1', revision: 1, status: 'open', deadline: 5_000 }
    const resumeCalls: Array<{ round: { revision: number; deadline: number }; acceptedRevision: number; contextRef: string; now: number }> = []
    const authCalls: unknown[] = []
    const lifecycle = {
      async readLifecycleRunState() {
        return {
          ok: true as const,
          value: {
            runId: 'run_1',
            conversationId: 'conv_1',
            scope,
            status: 'waiting',
            checkpointRevision: 1,
            eventSequence: 1,
            admissionSequence: 1,
            openWaits: [],
            calls: [],
            openRound: {
              ...state,
              firstBlockedAt: 500,
              pendingStep: 'model.request',
              checkpointRevision: 1,
            },
          },
        }
      },
      async resumeAuthorization(input: { round: { revision: number; deadline: number }; acceptedRevision: number; contextRef: string; now: number }) {
        resumeCalls.push({ round: input.round, acceptedRevision: input.acceptedRevision, contextRef: input.contextRef, now: input.now })
        return { ok: true as const, value: { ...input, wakeScheduler: false } }
      },
    }
    const authorityPort: AuthorityPort = {
      async authorize(request) {
        authCalls.push(request)
        return granted(request)
      },
    }
    const ledger = createResumeContextLedger()
    const authorization = createLifecycleAuthorization({
      clock: { now: () => now },
      authority: authorityPort,
      authorization: {} as never,
      lifecycle: lifecycle as never,
      ledger,
    })
    const entry = ledger.mint({ scope, runId: 'run_1' as never, roundId: 'round_1', requestRevision: 1, validUntil: 5_000 })
    const command = { runId: 'run_1' as never, roundId: 'round_1', requestRevision: 1, commandId: 'cmd_resume' as never }
    now = 1_500
    const first = await authorization.resume(ctx(), command)
    expect(first.ok).toBe(true)
    expect(resumeCalls[0]).toMatchObject({ round: { revision: 1, deadline: 5_000 }, acceptedRevision: 2, contextRef: entry.contextRef })

    state = { id: 'round_1', revision: 2, status: 'resumed', deadline: 5_000, acceptedRevision: 2 }
    const replay = await authorization.resume(ctx(), command)
    expect(replay.ok).toBe(true)
    expect(resumeCalls[1]).toMatchObject({ round: { revision: 1, deadline: 5_000 }, acceptedRevision: 2, contextRef: entry.contextRef })
    const wrongScope = await authorization.resume(ctx({ scope: { subjectId: 'subject_a' as never, domainId: 'domain_b' as never } }), command)
    expect(wrongScope.ok).toBe(false)
    expect(resumeCalls).toHaveLength(2)
    const wrongRevision = await authorization.resume(ctx(), { ...command, requestRevision: 2 })
    expect(wrongRevision.ok).toBe(false)
    expect(resumeCalls).toHaveLength(2)
    const wrongRound = await authorization.resume(ctx(), { ...command, roundId: 'round_other' })
    expect(wrongRound.ok).toBe(false)
    expect(resumeCalls).toHaveLength(2)
    state = { id: 'round_1', revision: 1, status: 'open', deadline: 5_000 }
    now = 5_000
    const atDeadline = await authorization.resume(ctx(), command)
    expect(atDeadline.ok).toBe(false)
    expect(resumeCalls).toHaveLength(2)
    expect(authCalls).toHaveLength(2)
    now = 4_999
    state = { id: 'round_1', revision: 2, status: 'resumed', deadline: 5_000, acceptedRevision: 2 }
    const beforeDeadline = await authorization.resume(ctx(), command)
    expect(beforeDeadline.ok).toBe(true)
    expect(resumeCalls).toHaveLength(3)
    expect(ledger.read(entry.contextRef)?.revoked).toBe(false)
  })

  it('T2 takes over a run only when the execution instance port proves the previous owner inactive', async () => {
    const claims: Array<{
      owner: { instanceId: string; epoch: number }
      expectedOwner?: { instanceId: string; epoch: number }
      previousOwnerInactive?: boolean
    }> = []
    let active = true
    let isActiveCalls = 0
    const deadOwner = { instanceId: 'inst_dead', epoch: 2 }
    const state = {
      runId: 'run_1',
      conversationId: 'conv_1',
      scope,
      status: 'running',
      checkpointRevision: 4,
      eventSequence: 3,
      admissionSequence: 1,
      owner: deadOwner,
      openWaits: [],
      calls: [],
    }
    const lifecycle = {
      async readLifecycleRunState() {
        return { ok: true as const, value: state }
      },
      async claimRun(input: {
        owner: { instanceId: string; epoch: number }
        expectedOwner?: { instanceId: string; epoch: number }
        previousOwnerInactive?: boolean
      }) {
        claims.push(input)
        return {
          ok: true as const,
          value: { run: { runId: 'run_1', owner: input.owner, status: 'running', checkpointRevision: 4 } },
        }
      },
    }
    const app = createLifecycleApplication({
      sha256Hex,
      businessAttemptBindings: legacyReadyPort(),
      instanceId: 'inst_live',
      definitions: [],
      clock: { now: () => 5_000 },
      authority: {
        async authorize() {
          return { outcome: 'denied', reason: 'denied' }
        },
      },
      lifecycle: lifecycle as never,
      scheduler: {} as never,
      interaction: {} as never,
      authorization: {} as never,
      modelExecution: {
        async prepare(input: { readonly attemptId: string }) {
          return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
        },
        async startOrResume(input: FakeModelStartInput) {
          const gateFailure = await fakeModelGate(input)
          if (gateFailure !== undefined) return gateFailure
          return { kind: 'stopped', reason: 'model-error' }
        },
        async deliverContinuation() {},
      } as never,
      operationExecutor: {} as never,
      resolver: unexpectedResolver,
      executionInstances: {
        async isActive() {
          isActiveCalls += 1
          return active
        },
      },
    })
    await app.drive(scope, 'run_1' as never)
    expect(isActiveCalls).toBe(1)
    expect(claims).toHaveLength(0)
    active = false
    await app.drive(scope, 'run_1' as never)
    expect(isActiveCalls).toBe(2)
    expect(claims).toHaveLength(1)
    expect(claims[0]).toMatchObject({
      owner: { instanceId: 'inst_live', epoch: 3 },
      expectedOwner: deadOwner,
      previousOwnerInactive: true,
    })
    app.close()
  })

  it('C3 classifies tool proposals, binds waits and preserves order, with zero partial plans on rejection', async () => {
    const resolved = (request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string }) =>
      request.capabilityRef === 'missing.cap'
        ? ({ outcome: 'missing' } as const)
        : request.capabilityRef === 'incompatible.cap'
          ? ({ outcome: 'incompatible', reason: 'revision' } as const)
          : request.capabilityRef === 'throw.cap'
            ? Promise.reject(new Error('resolver failed'))
            : {
                outcome: 'resolved' as const,
                value: {
                  capabilityRef: request.capabilityRef as never,
                  revision: request.capabilityRevision as never,
                  preparableFields: ['arguments'],
                  confirmationRequired: false,
                  requestMapping: {
                    bindingRevision: `binding:${request.capabilityRef}:${request.capabilityRevision}`,
                    normalizedInputDigest: request.inputDigest as never,
                  },
                  evidenceRule: { kind: 'operation-result' as const },
                },
              }
    const resolverCalls: Array<{ readonly capabilityRef: string; readonly mode: string }> = []
    const resolver = {
      async resolve(request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string; readonly mode: string }) {
        resolverCalls.push({ capabilityRef: request.capabilityRef, mode: request.mode })
        return resolved(request)
      },
    }
    const definitions = [
      {
        toolName: 'orders.read',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'cap.read',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-default',
        target: 'orders',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      },
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
      {
        toolName: 'orders.form',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'cap.form',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-form',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        inputFields: ['note', 'reason'],
      },
      {
        toolName: 'orders.missing',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'missing.cap',
        capabilityRevision: '1' as never,
        bindingRevision: 'b',
        parameters: { type: 'object', properties: {}, additionalProperties: true },
      },
      {
        toolName: 'orders.incompatible',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'incompatible.cap',
        capabilityRevision: '1' as never,
        bindingRevision: 'b',
        parameters: { type: 'object', properties: {}, additionalProperties: true },
      },
      {
        toolName: 'orders.throw',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'throw.cap',
        capabilityRevision: '1' as never,
        bindingRevision: 'b',
        parameters: { type: 'object', properties: {}, additionalProperties: true },
      },
    ]
    const clock = { now: () => 3_000 }
    const prepared = await prepareProposalCalls({
      ctx: ctx(),
      runId: 'run_1',
      inputRevision: 1,
      proposal: [
        { toolCallId: 'call_1', toolName: 'orders.read', arguments: { id: '42' } },
        { toolCallId: 'call_2', toolName: 'orders.write', arguments: { id: '7' } },
        { toolCallId: 'call_3', toolName: 'orders.form', arguments: { id: '9' } },
      ],
      definitions,
      resolver: resolver as never,
      clock,
      waitDeadline: 50_000,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) throw new Error('expected prepared')
    expect(prepared.calls.map((call) => call.order)).toEqual([1, 2, 3])
    expect(prepared.calls.map((call) => call.call.toolCallId)).toEqual(['call_1', 'call_2', 'call_3'])
    expect(prepared.calls[0]!.call.wait).toBeNull()
    expect(prepared.calls[1]!.call.wait?.kind).toBe('confirmation')
    expect(prepared.calls[1]!.call.wait?.summary).toContain('orders.write')
    expect(prepared.calls[1]!.call.wait?.deadline).toBe(50_000)
    expect(prepared.calls[1]!.call.actualAction).toBe('orders.write')
    expect(prepared.calls[1]!.call.actualTarget).toBe('cap.write')
    expect(prepared.calls[2]!.call.wait?.kind).toBe('input')
    expect(prepared.calls[2]!.call.wait?.form?.missing).toEqual(['note', 'reason'])
    expect(prepared.initialWait?.waitId).toBe(prepared.calls[1]!.call.wait?.waitId)
    expect(prepared.initialWait?.kind).toBe('confirmation')
    expect(prepared.calls[0]!.call.argsDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(prepared.calls[0]!.call.bindingRevision).toBe('binding:cap.read:1')
    expect(prepared.calls.map((entry) => entry.call.evidenceRule)).toEqual([
      { kind: 'operation-result' },
      { kind: 'operation-result' },
      { kind: 'operation-result' },
    ])
    expect(prepared.calls.map((entry) => entry.call.bindingRevision)).toEqual(['binding:cap.read:1', 'binding:cap.write:1', 'binding:cap.form:1'])
    expect(resolverCalls.every((call) => call.mode === 'preparation')).toBe(true)

    const cases = [
      { proposal: [{ toolCallId: 'c', toolName: 'unknown.tool', arguments: {} }], reason: 'invalid-proposal' },
      { proposal: [{ toolCallId: '', toolName: 'orders.read', arguments: { id: '1' } }], reason: 'invalid-proposal' },
      { proposal: [{ toolCallId: 'c', toolName: 'orders.read', arguments: {} }], reason: 'invalid-proposal' },
      { proposal: [{ toolCallId: 'c', toolName: 'orders.read', arguments: { id: '1', extra: true } }], reason: 'invalid-proposal' },
      {
        proposal: [
          { toolCallId: 'dup', toolName: 'orders.read', arguments: { id: '1' } },
          { toolCallId: 'dup', toolName: 'orders.read', arguments: { id: '2' } },
        ],
        reason: 'invalid-proposal',
      },
      { proposal: [{ toolCallId: 'c', toolName: 'orders.missing', arguments: {} }], reason: 'invalid-proposal' },
      { proposal: [{ toolCallId: 'c', toolName: 'orders.incompatible', arguments: {} }], reason: 'incompatible' },
      { proposal: [{ toolCallId: 'c', toolName: 'orders.throw', arguments: {} }], reason: 'invalid-proposal' },
    ] as const
    for (const testCase of cases) {
      expect(
        await prepareProposalCalls({
          ctx: ctx(),
          runId: 'run_1',
          inputRevision: 1,
          proposal: testCase.proposal as never,
          definitions,
          resolver: resolver as never,
          clock,
        })
      ).toEqual({ ok: false, reason: testCase.reason })
    }
    resolverCalls.length = 0
    const partial = await prepareProposalCalls({
      ctx: ctx(),
      runId: 'run_1',
      inputRevision: 1,
      proposal: [
        { toolCallId: 'good', toolName: 'orders.read', arguments: { id: '1' } },
        { toolCallId: 'bad', toolName: 'orders.read', arguments: {} },
      ],
      definitions,
      resolver: resolver as never,
      clock,
    })
    expect(partial).toEqual({ ok: false, reason: 'invalid-proposal' })
    expect(resolverCalls).toHaveLength(1)
    expect(
      await prepareProposalCalls({
        ctx: ctx({ isCurrent: () => false }),
        runId: 'run_1',
        inputRevision: 1,
        proposal: [{ toolCallId: 'good', toolName: 'orders.read', arguments: { id: '1' } }],
        definitions,
        resolver: resolver as never,
        clock,
      })
    ).toEqual({ ok: false, reason: 'invalid-proposal' })
    const waitForInput = buildWaitForCall(prepared.calls[2]!.call, 'input', 9_000, ['note'])
    expect(waitForInput).toMatchObject({ kind: 'input', deadline: 9_000, form: { missing: ['note'], fields: [] } })
    const waitForConfirm = buildWaitForCall(prepared.calls[1]!.call, 'confirmation', 9_000)
    expect(waitForConfirm).toMatchObject({ kind: 'confirmation', deadline: 9_000, summary: 'orders.write' })
  })

  it('11a selects the first wait by call ordinal for mixed confirmation and input batches', async () => {
    const definitions = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
      {
        toolName: 'orders.form',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'cap.form',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-form',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        inputFields: ['name'],
      },
      {
        toolName: 'orders.read',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'cap.read',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-read',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      },
    ]
    const resolver = {
      async resolve(request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string }) {
        return {
          outcome: 'resolved' as const,
          value: {
            capabilityRef: request.capabilityRef as never,
            revision: request.capabilityRevision as never,
            preparableFields: ['arguments'],
            confirmationRequired: false,
            requestMapping: {
              bindingRevision: `binding:${request.capabilityRef}:${request.capabilityRevision}`,
              normalizedInputDigest: request.inputDigest as never,
            },
            evidenceRule: { kind: 'operation-result' as const },
          },
        }
      },
    }
    const prepare = async (proposal: ReadonlyArray<{ readonly toolCallId: string; readonly toolName: string; readonly arguments: Record<string, unknown> }>) =>
      prepareProposalCalls({
        ctx: ctx(),
        runId: 'run_1',
        inputRevision: 1,
        proposal,
        definitions,
        resolver: resolver as never,
        clock: { now: () => 3_000 },
        waitDeadline: 50_000,
      })
    const mixed = await prepare([
      { toolCallId: 'call_plain', toolName: 'orders.read', arguments: { id: '1' } },
      { toolCallId: 'call_confirm', toolName: 'orders.write', arguments: { id: '2' } },
      { toolCallId: 'call_input', toolName: 'orders.form', arguments: { id: '3' } },
    ])
    expect(mixed.ok).toBe(true)
    if (!mixed.ok) throw new Error('expected mixed proposal')
    expect(mixed.calls.map((call) => call.call.wait?.kind ?? null)).toEqual([null, 'confirmation', 'input'])
    expect(mixed.calls.map((call) => call.call.evidenceRule)).toEqual([
      { kind: 'operation-result' },
      { kind: 'operation-result' },
      { kind: 'operation-result' },
    ])
    expect(mixed.calls.map((call) => call.call.bindingRevision)).toEqual(['binding:cap.read:1', 'binding:cap.write:1', 'binding:cap.form:1'])
    expect(mixed.initialWait?.waitId).toBe(mixed.calls[1]!.call.wait?.waitId)
    expect(mixed.initialWait?.kind).toBe('confirmation')

    const inputFirst = await prepare([
      { toolCallId: 'call_input_first', toolName: 'orders.form', arguments: { id: '1' } },
      { toolCallId: 'call_confirm_second', toolName: 'orders.write', arguments: { id: '2' } },
    ])
    expect(inputFirst.ok).toBe(true)
    if (!inputFirst.ok) throw new Error('expected input-first proposal')
    expect(inputFirst.initialWait?.waitId).toBe(inputFirst.calls[0]!.call.wait?.waitId)
    expect(inputFirst.initialWait?.kind).toBe('input')
    expect(inputFirst.calls.map((call) => call.call.evidenceRule)).toEqual([{ kind: 'operation-result' }, { kind: 'operation-result' }])

    const invalidSecond = await prepare([
      { toolCallId: 'call_wait_first', toolName: 'orders.write', arguments: { id: '1' } },
      { toolCallId: 'call_invalid_second', toolName: 'orders.write', arguments: {} },
    ])
    expect(invalidSecond).toEqual({ ok: false, reason: 'invalid-proposal' })
  })

  it('C3 finalization maps four stable stop reasons and recovery scans bounded pages', async () => {
    const finalizeCalls: unknown[] = []
    const cancelCalls: unknown[] = []
    const lifecycle = {
      async finalizeRun(input: unknown) {
        finalizeCalls.push(input)
        return { ok: true as const, value: { run: { id: 'run_1' }, progress: { checkpointRevision: 2, eventSequence: 2 }, receipt: {}, events: [] } }
      },
      async recordCancellation(input: unknown) {
        cancelCalls.push(input)
        return { ok: true as const, value: { progress: { checkpointRevision: 2, eventSequence: 1 }, receipt: {}, event: {} } }
      },
    }
    const finalization = createLifecycleFinalization({
      clock: { now: () => 5_000 },
      lifecycle: lifecycle as never,
    })
    const expected = {
      'model-length': ['CONTEXT_OVERFLOW', 'Model output exceeded the limit.'],
      'model-error': ['INTERNAL', 'Model execution failed.'],
      'invalid-proposal': ['INTERNAL', 'Invalid model tool proposal.'],
      aborted: ['INTERNAL', 'Model execution was aborted.'],
    } as const
    for (const reason of Object.keys(expected) as Array<keyof typeof expected>) {
      const result = await finalization.stopped({
        scope,
        commandId: `stop_${reason}`,
        runId: 'run_1' as never,
        expectedCheckpointRevision: 1,
        reason,
      })
      expect(result.ok).toBe(true)
      const input = finalizeCalls[finalizeCalls.length - 1] as {
        outcome: string
        failure: { code: string; message: string; retryable: boolean }
        now: number
        audit: { source: string; reason: string }
      }
      expect(input.outcome).toBe('failed')
      expect([input.failure.code, input.failure.message]).toEqual(expected[reason])
      expect(input.failure.retryable).toBe(false)
      expect(input.now).toBe(5_000)
      expect(input.audit).toMatchObject({ source: 'system', reason: 'failed' })
    }
    await finalization.finalize({
      scope,
      commandId: 'finalize_completed',
      runId: 'run_1' as never,
      expectedCheckpointRevision: 1,
      outcome: 'completed',
      finalAnswer: 'done',
      now: 5_001,
    } as never)
    const completed = finalizeCalls[finalizeCalls.length - 1] as { audit: { reason: string; source: string } }
    expect(completed.audit).toMatchObject({ reason: 'completed', source: 'system' })
    await finalization.cancelAndFinalize({
      scope,
      commandId: 'cancel_1',
      runId: 'run_1' as never,
      expectedCheckpointRevision: 3,
    })
    expect(cancelCalls).toHaveLength(0)
    const finalAfterCancel = finalizeCalls[finalizeCalls.length - 1] as {
      commandId: string
      expectedCheckpointRevision: number
      outcome: string
      cancelRequested: boolean
    }
    expect(finalAfterCancel).toMatchObject({
      commandId: 'cancel_1',
      expectedCheckpointRevision: 3,
      outcome: 'cancelled',
      cancelRequested: true,
    })

    const recoveryPages = [
      { runs: [{ runId: 'run_1', admissionSequence: 1, status: 'queued', checkpointRevision: 1, openWaitCount: 0 }], nextAfterRunId: 'run_1' },
      { runs: [{ runId: 'run_2', admissionSequence: 2, status: 'queued', checkpointRevision: 1, openWaitCount: 0 }], nextAfterRunId: null },
    ]
    const recovery = createLifecycleRecovery({
      clock: { now: () => 6_000 },
      limit: 1,
      lifecycle: {
        async readRecoveryPage(input: { afterRunId?: string }) {
          return { ok: true as const, value: recoveryPages[input.afterRunId === undefined ? 0 : 1] }
        },
        async readPendingVerificationPage(input: { afterDispatchId?: string }) {
          if (input.afterDispatchId !== undefined) return { ok: true as const, value: [] }
          return {
            ok: true as const,
            value: [
              {
                dispatchId: 'dispatch_1',
                runId: 'run_1',
                operationId: 'op_1',
                inputRevision: 1,
                capabilityRevision: '1',
                bindingRevision: 'b',
                maxAttempts: 1,
                attempts: 0,
              },
            ],
          }
        },
      } as never,
    })
    const scan = await recovery.scan(scope)
    expect(scan.runs.map((run) => run.runId)).toEqual(['run_1', 'run_2'])
    expect(scan.pendingVerification).toHaveLength(1)
    expect(recovery.cursor).toEqual({})
    recovery.reset()
    expect(recovery.cursor).toEqual({})
  })

  it('commitTurn replay receipt releases its owner without continuation or a second model attempt, and a later legal drive completes once', async () => {
    let commits = 0
    let continuations = 0
    let modelStarts = 0
    let releases = 0
    let claims = 0
    let finalizes = 0
    let notifies = 0
    let authorityAllowed = false
    const releaseInputs: unknown[] = []
    const state: Record<string, unknown> = {
      runId: 'run_1',
      conversationId: 'conv_1',
      scope,
      status: 'running',
      checkpointRevision: 4,
      eventSequence: 3,
      admissionSequence: 1,
      owner: undefined,
      openWaits: [],
      calls: [
        {
          toolCallId: 'call_1',
          operationId: 'op_1',
          resultRef: 'audit_1',
          conclusion: 'succeeded',
        },
      ],
      batch: {
        batchId: 'batch_1',
        assistantEntryId: 'entry_1',
        assistantText: 'confirming write',
        committed: false,
      },
    }
    const app = createLifecycleApplication({
      sha256Hex,
      businessAttemptBindings: legacyReadyPort(),
      instanceId: 'inst_live',
      definitions: [],
      clock: { now: () => 5_000 },
      authority: {
        async authorize(request) {
          return authorityAllowed ? granted(request) : { outcome: 'denied', reason: 'denied' }
        },
      },
      lifecycle: {
        async readLifecycleRunState() {
          return { ok: true as const, value: state }
        },
        async claimRun(input: { owner: { instanceId: string; epoch: number } }) {
          claims += 1
          state.owner = input.owner
          return {
            ok: true as const,
            value: { run: { runId: 'run_1', owner: input.owner, status: 'running', checkpointRevision: 4 } },
          }
        },
        async commitTurn() {
          commits += 1
          state.checkpointRevision = 5
          return {
            ok: true as const,
            value: {
              progress: { checkpointRevision: 5, eventSequence: 3 },
              receipt: {
                id: 'receipt_1',
                scope,
                commandId: 'commit_batch_1',
                target: { runId: 'run_1' },
                requestDigest: 'digest',
                committedAt: 5_000,
              },
              events: [],
              continuation: 'continue',
            },
          }
        },
        async readModelContextBody() {
          return { ok: true as const, value: { runId: 'run_1', conversationId: 'conv_1', scope, throughSequence: 0, lastSequence: 0, entries: [] } }
        },
        async finalizeRun() {
          finalizes += 1
          return {
            ok: true as const,
            value: { progress: { checkpointRevision: 5, eventSequence: 4 }, receipt: { committedAt: 5_000 }, events: [] },
          }
        },
      } as never,
      scheduler: {
        async releaseRun(input: unknown) {
          releases += 1
          releaseInputs.push(input)
          state.owner = undefined
          return { ok: true as const, value: {} }
        },
      } as never,
      interaction: {} as never,
      authorization: {
        closeRunContexts() {},
      } as never,
      notifications: {
        async notifyCommitted() {
          notifies += 1
        },
      },
      modelExecution: {
        async prepare(input: { readonly attemptId: string }) {
          return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
        },
        async startOrResume(input: FakeModelStartInput) {
          const gateFailure = await fakeModelGate(input)
          if (gateFailure !== undefined) return gateFailure
          modelStarts += 1
          return { kind: 'proposal', assistant: { entryId: 'entry_2', text: 'done', calls: [] }, attemptId: input.attemptId }
        },
        async deliverContinuation() {
          continuations += 1
        },
      } as never,
      operationExecutor: {} as never,
      resolver: unexpectedResolver,
    })
    await app.drive(scope, 'run_1' as never)
    expect(claims).toBe(1)
    expect(commits).toBe(1)
    expect(continuations).toBe(0)
    expect(modelStarts).toBe(0)
    expect(releases).toBe(1)
    expect(releaseInputs).toHaveLength(1)
    expect(releaseInputs[0]).toMatchObject({
      runId: 'run_1',
      expectedCheckpointRevision: 5,
      owner: { instanceId: 'inst_live' },
    })
    expect(finalizes).toBe(0)
    expect(notifies).toBe(0)
    await app.releaseOwners?.()
    expect(releases).toBe(1)
    state.batch = { batchId: 'batch_1', assistantEntryId: 'entry_1', assistantText: 'confirming write', committed: true }
    authorityAllowed = true
    await app.drive(scope, 'run_1' as never)
    expect(claims).toBe(2)
    expect(commits).toBe(1)
    expect(modelStarts).toBe(1)
    expect(finalizes).toBe(1)
    expect(notifies).toBe(1)
    expect(continuations).toBe(0)
    expect(releases).toBe(1)
    await app.releaseOwners?.()
    expect(releases).toBe(1)
    app.close()
  })

  it('events=[] replay closeout releases the current persistent checkpoint for its own owner and keeps local ownership when release fails', async () => {
    type CloseoutState = {
      status: string
      checkpointRevision: number
      owner?: { instanceId: string; epoch: number }
      batch: { batchId: string; assistantEntryId: string; assistantText: string; committed: boolean }
    }
    const makeHarness = (options: {
      readonly currentRevision: number
      readonly historicalRevision: number
      readonly failReleases?: number
      readonly replaceOwnerOnReplay?: boolean
      readonly advanceRevisionOnReplay?: number
    }) => {
      let claims = 0
      let commits = 0
      let continuations = 0
      let modelStarts = 0
      let releaseAttempts = 0
      let releaseSuccesses = 0
      let toolCalls = 0
      let finalizes = 0
      let notifies = 0
      let releaseFailuresRemaining = options.failReleases ?? 0
      let authorityAllowed = false
      const releaseInputs: Array<{ readonly expectedCheckpointRevision: number; readonly owner: { readonly instanceId: string; readonly epoch: number } }> = []
      const state: CloseoutState = {
        status: 'running',
        checkpointRevision: options.currentRevision,
        owner: undefined,
        batch: { batchId: 'batch_1', assistantEntryId: 'entry_1', assistantText: 'confirming write', committed: false },
      }
      const app = createLifecycleApplication({
        sha256Hex,
        businessAttemptBindings: legacyReadyPort(),
        instanceId: 'inst_closeout',
        definitions: [],
        clock: { now: () => 5_000 },
        authority: {
          async authorize(request) {
            return authorityAllowed ? granted(request) : { outcome: 'denied', reason: 'denied' }
          },
        },
        lifecycle: {
          async readLifecycleRunState() {
            return {
              ok: true as const,
              value: {
                runId: 'run_1',
                conversationId: 'conv_1',
                scope,
                status: state.status,
                checkpointRevision: state.checkpointRevision,
                eventSequence: 5,
                admissionSequence: 1,
                ...(state.owner === undefined ? {} : { owner: state.owner }),
                openWaits: [],
                calls: [{ toolCallId: 'call_1', operationId: 'op_1', resultRef: 'audit_1', conclusion: 'succeeded' }],
                batch: { ...state.batch },
              },
            }
          },
          async claimRun(input: { owner: { instanceId: string; epoch: number } }) {
            claims += 1
            state.owner = input.owner
            return {
              ok: true as const,
              value: { run: { runId: 'run_1', owner: input.owner, status: 'running', checkpointRevision: state.checkpointRevision } },
            }
          },
          async commitTurn() {
            commits += 1
            state.batch.committed = true
            if (options.replaceOwnerOnReplay === true) state.owner = { instanceId: 'inst_other', epoch: 9 }
            if (options.advanceRevisionOnReplay !== undefined) state.checkpointRevision = options.advanceRevisionOnReplay
            return {
              ok: true as const,
              value: {
                progress: { checkpointRevision: options.historicalRevision, eventSequence: 4 },
                receipt: {
                  id: 'receipt_1',
                  scope,
                  commandId: 'commit_batch_1',
                  target: { runId: 'run_1' },
                  requestDigest: 'digest',
                  committedAt: 5_000,
                },
                events: [],
                continuation: 'continue',
              },
            }
          },
          async readModelContextBody() {
            return { ok: true as const, value: { runId: 'run_1', conversationId: 'conv_1', scope, throughSequence: 0, lastSequence: 0, entries: [] } }
          },
          async finalizeRun() {
            finalizes += 1
            state.status = 'completed'
            return {
              ok: true as const,
              value: {
                progress: { checkpointRevision: state.checkpointRevision + 1, eventSequence: 6 },
                receipt: { committedAt: 5_000 },
                events: [],
              },
            }
          },
        } as never,
        scheduler: {
          async releaseRun(input: { expectedCheckpointRevision: number; owner: { instanceId: string; epoch: number } }) {
            releaseAttempts += 1
            releaseInputs.push(input)
            if (input.expectedCheckpointRevision !== state.checkpointRevision) {
              return { ok: false as const, failure: { kind: 'invalid-precondition', message: 'checkpoint revision mismatch' } }
            }
            if (state.owner === undefined || state.owner.instanceId !== input.owner.instanceId || state.owner.epoch !== input.owner.epoch) {
              return { ok: false as const, failure: { kind: 'invalid-precondition', message: 'owner mismatch' } }
            }
            if (releaseFailuresRemaining > 0) {
              releaseFailuresRemaining -= 1
              return { ok: false as const, failure: { kind: 'storage-failure', message: 'release storage failure' } }
            }
            releaseSuccesses += 1
            state.owner = undefined
            return { ok: true as const, value: {} }
          },
        } as never,
        interaction: {} as never,
        authorization: {
          closeRunContexts() {},
        } as never,
        notifications: {
          async notifyCommitted() {
            notifies += 1
          },
        },
        modelExecution: {
          async prepare(input: { readonly attemptId: string }) {
            return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
          },
          async startOrResume(input: FakeModelStartInput) {
            const gateFailure = await fakeModelGate(input)
            if (gateFailure !== undefined) return gateFailure
            modelStarts += 1
            return { kind: 'proposal', assistant: { entryId: 'entry_2', text: 'done', calls: [] }, attemptId: input.attemptId }
          },
          async deliverContinuation() {
            continuations += 1
          },
        } as never,
        operationExecutor: {
          async execute() {
            toolCalls += 1
            return { kind: 'succeeded' as const, text: 'unexpected', isError: false, truncated: false }
          },
        } as never,
        resolver: unexpectedResolver,
      })
      return {
        app,
        state,
        releaseInputs,
        counts: () => ({ claims, commits, continuations, modelStarts, releaseAttempts, releaseSuccesses, toolCalls, finalizes, notifies }),
        setAuthorityAllowed: (allowed: boolean) => {
          authorityAllowed = allowed
        },
      }
    }

    const historical = makeHarness({ currentRevision: 6, historicalRevision: 5 })
    await historical.app.drive(scope, 'run_1' as never)
    expect(historical.counts()).toEqual({
      claims: 1,
      commits: 1,
      continuations: 0,
      modelStarts: 0,
      releaseAttempts: 1,
      releaseSuccesses: 1,
      toolCalls: 0,
      finalizes: 0,
      notifies: 0,
    })
    expect(historical.releaseInputs).toHaveLength(1)
    expect(historical.releaseInputs[0]).toMatchObject({ expectedCheckpointRevision: 6, owner: { instanceId: 'inst_closeout', epoch: 1 } })
    expect(historical.state.owner).toBeUndefined()
    await historical.app.releaseOwners?.()
    expect(historical.counts().releaseAttempts).toBe(1)
    historical.setAuthorityAllowed(true)
    await historical.app.drive(scope, 'run_1' as never)
    expect(historical.counts()).toEqual({
      claims: 2,
      commits: 1,
      continuations: 0,
      modelStarts: 1,
      releaseAttempts: 1,
      releaseSuccesses: 1,
      toolCalls: 0,
      finalizes: 1,
      notifies: 1,
    })
    historical.app.close()

    const failing = makeHarness({ currentRevision: 6, historicalRevision: 5, failReleases: 1 })
    await failing.app.drive(scope, 'run_1' as never)
    expect(failing.counts()).toEqual({
      claims: 1,
      commits: 1,
      continuations: 0,
      modelStarts: 0,
      releaseAttempts: 1,
      releaseSuccesses: 0,
      toolCalls: 0,
      finalizes: 0,
      notifies: 0,
    })
    expect(failing.state.owner).toEqual({ instanceId: 'inst_closeout', epoch: 1 })
    await failing.app.releaseOwners?.()
    expect(failing.counts().releaseAttempts).toBe(2)
    expect(failing.counts().releaseSuccesses).toBe(1)
    expect(failing.state.owner).toBeUndefined()
    failing.setAuthorityAllowed(true)
    await failing.app.drive(scope, 'run_1' as never)
    expect(failing.counts()).toEqual({
      claims: 2,
      commits: 1,
      continuations: 0,
      modelStarts: 1,
      releaseAttempts: 2,
      releaseSuccesses: 1,
      toolCalls: 0,
      finalizes: 1,
      notifies: 1,
    })
    failing.app.close()

    const advancing = makeHarness({ currentRevision: 6, historicalRevision: 5, advanceRevisionOnReplay: 7 })
    await advancing.app.drive(scope, 'run_1' as never)
    expect(advancing.counts()).toEqual({
      claims: 1,
      commits: 1,
      continuations: 0,
      modelStarts: 0,
      releaseAttempts: 1,
      releaseSuccesses: 1,
      toolCalls: 0,
      finalizes: 0,
      notifies: 0,
    })
    expect(advancing.releaseInputs).toHaveLength(1)
    expect(advancing.releaseInputs[0]).toMatchObject({ expectedCheckpointRevision: 7, owner: { instanceId: 'inst_closeout', epoch: 1 } })
    expect(advancing.state.owner).toBeUndefined()
    advancing.app.close()

    const foreign = makeHarness({ currentRevision: 6, historicalRevision: 5, replaceOwnerOnReplay: true })
    await foreign.app.drive(scope, 'run_1' as never)
    expect(foreign.counts()).toEqual({
      claims: 1,
      commits: 1,
      continuations: 0,
      modelStarts: 0,
      releaseAttempts: 0,
      releaseSuccesses: 0,
      toolCalls: 0,
      finalizes: 0,
      notifies: 0,
    })
    expect(foreign.state.owner).toEqual({ instanceId: 'inst_other', epoch: 9 })
    await foreign.app.releaseOwners?.()
    expect(foreign.counts().releaseAttempts).toBe(0)
    foreign.app.close()
  })

  it('readCommitTurnReceipt requires full current read authority, masks denied or expired callers, and reads original receipt after cancellation', async () => {
    let now = 5_000
    let current = true
    const authCalls: Array<Parameters<AuthorityPort['authorize']>[0]> = []
    let authorizeImpl: (request: Parameters<AuthorityPort['authorize']>[0]) => Promise<AuthorityDecision> = async (request) => granted(request)
    let locationResult: { ok: true; value: { runId: string; batchId: string } } | { ok: false; failure: { kind: string; message: string } } = {
      ok: true,
      value: { runId: 'run_1', batchId: 'batch_1' },
    }
    let readCalls = 0
    let readMode: 'ok' | 'conflict' | 'storage' = 'ok'
    let holdRead = false
    let releaseReadGate: (() => void) | undefined
    let readStarted: boolean
    const receipt = {
      id: 'receipt_1',
      scope,
      commandId: 'cmd_commit_1',
      target: { runId: 'run_1' },
      requestDigest: 'b'.repeat(64),
      committedAt: 4_500,
    }
    const progress = { checkpointRevision: 5, eventSequence: 3 }
    let releases = 0
    let modelCalls = 0
    let continuations = 0
    const app = createLifecycleApplication({
      sha256Hex,
      businessAttemptBindings: legacyReadyPort(),
      instanceId: 'inst_live',
      definitions: [],
      clock: { now: () => now },
      authority: {
        async authorize(request) {
          authCalls.push(request)
          return authorizeImpl(request)
        },
      },
      lifecycle: {
        async readTurnCommitReceiptLocation() {
          return locationResult
        },
        async readTurnCommitReceipt() {
          readCalls += 1
          readStarted = true
          if (holdRead)
            await new Promise<void>((resolve) => {
              releaseReadGate = resolve
            })
          if (readMode === 'conflict') return { ok: false, failure: { kind: 'conflict', message: 'command id reused with different request' } }
          if (readMode === 'storage') return { ok: false, failure: { kind: 'storage-failure', message: 'turn commit receipt historical progress missing' } }
          return { ok: true, value: { progress, receipt, events: [], continuation: 'continue' } }
        },
      } as never,
      scheduler: {
        async release() {
          releases += 1
        },
      } as never,
      interaction: {} as never,
      authorization: {} as never,
      modelExecution: {
        async prepare(input: { readonly attemptId: string }) {
          return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
        },
        async startOrResume(input: FakeModelStartInput) {
          const gateFailure = await fakeModelGate(input)
          if (gateFailure !== undefined) return gateFailure
          modelCalls += 1
          return { kind: 'stopped', reason: 'model-error' }
        },
        async deliverContinuation() {
          continuations += 1
        },
      } as never,
      operationExecutor: {} as never,
      resolver: unexpectedResolver,
    })
    const originalInput = {
      scope,
      commandId: 'cmd_commit_1',
      runId: 'run_1',
      owner: { instanceId: 'inst_1', epoch: 1 },
      expectedProgress: { checkpointRevision: 4, eventSequence: 3 },
      expectedCheckpointRevision: 4,
      batchId: 'batch_1',
      assistant: { messageId: 'entry_1', contentDigest: 'a'.repeat(64), toolCallIds: ['call_1'], createdAt: 1_000 },
      results: [{ toolCallId: 'call_1', operationId: 'op_1', resultRef: 'audit_1', conclusion: 'succeeded', committedAt: 1_000 }],
      completion: 'tool-turn',
      nextProgress: { checkpointRevision: 5, eventSequence: 3 },
      now: 5_000,
    } as never
    const trusted = (): TrustedResourceRequest =>
      ctx({
        isCurrent: () => current,
      })
    const expectedFields = [
      'receipt.id',
      'receipt.scope',
      'receipt.commandId',
      'receipt.target',
      'receipt.requestDigest',
      'receipt.committedAt',
      'progress.checkpointRevision',
      'progress.eventSequence',
      'continuation',
    ]
    authorizeImpl = async (request) => granted(request, { fieldScope: (request.fieldScope ?? []).filter((field) => field !== 'continuation') })
    const missingField = await app.readCommitTurnReceipt(trusted(), originalInput)
    expect(missingField).toEqual({ kind: 'not-found' })
    expect(readCalls).toBe(0)
    expect(authCalls.at(-1)).toMatchObject({
      purpose: 'read',
      action: 'turn.commit.receipt',
      target: '/runs/run_1/batches/batch_1/receipts/cmd_commit_1',
    })
    expect(authCalls.at(-1)!.fieldScope).toEqual(expect.arrayContaining(expectedFields))
    authorizeImpl = async () => ({ outcome: 'denied', reason: 'revoked' })
    const denied = await app.readCommitTurnReceipt(trusted(), originalInput)
    expect(denied).toEqual({ kind: 'not-found' })
    const deniedChanged = await app.readCommitTurnReceipt(trusted(), { ...(originalInput as Record<string, unknown>), batchId: 'batch_other' } as never)
    expect(deniedChanged).toEqual({ kind: 'not-found' })
    expect(authCalls.at(-1)!.target).toBe('/runs/run_1/batches/batch_1/receipts/cmd_commit_1')
    expect(readCalls).toBe(0)
    let releaseAuth!: () => void
    authorizeImpl = async (request) => {
      await new Promise<void>((resolve) => {
        releaseAuth = resolve
      })
      return granted(request, { validUntil: request.now + 1_000 })
    }
    const expiryPending = app.readCommitTurnReceipt(trusted(), originalInput)
    await new Promise((resolve) => setImmediate(resolve))
    now = 6_000
    releaseAuth()
    expect(await expiryPending).toEqual({ kind: 'not-found' })
    expect(readCalls).toBe(0)
    now = 5_000
    authorizeImpl = async (request) => granted(request)
    readCalls = 0
    readStarted = false
    holdRead = true
    releaseReadGate = undefined
    const readPending = app.readCommitTurnReceipt(trusted(), originalInput)
    while (!readStarted) await new Promise((resolve) => setImmediate(resolve))
    current = false
    releaseReadGate!()
    expect(await readPending).toEqual({ kind: 'not-found' })
    current = true
    readStarted = false
    releaseReadGate = undefined
    const readExpiryPending = app.readCommitTurnReceipt(trusted(), originalInput)
    while (!readStarted) await new Promise((resolve) => setImmediate(resolve))
    now = 20_000
    releaseReadGate!()
    expect(await readExpiryPending).toEqual({ kind: 'not-found' })
    now = 5_000
    holdRead = false
    readMode = 'ok'
    const positive = await app.readCommitTurnReceipt(trusted(), originalInput)
    expect(positive).toEqual({ kind: 'ok', value: { progress, receipt, events: [], continuation: 'continue' } })
    readMode = 'conflict'
    const changed = await app.readCommitTurnReceipt(trusted(), {
      ...(originalInput as Record<string, unknown>),
      batchId: 'batch_other',
    } as never)
    expect(changed).toEqual({ kind: 'conflict', code: 'turn_commit_receipt_conflict' })
    expect(authCalls.at(-1)!.target).toBe('/runs/run_1/batches/batch_1/receipts/cmd_commit_1')
    readMode = 'storage'
    const missingProgress = await app.readCommitTurnReceipt(trusted(), originalInput)
    expect(missingProgress).toEqual({ kind: 'internal' })
    locationResult = { ok: false, failure: { kind: 'not-found', message: 'turn commit receipt not found' } }
    const callsBeforeMissing = authCalls.length
    expect(await app.readCommitTurnReceipt(trusted(), originalInput)).toEqual({ kind: 'not-found' })
    expect(authCalls.length).toBe(callsBeforeMissing)
    expect(releases).toBe(0)
    expect(modelCalls).toBe(0)
    expect(continuations).toBe(0)
    app.close()
  })

  it('pure receipt read does not claim or retain owner, and a later first legal drive still continues and completes once', async () => {
    let claims = 0
    let releases = 0
    let finalizes = 0
    let notifies = 0
    let modelCalls = 0
    let continuations = 0
    let toolCalls = 0
    const state: {
      runId: string
      conversationId: string
      scope: TrustedScope
      status: string
      checkpointRevision: number
      eventSequence: number
      admissionSequence: number
      owner: { instanceId: string; epoch: number } | undefined
      openWaits: unknown[]
      calls: unknown[]
      batch: { batchId: string; assistantEntryId: string; assistantText: string; committed: boolean }
    } = {
      runId: 'run_1',
      conversationId: 'conv_1',
      scope,
      status: 'running',
      checkpointRevision: 4,
      eventSequence: 3,
      admissionSequence: 1,
      owner: undefined,
      openWaits: [],
      calls: [],
      batch: { batchId: 'batch_1', assistantEntryId: 'entry_1', assistantText: 'x', committed: true },
    }
    const receipt = {
      id: 'receipt_1',
      scope,
      commandId: 'cmd_commit_1',
      target: { runId: 'run_1' },
      requestDigest: 'b'.repeat(64),
      committedAt: 4_500,
    }
    const progress = { checkpointRevision: 5, eventSequence: 3 }
    const app = createLifecycleApplication({
      sha256Hex,
      businessAttemptBindings: legacyReadyPort(),
      instanceId: 'inst_live',
      definitions: [],
      clock: { now: () => 5_000 },
      authority: {
        async authorize(request) {
          return granted(request)
        },
      },
      lifecycle: {
        async readTurnCommitReceiptLocation() {
          return { ok: true as const, value: { runId: 'run_1', batchId: 'batch_1' } }
        },
        async readTurnCommitReceipt() {
          return { ok: true as const, value: { progress, receipt, events: [], continuation: 'continue' } }
        },
        async readLifecycleRunState() {
          return { ok: true as const, value: state }
        },
        async claimRun(input: { owner: { instanceId: string; epoch: number } }) {
          claims += 1
          state.owner = input.owner
          return {
            ok: true as const,
            value: { run: { runId: 'run_1', owner: input.owner, status: 'running', checkpointRevision: 4 } },
          }
        },
        async readModelContextBody() {
          return { ok: true as const, value: { runId: 'run_1', conversationId: 'conv_1', scope, throughSequence: 0, lastSequence: 0, entries: [] } }
        },
        async finalizeRun() {
          finalizes += 1
          return {
            ok: true as const,
            value: { progress: { checkpointRevision: 5, eventSequence: 4 }, receipt: { committedAt: 5_000 }, events: [] },
          }
        },
      } as never,
      scheduler: {
        async release() {
          releases += 1
        },
      } as never,
      interaction: {} as never,
      authorization: {
        closeRunContexts() {},
      } as never,
      notifications: {
        async notifyCommitted() {
          notifies += 1
        },
      },
      modelExecution: {
        async prepare(input: { readonly attemptId: string }) {
          return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
        },
        async startOrResume(input: FakeModelStartInput) {
          const gateFailure = await fakeModelGate(input)
          if (gateFailure !== undefined) return gateFailure
          modelCalls += 1
          return { kind: 'proposal' as const, assistant: { entryId: 'entry_1', text: 'done', calls: [] }, attemptId: input.attemptId }
        },
        async deliverContinuation() {
          continuations += 1
        },
      } as never,
      operationExecutor: {
        async execute() {
          toolCalls += 1
          return { kind: 'succeeded' as const, text: 'result', isError: false, truncated: false }
        },
      } as never,
      resolver: unexpectedResolver,
    })
    const input = {
      scope,
      commandId: 'cmd_commit_1',
      runId: 'run_1',
      owner: { instanceId: 'inst_1', epoch: 1 },
      expectedProgress: { checkpointRevision: 4, eventSequence: 3 },
      expectedCheckpointRevision: 4,
      batchId: 'batch_1',
      assistant: { messageId: 'entry_1', contentDigest: 'a'.repeat(64), toolCallIds: ['call_1'], createdAt: 1_000 },
      results: [{ toolCallId: 'call_1', operationId: 'op_1', resultRef: 'audit_1', conclusion: 'succeeded', committedAt: 1_000 }],
      completion: 'tool-turn',
      nextProgress: { checkpointRevision: 5, eventSequence: 3 },
      now: 5_000,
    } as never
    const read = await app.readCommitTurnReceipt(ctx(), input)
    expect(read).toEqual({ kind: 'ok', value: { progress, receipt, events: [], continuation: 'continue' } })
    expect(claims).toBe(0)
    expect(releases).toBe(0)
    expect(finalizes).toBe(0)
    expect(notifies).toBe(0)
    expect(modelCalls).toBe(0)
    expect(continuations).toBe(0)
    expect(toolCalls).toBe(0)
    await app.releaseOwners?.()
    expect(releases).toBe(0)
    await app.drive(scope, 'run_1' as never)
    expect(claims).toBe(1)
    expect(finalizes).toBe(1)
    expect(notifies).toBe(1)
    expect(modelCalls).toBe(1)
    expect(continuations).toBe(0)
    expect(toolCalls).toBe(0)
    await app.releaseOwners?.()
    expect(releases).toBe(0)
    app.close()
  })

  it('4a verification recovery enforces current read proof, plan, deadline and single claim winner with zero loser read', async () => {
    let now = 1_000
    const baseItem = {
      dispatchId: 'dispatch_1',
      runId: 'run_1',
      operationId: 'op_1',
      inputRevision: 1,
      capabilityRevision: '1',
      bindingRevision: 'b',
      verificationRevision: 'verify-1',
      boundReadTarget: 'orders/7',
      readCapabilityRef: 'cap.read',
      maxAttempts: 2,
      attempts: 0,
      verificationDeadline: 10_000,
      conclusion: 'unknown',
    }
    const cancelledState = {
      runId: 'run_1',
      conversationId: 'conv_1',
      scope,
      status: 'cancelled',
      checkpointRevision: 4,
      eventSequence: 3,
      admissionSequence: 1,
      owner: undefined,
      openWaits: [],
      calls: [{ toolCallId: 'call_1', operationId: 'op_1', resultRef: 'audit_1', conclusion: 'unknown', verifiedLate: false }],
    }
    const counters = () => ({
      authCalls: [] as Array<Parameters<AuthorityPort['authorize']>[0]>,
      claimInputs: [] as Array<{ readonly deadline: number; readonly permissionValidUntil: number; readonly now: number }>,
      discards: [] as Array<{ readonly scope: TrustedScope; readonly runId: string; readonly dispatchId: string }>,
      claimCalls: 0,
      attempts: 0,
      reads: 0,
      recordCalls: 0,
      modelCalls: 0,
      toolCalls: 0,
    })
    const makeHarness = (
      options: {
        item?: Record<string, unknown>
        shared?: ReturnType<typeof counters>
        authorize?: (request: Parameters<AuthorityPort['authorize']>[0]) => Promise<AuthorityDecision> | AuthorityDecision
        delayClaim?: { readonly started: () => void; readonly wait: Promise<void> }
        bindingPort?: import('../../src/index.js').BusinessAttemptBindingPort
      } = {}
    ) => {
      const state = options.shared ?? counters()
      const item = options.item ?? baseItem
      const app = createLifecycleApplication({
        sha256Hex,
        businessAttemptBindings: options.bindingPort ?? {
          async acquire() {
            return { kind: 'ready' as const, handle: 'legacy-ready' as never, release() {} }
          },
          release() {},
          discardVerification(scopeArg: TrustedScope, runIdArg: string, dispatchIdArg: string) {
            state.discards.push({ scope: scopeArg, runId: runIdArg, dispatchId: dispatchIdArg })
          },
        },
        instanceId: 'inst_4a',
        definitions: [],
        clock: { now: () => now },
        authority: {
          async authorize(request) {
            state.authCalls.push(request)
            return options.authorize === undefined ? granted(request) : await options.authorize(request)
          },
        },
        lifecycle: {
          async readRecoveryPage() {
            return { ok: true as const, value: { runs: [], nextAfterRunId: null } }
          },
          async readPendingVerificationPage(input: { afterDispatchId?: string }) {
            if (input.afterDispatchId !== undefined) return { ok: true as const, value: [] }
            return { ok: true as const, value: [item] }
          },
          async readLifecycleRunState() {
            return { ok: true as const, value: cancelledState }
          },
          async readVerificationCleanupFact(input: { readonly scope: TrustedScope; readonly runId: string; readonly dispatchId: string }) {
            if (input.runId !== item.runId || input.dispatchId !== item.dispatchId) return { ok: true as const, value: null }
            return {
              ok: true as const,
              value: {
                dispatchId: item.dispatchId,
                runId: item.runId,
                operationId: item.operationId,
                verificationRevision: item.verificationRevision,
                readCapabilityRef: item.readCapabilityRef,
                boundReadTarget: item.boundReadTarget,
                maxAttempts: item.maxAttempts,
                attempts: item.attempts,
                verificationDeadline: item.verificationDeadline,
                callConclusion: 'unknown',
                operationOutcomeKind: 'unknown',
              },
            }
          },
          async claimVerificationAttempt(input: {
            scope: TrustedScope
            operationId: string
            dispatchId: string
            verificationRevision: string
            boundReadTarget: string
            expectedAttempts: number
            maxAttempts: number
            permissionRef: string
            deadline: number
            permissionValidUntil: number
            now: number
          }) {
            state.claimCalls += 1
            state.claimInputs.push({ deadline: input.deadline, permissionValidUntil: input.permissionValidUntil, now: input.now })
            if (options.delayClaim !== undefined) {
              options.delayClaim.started()
              await options.delayClaim.wait
            }
            if (
              input.boundReadTarget !== baseItem.boundReadTarget ||
              input.verificationRevision !== baseItem.verificationRevision ||
              input.dispatchId !== baseItem.dispatchId ||
              input.operationId !== baseItem.operationId
            ) {
              return { ok: false as const, failure: { kind: 'invalid-precondition', message: 'verification plan mismatch' } }
            }
            if (state.attempts >= input.maxAttempts) {
              return { ok: false as const, failure: { kind: 'invalid-precondition', message: 'verification budget exhausted' } }
            }
            if (state.attempts !== input.expectedAttempts) {
              return { ok: false as const, failure: { kind: 'invalid-precondition', message: 'attempt count mismatch' } }
            }
            state.attempts += 1
            return {
              ok: true as const,
              value: {
                attempt: {
                  attemptId: `attempt_${state.attempts}`,
                  scope: input.scope,
                  operationId: input.operationId,
                  dispatchId: input.dispatchId,
                  verificationRevision: input.verificationRevision,
                  attemptNumber: state.attempts,
                  boundReadTarget: input.boundReadTarget,
                  permissionRef: input.permissionRef,
                  deadline: input.deadline,
                  permissionValidUntil: input.permissionValidUntil,
                  claimedAt: input.now,
                },
                receipt: {},
              },
            }
          },
          async recordVerificationEvidence() {
            state.recordCalls += 1
            return { ok: true as const, value: {} }
          },
        } as never,
        boundRead: {
          async readBound(request: {
            readonly payloadDigest: string
            readonly originalOperationId: string
            readonly permission: { readonly attemptId: string; readonly dispatchId?: string; readonly target: string }
          }) {
            state.reads += 1
            return {
              requestDigest: request.payloadDigest,
              attemptId: request.permission.attemptId,
              receivedAt: now,
              responseDigest: 'f'.repeat(64),
              evidenceRef: 'ev-4a',
              attribution: {
                operationId: request.originalOperationId,
                dispatchId: request.permission.dispatchId ?? 'dispatch_1',
                target: request.permission.target,
                requestDigest: request.payloadDigest,
                serialNumber: 'sn-2',
                priorSerialNumber: 'sn-1',
              },
            }
          },
        },
        scheduler: {} as never,
        interaction: {} as never,
        authorization: { closeRunContexts() {} } as never,
        modelExecution: {
          async prepare(input: { readonly attemptId: string }) {
            return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
          },
          async startOrResume(input: FakeModelStartInput) {
            const gateFailure = await fakeModelGate(input)
            if (gateFailure !== undefined) return gateFailure
            state.modelCalls += 1
            return { kind: 'stopped' as const, reason: 'model-error' as const }
          },
          async deliverContinuation() {},
        } as never,
        operationExecutor: {
          async execute() {
            state.toolCalls += 1
            return { kind: 'succeeded' as const, text: 'unexpected', isError: false, truncated: false }
          },
        } as never,
        resolver: unexpectedResolver,
      })
      return { app, state }
    }
    const positive = makeHarness()
    await positive.app.driveFromRecovery(scope)
    expect(positive.state.reads).toBe(1)
    expect(positive.state.claimCalls).toBe(1)
    expect(positive.state.attempts).toBe(1)
    expect(positive.state.claimInputs).toEqual([{ deadline: 10_000, permissionValidUntil: 11_000, now: 1_000 }])
    expect(positive.state.recordCalls).toBe(1)
    expect(positive.state.discards).toEqual([{ scope, runId: 'run_1', dispatchId: 'dispatch_1' }])
    expect(positive.state.modelCalls).toBe(0)
    expect(positive.state.toolCalls).toBe(0)
    expect(positive.state.authCalls.map((call) => [call.action, call.target])).toEqual([
      ['operation.verify', '/runs/run_1/operations/op_1/dispatches/dispatch_1/verify'],
      ['capability.invoke', '/capabilities/cap.read/targets/orders%2F7'],
    ])
    positive.app.close()
    const denied = makeHarness({
      authorize: (request) => (request.action === 'capability.invoke' ? { outcome: 'denied', reason: 'revoked' } : granted(request)),
    })
    await denied.app.driveFromRecovery(scope)
    expect(denied.state.reads).toBe(0)
    expect(denied.state.claimCalls).toBe(0)
    expect(denied.state.attempts).toBe(0)
    expect(denied.state.modelCalls).toBe(0)
    expect(denied.state.toolCalls).toBe(0)
    expect(denied.state.discards).toHaveLength(0)
    denied.app.close()
    for (const mutation of [{ boundReadTarget: 'orders/other' }, { verificationRevision: 'verify-other' }]) {
      const changed = makeHarness({ item: { ...baseItem, ...mutation } })
      await changed.app.driveFromRecovery(scope)
      expect(changed.state.claimCalls).toBe(1)
      expect(changed.state.reads).toBe(0)
      expect(changed.state.attempts).toBe(0)
      expect(changed.state.modelCalls).toBe(0)
      expect(changed.state.toolCalls).toBe(0)
      expect(changed.state.discards).toHaveLength(0)
      changed.app.close()
    }
    const noPlan = makeHarness({
      item: {
        dispatchId: 'dispatch_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputRevision: 1,
        capabilityRevision: '1',
        bindingRevision: 'b',
        maxAttempts: 2,
        attempts: 0,
      },
    })
    await noPlan.app.driveFromRecovery(scope)
    expect(noPlan.state.authCalls).toHaveLength(0)
    expect(noPlan.state.claimCalls).toBe(0)
    expect(noPlan.state.reads).toBe(0)
    expect(noPlan.state.attempts).toBe(0)
    expect(noPlan.state.discards).toHaveLength(0)
    noPlan.app.close()
    now = 1_000
    const expired = makeHarness({ item: { ...baseItem, verificationDeadline: 1_000 } })
    await expired.app.driveFromRecovery(scope)
    expect(expired.state.authCalls).toHaveLength(0)
    expect(expired.state.claimCalls).toBe(0)
    expect(expired.state.reads).toBe(0)
    expect(expired.state.attempts).toBe(0)
    expect(expired.state.discards).toEqual([{ scope, runId: 'run_1', dispatchId: 'dispatch_1' }])
    expired.app.close()
    const exhausted = makeHarness({ item: { ...baseItem, attempts: 2 } })
    await exhausted.app.driveFromRecovery(scope)
    expect(exhausted.state.authCalls).toHaveLength(0)
    expect(exhausted.state.claimCalls).toBe(0)
    expect(exhausted.state.reads).toBe(0)
    expect(exhausted.state.attempts).toBe(0)
    expect(exhausted.state.discards).toEqual([{ scope, runId: 'run_1', dispatchId: 'dispatch_1' }])
    exhausted.app.close()
    for (const expiringAction of ['operation.verify', 'capability.invoke'] as const) {
      now = 1_000
      let releaseAuth!: () => void
      let started = false
      const expiring = makeHarness({
        authorize: async (request) => {
          if (request.action === expiringAction) {
            started = true
            await new Promise<void>((resolve) => {
              releaseAuth = resolve
            })
            return granted(request, { validUntil: request.now + 500 })
          }
          return granted(request)
        },
      })
      const pending = expiring.app.driveFromRecovery(scope)
      while (!started) await new Promise((resolve) => setImmediate(resolve))
      now = 2_000
      releaseAuth()
      await pending
      expect(expiring.state.claimCalls, expiringAction).toBe(0)
      expect(expiring.state.reads, expiringAction).toBe(0)
      expect(expiring.state.attempts, expiringAction).toBe(0)
      expect(expiring.state.discards, expiringAction).toHaveLength(0)
      expiring.app.close()
    }
    {
      now = 1_000
      let releaseRead!: () => void
      let started = false
      const verifyExpiredBeforeClaim = makeHarness({
        authorize: async (request) => {
          if (request.action === 'operation.verify') return granted(request, { validUntil: request.now + 500 })
          started = true
          await new Promise<void>((resolve) => {
            releaseRead = resolve
          })
          return granted(request)
        },
      })
      const pending = verifyExpiredBeforeClaim.app.driveFromRecovery(scope)
      while (!started) await new Promise((resolve) => setImmediate(resolve))
      now = 2_000
      releaseRead()
      await pending
      expect(verifyExpiredBeforeClaim.state.claimCalls).toBe(0)
      expect(verifyExpiredBeforeClaim.state.reads).toBe(0)
      expect(verifyExpiredBeforeClaim.state.attempts).toBe(0)
      expect(verifyExpiredBeforeClaim.state.discards).toHaveLength(0)
      verifyExpiredBeforeClaim.app.close()
    }
    {
      now = 1_000
      let claimStarted!: () => void
      let releaseClaim!: () => void
      const started = new Promise<void>((resolve) => {
        claimStarted = resolve
      })
      const wait = new Promise<void>((resolve) => {
        releaseClaim = resolve
      })
      const verifyExpiredDuringClaim = makeHarness({
        authorize: (request) => (request.action === 'operation.verify' ? granted(request, { validUntil: request.now + 500 }) : granted(request)),
        delayClaim: { started: () => claimStarted(), wait },
      })
      const pending = verifyExpiredDuringClaim.app.driveFromRecovery(scope)
      await started
      now = 2_000
      releaseClaim()
      await pending
      expect(verifyExpiredDuringClaim.state.claimCalls).toBe(1)
      expect(verifyExpiredDuringClaim.state.attempts).toBe(1)
      expect(verifyExpiredDuringClaim.state.reads).toBe(0)
      expect(verifyExpiredDuringClaim.state.recordCalls).toBe(0)
      expect(verifyExpiredDuringClaim.state.modelCalls).toBe(0)
      expect(verifyExpiredDuringClaim.state.toolCalls).toBe(0)
      expect(verifyExpiredDuringClaim.state.discards).toHaveLength(0)
      verifyExpiredDuringClaim.app.close()
    }
    {
      now = 1_000
      let claimStarted!: () => void
      let releaseClaim!: () => void
      const started = new Promise<void>((resolve) => {
        claimStarted = resolve
      })
      const wait = new Promise<void>((resolve) => {
        releaseClaim = resolve
      })
      const readExpiredDuringClaim = makeHarness({
        authorize: (request) => (request.action === 'capability.invoke' ? granted(request, { validUntil: request.now + 500 }) : granted(request)),
        delayClaim: { started: () => claimStarted(), wait },
      })
      const pending = readExpiredDuringClaim.app.driveFromRecovery(scope)
      await started
      now = 2_000
      releaseClaim()
      await pending
      expect(readExpiredDuringClaim.state.claimInputs).toEqual([{ deadline: 10_000, permissionValidUntil: 1_500, now: 1_000 }])
      expect(readExpiredDuringClaim.state.claimCalls).toBe(1)
      expect(readExpiredDuringClaim.state.attempts).toBe(1)
      expect(readExpiredDuringClaim.state.reads).toBe(0)
      expect(readExpiredDuringClaim.state.recordCalls).toBe(0)
      expect(readExpiredDuringClaim.state.modelCalls).toBe(0)
      expect(readExpiredDuringClaim.state.toolCalls).toBe(0)
      expect(readExpiredDuringClaim.state.discards).toHaveLength(0)
      readExpiredDuringClaim.app.close()
    }
    {
      now = 1_000
      let claimStarted!: () => void
      let releaseClaim!: () => void
      const started = new Promise<void>((resolve) => {
        claimStarted = resolve
      })
      const wait = new Promise<void>((resolve) => {
        releaseClaim = resolve
      })
      const deadlineExpiredDuringClaim = makeHarness({
        authorize: (request) => granted(request),
        delayClaim: { started: () => claimStarted(), wait },
      })
      const pending = deadlineExpiredDuringClaim.app.driveFromRecovery(scope)
      await started
      now = 10_000
      releaseClaim()
      await pending
      expect(deadlineExpiredDuringClaim.state.claimInputs).toEqual([{ deadline: 10_000, permissionValidUntil: 11_000, now: 1_000 }])
      expect(deadlineExpiredDuringClaim.state.claimCalls).toBe(1)
      expect(deadlineExpiredDuringClaim.state.attempts).toBe(1)
      expect(deadlineExpiredDuringClaim.state.reads).toBe(0)
      expect(deadlineExpiredDuringClaim.state.recordCalls).toBe(0)
      expect(deadlineExpiredDuringClaim.state.modelCalls).toBe(0)
      expect(deadlineExpiredDuringClaim.state.toolCalls).toBe(0)
      expect(deadlineExpiredDuringClaim.state.discards).toEqual([{ scope, runId: 'run_1', dispatchId: 'dispatch_1' }])
      deadlineExpiredDuringClaim.app.close()
    }
    now = 1_000
    const deferredAcquire = vi.fn(async () => ({ kind: 'deferred' as const, reason: 'credential-unavailable' as const }))
    const deferred = makeHarness({
      bindingPort: { acquire: deferredAcquire, release: vi.fn(), discardVerification: vi.fn() },
    })
    await deferred.app.driveFromRecovery(scope)
    expect(deferredAcquire).toHaveBeenCalledTimes(1)
    expect(deferred.state.claimCalls).toBe(0)
    expect(deferred.state.reads).toBe(0)
    expect(deferred.state.recordCalls).toBe(0)
    expect(deferred.state.discards).toHaveLength(0)
    deferred.app.close()
    now = 1_000
    const shared = counters()
    const first = makeHarness({ shared })
    const second = makeHarness({ shared })
    await Promise.all([first.app.driveFromRecovery(scope), second.app.driveFromRecovery(scope)])
    expect(shared.claimCalls).toBe(2)
    expect(shared.attempts).toBe(1)
    expect(shared.reads).toBe(1)
    expect(shared.modelCalls).toBe(0)
    expect(shared.toolCalls).toBe(0)
    expect(shared.discards).toHaveLength(1)
    first.app.close()
    second.app.close()
  })

  it('4a verification takes the earlier of the two current proofs and records nothing when expiry follows the bound read', async () => {
    let now = 1_000
    const interval = { value: 3_000 }
    const counters = () => ({
      claims: [] as number[],
      discards: [] as Array<{ readonly scope: TrustedScope; readonly runId: string; readonly dispatchId: string }>,
      attempts: 0,
      reads: 0,
      records: [] as Array<{ conclusion: string; matchedOperation: boolean; now: number }>,
    })
    const makeHarness = (options: { delayRead?: boolean; advanceAfterReadTo?: number; mismatchRead?: boolean } = {}) => {
      const state = counters()
      const item = {
        dispatchId: 'dispatch_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputRevision: 1,
        capabilityRevision: '1',
        bindingRevision: 'b',
        verificationRevision: 'verify-1',
        boundReadTarget: 'orders/7',
        readCapabilityRef: 'cap.read',
        maxAttempts: 3,
        attempts: 0,
        verificationDeadline: 10_000,
        conclusion: 'unknown',
      }
      const app = createLifecycleApplication({
        sha256Hex,
        businessAttemptBindings: {
          async acquire() {
            return { kind: 'ready' as const, handle: 'legacy-ready' as never, release() {} }
          },
          release() {},
          discardVerification(scopeArg: TrustedScope, runIdArg: string, dispatchIdArg: string) {
            state.discards.push({ scope: scopeArg, runId: runIdArg, dispatchId: dispatchIdArg })
          },
        },
        instanceId: 'inst_4a_min',
        definitions: [],
        clock: { now: () => now },
        authority: {
          async authorize(request) {
            if (request.action === 'capability.invoke') return granted(request, { validUntil: now + interval.value })
            return granted(request, { validUntil: now + 6_000 })
          },
        },
        lifecycle: {
          async readRecoveryPage() {
            return { ok: true as const, value: { runs: [], nextAfterRunId: null } }
          },
          async readPendingVerificationPage(input: { afterDispatchId?: string }) {
            return { ok: true as const, value: input.afterDispatchId === undefined ? [item] : [] }
          },
          async readLifecycleRunState() {
            return {
              ok: true as const,
              value: {
                runId: 'run_1',
                conversationId: 'conv_1',
                scope,
                status: 'running',
                checkpointRevision: 2,
                eventSequence: 1,
                admissionSequence: 1,
                openWaits: [],
                calls: [{ toolCallId: 'call_1', operationId: 'op_1', conclusion: 'unknown' }],
              },
            }
          },
          async readVerificationCleanupFact(input: { readonly scope: TrustedScope; readonly runId: string; readonly dispatchId: string }) {
            if (input.runId !== item.runId || input.dispatchId !== item.dispatchId) return { ok: true as const, value: null }
            return {
              ok: true as const,
              value: {
                dispatchId: item.dispatchId,
                runId: item.runId,
                operationId: item.operationId,
                verificationRevision: item.verificationRevision,
                readCapabilityRef: item.readCapabilityRef,
                boundReadTarget: item.boundReadTarget,
                maxAttempts: item.maxAttempts,
                attempts: item.attempts,
                verificationDeadline: item.verificationDeadline,
                callConclusion: 'unknown',
                operationOutcomeKind: 'unknown',
              },
            }
          },
          async claimVerificationAttempt(input: { permissionValidUntil: number; deadline: number; now: number }) {
            state.claims.push(input.permissionValidUntil)
            state.attempts += 1
            return {
              ok: true as const,
              value: {
                attempt: {
                  attemptId: 'attempt_1',
                  scope,
                  operationId: 'op_1',
                  dispatchId: 'dispatch_1',
                  verificationRevision: 'verify-1',
                  attemptNumber: 1,
                  boundReadTarget: 'orders/7',
                  permissionRef: 'proof-1',
                  deadline: input.deadline,
                  permissionValidUntil: input.permissionValidUntil,
                  claimedAt: input.now,
                },
                receipt: {},
              },
            }
          },
          async recordVerificationEvidence(input: { conclusion: string; matchedOperation: boolean; now: number }) {
            state.records.push({ conclusion: input.conclusion, matchedOperation: input.matchedOperation, now: input.now })
            return { ok: true as const, value: {} }
          },
        } as never,
        boundRead: {
          async readBound(request: {
            readonly payloadDigest: string
            readonly originalOperationId: string
            readonly permission: { readonly attemptId: string; readonly dispatchId?: string; readonly target: string }
          }) {
            state.reads += 1
            if (options.delayRead === true) now = 2_000
            if (options.advanceAfterReadTo !== undefined) now = options.advanceAfterReadTo
            return {
              requestDigest: request.payloadDigest,
              attemptId: request.permission.attemptId,
              receivedAt: now,
              responseDigest: 'f'.repeat(64),
              evidenceRef: 'ev-4a',
              attribution: {
                operationId: request.originalOperationId,
                dispatchId: request.permission.dispatchId ?? 'dispatch_1',
                target: request.permission.target,
                requestDigest: request.payloadDigest,
                serialNumber: options.mismatchRead === true ? 'sn-1' : 'sn-2',
                priorSerialNumber: 'sn-1',
              },
            }
          },
        },
        scheduler: {} as never,
        interaction: {} as never,
        authorization: { closeRunContexts() {} } as never,
        modelExecution: {} as never,
        operationExecutor: {} as never,
        resolver: unexpectedResolver,
      })
      return { app, state }
    }

    interval.value = 3_000
    const earlierRead = makeHarness()
    await earlierRead.app.driveFromRecovery(scope)
    expect(earlierRead.state.claims).toEqual([4_000])
    expect(earlierRead.state.reads).toBe(1)
    expect(earlierRead.state.records).toEqual([{ conclusion: 'succeeded', matchedOperation: true, now: 1_000 }])
    expect(earlierRead.state.discards).toEqual([{ scope, runId: 'run_1', dispatchId: 'dispatch_1' }])
    earlierRead.app.close()

    interval.value = 9_000
    const earlierVerify = makeHarness()
    await earlierVerify.app.driveFromRecovery(scope)
    expect(earlierVerify.state.claims).toEqual([7_000])
    expect(earlierVerify.state.reads).toBe(1)
    expect(earlierVerify.state.records).toHaveLength(1)
    expect(earlierVerify.state.discards).toEqual([{ scope, runId: 'run_1', dispatchId: 'dispatch_1' }])
    earlierVerify.app.close()

    now = 1_000
    interval.value = 500
    const expiredAfterRead = makeHarness({ delayRead: true })
    await expiredAfterRead.app.driveFromRecovery(scope)
    expect(expiredAfterRead.state.claims).toEqual([1_500])
    expect(expiredAfterRead.state.attempts).toBe(1)
    expect(expiredAfterRead.state.reads).toBe(1)
    expect(expiredAfterRead.state.records).toHaveLength(0)
    expect(expiredAfterRead.state.discards).toHaveLength(0)
    expiredAfterRead.app.close()

    now = 1_000
    interval.value = 3_000
    const deadlineAfterRead = makeHarness({ advanceAfterReadTo: 10_000 })
    await deadlineAfterRead.app.driveFromRecovery(scope)
    expect(deadlineAfterRead.state.reads).toBe(1)
    expect(deadlineAfterRead.state.records).toHaveLength(0)
    expect(deadlineAfterRead.state.discards).toEqual([{ scope, runId: 'run_1', dispatchId: 'dispatch_1' }])
    deadlineAfterRead.app.close()

    now = 1_000
    interval.value = 3_000
    const unknownRemaining = makeHarness({ mismatchRead: true })
    await unknownRemaining.app.driveFromRecovery(scope)
    expect(unknownRemaining.state.reads).toBe(1)
    expect(unknownRemaining.state.records).toEqual([{ conclusion: 'unknown', matchedOperation: false, now: 1_000 }])
    expect(unknownRemaining.state.discards).toHaveLength(0)
    unknownRemaining.app.close()
  })

  it('S2 readVerificationReceipt authorizes the full 40-field target, projects only the whitelist and masks before authority', async () => {
    const readFields = [
      'operation',
      'operation.operationId',
      'operation.scope',
      'operation.scope.subjectId',
      'operation.scope.domainId',
      'operation.runId',
      'operation.dispatchId',
      'operation.attemptId',
      'operation.conclusion',
      'operation.resultRef',
      'operation.evidenceRef',
      'operation.recordedAt',
      'operation.resultText',
      'operation.isError',
      'operation.truncated',
      'evidenceRef',
      'progress',
      'progress.checkpointRevision',
      'progress.eventSequence',
      'receipt',
      'receipt.id',
      'receipt.scope',
      'receipt.scope.subjectId',
      'receipt.scope.domainId',
      'receipt.commandId',
      'receipt.target',
      'receipt.target.runId',
      'receipt.target.operationId',
      'receipt.requestDigest',
      'receipt.committedAt',
      'event',
      'event.id',
      'event.scope',
      'event.scope.subjectId',
      'event.scope.domainId',
      'event.conversationId',
      'event.runId',
      'event.sequence',
      'event.kind',
      'event.committedAt',
    ]
    let now = 5_000
    let mutateInput = false
    let delayRead = false
    let shortenFields = false
    let expireGrant = false
    const requests: Array<Parameters<AuthorityPort['authorize']>[0]> = []
    let locationCalls = 0
    let readCalls = 0
    let readResult:
      { ok: true; value: Record<string, unknown> } | { ok: false; failure: { kind: 'not-found' | 'conflict' | 'storage-failure'; message: string } } = {
      ok: true,
      value: {
        operation: {
          operationId: 'op_1',
          scope: { subjectId: 'actor_a', domainId: 'domain_a', extra: 'drop' },
          runId: 'run_1',
          dispatchId: 'dispatch_1',
          attemptId: 'attempt_1',
          conclusion: 'succeeded',
          resultRef: 'audit_1',
          evidenceRef: 'audit_1',
          recordedAt: 4_000,
          resultText: '操作完成。',
          isError: false,
          truncated: false,
          extraOperationKey: 'drop',
        },
        evidenceRef: 'audit_1',
        progress: { checkpointRevision: 3, eventSequence: 7, waitSequence: 1, operationSequence: 2, extra: true },
        receipt: {
          id: 'receipt_1',
          scope: { subjectId: 'actor_a', domainId: 'domain_a', extra: 'drop' },
          commandId: 'cmd_1',
          target: { runId: 'run_1', operationId: 'op_1', dispatchId: 'dispatch_1', extraTarget: 'drop' },
          requestDigest: 'a'.repeat(64),
          committedAt: 4_000,
          extraReceiptKey: 'drop',
        },
        event: {
          id: 'evt_run_1_7',
          scope: { subjectId: 'actor_a', domainId: 'domain_a' },
          conversationId: 'conv_1',
          runId: 'run_1',
          sequence: 7,
          kind: 'operation.updated',
          committedAt: 4_000,
          extraEventKey: 'drop',
        },
      },
    }
    const input = {
      commandId: 'cmd_evidence',
      attemptId: 'attempt_1',
      operationId: 'op_1',
      dispatchId: 'dispatch_1',
      verificationRevision: 'verify-1',
      evidenceDigest: 'b'.repeat(64) as never,
      conclusion: 'succeeded' as const,
      matchedOperation: true,
    }
    const ctx = {
      scope: { subjectId: 'actor_a', domainId: 'domain_a' },
      authorizationRef: 'ref',
      isCurrent: () => true,
    }
    const app = createLifecycleApplication({
      sha256Hex,
      businessAttemptBindings: legacyReadyPort(),
      instanceId: 'inst_s2',
      definitions: [],
      clock: { now: () => now },
      authority: {
        async authorize(request) {
          requests.push(request)
          if (request.action !== 'operation.verification.receipt') return granted(request)
          if (mutateInput) return { outcome: 'denied', reason: 'revoked' }
          if (shortenFields) return granted(request, { fieldScope: (request.fieldScope ?? []).slice(1) })
          if (expireGrant) return granted(request, { validUntil: now })
          return granted(request, { validUntil: 5_500 })
        },
      },
      lifecycle: {
        async readVerificationReceiptLocation() {
          locationCalls += 1
          return {
            ok: true as const,
            value: { runId: 'run_1', operationId: 'op_1', dispatchId: 'dispatch_1', verificationRevision: 'verify-1' },
          }
        },
        async readVerificationReceipt() {
          readCalls += 1
          if (delayRead) now = 6_000
          return readResult
        },
      } as never,
      scheduler: {} as never,
      interaction: {} as never,
      authorization: {} as never,
      modelExecution: {} as never,
      operationExecutor: {} as never,
      resolver: unexpectedResolver,
    })
    const first = await app.readVerificationReceipt(ctx as never, input as never)
    expect(first.kind).toBe('ok')
    if (first.kind !== 'ok') throw new Error('expected ok')
    expect(locationCalls).toBe(1)
    expect(readCalls).toBe(1)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      action: 'operation.verification.receipt',
      purpose: 'read',
      target: '/runs/run_1/operations/op_1/dispatches/dispatch_1/verifications/attempt_1/receipt',
    })
    expect(requests[0]!.fieldScope).toEqual(readFields)
    const shape = (value: unknown, prefix = ''): string[] => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return prefix === '' ? [] : [prefix]
      return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
        const path = prefix === '' ? key : `${prefix}.${key}`
        return typeof child === 'object' && child !== null && !Array.isArray(child) ? [path, ...shape(child, path)] : [path]
      })
    }
    expect(shape(first.value).sort()).toEqual([...readFields].sort())
    expect(JSON.stringify(first.value)).not.toContain('drop')
    expect(first.value.progress).toEqual({ checkpointRevision: 3, eventSequence: 7 })
    expect(first.value.receipt.target).toEqual({ runId: 'run_1', operationId: 'op_1' })

    readResult = {
      ok: true,
      value: {
        operation: {
          operationId: 'op_1',
          scope: { subjectId: 'actor_a', domainId: 'domain_a' },
          runId: 'run_1',
          attemptId: 'attempt_1',
          conclusion: 'succeeded',
          recordedAt: 4_000,
        },
        evidenceRef: 'audit_1',
        progress: { checkpointRevision: 3, eventSequence: 7, waitSequence: 1 },
        receipt: {
          id: 'receipt_1',
          scope: { subjectId: 'actor_a', domainId: 'domain_a' },
          commandId: 'cmd_1',
          target: {},
          requestDigest: 'a'.repeat(64),
          committedAt: 4_000,
        },
        event: { id: 'evt_run_1_7', scope: { subjectId: 'actor_a', domainId: 'domain_a' }, sequence: 7, kind: 'operation.updated', committedAt: 4_000 },
      },
    }
    const optionalOmitted = await app.readVerificationReceipt(ctx as never, input as never)
    expect(optionalOmitted.kind).toBe('ok')
    if (optionalOmitted.kind !== 'ok') throw new Error('expected ok')
    const omittedPaths = shape(optionalOmitted.value).sort()
    expect(omittedPaths.every((path) => readFields.includes(path))).toBe(true)
    expect(omittedPaths).not.toContain('operation.dispatchId')
    expect(omittedPaths).not.toContain('operation.resultText')
    expect(omittedPaths).not.toContain('receipt.target.runId')
    expect(omittedPaths).not.toContain('event.conversationId')
    readResult = {
      ok: true,
      value: {
        operation: {
          operationId: 'op_1',
          scope: { subjectId: 'actor_a', domainId: 'domain_a' },
          runId: 'run_1',
          dispatchId: 'dispatch_1',
          attemptId: 'attempt_1',
          conclusion: 'succeeded',
          resultRef: 'audit_1',
          evidenceRef: 'audit_1',
          recordedAt: 4_000,
          resultText: '操作完成。',
          isError: false,
          truncated: false,
        },
        evidenceRef: 'audit_1',
        progress: { checkpointRevision: 3, eventSequence: 7, waitSequence: 1, operationSequence: 2 },
        receipt: {
          id: 'receipt_1',
          scope: { subjectId: 'actor_a', domainId: 'domain_a' },
          commandId: 'cmd_1',
          target: { runId: 'run_1', operationId: 'op_1' },
          requestDigest: 'a'.repeat(64),
          committedAt: 4_000,
        },
        event: {
          id: 'evt_run_1_7',
          scope: { subjectId: 'actor_a', domainId: 'domain_a' },
          conversationId: 'conv_1',
          runId: 'run_1',
          sequence: 7,
          kind: 'operation.updated',
          committedAt: 4_000,
        },
      },
    }
    const readCallsBeforeMask = readCalls
    shortenFields = true
    const shortGrant = await app.readVerificationReceipt(ctx as never, input as never)
    expect(shortGrant.kind).toBe('not-found')
    shortenFields = false
    expireGrant = true
    const expiredGrant = await app.readVerificationReceipt(ctx as never, input as never)
    expect(expiredGrant.kind).toBe('not-found')
    expireGrant = false
    expect(readCalls).toBe(readCallsBeforeMask)

    const readCallsBeforeDenied = readCalls
    mutateInput = true
    const denied = await app.readVerificationReceipt(ctx as never, input as never)
    expect(denied.kind).toBe('not-found')
    expect(readCalls).toBe(readCallsBeforeDenied)
    mutateInput = false

    for (const badInput of [
      { ...input, evidenceDigest: 'not-a-digest' },
      { ...input, attemptId: '' },
      { ...input, conclusion: 'maybe' },
      { ...input, matchedOperation: 'yes' },
    ]) {
      const before = locationCalls
      const masked = await app.readVerificationReceipt(ctx as never, badInput as never)
      expect(masked.kind).toBe('not-found')
      expect(locationCalls).toBe(before)
    }

    readResult = { ok: false, failure: { kind: 'conflict', message: 'digest' } }
    const conflict = await app.readVerificationReceipt(ctx as never, input as never)
    expect(conflict).toEqual({ kind: 'conflict', code: 'verification_receipt_conflict' })
    readResult = { ok: false, failure: { kind: 'not-found', message: 'hidden' } }
    const hidden = await app.readVerificationReceipt(ctx as never, input as never)
    expect(hidden.kind).toBe('not-found')
    readResult = { ok: false, failure: { kind: 'storage-failure', message: 'io' } }
    const internal = await app.readVerificationReceipt(ctx as never, input as never)
    expect(internal.kind).toBe('internal')

    readResult = { ok: true, value: { operation: {}, receipt: {}, event: {}, progress: {} } }
    delayRead = true
    const expired = await app.readVerificationReceipt(ctx as never, input as never)
    expect(expired.kind).toBe('not-found')
    delayRead = false
    now = 5_000
    app.close()
  })

  it('gates ordinary execution and confirmed dispatch when shutdown aborts after durable begin', async () => {
    const waitForFlag = async (check: () => boolean): Promise<void> => {
      for (let index = 0; index < 2_000; index += 1) {
        if (check()) return
        await Promise.resolve()
      }
      throw new Error('flag not reached')
    }
    const authorityPort = authority((request) => granted(request)).port
    const call = {
      toolCallId: 'call_1',
      operationId: 'op_1',
      toolName: 'orders.read',
      toolKind: 'business.query',
      riskLevel: 'R1',
      inputRevision: 1,
      argsSummary: '{}',
      argsDigest: 'a'.repeat(64),
      executionArgs: '{"id":"1"}',
      capabilityRef: 'cap.orders.read',
      capabilityRevision: '1',
      bindingRevision: 'binding-1',
      actualAction: 'orders.read',
      actualTarget: 'orders.read',
      operationStatus: 'ready',
    }

    let beginEntered = 0
    let releaseBegin: (() => void) | undefined
    let executorCalls = 0
    let ordinaryResults = 0
    const ordinaryAbort = new AbortController()
    const ordinaryRun = executeLifecycleCalls({
      businessAttemptBindings: legacyReadyPort(),
      ctx: ctx() as never,
      runId: 'run_1',
      clock: { now: () => 5_000 },
      authority: authorityPort,
      lifecycle: {
        async beginCallExecution() {
          beginEntered += 1
          await new Promise<void>((resolve) => {
            releaseBegin = resolve
          })
          return { ok: true as const, value: undefined }
        },
        async recordOrdinaryResult() {
          ordinaryResults += 1
          return { ok: true as const, value: undefined }
        },
      } as never,
      executor: {
        async execute() {
          executorCalls += 1
          return { kind: 'succeeded' as const, text: 'late', isError: false, truncated: false }
        },
      },
      batchId: 'batch_1',
      calls: [call as never],
      owner: { instanceId: 'inst_1', epoch: 1 },
      expectedCheckpointRevision: 1,
      signal: ordinaryAbort.signal,
      checkCurrent: async () => true,
    })
    await waitForFlag(() => beginEntered === 1)
    ordinaryAbort.abort()
    releaseBegin?.()
    const ordinarySummary = await ordinaryRun
    expect(executorCalls).toBe(0)
    expect(ordinaryResults).toBe(0)
    expect(ordinarySummary).toMatchObject({ executed: 0, executedOperationIds: [] })

    let consumeEntered = 0
    let releaseConsume: (() => void) | undefined
    let dispatchCalls = 0
    let writeOutcomes = 0
    const confirmedAbort = new AbortController()
    const approval = {
      waitId: 'wait_1',
      operationId: 'op_1',
      kind: 'confirmation',
      inputRevision: 1,
      action: 'orders.write',
      target: 'orders/7',
      normalizedInputDigest: 'b'.repeat(64),
      confirmedBy: 'subject_a',
      capabilityRevision: '1',
      bindingRevision: 'binding-1',
      semantics: 'confirmed-write',
      confirmedAt: 1_000,
      approvalDeadline: 90_000,
    }
    const confirmedResolver = {
      async resolve(request: { readonly capabilityRef: unknown; readonly capabilityRevision: unknown; readonly inputDigest: unknown }) {
        return {
          outcome: 'resolved' as const,
          value: {
            capabilityRef: request.capabilityRef,
            revision: request.capabilityRevision,
            preparableFields: ['arguments'],
            confirmationRequired: false,
            requestMapping: { bindingRevision: 'binding-1', normalizedInputDigest: request.inputDigest },
            evidenceRule: { kind: 'operation-result' as const },
          },
        }
      },
    }
    const confirmedRun = executeLifecycleCalls({
      businessAttemptBindings: legacyReadyPort(),
      ctx: ctx() as never,
      runId: 'run_1',
      clock: { now: () => 5_000 },
      authority: authorityPort,
      lifecycle: {
        async consumeWriteDispatch() {
          consumeEntered += 1
          await new Promise<void>((resolve) => {
            releaseConsume = resolve
          })
          return { ok: true as const, value: { newlyConsumed: true, dispatch: { dispatchId: 'dispatch_op_1' } } }
        },
        async recordWriteOutcome() {
          writeOutcomes += 1
          return { ok: true as const, value: undefined }
        },
      } as never,
      executor: {
        async execute() {
          throw new Error('ordinary must not run')
        },
      },
      confirmedWrite: {
        async dispatch() {
          dispatchCalls += 1
          return { requestDigest: 'b'.repeat(64), attemptId: 'attempt_op_1_1', receivedAt: 5_000 }
        },
      },
      resolver: confirmedResolver as never,
      batchId: 'batch_1',
      calls: [
        {
          ...call,
          toolName: 'orders.write',
          actualAction: 'orders.write',
          actualTarget: 'orders/7',
          argsDigest: 'b'.repeat(64),
          evidenceRule: { kind: 'operation-result' },
          approval,
        } as never,
      ],
      owner: { instanceId: 'inst_1', epoch: 1 },
      expectedCheckpointRevision: 1,
      signal: confirmedAbort.signal,
      checkCurrent: async () => true,
    })
    await waitForFlag(() => consumeEntered === 1)
    confirmedAbort.abort()
    releaseConsume?.()
    const confirmedSummary = await confirmedRun
    expect(dispatchCalls).toBe(0)
    expect(writeOutcomes).toBe(0)
    expect(confirmedSummary).toMatchObject({ executed: 0, executedOperationIds: [] })
  })

  it('does not notify committed after close lands while finalization is in flight', async () => {
    const waitForFlag = async (check: () => boolean): Promise<void> => {
      for (let index = 0; index < 2_000; index += 1) {
        if (check()) return
        await Promise.resolve()
      }
      throw new Error('flag not reached')
    }
    let finalizeEntered = 0
    let releaseFinalize: (() => void) | undefined
    let finalizes = 0
    let notifies = 0
    const state: Record<string, unknown> = {
      runId: 'run_1',
      conversationId: 'conv_1',
      scope,
      status: 'running',
      checkpointRevision: 1,
      eventSequence: 0,
      admissionSequence: 1,
      owner: undefined,
      openWaits: [],
      calls: [],
    }
    const app = createLifecycleApplication({
      sha256Hex,
      businessAttemptBindings: legacyReadyPort(),
      instanceId: 'inst_finalize_close',
      definitions: [],
      clock: { now: () => 5_000 },
      authority: authority((request) => granted(request)).port,
      lifecycle: {
        async readLifecycleRunState() {
          return { ok: true as const, value: state }
        },
        async claimRun(input: { owner: { instanceId: string; epoch: number } }) {
          state.owner = input.owner
          return {
            ok: true as const,
            value: { run: { runId: 'run_1', owner: input.owner, status: 'running', checkpointRevision: 1 } },
          }
        },
        async readModelContextBody() {
          return { ok: true as const, value: { runId: 'run_1', conversationId: 'conv_1', scope, throughSequence: 0, lastSequence: 0, entries: [] } }
        },
        async finalizeRun() {
          finalizes += 1
          finalizeEntered += 1
          await new Promise<void>((resolve) => {
            releaseFinalize = resolve
          })
          return {
            ok: true as const,
            value: {
              progress: { checkpointRevision: 2, eventSequence: 1 },
              receipt: { committedAt: 5_000 },
              events: [],
            },
          }
        },
      } as never,
      scheduler: {
        async releaseRun() {
          return { ok: true as const, value: {} }
        },
      } as never,
      interaction: {} as never,
      authorization: { closeRunContexts() {} } as never,
      notifications: {
        async notifyCommitted() {
          notifies += 1
        },
      },
      modelExecution: {
        async prepare(input: { readonly attemptId: string }) {
          return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
        },
        async startOrResume(input: FakeModelStartInput) {
          const gateFailure = await fakeModelGate(input)
          if (gateFailure !== undefined) return gateFailure
          return { kind: 'proposal', assistant: { entryId: 'entry_2', text: 'done', calls: [] }, attemptId: input.attemptId }
        },
        async deliverContinuation() {},
      } as never,
      operationExecutor: {} as never,
      resolver: unexpectedResolver,
    })
    const driving = app.drive(scope, 'run_1' as never)
    await waitForFlag(() => finalizeEntered === 1)
    app.close()
    releaseFinalize?.()
    await driving
    expect(finalizes).toBe(1)
    expect(notifies).toBe(0)
  })

  it('7a omits closure at deadline and suppresses confirmed next progress while preserving entered port accounting', async () => {
    const waitForFlag = async (check: () => boolean): Promise<void> => {
      for (let index = 0; index < 2_000; index += 1) {
        if (check()) return
        await Promise.resolve()
      }
      throw new Error('flag not reached')
    }
    const authorityPort = authority((request) => granted(request)).port
    const baseCall = {
      toolCallId: 'call_1',
      operationId: 'op_1',
      toolName: 'orders.read',
      toolKind: 'business.query',
      riskLevel: 'R1',
      inputRevision: 1,
      argsSummary: '{}',
      argsDigest: 'a'.repeat(64),
      executionArgs: '{"id":"1"}',
      capabilityRef: 'cap.orders.read',
      capabilityRevision: '1',
      bindingRevision: 'binding-1',
      actualAction: 'orders.read',
      actualTarget: 'orders.read',
      operationStatus: 'ready',
    }
    const round = {
      id: 'round_1',
      revision: 2,
      acceptedRevision: 2,
      deadline: 6_000,
      status: 'claimed' as const,
      nextStep: 'operation.execute',
      pendingStep: 'operation.execute',
      firstBlockedAt: 1_000,
      checkpointRevision: 2,
    }
    const ordinaryResult = async (deadlineAt: number): Promise<{ authorizationClosure: unknown; nextProgress: unknown; conclusion: string }> => {
      let now = 5_000
      let entered = 0
      let release: (() => void) | undefined
      let captured: { authorizationClosure?: unknown; nextProgress?: unknown; conclusion?: string } = {}
      const running = executeLifecycleCalls({
        businessAttemptBindings: legacyReadyPort(),
        ctx: ctx() as never,
        runId: 'run_1',
        clock: { now: () => now },
        authority: authorityPort,
        lifecycle: {
          async beginCallExecution() {
            return { ok: true as const, value: undefined }
          },
          async recordOrdinaryResult(input: { authorizationClosure?: unknown; nextProgress?: unknown; conclusion?: string }) {
            captured = input
            return { ok: true as const, value: undefined }
          },
        } as never,
        executor: {
          async execute() {
            entered += 1
            await new Promise<void>((resolve) => {
              release = resolve
            })
            return { kind: 'succeeded' as const, text: 'late ordinary', isError: false, truncated: false }
          },
        },
        batchId: 'batch_1',
        calls: [baseCall as never],
        owner: { instanceId: 'inst_1', epoch: 1 },
        expectedCheckpointRevision: 2,
        deadline: 6_000,
        authorizationRound: round as never,
        signal: new AbortController().signal,
        checkCurrent: async () => true,
      })
      await waitForFlag(() => entered === 1)
      now = deadlineAt
      release?.()
      const summary = await running
      expect(summary.executed).toBe(1)
      return captured as { authorizationClosure: unknown; nextProgress: unknown; conclusion: string }
    }
    const before = await ordinaryResult(5_999)
    expect(before.conclusion).toBe('succeeded')
    expect(before.authorizationClosure).toBeDefined()
    expect(before.nextProgress).toEqual({ checkpointRevision: 3, eventSequence: 0 })
    for (const atDeadline of [6_000, 6_001]) {
      const after = await ordinaryResult(atDeadline)
      expect(after.conclusion).toBe('succeeded')
      expect(after.authorizationClosure).toBeUndefined()
      expect(after.nextProgress).toEqual({ checkpointRevision: 3, eventSequence: 0 })
    }

    const approval = {
      waitId: 'wait_1',
      operationId: 'op_1',
      kind: 'confirmation',
      inputRevision: 1,
      action: 'orders.write',
      target: 'orders/7',
      normalizedInputDigest: 'b'.repeat(64),
      confirmedBy: 'subject_a',
      capabilityRevision: '1',
      bindingRevision: 'binding-1',
      semantics: 'confirmed-write',
      confirmedAt: 1_000,
      approvalDeadline: 90_000,
    }
    const confirmedResolver = {
      async resolve(request: { readonly capabilityRef: unknown; readonly capabilityRevision: unknown; readonly inputDigest: unknown }) {
        return {
          outcome: 'resolved' as const,
          value: {
            capabilityRef: request.capabilityRef,
            revision: request.capabilityRevision,
            preparableFields: ['arguments'],
            confirmationRequired: false,
            requestMapping: { bindingRevision: 'binding-1', normalizedInputDigest: request.inputDigest },
            evidenceRule: { kind: 'operation-result' as const },
          },
        }
      },
    }
    let now = 5_999
    let dispatchCalls = 0
    let outcomeInput: { authorizationClosure?: unknown; nextProgress?: { checkpointRevision: number }; outcome?: { conclusion: string } } = {}
    const lateConfirmed = executeLifecycleCalls({
      businessAttemptBindings: legacyReadyPort(),
      ctx: ctx() as never,
      runId: 'run_1',
      clock: { now: () => now },
      authority: authorityPort,
      lifecycle: {
        async consumeWriteDispatch() {
          return { ok: true as const, value: { newlyConsumed: true, dispatch: { dispatchId: 'dispatch_op_1' } } }
        },
        async recordWriteOutcome(input: { authorizationClosure?: unknown; nextProgress?: { checkpointRevision: number }; outcome?: { conclusion: string } }) {
          outcomeInput = input
          return { ok: true as const, value: { progress: { checkpointRevision: input.nextProgress?.checkpointRevision ?? 0, eventSequence: 0 } } }
        },
      } as never,
      executor: {
        async execute() {
          throw new Error('ordinary must not run')
        },
      },
      confirmedWrite: {
        async dispatch() {
          dispatchCalls += 1
          now = 6_000
          return { requestDigest: 'b'.repeat(64), attemptId: 'attempt_op_1_1', receivedAt: 6_000 }
        },
      },
      resolver: confirmedResolver as never,
      batchId: 'batch_1',
      calls: [
        {
          ...baseCall,
          toolName: 'orders.write',
          actualAction: 'orders.write',
          actualTarget: 'orders/7',
          argsDigest: 'b'.repeat(64),
          evidenceRule: { kind: 'operation-result' },
          approval,
        } as never,
      ],
      owner: { instanceId: 'inst_1', epoch: 1 },
      expectedCheckpointRevision: 2,
      deadline: 6_000,
      authorizationRound: round as never,
      signal: new AbortController().signal,
      checkCurrent: async () => true,
    })
    const lateConfirmedSummary = await lateConfirmed
    expect(dispatchCalls).toBe(1)
    expect(lateConfirmedSummary.executed).toBe(1)
    expect(outcomeInput.outcome?.conclusion).toBe('succeeded')
    expect(outcomeInput.authorizationClosure).toBeUndefined()
    expect(outcomeInput.nextProgress).toEqual({ checkpointRevision: 3, eventSequence: 0 })

    now = 5_999
    dispatchCalls = 0
    outcomeInput = {}
    let consumeEntered = 0
    let releaseConsume: (() => void) | undefined
    const consumedNotSent = executeLifecycleCalls({
      businessAttemptBindings: legacyReadyPort(),
      ctx: ctx() as never,
      runId: 'run_1',
      clock: { now: () => now },
      authority: authorityPort,
      lifecycle: {
        async consumeWriteDispatch() {
          consumeEntered += 1
          await new Promise<void>((resolve) => {
            releaseConsume = resolve
          })
          now = 6_000
          return { ok: true as const, value: { newlyConsumed: true, dispatch: { dispatchId: 'dispatch_op_2' } } }
        },
        async recordWriteOutcome(input: { authorizationClosure?: unknown; nextProgress?: { checkpointRevision: number }; outcome?: { conclusion: string } }) {
          outcomeInput = input
          return { ok: true as const, value: { progress: { checkpointRevision: 3, eventSequence: 0 } } }
        },
      } as never,
      executor: {
        async execute() {
          throw new Error('ordinary must not run')
        },
      },
      confirmedWrite: {
        async dispatch() {
          dispatchCalls += 1
          return { requestDigest: 'b'.repeat(64), attemptId: 'attempt_op_2_1', receivedAt: 6_000 }
        },
      },
      resolver: confirmedResolver as never,
      batchId: 'batch_1',
      calls: [
        {
          ...baseCall,
          toolName: 'orders.write',
          actualAction: 'orders.write',
          actualTarget: 'orders/7',
          argsDigest: 'b'.repeat(64),
          evidenceRule: { kind: 'operation-result' },
          approval,
        } as never,
      ],
      owner: { instanceId: 'inst_1', epoch: 1 },
      expectedCheckpointRevision: 2,
      deadline: 6_000,
      authorizationRound: round as never,
      signal: new AbortController().signal,
      checkCurrent: async () => true,
    })
    await waitForFlag(() => consumeEntered === 1)
    releaseConsume?.()
    const consumedSummary = await consumedNotSent
    expect(dispatchCalls).toBe(0)
    expect(consumedSummary.executed).toBe(0)
    expect(consumedSummary.unknown).toBe(1)
    expect(outcomeInput.outcome?.conclusion).toBe('unknown')
    expect(outcomeInput.authorizationClosure).toBeUndefined()
  })

  it('7a N1 takes one commit-boundary now for ordinary closure and late L48 accounting', async () => {
    const waitForFlag = async (check: () => boolean): Promise<void> => {
      for (let index = 0; index < 2_000; index += 1) {
        if (check()) return
        await Promise.resolve()
      }
      throw new Error('flag not reached')
    }
    const authorityPort = authority((request) => granted(request)).port
    const baseCall = {
      toolCallId: 'call_1',
      operationId: 'op_1',
      toolName: 'orders.read',
      toolKind: 'business.query',
      riskLevel: 'R1',
      inputRevision: 1,
      argsSummary: '{}',
      argsDigest: 'a'.repeat(64),
      executionArgs: '{"id":"1"}',
      capabilityRef: 'cap.orders.read',
      capabilityRevision: '1',
      bindingRevision: 'binding-1',
      actualAction: 'orders.read',
      actualTarget: 'orders.read',
      operationStatus: 'ready',
    }
    const round = {
      id: 'round_1',
      revision: 2,
      acceptedRevision: 2,
      deadline: 6_000,
      status: 'claimed' as const,
      nextStep: 'operation.execute',
      pendingStep: 'operation.execute',
      firstBlockedAt: 1_000,
      checkpointRevision: 2,
    }
    type CapturedOrdinary = {
      now: number
      conclusion?: string
      nextProgress?: { checkpointRevision: number }
      authorizationClosure?: { round: { deadline: number } }
    }
    const runOrdinary = async (target: { readonly queue: readonly number[] } | { readonly at: number }) => {
      let now = 5_999
      let queue: number[] | undefined
      let entered = 0
      let release: (() => void) | undefined
      let rejectedByClosureGuard = 0
      const captured: CapturedOrdinary[] = []
      const running = executeLifecycleCalls({
        businessAttemptBindings: legacyReadyPort(),
        ctx: ctx() as never,
        runId: 'run_1',
        clock: {
          now: () => {
            if (queue !== undefined && queue.length > 0) return queue.shift()!
            return now
          },
        },
        authority: authorityPort,
        lifecycle: {
          async beginCallExecution() {
            return { ok: true as const, value: undefined }
          },
          async recordOrdinaryResult(input: CapturedOrdinary) {
            captured.push(input)
            if (input.authorizationClosure !== undefined && input.now >= input.authorizationClosure.round.deadline) {
              rejectedByClosureGuard += 1
              return { ok: false as const, failure: { kind: 'invalid-precondition' as const, message: 'authorization closure after deadline' } }
            }
            return { ok: true as const, value: undefined }
          },
        } as never,
        executor: {
          async execute() {
            entered += 1
            await new Promise<void>((resolve) => {
              release = resolve
            })
            return { kind: 'succeeded' as const, text: 'ordinary committed', isError: false, truncated: false }
          },
        },
        batchId: 'batch_1',
        calls: [baseCall as never],
        owner: { instanceId: 'inst_1', epoch: 1 },
        expectedCheckpointRevision: 2,
        deadline: 6_000,
        authorizationRound: round as never,
        signal: new AbortController().signal,
        checkCurrent: async () => true,
      })
      await waitForFlag(() => entered === 1)
      if ('queue' in target) queue = [...target.queue]
      else now = target.at
      release?.()
      const summary = await running
      return { summary, captured, rejectedByClosureGuard }
    }

    const crossing = await runOrdinary({ queue: [5_999, 5_999, 6_000] })
    expect(crossing.rejectedByClosureGuard).toBe(0)
    expect(crossing.captured).toHaveLength(1)
    expect(crossing.captured[0]?.now).toBe(5_999)
    expect(crossing.captured[0]?.authorizationClosure).toBeDefined()
    expect(crossing.captured[0]?.nextProgress).toEqual({ checkpointRevision: 3, eventSequence: 0 })
    expect(crossing.summary.executed).toBe(1)

    for (const [at, expectClosure] of [
      [5_999, true],
      [6_000, false],
      [6_001, false],
    ] as const) {
      const result = await runOrdinary({ at })
      expect(result.rejectedByClosureGuard).toBe(0)
      expect(result.captured).toHaveLength(1)
      expect(result.captured[0]).toMatchObject({
        now: at,
        conclusion: 'succeeded',
        nextProgress: { checkpointRevision: 3, eventSequence: 0 },
      })
      if (expectClosure) expect(result.captured[0]?.authorizationClosure).toBeDefined()
      else expect(result.captured[0]?.authorizationClosure).toBeUndefined()
      expect(result.summary.executed).toBe(1)
    }
  })

  it('10b recovery expires due waits at persistent deadline, skips replayed wake and isolates recovery drive faults', async () => {
    const deadline = 5_000
    let now = deadline - 1
    const counters = () => ({
      expiredReads: [] as number[],
      resolves: [] as Array<{
        commandId: string
        runId: string
        waitId: string
        expectedInputRevision: number
        decision: unknown
        now: number
      }>,
      stateReads: [] as string[],
      recoveryScans: 0,
      pendingScans: 0,
      claimCalls: 0,
      modelCalls: 0,
    })
    const makeHarness = (options: { replayed?: boolean; recoveryRuns?: readonly unknown[]; failRunId?: string; runState?: unknown } = {}) => {
      const state = counters()
      const app = createLifecycleApplication({
        sha256Hex,
        businessAttemptBindings: legacyReadyPort(),
        instanceId: 'inst_10b',
        definitions: [],
        clock: { now: () => now },
        authority: {
          async authorize(request) {
            return granted(request)
          },
        },
        lifecycle: {
          async readExpiredWaits(input: { readonly now: number }) {
            state.expiredReads.push(input.now)
            return input.now >= deadline
              ? { ok: true as const, value: [{ runId: 'run_exp', waitId: 'wait_exp', inputVersion: 2 }] }
              : { ok: true as const, value: [] }
          },
          async readRecoveryPage() {
            state.recoveryScans += 1
            return { ok: true as const, value: { runs: options.recoveryRuns ?? [], nextAfterRunId: null } }
          },
          async readPendingVerificationPage() {
            state.pendingScans += 1
            return { ok: true as const, value: [] }
          },
          async readLifecycleRunState(input: { readonly runId: string }) {
            state.stateReads.push(input.runId)
            if (options.failRunId === input.runId) throw new Error('host unavailable')
            return { ok: true as const, value: options.runState }
          },
          async claimRun() {
            state.claimCalls += 1
            return { ok: false as const, failure: { kind: 'invalid-precondition' as const, message: 'must not claim expired batch' } }
          },
        } as never,
        scheduler: {} as never,
        interaction: {
          async resolveWait(input: {
            readonly commandId: string
            readonly runId: string
            readonly waitId: string
            readonly expectedInputRevision: number
            readonly decision: unknown
            readonly now: number
          }) {
            state.resolves.push({
              commandId: input.commandId,
              runId: input.runId,
              waitId: input.waitId,
              expectedInputRevision: input.expectedInputRevision,
              decision: input.decision,
              now: input.now,
            })
            return {
              ok: true as const,
              value: {
                wait: { id: input.waitId, state: 'expired' },
                run: {},
                progress: { checkpointRevision: 3, eventSequence: 2 },
                receipt: {},
                event: {},
                wakeScheduler: false,
                ...(options.replayed === true ? { replayed: true } : {}),
              },
            }
          },
        } as never,
        authorization: { closeRunContexts() {} } as never,
        modelExecution: {
          async prepare(input: { readonly attemptId: string }) {
            return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
          },
          async startOrResume(input: FakeModelStartInput) {
            const gateFailure = await fakeModelGate(input)
            if (gateFailure !== undefined) return gateFailure
            state.modelCalls += 1
            return { kind: 'stopped' as const, reason: 'model-error' as const }
          },
          async deliverContinuation() {},
        } as never,
        operationExecutor: {
          async execute() {
            throw new Error('must not execute business')
          },
        } as never,
        resolver: unexpectedResolver,
      })
      return { app, state }
    }

    const before = makeHarness()
    await before.app.driveFromRecovery(scope)
    expect(before.state.expiredReads).toEqual([deadline - 1])
    expect(before.state.resolves).toHaveLength(0)
    expect(before.state.stateReads).toEqual([])
    before.app.close()

    now = deadline
    const replayed = makeHarness({ replayed: true })
    await replayed.app.driveFromRecovery(scope)
    expect(replayed.state.resolves).toEqual([
      {
        commandId: 'wait_expire_wait_exp',
        runId: 'run_exp',
        waitId: 'wait_exp',
        expectedInputRevision: 2,
        decision: { kind: 'expire', at: deadline },
        now: deadline,
      },
    ])
    expect(replayed.state.stateReads).toEqual([])
    replayed.app.close()

    const fresh = makeHarness()
    await fresh.app.driveFromRecovery(scope)
    expect(fresh.state.resolves).toHaveLength(1)
    expect(fresh.state.stateReads).toEqual(['run_exp', 'run_exp'])
    expect(fresh.state.recoveryScans).toBe(1)
    expect(fresh.state.pendingScans).toBe(1)
    expect(fresh.state.modelCalls).toBe(0)
    fresh.app.close()

    const faulted = makeHarness({
      recoveryRuns: [{ runId: 'run_fail', admissionSequence: 1, status: 'running', checkpointRevision: 1, openWaitCount: 0 }],
      failRunId: 'run_fail',
    })
    await expect(faulted.app.driveFromRecovery(scope)).rejects.toThrow('host unavailable')
    expect(faulted.state.resolves).toHaveLength(1)
    expect(faulted.state.stateReads).toEqual(['run_exp', 'run_exp', 'run_fail', 'run_fail'])
    expect(faulted.state.modelCalls).toBe(0)
    faulted.app.close()

    const allExpired = makeHarness({
      runState: {
        runId: 'run_exp',
        conversationId: 'conv_exp',
        scope,
        status: 'waiting',
        checkpointRevision: 3,
        eventSequence: 11,
        admissionSequence: 1,
        owner: undefined,
        openWaits: [],
        calls: [
          {
            toolCallId: 'call_exp',
            operationId: 'op_exp',
            conclusion: 'not-executed',
            resultRef: 'audit_exp',
            operationStatus: 'expired',
          },
        ],
        batch: { batchId: 'batch_exp', assistantEntryId: 'entry_exp', assistantText: '', committed: false },
      },
    })
    await allExpired.app.driveFromRecovery(scope)
    expect(allExpired.state.resolves).toHaveLength(1)
    expect(allExpired.state.stateReads).toEqual(['run_exp', 'run_exp'])
    expect(allExpired.state.claimCalls).toBe(0)
    expect(allExpired.state.modelCalls).toBe(0)
    allExpired.app.close()
  })
  it('14a rejects unproven resolver contracts before any plan exists and after losing currency mid-await', async () => {
    type Request = { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string; readonly mode: string }
    type Proposal = { readonly toolCallId: string; readonly toolName: string; readonly arguments: Readonly<Record<string, unknown>> }
    const definitions = [
      {
        toolName: 'orders.form',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'cap.form',
        capabilityRevision: '3' as never,
        bindingRevision: 'binding-form',
        target: 'orders',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        inputFields: ['note'],
      },
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    const formProposal: Proposal[] = [{ toolCallId: 'call_form', toolName: 'orders.form', arguments: { id: '9' } }]
    const validValue = (request: Request) => ({
      capabilityRef: request.capabilityRef,
      revision: request.capabilityRevision,
      preparableFields: ['arguments'],
      confirmationRequired: false,
      requestMapping: { bindingRevision: 'binding-form', normalizedInputDigest: request.inputDigest },
      evidenceRule: { kind: 'operation-result' as const },
    })
    const patch = (request: Request, mutate: (value: Record<string, unknown>) => void): unknown => {
      const value = structuredClone(validValue(request)) as unknown as Record<string, unknown>
      mutate(value)
      return value
    }
    const prepareWith = async (valueFor: (request: Request) => unknown, proposal: readonly Proposal[] = formProposal, currency: () => boolean = () => true) => {
      const resolverCalls: Request[] = []
      const result = await prepareProposalCalls({
        ctx: ctx({ isCurrent: currency }),
        runId: 'run_14a',
        inputRevision: 1,
        proposal: proposal as never,
        definitions,
        resolver: {
          async resolve(request: Request) {
            resolverCalls.push(request)
            return { outcome: 'resolved', value: valueFor(request) as never }
          },
        } as never,
        clock: { now: () => 3_000 },
        waitDeadline: 50_000,
      })
      return { result, resolverCalls }
    }

    const ordinary = await prepareWith((request) => validValue(request))
    expect(ordinary.result.ok).toBe(true)
    if (!ordinary.result.ok) throw new Error('expected the registered operation-result contract to prepare')
    expect(ordinary.resolverCalls).toHaveLength(1)
    expect(ordinary.resolverCalls[0]!.mode).toBe('preparation')
    expect(ordinary.result.calls[0]!.call.bindingRevision).toBe('binding-form')
    expect(ordinary.result.calls[0]!.call.capabilityRevision).toBe('3')
    expect(ordinary.result.calls[0]!.call.wait?.kind).toBe('input')
    expect(ordinary.result.calls[0]!.call.wait?.form?.missing).toEqual(['note'])
    expect(ordinary.result.calls[0]!.call.argsDigest).toBe(ordinary.resolverCalls[0]!.inputDigest)

    const boundRead = await prepareWith((request) => ({ ...validValue(request), evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.read' } }))
    expect(boundRead.result.ok).toBe(true)
    const resolverConfirmation = await prepareWith((request) => ({ ...validValue(request), confirmationRequired: true }))
    expect(resolverConfirmation.result.ok).toBe(true)
    if (!resolverConfirmation.result.ok) throw new Error('expected a conservative resolver confirmation')
    expect(resolverConfirmation.result.calls[0]!.call.wait?.kind).toBe('confirmation')
    const staticConfirmation = await prepareWith(
      (request) => ({ ...validValue(request), capabilityRef: 'cap.write' as never, revision: '1' as never }),
      [{ toolCallId: 'call_write', toolName: 'orders.write', arguments: { id: '7' } }]
    )
    expect(staticConfirmation.result.ok).toBe(true)
    if (!staticConfirmation.result.ok) throw new Error('expected the static confirmation to be kept')
    expect(staticConfirmation.result.calls[0]!.call.wait?.kind).toBe('confirmation')

    const rejected: Array<[string, (request: Request) => unknown]> = [
      ['wrong revision', (request) => patch(request, (value) => void (value.revision = '2'))],
      ['wrong capabilityRef', (request) => patch(request, (value) => void (value.capabilityRef = 'cap.other'))],
      ['fields not a list', (request) => patch(request, (value) => void (value.preparableFields = 'arguments'))],
      ['fields duplicated', (request) => patch(request, (value) => void (value.preparableFields = ['arguments', 'arguments']))],
      ['fields empty entry', (request) => patch(request, (value) => void (value.preparableFields = ['']))],
      ['fields missing', (request) => patch(request, (value) => void delete value.preparableFields)],
      ['confirmation not boolean', (request) => patch(request, (value) => void (value.confirmationRequired = 'yes'))],
      ['confirmation missing', (request) => patch(request, (value) => void delete value.confirmationRequired)],
      ['evidence rule unknown kind', (request) => patch(request, (value) => void (value.evidenceRule = { kind: 'assume-ok' }))],
      ['evidence rule bound-read without capability', (request) => patch(request, (value) => void (value.evidenceRule = { kind: 'bound-read' }))],
      ['evidence rule missing', (request) => patch(request, (value) => void delete value.evidenceRule)],
      ['requestMapping missing', (request) => patch(request, (value) => void delete value.requestMapping)],
      [
        'requestMapping empty bindingRevision',
        (request) => patch(request, (value) => void ((value.requestMapping as Record<string, unknown>).bindingRevision = '')),
      ],
      [
        'requestMapping digest mismatch',
        (request) => patch(request, (value) => void ((value.requestMapping as Record<string, unknown>).normalizedInputDigest = '0'.repeat(64))),
      ],
      ['resolution value missing', () => undefined],
      ['resolution value not an object', () => 'resolved'],
    ]
    for (const [label, valueFor] of rejected) {
      const { result, resolverCalls } = await prepareWith(valueFor)
      expect(result, label).toEqual({ ok: false, reason: 'incompatible' })
      expect(resolverCalls, label).toHaveLength(1)
    }

    const partialBatch = await prepareWith(
      (request) => (request.capabilityRef === 'cap.form' ? patch(request, (value) => void (value.confirmationRequired = 'yes')) : validValue(request)),
      [
        { toolCallId: 'call_good', toolName: 'orders.write', arguments: { id: '1' } },
        { toolCallId: 'call_bad', toolName: 'orders.form', arguments: { id: '2' } },
      ]
    )
    expect(partialBatch.result).toEqual({ ok: false, reason: 'incompatible' })
    expect(partialBatch.resolverCalls).toHaveLength(2)

    const throwingEntryCalls: Request[] = []
    const throwingEntry = await prepareProposalCalls({
      ctx: ctx({
        isCurrent: () => {
          throw new Error('currency revoked')
        },
      }),
      runId: 'run_14a_throw_entry',
      inputRevision: 1,
      proposal: formProposal as never,
      definitions,
      resolver: {
        async resolve(request: Request) {
          throwingEntryCalls.push(request)
          return { outcome: 'resolved', value: validValue(request) as never }
        },
      } as never,
      clock: { now: () => 3_000 },
    })
    expect(throwingEntry).toEqual({ ok: false, reason: 'invalid-proposal' })
    expect(throwingEntryCalls).toHaveLength(0)

    let currencyReads = 0
    const throwingAfterAwait = await prepareProposalCalls({
      ctx: ctx({
        isCurrent: () => {
          currencyReads += 1
          if (currencyReads > 1) throw new Error('currency revoked')
          return true
        },
      }),
      runId: 'run_14a_throw_after',
      inputRevision: 1,
      proposal: formProposal as never,
      definitions,
      resolver: {
        async resolve(request: Request) {
          return { outcome: 'resolved', value: validValue(request) as never }
        },
      } as never,
      clock: { now: () => 3_000 },
    })
    expect(throwingAfterAwait).toEqual({ ok: false, reason: 'invalid-proposal' })
    expect(currencyReads).toBeGreaterThan(1)

    let current = true
    let release: ((value: unknown) => void) | undefined
    const lostCalls: Request[] = []
    const pending = prepareProposalCalls({
      ctx: ctx({ isCurrent: () => current }),
      runId: 'run_14a_lost',
      inputRevision: 1,
      proposal: formProposal as never,
      definitions,
      resolver: {
        resolve(request: Request) {
          lostCalls.push(request)
          return new Promise((resolve) => {
            release = resolve
          })
        },
      } as never,
      clock: { now: () => 3_000 },
    })
    for (let spin = 0; spin < 50 && lostCalls.length === 0; spin += 1) await Promise.resolve()
    expect(lostCalls).toHaveLength(1)
    current = false
    release!({ outcome: 'resolved', value: validValue(lostCalls[0]!) })
    expect(await pending).toEqual({ ok: false, reason: 'invalid-proposal' })

    const aborted = new AbortController()
    let releaseAborted: ((value: unknown) => void) | undefined
    const abortedCalls: Request[] = []
    const pendingAbort = prepareProposalCalls({
      ctx: ctx(),
      runId: 'run_14a_abort',
      inputRevision: 1,
      proposal: formProposal as never,
      definitions,
      resolver: {
        resolve(request: Request) {
          abortedCalls.push(request)
          return new Promise((resolve) => {
            releaseAborted = resolve
          })
        },
      } as never,
      clock: { now: () => 3_000 },
      signal: aborted.signal,
    })
    for (let spin = 0; spin < 50 && abortedCalls.length === 0; spin += 1) await Promise.resolve()
    expect(abortedCalls).toHaveLength(1)
    aborted.abort()
    releaseAborted!({ outcome: 'resolved', value: validValue(abortedCalls[0]!) })
    expect(await pendingAbort).toEqual({ ok: false, reason: 'invalid-proposal' })
  })

  it('14b refuses confirmed dispatch consumption unless the dispatch resolution provably matches the frozen plan', async () => {
    type Req = { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string; readonly mode: string }
    const authorityPort = authority((request) => granted(request)).port
    const baseCall = {
      toolCallId: 'call_1',
      operationId: 'op_1',
      toolName: 'orders.write',
      toolKind: 'business.command',
      riskLevel: 'R2',
      inputRevision: 1,
      argsSummary: '{}',
      argsDigest: 'b'.repeat(64),
      executionArgs: '{"id":"7"}',
      capabilityRef: 'cap.orders.write',
      capabilityRevision: '1',
      bindingRevision: 'binding-write',
      actualAction: 'orders.write',
      actualTarget: 'orders/7',
      operationStatus: 'ready',
    }
    const approval = (overrides: Record<string, unknown> = {}) => ({
      waitId: 'wait_1',
      operationId: 'op_1',
      kind: 'confirmation',
      inputRevision: 1,
      action: 'orders.write',
      target: 'orders/7',
      normalizedInputDigest: 'b'.repeat(64),
      semantics: 'confirmed-write',
      confirmedBy: 'subject_a',
      capabilityRevision: '1',
      bindingRevision: 'binding-write',
      confirmedAt: 1_000,
      approvalDeadline: 90_000,
      ...overrides,
    })
    const valid = (request: Req) => ({
      capabilityRef: request.capabilityRef,
      revision: request.capabilityRevision,
      preparableFields: ['arguments'],
      confirmationRequired: false,
      requestMapping: { bindingRevision: 'binding-write', normalizedInputDigest: request.inputDigest },
      evidenceRule: { kind: 'operation-result' as const },
    })
    const run = async (
      options: {
        readonly resolver?: unknown
        readonly ctx?: TrustedResourceRequest
        readonly clock?: () => number
        readonly checkCurrent?: () => Promise<boolean>
        readonly deadline?: number
        readonly approval?: unknown
        readonly evidenceRule?: unknown
      } = {}
    ) => {
      const counters: { consume: number; verifyPlan?: unknown; dispatch: number; outcomes: number; executor: number; boundRead: number } = {
        consume: 0,
        dispatch: 0,
        outcomes: 0,
        executor: 0,
        boundRead: 0,
      }
      const summary = await executeLifecycleCalls({
        businessAttemptBindings: legacyReadyPort(),
        ctx: options.ctx ?? (ctx() as never),
        runId: 'run_1',
        clock: { now: options.clock ?? (() => 5_000) },
        authority: authorityPort,
        lifecycle: {
          async consumeWriteDispatch(input: { readonly verifyPlan?: unknown }) {
            counters.consume += 1
            counters.verifyPlan = input.verifyPlan
            return { ok: true as const, value: { newlyConsumed: true, dispatch: { dispatchId: 'dispatch_op_1' } } }
          },
          async recordWriteOutcome() {
            counters.outcomes += 1
            return { ok: true as const, value: { progress: { checkpointRevision: 2, eventSequence: 0 } } }
          },
        } as never,
        executor: {
          async execute() {
            counters.executor += 1
            throw new Error('ordinary must not run')
          },
        },
        confirmedWrite: {
          async dispatch(request: { readonly permission: { readonly attemptId: string } }) {
            counters.dispatch += 1
            return { requestDigest: 'b'.repeat(64), attemptId: request.permission.attemptId, receivedAt: 5_000 }
          },
        },
        boundRead: {
          async readBound() {
            counters.boundRead += 1
            throw new Error('bound read must not run')
          },
        },
        resolver: options.resolver as never,
        batchId: 'batch_1',
        calls: [
          {
            ...baseCall,
            evidenceRule: options.evidenceRule ?? { kind: 'operation-result' },
            approval: options.approval ?? approval(),
          } as never,
        ],
        owner: { instanceId: 'inst_1', epoch: 1 },
        expectedCheckpointRevision: 1,
        ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
        ...(options.checkCurrent === undefined ? {} : { checkCurrent: options.checkCurrent }),
        signal: new AbortController().signal,
      })
      return { summary, counters }
    }
    const resolverReturning = (make: (request: Req) => unknown) => ({
      mode: 'resolver',
      async resolve(request: Req) {
        return { outcome: 'resolved' as const, value: make(request) as never }
      },
    })
    const mutate = (request: Req, patch: (value: Record<string, unknown>) => void): unknown => {
      const value = structuredClone(valid(request)) as unknown as Record<string, unknown>
      patch(value)
      return value
    }

    const ordinary = await run({ resolver: resolverReturning((request) => valid(request)) })
    expect(ordinary.summary.executed).toBe(1)
    expect(ordinary.counters).toMatchObject({ consume: 1, dispatch: 1, outcomes: 1, executor: 0, boundRead: 0 })
    expect(ordinary.counters.verifyPlan).toBeUndefined()

    const bound = await run({
      evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' },
      resolver: resolverReturning((request) => ({
        ...valid(request),
        evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' },
      })),
    })
    expect(bound.summary.executed).toBe(1)
    expect(bound.counters).toMatchObject({ consume: 1, dispatch: 1, outcomes: 1, boundRead: 0 })
    expect(bound.counters.verifyPlan).toMatchObject({
      readCapabilityRef: 'cap.orders.read',
      verificationRevision: 'binding-write',
      boundReadTarget: 'orders/7',
      maxAttempts: 3,
    })

    const rejected: Array<[string, unknown]> = [
      ['outcome missing', { resolve: async () => ({ outcome: 'missing' }) }],
      ['outcome incompatible', { resolve: async () => ({ outcome: 'incompatible', reason: 'revision' }) }],
      [
        'resolver throws',
        {
          resolve: async () => {
            throw new Error('resolver failed')
          },
        },
      ],
      ['capabilityRef drift', resolverReturning((request) => mutate(request, (value) => void (value.capabilityRef = 'cap.other')))],
      ['revision drift', resolverReturning((request) => mutate(request, (value) => void (value.revision = '2')))],
      [
        'frozen binding drift',
        resolverReturning((request) => mutate(request, (value) => void ((value.requestMapping as Record<string, unknown>).bindingRevision = 'binding-other'))),
      ],
      [
        'input digest drift',
        resolverReturning((request) =>
          mutate(request, (value) => void ((value.requestMapping as Record<string, unknown>).normalizedInputDigest = '0'.repeat(64)))
        ),
      ],
      ['evidence rule unknown', resolverReturning((request) => mutate(request, (value) => void (value.evidenceRule = { kind: 'assume-ok' })))],
      ['evidence rule missing', resolverReturning((request) => mutate(request, (value) => void delete value.evidenceRule))],
      ['bound-read without capability', resolverReturning((request) => mutate(request, (value) => void (value.evidenceRule = { kind: 'bound-read' })))],
      ['resolution value not an object', { resolve: async () => ({ outcome: 'resolved', value: undefined }) }],
    ]
    for (const [label, resolver] of rejected) {
      const result = await run({ resolver })
      expect(result.summary.executed, label).toBe(0)
      expect(result.summary.executedOperationIds, label).toEqual([])
      expect(result.counters, label).toMatchObject({ consume: 0, dispatch: 0, outcomes: 0, executor: 0, boundRead: 0 })
      expect(result.counters.verifyPlan, label).toBeUndefined()
    }

    const awaiting = async (options: {
      readonly clock?: () => number
      readonly ctx?: TrustedResourceRequest
      readonly deadline?: number
      readonly approval?: unknown
      readonly checkCurrent?: () => Promise<boolean>
      readonly flip: () => void
    }) => {
      let release: (() => void) | undefined
      let entered = 0
      const pending = run({
        resolver: {
          resolve(request: Req) {
            entered += 1
            return new Promise((resolvePromise) => {
              release = () => resolvePromise({ outcome: 'resolved' as const, value: valid(request) as never })
            })
          },
        },
        ...(options.clock === undefined ? {} : { clock: options.clock }),
        ...(options.ctx === undefined ? {} : { ctx: options.ctx }),
        ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
        ...(options.approval === undefined ? {} : { approval: options.approval }),
        ...(options.checkCurrent === undefined ? {} : { checkCurrent: options.checkCurrent }),
      })
      for (let spin = 0; spin < 50 && entered === 0; spin += 1) await Promise.resolve()
      expect(entered).toBe(1)
      options.flip()
      release?.()
      return await pending
    }
    const expectNoConsume = (result: Awaited<ReturnType<typeof run>>, label: string): void => {
      expect(result.summary.executed, label).toBe(0)
      expect(result.counters, label).toMatchObject({ consume: 0, dispatch: 0, outcomes: 0, executor: 0, boundRead: 0 })
      expect(result.counters.verifyPlan, label).toBeUndefined()
    }

    let now = 5_000
    let current = true
    expectNoConsume(
      await awaiting({
        clock: () => now,
        ctx: ctx({ isCurrent: () => current }),
        flip: () => {
          current = false
        },
      }),
      'authority lost while awaiting'
    )
    let stillCurrent = true
    expectNoConsume(
      await awaiting({
        checkCurrent: async () => stillCurrent,
        flip: () => {
          stillCurrent = false
        },
      }),
      'durable currency lost while awaiting'
    )
    now = 5_000
    expectNoConsume(
      await awaiting({
        clock: () => now,
        approval: approval({ approvalDeadline: 6_000 }),
        flip: () => {
          now = 6_000
        },
      }),
      'approval deadline crossed while awaiting'
    )
    now = 5_000
    expectNoConsume(
      await awaiting({
        clock: () => now,
        flip: () => {
          now = 15_000
        },
      }),
      'proof expired while awaiting'
    )
    now = 5_000
    expectNoConsume(
      await awaiting({
        clock: () => now,
        deadline: 6_000,
        flip: () => {
          now = 6_000
        },
      }),
      'round deadline crossed while awaiting'
    )

    let throwAfterResolve = false
    const throwing = await run({
      ctx: ctx({
        isCurrent: () => {
          if (throwAfterResolve) throw new Error('currency revoked')
          return true
        },
      }),
      resolver: {
        async resolve(request: Req) {
          throwAfterResolve = true
          return { outcome: 'resolved' as const, value: valid(request) as never }
        },
      },
    })
    expectNoConsume(throwing, 'currency check throws after resolution')

    const approvalFact = approval()
    const frozenBefore = JSON.stringify(approvalFact)
    const untouched = await run({ approval: approvalFact, resolver: { resolve: async () => ({ outcome: 'missing' }) } })
    expectNoConsume(untouched, 'refused dispatch keeps the approval fact')
    expect(JSON.stringify(approvalFact)).toBe(frozenBefore)
  })

  it('14b rejects current dispatch rule drift before requesting consumption', async () => {
    type Req = { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string; readonly mode: string }
    const authorityPort = authority((request) => granted(request)).port
    const baseCall = {
      toolCallId: 'call_1',
      operationId: 'op_1',
      toolName: 'orders.write',
      toolKind: 'business.command',
      riskLevel: 'R2',
      inputRevision: 1,
      argsSummary: '{}',
      argsDigest: 'b'.repeat(64),
      executionArgs: '{"id":"7"}',
      capabilityRef: 'cap.orders.write',
      capabilityRevision: '1',
      bindingRevision: 'binding-write',
      actualAction: 'orders.write',
      actualTarget: 'orders/7',
      operationStatus: 'ready',
    }
    const approval = {
      waitId: 'wait_1',
      operationId: 'op_1',
      kind: 'confirmation',
      inputRevision: 1,
      action: 'orders.write',
      target: 'orders/7',
      normalizedInputDigest: 'b'.repeat(64),
      confirmedBy: 'subject_a',
      capabilityRevision: '1',
      bindingRevision: 'binding-write',
      semantics: 'confirmed-write',
      confirmedAt: 1_000,
      approvalDeadline: 90_000,
    }
    const valid = (request: Req, evidenceRule: unknown) => ({
      capabilityRef: request.capabilityRef,
      revision: request.capabilityRevision,
      preparableFields: ['arguments'],
      confirmationRequired: false,
      requestMapping: { bindingRevision: 'binding-write', normalizedInputDigest: request.inputDigest },
      evidenceRule,
    })
    const run = async (options: { readonly rule?: unknown; readonly resolution?: unknown; readonly call?: Record<string, unknown> } = {}) => {
      const counters = { consume: 0, dispatch: 0, outcomes: 0, resolverCalls: 0 }
      let capturedNow: number | undefined
      const summary = await executeLifecycleCalls({
        businessAttemptBindings: legacyReadyPort(),
        ctx: ctx() as never,
        runId: 'run_1',
        clock: { now: () => 5_000 },
        authority: authorityPort,
        lifecycle: {
          async consumeWriteDispatch(input: { readonly now: number }) {
            counters.consume += 1
            capturedNow = input.now
            return { ok: true as const, value: { newlyConsumed: true, dispatch: { dispatchId: 'dispatch_op_1' } } }
          },
          async recordWriteOutcome() {
            counters.outcomes += 1
            return { ok: true as const, value: { progress: { checkpointRevision: 2, eventSequence: 0 } } }
          },
        } as never,
        executor: {
          async execute() {
            throw new Error('ordinary must not run')
          },
        },
        confirmedWrite: {
          async dispatch(request: { readonly permission: { readonly attemptId: string } }) {
            counters.dispatch += 1
            return { requestDigest: 'b'.repeat(64), attemptId: request.permission.attemptId, receivedAt: 5_000 }
          },
        },
        resolver: {
          async resolve(request: Req) {
            counters.resolverCalls += 1
            return options.resolution ?? { outcome: 'resolved' as const, value: valid(request, options.rule ?? { kind: 'operation-result' }) as never }
          },
        } as never,
        batchId: 'batch_1',
        calls: [
          {
            ...baseCall,
            evidenceRule: { kind: 'operation-result' },
            approval,
            ...options.call,
          } as never,
        ],
        owner: { instanceId: 'inst_1', epoch: 1 },
        expectedCheckpointRevision: 1,
        signal: new AbortController().signal,
      })
      return { summary, counters, capturedNow }
    }
    const positive = await run()
    expect(positive.summary.executed).toBe(1)
    expect(positive.counters).toMatchObject({ consume: 1, dispatch: 1, outcomes: 1 })
    expect(positive.capturedNow).toBe(5_000)

    const boundPositive = await run({
      call: { evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' } },
      rule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' },
    })
    expect(boundPositive.summary.executed).toBe(1)
    expect(boundPositive.counters.consume).toBe(1)

    const drifted: Array<[string, Parameters<typeof run>[0]]> = [
      [
        'bound-read downgraded to operation-result',
        { call: { evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' } }, rule: { kind: 'operation-result' } },
      ],
      [
        'operation-result upgraded to bound-read',
        { call: { evidenceRule: { kind: 'operation-result' } }, rule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' } },
      ],
      [
        'same version read capability drift',
        {
          call: { evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' } },
          rule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read2' },
        },
      ],
      ['bound-read blank reference', { call: { evidenceRule: { kind: 'bound-read', readCapabilityRef: ' \t ' } } }],
      ['bound-read without reference', { call: { evidenceRule: { kind: 'bound-read' } } }],
      ['operation-result mixed with read reference', { call: { evidenceRule: { kind: 'operation-result', readCapabilityRef: 'cap.orders.read' } } }],
      ['unknown rule kind', { call: { evidenceRule: { kind: 'assume-ok' } } }],
      ['call rule missing', { call: { evidenceRule: undefined } }],
      ['call digest missing', { call: { argsDigest: undefined } }],
      ['approval digest drift', { call: { argsDigest: 'c'.repeat(64) } }],
      ['approval deadline not finite', { call: { approval: { ...approval, approvalDeadline: Number.NaN } } }],
    ]
    for (const [label, options] of drifted) {
      const result = await run(options)
      expect(result.summary.executed, label).toBe(0)
      expect(result.counters.consume, label).toBe(0)
      expect(result.counters.dispatch, label).toBe(0)
      expect(result.counters.outcomes, label).toBe(0)
    }
  })

  it('14b refuses construction with a missing or malformed resolver', () => {
    const makeDeps = (resolver: unknown, touched: { readonly scans: number; readonly clock: number; readonly outbound: number }) => ({
      sha256Hex,
      businessAttemptBindings: legacyReadyPort(),
      instanceId: 'inst_14b_ctor',
      definitions: [],
      clock: {
        now: () => {
          ;(touched as { clock: number }).clock += 1
          return 1_000
        },
      },
      authority: {
        async authorize() {
          ;(touched as { outbound: number }).outbound += 1
          return { outcome: 'denied' as const, reason: 'none' }
        },
      },
      lifecycle: {
        async readRecoveryPage() {
          ;(touched as { scans: number }).scans += 1
          return { ok: true as const, value: { runs: [], nextAfterRunId: null } }
        },
        async readExpiredWaits() {
          ;(touched as { scans: number }).scans += 1
          return { ok: true as const, value: [] }
        },
      },
      authorization: {},
      scheduler: {},
      interaction: {},
      modelExecution: {},
      operationExecutor: {},
      notifications: {
        async notifyCommitted() {
          ;(touched as { outbound: number }).outbound += 1
        },
      },
      resolver,
    })
    const malformed = [undefined, null, {}, 7, 'resolver', { resolve: 'not-a-function' }]
    for (const resolver of malformed) {
      const touched = { scans: 0, clock: 0, outbound: 0 }
      expect(() => createLifecycleApplication(makeDeps(resolver, touched) as never), String(resolver)).toThrow()
      expect(touched, String(resolver)).toEqual({ scans: 0, clock: 0, outbound: 0 })
    }
    const touched = { scans: 0, clock: 0, outbound: 0 }
    const app = createLifecycleApplication(
      makeDeps(
        {
          async resolve() {
            return { outcome: 'missing' as const }
          },
        },
        touched
      ) as never
    )
    expect(touched).toEqual({ scans: 0, clock: 0, outbound: 0 })
    app.close()
  })

  it('14b refuses first consumption without a valid resolver', async () => {
    const authorityPort = authority((request) => granted(request)).port
    const baseCall = {
      toolCallId: 'call_1',
      operationId: 'op_1',
      toolName: 'orders.write',
      toolKind: 'business.command',
      riskLevel: 'R2',
      inputRevision: 1,
      argsSummary: '{}',
      argsDigest: 'b'.repeat(64),
      executionArgs: '{"id":"7"}',
      capabilityRef: 'cap.orders.write',
      capabilityRevision: '1',
      bindingRevision: 'binding-write',
      evidenceRule: { kind: 'operation-result' },
      actualAction: 'orders.write',
      actualTarget: 'orders/7',
      operationStatus: 'ready',
    }
    const approval = {
      waitId: 'wait_1',
      operationId: 'op_1',
      kind: 'confirmation',
      inputRevision: 1,
      action: 'orders.write',
      target: 'orders/7',
      normalizedInputDigest: 'b'.repeat(64),
      confirmedBy: 'subject_a',
      capabilityRevision: '1',
      bindingRevision: 'binding-write',
      semantics: 'confirmed-write',
      confirmedAt: 1_000,
      approvalDeadline: 90_000,
    }
    const run = async (resolver: unknown) => {
      const counters = { consume: 0, dispatch: 0, outcomes: 0 }
      const summary = await executeLifecycleCalls({
        businessAttemptBindings: legacyReadyPort(),
        ctx: ctx() as never,
        runId: 'run_1',
        clock: { now: () => 5_000 },
        authority: authorityPort,
        lifecycle: {
          async consumeWriteDispatch() {
            counters.consume += 1
            return { ok: true as const, value: { newlyConsumed: true, dispatch: { dispatchId: 'dispatch_op_1' } } }
          },
          async recordWriteOutcome() {
            counters.outcomes += 1
            return { ok: true as const, value: { progress: { checkpointRevision: 2, eventSequence: 0 } } }
          },
        } as never,
        executor: {
          async execute() {
            throw new Error('ordinary must not run')
          },
        },
        confirmedWrite: {
          async dispatch(request: { readonly permission: { readonly attemptId: string } }) {
            counters.dispatch += 1
            return { requestDigest: 'b'.repeat(64), attemptId: request.permission.attemptId, receivedAt: 5_000 }
          },
        },
        resolver: resolver as never,
        batchId: 'batch_1',
        calls: [{ ...baseCall, approval } as never],
        owner: { instanceId: 'inst_1', epoch: 1 },
        expectedCheckpointRevision: 1,
        signal: new AbortController().signal,
      })
      return { summary, counters }
    }
    for (const [label, resolver] of [
      ['resolver missing', undefined],
      ['resolver null', null],
      ['resolver empty object', {}],
      ['resolver not a function', { resolve: 'not-a-function' }],
    ] as const) {
      const result = await run(resolver)
      expect(result.summary.executed, label).toBe(0)
      expect(result.counters, label).toEqual({ consume: 0, dispatch: 0, outcomes: 0 })
    }
    const positive = await run({
      async resolve(request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string }) {
        return {
          outcome: 'resolved' as const,
          value: {
            capabilityRef: request.capabilityRef,
            revision: request.capabilityRevision,
            preparableFields: ['arguments'],
            confirmationRequired: false,
            requestMapping: { bindingRevision: 'binding-write', normalizedInputDigest: request.inputDigest },
            evidenceRule: { kind: 'operation-result' as const },
          },
        }
      },
    })
    expect(positive.summary.executed).toBe(1)
    expect(positive.counters).toMatchObject({ consume: 1, dispatch: 1, outcomes: 1 })
  })

  it('14b uses the consumption timestamp for its last deadline guard', async () => {
    const authorityPort = authority((request) => granted(request)).port
    const baseCall = {
      toolCallId: 'call_1',
      operationId: 'op_1',
      toolName: 'orders.write',
      toolKind: 'business.command',
      riskLevel: 'R2',
      inputRevision: 1,
      argsSummary: '{}',
      argsDigest: 'b'.repeat(64),
      executionArgs: '{"id":"7"}',
      capabilityRef: 'cap.orders.write',
      capabilityRevision: '1',
      bindingRevision: 'binding-write',
      evidenceRule: { kind: 'operation-result' },
      actualAction: 'orders.write',
      actualTarget: 'orders/7',
      operationStatus: 'ready',
    }
    const approval = (approvalDeadline: number) => ({
      waitId: 'wait_1',
      operationId: 'op_1',
      kind: 'confirmation',
      inputRevision: 1,
      action: 'orders.write',
      target: 'orders/7',
      normalizedInputDigest: 'b'.repeat(64),
      confirmedBy: 'subject_a',
      capabilityRevision: '1',
      bindingRevision: 'binding-write',
      semantics: 'confirmed-write',
      confirmedAt: 1_000,
      approvalDeadline,
    })
    const run = async (script: readonly number[], approvalDeadline: number, deadline: number) => {
      let index = 0
      const consumeNows: number[] = []
      const summary = await executeLifecycleCalls({
        businessAttemptBindings: legacyReadyPort(),
        ctx: ctx() as never,
        runId: 'run_1',
        clock: { now: () => script[Math.min(index++, script.length - 1)]! },
        authority: authorityPort,
        lifecycle: {
          async consumeWriteDispatch(input: { readonly now: number }) {
            consumeNows.push(input.now)
            return { ok: true as const, value: { newlyConsumed: true, dispatch: { dispatchId: 'dispatch_op_1' } } }
          },
          async recordWriteOutcome() {
            return { ok: true as const, value: { progress: { checkpointRevision: 2, eventSequence: 0 } } }
          },
        } as never,
        executor: {
          async execute() {
            throw new Error('ordinary must not run')
          },
        },
        confirmedWrite: {
          async dispatch(request: { readonly permission: { readonly attemptId: string } }) {
            return { requestDigest: 'b'.repeat(64), attemptId: request.permission.attemptId, receivedAt: 5_000 }
          },
        },
        resolver: {
          async resolve(request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string }) {
            return {
              outcome: 'resolved' as const,
              value: {
                capabilityRef: request.capabilityRef,
                revision: request.capabilityRevision,
                preparableFields: ['arguments'],
                confirmationRequired: false,
                requestMapping: { bindingRevision: 'binding-write', normalizedInputDigest: request.inputDigest },
                evidenceRule: { kind: 'operation-result' as const },
              },
            }
          },
        } as never,
        batchId: 'batch_1',
        calls: [{ ...baseCall, approval: approval(approvalDeadline) } as never],
        owner: { instanceId: 'inst_1', epoch: 1 },
        expectedCheckpointRevision: 1,
        deadline,
        signal: new AbortController().signal,
      })
      return { summary, consumeNows }
    }
    const positive = await run([5_000], 90_000, 10_000)
    expect(positive.summary.executed).toBe(1)
    expect(positive.consumeNows).toEqual([5_000])

    const crossed = await run([5_000, 5_000, 5_000, 5_000, 6_000, 7_000], 6_000, 10_000)
    expect(crossed.summary.executed).toBe(0)
    expect(crossed.consumeNows).toEqual([])

    const roundCrossed = await run([5_000, 5_000, 5_000, 5_000, 6_000, 7_000], 90_000, 6_000)
    expect(roundCrossed.summary.executed).toBe(0)
    expect(roundCrossed.consumeNows).toEqual([])

    const permissionCrossed = await run([5_000, 5_000, 5_000, 5_000, 15_000, 16_000], 90_000, 100_000)
    expect(permissionCrossed.summary.executed).toBe(0)
    expect(permissionCrossed.consumeNows).toEqual([])
  })

  it('14b rechecks both wait proofs after supplement resolution before committing', async () => {
    type ResolverRequest = {
      readonly capsetRef: string
      readonly capabilityRef: string
      readonly capabilityRevision: string
      readonly mode: string
      readonly inputDigest: string
    }
    const executionArgs = JSON.stringify({ id: '7', note: 'old', _action: 'orders.form', _target: 'cap.form' })
    const argsDigest = 'a'.repeat(64)
    const mergedJson = JSON.stringify({ id: '7', note: '汉字', _action: 'orders.form', _target: 'cap.form', reason: 'A"B' })
    const mergedDigest = createHash('sha256').update(mergedJson, 'utf8').digest('hex')
    const values = { note: '汉字', reason: 'A"B' }
    const definition = {
      toolName: 'orders.form',
      toolKind: 'business.query',
      riskLevel: 'R1',
      capabilityRef: 'cap.form',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-form',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, note: { type: 'string' }, reason: { type: 'string' } },
        required: ['id'],
        additionalProperties: true,
      },
      inputFields: ['note', 'reason'],
    }
    const validResolution = (request: ResolverRequest, rule: unknown = { kind: 'operation-result' }) => ({
      capabilityRef: 'cap.form',
      revision: '1',
      preparableFields: ['arguments'],
      confirmationRequired: false,
      requestMapping: { bindingRevision: 'binding-form', normalizedInputDigest: request.inputDigest },
      evidenceRule: rule,
    })
    const makeHarness = (
      options: {
        readonly openWait?: boolean
        readonly runValidUntil?: number
        readonly waitValidUntil?: number
        readonly deny?: string
        readonly call?: Record<string, unknown>
        readonly resolution?: (request: ResolverRequest) => unknown
        readonly advanceAfterResolve?: (advance: (to: number) => void) => void
        readonly noNextWait?: boolean
      } = {}
    ) => {
      let now = 5_000
      const proofs: Array<{ readonly action: string; readonly target: string; readonly fieldScope?: readonly string[] }> = []
      const resolverCalls: ResolverRequest[] = []
      const resolveCalls: Array<Record<string, unknown>> = []
      const openWaitFact = {
        id: 'wait_1',
        scope,
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        state: 'open',
        inputRevision: 1,
        waitSequence: 1,
        createdAt: 1_000,
        deadline: 50_000,
        formJson: JSON.stringify({ missing: ['note', 'reason'], fields: [] }),
        toolName: 'orders.form',
        toolKind: 'business.query',
        riskLevel: 'R1',
        rawStatus: 'open',
      }
      const pendingCall = {
        batchId: 'batch_1',
        ordinal: 1,
        toolCallId: 'call_1',
        operationId: 'op_1',
        toolName: 'orders.form',
        toolKind: 'business.query',
        riskLevel: 'R1',
        inputRevision: 1,
        argsSummary: '{}',
        argsDigest,
        executionArgs,
        capabilityRef: 'cap.form',
        capabilityRevision: '1',
        bindingRevision: 'binding-form',
        evidenceRule: { kind: 'operation-result' },
        operationStatus: 'awaiting_input',
        ...options.call,
      }
      const state = {
        scope,
        runId: 'run_1',
        conversationId: 'conv_1',
        status: 'waiting',
        checkpointRevision: 2,
        eventSequence: 2,
        openWaits: options.openWait === false ? [] : [openWaitFact],
        calls: [pendingCall],
        batch: { batchId: 'batch_1', assistantEntryId: 'entry_1', assistantText: 'proposal', committed: false },
      }
      const authorityPort: AuthorityPort = {
        async authorize(request) {
          proofs.push({
            action: request.action,
            target: request.target,
            ...(request.fieldScope === undefined ? {} : { fieldScope: request.fieldScope }),
          })
          if (options.deny === request.action) return { outcome: 'denied' as const, reason: 'host-denied' }
          const validUntil =
            request.action === 'run.wait-target.inspect'
              ? (options.runValidUntil ?? 60_000)
              : request.action === 'wait.input'
                ? (options.waitValidUntil ?? 60_000)
                : 60_000
          return {
            outcome: 'granted' as const,
            scope: request.scope,
            validUntil,
            proofRef: `proof_${request.action}_${proofs.length}`,
            fieldScope: request.fieldScope,
          }
        },
      }
      const app = createLifecycleApplication({
        sha256Hex,
        businessAttemptBindings: legacyReadyPort(),
        instanceId: 'inst_14b_submit',
        definitions: [definition],
        clock: { now: () => now },
        authority: authorityPort,
        lifecycle: {
          async readLifecycleRunState() {
            return { ok: true as const, value: state }
          },
          async readWaitProjection() {
            return { ok: true as const, value: { id: 'wait_1', operationId: 'op_1' } }
          },
        } as never,
        interaction: {
          async resolveWait(input: Record<string, unknown>) {
            resolveCalls.push(input)
            return {
              ok: true as const,
              value: {
                wait: openWaitFact,
                run: { id: 'run_1' },
                progress: { checkpointRevision: 3, eventSequence: 3 },
                receipt: {
                  id: 'rcpt_1',
                  scope,
                  commandId: input.commandId,
                  target: { runId: 'run_1', waitId: 'wait_1' },
                  requestDigest: 'f'.repeat(64),
                  committedAt: 6_000,
                },
                event: { id: 'evt_1', scope, runId: 'run_1', sequence: 3, kind: 'input.submitted', committedAt: 6_000 },
                ...(options.noNextWait === true ? {} : { nextWait: { id: 'wait_2', inputRevision: 2 } }),
                wakeScheduler: options.noNextWait === true,
                operationStatus: options.noNextWait === true ? 'ready' : 'awaiting_approval',
              },
            }
          },
        } as never,
        scheduler: {} as never,
        authorization: {} as never,
        modelExecution: {} as never,
        operationExecutor: {} as never,
        resolver: {
          async resolve(request: ResolverRequest) {
            resolverCalls.push(request)
            options.advanceAfterResolve?.((to) => {
              now = to
            })
            if (options.resolution !== undefined) return options.resolution(request)
            return { outcome: 'resolved' as const, value: validResolution(request) }
          },
        } as never,
      })
      const submit = (submitter: Record<string, string> = values) =>
        app.submitWaitInput(ctx() as never, {
          runId: 'run_1' as never,
          waitId: 'wait_1',
          inputVersion: 1,
          values: submitter,
          submittedBy: 'subject_a',
          commandId: 'cmd_submit_1',
        })
      return { app, submit, proofs, resolverCalls, resolveCalls }
    }
    const textEncoderProofs = () => ['command.values', ...I_FIELDS]

    const ok = makeHarness()
    const okResult = await ok.submit()
    expect(okResult.kind).toBe('ok')
    expect(ok.proofs.filter((entry) => entry.action === 'run.wait-target.inspect' || entry.action === 'wait.input')).toEqual([
      { action: 'run.wait-target.inspect', target: '/runs/run_1', fieldScope: ['run.id'] },
      { action: 'wait.input', target: '/runs/run_1/waits/wait_1/input', fieldScope: textEncoderProofs() },
    ])
    expect(ok.resolverCalls).toHaveLength(1)
    expect(ok.resolverCalls[0]).toEqual({
      capsetRef: 'lifecycle',
      capabilityRef: 'cap.form',
      capabilityRevision: '1',
      mode: 'preparation',
      inputDigest: mergedDigest,
    })
    expect(ok.resolveCalls).toHaveLength(1)
    expect(ok.resolveCalls[0]!.submitPreparation).toEqual({
      runProof: { proofRef: 'proof_run.wait-target.inspect_1', validUntil: 60_000 },
      waitProof: { proofRef: 'proof_wait.input_2', validUntil: 60_000 },
      previousInputRevision: 1,
      previousInputDigest: argsDigest,
      previousEvidenceRule: { kind: 'operation-result' },
      nextInputRevision: 2,
      mergedJson,
      nextInputDigest: mergedDigest,
      nextEvidenceRule: { kind: 'operation-result' },
    })
    ok.app.close()

    const deniedRun = makeHarness({ deny: 'run.wait-target.inspect' })
    expect(await deniedRun.submit()).toEqual({ kind: 'not-found', resource: 'run' })
    expect(deniedRun.resolverCalls).toHaveLength(0)
    expect(deniedRun.resolveCalls).toHaveLength(0)
    deniedRun.app.close()

    const deniedWait = makeHarness({ deny: 'wait.input' })
    expect(await deniedWait.submit()).toEqual({ kind: 'not-found', resource: 'wait' })
    expect(deniedWait.resolverCalls).toHaveLength(0)
    expect(deniedWait.resolveCalls).toHaveLength(0)
    deniedWait.app.close()

    const runExpired = makeHarness({
      runValidUntil: 10_000,
      waitValidUntil: 30_000,
      advanceAfterResolve: (advance) => advance(10_000),
    })
    expect(await runExpired.submit()).toEqual({ kind: 'not-found', resource: 'run' })
    expect(runExpired.resolverCalls).toHaveLength(1)
    expect(runExpired.resolveCalls).toHaveLength(0)
    runExpired.app.close()

    const waitExpired = makeHarness({
      runValidUntil: 30_000,
      waitValidUntil: 10_000,
      advanceAfterResolve: (advance) => advance(10_000),
    })
    expect(await waitExpired.submit()).toEqual({ kind: 'not-found', resource: 'wait' })
    expect(waitExpired.resolverCalls).toHaveLength(1)
    expect(waitExpired.resolveCalls).toHaveLength(0)
    waitExpired.app.close()

    const waitDeadline = makeHarness({
      advanceAfterResolve: (advance) => advance(50_000),
    })
    expect(await waitDeadline.submit()).toEqual({ kind: 'conflict', code: 'wait_deadline_expired' })
    expect(waitDeadline.resolverCalls).toHaveLength(1)
    expect(waitDeadline.resolveCalls).toHaveLength(0)
    waitDeadline.app.close()

    const ruleChanged = makeHarness({
      resolution: (request) => ({
        outcome: 'resolved' as const,
        value: validResolution(request, { kind: 'bound-read', readCapabilityRef: 'cap.read' }),
      }),
    })
    expect(await ruleChanged.submit()).toEqual({ kind: 'internal' })
    expect(ruleChanged.resolverCalls).toHaveLength(1)
    expect(ruleChanged.resolveCalls).toHaveLength(0)
    ruleChanged.app.close()

    const bindingDrift = makeHarness({
      resolution: (request) => ({
        outcome: 'resolved' as const,
        value: {
          ...validResolution(request),
          requestMapping: { bindingRevision: 'binding-other', normalizedInputDigest: request.inputDigest },
        },
      }),
    })
    expect(await bindingDrift.submit()).toEqual({ kind: 'internal' })
    expect(bindingDrift.resolveCalls).toHaveLength(0)
    bindingDrift.app.close()

    const resolverMissing = makeHarness({
      resolution: () => ({}),
    })
    expect(await resolverMissing.submit()).toEqual({ kind: 'internal' })
    expect(resolverMissing.resolveCalls).toHaveLength(0)
    resolverMissing.app.close()

    const unknownField = makeHarness()
    expect(await unknownField.submit({ note: 'x', extra: 'y' })).toEqual({ kind: 'conflict', code: 'wait_state_conflict' })
    expect(unknownField.proofs).toHaveLength(2)
    expect(unknownField.resolverCalls).toHaveLength(0)
    expect(unknownField.resolveCalls).toHaveLength(0)
    unknownField.app.close()

    const qualifiedSubmit = makeHarness({ noNextWait: true })
    const qualifiedResult = await qualifiedSubmit.submit()
    expect(qualifiedResult.kind).toBe('ok')
    if (qualifiedResult.kind === 'ok') {
      expect(qualifiedResult.value.kind).toBe('committed')
      expect(qualifiedResult.value.resolve.nextWait).toBeUndefined()
      expect(qualifiedResult.value.wakeScheduler).toBe(true)
    }
    expect(qualifiedSubmit.resolveCalls).toHaveLength(1)
    qualifiedSubmit.app.close()

    const replay = makeHarness({ openWait: false })
    const replayResult = await replay.submit()
    expect(replayResult.kind).toBe('ok')
    expect(replay.proofs).toHaveLength(0)
    expect(replay.resolverCalls).toHaveLength(0)
    expect(replay.resolveCalls).toHaveLength(1)
    expect(replay.resolveCalls[0]!.submitPreparation).toBeUndefined()
    replay.app.close()
  })

  const projectedTestDefinition = (options: { readonly confirmation?: boolean; readonly check?: 'ok' | 'reject-submit' | 'none' } = {}) => {
    const fields = [{ path: 'note', required: true, schema: { type: 'string' } }]
    return {
      fields,
      definition: {
        toolName: 'orders.form',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'cap.form',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-form',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string' }, note: { type: 'string' } },
          required: ['id', 'note'],
          additionalProperties: false,
        },
        ...(options.confirmation === true ? { confirmation: true } : {}),
        ...(options.check === 'none'
          ? {}
          : {
              checkInput: (args: Readonly<Record<string, unknown>>, checkOptions?: { readonly mode?: 'proposal' | 'projected-submit' }) => {
                if (options.check === 'reject-submit' && checkOptions?.mode === 'projected-submit') return { kind: 'invalid' as const }
                if (typeof args.note === 'string' && args.note.length > 0) return { kind: 'valid' as const }
                if (checkOptions?.mode === 'projected-submit') return { kind: 'invalid' as const }
                return { kind: 'missing' as const, form: { missing: ['note'], fields } }
              },
            }),
      },
    }
  }

  const runWaitSubmit = async (options: {
    readonly definition: ReturnType<typeof projectedTestDefinition>['definition']
    readonly fields: readonly unknown[]
    readonly values: Readonly<Record<string, string | number | boolean>>
    readonly confirmationRequired: boolean
  }) => {
    const resolveCalls: Array<Record<string, unknown>> = []
    const state = {
      scope,
      runId: 'run_14c',
      conversationId: 'conv_14c',
      status: 'waiting',
      checkpointRevision: 2,
      eventSequence: 2,
      openWaits: [
        {
          id: 'wait_1',
          scope,
          runId: 'run_14c',
          operationId: 'op_1',
          kind: 'input',
          state: 'open',
          inputRevision: 1,
          waitSequence: 1,
          createdAt: 1_000,
          deadline: 50_000,
          formJson: JSON.stringify({ missing: ['note'], fields: options.fields }),
          toolName: 'orders.form',
          toolKind: 'business.query',
          riskLevel: 'R1',
          rawStatus: 'open',
        },
      ],
      calls: [
        {
          batchId: 'batch_1',
          ordinal: 1,
          toolCallId: 'call_1',
          operationId: 'op_1',
          toolName: 'orders.form',
          toolKind: 'business.query',
          riskLevel: 'R1',
          inputRevision: 1,
          argsSummary: '{}',
          argsDigest: 'a'.repeat(64),
          executionArgs: JSON.stringify({ id: '7', _action: 'orders.form', _target: 'cap.form' }),
          capabilityRef: 'cap.form',
          capabilityRevision: '1',
          bindingRevision: 'binding-form',
          evidenceRule: { kind: 'operation-result' },
          operationStatus: 'awaiting_input',
        },
      ],
      batch: { batchId: 'batch_1', assistantEntryId: 'entry_1', assistantText: 'proposal', committed: false },
    }
    const authorityPort: AuthorityPort = {
      async authorize(request) {
        return {
          outcome: 'granted' as const,
          scope: request.scope,
          validUntil: request.now + 60_000,
          proofRef: 'proof',
          fieldScope: request.fieldScope,
        }
      },
    }
    const app = createLifecycleApplication({
      sha256Hex,
      businessAttemptBindings: legacyReadyPort(),
      instanceId: 'inst_14c_submit',
      definitions: [options.definition] as never,
      clock: { now: () => 5_000 },
      authority: authorityPort,
      lifecycle: {
        async readLifecycleRunState() {
          return { ok: true as const, value: state }
        },
        async readWaitProjection() {
          return { ok: true as const, value: { id: 'wait_1', operationId: 'op_1' } }
        },
      } as never,
      interaction: {
        async resolveWait(input: Record<string, unknown>) {
          resolveCalls.push(input)
          const nextWait = input.nextWait as { readonly kind?: string } | undefined
          return {
            ok: true as const,
            value: {
              wait: state.openWaits[0],
              run: { id: 'run_14c' },
              progress: { checkpointRevision: 3, eventSequence: 3 },
              receipt: {
                id: 'rcpt_1',
                scope,
                commandId: input.commandId,
                target: { runId: 'run_14c', waitId: 'wait_1' },
                requestDigest: 'f'.repeat(64),
                committedAt: 6_000,
              },
              event: { id: 'evt_1', scope, runId: 'run_14c', sequence: 3, kind: 'input.submitted', committedAt: 6_000 },
              ...(nextWait === undefined ? {} : { nextWait }),
              wakeScheduler: nextWait === undefined,
              operationStatus: nextWait === undefined ? 'ready' : 'awaiting_approval',
            },
          }
        },
      } as never,
      scheduler: {} as never,
      authorization: {} as never,
      modelExecution: {} as never,
      operationExecutor: {} as never,
      resolver: {
        async resolve(request: { readonly inputDigest: string }) {
          return {
            outcome: 'resolved' as const,
            value: {
              capabilityRef: 'cap.form',
              revision: '1',
              preparableFields: ['arguments'],
              confirmationRequired: options.confirmationRequired,
              requestMapping: { bindingRevision: 'binding-form', normalizedInputDigest: request.inputDigest },
              evidenceRule: { kind: 'operation-result' as const },
            },
          }
        },
      } as never,
    })
    const result = await app.submitWaitInput(ctx() as never, {
      runId: 'run_14c' as never,
      waitId: 'wait_1',
      inputVersion: 1,
      values: options.values,
      submittedBy: 'subject_a',
      commandId: 'cmd_submit_14c',
    })
    app.close()
    return { result, resolveCalls }
  }

  it('14c fails closed on resolver-only confirmation and keeps explicit input wait deadline', async () => {
    const { definition } = projectedTestDefinition()
    const prepare = async (target: Parameters<typeof prepareProposalCalls>[0]['definitions'][number], confirmationRequired: boolean) => {
      return prepareProposalCalls({
        ctx: ctx(),
        runId: 'run_14c_prepare',
        inputRevision: 1,
        proposal: [{ toolCallId: 'call_14c', toolName: 'orders.form', arguments: { id: '7' } }],
        definitions: [target],
        resolver: {
          async resolve(request: { readonly inputDigest: string }) {
            return {
              outcome: 'resolved' as const,
              value: {
                capabilityRef: 'cap.form',
                revision: '1',
                preparableFields: ['arguments'],
                confirmationRequired,
                requestMapping: { bindingRevision: 'binding-form', normalizedInputDigest: request.inputDigest },
                evidenceRule: { kind: 'operation-result' as const },
              },
            }
          },
        } as never,
        clock: { now: () => 3_000 },
        waitDeadline: 50_000,
      })
    }
    expect(await prepare(definition, true)).toEqual({ ok: false, reason: 'invalid-proposal' })
    const missing = await prepare(definition, false)
    expect(missing.ok).toBe(true)
    if (!missing.ok) throw new Error('expected missing input wait')
    expect(missing.calls[0]!.call.wait?.kind).toBe('input')
    expect(missing.calls[0]!.call.wait?.deadline).toBe(50_000)
    expect((await prepare({ ...definition, confirmation: true }, true)).ok).toBe(true)
  })

  it('14c projected submit honors static or resolver confirmation and rejects missing checker', async () => {
    const resolverOnly = projectedTestDefinition()
    const submitted = await runWaitSubmit({
      definition: resolverOnly.definition,
      fields: resolverOnly.fields,
      values: { note: 'x' },
      confirmationRequired: true,
    })
    expect(submitted.result.kind).toBe('ok')
    if (submitted.result.kind === 'ok') expect(submitted.result.value.operationStatus).toBe('awaiting_approval')
    expect(submitted.resolveCalls[0]!.nextWait).toMatchObject({
      kind: 'confirmation',
      operationId: 'op_1',
      inputRevision: 1,
      deadline: 50_000,
      argsRedacted: { id: '7', note: 'x' },
    })

    const staticOnly = projectedTestDefinition({ confirmation: true })
    const keptStatic = await runWaitSubmit({ definition: staticOnly.definition, fields: staticOnly.fields, values: { note: 'x' }, confirmationRequired: false })
    expect(keptStatic.resolveCalls[0]!.nextWait).toMatchObject({ kind: 'confirmation', operationId: 'op_1', deadline: 50_000 })

    const quietCase = projectedTestDefinition()
    const quiet = await runWaitSubmit({ definition: quietCase.definition, fields: quietCase.fields, values: { note: 'x' }, confirmationRequired: false })
    expect(quiet.result.kind).toBe('ok')
    if (quiet.result.kind === 'ok') expect(quiet.result.value.operationStatus).toBe('ready')
    expect(quiet.resolveCalls[0]!.nextWait).toBeUndefined()

    const noChecker = projectedTestDefinition({ check: 'none' })
    const closed = await runWaitSubmit({ definition: noChecker.definition, fields: noChecker.fields, values: { note: 'x' }, confirmationRequired: false })
    expect(closed.result).toEqual({ kind: 'conflict', code: 'invalid_wait_input' })
    expect(closed.resolveCalls).toHaveLength(0)
  })

  it('14c rejects non-string legacy input and projected submit validation errors without persistence', async () => {
    const legacy = projectedTestDefinition()
    const legacyNumber = await runWaitSubmit({ definition: legacy.definition, fields: [], values: { note: 123 }, confirmationRequired: false })
    expect(legacyNumber.result).toEqual({ kind: 'conflict', code: 'invalid_wait_input' })
    expect(legacyNumber.resolveCalls).toHaveLength(0)
    const legacyBoolean = await runWaitSubmit({ definition: legacy.definition, fields: [], values: { note: true }, confirmationRequired: false })
    expect(legacyBoolean.result).toEqual({ kind: 'conflict', code: 'invalid_wait_input' })
    expect(legacyBoolean.resolveCalls).toHaveLength(0)
    const rejectCheck = projectedTestDefinition({ check: 'reject-submit' })
    const projectedReject = await runWaitSubmit({
      definition: rejectCheck.definition,
      fields: rejectCheck.fields,
      values: { note: 'x' },
      confirmationRequired: false,
    })
    expect(projectedReject.result).toEqual({ kind: 'conflict', code: 'invalid_wait_input' })
    expect(projectedReject.resolveCalls).toHaveLength(0)
  })

  it('15a verification progress keeps checkpoint for unknown and advances determinate results', async () => {
    const now = 1_000
    const baseItem = {
      dispatchId: 'dispatch_15a',
      runId: 'run_15a',
      operationId: 'op_15a',
      inputRevision: 1,
      capabilityRevision: '1',
      bindingRevision: 'b',
      verificationRevision: 'verify-1',
      boundReadTarget: 'orders/7',
      readCapabilityRef: 'cap.read',
      maxAttempts: 2,
      attempts: 0,
      verificationDeadline: 10_000,
      conclusion: 'unknown',
    }
    const activeState = {
      runId: 'run_15a',
      conversationId: 'conv_15a',
      scope,
      status: 'running',
      checkpointRevision: 7,
      eventSequence: 19,
      admissionSequence: 1,
      owner: undefined,
      openWaits: [],
      calls: [],
    }
    const runCase = async (options: { state: 'active' | 'cancelled' | 'missing'; attribution: 'matched' | 'mismatched' }) => {
      const captures: Array<{
        conclusion: string
        matchedOperation: boolean
        nextProgress: { checkpointRevision: number; eventSequence: number }
      }> = []
      const app = createLifecycleApplication({
        sha256Hex,
        businessAttemptBindings: legacyReadyPort(),
        instanceId: 'inst_15a',
        definitions: [],
        clock: { now: () => now },
        authority: {
          async authorize(request) {
            return granted(request)
          },
        },
        lifecycle: {
          async readRecoveryPage() {
            return { ok: true as const, value: { runs: [], nextAfterRunId: null } }
          },
          async readPendingVerificationPage(input: { afterDispatchId?: string }) {
            if (input.afterDispatchId !== undefined) return { ok: true as const, value: [] }
            return { ok: true as const, value: [baseItem] }
          },
          async readLifecycleRunState() {
            if (options.state === 'missing') return { ok: false as const, failure: { kind: 'invalid-precondition', message: 'missing state' } }
            return {
              ok: true as const,
              value: options.state === 'cancelled' ? { ...activeState, status: 'cancelled', checkpointRevision: 4, eventSequence: 3 } : activeState,
            }
          },
          async claimVerificationAttempt(input: {
            scope: TrustedScope
            operationId: string
            dispatchId: string
            verificationRevision: string
            boundReadTarget: string
            permissionRef: string
            deadline: number
            permissionValidUntil: number
            now: number
          }) {
            return {
              ok: true as const,
              value: {
                attempt: {
                  attemptId: 'attempt_15a',
                  scope: input.scope,
                  operationId: input.operationId,
                  dispatchId: input.dispatchId,
                  verificationRevision: input.verificationRevision,
                  attemptNumber: 1,
                  boundReadTarget: input.boundReadTarget,
                  permissionRef: input.permissionRef,
                  deadline: input.deadline,
                  permissionValidUntil: input.permissionValidUntil,
                  claimedAt: input.now,
                },
                receipt: {},
              },
            }
          },
          async recordVerificationEvidence(input: {
            conclusion: string
            matchedOperation: boolean
            nextProgress: { checkpointRevision: number; eventSequence: number }
          }) {
            captures.push({ conclusion: input.conclusion, matchedOperation: input.matchedOperation, nextProgress: input.nextProgress })
            return { ok: false as const, failure: { kind: 'invalid-precondition', message: 'captured' } }
          },
        } as never,
        boundRead: {
          async readBound(request: {
            readonly payloadDigest: string
            readonly originalOperationId: string
            readonly permission: { readonly attemptId: string; readonly dispatchId?: string; readonly target: string }
          }) {
            const baseAttribution = {
              operationId: request.originalOperationId,
              dispatchId: request.permission.dispatchId ?? 'dispatch_15a',
              target: request.permission.target,
              requestDigest: request.payloadDigest,
              serialNumber: 'sn-2',
              priorSerialNumber: 'sn-1',
            }
            return {
              requestDigest: request.payloadDigest,
              attemptId: request.permission.attemptId,
              receivedAt: now,
              responseDigest: 'f'.repeat(64),
              evidenceRef: 'ev-15a',
              attribution: options.attribution === 'matched' ? baseAttribution : { ...baseAttribution, target: 'orders/other' },
            }
          },
        },
        scheduler: {} as never,
        interaction: {} as never,
        authorization: { closeRunContexts() {} } as never,
        modelExecution: {
          async prepare(input: { readonly attemptId: string }) {
            return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
          },
          async startOrResume(input: FakeModelStartInput) {
            const gateFailure = await fakeModelGate(input)
            if (gateFailure !== undefined) return gateFailure
            throw new Error('model must not run in 15a progress test')
          },
          async deliverContinuation() {},
        } as never,
        operationExecutor: {
          async execute() {
            throw new Error('tool must not run in 15a progress test')
          },
        } as never,
        resolver: unexpectedResolver,
      })
      await app.driveFromRecovery(scope)
      app.close()
      return captures
    }
    expect(await runCase({ state: 'active', attribution: 'matched' })).toEqual([
      { conclusion: 'succeeded', matchedOperation: true, nextProgress: { checkpointRevision: 8, eventSequence: 19 } },
    ])
    expect(await runCase({ state: 'active', attribution: 'mismatched' })).toEqual([
      { conclusion: 'unknown', matchedOperation: false, nextProgress: { checkpointRevision: 7, eventSequence: 19 } },
    ])
    expect(await runCase({ state: 'cancelled', attribution: 'matched' })).toEqual([
      { conclusion: 'succeeded', matchedOperation: true, nextProgress: { checkpointRevision: 0, eventSequence: 0 } },
    ])
    expect(await runCase({ state: 'missing', attribution: 'matched' })).toEqual([
      { conclusion: 'succeeded', matchedOperation: true, nextProgress: { checkpointRevision: 0, eventSequence: 0 } },
    ])
  })

  it('12b dual proof shapes: context.read-content and model.request use separate targets and fields on the same Control attempt', async () => {
    const captured = authority((request) => granted(request))
    const request = ctx({ authorizationRef: 'auth-ref' as never })
    const run = 'run/vec?!()*#1'
    const attempt = 'att/vec?!()*#1'
    const contextProof = await authorizeContextReadProof(captured.port, { ctx: request, runId: run, now: 2_000 })
    expect(contextProof.ok).toBe(true)
    expect(captured.calls[0]).toMatchObject({
      purpose: 'model',
      action: 'context.read-content',
      target: '/runs/run%2Fvec%3F%21%28%29%2A%231/context/content',
    })
    expect(captured.calls[0]!.fieldScope).toHaveLength(16)
    expect(captured.calls[0]!.fieldScope).toContain('context.entries')
    expect(captured.calls[0]!.fieldScope).toContain('entry.userSuppliedInputs')
    const values = {
      modelRef: '{"api":"openai-completions","model":"synthetic-model","provider":"synthetic"}',
      contextDigest: 'a'.repeat(64),
      toolCatalogRevision: 'b'.repeat(64),
    }
    const modelProof = await authorizeModelProof(captured.port, {
      ctx: request,
      runId: run,
      attemptId: attempt,
      request: values,
      now: 2_000,
    })
    expect(modelProof.ok).toBe(true)
    expect(captured.calls[1]).toMatchObject({
      purpose: 'model',
      action: 'model.request',
      target: '/runs/run%2Fvec%3F%21%28%29%2A%231/model/attempts/att%2Fvec%3F%21%28%29%2A%231',
      request: values,
    })
    expect(captured.calls[1]!.fieldScope).toEqual(['request.modelRef', 'request.contextDigest', 'request.toolCatalogRevision'])
    for (const value of Object.values(values)) {
      expect(captured.calls[1]!.target).not.toContain(value)
      expect(String(captured.calls[1]!.authorizationRef)).not.toContain(value)
    }
    const partial = authority((candidate) => granted(candidate, { fieldScope: ['request.modelRef'] }))
    expect(await authorizeModelProof(partial.port, { ctx: ctx(), runId: run, attemptId: attempt, request: values, now: 2_000 })).toEqual({
      ok: false,
      reason: 'insufficient-proof',
    })
    const expired = authority((candidate) => granted(candidate, { validUntil: candidate.now }))
    expect(await authorizeModelProof(expired.port, { ctx: ctx(), runId: run, attemptId: attempt, request: values, now: 2_000 })).toEqual({
      ok: false,
      reason: 'insufficient-proof',
    })
    const swapped = authority((candidate) => granted(candidate))
    expect(
      await authorizeModelProof(swapped.port, {
        ctx: ctx(),
        runId: run,
        attemptId: attempt,
        request: { modelRef: values.contextDigest, contextDigest: values.modelRef, toolCatalogRevision: values.toolCatalogRevision },
        now: 2_000,
      })
    ).toEqual({ ok: false, reason: 'invalid-request' })
    expect(swapped.calls).toHaveLength(0)
  })

  it('12b managed current outcomes: verified-succeeded continues once; current unknown/verified-failed/unattributed zero send and zero terminal', async () => {
    for (const outcome of ['unknown', 'verified-failed', 'unattributed-succeeded', 'unattributed-failed'] as const) {
      const state = makeTestState({
        batch: { batchId: 'batch_1', assistantEntryId: 'entry_a', assistantText: '', committed: true },
      })
      const harness = makeTestHarness({
        state,
        body: (input) => ({ ok: true as const, value: managedBodyFor(input, outcome, state) }),
      })
      await harness.app.drive(scope, 'run_1' as never)
      expect(harness.prepareCalls, outcome).toHaveLength(0)
      expect(harness.startCalls, outcome).toHaveLength(0)
      expect(
        harness.authorityCalls.filter((call) => call.action === 'model.request'),
        outcome
      ).toHaveLength(0)
      expect(harness.recordPlans, outcome).toHaveLength(0)
      expect(harness.finalizations, outcome).toHaveLength(0)
      expect(harness.schedulerReleases, outcome).toHaveLength(0)
      expect(harness.notifications, outcome).toHaveLength(0)
      expect(harness.state.owner, outcome).toEqual({ instanceId: 'inst_live', epoch: 1 })
      expect(harness.state.status, outcome).toBe('running')
      expect(harness.state.checkpointRevision, outcome).toBe(2)
      expect(harness.state.eventSequence, outcome).toBe(1)
      harness.app.close()
    }
    const state = makeTestState({
      batch: { batchId: 'batch_1', assistantEntryId: 'entry_a', assistantText: '', committed: true },
    })
    const harness = makeTestHarness({
      state,
      body: (input) => ({ ok: true as const, value: managedBodyFor(input, 'verified-succeeded', state) }),
    })
    await harness.app.drive(scope, 'run_1' as never)
    expect(harness.prepareCalls).toHaveLength(1)
    expect(harness.startCalls).toHaveLength(1)
    expect(harness.authorityCalls.filter((call) => call.action === 'model.request')).toHaveLength(1)
    const prepareContext = harness.prepareCalls[0]!.context as Record<string, unknown>
    const projection = Object.getOwnPropertyDescriptor(prepareContext, '__lodestarManagedContextV1')
    expect(projection).toMatchObject({ enumerable: false, writable: false, configurable: false })
    expect((projection?.value as { kind: string; pairs: unknown[] }).kind).toBe('projection')
    expect((projection?.value as { pairs: Array<{ mode: string; outcome: string }> }).pairs).toEqual([
      expect.objectContaining({ mode: 'current-verified-success', outcome: 'verified-succeeded' }),
    ])
    harness.app.close()
  })

  it('12b prepare stopped and malformed prepared stay private zero send', async () => {
    for (const reason of ['invalid-context', 'invalid-model', 'projection-incomplete'] as const) {
      let prepareCalls = 0
      const harness = makeTestHarness({
        modelOverrides: {
          async prepare() {
            prepareCalls += 1
            return { kind: 'stopped' as const, reason }
          },
        },
      })
      await harness.app.drive(scope, 'run_1' as never)
      expect(prepareCalls, reason).toBe(1)
      expect(
        harness.authorityCalls.filter((call) => call.action === 'model.request'),
        reason
      ).toHaveLength(0)
      expect(harness.startCalls, reason).toHaveLength(0)
      expect(harness.finalizations, reason).toHaveLength(0)
      expect(harness.schedulerReleases, reason).toHaveLength(0)
      expect(harness.notifications, reason).toHaveLength(0)
      expect(harness.state.owner, reason).toBeDefined()
      harness.app.close()
    }
    const malformed = [
      { attemptId: 'wrong', modelRef: 'm', contextDigest: 'a'.repeat(64), toolCatalogRevision: 'b'.repeat(64) },
      { attemptId: 'attempt_run_1_0_0_1', modelRef: '', contextDigest: 'a'.repeat(64), toolCatalogRevision: 'b'.repeat(64) },
      { attemptId: 'attempt_run_1_0_0_1', modelRef: 'm', contextDigest: 'short', toolCatalogRevision: 'b'.repeat(64) },
      { attemptId: 'attempt_run_1_0_0_1', modelRef: 'm', contextDigest: 'a'.repeat(64), toolCatalogRevision: '' },
    ]
    for (const prepared of malformed) {
      let prepareCalls = 0
      const harness = makeTestHarness({
        modelOverrides: {
          async prepare() {
            prepareCalls += 1
            return { kind: 'prepared' as const, prepared }
          },
        },
      })
      await harness.app.drive(scope, 'run_1' as never)
      expect(prepareCalls, prepared.contextDigest).toBe(1)
      expect(
        harness.authorityCalls.filter((call) => call.action === 'model.request'),
        prepared.contextDigest
      ).toHaveLength(0)
      expect(harness.startCalls, prepared.contextDigest).toHaveLength(0)
      expect(harness.finalizations, prepared.contextDigest).toHaveLength(0)
      expect(harness.schedulerReleases, prepared.contextDigest).toHaveLength(0)
      expect(harness.state.owner, prepared.contextDigest).toBeDefined()
      harness.app.close()
    }
  })

  it('12b beforeSend one-shot/values and finalGate sync closure reject without side effects', async () => {
    {
      let duplicate: unknown
      let gateValue: boolean | undefined
      const harness = makeTestHarness({
        modelOverrides: {
          async prepare(input: { attemptId: string }) {
            harness.prepareCalls.push(input as unknown as Record<string, unknown>)
            return { kind: 'prepared' as const, prepared: fakePrepared(input.attemptId) }
          },
          async startOrResume(input: FakeModelStartInput) {
            const values = {
              modelRef: input.prepared.modelRef,
              contextDigest: input.prepared.contextDigest,
              toolCatalogRevision: input.prepared.toolCatalogRevision,
            }
            const first = await input.beforeSend(values)
            duplicate = await input.beforeSend(values)
            if (first.ok && typeof first.finalGate === 'function') {
              harness.setNow(20_000)
              gateValue = first.finalGate()
            }
            return { kind: 'pre-send' as const, reason: 'authority-lost' as const }
          },
        },
      })
      await harness.app.drive(scope, 'run_1' as never)
      expect(duplicate).toEqual({ ok: false, reason: 'authority-lost' })
      expect(gateValue).toBe(false)
      expect(harness.startCalls).toEqual([])
      expect(harness.finalizations).toHaveLength(0)
      expect(harness.schedulerReleases).toHaveLength(0)
      expect(harness.notifications).toHaveLength(0)
      expect(harness.state.owner).toBeDefined()
      harness.app.close()
    }
    for (const scenario of ['wrong-values', 'host-false'] as const) {
      let current = true
      let gate: { ok: boolean; finalGate?: () => boolean } | undefined
      const harness = makeTestHarness({
        current: () => current,
        modelOverrides: {
          async startOrResume(input: FakeModelStartInput) {
            if (scenario === 'host-false') current = false
            gate = await input.beforeSend({
              modelRef: scenario === 'wrong-values' ? 'other' : input.prepared.modelRef,
              contextDigest: input.prepared.contextDigest,
              toolCatalogRevision: input.prepared.toolCatalogRevision,
            })
            return { kind: 'pre-send' as const, reason: 'authority-lost' as const }
          },
        },
      })
      await harness.app.drive(
        scope,
        'run_1' as never,
        harness.ctx(() => current)
      )
      expect(gate, scenario).toEqual({ ok: false, reason: 'authority-lost' })
      expect(harness.finalizations, scenario).toHaveLength(0)
      expect(harness.schedulerReleases, scenario).toHaveLength(0)
      expect(harness.notifications, scenario).toHaveLength(0)
      expect(harness.state.owner, scenario).toBeDefined()
      harness.app.close()
    }
  })

  it('12b context/model proof await fences reject owner/round/P/routes/host/proof changes without send', async () => {
    for (const scenario of ['host', 'owner', 'checkpoint', 'event', 'routes', 'cancel', 'terminal', 'proof'] as const) {
      let current = true
      let release: (() => void) | undefined
      let entered = 0
      let bodyCalls = 0
      const state = makeTestState()
      const harness = makeTestHarness({
        state,
        current: () => current,
        body: () => {
          bodyCalls += 1
          return {
            ok: true as const,
            value: { runId: state.runId, conversationId: state.conversationId, scope: state.scope, throughSequence: 0, lastSequence: 0, entries: [] },
          }
        },
        authority: async (request) => {
          if (request.action === 'context.read-content') {
            entered += 1
            await new Promise<void>((resolve) => {
              release = resolve
            })
          }
          return granted(request)
        },
      })
      const pending = harness.app.drive(
        scope,
        'run_1' as never,
        harness.ctx(() => current)
      )
      while (entered === 0) await new Promise((resolve) => setImmediate(resolve))
      if (scenario === 'host') current = false
      if (scenario === 'owner') state.owner = { instanceId: state.owner!.instanceId, epoch: state.owner!.epoch + 1 }
      if (scenario === 'checkpoint') state.checkpointRevision += 1
      if (scenario === 'event') state.eventSequence += 1
      if (scenario === 'routes') state.routes = [{ path: '/changed' }]
      if (scenario === 'cancel') state.cancelRequestedAt = '2026-01-01T00:00:00.000Z'
      if (scenario === 'terminal') state.status = 'cancelled'
      if (scenario === 'proof') harness.setNow(15_000)
      release?.()
      await pending
      expect(bodyCalls, scenario).toBe(0)
      expect(harness.prepareCalls, scenario).toHaveLength(0)
      expect(harness.startCalls, scenario).toHaveLength(0)
      expect(
        harness.authorityCalls.filter((call) => call.action === 'model.request'),
        scenario
      ).toHaveLength(0)
      expect(harness.finalizations, scenario).toHaveLength(0)
      expect(harness.schedulerReleases, scenario).toHaveLength(0)
      harness.app.close()
    }
    for (const scenario of ['host', 'owner', 'checkpoint', 'event', 'round', 'deadline', 'proof'] as const) {
      let current = true
      let release: (() => void) | undefined
      let entered = 0
      const state = makeTestState(
        scenario === 'round' || scenario === 'deadline'
          ? {
              openRound: {
                id: 'round_1',
                revision: 2,
                status: 'claimed',
                deadline: 7_000,
                firstBlockedAt: 4_000,
                pendingStep: 'model.request',
                checkpointRevision: 2,
              },
            }
          : {}
      )
      const harness = makeTestHarness({
        state,
        current: () => current,
        authority: async (request) => {
          if (request.action === 'model.request') {
            entered += 1
            await new Promise<void>((resolve) => {
              release = resolve
            })
          }
          return granted(request)
        },
      })
      const pending = harness.app.drive(
        scope,
        'run_1' as never,
        harness.ctx(() => current)
      )
      while (entered === 0) await new Promise((resolve) => setImmediate(resolve))
      if (scenario === 'host') current = false
      if (scenario === 'owner') state.owner = { instanceId: state.owner!.instanceId, epoch: state.owner!.epoch + 1 }
      if (scenario === 'checkpoint') state.checkpointRevision += 1
      if (scenario === 'event') state.eventSequence += 1
      if (scenario === 'round') state.openRound = { ...state.openRound!, revision: state.openRound!.revision + 1 }
      if (scenario === 'deadline') harness.setNow(7_000)
      if (scenario === 'proof') harness.setNow(15_000)
      release?.()
      await pending
      expect(harness.startCalls, scenario).toHaveLength(0)
      expect(harness.finalizations, scenario).toHaveLength(0)
      expect(harness.schedulerReleases, scenario).toHaveLength(0)
      expect(harness.notifications, scenario).toHaveLength(0)
      harness.app.close()
    }
  })

  it('12b managed projection history/early-batch rules and source descriptor tamper stay zero send', async () => {
    const historyCases: Array<{
      readonly name: string
      readonly outcome: 'unknown' | 'verified-succeeded' | 'verified-failed' | 'unattributed-succeeded' | 'unattributed-failed'
      readonly options: { pairBatchId?: string; sourceRunId?: string; sourceTerminal?: boolean }
      readonly allowed: boolean
    }> = [
      {
        name: 'cross-run-terminal',
        outcome: 'unknown',
        options: { sourceRunId: 'run_old', sourceTerminal: true, pairBatchId: 'batch_old' },
        allowed: true,
      },
      {
        name: 'cross-run-nonterminal',
        outcome: 'unknown',
        options: { sourceRunId: 'run_old', sourceTerminal: false, pairBatchId: 'batch_old' },
        allowed: false,
      },
      {
        name: 'same-run-early-unknown',
        outcome: 'unknown',
        options: { pairBatchId: 'batch_earlier' },
        allowed: false,
      },
      {
        name: 'same-run-early-confirmed',
        outcome: 'unattributed-succeeded',
        options: { pairBatchId: 'batch_earlier' },
        allowed: true,
      },
      {
        name: 'same-run-early-verified-failed',
        outcome: 'verified-failed',
        options: { pairBatchId: 'batch_earlier' },
        allowed: true,
      },
    ]
    for (const item of historyCases) {
      const state = makeTestState({
        batch: { batchId: 'batch_1', assistantEntryId: 'entry_a', assistantText: '', committed: true },
      })
      const harness = makeTestHarness({
        state,
        body: (input) => ({ ok: true as const, value: managedBodyFor(input, item.outcome, state, item.options) }),
      })
      await harness.app.drive(scope, 'run_1' as never)
      if (item.allowed) {
        expect(harness.prepareCalls, item.name).toHaveLength(1)
        expect(harness.startCalls, item.name).toHaveLength(1)
        const prepareContext = harness.prepareCalls[0]!.context as Record<string, unknown>
        const projection = Object.getOwnPropertyDescriptor(prepareContext, '__lodestarManagedContextV1')
        expect((projection?.value as { kind: string }).kind, item.name).toBe('projection')
        expect((projection?.value as { pairs: Array<{ mode: string; outcome: string }> }).pairs, item.name).toEqual([
          expect.objectContaining({ mode: 'history', outcome: item.outcome }),
        ])
      } else {
        expect(harness.prepareCalls, item.name).toHaveLength(0)
        expect(harness.startCalls, item.name).toHaveLength(0)
        expect(
          harness.authorityCalls.filter((call) => call.action === 'model.request'),
          item.name
        ).toHaveLength(0)
        expect(harness.finalizations, item.name).toHaveLength(0)
        expect(harness.schedulerReleases, item.name).toHaveLength(0)
        expect(harness.notifications, item.name).toHaveLength(0)
        expect(harness.state.owner, item.name).toBeDefined()
      }
      harness.app.close()
    }
    const state = makeTestState({
      batch: { batchId: 'batch_1', assistantEntryId: 'entry_a', assistantText: '', committed: true },
    })
    const base = managedBodyFor(
      { runId: state.runId, conversationId: state.conversationId, attemptId: 'attempt_x', owner: { instanceId: 'inst_live', epoch: 1 }, checkpointRevision: 2 },
      'verified-succeeded',
      state
    )
    const entries = base.entries as readonly unknown[]
    const descriptorBase = {
      v: 1,
      kind: 'source',
      scope: { subjectId: state.scope.subjectId, domainId: state.scope.domainId },
      requestRunId: state.runId,
      conversationId: state.conversationId,
      owner: { instanceId: 'inst_live', epoch: 1 },
      position: { checkpointRevision: 2, eventSequence: 1 },
      throughSequence: 2,
      pairs: [
        {
          sourceRunId: state.runId,
          sourceTerminal: false,
          batchId: 'batch_1',
          assistantEntryId: 'entry_a',
          resultEntryId: 'entry_r',
          ordinal: 1,
          toolCallId: 'tc_1',
          operationId: 'op_1',
          dispatchId: 'dispatch_1',
          outcomeAuditId: 'audit_1',
          outcome: 'verified-succeeded',
        },
      ],
    }
    const freeze = <T>(value: T): T => {
      if (typeof value === 'object' && value !== null) {
        for (const nested of Object.values(value as Record<string, unknown>)) freeze(nested)
        Object.freeze(value)
      }
      return value
    }
    const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
    const rawPairsNotFrozen = clone(descriptorBase)
    Object.freeze(rawPairsNotFrozen.scope)
    Object.freeze(rawPairsNotFrozen.owner)
    Object.freeze(rawPairsNotFrozen.position)
    Object.freeze(rawPairsNotFrozen)
    const variants: Array<{ readonly name: string; readonly descriptor: unknown; readonly property?: PropertyDescriptor }> = [
      { name: 'not-frozen', descriptor: clone(descriptorBase) },
      { name: 'extra-key', descriptor: freeze({ ...clone(descriptorBase), extra: true }) },
      { name: 'wrong-v', descriptor: freeze({ ...clone(descriptorBase), v: 2 }) },
      { name: 'wrong-kind', descriptor: freeze({ ...clone(descriptorBase), kind: 'projection' }) },
      { name: 'wrong-scope', descriptor: freeze({ ...clone(descriptorBase), scope: { subjectId: 'other', domainId: 'domain_a' } }) },
      { name: 'wrong-owner', descriptor: freeze({ ...clone(descriptorBase), owner: { instanceId: 'inst_other', epoch: 1 } }) },
      { name: 'wrong-position', descriptor: freeze({ ...clone(descriptorBase), position: { checkpointRevision: 3, eventSequence: 1 } }) },
      { name: 'wrong-sequence', descriptor: freeze({ ...clone(descriptorBase), throughSequence: 1 }) },
      { name: 'pairs-not-frozen', descriptor: rawPairsNotFrozen },
      { name: 'enumerable', descriptor: freeze(clone(descriptorBase)), property: { enumerable: true, writable: false, configurable: false } },
      { name: 'writable', descriptor: freeze(clone(descriptorBase)), property: { enumerable: false, writable: true, configurable: false } },
      { name: 'configurable', descriptor: freeze(clone(descriptorBase)), property: { enumerable: false, writable: false, configurable: true } },
      {
        name: 'accessor',
        descriptor: undefined,
        property: {
          enumerable: false,
          configurable: false,
          get: () => freeze(clone(descriptorBase)),
        },
      },
    ]
    for (const variant of variants) {
      const harness = makeTestHarness({
        state: makeTestState({
          batch: { batchId: 'batch_1', assistantEntryId: 'entry_a', assistantText: '', committed: true },
        }),
        body: () => {
          const body: Record<string, unknown> = {
            runId: state.runId,
            conversationId: state.conversationId,
            scope: state.scope,
            throughSequence: 2,
            lastSequence: 2,
            entries,
          }
          Object.defineProperty(
            body,
            '__lodestarManagedContextV1',
            variant.property ?? { value: variant.descriptor, writable: false, enumerable: false, configurable: false }
          )
          return { ok: true as const, value: body }
        },
      })
      await harness.app.drive(scope, 'run_1' as never)
      expect(harness.prepareCalls, variant.name).toHaveLength(0)
      expect(harness.startCalls, variant.name).toHaveLength(0)
      expect(
        harness.authorityCalls.filter((call) => call.action === 'model.request'),
        variant.name
      ).toHaveLength(0)
      expect(harness.finalizations, variant.name).toHaveLength(0)
      expect(harness.schedulerReleases, variant.name).toHaveLength(0)
      expect(harness.state.owner, variant.name).toBeDefined()
      harness.app.close()
    }
  })
  it('P02-50 verification cleanup classifies authoritative claim/record facts with attempt and dispatch targets', async () => {
    const now = 1_000
    const baseItem = {
      dispatchId: 'dispatch_cleanup',
      runId: 'run_1',
      operationId: 'op_1',
      inputRevision: 1,
      capabilityRevision: '1',
      bindingRevision: 'b',
      verificationRevision: 'verify-1',
      boundReadTarget: 'orders/7',
      readCapabilityRef: 'cap.read',
      maxAttempts: 3,
      attempts: 0,
      verificationDeadline: 10_000,
      conclusion: 'unknown',
    }
    type DiscardCall = {
      readonly scope: TrustedScope
      readonly runId: string
      readonly dispatchId: string
      readonly target: import('../../src/index.js').BusinessAttemptBindingDiscard | undefined
    }
    const runCase = async (options: {
      readonly item?: Partial<typeof baseItem>
      readonly claimFailure?: { readonly kind: string; readonly message: string }
      readonly attemptNumber?: number
      readonly recordFailure?: { readonly kind: string; readonly message: string }
      readonly readThrows?: boolean
      readonly cleanupLookup?: 'failure' | 'nonterminal' | 'terminal'
    }) => {
      const discards: DiscardCall[] = []
      const item = { ...baseItem, ...(options.item ?? {}) }
      const app = createLifecycleApplication({
        sha256Hex,
        businessAttemptBindings: {
          async acquire() {
            return { kind: 'ready' as const, handle: 'hnd-cleanup' as never, release() {} }
          },
          release() {},
          discardVerification(
            scopeArg: TrustedScope,
            runIdArg: string,
            dispatchIdArg: string,
            target?: import('../../src/index.js').BusinessAttemptBindingDiscard
          ) {
            discards.push({ scope: scopeArg, runId: runIdArg, dispatchId: dispatchIdArg, target })
          },
        },
        instanceId: 'inst_cleanup',
        definitions: [],
        clock: { now: () => now },
        authority: {
          async authorize(request) {
            return granted(request, { validUntil: now + 5_000 })
          },
        },
        lifecycle: {
          async readRecoveryPage() {
            return { ok: true as const, value: { runs: [], nextAfterRunId: null } }
          },
          async readPendingVerificationPage(input: { afterDispatchId?: string }) {
            return { ok: true as const, value: input.afterDispatchId === undefined ? [item] : [] }
          },
          async readLifecycleRunState() {
            return {
              ok: true as const,
              value: {
                runId: 'run_1',
                conversationId: 'conv_1',
                scope,
                status: 'cancelled',
                checkpointRevision: 4,
                eventSequence: 3,
                admissionSequence: 1,
                owner: undefined,
                openWaits: [],
                calls: [{ toolCallId: 'call_1', operationId: 'op_1', resultRef: 'audit_1', conclusion: 'unknown', verifiedLate: false }],
              },
            }
          },
          ...(options.cleanupLookup === undefined
            ? {}
            : {
                async readVerificationCleanupFact() {
                  if (options.cleanupLookup === 'failure') {
                    return {
                      ok: false as const,
                      failure: { kind: 'storage-failure', message: 'synthetic cleanup lookup failure' },
                    }
                  }
                  return {
                    ok: true as const,
                    value: {
                      dispatchId: item.dispatchId,
                      runId: item.runId,
                      operationId: item.operationId,
                      verificationRevision: item.verificationRevision,
                      readCapabilityRef: item.readCapabilityRef,
                      boundReadTarget: item.boundReadTarget,
                      maxAttempts: item.maxAttempts,
                      attempts: options.cleanupLookup === 'terminal' ? item.maxAttempts : 0,
                      verificationDeadline: options.cleanupLookup === 'terminal' ? item.verificationDeadline : 10_000,
                      callConclusion: 'unknown',
                      operationOutcomeKind: 'unknown',
                    },
                  }
                },
              }),
          async claimVerificationAttempt(input: { permissionValidUntil: number; deadline: number; now: number }) {
            if (options.claimFailure !== undefined) return { ok: false as const, failure: options.claimFailure }
            return {
              ok: true as const,
              value: {
                attempt: {
                  attemptId: 'attempt_cleanup',
                  scope,
                  operationId: 'op_1',
                  dispatchId: 'dispatch_cleanup',
                  verificationRevision: 'verify-1',
                  attemptNumber: options.attemptNumber ?? item.attempts + 1,
                  boundReadTarget: 'orders/7',
                  permissionRef: 'proof-1',
                  deadline: input.deadline,
                  permissionValidUntil: input.permissionValidUntil,
                  claimedAt: input.now,
                },
                receipt: {},
              },
            }
          },
          async recordVerificationEvidence(input: { conclusion: string; matchedOperation: boolean }) {
            if (options.recordFailure !== undefined) return { ok: false as const, failure: options.recordFailure }
            return {
              ok: true as const,
              value: { operation: { conclusion: input.matchedOperation ? input.conclusion : 'unknown' } },
            }
          },
        } as never,
        boundRead: {
          async readBound(request: {
            readonly payloadDigest: string
            readonly originalOperationId: string
            readonly permission: { readonly attemptId: string; readonly dispatchId?: string; readonly target: string }
          }) {
            if (options.readThrows === true) throw new Error('bound read failed')
            return {
              requestDigest: request.payloadDigest,
              attemptId: request.permission.attemptId,
              receivedAt: now,
              responseDigest: 'f'.repeat(64),
              evidenceRef: 'ev-cleanup',
              attribution: {
                operationId: request.originalOperationId,
                dispatchId: request.permission.dispatchId ?? 'dispatch_cleanup',
                target: request.permission.target,
                requestDigest: request.payloadDigest,
                serialNumber: 'sn-2',
                priorSerialNumber: 'sn-1',
              },
            }
          },
        },
        scheduler: {} as never,
        interaction: {} as never,
        authorization: { closeRunContexts() {} } as never,
        modelExecution: {} as never,
        operationExecutor: {} as never,
        resolver: unexpectedResolver,
      })
      await app.driveFromRecovery(scope)
      app.close()
      return discards
    }
    expect(await runCase({ claimFailure: { kind: 'invalid-precondition', message: 'verification budget exhausted' } })).toEqual([
      {
        scope,
        runId: 'run_1',
        dispatchId: 'dispatch_cleanup',
        target: { attemptId: 'verify_dispatch_cleanup_1', handle: 'hnd-cleanup', terminateDispatch: true },
      },
    ])
    expect(await runCase({ claimFailure: { kind: 'invalid-precondition', message: 'call already has a determinate conclusion' } })).toHaveLength(1)
    expect(await runCase({ claimFailure: { kind: 'invalid-precondition', message: 'operation result already determined' } })).toHaveLength(1)
    expect(await runCase({ claimFailure: { kind: 'invalid-precondition', message: 'verification plan mismatch' } })).toEqual([])
    expect(await runCase({ claimFailure: { kind: 'deadline-expired', message: 'verification permission expired' } })).toEqual([])
    expect(await runCase({ claimFailure: { kind: 'deadline-expired', message: 'verification plan expired' } })).toEqual([
      {
        scope,
        runId: 'run_1',
        dispatchId: 'dispatch_cleanup',
        target: { attemptId: 'verify_dispatch_cleanup_1', handle: 'hnd-cleanup', terminateDispatch: true },
      },
    ])
    expect(await runCase({ claimFailure: { kind: 'not-found', message: 'dispatch not found' } })).toEqual([
      { scope, runId: 'run_1', dispatchId: 'dispatch_cleanup', target: { attemptId: 'verify_dispatch_cleanup_1', handle: 'hnd-cleanup' } },
    ])
    expect(await runCase({ recordFailure: { kind: 'conflict', message: 'concurrent verification record' } })).toEqual([])
    expect(await runCase({ recordFailure: { kind: 'conflict', message: 'verification evidence conflicts with recorded attempt' } })).toEqual([])
    expect(await runCase({ readThrows: true })).toEqual([])
    expect(await runCase({ item: { verificationDeadline: 500 } })).toEqual([])
    expect(await runCase({ item: { verificationDeadline: 500 }, cleanupLookup: 'failure' })).toEqual([])
    expect(await runCase({ item: { verificationDeadline: 500 }, cleanupLookup: 'nonterminal' })).toEqual([])
    expect(
      await runCase({
        recordFailure: { kind: 'conflict', message: 'concurrent verification record' },
        cleanupLookup: 'nonterminal',
      })
    ).toEqual([])
    expect(
      await runCase({
        recordFailure: { kind: 'conflict', message: 'concurrent verification record' },
        cleanupLookup: 'terminal',
      })
    ).toEqual([
      {
        scope,
        runId: 'run_1',
        dispatchId: 'dispatch_cleanup',
        target: { attemptId: 'verify_dispatch_cleanup_1', handle: 'hnd-cleanup', terminateDispatch: true },
      },
    ])
    expect(await runCase({ recordFailure: { kind: 'conflict', message: 'call already has a determinate result' } })).toEqual([
      {
        scope,
        runId: 'run_1',
        dispatchId: 'dispatch_cleanup',
        target: { attemptId: 'verify_dispatch_cleanup_1', handle: 'hnd-cleanup', terminateDispatch: true },
      },
    ])
    expect(await runCase({ recordFailure: { kind: 'conflict', message: 'operation result is already determined' } })).toHaveLength(1)
    expect(await runCase({ item: { maxAttempts: 1, attempts: 0 }, recordFailure: { kind: 'conflict', message: 'concurrent verification record' } })).toEqual([
      {
        scope,
        runId: 'run_1',
        dispatchId: 'dispatch_cleanup',
        target: { attemptId: 'verify_dispatch_cleanup_1', handle: 'hnd-cleanup', terminateDispatch: true },
      },
    ])
    expect(await runCase({ item: { maxAttempts: 1, attempts: 0 } })).toEqual([
      {
        scope,
        runId: 'run_1',
        dispatchId: 'dispatch_cleanup',
        target: { attemptId: 'verify_dispatch_cleanup_1', handle: 'hnd-cleanup', terminateDispatch: true },
      },
    ])
  })
})

function legacyReadyPort(): import('../../src/index.js').BusinessAttemptBindingPort {
  return {
    async acquire() {
      return { kind: 'ready', handle: 'legacy-ready' as never, release() {} }
    },
    release() {},
  }
}
