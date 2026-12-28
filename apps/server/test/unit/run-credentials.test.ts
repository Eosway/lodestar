import { describe, expect, it, vi } from 'vitest'

import type { RunId, TrustedScope } from '@eosway/lodestar-control'

import { RunCredentialBindings, bindRunCredential, createRunCredentialBindings } from '../../src/assembly/run-credentials.js'
import { ResumeIdempotencyCache, createResumeIdempotencyCache, directedPrecheck, pendingVerificationWorkable } from '../../src/assembly/resume-credentials.js'

const scope: TrustedScope = { subjectId: 'subject-cred' as never, domainId: 'domain-cred' as never }
const otherScope: TrustedScope = { subjectId: 'subject-other' as never, domainId: 'domain-cred' as never }
const runId = 'run_cred' as RunId
const otherRun = 'run_other' as RunId
const secret = 'Bearer credential-secret-value'

describe('B1 RunCredentialBindings', () => {
  it('bind publishes the current credential, resolves it for an attempt, and advances generation', async () => {
    const bindings = createRunCredentialBindings({ clock: { now: () => 100 } })
    expect(bindings.currentCount()).toBe(0)
    bindings.bind(scope, runId, secret)
    expect(bindings.currentCount()).toBe(1)
    expect(bindings.generationOf(scope, runId)).toBe(1)
    const first = await bindings.acquire({ scope, runId, purpose: 'business-read', attemptId: 'attempt-1' as never, operationId: 'op-1' as never })
    expect(first.kind).toBe('ready')
    if (first.kind !== 'ready') throw new Error('expected ready')
    expect(bindings.resolve({ scope, runId, purpose: 'business-read', attemptId: 'attempt-1' })).toBe(secret)
    expect(bindings.activeHandleCount()).toBe(1)
    first.release()
    first.release()
    expect(bindings.activeHandleCount()).toBe(0)
    bindings.bind(scope, runId, 'Bearer second')
    expect(bindings.generationOf(scope, runId)).toBe(2)
    expect(bindings.currentCount()).toBe(1)
  })

  it('returns deferred when no credential is bound or the credential is suppressed, without throwing', async () => {
    const bindings = new RunCredentialBindings()
    expect(await bindings.acquire({ scope, runId, purpose: 'business-read', attemptId: 'a1' as never })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
    bindings.bind(scope, runId, secret)
    expect(bindings.recordRejection({ scope, runId, purpose: 'business-read', attemptId: 'a1', authorization: secret })).toBe(true)
    expect(bindings.suppressionCount()).toBe(1)
    expect(bindings.isSuppressed({ scope, runId, authorization: secret, purpose: 'business-read' })).toBe(true)
    expect(await bindings.acquire({ scope, runId, purpose: 'business-read', attemptId: 'a1' as never })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
    bindings.bind(scope, runId, 'Bearer new-value')
    const fresh = await bindings.acquire({ scope, runId, purpose: 'business-read', attemptId: 'a2' as never })
    expect(fresh.kind).toBe('ready')
    if (fresh.kind === 'ready') fresh.release()
  })

  it('keeps scopes and runs isolated and supports stage/accept/discard', async () => {
    const bindings = new RunCredentialBindings()
    const stage = bindings.stage(scope, runId, secret)
    expect(stage).toBeDefined()
    expect(bindings.inspect().stages).toBe(1)
    bindings.discard(stage)
    expect(bindings.inspect().stages).toBe(0)
    expect(bindings.accept(stage)).toBe(false)
    const accepted = bindings.stage(scope, runId, secret)
    expect(bindings.accept(accepted)).toBe(true)
    expect(bindings.accept(accepted)).toBe(true)
    bindRunCredential(bindings, otherScope, runId, 'Bearer other-scope')
    bindings.bind(scope, otherRun, 'Bearer other-run')
    expect(await bindings.acquire({ scope, runId, purpose: 'business-read', attemptId: 'a1' as never })).toMatchObject({ kind: 'ready' })
    expect(bindings.currentCount()).toBe(3)
    expect(bindings.resolve({ scope: otherScope, runId, purpose: 'business-read', attemptId: 'a1' })).toBe('Bearer other-scope')
    expect(bindings.resolve({ scope, runId: otherRun, purpose: 'business-read', attemptId: 'a1' })).toBe('Bearer other-run')
  })

  it('withCredential discards on failure and invalidate/onRunTerminal/close clear in-memory state', async () => {
    const logger = { warn: vi.fn() }
    const bindings = createRunCredentialBindings({ logger })
    await expect(
      bindings.withCredential(scope, runId, secret, async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
    expect(bindings.currentCount()).toBe(0)
    expect(bindings.inspect().stages).toBe(0)

    bindings.bind(scope, runId, secret)
    bindings.recordRejection({ scope, runId, authorization: secret, reason: 'rejected' })
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(secret)
    bindings.bind(scope, otherRun, 'Bearer other-secret')
    bindings.invalidate(scope)
    expect(bindings.currentCount()).toBe(0)
    expect(bindings.suppressionCount()).toBe(0)

    bindings.bind(scope, runId, secret)
    const ready = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-1' as never, dispatchId: 'dispatch-1' as never })
    expect(ready.kind).toBe('ready')
    if (ready.kind === 'ready') ready.release()
    bindings.onRunTerminal(scope, runId, 'completed', ['dispatch-1'])
    expect(bindings.currentCount()).toBe(0)
    const next = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-2' as never, dispatchId: 'dispatch-1' as never })
    expect(next.kind).toBe('ready')
    if (next.kind === 'ready') next.release()
    expect(await bindings.acquire({ scope, runId, purpose: 'business-read', attemptId: 'a-after-terminal' as never })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
    bindings.close()
    expect(bindings.inspect()).toMatchObject({ closed: true, currents: 0, snapshots: 0, activeHandles: 0, suppressions: 0, stages: 0 })
    expect(await bindings.acquire({ scope, runId, purpose: 'business-read', attemptId: 'a3' as never })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
  })
})

describe('B1 RunCredentialBindings terminal retention and evidence gaps', () => {
  const dispatch = 'dispatch_terminal_1' as never
  const otherDispatch = 'dispatch_terminal_other' as never

  it('retains accepted read-only verification for a qualified dispatch before its first attempt and across released attempts', async () => {
    const bindings = createRunCredentialBindings({ clock: { now: () => 100 } })
    bindings.bind(scope, runId, secret)
    bindings.bind(scope, otherRun, 'Bearer other-run-secret')
    bindings.onRunTerminal(scope, runId, 'failed', [dispatch])
    expect(bindings.generationOf(scope, runId)).toBe(0)
    expect(bindings.currentCount()).toBe(1)
    expect(bindings.terminalVerifyCount()).toBe(1)

    const first = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-new-1' as never, dispatchId: dispatch })
    expect(first.kind).toBe('ready')
    if (first.kind !== 'ready') throw new Error('expected ready')
    expect(bindings.resolve({ scope, runId, purpose: 'bound-read', attemptId: 'verify-new-1', dispatchId: dispatch })).toBe(secret)
    first.release()
    const second = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-new-2' as never, dispatchId: dispatch })
    expect(second.kind).toBe('ready')
    if (second.kind === 'ready') second.release()

    expect(await bindings.acquire({ scope, runId, purpose: 'confirmed-write', attemptId: 'write-after' as never, dispatchId: dispatch })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
    expect(await bindings.acquire({ scope, runId, purpose: 'business-read', attemptId: 'read-after' as never })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
    expect(await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-other' as never, dispatchId: otherDispatch })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
    expect(await bindings.acquire({ scope: otherScope, runId, purpose: 'bound-read', attemptId: 'verify-other-scope' as never, dispatchId: dispatch })).toEqual(
      {
        kind: 'deferred',
        reason: 'credential-unavailable',
      }
    )
    expect(bindings.terminalVerifyCount()).toBe(1)
    bindings.discardVerification(scope, runId, dispatch as never)
    expect(bindings.terminalVerifyCount()).toBe(0)
    expect(await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-after-discard' as never, dispatchId: dispatch })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
  })

  it('does not clear terminal verification on ordinary release, incomplete unknown, or other-run activity; clears on invalidation/close', async () => {
    const bindings = createRunCredentialBindings()
    bindings.bind(scope, runId, secret)
    bindings.bind(scope, otherRun, 'Bearer other-terminal')
    bindings.onRunTerminal(scope, runId, 'completed', [dispatch])
    bindings.onRunTerminal(scope, otherRun, 'completed', [dispatch])
    const ready = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-release' as never, dispatchId: dispatch })
    expect(ready.kind).toBe('ready')
    if (ready.kind === 'ready') ready.release()
    expect(bindings.terminalVerifyCount()).toBe(2)
    bindings.invalidate(scope, runId)
    expect(await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-invalidated' as never, dispatchId: dispatch })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
    const otherStill = await bindings.acquire({ scope, runId: otherRun, purpose: 'bound-read', attemptId: 'verify-other-run' as never, dispatchId: dispatch })
    expect(otherStill.kind).toBe('ready')
    if (otherStill.kind === 'ready') otherStill.release()
    bindings.invalidate(scope)
    expect(bindings.terminalVerifyCount()).toBe(0)
    bindings.close()
    expect(bindings.inspect()).toMatchObject({ closed: true, terminalVerifications: 0 })
  })

  it('retains suppression for a terminal qualified dispatch but allows a different token generation to verify once', async () => {
    const bindings = createRunCredentialBindings()
    bindings.bind(scope, runId, secret)
    const first = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-reject-1' as never, dispatchId: dispatch })
    expect(first.kind).toBe('ready')
    if (first.kind === 'ready') first.release()
    expect(
      bindings.recordRejection({ scope, runId, purpose: 'bound-read', attemptId: 'verify-reject-1', dispatchId: dispatch as never, authorization: secret })
    ).toBe(true)
    bindings.onRunTerminal(scope, runId, 'failed', [dispatch])
    expect(await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-same-token' as never, dispatchId: dispatch })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
    bindings.bind(scope, runId, 'Bearer different-terminal-token')
    const fresh = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-new-token' as never, dispatchId: dispatch })
    expect(fresh.kind).toBe('ready')
    if (fresh.kind === 'ready') fresh.release()
  })

  it('suppression keys are scoped to fingerprint and attempt release does not affect other attempts', async () => {
    const bindings = createRunCredentialBindings()
    bindings.bind(scope, runId, secret)
    const a = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-A' as never, dispatchId: dispatch })
    expect(a.kind).toBe('ready')
    if (a.kind === 'ready') {
      a.release()
      a.release()
    }
    expect(bindings.activeHandleCount()).toBe(0)
    const b = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-B' as never, dispatchId: dispatch })
    expect(b.kind).toBe('ready')
    if (b.kind === 'ready') b.release()
    bindings.recordRejection({ scope, runId, purpose: 'bound-read', attemptId: 'verify-A', dispatchId: dispatch as never, authorization: secret })
    expect(bindings.isSuppressed({ scope, runId, purpose: 'bound-read', dispatchId: dispatch as never, authorization: secret })).toBe(true)
    bindings.bind(scope, runId, secret)
    expect(await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-same-value-new-gen' as never, dispatchId: dispatch })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
    bindings.bind(scope, runId, 'Bearer new-generation-value')
    const fresh = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-different-value' as never, dispatchId: dispatch })
    expect(fresh.kind).toBe('ready')
    if (fresh.kind === 'ready') fresh.release()
  })

  it('late rejection is scoped to the old attempt and logger output never contains token or digest', async () => {
    const logger = { warn: vi.fn() }
    const bindings = createRunCredentialBindings({ logger })
    bindings.bind(scope, runId, secret)
    const old = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-late-old' as never, dispatchId: dispatch })
    if (old.kind === 'ready') old.release()
    bindings.recordRejection({ scope, runId, purpose: 'bound-read', attemptId: 'verify-late-old', dispatchId: dispatch as never })
    expect(logger.warn).toHaveBeenCalledTimes(1)
    const printed = JSON.stringify(logger.warn.mock.calls)
    expect(printed).not.toContain(secret)
    expect(printed).not.toMatch(/[0-9a-f]{64}/)
    bindings.bind(scope, runId, 'Bearer fresh-late-token')
    const fresh = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-late-new' as never, dispatchId: dispatch })
    expect(fresh.kind).toBe('ready')
    if (fresh.kind === 'ready') fresh.release()
    expect(JSON.stringify(bindings.inspect())).not.toContain(secret)
  })

  it('close releases active handles and clears suppression/binding state', async () => {
    const bindings = createRunCredentialBindings()
    bindings.bind(scope, runId, secret)
    const ready = await bindings.acquire({ scope, runId, purpose: 'business-read', attemptId: 'handle-close' as never })
    expect(ready.kind).toBe('ready')
    bindings.recordRejection({ scope, runId, purpose: 'business-read', attemptId: 'handle-close', authorization: secret })
    expect(bindings.activeHandleCount()).toBe(1)
    expect(bindings.suppressionCount()).toBe(1)
    bindings.close()
    expect(bindings.inspect()).toMatchObject({ closed: true, currents: 0, snapshots: 0, activeHandles: 0, suppressions: 0, terminalVerifications: 0 })
  })

  it('resume idempotency cache enforces 10 minute TTL, capacity 1024 eviction, and restart miss', () => {
    let now = 1_000
    const cache: ResumeIdempotencyCache = createResumeIdempotencyCache({ now: () => now })
    cache.set(scope, runId, 'resume-credentials', 'key-a', { runId, accepted: true })
    now += 599_999
    expect(cache.get(scope, runId, 'resume-credentials', 'key-a')).toMatchObject({ runId, accepted: true })
    now += 1
    expect(cache.get(scope, runId, 'resume-credentials', 'key-a')).toBeUndefined()
    cache.set(scope, runId, 'resume-credentials', 'key-b', { runId, accepted: true })
    const restarted = createResumeIdempotencyCache({ now: () => now })
    expect(restarted.get(scope, runId, 'resume-credentials', 'key-b')).toBeUndefined()
    for (let index = 0; index < 1024; index += 1) {
      cache.set(scope, runId, 'resume-credentials', `cap-${index}`, { runId, accepted: true })
    }
    expect(cache.size()).toBe(1024)
    cache.set(scope, runId, 'resume-credentials', 'cap-overflow', { runId, accepted: true })
    expect(cache.size()).toBe(1024)
    expect(cache.get(scope, runId, 'resume-credentials', 'key-b')).toBeUndefined()
    expect(cache.get(scope, runId, 'resume-credentials', 'cap-overflow')).toBeDefined()
  })

  it('directed precheck distinguishes no-work, verify-only, expired deadline and exhausted attempts', async () => {
    const now = 10_000
    const baseState = {
      runId,
      conversationId: 'conv_precheck',
      scope,
      status: 'completed',
      checkpointRevision: 2,
      eventSequence: 1,
      admissionSequence: 1,
      owner: undefined,
      openWaits: [],
      calls: [],
    }
    const page = (items: readonly Record<string, unknown>[]) => ({ ok: true as const, value: items })
    const lifecycle = (items: readonly Record<string, unknown>[]) =>
      ({
        async readLifecycleRunState() {
          return { ok: true as const, value: baseState }
        },
        async readPendingVerificationPage() {
          return page(items)
        },
      }) as never
    const fact = {
      dispatchId: dispatch,
      runId,
      operationId: 'op-precheck',
      inputRevision: 1,
      capabilityRevision: 'cap-rev',
      bindingRevision: 'binding-rev',
      verificationRevision: 'verify-rev',
      boundReadTarget: '/device',
      readCapabilityRef: 'device.list',
      maxAttempts: 3,
      attempts: 0,
      verificationDeadline: now + 60_000,
    }
    expect(await directedPrecheck({ lifecycle: lifecycle([]), clock: { now: () => now }, scope, runId })).toEqual({
      kind: 'not-resumable',
      reason: 'terminal-no-verify',
    })
    expect(await directedPrecheck({ lifecycle: lifecycle([fact]), clock: { now: () => now }, scope, runId })).toEqual({
      kind: 'eligible',
      reason: 'verify',
      verifyDispatches: [dispatch],
    })
    expect(pendingVerificationWorkable(fact as never, now + 60_000)).toBe(false)
    expect(pendingVerificationWorkable({ ...fact, attempts: 3 } as never, now)).toBe(false)
    expect(pendingVerificationWorkable(fact as never, now)).toBe(true)
    expect(
      await directedPrecheck({
        lifecycle: lifecycle([{ ...fact, runId: otherRun }]),
        clock: { now: () => now },
        scope,
        runId,
      })
    ).toEqual({ kind: 'not-resumable', reason: 'terminal-no-verify' })
    expect(
      await directedPrecheck({
        lifecycle: lifecycle([{ ...fact, attempts: 3 }]),
        clock: { now: () => now },
        scope,
        runId,
      })
    ).toEqual({ kind: 'not-resumable', reason: 'terminal-no-verify' })
  })

  it('repeated terminal notifications preserve an existing qualified terminal grant and discard only the named dispatch', async () => {
    const bindings = createRunCredentialBindings()
    bindings.bind(scope, runId, secret)
    bindings.onRunTerminal(scope, runId, 'cancelled', [dispatch, otherDispatch])
    expect(bindings.terminalVerifyCount()).toBe(2)
    bindings.onRunTerminal(scope, runId, 'cancelled', [dispatch, otherDispatch])
    expect(bindings.terminalVerifyCount()).toBe(2)
    bindings.discardVerification(scope, runId, dispatch as never)
    expect(bindings.terminalVerifyCount()).toBe(1)
    expect(await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-discarded' as never, dispatchId: dispatch })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
    const other = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-other' as never, dispatchId: otherDispatch })
    expect(other.kind).toBe('ready')
    if (other.kind === 'ready') other.release()
    bindings.onRunTerminal(scope, runId, 'cancelled', [otherDispatch])
    expect(bindings.terminalVerifyCount()).toBe(1)
    bindings.onRunTerminal(scope, runId, 'cancelled', [])
    expect(bindings.terminalVerifyCount()).toBe(0)
    expect(bindings.currentCount()).toBe(0)
  })
  it('late old-attempt cleanup preserves a rotated token in-flight handle, grant, and suppression across a barrier', async () => {
    const bindings = createRunCredentialBindings()
    bindings.bind(scope, runId, secret)
    const old = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-old' as never, dispatchId: dispatch })
    expect(old.kind).toBe('ready')
    if (old.kind !== 'ready') throw new Error('expected old ready')
    const oldHandle = old.handle
    old.release()
    bindings.recordRejection({ scope, runId, purpose: 'bound-read', attemptId: 'verify-old', dispatchId: dispatch as never, authorization: secret })
    bindings.onRunTerminal(scope, runId, 'failed', [dispatch])
    expect(bindings.terminalVerifyCount()).toBe(1)
    bindings.bind(scope, runId, 'Bearer rotated-late-token')
    const fresh = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-new' as never, dispatchId: dispatch })
    expect(fresh.kind).toBe('ready')
    if (fresh.kind !== 'ready') throw new Error('expected fresh ready')
    bindings.recordRejection({
      scope,
      runId,
      purpose: 'bound-read',
      attemptId: 'verify-new',
      dispatchId: dispatch as never,
      authorization: 'Bearer rotated-late-token',
    })
    const suppressionsBefore = bindings.suppressionCount()
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })
    const oldCleanup = barrier.then(() =>
      bindings.discardVerification(scope, runId, dispatch as never, { attemptId: 'verify-old' as never, handle: oldHandle })
    )
    releaseBarrier()
    await oldCleanup
    expect(bindings.activeHandleCount()).toBe(1)
    expect(bindings.terminalVerifyCount()).toBe(1)
    expect(bindings.suppressionCount()).toBe(suppressionsBefore - 1)
    expect(
      bindings.isSuppressed({
        scope,
        runId,
        purpose: 'bound-read',
        dispatchId: dispatch as never,
        authorization: 'Bearer rotated-late-token',
      })
    ).toBe(true)
    fresh.release()
    expect(bindings.activeHandleCount()).toBe(0)
    expect(
      await bindings.acquire({
        scope,
        runId,
        purpose: 'bound-read',
        attemptId: 'verify-new-2' as never,
        dispatchId: dispatch,
      })
    ).toEqual({ kind: 'deferred', reason: 'credential-unavailable' })
    bindings.bind(scope, runId, 'Bearer third-token')
    const afterRelease = await bindings.acquire({
      scope,
      runId,
      purpose: 'bound-read',
      attemptId: 'verify-new-3' as never,
      dispatchId: dispatch,
    })
    expect(afterRelease.kind).toBe('ready')
    if (afterRelease.kind === 'ready') afterRelease.release()
  })

  it('dispatch-level retirement clears grant and suppressions but leaves an in-flight handle releasable in order', async () => {
    const bindings = createRunCredentialBindings()
    bindings.bind(scope, runId, secret)
    bindings.onRunTerminal(scope, runId, 'failed', [dispatch])
    const active = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-inflight' as never, dispatchId: dispatch })
    expect(active.kind).toBe('ready')
    if (active.kind !== 'ready') throw new Error('expected active ready')
    bindings.recordRejection({
      scope,
      runId,
      purpose: 'bound-read',
      attemptId: 'verify-inflight',
      dispatchId: dispatch as never,
      authorization: secret,
    })
    expect(bindings.terminalVerifyCount()).toBe(1)
    expect(bindings.suppressionCount()).toBe(1)
    expect(bindings.activeHandleCount()).toBe(1)
    bindings.discardVerification(scope, runId, dispatch as never, { terminateDispatch: true })
    expect(bindings.terminalVerifyCount()).toBe(0)
    expect(bindings.suppressionCount()).toBe(0)
    expect(bindings.activeHandleCount()).toBe(1)
    expect(
      await bindings.acquire({
        scope,
        runId,
        purpose: 'bound-read',
        attemptId: 'verify-after-retire' as never,
        dispatchId: dispatch,
      })
    ).toEqual({ kind: 'deferred', reason: 'credential-unavailable' })
    active.release()
    expect(bindings.activeHandleCount()).toBe(0)
    expect(
      await bindings.acquire({
        scope,
        runId,
        purpose: 'bound-read',
        attemptId: 'verify-after-release' as never,
        dispatchId: dispatch,
      })
    ).toEqual({ kind: 'deferred', reason: 'credential-unavailable' })
  })

  it('captured cleanup references do not retire a rotated grant, handle, or suppression created while a lookup was in flight', async () => {
    const bindings = createRunCredentialBindings()
    bindings.bind(scope, runId, secret)
    bindings.onRunTerminal(scope, runId, 'failed', [dispatch])
    const captured = bindings.verificationCleanupReferences()
    expect(captured).toHaveLength(1)
    bindings.bind(scope, runId, 'Bearer rotation-after-capture')
    bindings.onRunTerminal(scope, runId, 'failed', [dispatch])
    const fresh = await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-after-capture' as never, dispatchId: dispatch })
    expect(fresh.kind).toBe('ready')
    if (fresh.kind !== 'ready') throw new Error('expected fresh ready')
    bindings.recordRejection({
      scope,
      runId,
      purpose: 'bound-read',
      attemptId: 'verify-after-capture',
      dispatchId: dispatch as never,
      authorization: 'Bearer rotation-after-capture',
    })
    expect(bindings.terminalVerifyCount()).toBe(1)
    expect(bindings.suppressionCount()).toBe(1)
    expect(bindings.activeHandleCount()).toBe(1)
    const retired = bindings.retireVerificationCleanupReferences(scope, runId, dispatch as never, captured)
    expect(retired).toBe(false)
    expect(bindings.terminalVerifyCount()).toBe(1)
    expect(bindings.suppressionCount()).toBe(1)
    expect(bindings.activeHandleCount()).toBe(1)
    expect(
      await bindings.acquire({
        scope,
        runId,
        purpose: 'bound-read',
        attemptId: 'verify-new-attempt' as never,
        dispatchId: dispatch,
      })
    ).toEqual({ kind: 'deferred', reason: 'credential-unavailable' })
    fresh.release()
    expect(bindings.activeHandleCount()).toBe(0)
    bindings.bind(scope, runId, 'Bearer ordinary-current-after-capture')
    expect(bindings.currentCount()).toBe(1)
    bindings.discardVerification(scope, runId, dispatch as never, { terminateDispatch: true })
    expect(bindings.currentCount()).toBe(1)
  })
})
