import { LodestarError, type LodestarClient, type RunDetail } from '@eosway/lodestar-client/contract'
import type { ErrorCode, SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, watch } from 'vue'

import { createLodestarClient, formatIdentityHeader } from '@eosway/lodestar-vue'
import { LodestarComposer, LodestarMessageList, LodestarToolCard, useLodestarRun, type LodestarProvisionalTerminal } from '../src/index.js'

function envelope(seq: number, type: SseEnvelope['type'], payload: unknown): SseEnvelope {
  return { v: 1, seq, runId: 'run-1', type, at: '2026-11-30T00:00:00.000Z', payload }
}

/** 权威读取的返回值；只填断言用得到的字段。 */
function runDetail(status: TaskStatus, errorCode?: ErrorCode): RunDetail {
  return {
    run: { id: 'run-1', ownerId: 'user-1', status, input: '查报警', createdAt: '2026-11-30T00:00:00.000Z', errorCode },
    archived: false,
    invocations: [],
  }
}

/** 退避重试是 300ms（`RECONCILE_RETRY_DELAY_MS`）：等过它才能断言「读了几次/仍非终态」。 */
const RECONCILE_RETRY_WAIT_MS = 400

/**
 * 断言终态已校正，并顺带钉住 decision 26 的不变式：
 * `authoritative === true` 时 `status` 必须等于 `terminal.status`。
 */
function expectAuthoritative(terminal: unknown, currentStatus?: string) {
  const narrowed = terminal as { authoritative: boolean; status?: string; recordedStatus?: string }
  expect(narrowed.authoritative).toBe(true)
  if (currentStatus !== undefined) expect(currentStatus).toBe(narrowed.status)
  return narrowed as { authoritative: true; status: string; recordedStatus: string }
}

describe('useLodestarRun', () => {
  it('创建 run 并合并消息、工具与导航事件', async () => {
    const onNavigate = vi.fn()
    const events = [
      envelope(1, 'message.delta', { text: '你' }),
      envelope(2, 'message.delta', { text: '好' }),
      envelope(3, 'tool.start', { toolCallId: 'call-1', toolName: 'alarm.query', kind: 'business.query' }),
      envelope(4, 'tool.end', { toolCallId: 'call-1', toolName: 'alarm.query', ok: true, elapsedMs: 12 }),
      envelope(5, 'ui.navigate', { route: 'alarm-detail', params: { id: 'A1' } }),
      envelope(6, 'run.end', { status: 'completed' }),
    ]
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        for (const event of events) options.onEvent(event)
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client, { onNavigate }))!
    await run.start('查报警')
    await flushPromises()

    expect(run.status.value).toBe('completed')
    expect(run.messages.value.map((message) => message.text)).toEqual(['查报警', '你好'])
    expect(run.tools.value).toMatchObject([{ name: 'alarm.query', status: 'ok', elapsedMs: 12 }])
    expect(run.lastEventId.value).toBe('6')
    expect(onNavigate).toHaveBeenCalledWith({ route: 'alarm-detail', params: { id: 'A1' } })
    scope.stop()
  })
})

it('创建期间 stop：中止在飞的请求、状态回到 idle，迟到的 run 被取消且不再订阅', async () => {
  let resolveCreate: (value: { runId: string }) => void = () => {}
  let seenSignal: AbortSignal | undefined
  const subscribeEvents = vi.fn(async () => {})
  const cancelRun = vi.fn(async () => {})
  const createRun = vi.fn(
    (_text: string, options: { signal?: AbortSignal }) =>
      new Promise<{ runId: string }>((resolve) => {
        seenSignal = options.signal
        resolveCreate = resolve
      })
  )
  const findRunByIdempotencyKey = vi.fn(async () => undefined)
  const client = { createRun, cancelRun, subscribeEvents, findRunByIdempotencyKey } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  const pending = run.start('查报警')
  expect(run.status.value).toBe('creating')

  run.stop()
  // 中止真的传到了创建请求上，并且这一轮立刻结算——不是等请求自己放弃。
  expect(seenSignal?.aborted).toBe(true)
  // 回 `idle` 而不是 `stopped`：状态描述的是 run，此刻还没有 runId 可描述。
  // （`stopped` 留给「已经有 run、用户停掉它」那条路径，见下面的 activeRunId 分支。）
  expect(run.status.value).toBe('idle')
  expect(cancelRun).not.toHaveBeenCalled()

  // 响应在中止之后才到：run 已经在服务端落地，必须尽力取消它，且不再订阅事件流。
  resolveCreate({ runId: 'run-1' })
  await pending

  expect(createRun).toHaveBeenCalledTimes(1)
  expect(subscribeEvents).not.toHaveBeenCalled()
  expect(cancelRun).toHaveBeenCalledWith('run-1')
  expect(run.status.value).toBe('idle')
  scope.stop()
})

it('创建阶段中止且没拿到 runId：提交键留住，同文本重发复用同一个键', async () => {
  const keys: (string | undefined)[] = []
  const createRun = vi.fn(async (_text: string, options: { idempotencyKey?: string; signal?: AbortSignal }) => {
    keys.push(options.idempotencyKey)
    if (keys.length === 1) {
      // 模拟「请求已发出、服务端可能已经建了 run，但本地在响应回来前就中止了」。
      await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }))
      throw new LodestarError('ABORTED', '请求已取消')
    }
    return { runId: 'run-1' }
  })
  const findRunByIdempotencyKey = vi.fn(async () => undefined)
  const client = {
    createRun,
    cancelRun: vi.fn(async () => {}),
    subscribeEvents: vi.fn(async () => {}),
    findRunByIdempotencyKey,
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  const first = run.start('查报警')
  await new Promise((resolve) => setTimeout(resolve, 0))
  run.stop()
  await first

  expect(run.status.value).toBe('idle')
  expect(run.error.value).toBeUndefined()

  await run.start('查报警')
  // 同文本重发复用同一个键：服务端按 (actor, key) 把既有的 run 还回来，用户才看得见它。
  expect(keys).toEqual([keys[0], keys[0]])
  expect(run.runId.value).toBe('run-1')
  // 第一次探测查不到（服务端没有这条）：键必须留住，重发才有意义。
  expect(findRunByIdempotencyKey).toHaveBeenCalledTimes(1)
  scope.stop()
})

it('中止且没有 runId：探测到还在跑的 run 就取消它，只查一次', async () => {
  const keys: (string | undefined)[] = []
  const createRun = vi.fn(async (_text: string, options: { idempotencyKey?: string; signal?: AbortSignal }) => {
    keys.push(options.idempotencyKey)
    await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }))
    throw new LodestarError('ABORTED', '请求已取消')
  })
  const findRunByIdempotencyKey = vi.fn(async () => ({ runId: 'run-9', status: 'Running' as TaskStatus }))
  const cancelRun = vi.fn(async (_runId: string) => {})
  const subscribeEvents = vi.fn(async () => {})
  const client = { createRun, findRunByIdempotencyKey, cancelRun, subscribeEvents } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  const pending = run.start('查报警')
  await new Promise((resolve) => setTimeout(resolve, 0))
  run.stop()
  await pending

  // 探测用的正是这一轮的提交键：键是唯一能把「这次提交」和「服务端的 run」对上的凭据。
  expect(findRunByIdempotencyKey).toHaveBeenCalledTimes(1)
  expect(findRunByIdempotencyKey).toHaveBeenCalledWith(keys[0], expect.objectContaining({ timeoutMs: expect.any(Number) }))
  expect(cancelRun).toHaveBeenCalledTimes(1)
  expect(cancelRun.mock.calls[0]?.[0]).toBe('run-9')
  expect(run.runId.value).toBe('run-9')
  // 停止是明确意图：不写 error。
  expect(run.error.value).toBeUndefined()
  expect(subscribeEvents).not.toHaveBeenCalled()
  scope.stop()
})

it('中止后探测到已终态：记下 runId 供界面显示，不取消', async () => {
  const createRun = vi.fn(async (_text: string, options: { signal?: AbortSignal }) => {
    await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }))
    throw new LodestarError('ABORTED', '请求已取消')
  })
  const findRunByIdempotencyKey = vi.fn(async () => ({ runId: 'run-8', status: 'Completed' as TaskStatus }))
  const cancelRun = vi.fn(async () => {})
  const client = { createRun, findRunByIdempotencyKey, cancelRun, subscribeEvents: vi.fn(async () => {}) } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  const pending = run.start('查报警')
  await new Promise((resolve) => setTimeout(resolve, 0))
  run.stop()
  await pending

  // 把一条已经完成的任务取消掉才是真错：只记下它，让界面说「这条其实已经完成了」。
  expect(cancelRun).not.toHaveBeenCalled()
  expect(run.runId.value).toBe('run-8')
  expect(run.recoveredRunId.value).toBe('run-8')
  expect(run.error.value).toBeUndefined()
  scope.stop()
})

it('中止但已经有 runId：不再探测（停止走既有的 cancelRun 路径）', async () => {
  let release: () => void = () => {}
  const findRunByIdempotencyKey = vi.fn(async () => undefined)
  const cancelRun = vi.fn(async () => {})
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    findRunByIdempotencyKey,
    cancelRun,
    subscribeEvents: vi.fn(async () => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  const pending = run.start('查报警')
  await new Promise((resolve) => setTimeout(resolve, 0))

  run.stop()
  expect(cancelRun).toHaveBeenCalledWith('run-1')
  // 手上已有 runId：探测是多余的请求，一条也不该发。
  expect(findRunByIdempotencyKey).not.toHaveBeenCalled()

  release()
  await pending
  scope.stop()
})

it('探测回来时这一轮已作废：旧 run 只被取消，不覆写本代的 runId 与 recoveredRunId', async () => {
  const keys: (string | undefined)[] = []
  const createRun = vi.fn(async (_text: string, options: { idempotencyKey?: string; signal?: AbortSignal }) => {
    keys.push(options.idempotencyKey)
    if (keys.length === 1) {
      await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }))
      throw new LodestarError('ABORTED', '请求已取消')
    }
    return { runId: 'run-new' }
  })
  // 探测挂住，直到测试放行：要制造的正是「探测在飞时用户又发了一句」。
  let releaseProbe: ((value: { runId: string; status: TaskStatus } | undefined) => void) | undefined
  const findRunByIdempotencyKey = vi.fn(
    () =>
      new Promise<{ runId: string; status: TaskStatus } | undefined>((resolve) => {
        releaseProbe = resolve
      })
  )
  const cancelRun = vi.fn(async (_runId: string) => {})
  const client = {
    createRun,
    findRunByIdempotencyKey,
    cancelRun,
    subscribeEvents: vi.fn(async () => {}),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  const first = run.start('查报警')
  await new Promise((resolve) => setTimeout(resolve, 0))
  run.stop()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(findRunByIdempotencyKey).toHaveBeenCalledTimes(1)

  // 5 秒内重发同一句：新一轮先拿到自己的 runId。
  await run.start('查报警')
  expect(run.runId.value).toBe('run-new')

  // 探测这才回来，说旧 run 还在跑。
  releaseProbe?.({ runId: 'run-old', status: 'Running' })
  await first

  // 旧 run 只按 id 收拾：本代的 runId 不被覆写，recoveredRunId 也不该指向它。
  expect(run.runId.value).toBe('run-new')
  expect(run.recoveredRunId.value).toBeUndefined()
  expect(cancelRun.mock.calls.map((call) => call[0])).toContain('run-old')
  scope.stop()
})

it('快速重发已填上 runId 时，旧一轮的探测仍要发：守卫看本代是否落地，不看共享的 runId', async () => {
  const keys: (string | undefined)[] = []
  const createRun = vi.fn(async (_text: string, options: { idempotencyKey?: string; signal?: AbortSignal }) => {
    keys.push(options.idempotencyKey)
    if (keys.length === 1) {
      // 第一发像真实网络那样「晚一点才失败」：这期间用户已经重发了一轮。
      await new Promise((resolve) => setTimeout(resolve, 20))
      throw new LodestarError('ABORTED', '请求已取消')
    }
    return { runId: 'run-new' }
  })
  const findRunByIdempotencyKey = vi.fn(async () => ({ runId: 'run-old', status: 'Running' as TaskStatus }))
  const cancelRun = vi.fn(async (_runId: string) => {})
  const client = {
    createRun,
    findRunByIdempotencyKey,
    cancelRun,
    subscribeEvents: vi.fn(async () => {}),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  const first = run.start('查报警')
  await new Promise((resolve) => setTimeout(resolve, 0))
  run.stop()
  // 立刻重发：这一轮会在旧一轮失败之前把共享的 `runId` 填成 `run-new`。
  await run.start('查报警')
  expect(run.runId.value).toBe('run-new')

  await first
  // 旧一轮的守卫必须仍然成立，否则那条旧 run 一次都不查、停止也就失去了落点。
  expect(findRunByIdempotencyKey).toHaveBeenCalledTimes(1)
  expect(cancelRun.mock.calls.map((call) => call[0])).toContain('run-old')
  // 探测属于旧一轮：不得把本代的 runId 改掉。
  expect(run.runId.value).toBe('run-new')
  scope.stop()
})

it('正常创建不受影响：不断言取消、状态进入 streaming', async () => {
  const cancelRun = vi.fn(async () => {})
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    cancelRun,
    subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'message.delta', { text: '处理中' }))
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  await run.start('查报警')

  expect(run.runId.value).toBe('run-1')
  expect(client.subscribeEvents).toHaveBeenCalledTimes(1)
  expect(cancelRun).not.toHaveBeenCalled()
  scope.stop()
})

it('stop 收口 streaming 消息与 running 工具', async () => {
  let release: () => void = () => {}
  const cancelRun = vi.fn(async () => {})
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    cancelRun,
    subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'message.delta', { text: '处理中' }))
      options.onEvent(envelope(2, 'tool.start', { toolCallId: 'call-1', toolName: 'alarm.query', kind: 'business.query' }))
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  const pending = run.start('查报警')
  await new Promise((resolve) => setTimeout(resolve, 0))

  run.stop()
  expect(run.status.value).toBe('stopped')
  expect(run.messages.value[1]?.streaming).toBe(false)
  expect(run.tools.value[0]?.status).toBe('cancelled')
  expect(cancelRun).toHaveBeenCalledWith('run-1')

  release()
  await pending
  scope.stop()
})

it('EOF 未收到 run.end 不宣布失败，落 verifying 并问库一次', async () => {
  const getRun = vi.fn().mockResolvedValueOnce(runDetail('Running')).mockResolvedValueOnce(runDetail('Running')).mockResolvedValue(runDetail('Completed'))
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    getRun,
    subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'message.delta', { text: '半截' }))
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  await run.start('查报警')
  await flushPromises()

  // 事件流断了只说明「本地读不到」：不能替服务端宣布失败（它可能已经 Completed）。
  expect(run.status.value).toBe('verifying')
  expect(run.terminal.value).toBeUndefined()
  expect(run.error.value?.code).toBe('STREAM_ERROR')
  expect(run.messages.value[1]?.streaming).toBe(false)
  expect(getRun).toHaveBeenCalledTimes(1)

  // 库里还是 Running：退避重试一次仍非终态，就停在 verifying —— 不退回 failed，也不编一个终态。
  await new Promise((resolve) => setTimeout(resolve, RECONCILE_RETRY_WAIT_MS))
  expect(getRun).toHaveBeenCalledTimes(2)
  expect(run.status.value).toBe('verifying')
  expect(run.terminal.value).toBeUndefined()

  // 没有 run.end 时 `reconcile()` 也必须能再踢一次：它唯一的进入条件就是「连接已断」，
  // 判据坏了（`streamLost` 不置位）这一支就永远出不去，界面会一直停在 verifying。
  await run.reconcile()
  expect(getRun).toHaveBeenCalledTimes(3)
  expect(run.status.value).toBe('completed')
  expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('completed')
  scope.stop()
})

it('EOF 后校正到 Completed：成功收口，且残留工具卡不是红叉', async () => {
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    getRun: vi.fn(async () => runDetail('Completed')),
    subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'tool.start', { toolCallId: 'call-a', toolName: 'alarm.query', kind: 'business.query' }))
      options.onEvent(envelope(2, 'message.delta', { text: '半截' }))
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  await run.start('查报警')
  await flushPromises()

  expect(run.status.value).toBe('completed')
  expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('completed')
  // 连接中断留下的那条 error 是过期信息：库说成功就必须清掉。
  expect(run.error.value).toBeUndefined()
  // 没等到 tool.end 的卡＝状态未知，不许画成失败。
  expect(run.tools.value[0]?.status).toBe('unknown')
  scope.stop()
})

it('订阅抛错且库仍非终态：停在 verifying，不退回 failed', async () => {
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    getRun: vi.fn(async () => runDetail('Running')),
    subscribeEvents: vi.fn(async () => {
      throw new LodestarError('NETWORK_ERROR', '可重试的网络错误', { retryable: true })
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  await run.start('查报警')
  await flushPromises()

  expect(run.status.value).toBe('verifying')
  expect(run.terminal.value).toBeUndefined()
  expect(run.error.value?.code).toBe('NETWORK_ERROR')
  scope.stop()
})

it('run.end 映射 cancelled，并按 toolCallId 匹配并行工具', async () => {
  const events = [
    envelope(1, 'tool.start', { toolCallId: 'call-a', toolName: 'alarm.query', kind: 'business.query' }),
    envelope(2, 'tool.start', { toolCallId: 'call-b', toolName: 'alarm.query', kind: 'business.query' }),
    envelope(3, 'tool.end', { toolCallId: 'call-a', toolName: 'alarm.query', ok: false }),
    envelope(4, 'tool.end', { toolCallId: 'call-b', toolName: 'alarm.query', ok: true }),
    envelope(5, 'run.end', { status: 'cancelled' }),
  ]
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    getRun: vi.fn(async () => runDetail('Cancelled')),
    subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      for (const event of events) options.onEvent(event)
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  await run.start('查报警')
  await flushPromises()

  expect(run.status.value).toBe('cancelled')
  expect(run.tools.value.map((tool) => [tool.toolCallId, tool.status])).toEqual([
    ['call-a', 'error'],
    ['call-b', 'ok'],
  ])
  scope.stop()
})
describe('终态校正：事件是视图，库是权威', () => {
  it('实时 run.end 后读库校正，库值覆盖事件值', async () => {
    const onDivergence = vi.fn()
    const getRun = vi.fn(async () => runDetail('Failed', 'INTERNAL'))
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun,
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'message.delta', { text: '答' }))
        options.onEvent(envelope(2, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client, { onDivergence }))!
    await run.start('查报警')
    await flushPromises()

    expect(getRun).toHaveBeenCalledTimes(1)
    expect(getRun).toHaveBeenCalledWith('run-1', { timeoutMs: 5000 })
    expect(run.status.value).toBe('failed')
    const terminal = expectAuthoritative(run.terminal.value, run.status.value)
    expect(terminal.status).toBe('failed')
    expect(terminal.recordedStatus).toBe('Failed')
    expect(onDivergence).toHaveBeenCalledWith({ runId: 'run-1', eventStatus: 'completed', recordStatus: 'Failed' })
    expect(run.error.value?.code).toBe('INTERNAL')
    scope.stop()
  })

  it('重连补发的 run.end 再次校正，失败过一次也能收敛到库值', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const getRun = vi.fn().mockRejectedValueOnce(new LodestarError('NETWORK_ERROR', '网络断了')).mockResolvedValueOnce(runDetail('Failed'))
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun,
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'message.delta', { text: '答' }))
        options.onEvent(envelope(2, 'run.end', { status: 'completed' }))
        await new Promise((resolve) => setTimeout(resolve, 0))
        // 重连后 run-hub 补发同一条已落库的 run.end
        options.onEvent(envelope(2, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(getRun).toHaveBeenCalledTimes(2)
    expect(run.status.value).toBe('failed')
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('failed')
    warn.mockRestore()
    scope.stop()
  })

  it('读库失败时保留事件视图并标记非权威，reconcile() 可再校正', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const getRun = vi.fn().mockRejectedValueOnce(new LodestarError('UPSTREAM_UNAVAILABLE', '上游 503')).mockResolvedValueOnce(runDetail('Failed'))
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun,
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('查报警')
    await flushPromises()

    // 事件视图保留，但不得当成事实：status 停在 Verifying，终态未被确认
    expect(run.status.value).toBe('verifying')
    const provisional = run.terminal.value as LodestarProvisionalTerminal
    expect(provisional).toMatchObject({ authoritative: false, source: 'event', provisionalStatus: 'completed', reason: 'record-unavailable' })
    expect(provisional.readError?.code).toBe('UPSTREAM_UNAVAILABLE')

    await run.reconcile()
    expect(getRun).toHaveBeenCalledTimes(2)
    expect(run.status.value).toBe('failed')
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('failed')
    warn.mockRestore()
    scope.stop()
  })

  it('库与事件一致时校正不改变终态，也不报 divergence', async () => {
    const onDivergence = vi.fn()
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client, { onDivergence }))!
    await run.start('查报警')
    await flushPromises()

    expect(run.status.value).toBe('completed')
    const terminal = expectAuthoritative(run.terminal.value, run.status.value)
    expect(terminal.status).toBe('completed')
    expect(terminal.recordedStatus).toBe('Completed')
    expect(run.terminal.value).toMatchObject({ source: 'record' })
    expect((run.terminal.value as { divergence?: unknown }).divergence).toBeUndefined()
    expect(onDivergence).not.toHaveBeenCalled()
    scope.stop()
  })

  it('首读未见终态时退避重试一次，第二次读到终态即校正，且不报 divergence', async () => {
    const onDivergence = vi.fn()
    const getRun = vi.fn().mockResolvedValueOnce(runDetail('Running')).mockResolvedValueOnce(runDetail('Completed'))
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun,
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client, { onDivergence }))!
    await run.start('查报警')
    await flushPromises()

    // 第一次读到的还是 Running：此时不能宣称任何终态
    expect(run.status.value).toBe('verifying')
    await vi.waitFor(() => expect(getRun).toHaveBeenCalledTimes(2))
    await flushPromises()

    expect(run.status.value).toBe('completed')
    expect(expectAuthoritative(run.terminal.value, run.status.value).recordedStatus).toBe('Completed')
    // 竞态下的「读早了」不是矛盾，不该惊动调用方
    expect(onDivergence).not.toHaveBeenCalled()
    scope.stop()
  })

  it('退避重试后仍非终态则停在 Verifying、标记 record-pending，并停止重试', async () => {
    const onDivergence = vi.fn()
    const getRun = vi.fn(async () => runDetail('Running'))
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun,
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client, { onDivergence }))!
    await run.start('查报警')
    await flushPromises()

    expect(run.status.value).toBe('verifying')
    await vi.waitFor(() => expect(getRun).toHaveBeenCalledTimes(2))
    await flushPromises()

    // 只重试一次：绝不轮询
    expect(getRun).toHaveBeenCalledTimes(2)
    expect(run.status.value).toBe('verifying')
    const provisional = run.terminal.value as LodestarProvisionalTerminal
    expect(provisional).toMatchObject({
      authoritative: false,
      source: 'event',
      provisionalStatus: 'completed',
      reason: 'record-pending',
    })
    expect(onDivergence).not.toHaveBeenCalled()
    scope.stop()
  })

  it('onDivergence 抛错不影响终态收敛', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const onDivergence = vi.fn(() => {
      throw new Error('回调炸了')
    })
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Failed')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client, { onDivergence }))!
    await run.start('查报警')
    await flushPromises()

    expect(run.status.value).toBe('failed')
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('failed')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    scope.stop()
  })

  it('权威记录为 Completed 时清掉事件流里的旧 error，并留下 divergence', async () => {
    const onDivergence = vi.fn()
    const seen: (string | undefined)[] = []
    const holder: { run?: ReturnType<typeof useLodestarRun> } = {}
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'error', { code: 'STEP_LIMIT', message: '步数超限', retryable: false }))
        options.onEvent(envelope(2, 'run.end', { status: 'failed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() =>
      useLodestarRun(client, {
        onDivergence,
        onEvent: (event) => {
          if (event.type === 'run.end') seen.push(holder.run?.error.value?.code)
        },
      })
    )!
    holder.run = run
    await run.start('查报警')
    await flushPromises()

    // 收口时错误确实还在，被库的 Completed 校正后才清掉
    expect(seen).toEqual(['STEP_LIMIT'])
    expect(run.status.value).toBe('completed')
    expect(run.error.value).toBeUndefined()
    expect(onDivergence).toHaveBeenCalledWith({ runId: 'run-1', eventStatus: 'failed', recordStatus: 'Completed' })
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('completed')
    scope.stop()
  })

  it('start() 不等校正请求：读库挂住也不阻塞收口', async () => {
    let releaseGetRun: (detail: RunDetail) => void = () => {}
    const getRun = vi.fn(
      () =>
        new Promise<RunDetail>((resolve) => {
          releaseGetRun = resolve
        })
    )
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun,
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client, { onDivergence: () => {} }))!
    // 若 start() 在等这次 GET，这里会一直挂到 vitest 超时
    await run.start('查报警')

    expect(run.status.value).toBe('verifying')
    expect(run.terminal.value).toMatchObject({ authoritative: false, reason: 'read-in-flight' })

    releaseGetRun(runDetail('Failed'))
    await flushPromises()
    expect(run.status.value).toBe('failed')
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('failed')
    scope.stop()
  })

  it('不变式：terminal 权威的每一刻，status 都等于 terminal.status', async () => {
    const violations: string[] = []
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Failed', 'INTERNAL')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'message.delta', { text: '答' }))
        options.onEvent(envelope(2, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client, { onDivergence: () => {} }))!
    // sync 采样：终态与 status 的每一次变化都要过一遍不变式，而不是只看最终态
    const stopWatch = watch(
      () => [run.terminal.value, run.status.value] as const,
      ([terminal, current]) => {
        const narrowed = terminal as { authoritative?: boolean; status?: string } | undefined
        if (narrowed?.authoritative === true && narrowed.status !== current) violations.push(`${narrowed.status ?? '?'} != ${current}`)
      },
      { flush: 'sync', immediate: true }
    )

    await run.start('查报警')
    await flushPromises()

    expect(violations).toEqual([])
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('failed')
    stopWatch()
    scope.stop()
  })

  it('连续两次 start：第二轮重新校正，不继承上一轮的权威态', async () => {
    const onDivergence = vi.fn()
    const getRun = vi.fn().mockResolvedValueOnce(runDetail('Completed')).mockResolvedValueOnce(runDetail('Failed', 'INTERNAL'))
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun,
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client, { onDivergence }))!
    await run.start('第一次')
    await flushPromises()
    expect(run.status.value).toBe('completed')

    await run.start('第二次')
    await flushPromises()

    // 第二轮若跳过校正，status 会停在 verifying —— 这正是 L3 所述症状
    expect(getRun).toHaveBeenCalledTimes(2)
    expect(run.status.value).toBe('failed')
    expect(expectAuthoritative(run.terminal.value, run.status.value).recordedStatus).toBe('Failed')
    scope.stop()
  })
})

describe('提交键与无响应重试', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const networkError = () => new LodestarError('NETWORK_ERROR', '请求失败：fetch failed')

  const subscriber = () =>
    vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
    })

  it('没拿到响应时用同一个键重试一次，第二次只用剩余预算', async () => {
    // 真实失败也要耗时：burn 5ms，让「第二次用剩余预算」这条断言有意义（否则两次取到同一个毫秒）。
    const createRun = vi
      .fn()
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        throw networkError()
      })
      .mockResolvedValueOnce({ runId: 'run-1' })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(2)
    const [first, second] = createRun.mock.calls as unknown as [string, { idempotencyKey: string; timeoutMs: number }][]
    expect(second[0]).toBe(first[0])
    expect(second[1].idempotencyKey).toBe(first[1].idempotencyKey)
    expect(first[1].timeoutMs).toBeLessThanOrEqual(20_000)
    expect(second[1].timeoutMs).toBeGreaterThan(0)
    expect(second[1].timeoutMs).toBeLessThan(20_000)
    // 重试成功后按正常路径继续：拿到 runId 并开始订阅（终态校正另有用例覆盖）。
    expect(run.runId.value).toBe('run-1')
    scope.stop()
  })

  it('每条用户消息一个键：两次 start 的键不同', async () => {
    const createRun = vi.fn(async () => ({ runId: 'run-1' }))
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('第一次')
    await run.start('第二次')
    await flushPromises()

    const keys = (createRun.mock.calls as unknown as [string, { idempotencyKey: string }][]).map((call) => call[1].idempotencyKey as string)
    expect(keys).toHaveLength(2)
    expect(keys[0]).not.toBe(keys[1])
    scope.stop()
  })

  it('这一轮已中止时不再重试', async () => {
    const holder: { run?: ReturnType<typeof useLodestarRun> } = {}
    const createRun = vi.fn(async () => {
      holder.run?.stop()
      throw networkError()
    })
    const client = { createRun, cancelRun: vi.fn(async () => {}), subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    holder.run = scope.run(() => useLodestarRun(client))!
    await holder.run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(1)
    // 创建阶段被中止 = 这一轮没有任何 run 落地：界面回空闲，不假装「停掉了一个 run」。
    expect(holder.run.status.value).toBe('idle')
    scope.stop()
  })

  it('有 HTTP 状态的错误不重试', async () => {
    const createRun = vi.fn(async () => {
      throw new LodestarError('INVALID_ARGUMENT', '入参不合法')
    })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(1)
    expect(run.error.value?.code).toBe('INVALID_ARGUMENT')
    scope.stop()
  })

  it('预算耗尽后不再重试', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'))
    const createRun = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 20_001)
      throw networkError()
    })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(1)
    expect(run.status.value).toBe('failed')
    scope.stop()
  })

  it('剩余预算不足 500ms 时不重试（必然超时的第二次请求只是多一条失败）', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'))
    const createRun = vi.fn(async () => {
      // 烧掉 19.6s，只剩 400ms：够不上重试门槛。
      vi.setSystemTime(Date.now() + 19_600)
      throw networkError()
    })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(1)
    expect(run.status.value).toBe('failed')
    scope.stop()
  })

  it('剩余预算刚好够 500ms 时仍然重试', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'))
    const createRun = vi
      .fn()
      .mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 19_400)
        throw networkError()
      })
      .mockResolvedValueOnce({ runId: 'run-1' })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(2)
    scope.stop()
  })

  it('无响应失败后用完全相同的文本再发，复用同一个提交键', async () => {
    const createRun = vi.fn().mockRejectedValueOnce(networkError()).mockRejectedValueOnce(networkError()).mockResolvedValueOnce({ runId: 'run-1' })
    const findRunByIdempotencyKey = vi.fn(async () => undefined)
    const client = { createRun, findRunByIdempotencyKey, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('查报警')
    await flushPromises()
    expect(run.runId.value).toBeUndefined()
    // 探测只属于「用户中止」：无响应失败时没有中止，不该替用户做这个决定。
    expect(findRunByIdempotencyKey).not.toHaveBeenCalled()

    // 用户把同一句重打一遍：键必须与上一轮一致，服务端才会把既有的 run 还回来而不是新建。
    await run.start('查报警')
    await flushPromises()

    const calls = createRun.mock.calls as unknown as [string, { idempotencyKey: string }][]
    expect(calls).toHaveLength(3)
    expect(calls[0][1].idempotencyKey).toBe(calls[2][1].idempotencyKey)
    expect(run.runId.value).toBe('run-1')
    scope.stop()
  })

  it('换成不同的文本就换新键，绝不把旧 run 当新提交返回', async () => {
    const createRun = vi.fn().mockRejectedValueOnce(networkError()).mockRejectedValueOnce(networkError()).mockResolvedValueOnce({ runId: 'run-1' })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('查报警')
    await flushPromises()

    await run.start('查设备')
    await flushPromises()

    const calls = createRun.mock.calls as unknown as [string, { idempotencyKey: string }][]
    expect(calls).toHaveLength(3)
    expect(calls[0][1].idempotencyKey).not.toBe(calls[2][1].idempotencyKey)
    expect(calls[2][0]).toBe('查设备')
    scope.stop()
  })

  it('复用键在拿到 runId 后作废：再来一次同文本也是新提交', async () => {
    const createRun = vi
      .fn()
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce({ runId: 'run-1' })
      .mockResolvedValueOnce({ runId: 'run-2' })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    // 第一轮：两次都无响应，键被留住。
    await run.start('查报警')
    await flushPromises()
    // 第二轮：同文本重发，复用那个键并成功拿到 runId。
    await run.start('查报警')
    await flushPromises()
    expect(run.runId.value).toBe('run-1')
    // 第三轮：同一个句子再来一次——键已随成功作废，这必须是新提交，不能又被去重回 run-1。
    await run.start('查报警')
    await flushPromises()

    const calls = createRun.mock.calls as unknown as [string, { idempotencyKey: string }][]
    expect(calls).toHaveLength(4)
    const [firstKey, retriedKey, reusedKey, freshKey] = calls.map((call) => call[1].idempotencyKey)
    expect(retriedKey).toBe(firstKey)
    expect(reusedKey).toBe(firstKey)
    expect(freshKey).not.toBe(firstKey)
    expect(run.runId.value).toBe('run-2')
    scope.stop()
  })
})

describe('Lodestar components', () => {
  it('Composer 提交非空输入后清空', async () => {
    const wrapper = mount(LodestarComposer)
    await wrapper.find('textarea').setValue('查报警')
    await wrapper.find('form').trigger('submit')

    expect(wrapper.emitted('submit')).toEqual([['查报警']])
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('')
  })

  it('ToolCard 与 MessageList 渲染无样式结构', () => {
    const tool = { id: 'tool-1', name: 'alarm.query', status: 'ok' as const, elapsedMs: 12 }
    const toolWrapper = mount(LodestarToolCard, { props: { tool } })
    expect(toolWrapper.text()).toContain('alarm.query')
    expect(toolWrapper.text()).toContain('12ms')

    const listWrapper = mount(LodestarMessageList, {
      props: {
        messages: [
          { id: 'user-1', role: 'user' as const, text: '查报警' },
          { id: 'assistant-1', role: 'assistant' as const, text: '共 3 条' },
        ],
        tools: [tool],
      },
    })
    expect(listWrapper.text()).toContain('查报警')
    expect(listWrapper.text()).toContain('共 3 条')
    expect(listWrapper.text()).toContain('alarm.query')

    // 状态未知不是失败：文案要中性，`data-status` 也不能被写成 error。
    const unknownWrapper = mount(LodestarToolCard, { props: { tool: { ...tool, status: 'unknown' as const } } })
    expect(unknownWrapper.text()).toContain('状态未知')
    expect(unknownWrapper.attributes('data-status')).toBe('unknown')
  })
})

/** 服务端给的确认载荷长这样；`argsRedacted` 已经脱敏过，客户端不许再动它。 */
function confirmationAt(expiresAt: string, confirmationId = 'cf-1'): Record<string, unknown> {
  return {
    confirmationId,
    stepIndex: 2,
    tool: 'pipe.valve.close',
    riskLevel: 'R2',
    argsRedacted: { pipeId: 'P-9', valve: 'V-3', operator: '***' },
    summary: '关闭 P-9 的 3 号阀门',
    expiresAt,
  }
}

const CONFIRMATION = confirmationAt('2026-12-04T00:10:00.000Z')

function makeClient(
  config: {
    events?: SseEnvelope[]
    /** 模拟真实流：发完事件后挂着不结束，避免走「run.end 前断流」的兜底失败。 */
    hold?: boolean
    confirmRun?: (runId: string, confirmationId: string, input: Record<string, unknown>) => Promise<unknown>
  } = {}
) {
  let sink: ((event: SseEnvelope) => void) | undefined
  const spied = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    getRun: vi.fn(async () => runDetail('Completed')),
    subscribeEvents: vi.fn(async (_runId: string, subscribe: { onEvent: (event: SseEnvelope) => void }) => {
      sink = subscribe.onEvent
      for (const event of config.events ?? []) subscribe.onEvent(event)
      if (config.hold === true) await new Promise<void>(() => {})
    }),
    confirmRun: vi.fn(
      config.confirmRun ??
        (async (_runId: string, _confirmationId: string, input: Record<string, unknown>) => ({
          confirmationId: 'cf-1',
          decision: input.decision,
          expiresAt: CONFIRMATION.expiresAt,
        }))
    ),
    cancelRun: vi.fn(async () => ({ runId: 'run-1', status: 'cancelling' })),
  }
  /** 在流已经打开之后补发一条事件（倒计时/过期这类「中途才到」的用例要用）。 */
  function emit(event: SseEnvelope): void {
    if (sink === undefined) throw new Error('事件流还没打开，不能补发事件')
    sink(event)
  }
  return { client: spied as unknown as LodestarClient, spied, emit }
}

/** 起一条流并等首帧事件落进状态。 */
async function started(client: LodestarClient, hold = false) {
  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  if (hold) void run.start('关阀门')
  else await run.start('关阀门')
  await flushPromises()
  return { run, scope }
}

describe('确认：事件落状态、三个动作、409 静默收敛', () => {
  it('confirmation.required 原样落进 pendingConfirmation，不脱敏、不拼摘要', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    expect(run.pendingConfirmation.value).toEqual(CONFIRMATION)
    // 同一引用：证明本包没有复制/改写 argsRedacted（服务端 redact() 是唯一脱敏点）
    expect(run.pendingConfirmation.value?.argsRedacted).toBe(CONFIRMATION.argsRedacted)
    scope.stop()
  })

  it('三个动作各发对 body：confirm 不带意见，reject 带理由，cancel 只发决策', async () => {
    async function bodyOf(action: (runner: ReturnType<typeof useLodestarRun>) => Promise<unknown>): Promise<unknown> {
      const { client, spied } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
      const { run, scope } = await started(client, true)
      await action(run)
      const call = spied.confirmRun.mock.calls[0]
      expect(call?.[0]).toBe('run-1')
      expect(call?.[1]).toBe('cf-1')
      scope.stop()
      return call?.[2]
    }

    expect(await bodyOf((run) => run.confirm())).toEqual({ decision: 'confirm' })
    expect(await bodyOf((run) => run.reject('参数不对，改小一点'))).toEqual({ decision: 'comment', comment: '参数不对，改小一点' })
    expect(await bodyOf((run) => run.cancel())).toEqual({ decision: 'cancel' })
  })

  it('提交成功后清空挂起项并记下服务端结论', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    const result = await run.confirm()

    expect(result).toEqual({ confirmationId: 'cf-1', decision: 'confirm', origin: 'submitted' })
    expect(run.confirmationResult.value).toEqual(result)
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.error.value).toBeUndefined()
    scope.stop()
  })

  it('409 已决不抛、不写 error，并把服务端的 expired 结论留在 result 里', async () => {
    const { client } = makeClient({
      events: [envelope(1, 'confirmation.required', CONFIRMATION)],
      hold: true,
      confirmRun: async () => {
        throw new LodestarError('confirmation_already_decided', '已经决过了', {
          status: 409,
          details: { error: 'confirmation_already_decided', decision: 'expired' },
        })
      },
    })
    const { run, scope } = await started(client, true)

    const result = await run.confirm()

    expect(result).toEqual({ confirmationId: 'cf-1', decision: 'expired', origin: 'already-decided' })
    // 「已过期」必须是可读出的结论，而不是又弹一次错误：这是 409 与真错误的分界
    expect(run.error.value).toBeUndefined()
    expect(run.pendingConfirmation.value).toBeNull()
    scope.stop()
  })

  it('连点两次：第二次是空操作，不会把同一确认发两遍', async () => {
    const { client, spied } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    await run.confirm()
    await run.confirm()

    expect(spied.confirmRun).toHaveBeenCalledTimes(1)
    expect(run.error.value).toBeUndefined()
    scope.stop()
  })

  it('提意见缺理由时本地拦住，不发请求', async () => {
    const { client, spied } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    const result = await run.reject('   ')

    expect(result).toBeUndefined()
    expect(spied.confirmRun).not.toHaveBeenCalled()
    expect(run.error.value?.code).toBe('invalid_comment')
    expect(run.pendingConfirmation.value).not.toBeNull()
    scope.stop()
  })

  it('下一次工具事件或终态清空挂起项', async () => {
    for (const event of [
      envelope(2, 'tool.start', { toolCallId: 'call-1', toolName: 'pipe.valve.close', kind: 'business.write' }),
      envelope(2, 'tool.end', { toolCallId: 'call-1', toolName: 'pipe.valve.close', ok: true, elapsedMs: 40 }),
      envelope(2, 'run.end', { status: 'completed' }),
    ]) {
      const { client } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION), event] })
      const { run, scope } = await started(client)

      expect(run.pendingConfirmation.value, `收到 ${event.type} 后应清空`).toBeNull()
      scope.stop()
    }
  })
})

describe('确认倒计时：只显示，不判断', () => {
  const START = new Date('2026-12-04T00:00:00.000Z')
  const after = (ms: number) => new Date(START.getTime() + ms).toISOString()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('按 expiresAt 递减；到 0 停在 0，且不清挂起项、不写结论、不调接口', async () => {
    const { client, spied } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(3000)))], hold: true })
    const { run, scope } = await started(client, true)

    expect(run.confirmationRemainingMs.value).toBe(3000)

    vi.advanceTimersByTime(1000)
    expect(run.confirmationRemainingMs.value).toBe(2000)

    vi.advanceTimersByTime(5000)
    expect(run.confirmationRemainingMs.value).toBe(0)
    // 到 0 只是「显示成 0」：收弹窗是服务端 confirmation.expired 的事
    expect(run.pendingConfirmation.value).not.toBeNull()
    expect(run.confirmationResult.value).toBeUndefined()
    expect(spied.confirmRun).not.toHaveBeenCalled()
    // 到 0 即停表，不留悬空 interval
    expect(vi.getTimerCount()).toBe(0)
    scope.stop()
  })

  it('剩余不足一个 tick 时也钳到 0 并停表（不显示负数）', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(500)))], hold: true })
    const { run, scope } = await started(client, true)

    expect(run.confirmationRemainingMs.value).toBe(500)

    vi.advanceTimersByTime(1000)
    // 第一个 tick 就落在到期之后：仍显示 0，而不是 -500
    expect(run.confirmationRemainingMs.value).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(run.pendingConfirmation.value).not.toBeNull()
    scope.stop()
  })

  it('新一轮 confirmation.required 重开计时：按新 expiresAt 重算且只留一条 interval', async () => {
    const { client, emit } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(3000), 'cf-1'))], hold: true })
    const { run, scope } = await started(client, true)

    vi.advanceTimersByTime(1000)
    expect(run.confirmationRemainingMs.value).toBe(2000)

    emit(envelope(2, 'confirmation.required', confirmationAt(after(10_000), 'cf-2')))

    expect(run.pendingConfirmation.value?.confirmationId).toBe('cf-2')
    // 从新记录的 expiresAt 重算（此刻已过 1s，故是 9s），而不是接着上一轮的余量 2s 走
    expect(run.confirmationRemainingMs.value).toBe(9000)
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(1000)
    expect(run.confirmationRemainingMs.value).toBe(8000)
    scope.stop()
  })

  it('stop() 收掉倒计时与挂起项，不留 interval', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(30_000)))], hold: true })
    const { run } = await started(client, true)

    expect(vi.getTimerCount()).toBe(1)
    run.stop()

    expect(vi.getTimerCount()).toBe(0)
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.confirmationRemainingMs.value).toBeNull()
  })

  it('run.end 收掉倒计时，不留 interval', async () => {
    const { client, emit } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(30_000)))], hold: true })
    const { run, scope } = await started(client, true)

    emit(envelope(2, 'run.end', { status: 'completed' }))
    await flushPromises()

    expect(vi.getTimerCount()).toBe(0)
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.confirmationRemainingMs.value).toBeNull()
    scope.stop()
  })

  it('组件卸载（scope 销毁）不留 interval', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(30_000)))], hold: true })
    const { scope } = await started(client, true)

    expect(vi.getTimerCount()).toBe(1)
    scope.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('expiresAt 非法时给 null 且不开表，弹窗照旧挂着', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt('不是时间'))], hold: true })
    const { run, scope } = await started(client, true)

    expect(run.confirmationRemainingMs.value).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(run.pendingConfirmation.value?.confirmationId).toBe('cf-1')
    scope.stop()
  })
})

describe('确认过期事件：只按 id 收当前这一轮', () => {
  const START = new Date('2026-12-04T00:00:00.000Z')
  const after = (ms: number) => new Date(START.getTime() + ms).toISOString()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('id 匹配 → 收弹窗、停表、结论来源为 expired（用户什么都没点）', async () => {
    const { client, emit } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(30_000)))], hold: true })
    const { run, scope } = await started(client, true)

    expect(vi.getTimerCount()).toBe(1)
    emit(envelope(2, 'confirmation.expired', { confirmationId: 'cf-1', stepIndex: 2, tool: 'pipe.valve.close' }))

    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.confirmationRemainingMs.value).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(run.confirmationResult.value).toEqual({ confirmationId: 'cf-1', decision: 'expired', origin: 'expired' })
    // 与 409 already-decided 是两条来源不同的路：这里用户没点过任何按钮
    expect(run.error.value).toBeUndefined()
    scope.stop()
  })

  it('幂等：同一 id 连来两次，第二次什么都不做', async () => {
    const { client, emit } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(30_000)))], hold: true })
    const { run, scope } = await started(client, true)

    emit(envelope(2, 'confirmation.expired', { confirmationId: 'cf-1', stepIndex: 2, tool: 'pipe.valve.close' }))
    const first = run.confirmationResult.value

    emit(envelope(3, 'confirmation.expired', { confirmationId: 'cf-1', stepIndex: 2, tool: 'pipe.valve.close' }))

    // 第二次收到时 pendingConfirmation 已是 null：既不重写结论，也不报错
    expect(run.confirmationResult.value).toBe(first)
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.error.value).toBeUndefined()
    scope.stop()
  })

  it('id 不匹配 → 一律静默丢弃，当前弹窗与倒计时原样保留', async () => {
    const { client, emit } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(30_000), 'cf-1'))], hold: true })
    const { run, scope } = await started(client, true)

    emit(envelope(2, 'confirmation.expired', { confirmationId: 'cf-old', stepIndex: 1, tool: 'pipe.valve.open' }))

    expect(run.pendingConfirmation.value?.confirmationId).toBe('cf-1')
    expect(run.confirmationResult.value).toBeUndefined()
    expect(vi.getTimerCount()).toBe(1)
    expect(run.confirmationRemainingMs.value).toBe(30_000)
    scope.stop()
  })
})

describe('确认弹窗的收口：一轮结束就收起、点击互斥、不背旧错误', () => {
  it('订阅被中止收口到 stopped 时收起弹窗', async () => {
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Cancelled')),
      subscribeEvents: vi.fn(async (_runId: string, subscribe: { onEvent: (event: SseEnvelope) => void }) => {
        subscribe.onEvent(envelope(1, 'confirmation.required', CONFIRMATION))
        throw new LodestarError('ABORTED', '请求已中止')
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('关阀门')
    await flushPromises()

    // 中止走的不是 stop()：这条路径同样没人能再采用那个确认，弹窗必须收起。
    expect(run.status.value).toBe('stopped')
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.confirmationRemainingMs.value).toBeNull()
    scope.stop()
  })

  it('流在确认等待中断掉：卡片仍在、仍可提交，提交成功后补一次校正', async () => {
    const getRun = vi.fn().mockResolvedValueOnce(runDetail('Running')).mockResolvedValueOnce(runDetail('Running')).mockResolvedValue(runDetail('Completed'))
    const confirmRun = vi.fn(async (_runId: string, confirmationId: string, input: Record<string, unknown>) => ({
      confirmationId,
      decision: input.decision,
      expiresAt: CONFIRMATION.expiresAt,
    }))
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun,
      confirmRun,
      subscribeEvents: vi.fn(async (_runId: string, subscribe: { onEvent: (event: SseEnvelope) => void }) => {
        subscribe.onEvent(envelope(1, 'confirmation.required', CONFIRMATION))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarRun(client))!
    await run.start('关阀门')
    await flushPromises()

    // 流断了只影响「读」：结论待确认，但确认走的是 POST 另一条通道，卡片必须留着等人点。
    // 清掉它等于把一个**本来还能用**的动作抹掉——服务端那张卡还在 pending 里等，POST 照样能成功、
    // run 照样往下跑，于是「可恢复的等待」被我们自己变成了「必然超时」。
    expect(run.status.value).toBe('verifying')
    expect(run.pendingConfirmation.value?.confirmationId).toBe('cf-1')

    // 退避重试跑完（首读 + 重试都是 Running）：卡片依旧在。
    await new Promise((resolve) => setTimeout(resolve, RECONCILE_RETRY_WAIT_MS))
    expect(getRun).toHaveBeenCalledTimes(2)
    expect(run.status.value).toBe('verifying')
    expect(run.pendingConfirmation.value?.confirmationId).toBe('cf-1')

    const result = await run.confirm()
    await flushPromises()

    expect(result).toEqual({ confirmationId: 'cf-1', decision: 'confirm', origin: 'submitted' })
    expect(run.pendingConfirmation.value).toBeNull()
    // 提交被接受后要再问一次库：否则没有事件可等，界面永远停在 verifying。
    expect(getRun).toHaveBeenCalledTimes(3)
    expect(run.status.value).toBe('completed')
    scope.stop()
  })

  it('同一张卡连点两次：只发一条 POST，两次拿到同一份结论', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const confirmRun = vi.fn(async (_runId: string, _confirmationId: string, input: Record<string, unknown>) => {
      await gate
      return { confirmationId: 'cf-1', decision: input.decision, expiresAt: CONFIRMATION.expiresAt }
    })
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true, confirmRun })
    const { run, scope } = await started(client, true)

    const first = run.confirm()
    const second = run.confirm()
    // 第二次不许再发请求：后到的那条会拿到 409，把第一次的 origin 从 submitted 改写成 already-decided。
    // 互斥按 confirmationId 做，在飞期间点 `cancel()` 同样会被忽略（返回在飞的那个 promise）——在飞通常
    // 只有几十毫秒，为「改主意」另开一条通道不值得；真要支持，那时再加，别偷偷合并进这条路径。
    expect(confirmRun).toHaveBeenCalledTimes(1)
    release?.()
    const [firstResult, secondResult] = await Promise.all([first, second])

    expect(firstResult).toEqual({ confirmationId: 'cf-1', decision: 'confirm', origin: 'submitted' })
    expect(secondResult).toEqual(firstResult)
    expect(run.confirmationResult.value).toEqual(firstResult)
    expect(run.error.value).toBeUndefined()
    scope.stop()
  })

  it('新卡到达时清掉上一轮遗留的错误，同一张卡自己的报错要留着', async () => {
    const { client, emit } = makeClient({ events: [envelope(1, 'error', { code: 'STREAM_ERROR', message: '事件流中断' })], hold: true })
    const { run, scope } = await started(client, true)

    expect(run.error.value?.code).toBe('STREAM_ERROR')
    emit(envelope(2, 'confirmation.required', CONFIRMATION))

    // 「出错了」和「请确认」不该同时挂着：旧错误属于上一轮，清掉。
    expect(run.error.value).toBeUndefined()
    expect(run.pendingConfirmation.value?.confirmationId).toBe('cf-1')

    await run.reject('   ')
    expect(run.error.value?.code).toBe('invalid_comment')
    emit(envelope(3, 'confirmation.required', CONFIRMATION))

    // 同一张卡重发不是「新一轮」：它的报错要留着，否则用户看不到刚才为什么被拦。
    expect(run.error.value?.code).toBe('invalid_comment')
    scope.stop()
  })
})
describe('装上就够：从 vue 的公开面拿到 client', () => {
  // 用户面承诺：`@eosway/lodestar-vue` 一个包同时给出 client 的构造面与身份头编码。
  // 若 vue 不再转出 `@eosway/lodestar-client/contract`，这条会先红在导入解析上。
  it('从 @eosway/lodestar-vue 拿到 createLodestarClient，能造 client 并跑一次 createRun', async () => {
    const calls: { url: string; method?: string; headers: Headers; body?: string }[] = []
    const client = createLodestarClient({
      baseUrl: '/api/lodestar/',
      headers: () => ({
        authorization: 'raw-token',
        'x-lodestar-user': formatIdentityHeader({ id: 'u-1', name: '张工' }),
      }),
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          method: init?.method,
          headers: new Headers(init?.headers),
          body: typeof init?.body === 'string' ? init.body : undefined,
        })
        return { ok: true, status: 202, text: async () => JSON.stringify({ runId: 'run-public' }) } as Response
      }) as typeof fetch,
    })

    const created = await client.createRun('查一下一号泵站今天的报警')

    expect(created.runId).toBe('run-public')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/lodestar/runs')
    expect(calls[0]?.method).toBe('POST')
    expect(calls[0]?.body).toBe(JSON.stringify({ input: '查一下一号泵站今天的报警' }))
    // 身份头原样上行，不加工成 `Bearer`；中文名按 `encodeURIComponent` 编码。
    expect(calls[0]?.headers.get('authorization')).toBe('raw-token')
    expect(calls[0]?.headers.get('x-lodestar-user')).toBe('v1;id=u-1;u=%E5%BC%A0%E5%B7%A5')
    expect(calls[0]?.headers.get('content-type')).toBe('application/json')
  })
})
