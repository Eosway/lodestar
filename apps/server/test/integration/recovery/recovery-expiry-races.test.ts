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
