import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import { MemoryAuditSink, ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it, vi } from 'vitest'

import { createAgentRunner, resolveRunStatus, resolveTerminalOutcome, type AgentRunnerOptions } from '../src/agent-runner.js'
import type { RequestIdentity } from '../src/identity.js'
import { RunHub, type RunTask } from '../src/run-hub.js'
import { MemoryRunStore, type RunRecord } from '../src/store/index.js'

describe('resolveRunStatus', () => {
  it('没有工具调用时视为完成', () => {
    expect(resolveRunStatus(0, 0)).toBe('completed')
  })

  it('工具调用全部失败时判为失败', () => {
    expect(resolveRunStatus(1, 0)).toBe('failed')
    expect(resolveRunStatus(3, 0)).toBe('failed')
  })

  it('有任意一次成功后视为完成', () => {
    expect(resolveRunStatus(2, 1)).toBe('completed')
    expect(resolveRunStatus(3, 3)).toBe('completed')
  })
})

describe('resolveTerminalOutcome', () => {
  it('中止原因优先于调用统计：取消即使有过成功调用也是 cancelled', () => {
    expect(resolveTerminalOutcome({ aborted: true, reason: 'cancelled', attempted: 2, succeeded: 2 })).toEqual({ status: 'cancelled' })
  })

  it('超时判为失败并附 TIMEOUT', () => {
    expect(resolveTerminalOutcome({ aborted: true, reason: 'timeout', attempted: 1, succeeded: 1 })).toEqual({
      status: 'failed',
      error: { code: 'TIMEOUT', message: '运行超时，已终止' },
    })
  })

  it('其它中止原因判为失败', () => {
    expect(resolveTerminalOutcome({ aborted: true, reason: 'shutdown', attempted: 0, succeeded: 0 })).toEqual({
      status: 'failed',
      error: { code: 'INTERNAL', message: '运行被中止：shutdown' },
    })
    expect(resolveTerminalOutcome({ aborted: true, reason: undefined, attempted: 0, succeeded: 0 })).toEqual({
      status: 'failed',
      error: { code: 'INTERNAL', message: '运行被中止' },
    })
  })

  it('中止同时有异常时仍按中止原因收口', () => {
    expect(resolveTerminalOutcome({ aborted: true, reason: 'cancelled', attempted: 0, succeeded: 0, error: new Error('boom') })).toEqual({
      status: 'cancelled',
    })
  })

  it('未中止时沿用调用统计', () => {
    expect(resolveTerminalOutcome({ aborted: false, attempted: 0, succeeded: 0 })).toEqual({ status: 'completed' })
    expect(resolveTerminalOutcome({ aborted: false, attempted: 1, succeeded: 0 })).toEqual({ status: 'failed' })
    expect(resolveTerminalOutcome({ aborted: false, attempted: 2, succeeded: 1 })).toEqual({ status: 'completed' })
  })

  it('未中止但有异常时判为失败并带上错误信息', () => {
    expect(resolveTerminalOutcome({ aborted: false, attempted: 0, succeeded: 0, error: new Error('boom') })).toEqual({
      status: 'failed',
      error: { code: 'INTERNAL', message: 'boom' },
    })
  })
})

const identity: RequestIdentity = { actor: { id: 'u1', name: 'alice', permissions: [] } }

const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

const transport: Transport = {
  async request() {
    return { status: 200, data: {} }
  },
}

/**
 * 模型调用恒抛错：pi 会把异常收进失败消息并让 `prompt()` 正常 resolve，
 * 正好复现「中止之后 prompt 也是正常 resolve」这条形态。
 */
const failingStream = (() => {
  throw new Error('模型调用已中止')
}) as unknown as StreamFn

function buildRunner(overrides: Partial<AgentRunnerOptions> = {}): (runId: string, identity: RequestIdentity) => RunTask {
  return createAgentRunner({
    registry: new ToolRegistry(),
    createTransport: () => transport,
    audit: new MemoryAuditSink(),
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn: failingStream,
    systemPrompt: '你是航标',
    ...overrides,
  })
}

async function collect(signal: AbortSignal, runner = buildRunner()): Promise<SseEnvelope[]> {
  const events: SseEnvelope[] = []
  await runner('run-1', identity)('查报警', (envelope) => events.push(envelope), signal)
  return events
}

describe('agent runner 的终态', () => {
  it('取消时即使 prompt 正常 resolve 也收口成 cancelled', async () => {
    const controller = new AbortController()
    controller.abort('cancelled')

    const events = await collect(controller.signal)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'run.end'])
    expect(events.at(-1)?.payload).toEqual({ status: 'cancelled' })
  })

  it('正常收口的取消不刷日志：只有「中止后又抛错」那一支才留痕', async () => {
    const controller = new AbortController()
    controller.abort('cancelled')
    const warn = vi.fn()

    const events = await collect(controller.signal, buildRunner({ logger: { error: vi.fn(), warn } }))

    expect(events.map((event) => event.type)).toEqual(['run.start', 'run.end'])
    expect(warn).not.toHaveBeenCalled()
  })

  it('超时时先发 error{TIMEOUT} 再发 run.end{failed}', async () => {
    const controller = new AbortController()
    controller.abort('timeout')

    const events = await collect(controller.signal)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'error', 'run.end'])
    expect(events[1]?.payload).toEqual({ code: 'TIMEOUT', message: '运行超时，已终止', retryable: false })
    expect(events[2]?.payload).toEqual({ status: 'failed' })
  })

  it('其它中止原因收口成 failed', async () => {
    const controller = new AbortController()
    controller.abort('shutdown')

    const events = await collect(controller.signal)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'error', 'run.end'])
    expect(events[1]?.payload).toMatchObject({ code: 'INTERNAL', message: '运行被中止：shutdown' })
    expect(events.at(-1)?.payload).toEqual({ status: 'failed' })
  })
})

async function waitForStatus(store: MemoryRunStore, runId: string, status: RunRecord['status']): Promise<RunRecord> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const run = await store.get(runId)
    if (run?.status === status) return run
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待状态超时：${status}`)
}

describe('被中止的 run 在 hub 里的终态', () => {
  it('取消后库里落 Cancelled，事件流不再宣称 completed', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    const runner = buildRunner()
    // 先把取消送达（hub 只在自己的 controller 上 abort），再让 runner 真正开跑。
    const task: RunTask = async (input, emit, signal) => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      return runner('run-1', identity)(input, emit, signal)
    }

    await hub.start('run-1', '查报警', { id: 'u1', name: 'alice' }, task)
    expect(await hub.cancel('run-1', 'u1')).toBe('accepted')

    const run = await waitForStatus(store, 'run-1', 'Cancelled')
    expect(run.errorCode).toBeUndefined()
    expect((await store.events('run-1')).filter((event) => event.type === 'run.end').map((event) => event.payload)).toEqual([{ status: 'cancelled' }])
  })

  it('超时后库里落 Failed + TIMEOUT，run.end 不再宣称 completed', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    const runner = buildRunner()
    const task: RunTask = async (input, emit, signal) => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return runner('run-1', identity)(input, emit, signal)
    }

    await hub.start('run-1', '查报警', { id: 'u1', name: 'alice' }, task, { timeoutMs: 5 })

    const run = await waitForStatus(store, 'run-1', 'Failed')
    expect(run.errorCode).toBe('TIMEOUT')
    const types = (await store.events('run-1')).map((event) => event.type)
    expect(types).toContain('error')
    expect((await store.events('run-1')).at(-1)?.payload).toEqual({ status: 'failed' })
  })
})
