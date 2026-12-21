// 由 runtime-recovery.test.ts 按恢复场景拆分（Phase 2B：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, createFetchTransport, type InputValidator, type RegisteredTool } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { type RequestIdentity } from '../../../src/identity.js'
import { createRunCoordinator, type RunCoordinator } from '../../../src/run/coordinator/index.js'
import { WaitService } from '../../../src/run/waits/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { RuntimeStoreError } from '../../../src/store/runtime/errors.js'
import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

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

function waitForRun(coordinator: RunCoordinator, runId: string): Promise<import('@eosway/lodestar-spec').RunView> {
  return Promise.race([coordinator.waitForRun(runId), new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`run timeout: ${runId}`)), 8000))])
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
