import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import { MemoryAuditSink, ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it, vi } from 'vitest'

import { createAgentRunner, type AgentRunnerOptions } from '../src/agent-runner.js'
import { resolveRunStatus, resolveTerminalOutcome } from '../src/run/terminal.js'
import type { RequestIdentity } from '../src/identity.js'
import { RunHub, type RunTask } from '../src/run/index.js'
import { MemoryRunStore, type RunRecord } from '../src/store/index.js'

describe('resolveRunStatus', () => {
  it('counts as done when no tool was called', () => {
    expect(resolveRunStatus(0, 0)).toBe('completed')
  })

  it('counts as failed when every tool call failed', () => {
    expect(resolveRunStatus(1, 0)).toBe('failed')
    expect(resolveRunStatus(3, 0)).toBe('failed')
  })

  it('counts as done after any successful call', () => {
    expect(resolveRunStatus(2, 1)).toBe('completed')
    expect(resolveRunStatus(3, 3)).toBe('completed')
  })
})

describe('resolveTerminalOutcome', () => {
  it('the abort reason outranks call statistics: a cancel stays cancelled even after successful calls', () => {
    expect(resolveTerminalOutcome({ aborted: true, reason: 'cancelled', attempted: 2, succeeded: 2 })).toEqual({
      status: 'cancelled',
      reason: 'user_cancelled',
    })
  })

  it('a rejected confirmation and an expired one are cancellations with their own reason word', () => {
    expect(resolveTerminalOutcome({ aborted: true, reason: 'user_rejected', attempted: 1, succeeded: 1 })).toEqual({
      status: 'cancelled',
      reason: 'user_rejected',
    })
    expect(resolveTerminalOutcome({ aborted: true, reason: 'confirmation_expired', attempted: 0, succeeded: 0 })).toEqual({
      status: 'cancelled',
      reason: 'confirmation_expired',
    })
  })

  it('a timeout fails with TIMEOUT', () => {
    expect(resolveTerminalOutcome({ aborted: true, reason: 'timeout', attempted: 1, succeeded: 1 })).toEqual({
      status: 'failed',
      error: { code: 'TIMEOUT', message: '运行超时，已终止' },
    })
  })

  it('any other abort reason fails', () => {
    expect(resolveTerminalOutcome({ aborted: true, reason: 'shutdown', attempted: 0, succeeded: 0 })).toEqual({
      status: 'failed',
      error: { code: 'INTERNAL', message: '运行被中止：shutdown' },
    })
    expect(resolveTerminalOutcome({ aborted: true, reason: undefined, attempted: 0, succeeded: 0 })).toEqual({
      status: 'failed',
      error: { code: 'INTERNAL', message: '运行被中止' },
    })
  })

  it('an abort that also carries an error still settles on the abort reason', () => {
    expect(resolveTerminalOutcome({ aborted: true, reason: 'cancelled', attempted: 0, succeeded: 0, error: new Error('boom') })).toEqual({
      status: 'cancelled',
      reason: 'user_cancelled',
    })
  })

  it('without abort the call statistics decide', () => {
    expect(resolveTerminalOutcome({ aborted: false, attempted: 0, succeeded: 0 })).toEqual({ status: 'completed' })
    expect(resolveTerminalOutcome({ aborted: false, attempted: 1, succeeded: 0 })).toEqual({ status: 'failed' })
    expect(resolveTerminalOutcome({ aborted: false, attempted: 2, succeeded: 1 })).toEqual({ status: 'completed' })
    // 没有原因就不该有 `reason` 这个键：`toEqual` 看不见 `reason: undefined`，只能查键明说。
    expect('reason' in resolveTerminalOutcome({ aborted: false, attempted: 0, succeeded: 0 })).toBe(false)
    expect('reason' in resolveTerminalOutcome({ aborted: true, reason: 'timeout', attempted: 1, succeeded: 1 })).toBe(false)
  })

  it('without abort but with an error it fails and carries the message', () => {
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

/**
 * `run.end` 的键必须逐字节可控：`toEqual({status})` 会放过 `{status, reason: undefined}`，
 * 而「多一个空键」对 SSE 客户端就是载荷形状变了。所以这里直接查键。
 */
function runEndKeys(events: SseEnvelope[]): string[] {
  return Object.keys(events.at(-1)?.payload as Record<string, unknown>)
}

describe('agent runner terminal states', () => {
  it('a cancel settles as cancelled even when the prompt resolves normally', async () => {
    const controller = new AbortController()
    controller.abort('cancelled')

    const events = await collect(controller.signal)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'run.end'])
    expect(events.at(-1)?.payload).toEqual({ status: 'cancelled', reason: 'user_cancelled' })
    expect(runEndKeys(events)).toEqual(['status', 'reason'])
  })

  it('a rejected confirmation ends the run as cancelled with reason user_rejected, without an error frame', async () => {
    const controller = new AbortController()
    controller.abort('user_rejected')

    const events = await collect(controller.signal)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'run.end'])
    expect(events.at(-1)?.payload).toEqual({ status: 'cancelled', reason: 'user_rejected' })
    expect(runEndKeys(events)).toEqual(['status', 'reason'])
  })

  it('an expired confirmation ends the run as cancelled with reason confirmation_expired, without an error frame', async () => {
    const controller = new AbortController()
    controller.abort('confirmation_expired')

    const events = await collect(controller.signal)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'run.end'])
    expect(events.at(-1)?.payload).toEqual({ status: 'cancelled', reason: 'confirmation_expired' })
    expect(runEndKeys(events)).toEqual(['status', 'reason'])
  })

  it('a cancel that settles cleanly logs nothing; only abort followed by a throw leaves a trace', async () => {
    const controller = new AbortController()
    controller.abort('cancelled')
    const warn = vi.fn()

    const events = await collect(controller.signal, buildRunner({ logger: { error: vi.fn(), warn } }))

    expect(events.map((event) => event.type)).toEqual(['run.start', 'run.end'])
    expect(warn).not.toHaveBeenCalled()
  })

  it('a timeout emits error{TIMEOUT} before run.end{failed}', async () => {
    const controller = new AbortController()
    controller.abort('timeout')

    const events = await collect(controller.signal)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'error', 'run.end'])
    expect(events[1]?.payload).toEqual({ code: 'TIMEOUT', message: '运行超时，已终止', retryable: false })
    expect(events[2]?.payload).toEqual({ status: 'failed' })
    expect(runEndKeys(events)).toEqual(['status'])
  })

  it('any other abort reason settles as failed', async () => {
    const controller = new AbortController()
    controller.abort('shutdown')

    const events = await collect(controller.signal)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'error', 'run.end'])
    expect(events[1]?.payload).toMatchObject({ code: 'INTERNAL', message: '运行被中止：shutdown' })
    expect(events.at(-1)?.payload).toEqual({ status: 'failed' })
    expect(runEndKeys(events)).toEqual(['status'])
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

describe('the terminal state of an aborted run inside the hub', () => {
  it('after a cancel the store holds Cancelled and the event stream no longer claims completed', async () => {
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
    expect((await store.events('run-1')).filter((event) => event.type === 'run.end').map((event) => event.payload)).toEqual([
      { status: 'cancelled', reason: 'user_cancelled' },
    ])
  })

  it('after a timeout the store holds Failed + TIMEOUT and run.end no longer claims completed', async () => {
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
    expect(Object.keys((await store.events('run-1')).at(-1)?.payload as Record<string, unknown>)).toEqual(['status'])
  })
})
