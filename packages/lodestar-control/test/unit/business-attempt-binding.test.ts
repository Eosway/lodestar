import { describe, expect, it, vi } from 'vitest'

import {
  ControlConfigurationError,
  type AuthorityPort,
  type BusinessAttemptBindingPort,
  type TrustedResourceRequest,
  type TrustedScope,
} from '../../src/index.js'
import { executeLifecycleCalls } from '../../src/capability/execution.js'

const scope: TrustedScope = { subjectId: 'subject_b1' as never, domainId: 'domain_b1' as never }

function ctx(overrides: Partial<TrustedResourceRequest> = {}): TrustedResourceRequest {
  return { scope, authorizationRef: 'req-b1' as never, isCurrent: () => true, ...overrides }
}

function grantedAuthority(): AuthorityPort {
  return {
    async authorize(request) {
      return {
        outcome: 'granted',
        scope: request.scope,
        validUntil: request.now + 10_000,
        proofRef: 'proof-b1',
        fieldScope: request.fieldScope,
      }
    },
  }
}

function readyCall() {
  return {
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
    operationStatus: 'ready' as const,
  }
}

function input(overrides: {
  readonly bindingPort?: BusinessAttemptBindingPort
  readonly lifecycle?: Record<string, unknown>
  readonly executor?: { execute: ReturnType<typeof vi.fn> }
  readonly releaseRun?: ReturnType<typeof vi.fn>
}) {
  return {
    ctx: ctx() as never,
    runId: 'run_1',
    clock: { now: () => 5_000 },
    authority: grantedAuthority(),
    lifecycle: (overrides.lifecycle ?? {
      async beginCallExecution() {
        return { ok: true as const, value: undefined }
      },
      async recordOrdinaryResult() {
        return { ok: true as const, value: { progress: { checkpointRevision: 2, eventSequence: 0 } } }
      },
      async releaseRun() {
        return { ok: true as const, value: {} }
      },
    }) as never,
    executor: (overrides.executor ?? {
      execute: vi.fn(async () => ({ kind: 'succeeded' as const, text: 'ok', isError: false, truncated: false })),
    }) as never,
    batchId: 'batch_1',
    calls: [readyCall() as never],
    owner: { instanceId: 'inst_1', epoch: 1 },
    expectedCheckpointRevision: 1,
    ...(overrides.bindingPort === undefined ? {} : { businessAttemptBindings: overrides.bindingPort }),
  }
}

describe('B1 business attempt binding port', () => {
  it('exposes the typed control configuration error without changing legacy string codes', () => {
    const error = new ControlConfigurationError()
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('business_attempt_binding_port_required')
    expect(error.message).toContain('business_attempt_binding_port_required')
  })

  it('acquires a ready handle before a business read executes and releases it in finally', async () => {
    const release = vi.fn()
    const acquire = vi.fn(async (_request: unknown) => ({ kind: 'ready' as const, handle: 'hnd_1' as never, release }))
    const executor = { execute: vi.fn(async () => ({ kind: 'succeeded' as const, text: 'ok', isError: false, truncated: false })) }
    const summary = await executeLifecycleCalls(input({ bindingPort: { acquire, release: vi.fn() }, executor }) as never)
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(acquire.mock.calls[0]![0]).toMatchObject({
      scope: { subjectId: scope.subjectId, domainId: scope.domainId },
      runId: 'run_1',
      purpose: 'business-read',
      attemptId: 'attempt_op_1_1',
      operationId: 'op_1',
    })
    expect(executor.execute).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
    expect(summary.executed).toBe(1)
    expect(summary.deferred).toBeUndefined()
  })

  it('defers without executing or recording when the credential is unavailable and releases the owner', async () => {
    const acquire = vi.fn(async () => ({ kind: 'deferred' as const, reason: 'credential-unavailable' as const }))
    const executor = { execute: vi.fn() }
    const releaseRun = vi.fn(async () => ({ ok: true as const, value: {} }))
    const beginCallExecution = vi.fn()
    const recordOrdinaryResult = vi.fn()
    const summary = await executeLifecycleCalls(
      input({
        bindingPort: { acquire, release: vi.fn() },
        executor,
        lifecycle: { releaseRun, beginCallExecution, recordOrdinaryResult },
      }) as never
    )
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(executor.execute).not.toHaveBeenCalled()
    expect(beginCallExecution).not.toHaveBeenCalled()
    expect(recordOrdinaryResult).not.toHaveBeenCalled()
    expect(releaseRun).toHaveBeenCalledTimes(1)
    expect(summary).toMatchObject({ executed: 0, deferred: true })
  })

  it('throws an explicit configuration error when the lifecycle marker exists but no port was injected', async () => {
    const lifecycle: Record<PropertyKey, unknown> = {
      [Symbol.for('lodestar.control.businessAttemptBindings')]: null,
      async beginCallExecution() {
        return { ok: true as const, value: undefined }
      },
      async recordOrdinaryResult() {
        return { ok: true as const, value: undefined }
      },
    }
    await expect(executeLifecycleCalls(input({ lifecycle }) as never)).rejects.toMatchObject({
      name: 'ControlConfigurationError',
      code: 'business_attempt_binding_port_required',
    })
  })
})
