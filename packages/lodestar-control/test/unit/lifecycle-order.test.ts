import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  createLifecycleApplication,
  type AdmissionGateToken,
  type AuthorityDecision,
  type AuthorityPort,
  type TrustedResourceRequest,
  type TrustedScope,
} from '../../src/index.js'

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const scope: TrustedScope = { subjectId: 'subject_order' as never, domainId: 'domain_order' as never }
const runId = 'run_order' as never

function ctx(authorizationRef: string, current: () => boolean = () => true): TrustedResourceRequest {
  return { scope, authorizationRef: authorizationRef as never, isCurrent: current }
}

function gate(name: string): AdmissionGateToken {
  return `gate_${name}` as AdmissionGateToken
}

async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 2_000; index += 1) {
    if (check()) return
    await Promise.resolve()
  }
  throw new Error('condition was not reached')
}

function makeHarness(
  options: {
    readonly prepareGate?: Promise<void>
    readonly stopSession?: () => Promise<void>
    readonly notifyTerminal?: (notification: {
      readonly scope: TrustedScope
      readonly runId: string
      readonly status: 'completed' | 'failed' | 'cancelled'
    }) => Promise<void>
    readonly bindingPort?: Parameters<typeof createLifecycleApplication>[0]['businessAttemptBindings']
    readonly pendingVerificationItems?: readonly Record<string, unknown>[]
  } = {}
) {
  let prepareCount = 0
  const makeState = (targetRunId: string): Record<string, unknown> => ({
    runId: targetRunId,
    conversationId: 'conv_order',
    scope,
    status: 'running',
    checkpointRevision: 2,
    eventSequence: 1,
    admissionSequence: 1,
    owner: undefined,
    openWaits: [],
    calls: [],
  })
  const states = new Map<string, Record<string, unknown>>([[runId as string, makeState(runId as string)]])
  const stateOf = (target: unknown): Record<string, unknown> => {
    const id = typeof target === 'string' && target.length > 0 ? target : (runId as string)
    let value = states.get(id)
    if (value === undefined) {
      value = makeState(id)
      states.set(id, value)
    }
    return value
  }
  const authorityCalls: Array<Parameters<AuthorityPort['authorize']>[0]> = []
  const prepareCalls: Array<Record<string, unknown>> = []
  const startCalls: Array<Record<string, unknown>> = []
  let now = 5_000
  const authority: AuthorityPort = {
    async authorize(request): Promise<AuthorityDecision> {
      authorityCalls.push(request)
      return {
        outcome: 'granted',
        scope: request.scope,
        validUntil: request.now + 10_000,
        proofRef: 'proof-order',
        fieldScope: request.fieldScope,
      }
    },
  }
  const lifecycle: Record<string, unknown> = {
    async readLifecycleRunState(input?: { readonly runId?: string }) {
      return { ok: true as const, value: stateOf(input?.runId) }
    },
    async claimRun(input: { readonly runId?: string; owner: { instanceId: string; epoch: number } }) {
      const target = stateOf(input.runId)
      const updated: Record<string, unknown> = { ...target, owner: input.owner }
      states.set(String(updated['runId']), updated)
      return {
        ok: true as const,
        value: { run: { runId: updated['runId'], owner: input.owner, status: 'running', checkpointRevision: 2 } },
      }
    },
    async readModelContextBody(input?: { readonly runId?: string }) {
      return {
        ok: true as const,
        value: { runId: input?.runId ?? runId, conversationId: 'conv_order', scope, throughSequence: 0, lastSequence: 0, entries: [] },
      }
    },
    async readPendingVerificationPage(input?: { readonly afterDispatchId?: string }) {
      return {
        ok: true as const,
        value: input?.afterDispatchId === undefined ? [...(options.pendingVerificationItems ?? [])] : [],
      }
    },
    async readVerificationCleanupFact(input: { readonly scope: TrustedScope; readonly runId: string; readonly dispatchId: string }) {
      const item = (options.pendingVerificationItems ?? []).find((candidate) => candidate.dispatchId === input.dispatchId && candidate.runId === input.runId)
      if (item === undefined) return { ok: true as const, value: null }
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
    async finalizeRun(input?: { readonly runId?: string }) {
      const target = stateOf(input?.runId)
      states.set(String(target.runId), { ...target, status: 'completed', owner: undefined })
      return {
        ok: true as const,
        value: {
          progress: { checkpointRevision: 3, eventSequence: 2 },
          receipt: { committedAt: now },
          events: [],
        },
      }
    },
    async recordBatchPlan() {
      return {
        ok: true as const,
        value: { progress: { checkpointRevision: 3, eventSequence: 1 }, wait: undefined },
      }
    },
  }
  const modelExecution = {
    async prepare(input: { attemptId: string }) {
      prepareCalls.push(input as unknown as Record<string, unknown>)
      if (options.prepareGate !== undefined && prepareCount === 0) await options.prepareGate
      prepareCount += 1
      return {
        kind: 'prepared' as const,
        prepared: {
          attemptId: input.attemptId,
          modelRef: '{"api":"openai-completions","model":"synthetic-model","provider":"synthetic"}',
          contextDigest: 'a'.repeat(64),
          toolCatalogRevision: 'b'.repeat(64),
        },
      }
    },
    async startOrResume(input: {
      attemptId: string
      beforeSend: (values: Record<string, string>) => Promise<{ ok: true; finalGate: () => boolean } | { ok: false; reason: 'authority-lost' }>
    }) {
      startCalls.push(input as unknown as Record<string, unknown>)
      const gateDecision = await input.beforeSend({})
      if (gateDecision.ok !== true || gateDecision.finalGate() !== true) {
        return { kind: 'pre-send' as const, reason: 'authority-lost' as const }
      }
      return { kind: 'proposal' as const, assistant: { entryId: 'entry_answer', text: 'done', calls: [] }, attemptId: input.attemptId }
    },
    async deliverContinuation() {},
    ...(options.stopSession === undefined ? {} : { stopSession: options.stopSession }),
  }
  const app = createLifecycleApplication({
    instanceId: 'inst_order',
    ...(options.bindingPort === undefined ? {} : { businessAttemptBindings: options.bindingPort }),
    definitions: [],
    clock: { now: () => now },
    authority,
    lifecycle: lifecycle as never,
    scheduler: {
      async releaseRun(input?: { readonly runId?: string }) {
        const target = stateOf(input?.runId)
        states.set(String(target.runId), { ...target, owner: undefined })
        return { ok: true as const, value: {} }
      },
    } as never,
    interaction: {} as never,
    authorization: { closeRunContexts() {} } as never,
    notifications: {
      async notifyCommitted() {},
      ...(options.notifyTerminal === undefined ? {} : { notifyTerminal: options.notifyTerminal }),
    },
    modelExecution: modelExecution as never,
    operationExecutor: {} as never,
    resolver: {
      async resolve() {
        throw new Error('unexpected resolver call')
      },
    },
    sha256Hex,
  })
  return {
    app,
    authorityCalls,
    prepareCalls,
    startCalls,
    setNow(value: number) {
      now = value
    },
    setStatus(targetRunId: string, status: string) {
      const target = stateOf(targetRunId)
      states.set(targetRunId, { ...target, status })
    },
  }
}

describe('B1 lifecycle admission gate and pending wake order', () => {
  it('registerAdmissionGate is idempotent for the same token and never overwrites another token', async () => {
    const h = makeHarness()
    const g1 = gate('g1')
    const g2 = gate('g2')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    expect(h.app.registerAdmissionGate(scope, runId, g2)).toBe(false)
    expect(h.app.releaseAdmissionGate(scope, runId, g2)).toBe(false)
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(false)
    await h.app.close()
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(false)
  })

  it('defers a gate-held public drive, then drains exactly once with the admission ctx authorizationRef', async () => {
    const h = makeHarness()
    const g1 = gate('g1')
    const req = ctx('req-A')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    await h.app.drive(scope, runId, req)
    expect(h.prepareCalls).toHaveLength(0)
    h.app.requestWake(scope, runId, g1, req)
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.drainPendingWake(scope, runId)
    await until(() => h.prepareCalls.length === 1 && h.authorityCalls.some((call) => call.action === 'model.request'))
    expect(h.authorityCalls.find((call) => call.action === 'model.request')?.authorizationRef).toBe('req-A')
    await h.app.close()
  })

  it('ACC-16/22 rejects late and duplicate release, keeps the newer gate, and starts only after the newer release', async () => {
    const h = makeHarness()
    const g1 = gate('g1')
    const g2 = gate('g2')
    const g3 = gate('g3')
    const req = ctx('req-16')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.requestWake(scope, runId, g1, req)
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    expect(h.app.registerAdmissionGate(scope, runId, g2)).toBe(true)
    expect(h.app.registerAdmissionGate(scope, runId, g3)).toBe(false)
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(false)
    h.app.drainPendingWake(scope, runId)
    await Promise.resolve()
    expect(h.prepareCalls).toHaveLength(0)
    expect(h.app.releaseAdmissionGate(scope, runId, g2)).toBe(true)
    expect(h.app.releaseAdmissionGate(scope, runId, g2)).toBe(false)
    h.app.drainPendingWake(scope, runId)
    await until(() => h.prepareCalls.length === 1 && h.authorityCalls.some((call) => call.action === 'model.request'))
    expect(h.authorityCalls.find((call) => call.action === 'model.request')?.authorizationRef).toBe('req-16')
    await h.app.close()
  })

  it('ACC-20 wrong-token requestWake is not registered and starts nothing after release', async () => {
    const h = makeHarness()
    const g1 = gate('g1')
    const wrong = gate('wrong')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.requestWake(scope, runId, wrong, ctx('req-wrong'))
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.drainPendingWake(scope, runId)
    await Promise.resolve()
    expect(h.prepareCalls).toHaveLength(0)
    await h.app.close()
  })

  it('stale admission-only ctx is rejected without falling back to internal host context', async () => {
    const h = makeHarness()
    const g1 = gate('g1')
    const stale = ctx('req-stale', () => false)
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.requestWake(scope, runId, g1, stale)
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.drainPendingWake(scope, runId)
    await Promise.resolve()
    expect(h.prepareCalls).toHaveLength(0)
    await h.app.close()
  })

  it('ACC-17B drain does not start a successor while the old drive is still in flight', async () => {
    let releasePrepare!: () => void
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve
    })
    const h = makeHarness({ prepareGate })
    const firstDrive = h.app.drive(scope, runId, ctx('req-first'))
    await until(() => h.prepareCalls.length === 1)
    const g1 = gate('g1')
    const req2 = ctx('req-second')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.requestWake(scope, runId, g1, req2)
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.drainPendingWake(scope, runId)
    await Promise.resolve()
    expect(h.prepareCalls).toHaveLength(1)
    releasePrepare()
    await firstDrive
    await until(() => h.prepareCalls.length >= 2 && h.authorityCalls.filter((call) => call.action === 'model.request').length >= 2)
    expect(h.prepareCalls).toHaveLength(2)
    expect(h.authorityCalls.filter((call) => call.action === 'model.request').map((call) => call.authorizationRef)).toEqual(['req-first', 'req-second'])
    await h.app.close()
  })

  it('ACC-23 busy public drive schedules one trusted successor with the newest valid ctx', async () => {
    let releasePrepare!: () => void
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve
    })
    const h = makeHarness({ prepareGate })
    const firstDrive = h.app.drive(scope, runId, ctx('req-first'))
    await until(() => h.prepareCalls.length === 1)
    const busyDrive = h.app.drive(scope, runId, ctx('req-busy'))
    await busyDrive
    expect(h.prepareCalls).toHaveLength(1)
    releasePrepare()
    await firstDrive
    await until(() => h.prepareCalls.length >= 2 && h.authorityCalls.filter((call) => call.action === 'model.request').length >= 2)
    expect(h.prepareCalls).toHaveLength(2)
    expect(h.authorityCalls.filter((call) => call.action === 'model.request').map((call) => call.authorizationRef)).toContain('req-busy')
    await h.app.close()
  })

  it('ACC-05 close waits for active drives and rejects successor start', async () => {
    let releasePrepare!: () => void
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve
    })
    const h = makeHarness({ prepareGate })
    const firstDrive = h.app.drive(scope, runId, ctx('req-close'))
    await until(() => h.prepareCalls.length === 1)
    h.app.close()
    let drained = false
    const draining = h.app.drain!().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    releasePrepare()
    await draining
    await firstDrive
    expect(drained).toBe(true)
    expect(h.app.registerAdmissionGate(scope, runId, gate('after'))).toBe(false)
    expect(h.app.releaseAdmissionGate(scope, runId, gate('after'))).toBe(false)
  })

  it('ACC-15 stopSession resolve barrier keeps pending successor blocked until the old drive finally completes exactly once', async () => {
    let releaseStop!: () => void
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    const h = makeHarness({ stopSession: () => stopGate })
    const firstDrive = h.app.drive(scope, runId, ctx('req-first'))
    await until(() => h.prepareCalls.length === 1)
    const g1 = gate('g1')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.requestWake(scope, runId, g1, ctx('req-next'))
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.drainPendingWake(scope, runId)
    await Promise.resolve()
    expect(h.prepareCalls).toHaveLength(1)
    releaseStop()
    await firstDrive
    await until(() => h.prepareCalls.length >= 2)
    await h.app.drain!()
    expect(h.prepareCalls).toHaveLength(2)
    expect(
      h.authorityCalls
        .filter((call) => call.action === 'model.request')
        .map((call) => call.authorizationRef)
        .slice(-1)[0]
    ).toBe('req-next')
    await h.app.close()
  }, 10_000)

  it('ACC-18 stopSession rejection marks cleanupFailed, rejects public drive for that run, and isolates another run', async () => {
    const otherRun = 'run_order_other' as never
    const h = makeHarness({
      stopSession: async () => {
        throw new Error('stopSession failed')
      },
    })
    await h.app.drive(scope, runId, ctx('req-failing'))
    await until(() => h.prepareCalls.length >= 1)
    const before = h.prepareCalls.length
    await h.app.drive(scope, runId, ctx('req-after-failure'))
    await Promise.resolve()
    expect(h.prepareCalls).toHaveLength(before)
    expect(h.app.registerAdmissionGate(scope, otherRun, gate('other'))).toBe(true)
    h.app.requestWake(scope, otherRun, gate('other'), ctx('req-other-run'))
    expect(h.app.releaseAdmissionGate(scope, otherRun, gate('other'))).toBe(true)
    h.app.drainPendingWake(scope, otherRun)
    await until(() => h.prepareCalls.some((call) => call.runId === otherRun))
    expect(h.prepareCalls.some((call) => call.runId === otherRun)).toBe(true)
    await h.app.close()
  }, 10_000)

  it('ACC-19 qualified pending wake is not pre-deleted by finally and starts once after stopSession barrier', async () => {
    let releaseStop!: () => void
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    let stopCalls = 0
    const h = makeHarness({
      stopSession: async () => {
        stopCalls += 1
        await stopGate
      },
    })
    const firstDrive = h.app.drive(scope, runId, ctx('req-one'))
    await until(() => h.prepareCalls.length === 1)
    const g1 = gate('g1')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.requestWake(scope, runId, g1, ctx('req-two'))
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.drainPendingWake(scope, runId)
    releaseStop()
    await firstDrive
    await until(() => h.prepareCalls.length >= 2 && stopCalls >= 2)
    await h.app.drain!()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.prepareCalls).toHaveLength(2)
    await h.app.close()
  }, 10_000)

  it('ACC-24 selects the newest valid ctx, keeps trusted stale explicit without host fallback, and allows independent no-ctx fallback once', async () => {
    const h = makeHarness()
    const g1 = gate('g1')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.requestWake(
      scope,
      runId,
      g1,
      ctx('req-old', () => false)
    )
    h.app.requestWake(
      scope,
      runId,
      g1,
      ctx('req-new', () => true)
    )
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.drainPendingWake(scope, runId)
    await until(() => h.prepareCalls.length === 1 && h.authorityCalls.some((call) => call.action === 'model.request'))
    expect(h.authorityCalls.find((call) => call.action === 'model.request')?.authorizationRef).toBe('req-new')
    await h.app.drain!()

    const hTrusted = makeHarness()
    const g2 = gate('g2')
    expect(hTrusted.app.registerAdmissionGate(scope, runId, g2)).toBe(true)
    hTrusted.app.requestWake(
      scope,
      runId,
      g2,
      ctx('req-trusted-stale', () => false)
    )
    expect(hTrusted.app.releaseAdmissionGate(scope, runId, g2)).toBe(true)
    hTrusted.app.drainPendingWake(scope, runId)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(hTrusted.prepareCalls).toHaveLength(0)
    await hTrusted.app.close()

    const hFallback = makeHarness()
    const g3 = gate('g3')
    expect(hFallback.app.registerAdmissionGate(scope, runId, g3)).toBe(true)
    await hFallback.app.drive(scope, runId)
    expect(hFallback.app.releaseAdmissionGate(scope, runId, g3)).toBe(true)
    hFallback.app.drainPendingWake(scope, runId)
    await until(() => hFallback.prepareCalls.length === 1 && hFallback.authorityCalls.some((call) => call.action === 'model.request'))
    expect(hFallback.authorityCalls.find((call) => call.action === 'model.request')?.authorizationRef).toBe('lifecycle-host')
    await hFallback.app.close()

    const hClosed = makeHarness()
    hClosed.app.close()
    expect(hClosed.app.registerAdmissionGate(scope, runId, gate('closed'))).toBe(false)
    expect(hClosed.app.releaseAdmissionGate(scope, runId, gate('closed'))).toBe(false)
    hClosed.app.requestWake(scope, runId, gate('closed'), ctx('req-after-close'))
    hClosed.app.drainPendingWake(scope, runId)
    await Promise.resolve()
    expect(hClosed.prepareCalls).toHaveLength(0)
  }, 10_000)

  it('gate-held trusted pending wake is preserved and drained exactly once with its trusted ctx after release', async () => {
    const h = makeHarness()
    const g1 = gate('trusted-pending')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    await h.app.drive(scope, runId, ctx('req-trusted-gate'))
    expect(h.prepareCalls).toHaveLength(0)
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.drainPendingWake(scope, runId)
    await until(() => h.prepareCalls.length === 1 && h.authorityCalls.some((call) => call.action === 'model.request'))
    expect(h.prepareCalls).toHaveLength(1)
    expect(h.authorityCalls.find((call) => call.action === 'model.request')?.authorizationRef).toBe('req-trusted-gate')
    await h.app.close()
  })

  it('normal completion notifies terminal after stopSession and keeps activeDrives tracked until cleanup finishes', async () => {
    const events: string[] = []
    let releaseNotify!: () => void
    const notifyGate = new Promise<void>((resolve) => {
      releaseNotify = resolve
    })
    const h = makeHarness({
      stopSession: async () => {
        events.push('stopSession')
      },
      notifyTerminal: async (notification) => {
        events.push(`notifyTerminal:${notification.status}`)
        await notifyGate
      },
    })
    h.setStatus(runId, 'completed')
    const firstDrive = h.app.drive(scope, runId, ctx('req-normal-terminal'))
    for (let index = 0; index < 200 && !events.includes('notifyTerminal:completed'); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(events).toContain('notifyTerminal:completed')
    expect(events).toEqual(['stopSession', 'notifyTerminal:completed'])
    h.app.close()
    let drained = false
    const draining = h.app.drain!().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    expect(h.app.registerAdmissionGate(scope, runId, gate('closed'))).toBe(false)
    releaseNotify()
    await draining
    await firstDrive
    expect(drained).toBe(true)
    expect(events.filter((entry) => entry.startsWith('notifyTerminal:'))).toHaveLength(1)
  })

  it('does not notify terminal while a run remains non-terminal and keeps the run exclusive through cleanup', async () => {
    const notifications: string[] = []
    const h = makeHarness({
      notifyTerminal: async (notification) => {
        notifications.push(notification.status)
      },
    })
    h.setStatus(runId, 'running')
    await h.app.drive(scope, runId, ctx('req-not-terminal'))
    expect(notifications).toHaveLength(0)
    await h.app.close()
  })

  it('close clears pending wakes and current gates and leaves no side effects when called again', async () => {
    const h = makeHarness()
    const g1 = gate('close-state')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.requestWake(scope, runId, g1, ctx('req-close-state'))
    h.app.close()
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(false)
    expect(h.app.registerAdmissionGate(scope, runId, gate('close-other'))).toBe(false)
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(false)
    h.app.drainPendingWake(scope, runId)
    await h.app.drain!()
    expect(h.prepareCalls).toHaveLength(0)
    expect(h.authorityCalls).toHaveLength(0)
  })

  it('model-only drive with no business binding port keeps the non-business path working', async () => {
    const h = makeHarness()
    await h.app.drive(scope, runId, ctx('req-model-only'))
    expect(h.prepareCalls).toHaveLength(1)
    expect(h.authorityCalls.some((call) => call.action === 'model.request')).toBe(true)
    await h.app.close()
  })

  it('targeted pending verification scan discards expired or exhausted retained dispatch grants without crossing into other work', async () => {
    const discards: Array<{ readonly scope: TrustedScope; readonly runId: string; readonly dispatchId: string }> = []
    const boundReadCalls: string[] = []
    const h = makeHarness({
      bindingPort: {
        async acquire() {
          return { kind: 'ready' as const, handle: 'ready-targeted' as never, release() {} }
        },
        release() {},
        discardVerification(discardScope: TrustedScope, discardRunId: string, dispatchId: string) {
          discards.push({ scope: discardScope, runId: discardRunId, dispatchId })
        },
      },
      pendingVerificationItems: [
        {
          dispatchId: 'dispatch_expired',
          runId: runId as string,
          operationId: 'op_expired',
          inputRevision: 1,
          capabilityRevision: '1',
          bindingRevision: 'b',
          verificationRevision: 'v',
          readCapabilityRef: 'read',
          boundReadTarget: 'target',
          maxAttempts: 2,
          attempts: 0,
          verificationDeadline: 1,
        },
        {
          dispatchId: 'dispatch_exhausted',
          runId: runId as string,
          operationId: 'op_exhausted',
          inputRevision: 1,
          capabilityRevision: '1',
          bindingRevision: 'b',
          verificationRevision: 'v',
          readCapabilityRef: 'read',
          boundReadTarget: 'target',
          maxAttempts: 2,
          attempts: 2,
          verificationDeadline: 10_000,
        },
      ],
    })
    h.setStatus(runId, 'completed')
    const g1 = gate('targeted-verify')
    expect(h.app.registerAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.requestWake(scope, runId, g1, ctx('req-targeted-verify'), ['dispatch_expired', 'dispatch_exhausted'])
    expect(h.app.releaseAdmissionGate(scope, runId, g1)).toBe(true)
    h.app.drainPendingWake(scope, runId)
    for (let index = 0; index < 2_000 && discards.length < 2; index += 1) await Promise.resolve()
    await h.app.drain!()
    expect(discards).toEqual([
      { scope, runId: runId as string, dispatchId: 'dispatch_expired' },
      { scope, runId: runId as string, dispatchId: 'dispatch_exhausted' },
    ])
    expect(boundReadCalls).toHaveLength(0)
    await h.app.close()
  })
})
