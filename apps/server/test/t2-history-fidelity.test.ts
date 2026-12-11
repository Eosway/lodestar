import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, toAgentTool, type RuntimeContext, type Transport, type TransportRequest } from '@eosway/lodestar-runtime'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import { createItemsRecorder, MemoryRunStore, type ConversationRecord, type ItemsRecorder, type RunStore } from '../src/store/index.js'
import { RunStoreAuditSink } from '../src/store-audit.js'
import { RunHub } from '../src/run/index.js'

/**
 * T2 前两件：计时落进 `function_call_output`、非 Completed 轮次给悬空调用补结果。
 *
 * 判据 1 的「与 SSE `tool.end.elapsedMs` 相等」不是靠两次取数碰巧一致：翻译层
 * （`packages/lodestar-runtime/src/stream/translate.ts:207`）读的是适配器交回的同一个
 * `details` 对象，而这里断言的是那个对象里的 `elapsedMs`——两者同源，所以相等是构造出来的。
 */
const AT = '2026-12-01T00:00:00.000Z'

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

const transport: Transport = {
  async request(_request: TransportRequest) {
    return { status: 200, data: { code: 0, rows: [{ id: 'a-1' }] } }
  },
}

function conversation(id: string): ConversationRecord {
  return { id, actorId: 'u1', createdAt: AT }
}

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

/** 与 compose 同一条接线：成败从审计回流到条目队列。 */
function contextOf(tools: Toolkit, runId: string): RuntimeContext {
  const registry = new ToolRegistry().register({ manifest, binding })
  let step = 0
  return {
    registry,
    transport,
    audit: new RunStoreAuditSink(tools.store, { toolCallIdOf: (rid, index) => tools.items.toolCallIdOf(rid, index) }, (rid, callId, ok) =>
      tools.items.noteOutcome(rid, callId, ok)
    ),
    actor: { id: 'u1', name: 'alice', permissions: ['alarm:read'] },
    task: { id: runId, status: 'Running', granularity: 'C1' },
    steps: { next: () => (step += 1) },
    toolCallRecorder: tools.items.toolCall(runId),
    toolResultRecorder: tools.items.toolResult(runId),
  }
}

interface ItemView {
  readonly type: string
  readonly call_id: string | null
  readonly payload: Record<string, unknown>
}

async function itemsOf(store: RunStore, conversationId: string): Promise<ItemView[]> {
  const items = await store.items(conversationId)
  return items.map((item) => ({ type: item.type, call_id: item.call_id, payload: item.payload as unknown as Record<string, unknown> }))
}

/** 一轮：真跑一次工具（走适配器），然后按 `end` 决定发什么终态。 */
function taskWithOneTool(tools: Toolkit, end: 'completed' | 'cancelled' | 'failed', callId = 'call-1') {
  return (runId: string) => async (_input: string, emit: (envelope: SseEnvelope) => void) => {
    const send = (type: SseEnvelope['type'], payload: Record<string, unknown>): void => emit({ v: 1, runId, seq: 0, type, at: AT, payload } as SseEnvelope)
    send('message.delta', { text: '先说一句' })

    const context = contextOf(tools, runId)
    const [registered] = [...context.registry.values()]
    const tool = toAgentTool(registered, context)
    send('tool.start', { toolCallId: callId, toolName: manifest.name })
    const result = (await tool.execute(callId, { device: 'dev-1' })) as { isError?: boolean; details?: { elapsedMs?: number; waitMs?: number } }
    send('tool.end', {
      toolCallId: callId,
      toolName: manifest.name,
      ok: result.isError !== true,
      elapsedMs: result.details?.elapsedMs,
      waitMs: result.details?.waitMs,
    })
    currentTiming = { elapsedMs: result.details?.elapsedMs, waitMs: result.details?.waitMs }

    // 中止类的轮次：把调用记下来但**不发 tool.end**，模拟「卡在半路被掐掉」。
    if (end !== 'completed') return
    send('run.end', { status: 'completed' })
  }
}

/** 最近一次工具执行交回的计时：与 `tool.end` 读的是同一个对象。 */
let currentTiming: { elapsedMs?: number; waitMs?: number } | undefined

/** 卡在半路的一轮：`function_call` 已落库，`runTool` 永不返回。 */
function taskStuckInTool(tools: Toolkit, endStatus: 'cancelled' | 'failed', callId = 'call-stuck') {
  return (runId: string) => async (_input: string, emit: (envelope: SseEnvelope) => void) => {
    const send = (type: SseEnvelope['type'], payload: Record<string, unknown>): void => emit({ v: 1, runId, seq: 0, type, at: AT, payload } as SseEnvelope)
    send('message.delta', { text: '先说一句' })
    send('tool.start', { toolCallId: callId, toolName: manifest.name })
    // 只记调用，不记结果：这正是被中止时条目流的真实形状。
    tools.items.toolCall(runId).recordToolCall(callId, manifest.name, JSON.stringify({ device: 'dev-1' }))
    await waitFor(async () => (await itemsOf(tools.store, 'conv-1')).some((item) => item.type === 'function_call'))
    send('run.end', { status: endStatus })
  }
}

const _unused: StreamFn | undefined = undefined

describe('function_call_output carries the tool timing', () => {
  it('writes elapsedMs from the same object tool.end reads, and omits waitMs when nothing waited', async () => {
    const tools = toolkit()
    await tools.store.createConversationWithSystem(conversation('conv-1'), {
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })

    await tools.hub.start('run-1', '第一问', { id: 'u1', name: 'alice' }, taskWithOneTool(tools, 'completed')('run-1'), { conversationId: 'conv-1' })
    await waitFor(async () => (await itemsOf(tools.store, 'conv-1')).some((item) => item.type === 'function_call_output'))
    await tools.hub.shutdown(5000)

    const output = (await itemsOf(tools.store, 'conv-1')).find((item) => item.type === 'function_call_output')
    expect(typeof currentTiming?.elapsedMs).toBe('number')
    expect(output?.payload.elapsedMs).toBe(currentTiming?.elapsedMs)
    // 没走过确认的调用不该凭空多一个 `waitMs: 0`：缺键 = 「没等过」。
    expect(Object.hasOwn(output?.payload ?? {}, 'waitMs')).toBe(false)
    expect(output?.payload.is_error).toBe(false)
  })

  it('writes waitMs only when the call actually waited for a person', async () => {
    const store = new MemoryRunStore()
    await store.createConversationWithSystem(conversation('conv-1'), {
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })
    // `recordModelVisibleText` 要按 `runId` 找回会话，所以那一轮的行必须先存在。
    await store.create({ id: 'run-1', actorId: 'u1', status: 'Running', createdAt: AT, conversationId: 'conv-1' })
    const items = createItemsRecorder({ store })

    items.toolResult('run-1').recordModelVisibleText('call-1', '{"ok":true}', 11, false, undefined, { elapsedMs: 12, waitMs: 3000 })
    items.toolResult('run-1').recordModelVisibleText('call-2', '{"ok":true}', 11, false, undefined, { elapsedMs: 12, waitMs: 0 })
    await waitFor(async () => (await itemsOf(store, 'conv-1')).filter((item) => item.type === 'function_call_output').length === 2)

    const [waited, notWaited] = (await itemsOf(store, 'conv-1')).filter((item) => item.type === 'function_call_output')
    expect(waited?.payload).toMatchObject({ elapsedMs: 12, waitMs: 3000 })
    expect(Object.hasOwn(notWaited?.payload ?? {}, 'waitMs')).toBe(false)
    // `elapsedMs` 恒写（含 0）：缺键会让历史块那一行没有时间可写。
    expect(notWaited?.payload.elapsedMs).toBe(12)
  })
})

describe('the chart projection rides on the output payload', () => {
  const chart = { kind: 'line' as const, x: ['12-01', '12-02'], series: [{ name: '告警数', y: [3, 5] }] }

  it('writes chart into the payload so a replayed conversation can draw it', async () => {
    const store = new MemoryRunStore()
    await store.createConversationWithSystem(conversation('conv-1'), {
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })
    await store.create({ id: 'run-1', actorId: 'u1', status: 'Running', createdAt: AT, conversationId: 'conv-1' })
    const items = createItemsRecorder({ store })
    items.noteOutcome('run-1', 'call-1', true)

    items.toolResult('run-1').recordModelVisibleText('call-1', '{"ok":true}', 11, false, undefined, undefined, chart)
    await waitFor(async () => (await itemsOf(store, 'conv-1')).some((item) => item.type === 'function_call_output'))

    const output = (await itemsOf(store, 'conv-1')).find((item) => item.type === 'function_call_output')
    expect(output?.payload.chart).toEqual(chart)
  })

  it('drops chart on a failed call: there is no result to draw', async () => {
    const store = new MemoryRunStore()
    await store.createConversationWithSystem(conversation('conv-1'), {
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })
    await store.create({ id: 'run-1', actorId: 'u1', status: 'Running', createdAt: AT, conversationId: 'conv-1' })
    const items = createItemsRecorder({ store })
    items.noteOutcome('run-1', 'call-1', false)

    items.toolResult('run-1').recordModelVisibleText('call-1', 'RUN_FAILED: boom', 16, false, undefined, undefined, chart)
    await waitFor(async () => (await itemsOf(store, 'conv-1')).some((item) => item.type === 'function_call_output'))

    const output = (await itemsOf(store, 'conv-1')).find((item) => item.type === 'function_call_output')
    expect(output?.payload.is_error).toBe(true)
    expect(Object.hasOwn(output?.payload ?? {}, 'chart')).toBe(false)
  })
})

describe('a round that ends badly closes its dangling call', () => {
  it('cancelled: writes one RUN_CANCELLED output, visible the moment the terminal is committed', async () => {
    const tools = toolkit()
    await tools.store.createConversationWithSystem(conversation('conv-1'), {
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })

    // 判据 2 的关键是**顺序**：终态一写进库，面板就可能立刻读 items，那一刻收口必须已经写完。
    // 只看「事后能读到」是瞎的——把补写挪到 finalize 之后，事后读同样能读到。
    // 所以在 finalize 被调用的那一瞬查一次库：那时 output 必须已经存在。
    let outputsAtFinalize = -1
    const realFinalize = tools.store.finalize.bind(tools.store)
    ;(tools.store as unknown as { finalize: typeof realFinalize }).finalize = async (...args: Parameters<typeof realFinalize>) => {
      outputsAtFinalize = (await itemsOf(tools.store, 'conv-1')).filter((item) => item.type === 'function_call_output').length
      return realFinalize(...args)
    }

    await tools.hub.start('run-1', '第一问', { id: 'u1', name: 'alice' }, taskStuckInTool(tools, 'cancelled')('run-1'), { conversationId: 'conv-1' })
    await tools.hub.shutdown(5000)

    expect(outputsAtFinalize).toBe(1)
    // 判据 2 的「读库立刻能看到」：终态落库之后马上读，不等任何轮询。
    expect((await tools.store.get('run-1'))?.status).toBe('Cancelled')
    const outputs = (await itemsOf(tools.store, 'conv-1')).filter((item) => item.type === 'function_call_output')
    expect(outputs).toHaveLength(1)
    expect(outputs[0]?.call_id).toBe('call-stuck')
    expect(outputs[0]?.payload).toMatchObject({
      output: '{"ok":false,"code":"RUN_CANCELLED"}',
      is_error: true,
      code: 'RUN_CANCELLED',
    })

    // 幂等：再跑一次收口不多出条目（先查再写，不靠唯一索引抛错兜）。
    expect(await tools.store.closeDanglingCalls({ conversationId: 'conv-1', runId: 'run-1', output: '{}', code: 'RUN_CANCELLED' })).toEqual([])
    expect((await itemsOf(tools.store, 'conv-1')).filter((item) => item.type === 'function_call_output')).toHaveLength(1)
  })

  it('failed: the output says RUN_FAILED but the item carries no cancellation code', async () => {
    const tools = toolkit()
    await tools.store.createConversationWithSystem(conversation('conv-1'), {
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })

    await tools.hub.start('run-1', '第一问', { id: 'u1', name: 'alice' }, taskStuckInTool(tools, 'failed')('run-1'), { conversationId: 'conv-1' })
    await tools.hub.shutdown(5000)

    expect((await tools.store.get('run-1'))?.status).toBe('Failed')
    const outputs = (await itemsOf(tools.store, 'conv-1')).filter((item) => item.type === 'function_call_output')
    expect(outputs).toHaveLength(1)
    expect(JSON.parse(outputs[0]?.payload.output as string)).toEqual({ ok: false, code: 'RUN_FAILED' })
    expect(outputs[0]?.payload.is_error).toBe(true)
    // 失败的原因在 run 上；条目再挂一个中止码会把「工具报了错」与「没跑完」混成一件事。
    expect(Object.hasOwn(outputs[0]?.payload ?? {}, 'code')).toBe(false)
  })

  it('a completed round leaves a call that really answered untouched', async () => {
    const tools = toolkit()
    await tools.store.createConversationWithSystem(conversation('conv-1'), {
      conversationId: 'conv-1',
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })

    await tools.hub.start('run-1', '第一问', { id: 'u1', name: 'alice' }, taskWithOneTool(tools, 'completed')('run-1'), { conversationId: 'conv-1' })
    await waitFor(async () => (await itemsOf(tools.store, 'conv-1')).some((item) => item.type === 'function_call_output'))
    await tools.hub.shutdown(5000)

    const outputs = (await itemsOf(tools.store, 'conv-1')).filter((item) => item.type === 'function_call_output')
    expect(outputs).toHaveLength(1)
    // 真跑过的调用一个字节都不动：没有中止码，`is_error` 是工具的真实成败。
    expect(Object.hasOwn(outputs[0]?.payload ?? {}, 'code')).toBe(false)
    expect(outputs[0]?.payload.is_error).toBe(false)
  })
})
