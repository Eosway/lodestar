// 由 runtime-cutover.test.ts 按 cutover 场景拆分（Phase 2D：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../../../src/assembly/index.js'
import type { EnvSource } from '../../../src/env/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { RuntimeStoreError } from '../../../src/store/runtime/errors.js'
import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

const ACTOR = 'actor_w5'

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const TEST_MODEL: Model<Api> = {
  id: 'gpt-w5-scripted',
  name: 'W5 Scripted Model',
  api: 'w5-test-api',
  provider: 'w5-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

const IDENTITY = {
  actor: { id: ACTOR, name: 'W5 Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer w5-test-token',
} as const

const T0 = '2026-12-18T00:00:00.000Z'

const SECRET = 'w5-confirmation-secret-0123456789abcdef'

const READ_TOOL = {
  manifest: {
    name: 'alarm.query',
    version: '1.0.0',
    title: '查询告警',
    description: '查询告警列表。',
    domain: 'alarm',
    kind: 'business.query',
    granularity: 'C2',
    riskLevel: 'R0',
    executionPlane: 'backend',
    reversibility: 'reversible',
    permissions: ['alarm:read'],
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'alarm.query',
    request: { type: 'http', method: 'POST', path: '/api/alert/data/list' },
  } as unknown as Binding,
}

const NAV_TOOL = {
  manifest: {
    name: 'ui.navigate',
    version: '1.0.0',
    title: '跳转页面',
    description: '让界面跳到指定路由。',
    domain: 'nav',
    kind: 'ui.location',
    granularity: 'C1',
    riskLevel: 'R0',
    executionPlane: 'frontend',
    reversibility: 'reversible',
    permissions: ['alarm:read'],
    inputSchema: { type: 'object', properties: { route: { type: 'string' }, query: { type: 'object' } }, required: ['route'] },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'ui.navigate', request: { type: 'http', method: 'GET', path: '/ui/navigate' } } as unknown as Binding,
}

const WRITE_TOOL = {
  manifest: {
    name: 'device.add',
    version: '1.0.0',
    title: '新增设备',
    description: '登记一台设备。',
    domain: 'device',
    kind: 'device.command',
    granularity: 'C2',
    riskLevel: 'R2',
    executionPlane: 'backend',
    reversibility: 'irreversible',
    permissions: ['alarm:write'],
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string' } }, required: ['deviceId'] },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
    confirmation: { required: true, ttlSeconds: 300, card: 'create' },
    idempotency: { required: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.add', request: { type: 'http', method: 'POST', path: '/api/device/add' } } as unknown as Binding,
}

function fakeCapset(includeNavigate = false, extraTools: readonly (typeof READ_TOOL)[] = []): LoadedCapset {
  const registry = new ToolRegistry().register(READ_TOOL)
  if (includeNavigate) registry.register(NAV_TOOL)
  for (const tool of extraTools) registry.register(tool)
  return {
    kind: 'index',
    manifest: { name: 'demo', version: '1.0.0' },
    registry,
    diagnostics: [],
    members: [{ dir: 'alarm', manifest: { name: 'alarm', version: '1.0.0' }, toolCount: 1 }],
    dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
  } as unknown as LoadedCapset
}

class TestLogger {
  level = 'info'
  trace(): void {}
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(): void {}
  fatal(): void {}
  silent(): void {}
  child(): TestLogger {
    return this
  }
}

const baseEnv: EnvSource = {
  BACKEND_BASE_URL: 'http://127.0.0.1:1',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://127.0.0.1:1',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: TEST_MODEL.id,
  LODESTAR_SCOPE_POLICY: 'off',
  IDENTITY_MODE: 'dev',
  ACTOR_ID: ACTOR,
  ACTOR_NAME: 'W5 Actor',
  ACTOR_PERMISSIONS: 'alarm:read,alarm:write',
}

function env(overrides: EnvSource = {}): EnvSource {
  return { ...baseEnv, ...overrides }
}

const tempDirs: string[] = []

function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

/** W6c：显式会话必须是本人未归档 product 会话；为既有 W5 场景幂等预置。 */
function ensureProductConversation(store: RuntimeStore, conversationId: string): void {
  try {
    store.getConversationDetail(ACTOR, conversationId)
    return
  } catch (error) {
    if (!(error instanceof RuntimeStoreError) || (error.code !== 'not_found' && error.code !== 'not_owned')) throw error
  }
  store.createConversation(ACTOR, { id: conversationId, title: `W5 ${conversationId}`, createdAt: T0 })
}

function assistantMessage(model: Model<Api>, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage {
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

type Step = { kind: 'message'; content: readonly unknown[]; stopReason?: AssistantMessage['stopReason'] } | { kind: 'error'; errorMessage: string }

function scriptedStream(steps: readonly Step[]): { streamFn: StreamFn; calls: number } {
  let calls = 0
  const streamFn: StreamFn = (model) => {
    const step = steps[calls]
    calls += 1
    const stream = createAssistantMessageEventStream()
    if (step === undefined || step.kind === 'error') {
      const message = assistantMessage(model, [], 'error')
      const withError = { ...message, errorMessage: step?.kind === 'error' ? step.errorMessage : 'script out of steps' }
      stream.push({ type: 'start', partial: withError })
      stream.push({ type: 'error', reason: 'error', error: withError })
      return stream
    }
    const stopReason = step.stopReason ?? 'stop'
    const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason)
    stream.push({ type: 'start', partial: message })
    stream.push({
      type: 'done',
      reason: stopReason === 'length' ? 'length' : stopReason === 'toolUse' ? 'toolUse' : 'stop',
      message,
    })
    return stream
  }
  const wrapper: StreamFn = (model, context, options) => streamFn(model, context, options)
  return {
    streamFn: wrapper,
    get calls() {
      return calls
    },
  }
}

type ChunkedStep =
  | {
      kind: 'message'
      chunks?: readonly string[]
      content: readonly unknown[]
      stopReason?: AssistantMessage['stopReason']
    }
  | { kind: 'error'; chunks?: readonly string[]; errorMessage: string }

/** 流式脚本化模型：按 text_delta 分片推送，用于核对瞬态 delta 与持久 assistant 的对应关系。 */
function chunkedStream(steps: readonly ChunkedStep[]): { streamFn: StreamFn; readonly calls: number } {
  let calls = 0
  const inner: StreamFn = (model) => {
    const step = steps[calls]
    calls += 1
    const stream = createAssistantMessageEventStream()
    if (step === undefined) {
      const message = assistantMessage(model, [], 'error')
      const withError = { ...message, errorMessage: 'script out of steps' }
      stream.push({ type: 'start', partial: withError })
      stream.push({ type: 'error', reason: 'error', error: withError })
      return stream
    }
    stream.push({ type: 'start', partial: assistantMessage(model, [{ type: 'text', text: '' }]) })
    let accumulated = ''
    for (const chunk of step.chunks ?? []) {
      accumulated += chunk
      stream.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: chunk,
        partial: assistantMessage(model, [{ type: 'text', text: accumulated }]),
      })
    }
    if (step.kind === 'error') {
      const withError = {
        ...assistantMessage(model, accumulated.length > 0 ? [{ type: 'text', text: accumulated }] : [], 'error'),
        errorMessage: step.errorMessage,
      }
      stream.push({ type: 'error', reason: 'error', error: withError })
      return stream
    }
    const stopReason = step.stopReason ?? 'stop'
    const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason)
    stream.push({
      type: 'done',
      reason: stopReason === 'length' ? 'length' : stopReason === 'toolUse' ? 'toolUse' : 'stop',
      message,
    })
    return stream
  }
  return {
    streamFn: (model, context, options) => inner(model, context, options),
    get calls() {
      return calls
    },
  }
}

async function until<T>(fn: () => T | undefined, timeoutMs = 3000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = fn()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('W5 fix-1: assistant identity, bounded close, run-level redaction and HTTP client errors', () => {
  it('bounds close while an SSE stream and model call are active, and performs no late writes', async () => {
    const path = tempDbPath('w5fix-close')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_close')
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let signalStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve
    })
    const streamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream()
      const first = assistantMessage(model, [{ type: 'text', text: '' }])
      stream.push({ type: 'start', partial: first })
      signalStarted?.()
      void gate.then(() => {
        const message = assistantMessage(model, [{ type: 'text', text: 'Late answer after close.' }])
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Late answer after close.', partial: message })
        stream.push({ type: 'done', reason: 'stop', message })
      })
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: { streamFn, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    let base: string | undefined
    try {
      base = await composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-close-active' },
        body: JSON.stringify({ input: 'Close while active.', conversationId: 'conv_close' }),
      })
      expect(create.status).toBe(202)
      const { runId } = (await create.json()) as { runId: string }
      await started
      const sse = await fetch(`${base}/runs/${runId}/events`, { headers: { accept: 'text/event-stream' } })
      expect(sse.status).toBe(200)
      const sseTextPromise = sse.text()
      const startedClose = Date.now()
      await Promise.all([composed.close(), composed.close()])
      const closeElapsed = Date.now() - startedClose
      expect(closeElapsed).toBeLessThan(4000)
      const sseText = await Promise.race([
        sseTextPromise,
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error('SSE stream stayed open after close')), 1500)),
      ])
      expect(sseText).not.toContain('Late answer after close.')
      const reopened = openRuntimeStore(path)
      try {
        const runAfterClose = reopened.getRun(ACTOR, runId)
        expect(runAfterClose.status).toBe('running')
        expect(runAfterClose.cancelRequestedAt).toBeUndefined()
        const entriesBefore = reopened.listConversationEntriesInternalForActor(ACTOR, 'conv_close', { afterSeq: 0, limit: 100 }).entries
        const eventsBefore = reopened.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
        releaseGate?.()
        await new Promise((resolve) => setTimeout(resolve, 150))
        const runAfterLateCallback = reopened.getRun(ACTOR, runId)
        expect(runAfterLateCallback.status).toBe('running')
        expect(runAfterLateCallback.cancelRequestedAt).toBeUndefined()
        const entriesAfter = reopened.listConversationEntriesInternalForActor(ACTOR, 'conv_close', { afterSeq: 0, limit: 100 }).entries
        const eventsAfter = reopened.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
        expect(entriesAfter).toEqual(entriesBefore)
        expect(eventsAfter).toEqual(eventsBefore)
        expect(JSON.stringify(entriesAfter)).not.toContain('Late answer after close.')
      } finally {
        reopened.close()
      }
    } finally {
      releaseGate?.()
      await composed.close().catch(() => undefined)
    }
  })

  it('preserves an open approval wait and its deadline across close, reopen, and recover', async () => {
    const path = tempDbPath('w5fix-close-wait')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_close_approval')
    const script = chunkedStream([
      {
        kind: 'message',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'call_close_approval', name: 'device.add', arguments: { deviceId: 'd-close' } }],
      },
      { kind: 'message', content: [{ type: 'text', text: 'Should not run.' }] },
    ])
    const composed = await compose({
      settings: readSettings(
        env({
          LODESTAR_DB_PATH: path,
          LODESTAR_CONFIRMATION_SECRET: SECRET,
          LODESTAR_WRITE_TOOLS: 'on',
          LODESTAR_APPROVAL_SWEEP_MS: '60000',
        })
      ).settings,
      capset: fakeCapset(false, [WRITE_TOOL]),
      store,
      runtime: { streamFn: script.streamFn, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const runId = 'run_close_approval'
    try {
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'w41-cutover-4',
        identity: IDENTITY,
        conversationId: 'conv_close_approval',
        text: '请新增设备。',
        runId,
      })
      void submitted.completed.catch(() => undefined)
      const wait = await until(() => store.listWaits(ACTOR, runId).find((item) => item.status === 'open'), 3000, 'approval wait before close')
      expect(wait.kind).toBe('approval')
      const startedClose = Date.now()
      await composed.close()
      expect(Date.now() - startedClose).toBeLessThan(3000)
      const reopened = openRuntimeStore(path)
      let revived: Awaited<ReturnType<typeof compose>> | undefined
      try {
        const run = reopened.getRun(ACTOR, runId)
        expect(run.status).toBe('waiting')
        expect(run.cancelRequestedAt).toBeUndefined()
        const storedWait = reopened.listWaits(ACTOR, runId).find((item) => item.id === wait.id)
        expect(storedWait?.status).toBe('open')
        expect(storedWait?.expiresAt).toBe(wait.expiresAt)
        expect(storedWait?.resolvedAt).toBeUndefined()
        expect(reopened.getOperation(ACTOR, runId, wait.operationId).status).toBe('awaiting_approval')
        const entries = reopened.listConversationEntriesInternalForActor(ACTOR, 'conv_close_approval', { afterSeq: 0, limit: 100 }).entries
        expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
        revived = await compose({
          settings: readSettings(
            env({
              LODESTAR_DB_PATH: path,
              LODESTAR_CONFIRMATION_SECRET: SECRET,
              LODESTAR_WRITE_TOOLS: 'on',
              LODESTAR_APPROVAL_SWEEP_MS: '60000',
            })
          ).settings,
          capset: fakeCapset(false, [WRITE_TOOL]),
          store: reopened,
          runtime: { streamFn: script.streamFn, recoveryIntervalMs: 0 },
          logger: new TestLogger() as unknown as ServerLogger,
        })
        await revived.coordinator.recover()
        const recoveredRun = reopened.getRun(ACTOR, runId)
        expect(recoveredRun.status).toBe('waiting')
        expect(recoveredRun.cancelRequestedAt).toBeUndefined()
        const recoveredWait = reopened.listWaits(ACTOR, runId).find((item) => item.id === wait.id)
        expect(recoveredWait?.status).toBe('open')
        expect(recoveredWait?.expiresAt).toBe(wait.expiresAt)
        expect(recoveredWait?.resolvedAt).toBeUndefined()
        expect(reopened.getOperation(ACTOR, runId, wait.operationId).status).toBe('awaiting_approval')
      } finally {
        if (revived !== undefined) await revived.close().catch(() => undefined)
        else reopened.close()
      }
    } finally {
      await composed.close().catch(() => undefined)
    }
  })

  it('keeps a queued run persisted as queued on close and processes it from durable state after reopen', async () => {
    const path = tempDbPath('w5fix2-close-queued')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_close_queue')
    let releaseGate: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let signalStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve
    })
    const gatedStream: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream()
      const first = assistantMessage(model, [{ type: 'text', text: '' }])
      stream.push({ type: 'start', partial: first })
      signalStarted?.()
      void gate.then(() => {
        const message = assistantMessage(model, [{ type: 'text', text: 'Stale answer after close.' }])
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Stale answer after close.', partial: message })
        stream.push({ type: 'done', reason: 'stop', message })
      })
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: { streamFn: gatedStream, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const activeRunId = 'run_close_queue_active'
    try {
      const active = composed.coordinator.submit({
        idempotencyKey: 'w41-cutover-5',
        identity: IDENTITY,
        conversationId: 'conv_close_queue',
        text: 'First active run.',
        runId: activeRunId,
      })
      void active.completed.catch(() => undefined)
      await started
      const queued = composed.coordinator.submitIdempotent({
        identity: IDENTITY,
        conversationId: 'conv_close_queue',
        text: 'Second queued run.',
        idempotencyKey: 'key_close_queue',
        bodyDigest: 'a'.repeat(64),
      })
      const queuedRunId = queued.body.runId
      expect(store.getRun(ACTOR, queuedRunId).status).toBe('queued')
      await composed.close()
      await expect(active.completed).rejects.toThrow('coordinator is closed')
      const reopened = openRuntimeStore(path)
      let revived: Awaited<ReturnType<typeof compose>> | undefined
      try {
        expect(reopened.getRun(ACTOR, queuedRunId).status).toBe('queued')
        const activeBefore = reopened.getRun(ACTOR, activeRunId)
        expect(activeBefore.status).toBe('running')
        expect(activeBefore.cancelRequestedAt).toBeUndefined()
        const recoveryScript = scriptedStream([
          { kind: 'message', content: [{ type: 'text', text: 'Recovered active.' }] },
          { kind: 'message', content: [{ type: 'text', text: 'Recovered queued.' }] },
        ])
        revived = await compose({
          settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
          capset: fakeCapset(),
          store: reopened,
          runtime: { streamFn: recoveryScript.streamFn, recoveryIntervalMs: 0 },
          logger: new TestLogger() as unknown as ServerLogger,
        })
        await revived.coordinator.recover()
        await Promise.race([
          revived.coordinator.drain(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('reopen recovery did not drain queued run')), 5000)),
        ])
        const activeAfter = reopened.getRun(ACTOR, activeRunId)
        const queuedAfter = reopened.getRun(ACTOR, queuedRunId)
        expect(activeAfter.status).toBe('completed')
        expect(activeAfter.answer).toBe('Recovered active.')
        expect(queuedAfter.status).toBe('completed')
        expect(queuedAfter.answer).toBe('Recovered queued.')
        const entries = reopened.listConversationEntriesInternalForActor(ACTOR, 'conv_close_queue', { afterSeq: 0, limit: 100 }).entries
        expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'user_input', 'assistant_message'])
        releaseGate?.()
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(reopened.getRun(ACTOR, activeRunId).answer).toBe('Recovered active.')
        expect(reopened.listConversationEntriesInternalForActor(ACTOR, 'conv_close_queue', { afterSeq: 0, limit: 100 }).entries).toEqual(entries)
      } finally {
        if (revived !== undefined) await revived.close().catch(() => undefined)
        else reopened.close()
      }
    } finally {
      releaseGate?.()
      await composed.close().catch(() => undefined)
    }
  })

  it('preserves a dispatching operation until reopen recovery records it unknown without a late write', async () => {
    const path = tempDbPath('w5fix2-close-dispatch')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_close_dispatch')
    const script = scriptedStream([
      {
        kind: 'message',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'call_close_dispatch', name: 'alarm.query', arguments: { q: 'x' } }],
      },
      { kind: 'message', content: [{ type: 'text', text: 'Never reached.' }] },
    ])
    let releaseTransport: (() => void) | undefined
    const transportGate = new Promise<void>((resolve) => {
      releaseTransport = resolve
    })
    let signalTransport: (() => void) | undefined
    const transportCalled = new Promise<void>((resolve) => {
      signalTransport = resolve
    })
    const transport: Transport = {
      request: async () => {
        signalTransport?.()
        await transportGate
        return { status: 200, data: { ok: true }, contentType: 'application/json' }
      },
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: { streamFn: script.streamFn, createTransport: () => transport, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const runId = 'run_close_dispatching'
    try {
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'w41-cutover-6',
        identity: IDENTITY,
        conversationId: 'conv_close_dispatch',
        text: 'Call a tool while closing.',
        runId,
      })
      void submitted.completed.catch(() => undefined)
      await transportCalled
      await until(() => store.listOperations(ACTOR, runId).find((operation) => operation.status === 'dispatching'), 3000, 'dispatching operation before close')
      await composed.close()
      const reopened = openRuntimeStore(path)
      let revived: Awaited<ReturnType<typeof compose>> | undefined
      try {
        const runAfterClose = reopened.getRun(ACTOR, runId)
        expect(runAfterClose.status).toBe('running')
        expect(runAfterClose.cancelRequestedAt).toBeUndefined()
        const opAfterClose = reopened.listOperations(ACTOR, runId)[0]
        expect(opAfterClose?.status).toBe('dispatching')
        const entriesBefore = reopened.listConversationEntriesInternalForActor(ACTOR, 'conv_close_dispatch', { afterSeq: 0, limit: 100 }).entries
        expect(entriesBefore.map((entry) => entry.kind)).toEqual(['user_input'])
        const reviveScript = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'unused' }] }])
        revived = await compose({
          settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
          capset: fakeCapset(),
          store: reopened,
          runtime: { streamFn: reviveScript.streamFn, recoveryIntervalMs: 0 },
          logger: new TestLogger() as unknown as ServerLogger,
        })
        await revived.coordinator.recover()
        const failedRun = reopened.getRun(ACTOR, runId)
        expect(failedRun.status).toBe('failed')
        expect(failedRun.failure).toEqual({
          code: 'OPERATION_OUTCOME_UNKNOWN',
          message: 'unresolved unknown operation outcome blocks completion',
          retryable: false,
        })
        const unknownOp = reopened.listOperations(ACTOR, runId)[0]
        expect(unknownOp?.status).toBe('unknown')
        expect(unknownOp?.outcome).toMatchObject({ kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' })
        const eventsAfterRecovery = reopened.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 100 }).events
        releaseTransport?.()
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(reopened.listConversationEntriesInternalForActor(ACTOR, 'conv_close_dispatch', { afterSeq: 0, limit: 100 }).entries).toEqual(entriesBefore)
        expect(reopened.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 100 }).events).toEqual(eventsAfterRecovery)
        expect(reopened.listOperations(ACTOR, runId)[0]?.status).toBe('unknown')
      } finally {
        if (revived !== undefined) await revived.close().catch(() => undefined)
        else reopened.close()
      }
    } finally {
      releaseTransport?.()
      await composed.close().catch(() => undefined)
    }
  })
})
