import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { AssistantMessage, Model, Api } from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, MemoryAuditSink, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import { compose, readSettings, type LoadedCapset } from '../src/assembly/index.js'
import type { EnvSource } from '../src/env/index.js'
import { createAgentRunner } from '../src/agent-runner.js'
import { createHeaderIdentityResolver, type RequestIdentity } from '../src/identity.js'
import { createHttpServer } from '../src/http/index.js'
import { MemoryRunStore, SqliteRunStore, type RunStore } from '../src/store/index.js'
import { isLegacyDatabase } from '../src/store/sqlite/rebuild.js'
import { TERMINAL_STATUSES } from '@eosway/lodestar-spec'

/**
 * 0.4.0 包一部件①：用量落库。
 *
 * 五条判据（U1–U5）钉的是「数算得对、写得早、缺了不假装有」；第六条 U6 钉的是**装配**——
 * 0.3.3 那次事故（`elapsedMs` 恒为 0、测试全绿整整一版）就是「单测手接线、生产线路丢参数」，
 * 所以这条必须走真实 `compose()`。
 */

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const actor = (id = 'u1'): RequestIdentity => ({ actor: { id, name: 'alice', permissions: ['alarm:read'] } }) as unknown as RequestIdentity
/** `hub.start` 要的是 actor 本身（`{id,name}`），不是整个 `RequestIdentity`——传错了归属会变成 `undefined`。 */
const owner = (id = 'u1'): { id: string; name: string } => ({ id, name: 'alice' })
// 身份头的形状与 `createHeaderIdentityResolver` 一致：`v1;id=<id>;u=<名字>`；凭证头也必须给
// （缺它报 `missing_credential`，与缺身份是两回事）。
const alice = { authorization: 'Bearer alice-token', 'x-lodestar-user': 'v1;id=u1;u=alice', 'x-lodestar-permissions': 'alarm:read' }

/** compose 要把 logger 交给 Fastify：它要求的形状比 `ServerLogger` 更宽（`fatal`/`trace`/`child`）。 */
function silentLogger(): never {
  const noop = (): void => {}
  const logger = { fatal: noop, error: noop, warn: noop, info: noop, debug: noop, trace: noop, child: () => logger }
  return logger as never
}

function assistant(text: string, usage: { input: number; output: number; cacheRead: number; cacheWrite: number }): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'fake',
    model: 'fake-model',
    usage: { ...usage, totalTokens: usage.input + usage.output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now(),
  } as unknown as AssistantMessage
}

/** 每次上游请求回一句正文，带一份固定的用量；`calls` 记这次 run 真发了几次请求。 */
function scriptedStream(calls: { count: number }, usage = { input: 120, output: 30, cacheRead: 100, cacheWrite: 0 }): StreamFn {
  return ((_model: unknown, context: unknown, params: { signal?: AbortSignal }) => {
    calls.count += 1
    const reply = params.signal?.aborted === true ? '已中止' : `第 ${calls.count} 次答复`
    const message = assistant(reply, usage)
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'start', partial: message }
        yield { type: 'text_delta', partial: message, delta: reply }
      },
      result: async () => message,
      ...(context === undefined ? {} : {}),
    }
  }) as unknown as StreamFn
}

const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

const readTool = {
  manifest: {
    name: 'alarm.query',
    kind: 'alarm.read',
    title: '查询报警',
    description: '按站点查报警。',
    permissions: ['alarm:read'],
    inputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    executionPlane: 'backend',
    granularity: 'C2',
    audit: { logInput: true, logOutput: true },
    riskLevel: 'R1',
  } as unknown as ToolManifest,
  binding: { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } } as unknown as Binding,
}

/** 最小 capset：注册表要真实，否则「工具清单进 system prompt」那条会假绿。 */
function fakeCapset(): LoadedCapset {
  return {
    kind: 'index',
    manifest: { name: 'demo', version: '1.0.0' },
    registry: new ToolRegistry().register(readTool),
    diagnostics: [],
    members: [{ dir: 'alarm', manifest: { name: 'alarm', version: '1.0.0' }, toolCount: 1 }],
    dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
  } as unknown as LoadedCapset
}

const baseEnv: EnvSource = {
  BACKEND_BASE_URL: 'http://backend.test',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://model.test',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: 'demo-model',
  LODESTAR_SCOPE_POLICY: 'off',
  LODESTAR_RECONCILE_INTERVAL_MS: '0',
}

interface Loop {
  readonly store: RunStore
  readonly hub: InstanceType<typeof import('../src/run/index.js').RunHub>
  readonly start: (conversationId: string | undefined, input?: string) => Promise<string>
  readonly get: (runId: string) => Promise<{ statusCode: number; body: Record<string, unknown> }>
  readonly close: () => Promise<void>
}

/**
 * 起一条最小运行链路：真 `RunHub` + 真 runner + 桩 streamFn（只有模型调用被替掉）。
 *
 * `writes` 记写入次序：U3 要证明的是「用量早于终态」，靠取一个时刻的快照来测会不稳，
 * 靠次序断言才是确定的（终态那一步里再读一次库，看用量是否已经在）。
 */
async function createLoop(
  options: { readonly store?: RunStore; readonly recordUsage?: boolean; readonly items?: boolean } = {}
): Promise<Loop & { writes: string[]; calls: { count: number } }> {
  const store = options.store ?? new MemoryRunStore()
  const writes: string[] = []
  const calls = { count: 0 }

  const hub = new (await import('../src/run/index.js')).RunHub({ store })
  const transport: Transport = {
    async request() {
      return { status: 200, data: { code: 0 } }
    },
  }

  const runner = createAgentRunner({
    registry: new ToolRegistry().register(readTool),
    createTransport: () => transport,
    audit: new MemoryAuditSink(),
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn: scriptedStream(calls),
    systemPrompt: '你是航标',
    ...(options.items === false ? {} : { items: { load: async () => ({ items: [], overflow: false }) } }),
    ...(options.recordUsage === false
      ? {}
      : {
          recordUsage: async (runId, usage) => {
            writes.push('usage')
            await store.recordUsage(runId, usage)
          },
        }),
  })

  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: false,
    createTask: (runId, view, taskOptions) => runner(runId, view, taskOptions),
  })

  let sequence = 0
  const loop = {
    store,
    hub,
    writes,
    calls,
    start: async (conversationId: string | undefined, input = '查一下一期 3 号泵的报警'): Promise<string> => {
      sequence += 1
      const runId = `run-${sequence}`
      await hub.start(runId, input, owner(), runner(runId, actor(), ...(conversationId === undefined ? [] : [{ conversationId }])), {
        ...(conversationId === undefined ? {} : { conversationId }),
      })
      return runId
    },
    get: async (runId: string) => {
      const response = await app.inject({ method: 'GET', url: `/runs/${runId}`, headers: alice })
      return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
    },
    close: async () => {
      await hub.shutdown(3000)
      await app.close()
    },
  }
  cleanups.push(loop.close)
  return loop
}

async function waitTerminal(store: RunStore, runId: string): Promise<void> {
  const deadline = Date.now() + 3000
  for (;;) {
    const run = await store.get(runId)
    if (run !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(run.status)) return
    if (Date.now() > deadline) throw new Error(`等待超时：run 收口：${runId}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('U1: a single read-only answer lands five numbers', () => {
  it('writes the tokens, counts one model call, and exposes them on the detail endpoint', async () => {
    const loop = await createLoop()
    const runId = await loop.start(undefined)
    await waitTerminal(loop.store, runId)

    const usage = await loop.store.usage(runId)
    expect(usage).toEqual({ input: 120, output: 30, cacheRead: 100, cacheWrite: 0, modelCalls: 1 })
    expect(usage!.input).toBeGreaterThan(0)

    const detail = await loop.get(runId)
    expect(detail.statusCode).toBe(200)
    expect(detail.body.usage).toEqual({ input: 120, output: 30, cacheRead: 100, cacheWrite: 0, modelCalls: 1 })
  })
})

describe('U2: a second round counts only its own call', () => {
  it('keeps modelCalls at 1 when the round runs on top of injected history', async () => {
    const store = new MemoryRunStore()
    await store.createConversation({ id: 'conv-1', actorId: 'u1', title: 't', createdAt: '2026-12-01T00:00:00.000Z' })
    // 前面已经有一轮：它的 assistant 条目会被投影成「带全零 usage 的历史消息」。
    await store.appendItemDraft({
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })
    await store.appendItemDraft({ conversationId: 'conv-1', runId: 'run-old', type: 'message', role: 'user', payload: { content: '第一问' } })
    await store.appendItemDraft({ conversationId: 'conv-1', runId: 'run-old', type: 'message', role: 'assistant', payload: { content: '第一答' } })

    const loop = await createLoop({
      store,
      items: true,
    })
    // 这一轮要真的把历史组装进去：`items.load` 换成读会话。
    const { loadConversationItems } = await import('../src/run/items-source.js')
    const runner = createAgentRunner({
      registry: new ToolRegistry().register(readTool),
      createTransport: () =>
        ({
          async request() {
            return { status: 200, data: { code: 0 } }
          },
        }) as Transport,
      audit: new MemoryAuditSink(),
      task: { status: 'Running', granularity: 'C2' },
      model: fakeModel,
      streamFn: scriptedStream(loop.calls),
      systemPrompt: '你是航标',
      items: { load: (conversationId: string) => loadConversationItems(store, conversationId) },
      recordUsage: (runId, usage) => store.recordUsage(runId, usage),
    })
    const app = createHttpServer({
      hub: loop.hub,
      identity: createHeaderIdentityResolver(),
      heartbeatMs: 60_000,
      logger: false,
      createTask: (runId, view, taskOptions) => runner(runId, view, taskOptions),
    })
    cleanups.push(() => app.close())

    await loop.hub.start('run-new', '那 4 号呢', owner(), runner('run-new', actor(), { conversationId: 'conv-1' }), { conversationId: 'conv-1' })
    await waitTerminal(store, 'run-new')

    const usage = await store.usage('run-new')
    // 历史里那条 assistant 的 usage 是全零，不能计入条数——否则第二轮起 `modelCalls` 系统性虚高。
    expect(usage?.modelCalls).toBe(1)
    expect(usage?.input).toBe(120)
  })
})

describe('U3: the numbers are on disk before the terminal row is', () => {
  it('writes usage before finalize, so a reader right after run.end sees it', async () => {
    const writes: string[] = []
    class RecordingStore extends MemoryRunStore {
      async recordUsage(runId: string, usage: Parameters<RunStore['recordUsage']>[1]): Promise<void> {
        writes.push('usage')
        return super.recordUsage(runId, usage)
      }
      async finalize(runId: string, status: Parameters<RunStore['finalize']>[1], patch?: Parameters<RunStore['finalize']>[2]): Promise<boolean> {
        writes.push('finalize')
        return super.finalize(runId, status, patch)
      }
    }
    const store = new RecordingStore()
    const loop = await createLoop({ store })
    const runId = await loop.start(undefined)
    await waitTerminal(store, runId)

    // 次序断言：写账必须先于写终态——反过来就会出现「已终态但读不到 token」的窗口。
    expect(writes).toEqual(['usage', 'finalize'])

    // 端到端那一半：`run.end` 是 hub 在 finalize 之后才放行的，所以订阅者看到它时用量必须已在。
    const detail = await loop.get(runId)
    expect(detail.body.usage).toMatchObject({ modelCalls: 1 })
  })
})

describe('U4: an older database gains the columns without any rebuild', () => {
  it('adds the five columns to a 0.3.5-shaped file, keeps its rows, and is not a legacy database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-usage-'))
    cleanups.push(() => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        // Windows 上偶发 EPERM：临时目录留着不影响结论。
      }
    })
    const path = join(dir, 'runs.db')

    const first = new SqliteRunStore(path)
    await first.create({ id: 'run-old', actorId: 'u1', status: 'Completed', createdAt: '2026-12-01T00:00:00.000Z' })
    first.close()

    // 把库退回 0.3.5 的形状：五列都去掉（`recordUsage` 之前它们不存在）。
    const raw = new DatabaseSync(path)
    for (const column of ['usage_input', 'usage_output', 'usage_cache_read', 'usage_cache_write', 'model_calls']) {
      raw.exec(`ALTER TABLE runs DROP COLUMN ${column}`)
    }
    const before = raw.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>
    expect(before.map((column) => column.name)).not.toContain('usage_input')
    raw.close()

    const reopened = new SqliteRunStore(path)
    cleanups.push(() => reopened.close())

    const db = new DatabaseSync(path)
    cleanups.push(() => db.close())
    const columns = (db.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
    expect(columns).toEqual(expect.arrayContaining(['usage_input', 'usage_output', 'usage_cache_read', 'usage_cache_write', 'model_calls']))
    // 加列不触发重建：旧行还在，用量列是 NULL（「没有这个数」而不是 0）。
    expect((await reopened.get('run-old'))?.status).toBe('Completed')
    expect(await reopened.usage('run-old')).toBeUndefined()
    expect(isLegacyDatabase(db)).toBe(false)
  })
})

describe('U5: a round that never got an answer has no usage at all', () => {
  it('leaves the five columns NULL and omits the key from the detail endpoint when the round never reached the model', async () => {
    const store = new MemoryRunStore()
    const loop = await createLoop({ store })
    // 溢出在 `createAgent` 之前就把这一轮停住：模型一次都没被调过。
    const { loadConversationItems } = await import('../src/run/items-source.js')
    const oversize = 'x'.repeat(20_000)
    await store.createConversation({ id: 'conv-big', actorId: 'u1', title: 't', createdAt: '2026-12-01T00:00:00.000Z' })
    await store.appendItemDraft({ conversationId: 'conv-big', runId: null, type: 'system', payload: { content: oversize } })

    const runner = createAgentRunner({
      registry: new ToolRegistry().register(readTool),
      createTransport: () =>
        ({
          async request() {
            return { status: 200, data: { code: 0 } }
          },
        }) as Transport,
      audit: new MemoryAuditSink(),
      task: { status: 'Running', granularity: 'C2' },
      model: fakeModel,
      streamFn: scriptedStream(loop.calls),
      systemPrompt: '你是航标',
      items: { load: (conversationId: string) => loadConversationItems(store, conversationId, 8_192) },
      contextMaxBytes: 8_192,
      recordUsage: (runId, usage) => store.recordUsage(runId, usage),
    })
    const app = createHttpServer({
      hub: loop.hub,
      identity: createHeaderIdentityResolver(),
      heartbeatMs: 60_000,
      logger: false,
      createTask: (runId, view, taskOptions) => runner(runId, view, taskOptions),
    })
    cleanups.push(() => app.close())

    await loop.hub.start('run-big', '查一下', owner(), runner('run-big', actor(), { conversationId: 'conv-big' }), { conversationId: 'conv-big' })
    await waitTerminal(store, 'run-big')

    const response = await app.inject({ method: 'GET', url: '/runs/run-big', headers: alice })
    const body = response.json() as Record<string, unknown>
    expect(Object.hasOwn(body, 'usage')).toBe(false)
    expect(await store.usage('run-big')).toBeUndefined()
  })

  it('records zeros — not NULL — when a request was attempted but the upstream reported nothing', async () => {
    const store = new MemoryRunStore()
    const loop = await createLoop({ store })
    // 「0」与「缺失」是两件事：这一条里上游连一次响应都没给完，但**请求确实发出去过**，
    // pi 照样记了一条 assistant 消息（usage 全 0）。这时记 0 是诚实的（「量过，报的是 0」）；
    // 记 NULL 会被读成「这一轮没量过」，与「没发过请求」混为一谈。
    const failing = (() => {
      throw new Error('Connection error.')
    }) as unknown as StreamFn
    const runner = createAgentRunner({
      registry: new ToolRegistry().register(readTool),
      createTransport: () =>
        ({
          async request() {
            return { status: 200, data: { code: 0 } }
          },
        }) as Transport,
      audit: new MemoryAuditSink(),
      task: { status: 'Running', granularity: 'C2' },
      model: fakeModel,
      streamFn: failing,
      systemPrompt: '你是航标',
      recordUsage: (runId, usage) => store.recordUsage(runId, usage),
    })
    const app = createHttpServer({
      hub: loop.hub,
      identity: createHeaderIdentityResolver(),
      heartbeatMs: 60_000,
      logger: false,
      createTask: (runId, view, taskOptions) => runner(runId, view, taskOptions),
    })
    cleanups.push(() => app.close())

    await loop.hub.start('run-dead', '查一下', owner(), runner('run-dead', actor(), {}), {})
    await waitTerminal(store, 'run-dead')

    const usage = await store.usage('run-dead')
    expect(usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, modelCalls: 1 })
    const response = await app.inject({ method: 'GET', url: '/runs/run-dead', headers: alice })
    expect(response.json()).toMatchObject({ usage: { modelCalls: 1 } })
  })
})

describe('U6: the assembled deployment records usage (the 0.3.3 failure form)', () => {
  it('a real compose() run leaves a non-empty usage on GET /runs/:id', async () => {
    const store = new MemoryRunStore()
    const composed = await compose({ settings: readSettings(baseEnv).settings, capset: fakeCapset(), store, logger: silentLogger() })
    cleanups.push(async () => {
      composed.reconcileLoop.stop()
      composed.approvalSweeper.stop()
      await composed.app.close()
    })

    // 真实装配拿到的 runnerOptions，只把「模型怎么答」换成桩：其余（hub/store/条目/用量接线）全是 compose 给的。
    const calls = { count: 0 }
    const runner = createAgentRunner({ ...composed.runnerOptions, streamFn: scriptedStream(calls), model: fakeModel })
    await composed.hub.start('run-1', '查一下一期 3 号泵的报警', owner(), runner('run-1', actor(), {}), {})

    const deadline = Date.now() + 3000
    for (;;) {
      const run = await store.get('run-1')
      if (run !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(run.status)) break
      if (Date.now() > deadline) throw new Error('等待超时：run 收口：run-1')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    const response = await composed.app.inject({ method: 'GET', url: '/runs/run-1', headers: alice })
    const body = response.json() as Record<string, unknown>
    // 没有这条断言时，「compose 忘了把 recordUsage 传下去」在单测里完全不可见：
    // 每个用 MemoryRunStore 手接线的用例都绿，线上 token 却永远是空。
    expect(body.usage).toBeDefined()
    expect(body.usage).toMatchObject({ modelCalls: calls.count })
    expect((body.usage as { input: number }).input).toBeGreaterThan(0)
  })
})
