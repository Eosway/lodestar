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

function makeHarness(options: { readonly prepareGate?: Promise<void>; readonly stopSession?: () => Promise<void> } = {}) {
  let prepareCount = 0
  let state: Record<string, unknown> = {
    runId,
    conversationId: 'conv_order',
    scope,
    status: 'running',
    checkpointRevision: 2,
    eventSequence: 1,
    admissionSequence: 1,
    owner: undefined,
    openWaits: [],
    calls: [],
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
    async readLifecycleRunState() {
      return { ok: true as const, value: state }
    },
    async claimRun(input: { owner: { instanceId: string; epoch: number } }) {
      state = { ...state, owner: input.owner }
      return {
        ok: true as const,
        value: { run: { runId, owner: input.owner, status: 'running', checkpointRevision: 2 } },
      }
    },
    async readModelContextBody() {
      return {
        ok: true as const,
        value: { runId, conversationId: 'conv_order', scope, throughSequence: 0, lastSequence: 0, entries: [] },
      }
    },
    async finalizeRun() {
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
    definitions: [],
    clock: { now: () => now },
    authority,
    lifecycle: lifecycle as never,
    scheduler: {
      async releaseRun() {
        state = { ...state, owner: undefined }
        return { ok: true as const, value: {} }
      },
    } as never,
    interaction: {} as never,
    authorization: { closeRunContexts() {} } as never,
    notifications: { async notifyCommitted() {} },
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
})
