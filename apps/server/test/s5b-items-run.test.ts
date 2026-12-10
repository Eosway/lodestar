import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { toAgentTool, ToolRegistry, type RuntimeContext, type Transport, type TransportRequest } from '@eosway/lodestar-runtime'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createAgentRunner, type AgentRunnerOptions } from '../src/agent-runner.js'
import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver, type RequestIdentity } from '../src/identity.js'
import { loadConversationItems } from '../src/run/items-source.js'
import { RunHub } from '../src/run/index.js'
import { createItemsRecorder, MemoryRunStore, type ConversationRecord, type ItemsRecorder, type RunStore } from '../src/store/index.js'
import { RunStoreAuditSink } from '../src/store-audit.js'

/**
 * S5b：工具条目（`function_call` / `function_call_output`）、`/runs` 走 items、响应体带会话 id。
 *
 * 这个文件钉四件事：
 *   1. 一次成功 + 一次失败的调用写成两对条目，`call_id` 逐对相等、`is_error` 与工具成败一致；
 *   2. 第二轮组装出来的消息里能读到第一轮的工具调用与它的输出（独立 oracle 是 `run_events`）；
 *   3. 装不下时 413 `context_overflow`（wire 小写），且**一个上游请求都没发**；
 *   4. 没有会话的 run 一条条目都不写。
 */
const captured = vi.hoisted(() => ({ initialStates: [] as Record<string, unknown>[] }))

vi.mock('@earendil-works/pi-agent-core', () => {
  class FakeAgent {
    constructor(options: { initialState?: Record<string, unknown> }) {
      captured.initialStates.push(options.initialState ?? {})
    }

    subscribe(): void {}
    abort(): void {}
    async prompt(): Promise<void> {}
  }
  return { Agent: FakeAgent }
})

const AT = '2026-12-01T00:00:00.000Z'
const identity: RequestIdentity = { actor: { id: 'u1', name: 'alice', permissions: ['alarm:read'] } }
const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

const manifest = {
  name: 'alarm.audited',
  version: '1.0.0',
  title: '查一条告警',
  description: '查一条告警。',
  domain: 'alarm',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['alarm:read'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  timeoutMs: 10_000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false, logOutput: false },
} as unknown as ToolManifest

const binding: Binding = { tool: 'alarm.audited', request: { type: 'http', method: 'GET', path: '/api/alarm' } }

/** 第一次出站成功、其余 404：一轮里造一条成功 + 一条失败。 */
function transportOf(): Transport {
  let calls = 0
  return {
    async request(_request: TransportRequest) {
      calls += 1
      return calls === 1 ? { status: 200, data: { code: 0 } } : { status: 404, data: { code: 404 } }
    },
  }
}

const app: FastifyInstance[] = []

afterEach(async () => {
  for (const instance of app.splice(0)) await instance.close()
})

function conversation(id: string): ConversationRecord {
  return { id, actorId: 'u1', createdAt: AT }
}

/** 轮询等条目队列落完：队列是异步的，断言前必须等它排到队尾。 */
async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let index = 0; index < 200; index += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('等不到条目落库')
}

interface Toolkit {
  readonly store: RunStore
  readonly hub: RunHub
  readonly items: ItemsRecorder
}

function toolkit(): Toolkit {
  const store = new MemoryRunStore()
  const hub = new RunHub({ store })
  const items = createItemsRecorder({ store })
  return { store, hub, items }
}

/**
 * 一轮任务：先说一句话，再按 `callIds` 走真实的适配器路径（`toAgentTool.execute`）。
 *
 * 走适配器而不是直接调两个 recorder，是这个文件的要点——`function_call` 必须在工具**执行前**
 * 入队，而那条顺序只有适配器知道。
 */
function toolTask(tools: Toolkit, text: string, callIds: readonly string[]) {
  return (runId: string) => async (_input: string, emit: (envelope: SseEnvelope) => void) => {
    // `seq` 由 Hub 的 `createEmit` 重写（全文只有那一处分配序号），这里给个占位。
    const send = (type: SseEnvelope['type'], payload: Record<string, unknown>): void => emit({ v: 1, runId, seq: 0, type, at: AT, payload } as SseEnvelope)

    send('message.delta', { text })

    const registry = new ToolRegistry().register({ manifest, binding })
    const [registered] = [...registry.values()]
    let step = 0
    const context: RuntimeContext = {
      registry,
      transport: transportOf(),
      // 与 compose 完全同一条接线：成败从审计回流到条目队列（`is_error` 的唯一来源）。
      audit: new RunStoreAuditSink(tools.store, { toolCallIdOf: (rid, index) => tools.items.toolCallIdOf(rid, index) }, (rid, callId, ok) =>
        tools.items.noteOutcome(rid, callId, ok)
      ),
      actor: { id: 'u1', name: 'alice', permissions: ['alarm:read'] },
      task: { id: runId, status: 'Running', granularity: 'C1' },
      steps: { next: () => (step += 1) },
      toolCallRecorder: tools.items.toolCall(runId),
      toolResultRecorder: tools.items.toolResult(runId),
    }
    const tool = toAgentTool(registered, context)

    for (const callId of callIds) {
      send('tool.start', { toolCallId: callId, toolName: manifest.name })
      const result = (await tool.execute(callId, { device: 'dev-1' })) as { isError?: boolean }
      // 与 pi 的 `isError` 同一处取值：条目里的 `is_error` 必须与它一致。
      send('tool.end', { toolCallId: callId, toolName: manifest.name, ok: result.isError !== true })
    }

    send('run.end', { status: 'completed' })
  }
}

interface ItemView {
  readonly type: string
  readonly call_id: string | null
  readonly payload: Record<string, unknown>
}

async function itemsOf(store: RunStore, conversationId: string): Promise<ItemView[]> {
  const items = await store.items(conversationId)
  return items.map((item) => ({
    type: item.type,
    call_id: item.call_id,
    payload: item.payload as unknown as Record<string, unknown>,
  }))
}

describe('items recorder: function_call 与 function_call_output', () => {
  it('writes one call/output pair per tool call, sharing call_id, with is_error matching the tool outcome', async () => {
    const tools = toolkit()
    await tools.store.createConversationWithSystem(conversation('conv-1'), {
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })

    await tools.hub.start('run-1', '第一问', { id: 'u1', name: 'alice' }, toolTask(tools, '第一轮答', ['call-ok', 'call-bad'])('run-1'), {
      conversationId: 'conv-1',
    })

    await waitFor(async () => (await itemsOf(tools.store, 'conv-1')).filter((item) => item.type === 'function_call').length === 2)
    const items = await itemsOf(tools.store, 'conv-1')

    // 判据 2 的形状：user → fc → fco → fc → fco → assistant。
    // assistant 条目在 run 收口时写（`#recordConversation` 只写一条），所以它落在最后。
    const calls = items.filter((item) => item.type === 'function_call')
    const outputs = items.filter((item) => item.type === 'function_call_output')
    expect(calls.map((item) => item.call_id)).toEqual(['call-ok', 'call-bad'])
    expect(outputs.map((item) => item.call_id)).toEqual(['call-ok', 'call-bad'])

    // 判据 3：每条 output 的 call_id 与它前面那条 call 相等；is_error 与工具成败一致。
    expect(outputs.map((item) => item.payload.is_error)).toEqual([false, true])
    for (const output of outputs) {
      expect(typeof output.payload.output).toBe('string')
      expect((output.payload.output as string).length).toBeGreaterThan(0)
    }

    // `arguments` 是 runtime 唯一一次序列化的结果：原样存、能 parse、与入参同源。
    expect(calls.map((item) => item.payload.name)).toEqual([manifest.name, manifest.name])
    expect(JSON.parse(calls[0].payload.arguments as string)).toEqual({ device: 'dev-1' })

    // 顺序：call 在它自己的 output 之前（一轮内串行）。
    const order = items.map((item) => `${item.type}:${item.call_id ?? ''}`)
    expect(order).toEqual([
      'system:',
      'message:',
      'function_call:call-ok',
      'function_call_output:call-ok',
      'function_call:call-bad',
      'function_call_output:call-bad',
      'message:',
    ])
  })
})

describe('/runs 走 items', () => {
  it('assembles the second round from items, so round one’s tool call and its output are back on the wire', async () => {
    const tools = toolkit()
    await tools.store.createConversationWithSystem(conversation('conv-1'), {
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })

    await tools.hub.start('run-1', '第一问', { id: 'u1', name: 'alice' }, toolTask(tools, '第一轮答', ['call-1'])('run-1'), {
      conversationId: 'conv-1',
    })
    await waitFor(async () => (await itemsOf(tools.store, 'conv-1')).some((item) => item.type === 'function_call_output'))

    // 独立 oracle：第一轮到底「说了什么」只看事件流，不看条目表。
    const events = await tools.store.events('run-1')
    const answered = events
      .filter((event) => event.type === 'message.delta')
      .map((event) => (event.payload as { text?: string }).text ?? '')
      .join('')
    expect(answered).toBe('第一轮答')

    // 第二轮：runner 从 items 组装，交给模型的 messages 就是这里看到的那份。
    const runner = createAgentRunner({
      registry: new ToolRegistry(),
      createTransport: () => transportOf(),
      audit: new RunStoreAuditSink(tools.store),
      task: { status: 'Running', granularity: 'C2' },
      model: fakeModel,
      streamFn: (() => undefined) as unknown as StreamFn,
      systemPrompt: '你是航标',
      items: { load: (conversationId: string) => loadConversationItems(tools.store, conversationId) },
    } satisfies AgentRunnerOptions)

    const emitted: SseEnvelope[] = []
    await runner('run-2', identity, { conversationId: 'conv-1' })('第二问', (envelope) => emitted.push(envelope), new AbortController().signal)

    const state = captured.initialStates.at(-1) ?? {}
    const messages = (state.messages ?? []) as { role: string; content: unknown }[]

    const assistantWithCall = messages.find(
      (message) =>
        message.role === 'assistant' && Array.isArray(message.content) && message.content.some((block: { type: string }) => block.type === 'toolCall')
    )
    expect(assistantWithCall).toBeDefined()
    const call = (assistantWithCall?.content as { type: string; id?: string; name?: string; arguments?: unknown }[]).find((block) => block.type === 'toolCall')
    expect(call?.id).toBe('call-1')
    expect(call?.name).toBe(manifest.name)

    const toolResult = messages.find((message) => message.role === 'toolResult' && (message as { toolCallId?: string }).toolCallId === 'call-1')
    expect(toolResult).toBeDefined()

    // 第一轮的问题也还在：条目是会话事实，不是「上一轮的工具调用」而已。
    const texts = messages.map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
    expect(texts.some((text) => text.includes('第一问'))).toBe(true)
  })

  it('answers 413 context_overflow when the conversation cannot fit, and never reaches upstream', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    await store.createConversationWithSystem(conversation('conv-big'), {
      conversationId: 'conv-big',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })
    // 单个交换就超过字节预算：裁到只剩它一个仍然装不下才叫 overflow。
    await store.appendItemDraft({
      conversationId: 'conv-big',
      runId: null,
      type: 'message',
      role: 'user',
      payload: { content: 'x'.repeat(20_000) },
    })

    let upstream = 0
    const instance = createHttpServer({
      hub,
      identity: createHeaderIdentityResolver(),
      heartbeatMs: 60000,
      logger: false,
      // 上限显式钉住 8192：这条用例要证的是「装不下就 413」，不是「runtime 的缺省是多少」。
      contextMaxBytes: 8_192,
      createTask: () => async (_input, emit) => {
        upstream += 1
        emit({ v: 1, runId: 'unused', type: 'run.end', at: AT, payload: { status: 'completed' } } as never)
      },
    })
    app.push(instance)

    const response = await instance.inject({
      method: 'POST',
      url: '/runs',
      payload: { input: '第二问', conversationId: 'conv-big' },
      headers: { authorization: 'Bearer alice-token', 'x-lodestar-user': 'v1;id=u1;u=alice', 'x-lodestar-permissions': 'alarm:read' },
    })

    expect(response.statusCode).toBe(413)
    expect((response.json() as { error?: string }).error).toBe('context_overflow')
    expect(upstream).toBe(0)
  })

  it('lets the same conversation through when the cap is raised above the runtime default (D1)', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    await store.createConversationWithSystem(conversation('conv-big'), {
      conversationId: 'conv-big',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })
    // 同一个 20000 字节的问题：上一条用例在 8192 下 413，这里在 262144 下必须放行。
    await store.appendItemDraft({ conversationId: 'conv-big', runId: null, type: 'message', role: 'user', payload: { content: 'x'.repeat(20_000) } })

    let upstream = 0
    const instance = createHttpServer({
      hub,
      identity: createHeaderIdentityResolver(),
      heartbeatMs: 60000,
      logger: false,
      contextMaxBytes: 262_144,
      createTask: () => async (_input, emit) => {
        upstream += 1
        emit({ v: 1, runId: 'unused', type: 'run.end', at: AT, payload: { status: 'completed' } } as never)
      },
    })
    app.push(instance)

    const response = await instance.inject({
      method: 'POST',
      url: '/runs',
      payload: { input: '第二问', conversationId: 'conv-big' },
      headers: { authorization: 'Bearer alice-token', 'x-lodestar-user': 'v1;id=u1;u=alice', 'x-lodestar-permissions': 'alarm:read' },
    })

    expect(response.statusCode).toBe(202)
    expect(upstream).toBe(1)
  })

  it('carries conversationId in the 202 body when there is a conversation, and omits the key when there is not', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    await store.createConversation(conversation('conv-1'))
    const instance = createHttpServer({
      hub,
      identity: createHeaderIdentityResolver(),
      heartbeatMs: 60000,
      logger: false,
      createTask: (runId) => async (_input, emit) => {
        emit({ v: 1, runId, type: 'run.end', at: AT, payload: { status: 'completed' } } as never)
      },
    })
    app.push(instance)

    const headers = { authorization: 'Bearer alice-token', 'x-lodestar-user': 'v1;id=u1;u=alice', 'x-lodestar-permissions': 'alarm:read' }
    const withConversation = await instance.inject({ method: 'POST', url: '/runs', payload: { input: '问', conversationId: 'conv-1' }, headers })
    expect((withConversation.json() as { conversationId?: string }).conversationId).toBe('conv-1')

    const without = await instance.inject({ method: 'POST', url: '/runs', payload: { input: '问' }, headers })
    const body = without.json() as Record<string, unknown>
    expect(Object.hasOwn(body, 'conversationId')).toBe(false)
  })

  it('writes no items at all for a run without a conversation', async () => {
    const tools = toolkit()
    await tools.store.createConversation(conversation('conv-1'))

    await tools.hub.start('run-1', '独立一问', { id: 'u1', name: 'alice' }, toolTask(tools, '答', ['call-1'])('run-1'), {})

    // 给它足够的机会去写（队列是异步的）：写不进去才算过。
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(await itemsOf(tools.store, 'conv-1')).toEqual([])
  })
})

describe('the context ceiling reaches the runner assembly (D1)', () => {
  async function seeded(): Promise<MemoryRunStore> {
    const store = new MemoryRunStore()
    await store.createConversationWithSystem(conversation('conv-big'), {
      conversationId: 'conv-big',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })
    // 20000 字节：8192 装不下，262144 装得下。
    await store.appendItemDraft({ conversationId: 'conv-big', runId: null, type: 'message', role: 'user', payload: { content: 'x'.repeat(20_000) } })
    return store
  }

  function runnerWith(store: MemoryRunStore, contextMaxBytes?: number) {
    return createAgentRunner({
      registry: new ToolRegistry(),
      createTransport: () => transportOf(),
      audit: new RunStoreAuditSink(store),
      task: { status: 'Running', granularity: 'C2' },
      model: fakeModel,
      streamFn: (() => undefined) as unknown as StreamFn,
      systemPrompt: '你是航标',
      // 预检故意用**缺省**预算：这条用例要证的是「`createAgent` 自己拿到了上限」，
      // 不是「预检会拦」——预检那条路另有用例（HTTP 413）。
      items: { load: (conversationId: string) => loadConversationItems(store, conversationId) },
      ...(contextMaxBytes === undefined ? {} : { contextMaxBytes }),
    } satisfies AgentRunnerOptions)
  }

  it('refuses the session under an 8192 cap and lets the same session through at the default', async () => {
    const store = await seeded()
    const tight = runnerWith(store, 8_192)('run-tight', identity, { conversationId: 'conv-big' })
    await expect(tight('问', () => undefined, new AbortController().signal)).rejects.toThrow('context_overflow')

    // 缺省（262144）下同一批条目照常组装：上限是个数，不是把会话写死成装不下。
    const loose = runnerWith(store)('run-loose', identity, { conversationId: 'conv-big' })
    await expect(loose('问', () => undefined, new AbortController().signal)).resolves.toBeUndefined()
  })
})
