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

describe('W5 fix-1: assistant identity, bounded close, run-level redaction and HTTP client errors', () => {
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
})
