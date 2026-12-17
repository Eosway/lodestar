import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type Transport } from '@eosway/lodestar-runtime'

import { bootstrap, compose, readSettings, type LoadedCapset, type ServerLogger } from '../src/assembly/index.js'
import type { EnvSource } from '../src/env/index.js'
import { createRunCoordinator, type CoordinatorBudgets } from '../src/run/coordinator/index.js'
import { WaitService } from '../src/run/waits/index.js'
import { openRuntimeStore, SqliteRunStore, type RuntimeStore } from '../src/store/index.js'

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
    kind: 'ui.navigate',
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

function fakeCapset(includeNavigate = false): LoadedCapset {
  const registry = new ToolRegistry().register(READ_TOOL)
  if (includeNavigate) registry.register(NAV_TOOL)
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
  const legacy = new SqliteRunStore(path, { lock: false })
  legacy.close()
  const db = new DatabaseSync(path)
  try {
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
      const expectations: Array<[string, string, number, string]> = [
        ['GET', '/capabilities', 404, 'not_found'],
        ['GET', '/conversations/conv_legacy/items', 404, 'not_found'],
        ['PATCH', '/conversations/conv_legacy', 404, 'not_found'],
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
      expect(booted.composed.app.hasRoute({ method: 'GET', url: '/capabilities' })).toBe(false)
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

describe('W5c cutover: transient deltas, runtime routes and restart approval', () => {
  it('streams redacted transient text deltas over SSE without touching the durable outbox', async () => {
    const path = tempDbPath('w5c-delta')
    const store = openRuntimeStore(path)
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
        headers: { 'content-type': 'application/json' },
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

      const second = await postRun({ input: 'No routes this time.', conversationId: 'conv_routes' })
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
    const first = makeCoordinator(firstStore, [
      {
        kind: 'message',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'call_restart', name: 'device.add', arguments: { deviceId: 'd1' } }],
      },
      { kind: 'message', content: [{ type: 'text', text: 'Approved once.' }] },
    ])
    const submitted = first.submit({ identity: IDENTITY, conversationId: 'conv_restart', text: 'Approve me.', runId })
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
