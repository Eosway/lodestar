import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import type { AuditEvent, Transport } from '@eosway/lodestar-runtime'
import type { ErrorCode, Item } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'

import { ToolRegistry } from '@eosway/lodestar-runtime'
import { createAgentRunner } from '../src/agent-runner.js'
import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver, type RequestIdentity } from '../src/identity.js'
import { createApprovalRequester } from '../src/run/approval-requester.js'
import { loadConversationItems } from '../src/run/items-source.js'
import { RunHub } from '../src/run/index.js'
import { RunStoreAuditSink, type AuditOutcomeHook } from '../src/store-audit.js'
import { createItemsRecorder } from '../src/store/items-recorder.js'
import { MemoryRunStore } from '../src/store/index.js'

/**
 * K1：`code` 要写进 `function_call_output.payload` 的**顶层**。
 *
 * 面板只读顶层（`lodestar-vue` 不解析 `payload.output` 那个 JSON 字符串），而服务端一直
 * 把码编在 `output` 内部。`is_error` 只说得出「失败了」，说不出「人驳回的」还是「工具自己
 * 抛的」——两种在界面上该有不同处置。
 */
const CONVERSATION_ID = 'conv-k1'
const RUN_ID = 'run-k1'

async function seed(): Promise<{ store: MemoryRunStore; recorder: ReturnType<typeof createItemsRecorder>; sink: RunStoreAuditSink; call: { id: string } }> {
  const store = new MemoryRunStore()
  await store.createConversationWithSystem(
    { id: CONVERSATION_ID, actorId: 'u1', createdAt: '2026-12-01T00:00:00.000Z' },
    { conversationId: CONVERSATION_ID, runId: null, type: 'system', payload: { content: '你是航标' } }
  )
  await store.create({ id: RUN_ID, actorId: 'u1', status: 'Running', createdAt: '2026-12-01T00:00:00.000Z', conversationId: CONVERSATION_ID })
  const recorder = createItemsRecorder({ store })
  // 审计 → 记录器这条链必须真走：`code` 就是从这条链进来的，直接调 `noteOutcome` 会把
  // 「hook 忘了传第四个参数」这种事故整片藏起来。
  const call = { id: '' }
  const sink = new RunStoreAuditSink(store, { toolCallIdOf: () => call.id }, (runId, toolCallId, ok, code) => recorder.noteOutcome(runId, toolCallId, ok, code))
  return { store, recorder, sink, call }
}

/** 条目写入是异步入队的：轮询到那条 output 落地为止。 */
async function waitForOutput(store: MemoryRunStore, callId: string): Promise<Item> {
  for (let index = 0; index < 400; index += 1) {
    const found = (await store.items(CONVERSATION_ID)).find((item) => item.type === 'function_call_output' && item.call_id === callId)
    if (found !== undefined) return found
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待条目超时：${callId}`)
}

/** 走完一次调用的两条录入：先 `function_call`，审计给出成败与码，再写正文。 */
async function recordCall(
  context: Awaited<ReturnType<typeof seed>>,
  callId: string,
  outcome: { ok: boolean; code?: ErrorCode }
): Promise<Record<string, unknown>> {
  const { recorder, store, sink, call } = context
  call.id = callId
  recorder.toolCall(RUN_ID).recordToolCall(callId, 'alarm.close', '{"items":[]}')
  // 成败与码**只**经审计进来：与生产同一条路。
  await sink.write(auditEvent({ ok: outcome.ok, ...(outcome.code === undefined ? {} : { code: outcome.code }) }))
  recorder.toolResult(RUN_ID).recordModelVisibleText(callId, '{"ok":false,"code":"USER_REJECTED"}', 33, false)
  const item = await waitForOutput(store, callId)
  return item.payload as Record<string, unknown>
}

describe('the audit hook carries the error code', () => {
  it('the sink hands the fourth argument over after the invocation row is written', async () => {
    const store = new MemoryRunStore()
    await store.create({ id: RUN_ID, actorId: 'u1', status: 'Running', createdAt: '2026-12-01T00:00:00.000Z' })
    await seedConversationOnly(store)
    const seen: unknown[][] = []
    const hook: AuditOutcomeHook = (runId, toolCallId, ok, code) => seen.push([runId, toolCallId, ok, code])
    const sink = new RunStoreAuditSink(store, { toolCallIdOf: () => 'call-7' }, hook)

    await sink.write(auditEvent({ ok: false, code: 'USER_REJECTED' }))

    expect(seen).toEqual([[RUN_ID, 'call-7', false, 'USER_REJECTED']])
    // 行也照样写了：码是附加信息，不能顶掉调用记录本身。
    expect((await store.toolInvocations(RUN_ID)).map((invocation) => invocation.code)).toEqual(['USER_REJECTED'])
  })
})

describe('function_call_output payload carries code at the top level', () => {
  it('J1: a rejected call lands code USER_REJECTED with is_error', async () => {
    const context = await seed()

    const payload = await recordCall(context, 'call-reject', { ok: false, code: 'USER_REJECTED' })

    expect(payload.code).toBe('USER_REJECTED')
    expect(payload.is_error).toBe(true)
  })

  it('J2: a successful call has no code key at all (not even undefined)', async () => {
    const context = await seed()

    const payload = await recordCall(context, 'call-ok', { ok: true })

    // `code: undefined` 会让 `Object.hasOwn` 为真，面板就会去读一个空值。
    expect(Object.hasOwn(payload, 'code')).toBe(false)
    expect(payload.is_error).toBe(false)
  })

  it('J3: a failed call whose audit carries no code writes no key either', async () => {
    const context = await seed()

    const payload = await recordCall(context, 'call-failed', { ok: false })

    expect(Object.hasOwn(payload, 'code')).toBe(false)
    expect(payload.is_error).toBe(true)
  })

  it('the draft handed to the store omits the key instead of setting it to undefined', async () => {
    // 为什么单看落库结果不够：两个存储实现都走 JSON（`serializePayload`），而
    // `JSON.stringify({code: undefined})` 会把键吃掉——「省略」与「undefined」在库里长得
    // 一模一样。真正会被面板读到的差异在**交给存储的那一版 payload** 上，所以在这里查键。
    const store = new CapturingStore()
    await store.createConversationWithSystem(
      { id: CONVERSATION_ID, actorId: 'u1', createdAt: '2026-12-01T00:00:00.000Z' },
      { conversationId: CONVERSATION_ID, runId: null, type: 'system', payload: { content: '你是航标' } }
    )
    await store.create({ id: RUN_ID, actorId: 'u1', status: 'Running', createdAt: '2026-12-01T00:00:00.000Z', conversationId: CONVERSATION_ID })
    const recorder = createItemsRecorder({ store })

    recorder.toolCall(RUN_ID).recordToolCall('call-draft', 'alarm.close', '{"items":[]}')
    recorder.noteOutcome(RUN_ID, 'call-draft', true)
    recorder.toolResult(RUN_ID).recordModelVisibleText('call-draft', '{"ok":true}', 11, false)
    await waitForOutput(store, 'call-draft')

    const draft = store.drafts.find((entry) => entry.type === 'function_call_output')
    expect(draft).toBeDefined()
    expect(Object.hasOwn(draft?.payload ?? {}, 'code')).toBe(false)
  })

  it('a tool failure keeps its own code instead of the rejection word', async () => {
    const context = await seed()

    const payload = await recordCall(context, 'call-boom', { ok: false, code: 'INTERNAL' })

    expect(payload.code).toBe('INTERNAL')
    expect(payload.is_error).toBe(true)
  })
})

/** 记账用的存储：把交给 `appendItemDraft` 的 payload 原样留下来。 */
class CapturingStore extends MemoryRunStore {
  readonly drafts: { type: string; payload: Record<string, unknown> }[] = []
  override appendItemDraft(draft: Parameters<MemoryRunStore['appendItemDraft']>[0]): ReturnType<MemoryRunStore['appendItemDraft']> {
    this.drafts.push({ type: draft.type, payload: draft.payload as unknown as Record<string, unknown> })
    return super.appendItemDraft(draft)
  }
}

async function seedConversationOnly(store: MemoryRunStore): Promise<void> {
  await store.createConversationWithSystem(
    { id: CONVERSATION_ID, actorId: 'u1', createdAt: '2026-12-01T00:00:00.000Z' },
    { conversationId: CONVERSATION_ID, runId: null, type: 'system', payload: { content: '你是航标' } }
  )
}

function auditEvent(overrides: { ok: boolean; code?: ErrorCode }): AuditEvent {
  return {
    id: 'inv-1',
    taskId: RUN_ID,
    stepIndex: 1,
    capset: 'alarm',
    capsetVersion: '1.0.0',
    tool: 'alarm.close',
    inputHash: 'hash',
    ok: overrides.ok,
    ...(overrides.code === undefined ? {} : { code: overrides.code }),
    actorId: 'u1',
    actorName: 'alice',
    riskLevel: 'R2',
    at: '2026-12-01T00:00:01.000Z',
    elapsedMs: 12,
  } as unknown as AuditEvent
}

/**
 * 端到端：走真实路由，确认条目流里读得到 `code`（J4），且批准成功那条**没有**这个键。
 *
 * 为什么非端到端不可：驳回的 output 不是 recorder 写的（`run/approval-resume.ts` 直接
 * `store.recordApprovalOutput`），只测 recorder 等于测了另一条路。
 */
const E2E_CONVERSATION_ID = 'conv-k1-e2e'
const E2E_ACTOR = { authorization: 'Bearer t', 'x-lodestar-user': 'v1;id=u1;u=alice', 'x-lodestar-permissions': 'alarm:close' }

describe('the item stream exposes the code end to end', () => {
  it('J4: a rejected call is readable as USER_REJECTED through GET /items', async () => {
    const loop = await createK1Loop()
    try {
      const suspended = await suspendOnce(loop)
      const decided = await loop.decide(suspended.itemId, 'reject')
      expect(decided.statusCode).toBe(202)
      await waitTerminal(loop, decided.runId)

      const response = await loop.app.inject({ method: 'GET', url: `/conversations/${E2E_CONVERSATION_ID}/items`, headers: E2E_ACTOR })
      expect(response.statusCode).toBe(200)
      const body = response.json() as { items: Item[] }
      const output = body.items.find((item) => item.type === 'function_call_output')
      expect(output?.payload).toMatchObject({ is_error: true, code: 'USER_REJECTED' })
    } finally {
      await loop.close()
    }
  })

  it('an approved call that really ran writes no code key', async () => {
    const loop = await createK1Loop()
    try {
      const suspended = await suspendOnce(loop)
      const decided = await loop.decide(suspended.itemId, 'approve')
      expect(decided.statusCode).toBe(202)
      await waitTerminal(loop, decided.runId)

      const output = (await loop.items()).find((item) => item.type === 'function_call_output')
      expect(output?.payload).toMatchObject({ is_error: false })
      expect(Object.hasOwn(output?.payload ?? {}, 'code')).toBe(false)
    } finally {
      await loop.close()
    }
  })
})

interface K1Loop {
  readonly store: MemoryRunStore
  readonly app: FastifyInstance
  start(): Promise<string>
  decide(itemId: string, decision: 'approve' | 'reject'): Promise<{ statusCode: number; runId: string }>
  items(): Promise<Item[]>
  close(): Promise<void>
}

const closeManifest = {
  name: 'alarm.close',
  version: '1.0.0',
  title: '关闭报警',
  description: '把指定报警置为已处置。',
  domain: 'alarm',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  executionPlane: 'backend',
  reversibility: 'compensatable',
  permissions: ['alarm:close'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  semantics: { effect: '关闭报警' },
  confirmation: { required: true, ttlSeconds: 120 },
  idempotency: { required: true },
  timeoutMs: 15000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

const closeBinding: Binding = { tool: 'alarm.close', request: { type: 'http', method: 'POST', path: '/api/alert/data/close' } }

const faModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

function faAssistant(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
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

/** 第一次请求要调用工具；之后每次都只回一句话。 */
function faStream(): StreamFn {
  let calls = 0
  return ((_model: unknown, _context: unknown) => {
    calls += 1
    if (calls === 1) {
      return {
        async *[Symbol.asyncIterator]() {},
        result: async () =>
          faAssistant([{ type: 'toolCall', id: 'call-k1', name: 'alarm.close', arguments: { items: [{ alarmId: 'A001' }] } as never }], 'toolUse'),
      }
    }
    const text = '已经关掉了。'
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'start', partial: faAssistant([], 'stop') }
        yield { type: 'text_delta', partial: faAssistant([{ type: 'text', text }], 'stop'), delta: text }
      },
      result: async () => faAssistant([{ type: 'text', text }], 'stop'),
    }
  }) as unknown as StreamFn
}

async function createK1Loop(): Promise<K1Loop> {
  const store = new MemoryRunStore()
  await store.createConversationWithSystem(
    { id: E2E_CONVERSATION_ID, actorId: 'u1', createdAt: '2026-12-01T00:00:00.000Z' },
    { conversationId: E2E_CONVERSATION_ID, runId: null, type: 'system', payload: { content: '你是航标' } }
  )

  const hub = new RunHub({ store, requiresApproval: (name: string) => name === closeManifest.name })
  const transport: Transport = {
    async request() {
      return { status: 200, data: { code: 0, data: { closed: ['A001'] } } }
    },
  }
  // 与 `assembly/compose.ts` 同一条接线：条目由 items-recorder 写，审计把成败与码交给它。
  const items = createItemsRecorder({ store })
  const runner = createAgentRunner({
    registry: new ToolRegistry().register({ manifest: closeManifest, binding: closeBinding }),
    createTransport: () => transport,
    audit: new RunStoreAuditSink(store, { toolCallIdOf: (runId, stepIndex) => items.toolCallIdOf(runId, stepIndex) }, (runId, toolCallId, ok, code) =>
      items.noteOutcome(runId, toolCallId, ok, code)
    ),
    toolCallRecorder: (runId: string) => items.toolCall(runId),
    toolResultRecorder: (runId: string) => items.toolResult(runId),
    task: { status: 'Running', granularity: 'C2' },
    model: faModel,
    streamFn: faStream(),
    systemPrompt: '你是航标',
    confirmationSecret: 'k1-secret',
    approvalRequester: (runId: string) => createApprovalRequester({ store, suspender: hub, runId, approvalTtlMs: 120_000 }),
    items: { load: (conversationId: string) => loadConversationItems(store, conversationId) },
    approval: { store, secret: 'k1-secret' },
  })
  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: false,
    createTask: (runId, view, taskOptions) => runner(runId, view, taskOptions),
  })
  const actor = { actor: { id: 'u1', name: 'alice', permissions: ['alarm:close'] } } as unknown as RequestIdentity

  let sequence = 0
  return {
    store,
    app,
    start: async () => {
      sequence += 1
      const runId = `run-k1-${sequence}`
      await hub.start(runId, '关闭报警', { id: 'u1', name: 'alice' }, runner(runId, actor, { conversationId: E2E_CONVERSATION_ID }), {
        conversationId: E2E_CONVERSATION_ID,
      })
      return runId
    },
    decide: async (itemId, decision) => {
      const response = await app.inject({
        method: 'POST',
        url: `/conversations/${E2E_CONVERSATION_ID}/items/${itemId}/approval`,
        headers: E2E_ACTOR,
        payload: { decision },
      })
      return { statusCode: response.statusCode, runId: String((response.json() as { runId?: unknown }).runId) }
    },
    items: async () => [...(await store.items(E2E_CONVERSATION_ID))],
    close: async () => {
      await hub.shutdown(3000)
      await app.close()
    },
  }
}

/** 起一轮（必然在工具处挂起），交出那条待批条目。 */
async function suspendOnce(loop: K1Loop): Promise<{ itemId: string }> {
  await loop.start()
  for (let index = 0; index < 400; index += 1) {
    const call = (await loop.store.items(E2E_CONVERSATION_ID)).find((item) => item.type === 'function_call' && item.approval_status === 'pending')
    if (call !== undefined) return { itemId: call.id }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('等待待批条目超时')
}

async function waitTerminal(loop: K1Loop, runId: string): Promise<void> {
  for (let index = 0; index < 600; index += 1) {
    const status = (await loop.store.get(runId))?.status
    if (status !== undefined && status !== 'Running' && status !== 'Verifying') return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待收口超时：${runId}`)
}
