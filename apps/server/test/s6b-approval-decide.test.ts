import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { TERMINAL_STATUSES, type SseEnvelope } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { MemoryAuditSink, ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import { createAgentRunner } from '../src/agent-runner.js'
import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver, type RequestIdentity } from '../src/identity.js'
import { createApprovalRequester } from '../src/run/approval-requester.js'
import { loadConversationItems } from '../src/run/items-source.js'
import { RunHub } from '../src/run/index.js'
import { MemoryRunStore, SqliteRunStore, type ConversationRecord, type RunStore } from '../src/store/index.js'

/**
 * S6b：人对一条待批调用拍板 → 建出新的一轮 → 那次调用被续做完。
 *
 * 这个文件钉的是「裁决怎么落地」这条线上的六件事：
 *   1. 批准：新 run 跑完、条目留痕、output 是工具真实结果、事件流这一对齐全；
 *   2. 驳回：output 恰好是 `{"ok":false,"code":"USER_REJECTED"}`，且工具**一次都没执行**；
 *   3. 重复拍板：409，且不会多出第二轮；
 *   4. 越权：拿别人的条目 id 进自己的会话 → 404，且那条条目状态不动；
 *   5. 建 run 那一步失败后重试：条目仍是 pending、只留一条 output；
 *   6. 续做完之后，下一轮请求的 messages 里能看到那条 output。
 */
const SECRET = 's6b-approval-secret'
const CONVERSATION_ID = 'conv-1'
const OTHER_CONVERSATION_ID = 'conv-2'

const alice = {
  authorization: 'Bearer alice-token',
  'x-lodestar-user': 'v1;id=u1;u=alice',
  'x-lodestar-permissions': 'alarm:close',
}

const bob = {
  authorization: 'Bearer bob-token',
  'x-lodestar-user': 'v1;id=u2;u=bob',
  'x-lodestar-permissions': 'alarm:close',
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

const closeBinding: Binding = {
  tool: 'alarm.close',
  request: { type: 'http', method: 'POST', path: '/api/alert/data/close' },
}

const ARGS = { items: [{ alarmId: 'A001' }], handleResult: 'fixed' }
/** 工具真实返回：续做的 output 必须是这一份，不是事件流里的摘要。 */
const TOOL_DATA = { code: 0, data: { closed: ['A001'] } }

const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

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

/** 第一次请求要求调用工具；之后每一次都只回一句话（续做那一轮走的就是这里）。 */
function scriptedStream(contexts: unknown[]): StreamFn {
  return ((_model: unknown, context: unknown, params: { signal?: AbortSignal }) => {
    contexts.push(context)
    const first = contexts.length === 1
    if (first) {
      return {
        async *[Symbol.asyncIterator]() {
          // 不产流式事件：loop 直接取 `result()`。
        },
        result: async () => assistant([{ type: 'toolCall', id: 'call-1', name: 'alarm.close', arguments: ARGS as never }]),
      }
    }
    const reply = params.signal?.aborted === true ? '已中止' : '已经关掉了。'
    return {
      async *[Symbol.asyncIterator]() {
        // 这一轮要真的流一段正文：`run.end` 之后的答复由 `message.delta` 累出来，
        // 不给 delta 的话库里的答复只会是「本轮没有文字答复。」，测不出「模型答了什么」。
        yield { type: 'start', partial: assistant([]) }
        yield { type: 'text_delta', partial: assistant([{ type: 'text', text: reply }]), delta: reply }
      },
      result: async () => assistant([{ type: 'text', text: reply }], 'stop'),
    }
  }) as unknown as StreamFn
}

interface Loop {
  readonly hub: RunHub
  readonly app: FastifyInstance
  readonly store: RunStore
  readonly events: SseEnvelope[]
  readonly contexts: unknown[]
  /** 传输层计数：工具真的被执行了几次。 */
  readonly requests: { count: number }
  start(conversationId: string, actor: RequestIdentity): Promise<string>
  approve(
    conversationId: string,
    itemId: string,
    decision: 'approve' | 'reject',
    headers?: Record<string, string>
  ): Promise<{ statusCode: number; body: Record<string, unknown> }>
}

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function createLoop(target: RunStore = new MemoryRunStore()): Promise<Loop> {
  const store = target
  const events: SseEnvelope[] = []
  const contexts: unknown[] = []
  const requests = { count: 0 }

  await store.createConversationWithSystem(conversation(CONVERSATION_ID, 'u1'), {
    conversationId: CONVERSATION_ID,
    runId: null,
    type: 'system',
    payload: { content: '你是航标' },
  })
  await store.createConversationWithSystem(conversation(OTHER_CONVERSATION_ID, 'u2'), {
    conversationId: OTHER_CONVERSATION_ID,
    runId: null,
    type: 'system',
    payload: { content: '你是航标' },
  })

  const hub = new RunHub({
    store,
    requiresApproval: (toolName: string) => toolName === closeManifest.name,
  })

  const transport: Transport = {
    async request() {
      requests.count += 1
      return { status: 200, data: TOOL_DATA }
    },
  }

  const runner = createAgentRunner({
    registry: new ToolRegistry().register({ manifest: closeManifest, binding: closeBinding }),
    createTransport: () => transport,
    audit: new MemoryAuditSink(),
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn: scriptedStream(contexts),
    systemPrompt: '你是航标',
    confirmationSecret: SECRET,
    approvalRequester: (runId: string) => createApprovalRequester({ store, suspender: hub, runId, approvalTtlMs: 120_000 }),
    // 与 compose 同一条接线：续做那一轮要能把条目读回来，否则模型看到的上下文是空的。
    items: { load: (conversationId: string) => loadConversationItems(store, conversationId) },
    // 续做那一半：库与密钥都由装配方给，runner 自己不读 env。
    approval: { store, secret: SECRET },
  })

  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: false,
    createTask: (runId, view, taskOptions) => runner(runId, view, taskOptions),
  })

  cleanups.push(async () => {
    await hub.shutdown(3000)
    await app.close()
  })

  let sequence = 0
  return {
    hub,
    app,
    store,
    events,
    contexts,
    requests,
    start: async (conversationId: string, actor: RequestIdentity): Promise<string> => {
      sequence += 1
      const runId = `run-${sequence}`
      await hub.start(runId, '关闭报警', { id: actor.actor.id, name: actor.actor.name }, runner(runId, actor, { conversationId }), { conversationId })
      return runId
    },
    approve: async (conversationId, itemId, decision, headers = alice) => {
      const response = await app.inject({
        method: 'POST',
        url: `/conversations/${conversationId}/items/${itemId}/approval`,
        headers,
        payload: { decision },
      })
      return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
    },
  }
}

function conversation(id: string, actorId: string): ConversationRecord {
  return { id, actorId, createdAt: '2026-12-01T00:00:00.000Z' }
}

const actor = (id: string, name: string): RequestIdentity =>
  ({
    actor: { id, name, permissions: ['alarm:close'] },
  }) as unknown as RequestIdentity

async function waitFor<T>(read: () => Promise<T | undefined> | T | undefined, missing: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${missing}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** 跑完第一轮（必然挂起），把那条待批条目交出来。 */
async function suspendOnce(loop: Loop): Promise<{ runId: string; itemId: string; callId: string }> {
  const runId = await loop.start(CONVERSATION_ID, actor('u1', 'alice'))
  await waitFor(async () => ((await loop.store.pendingApprovalCount(CONVERSATION_ID)) === 1 ? true : undefined), '待批条目')
  const call = await waitFor(async () => (await loop.store.items(CONVERSATION_ID)).find((item) => item.type === 'function_call'), 'function_call 条目')
  return { runId, itemId: call.id, callId: call.call_id ?? '' }
}

async function waitTerminal(loop: Loop, runId: string): Promise<void> {
  await waitFor(async () => {
    const run = await loop.store.get(runId)
    return run !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(run.status) ? true : undefined
  }, `run 收口：${runId}`)
}

describe('approving or rejecting a pending call', () => {
  it('judge 1: approve starts a new round that really runs the tool and leaves a matching output', async () => {
    const loop = await createLoop()
    const suspended = await suspendOnce(loop)

    const accepted = await loop.approve(CONVERSATION_ID, suspended.itemId, 'approve')
    expect(accepted.statusCode).toBe(202)
    const newRunId = accepted.body.runId as string
    expect(typeof newRunId).toBe('string')
    expect(newRunId).not.toBe(suspended.runId)

    await waitTerminal(loop, newRunId)
    const run = await loop.store.get(newRunId)
    expect(run?.status).toBe('Completed')

    const items = await loop.store.items(CONVERSATION_ID)
    const call = items.find((item) => item.id === suspended.itemId)
    expect(call?.approval_status).toBe('approved')
    expect(call?.approval_decided_by).toBe('u1')
    expect(typeof call?.approval_decided_at).toBe('number')
    expect(typeof call?.completed_at).toBe('number')

    const outputs = items.filter((item) => item.type === 'function_call_output' && item.call_id === suspended.callId)
    expect(outputs).toHaveLength(1)
    // output 是工具真实结果，不是摘要：`data` 逐键相等。
    expect(JSON.parse(String((outputs[0].payload as { output?: string }).output))).toEqual({ ok: true, data: TOOL_DATA })
    expect((outputs[0].payload as { is_error?: boolean }).is_error).toBe(false)
    // 工具真的跑了一次（批准前那次挂起没有执行过它）。
    expect(loop.requests.count).toBe(1)

    const streamed = (await loop.store.events(newRunId)).map((event) => event.type)
    expect(streamed).toContain('tool.start')
    expect(streamed).toContain('tool.end')
    expect(streamed.indexOf('tool.start')).toBeLessThan(streamed.indexOf('tool.end'))
  })

  it('judge 2: reject writes exactly the refusal result and never executes the tool', async () => {
    const loop = await createLoop()
    const suspended = await suspendOnce(loop)

    const accepted = await loop.approve(CONVERSATION_ID, suspended.itemId, 'reject')
    expect(accepted.statusCode).toBe(202)
    await waitTerminal(loop, accepted.body.runId as string)

    const items = await loop.store.items(CONVERSATION_ID)
    const call = items.find((item) => item.id === suspended.itemId)
    expect(call?.approval_status).toBe('rejected')
    expect(call?.approval_decided_by).toBe('u1')
    expect(typeof call?.approval_decided_at).toBe('number')

    const outputs = items.filter((item) => item.type === 'function_call_output' && item.call_id === suspended.callId)
    expect(outputs).toHaveLength(1)
    expect((outputs[0].payload as { output?: string }).output).toBe('{"ok":false,"code":"USER_REJECTED"}')
    expect((outputs[0].payload as { is_error?: boolean }).is_error).toBe(true)
    expect(loop.requests.count).toBe(0)
  })

  it('judge 7 (D2): a rejected round still settles as completed and its answer is the model reply, not an error', async () => {
    const loop = await createLoop()
    const suspended = await suspendOnce(loop)

    const accepted = await loop.approve(CONVERSATION_ID, suspended.itemId, 'reject')
    expect(accepted.statusCode).toBe(202)
    const newRunId = accepted.body.runId as string
    await waitTerminal(loop, newRunId)

    // 驳回是**预期内的业务结果**：模型拿到 `{"ok":false,"code":"USER_REJECTED"}` 继续答，
    // 于是这一轮既没有失败的调用、也没有失败的原因，终态必须是 Completed。
    const run = await loop.store.get(newRunId)
    expect(run?.status).toBe('Completed')
    expect(run?.errorCode).toBeUndefined()

    const round = (await loop.store.events(newRunId)).filter((event) => event.type === 'run.end')
    expect(round.map((event) => (event.payload as { status?: string }).status)).toEqual(['completed'])

    // 尾部答复是模型的正文，不是 `执行出错（INTERNAL）。`。
    const items = await loop.store.items(CONVERSATION_ID)
    const answer = items.filter((item) => item.type === 'message' && item.role === 'assistant').at(-1)
    const text = String((answer?.payload as { content?: string }).content ?? '')
    expect(text).toContain('已经关掉了。')
    expect(text).not.toContain('执行出错')

    // 库里的驳回结果仍是唯一一条、逐字节就是那一句。
    const outputs = items.filter((item) => item.type === 'function_call_output' && item.call_id === suspended.callId)
    expect(outputs).toHaveLength(1)
    expect((outputs[0].payload as { output?: string }).output).toBe('{"ok":false,"code":"USER_REJECTED"}')
    expect(loop.requests.count).toBe(0)
  })

  it('judge 3: deciding twice is refused and creates no second round', async () => {
    const loop = await createLoop()
    const suspended = await suspendOnce(loop)

    const first = await loop.approve(CONVERSATION_ID, suspended.itemId, 'approve')
    expect(first.statusCode).toBe(202)
    await waitTerminal(loop, first.body.runId as string)

    const second = await loop.approve(CONVERSATION_ID, suspended.itemId, 'approve')
    expect(second.statusCode).toBe(409)
    expect(second.body.error).toBe('approval_already_decided')

    const runs = await loop.store.list({})
    expect(runs.filter((run) => run.triggerItemId === suspended.itemId)).toHaveLength(1)
  })

  it('judge 4: another actor cannot decide on my item, and its state does not move', async () => {
    const loop = await createLoop()
    const suspended = await suspendOnce(loop)

    const response = await loop.approve(OTHER_CONVERSATION_ID, suspended.itemId, 'approve', bob)
    expect(response.statusCode).toBe(404)
    expect(response.body.error).toBe('approval_not_found')

    const items = await loop.store.items(CONVERSATION_ID)
    expect(items.find((item) => item.id === suspended.itemId)?.approval_status).toBe('pending')
    expect(loop.requests.count).toBe(0)
  })

  it('judge 5: a failed create leaves the call pending and a retry still writes exactly one output', async () => {
    const store = new FaultyStore()
    const loop = await createLoop(store)
    const suspended = await suspendOnce(loop)

    store.failNext = true
    const failed = await loop.approve(CONVERSATION_ID, suspended.itemId, 'approve')
    expect(failed.statusCode).toBe(500)

    // 事务回滚：条目仍是 pending，也没有任何 run 被建出来——不会留下「批了但没人执行」的坑。
    const afterFailure = await loop.store.items(CONVERSATION_ID)
    expect(afterFailure.find((item) => item.id === suspended.itemId)?.approval_status).toBe('pending')
    expect((await loop.store.list({})).filter((run) => run.triggerItemId === suspended.itemId)).toHaveLength(0)

    const retry = await loop.approve(CONVERSATION_ID, suspended.itemId, 'approve')
    expect(retry.statusCode).toBe(202)
    await waitTerminal(loop, retry.body.runId as string)

    const items = await loop.store.items(CONVERSATION_ID)
    expect(items.find((item) => item.id === suspended.itemId)?.approval_status).toBe('approved')
    expect(items.filter((item) => item.type === 'function_call_output' && item.call_id === suspended.callId)).toHaveLength(1)
  })

  it('judge 6: the next round sees the resumed output among its messages', async () => {
    const loop = await createLoop()
    const suspended = await suspendOnce(loop)

    const accepted = await loop.approve(CONVERSATION_ID, suspended.itemId, 'approve')
    await waitTerminal(loop, accepted.body.runId as string)

    // 续做那一轮自己就该看见它：挂起那轮会多问一次模型（拿的是已中止的 signal），
    // 所以「最后一次请求」才是续做那一轮的上下文。
    const resumedContext = loop.contexts.at(-1) as { messages?: { role?: string; content?: unknown }[] } | undefined
    const serialized = JSON.stringify(resumedContext?.messages ?? [])
    expect(serialized).toContain('A001')
    expect(serialized).toContain('closed')
  })
})

/**
 * 判据 5 在 sqlite 上的那一半：内存实现用故障注入就能证明「失败不落痕」，可「同一事务」只有
 * 真库能证——把 `runId` 撞到一行已存在的 run 上，INSERT 在主键上失败，整段事务回滚的话
 * 审批列必须回到 pending；拆成两个事务，这一条就红。
 */
describe('judge 5 on sqlite: the decision and the new run are one transaction', () => {
  it('rolls the decision back when the run insert fails, and writes exactly one output on the retry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-s6b-decide-'))
    const store = new SqliteRunStore(join(dir, 'runs.db'))
    const at = new Date().toISOString()

    try {
      await store.createConversationWithSystem(
        { id: CONVERSATION_ID, actorId: 'u1', createdAt: at },
        { conversationId: CONVERSATION_ID, runId: null, type: 'system', payload: { content: '你是航标' } }
      )
      const item = await store.requestApproval({
        conversationId: CONVERSATION_ID,
        runId: 'run-earlier',
        callId: 'call-pending',
        payload: { name: 'alarm.close', arguments: '{"items":[]}' },
        expiresAt: Date.now() + 120_000,
      })

      // 先占住 run id：这一轮注定建不出来。
      await store.create({ id: 'run-taken', actorId: 'u1', status: 'Created', createdAt: at })

      const attempted = await store
        .decideApprovalAndCreateRun({ conversationId: CONVERSATION_ID, itemId: item.id, decision: 'approve', actorId: 'u1', runId: 'run-taken', now: at })
        .then(
          () => 'settled',
          (error: unknown) => (error instanceof Error ? 'threw' : 'threw')
        )
      const afterFailure = (await store.itemById(CONVERSATION_ID, item.id))?.approval_status

      // 换一个新的 run id 重试：条目还在 pending，所以这次真的建得出来。
      const retry = await store.decideApprovalAndCreateRun({
        conversationId: CONVERSATION_ID,
        itemId: item.id,
        decision: 'approve',
        actorId: 'u1',
        runId: 'run-retry',
        now: at,
      })

      const output = {
        conversationId: CONVERSATION_ID,
        runId: 'run-retry',
        itemId: item.id,
        callId: 'call-pending',
        output: '{"ok":true}',
        isError: false,
        completedAt: at,
      }
      await store.recordApprovalOutput(output)
      const again = await store.recordApprovalOutput(output)
      const outputs = (await store.items(CONVERSATION_ID)).filter((entry) => entry.type === 'function_call_output' && entry.call_id === 'call-pending')

      expect({ attempted, afterFailure, retry, again, outputs: outputs.length }).toEqual({
        attempted: 'threw',
        afterFailure: 'pending',
        retry: { outcome: 'created' },
        again: false,
        outputs: 1,
      })
    } finally {
      store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

/** 一次性的 store 故障注入：只让「决定并建 run」这条路失败一次。 */
class FaultyStore extends MemoryRunStore {
  failNext = false

  override async decideApprovalAndCreateRun(
    input: Parameters<MemoryRunStore['decideApprovalAndCreateRun']>[0]
  ): ReturnType<MemoryRunStore['decideApprovalAndCreateRun']> {
    if (this.failNext) {
      this.failNext = false
      throw new Error('注入故障：建 run 失败')
    }
    return super.decideApprovalAndCreateRun(input)
  }
}
