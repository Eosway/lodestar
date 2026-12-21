import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type Transport } from '@eosway/lodestar-runtime'

import { bootstrap, compose, readSettings, type LoadedCapset, type ServerLogger } from '../../src/assembly/index.js'
import type { EnvSource } from '../../src/env/index.js'
import { createRunCoordinator, type CoordinatorBudgets } from '../../src/run/coordinator/index.js'
import { WaitService } from '../../src/run/waits/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'
import { RuntimeStoreError } from '../../src/store/runtime/errors.js'
import { createLegacySchema } from '../support/integration/legacy-db.js'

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

const SECRET_TOOL = {
  manifest: {
    name: 'device.enroll',
    version: '1.0.0',
    title: '登记凭证',
    description: '登记带敏感凭据的设备。',
    domain: 'device',
    kind: 'device.command',
    granularity: 'C2',
    riskLevel: 'R2',
    executionPlane: 'backend',
    reversibility: 'irreversible',
    permissions: ['alarm:write'],
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string' },
        pinCode: { type: 'string' },
        deviceCode: { type: 'string', writeOnly: true },
        profile: { type: 'object', properties: { pin: { type: 'string' }, alias: { type: 'string' } } },
      },
      required: ['deviceId', 'pinCode', 'deviceCode', 'profile'],
    },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
    idempotency: { required: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.enroll', request: { type: 'http', method: 'POST', path: '/api/device/enroll' } } as unknown as Binding,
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

function legacySnapshot(path: string): { rows: Record<string, unknown[]>; ddl: unknown[]; journal: unknown } {
  const db = new DatabaseSync(path)
  try {
    const names = ['runs', 'run_events', 'conversations', 'tool_invocations', 'items']
    const rows: Record<string, unknown[]> = {}
    for (const name of names) rows[name] = db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()
    const ddl = db
      .prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '%runtime_%' AND name NOT LIKE 'runtime_%' AND name NOT LIKE 'sqlite_%' ORDER BY type, name"
      )
      .all()
    const journal = db.prepare('PRAGMA journal_mode').get()
    return { rows, ddl, journal }
  } finally {
    db.close()
  }
}

function seedLegacyDatabase(path: string): void {
  const db = new DatabaseSync(path)
  try {
    createLegacySchema(db)
    db.prepare('INSERT INTO runs (id, conversation_id, actor_id, status, created_at, started_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'run_legacy_active',
      'conv_legacy',
      ACTOR,
      'Running',
      T0,
      T0
    )
    db.prepare('INSERT INTO run_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)').run(
      'run_legacy_active',
      1,
      'run.start',
      T0,
      JSON.stringify({ keep: 'yes' })
    )
    db.prepare('INSERT INTO conversations (id, actor_id, title, created_at) VALUES (?, ?, ?, ?)').run('conv_legacy', ACTOR, '旧会话', T0)
    db.prepare('INSERT INTO items (id, conversation_id, run_id, seq, type, role, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'item_legacy',
      'conv_legacy',
      'run_legacy_active',
      1,
      'message',
      'user',
      JSON.stringify({ text: '旧条目' }),
      1_700_000_000_000
    )
    db.prepare('INSERT INTO tool_invocations (id, run_id, tool, args_hash, ok, elapsed_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'inv_legacy',
      'run_legacy_active',
      'alarm.query',
      'abcd',
      1,
      5,
      T0
    )
  } finally {
    db.close()
  }
}

describe('W5c cutover: single default path, legacy preservation and runtime-only HTTP', () => {
  it('boots on a legacy database without rebuilding it and serves only N1-N9', async () => {
    const path = tempDbPath('w5c-boot-legacy')
    seedLegacyDatabase(path)
    const before = legacySnapshot(path)
    expect(before.rows.runs).toHaveLength(1)
    expect(before.rows.items).toHaveLength(1)
    expect(before.rows.tool_invocations).toHaveLength(1)

    const booted = await bootstrap(
      env({
        LODESTAR_DB_PATH: path,
        LODESTAR_DB_RESET: 'true',
        LODESTAR_APPROVAL_SWEEP_MS: '60000',
      }),
      {
        logger: new TestLogger() as unknown as ServerLogger,
        loadCapset: async () => fakeCapset(),
        signals: false,
        listen: async (app) => app.listen({ port: 0, host: '127.0.0.1' }),
      }
    )
    try {
      const base = booted.address
      const capabilities = await fetch(`${base}/capabilities`)
      expect(capabilities.status).toBe(200)
      const catalog = (await capabilities.json()) as { tools: Array<Record<string, unknown>> }
      expect(catalog.tools.map((tool) => tool.name)).toEqual(['alarm.query'])
      expect(Object.keys(catalog)).toEqual(['tools'])
      expect(catalog).not.toHaveProperty('withheld')
      expect(capabilities.headers.get('cache-control')).toBe('no-store')
      const expectations: Array<[string, string, number, string]> = [
        ['GET', '/conversations/conv_legacy/items', 404, 'not_found'],
        ['PATCH', '/conversations/conv_legacy', 404, 'conversation_not_found'],
        ['POST', '/conversations/conv_legacy/items/item_legacy/approval', 404, 'not_found'],
        ['GET', '/runs/run_legacy_active', 404, 'run_not_found'],
        ['GET', '/runs/run_legacy_active/events', 404, 'run_not_found'],
        ['GET', '/runs/run_legacy_active/waits', 404, 'run_not_found'],
        ['POST', '/runs/run_legacy_active/cancel', 404, 'run_not_found'],
        ['GET', '/conversations/conv_legacy/entries', 404, 'conversation_not_found'],
      ]
      for (const [method, url, status, error] of expectations) {
        const response = await fetch(`${base}${url}`, {
          method,
          ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/json' }, body: '{}' }),
        })
        expect(response.status, `${method} ${url}`).toBe(status)
        expect(await response.json(), `${method} ${url}`).toEqual({ error })
      }
      expect(booted.composed.activePaths).toEqual(['coordinator'])
      expect(booted.composed.app.hasRoute({ method: 'GET', url: '/capabilities' })).toBe(true)
      expect(booted.composed.app.hasRoute({ method: 'GET', url: '/conversations/:conversationId/items' })).toBe(false)
    } finally {
      await booted.close()
    }
    const after = legacySnapshot(path)
    expect(after.rows).toEqual(before.rows)
    expect(after.ddl).toEqual(before.ddl)
    expect(after.journal).toEqual(before.journal)
    const reopened = openRuntimeStore(path)
    reopened.close()
  })

  it('recovers durable dispatching operations before listening', async () => {
    const path = tempDbPath('w5c-boot-recover')
    const seed = openRuntimeStore(path)
    ensureProductConversation(seed, 'conv_boot')
    seed.createRun(ACTOR, { id: 'run_boot', conversationId: 'conv_boot', createdAt: T0 })
    seed.appendSessionEntry(ACTOR, {
      kind: 'user_input',
      id: 'entry_boot',
      conversationId: 'conv_boot',
      createdAt: T0,
      runId: 'run_boot',
      text: 'Recover before listen.',
    })
    seed.updateRunStatus(ACTOR, 'run_boot', { status: 'running', at: T0 })
    seed.createOperation(ACTOR, {
      id: 'op_boot',
      runId: 'run_boot',
      toolName: 'alarm.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'ready',
      argsRaw: {},
      createdAt: T0,
    })
    seed.claimOperation(ACTOR, 'run_boot', 'op_boot', T0)
    seed.close()

    let observedState: string | undefined
    const booted = await bootstrap(env({ LODESTAR_DB_PATH: path }), {
      logger: new TestLogger() as unknown as ServerLogger,
      loadCapset: async () => fakeCapset(),
      signals: false,
      listen: async (app) => {
        const address = await app.listen({ port: 0, host: '127.0.0.1' })
        const response = await fetch(`${address}/runs/run_boot`)
        expect(response.status).toBe(200)
        const body = (await response.json()) as { status: string; failure?: { code: string; retryable: boolean } }
        observedState = body.status
        expect(body.failure).toMatchObject({ code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false })
        return address
      },
    })
    try {
      expect(observedState).toBe('failed')
    } finally {
      await booted.close()
    }
  })

  it('drives queued recovery from the in-process timer and stops it on close', async () => {
    const path = tempDbPath('w5c-periodic')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_periodic')
    store.createRun(ACTOR, { id: 'run_periodic', conversationId: 'conv_periodic', createdAt: T0 })
    store.appendSessionEntry(ACTOR, {
      kind: 'user_input',
      id: 'entry_periodic',
      conversationId: 'conv_periodic',
      createdAt: T0,
      runId: 'run_periodic',
      text: 'Recover by timer.',
    })
    const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'Periodic recovered.' }] }])
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: { streamFn: script.streamFn, recoveryIntervalMs: 15 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    try {
      const terminal = await until(
        () => {
          const run = store.getRun(ACTOR, 'run_periodic')
          return run.status === 'completed' ? run : undefined
        },
        3000,
        'periodic recovery'
      )
      expect(terminal.answer).toBe('Periodic recovered.')
      expect(composed.coordinator.getTrace('run_periodic')?.driverRuns).toBe(1)
    } finally {
      await composed.close()
    }
    const reopened = openRuntimeStore(path)
    reopened.close()
  })
})

describe('W5 fix-3: per-step assistant identity and per-attempt delta identity', () => {
  it('streams retried attempts on one SSE message id with distinct attempt ids and commits one assistant', async () => {
    const path = tempDbPath('w5fix3-retry-sse')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_fix3_retry')
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let signalFirst: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve
    })
    let calls = 0
    const streamFn: StreamFn = (model) => {
      calls += 1
      const call = calls
      const stream = createAssistantMessageEventStream()
      stream.push({ type: 'start', partial: assistantMessage(model, [{ type: 'text', text: '' }]) })
      if (call === 1) {
        signalFirst?.()
        void firstGate.then(() => {
          const partial = assistantMessage(model, [{ type: 'text', text: 'partial from failed attempt' }])
          stream.push({ type: 'text_delta', contentIndex: 0, delta: 'partial from failed attempt', partial })
          const error = {
            ...assistantMessage(model, [{ type: 'text', text: 'partial from failed attempt' }], 'error'),
            errorMessage: '503 service unavailable',
          }
          stream.push({ type: 'error', reason: 'error', error })
        })
      } else {
        const finalText = 'Recovered after retry.'
        const final = assistantMessage(model, [{ type: 'text', text: finalText }])
        stream.push({ type: 'text_delta', contentIndex: 0, delta: finalText, partial: final })
        stream.push({ type: 'done', reason: 'stop', message: final })
      }
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: {
        streamFn,
        recoveryIntervalMs: 0,
        budgets: { transportRetries: 0, maxModelStepRetries: 1, maxCompressionAttempts: 0 },
      },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    try {
      const base = await composed.app.listen({ port: 0, host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-fix3-retry' },
        body: JSON.stringify({ input: 'Retry over SSE.', conversationId: 'conv_fix3_retry' }),
      })
      expect(create.status).toBe(202)
      const { runId } = (await create.json()) as { runId: string }
      await firstStarted
      const streamResponse = await fetch(`${base}/runs/${runId}/events`, { headers: { accept: 'text/event-stream' } })
      expect(streamResponse.status).toBe(200)
      await new Promise((resolve) => setTimeout(resolve, 30))
      releaseFirst?.()
      const sse = await streamResponse.text()
      const blocks = sse.split('\n\n').filter((block) => block.trim().length > 0)
      const deltaBlocks = blocks.filter((block) => block.includes('event: message.delta'))
      const durableBlocks = blocks.filter((block) => block.includes('event: run-event'))
      expect(calls).toBe(2)
      expect(deltaBlocks.length).toBeGreaterThan(0)
      const deltaFrames = deltaBlocks.map((block) => {
        const line = block.split('\n').find((item) => item.startsWith('data: '))
        expect(line).toBeDefined()
        return JSON.parse((line as string).slice('data: '.length)) as {
          readonly messageId: string
          readonly text: string
          readonly attemptId?: string
        }
      })
      const messageIds = [...new Set(deltaFrames.map((frame) => frame.messageId))]
      expect(messageIds).toHaveLength(1)
      const messageId = messageIds[0] as string
      const attemptIds = [...new Set(deltaFrames.map((frame) => frame.attemptId))]
      expect(attemptIds).toHaveLength(2)
      for (const attemptId of attemptIds) {
        expect(typeof attemptId).toBe('string')
        expect((attemptId as string).trim().length).toBeGreaterThan(0)
        expect((attemptId as string).length).toBeLessThanOrEqual(128)
      }
      const textByAttempt = new Map<string, string>()
      for (const frame of deltaFrames) {
        expect(typeof frame.attemptId).toBe('string')
        const attemptId = frame.attemptId as string
        textByAttempt.set(attemptId, (textByAttempt.get(attemptId) ?? '') + frame.text)
      }
      const failedAttempt = [...textByAttempt.entries()].find(([, text]) => text.includes('partial from failed'))?.[0]
      const recoveredAttempt = [...textByAttempt.entries()].find(([, text]) => text.includes('Recovered after retry'))?.[0]
      expect(failedAttempt).toBeDefined()
      expect(recoveredAttempt).toBeDefined()
      expect(failedAttempt).not.toBe(recoveredAttempt)
      expect(textByAttempt.get(failedAttempt as string)).toBe('partial from failed attempt')
      expect(textByAttempt.get(recoveredAttempt as string)).toBe('Recovered after retry.')
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      expect(durable.at(-1)?.type).toBe('run.finished')
      expect(durable.at(-1)?.payload).toMatchObject({ status: 'completed', answer: 'Recovered after retry.' })
      expect(durable.some((event) => (event.type as string) === 'message.delta')).toBe(false)
      const completedEvents = durable.filter((event) => event.type === 'message.completed')
      expect(completedEvents).toHaveLength(1)
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_fix3_retry', { afterSeq: 0, limit: 100 }).entries
      const assistants = entries.filter((entry) => entry.kind === 'assistant_message')
      expect(assistants).toHaveLength(1)
      const assistantId = assistants[0]?.id
      expect(assistantId).toBe(messageId)
      expect(completedEvents[0]?.payload).toMatchObject({ entryId: messageId, messageId })
      expect(durableBlocks.some((block) => block.includes('message.completed'))).toBe(true)
    } finally {
      releaseFirst?.()
      await composed.close()
    }
  })

  it('emits no message.completed when a partial-delta attempt ends in a non-retryable run.finished failure', async () => {
    const path = tempDbPath('w5fix3-final-fail-sse')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_fix3_fail')
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let signalFirst: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve
    })
    let calls = 0
    const streamFn: StreamFn = (model) => {
      calls += 1
      const stream = createAssistantMessageEventStream()
      stream.push({ type: 'start', partial: assistantMessage(model, [{ type: 'text', text: '' }]) })
      signalFirst?.()
      void firstGate.then(() => {
        const text = 'partial final failure text'
        stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: assistantMessage(model, [{ type: 'text', text }]) })
        const error = { ...assistantMessage(model, [{ type: 'text', text }], 'error'), errorMessage: '401 unauthorized: invalid api key' }
        stream.push({ type: 'error', reason: 'error', error })
      })
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: {
        streamFn,
        recoveryIntervalMs: 0,
        budgets: { transportRetries: 0, maxModelStepRetries: 1, maxCompressionAttempts: 0 },
      },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    try {
      const base = await composed.app.listen({ port: 0, host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-fix3-fail' },
        body: JSON.stringify({ input: 'Fail over SSE.', conversationId: 'conv_fix3_fail' }),
      })
      expect(create.status).toBe(202)
      const { runId } = (await create.json()) as { runId: string }
      await firstStarted
      const streamResponse = await fetch(`${base}/runs/${runId}/events`, { headers: { accept: 'text/event-stream' } })
      expect(streamResponse.status).toBe(200)
      await new Promise((resolve) => setTimeout(resolve, 30))
      releaseFirst?.()
      const sse = await streamResponse.text()
      const blocks = sse.split('\n\n').filter((block) => block.trim().length > 0)
      const deltaBlocks = blocks.filter((block) => block.includes('event: message.delta'))
      expect(calls).toBe(1)
      const deltaFrames = deltaBlocks.map((block) => {
        const line = block.split('\n').find((item) => item.startsWith('data: '))
        return JSON.parse((line as string).slice('data: '.length)) as {
          readonly messageId: string
          readonly text: string
          readonly attemptId?: string
        }
      })
      expect(deltaFrames.length).toBeGreaterThan(0)
      expect(new Set(deltaFrames.map((frame) => frame.messageId)).size).toBe(1)
      expect(new Set(deltaFrames.map((frame) => frame.attemptId)).size).toBe(1)
      expect(deltaFrames.every((frame) => typeof frame.attemptId === 'string' && frame.attemptId.length > 0 && frame.attemptId.length <= 128)).toBe(true)
      expect(deltaFrames.map((frame) => frame.text).join('')).toBe('partial final failure text')
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      expect(durable.some((event) => event.type === 'message.completed')).toBe(false)
      expect(durable.some((event) => (event.type as string) === 'message.delta')).toBe(false)
      const finished = durable.at(-1)
      expect(finished?.type).toBe('run.finished')
      expect(finished?.payload).toMatchObject({ status: 'failed', failure: { code: 'UPSTREAM_UNAUTHORIZED', retryable: false } })
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_fix3_fail', { afterSeq: 0, limit: 100 }).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(durable.some((event) => (event.type as string) === 'message.completed')).toBe(false)
    } finally {
      releaseFirst?.()
      await composed.close()
    }
  })
})

describe('W5c cutover: transient deltas, runtime routes and restart approval', () => {
  it('streams redacted transient text deltas over SSE without touching the durable outbox', async () => {
    const path = tempDbPath('w5c-delta')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_delta')
    const raw = '开场白，' + '密码：Abc12345 已记录，' + 'Bearer top-secret-token-12345。\n' + '第二行 😀 结束'
    const chunks = ['开场', '白，', '密', '码：Ab', 'c12345', ' 已记录，', 'Bear', 'er top-secret-token-12345', '。\n第二行 ', '😀 结束']
    expect(chunks.join('')).toBe(raw)
    let releaseDeltas: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseDeltas = resolve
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
        const partial = (text: string): AssistantMessage => assistantMessage(model, [{ type: 'text', text }])
        stream.push({ type: 'thinking_delta', contentIndex: 0, delta: 'THINKING_CANARY_INTERNAL', partial: partial('') })
        stream.push({ type: 'toolcall_delta', contentIndex: 0, delta: 'TOOL_CALL_CANARY', partial: partial('') })
        let accumulated = ''
        for (const chunk of chunks) {
          accumulated += chunk
          stream.push({ type: 'text_delta', contentIndex: 0, delta: chunk, partial: partial(accumulated) })
        }
        stream.push({ type: 'text_end', contentIndex: 0, content: accumulated, partial: partial(accumulated) })
        stream.push({ type: 'done', reason: 'stop', message: partial(accumulated) })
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
      base = await composed.app.listen({ port: 0, host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-delta' },
        body: JSON.stringify({ input: 'Stream this.', conversationId: 'conv_delta' }),
      })
      expect(create.status).toBe(202)
      const created = (await create.json()) as { runId: string }
      await started
      const streamResponsePromise = fetch(`${base}/runs/${created.runId}/events`, {
        headers: { accept: 'text/event-stream' },
      })
      const streamResponse = await streamResponsePromise
      expect(streamResponse.status).toBe(200)
      expect(streamResponse.headers.get('content-type')).toContain('text/event-stream')
      await new Promise((resolve) => setTimeout(resolve, 30))
      releaseDeltas?.()
      const sse = await streamResponse.text()

      const blocks = sse.split('\n\n').filter((block) => block.trim().length > 0)
      const deltaBlocks = blocks.filter((block) => block.includes('event: message.delta'))
      const durableBlocks = blocks.filter((block) => block.includes('event: run-event'))
      expect(deltaBlocks.length).toBeGreaterThan(0)
      expect(durableBlocks.length).toBeGreaterThan(0)
      const deltaFrames = deltaBlocks.map((block) => {
        expect(block).not.toMatch(/^id:/m)
        expect(block).not.toMatch(/^retry:/m)
        const lines = block.split('\n')
        const dataLine = lines.find((line) => line.startsWith('data: '))
        expect(dataLine).toBeDefined()
        const frame = JSON.parse((dataLine as string).slice('data: '.length)) as Record<string, unknown>
        expect(Object.keys(frame).sort()).toEqual(
          frame.attemptId === undefined ? ['messageId', 'runId', 'text', 'type', 'v'] : ['attemptId', 'messageId', 'runId', 'text', 'type', 'v']
        )
        expect(frame).toMatchObject({ v: 2, type: 'message.delta', runId: created.runId })
        expect(frame).not.toHaveProperty('seq')
        expect(frame).not.toHaveProperty('at')
        return frame as { readonly text: string; readonly messageId: string }
      })
      const concatenated = deltaFrames.map((frame) => frame.text).join('')
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_delta', { afterSeq: 0, limit: 100 }).entries
      const assistant = entries.find((entry) => entry.kind === 'assistant_message')
      expect(assistant?.kind).toBe('assistant_message')
      if (assistant?.kind === 'assistant_message') expect(concatenated).toBe(assistant.text)
      expect(concatenated).not.toContain('Abc12345')
      expect(concatenated).not.toContain('top-secret-token-12345')
      expect(concatenated).toContain('***')
      expect(sse).not.toContain('THINKING_CANARY_INTERNAL')
      expect(sse).not.toContain('TOOL_CALL_CANARY')
      expect(sse).not.toContain('Abc12345')
      expect(sse).not.toContain('top-secret-token-12345')
      const run = store.getRun(ACTOR, created.runId)
      expect(run.status).toBe('completed')
      const durable = store.readRunEvents(ACTOR, created.runId, { afterSeq: 0, limit: 500 })
      expect(durable.lastEventSeq).toBe(run.lastEventSeq)
      expect(durable.events.map((event) => event.seq)).toEqual(Array.from({ length: durable.events.length }, (_, index) => index + 1))
      expect(durable.events.some((event) => (event.type as string) === 'message.delta')).toBe(false)
      expect(durable.events.at(-1)?.type).toBe('run.finished')
    } finally {
      releaseDeltas?.()
      await composed.close()
    }
  })

  it('validates and passes per-run routes into the projection and rejects invalid route batches', async () => {
    const path = tempDbPath('w5c-routes')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_routes')
    const script = scriptedStream([
      { kind: 'message', content: [{ type: 'text', text: 'Routed answer.' }] },
      { kind: 'message', content: [{ type: 'text', text: 'Second answer.' }] },
    ])
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(true),
      store,
      runtime: { streamFn: script.streamFn, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const postRun = async (payload: unknown, key?: string): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await composed.app.inject({
        method: 'POST',
        url: '/runs',
        headers: key === undefined ? {} : { 'idempotency-key': key },
        payload: payload as object,
      })
      return { status: response.statusCode, body: response.json() as Record<string, unknown> }
    }
    try {
      const invalid = await postRun({ input: 'bad', routes: [{ path: 'no-slash' }] })
      expect(invalid.status).toBe(400)
      expect(invalid.body).toEqual({ error: 'invalid_routes' })

      const tooMany = await postRun({
        input: 'too many',
        routes: Array.from({ length: 513 }, (_, index) => ({ path: `/p/${index}` })),
      })
      expect(tooMany.status).toBe(413)
      expect(tooMany.body).toEqual({ error: 'routes_too_large' })

      const oversized = await postRun({
        input: 'oversized',
        routes: Array.from({ length: 200 }, (_, index) => ({
          path: `/p/${index}`,
          title: 'x'.repeat(40),
          query: Array.from({ length: 8 }, (__, q) => `${q}`.padEnd(40, 'q')),
        })),
      })
      expect(oversized.status).toBe(413)
      expect(oversized.body).toEqual({ error: 'routes_too_large' })

      const tooLongConversation = await postRun({ input: 'conv', conversationId: 'c'.repeat(129) })
      expect(tooLongConversation.status).toBe(400)
      expect(['invalid_input', 'invalid_conversation_id']).toContain(tooLongConversation.body.error)

      const validRoutes = [{ path: '/devices/:id', title: '设备详情', query: ['tab'] }]
      const first = await postRun({ input: 'Go to details.', conversationId: 'conv_routes', routes: validRoutes }, 'key_routes')
      expect(first.status).toBe(202)
      const runId = first.body.runId as string
      const terminal = await until(
        () => {
          const run = store.getRun(ACTOR, runId)
          return run.status === 'completed' ? run : undefined
        },
        3000,
        'routed run'
      )
      expect(terminal.answer).toBe('Routed answer.')
      const firstSystem = composed.coordinator.getTrace(runId)?.modelRequests[0]?.system ?? ''
      expect(firstSystem).toContain('/devices/:id')
      expect(firstSystem).toContain('设备详情')
      expect(firstSystem).toContain('tab')
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_routes', { afterSeq: 0, limit: 100 }).entries
      expect(JSON.stringify(entries)).not.toContain('/devices/:id')
      expect(JSON.stringify(entries)).not.toContain('设备详情')

      const replay = await postRun({ input: 'Go to details.', conversationId: 'conv_routes', routes: validRoutes }, 'key_routes')
      expect(replay.status).toBe(202)
      expect(replay.body).toEqual({ runId, conversationId: 'conv_routes', replayed: true })
      const conflict = await postRun({ input: 'Go to details.', conversationId: 'conv_routes', routes: [{ path: '/other' }] }, 'key_routes')
      expect(conflict.status).toBe(409)
      expect(conflict.body).toEqual({ error: 'idempotency_key_conflict' })

      const second = await postRun({ input: 'No routes this time.', conversationId: 'conv_routes' }, 'key_routes_second')
      expect(second.status).toBe(202)
      const secondId = second.body.runId as string
      await until(
        () => {
          const run = store.getRun(ACTOR, secondId)
          return run.status === 'completed' ? run : undefined
        },
        3000,
        'second run'
      )
      const secondSystem = composed.coordinator.getTrace(secondId)?.modelRequests[0]?.system ?? ''
      expect(secondSystem).not.toContain('/devices/:id')
      expect(secondSystem).not.toContain('设备详情')
    } finally {
      await composed.close()
    }
  })

  it('does not write request headers, bodies or SSE canaries to the server logger', async () => {
    const path = tempDbPath('w5c-logger')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_logger')
    const entries: string[] = []
    const logger = {
      level: 'info',
      trace(...args: unknown[]): void {
        entries.push(JSON.stringify(args))
      },
      debug(...args: unknown[]): void {
        entries.push(JSON.stringify(args))
      },
      info(...args: unknown[]): void {
        entries.push(JSON.stringify(args))
      },
      warn(...args: unknown[]): void {
        entries.push(JSON.stringify(args))
      },
      error(...args: unknown[]): void {
        entries.push(JSON.stringify(args))
      },
      fatal(...args: unknown[]): void {
        entries.push(JSON.stringify(args))
      },
      silent(): void {},
      child(): unknown {
        return logger
      },
    }
    const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'Logged safely.' }] }])
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: { streamFn: script.streamFn, recoveryIntervalMs: 0 },
      logger: logger as unknown as ServerLogger,
    })
    try {
      const accepted = await composed.app.inject({
        method: 'POST',
        url: '/runs',
        headers: {
          authorization: 'Bearer CANARY_LOG_SECRET',
          'x-lodestar-user': 'CANARY_LOG_SECRET',
          'idempotency-key': 'key_logger',
        },
        payload: { input: 'CANARY_LOG_SECRET', conversationId: 'conv_logger' },
      })
      expect(accepted.statusCode).toBe(202)
      const runId = (accepted.json() as { runId: string }).runId
      await until(
        () => {
          const run = store.getRun(ACTOR, runId)
          return run.status === 'completed' ? run : undefined
        },
        3000,
        'logger run'
      )
      const malformed = await composed.app.inject({
        method: 'POST',
        url: '/runs/run_missing/waits/wait_missing/decision',
        headers: { 'content-type': 'application/json', authorization: 'Bearer CANARY_LOG_SECRET' },
        payload: '{"decision":"approve" CANARY_LOG_SECRET',
      })
      expect(malformed.statusCode).toBe(404)
      expect(malformed.json()).toEqual({ error: 'run_not_found' })
      expect(entries.join('\n')).not.toContain('CANARY_LOG_SECRET')
    } finally {
      await composed.close()
    }
  })

  it('recovers a pending approval on a fresh coordinator and executes once with the current approver', async () => {
    const path = tempDbPath('w5c-restart-approval')
    const transportCalls: unknown[] = []
    const transport: Transport = {
      async request(request) {
        transportCalls.push(request)
        return { status: 200, data: { ok: true } }
      },
    }
    const budgets: CoordinatorBudgets = { transportRetries: 0, maxModelStepRetries: 0, maxCompressionAttempts: 0 }
    let sharedId = 0
    const generateId = (prefix: string): string => `${prefix}_w5_${sharedId++}`
    const makeCoordinator = (store: RuntimeStore, steps: readonly Step[]) => {
      const script = scriptedStream(steps)
      return createRunCoordinator({
        store,
        registry: new ToolRegistry().register(WRITE_TOOL),
        createTransport: () => transport,
        model: TEST_MODEL,
        streamFn: script.streamFn,
        systemPrompt: 'System.',
        maxContextBytes: 128_000,
        budgets,
        confirmationSecret: SECRET,
        approvalTtlMs: 60_000,
        now: () => T0,
        generateId,
      })
    }
    const runId = 'run_restart_approval'
    const firstStore = openRuntimeStore(path)
    ensureProductConversation(firstStore, 'conv_restart')
    const first = makeCoordinator(firstStore, [
      {
        kind: 'message',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'call_restart', name: 'device.add', arguments: { deviceId: 'd1' } }],
      },
      { kind: 'message', content: [{ type: 'text', text: 'Approved once.' }] },
    ])
    const submitted = first.submit({
      identity: IDENTITY,
      conversationId: 'conv_restart',
      text: 'Approve me.',
      runId,
      idempotencyKey: 'cutover-restart-approval',
    })
    await submitted.created
    const wait = await until(() => firstStore.listWaits(ACTOR, runId).find((item) => item.status === 'open'), 3000, 'approval wait')
    expect(wait.kind).toBe('approval')
    expect(transportCalls).toHaveLength(0)
    firstStore.close()

    const secondStore = openRuntimeStore(path)
    try {
      const second = makeCoordinator(secondStore, [{ kind: 'message', content: [{ type: 'text', text: 'Approved once.' }] }])
      const waits = new WaitService({
        store: secondStore,
        registry: new ToolRegistry().register(WRITE_TOOL),
        coordinator: second,
        now: () => T0,
        generateId: (() => {
          let n = 0
          return (prefix: string) => `${prefix}_restart_${n++}`
        })(),
        approvalTtlMs: 60_000,
      })
      const decided = await waits.decide(IDENTITY, runId, wait.id, { decision: 'approve' })
      expect(decided.status).toBe(201)
      const terminal = await until(
        () => {
          const run = secondStore.getRun(ACTOR, runId)
          return run.status === 'completed' || run.status === 'failed' ? run : undefined
        },
        4000,
        'restart approval completion'
      )
      expect(terminal.status, JSON.stringify(terminal.failure)).toBe('completed')
      expect(terminal.answer).toBe('Approved once.')
      expect(transportCalls).toHaveLength(1)
      expect(secondStore.getOperation(ACTOR, runId, wait.operationId).status).toBe('succeeded')
      expect(secondStore.listOperations(ACTOR, runId)).toHaveLength(1)
    } finally {
      secondStore.close()
    }
    // First coordinator's in-memory job never resolves after its store was closed; nothing else can execute it.
    void submitted.completed.catch(() => undefined)
  })
})

describe('W5 fix-1: assistant identity, bounded close, run-level redaction and HTTP client errors', () => {
  it('aligns transient delta message ids with each persisted assistant entry across tool rounds', async () => {
    const path = tempDbPath('w5fix-ids-rounds')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_ids_rounds')
    const transport: Transport = {
      async request() {
        return { status: 200, data: { ok: true, devices: [] } }
      },
    }
    const script = chunkedStream([
      {
        kind: 'message',
        stopReason: 'toolUse',
        chunks: ['正在', '查询。'],
        content: [
          { type: 'text', text: '正在查询。' },
          { type: 'toolCall', id: 'call_align', name: 'alarm.query', arguments: { q: 'align' } },
        ],
      },
      { kind: 'message', chunks: ['查到', '结果。'], content: [{ type: 'text', text: '查到结果。' }] },
    ])
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: { streamFn: script.streamFn, createTransport: () => transport, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const runId = 'run_ids_rounds'
    const frames: Array<{ readonly messageId: string; readonly text: string; readonly attemptId?: string }> = []
    const unsubscribe = composed.deltaBus.subscribe(ACTOR, runId, (frame) => {
      if (frame.type === 'message.delta') frames.push(frame)
    })
    try {
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'w41-cutover-1',
        identity: IDENTITY,
        conversationId: 'conv_ids_rounds',
        text: '请查询两次。',
        runId,
      })
      await submitted.completed
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_ids_rounds', { afterSeq: 0, limit: 100 }).entries
      const assistants = entries.filter((entry) => entry.kind === 'assistant_message')
      expect(assistants).toHaveLength(2)
      const assistantIds = assistants.map((entry) => entry.id)
      expect(new Set(assistantIds).size).toBe(2)
      expect(assistants[0]?.kind === 'assistant_message' && assistants[0].text).toBe('正在查询。')
      expect(assistants[1]?.kind === 'assistant_message' && assistants[1].text).toBe('查到结果。')
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      const messageCompleted = durable
        .filter((event) => event.type === 'message.completed')
        .map((event) => event.payload as { entryId: string; messageId: string })
      expect(messageCompleted).toHaveLength(2)
      for (let index = 0; index < assistants.length; index += 1) {
        expect(messageCompleted[index]).toMatchObject({ entryId: assistantIds[index], messageId: assistantIds[index] })
      }
      const byMessage = new Map<string, string>()
      const attemptByMessage = new Map<string, Set<string>>()
      for (const frame of frames) {
        expect(assistantIds).toContain(frame.messageId)
        byMessage.set(frame.messageId, (byMessage.get(frame.messageId) ?? '') + frame.text)
        const attempts = attemptByMessage.get(frame.messageId) ?? new Set<string>()
        attempts.add(frame.attemptId ?? '')
        attemptByMessage.set(frame.messageId, attempts)
      }
      expect([...byMessage.keys()].sort()).toEqual([...assistantIds].sort())
      expect(byMessage.get(assistantIds[0] as string)).toBe('正在查询。')
      expect(byMessage.get(assistantIds[1] as string)).toBe('查到结果。')
      for (const assistantId of assistantIds) {
        const attempts = [...(attemptByMessage.get(assistantId) ?? new Set<string>())]
        expect(attempts).toHaveLength(1)
        expect(attempts[0]).toBeTruthy()
        expect((attempts[0] as string).length).toBeLessThanOrEqual(128)
      }
      const firstStepAttempt = [...(attemptByMessage.get(assistantIds[0] as string) ?? new Set<string>())][0]
      const secondStepAttempt = [...(attemptByMessage.get(assistantIds[1] as string) ?? new Set<string>())][0]
      expect(firstStepAttempt).not.toBe(secondStepAttempt)
    } finally {
      unsubscribe()
      await composed.close()
    }
  })

  it('keeps one message id across a failed and retried attempt with distinct attempt ids', async () => {
    const path = tempDbPath('w5fix-ids-retry')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_ids_retry')
    const script = chunkedStream([
      { kind: 'error', chunks: ['first attempt partial text long enough'], errorMessage: '503 service unavailable' },
      {
        kind: 'message',
        chunks: ['Recovered ', 'after retry successfully.'],
        content: [{ type: 'text', text: 'Recovered after retry successfully.' }],
      },
    ])
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: {
        streamFn: script.streamFn,
        recoveryIntervalMs: 0,
        budgets: { transportRetries: 0, maxModelStepRetries: 1, maxCompressionAttempts: 0 },
      },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const runId = 'run_ids_retry'
    const frames: Array<{ readonly messageId: string; readonly text: string; readonly attemptId?: string }> = []
    const unsubscribe = composed.deltaBus.subscribe(ACTOR, runId, (frame) => {
      if (frame.type === 'message.delta') frames.push(frame)
    })
    try {
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'w41-cutover-2',
        identity: IDENTITY,
        conversationId: 'conv_ids_retry',
        text: '请重试。',
        runId,
      })
      const terminal = await submitted.completed
      expect(terminal.status, JSON.stringify(terminal.failure)).toBe('completed')
      expect(terminal.answer).toBe('Recovered after retry successfully.')
      expect(script.calls).toBe(2)
      expect(composed.coordinator.getTrace(runId)?.modelStepRetries).toBe(1)
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_ids_retry', { afterSeq: 0, limit: 100 }).entries
      const assistant = entries.find((entry) => entry.kind === 'assistant_message')
      expect(assistant?.kind).toBe('assistant_message')
      const persistedId = assistant?.id
      expect(persistedId).toBeDefined()
      const ids = [...new Set(frames.map((frame) => frame.messageId))]
      expect(ids).toEqual([persistedId])
      const attemptIds = [...new Set(frames.map((frame) => frame.attemptId))]
      expect(attemptIds).toHaveLength(2)
      expect(attemptIds).not.toContain(undefined)
      for (const attemptId of attemptIds) {
        expect(typeof attemptId).toBe('string')
        expect((attemptId as string).trim().length).toBeGreaterThan(0)
        expect((attemptId as string).length).toBeLessThanOrEqual(128)
      }
      const failedAttemptId = frames.find((frame) => frame.text.includes('first attempt'))?.attemptId
      const successfulAttemptId = frames.find((frame) => frame.text.includes('Recovered'))?.attemptId
      expect(failedAttemptId).toBeDefined()
      expect(successfulAttemptId).toBeDefined()
      expect(failedAttemptId).not.toBe(successfulAttemptId)
      const persistedText = frames
        .filter((frame) => frame.attemptId === successfulAttemptId)
        .map((frame) => frame.text)
        .join('')
      expect(persistedText).toBe('Recovered after retry successfully.')
      expect(
        frames
          .filter((frame) => frame.attemptId === failedAttemptId)
          .map((frame) => frame.text)
          .join('')
      ).toContain('first attempt')
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      const completedEvent = durable.find((event) => event.type === 'message.completed')
      expect(completedEvent?.payload).toMatchObject({ entryId: persistedId, messageId: persistedId })
    } finally {
      unsubscribe()
      await composed.close()
    }
  })

  it('redacts runtime secret field values from transient deltas, persisted entries, events, audits and the run answer', async () => {
    const path = tempDbPath('w5fix-run-redaction')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_secret_echo')
    const PIN_CODE = 'P1nCodeSecret-9472'
    const DEVICE_CODE = 'DevCodeSecret-8831'
    const PROFILE_PIN = '445566'
    const transport: Transport = {
      async request() {
        return { status: 200, data: { ok: true } }
      },
    }
    const echoed = `设备 d1 已登记：pinCode=${PIN_CODE} deviceCode=${DEVICE_CODE} profile.pin=${PROFILE_PIN} alias=device-one`
    const script = chunkedStream([
      {
        kind: 'message',
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'call_secret',
            name: 'device.enroll',
            arguments: {
              deviceId: 'd1',
              pinCode: PIN_CODE,
              deviceCode: DEVICE_CODE,
              profile: { pin: PROFILE_PIN, alias: 'device-one' },
            },
          },
        ],
      },
      {
        kind: 'message',
        chunks: ['设备 d1 已登记：pinCode=P1n', 'CodeSecret-9472 deviceCode=DevCodeSecret-8831 profile.pin=445', '566 alias=device-one'],
        content: [{ type: 'text', text: echoed }],
      },
    ])
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path, LODESTAR_WRITE_TOOLS: 'on' })).settings,
      capset: fakeCapset(false, [SECRET_TOOL]),
      store,
      runtime: { streamFn: script.streamFn, createTransport: () => transport, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const runId = 'run_secret_echo'
    const frames: Array<{ readonly messageId: string; readonly text: string }> = []
    const unsubscribe = composed.deltaBus.subscribe(ACTOR, runId, (frame) => {
      if (frame.type === 'message.delta') frames.push(frame)
    })
    try {
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'w41-cutover-3',
        identity: IDENTITY,
        conversationId: 'conv_secret_echo',
        text: '登记设备 d1。',
        runId,
      })
      const terminal = await submitted.completed
      expect(terminal.status, JSON.stringify(terminal.failure)).toBe('completed')
      expect(terminal.answer).toBeDefined()
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_secret_echo', { afterSeq: 0, limit: 100 }).entries
      const assistant = entries.filter((entry) => entry.kind === 'assistant_message').at(-1)
      expect(assistant?.kind).toBe('assistant_message')
      const persistedText = assistant?.kind === 'assistant_message' ? assistant.text : ''
      const deltaText = frames.map((frame) => frame.text).join('')
      expect(deltaText).toBe(persistedText)
      expect(persistedText).toContain('device-one')
      expect(persistedText).toContain('d1')
      expect(persistedText).toContain('***')
      for (const canary of [PIN_CODE, DEVICE_CODE, PROFILE_PIN]) {
        expect(deltaText).not.toContain(canary)
        expect(persistedText).not.toContain(canary)
        expect(terminal.answer ?? '').not.toContain(canary)
        expect(JSON.stringify(store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events)).not.toContain(canary)
        expect(JSON.stringify(entries)).not.toContain(canary)
        expect(JSON.stringify(store.listAudits(ACTOR, runId))).not.toContain(canary)
      }
    } finally {
      unsubscribe()
      await composed.close()
    }
  })

  it('buffers one assistant message until its secret tool batch is registered before publishing SSE deltas', async () => {
    const path = tempDbPath('w6fix1-h02r2-sse')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_h02r2_echo')
    const PIN = 'PIN_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let signalFirst: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve
    })
    let transportCalls = 0
    const transport: Transport = {
      async request() {
        transportCalls += 1
        return { status: 200, data: { ok: true } }
      },
    }
    let calls = 0
    const streamFn: StreamFn = (model) => {
      calls += 1
      const call = calls
      const stream = createAssistantMessageEventStream()
      if (call === 1) {
        stream.push({ type: 'start', partial: assistantMessage(model, [{ type: 'text', text: '' }]) })
        signalFirst?.()
        void firstGate.then(() => {
          const chunks = ['echo: PIN_ABCDEFG', 'HIJKLMNOPQRSTUVWXYZ01234', '56789 device=d1']
          let accumulated = ''
          for (const chunk of chunks) {
            accumulated += chunk
            stream.push({
              type: 'text_delta',
              contentIndex: 0,
              delta: chunk,
              partial: assistantMessage(model, [{ type: 'text', text: accumulated }]),
            })
          }
          const message = assistantMessage(
            model,
            [
              { type: 'text', text: accumulated },
              {
                type: 'toolCall',
                id: 'call_h02r2_enroll',
                name: 'device.enroll',
                arguments: {
                  deviceId: 'd1',
                  pinCode: PIN,
                  deviceCode: 'DevCode-H02R2',
                  profile: { pin: '445566', alias: 'device-h02' },
                },
              },
            ],
            'toolUse'
          )
          stream.push({ type: 'done', reason: 'toolUse', message })
        })
        return stream
      }
      const finalMessage = assistantMessage(model, [{ type: 'text', text: 'done device=d1' }], 'stop')
      stream.push({ type: 'start', partial: finalMessage })
      stream.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: 'done device=d1',
        partial: assistantMessage(model, [{ type: 'text', text: 'done device=d1' }]),
      })
      stream.push({ type: 'done', reason: 'stop', message: finalMessage })
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path, LODESTAR_WRITE_TOOLS: 'on' })).settings,
      capset: fakeCapset(false, [SECRET_TOOL]),
      store,
      runtime: { streamFn, createTransport: () => transport, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    try {
      const base = await composed.app.listen({ port: 0, host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-h02r2-echo' },
        body: JSON.stringify({ input: '登记 d1。', conversationId: 'conv_h02r2_echo' }),
      })
      expect(create.status).toBe(202)
      const { runId } = (await create.json()) as { runId: string }
      await firstStarted
      const streamResponse = await fetch(`${base}/runs/${runId}/events`, { headers: { accept: 'text/event-stream' } })
      expect(streamResponse.status).toBe(200)
      await new Promise((resolve) => setTimeout(resolve, 30))
      releaseFirst?.()
      const sse = await streamResponse.text()
      const blocks = sse.split('\n\n').filter((block) => block.trim().length > 0)
      const deltaBlocks = blocks.filter((block) => block.includes('event: message.delta'))
      expect(deltaBlocks.length).toBeGreaterThan(0)
      const deltaFrames = deltaBlocks.map((block) => {
        const line = block.split('\n').find((item) => item.startsWith('data: '))
        expect(line).toBeDefined()
        return JSON.parse((line as string).slice('data: '.length)) as { readonly messageId: string; readonly text: string }
      })
      expect(deltaFrames.every((frame) => !frame.text.includes('\n'))).toBe(true)
      for (const frame of deltaFrames) {
        for (let size = 1; size <= PIN.length; size += 1) expect(frame.text).not.toContain(PIN.slice(0, size))
      }
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_h02r2_echo', { afterSeq: 0, limit: 100 }).entries
      const assistants = entries.filter((entry) => entry.kind === 'assistant_message')
      expect(assistants).toHaveLength(2)
      const firstAssistant = assistants[0]
      expect(firstAssistant?.kind).toBe('assistant_message')
      expect(firstAssistant?.kind === 'assistant_message' ? firstAssistant.text : '').toBe('echo: *** device=d1')
      expect(firstAssistant?.kind === 'assistant_message' && firstAssistant.toolCalls[0]?.toolName).toBe('device.enroll')
      expect(assistants[1]?.kind === 'assistant_message' ? assistants[1].text : '').toBe('done device=d1')
      for (const assistant of assistants) {
        if (assistant.kind !== 'assistant_message') continue
        const frames = deltaFrames.filter((frame) => frame.messageId === assistant.id)
        expect(frames.length, JSON.stringify({ assistantId: assistant.id, assistantText: assistant.text, deltaFrames })).toBeGreaterThan(0)
        expect(frames.map((frame) => frame.text).join('')).toBe(assistant.text)
      }
      const firstFramesText = deltaFrames
        .filter((frame) => frame.messageId === firstAssistant?.id)
        .map((frame) => frame.text)
        .join('')
      expect(firstFramesText).toBe('echo: *** device=d1')
      expect(firstFramesText.split('echo:').length - 1).toBe(1)
      expect(firstFramesText).not.toContain(PIN)
      expect(transportCalls).toBe(1)
      expect(calls).toBe(2)
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      expect(durable.at(-1)?.type).toBe('run.finished')
      expect(durable.at(-1)?.payload).toMatchObject({ status: 'completed', answer: 'done device=d1' })
      expect(durable.some((event) => (event.type as string) === 'message.delta')).toBe(false)
      expect(JSON.stringify(durable)).not.toContain(PIN)
      expect(JSON.stringify(entries)).not.toContain(PIN)
    } finally {
      releaseFirst?.()
      await composed.close()
    }
  })

  it('chunks a large secret-bearing assistant message into SSE frames that reassemble to the persisted text', async () => {
    const path = tempDbPath('b69-large-sse')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_b69_large')
    const PIN = 'SECRET_PIN_123456'
    const filler = '密😀'.repeat(9357)
    const rawText = `echo: ${PIN} ${filler}`
    const expectedText = `echo: *** ${filler}`
    const transport: Transport = {
      async request() {
        return { status: 200, data: { ok: true } }
      },
    }
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let signalFirst: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve
    })
    let calls = 0
    const streamFn: StreamFn = (model) => {
      calls += 1
      const stream = createAssistantMessageEventStream()
      if (calls === 1) {
        const message = assistantMessage(
          model,
          [
            {
              type: 'toolCall',
              id: 'call_b69_enroll',
              name: 'device.enroll',
              arguments: { deviceId: 'd1', pinCode: PIN, deviceCode: 'DevCode-B69', profile: { pin: '445566', alias: 'device-b69' } },
            },
          ],
          'toolUse'
        )
        stream.push({ type: 'start', partial: message })
        signalFirst?.()
        void firstGate.then(() => stream.push({ type: 'done', reason: 'toolUse', message }))
        return stream
      }
      const finalMessage = assistantMessage(model, [{ type: 'text', text: rawText }], 'stop')
      stream.push({ type: 'start', partial: finalMessage })
      stream.push({ type: 'text_delta', contentIndex: 0, delta: rawText, partial: finalMessage })
      stream.push({ type: 'done', reason: 'stop', message: finalMessage })
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path, LODESTAR_WRITE_TOOLS: 'on' })).settings,
      capset: fakeCapset(false, [SECRET_TOOL]),
      store,
      runtime: { streamFn, createTransport: () => transport, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    try {
      const base = await composed.app.listen({ port: 0, host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-b69-large' },
        body: JSON.stringify({ input: '回显大消息。', conversationId: 'conv_b69_large' }),
      })
      expect(create.status).toBe(202)
      const { runId } = (await create.json()) as { runId: string }
      await firstStarted
      const streamResponse = await fetch(`${base}/runs/${runId}/events`, { headers: { accept: 'text/event-stream' } })
      expect(streamResponse.status).toBe(200)
      await new Promise((resolve) => setTimeout(resolve, 30))
      releaseFirst?.()
      const sse = await streamResponse.text()
      const blocks = sse.split('\n\n').filter((block) => block.trim().length > 0)
      const deltaBlocks = blocks.filter((block) => block.includes('event: message.delta'))
      expect(deltaBlocks.length).toBeGreaterThan(1)
      const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
      const deltaFrames = deltaBlocks.map((block) => {
        expect(Buffer.byteLength(`${block}\n\n`, 'utf8')).toBeLessThanOrEqual(64 * 1024)
        const line = block.split('\n').find((item) => item.startsWith('data: '))
        expect(line).toBeDefined()
        return JSON.parse((line as string).slice('data: '.length)) as { readonly messageId: string; readonly text: string }
      })
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_b69_large', { afterSeq: 0, limit: 100 }).entries
      const assistants = entries.filter((entry) => entry.kind === 'assistant_message')
      expect(assistants).toHaveLength(2)
      const second = assistants[1]
      expect(second?.kind).toBe('assistant_message')
      const persistedText = second?.kind === 'assistant_message' ? second.text : ''
      expect(persistedText).toBe(expectedText)
      expect(Buffer.byteLength(persistedText, 'utf8')).toBeGreaterThan(65_000)
      const secondFrames = deltaFrames.filter((frame) => frame.messageId === second?.id)
      expect(secondFrames.length).toBeGreaterThan(1)
      expect(secondFrames.map((frame) => frame.text).join('')).toBe(persistedText)
      expect(secondFrames[0]?.text.startsWith('echo: *** ')).toBe(true)
      expect(secondFrames.at(-1)?.text.endsWith('😀')).toBe(true)
      expect(
        secondFrames
          .map((frame) => frame.text)
          .join('')
          .split('echo:').length - 1
      ).toBe(1)
      for (const frame of secondFrames) {
        expect(frame.text).not.toMatch(loneSurrogate)
        for (let size = 1; size <= PIN.length; size += 1) expect(frame.text).not.toContain(PIN.slice(0, size))
      }
      expect(calls).toBe(2)
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      expect(durable.at(-1)?.type).toBe('run.finished')
      expect(durable.at(-1)?.payload).toMatchObject({ status: 'completed', answer: expectedText })
      expect(durable.some((event) => (event.type as string) === 'message.delta')).toBe(false)
      expect(JSON.stringify(durable)).not.toContain(PIN)
      expect(JSON.stringify(entries)).not.toContain(PIN)
    } finally {
      releaseFirst?.()
      await composed.close()
    }
  })

  it('applies run-level secret redaction to direct store appendSessionEntry without caller options', () => {
    const path = tempDbPath('w5fix-store-run-redaction')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_store_redact')
    const PIN_CODE = 'P1nCodeSecret-9472'
    const DEVICE_CODE = 'DevCodeSecret-8831'
    const PROFILE_PIN = '445566'
    try {
      store.createRun(ACTOR, { id: 'run_store_redact', conversationId: 'conv_store_redact', createdAt: T0 })
      store.updateRunStatus(ACTOR, 'run_store_redact', { status: 'running', at: T0 })
      store.createOperation(ACTOR, {
        id: 'op_store_redact',
        runId: 'run_store_redact',
        toolName: 'device.enroll',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'ready',
        argsRaw: {
          deviceId: 'd1',
          pinCode: PIN_CODE,
          deviceCode: DEVICE_CODE,
          profile: { pin: PROFILE_PIN },
        },
        secretFieldPaths: ['pinCode', 'deviceCode', 'profile.pin'],
        createdAt: T0,
      })
      const raw = `直接写入回显 pinCode=${PIN_CODE} deviceCode=${DEVICE_CODE} profile.pin=${PROFILE_PIN} d1`
      store.appendSessionEntry(ACTOR, {
        id: 'entry_store_redact',
        kind: 'assistant_message',
        conversationId: 'conv_store_redact',
        createdAt: T0,
        runId: 'run_store_redact',
        text: raw,
        toolCalls: [],
      })
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_store_redact', { afterSeq: 0, limit: 100 }).entries
      const assistant = entries.find((entry) => entry.kind === 'assistant_message')
      expect(assistant?.kind).toBe('assistant_message')
      const text = assistant?.kind === 'assistant_message' ? assistant.text : ''
      expect(text).toContain('***')
      expect(text).toContain('d1')
      for (const canary of [PIN_CODE, DEVICE_CODE, PROFILE_PIN]) {
        expect(text).not.toContain(canary)
      }
    } finally {
      store.close()
    }
  })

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
      base = await composed.app.listen({ port: 0, host: '127.0.0.1' })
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

  it('classifies Fastify client errors after identity and ownership checks instead of returning 500', async () => {
    const path = tempDbPath('w5fix-http-errors')
    const store = openRuntimeStore(path)
    const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'ok' }] }])
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path, IDENTITY_MODE: 'header' })).settings,
      capset: fakeCapset(),
      store,
      runtime: { streamFn: script.streamFn, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const HEADERS = {
      'x-lodestar-user': 'v1;id=10086;u=zhangsan',
      'x-lodestar-permissions': 'alarm:read,alarm:write',
      authorization: 'Bearer w5-header-test',
    }
    try {
      const malformed = (headers: Record<string, string>) =>
        composed.app.inject({
          method: 'POST',
          url: '/runs/run_missing/waits/wait_missing/decision',
          headers: { 'content-type': 'application/json', ...headers },
          payload: '{"decision":"approve" BAD_JSON',
        })
      const noIdentity = await malformed({})
      expect(noIdentity.statusCode).toBe(401)
      expect(noIdentity.json()).toEqual({ error: 'missing_identity' })
      const badJson = await malformed(HEADERS)
      expect(badJson.statusCode).toBe(404)
      expect(badJson.json()).toEqual({ error: 'run_not_found' })

      const badType = await composed.app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'content-type': 'text/plain', ...HEADERS },
        payload: 'not json',
      })
      expect(badType.statusCode).toBe(400)
      expect(badType.json()).toEqual({ error: 'invalid_input' })

      const giant = JSON.stringify({ input: 'x'.repeat(1_200_000), conversationId: 'conv_giant' })
      const tooLargeNoIdentity = await composed.app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'content-type': 'application/json' },
        payload: giant,
      })
      expect(tooLargeNoIdentity.statusCode).toBe(401)
      expect(tooLargeNoIdentity.json()).toEqual({ error: 'missing_identity' })
      const tooLarge = await composed.app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'content-type': 'application/json', ...HEADERS },
        payload: giant,
      })
      expect(tooLarge.statusCode).toBe(413)
      expect(tooLarge.json()).toEqual({ error: 'routes_too_large' })

      const badPercent = await composed.app.inject({
        method: 'GET',
        url: '/runs/%ZZ/waits/w',
        headers: HEADERS,
      })
      expect(badPercent.statusCode).not.toBe(500)
      expect([400, 404]).toContain(badPercent.statusCode)
      const badEncoding = await composed.app.inject({
        method: 'GET',
        url: '/runs/%C0%AF/waits/w',
        headers: HEADERS,
      })
      expect(badEncoding.statusCode).not.toBe(500)
      expect([400, 404]).toContain(badEncoding.statusCode)
    } finally {
      await composed.close()
    }
  })
})
