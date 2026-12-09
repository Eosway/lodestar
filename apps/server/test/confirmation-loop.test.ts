import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'

import { MemoryAuditSink, ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import { createAgentRunner } from '../src/agent-runner.js'
import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { RunHub } from '../src/run/index.js'
import { MemoryRunStore, type RunStore } from '../src/store/index.js'
import type { ConfirmationSessions } from '../src/run/confirm-gate.js'

/**
 * 一条**真的** pi 循环上的确认收口：模型由脚本喂，工具执行、确认闸门、事件翻译全走生产代码。
 *
 * 为什么需要它：`confirmation.test.ts` 的 harness 直接调 `runTool`，看不到「工具答完之后
 * pi 还会不会再问一次模型」——而「驳回/到期之后循环真的停了」只能在真循环上观察。
 */
const SECRET = 'confirmation-loop-secret'
const RUN_ID = 'run-1'

const alice = {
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

/**
 * 脚本化模型：第 0 轮要求调用 `alarm.close`，之后每一轮都只是一句话。
 *
 * 它同时是「模型请求账本」：`requests` 里多一条，就说明 pi 又向模型要了一次。
 * 一旦 signal 已中止，就回 `stopReason: 'aborted'`——真 provider 在请求发出前被中止时也是这样。
 */
function scriptedStream(options: {
  readonly requests: number[]
  readonly abortedTurns: number[]
  readonly calls: { index: number; aborted: boolean }[]
}): StreamFn {
  return ((_model: unknown, _context: unknown, params: { signal?: AbortSignal }) => {
    const index = options.requests.length
    options.requests.push(index)
    // 传输层账本：pi 每调一次模型传输，这里记一条「进来时 signal 是否已中止」。
    options.calls.push({ index, aborted: params.signal?.aborted === true })
    if (index === 0) {
      return {
        async *[Symbol.asyncIterator]() {
          // 不产流式事件：loop 走「没有 partial」的分支，直接用 result() 的最终消息。
        },
        result: async () => assistant([{ type: 'toolCall', id: 'call-1', name: 'alarm.close', arguments: ARGS as never }]),
      }
    }
    options.abortedTurns.push(index)
    return {
      async *[Symbol.asyncIterator]() {
        // 同上。
      },
      result: async () => assistant([{ type: 'text', text: '（这一轮本不该发生）' }], 'aborted'),
    }
  }) as unknown as StreamFn
}

interface Loop {
  readonly hub: RunHub
  readonly app: FastifyInstance
  readonly store: RunStore
  /** 模型请求账本：每发一次模型请求，这里多一个序号。 */
  readonly modelRequests: number[]
  /** 第 1 轮及以后（被中止的那些轮）的序号。 */
  readonly abortedTurns: number[]
  /** 传输层账本：每次模型请求进来时 signal 是否已中止。 */
  readonly calls: { index: number; aborted: boolean }[]
  readonly events: SseEnvelope[]
  readonly outbound: unknown[]
  start(): Promise<void>
}

function createLoop(options: { readonly ttlMs?: number; readonly ttlSeconds?: number; readonly sessions?: ConfirmationSessions } = {}): Loop {
  const store = new MemoryRunStore()
  const modelRequests: number[] = []
  const abortedTurns: number[] = []
  const calls: { index: number; aborted: boolean }[] = []
  const events: SseEnvelope[] = []
  const outbound: unknown[] = []

  const hub = new RunHub({
    store,
    confirmations: {
      ttlMs: options.ttlMs,
      mint: () => 'stub-token',
      redactArgs: (args) => args,
    },
  })

  const transport: Transport = {
    async request() {
      outbound.push({ ok: true })
      return { status: 200, data: { code: 0, data: { ids: ['A001'] } } }
    },
  }

  const run = createAgentRunner({
    registry: new ToolRegistry().register({
      manifest:
        options.ttlSeconds === undefined
          ? closeManifest
          : ({ ...closeManifest, confirmation: { required: true, ttlSeconds: options.ttlSeconds } } as unknown as ToolManifest),
      binding: closeBinding,
    }),
    createTransport: () => transport,
    audit: new MemoryAuditSink(),
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn: scriptedStream({ requests: modelRequests, abortedTurns, calls }),
    systemPrompt: '你是航标',
    confirmationSecret: SECRET,
    confirmations: options.sessions ?? hub,
  })

  // 记下所有事件（含序列）：判据 3 要看 run.end 之后有没有别的 run 事件。
  const createTask = (runId: string) => (identity: Parameters<ReturnType<typeof createAgentRunner>>[1]) => {
    const task = run(runId, identity)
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
    createTask: (runId, identity) => createTask(runId)(identity),
  })

  return {
    hub,
    app,
    store,
    modelRequests,
    abortedTurns,
    calls,
    events,
    outbound,
    start: async () => {
      await hub.start(RUN_ID, '关闭报警', { id: 'u1', name: 'alice' }, createTask(RUN_ID)({ actor: { id: 'u1', name: 'alice', permissions: ['alarm:close'] } }))
    },
  }
}

async function waitFor<T>(read: () => T | undefined, missing: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${missing}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('a verdict on a real pi loop', () => {
  it('reject: the tool result keeps the verdict word and the loop stops before another tool call', async () => {
    const loop = createLoop()
    await loop.start()
    const required = await waitFor(() => loop.events.find((event) => event.type === 'confirmation.required'), 'confirmation.required')
    const confirmationId = (required.payload as { confirmationId: string }).confirmationId

    const response = await loop.app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/confirmations/${confirmationId}`,
      headers: alice,
      payload: { decision: 'reject', comment: '参数不对' },
    })
    expect(response.statusCode).toBe(202)
    await loop.hub.shutdown(3000)

    const toolEnd = loop.events.find((event) => event.type === 'tool.end')
    const runEnd = loop.events.at(-1)
    const runEndIndex = loop.events.findIndex((event) => event.type === 'run.end')
    const eventsAfterRunEnd = loop.events.slice(runEndIndex + 1).map((event) => event.type)
    // eslint-disable-next-line no-console -- 交付证据：把真实循环上的码与账本打印出来
    console.log('[loop] tool.end:', JSON.stringify(toolEnd?.payload))
    // eslint-disable-next-line no-console -- 同上
    console.log(
      '[loop] run.end:',
      JSON.stringify(runEnd?.payload),
      'requests:',
      JSON.stringify(loop.modelRequests),
      'abortedTurns:',
      JSON.stringify(loop.abortedTurns),
      'calls:',
      JSON.stringify(loop.calls)
    )

    // eslint-disable-next-line no-console -- 交付证据：判据 3 的账本逐条 type 序列
    console.log('[loop] events:', JSON.stringify(loop.events.map((event) => event.type)))
    expect(toolEnd?.payload).toMatchObject({ ok: false, code: 'CONFIRMATION_REJECTED', reason: 'CONFIRMATION_REJECTED_BY_ACTOR' })
    expect(runEnd?.payload).toEqual({ status: 'cancelled', reason: 'user_rejected' })
    // 循环真的停了：只有一个工具调用，run.end 之后再没有 run 事件。
    expect(loop.events.filter((event) => event.type === 'tool.start')).toHaveLength(1)
    expect(eventsAfterRunEnd).toEqual([])
    expect(loop.outbound).toHaveLength(0)
  })

  it('expiry: the tool result reports the wait ended and the run keeps the expired reason', async () => {
    const loop = createLoop({ ttlMs: 60_000, ttlSeconds: 0.02 })
    await loop.start()
    await waitFor(() => loop.events.find((event) => event.type === 'run.end'), 'run.end')
    await loop.hub.shutdown(3000)

    const toolEnd = loop.events.find((event) => event.type === 'tool.end')
    const runEnd = loop.events.at(-1)
    const runEndIndex = loop.events.findIndex((event) => event.type === 'run.end')
    // eslint-disable-next-line no-console -- 交付证据
    console.log('[loop] expiry tool.end:', JSON.stringify(toolEnd?.payload), 'run.end:', JSON.stringify(runEnd?.payload))

    expect(toolEnd?.payload).toMatchObject({ ok: false, code: 'CONFIRMATION_EXPIRED', reason: 'CONFIRMATION_WAIT_EXPIRED' })
    expect(runEnd?.payload).toEqual({ status: 'cancelled', reason: 'confirmation_expired' })
    expect(loop.events.filter((event) => event.type === 'tool.start')).toHaveLength(1)
    expect(loop.events.slice(runEndIndex + 1)).toEqual([])
    expect(loop.outbound).toHaveLength(0)
  })

  it('cancel: stop() keeps the old code and its own reason', async () => {
    const loop = createLoop()
    await loop.start()
    await waitFor(() => loop.events.find((event) => event.type === 'confirmation.required'), 'confirmation.required')

    expect(await loop.hub.cancel(RUN_ID, 'u1')).toBe('accepted')
    await loop.hub.shutdown(3000)

    const toolEnd = loop.events.find((event) => event.type === 'tool.end')
    const runEnd = loop.events.at(-1)
    // eslint-disable-next-line no-console -- 交付证据
    console.log('[loop] cancel tool.end:', JSON.stringify(toolEnd?.payload), 'run.end:', JSON.stringify(runEnd?.payload))

    expect(toolEnd?.payload).toMatchObject({ ok: false, code: 'CONFIRMATION_CANCELLED', reason: 'CONFIRMATION_CANCELLED_BY_ACTOR' })
    expect(runEnd?.payload).toEqual({ status: 'cancelled', reason: 'user_cancelled' })
    expect(loop.outbound).toHaveLength(0)
  })
  it('an expiry decided by the runtime itself still records the reason, without the hub taking part', async () => {
    // hub 完全不参与这次裁决：没有卡片、没有 confirmation.required，也没有任何显式中止标记。
    // 工具结果是 runtime 自己的 gate 给出的 expired，收口只能靠 tool.end 的码→原因映射。
    const sessions: ConfirmationSessions = {
      async beginConfirmation(request) {
        return {
          confirmationId: 'runtime-only-card',
          stepIndex: request.stepIndex,
          tool: request.tool,
          riskLevel: request.riskLevel,
          argsRedacted: request.args,
          summary: 'runtime 自己等到期',
          expiresAt: new Date(Date.now() + 20).toISOString(),
          wait: new Promise((resolve) => setTimeout(() => resolve({ kind: 'expired' }), 20)),
        }
      },
    }
    const loop = createLoop({ sessions })
    await loop.start()
    await waitFor(() => loop.events.find((event) => event.type === 'run.end'), 'run.end')
    await loop.hub.shutdown(3000)

    const types = loop.events.map((event) => event.type)
    const toolEnd = loop.events.find((event) => event.type === 'tool.end')
    const runEnd = loop.events.at(-1)
    // eslint-disable-next-line no-console -- 交付证据：hub 未参与的到期路径
    console.log('[loop] hub-free expiry:', JSON.stringify(types), JSON.stringify(toolEnd?.payload), JSON.stringify(runEnd?.payload))

    // 这张卡不在 hub 的 pending 里：库里没有它的记录，说明这次裁决 hub 一次都没参与。
    const stored = await loop.store.decideConfirmation('runtime-only-card', 'confirm', new Date().toISOString())
    expect(stored.applied).toBe(false)
    expect(stored.record).toBeUndefined()
    expect(types).toContain('tool.end')
    expect(toolEnd?.payload).toMatchObject({ code: 'CONFIRMATION_EXPIRED', reason: 'CONFIRMATION_WAIT_EXPIRED' })
    expect(runEnd?.payload).toEqual({ status: 'cancelled', reason: 'confirmation_expired' })
  })
})
