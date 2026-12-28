import { describe, expect, it } from 'vitest'
import type { AuthorityDecision, AuthorityRequest, AuthorityPort, ClockPort } from '../../src/ports.js'
import type {
  ConversationDetailProjection,
  ConversationProjection,
  EntryWindow,
  GovernedAccessPersistence,
  GovernedConversationPersistence,
  GovernedInternalReadPersistence,
  GovernedRunReadPersistence,
  RunDetailProjection,
  ScopedEventWindow,
  ScopedRunSnapshot,
  ScopedWaitList,
  GovernedResourceFacts,
} from '../../src/persistence.js'
import { COMPLETE_STREAM_FIELDS, createResourceAccess, encodeTargetSegment, type TrustedResourceRequest } from '../../src/resource-access.js'

const scope = { subjectId: 'user-1', domainId: 'domain-1' }

function decisionFor(request: AuthorityRequest, fields = request.fieldScope ?? []): AuthorityDecision {
  return { outcome: 'granted', scope: request.scope, validUntil: request.now + 60_000, proofRef: 'proof-1', fieldScope: fields }
}

function makeFixture() {
  let now = 1000
  let revoked = false
  const calls: AuthorityRequest[] = []
  let decision: (request: AuthorityRequest) => AuthorityDecision = (request) => decisionFor(request)
  const authority: AuthorityPort = {
    async authorize(request) {
      calls.push(request)
      return decision(request)
    },
  }
  const clock: ClockPort = { now: () => now }
  const projections = {
    conversations: [
      {
        id: 'conv-1',
        title: 'T',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        archivedAt: null,
        pendingApprovalCount: 1,
        pendingInputCount: 2,
      },
    ] as ConversationProjection[],
    detail: {
      id: 'conv-1',
      title: 'T',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      archivedAt: null,
      pendingApprovalCount: 1,
      pendingInputCount: 2,
      activeRunId: null,
    } as ConversationDetailProjection,
    entries: { entries: [], nextAfterSeq: null } as EntryWindow,
    runDetail: {
      run: { id: 'run-1', conversation_id: 'conv-1', actor_id: 'user-1', status: 'queued', last_event_seq: 0 },
      conversationId: 'conv-1',
      waitingCount: 2,
    } as RunDetailProjection,
    snapshot: {
      run: { id: 'run-1', conversation_id: null, actor_id: 'user-1', status: 'queued', last_event_seq: 0 },
      conversationId: 'conv-1',
      waitingCount: 0,
      waits: [],
      lastEventSeq: 0,
      operations: [],
    } as ScopedRunSnapshot,
    waits: { waits: [], lastEventSeq: 0 } as ScopedWaitList,
    events: { events: [], lastEventSeq: 0, terminal: false } as ScopedEventWindow,
  }
  const persistenceCalls: string[] = []
  const access: Pick<GovernedAccessPersistence, 'readResourceAccess'> = {
    async readResourceAccess(input) {
      persistenceCalls.push(`access:${input.target.kind}`)
      const value: GovernedResourceFacts = {
        scope: input.scope,
        admitted: true,
        kind: 'conversation',
        conversation: { id: 'conv-1', binding: { state: 'bound', scope: input.scope }, createdAt: 1, sequence: 0 },
      }
      if (input.target.kind === 'run') {
        return {
          ok: true,
          value: {
            ...value,
            kind: 'run',
            admittedRun: true,
            conversation: { id: 'conv-1', binding: { state: 'bound', scope: input.scope }, createdAt: 1, sequence: 0 },
            run: {
              id: input.target.runId,
              conversationId: 'conv-1',
              scope: input.scope,
              state: 'accepted',
              admissionSequence: 1,
              checkpointRevision: 0,
              createdAt: 1,
            },
          } as GovernedResourceFacts,
        }
      }
      if (input.target.kind === 'wait') {
        return {
          ok: true,
          value: {
            ...value,
            kind: 'wait',
            admittedRun: true,
            conversation: { id: 'conv-1', binding: { state: 'bound', scope: input.scope }, createdAt: 1, sequence: 0 },
            run: {
              id: input.target.runId,
              conversationId: 'conv-1',
              scope: input.scope,
              state: 'accepted',
              admissionSequence: 1,
              checkpointRevision: 0,
              createdAt: 1,
            },
            waitId: input.target.waitId,
            operationId: 'op-1',
          } as GovernedResourceFacts,
        }
      }
      return { ok: true, value }
    },
  }
  const conversations: GovernedConversationPersistence = {
    async listConversations() {
      persistenceCalls.push('list')
      return { ok: true, value: projections.conversations }
    },
    async readConversationDetail() {
      persistenceCalls.push('detail')
      return { ok: true, value: projections.detail }
    },
    async renameConversation(input) {
      persistenceCalls.push('rename')
      return { ok: true, value: { conversationId: input.conversationId, title: input.title } }
    },
    async archiveConversation(input) {
      persistenceCalls.push('archive')
      return input.archived
        ? { ok: true, value: { kind: 'busy' } }
        : { ok: true, value: { kind: 'updated', value: { conversationId: input.conversationId, archivedAt: null } } }
    },
    async readEntries() {
      persistenceCalls.push('entries')
      return { ok: true, value: projections.entries }
    },
  }
  const runs: GovernedRunReadPersistence = {
    async readRunDetail() {
      persistenceCalls.push('runDetail')
      return { ok: true, value: projections.runDetail }
    },
    async listRunWaits() {
      persistenceCalls.push('runWaits')
      return { ok: true, value: projections.waits }
    },
    async readRunSnapshot() {
      persistenceCalls.push('snapshot')
      return { ok: true, value: projections.snapshot }
    },
    async readRunEvents() {
      persistenceCalls.push('events')
      return { ok: true, value: projections.events }
    },
    async checkTransientOperation() {
      persistenceCalls.push('transient')
      return { ok: true, value: true }
    },
  }
  const internal: GovernedInternalReadPersistence = {
    async readCommittedContextInputs(input) {
      persistenceCalls.push('context')
      return { ok: true, value: { runId: input.runId, scope: input.scope, committedEntries: [], lastSequence: 0 } }
    },
    async inspectRecovery(input) {
      persistenceCalls.push('recovery')
      return { ok: true, value: { runId: input.runId, admitted: true } }
    },
  }
  const app = createResourceAccess({ authority, clock, access, conversations, runs, internal })
  const ctx: TrustedResourceRequest = { scope, authorizationRef: 'auth-ref', isCurrent: () => !revoked }
  return {
    app,
    ctx,
    calls,
    persistenceCalls,
    advance: (ms: number) => {
      now += ms
    },
    revoke: () => {
      revoked = true
    },
    setDecision: (fn: (request: AuthorityRequest) => AuthorityDecision) => {
      decision = fn
    },
  }
}

describe('P02-20 control resource access', () => {
  it('requires explicit complete field proofs and target/action/purpose before any persistence read', async () => {
    const f = makeFixture()
    f.setDecision((request) => decisionFor(request, (request.fieldScope ?? []).slice(1)))
    const result = await f.app.listConversations(f.ctx, { includeArchived: false, limit: 10 })
    expect(result.kind).toBe('not-found')
    expect(f.persistenceCalls).toEqual([])
    expect(f.calls[0]).toMatchObject({ purpose: 'read', action: 'conversation.list', target: '/conversations' })
    expect(f.calls[0]?.fieldScope).toEqual(expect.arrayContaining(['list.items', 'conversation.id', 'conversation.pendingWaitCount']))
  })

  it('rejects wrong scope, expiry equal to now, unverifiable and local revocation with zero calls', async () => {
    for (const mutate of [
      (request: AuthorityRequest) => ({
        outcome: 'granted' as const,
        scope: { ...request.scope, domainId: 'other' },
        validUntil: request.now + 10,
        proofRef: 'p',
        fieldScope: request.fieldScope,
      }),
      (request: AuthorityRequest) => ({
        outcome: 'granted' as const,
        scope: request.scope,
        validUntil: request.now,
        proofRef: 'p',
        fieldScope: request.fieldScope,
      }),
      () => ({ outcome: 'unverifiable' as const, reason: 'timeout' }),
      () => ({ outcome: 'denied' as const, reason: 'no' }),
    ]) {
      const f = makeFixture()
      f.setDecision(mutate)
      expect((await f.app.readConversationDetail(f.ctx, 'conv-1')).kind).toBe('not-found')
      expect(f.persistenceCalls).toEqual([])
    }
    const revoked = makeFixture()
    revoked.revoke()
    expect((await revoked.app.listConversations(revoked.ctx, { includeArchived: false, limit: 10 })).kind).toBe('not-found')
    expect(revoked.calls).toEqual([])
  })

  it('encodes target segments with RFC 3986 uppercase percent escapes', async () => {
    const f = makeFixture()
    await f.app.readRunDetail(f.ctx, 'run/with space?x=1')
    expect(f.calls[0]?.target).toBe('/runs/run%2Fwith%20space%3Fx%3D1')
    expect(encodeTargetSegment('a-b._~!')).toBe('a-b._~%21')
  })

  it('reads detail, entries, run detail, snapshot, waits and streams with lease checks', async () => {
    const f = makeFixture()
    expect((await f.app.readConversationDetail(f.ctx, 'conv-1')).kind).toBe('ok')
    const entries = await f.app.authorizeEntries(f.ctx, 'conv-1')
    expect(entries.kind).toBe('ok')
    if (entries.kind === 'ok') {
      expect((await f.app.readEntries(f.ctx, entries.value, { afterSeq: 0, limit: 10 })).kind).toBe('ok')
    }
    const run = await f.app.readRunDetail(f.ctx, 'run-1')
    expect(run.kind).toBe('ok')
    if (run.kind === 'ok') expect(run.value.waitingCount).toBe(2)
    expect((await f.app.readRunSnapshot(f.ctx, 'run-1')).kind).toBe('ok')
    expect((await f.app.listRunWaits(f.ctx, 'run-1')).kind).toBe('ok')
    const stream = await f.app.checkEventStream(f.ctx, 'run-1')
    expect(stream.kind).toBe('ok')
    expect(f.calls.at(-1)?.purpose).toBe('subscribe')
    expect(f.calls.at(-1)?.fieldScope).toEqual(expect.arrayContaining([...COMPLETE_STREAM_FIELDS]))
  })

  it('requires both parent Run and Wait action proofs for wait commands and checks scoped wait facts', async () => {
    const f = makeFixture()
    const result = await f.app.inspectWaitInput(f.ctx, 'run-1', 'wait-1')
    expect(result.kind).toBe('ok')
    expect(f.calls.map((call) => call.action)).toEqual(['run.wait-target.inspect', 'wait.input'])
    expect(f.calls[0]).toMatchObject({ target: '/runs/run-1', fieldScope: ['run.id'] })
    expect(f.calls[1]?.fieldScope).toEqual(expect.arrayContaining(['command.values', 'submission.id']))
    expect(f.persistenceCalls).toContain('access:wait')
  })

  it('maps context to model purpose and recovery to read purpose, never interchangeable', async () => {
    const f = makeFixture()
    expect((await f.app.readCommittedContextInputs(f.ctx, 'run-1')).kind).toBe('ok')
    expect(f.calls.at(-1)).toMatchObject({ purpose: 'model', action: 'context.read', target: '/runs/run-1/context' })
    expect((await f.app.inspectRecovery(f.ctx, 'run-1')).kind).toBe('ok')
    expect(f.calls.at(-1)).toMatchObject({ purpose: 'read', action: 'recovery.inspect', target: '/runs/run-1/recovery' })
  })

  it('authorizes capabilities and maps archive busy without writing', async () => {
    const f = makeFixture()
    expect((await f.app.authorizeCapabilities(f.ctx)).kind).toBe('ok')
    expect((await f.app.archiveConversation(f.ctx, 'conv-1', true)).kind).toBe('busy')
    expect(f.persistenceCalls).toEqual(['archive'])
  })

  it('checks frame-specific delivery proofs and stops on expiry/revocation', async () => {
    const f = makeFixture()
    const stream = await f.app.checkEventStream(f.ctx, 'run-1')
    expect(stream.kind).toBe('ok')
    if (stream.kind !== 'ok') return
    expect((await f.app.authorizeEventDelivery(f.ctx, stream.value, { kind: 'ready' })).kind).toBe('ok')
    expect(f.calls.at(-1)?.fieldScope).toEqual(['ready.v', 'ready.type', 'ready.runId', 'ready.throughSeq', 'ready.terminal'])
    expect((await f.app.authorizeEventDelivery(f.ctx, stream.value, { kind: 'heartbeat' })).kind).toBe('ok')
    expect(f.calls.at(-1)?.fieldScope).toEqual(['heartbeat.comment'])
    expect((await f.app.authorizeEventDelivery(f.ctx, stream.value, { kind: 'persisted', type: 'run.status' })).kind).toBe('ok')
    expect(f.calls.at(-1)?.fieldScope).toEqual(expect.arrayContaining(['event.id', 'payload.run.status.status']))
    f.revoke()
    expect((await f.app.authorizeEventDelivery(f.ctx, stream.value, { kind: 'ready' })).kind).toBe('not-found')
  })

  it('fails a read when the lease expires while persistence is pending', async () => {
    const f = makeFixture()
    let count = 0
    f.setDecision((request) => {
      count += 1
      const decision: AuthorityDecision = {
        outcome: 'granted',
        scope: request.scope,
        validUntil: request.now + 1,
        proofRef: 'p',
        fieldScope: request.fieldScope,
      }
      if (count === 1) queueMicrotask(() => f.advance(2))
      return decision
    })
    const result = await f.app.listConversations(f.ctx, { includeArchived: false, limit: 10 })
    expect(result.kind).not.toBe('ok')
    expect(count).toBeGreaterThan(0)
  })

  it('rejects malformed requests and transient frame extras before authority', async () => {
    const f = makeFixture()
    await expect(f.app.listConversations(undefined as never, { includeArchived: false, limit: 10 })).resolves.toMatchObject({
      kind: 'not-found',
    })
    await expect(f.app.listConversations(f.ctx, undefined as never)).resolves.toEqual({ kind: 'internal' })
    const stream = await f.app.checkEventStream(f.ctx, 'run-1')
    expect(stream.kind).toBe('ok')
    if (stream.kind !== 'ok') return
    const callsBefore = f.calls.length
    expect(
      await f.app.authorizeEventDelivery(f.ctx, stream.value, {
        kind: 'transient',
        type: 'message.delta',
        operationId: 'op-1',
      } as never)
    ).toEqual({ kind: 'internal' })
    expect(
      await f.app.authorizeEventDelivery(f.ctx, stream.value, {
        kind: 'transient',
        type: 'ui.highlight.issued',
        toolCallId: 'tc-1',
      } as never)
    ).toEqual({ kind: 'internal' })
    expect(
      await f.app.authorizeEventDelivery(f.ctx, stream.value, {
        kind: 'transient',
        type: 'message.delta',
        toolCallId: 'tc-1',
      } as never)
    ).toEqual({ kind: 'internal' })
    expect(f.calls.length).toBe(callsBefore)
  })

  it('safely rejects when isCurrent throws on initial, authority-recheck, lease or delivery checks', async () => {
    const makeCtx = (shouldThrow: (call: number) => boolean): { ctx: TrustedResourceRequest; calls: () => number } => {
      let calls = 0
      return {
        ctx: {
          scope,
          authorizationRef: 'auth-ref',
          isCurrent: () => {
            calls += 1
            if (shouldThrow(calls)) throw new Error('isCurrent boom')
            return true
          },
        },
        calls: () => calls,
      }
    }

    const initial = makeFixture()
    const throwingFirst = makeCtx(() => true)
    await expect(initial.app.listConversations(throwingFirst.ctx, { includeArchived: false, limit: 10 })).resolves.toEqual({
      kind: 'not-found',
      resource: 'collection',
    })
    expect(initial.calls).toEqual([])
    expect(initial.persistenceCalls).toEqual([])
    expect(throwingFirst.calls()).toBe(1)

    const second = makeFixture()
    const throwingSecond = makeCtx((call) => call === 2)
    await expect(second.app.listConversations(throwingSecond.ctx, { includeArchived: false, limit: 10 })).resolves.toEqual({
      kind: 'not-found',
      resource: 'collection',
    })
    expect(second.calls).toHaveLength(1)
    expect(second.persistenceCalls).toEqual([])
    expect(throwingSecond.calls()).toBe(2)

    const beforeQuery = makeFixture()
    const throwingLease = makeCtx((call) => call === 3)
    await expect(beforeQuery.app.readConversationDetail(throwingLease.ctx, 'conv-1')).resolves.toEqual({
      kind: 'not-found',
      resource: 'conversation',
    })
    expect(beforeQuery.persistenceCalls).toEqual([])
    expect(throwingLease.calls()).toBe(3)

    const afterQuery = makeFixture()
    const throwingAfterQuery = makeCtx((call) => call === 3)
    await expect(afterQuery.app.listConversations(throwingAfterQuery.ctx, { includeArchived: false, limit: 10 })).resolves.toEqual({
      kind: 'not-found',
      resource: 'collection',
    })
    expect(afterQuery.persistenceCalls).toEqual(['list'])
    expect(throwingAfterQuery.calls()).toBe(3)

    const leaseFixture = makeFixture()
    const leaseCtx = makeCtx((call) => call >= 4)
    const authorized = await leaseFixture.app.authorizeCapabilities(leaseCtx.ctx)
    expect(authorized.kind).toBe('ok')
    if (authorized.kind === 'ok') {
      expect(leaseCtx.calls()).toBe(3)
      expect(() => authorized.lease.isCurrent()).not.toThrow()
      expect(authorized.lease.isCurrent()).toBe(false)
    }

    const deliveryFixture = makeFixture()
    let deliveryThrows = false
    const deliveryCtx: TrustedResourceRequest = {
      scope,
      authorizationRef: 'auth-ref',
      isCurrent: () => {
        if (deliveryThrows) throw new Error('delivery boom')
        return true
      },
    }
    const stream = await deliveryFixture.app.checkEventStream(deliveryCtx, 'run-1')
    expect(stream.kind).toBe('ok')
    if (stream.kind === 'ok') {
      deliveryThrows = true
      await expect(deliveryFixture.app.authorizeEventDelivery(deliveryCtx, stream.value, { kind: 'ready' })).resolves.toEqual({
        kind: 'not-found',
        resource: 'run',
      })
    }

    const getterFixture = makeFixture()
    const getterCtx = {
      scope,
      authorizationRef: 'auth-ref',
      get isCurrent(): () => boolean {
        throw new Error('getter boom')
      },
    } as unknown as TrustedResourceRequest
    await expect(getterFixture.app.listConversations(getterCtx, { includeArchived: false, limit: 10 })).resolves.toEqual({
      kind: 'not-found',
      resource: 'collection',
    })
    expect(getterFixture.calls).toEqual([])
    expect(getterFixture.persistenceCalls).toEqual([])
  })

  it('resolves Wait failures by Run visibility and keeps storage failures internal', async () => {
    const clock: ClockPort = { now: () => 1000 }
    const granted: AuthorityPort = {
      async authorize(request) {
        return decisionFor(request)
      },
    }
    const ctx: TrustedResourceRequest = { scope, authorizationRef: 'auth-ref', isCurrent: () => true }
    const makeApp = (
      mode: 'wait-storage' | 'wait-not-found' | 'run-storage' | 'run-not-found',
      authority: AuthorityPort = granted
    ): { app: ReturnType<typeof createResourceAccess>; accesses: string[] } => {
      const accesses: string[] = []
      const access = {
        async readResourceAccess(input: { scope: typeof scope; target: { kind: string; runId?: string; waitId?: string } }) {
          accesses.push(`${input.target.kind}:${input.target.runId ?? ''}`)
          if (input.target.kind === 'wait') {
            if (mode === 'wait-storage') return { ok: false as const, failure: { kind: 'storage-failure' as const, message: 'wait boom' } }
            return { ok: false as const, failure: { kind: 'not-found' as const, message: 'wait missing' } }
          }
          if (mode === 'run-storage') return { ok: false as const, failure: { kind: 'storage-failure' as const, message: 'run boom' } }
          if (mode === 'run-not-found') return { ok: false as const, failure: { kind: 'not-found' as const, message: 'run missing' } }
          return {
            ok: true as const,
            value: {
              scope: input.scope,
              admitted: true as const,
              kind: 'run' as const,
              admittedRun: true as const,
              conversation: { id: 'conv-1', binding: { state: 'bound' as const, scope: input.scope }, createdAt: 1, sequence: 0 },
              run: {
                id: input.target.runId,
                conversationId: 'conv-1',
                scope: input.scope,
                state: 'accepted' as const,
                admissionSequence: 1,
                checkpointRevision: 0,
                createdAt: 1,
              },
            },
          }
        },
      } as unknown as Pick<GovernedAccessPersistence, 'readResourceAccess'>
      return {
        app: createResourceAccess({
          authority,
          clock,
          access,
          conversations: {} as never,
          runs: {} as never,
          internal: {} as never,
        }),
        accesses,
      }
    }

    const waitStorage = makeApp('wait-storage')
    await expect(waitStorage.app.inspectWaitInput(ctx, 'run-1', 'wait-1')).resolves.toEqual({ kind: 'internal' })
    expect(waitStorage.accesses).toEqual(['wait:run-1'])

    const runStorage = makeApp('run-storage')
    await expect(runStorage.app.inspectWaitDecision(ctx, 'run-1', 'wait-1')).resolves.toEqual({ kind: 'internal' })
    expect(runStorage.accesses).toEqual(['wait:run-1', 'run:run-1'])

    const runMissing = makeApp('run-not-found')
    await expect(runMissing.app.inspectWaitInput(ctx, 'run-1', 'wait-1')).resolves.toEqual({
      kind: 'not-found',
      resource: 'run',
    })
    expect(runMissing.accesses).toEqual(['wait:run-1', 'run:run-1'])

    const waitMissing = makeApp('wait-not-found')
    await expect(waitMissing.app.inspectWaitDecision(ctx, 'run-1', 'wait-1')).resolves.toEqual({
      kind: 'not-found',
      resource: 'wait',
    })
    expect(waitMissing.accesses).toEqual(['wait:run-1', 'run:run-1'])

    const deniedWait: AuthorityPort = {
      async authorize(request) {
        if (request.action === 'wait.input') return { outcome: 'denied', reason: 'denied' }
        return decisionFor(request)
      },
    }
    const deniedInvisible = makeApp('run-not-found', deniedWait)
    await expect(deniedInvisible.app.inspectWaitInput(ctx, 'run-1', 'wait-1')).resolves.toEqual({
      kind: 'not-found',
      resource: 'run',
    })
    expect(deniedInvisible.accesses).toEqual(['run:run-1'])
  })

  it('classifies dynamic Wait failures by the current parent Run proof', async () => {
    const granted: AuthorityPort = {
      async authorize(request) {
        return decisionFor(request)
      },
    }
    const deniedWait: AuthorityPort = {
      async authorize(request) {
        if (request.action === 'wait.input' || request.action === 'wait.decision') return { outcome: 'denied', reason: 'denied' }
        return decisionFor(request)
      },
    }
    const makeContext = (failAt: number | { from?: number; to?: number }, mode: 'false' | 'throw'): { ctx: TrustedResourceRequest; calls: () => number } => {
      let call = 0
      return {
        ctx: {
          scope,
          authorizationRef: 'auth-ref',
          isCurrent: () => {
            call += 1
            const failed =
              typeof failAt === 'number'
                ? call === failAt
                : call >= (failAt.from ?? Number.POSITIVE_INFINITY) && call <= (failAt.to ?? Number.POSITIVE_INFINITY)
            if (failed) {
              if (mode === 'throw') throw new Error('isCurrent boom')
              return false
            }
            return true
          },
        },
        calls: () => call,
      }
    }
    const makeDynamic = (options?: {
      mode?: 'ok' | 'wait-not-found' | 'wait-storage' | 'run-not-found' | 'run-storage'
      authority?: AuthorityPort
      onWaitRead?: () => void
    }) => {
      let now = 1000
      const accesses: string[] = []
      const mode = options?.mode ?? 'ok'
      const access = {
        async readResourceAccess(input: { scope: typeof scope; target: { kind: string; runId?: string; waitId?: string } }) {
          accesses.push(`${input.target.kind}:${input.target.runId ?? ''}`)
          if (input.target.kind === 'wait') {
            if (mode === 'wait-storage') return { ok: false as const, failure: { kind: 'storage-failure' as const, message: 'wait boom' } }
            if (mode === 'wait-not-found') return { ok: false as const, failure: { kind: 'not-found' as const, message: 'wait missing' } }
            options?.onWaitRead?.()
            return {
              ok: true as const,
              value: {
                scope: input.scope,
                admitted: true as const,
                kind: 'wait' as const,
                admittedRun: true as const,
                conversation: { id: 'conv-1', binding: { state: 'bound' as const, scope: input.scope }, createdAt: 1, sequence: 0 },
                run: {
                  id: input.target.runId,
                  conversationId: 'conv-1',
                  scope: input.scope,
                  state: 'accepted' as const,
                  admissionSequence: 1,
                  checkpointRevision: 0,
                  createdAt: 1,
                },
                waitId: input.target.waitId,
                operationId: 'op-1',
              },
            }
          }
          if (mode === 'run-storage') return { ok: false as const, failure: { kind: 'storage-failure' as const, message: 'run boom' } }
          if (mode === 'run-not-found') return { ok: false as const, failure: { kind: 'not-found' as const, message: 'run missing' } }
          return {
            ok: true as const,
            value: {
              scope: input.scope,
              admitted: true as const,
              kind: 'run' as const,
              admittedRun: true as const,
              conversation: { id: 'conv-1', binding: { state: 'bound' as const, scope: input.scope }, createdAt: 1, sequence: 0 },
              run: {
                id: input.target.runId,
                conversationId: 'conv-1',
                scope: input.scope,
                state: 'accepted' as const,
                admissionSequence: 1,
                checkpointRevision: 0,
                createdAt: 1,
              },
            },
          }
        },
      } as unknown as Pick<GovernedAccessPersistence, 'readResourceAccess'>
      return {
        app: createResourceAccess({
          authority: options?.authority ?? granted,
          clock: { now: () => now },
          access,
          conversations: {} as never,
          runs: {} as never,
          internal: {} as never,
        }),
        accesses,
        advance: (ms: number) => {
          now += ms
        },
      }
    }

    for (const method of ['inspectWaitInput', 'inspectWaitDecision'] as const) {
      for (const mode of ['false', 'throw'] as const) {
        for (const failAt of [4, 5]) {
          const f = makeDynamic()
          const dynamic = makeContext(failAt, mode)
          await expect(f.app[method](dynamic.ctx, 'run-1', 'wait-1')).resolves.toEqual({
            kind: 'not-found',
            resource: 'run',
          })
        }
      }
    }

    const visibleDenied = makeDynamic({ authority: deniedWait })
    await expect(visibleDenied.app.inspectWaitInput(makeContext(99, 'false').ctx, 'run-1', 'wait-1')).resolves.toEqual({
      kind: 'not-found',
      resource: 'wait',
    })
    await expect(visibleDenied.app.inspectWaitDecision(makeContext(99, 'false').ctx, 'run-1', 'wait-1')).resolves.toEqual({
      kind: 'not-found',
      resource: 'wait',
    })

    const expiredWaitAuth = makeDynamic({
      authority: {
        async authorize(request) {
          if (request.action === 'wait.input' || request.action === 'wait.decision') expiredWaitAuth.advance(120_000)
          return decisionFor(request)
        },
      },
    })
    await expect(expiredWaitAuth.app.inspectWaitInput(makeContext(99, 'false').ctx, 'run-1', 'wait-1')).resolves.toEqual({
      kind: 'not-found',
      resource: 'run',
    })
    await expect(expiredWaitAuth.app.inspectWaitDecision(makeContext(99, 'false').ctx, 'run-1', 'wait-1')).resolves.toEqual({
      kind: 'not-found',
      resource: 'run',
    })

    const expiredWaitLease = makeDynamic({
      authority: {
        async authorize(request) {
          if (request.action === 'wait.input' || request.action === 'wait.decision') {
            return { ...decisionFor(request), validUntil: request.now + 5 }
          }
          return decisionFor(request)
        },
      },
      onWaitRead: () => expiredWaitLease.advance(10),
    })
    await expect(expiredWaitLease.app.inspectWaitInput(makeContext(99, 'false').ctx, 'run-1', 'wait-1')).resolves.toEqual({
      kind: 'not-found',
      resource: 'wait',
    })
    await expect(expiredWaitLease.app.inspectWaitDecision(makeContext(99, 'false').ctx, 'run-1', 'wait-1')).resolves.toEqual({
      kind: 'not-found',
      resource: 'wait',
    })

    for (const method of ['inspectWaitInput', 'inspectWaitDecision'] as const) {
      for (const mode of ['false', 'throw'] as const) {
        const combined = makeDynamic()
        const dynamic = makeContext({ from: 7 }, mode)
        await expect(combined.app[method](dynamic.ctx, 'run-1', 'wait-1')).resolves.toEqual({
          kind: 'not-found',
          resource: 'run',
        })
      }
    }

    const factsFailed = makeDynamic({ mode: 'wait-not-found' })
    for (const mode of ['false', 'throw'] as const) {
      const dynamic = makeContext(5, mode)
      await expect(factsFailed.app.inspectWaitInput(dynamic.ctx, 'run-1', 'wait-1')).resolves.toEqual({
        kind: 'not-found',
        resource: 'run',
      })
    }
  })

  it('B1 authorizeRunReauthorize field proof allows the resume-credentials command and reply fields', async () => {
    const f = makeFixture()
    const result = await f.app.authorizeRunReauthorize(f.ctx, 'run-1')
    expect(result.kind).toBe('ok')
    expect(f.calls[0]?.fieldScope).toEqual(expect.arrayContaining(['command.kind', 'reply.accepted']))
    expect(f.calls[0]?.fieldScope).toEqual(expect.arrayContaining(['command.blockId', 'command.requestRevision', 'reply.deadline']))
  })
})
