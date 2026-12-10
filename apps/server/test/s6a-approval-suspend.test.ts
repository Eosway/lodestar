import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import { TERMINAL_STATUSES } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { MemoryAuditSink, ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import { createAgentRunner } from '../src/agent-runner.js'
import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { createApprovalRequester } from '../src/run/approval-requester.js'
import { RunHub } from '../src/run/index.js'
import { MemoryRunStore, SqliteRunStore, type ConversationRecord, type RunStore } from '../src/store/index.js'

/**
 * S6a：到确认处**挂起**而不是等人阻塞答复。
 *
 * 这个文件钉四件事：
 *   1. 需要确认的调用 → 这一轮正常结束（completed）、条目里留一条 `pending` 的 `function_call`、
 *      没有配对的 output、事件流里这一对 `tool.start`/`tool.end` **整对都没有**；
 *   2. 同一会话再提交一轮 → 409 `conversation_busy`（挂起的那一轮虽然已终态，对话仍被占用）；
 *   3. 换个 store 实例读同一个库，pending 还在（挂起状态是条目上的事实，不是内存里的标记）；
 *   4. 不需要确认的工具，事件与条目与加这个能力之前逐条一致。
 */
const SECRET = 's6a-approval-secret'
const RUN_ID = 'run-1'
const CONVERSATION_ID = 'conv-1'

const identity = {
  authorization: 'Bearer alice-token',
  'x-lodestar-user': 'v1;id=u1;u=alice',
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

/** 同一个工具，但没有 `confirmation`：走的是「不需要批」的老路。 */
const plainManifest = { ...closeManifest, confirmation: undefined } as unknown as ToolManifest

const closeBinding: Binding = {
  tool: 'alarm.close',
  request: { type: 'http', method: 'POST', path: '/api/alert/data/close' },
}

const ARGS = { items: [{ alarmId: 'A001' }], handleResult: 'fixed' }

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

/** 第 0 轮要求调用工具；之后每一轮只回一句话（挂起之后不该再走到这里）。 */
function scriptedStream(requests: number[], calls: { index: number; aborted: boolean }[]): StreamFn {
  return ((_model: unknown, _context: unknown, params: { signal?: AbortSignal }) => {
    const index = requests.length
    requests.push(index)
    // 传输层账本：挂起之后 pi 可能仍会问一次模型，但那一次必须拿到**已中止**的 signal。
    calls.push({ index, aborted: params.signal?.aborted === true })
    if (index === 0) {
      return {
        async *[Symbol.asyncIterator]() {
          // 不产流式事件：loop 直接取 `result()`。
        },
        result: async () => assistant([{ type: 'toolCall', id: 'call-1', name: 'alarm.close', arguments: ARGS as never }]),
      }
    }
    return {
      async *[Symbol.asyncIterator]() {
        // 同上。
      },
      result: async () => assistant([{ type: 'text', text: '这一轮本不该发生' }], 'aborted'),
    }
  }) as unknown as StreamFn
}

interface Loop {
  readonly hub: RunHub
  readonly app: FastifyInstance
  readonly store: RunStore
  readonly events: SseEnvelope[]
  readonly modelRequests: number[]
  readonly calls: { index: number; aborted: boolean }[]
  start(): Promise<void>
}

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function createLoop(options: { readonly needsApproval?: boolean } = {}): Promise<Loop> {
  const store = new MemoryRunStore()
  const events: SseEnvelope[] = []
  const modelRequests: number[] = []
  const calls: { index: number; aborted: boolean }[] = []
  const needsApproval = options.needsApproval !== false

  await store.createConversationWithSystem(conversation(CONVERSATION_ID), {
    conversationId: CONVERSATION_ID,
    runId: null,
    type: 'system',
    payload: { content: '你是航标' },
  })

  const hub = new RunHub({
    store,
    confirmations: { ttlMs: 120_000, mint: () => 'stub-token', redactArgs: (args) => args },
    // 与 compose 同一条接线：只有装配方知道哪些工具「可能要批」。
    requiresApproval: (toolName: string) => (needsApproval ? toolName === closeManifest.name : false),
  })

  const transport: Transport = {
    async request() {
      return { status: 200, data: { code: 0, data: { ids: ['A001'] } } }
    },
  }

  const runner = createAgentRunner({
    registry: new ToolRegistry().register({ manifest: needsApproval ? closeManifest : plainManifest, binding: closeBinding }),
    createTransport: () => transport,
    audit: new MemoryAuditSink(),
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn: scriptedStream(modelRequests, calls),
    systemPrompt: '你是航标',
    confirmationSecret: SECRET,
    confirmations: hub,
    // 挂起出口：库里写一条待批条目，再让这一轮停下来。
    approvalRequester: (runId: string) => createApprovalRequester({ store, suspender: hub, runId, approvalTtlMs: 120_000 }),
  })

  const createTask = (runId: string) => (view: Parameters<ReturnType<typeof createAgentRunner>>[1]) => {
    const task = runner(runId, view, { conversationId: CONVERSATION_ID })
    return async (input: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal): Promise<void> =>
      task(
        input,
        (envelope) => {
          events.push(envelope)
          emit(envelope)
        },
        signal
      )
  }

  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: false,
    createTask: (runId, view) => createTask(runId)(view),
  })

  cleanups.push(async () => {
    await hub.shutdown(3000)
    await app.close()
  })

  return {
    hub,
    app,
    store,
    events,
    modelRequests,
    calls,
    start: async () => {
      await hub.start(
        RUN_ID,
        '关闭报警',
        { id: 'u1', name: 'alice' },
        createTask(RUN_ID)({ actor: { id: 'u1', name: 'alice', permissions: ['alarm:close'] } }),
        {
          conversationId: CONVERSATION_ID,
        }
      )
    },
  }
}

function conversation(id: string): ConversationRecord {
  return { id, actorId: 'u1', createdAt: '2026-12-01T00:00:00.000Z' }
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

describe('a call that needs approval suspends instead of blocking', () => {
  it('judge 1: the round ends completed, the call stays pending, and neither frame of the pair is emitted', async () => {
    const loop = await createLoop()
    await loop.start()

    const run = await waitFor(async () => {
      const current = await loop.store.get(RUN_ID)
      return current !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(current.status) ? current : undefined
    }, 'run 收口')

    const items = await loop.store.items(CONVERSATION_ID)
    const calls = items.filter((item) => item.type === 'function_call')
    const outputs = items.filter((item) => item.type === 'function_call_output')

    expect(run.status).toBe('Completed')
    expect(calls).toHaveLength(1)
    expect(calls[0].call_id).toBe('call-1')
    expect(calls[0].approval_status).toBe('pending')
    expect(typeof calls[0].approval_expires_at).toBe('number')
    // 工具一次都没跑：没有配对的 output，也没有 `tool.end`。
    expect(outputs).toHaveLength(0)
    // 「事件流」以库里那条为准：任务翻出来的 `tool_execution_end` 进不到这里，才算真的滤掉了。
    const streamed = (await loop.store.events(RUN_ID)).map((event) => event.type)
    expect(streamed).not.toContain('tool.end')
    expect(streamed).not.toContain('tool.start')
    // 这一轮仍然是「正常结束」，不是失败或取消。
    expect(loop.events.at(-1)?.type).toBe('run.end')
    expect((loop.events.at(-1)?.payload as { status?: string }).status).toBe('completed')
    // 挂起之后 pi 仍可能再要一次模型（循环收尾），但那一次必须拿到已中止的 signal：
    // 「没人再能干活」的证据是 signal，而不是「请求次数为 1」。
    expect(loop.modelRequests[0]).toBe(0)
    expect(loop.calls.slice(1).every((call) => call.aborted)).toBe(true)

    const detail = await loop.app.inject({ method: 'GET', url: `/conversations/${CONVERSATION_ID}`, headers: identity })
    expect(detail.statusCode).toBe(200)
    expect((detail.json() as { conversation?: { pendingApprovalCount?: number } }).conversation?.pendingApprovalCount).toBe(1)
  })

  it('judge 2: the next submission for that conversation is refused with 409 conversation_busy', async () => {
    const loop = await createLoop()
    await loop.start()
    await waitFor(async () => ((await loop.store.pendingApprovalCount(CONVERSATION_ID)) === 1 ? true : undefined), '待批条目')

    const response = await loop.app.inject({
      method: 'POST',
      url: '/runs',
      headers: identity,
      payload: { input: '再来一轮', conversationId: CONVERSATION_ID },
    })

    expect(response.statusCode).toBe(409)
    const body = response.json() as { error?: string; pendingApprovalCount?: number }
    expect(body.error).toBe('conversation_busy')
    expect(body.pendingApprovalCount).toBe(1)
  })

  it('judge 4: the pending call survives into a fresh store instance reading the same database', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lodestar-s6a-'))
    const path = join(directory, 'runs.db')
    cleanups.push(() => {
      try {
        rmSync(directory, { recursive: true, force: true })
      } catch {
        // Windows 上偶发 EPERM：临时目录留给系统清理，不影响断言。
      }
    })

    const first = new SqliteRunStore(path)
    await first.createConversationWithSystem(conversation(CONVERSATION_ID), {
      conversationId: CONVERSATION_ID,
      runId: null,
      type: 'system',
      payload: { content: '你是航标' },
    })
    await first.create({
      id: RUN_ID,
      taskId: RUN_ID,
      ownerId: 'u1',
      ownerName: 'alice',
      status: 'Created',
      input: '关闭报警',
      createdAt: '2026-12-01T00:00:00.000Z',
      conversationId: CONVERSATION_ID,
    })
    await createApprovalRequester({
      store: first,
      suspender: { suspendForApproval: () => true },
      runId: RUN_ID,
      approvalTtlMs: 120_000,
      // 到期时刻由服务端配置算（`now + ttl`），所以把时钟钉住，断言才有确定的数。
      now: () => 1_800_000_000_000,
    }).request({
      toolCallId: 'call-1',
      tool: 'alarm.close',
      riskLevel: 'R2',
      argumentsJson: JSON.stringify(ARGS),
      argsDigest: 'digest',
      expiresAt: 1_800_000_000_000,
    })

    // 锁是「同一时间只允许一个实例写这个库」：要模拟「重启后另起一个实例」，先把前一个关掉。
    first.close()

    const second = new SqliteRunStore(path)
    cleanups.push(() => second.close())

    expect(await second.pendingApprovalCount(CONVERSATION_ID)).toBe(1)
    const [pending] = (await second.items(CONVERSATION_ID)).filter((item) => item.type === 'function_call')
    expect(pending.call_id).toBe('call-1')
    expect(pending.approval_status).toBe('pending')
    expect(pending.approval_expires_at).toBe(1_800_000_120_000)
  })

  it('a call that needs no approval behaves exactly as before', async () => {
    const loop = await createLoop({ needsApproval: false })
    await loop.start()

    await waitFor(async () => {
      const current = await loop.store.get(RUN_ID)
      return current !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(current.status) ? current : undefined
    }, 'run 收口')

    const types = loop.events.map((event) => event.type)
    // 不需要批的工具：开始帧没有被压住，这一对照常出门。
    expect(types).toContain('tool.start')
    expect(types).toContain('tool.end')
    expect(types.indexOf('tool.start')).toBeLessThan(types.indexOf('tool.end'))

    // 这个 loop 没接条目队列（条目写不写与挂起无关），所以只钉事件流与「没有挂起任何东西」。
    expect(await loop.store.pendingApprovalCount(CONVERSATION_ID)).toBe(0)
    const streamed = (await loop.store.events(RUN_ID)).map((event) => event.type)
    expect(streamed).toContain('tool.start')
    expect(streamed).toContain('tool.end')
  })
})
