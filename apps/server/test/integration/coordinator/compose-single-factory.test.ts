// 由 runtime-coordinator.test.ts 按 coordinator 场景拆分（Phase 2C：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type RegisteredTool, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../../../src/assembly/index.js'
import type { EnvSource } from '../../../src/env/index.js'
import type { RequestIdentity } from '../../../src/identity.js'
import { openRuntimeStore } from '../../../src/store/index.js'
import { createLegacySchema } from '../../support/integration/legacy-db.js'

const ACTOR = 'actor_w2b'

const T0 = '2026-12-18T00:00:00.000Z'

const MAX_CONTEXT_BYTES = 128_000

const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'W2B Actor', permissions: ['alarm:read'], allowR4: false },
  authorization: 'Bearer w2b-test',
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const TEST_MODEL: Model<Api> = {
  id: 'gpt-w2a-scripted',
  name: 'W2B Scripted Model',
  api: 'w2a-test-api',
  provider: 'w2a-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: MAX_CONTEXT_BYTES,
  maxTokens: 4096,
}

const READ_TOOL: RegisteredTool = {
  manifest: {
    name: 'alarm.query',
    kind: 'business.query',
    title: '查询报警',
    description: '按条件查询报警列表。',
    permissions: ['alarm:read'],
    riskLevel: 'R0',
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string' } },
      additionalProperties: true,
    },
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

const writeTool = {
  manifest: {
    name: 'device.add',
    kind: 'device.command',
    title: '新增设备',
    description: '登记一台设备。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: { type: 'object' },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'device.add',
    request: { type: 'http', method: 'POST', path: '/api/device/add' },
  } as unknown as Binding,
}

function registryWithRead(): ToolRegistry {
  return new ToolRegistry().register(READ_TOOL)
}

function fakeCapset(): LoadedCapset {
  return {
    kind: 'index',
    manifest: { name: 'demo', version: '1.0.0' },
    registry: registryWithRead().register(writeTool),
    diagnostics: [],
    members: [{ dir: 'alarm', manifest: { name: 'alarm', version: '1.0.0' }, toolCount: 2 }],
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
  BACKEND_BASE_URL: 'http://backend.test',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://model.test',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: TEST_MODEL.id,
  LODESTAR_SCOPE_POLICY: 'off',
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

function tickingClock(startMs = Date.parse(T0)): () => string {
  let tick = 0
  return () => new Date(startMs + tick++ * 1000).toISOString()
}

function sequentialIds(): (prefix: string) => string {
  let counter = 0
  return (prefix) => `${prefix}_${counter++}`
}

interface TransportHarness {
  readonly transport: Transport
  readonly calls: unknown[]
}

function fakeTransport(data: unknown): TransportHarness {
  const calls: unknown[] = []
  const transport: Transport = {
    async request(request) {
      calls.push(request)
      return { status: 200, data }
    },
  }
  return { transport, calls }
}

type ScriptedStep =
  | {
      readonly kind: 'message'
      readonly content: readonly unknown[]
      readonly stopReason?: AssistantMessage['stopReason']
      readonly errorMessage?: string
      readonly gate?: Promise<void>
    }
  | { readonly kind: 'error'; readonly errorMessage: string; readonly gate?: Promise<void> }

interface StreamHarness {
  readonly streamFn: StreamFn
  readonly contexts: Array<Record<string, unknown>>
  readonly streamOptions: unknown[]
}

function assistantMessage(
  model: Model<Api>,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'],
  errorMessage?: string
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason,
    ...(errorMessage === undefined ? {} : { errorMessage }),
    timestamp: 1_700_000_000_000,
  }
}

function scriptedStream(
  steps: readonly ScriptedStep[],
  onCall?: (index: number, context: Record<string, unknown>, options: unknown) => void,
  resolveStep?: (index: number, context: Record<string, unknown>) => ScriptedStep | undefined
): StreamHarness {
  const contexts: Array<Record<string, unknown>> = []
  const streamOptions: unknown[] = []
  let index = 0
  const streamFn: StreamFn = (model, context, options) => {
    const callIndex = index
    index += 1
    const contextCopy = JSON.parse(JSON.stringify(context)) as Record<string, unknown>
    contexts.push(contextCopy)
    streamOptions.push(options)
    onCall?.(callIndex, contextCopy, options)
    const step = resolveStep === undefined ? steps[callIndex] : resolveStep(callIndex, contextCopy)
    const stream = createAssistantMessageEventStream()
    const emit = (): void => {
      if (step === undefined) {
        const errorMessage = 'scripted stream ran out of steps'
        const message = assistantMessage(model, [], 'error', errorMessage)
        stream.push({ type: 'start', partial: message })
        stream.push({ type: 'error', reason: 'error', error: message })
        return
      }
      if (step.kind === 'error') {
        const message = assistantMessage(model, [], 'error', step.errorMessage)
        stream.push({ type: 'start', partial: message })
        stream.push({ type: 'error', reason: 'error', error: message })
        return
      }
      const stopReason = step.stopReason ?? 'stop'
      const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason, step.errorMessage)
      stream.push({ type: 'start', partial: message })
      if (stopReason === 'error' || stopReason === 'aborted') {
        stream.push({ type: 'error', reason: stopReason, error: message })
        return
      }
      stream.push({
        type: 'done',
        reason: stopReason === 'length' ? 'length' : stopReason === 'toolUse' ? 'toolUse' : 'stop',
        message,
      })
    }
    if (step !== undefined && step.gate !== undefined) {
      void step.gate.then(emit)
    } else {
      emit()
    }
    return stream
  }
  return { streamFn, contexts, streamOptions }
}

describe('W5c single assembly: coordinator only, legacy tables untouched', () => {
  it('exposes only the coordinator path from the single compose factory', async () => {
    const path = tempDbPath('w5c-assembly')
    const store = openRuntimeStore(path)
    try {
      const settings = readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })).settings
      const composed = await compose({
        settings,
        capset: fakeCapset(),
        store,
        logger: new TestLogger() as unknown as ServerLogger,
        runtime: { recoveryIntervalMs: 0 },
      })
      expect(composed.activePaths).toEqual(['coordinator'])
      expect(composed.coordinator).toBeDefined()
      expect(composed.waits).toBeDefined()
      expect(composed.deltaBus).toBeDefined()
      expect(composed.app).toBeDefined()
      expect('runtimePath' in composed).toBe(false)
      expect('legacyPathActive' in composed).toBe(false)
      expect('hub' in composed).toBe(false)
      expect('runnerOptions' in composed).toBe(false)
      expect('audit' in composed).toBe(false)
      expect('reconcileLoop' in composed).toBe(false)
      expect('approvalSweeper' in composed).toBe(false)
      await composed.close()
    } finally {
      // close 已释放；此处幂等兜底。
      try {
        store.close()
      } catch {
        // 已关闭。
      }
    }
  })

  it('runs a tool through the single factory and writes audits only to runtime aggregates', async () => {
    const path = tempDbPath('w5c-assembly-run')
    const store = openRuntimeStore(path)
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_a', name: 'alarm.query', arguments: { q: 'assembly' } }],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'Assembly answer.' }], stopReason: 'stop' },
    ])
    const transport = fakeTransport({ code: 0, data: { items: [{ id: 'asm-1' }] } })
    try {
      const settings = readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })).settings
      const composed = await compose({
        settings,
        capset: fakeCapset(),
        store,
        runtime: {
          streamFn: script.streamFn,
          createTransport: () => transport.transport,
          now: tickingClock(),
          generateId: sequentialIds(),
          recoveryIntervalMs: 0,
        },
        logger: new TestLogger() as unknown as ServerLogger,
      })
      expect(composed.registry.has('alarm.query')).toBe(true)
      expect(composed.registry.has('device.add')).toBe(false)
      expect(composed.withheld.map((entry) => entry.tool)).toContain('device.add')

      store.createConversation(ACTOR, { id: 'conv_assembly', title: 'Assembly', createdAt: T0 })
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'w41-coord-24',
        identity: IDENTITY,
        conversationId: 'conv_assembly',
        text: 'Run through the factory.',
        runId: 'run_assembly',
      })
      const terminal = await submitted.completed
      await composed.coordinator.drain()
      expect(terminal.status).toBe('completed')
      expect(terminal.answer).toBe('Assembly answer.')
      expect(transport.calls).toHaveLength(1)
      expect(store.listAudits(ACTOR, 'run_assembly')).toHaveLength(1)
      expect(store.listOperations(ACTOR, 'run_assembly')).toHaveLength(1)
      await composed.close()
    } finally {
      try {
        store.close()
      } catch {
        // 已关闭。
      }
    }
  })

  it('keeps pre-existing legacy rows untouched when the coordinator path uses the same database file', async () => {
    const path = tempDbPath('w5c-legacy-untouched')
    const legacyDb = new DatabaseSync(path)
    try {
      createLegacySchema(legacyDb)
      legacyDb
        .prepare('INSERT INTO runs (id, conversation_id, actor_id, status, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('run_legacy_active', 'conv_legacy', 'u1', 'Running', '2026-12-01T00:00:00.000Z')
      legacyDb
        .prepare('INSERT INTO run_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)')
        .run('run_legacy_active', 1, 'run.start', '2026-12-01T00:00:00.000Z', JSON.stringify({ keep: 'yes' }))
    } finally {
      legacyDb.close()
    }
    const readLegacyRows = (): { runs: unknown[]; runEvents: unknown[] } => {
      const db = new DatabaseSync(path)
      try {
        return {
          runs: db.prepare('SELECT * FROM runs ORDER BY id').all(),
          runEvents: db.prepare('SELECT * FROM run_events ORDER BY run_id, seq').all(),
        }
      } finally {
        db.close()
      }
    }
    const before = readLegacyRows()
    expect(before.runs).toHaveLength(1)
    expect(before.runEvents).toHaveLength(1)
    const store = openRuntimeStore(path)
    try {
      const settings = readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })).settings
      const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'No legacy writes.' }], stopReason: 'stop' }])
      const composed = await compose({
        settings,
        capset: fakeCapset(),
        store,
        runtime: { streamFn: script.streamFn, now: tickingClock(), generateId: sequentialIds(), recoveryIntervalMs: 0 },
        logger: new TestLogger() as unknown as ServerLogger,
      })
      store.createConversation(ACTOR, { id: 'conv_new', title: 'New path only', createdAt: T0 })
      const terminal = await composed.coordinator.submit({
        idempotencyKey: 'w41-coord-25',
        identity: IDENTITY,
        conversationId: 'conv_new',
        text: 'New path only.',
        runId: 'run_new_only',
      }).completed
      expect(terminal.status).toBe('completed')
      expect(readLegacyRows()).toEqual(before)
      await composed.close()
    } finally {
      try {
        store.close()
      } catch {
        // 已关闭。
      }
    }
  })
})
