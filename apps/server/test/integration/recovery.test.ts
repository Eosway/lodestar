import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { ToolRegistry, type Binding, type InputValidator, type RegisteredTool, type ToolManifest } from '@eosway/lodestar-capset'
import { createFetchTransport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import type { RequestIdentity } from '../../src/identity.js'
import { createRunCoordinator, type RunCoordinator } from '../../src/run/coordinator/index.js'
import { WaitService } from '../../src/run/waits/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'
import { RuntimeStoreError } from '../../src/store/runtime/errors.js'
import { findSafeLoopbackPort } from '../support/integration/safe-loopback.js'

const ACTOR = 'actor_w4'
const SYSTEM_PROMPT = 'You are the recovery scripted assistant.'
const MODEL: Model<Api> = {
  id: 'gpt-scripted',
  name: 'Recovery Scripted Model',
  api: 'test-api',
  provider: 'test-provider',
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
const SECRET = 'confirmation-secret-0123456789abcdef'
const T0 = '2026-12-18T05:00:00.000Z'
const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'Test Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer test',
}

function ensureProductConversation(store: RuntimeStore, conversationId: string, actorId: string = ACTOR, createdAt: string = T0): void {
  try {
    store.getConversationDetail(actorId, conversationId)
    return
  } catch (error) {
    if (!(error instanceof RuntimeStoreError) || (error.code !== 'not_found' && error.code !== 'not_owned')) throw error
  }
  store.createConversation(actorId, { id: conversationId, title: conversationId, createdAt })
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

type Step = { readonly toolCall?: { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }; readonly text?: string }

function scriptedStream(steps: readonly Step[]): StreamFn {
  let index = 0
  return (model) => {
    const step = steps[index]
    index += 1
    const stream = createAssistantMessageEventStream()
    if (step === undefined) {
      const message = assistantMessage(model, [], 'error')
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'error', reason: 'error', error: message })
      return stream
    }
    const content: AssistantMessage['content'] = []
    if (step.text !== undefined) content.push({ type: 'text', text: step.text })
    if (step.toolCall !== undefined) {
      content.push({ type: 'toolCall', id: step.toolCall.id, name: step.toolCall.name, arguments: step.toolCall.arguments as never })
    }
    const message = assistantMessage(model, content, step.toolCall === undefined ? 'stop' : 'toolUse')
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: step.toolCall === undefined ? 'stop' : 'toolUse', message })
    return stream
  }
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
const writeTool: RegisteredTool = {
  manifest: {
    name: 'device.add',
    kind: 'device.command',
    title: '新增设备',
    description: '登记一台设备。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string', title: '设备编号' } }, required: ['deviceId'], additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    idempotency: { required: true },
    confirmation: { required: true, ttlSeconds: 300, card: 'create' },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.add', request: { type: 'http', method: 'POST', path: '/api/device/add' } } as unknown as Binding,
  validateInput: (() => ({ ok: true })) as InputValidator,
}
function registry(): ToolRegistry {
  return new ToolRegistry().register(readTool).register(writeTool)
}

const tempDirs: string[] = []
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-recovery-'))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

interface Backend {
  readonly baseUrl: string
  readonly count: () => number
  readonly close: () => Promise<void>
}
async function startBackend(responseDelayMs = 0): Promise<Backend> {
  let calls = 0
  const server: Server = createHttpServer((request, response) => {
    calls += 1
    request.resume()
    request.on('end', () => {
      const finish = (): void => {
        response.writeHead(200, { 'content-type': 'application/json' })
        if (request.url === '/api/device/add') response.end(JSON.stringify({ ok: true, id: 'd1' }))
        else response.end(JSON.stringify({ ok: true, devices: [{ id: 'dev-1' }] }))
      }
      if (responseDelayMs > 0) setTimeout(finish, responseDelayMs)
      else finish()
    })
  })
  const safePort = await findSafeLoopbackPort()
  await new Promise<void>((resolveListen) => server.listen(safePort, '127.0.0.1', resolveListen))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    count: () => calls,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.()
        server.close(() => resolveClose())
      }),
  }
}

function recoveryCoordinator(dbPath: string, baseUrl: string, steps: readonly Step[] = [], now: () => string = () => new Date().toISOString()) {
  const store = openRuntimeStore(dbPath)
  const tools = registry()
  const coordinator = createRunCoordinator({
    store,
    registry: tools,
    createTransport: () => createFetchTransport({ baseUrl, authorization: () => IDENTITY.authorization }),
    model: MODEL,
    streamFn: scriptedStream(steps),
    systemPrompt: SYSTEM_PROMPT,
    maxContextBytes: 128_000,
    confirmationSecret: SECRET,
    now,
    resolveRecoveryIdentity: (actorId) => (actorId === ACTOR ? IDENTITY : undefined),
  })
  const waits = new WaitService({ store, registry: tools, coordinator, now })
  return { store, registry: tools, coordinator, waits, close: () => store.close() }
}

async function seedRun(store: RuntimeStore, runId: string, conversationId: string, status: 'queued' | 'running'): Promise<void> {
  ensureProductConversation(store, conversationId)
  store.createRun(ACTOR, { id: runId, conversationId, createdAt: T0 })
  store.appendSessionEntry(ACTOR, { id: `entry_user_${runId}`, conversationId, createdAt: T0, runId, kind: 'user_input', text: `seed ${runId}` })
  if (status === 'running') store.updateRunStatus(ACTOR, runId, { status: 'running', at: T0 })
}

function waitForRun(coordinator: RunCoordinator, runId: string): Promise<import('@eosway/lodestar-spec').RunView> {
  return Promise.race([coordinator.waitForRun(runId), new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`run timeout: ${runId}`)), 8000))])
}

function seedDispatching(dbPath: string, runId: string, conversationId: string, evidences: readonly Record<string, unknown>[]): void {
  const seed = openRuntimeStore(dbPath)
  try {
    seedRunSync(seed, runId, conversationId)
    seed.createOperation(ACTOR, {
      id: `op_${runId}`,
      runId,
      toolName: 'alarm.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'ready',
      argsRaw: { q: 'evidence' },
      argsSummary: { q: 'evidence' },
      createdAt: T0,
    })
    seed.claimOperation(ACTOR, runId, `op_${runId}`, '2026-12-18T05:00:01.000Z')
    for (const [index, evidence] of evidences.entries()) {
      seed.recordToolEvidence(ACTOR, {
        id: `ev_${runId}_${index}`,
        runId,
        operationId: `op_${runId}`,
        inputVersion: 1,
        ...(evidence as object),
      } as never)
    }
  } finally {
    seed.close()
  }
}
function seedRunSync(store: RuntimeStore, runId: string, conversationId: string): void {
  ensureProductConversation(store, conversationId)
  store.createRun(ACTOR, { id: runId, conversationId, createdAt: T0 })
  store.appendSessionEntry(ACTOR, { id: `entry_user_${runId}`, conversationId, createdAt: T0, runId, kind: 'user_input', text: 'seed dispatching' })
  store.updateRunStatus(ACTOR, runId, { status: 'running', at: T0 })
}

const CRASH_CHILD = resolve(import.meta.dirname, '../support/integration/crash-child.mjs')
const SERVER_DIR = resolve(import.meta.dirname, '../..')

async function spawnCrash(scenario: Record<string, unknown>, timeoutMs = 30_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, [CRASH_CHILD, JSON.stringify(scenario)], { cwd: SERVER_DIR, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectSpawn(new Error(`crash child timeout; stdout=${stdout}; stderr=${stderr}`))
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      rejectSpawn(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveSpawn({ code, stdout, stderr })
    })
  })
}

describe('recovery and startup reconciliation', () => {
  it('replays run submission idempotency across reopen without creating another run', async () => {
    const dbPath = tempDbPath()
    const first = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [{ text: 'First answer.' }])
    ensureProductConversation(first.store, 'conv_n7')
    const submitted = first.waits.submitRun(IDENTITY, { input: 'remember me', conversationId: 'conv_n7' }, 'key_n7')
    expect(submitted.status).toBe(202)
    const runId = submitted.body.runId
    await waitForRun(first.coordinator, runId)
    first.close()
    const second = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [{ text: 'Should not be called.' }])
    try {
      const replay = second.waits.submitRun(IDENTITY, { input: 'remember me', conversationId: 'conv_n7' }, 'key_n7')
      expect(replay).toEqual({ status: 202, body: { runId, conversationId: 'conv_n7', replayed: true } })
      expect(() => second.waits.submitRun(IDENTITY, { input: 'different body', conversationId: 'conv_n7' }, 'key_n7')).toThrowError(
        expect.objectContaining({ code: 'idempotency_key_conflict', status: 409 })
      )
      const entries = second.store.listConversationEntriesForActor(ACTOR, 'conv_n7', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
      expect(second.store.findRunSubmission(ACTOR, 'key_n7')).toMatchObject({ runId, bodyDigest: expect.any(String) })
    } finally {
      second.close()
    }
  })

  it('retries an interrupted model request from persisted projection without executing any tool', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    await seedRun(seed, 'run_model', 'conv_model', 'running')
    seed.close()
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Model recovered.' }])
    try {
      await rec.coordinator.recover()
      const final = await waitForRun(rec.coordinator, 'run_model')
      expect(final).toMatchObject({ status: 'completed', answer: 'Model recovered.' })
      expect(rec.coordinator.getTrace('run_model')?.driverRuns).toBe(1)
      expect(rec.store.listOperations(ACTOR, 'run_model')).toHaveLength(0)
      expect(backend.count()).toBe(0)
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_model', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('lets approval or expiry win once at run recovery and rejects the losing transition', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [
      { toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } },
      { text: 'Approved once.' },
      { toolCall: { id: 'call_2', name: 'device.add', arguments: { deviceId: 'd2' } } },
      { text: 'Expired once.' },
    ])
    try {
      ensureProductConversation(rec.store, 'conv_race_a')
      ensureProductConversation(rec.store, 'conv_race_e')
      const submitted = rec.coordinator.submit({
        idempotencyKey: 'recovery-race-approve',
        identity: IDENTITY,
        text: 'approve race',
        conversationId: 'conv_race_a',
        runId: 'run_race_a',
      })
      submitted.created.catch(() => undefined)
      submitted.completed.catch(() => undefined)
      let openWait: ReturnType<RuntimeStore['listWaits']>[number] | undefined
      for (let attempt = 0; attempt < 300 && openWait === undefined; attempt += 1) {
        openWait = rec.store.listWaits(ACTOR, 'run_race_a').find((item) => item.status === 'open')
        if (openWait === undefined) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(openWait).toBeDefined()
      const decided = await rec.waits.decide(IDENTITY, 'run_race_a', openWait!.id, { decision: 'approve' })
      expect(decided.status).toBe(201)
      expect(await rec.waits.sweepExpired('2099-01-01T00:00:00.000Z')).toBe(0)
      expect(await waitForRun(rec.coordinator, 'run_race_a')).toMatchObject({ status: 'completed', answer: 'Approved once.' })
      expect(backend.count()).toBe(1)
      expect(rec.store.listOperations(ACTOR, 'run_race_a')[0]).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })

      const submittedSecond = rec.coordinator.submit({
        idempotencyKey: 'recovery-race-expire',
        identity: IDENTITY,
        text: 'expire race',
        conversationId: 'conv_race_e',
        runId: 'run_race_e',
      })
      submittedSecond.created.catch(() => undefined)
      submittedSecond.completed.catch(() => undefined)
      let waitSecond: ReturnType<RuntimeStore['listWaits']>[number] | undefined
      for (let attempt = 0; attempt < 300 && waitSecond === undefined; attempt += 1) {
        waitSecond = rec.store.listWaits(ACTOR, 'run_race_e').find((item) => item.status === 'open')
        if (waitSecond === undefined) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(waitSecond).toBeDefined()
      const afterExpiry = new Date(Date.parse(waitSecond!.expiresAt) + 1000).toISOString()
      expect(await rec.waits.sweepExpired(afterExpiry)).toBe(1)
      expect(await waitForRun(rec.coordinator, 'run_race_e')).toMatchObject({ status: 'completed', answer: 'Expired once.' })
      expect(backend.count()).toBe(1)
      expect(rec.store.listOperations(ACTOR, 'run_race_e')[0]).toMatchObject({ status: 'expired', outcome: { kind: 'expired', outbound: false } })
      await expect(rec.waits.decide(IDENTITY, 'run_race_e', waitSecond!.id, { decision: 'approve' })).rejects.toMatchObject({ status: 409 })
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('requeues a persisted queued run and completes it from durable entries', async () => {
    const dbPath = tempDbPath()
    const seed = openRuntimeStore(dbPath)
    await seedRun(seed, 'run_queued', 'conv_queued', 'queued')
    seed.close()
    const rec = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [{ text: 'Queued recovered.' }])
    try {
      await rec.coordinator.recover()
      const final = await waitForRun(rec.coordinator, 'run_queued')
      expect(final).toMatchObject({ status: 'completed', answer: 'Queued recovered.' })
      expect(rec.coordinator.getTrace('run_queued')?.driverRuns).toBe(1)
      expect(rec.store.listOperations(ACTOR, 'run_queued')).toHaveLength(0)
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_queued', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
    } finally {
      rec.close()
    }
  })

  it('dispatches a persisted ready operation exactly once after recovery', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    await seedRun(seed, 'run_ready', 'conv_ready', 'running')
    seed.createOperation(ACTOR, {
      id: 'op_ready',
      runId: 'run_ready',
      toolName: 'alarm.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'ready',
      argsRaw: { q: 'ready' },
      argsSummary: { q: 'ready' },
      createdAt: T0,
    })
    seed.appendSessionEntry(ACTOR, {
      id: 'entry_asst_ready',
      conversationId: 'conv_ready',
      createdAt: T0,
      runId: 'run_ready',
      kind: 'assistant_message',
      text: '',
      toolCalls: [{ operationId: 'op_ready', toolName: 'alarm.query', toolKind: 'business.query', arguments: { q: 'ready' } }],
    })
    seed.close()
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Ready done.' }])
    try {
      await rec.coordinator.recover()
      const final = await waitForRun(rec.coordinator, 'run_ready')
      expect(final).toMatchObject({ status: 'completed', answer: 'Ready done.' })
      expect(backend.count()).toBe(1)
      expect(rec.store.listOperations(ACTOR, 'run_ready')[0]).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_ready', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('reconciles dispatching operations from contract-conformant recovery evidence without calling the backend', async () => {
    const successDb = tempDbPath()
    seedDispatching(successDb, 'run_ev_ok', 'conv_ev_ok', [
      { kind: 'recovery', ok: true, outbound: true, summary: 'Recovered summary', elapsedMs: 12, createdAt: '2026-12-18T05:00:02.000Z' },
    ])
    const success = recoveryCoordinator(successDb, 'http://127.0.0.1:1', [{ text: 'After reconcile.' }])
    try {
      await success.coordinator.recover()
      const final = await waitForRun(success.coordinator, 'run_ev_ok')
      expect(final).toMatchObject({ status: 'completed', answer: 'After reconcile.' })
      const [op] = success.store.listOperations(ACTOR, 'run_ev_ok')
      expect(op).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
      if (op?.outcome?.kind === 'succeeded') expect(op.outcome.result?.summary).toBe('Recovered summary')
      const entries = success.store.listConversationEntriesForActor(ACTOR, 'conv_ev_ok', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
    } finally {
      success.close()
    }
    const failDb = tempDbPath()
    seedDispatching(failDb, 'run_ev_fail', 'conv_ev_fail', [
      { kind: 'recovery', ok: false, outbound: true, code: 'TIMEOUT', reason: 'upstream confirmed timeout', createdAt: '2026-12-18T05:00:02.000Z' },
    ])
    const fail = recoveryCoordinator(failDb, 'http://127.0.0.1:1', [{ text: 'After failed reconcile.' }])
    try {
      await fail.coordinator.recover()
      expect(await waitForRun(fail.coordinator, 'run_ev_fail')).toMatchObject({ status: 'completed', answer: 'After failed reconcile.' })
      expect(fail.store.listOperations(ACTOR, 'run_ev_fail')[0]).toMatchObject({
        status: 'failed',
        outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT' },
      })
    } finally {
      fail.close()
    }
  })

  it('rejects non-contract dispatching evidence and settles unknown(recovery_unconfirmed) without backend calls', async () => {
    const invalid: readonly (readonly Record<string, unknown>[])[] = [
      [{ kind: 'result', ok: true, outbound: true, summary: 'not recovery', createdAt: '2026-12-18T05:00:02.000Z' }],
      [{ kind: 'recovery', ok: true, outbound: true, summary: 'stale', createdAt: T0 }],
      [
        { kind: 'recovery', ok: true, outbound: true, summary: 'one', createdAt: '2026-12-18T05:00:02.000Z' },
        { kind: 'recovery', ok: true, outbound: true, summary: 'two', createdAt: '2026-12-18T05:00:03.000Z' },
      ],
    ]
    for (const [index, evidences] of invalid.entries()) {
      const runId = `run_ev_bad_${index}`
      const dbPath = tempDbPath()
      seedDispatching(dbPath, runId, `conv_ev_bad_${index}`, evidences)
      const rec = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [{ text: 'must not run' }])
      try {
        await rec.coordinator.recover()
        const final = rec.store.getRun(ACTOR, runId)
        expect(final.status).toBe('failed')
        expect(final.failure).toMatchObject({ code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false })
        expect(rec.store.listOperations(ACTOR, runId)[0]).toMatchObject({
          status: 'unknown',
          outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
        })
        const entries = rec.store.listConversationEntriesForActor(ACTOR, `conv_ev_bad_${index}`, 0, 100).entries
        expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      } finally {
        rec.close()
      }
    }
  })

  it('expires a persisted open approval wait on startup using its durable expires_at and rejects a late approval', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    try {
      await seedRun(seed, 'run_expired', 'conv_expired', 'running')
      seed.createOperation(ACTOR, {
        id: 'op_expired',
        runId: 'run_expired',
        toolName: 'device.add',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'd1' },
        argsSummary: { deviceId: 'd1' },
        createdAt: T0,
      })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_asst_expired',
        conversationId: 'conv_expired',
        createdAt: T0,
        runId: 'run_expired',
        kind: 'assistant_message',
        text: '',
        toolCalls: [{ operationId: 'op_expired', toolName: 'device.add', toolKind: 'device.command', arguments: { deviceId: 'd1' } }],
      })
      seed.openWait(ACTOR, {
        id: 'wait_expired',
        runId: 'run_expired',
        operationId: 'op_expired',
        kind: 'approval',
        createdAt: T0,
        expiresAt: '2026-12-18T05:00:05.000Z',
        summary: '确认执行工具 新增设备',
        argsRedacted: { deviceId: 'd1' },
        card: 'create',
      })
      seed.updateRunStatus(ACTOR, 'run_expired', { status: 'waiting', at: T0 })
    } finally {
      seed.close()
    }
    const now = (): string => '2026-12-18T05:10:00.000Z'
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Expired after restart.' }], now)
    try {
      await rec.coordinator.recover()
      const final = await waitForRun(rec.coordinator, 'run_expired')
      expect(final).toMatchObject({ status: 'completed', answer: 'Expired after restart.' })
      expect(backend.count()).toBe(0)
      expect(rec.store.listWaits(ACTOR, 'run_expired')).toMatchObject([{ id: 'wait_expired', status: 'expired' }])
      expect(rec.store.listOperations(ACTOR, 'run_expired')[0]).toMatchObject({
        status: 'expired',
        outcome: { kind: 'expired', outbound: false, waitId: 'wait_expired' },
      })
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_expired', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      const toolResult = entries[2]
      if (toolResult?.kind !== 'tool_result') throw new Error('expected tool_result')
      expect(toolResult.status).toBe('expired')
      await expect(rec.waits.decide(IDENTITY, 'run_expired', 'wait_expired', { decision: 'approve' })).rejects.toMatchObject({ status: 409 })
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('cancels a recovered run before dispatch and never executes its ready operation', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    try {
      await seedRun(seed, 'run_cancel', 'conv_cancel', 'running')
      seed.createOperation(ACTOR, {
        id: 'op_cancel',
        runId: 'run_cancel',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'cancel' },
        argsSummary: { q: 'cancel' },
        createdAt: T0,
      })
      seed.requestCancel(ACTOR, 'run_cancel', '2026-12-18T05:00:01.000Z')
    } finally {
      seed.close()
    }
    const rec = recoveryCoordinator(dbPath, backend.baseUrl)
    try {
      await rec.coordinator.recover()
      expect(rec.store.getRun(ACTOR, 'run_cancel').status).toBe('cancelled')
      expect(backend.count()).toBe(0)
      expect(rec.store.listOperations(ACTOR, 'run_cancel')[0]).toMatchObject({ status: 'cancelled', outcome: { kind: 'cancelled', outbound: false } })
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('recovers a process killed after outbound before persistence as unknown without sending it again', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'tool_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'after_outbound_before_persist',
        runId: 'run_crash',
        conversationId: 'conv_crash',
        toolName: 'alarm.query',
      })
      expect(crash.stdout).toContain('RUN:run_crash')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(1)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'unused' }])
      try {
        await rec.coordinator.recover()
        const run = rec.store.getRun(ACTOR, 'run_crash')
        expect(run.status).toBe('failed')
        expect(run.failure).toMatchObject({ code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false })
        expect(rec.store.listOperations(ACTOR, 'run_crash')[0]).toMatchObject({
          status: 'unknown',
          outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
        })
        expect(rec.store.listAudits(ACTOR, 'run_crash')).toHaveLength(0)
        await rec.coordinator.recover()
        expect(backend.count()).toBe(1)
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  }, 30_000)

  it('recovers a process killed after the result was persisted but before the transcript without resending the tool', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'tool_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'after_result_before_transcript',
        runId: 'run_c3',
        conversationId: 'conv_c3',
        toolName: 'alarm.query',
      })
      expect(crash.stdout).toContain('RUN:run_c3')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(1)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Recovered transcript.' }])
      try {
        await rec.coordinator.recover()
        const final = await waitForRun(rec.coordinator, 'run_c3')
        expect(final).toMatchObject({ status: 'completed', answer: 'Recovered transcript.' })
        expect(backend.count()).toBe(1)
        const [op] = rec.store.listOperations(ACTOR, 'run_c3')
        expect(op).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
        const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_c3', 0, 100).entries
        expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
        const toolResult = entries[2]
        if (toolResult?.kind !== 'tool_result') throw new Error('expected tool_result')
        expect(toolResult).toMatchObject({ operationId: op.id, status: 'succeeded', isError: false })
        expect(rec.coordinator.getTrace('run_c3')?.modelRequests).toHaveLength(1)
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  }, 30_000)
})
