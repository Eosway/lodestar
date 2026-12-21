// 由 runtime-cutover.test.ts 按 cutover 场景拆分（Phase 2D：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry } from '@eosway/lodestar-runtime'
import { bootstrap, compose, readSettings, type LoadedCapset, type ServerLogger } from '../../../src/assembly/index.js'
import type { EnvSource } from '../../../src/env/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { RuntimeStoreError } from '../../../src/store/runtime/errors.js'
import { createLegacySchema } from '../../support/integration/legacy-db.js'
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

const T0 = '2026-12-18T00:00:00.000Z'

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
        listen: async (app) => app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' }),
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
        const address = await app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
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
