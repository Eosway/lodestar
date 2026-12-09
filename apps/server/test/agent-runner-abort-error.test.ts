import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it, vi } from 'vitest'

import { createAgentRunner } from '../src/agent-runner.js'
import type { RequestIdentity } from '../src/identity.js'
import type { RunHubLogger } from '../src/run/index.js'

/**
 * 把 `createAgent` 换成一个「中止后 `prompt()` 直接抛错」的桩。
 *
 * pi 的真实形态是 abort 之后 `prompt()` 正常 resolve（异常被收进失败消息），本包另一个
 * 用例钉的就是那条路径。这里要钉的是 review/11 的 L5：真出现抛出时，异常不能静默丢弃。
 */
vi.mock('@eosway/lodestar-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eosway/lodestar-runtime')>()
  return {
    ...actual,
    createAgent: () => ({
      subscribe: () => undefined,
      abort: () => undefined,
      prompt: async (): Promise<void> => {
        throw new Error('pi 内部异常：stream 已销毁')
      },
    }),
  }
})

const { MemoryAuditSink, ToolRegistry } = await import('@eosway/lodestar-runtime')

const identity: RequestIdentity = { actor: { id: 'u1', name: 'alice', permissions: [] } }

const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

describe('a prompt that throws after abort', () => {
  it('still settles as cancelled on the abort reason, and exactly one log line records it', async () => {
    const events: SseEnvelope[] = []
    const warn = vi.fn()
    const error = vi.fn()
    const logger: RunHubLogger = { error, warn }

    const runner = createAgentRunner({
      registry: new ToolRegistry(),
      createTransport: () => ({ request: async () => ({ status: 200, data: {} }) }),
      audit: new MemoryAuditSink(),
      task: { status: 'Running', granularity: 'C2' },
      model: fakeModel,
      streamFn: (() => undefined) as unknown as StreamFn,
      systemPrompt: '你是航标',
      logger,
    })

    const controller = new AbortController()
    controller.abort('cancelled')

    await runner('run-1', identity)('查报警', (envelope) => events.push(envelope), controller.signal)

    // 中止原因优先：不因为抛了异常就变成 failed，也没有 error 事件
    expect(events.map((event) => event.type)).toEqual(['run.start', 'run.end'])
    // 旧断言是 `{ status: 'cancelled' }`：decision 53 之后取消也必须带上来由，
    // 否则客户端分不清「人取消」「人驳回」「确认到期」——三种都落 cancelled。
    expect(events.at(-1)?.payload).toEqual({ status: 'cancelled', reason: 'user_cancelled' })
    // 但异常本身要有痕迹，否则「取消时到底发生了什么」在日志里空着。
    // 键必须是 `err`：pino 只对这个键套错误序列化器（type/message/stack）。
    expect(warn).toHaveBeenCalledTimes(1)
    const logged = warn.mock.calls[0]?.[0] as { err?: unknown } | undefined
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ runId: 'run-1', reason: 'cancelled' })
    expect(logged?.err).toBeInstanceOf(Error)
    expect(logged?.err).toMatchObject({ message: 'pi 内部异常：stream 已销毁' })
    expect(error).not.toHaveBeenCalled()
  })

  it('a throw without abort takes the failure path and logs nothing', async () => {
    const events: SseEnvelope[] = []
    const warn = vi.fn()

    const runner = createAgentRunner({
      registry: new ToolRegistry(),
      createTransport: () => ({ request: async () => ({ status: 200, data: {} }) }),
      audit: new MemoryAuditSink(),
      task: { status: 'Running', granularity: 'C2' },
      model: fakeModel,
      streamFn: (() => undefined) as unknown as StreamFn,
      systemPrompt: '你是航标',
      logger: { error: vi.fn(), warn },
    })

    await runner('run-1', identity)('查报警', (envelope) => events.push(envelope), new AbortController().signal)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'error', 'run.end'])
    expect(events.at(-1)?.payload).toEqual({ status: 'failed' })
    expect(warn).not.toHaveBeenCalled()
  })
})
