import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type { ToolManifest } from '@eosway/lodestar-capset'
import { TERMINAL_STATUSES, type Item } from '@eosway/lodestar-spec'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { MemoryAuditSink, ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import { createAgentRunner } from '../src/agent-runner.js'
import { readSettings } from '../src/assembly/index.js'
import { EnvError, type EnvSource } from '../src/env/index.js'
import type { RequestIdentity } from '../src/identity.js'
import { createApprovalRequester } from '../src/run/approval-requester.js'
import { startApprovalSweeper, type ApprovalSweeper, type ApprovalSweeperScheduler } from '../src/run/approval-sweeper.js'
import { RunHub } from '../src/run/index.js'
import { loadConversationItems } from '../src/run/items-source.js'
import { createItemsRecorder } from '../src/store/items-recorder.js'
import { EXPIRED_APPROVAL_OUTPUT, MemoryRunStore, SqliteRunStore, type ConversationRecord, type ItemDraft, type RunStore } from '../src/store/index.js'

/**
 * S7：`item.appended` 事件 + 审批到期 sweeper。
 *
 * 三件事各钉一组：
 *   1. 一轮工具调用写下的每一条条目都在事件流里有对应的一帧，载荷**只有形状没有正文**；
 *   2. 两个时间量配错时启动即失败，并说出合法范围；
 *   3. 到期扫描：一条已过期的待批条目被收成 `expired`、写一条 `CONFIRMATION_EXPIRED` 结果，
 *      再扫一轮不重复写，`approved` 的行一根手指都不碰。
 */
const CONVERSATION_ID = 'conv-s7'
const SECRET = 's7-approval-secret'
const FIXED_NOW = 1_800_000_000_000

const plainManifest = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查报警',
  description: '按条件查报警。',
  domain: 'alarm',
  kind: 'business.query',
  granularity: 'C2',
  riskLevel: 'R1',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['alarm:read'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  semantics: { effect: '查询报警' },
  idempotency: { required: false },
  timeoutMs: 15000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

const TOOL_DATA = { code: 0, data: { rows: [{ id: 'a-1' }] } }

function assistant(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'toolUse'): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'fake',
    model: 'fake-model',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    stopReason,
    timestamp: Date.now(),
  } as unknown as AssistantMessage
}

/** 第一次请求要调用工具，之后每次只回一句话（与生产里「一步调用 + 一轮收口」同形）。 */
function scriptedStream(contexts: unknown[]): StreamFn {
  return ((_model: unknown, _context: unknown) => {
    contexts.push(_context)
    const first = contexts.length === 1
    return {
      async *[Symbol.asyncIterator]() {
        // 不产流式事件：loop 直接取 `result()`。
      },
      result: async () =>
        first
          ? assistant([{ type: 'toolCall', id: 'call-1', name: 'alarm.query', arguments: { q: 'all' } as never }])
          : assistant([{ type: 'text', text: '查到了。' }], 'stop'),
    }
  }) as unknown as StreamFn
}

interface Loop {
  readonly hub: RunHub
  readonly store: RunStore
  readonly contexts: unknown[]
  start(): Promise<string>
}

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function conversation(id: string): ConversationRecord {
  return { id, actorId: 'u1', createdAt: '2026-12-01T00:00:00.000Z' }
}

const actor = (): RequestIdentity => ({ actor: { id: 'u1', name: 'alice', permissions: ['alarm:read'] } }) as unknown as RequestIdentity

async function createLoop(store: RunStore = new MemoryRunStore()): Promise<Loop> {
  const contexts: unknown[] = []
  await store.createConversationWithSystem(conversation(CONVERSATION_ID), {
    conversationId: CONVERSATION_ID,
    runId: null,
    type: 'system',
    payload: { content: '你是航标' },
  })

  const hub = new RunHub({
    store,
    // 这组用例不需要审批：`alarm.query` 没声明 confirmation。
    requiresApproval: () => false,
  })

  const transport: Transport = {
    async request() {
      return { status: 200, data: TOOL_DATA }
    },
  }

  // 与 `compose.ts` 同一条接线：条目写成功后由 recorder 回调 Hub，事件流因此与条目流同源。
  const items = createItemsRecorder({ store, onAppended: (item) => hub.itemAppended(item) })

  const runner = createAgentRunner({
    registry: new ToolRegistry().register({
      manifest: plainManifest,
      binding: { tool: 'alarm.query', request: { type: 'http', method: 'POST', path: '/api/alert/data/query' } },
    }),
    createTransport: () => transport,
    audit: new MemoryAuditSink(),
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn: scriptedStream(contexts),
    systemPrompt: '你是航标',
    confirmationSecret: SECRET,
    approvalRequester: (runId: string) => createApprovalRequester({ store, suspender: hub, runId, approvalTtlMs: 120_000 }),
    items: { load: (conversationId: string) => loadConversationItems(store, conversationId) },
    toolCallRecorder: (runId: string) => items.toolCall(runId),
    toolResultRecorder: (runId: string) => items.toolResult(runId),
  })

  cleanups.push(async () => {
    await hub.shutdown(3000)
  })

  return {
    hub,
    store,
    contexts,
    start: async (): Promise<string> => {
      const runId = `run-${Math.random().toString(36).slice(2, 8)}`
      await hub.start(runId, '查一下报警', { id: 'u1', name: 'alice' }, runner(runId, actor(), { conversationId: CONVERSATION_ID }), {
        conversationId: CONVERSATION_ID,
      })
      return runId
    },
  }
}

async function waitFor<T>(read: () => Promise<T | undefined> | T | undefined, missing: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${missing}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function waitTerminal(loop: Loop, runId: string): Promise<void> {
  await waitFor(async () => {
    const run = await loop.store.get(runId)
    return run !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(run.status) ? true : undefined
  }, `run 收口：${runId}`)
}

/** 假定时器：只记 handler，测试自己决定何时触发（不睡真实时间）。 */
class ManualScheduler implements ApprovalSweeperScheduler {
  readonly intervals: number[] = []
  #handlers: Array<() => void> = []

  setInterval(handler: () => void, intervalMs: number): ReturnType<typeof setInterval> {
    this.#handlers.push(handler)
    this.intervals.push(intervalMs)
    return this.#handlers.length as unknown as ReturnType<typeof setInterval>
  }

  clearInterval(): void {}

  fire(): void {
    for (const handler of this.#handlers) handler()
  }
}

function createSweeper(store: RunStore, scheduler = new ManualScheduler()): { sweeper: ApprovalSweeper; scheduler: ManualScheduler } {
  return {
    sweeper: startApprovalSweeper({ store, intervalMs: 60_000, scheduler, now: () => FIXED_NOW }),
    scheduler,
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const env = (overrides: EnvSource = {}): EnvSource => ({
  BACKEND_BASE_URL: 'http://127.0.0.1:9000',
  CAPSET_DIR: 'capset',
  MODEL_BASE_URL: 'http://127.0.0.1:8000/v1',
  MODEL_API_KEY: 'k',
  MODEL_ID: 'demo-model',
  ...overrides,
})

describe('item.appended: the event stream says what the item stream gained, and nothing more', () => {
  it('judge 1: a tool round announces every item it wrote, in the same order, with shape only', async () => {
    const loop = await createLoop()
    const runId = await loop.start()
    await waitTerminal(loop, runId)

    // 条目流这一轮写下的序列（源序）：user → function_call → function_call_output。
    // 这一轮助手一个字也没说，所以**没有** assistant 条目（S14 判据 1：不许编一句「本轮没有文字答复。」）。
    const items = await loop.store.items(CONVERSATION_ID)
    expect(items.map((item) => item.type)).toEqual(['system', 'message', 'function_call', 'function_call_output'])
    const written = items.filter((item) => item.type !== 'system')

    const events = await loop.store.events(runId)
    const announced = events.filter((event) => event.type === 'item.appended')
    // 序列一致：不只是数量，顺序也要对得上（`seq` 是会话级源序）。
    expect(announced.map((event) => (event.payload as { seq: number }).seq)).toEqual(written.map((item) => item.seq))

    for (const event of announced) {
      const payload = event.payload as Record<string, unknown>
      // 载荷恰好四个键（`message` 多一个 `role`）：正文不许进事件流。
      expect(Object.keys(payload).sort()).toEqual(
        (event.payload as { type: string }).type === 'message' ? ['conversationId', 'id', 'role', 'seq', 'type'] : ['conversationId', 'id', 'seq', 'type']
      )
      expect(payload).not.toHaveProperty('content')
      expect(payload).not.toHaveProperty('output')
      expect(payload).not.toHaveProperty('arguments')
      expect(payload.conversationId).toBe(CONVERSATION_ID)
    }
  })
})

describe('the announcement follows the write, never the attempt', () => {
  it('judge: an item that failed to write is not announced', async () => {
    const store = new FailingItemStore()
    const loop = await createLoop(store)
    const runId = await loop.start()
    await waitTerminal(loop, runId)

    // 写入抛错：条目流里没有这条，事件流里也不许有它（否则面板会去 `GET /items` 找一个还不存在的 id）。
    const written = await loop.store.items(CONVERSATION_ID)
    expect(written.filter((item) => item.type === 'function_call')).toHaveLength(0)

    const announced = (await loop.store.events(runId)).filter((event) => event.type === 'item.appended')
    expect(announced.map((event) => (event.payload as { type: string }).type)).not.toContain('function_call')
    // 其余条目照常通告：一次写失败不该让这一轮的事件流整段消失。
    expect(announced.length).toBeGreaterThan(0)
  })
})

describe('the two approval clocks are configuration, not magic numbers', () => {
  it('judge: an illegal value stops startup and says the legal range', () => {
    expect(readSettings(env()).settings.approvalTtlMs).toBe(600_000)
    expect(readSettings(env()).settings.approvalSweepMs).toBe(60_000)

    for (const bad of ['0', 'abc', '86400001']) {
      expect(() => readSettings(env({ LODESTAR_APPROVAL_TTL_MS: bad })).settings).toThrow(EnvError)
      expect(() => readSettings(env({ LODESTAR_APPROVAL_TTL_MS: bad })).settings).toThrow('1..86400000')
    }
    for (const bad of ['0', 'abc', '999', '3600001']) {
      expect(() => readSettings(env({ LODESTAR_APPROVAL_SWEEP_MS: bad })).settings).toThrow(EnvError)
      expect(() => readSettings(env({ LODESTAR_APPROVAL_SWEEP_MS: bad })).settings).toThrow('1000..3600000')
    }
    // 显式配置生效：值原样进 settings，不被缺省值盖掉。
    expect(readSettings(env({ LODESTAR_APPROVAL_TTL_MS: '1500', LODESTAR_APPROVAL_SWEEP_MS: '5000' })).settings).toMatchObject({
      approvalTtlMs: 1500,
      approvalSweepMs: 5000,
    })
  })
})

describe('the context ceiling is configuration, not a magic number (D1)', () => {
  it('defaults to 262144 and refuses anything outside 8192..4194304 with the range in the message', () => {
    expect(readSettings(env()).settings.contextMaxBytes).toBe(262_144)

    for (const bad of ['0', 'abc', '8191', '4194305', '1e6']) {
      expect(() => readSettings(env({ LODESTAR_CONTEXT_MAX_BYTES: bad })).settings).toThrow(EnvError)
      // 报错必须带范围：运维要照着这句话改，不是去搜文档。
      expect(() => readSettings(env({ LODESTAR_CONTEXT_MAX_BYTES: bad })).settings).toThrow('8192..4194304')
    }
    // 显式配置生效：值原样进 settings，不被缺省值盖掉。
    expect(readSettings(env({ LODESTAR_CONTEXT_MAX_BYTES: '131072' })).settings.contextMaxBytes).toBe(131_072)
  })
})

/** 条目写入失败一次的内存库：钉住「通告跟着写入走，不跟着尝试走」。 */
class FailingItemStore extends MemoryRunStore {
  #failNext = true

  override async appendItemDraft(draft: ItemDraft): Promise<Item> {
    if (this.#failNext && draft.type === 'function_call') {
      this.#failNext = false
      throw new Error('写不进去')
    }
    return super.appendItemDraft(draft)
  }
}

/** 那条待批（或已裁决）的 `function_call`：首条 `system` 也在同一个会话里，不能按下标取。 */
async function pendingCall(store: RunStore): Promise<Item> {
  const call = (await store.items(CONVERSATION_ID)).find((item) => item.type === 'function_call')
  if (call === undefined) throw new Error('没有 function_call 条目')
  return call
}

async function seedPending(
  store: RunStore,
  options: { readonly expiresAt: number; readonly status?: 'pending' | 'approved'; readonly createConversation?: boolean }
): Promise<string> {
  if (options.createConversation !== false) {
    await store.createConversationWithSystem(conversation(CONVERSATION_ID), {
      conversationId: CONVERSATION_ID,
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })
  }
  const item = await store.requestApproval({
    conversationId: CONVERSATION_ID,
    runId: 'run-suspended',
    callId: 'call-1',
    payload: { name: 'alarm.query', arguments: '{}' },
    expiresAt: options.expiresAt,
  })
  // `approved` 那一条走真裁决路径（条件更新只会改 pending 的行）。
  if (options.status === 'approved') {
    await store.decideApprovalAndCreateRun({
      conversationId: CONVERSATION_ID,
      itemId: item.id,
      decision: 'approve',
      actorId: 'u1',
      runId: 'run-resumed',
      now: new Date(FIXED_NOW).toISOString(),
    })
  }
  return item.id
}

describe.each([
  ['memory', (): RunStore => new MemoryRunStore()],
  ['sqlite', (): RunStore => new SqliteRunStore(join(mkdtempSync(join(tmpdir(), 'lodestar-s7-')), 'runs.db'))],
])('the sweeper expires what nobody answered (%s)', (_name, make) => {
  it('judge: an overdue pending call turns expired with a system verdict and exactly one output, and keeps still afterwards', async () => {
    const store = make()
    cleanups.push(() => {
      if (store instanceof SqliteRunStore) store.close()
    })
    const itemId = await seedPending(store, { expiresAt: FIXED_NOW - 1 })

    const { sweeper, scheduler } = createSweeper(store)
    cleanups.push(() => sweeper.stop())
    expect(scheduler.intervals).toEqual([60_000])

    // 由注入的假定时器驱动：不睡真实时间，也不直接调内部函数。
    scheduler.fire()
    await flush()

    const call = await pendingCall(store)
    expect(call.id).toBe(itemId)
    expect(call.approval_status).toBe('expired')
    expect(call.approval_decided_by).toBe('system')
    expect(call.approval_decided_at).toBe(FIXED_NOW)

    const outputs = (await store.items(CONVERSATION_ID)).filter((item) => item.type === 'function_call_output')
    expect(outputs).toHaveLength(1)
    expect(outputs[0].payload).toEqual({ output: EXPIRED_APPROVAL_OUTPUT, is_error: true, code: 'CONFIRMATION_EXPIRED' })
    expect(outputs[0].call_id).toBe('call-1')

    // 再扫一轮：状态已经是 expired，不再写第二条 output（幂等）。
    scheduler.fire()
    await flush()
    expect((await store.items(CONVERSATION_ID)).filter((item) => item.type === 'function_call_output')).toHaveLength(1)
  })

  it('judge: an approved call is never swept, even when its deadline has passed', async () => {
    const store = make()
    cleanups.push(() => {
      if (store instanceof SqliteRunStore) store.close()
    })
    const itemId = await seedPending(store, { expiresAt: FIXED_NOW - 1, status: 'approved' })

    const { sweeper, scheduler } = createSweeper(store)
    cleanups.push(() => sweeper.stop())
    scheduler.fire()
    await flush()

    const call = await pendingCall(store)
    expect(call.id).toBe(itemId)
    expect(call.approval_status).toBe('approved')
    expect(call.approval_decided_by).toBe('u1')
    expect((await store.items(CONVERSATION_ID)).filter((item) => item.type === 'function_call_output')).toHaveLength(0)
  })
})

describe('after the expiry the next round sees the verdict', () => {
  it('judge: the assembled messages of the next run carry CONFIRMATION_EXPIRED', async () => {
    const loop = await createLoop()
    const itemId = await seedPending(loop.store, { expiresAt: FIXED_NOW - 1, createConversation: false })

    const { sweeper } = createSweeper(loop.store)
    cleanups.push(() => sweeper.stop())
    // 这一轮扫描走真定时器接缝之外的那条入口，但时钟仍是注入的那个。
    expect(await sweeper.sweep()).toBe(1)

    const runId = await loop.start()
    await waitTerminal(loop, runId)

    const call = await pendingCall(loop.store)
    expect(call.id).toBe(itemId)
    expect(call.approval_status).toBe('expired')

    // 组装出来的上下文里必须看得见那条结果：模型要知道「那次调用没成，是因为没人批」。
    const context = loop.contexts.at(-1) as { messages: Array<{ role: string; content: unknown }> } | undefined
    expect(context).toBeDefined()
    const text = JSON.stringify(context?.messages ?? [])
    expect(text).toContain('CONFIRMATION_EXPIRED')
  })
})
