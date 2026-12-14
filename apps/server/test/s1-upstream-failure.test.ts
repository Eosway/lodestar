import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import { MemoryAuditSink, ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import { createAgentRunner, type AgentRunnerOptions } from '../src/agent-runner.js'
import type { RequestIdentity } from '../src/identity.js'
import { RunHub, type RunTask } from '../src/run/index.js'
import { classifyUpstreamError } from '../src/run/terminal.js'
import { MemoryRunStore } from '../src/store/index.js'

/**
 * S1：上游模型失败不得落成 `Completed`。
 *
 * 复现的是**生产形状**而不是「抛错」：pi 的 provider 在上游 401/5xx 时**不抛错**，
 * 它把失败记在 assistant 消息上（`stopReason='error'` + `errorMessage`），`prompt()` 正常 resolve。
 * 这个文件里的 `upstreamStream` 就这么造：流里一个事件都不发，`result()` 交回一条带
 * `errorMessage` 的失败消息——与 `openai-completions.js` 在流尾置 `stopReason='error'` 等价。
 */
const identity: RequestIdentity = { actor: { id: 'u1', name: 'alice', permissions: [] } }
const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

const transport: Transport = {
  async request() {
    return { status: 200, data: {} }
  },
}

function assistant(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'], errorMessage?: string): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'fake',
    model: 'fake-model',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    stopReason,
    ...(errorMessage === undefined ? {} : { errorMessage }),
    timestamp: Date.now(),
  } as unknown as AssistantMessage
}

/** 上游失败的生产形状：不抛错，正常结束，失败记在消息上。 */
function upstreamStream(errorMessage: string): StreamFn {
  return ((_model: unknown, _context: unknown) => ({
    async *[Symbol.asyncIterator]() {
      // 上游在第一个字节之前就拒了：流里没有事件，只有最终消息。
    },
    result: async () => assistant([{ type: 'text', text: '' }], 'error', errorMessage),
  })) as unknown as StreamFn
}

/** 正常回一句话的流：用来证明「没失败就别判失败」。 */
function okStream(text: string): StreamFn {
  return ((_model: unknown, _context: unknown) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: 'start', partial: assistant([], 'stop') }
      yield { type: 'text_delta', partial: assistant([{ type: 'text', text }], 'stop'), delta: text }
    },
    result: async () => assistant([{ type: 'text', text }], 'stop'),
  })) as unknown as StreamFn
}

function buildRunner(streamFn: StreamFn, overrides: Partial<AgentRunnerOptions> = {}): (runId: string, identity: RequestIdentity) => RunTask {
  return createAgentRunner({
    registry: new ToolRegistry(),
    createTransport: () => transport,
    audit: new MemoryAuditSink(),
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn,
    systemPrompt: '你是航标',
    ...overrides,
  })
}

async function collectEvents(signal: AbortSignal, runner: (runId: string, identity: RequestIdentity) => RunTask): Promise<SseEnvelope[]> {
  const events: SseEnvelope[] = []
  await runner('run-1', identity)('查报警', (envelope) => events.push(envelope), signal)
  return events
}

async function waitForStatus(store: MemoryRunStore, runId: string, status: string): Promise<void> {
  for (let index = 0; index < 400; index += 1) {
    if ((await store.get(runId))?.status === status) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待状态超时：${status}`)
}

describe('classifyUpstreamError', () => {
  it('maps the provider text onto the disposal categories operators act on', () => {
    expect(classifyUpstreamError('401 Unauthorized: invalid api key')).toBe('UPSTREAM_UNAUTHORIZED')
    expect(classifyUpstreamError('403 Forbidden: model not allowed')).toBe('UPSTREAM_UNAUTHORIZED')
    expect(classifyUpstreamError('429 Too Many Requests')).toBe('RATE_LIMITED')
    expect(classifyUpstreamError('502 Bad Gateway')).toBe('UPSTREAM_UNAVAILABLE')
    expect(classifyUpstreamError('503 Service Unavailable')).toBe('UPSTREAM_UNAVAILABLE')
    expect(classifyUpstreamError('connect ECONNREFUSED 127.0.0.1:8000')).toBe('UPSTREAM_UNAVAILABLE')
    expect(classifyUpstreamError('fetch failed')).toBe('UPSTREAM_UNAVAILABLE')
    // 业务语义不解析：认不出来的就是 INTERNAL。
    expect(classifyUpstreamError('model produced invalid JSON')).toBe('INTERNAL')
  })
})

describe('an upstream failure that pi does not throw must still fail the run', () => {
  it('J1: a provider error recorded on the message fails the run with UPSTREAM_UNAUTHORIZED and leaks the reason', async () => {
    const runner = buildRunner(upstreamStream('401 Unauthorized: invalid api key'))
    const events = await collectEvents(new AbortController().signal, runner)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'error', 'run.end'])
    // 码按上游语义归类，而不是恒 INTERNAL。
    expect(events[1]?.payload).toMatchObject({ code: 'UPSTREAM_UNAUTHORIZED', retryable: false })
    // pi 的原文必须原样透出：吞掉它，运维就只能看到「INTERNAL」。
    expect(String((events[1]?.payload as { message?: unknown }).message)).toContain('invalid api key')
    expect(events[2]?.payload).toEqual({ status: 'failed' })
  })

  it('J2: a stream that really answered stays Completed', async () => {
    const runner = buildRunner(okStream('A 区没有报警'))
    const events = await collectEvents(new AbortController().signal, runner)

    expect(events.filter((event) => event.type === 'error')).toHaveLength(0)
    expect(events.at(-1)?.payload).toEqual({ status: 'completed' })
  })

  it('J3: the failed round writes no assistant item, and the user turn is still there', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    await store.createConversationWithSystem(
      { id: 'conv-1', actorId: 'u1', createdAt: '2026-12-01T00:00:00.000Z' },
      { conversationId: 'conv-1', runId: null, type: 'system', payload: { content: '你是航标' } }
    )

    const runner = buildRunner(upstreamStream('503 Service Unavailable'))
    await hub.start('run-1', '查报警', { id: 'u1', name: 'alice' }, runner('run-1', identity), { conversationId: 'conv-1' })
    await waitForStatus(store, 'run-1', 'Failed')
    await hub.shutdown(5000)

    const items = await store.items('conv-1')
    expect(items.map((item) => item.type)).toEqual(['system', 'message'])
    expect(items[1]?.role).toBe('user')
    expect(items.some((item) => item.role === 'assistant')).toBe(false)
    expect((await store.get('run-1'))?.errorCode).toBe('UPSTREAM_UNAVAILABLE')
  })

  it('J4: an unreachable gateway is classified as UPSTREAM_UNAVAILABLE, mechanically', async () => {
    // 卡面允许跳过真网关用例，但要求给出机械验证方式：这里直接让 pi 的 streamFn 去打一个
    // 没人监听的端口，再看它交回的 `errorMessage` 被归类成什么。不起服务、不依赖外网。
    const { createModelService } = await import('../src/model.js')
    const service = createModelService({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', modelId: 'demo-model', maxTokens: 64 })
    let errorMessage: string | undefined
    try {
      const stream = service.streamFn(
        service.model,
        { messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] } as never,
        {}
      ) as AsyncIterable<unknown> & {
        result?: () => Promise<AssistantMessage>
      }
      for await (const _event of stream) {
        // 事件无关紧要：只等它收尾。
        void _event
      }
      errorMessage = (await stream.result?.())?.errorMessage
    } catch (error) {
      // 连接层直接抛也算：归类看的就是文本。
      errorMessage = error instanceof Error ? error.message : String(error)
    }
    expect(errorMessage).toBeDefined()
    expect(classifyUpstreamError(String(errorMessage))).toBe('UPSTREAM_UNAVAILABLE')
  })
})
