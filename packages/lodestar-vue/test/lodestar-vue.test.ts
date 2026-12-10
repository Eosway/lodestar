import {
  LodestarError,
  type ConfirmationDecision,
  type ConfirmationOutcome,
  type ConfirmationRecordKind,
  type Item,
  type LodestarClient,
  type RunDetail,
} from '@eosway/lodestar-client/contract'
import type { ErrorCode, SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'
import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, watch } from 'vue'

import { createLodestarClient, formatIdentityHeader } from '@eosway/lodestar-vue'
import { useLodestarTaskRun, type LodestarProvisionalTerminal, type UseLodestarTaskRun } from '../src/index.js'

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

describe('useLodestarTaskRun', () => {
  it('creates a run and merges message, tool, and navigation events', async () => {
    const onNavigate = vi.fn()
    const events = [
      envelope(1, 'message.delta', { text: '你' }),
      envelope(2, 'message.delta', { text: '好' }),
      envelope(3, 'tool.start', { toolCallId: 'call-1', toolName: 'alarm.query', kind: 'business.query' }),
      envelope(4, 'tool.end', { toolCallId: 'call-1', toolName: 'alarm.query', ok: true, elapsedMs: 12 }),
      envelope(5, 'ui.navigate', { toolCallId: 'call-1', route: 'alarm-detail', query: { id: 'A1' } }),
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
    const run = scope.run(() => useLodestarTaskRun(client, { onNavigate }))!
    await run.start('查报警')
    await flushPromises()

    expect(run.status.value).toBe('completed')
    expect(run.messages.value.map((message) => message.text)).toEqual(['查报警', '你好'])
    expect(run.tools.value).toMatchObject([{ name: 'alarm.query', status: 'ok', elapsedMs: 12 }])
    expect(onNavigate).toHaveBeenCalledWith({ toolCallId: 'call-1', route: 'alarm-detail', query: { id: 'A1' } })
    scope.stop()
  })

  it('keeps reading the stream after onNavigate throws: the run still settles', async () => {
    // 回调抛错发生在 `onEvent` 的解析循环里。不吞掉它，这一轮剩余事件（tool.end、run.end）
    // 会一起丢掉，用户看到的是失败，而服务端按计划跑完了。
    const events = [
      envelope(1, 'tool.start', { toolCallId: 'call-1', toolName: 'nav.openDetail', kind: 'ui.navigate' }),
      envelope(2, 'ui.navigate', { toolCallId: 'call-1', route: 'alarm-detail' }),
      envelope(3, 'tool.end', { toolCallId: 'call-1', toolName: 'nav.openDetail', ok: true, elapsedMs: 1 }),
      envelope(4, 'run.end', { status: 'completed', answer: '已打开' }),
    ]
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        for (const event of events) options.onEvent(event)
      }),
    } as unknown as LodestarClient

    const onNavigate = vi.fn(() => {
      throw new Error('router 还没挂上')
    })
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client, { onNavigate }))!
    await run.start('打开报警')
    await flushPromises()

    expect(onNavigate).toHaveBeenCalledTimes(1)
    // 后续事件照常处理：工具卡落到 ok，消息流收口，终态权威落定，且不报错。
    expect(run.tools.value).toMatchObject([{ name: 'nav.openDetail', status: 'ok' }])
    expect(run.messages.value.at(-1)).toMatchObject({ role: 'assistant', text: '已打开' })
    expect(run.status.value).toBe('completed')
    expect(run.terminal.value).toMatchObject({ authoritative: true, status: 'completed' })
    expect(run.error.value).toBeUndefined()
    scope.stop()
  })
})

it('stopping during creation aborts the in-flight request, returns to idle, and cancels the late run without subscribing', async () => {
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
  const run = scope.run(() => useLodestarTaskRun(client))!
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

it('aborting during creation without a runId keeps the submission key, so the same text reuses it', async () => {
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
  const run = scope.run(() => useLodestarTaskRun(client))!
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

it('after an abort without a runId, a discovered live run is cancelled, and the lookup happens once', async () => {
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
  const run = scope.run(() => useLodestarTaskRun(client))!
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

it('after an abort, a discovered terminal run records its runId for display and is not cancelled', async () => {
  const createRun = vi.fn(async (_text: string, options: { signal?: AbortSignal }) => {
    await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }))
    throw new LodestarError('ABORTED', '请求已取消')
  })
  const findRunByIdempotencyKey = vi.fn(async () => ({ runId: 'run-8', status: 'Completed' as TaskStatus }))
  const cancelRun = vi.fn(async () => {})
  const client = { createRun, findRunByIdempotencyKey, cancelRun, subscribeEvents: vi.fn(async () => {}) } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
  const pending = run.start('查报警')
  await new Promise((resolve) => setTimeout(resolve, 0))
  run.stop()
  await pending

  // 把一条已经完成的任务取消掉才是真错：只记下它，让界面说「这条其实已经完成了」。
  expect(cancelRun).not.toHaveBeenCalled()
  expect(run.runId.value).toBe('run-8')
  expect(run.error.value).toBeUndefined()
  scope.stop()
})

it('an abort with a known runId skips the lookup, since stop already goes through cancelRun', async () => {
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
  const run = scope.run(() => useLodestarTaskRun(client))!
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

it('a lookup returning after the round was invalidated only cancels the old run and never overwrites this generation runId', async () => {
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
  const run = scope.run(() => useLodestarTaskRun(client))!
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

  // 旧 run 只按 id 收拾：本代的 runId 不被覆写。
  expect(run.runId.value).toBe('run-new')
  expect(cancelRun.mock.calls.map((call) => call[0])).toContain('run-old')
  scope.stop()
})

it('when a quick resubmit already filled runId the old round still probes, because the guard checks whether this generation settled rather than the shared runId', async () => {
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
  const run = scope.run(() => useLodestarTaskRun(client))!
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

it('a normal creation is unaffected: no cancel is issued and the status reaches streaming', async () => {
  const cancelRun = vi.fn(async () => {})
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    cancelRun,
    subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'message.delta', { text: '处理中' }))
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
  await run.start('查报警')

  expect(run.runId.value).toBe('run-1')
  expect(client.subscribeEvents).toHaveBeenCalledTimes(1)
  expect(cancelRun).not.toHaveBeenCalled()
  scope.stop()
})

it('stop settles streaming messages and running tools', async () => {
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
  const run = scope.run(() => useLodestarTaskRun(client))!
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

it('an EOF without run.end does not declare failure: it lands in verifying and asks the store once', async () => {
  const getRun = vi.fn().mockResolvedValueOnce(runDetail('Running')).mockResolvedValueOnce(runDetail('Running')).mockResolvedValue(runDetail('Completed'))
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    getRun,
    subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'message.delta', { text: '半截' }))
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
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

it('a stream that ends after run.end is a finished read, not a lost connection', async () => {
  // 已经收到过 `run.end`，而库里读回来仍是 Running：这是「读早了」，不是「连接丢了」。
  // 两条判据在这里只能成立一条——`sawRunEnd` 说「流正常读完了」，断流判据说「没读完」。
  // 删掉 `if (!run.sawRunEnd)` 这一条，同一个场景就会被改写成 STREAM_ERROR，
  // 于是一次正常收口在界面上显示成「连接断了」，只因为终态写入比 run.end 晚了一拍。
  const getRun = vi.fn(async () => runDetail('Running'))
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    getRun,
    subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
      // 正常读完就返回：订阅结束在这里是「读完了」，不是「断了」。
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
  await run.start('查报警')
  await flushPromises()
  await vi.waitFor(() => expect(getRun).toHaveBeenCalledTimes(2))
  await flushPromises()

  expect(run.status.value).toBe('verifying')
  // 事件视图是 completed，权威性等库；读早了只降级成 record-pending。
  expect(run.terminal.value).toMatchObject({ authoritative: false, provisionalStatus: 'completed', reason: 'record-pending' })
  // 关键差异：没有 STREAM_ERROR —— 这条流是读完的。
  expect(run.error.value).toBeUndefined()
  scope.stop()
})

it('reset forgets the lost stream, so the next round keeps its live stream while reconcile() is asked to look', async () => {
  // 第一轮：流在 run.end 前断掉（EOF）→ `streamLost` 置位、界面停在 verifying。
  // 第二轮：用户 `reset()` 后重新提问，这一轮的流还活着——它不需要被「再核验」。
  // `resetState()` 里 `state.streamLost = false` 是唯一的复位点；丢了它，第二轮一按
  // 「重新核验」就会拿一条正在跑的 run 去问库，把 verifying 提前写到界面上。
  let release: () => void = () => {}
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const subscribed: string[] = []
  let created = 0
  const getRun = vi.fn(async (_runId: string, _options?: { timeoutMs?: number }) => runDetail('Running'))
  const client = {
    createRun: vi.fn(async () => ({ runId: `run-${++created}` })),
    getRun,
    subscribeEvents: vi.fn(async (runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      subscribed.push(runId)
      if (runId === 'run-1') {
        options.onEvent(envelope(1, 'message.delta', { text: '半截' }))
        return
      }
      await hold
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
  await run.start('查报警')
  await flushPromises()
  await new Promise((resolve) => setTimeout(resolve, RECONCILE_RETRY_WAIT_MS))
  expect(run.status.value).toBe('verifying')
  expect(getRun).toHaveBeenCalledTimes(2)

  run.reset()
  expect(run.status.value).toBe('idle')
  expect(run.terminal.value).toBeUndefined()

  // 第二轮起流，流一直开着（没有 run.end，也没有断流）。
  const pending = run.start('再查一次')
  await flushPromises()
  expect(run.status.value).toBe('streaming')
  expect(subscribed).toEqual(['run-1', 'run-2'])

  // 「重新核验」对一条还在跑、也没断流的 run 无事可做：不问库，也不改状态。
  expect(await run.reconcile()).toBeUndefined()
  expect(getRun).toHaveBeenCalledTimes(2)
  expect(run.status.value).toBe('streaming')

  // 这一轮的流也断了，这时才真的需要问库。
  release()
  await pending
  await flushPromises()
  expect(run.status.value).toBe('verifying')
  expect(getRun).toHaveBeenCalledTimes(3)
  expect(getRun.mock.calls.at(-1)?.[0]).toBe('run-2')
  scope.stop()
})

it('an EOF corrected to Completed settles as success with no red cross on leftover tool cards', async () => {
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    getRun: vi.fn(async () => runDetail('Completed')),
    subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'tool.start', { toolCallId: 'call-a', toolName: 'alarm.query', kind: 'business.query' }))
      options.onEvent(envelope(2, 'message.delta', { text: '半截' }))
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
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

it('a subscription error with a non-terminal store stays in verifying instead of falling back to failed', async () => {
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    getRun: vi.fn(async () => runDetail('Running')),
    subscribeEvents: vi.fn(async () => {
      throw new LodestarError('NETWORK_ERROR', '可重试的网络错误', { retryable: true })
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
  await run.start('查报警')
  await flushPromises()

  expect(run.status.value).toBe('verifying')
  expect(run.terminal.value).toBeUndefined()
  expect(run.error.value?.code).toBe('NETWORK_ERROR')
  scope.stop()
})

it('run.end maps to cancelled and matches parallel tools by toolCallId', async () => {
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
  const run = scope.run(() => useLodestarTaskRun(client))!
  await run.start('查报警')
  await flushPromises()

  expect(run.status.value).toBe('cancelled')
  expect(run.tools.value.map((tool) => [tool.toolCallId, tool.status])).toEqual([
    ['call-a', 'error'],
    ['call-b', 'ok'],
  ])
  scope.stop()
})
describe('terminal correction: events are the view, the store is authoritative', () => {
  it('a store read after a live run.end overrides the event value', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client, { onDivergence }))!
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

  it('a replayed run.end corrects again, converging on the store value after one failure', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(getRun).toHaveBeenCalledTimes(2)
    expect(run.status.value).toBe('failed')
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('failed')
    warn.mockRestore()
    scope.stop()
  })

  it('a failed store read keeps the event view, marks it non-authoritative, and reconcile() corrects later', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client))!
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

  it('a correction with store and event in agreement changes nothing and reports no divergence', async () => {
    const onDivergence = vi.fn()
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client, { onDivergence }))!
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

  it('when the first read shows no terminal state it retries once after a backoff, correcting on the second read without reporting divergence', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client, { onDivergence }))!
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

  it('a retry that is still non-terminal stays in Verifying, marks record-pending, and stops retrying', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client, { onDivergence }))!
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

  it('an onDivergence throw does not stop the terminal state from converging', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client, { onDivergence }))!
    await run.start('查报警')
    await flushPromises()

    expect(run.status.value).toBe('failed')
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('failed')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    scope.stop()
  })

  it('an authoritative Completed clears the stale error from the event stream and records a divergence', async () => {
    const onDivergence = vi.fn()
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'error', { code: 'STEP_LIMIT', message: '步数超限', retryable: false }))
        options.onEvent(envelope(2, 'run.end', { status: 'failed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client, { onDivergence }))!
    await run.start('查报警')
    await flushPromises()

    // 事件说 failed、库说 Completed：错误由库的确认结论清掉，并留下一次 divergence。
    // 「`run.end` 处理时错误仍在」这条中途观察由下面那条用例负责：把校正请求挂住，
    // `run.end` 之后状态就停在 `verifying`、错误还在（不需要窥探内部时序，也不需要 `onEvent`）。
    expect(run.status.value).toBe('completed')
    expect(run.error.value).toBeUndefined()
    expect(onDivergence).toHaveBeenCalledWith({ runId: 'run-1', eventStatus: 'failed', recordStatus: 'Completed' })
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('completed')
    scope.stop()
  })

  it('run.end does not clear the error itself: with the correction still pending the stream error stays readable', async () => {
    // 校正请求一直不返回 → 没有人能用库的结论把错误清掉，此时读到的就是 `run.end` 之后的状态。
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(() => new Promise<RunDetail>(() => {})),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'error', { code: 'STEP_LIMIT', message: '步数超限', retryable: false }))
        options.onEvent(envelope(2, 'run.end', { status: 'failed' }))
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(run.status.value).toBe('verifying')
    expect(run.error.value?.code).toBe('STEP_LIMIT')
    expect(run.pendingConfirmation.value).toBeNull()
    scope.stop()
  })

  it('start() does not wait for the correction request, so a hanging store read blocks no settlement', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client, { onDivergence: () => {} }))!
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

  it('invariant: whenever the terminal record is authoritative, status equals terminal.status', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client, { onDivergence: () => {} }))!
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

  it('two starts in a row: the second corrects afresh instead of inheriting the previous authority', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client, { onDivergence }))!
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

describe('submission keys and no-response retries', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const networkError = () => new LodestarError('NETWORK_ERROR', '请求失败：fetch failed')

  const subscriber = () =>
    vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
    })

  it('a missing response retries once with the same key, and the second attempt gets only the remaining budget', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client))!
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

  it('each user message gets its own key, so two starts differ', async () => {
    const createRun = vi.fn(async () => ({ runId: 'run-1' }))
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
    await run.start('第一次')
    await run.start('第二次')
    await flushPromises()

    const keys = (createRun.mock.calls as unknown as [string, { idempotencyKey: string }][]).map((call) => call[1].idempotencyKey as string)
    expect(keys).toHaveLength(2)
    expect(keys[0]).not.toBe(keys[1])
    scope.stop()
  })

  it('an aborted round does not retry', async () => {
    const holder: { run?: ReturnType<typeof useLodestarTaskRun> } = {}
    const createRun = vi.fn(async () => {
      holder.run?.stop()
      throw networkError()
    })
    const client = { createRun, cancelRun: vi.fn(async () => {}), subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    holder.run = scope.run(() => useLodestarTaskRun(client))!
    await holder.run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(1)
    // 创建阶段被中止 = 这一轮没有任何 run 落地：界面回空闲，不假装「停掉了一个 run」。
    expect(holder.run.status.value).toBe('idle')
    scope.stop()
  })

  it('an error carrying an HTTP status does not retry', async () => {
    const createRun = vi.fn(async () => {
      throw new LodestarError('INVALID_ARGUMENT', '入参不合法')
    })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(1)
    expect(run.error.value?.code).toBe('INVALID_ARGUMENT')
    scope.stop()
  })

  it('an exhausted budget stops retrying', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'))
    const createRun = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 20_001)
      throw networkError()
    })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(1)
    expect(run.status.value).toBe('failed')
    scope.stop()
  })

  it('under 500ms of remaining budget there is no retry, since a doomed second request only adds a failure', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-05T00:00:00.000Z'))
    const createRun = vi.fn(async () => {
      // 烧掉 19.6s，只剩 400ms：够不上重试门槛。
      vi.setSystemTime(Date.now() + 19_600)
      throw networkError()
    })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(1)
    expect(run.status.value).toBe('failed')
    scope.stop()
  })

  it('exactly 500ms of remaining budget still retries', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client))!
    await run.start('查报警')
    await flushPromises()

    expect(createRun).toHaveBeenCalledTimes(2)
    scope.stop()
  })

  it('resending the exact same text after a no-response failure reuses the submission key', async () => {
    const createRun = vi.fn().mockRejectedValueOnce(networkError()).mockRejectedValueOnce(networkError()).mockResolvedValueOnce({ runId: 'run-1' })
    const findRunByIdempotencyKey = vi.fn(async () => undefined)
    const client = { createRun, findRunByIdempotencyKey, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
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

  it('different text gets a new key, never the old run passed off as a new submission', async () => {
    const createRun = vi.fn().mockRejectedValueOnce(networkError()).mockRejectedValueOnce(networkError()).mockResolvedValueOnce({ runId: 'run-1' })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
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

  it('the reused key expires once a runId arrives, so the same text again is a new submission', async () => {
    const createRun = vi
      .fn()
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce({ runId: 'run-1' })
      .mockResolvedValueOnce({ runId: 'run-2' })
    const client = { createRun, subscribeEvents: subscriber() } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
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
  const run = scope.run(() => useLodestarTaskRun(client))!
  if (hold) void run.start('关阀门')
  else await run.start('关阀门')
  await flushPromises()
  return { run, scope }
}

describe('confirmation: events land in state, one decide entry, and 409 settling quietly', () => {
  it('confirmation.required lands in pendingConfirmation as-is, unredacted and without a built summary', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    expect(run.pendingConfirmation.value).toEqual(CONFIRMATION)
    // 同一引用：证明本包没有复制/改写 argsRedacted（服务端 redact() 是唯一脱敏点）
    expect(run.pendingConfirmation.value?.argsRedacted).toBe(CONFIRMATION.argsRedacted)
    scope.stop()
  })

  it('decide sends one key per kind: the uplink body is always just the decision', async () => {
    async function bodyOf(action: (runner: ReturnType<typeof useLodestarTaskRun>) => Promise<unknown>): Promise<unknown> {
      const { client, spied } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
      const { run, scope } = await started(client, true)
      await action(run)
      const call = spied.confirmRun.mock.calls[0]
      expect(call?.[0]).toBe('run-1')
      expect(call?.[1]).toBe('cf-1')
      scope.stop()
      return call?.[2]
    }

    expect(await bodyOf((run) => run.decide('confirm'))).toEqual({ decision: 'confirm' })
    // 拒绝也只有一个键：理由不随确认上行（0.3.0 删掉了 comment 字段），所以这里连 `comment`
    // 这个键都不该出现——不是「发 undefined」，是根本没有这条路。
    expect(await bodyOf((run) => run.decide('reject'))).toEqual({ decision: 'reject' })
  })

  it('a successful submit clears the pending card and records the server verdict', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    const result = await run.decide('confirm')

    expect(result).toEqual({ confirmationId: 'cf-1', decision: 'confirm', origin: 'submitted' })
    expect(run.confirmationResult.value).toEqual(result)
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.error.value).toBeUndefined()
    scope.stop()
  })

  it('a 409 already-decided neither throws nor writes error, and keeps the server expired verdict in result', async () => {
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

    const result = await run.decide('confirm')

    expect(result).toEqual({ confirmationId: 'cf-1', decision: 'expired', origin: 'already-decided' })
    // 「已过期」必须是可读出的结论，而不是又弹一次错误：这是 409 与真错误的分界
    expect(run.error.value).toBeUndefined()
    expect(run.pendingConfirmation.value).toBeNull()
    scope.stop()
  })

  it('double clicking: the second click is a no-op, so one confirmation is never posted twice', async () => {
    const { client, spied } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    await run.decide('confirm')
    await run.decide('confirm')

    expect(spied.confirmRun).toHaveBeenCalledTimes(1)
    expect(run.error.value).toBeUndefined()
    scope.stop()
  })

  it('a reason handed over by a JS caller is not forwarded: the uplink body stays decision-only', async () => {
    const { client, spied } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    // 面板是 JS：`decide('reject', '理由')` 在类型层面拦不住，多余的实参在运行时被忽略。
    // 这里钉住的是「理由连 wire 都上不去」：即便调用方还按 0.2.0 的写法传了第二参，
    // body 里也没有 comment——服务端不会替我们补回一条已经删除的语义。
    const legacyDecide = run.decide as unknown as (kind: 'reject', comment?: string) => ReturnType<typeof run.decide>
    const result = await legacyDecide('reject', '参数不对')

    expect(spied.confirmRun).toHaveBeenCalledWith('run-1', 'cf-1', { decision: 'reject' })
    expect(result).toEqual({ confirmationId: 'cf-1', decision: 'reject', origin: 'submitted' })
    expect(run.error.value).toBeUndefined()
    expect(run.pendingConfirmation.value).toBeNull()
    scope.stop()
  })

  it('a misspelled decision kind throws at the call site instead of sending an unknown decision', async () => {
    const { client, spied } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    // 面板是 JS：`decide('confrim')` 在类型层面拦不住。放行的话会把 `{ decision: 'confrim' }`
    // 发到服务端换回 `invalid_decision`——用户点了确认，界面却报「决策非法」。
    let thrown: unknown
    try {
      run.decide('confrim' as never)
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(LodestarError)
    expect((thrown as LodestarError).code).toBe('INVALID_ARGUMENT')
    expect(spied.confirmRun).not.toHaveBeenCalled()
    // 拼错是调用方的编程错误，不是用户操作失败：不留错误、不关卡片。
    expect(run.error.value).toBeUndefined()
    expect(run.pendingConfirmation.value).not.toBeNull()
    scope.stop()
  })

  it('the next tool event or terminal state clears the pending card', async () => {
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

  it('run.end with a card still pending records an abandoned origin instead of leaving the caller to guess', async () => {
    const { client } = makeClient({
      events: [envelope(1, 'confirmation.required', CONFIRMATION), envelope(2, 'run.end', { status: 'cancelled' })],
    })
    const { run, scope } = await started(client)

    // 这张卡永远不会再有结论：库把它标成 abandoned，消费方不必靠事件时序自己推断。
    expect(run.confirmationResult.value).toEqual({ confirmationId: 'cf-1', origin: 'abandoned' })
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.confirmationRemainingMs.value).toBeNull()
    scope.stop()
  })

  it('decide(cancel) is no longer a confirmation action: it throws at the call site and sends nothing', async () => {
    const { client, spied } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    // 面板是 JS：`decide('cancel')` 在类型层面拦不住。放行的话会把 `{ decision: 'cancel' }` 发给
    // 一个已经移除该值（且服务端按 400 invalid_decision 处理）的端点——用户点了按钮，界面报「决策非法」。
    let thrown: unknown
    try {
      run.decide('cancel' as never)
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(LodestarError)
    expect((thrown as LodestarError).code).toBe('INVALID_ARGUMENT')
    expect(spied.confirmRun).not.toHaveBeenCalled()
    // 没替用户做任何决定：卡片还在，选择权还在用户手上。
    expect(run.pendingConfirmation.value).not.toBeNull()
    expect(run.error.value).toBeUndefined()
    scope.stop()
  })

  it('ending the task while a card is pending goes through stop(), never through the confirmation endpoint', async () => {
    const { client, spied } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)

    // 「结束本任务」的新落点：stop() 停订阅 + cancelRun。确认接口一次都不该被调——
    // 它不是「用户做了裁决」，而是「这一轮不要了」，服务端那边是整轮收口，不是这一次工具调用失败。
    run.stop()
    await flushPromises()

    expect(spied.cancelRun).toHaveBeenCalledTimes(1)
    expect(spied.cancelRun).toHaveBeenCalledWith('run-1')
    expect(spied.confirmRun).not.toHaveBeenCalled()
    expect(run.pendingConfirmation.value).toBeNull()
    scope.stop()
  })

  it('every recorded verdict spec knows — legacy comment / cancel and expired — still shows up instead of an unknown outcome', async () => {
    // 409 会把库里的既有结论原样带回。识别的依据是 spec 的 `CONFIRMATION_RECORD_KINDS`；
    // 本包若退回手写数组、或跟着上行一起收成两键，这里会认不出来，`decision` 变成 undefined
    // ——界面只能显示「未知结论」。
    for (const recorded of ['comment', 'cancel', 'expired'] as const) {
      const { client } = makeClient({
        events: [envelope(1, 'confirmation.required', CONFIRMATION)],
        hold: true,
        confirmRun: async () => {
          throw new LodestarError('confirmation_already_decided', '已经决过了', {
            status: 409,
            details: { error: 'confirmation_already_decided', decision: recorded },
          })
        },
      })
      const { run, scope } = await started(client, true)

      const result = await run.decide('reject')

      expect(result, recorded).toEqual({ confirmationId: 'cf-1', decision: recorded, origin: 'already-decided' })
      expect(run.error.value, recorded).toBeUndefined()
      expect(run.pendingConfirmation.value, recorded).toBeNull()
      scope.stop()
    }
  })

  it('a missing confirmation closes the card and reports the reason in error', async () => {
    const { client } = makeClient({
      events: [envelope(1, 'confirmation.required', CONFIRMATION)],
      hold: true,
      confirmRun: async () => {
        throw new LodestarError('confirmation_not_found', '这条确认不存在了', {
          status: 404,
          details: { error: 'confirmation_not_found' },
        })
      },
    })
    const { run, scope } = await started(client, true)

    const result = await run.decide('confirm')

    expect(result).toBeUndefined()
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.error.value?.code).toBe('confirmation_not_found')
    scope.stop()
  })
})

describe('confirmation countdown: display only, no judging', () => {
  const START = new Date('2026-12-04T00:00:00.000Z')
  const after = (ms: number) => new Date(START.getTime() + ms).toISOString()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('counts down to expiresAt, stops at zero, and neither clears the card, writes a verdict, nor calls the API', async () => {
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

  it('with less than one tick left it clamps to zero and stops, never showing a negative', async () => {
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

  it('reset wipes the countdown together with the card, so the next round starts from no leftover', async () => {
    // 剩余毫秒属于「那一张卡」：卡被 reset 清掉之后它也必须归零，否则下一轮会带着上一轮的数字起算。
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(3000)))], hold: true })
    const { run, scope } = await started(client, true)

    vi.advanceTimersByTime(1000)
    expect(run.confirmationRemainingMs.value).toBe(2000)
    expect(run.pendingConfirmation.value).not.toBeNull()

    run.reset()

    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.confirmationRemainingMs.value).toBeNull()
    // 复位的同时把表停掉，不留悬空 interval
    expect(vi.getTimerCount()).toBe(0)
    scope.stop()
  })

  it('a new confirmation.required restarts the timer from the new expiresAt and keeps one interval', async () => {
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

  it('stop() clears the countdown and the card, leaving no interval', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(30_000)))], hold: true })
    const { run } = await started(client, true)

    expect(vi.getTimerCount()).toBe(1)
    run.stop()

    expect(vi.getTimerCount()).toBe(0)
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.confirmationRemainingMs.value).toBeNull()
  })

  it('run.end clears the countdown, leaving no interval', async () => {
    const { client, emit } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(30_000)))], hold: true })
    const { run, scope } = await started(client, true)

    emit(envelope(2, 'run.end', { status: 'completed' }))
    await flushPromises()

    expect(vi.getTimerCount()).toBe(0)
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.confirmationRemainingMs.value).toBeNull()
    scope.stop()
  })

  it('unmounting the component through scope disposal leaves no interval', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt(after(30_000)))], hold: true })
    const { scope } = await started(client, true)

    expect(vi.getTimerCount()).toBe(1)
    scope.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('an illegal expiresAt yields null without starting a timer, and the dialog stays up', async () => {
    const { client } = makeClient({ events: [envelope(1, 'confirmation.required', confirmationAt('不是时间'))], hold: true })
    const { run, scope } = await started(client, true)

    expect(run.confirmationRemainingMs.value).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    expect(run.pendingConfirmation.value?.confirmationId).toBe('cf-1')
    scope.stop()
  })
})

describe('confirmation expiry events: only the current round is closed, matched by id', () => {
  const START = new Date('2026-12-04T00:00:00.000Z')
  const after = (ms: number) => new Date(START.getTime() + ms).toISOString()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(START)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a matching id closes the dialog, stops the timer, and records expired as the verdict source with no user action', async () => {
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

  it('idempotent: the same id twice does nothing the second time', async () => {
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

  it('an unknown id is dropped silently, leaving the current dialog and countdown untouched', async () => {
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

describe('closing the confirmation dialog: the round ends, clicks are mutually exclusive, stale errors are not inherited', () => {
  it('a subscription closed as stopped takes the dialog down', async () => {
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Cancelled')),
      subscribeEvents: vi.fn(async (_runId: string, subscribe: { onEvent: (event: SseEnvelope) => void }) => {
        subscribe.onEvent(envelope(1, 'confirmation.required', CONFIRMATION))
        throw new LodestarError('ABORTED', '请求已中止')
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
    await run.start('关阀门')
    await flushPromises()

    // 中止走的不是 stop()：这条路径同样没人能再采用那个确认，弹窗必须收起。
    expect(run.status.value).toBe('stopped')
    expect(run.pendingConfirmation.value).toBeNull()
    expect(run.confirmationRemainingMs.value).toBeNull()
    scope.stop()
  })

  it('a stream that drops during the wait keeps the card submittable, and a successful submit triggers one correction', async () => {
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
    const run = scope.run(() => useLodestarTaskRun(client))!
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

    const result = await run.decide('confirm')
    await flushPromises()

    expect(result).toEqual({ confirmationId: 'cf-1', decision: 'confirm', origin: 'submitted' })
    expect(run.pendingConfirmation.value).toBeNull()
    // 提交被接受后要再问一次库：否则没有事件可等，界面永远停在 verifying。
    expect(getRun).toHaveBeenCalledTimes(3)
    expect(run.status.value).toBe('completed')
    scope.stop()
  })

  it('double clicking one card posts once and both clicks get the same verdict', async () => {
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

    const first = run.decide('confirm')
    const second = run.decide('confirm')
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

  it('a new card clears the previous round error, while a card keeps its own error', async () => {
    const { client, emit } = makeClient({
      events: [envelope(1, 'error', { code: 'STREAM_ERROR', message: '事件流中断' })],
      hold: true,
      confirmRun: async () => {
        throw new LodestarError('NETWORK_ERROR', '连不上服务端')
      },
    })
    const { run, scope } = await started(client, true)

    expect(run.error.value?.code).toBe('STREAM_ERROR')
    emit(envelope(2, 'confirmation.required', CONFIRMATION))

    // 「出错了」和「请确认」不该同时挂着：旧错误属于上一轮，清掉。
    expect(run.error.value).toBeUndefined()
    expect(run.pendingConfirmation.value?.confirmationId).toBe('cf-1')

    await run.decide('reject')
    expect(run.error.value?.code).toBe('NETWORK_ERROR')
    emit(envelope(3, 'confirmation.required', CONFIRMATION))

    // 同一张卡重发不是「新一轮」：它的报错要留着，否则用户看不到刚才为什么被拦。
    expect(run.error.value?.code).toBe('NETWORK_ERROR')
    scope.stop()
  })

  it('rejecting keeps the draft: the round ends without appending messages or resubmitting', async () => {
    const { client, spied, emit } = makeClient({ events: [envelope(1, 'confirmation.required', CONFIRMATION)], hold: true })
    const { run, scope } = await started(client, true)
    const before = run.messages.value.map((message) => ({ role: message.role, text: message.text }))

    await run.decide('reject')
    // 拒绝即结束整轮：服务端随手收口，事件流里补一条 run.end 是常态。
    emit(envelope(2, 'run.end', { status: 'cancelled' }))
    await flushPromises()

    // 库不替用户说话：不吃掉、不拼接、不自动发送。输入框里的草稿在面板手里，
    // 这里能钉住的是「历史没被改写、没有自动重发」。
    expect(run.messages.value.map((message) => ({ role: message.role, text: message.text }))).toEqual(before)
    expect(spied.createRun).toHaveBeenCalledTimes(1)
    expect(run.confirmationResult.value).toMatchObject({ confirmationId: 'cf-1', decision: 'reject', origin: 'submitted' })
    scope.stop()
  })
})
/**
 * 上行两键、下行五值：这组断言是**类型层**的，失败点在 `pnpm typecheck`（`tsconfig.test.json`），
 * 不在 vitest 的运行时断言里。把 `comment` 加回上行、或让下行跟着上行一起收窄，这里先红。
 */
describe('confirmation vocabulary: two keys up, five record kinds down', () => {
  type SameValues<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false

  it('ConfirmationDecision is exactly confirm | reject', () => {
    const same: SameValues<ConfirmationDecision, 'confirm' | 'reject'> = true
    expect(same).toBe(true)
  })

  it('ConfirmationRecordKind keeps what 0.2.x already wrote, so 409 is readable', () => {
    const same: SameValues<ConfirmationRecordKind, 'confirm' | 'reject' | 'comment' | 'cancel' | 'expired'> = true
    expect(same).toBe(true)
  })

  it('ConfirmationOutcome is the record kind, not the upstream decision', () => {
    const same: SameValues<ConfirmationOutcome, ConfirmationRecordKind> = true
    expect(same).toBe(true)
  })

  it('decide takes exactly one argument: a rejection reason has no place on the call', () => {
    // 类型层：判在 `pnpm typecheck`。`decide` 恢复第二参时，下面的 `@ts-expect-error`
    // 变成「未使用的指令」，typecheck 先红。
    const params: SameValues<Parameters<ReturnType<UseLodestarTaskRun>['decide']>, ['confirm' | 'reject']> = true
    expect(params).toBe(true)

    // 运行时不会调用它：这里只要它通过类型检查。`ReturnType` 取出的是 `decide` 所在的那个对象面，
    // 写成 `UseLodestarTaskRun`（组合函数本身）会让 `run.decide` 根本不存在——那样
    // `@ts-expect-error` 会被另一个错误满足，这条断言就变成永远绿的空转。
    const callsWithReason = (run: ReturnType<UseLodestarTaskRun>): void => {
      // @ts-expect-error 0.3.0 起拒绝的理由不随确认上行：第二个参数是类型错误。
      void run.decide('reject', '参数不对')
    }
    expect(callsWithReason).toBeTypeOf('function')
  })
})

describe('one package is enough: the client comes from the vue public surface', () => {
  // 用户面承诺：`@eosway/lodestar-vue` 一个包同时给出 client 的构造面与身份头编码。
  // 若 vue 不再转出 `@eosway/lodestar-client/contract`，这条会先红在导入解析上。
  it('@eosway/lodestar-vue exposes createLodestarClient to build a client and run one createRun', async () => {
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

it('a round that loses its stream before run.end never reuses the previous round event terminal', async () => {
  let creates = 0
  const client = {
    createRun: vi.fn(async () => ({ runId: `run-${++creates}` })),
    // 第 1 轮库里有结论，第 2 轮库一直说还在跑：这正是「读早了」的竞态。
    getRun: vi.fn(async (runId: string) => runDetail(runId === 'run-1' ? 'Completed' : 'Running')),
    subscribeEvents: vi.fn(async (runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      if (runId === 'run-1') {
        options.onEvent({ ...envelope(1, 'run.end', { status: 'completed' }), runId })
        return
      }
      options.onEvent({ ...envelope(1, 'message.delta', { text: '一' }), runId })
      // 第 2 轮的流在 run.end 之前结束：本地再也没有事件可等。
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
  await run.start('第一句')
  await flushPromises()
  await new Promise((resolve) => setTimeout(resolve, RECONCILE_RETRY_WAIT_MS))
  expect(run.status.value).toBe('completed')

  run.reset()
  await run.start('第二句')
  await flushPromises()
  await new Promise((resolve) => setTimeout(resolve, RECONCILE_RETRY_WAIT_MS))

  // 库两次都读回 Running：这一轮只能停在「待确认」，不得声称已完成。
  expect(run.status.value).toBe('verifying')
  const terminal = run.terminal.value as { authoritative?: boolean; provisionalStatus?: string } | undefined
  expect(terminal?.authoritative).not.toBe(true)
  expect(terminal?.provisionalStatus ?? 'absent').not.toBe('completed')
  scope.stop()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 第 1 轮发一条 `run.end` 就收口，第 2 轮的流一直开着（不触发任何校正）。 */
function roundsClient(options: { getRun: (runId: string) => Promise<RunDetail>; onFirstRound?: (options: { onEvent: (event: SseEnvelope) => void }) => void }) {
  let creates = 0
  return {
    createRun: vi.fn(async () => ({ runId: `run-${++creates}` })),
    getRun: vi.fn(async (runId: string) => options.getRun(runId)),
    subscribeEvents: vi.fn(async (runId: string, subscribe: { onEvent: (event: SseEnvelope) => void }) => {
      if (runId === 'run-1') {
        if (options.onFirstRound === undefined) {
          subscribe.onEvent({ ...envelope(1, 'run.end', { status: 'completed' }), runId })
          return
        }
        // 给了 `onFirstRound` 就把第 1 轮的流挂在打开状态：流一结束就会走 `markStreamLost` → 校正 → finalize。
        options.onFirstRound(subscribe)
        await new Promise(() => {})
        return
      }
      await new Promise(() => {})
    }),
  } as unknown as LodestarClient
}

it('run.end lands status on verifying before it asks the store, so the intermediate state is never streaming', async () => {
  const observed: string[] = []
  // 读库发生在 `useLodestarTaskRun()` 之后，但 `getRun` 要在建它之前交给 client：用一个格子穿过去。
  const holder: { run?: ReturnType<typeof useLodestarTaskRun> } = {}
  const client = roundsClient({
    getRun: async () => {
      observed.push(holder.run!.status.value)
      return runDetail('Completed')
    },
  })

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
  holder.run = run
  await run.start('查报警')
  await flushPromises()

  expect(observed).toEqual(['verifying'])
  scope.stop()
})

it('a reconcile read that fails after the round was reset does not write into the next round', async () => {
  const firstRead = deferred<RunDetail>()
  const client = roundsClient({ getRun: async () => firstRead.promise })

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
  await run.start('第一句')
  await flushPromises()
  expect(client.getRun).toHaveBeenCalledTimes(1)

  run.reset()
  void run.start('第二句')
  await flushPromises()

  // 第 1 轮的读现在才失败：这一代的代际已经作废，任何 terminal 写入都会落到新一轮的界面上。
  firstRead.reject(new Error('读失败'))
  await flushPromises()
  await flushPromises()

  expect(run.terminal.value).toBeUndefined()
  expect(run.status.value).not.toBe('completed')
  scope.stop()
})

it('a reconcile read that lands after the round was reset does not settle the next round', async () => {
  const firstRead = deferred<RunDetail>()
  const client = roundsClient({ getRun: async () => firstRead.promise })

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
  await run.start('第一句')
  await flushPromises()

  run.reset()
  void run.start('第二句')
  await flushPromises()

  firstRead.resolve(runDetail('Completed'))
  await flushPromises()
  await flushPromises()

  expect(run.terminal.value).toBeUndefined()
  expect(run.status.value).not.toBe('completed')
  scope.stop()
})

it('a confirmation that resolves after the round was reset does not write its result into the next round', async () => {
  const submit = deferred<{ confirmationId: string; decision: 'confirm'; expiresAt: string }>()
  const client = roundsClient({
    getRun: async () => runDetail('Completed'),
    // 第 1 轮的流不结束（只发一张卡就挂着）：流一结束就会走 `markStreamLost` → 校正 → finalize 收卡，
    // 测不到「提交迟到的代际」这一支。
    onFirstRound: (subscribe) =>
      subscribe.onEvent(
        envelope(1, 'confirmation.required', {
          confirmationId: 'c-1',
          stepIndex: 1,
          tool: 'alarm.close',
          riskLevel: 'R2',
          argsRedacted: {},
          summary: '关闭报警',
          expiresAt: '2099-01-01T00:00:00.000Z',
        })
      ),
  })
  ;(client as unknown as { confirmRun: unknown }).confirmRun = vi.fn(async () => submit.promise)

  const scope = effectScope()
  const run = scope.run(() => useLodestarTaskRun(client))!
  void run.start('第一句')
  await flushPromises()
  expect(run.pendingConfirmation.value?.confirmationId).toBe('c-1')

  const inflight = run.decide('confirm')
  await flushPromises()
  run.reset()
  void run.start('第二句')
  await flushPromises()

  submit.resolve({ confirmationId: 'c-1', decision: 'confirm', expiresAt: '2099-01-01T00:00:00.000Z' })
  await inflight
  await flushPromises()

  expect(run.confirmationResult.value).toBeUndefined()
  expect(run.pendingConfirmation.value).toBeNull()
  scope.stop()
})

describe('tool card projection', () => {
  function toolRun(events: SseEnvelope[], recorded: TaskStatus = 'Completed') {
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail(recorded)),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        for (const event of events) options.onEvent(event)
      }),
    } as unknown as LodestarClient
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
    return { run, scope }
  }

  it('leaves code and waitMs off a tool card that succeeded without a confirmation', async () => {
    const { run, scope } = toolRun([
      envelope(1, 'tool.start', { toolCallId: 'call-1', toolName: 'alarm.query' }),
      envelope(2, 'tool.end', { toolCallId: 'call-1', toolName: 'alarm.query', ok: true, elapsedMs: 12, waitMs: 0 }),
      envelope(3, 'run.end', { status: 'completed' }),
    ])
    await run.start('查报警')
    await flushPromises()

    const card = run.tools.value[0]
    expect(card?.status).toBe('ok')
    // 没等过确认时不出现，而不是 0：`0` 是「问过、没人等」，缺省是「不知道」。
    expect(card).not.toHaveProperty('code')
    expect(card).not.toHaveProperty('waitMs')
    // 没有图表投影时不出现这个键：空对象会让面板以为「有图但没点」。
    expect(card).not.toHaveProperty('chart')
    scope.stop()
  })

  it('projects the confirmation wait onto the tool card', async () => {
    const { run, scope } = toolRun([
      envelope(1, 'tool.start', { toolCallId: 'call-1', toolName: 'alarm.close' }),
      envelope(2, 'tool.end', { toolCallId: 'call-1', toolName: 'alarm.close', ok: true, elapsedMs: 4300, waitMs: 4200 }),
      envelope(3, 'run.end', { status: 'completed' }),
    ])
    await run.start('关掉报警')
    await flushPromises()

    const card = run.tools.value[0]
    expect(card?.waitMs).toBe(4200)
    // 等过确认但成功了：只有 waitMs，没有失败码。
    expect(card).not.toHaveProperty('code')
    scope.stop()
  })

  it('projects the failure code onto the tool card', async () => {
    const { run, scope } = toolRun(
      [
        envelope(1, 'tool.start', { toolCallId: 'call-1', toolName: 'alarm.close' }),
        envelope(2, 'tool.end', {
          toolCallId: 'call-1',
          toolName: 'alarm.close',
          ok: false,
          code: 'UPSTREAM_TIMEOUT',
          elapsedMs: 3090,
          waitMs: 3000,
        }),
        envelope(3, 'run.end', { status: 'failed' }),
      ],
      'Failed'
    )
    await run.start('关掉报警')
    await flushPromises()

    const card = run.tools.value[0]
    expect(card?.status).toBe('error')
    // 这两个字段就是面板此前要在 onEvent 里自己抄的那份影子状态的替代品。
    expect(card?.code).toBe('UPSTREAM_TIMEOUT')
    expect(card?.waitMs).toBe(3000)
    scope.stop()
  })

  it('keeps the chart the stream carried and leaves it off a card that got none', async () => {
    const chart = {
      kind: 'line' as const,
      title: '近三日告警数',
      x: ['12-01', '12-02'],
      series: [{ name: '告警数', y: [790, 12] }],
      truncated: true as const,
    }
    const { run, scope } = toolRun([
      envelope(1, 'tool.start', { toolCallId: 'call-1', toolName: 'alarm.trend' }),
      envelope(2, 'tool.end', { toolCallId: 'call-1', toolName: 'alarm.trend', ok: true, elapsedMs: 5, chart }),
      envelope(3, 'run.end', { status: 'completed' }),
    ])
    await run.start('看趋势')
    await flushPromises()

    const card = run.tools.value[0]
    // 值与事件里的投影一致；数组受 Vue 侦听的包装，但没有任何一层复制（不深拷贝）。
    expect(card?.chart).toEqual(chart)
    expect(card?.chart?.series[0]?.y).toEqual([790, 12])
    expect(card?.chart?.truncated).toBe(true)
    scope.stop()
  })
})

describe('declared pages ride along with the submission', () => {
  type Submission = [text: string, options: Record<string, unknown> | undefined]

  /** 记下每次提交（文本 + 选项）：`vi.fn` 的 calls 元组在无参签名下推不出第二项。 */
  function clientRecording(): { client: LodestarClient; calls: Submission[] } {
    const calls: Submission[] = []
    const client = {
      createRun: vi.fn(async (text: string, options?: Record<string, unknown>) => {
        calls.push([text, options])
        return { runId: 'run-1' }
      }),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async () => {}),
      findRunByIdempotencyKey: vi.fn(async () => undefined),
    } as unknown as LodestarClient
    return { client, calls }
  }

  it('sends the pages given at the call site with the request body', async () => {
    const { client, calls } = clientRecording()
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!

    await run.start('打开报警', { routes: [{ path: '/alarm/allAlarm', title: '报警查询' }] })
    await flushPromises()

    expect(calls[0]?.[1]).toMatchObject({ routes: [{ path: '/alarm/allAlarm', title: '报警查询' }] })
    scope.stop()
  })

  it('leaves the routes key off the request when the call site declares none', async () => {
    const { client, calls } = clientRecording()
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!

    await run.start('你好')
    await flushPromises()

    expect(calls[0]?.[1]).not.toHaveProperty('routes')
    scope.stop()
  })

  it('takes the pages from each call, so a menu that loads later still rides along', async () => {
    const { client, calls } = clientRecording()
    const loaded: Array<{ path: string }> = []
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!

    // 第一轮：菜单还没加载完，调用点没给清单。
    await run.start('你好')
    await flushPromises()
    // 第二轮：菜单到了，调用点给出清单。
    loaded.push({ path: '/alarm/allAlarm' })
    await run.start('再问一次', { routes: loaded })
    await flushPromises()

    expect(calls[0]?.[1]).not.toHaveProperty('routes')
    expect(calls[1]?.[1]).toMatchObject({ routes: [{ path: '/alarm/allAlarm' }] })
    scope.stop()
  })
})

/**
 * 条目替身：填满 `Item` 的行形状（服务端一次给全，缺列会让投影读到 `undefined` 而不是缺省）。
 * 覆盖项只写本次用例关心的那几个（`id` / `type` / `payload` / `approval_status` / `seq`）。
 */
function anItem(overrides: Partial<Item> = {}): Item {
  return {
    id: 'it-1',
    conversation_id: 'c1',
    run_id: 'run-7',
    seq: 1,
    type: 'message',
    role: 'user',
    call_id: null,
    payload: { content: '一句话' },
    created_at: 1_760_000_000_000,
    completed_at: 1_760_000_000_100,
    approval_status: null,
    approval_expires_at: null,
    approval_decided_at: null,
    approval_decided_by: null,
    ...overrides,
  }
}

/** 一条待审批的工具调用条目（`function_call` + pending）。 */
function pendingCall(overrides: Partial<Item> = {}): Item {
  return anItem({
    id: 'fc-9',
    seq: 2,
    type: 'function_call',
    role: null,
    call_id: 'call-9',
    payload: { name: 'device.add', arguments: '{"id":"d1"}' },
    approval_status: 'pending',
    approval_expires_at: 1_760_000_060_000,
    ...overrides,
  })
}

describe('multi-turn: the conversation id, accumulation across rounds, and restoring a history', () => {
  /**
   * 多轮的替身 client。
   *
   * 不复用 `makeClient`：那里 `createRun` 是零参 `vi.fn`，取不出第二参的键（判据 2 关心的正是
   * 「`conversationId` 这个键在不在」），且没有 `listConversationMessages`（恢复历史要用）。
   */
  function conversationClient(
    config: {
      events?: SseEnvelope[]
      /** 发完事件后挂着不结束：避免走「run.end 前断流」的兜底。 */
      hold?: boolean
      createRun?: () => Promise<{ runId: string }>
      createConversation?: () => Promise<{ conversationId: string; title: string; createdAt: string }>
      listItems?: (conversationId: string, query: { afterSeq?: number; limit?: number }) => Promise<{ items: Item[]; nextAfter: number | null }>
      decideApproval?: (conversationId: string, itemId: string, input: { decision: 'approve' | 'reject' }) => Promise<{ runId: string }>
    } = {}
  ) {
    let sink: ((event: SseEnvelope) => void) | undefined
    const createRun = vi.fn(async (_text: string, _options?: Record<string, unknown>) => ({ runId: 'run-1' }))
    if (config.createRun !== undefined) createRun.mockImplementation(config.createRun)
    const spied = {
      createRun,
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, subscribe: { onEvent: (event: SseEnvelope) => void }) => {
        sink = subscribe.onEvent
        for (const event of config.events ?? []) subscribe.onEvent(event)
        if (config.hold === true) await new Promise<void>(() => {})
      }),
      createConversation: vi.fn(
        config.createConversation ?? (async () => ({ conversationId: 'c-new', title: '新会话', createdAt: '2026-12-09T00:00:00.000Z' }))
      ),
      /** 恢复不再读 `/messages`：留着这个 spied 只为了让用例能断言「没被调用」。 */
      listConversationMessages: vi.fn(async () => ({ items: [] })),
      listConversationItems: vi.fn(config.listItems ?? (async () => ({ items: [], nextAfter: null }))),
      decideApproval: vi.fn(config.decideApproval ?? (async () => ({ runId: 'run-9' }))),
      cancelRun: vi.fn(async () => ({ runId: 'run-1', status: 'cancelling' })),
    }
    /** 在流已经打开之后补发一条事件：判据 5 要往一条「已被作废」的流里塞帧。 */
    function emit(event: SseEnvelope): void {
      if (sink === undefined) throw new Error('事件流还没打开，不能补发事件')
      sink(event)
    }
    return { client: spied as unknown as LodestarClient, spied, emit }
  }

  function mount(client: LodestarClient) {
    const scope = effectScope()
    return { run: scope.run(() => useLodestarTaskRun(client))!, scope }
  }

  it('takes the conversation id from run.start instead of inventing one', async () => {
    const { client } = conversationClient({ events: [envelope(1, 'run.start', { conversationId: 'c1' })], hold: true })
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()

    expect(run.conversationId.value).toBe('c1')
    // 服务端给的 id 与本次 runId 不同：证明界面拿到的不是客户端自己拿 runId 凑的。
    expect(run.conversationId.value).not.toBe(run.runId.value)
    scope.stop()
  })

  it('rides an explicitly given conversation id on the body, and leaves the key off when no conversation is current', async () => {
    const { client, spied } = conversationClient({ hold: true })
    const { run, scope } = mount(client)

    void run.start('第一句', { conversationId: 'c1' })
    await flushPromises()
    void run.start('第二句')
    await flushPromises()

    expect(spied.createRun.mock.calls[0]?.[1]).toMatchObject({ conversationId: 'c1' })
    // 这里没有 `run.start` 事件，所以「当前会话」仍是空的：不传时这个键**不出现**
    // （不是 `conversationId: undefined`）——两条请求在线上长得不一样。
    expect('conversationId' in (spied.createRun.mock.calls[1]?.[1] ?? {})).toBe(false)
    scope.stop()
  })

  it('continues the current conversation when the caller does not name one', async () => {
    const { client, spied } = conversationClient({ events: [envelope(1, 'run.start', { conversationId: 'c1' })], hold: true })
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()
    expect(run.conversationId.value).toBe('c1')

    // 面板在会话里连发第二句：不手动传 id 也必须续得上，否则服务端会把这一轮当成独立的。
    void run.start('第二句')
    await flushPromises()

    expect(spied.createRun.mock.calls[1]?.[1]).toMatchObject({ conversationId: 'c1' })
    scope.stop()
  })

  it('lets an explicit conversation id win over the current one', async () => {
    const { client, spied } = conversationClient({ events: [envelope(1, 'run.start', { conversationId: 'c1' })], hold: true })
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()
    void run.start('换个会话', { conversationId: 'other' })
    await flushPromises()

    // 调用方明确切会话：用它的，不是「当前会话」那个 c1。
    expect(spied.createRun.mock.calls[1]?.[1]).toMatchObject({ conversationId: 'other' })
    expect(spied.createRun.mock.calls[1]?.[1]).not.toMatchObject({ conversationId: 'c1' })
    scope.stop()
  })

  it('settles conversationId to undefined when the run.start payload has no such key', async () => {
    // 起手必须**已经有**会话，否则「清成 undefined」与「从来就是 undefined」在断言上不可分——
    // 恒真的夹具拦不住「仅当载荷有值才写」这种退化（正是 review/49 N3 抓到的形态）。
    const { client, spied } = conversationClient({ events: [envelope(1, 'run.start', {})], hold: true })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()
    expect(run.conversationId.value).toBe('c1')

    // 服务端只在有会话时发这个键；这一轮的载荷里没有它，就是「不属于任何会话」。
    void run.start('第一句')
    await flushPromises()

    // 这一轮确实是**带着** c1 发出去的（证明起手不是空的），然后被事件清空——
    // 留着旧值会让界面把一个独立的单轮显示成 c1 的续写，下一轮还会往 c1 里发。
    expect(spied.createRun.mock.calls[0]?.[1]).toMatchObject({ conversationId: 'c1' })
    expect(run.runId.value).toBe('run-1')
    expect(run.conversationId.value).toBeUndefined()
    scope.stop()
  })

  it('reset() stops the round but keeps the conversation on screen', async () => {
    const { client } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' }), envelope(2, 'message.delta', { text: '回答' })],
      hold: true,
    })
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()
    expect(run.messages.value).toHaveLength(2)

    run.reset()

    // 0.3.0 起 `reset()` 只停止 + 复位这一轮：会话的两样（消息、会话 id）原样留着，
    // 否则面板上「停止」会顺手把整段对话抹掉。
    expect(run.messages.value.map((message) => message.text)).toEqual(['第一句', '回答'])
    expect(run.conversationId.value).toBe('c1')
    expect(run.status.value).toBe('idle')
    expect(run.runId.value).toBeUndefined()
    scope.stop()
  })

  it('newConversation() creates one, clears the screen, and invalidates the round in flight', async () => {
    const { client, spied, emit } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' }), envelope(2, 'message.delta', { text: '旧一轮的回答' })],
      hold: true,
    })
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()

    await expect(run.newConversation()).resolves.toBe('c-new')

    expect(spied.createConversation).toHaveBeenCalledTimes(1)
    expect(run.conversationId.value).toBe('c-new')
    expect(run.messages.value).toEqual([])
    expect(run.status.value).toBe('idle')
    expect(run.runId.value).toBeUndefined()

    // 旧流还在：它的帧到达时这一代已经作废，一个字都不许写进新会话。
    emit(envelope(3, 'message.delta', { text: '旧流迟到的一帧' }))
    await flushPromises()
    expect(run.messages.value).toEqual([])
    scope.stop()
  })

  it('newConversation() reports a failed creation without touching the current conversation', async () => {
    const { client } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' })],
      hold: true,
      createConversation: async () => {
        throw new LodestarError('NETWORK_ERROR', '建会话失败')
      },
    })
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()

    // 不抛给调用方：面板上的一次点击失败，落成界面上的一条错误。
    await expect(run.newConversation()).resolves.toBeUndefined()

    expect(run.error.value?.code).toBe('NETWORK_ERROR')
    // 会话与跟踪态原样不动：挂一个不存在的 id 比留在旧会话更糟。
    expect(run.conversationId.value).toBe('c1')
    expect(run.status.value).toBe('streaming')
    scope.stop()
  })

  it('keeps the first round on screen when the next round starts', async () => {
    const rounds = [
      [envelope(1, 'message.delta', { text: '第一轮回答' }), envelope(2, 'run.end', { status: 'completed' })],
      [envelope(1, 'message.delta', { text: '第二轮回答' }), envelope(2, 'run.end', { status: 'completed' })],
    ]
    let round = 0
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, subscribe: { onEvent: (event: SseEnvelope) => void }) => {
        for (const event of rounds[round] ?? []) subscribe.onEvent(event)
        round += 1
      }),
      cancelRun: vi.fn(async () => undefined),
    } as unknown as LodestarClient
    const { run, scope } = mount(client)

    await run.start('第一句')
    await flushPromises()
    await run.start('第二句')
    await flushPromises()

    expect(run.messages.value.map((message) => [message.role, message.text])).toEqual([
      ['user', '第一句'],
      ['assistant', '第一轮回答'],
      ['user', '第二句'],
      ['assistant', '第二轮回答'],
    ])
    // 两轮的事件 `seq` 都从 1 起：气泡 id 必须仍然互不相同（面板 `v-for :key` 直接用它）。
    expect(new Set(run.messages.value.map((message) => message.id)).size).toBe(run.messages.value.length)
    scope.stop()
  })

  it('rebuilds a conversation from its items, in seq order, and stops tracking any run', async () => {
    const { client, spied } = conversationClient({
      listItems: async () => ({
        items: [
          anItem({ id: 'msg-u1', seq: 1, run_id: 'run-7', role: 'user', payload: { content: '上一轮的问题' } }),
          anItem({ id: 'msg-a1', seq: 2, run_id: 'run-7', role: 'assistant', payload: { content: '上一轮的回答' } }),
          anItem({ id: 'msg-u2', seq: 3, run_id: null, role: 'user', payload: { content: '没有 runId 的老消息' } }),
        ],
        nextAfter: 3,
      }),
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c2')
    await flushPromises()

    // 一次最多 200 条（服务端上限），且不传 `afterSeq`：要的是这个会话的第一页历史。
    expect(spied.listConversationItems.mock.calls[0]).toEqual(['c2', { limit: 200 }])
    // 只读条目：消息只是条目里的一类，工具卡与审批状态都只在条目上。
    expect(spied.listConversationMessages).not.toHaveBeenCalled()
    // `id` 就是条目 id：同一条消息在两次恢复里是同一个 id，列表 diff 不会把整页当新增。
    expect(run.messages.value).toEqual([
      { id: 'msg-u1', role: 'user', text: '上一轮的问题' },
      { id: 'msg-a1', role: 'assistant', text: '上一轮的回答' },
      { id: 'msg-u2', role: 'user', text: '没有 runId 的老消息' },
    ])
    expect(run.conversationId.value).toBe('c2')
    expect(run.status.value).toBe('idle')
    // 恢复的是历史，不是一条正在跟踪的 run。
    expect(run.runId.value).toBeUndefined()
    scope.stop()
  })

  it('drops events from the round it just invalidated while the item page is loading', async () => {
    const page = deferred<{ items: Item[]; nextAfter: number | null }>()
    const { client, emit } = conversationClient({ hold: true, listItems: async () => page.promise })
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()

    const restoring = run.restoreConversation('c2')
    await flushPromises()
    // 旧流的一帧现在才到：这一代已经作废，不许写进正在恢复的会话。
    emit(envelope(1, 'message.delta', { text: '旧一轮的回答' }))
    await flushPromises()

    page.resolve({ items: [anItem({ id: 'msg-h1', seq: 1, role: 'user', payload: { content: '历史问题' } })], nextAfter: 1 })
    await restoring
    await flushPromises()

    expect(run.messages.value.map((message) => message.text)).toEqual(['历史问题'])
    scope.stop()
  })

  it('lets the last restore win: a slow item page must not overwrite the one chosen after it', async () => {
    const slow = deferred<{ items: Item[]; nextAfter: number | null }>()
    const { client } = conversationClient({
      listItems: (id) =>
        id === 'c2'
          ? slow.promise
          : Promise.resolve({
              items: [anItem({ id: 'msg-c3', seq: 1, role: 'user', payload: { content: 'c3 的历史' } })],
              nextAfter: 1,
            }),
    })
    const { run, scope } = mount(client)

    const first = run.restoreConversation('c2')
    await flushPromises()
    const second = run.restoreConversation('c3')
    await second
    await flushPromises()

    // 慢的那个现在才回来：它的代际已作废，不许把用户刚切到的 c3 覆盖成 c2。
    slow.resolve({ items: [anItem({ id: 'msg-c2', seq: 1, role: 'user', payload: { content: 'c2 的历史' } })], nextAfter: 1 })
    await first
    await flushPromises()

    expect(run.messages.value.map((message) => message.text)).toEqual(['c3 的历史'])
    expect(run.conversationId.value).toBe('c3')
    scope.stop()
  })

  it('settles a busy conversation as an error on an idle screen, without retrying', async () => {
    const { client, spied } = conversationClient({
      createRun: async () => {
        throw new LodestarError('conversation_busy', '该会话还有一轮没结束', {
          status: 409,
          details: { error: 'conversation_busy', activeRunId: 'run-9' },
        })
      },
    })
    const { run, scope } = mount(client)

    await run.start('第一句', { conversationId: 'c1' })
    await flushPromises()

    expect(run.error.value?.code).toBe('conversation_busy')
    // 这一轮**根本没开始**：落 `failed` 会显示一条不存在的失败结论，界面必须回到可直接再发的 `idle`。
    expect(run.status.value).toBe('idle')
    // 不自动重试：同一会话同一时刻只允许一轮，重试只会再撞同一个 409。
    expect(spied.createRun).toHaveBeenCalledTimes(1)
    scope.stop()
  })

  it('reports an unknown conversation through error instead of throwing at the caller', async () => {
    const { client } = conversationClient({
      listItems: async () => {
        throw new LodestarError('conversation_not_found', '会话不存在', {
          status: 404,
          details: { error: 'conversation_not_found' },
        })
      },
    })
    const { run, scope } = mount(client)

    await expect(run.restoreConversation('c404')).resolves.toBeUndefined()

    expect(run.error.value?.code).toBe('conversation_not_found')
    expect(run.messages.value).toEqual([])
    expect(run.status.value).toBe('idle')
    scope.stop()
  })

  it('restores with exactly one GET /conversations/:id/items, and never reads /messages', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return new Response(JSON.stringify({ items: [anItem({ id: 'msg-1', seq: 1, role: 'user', payload: { content: '历史问题' } })], nextAfter: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const { run, scope } = mount(client)

    await run.restoreConversation('c/2')
    await flushPromises()

    // 判据 1：一条请求、指到条目端点；`/messages` 一次都不出现。
    expect(urls).toEqual(['https://example.test/conversations/c%2F2/items?limit=200'])
    expect(run.messages.value.map((message) => message.id)).toEqual(['msg-1'])
    scope.stop()
  })

  it('keeps a two-round history in order, and the two answers stay distinct bubbles', async () => {
    const { client } = conversationClient({
      listItems: async () => ({
        items: [
          anItem({ id: 'msg-u1', seq: 1, run_id: 'run-1', role: 'user', payload: { content: '第一问' } }),
          anItem({ id: 'msg-a1', seq: 2, run_id: 'run-1', role: 'assistant', payload: { content: '第一答' } }),
          anItem({ id: 'msg-u2', seq: 3, run_id: 'run-2', role: 'user', payload: { content: '第二问' } }),
          anItem({ id: 'msg-a2', seq: 4, run_id: 'run-2', role: 'assistant', payload: { content: '第二答' } }),
        ],
        nextAfter: 4,
      }),
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()

    // 判据 2：顺序按 `seq` 复述，两轮 assistant 各自是独立气泡（`v-for :key` 直接用 id）。
    expect(run.messages.value.map((message) => [message.role, message.text])).toEqual([
      ['user', '第一问'],
      ['assistant', '第一答'],
      ['user', '第二问'],
      ['assistant', '第二答'],
    ])
    const ids = run.messages.value.map((message) => message.id)
    expect(ids).toEqual(['msg-u1', 'msg-a1', 'msg-u2', 'msg-a2'])
    expect(new Set(ids).size).toBe(ids.length)
    scope.stop()
  })

  it('surfaces the earliest pending approval, with the tool and arguments taken from its item', async () => {
    const { client } = conversationClient({
      listItems: async () => ({
        items: [
          anItem({ id: 'msg-u1', seq: 1, role: 'user', payload: { content: '处理一下' } }),
          pendingCall({ id: 'fc-early', seq: 2, call_id: 'call-early', payload: { name: 'device.add', arguments: '{"id":"d1"}' } }),
          pendingCall({
            id: 'fc-late',
            seq: 5,
            call_id: 'call-late',
            payload: { name: 'alarm.close', arguments: '{"alarmId":"a2"}' },
            approval_expires_at: 1_760_000_090_000,
          }),
        ],
        nextAfter: 5,
      }),
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()

    // 判据 3：**最早**那条（seq 2），不是最后出现的（seq 5）——后到的卡会等在它后面。
    expect(run.pendingApproval.value).toEqual({
      itemId: 'fc-early',
      tool: 'device.add',
      arguments: '{"id":"d1"}',
      expiresAtMs: 1_760_000_060_000,
    })
    // 两张卡都在工具列表里，且都标着「还在等」。
    expect(run.tools.value.map((tool) => [tool.id, tool.awaitingApproval])).toEqual([
      ['call-early', true],
      ['call-late', true],
    ])
    scope.stop()
  })

  it('decides an approval with one key, then follows the resumed run', async () => {
    const { client, spied } = conversationClient({
      hold: true,
      listItems: async () => ({ items: [pendingCall()], nextAfter: 2 }),
      decideApproval: async () => ({ runId: 'run-9' }),
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()
    expect(run.pendingApproval.value?.itemId).toBe('fc-9')

    // 订阅新 run 会一直挂着（`hold`）：不 await 它，否则这条用例永远不结束。
    void run.decideApproval('approve')
    await flushPromises()

    // 判据 4：上行恰为三个实参——会话 id、条目 id、只带 decision 的 body（URL 由 client 拼，S9 已钉逐字节）。
    expect(spied.decideApproval.mock.calls[0]).toEqual(['c1', 'fc-9', { decision: 'approve' }])
    expect(run.pendingApproval.value).toBeNull()
    // 202 之后订阅继续跑的那一轮：`runId` 换成它，界面重新进入流式。
    expect(spied.subscribeEvents.mock.calls.at(-1)?.[0]).toBe('run-9')
    expect(run.runId.value).toBe('run-9')
    expect(run.status.value).toBe('streaming')
    scope.stop()
  })

  it('settles a 409 approval silently, and reports a card that is gone', async () => {
    async function outcome(makeError: () => LodestarError) {
      let reads = 0
      const { client, spied } = conversationClient({
        hold: true,
        listItems: async () => {
          reads += 1
          // 第二次读（409 之后的补读）里这条已经不是 pending 了：服务端早就有结论。
          return { items: [pendingCall({ approval_status: reads === 1 ? 'pending' : 'approved' })], nextAfter: 2 }
        },
        decideApproval: async () => {
          throw makeError()
        },
      })
      const { run, scope } = mount(client)
      await run.restoreConversation('c1')
      await flushPromises()
      await run.decideApproval('approve')
      await flushPromises()
      const snapshot = {
        error: run.error.value,
        pending: run.pendingApproval.value,
        reads: spied.listConversationItems.mock.calls.length,
      }
      scope.stop()
      return snapshot
    }

    const already = await outcome(
      () => new LodestarError('approval_already_decided', '已经决过了', { status: 409, details: { error: 'approval_already_decided' } })
    )
    // 判据 5 的一半：409 是常态，不写 error；清卡并补一次同步，让工具卡结局跟上库里。
    expect(already.error).toBeUndefined()
    expect(already.pending).toBeNull()
    expect(already.reads).toBe(2)

    const gone = await outcome(() => new LodestarError('approval_not_found', '卡没了', { status: 404, details: { error: 'approval_not_found' } }))
    // 另一半：404 要把「这张卡已失效」说出来，同时也要清卡（否则按钮永远点不动）。
    expect(gone.error?.code).toBe('approval_not_found')
    expect(gone.pending).toBeNull()
  })

  it('coalesces a burst of item.appended into one incremental read from the highest known seq', async () => {
    const { client, spied, emit } = conversationClient({
      hold: true,
      listItems: async () => ({ items: [anItem({ id: 'msg-4', seq: 4, role: 'user', payload: { content: '历史' } })], nextAfter: 4 }),
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()
    expect(spied.listConversationItems).toHaveBeenCalledTimes(1)

    // 起一条**当前代**的流：`emit` 只能往这条流里塞帧（恢复本身不开流）。
    void run.start('第二句')
    await flushPromises()

    emit(envelope(10, 'item.appended', { conversationId: 'c1', id: 'msg-5', seq: 5, type: 'message', role: 'assistant' }))
    emit(envelope(11, 'item.appended', { conversationId: 'c1', id: 'fc-6', seq: 6, type: 'function_call' }))
    emit(envelope(12, 'item.appended', { conversationId: 'c1', id: 'msg-7', seq: 7, type: 'message', role: 'assistant' }))
    await flushPromises()

    // 判据 6：三条通知合并成一次补读，游标是手上最大的 `seq`（4），不是最后一条通知的 7。
    expect(spied.listConversationItems).toHaveBeenCalledTimes(2)
    expect(spied.listConversationItems.mock.calls[1]).toEqual(['c1', { afterSeq: 4, limit: 200 }])
    scope.stop()
  })
})
