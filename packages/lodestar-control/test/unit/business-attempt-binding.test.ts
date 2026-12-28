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

  it('fails closed with the typed configuration error for a frozen adapter without a binding port and does no business work', async () => {
    const executor = { execute: vi.fn() }
    const beginCallExecution = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const recordOrdinaryResult = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const releaseRun = vi.fn(async () => ({ ok: true as const, value: {} }))
    const lifecycle = Object.freeze({ beginCallExecution, recordOrdinaryResult, releaseRun })
    await expect(executeLifecycleCalls(input({ lifecycle, executor }) as never)).rejects.toMatchObject({
      name: 'ControlConfigurationError',
      code: 'business_attempt_binding_port_required',
    })
    expect(executor.execute).not.toHaveBeenCalled()
    expect(beginCallExecution).not.toHaveBeenCalled()
    expect(recordOrdinaryResult).not.toHaveBeenCalled()
    expect(releaseRun).not.toHaveBeenCalled()
  })

  it('executes a frozen adapter with an explicit ready binding port and releases once', async () => {
    const release = vi.fn()
    const acquire = vi.fn(async () => ({ kind: 'ready' as const, handle: 'frozen-ready' as never, release }))
    const executor = { execute: vi.fn(async () => ({ kind: 'succeeded' as const, text: 'ok', isError: false, truncated: false })) }
    const beginCallExecution = vi.fn(async () => ({ ok: true as const, value: undefined }))
    const recordOrdinaryResult = vi.fn(async () => ({ ok: true as const, value: { progress: { checkpointRevision: 2, eventSequence: 0 } } }))
    const lifecycle = Object.freeze({ beginCallExecution, recordOrdinaryResult, releaseRun: vi.fn() })
    const summary = await executeLifecycleCalls(input({ bindingPort: { acquire, release: vi.fn() }, lifecycle, executor }) as never)
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(executor.execute).toHaveBeenCalledTimes(1)
    expect(recordOrdinaryResult).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
    expect(summary.executed).toBe(1)
  })

  it('defers a frozen adapter with zero business execution and returns its owner', async () => {
    const acquire = vi.fn(async () => ({ kind: 'deferred' as const, reason: 'credential-unavailable' as const }))
    const executor = { execute: vi.fn() }
    const beginCallExecution = vi.fn()
    const recordOrdinaryResult = vi.fn()
    const releaseRun = vi.fn(async () => ({ ok: true as const, value: {} }))
    const lifecycle = Object.freeze({ beginCallExecution, recordOrdinaryResult, releaseRun })
    const summary = await executeLifecycleCalls(input({ bindingPort: { acquire, release: vi.fn() }, lifecycle, executor }) as never)
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(executor.execute).not.toHaveBeenCalled()
    expect(beginCallExecution).not.toHaveBeenCalled()
    expect(recordOrdinaryResult).not.toHaveBeenCalled()
    expect(releaseRun).toHaveBeenCalledTimes(1)
    expect(summary).toMatchObject({ executed: 0, deferred: true })
  })

  it('confirmed write acquires before consume, holds the handle through dispatch and releases in finally', async () => {
    const events: string[] = []
    const release = vi.fn(() => events.push('release'))
    const acquire = vi.fn(async () => {
      events.push('acquire')
      return { kind: 'ready' as const, handle: 'confirmed-ready' as never, release }
    })
    let finishDispatch!: () => void
    const dispatchGate = new Promise<void>((resolve) => {
      finishDispatch = resolve
    })
    const consumeWriteDispatch = vi.fn(async () => {
      events.push('consume')
      return { ok: true as const, value: { newlyConsumed: true, dispatch: { dispatchId: 'dispatch_op_1' } } }
    })
    const dispatch = vi.fn(async () => {
      events.push('dispatch')
      await dispatchGate
      return { requestDigest: 'b'.repeat(64), attemptId: 'attempt_op_1_1', receivedAt: 5_000 }
    })
    const recordWriteOutcome = vi.fn(async () => {
      events.push('record')
      return { ok: true as const, value: { progress: { checkpointRevision: 2, eventSequence: 0 } } }
    })
    const resolver = {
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
    const confirmedCall = {
      ...readyCall(),
      toolName: 'orders.write',
      actualAction: 'orders.write',
      actualTarget: 'orders/7',
      argsDigest: 'b'.repeat(64),
      evidenceRule: { kind: 'operation-result' as const },
      approval,
    }
    const running = executeLifecycleCalls({
      ...input({ bindingPort: { acquire, release: vi.fn() } }),
      lifecycle: {
        async consumeWriteDispatch() {
          return consumeWriteDispatch()
        },
        async recordWriteOutcome() {
          return recordWriteOutcome()
        },
      } as never,
      confirmedWrite: { dispatch } as never,
      resolver: resolver as never,
      calls: [confirmedCall as never],
    })
    for (let index = 0; index < 2_000 && !events.includes('dispatch'); index += 1) await Promise.resolve()
    expect(events).toEqual(['acquire', 'consume', 'dispatch'])
    expect(release).not.toHaveBeenCalled()
    finishDispatch()
    const summary = await running
    expect(events).toEqual(['acquire', 'consume', 'dispatch', 'record', 'release'])
    expect(consumeWriteDispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(recordWriteOutcome).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledTimes(1)
    expect(summary.executed).toBe(1)
  })

  it('confirmed write defer has zero qualification consume, dispatch, record and releases the owner', async () => {
    const acquire = vi.fn(async () => ({ kind: 'deferred' as const, reason: 'credential-unavailable' as const }))
    const executor = { execute: vi.fn() }
    const consumeWriteDispatch = vi.fn()
    const dispatch = vi.fn()
    const recordWriteOutcome = vi.fn()
    const releaseRun = vi.fn(async () => ({ ok: true as const, value: {} }))
    const resolver = {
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
    const summary = await executeLifecycleCalls({
      ...input({ bindingPort: { acquire, release: vi.fn() }, executor }),
      lifecycle: { consumeWriteDispatch, recordWriteOutcome, releaseRun } as never,
      confirmedWrite: { dispatch } as never,
      resolver: resolver as never,
      calls: [
        {
          ...readyCall(),
          toolName: 'orders.write',
          actualAction: 'orders.write',
          actualTarget: 'orders/7',
          argsDigest: 'b'.repeat(64),
          evidenceRule: { kind: 'operation-result' as const },
          approval,
        } as never,
      ],
    })
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(consumeWriteDispatch).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()
    expect(recordWriteOutcome).not.toHaveBeenCalled()
    expect(executor.execute).not.toHaveBeenCalled()
    expect(releaseRun).toHaveBeenCalledTimes(1)
    expect(summary).toMatchObject({ executed: 0, deferred: true })
  })

  it('confirmed write dispatch rejection still releases its binding exactly once and settles unknown', async () => {
    const release = vi.fn()
    const acquire = vi.fn(async () => ({ kind: 'ready' as const, handle: 'confirmed-reject' as never, release }))
    const dispatch = vi.fn(async () => {
      throw new Error('backend unavailable')
    })
    const recordWriteOutcome = vi.fn(async () => ({ ok: true as const, value: { progress: { checkpointRevision: 2, eventSequence: 0 } } }))
    const resolver = {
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
    const summary = await executeLifecycleCalls({
      ...input({ bindingPort: { acquire, release: vi.fn() } }),
      lifecycle: {
        async consumeWriteDispatch() {
          return { ok: true as const, value: { newlyConsumed: true, dispatch: { dispatchId: 'dispatch_op_1' } } }
        },
        recordWriteOutcome,
      } as never,
      confirmedWrite: { dispatch } as never,
      resolver: resolver as never,
      calls: [
        {
          ...readyCall(),
          toolName: 'orders.write',
          actualAction: 'orders.write',
          actualTarget: 'orders/7',
          argsDigest: 'b'.repeat(64),
          evidenceRule: { kind: 'operation-result' as const },
          approval,
        } as never,
      ],
    })
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(recordWriteOutcome).toHaveBeenCalledTimes(1)
    expect(recordWriteOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: expect.objectContaining({ conclusion: 'unknown' }) }))
    expect(release).toHaveBeenCalledTimes(1)
    expect(summary).toMatchObject({ executed: 1, unknown: 1 })
  })
})
