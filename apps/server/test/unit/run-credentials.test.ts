import { describe, expect, it, vi } from 'vitest'

import type { RunId, TrustedScope } from '@eosway/lodestar-control'

import { RunCredentialBindings, bindRunCredential, createRunCredentialBindings } from '../../src/assembly/run-credentials.js'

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
    bindings.onRunTerminal(scope, runId, 'completed')
    expect(bindings.currentCount()).toBe(0)
    expect(await bindings.acquire({ scope, runId, purpose: 'bound-read', attemptId: 'verify-2' as never, dispatchId: 'dispatch-1' as never })).toEqual({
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
