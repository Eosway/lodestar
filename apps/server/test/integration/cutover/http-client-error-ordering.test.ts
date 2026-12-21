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
import { openRuntimeStore } from '../../../src/store/index.js'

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

describe('W5 fix-1: assistant identity, bounded close, run-level redaction and HTTP client errors', () => {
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
