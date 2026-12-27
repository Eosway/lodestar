import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { ToolRegistry, type Binding, type RegisteredTool, type ToolManifest } from '@eosway/lodestar-capset'
import type { Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import type { RequestIdentity } from '../../src/identity.js'
import { createRunCoordinator, type CoordinatorBudgets, type RunCoordinator } from '../../src/run/coordinator/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'

const ACTOR = 'actor_a04_owner'
const SYSTEM_PROMPT = 'You are the A04 ownership scripted assistant.'
const MODEL: Model<Api> = {
  id: 'gpt-a04-scripted',
  name: 'A04 Scripted Model',
  api: 'a04-test-api',
  provider: 'a04-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const
const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'A04 Owner Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer a04',
}
const BUDGETS: CoordinatorBudgets = { transportRetries: 0, maxModelStepRetries: 0, maxCompressionAttempts: 0 }
const T0 = '2026-12-23T05:00:00.000Z'
const T1 = '2026-12-23T05:00:01.000Z'
const T2 = '2026-12-23T05:00:02.000Z'

const patchTool: RegisteredTool = {
  manifest: {
    name: 'device.patch',
    kind: 'business.command',
    title: '修改设备',
    description: '修改设备属性。',
    permissions: ['alarm:write'],
    riskLevel: 'R1',
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string' } }, required: ['deviceId'], additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    idempotency: { required: true },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.patch', request: { type: 'http', method: 'POST', path: '/api/device/patch' } } as unknown as Binding,
  validateInput: ((args: Record<string, unknown>) => {
    if (typeof args.deviceId === 'string' && args.deviceId.length > 0) return { ok: true }
    return { ok: false, missing: ['deviceId'], errors: [] }
  }) as never,
}
const readTool: RegisteredTool = {
  manifest: {
    name: 'alarm.query',
    kind: 'business.query',
    title: '查询报警',
    description: '查询报警列表。',
    permissions: ['alarm:read'],
    riskLevel: 'R0',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'alarm.query', request: { type: 'http', method: 'POST', path: '/api/alert/data/list' } } as unknown as Binding,
}
function registry(): ToolRegistry {
  return new ToolRegistry().register(patchTool).register(readTool)
}

function assistantMessage(model: Model<Api>, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason,
    timestamp: 1_700_000_000_000,
  }
}

function lastUserText(context: unknown): string {
  const messages = ((context as { messages?: readonly { role?: string; content?: unknown }[] }).messages ?? []).slice()
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role !== 'user') continue
    if (typeof message.content === 'string') return message.content
    if (Array.isArray(message.content)) {
      const texts = message.content
        .filter(
          (block): block is { type: string; text?: string } => typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text'
        )
        .map((block) => block.text ?? '')
      if (texts.length > 0) return texts.join('')
    }
  }
  return ''
}

function hasNonUserMessage(context: unknown): boolean {
  const messages = (context as { messages?: readonly { role?: string }[] }).messages ?? []
  return messages.some((message) => message.role !== 'user' && message.role !== 'system')
}

interface StreamRecord {
  readonly calls: string[]
  active: number
  peak: number
  gate?: { readonly tag: string; readonly promise: Promise<void> }
}
function dynamicStream(record: StreamRecord): StreamFn {
  return (model, context) => {
    const tag = lastUserText(context).split(' ')[0] ?? ''
    record.calls.push(tag)
    record.active += 1
    record.peak = Math.max(record.peak, record.active)
    const stream = createAssistantMessageEventStream()
    if (tag === 'W' && !hasNonUserMessage(context)) {
      record.active -= 1
      const message = assistantMessage(model, [{ type: 'toolCall', id: 'call_w', name: 'device.patch', arguments: {} as never }], 'toolUse')
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: 'toolUse', message })
      return stream
    }
    const emit = (): void => {
      record.active -= 1
      const message = assistantMessage(model, [{ type: 'text', text: `${tag}-final` }], 'stop')
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: 'stop', message })
    }
    if (record.gate !== undefined && record.gate.tag === tag) void record.gate.promise.then(emit)
    else emit()
    return stream
  }
}

const tempDirs: string[] = []
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-a04-owner-'))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

interface TransportCount {
  count: number
}
function makeCoordinator(store: RuntimeStore, stream: StreamFn, transport: TransportCount, clock?: () => string): RunCoordinator {
  return createRunCoordinator({
    store,
    registry: registry(),
    createTransport: (): Transport => ({
      async request() {
        transport.count += 1
        return { status: 200, headers: {}, body: { ok: true, devices: [{ id: 'dev-1' }] } } as never
      },
    }),
    model: MODEL,
    streamFn: stream,
    systemPrompt: SYSTEM_PROMPT,
    maxContextBytes: 128_000,
    budgets: BUDGETS,
    confirmationSecret: 'a04-owner-confirmation-secret-0123456789',
    now: clock ?? (() => new Date().toISOString()),
    resolveRecoveryIdentity: (actorId) => (actorId === ACTOR ? IDENTITY : undefined),
  })
}

function seedRun(store: RuntimeStore, runId: string, conversationId: string, text: string, phase?: 'legacy'): void {
  store.createConversation(ACTOR, { id: conversationId, title: conversationId, createdAt: T0 })
  store.createRun(ACTOR, { id: runId, conversationId, createdAt: T0 })
  store.appendSessionEntry(ACTOR, { id: `entry_user_${runId}`, conversationId, createdAt: T0, runId, kind: 'user_input', text })
  store.updateRunStatus(ACTOR, runId, { status: 'running', at: T0 })
  if (phase === 'legacy') store.transaction(() => undefined)
}

function seedDispatching(store: RuntimeStore, runId: string, conversationId: string, withEvidence: boolean): string {
  seedRun(store, runId, conversationId, `${runId.startsWith('run_v') ? 'V' : 'D'} run`)
  const operationId = `op_${runId}`
  store.createOperation(ACTOR, {
    id: operationId,
    runId,
    toolCallId: 'call_1',
    toolName: 'alarm.query',
    toolKind: 'business.query',
    riskLevel: 'R0',
    status: 'ready',
    argsRaw: { q: 'x' },
    argsSummary: { q: 'x' },
    createdAt: T1,
  })
  store.applyToolBatch(ACTOR, runId, {
    entries: [
      {
        draft: {
          id: `entry_asst_${runId}`,
          conversationId,
          createdAt: T1,
          runId,
          kind: 'assistant_message',
          text: '',
          toolCalls: [{ operationId, toolCallId: 'call_1', toolName: 'alarm.query', toolKind: 'business.query', arguments: { q: 'x' } }],
        },
      },
    ],
  })
  store.claimOperation(ACTOR, runId, operationId, T1)
  if (withEvidence) {
    store.recordToolEvidence(ACTOR, {
      id: `ev_${runId}`,
      runId,
      operationId,
      inputVersion: 1,
      kind: 'recovery',
      ok: true,
      outbound: true,
      summary: 'ev-ok',
      createdAt: T2,
    })
  }
  return operationId
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('A04-2 claim CAS, single driver ownership, and crash recovery', () => {
  it('O1: revision advancement + concurrent scan/online wake during a paused model step keep exactly one active driver', async () => {
    const dbPath = tempDbPath()
    const store = openRuntimeStore(dbPath)
    store.createConversation(ACTOR, { id: 'conv-o1', title: 'conv-o1', createdAt: T0 })
    const gate = deferred()
    const rec: StreamRecord = { calls: [], active: 0, peak: 0, gate: { tag: 'P', promise: gate.promise } }
    const transport: TransportCount = { count: 0 }
    const coordinator = makeCoordinator(store, dynamicStream(rec), transport)
    try {
      const submitted = coordinator.submit({ identity: IDENTITY, text: 'P run', conversationId: 'conv-o1', runId: 'run_p', idempotencyKey: 'key_p' })
      submitted.created.catch(() => undefined)
      await waitFor(() => rec.calls.includes('P'))
      // 推进持久 revision（合法状态变更）
      store.updateRunStatus(ACTOR, 'run_p', { status: 'running', at: new Date().toISOString() })
      await Promise.all([coordinator.recover(), coordinator.resumeRun('run_p')])
      // 仍只有一个活动驱动与一次模型调用
      expect(rec.calls).toEqual(['P'])
      expect(rec.peak).toBe(1)
      expect(transport.count).toBe(0)
      gate.resolve()
      const final = await submitted.completed
      expect(final).toMatchObject({ id: 'run_p', status: 'completed', answer: 'P-final' })
      expect(rec.calls).toEqual(['P'])
      expect(rec.peak).toBe(1)
      expect(store.readRunEvents(ACTOR, 'run_p', { limit: 200 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
    } finally {
      await coordinator.close()
      store.close()
    }
  })

  it('O2: a committed wait change without resumeRun is picked up by scan, waking the original waiting block exactly once', async () => {
    const dbPath = tempDbPath()
    const store = openRuntimeStore(dbPath)
    store.createConversation(ACTOR, { id: 'conv-o2', title: 'conv-o2', createdAt: T0 })
    const rec: StreamRecord = { calls: [], active: 0, peak: 0 }
    const transport: TransportCount = { count: 0 }
    const coordinator = makeCoordinator(store, dynamicStream(rec), transport)
    try {
      const submitted = coordinator.submit({ identity: IDENTITY, text: 'W run', conversationId: 'conv-o2', runId: 'run_w', idempotencyKey: 'key_w' })
      submitted.created.catch(() => undefined)
      await waitFor(() => store.listWaits(ACTOR, 'run_w').some((wait) => wait.status === 'open'))
      expect(store.getCheckpoint(ACTOR, 'run_w').phase).toBe('wait')
      const wait = store.listWaits(ACTOR, 'run_w').find((item) => item.status === 'open')!
      const operation = store.listOperations(ACTOR, 'run_w')[0]!
      // 事务提交（可推进状态），但故意不调用 resumeRun
      store.submitWaitInput(ACTOR, 'run_w', wait.id, {
        inputVersion: 1,
        values: { deviceId: 'dev-1' },
        submissionId: 'sub_w1',
        submittedAt: new Date().toISOString(),
        operationStatus: 'ready',
        needsApproval: false,
        missing: [],
      })
      expect(store.getCheckpoint(ACTOR, 'run_w').phase).toBe('reconcile')
      expect(store.getOperation(ACTOR, 'run_w', operation.id).status).toBe('ready')
      expect(rec.calls).toEqual(['W'])
      // 扫描必须唤醒原等待块（不建第二 owner/job）并推进一次
      await coordinator.recover()
      const final = await submitted.completed
      expect(final).toMatchObject({ id: 'run_w', status: 'completed', answer: 'W-final' })
      expect(rec.calls).toEqual(['W', 'W'])
      expect(rec.peak).toBe(1)
      expect(transport.count).toBe(1)
      expect(store.getOperation(ACTOR, 'run_w', operation.id)).toMatchObject({ status: 'succeeded' })
      expect(coordinator.getTrace('run_w')?.driverRuns).toBe(2)
      expect(store.readRunEvents(ACTOR, 'run_w', { limit: 200 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
    } finally {
      await coordinator.close()
      store.close()
    }
  })

  it('O3: stale revision CAS is rejected without dispatch right; concurrent scans still drive once', async () => {
    const dbPath = tempDbPath()
    const store = openRuntimeStore(dbPath)
    seedRun(store, 'run_cas', 'conv-cas', 'K run')
    try {
      const checkpoint = store.getCheckpoint(ACTOR, 'run_cas')
      expect(checkpoint.phase).toBe('reconcile')
      const stale = store.claimCheckpoint(ACTOR, 'run_cas', checkpoint.revision - 1)
      expect(stale.claimed).toBe(false)
      expect(stale.checkpoint.revision).toBe(checkpoint.revision)
      const claimed = store.claimCheckpoint(ACTOR, 'run_cas', checkpoint.revision)
      expect(claimed.claimed).toBe(true)
      expect(claimed.checkpoint.revision).toBe(checkpoint.revision + 1)
    } finally {
      store.close()
    }

    const store2 = openRuntimeStore(dbPath)
    const gate = deferred()
    const rec: StreamRecord = { calls: [], active: 0, peak: 0, gate: { tag: 'K', promise: gate.promise } }
    const transport: TransportCount = { count: 0 }
    const coordinator = makeCoordinator(store2, dynamicStream(rec), transport)
    try {
      await Promise.all([coordinator.recover(), coordinator.recover()])
      await waitFor(() => rec.calls.includes('K'))
      gate.resolve()
      const final = await coordinator.waitForRun('run_cas')
      expect(final).toMatchObject({ status: 'completed', answer: 'K-final' })
      expect(rec.calls).toEqual(['K'])
      expect(rec.peak).toBe(1)
      expect(store2.readRunEvents(ACTOR, 'run_cas', { limit: 200 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
    } finally {
      await coordinator.close()
      store2.close()
    }
  })

  it('O4: resumes after a committed claim, never redispatches a dispatching operation, and settles unknown/evidence branches', async () => {
    // (a) 已提交 claim 后重启：按当前可运行检查点重新领取并完成一次
    const claimPath = tempDbPath()
    const claimSeed = openRuntimeStore(claimPath)
    seedRun(claimSeed, 'run_claimed', 'conv-claimed', 'K run')
    const cp = claimSeed.getCheckpoint(ACTOR, 'run_claimed')
    expect(claimSeed.claimCheckpoint(ACTOR, 'run_claimed', cp.revision).claimed).toBe(true)
    claimSeed.close()
    const claimStore = openRuntimeStore(claimPath)
    const claimRec: StreamRecord = { calls: [], active: 0, peak: 0 }
    const claimTransport: TransportCount = { count: 0 }
    const claimCoordinator = makeCoordinator(claimStore, dynamicStream(claimRec), claimTransport)
    try {
      await claimCoordinator.recover()
      const final = await claimCoordinator.waitForRun('run_claimed')
      expect(final).toMatchObject({ status: 'completed', answer: 'K-final' })
      expect(claimRec.calls).toEqual(['K'])
      expect(claimStore.readRunEvents(ACTOR, 'run_claimed', { limit: 200 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
    } finally {
      await claimCoordinator.close()
      claimStore.close()
    }

    // (b) dispatching 无证据：unknown、failed OPERATION_OUTCOME_UNKNOWN、不重投/零出站、无模型
    const unknownPath = tempDbPath()
    const unknownSeed = openRuntimeStore(unknownPath)
    const unknownOp = seedDispatching(unknownSeed, 'run_d_unknown', 'conv-unknown', false)
    unknownSeed.close()
    const unknownStore = openRuntimeStore(unknownPath)
    const unknownRec: StreamRecord = { calls: [], active: 0, peak: 0 }
    const unknownTransport: TransportCount = { count: 0 }
    const unknownCoordinator = makeCoordinator(unknownStore, dynamicStream(unknownRec), unknownTransport)
    try {
      await unknownCoordinator.recover()
      const final = await unknownCoordinator.waitForRun('run_d_unknown')
      expect(final).toMatchObject({ status: 'failed', failure: { code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false } })
      expect(unknownStore.getOperation(ACTOR, 'run_d_unknown', unknownOp)).toMatchObject({
        status: 'unknown',
        outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
      })
      expect(unknownTransport.count).toBe(0)
      expect(unknownRec.calls).toEqual([])
      expect(unknownStore.getCheckpoint(ACTOR, 'run_d_unknown').phase).toBe('terminal')
      const beforeEvents = unknownStore.readRunEvents(ACTOR, 'run_d_unknown', { limit: 200 }).events.length
      await unknownCoordinator.recover()
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(unknownStore.readRunEvents(ACTOR, 'run_d_unknown', { limit: 200 }).events.length).toBe(beforeEvents)
      expect(unknownStore.readRunEvents(ACTOR, 'run_d_unknown', { limit: 200 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
    } finally {
      await unknownCoordinator.close()
      unknownStore.close()
    }

    // (c) dispatching 有唯一匹配 evidence：按证据结算并继续投影，不重发工具
    const evidencePath = tempDbPath()
    const evidenceSeed = openRuntimeStore(evidencePath)
    const evidenceOp = seedDispatching(evidenceSeed, 'run_v_evidence', 'conv-evidence', true)
    evidenceSeed.close()
    const evidenceStore = openRuntimeStore(evidencePath)
    const evidenceRec: StreamRecord = { calls: [], active: 0, peak: 0 }
    const evidenceTransport: TransportCount = { count: 0 }
    const evidenceCoordinator = makeCoordinator(evidenceStore, dynamicStream(evidenceRec), evidenceTransport)
    try {
      await evidenceCoordinator.recover()
      const final = await evidenceCoordinator.waitForRun('run_v_evidence')
      expect(final).toMatchObject({ status: 'completed', answer: 'V-final' })
      expect(evidenceStore.getOperation(ACTOR, 'run_v_evidence', evidenceOp)).toMatchObject({
        status: 'succeeded',
        outcome: { kind: 'succeeded', outbound: true, result: { summary: 'ev-ok' } },
      })
      expect(evidenceTransport.count).toBe(0)
      expect(evidenceRec.calls).toEqual(['V'])
      const entries = evidenceStore.listConversationEntriesForActor(ACTOR, 'conv-evidence', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      expect(entries.filter((entry) => entry.kind === 'tool_result')).toHaveLength(1)
      expect(evidenceStore.readRunEvents(ACTOR, 'run_v_evidence', { limit: 200 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
    } finally {
      await evidenceCoordinator.close()
      evidenceStore.close()
    }
  }, 30_000)

  it('O5: close releases in-process ownership so a new coordinator re-claims and drives the in-flight run once', async () => {
    const dbPath = tempDbPath()
    const store1 = openRuntimeStore(dbPath)
    store1.createConversation(ACTOR, { id: 'conv-o5', title: 'conv-o5', createdAt: T0 })
    const gate = deferred()
    const rec1: StreamRecord = { calls: [], active: 0, peak: 0, gate: { tag: 'Z', promise: gate.promise } }
    const transport1: TransportCount = { count: 0 }
    const c1 = makeCoordinator(store1, dynamicStream(rec1), transport1)
    const submitted = c1.submit({ identity: IDENTITY, text: 'Z run', conversationId: 'conv-o5', runId: 'run_z', idempotencyKey: 'key_z' })
    submitted.created.catch(() => undefined)
    submitted.completed.catch(() => undefined)
    await submitted.created
    await waitFor(() => rec1.calls.includes('Z'))
    await c1.close()
    store1.close()

    const store2 = openRuntimeStore(dbPath)
    const rec2: StreamRecord = { calls: [], active: 0, peak: 0 }
    const transport2: TransportCount = { count: 0 }
    const c2 = makeCoordinator(store2, dynamicStream(rec2), transport2)
    try {
      // close 不写持久取消/终态；新协调器重新领取并完成一次
      expect(store2.getRun(ACTOR, 'run_z').status).toBe('running')
      await c2.recover()
      const final = await c2.waitForRun('run_z')
      expect(final).toMatchObject({ status: 'completed', answer: 'Z-final' })
      expect(rec2.calls).toEqual(['Z'])
      expect(store2.readRunEvents(ACTOR, 'run_z', { limit: 200 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
      expect(store2.listConversationEntriesForActor(ACTOR, 'conv-o5', 0, 100).entries.filter((entry) => entry.kind === 'assistant_message')).toHaveLength(1)
    } finally {
      await c2.close()
      store2.close()
      gate.resolve()
    }
  }, 30_000)
})
