// 由 runtime-cutover.test.ts 按 cutover 场景拆分（Phase 2D：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry } from '@eosway/lodestar-runtime'
import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../../../src/assembly/index.js'
import type { EnvSource } from '../../../src/env/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { RuntimeStoreError } from '../../../src/store/runtime/errors.js'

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

describe('W5c cutover: transient deltas, runtime routes and restart approval', () => {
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
})
