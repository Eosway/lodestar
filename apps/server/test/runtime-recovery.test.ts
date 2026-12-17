import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AddressInfo } from 'node:net'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, createFetchTransport, type InputValidator, type RegisteredTool } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import { createDevIdentityResolver, type RequestIdentity } from '../src/identity.js'
import { createRunCoordinator, type RunCoordinator } from '../src/run/coordinator/index.js'
import { WaitService } from '../src/run/waits/index.js'
import { createRuntimeHttpServer } from '../src/http/runtime-routes.js'
import { openRuntimeStore, type RuntimeStore } from '../src/store/index.js'

const ACTOR = 'actor_w4'
const SYSTEM_PROMPT = 'You are the W4 recovery scripted assistant.'
const MODEL: Model<Api> = {
  id: 'gpt-w4-scripted',
  name: 'W4 Scripted Model',
  api: 'w4-test-api',
  provider: 'w4-test-provider',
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
const SECRET = 'w4-confirmation-secret-0123456789abcdef'
const T0 = '2026-12-18T05:00:00.000Z'
const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'W4 Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer w4',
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
  binding: {
    tool: 'alarm.query',
    request: { type: 'http', method: 'POST', path: '/api/alert/data/list' },
  } as unknown as Binding,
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
  binding: {
    tool: 'device.add',
    request: { type: 'http', method: 'POST', path: '/api/device/add' },
  } as unknown as Binding,
  validateInput: (() => ({ ok: true })) as InputValidator,
}

function registry(): ToolRegistry {
  return new ToolRegistry().register(readTool).register(writeTool)
}

const tempDirs: string[] = []
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-w4-'))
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
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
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

interface CoordinatorFixture {
  readonly store: RuntimeStore
  readonly registry: ToolRegistry
  readonly coordinator: RunCoordinator
  readonly waits: WaitService
  readonly close: () => void
}

function recoveryCoordinator(dbPath: string, baseUrl: string, steps: readonly Step[] = []): CoordinatorFixture {
  const store = openRuntimeStore(dbPath)
  const tools = registry()
  const now = (): string => new Date().toISOString()
  const coordinator = createRunCoordinator({
    store,
    registry: tools,
    createTransport: () =>
      createFetchTransport({
        baseUrl,
        authorization: () => IDENTITY.authorization,
      }),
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
  store.createRun(ACTOR, { id: runId, conversationId, createdAt: T0 })
  store.appendSessionEntry(ACTOR, {
    id: `entry_user_${runId}`,
    conversationId,
    createdAt: T0,
    runId,
    kind: 'user_input',
    text: `seed ${runId}`,
  })
  if (status === 'running') store.updateRunStatus(ACTOR, runId, { status: 'running', at: T0 })
}

async function until<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = fn()
    if (value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition timed out')
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
}

function waitForRun(coordinator: RunCoordinator, runId: string): Promise<import('@eosway/lodestar-spec').RunView> {
  return Promise.race([coordinator.waitForRun(runId), new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`run timeout: ${runId}`)), 8000))])
}

interface CrashResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

const CRASH_CHILD = resolve(import.meta.dirname, 'helpers/w4-crash-child.mjs')
const SERVER_DIR = resolve(import.meta.dirname, '..')

async function spawnCrash(scenario: Record<string, unknown>, timeoutMs = 30_000): Promise<CrashResult> {
  return new Promise((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, [CRASH_CHILD, JSON.stringify(scenario)], {
      cwd: SERVER_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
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

function parseFrames(text: string): number[] {
  const seqs: number[] = []
  for (const match of text.matchAll(/(?:^|\n)id: (\d+)\n/g)) seqs.push(Number(match[1]))
  return seqs
}

describe('W4 recovery: durable N7 idempotency and startup reconciliation', () => {
  it('replays N7 submit idempotency across reopen without creating another run or writing legacy tables', async () => {
    const dbPath = tempDbPath()
    const first = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [{ text: 'First answer.' }])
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
    const db = new DatabaseSync(dbPath)
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as { name: string }[]).map((row) => row.name)
      for (const legacy of ['runs', 'run_events', 'tool_invocations', 'items', 'conversations']) expect(tables).not.toContain(legacy)
    } finally {
      db.close()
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
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Queued recovered.')
      expect(rec.coordinator.getTrace('run_queued')?.driverRuns).toBe(1)
      expect(rec.store.listOperations(ACTOR, 'run_queued')).toHaveLength(0)
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_queued', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
    } finally {
      rec.close()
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
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Model recovered.')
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
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Ready done.')
      expect(backend.count()).toBe(1)
      const [op] = rec.store.listOperations(ACTOR, 'run_ready')
      expect(op).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_ready', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('reconciles a persisted dispatching operation from business evidence without calling the backend again', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    await seedRun(seed, 'run_evidence', 'conv_evidence', 'running')
    seed.createOperation(ACTOR, {
      id: 'op_evidence',
      runId: 'run_evidence',
      toolName: 'alarm.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'ready',
      argsRaw: { q: 'evidence' },
      argsSummary: { q: 'evidence' },
      createdAt: T0,
    })
    seed.claimOperation(ACTOR, 'run_evidence', 'op_evidence', T0)
    seed.recordToolEvidence(ACTOR, {
      id: 'ev_result',
      runId: 'run_evidence',
      operationId: 'op_evidence',
      inputVersion: 1,
      kind: 'result',
      ok: true,
      outbound: true,
      summary: '业务已完成并持久化',
      elapsedMs: 12,
      waitMs: 0,
      createdAt: T0,
    })
    seed.close()
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Evidence recovered.' }])
    try {
      await rec.coordinator.recover()
      const final = await waitForRun(rec.coordinator, 'run_evidence')
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Evidence recovered.')
      expect(backend.count()).toBe(0)
      const [op] = rec.store.listOperations(ACTOR, 'run_evidence')
      expect(op).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true, result: { summary: '业务已完成并持久化' } } })
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_evidence', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      const toolResult = entries[2]
      if (toolResult?.kind !== 'tool_result') throw new Error('expected tool_result')
      expect(toolResult.status).toBe('succeeded')
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('fails a recovered run with an unresolved unknown operation instead of completing it', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    await seedRun(seed, 'run_unknown', 'conv_unknown', 'running')
    seed.createOperation(ACTOR, {
      id: 'op_unknown',
      runId: 'run_unknown',
      toolName: 'alarm.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'ready',
      argsRaw: { q: 'unknown' },
      argsSummary: { q: 'unknown' },
      createdAt: T0,
    })
    seed.claimOperation(ACTOR, 'run_unknown', 'op_unknown', T0)
    seed.settleOperation(ACTOR, 'run_unknown', 'op_unknown', {
      at: T0,
      outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' },
    })
    seed.close()
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'must not complete.' }])
    try {
      await rec.coordinator.recover()
      const final = rec.store.getRun(ACTOR, 'run_unknown')
      expect(final.status).toBe('failed')
      expect(final.failure).toEqual({ code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false, message: expect.any(String) })
      expect(rec.store.listConversationEntriesForActor(ACTOR, 'conv_unknown', 0, 100).entries.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(backend.count()).toBe(0)
      await expect(rec.coordinator.waitForRun('run_unknown')).rejects.toThrow('unknown run')
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('cancels a recovered run before dispatch and never executes its ready operation', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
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
    seed.close()
    const rec = recoveryCoordinator(dbPath, backend.baseUrl)
    try {
      await rec.coordinator.recover()
      const final = rec.store.getRun(ACTOR, 'run_cancel')
      expect(final.status).toBe('cancelled')
      expect(backend.count()).toBe(0)
      expect(rec.store.listOperations(ACTOR, 'run_cancel')[0]).toMatchObject({ status: 'cancelled', outcome: { kind: 'cancelled', outbound: false } })
    } finally {
      rec.close()
      await backend.close()
    }
  })
})

describe('W4 recovery: process-level D.4 crash injection', () => {
  it('before outbound: kills the child before runTool and recovers dispatching as unknown with zero backend calls', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'tool_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'before_outbound',
        runId: 'run_c1',
        conversationId: 'conv_c1',
        toolName: 'alarm.query',
      })
      expect(crash.stdout).toContain('RUN:run_c1')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(0)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'unused' }])
      try {
        await rec.coordinator.recover()
        const run = rec.store.getRun(ACTOR, 'run_c1')
        expect(run.status).toBe('failed')
        expect(run.failure).toMatchObject({ code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false })
        const [op] = rec.store.listOperations(ACTOR, 'run_c1')
        expect(op).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' } })
        expect(rec.store.listConversationEntriesForActor(ACTOR, 'conv_c1', 0, 100).entries.map((entry) => entry.kind)).toEqual(['user_input'])
        await rec.coordinator.recover()
        expect(backend.count()).toBe(0)
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  })

  it('after outbound before persist: counts one backend call and never resends the unknown operation', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'tool_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'after_outbound_before_persist',
        runId: 'run_c2',
        conversationId: 'conv_c2',
        toolName: 'alarm.query',
      })
      expect(crash.stdout).toContain('RUN:run_c2')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(1)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'unused' }])
      try {
        await rec.coordinator.recover()
        const run = rec.store.getRun(ACTOR, 'run_c2')
        expect(run.status).toBe('failed')
        expect(run.failure).toMatchObject({ code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false })
        const [op] = rec.store.listOperations(ACTOR, 'run_c2')
        expect(op).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' } })
        expect(rec.store.listAudits(ACTOR, 'run_c2')).toHaveLength(0)
        expect(backend.count()).toBe(1)
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  })

  it('after result persisted before transcript: resumes from the durable operation without calling the backend again', async () => {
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
        expect(final.status).toBe('completed')
        expect(final.answer).toBe('Recovered transcript.')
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
  })

  it('before decision persisted: keeps the open wait across restart and executes once after a fresh approval', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'decision_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'before_decision_persist',
        runId: 'run_d4',
        conversationId: 'conv_d4',
      })
      expect(crash.stdout).toContain('RUN:run_d4')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(0)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Approved after crash.' }])
      try {
        await rec.coordinator.recover()
        const openBefore = rec.store.listWaits(ACTOR, 'run_d4').find((wait) => wait.status === 'open')
        expect(openBefore).toBeDefined()
        expect(rec.store.getRun(ACTOR, 'run_d4').status).toBe('waiting')
        expect(backend.count()).toBe(0)
        const decided = await rec.waits.decide(IDENTITY, 'run_d4', openBefore!.id, { decision: 'approve' })
        expect(decided.status).toBe(201)
        const final = await waitForRun(rec.coordinator, 'run_d4')
        expect(final.status).toBe('completed')
        expect(final.answer).toBe('Approved after crash.')
        expect(backend.count()).toBe(1)
        const [op] = rec.store.listOperations(ACTOR, 'run_d4')
        expect(op).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  })

  it('after decision persisted: fails closed without the in-memory approver identity and never calls the backend', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'decision_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'after_decision_persist',
        runId: 'run_d5',
        conversationId: 'conv_d5',
      })
      expect(crash.stdout).toContain('RUN:run_d5')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(0)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Fail-closed recovered.' }])
      try {
        await rec.coordinator.recover()
        const final = await waitForRun(rec.coordinator, 'run_d5')
        expect(final.status).toBe('completed')
        expect(final.answer).toBe('Fail-closed recovered.')
        expect(backend.count()).toBe(0)
        const [op] = rec.store.listOperations(ACTOR, 'run_d5')
        expect(op).toMatchObject({
          status: 'failed',
          outcome: { kind: 'failed', outbound: false, code: 'PERMISSION_DENIED', reason: 'APPROVAL_PERMISSION_UNAVAILABLE', retryable: false },
        })
        const audits = rec.store.listAudits(ACTOR, 'run_d5')
        expect(audits.some((audit) => audit.outbound === false && audit.reason === 'APPROVAL_PERMISSION_UNAVAILABLE')).toBe(true)
        expect(JSON.stringify(audits)).not.toContain(SECRET)
        const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_d5', 0, 100).entries
        expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
        const toolResult = entries[2]
        if (toolResult?.kind !== 'tool_result') throw new Error('expected tool_result')
        expect(toolResult).toMatchObject({ status: 'failed', isError: true, code: 'PERMISSION_DENIED' })
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  })

  it('mid outbox delivery: after a hard kill the persisted outbox replays remaining events contiguously', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const pending = spawn(
        process.execPath,
        [CRASH_CHILD, JSON.stringify({ kind: 'outbox_crash', dbPath, crashPoint: 'outbox_mid_delivery', conversationId: 'conv_outbox' })],
        {
          cwd: SERVER_DIR,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      )
      const exited = new Promise<number | null>((resolveExit) => pending.on('close', resolveExit))
      let stdout = ''
      let stderr = ''
      let port: number | undefined
      let runId: string | undefined
      pending.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
        const portMatch = /PORT:(\d+)/.exec(stdout)
        const runMatch = /RUN:([A-Za-z0-9_-]+)/.exec(stdout)
        if (portMatch !== null) port = Number(portMatch[1])
        if (runMatch !== null) runId = runMatch[1]
      })
      pending.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      await until(() => (port !== undefined && runId !== undefined ? { port, runId } : undefined), 15_000)
      let received = ''
      try {
        const response = await fetch(`http://127.0.0.1:${port}/runs/${runId}/events?after=0`)
        received = await response.text()
      } catch {
        // 进程被 SIGKILL 时连接会中断；已收到的帧保留在 received 中。
      }
      const code = await exited
      expect(code).not.toBe(0)
      const receivedSeqs = parseFrames(received)
      expect(receivedSeqs).toEqual([...receivedSeqs].sort((a, b) => a - b))
      expect(backend.count()).toBe(0)

      const rec = recoveryCoordinator(dbPath, backend.baseUrl)
      try {
        const before = rec.store.getRun(ACTOR, runId!)
        expect(before.status).toBe('completed')
        expect(before.answer).toBe('Outbox answer.')
        const persisted = rec.store.readRunEvents(ACTOR, runId!, { afterSeq: 0, limit: 1000 })
        const persistedSeqs = persisted.events.map((event) => event.seq)
        expect(persistedSeqs).toEqual(Array.from({ length: before.lastEventSeq }, (_, index) => index + 1))
        expect(persisted.events[persisted.events.length - 1]?.type).toBe('run.finished')
        expect(receivedSeqs).toEqual(persistedSeqs.slice(0, receivedSeqs.length))
        const cursor = receivedSeqs.length === 0 ? 0 : receivedSeqs[receivedSeqs.length - 1]!

        // 重开恢复服务：SSE 只从持久发件箱按 Last-Event-ID 续传，不再触发任何执行。
        const server = createRuntimeHttpServer({
          identity: createDevIdentityResolver({ id: ACTOR, name: 'W4 Actor', permissions: ['alarm:read', 'alarm:write'], authorization: 'Bearer w4' }),
          store: rec.store,
          waits: rec.waits,
          pollMs: 10,
          heartbeatMs: 1000,
        })
        await server.listen({ port: 0, host: '127.0.0.1' })
        const restPort = (server.server.address() as AddressInfo).port
        try {
          const resumed = await fetch(`http://127.0.0.1:${restPort}/runs/${runId}/events`, { headers: { 'last-event-id': String(cursor) } })
          const resumedText = await resumed.text()
          const resumedSeqs = parseFrames(resumedText)
          expect(resumedSeqs).toEqual(persistedSeqs.filter((seq) => seq > cursor))
          expect(resumedText).toContain('"type":"run.finished"')
          const after = rec.store.getRun(ACTOR, runId!)
          expect(after.lastEventSeq).toBe(before.lastEventSeq)
          expect(after.endedAt).toBe(before.endedAt)
          expect(rec.store.readRunEvents(ACTOR, runId!, { afterSeq: 0, limit: 1000 }).events).toHaveLength(persistedSeqs.length)
        } finally {
          await server.close()
        }
      } finally {
        rec.close()
      }
      expect(stderr).not.toContain('CRASH_CHILD_ERROR')
    } finally {
      await backend.close()
    }
  })
})

describe('W4 recovery: restart expiry and first-transition-wins races', () => {
  it('expires a persisted open wait on startup using its durable expires_at without calling the backend', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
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
    seed.close()
    const store = openRuntimeStore(dbPath)
    const tools = registry()
    const coordinator = createRunCoordinator({
      store,
      registry: tools,
      createTransport: () => createFetchTransport({ baseUrl: backend.baseUrl, authorization: () => IDENTITY.authorization }),
      model: MODEL,
      streamFn: scriptedStream([{ text: 'Expired after restart.' }]),
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 128_000,
      confirmationSecret: SECRET,
      now: () => '2026-12-18T05:10:00.000Z',
      resolveRecoveryIdentity: (actorId) => (actorId === ACTOR ? IDENTITY : undefined),
    })
    const waits = new WaitService({ store, registry: tools, coordinator, now: () => '2026-12-18T05:10:00.000Z' })
    try {
      await coordinator.recover()
      const final = await waitForRun(coordinator, 'run_expired')
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Expired after restart.')
      expect(backend.count()).toBe(0)
      expect(store.listWaits(ACTOR, 'run_expired')).toMatchObject([{ id: 'wait_expired', status: 'expired' }])
      const [op] = store.listOperations(ACTOR, 'run_expired')
      expect(op).toMatchObject({ status: 'expired', outcome: { kind: 'expired', outbound: false, waitId: 'wait_expired' } })
      const entries = store.listConversationEntriesForActor(ACTOR, 'conv_expired', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      const toolResult = entries[2]
      if (toolResult?.kind !== 'tool_result') throw new Error('expected tool_result')
      expect(toolResult.status).toBe('expired')
      await expect(waits.decide(IDENTITY, 'run_expired', 'wait_expired', { decision: 'approve' })).rejects.toMatchObject({ status: 409 })
    } finally {
      store.close()
      await backend.close()
    }
  })

  it('keeps a dispatching execution to one backend call when cancellation is accepted mid-flight', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend(150)
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [
      { toolCall: { id: 'call_1', name: 'alarm.query', arguments: { q: 'slow' } } },
      { text: 'never reached' },
    ])
    try {
      const submitted = rec.coordinator.submit({ identity: IDENTITY, text: 'race cancel', conversationId: 'conv_race_cancel', runId: 'run_race_cancel' })
      submitted.created.catch(() => undefined)
      submitted.completed.catch(() => undefined)
      await until(() => (backend.count() === 1 ? true : undefined))
      const accepted = await rec.waits.cancel(IDENTITY, 'run_race_cancel')
      expect(accepted.status).toBe(202)
      expect(accepted.body).toMatchObject({ runId: 'run_race_cancel', accepted: true })
      const final = await waitForRun(rec.coordinator, 'run_race_cancel')
      expect(final.status).toBe('cancelled')
      expect(backend.count()).toBe(1)
      const [op] = rec.store.listOperations(ACTOR, 'run_race_cancel')
      expect(op).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
      await expect(rec.waits.cancel(IDENTITY, 'run_race_cancel')).rejects.toMatchObject({ code: 'run_finished', status: 409 })
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('lets either approval or expiry win once depending on which transition commits first', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [
      { toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } },
      { text: 'Approved once.' },
      { toolCall: { id: 'call_2', name: 'device.add', arguments: { deviceId: 'd2' } } },
      { text: 'Expired once.' },
    ])
    try {
      const submitted = rec.coordinator.submit({ identity: IDENTITY, text: 'approve race', conversationId: 'conv_race_a', runId: 'run_race_a' })
      submitted.created.catch(() => undefined)
      submitted.completed.catch(() => undefined)
      const wait = await until(() => rec.store.listWaits(ACTOR, 'run_race_a').find((item) => item.status === 'open'))
      const decided = await rec.waits.decide(IDENTITY, 'run_race_a', wait.id, { decision: 'approve' })
      expect(decided.status).toBe(201)
      const expiredAfterApproval = await rec.waits.sweepExpired('2099-01-01T00:00:00.000Z')
      expect(expiredAfterApproval).toBe(0)
      const approvedFinal = await waitForRun(rec.coordinator, 'run_race_a')
      expect(approvedFinal.status).toBe('completed')
      expect(approvedFinal.answer).toBe('Approved once.')
      expect(backend.count()).toBe(1)
      expect(rec.store.listOperations(ACTOR, 'run_race_a')[0]).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })

      const submittedSecond = rec.coordinator.submit({ identity: IDENTITY, text: 'expire race', conversationId: 'conv_race_e', runId: 'run_race_e' })
      submittedSecond.created.catch(() => undefined)
      submittedSecond.completed.catch(() => undefined)
      const waitSecond = await until(() => rec.store.listWaits(ACTOR, 'run_race_e').find((item) => item.status === 'open'))
      const afterExpiry = new Date(Date.parse(waitSecond.expiresAt) + 1000).toISOString()
      const expiredCount = await rec.waits.sweepExpired(afterExpiry)
      expect(expiredCount).toBe(1)
      const expiredFinal = await waitForRun(rec.coordinator, 'run_race_e')
      expect(expiredFinal.status).toBe('completed')
      expect(expiredFinal.answer).toBe('Expired once.')
      expect(backend.count()).toBe(1)
      expect(rec.store.listOperations(ACTOR, 'run_race_e')[0]).toMatchObject({ status: 'expired', outcome: { kind: 'expired', outbound: false } })
      await expect(rec.waits.decide(IDENTITY, 'run_race_e', waitSecond.id, { decision: 'approve' })).rejects.toMatchObject({ status: 409 })
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('refuses to claim a ready operation when a durable cancellation request already exists', async () => {
    const dbPath = tempDbPath()
    const seed = openRuntimeStore(dbPath)
    await seedRun(seed, 'run_cancel_claim', 'conv_cancel_claim', 'running')
    seed.createOperation(ACTOR, {
      id: 'op_cancel_claim',
      runId: 'run_cancel_claim',
      toolName: 'alarm.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'ready',
      argsRaw: { q: 'cancel-claim' },
      argsSummary: { q: 'cancel-claim' },
      createdAt: T0,
    })
    seed.close()
    // 直接构造“cancel_requested_at 已持久但 ready 操作仍在”的防御性状态，验证领取 CAS 不会执行。
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('UPDATE runtime_runs SET cancel_requested_at = ? WHERE id = ?').run('2026-12-18T05:00:01.000Z', 'run_cancel_claim')
    } finally {
      raw.close()
    }
    const store = openRuntimeStore(dbPath)
    try {
      expect(() => store.claimOperation(ACTOR, 'run_cancel_claim', 'op_cancel_claim', T0)).toThrowError(
        expect.objectContaining({ code: 'operation_not_dispatchable' })
      )
      expect(store.listOperations(ACTOR, 'run_cancel_claim')[0]).toMatchObject({ id: 'op_cancel_claim', status: 'ready' })
    } finally {
      store.close()
    }
  })

  it('rolls back the whole applyToolBatch transaction when a later entry in the batch is invalid', async () => {
    const dbPath = tempDbPath()
    const store = openRuntimeStore(dbPath)
    try {
      await seedRun(store, 'run_batch', 'conv_batch', 'running')
      const beforeEvents = store.readRunEvents(ACTOR, 'run_batch', { afterSeq: 0, limit: 1000 }).events.length
      expect(() =>
        store.applyToolBatch(ACTOR, 'run_batch', {
          operations: [
            {
              id: 'op_batch_ok',
              runId: 'run_batch',
              toolName: 'alarm.query',
              toolKind: 'business.query',
              riskLevel: 'R0',
              status: 'ready',
              argsRaw: { q: 'batch' },
              argsSummary: { q: 'batch' },
              createdAt: T0,
            },
          ],
          entries: [
            {
              draft: {
                id: 'entry_batch_bad',
                conversationId: 'conv_batch',
                createdAt: T0,
                runId: 'run_batch',
                kind: 'tool_result',
                operationId: 'op_missing',
                status: 'succeeded',
                text: 'should rollback',
                truncated: false,
                isError: false,
              },
            },
          ],
        })
      ).toThrowError()
      expect(store.listOperations(ACTOR, 'run_batch')).toHaveLength(0)
      const entries = store.listConversationEntriesForActor(ACTOR, 'conv_batch', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(store.readRunEvents(ACTOR, 'run_batch', { afterSeq: 0, limit: 1000 }).events).toHaveLength(beforeEvents)
    } finally {
      store.close()
    }
  })
})
