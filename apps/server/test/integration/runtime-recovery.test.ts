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
import {
  ToolRegistry,
  confirmationArgsDigest,
  createFetchTransport,
  type AgentSliceDriver,
  type AgentSliceModelError,
  type InputValidator,
  type RegisteredTool,
} from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import { createDevIdentityResolver, type RequestIdentity } from '../../src/identity.js'
import { createRunCoordinator, type RunCoordinator } from '../../src/run/coordinator/index.js'
import { WaitService } from '../../src/run/waits/index.js'
import { createRuntimeHttpServer } from '../../src/http/runtime-routes.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'
import { RuntimeStoreError } from '../../src/store/runtime/errors.js'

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

/** W6c：显式会话必须是本人未归档 product 会话；为既有恢复夹具幂等预置。 */
function ensureProductConversation(store: RuntimeStore, conversationId: string, actorId: string = ACTOR, createdAt: string = T0): void {
  try {
    store.getConversationDetail(actorId, conversationId)
    return
  } catch (error) {
    if (!(error instanceof RuntimeStoreError) || (error.code !== 'not_found' && error.code !== 'not_owned')) throw error
  }
  store.createConversation(actorId, { id: conversationId, title: `W4 ${conversationId}`, createdAt })
}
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

const configTool: RegisteredTool = {
  manifest: {
    name: 'device.configure',
    kind: 'device.command',
    title: '配置设备',
    description: '配置设备参数。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', title: '设备编号' },
        token: { type: 'string', title: '口令', secret: true },
      },
      required: ['deviceId', 'token'],
      additionalProperties: false,
    },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    idempotency: { required: true },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'device.configure',
    request: { type: 'http', method: 'POST', path: '/api/device/configure' },
  } as unknown as Binding,
  validateInput: ((value: unknown) => {
    const args = value as Record<string, unknown>
    const missing: string[] = []
    if (typeof args.deviceId !== 'string' || args.deviceId.length === 0) missing.push('deviceId')
    if (typeof args.token !== 'string' || args.token.length === 0) missing.push('token')
    return missing.length > 0 ? { ok: false, errors: [], missing } : { ok: true }
  }) as InputValidator,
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

function recoveryCoordinator(
  dbPath: string,
  baseUrl: string,
  steps: readonly Step[] = [],
  tools: ToolRegistry = registry(),
  streamFn: StreamFn = scriptedStream(steps)
): CoordinatorFixture {
  const store = openRuntimeStore(dbPath)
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
    streamFn,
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

const CRASH_CHILD = resolve(import.meta.dirname, '../support/integration/w4-crash-child.mjs')
const SERVER_DIR = resolve(import.meta.dirname, '../..')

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
      kind: 'recovery',
      ok: true,
      outbound: true,
      summary: '业务已完成并持久化',
      elapsedMs: 12,
      waitMs: 0,
      createdAt: new Date(Date.parse(T0) + 1000).toISOString(),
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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)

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
  }, 30_000)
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
      ensureProductConversation(rec.store, 'conv_race_cancel')
      const submitted = rec.coordinator.submit({
        idempotencyKey: 'w41-recov-1',
        identity: IDENTITY,
        text: 'race cancel',
        conversationId: 'conv_race_cancel',
        runId: 'run_race_cancel',
      })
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
      ensureProductConversation(rec.store, 'conv_race_a')
      ensureProductConversation(rec.store, 'conv_race_e')
      const submitted = rec.coordinator.submit({
        idempotencyKey: 'w41-recov-2',
        identity: IDENTITY,
        text: 'approve race',
        conversationId: 'conv_race_a',
        runId: 'run_race_a',
      })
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

      const submittedSecond = rec.coordinator.submit({
        idempotencyKey: 'w41-recov-3',
        identity: IDENTITY,
        text: 'expire race',
        conversationId: 'conv_race_e',
        runId: 'run_race_e',
      })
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

describe('W3W4 fix-1: evidence contract, atomic wait recovery, structured model errors and durable N7 queue', () => {
  function toolsWithConfig(): ToolRegistry {
    return new ToolRegistry().register(readTool).register(writeTool).register(configTool)
  }

  function seedDispatching(dbPath: string, runId: string, conversationId: string, evidences: readonly Record<string, unknown>[]): void {
    const seed = openRuntimeStore(dbPath)
    try {
      ensureProductConversation(seed, conversationId)
      seed.createRun(ACTOR, { id: runId, conversationId, createdAt: T0 })
      seed.appendSessionEntry(ACTOR, {
        id: `entry_user_${runId}`,
        conversationId,
        createdAt: T0,
        runId,
        kind: 'user_input',
        text: 'seed dispatching',
      })
      seed.updateRunStatus(ACTOR, runId, { status: 'running', at: T0 })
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
      // claim 发生在 T1，早于或等于 claim 时刻的证据不合法（测试 T0 即旧值）。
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

  it('rejects non-contract dispatching evidence and settles unknown(recovery_unconfirmed) without backend calls', async () => {
    const invalid: readonly (readonly Record<string, unknown>[])[] = [
      [{ kind: 'result', ok: true, outbound: true, summary: 'not recovery', createdAt: '2026-12-18T05:00:02.000Z' }],
      [{ kind: 'unknown', ok: false, outbound: true, code: 'INTERNAL', reason: 'unresolved', createdAt: '2026-12-18T05:00:02.000Z' }],
      [{ kind: 'recovery', ok: true, outbound: true, summary: 'stale', createdAt: T0 }],
      [{ kind: 'recovery', ok: true, outbound: false, summary: 'not outbound', createdAt: '2026-12-18T05:00:02.000Z' }],
      [{ kind: 'recovery', ok: true, outbound: true, createdAt: '2026-12-18T05:00:02.000Z' }],
      [{ kind: 'recovery', ok: false, outbound: true, code: 'OPERATION_OUTCOME_UNKNOWN', reason: 'u', createdAt: '2026-12-18T05:00:02.000Z' }],
      [{ kind: 'recovery', ok: false, outbound: false, code: 'TIMEOUT', reason: 'x', createdAt: '2026-12-18T05:00:02.000Z' }],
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
        const [op] = rec.store.listOperations(ACTOR, runId)
        expect(op).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' } })
        const entries = rec.store.listConversationEntriesForActor(ACTOR, `conv_ev_bad_${index}`, 0, 100).entries
        expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      } finally {
        rec.close()
      }
    }
  })

  it('reconciles dispatching from contract-conformant recovery evidence without calling the backend', async () => {
    const successRun = 'run_ev_ok'
    const dbSuccess = tempDbPath()
    seedDispatching(dbSuccess, successRun, 'conv_ev_ok', [
      { kind: 'recovery', ok: true, outbound: true, summary: 'Recovered summary', elapsedMs: 12, createdAt: '2026-12-18T05:00:02.000Z' },
    ])
    const recSuccess = recoveryCoordinator(dbSuccess, 'http://127.0.0.1:1', [{ text: 'After reconcile.' }])
    try {
      await recSuccess.coordinator.recover()
      const final = await waitForRun(recSuccess.coordinator, successRun)
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('After reconcile.')
      const [op] = recSuccess.store.listOperations(ACTOR, successRun)
      expect(op).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
      if (op?.outcome?.kind === 'succeeded') expect(op.outcome.result?.summary).toBe('Recovered summary')
      const entries = recSuccess.store.listConversationEntriesForActor(ACTOR, 'conv_ev_ok', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
    } finally {
      recSuccess.close()
    }

    const failureRun = 'run_ev_fail'
    const dbFailure = tempDbPath()
    seedDispatching(dbFailure, failureRun, 'conv_ev_fail', [
      {
        kind: 'recovery',
        ok: false,
        outbound: true,
        code: 'TIMEOUT',
        reason: 'upstream confirmed timeout',
        createdAt: '2026-12-18T05:00:02.000Z',
      },
    ])
    const recFailure = recoveryCoordinator(dbFailure, 'http://127.0.0.1:1', [{ text: 'After failed reconcile.' }])
    try {
      await recFailure.coordinator.recover()
      const final = await waitForRun(recFailure.coordinator, failureRun)
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('After failed reconcile.')
      const [op] = recFailure.store.listOperations(ACTOR, failureRun)
      expect(op).toMatchObject({ status: 'failed', outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT' } })
    } finally {
      recFailure.close()
    }
  })

  it('rebuilds a missing input wait for an awaiting operation during recovery and completes through normal submit', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    try {
      ensureProductConversation(seed, 'conv_rebuild_in')
      seed.createRun(ACTOR, { id: 'run_rebuild_in', conversationId: 'conv_rebuild_in', createdAt: T0 })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_user_rebuild_in',
        conversationId: 'conv_rebuild_in',
        createdAt: T0,
        runId: 'run_rebuild_in',
        kind: 'user_input',
        text: 'configure after restart',
      })
      seed.updateRunStatus(ACTOR, 'run_rebuild_in', { status: 'running', at: T0 })
      seed.createOperation(ACTOR, {
        id: 'op_rebuild_in',
        runId: 'run_rebuild_in',
        toolName: 'device.configure',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: {},
        createdAt: T0,
      })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_asst_rebuild_in',
        conversationId: 'conv_rebuild_in',
        createdAt: T0,
        runId: 'run_rebuild_in',
        kind: 'assistant_message',
        text: '',
        toolCalls: [{ operationId: 'op_rebuild_in', toolName: 'device.configure', toolKind: 'device.command', arguments: {} }],
      })
    } finally {
      seed.close()
    }
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Configured after rebuild.' }], toolsWithConfig())
    try {
      await rec.coordinator.recover()
      const wait = await until(() => rec.store.listWaits(ACTOR, 'run_rebuild_in').find((item) => item.status === 'open'))
      expect(wait.kind).toBe('input')
      if (wait.kind !== 'input') throw new Error('expected input wait')
      expect(wait.form.missing).toEqual(['deviceId', 'token'])
      expect(rec.store.getRun(ACTOR, 'run_rebuild_in').status).toBe('waiting')
      const submitted = await rec.waits.submitInput(
        IDENTITY,
        'run_rebuild_in',
        wait.id,
        { inputVersion: wait.inputVersion, values: { deviceId: 'd1', token: 'tok' } },
        'op_rebuild_in'
      )
      expect(submitted.status).toBe(201)
      expect(submitted.submission.operationStatus).toBe('ready')
      const final = await waitForRun(rec.coordinator, 'run_rebuild_in')
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Configured after rebuild.')
      expect(backend.count()).toBe(1)
      expect(rec.store.listWaits(ACTOR, 'run_rebuild_in').filter((item) => item.status === 'open')).toHaveLength(0)
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('rebuilds a missing approval wait during recovery and resumes exactly once after approval', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    try {
      ensureProductConversation(seed, 'conv_rebuild_ap')
      seed.createRun(ACTOR, { id: 'run_rebuild_ap', conversationId: 'conv_rebuild_ap', createdAt: T0 })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_user_rebuild_ap',
        conversationId: 'conv_rebuild_ap',
        createdAt: T0,
        runId: 'run_rebuild_ap',
        kind: 'user_input',
        text: 'approve after restart',
      })
      seed.updateRunStatus(ACTOR, 'run_rebuild_ap', { status: 'running', at: T0 })
      seed.createOperation(ACTOR, {
        id: 'op_rebuild_ap',
        runId: 'run_rebuild_ap',
        toolName: 'device.add',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'd1' },
        argsSummary: { deviceId: 'd1' },
        argsDigest: confirmationArgsDigest({ deviceId: 'd1' }),
        createdAt: T0,
      })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_asst_rebuild_ap',
        conversationId: 'conv_rebuild_ap',
        createdAt: T0,
        runId: 'run_rebuild_ap',
        kind: 'assistant_message',
        text: '',
        toolCalls: [{ operationId: 'op_rebuild_ap', toolName: 'device.add', toolKind: 'device.command', arguments: { deviceId: 'd1' } }],
      })
    } finally {
      seed.close()
    }
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Approved after rebuild.' }])
    try {
      await rec.coordinator.recover()
      const wait = await until(() => rec.store.listWaits(ACTOR, 'run_rebuild_ap').find((item) => item.status === 'open'))
      expect(wait.kind).toBe('approval')
      const decided = await rec.waits.decide(IDENTITY, 'run_rebuild_ap', wait.id, { decision: 'approve' })
      expect(decided.status).toBe(201)
      const final = await waitForRun(rec.coordinator, 'run_rebuild_ap')
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Approved after rebuild.')
      expect(backend.count()).toBe(1)
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('resumes a run that crashed after its wait was persisted while the run row still says running', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    try {
      ensureProductConversation(seed, 'conv_wait_half')
      seed.createRun(ACTOR, { id: 'run_wait_half', conversationId: 'conv_wait_half', createdAt: T0 })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_user_wait_half',
        conversationId: 'conv_wait_half',
        createdAt: T0,
        runId: 'run_wait_half',
        kind: 'user_input',
        text: 'approve half committed wait',
      })
      seed.updateRunStatus(ACTOR, 'run_wait_half', { status: 'running', at: T0 })
      seed.createOperation(ACTOR, {
        id: 'op_wait_half',
        runId: 'run_wait_half',
        toolName: 'device.add',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'd1' },
        argsSummary: { deviceId: 'd1' },
        argsDigest: confirmationArgsDigest({ deviceId: 'd1' }),
        createdAt: T0,
      })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_asst_wait_half',
        conversationId: 'conv_wait_half',
        createdAt: T0,
        runId: 'run_wait_half',
        kind: 'assistant_message',
        text: '',
        toolCalls: [{ operationId: 'op_wait_half', toolName: 'device.add', toolKind: 'device.command', arguments: { deviceId: 'd1' } }],
      })
      seed.openWait(ACTOR, {
        id: 'wait_half',
        runId: 'run_wait_half',
        operationId: 'op_wait_half',
        kind: 'approval',
        createdAt: T0,
        expiresAt: '2099-01-01T00:00:00.000Z',
        summary: '确认执行工具 新增设备',
        argsRedacted: { deviceId: 'd1' },
      })
    } finally {
      seed.close()
    }
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Half wait recovered.' }])
    try {
      await rec.coordinator.recover()
      expect(rec.store.getRun(ACTOR, 'run_wait_half')).toMatchObject({ status: 'waiting', waitingCount: 1 })
      expect(rec.store.getRun(ACTOR, 'run_wait_half').failure).toBeUndefined()
      const decided = await rec.waits.decide(IDENTITY, 'run_wait_half', 'wait_half', { decision: 'approve' })
      expect(decided.status).toBe(201)
      const final = await waitForRun(rec.coordinator, 'run_wait_half')
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Half wait recovered.')
      expect(backend.count()).toBe(1)
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('fails closed without hanging when an awaiting operation cannot be rebuilt during recovery', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    try {
      ensureProductConversation(seed, 'conv_unrecoverable')
      seed.createRun(ACTOR, { id: 'run_unrecoverable', conversationId: 'conv_unrecoverable', createdAt: T0 })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_user_unrecoverable',
        conversationId: 'conv_unrecoverable',
        createdAt: T0,
        runId: 'run_unrecoverable',
        kind: 'user_input',
        text: 'unrecoverable',
      })
      seed.updateRunStatus(ACTOR, 'run_unrecoverable', { status: 'running', at: T0 })
      seed.createOperation(ACTOR, {
        id: 'op_unrecoverable',
        runId: 'run_unrecoverable',
        toolName: 'device.configure',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: {},
        createdAt: T0,
      })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_asst_unrecoverable',
        conversationId: 'conv_unrecoverable',
        createdAt: T0,
        runId: 'run_unrecoverable',
        kind: 'assistant_message',
        text: '',
        toolCalls: [{ operationId: 'op_unrecoverable', toolName: 'device.configure', toolKind: 'device.command', arguments: {} }],
      })
    } finally {
      seed.close()
    }
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'must not run' }])
    try {
      await rec.coordinator.recover()
      const final = await waitForRun(rec.coordinator, 'run_unrecoverable')
      expect(final.status).toBe('failed')
      expect(final.failure).toMatchObject({ code: 'PRECONDITION_FAILED', retryable: false })
      expect(rec.store.listWaits(ACTOR, 'run_unrecoverable').filter((item) => item.status === 'open')).toHaveLength(0)
      expect(backend.count()).toBe(0)
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('repairs a half-submitted input wait during idempotent replay and completes normally afterwards', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const seed = openRuntimeStore(dbPath)
    try {
      ensureProductConversation(seed, 'conv_replay_wait')
      seed.createRun(ACTOR, { id: 'run_replay_wait', conversationId: 'conv_replay_wait', createdAt: T0 })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_user_replay_wait',
        conversationId: 'conv_replay_wait',
        createdAt: T0,
        runId: 'run_replay_wait',
        kind: 'user_input',
        text: 'configure replay',
      })
      seed.updateRunStatus(ACTOR, 'run_replay_wait', { status: 'running', at: T0 })
      seed.createOperation(ACTOR, {
        id: 'op_replay_wait',
        runId: 'run_replay_wait',
        toolName: 'device.configure',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: {},
        createdAt: T0,
      })
      seed.appendSessionEntry(ACTOR, {
        id: 'entry_asst_replay_wait',
        conversationId: 'conv_replay_wait',
        createdAt: T0,
        runId: 'run_replay_wait',
        kind: 'assistant_message',
        text: '',
        toolCalls: [{ operationId: 'op_replay_wait', toolName: 'device.configure', toolKind: 'device.command', arguments: {} }],
      })
      seed.openWait(ACTOR, {
        id: 'wait_old',
        runId: 'run_replay_wait',
        operationId: 'op_replay_wait',
        kind: 'input',
        createdAt: T0,
        expiresAt: '2026-12-18T06:00:00.000Z',
        form: {
          missing: ['deviceId', 'token'],
          fields: [
            { path: 'deviceId', required: true, schema: { type: 'string' } },
            { path: 'token', required: true, schema: { type: 'string' }, secret: true },
          ],
        },
      })
      // 旧实现的半提交：提交与关闭旧 wait 已落库，但未创建下一条 wait。
      seed.submitWaitInput(ACTOR, 'run_replay_wait', 'wait_old', {
        operationStatus: 'awaiting_input',
        submissionId: 'inp_old',
        idempotencyKey: 'op_replay_wait',
        inputVersion: 1,
        values: { token: 'tok' },
        missing: ['deviceId'],
        submittedAt: T0,
      })
    } finally {
      seed.close()
    }
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Configured after replay.' }], toolsWithConfig())
    try {
      const replay = await rec.waits.submitInput(IDENTITY, 'run_replay_wait', 'wait_old', { inputVersion: 1, values: { token: 'tok' } }, 'op_replay_wait')
      expect(replay.status).toBe(200)
      expect(replay.submission.id).toBe('inp_old')
      const rebuilt = await until(() => rec.store.listWaits(ACTOR, 'run_replay_wait').find((item) => item.status === 'open'))
      expect(rebuilt.kind).toBe('input')
      if (rebuilt.kind !== 'input') throw new Error('expected rebuilt input wait')
      expect(rebuilt.form.missing).toEqual(['deviceId'])
      expect(rebuilt.inputVersion).toBe(2)
      await rec.coordinator.recover()
      const submitted = await rec.waits.submitInput(
        IDENTITY,
        'run_replay_wait',
        rebuilt.id,
        { inputVersion: rebuilt.inputVersion, values: { deviceId: 'd1' } },
        'op_replay_wait'
      )
      expect(submitted.status).toBe(201)
      const final = await waitForRun(rec.coordinator, 'run_replay_wait')
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Configured after replay.')
      expect(backend.count()).toBe(1)
      expect(rec.store.readOperationExecutionArgs(ACTOR, 'run_replay_wait', 'op_replay_wait')).toEqual({ deviceId: 'd1', token: 'tok' })
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('settles a dirty cancel_requested_at run during recovery by closing its waits and operations before cancelling', async () => {
    const dbPath = tempDbPath()
    const seed = openRuntimeStore(dbPath)
    try {
      await seedRun(seed, 'run_dirty_cancel', 'conv_dirty_cancel', 'running')
      seed.createOperation(ACTOR, {
        id: 'op_dirty_wait',
        runId: 'run_dirty_cancel',
        toolName: 'device.add',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'd1' },
        argsSummary: { deviceId: 'd1' },
        createdAt: T0,
      })
      seed.openWait(ACTOR, {
        id: 'wait_dirty',
        runId: 'run_dirty_cancel',
        operationId: 'op_dirty_wait',
        kind: 'approval',
        createdAt: T0,
        expiresAt: '2026-12-18T06:00:00.000Z',
        summary: '确认执行工具 新增设备',
        argsRedacted: { deviceId: 'd1' },
      })
      seed.createOperation(ACTOR, {
        id: 'op_dirty_ready',
        runId: 'run_dirty_cancel',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'dirty' },
        argsSummary: { q: 'dirty' },
        createdAt: T0,
      })
    } finally {
      seed.close()
    }
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('UPDATE runtime_runs SET cancel_requested_at = ? WHERE id = ?').run(T0, 'run_dirty_cancel')
    } finally {
      raw.close()
    }
    const rec = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [{ text: 'must not run' }])
    try {
      await rec.coordinator.recover()
      const final = await rec.store.getRun(ACTOR, 'run_dirty_cancel')
      expect(final.status).toBe('cancelled')
      expect(final.cancelRequestedAt).toBe(T0)
      expect(rec.store.listWaits(ACTOR, 'run_dirty_cancel')).toMatchObject([{ id: 'wait_dirty', status: 'cancelled' }])
      const ops = rec.store.listOperations(ACTOR, 'run_dirty_cancel')
      expect(ops).toHaveLength(2)
      for (const op of ops) expect(op).toMatchObject({ status: 'cancelled', outcome: { kind: 'cancelled', outbound: false } })
      const events = rec.store.readRunEvents(ACTOR, 'run_dirty_cancel', { afterSeq: 0, limit: 1000 }).events
      expect(events.some((event) => event.type === 'wait.closed')).toBe(true)
      const cancelledUpdates = events.filter(
        (event) => event.type === 'operation.updated' && (event.payload as { operation?: { status?: string } }).operation?.status === 'cancelled'
      )
      expect(cancelledUpdates).toHaveLength(2)
      expect(events.at(-1)).toMatchObject({ type: 'run.finished', payload: { status: 'cancelled', cancelRequestedAt: T0 } })
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
    } finally {
      rec.close()
    }
  })

  it('fails a dispatching operation with a durable cancellation request as unknown when no evidence exists', async () => {
    const dbPath = tempDbPath()
    seedDispatching(dbPath, 'run_cancel_disp', 'conv_cancel_disp', [])
    const raw = new DatabaseSync(dbPath)
    try {
      raw.prepare('UPDATE runtime_runs SET cancel_requested_at = ? WHERE id = ?').run(T0, 'run_cancel_disp')
    } finally {
      raw.close()
    }
    const rec = recoveryCoordinator(dbPath, 'http://127.0.0.1:9', [{ text: 'must not run' }])
    try {
      await rec.coordinator.recover()
      const final = rec.store.getRun(ACTOR, 'run_cancel_disp')
      expect(final.status).toBe('failed')
      expect(final.failure).toMatchObject({ code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false })
      const [op] = rec.store.listOperations(ACTOR, 'run_cancel_disp')
      expect(op).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' } })
    } finally {
      rec.close()
    }
  })

  it('persists a second keyed submission in the same conversation as a queued run and recovers both in order after reopen', async () => {
    const dbPath = tempDbPath()
    let releaseRequested: (() => void) | undefined
    const firstRequested = new Promise<void>((resolve) => {
      releaseRequested = resolve
    })
    let gatedCalls = 0
    const gatedStream: StreamFn = (model) => {
      gatedCalls += 1
      if (gatedCalls === 1) {
        releaseRequested?.()
        // 第一次模型请求永不返回，模拟进程在首个 run 中断时的持久状态。
        return createAssistantMessageEventStream()
      }
      const stream = createAssistantMessageEventStream()
      const message = assistantMessage(model, [{ type: 'text', text: 'unexpected' }], 'stop')
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: 'stop', message })
      return stream
    }
    const first = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [], registry(), gatedStream)
    let runId1: string
    let runId2: string
    try {
      ensureProductConversation(first.store, 'conv_durable_q')
      const one = first.waits.submitRun(IDENTITY, { input: 'first queued input', conversationId: 'conv_durable_q' }, 'key_durable_q1')
      expect(one.status).toBe(202)
      runId1 = one.body.runId
      await firstRequested
      const two = first.waits.submitRun(IDENTITY, { input: 'second queued input', conversationId: 'conv_durable_q' }, 'key_durable_q2')
      expect(two.status).toBe(202)
      runId2 = two.body.runId
      expect(runId2).not.toBe(runId1)
      const secondView = first.store.getRun(ACTOR, runId2)
      expect(secondView).toMatchObject({ status: 'queued', conversationId: 'conv_durable_q' })
      expect(first.store.findRunSubmission(ACTOR, 'key_durable_q2')).toMatchObject({ runId: runId2, conversationId: 'conv_durable_q' })
      // 同步返回 202 之前，run 行、user_input 与 submission 已经同事务落库。
      expect(first.store.listActiveRuns().find((run) => run.id === runId2)?.conversationId).toBe('conv_durable_q')
    } finally {
      // 关闭首个 store 模拟硬崩溃后的重启；未决模型流不会再访问已关闭的 store。
      first.close()
    }
    const raw = new DatabaseSync(dbPath)
    try {
      const row = raw.prepare('SELECT conversation_id, status FROM runtime_runs WHERE id = ?').get(runId2) as unknown as {
        conversation_id: string | null
        status: string
      }
      expect(row).toEqual({ conversation_id: null, status: 'queued' })
      const entry = raw.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ?').get(runId2) as unknown as { count: number }
      expect(Number(entry.count)).toBe(0)
      const submission = raw
        .prepare('SELECT run_id, conversation_id, input_text, entry_id FROM runtime_run_submissions WHERE actor_id = ? AND idempotency_key = ?')
        .get(ACTOR, 'key_durable_q2') as unknown as { run_id: string; conversation_id: string; input_text: string; entry_id: string }
      expect(submission).toMatchObject({ run_id: runId2, conversation_id: 'conv_durable_q', input_text: 'second queued input' })
      expect(typeof submission.entry_id === 'string' && submission.entry_id.length > 0).toBe(true)
    } finally {
      raw.close()
    }

    const rec = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [{ text: 'First recovered.' }, { text: 'Second recovered.' }])
    try {
      await rec.coordinator.recover()
      const finalOne = await waitForRun(rec.coordinator, runId1)
      const finalTwo = await waitForRun(rec.coordinator, runId2)
      expect(finalOne.status).toBe('completed')
      expect(finalOne.answer).toBe('First recovered.')
      expect(finalTwo.status).toBe('completed')
      expect(finalTwo.answer).toBe('Second recovered.')
      expect(finalTwo.conversationId).toBe('conv_durable_q')
      expect(finalTwo.startedAt !== undefined && finalOne.endedAt !== undefined && finalTwo.startedAt >= finalOne.endedAt).toBe(true)
      const binds = new DatabaseSync(dbPath)
      try {
        const row = binds.prepare('SELECT conversation_id, status FROM runtime_runs WHERE id = ?').get(runId2) as unknown as {
          conversation_id: string
          status: string
        }
        expect(row).toEqual({ conversation_id: 'conv_durable_q', status: 'completed' })
      } finally {
        binds.close()
      }
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_durable_q', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'user_input', 'assistant_message'])
      const replay = rec.waits.submitRun(IDENTITY, { input: 'second queued input', conversationId: 'conv_durable_q' }, 'key_durable_q2')
      expect(replay).toEqual({ status: 202, body: { runId: runId2, conversationId: 'conv_durable_q', replayed: true } })
      expect(() => rec.waits.submitRun(IDENTITY, { input: 'different', conversationId: 'conv_durable_q' }, 'key_durable_q2')).toThrowError(
        expect.objectContaining({ code: 'idempotency_key_conflict', status: 409 })
      )
    } finally {
      rec.close()
    }
  })

  it('binds and activates two keyed runs behind a waiting first run without treating queued submissions as conflicts', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    let markR2Started: (() => void) | undefined
    const r2Started = new Promise<void>((resolveStarted) => {
      markR2Started = resolveStarted
    })
    let markR3Started: (() => void) | undefined
    const r3Started = new Promise<void>((resolveStarted) => {
      markR3Started = resolveStarted
    })
    let releaseR2: (() => void) | undefined
    const r2Gate = new Promise<void>((resolveGate) => {
      releaseR2 = resolveGate
    })
    let releaseR3: (() => void) | undefined
    const r3Gate = new Promise<void>((resolveGate) => {
      releaseR3 = resolveGate
    })
    let callIndex = 0
    const heldStream: StreamFn = (model) => {
      callIndex += 1
      const call = callIndex
      const stream = createAssistantMessageEventStream()
      if (call === 1) {
        const message = assistantMessage(model, [{ type: 'toolCall', id: 'call_h01_r1', name: 'device.add', arguments: { deviceId: 'd1' } }], 'toolUse')
        stream.push({ type: 'start', partial: message })
        stream.push({ type: 'done', reason: 'toolUse', message })
        return stream
      }
      if (call === 2) {
        const message = assistantMessage(model, [{ type: 'text', text: 'R1 done.' }], 'stop')
        stream.push({ type: 'start', partial: message })
        stream.push({ type: 'done', reason: 'stop', message })
        return stream
      }
      if (call === 3) {
        const message = assistantMessage(model, [{ type: 'text', text: 'R2 done.' }], 'stop')
        stream.push({ type: 'start', partial: message })
        markR2Started?.()
        void r2Gate.then(() => stream.push({ type: 'done', reason: 'stop', message }))
        return stream
      }
      if (call === 4) {
        const message = assistantMessage(model, [{ type: 'text', text: 'R3 done.' }], 'stop')
        stream.push({ type: 'start', partial: message })
        markR3Started?.()
        void r3Gate.then(() => stream.push({ type: 'done', reason: 'stop', message }))
        return stream
      }
      const errorMessage = assistantMessage(model, [], 'error')
      stream.push({ type: 'start', partial: errorMessage })
      stream.push({ type: 'error', reason: 'error', error: errorMessage })
      return stream
    }
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [], registry(), heldStream)
    try {
      ensureProductConversation(rec.store, 'conv_h01_three')
      const first = rec.waits.submitRun(IDENTITY, { input: 'R1 input', conversationId: 'conv_h01_three' }, 'key_h01_r1')
      expect(first.status).toBe(202)
      const run1 = first.body.runId
      const wait = await until(() => rec.store.listWaits(ACTOR, run1).find((item) => item.status === 'open'))
      expect(wait.kind).toBe('approval')
      expect(rec.store.getConversationDetail(ACTOR, 'conv_h01_three').conversation.activeRunId).toBe(run1)
      const second = rec.waits.submitRun(IDENTITY, { input: 'R2 input', conversationId: 'conv_h01_three' }, 'key_h01_r2')
      const third = rec.waits.submitRun(IDENTITY, { input: 'R3 input', conversationId: 'conv_h01_three' }, 'key_h01_r3')
      expect(second.status).toBe(202)
      expect(third.status).toBe(202)
      const run2 = second.body.runId
      const run3 = third.body.runId
      expect(new Set([run1, run2, run3]).size).toBe(3)
      expect(rec.store.getConversationDetail(ACTOR, 'conv_h01_three').conversation.activeRunId).toBe(run1)
      const raw = new DatabaseSync(dbPath)
      try {
        const rows = raw.prepare('SELECT id, conversation_id, status FROM runtime_runs WHERE id IN (?, ?, ?)').all(run1, run2, run3) as unknown as Array<{
          id: string
          conversation_id: string | null
          status: string
        }>
        expect(rows.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
          [
            { id: run1, conversation_id: 'conv_h01_three', status: 'waiting' },
            { id: run2, conversation_id: null, status: 'queued' },
            { id: run3, conversation_id: null, status: 'queued' },
          ].sort((a, b) => a.id.localeCompare(b.id))
        )
      } finally {
        raw.close()
      }

      const decided = await rec.waits.decide(IDENTITY, run1, wait.id, { decision: 'approve' })
      expect(decided.status).toBe(201)
      const final1 = await waitForRun(rec.coordinator, run1)
      expect(final1).toMatchObject({ status: 'completed', answer: 'R1 done.' })
      await r2Started
      expect(rec.store.getConversationDetail(ACTOR, 'conv_h01_three').conversation.activeRunId).toBe(run2)
      releaseR2?.()
      const final2 = await waitForRun(rec.coordinator, run2)
      expect(final2).toMatchObject({ status: 'completed', answer: 'R2 done.', conversationId: 'conv_h01_three' })
      await r3Started
      expect(rec.store.getConversationDetail(ACTOR, 'conv_h01_three').conversation.activeRunId).toBe(run3)
      releaseR3?.()
      const final3 = await waitForRun(rec.coordinator, run3)
      expect(final3).toMatchObject({ status: 'completed', answer: 'R3 done.', conversationId: 'conv_h01_three' })
      expect(rec.store.getConversationDetail(ACTOR, 'conv_h01_three').conversation).not.toHaveProperty('activeRunId')

      for (const [runId, expected] of [
        [run1, final1],
        [run2, final2],
        [run3, final3],
      ] as const) {
        expect(rec.store.getRun(ACTOR, runId)).toEqual(expected)
        expect(rec.store.getRun(ACTOR, runId).status).not.toBe('failed')
        expect(rec.store.getRun(ACTOR, runId).failure).toBeUndefined()
      }
      expect(rec.store.findRunSubmission(ACTOR, 'key_h01_r1')).toMatchObject({ runId: run1, conversationId: 'conv_h01_three' })
      expect(rec.store.findRunSubmission(ACTOR, 'key_h01_r2')).toMatchObject({ runId: run2, conversationId: 'conv_h01_three' })
      expect(rec.store.findRunSubmission(ACTOR, 'key_h01_r3')).toMatchObject({ runId: run3, conversationId: 'conv_h01_three' })
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_h01_three', 0, 100).entries
      expect(entries.filter((entry) => entry.kind === 'user_input').map((entry) => entry.text)).toEqual(['R1 input', 'R2 input', 'R3 input'])
      const assistantTexts = entries
        .filter((entry): entry is Extract<(typeof entries)[number], { kind: 'assistant_message' }> => entry.kind === 'assistant_message')
        .map((entry) => entry.text)
        .filter((text) => text.length > 0)
      expect(assistantTexts).toEqual(['R1 done.', 'R2 done.', 'R3 done.'])
      const rawAfter = new DatabaseSync(dbPath)
      try {
        const rows = rawAfter.prepare('SELECT id, conversation_id, status FROM runtime_runs WHERE id IN (?, ?, ?)').all(run1, run2, run3) as unknown as Array<{
          id: string
          conversation_id: string | null
          status: string
        }>
        expect(rows).toHaveLength(3)
        for (const row of rows) expect(row).toMatchObject({ conversation_id: 'conv_h01_three', status: 'completed' })
      } finally {
        rawAfter.close()
      }
      expect(backend.count()).toBe(1)
    } finally {
      releaseR2?.()
      releaseR3?.()
      rec.close()
      await backend.close()
    }
  })

  it('retries unavailable structured model errors even when their text mentions an api key and classifies structured auth without retry', async () => {
    const runWith = async (
      modelError: AgentSliceModelError,
      retries: number
    ): Promise<{ status: string; failureCode?: string; calls: number; trace?: unknown }> => {
      const store = openRuntimeStore(tempDbPath())
      let calls = 0
      const driver: AgentSliceDriver = {
        async run(command) {
          calls += 1
          if (calls === 1) {
            await command.coordinator.reportFact({
              type: 'model_stopped',
              stopReason: 'error',
              errorMessage: modelError.message,
              modelError,
            })
            return {
              status: 'model_error',
              requests: [],
              discardedPlaceholderToolResults: 0,
              agentEnded: true,
              errorMessage: modelError.message,
              modelError,
            }
          }
          return {
            status: 'turn',
            assistant: { text: 'Recovered after structured 503.', toolCalls: [], stopReason: 'stop' },
            requests: [],
            discardedPlaceholderToolResults: 0,
            agentEnded: true,
          }
        },
      }
      const coordinator = createRunCoordinator({
        store,
        registry: registry(),
        createTransport: () => createFetchTransport({ baseUrl: 'http://127.0.0.1:1' }),
        model: MODEL,
        streamFn: scriptedStream([{ text: 'unused' }]),
        systemPrompt: SYSTEM_PROMPT,
        maxContextBytes: 128_000,
        budgets: { maxModelStepRetries: retries },
        driver,
        now: () => new Date().toISOString(),
      })
      try {
        ensureProductConversation(store, `conv_struct_${modelError.kind}`, ACTOR, T0)
        const submitted = coordinator.submit({
          idempotencyKey: 'w41-recov-4',
          identity: IDENTITY,
          text: 'structured model error',
          conversationId: `conv_struct_${modelError.kind}`,
        })
        submitted.created.catch(() => undefined)
        submitted.completed.catch(() => undefined)
        const final = await waitForRun(coordinator, submitted.runId)
        return {
          status: final.status,
          ...(final.failure === undefined ? {} : { failureCode: final.failure.code }),
          calls,
          trace: coordinator.getTrace(submitted.runId)?.lastModelStop,
        }
      } finally {
        store.close()
      }
    }

    const unavailable = await runWith(
      {
        status: 503,
        code: 'server_error',
        errorType: 'upstream_error',
        retryable: true,
        kind: 'unavailable',
        message: '503 Service Unavailable: invalid api key pool',
      },
      1
    )
    expect(unavailable).toMatchObject({
      status: 'completed',
      calls: 2,
      trace: { stopReason: 'error', modelError: { kind: 'unavailable', status: 503 } },
    })

    const auth = await runWith(
      { status: 503, code: 'invalid_api_key', errorType: 'authentication_error', retryable: false, kind: 'auth', message: '503 upstream: invalid api key' },
      1
    )
    expect(auth).toMatchObject({ status: 'failed', failureCode: 'UPSTREAM_UNAUTHORIZED', calls: 1 })

    const rateLimited = await runWith(
      { status: 429, code: 'rate_limit_exceeded', errorType: 'rate_limit_error', retryable: true, kind: 'rate_limit', message: 'slow down' },
      1
    )
    expect(rateLimited).toMatchObject({ status: 'completed', calls: 2 })
  })

  it('bounds retained traces and terminals for finalized runs', async () => {
    const store = openRuntimeStore(tempDbPath())
    const driver: AgentSliceDriver = {
      async run() {
        return {
          status: 'turn',
          assistant: { text: 'ok', toolCalls: [], stopReason: 'stop' },
          requests: [],
          discardedPlaceholderToolResults: 0,
          agentEnded: true,
        }
      },
    }
    const coordinator = createRunCoordinator({
      store,
      registry: registry(),
      createTransport: () => createFetchTransport({ baseUrl: 'http://127.0.0.1:1' }),
      model: MODEL,
      streamFn: scriptedStream([]),
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 128_000,
      driver,
      now: () => new Date().toISOString(),
    })
    try {
      const runIds: string[] = []
      for (let index = 0; index < 258; index += 1) {
        const submitted = coordinator.submit({ identity: IDENTITY, text: `bounded ${index}` })
        submitted.created.catch(() => undefined)
        submitted.completed.catch(() => undefined)
        runIds.push(submitted.runId)
        await submitted.completed
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(coordinator.getTrace(runIds[0] as string)).toBeUndefined()
      expect(coordinator.getTrace(runIds[1] as string)).toBeUndefined()
      expect(coordinator.getTrace(runIds[257] as string)).toBeDefined()
      await expect(coordinator.waitForRun(runIds[0] as string)).rejects.toThrow(/unknown run/)
    } finally {
      store.close()
    }
  }, 30_000)

  it('lets exactly one of a truly concurrent approval and expiry attempt succeed using Promise.allSettled', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [
      { toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } },
      { text: 'Concurrent winner.' },
    ])
    try {
      ensureProductConversation(rec.store, 'conv_race_concurrent')
      const submitted = rec.coordinator.submit({
        idempotencyKey: 'w41-recov-5',
        identity: IDENTITY,
        text: 'concurrent race',
        conversationId: 'conv_race_concurrent',
      })
      submitted.created.catch(() => undefined)
      submitted.completed.catch(() => undefined)
      const wait = await until(() => rec.store.listWaits(ACTOR, submitted.runId).find((item) => item.status === 'open'))
      const afterExpiry = new Date(Date.parse(wait.expiresAt) + 1000).toISOString()
      const outcomes = await Promise.allSettled([
        rec.waits.decide(IDENTITY, submitted.runId, wait.id, { decision: 'approve' }),
        rec.waits.sweepExpired(afterExpiry),
      ])
      const [decidedOutcome, expiredOutcome] = outcomes
      const approvedWon = decidedOutcome?.status === 'fulfilled' && expiredOutcome?.status === 'fulfilled' && expiredOutcome.value === 0
      const expiredWon = decidedOutcome?.status === 'rejected' && expiredOutcome?.status === 'fulfilled' && expiredOutcome.value === 1
      expect(approvedWon || expiredWon).toBe(true)
      const final = await waitForRun(rec.coordinator, submitted.runId)
      expect(final.status).toBe('completed')
      const [op] = rec.store.listOperations(ACTOR, submitted.runId)
      expect(op?.status).toBe(approvedWon ? 'succeeded' : 'expired')
      expect(backend.count()).toBeLessThanOrEqual(1)
    } finally {
      rec.close()
      await backend.close()
    }
  })

  it('recovers a queued keyed run after process death and replays the original run id', async () => {
    const dbPath = tempDbPath()
    const conversationId = 'conv_e11_process'
    const crash = await spawnCrash({
      kind: 'queued_keyed_crash',
      dbPath,
      crashPoint: 'before_outbound',
      conversationId,
    })
    expect(crash.code).not.toBe(0)
    const firstRunId = /FIRST:(run_[^\s]+)/.exec(crash.stdout)?.[1]
    const secondRunId = /RUN:(run_[^\s]+)/.exec(crash.stdout)?.[1]
    expect(firstRunId).toBeDefined()
    expect(secondRunId).toBeDefined()
    if (firstRunId === undefined || secondRunId === undefined) return

    // 进程被强杀后：排队 run 行存在但 conversation_id 临时为 NULL；user_input 尚未落账；幂等记录已持久。
    const raw = new DatabaseSync(dbPath)
    try {
      const runRow = raw.prepare('SELECT conversation_id, status FROM runtime_runs WHERE id = ?').get(secondRunId) as
        { readonly conversation_id: string | null; readonly status: string } | undefined
      expect(runRow).toEqual({ conversation_id: null, status: 'queued' })
      const submissionRow = raw
        .prepare('SELECT run_id, conversation_id, input_text FROM runtime_run_submissions WHERE actor_id = ? AND idempotency_key = ?')
        .get(ACTOR, 'key_queued_e11') as { readonly run_id: string; readonly conversation_id: string | null; readonly input_text: string | null } | undefined
      expect(submissionRow).toEqual({ run_id: secondRunId, conversation_id: conversationId, input_text: 'second queued run' })
      const queuedEntryCount = raw.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ?').get(secondRunId) as {
        readonly count: number
      }
      expect(Number(queuedEntryCount.count)).toBe(0)
    } finally {
      raw.close()
    }

    const rec = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [{ text: 'First recovered.' }, { text: 'Second recovered.' }])
    try {
      await rec.coordinator.recover()
      const [firstFinal, secondFinal] = await Promise.all([waitForRun(rec.coordinator, firstRunId), waitForRun(rec.coordinator, secondRunId)])
      expect(firstFinal.status).toBe('completed')
      expect(firstFinal.answer).toBe('First recovered.')
      expect(secondFinal.status).toBe('completed')
      expect(secondFinal.answer).toBe('Second recovered.')

      const verify = new DatabaseSync(dbPath)
      try {
        const bound = verify.prepare('SELECT conversation_id FROM runtime_runs WHERE id = ?').get(secondRunId) as
          { readonly conversation_id: string | null } | undefined
        expect(bound?.conversation_id).toBe(conversationId)
      } finally {
        verify.close()
      }
      const entries = rec.store.listConversationEntriesInternalForActor(ACTOR, conversationId, { afterSeq: 0, limit: 50 }).entries
      expect(entries.map((entry) => `${entry.kind}:${entry.runId ?? ''}`)).toEqual([
        `user_input:${firstRunId}`,
        `assistant_message:${firstRunId}`,
        `user_input:${secondRunId}`,
        `assistant_message:${secondRunId}`,
      ])

      const replay = rec.waits.submitRun(IDENTITY, { input: 'second queued run', conversationId }, 'key_queued_e11')
      expect(replay.status).toBe(202)
      expect(replay.body).toMatchObject({ runId: secondRunId, conversationId, replayed: true })
      const afterReplay = rec.store.listConversationEntriesInternalForActor(ACTOR, conversationId, { afterSeq: 0, limit: 50 }).entries
      expect(afterReplay.length).toBe(4)
    } finally {
      rec.close()
    }
  }, 30_000)
})
