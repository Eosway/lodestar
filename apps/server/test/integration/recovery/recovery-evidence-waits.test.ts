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
import { ToolRegistry, confirmationArgsDigest, createFetchTransport, type InputValidator, type RegisteredTool } from '@eosway/lodestar-runtime'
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
})
