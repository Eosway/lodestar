import { LodestarError, type ConversationDetail, type Item, type LodestarClient, type RunDetail } from '@eosway/lodestar-client/contract'
import type { ErrorCode, SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'
import { flushPromises } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, watch } from 'vue'

import { createLodestarClient, formatIdentityHeader } from '@eosway/lodestar-vue'
import { useLodestarTaskRun, type LodestarProvisionalTerminal, type LodestarToolState } from '../src/index.js'
import { projectItems } from '../src/run/index.js'

function envelope(seq: number, type: SseEnvelope['type'], payload: unknown, runId = 'run-1'): SseEnvelope {
  return { v: 1, seq, runId, type, at: '2026-11-30T00:00:00.000Z', payload }
}

/**
 * 权威读取的返回值；只填断言用得到的字段。
 *
 * `conversationId` 是线上 `GET /runs/:runId` 会带的会话归属（服务端把 run 行原样返回），
 * 客户端契约的 `RunSummary` 尚未声明它——`attachRun` 的归属校验读的正是这个键。
 */
function runDetail(status: TaskStatus, errorCode?: ErrorCode, conversationId?: string, needsInput?: boolean): RunDetail {
  const run: RunDetail['run'] & { readonly conversationId?: string } = {
    id: 'run-1',
    ownerId: 'user-1',
    status,
    input: '查报警',
    createdAt: '2026-11-30T00:00:00.000Z',
    errorCode,
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(needsInput === undefined ? {} : { needsInput }),
  }
  return {
    run,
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
/** 库里的终态词到 UI 词的映射：断言的是这张表，而不是拿 status 与它自己比。 */
const UI_TERMINAL_OF: Record<string, string> = {
  Completed: 'completed',
  Failed: 'failed',
  Cancelled: 'cancelled',
  Expired: 'expired',
}

function expectAuthoritative(terminal: unknown, currentStatus?: string) {
  const narrowed = terminal as { authoritative: boolean; status?: string; recordedStatus?: string }
  expect(narrowed.authoritative).toBe(true)
  if (currentStatus !== undefined) expect(currentStatus).toBe(narrowed.status)
  // 事件视图若还在，就必须与权威结论对得上：这是「展示 ≠ 记录」那条不变式的可判定形式。
  if (narrowed.recordedStatus !== undefined && narrowed.status !== undefined) {
    expect(UI_TERMINAL_OF[narrowed.recordedStatus]).toBe(narrowed.status)
  }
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

  it('attributes a streaming bubble to its run before any item lands', async () => {
    // 面板按 `runId` 把「过程块」与答复归组；流式阶段条目还没落库，气泡上就必须已经有轮次归属，
    // 否则答复会暂时落到组外、等补读回来再跳一次。
    const events = [envelope(1, 'message.delta', { text: '正在' }), envelope(2, 'message.end', { text: '正在查询' })]
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        for (const event of events) options.onEvent(event)
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
    await run.start('查报警')
    await flushPromises()

    const answer = run.messages.value.find((message) => message.role === 'assistant')
    expect(answer?.runId).toBe('run-1')
    // 源序要等条目回来才由条目侧给出，实时阶段不许拿事件序号顶替。
    expect(Object.hasOwn(answer!, 'seq')).toBe(false)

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

  it('leaves code and waitMs off a tool card that succeeded without waiting for approval', async () => {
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

  it('projects the approval wait onto the tool card', async () => {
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
   * 自建而不用共用替身：`createRun` 必须带形参，才取得到第二参的键（判据 2 关心的正是
   * 「`conversationId` 这个键在不在」），另外还要 `listConversationItems` 与 `decideApproval`。
   */
  function conversationClient(
    config: {
      events?: SseEnvelope[]
      /** 按第几次订阅给不同的事件（下标从 0 起）：测「两轮各自走完」用它。 */
      eventsByCall?: SseEnvelope[][]
      /** 发完事件后挂着不结束：避免走「run.end 前断流」的兜底。数字 = 只让前 N 次订阅挂着。 */
      hold?: boolean | number
      createRun?: () => Promise<{ runId: string }>
      createConversation?: () => Promise<{ conversationId: string; title: string; createdAt: string }>
      listItems?: (conversationId: string, query: { afterSeq?: number; limit?: number }) => Promise<{ items: Item[]; nextAfter: number | null }>
      decideApproval?: (conversationId: string, itemId: string, input: { decision: 'approve' | 'reject' }) => Promise<{ runId: string }>
      getConversation?: (conversationId: string) => Promise<ConversationDetail>
      getRun?: (runId: string) => Promise<RunDetail>
    } = {}
  ) {
    let sink: ((event: SseEnvelope) => void) | undefined
    const createRun = vi.fn(async (_text: string, _options?: Record<string, unknown>) => ({ runId: 'run-1' }))
    if (config.createRun !== undefined) createRun.mockImplementation(config.createRun)
    /** 每次订阅的实参：续读游标就断言在这里（`lastEventId` 在不在、是多少）。 */
    const subscribeCalls: { runId: string; lastEventId?: number | string }[] = []
    const spied = {
      createRun,
      getRun: vi.fn(config.getRun ?? (async () => runDetail('Completed'))),
      subscribeEvents: vi.fn(async (_runId: string, subscribe: { onEvent: (event: SseEnvelope) => void; lastEventId?: number | string }) => {
        subscribeCalls.push({ runId: _runId, lastEventId: subscribe.lastEventId })
        sink = subscribe.onEvent
        for (const event of config.eventsByCall?.[subscribeCalls.length - 1] ?? config.events ?? []) subscribe.onEvent(event)
        const holdThis = config.hold === true || (typeof config.hold === 'number' && subscribeCalls.length <= config.hold)
        if (holdThis) await new Promise<void>(() => {})
      }),
      createConversation: vi.fn(
        config.createConversation ?? (async () => ({ conversationId: 'c-new', title: '新会话', createdAt: '2026-12-09T00:00:00.000Z' }))
      ),
      listConversationItems: vi.fn(config.listItems ?? (async () => ({ items: [], nextAfter: null }))),
      decideApproval: vi.fn(config.decideApproval ?? (async () => ({ runId: 'run-9' }))),
      cancelRun: vi.fn(async () => ({ runId: 'run-1', status: 'cancelling' })),
      getConversation: vi.fn(
        config.getConversation ??
          (async (conversationId: string) => ({
            conversation: { id: conversationId, title: '会话', createdAt: '2026-12-09T00:00:00.000Z', pendingApprovalCount: 0 },
          }))
      ),
    }
    /** 在流已经打开之后补发一条事件：判据 5 要往一条「已被作废」的流里塞帧。 */
    function emit(event: SseEnvelope): void {
      if (sink === undefined) throw new Error('事件流还没打开，不能补发事件')
      sink(event)
    }
    return { client: spied as unknown as LodestarClient, spied, emit, subscribeCalls }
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
    // 只读条目：消息只是条目里的一类，工具卡与审批状态都只在条目上（`/messages` 那条路在 client 已删）。
    // `id` 就是条目 id：同一条消息在两次恢复里是同一个 id，列表 diff 不会把整页当新增。
    // 每条消息都带上溯源三件套（`runId` / `seq` / `createdAtMs`），面板据此把工具卡插回时间轴；
    // 第三条的 `run_id` 是 null，所以 `runId` **键不出现**（不是空串）。
    expect(run.messages.value).toEqual([
      { id: 'msg-u1', role: 'user', text: '上一轮的问题', runId: 'run-7', seq: 1, createdAtMs: 1_760_000_000_000 },
      { id: 'msg-a1', role: 'assistant', text: '上一轮的回答', runId: 'run-7', seq: 2, createdAtMs: 1_760_000_000_000 },
      { id: 'msg-u2', role: 'user', text: '没有 runId 的老消息', seq: 3, createdAtMs: 1_760_000_000_000 },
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

  it('restores from the item endpoint only, and never reads /messages', async () => {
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

    // 一页没装满 = 没有下一页，不必再打一次空请求去换 `nextAfter: null`。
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

  it('settles the resumed run even though the previous run already had an authoritative terminal', async () => {
    const { client, spied, emit } = conversationClient({
      // 第一轮自带一条 `run.end`：订阅一打开就收口，`terminal` 随即被校正成权威值。
      events: [envelope(1, 'run.start', { conversationId: 'c1' }), envelope(2, 'run.end', { status: 'completed' })],
      hold: true,
      listItems: async () => ({ items: [pendingCall()], nextAfter: 2 }),
      decideApproval: async () => ({ runId: 'run-9' }),
    })
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()
    expect(run.status.value).toBe('completed')
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('completed')

    // 条目里那张卡还在等，用户拍板：服务端在同一会话里续跑一个新 run。
    emit(envelope(3, 'item.appended', { conversationId: 'c1', id: 'fc-9', seq: 2, type: 'function_call' }))
    await flushPromises()
    expect(run.pendingApproval.value?.itemId).toBe('fc-9')
    void run.decideApproval('approve')
    await flushPromises()
    expect(run.runId.value).toBe('run-9')

    // 新 run 收口：终态属于**它**。上一轮那条权威结论不能顶替它，否则校正被跳过、界面永远停在 verifying。
    emit(envelope(4, 'run.end', { status: 'completed' }, 'run-9'))
    await flushPromises()

    expect((spied.getRun.mock.calls.at(-1) as [string] | undefined)?.[0]).toBe('run-9')
    expect(run.status.value).toBe('completed')
    expect(expectAuthoritative(run.terminal.value, run.status.value).status).toBe('completed')
    scope.stop()
  })

  it('clears the awaiting flag of a card the items no longer report as pending', async () => {
    const approved = anItem({
      id: 'fc-9',
      seq: 2,
      type: 'function_call',
      role: null,
      call_id: 'call-9',
      payload: { name: 'device.add', arguments: '{"id":"d1"}' },
      approval_status: 'approved',
    })
    const output = anItem({
      id: 'fco-9',
      seq: 3,
      type: 'function_call_output',
      role: null,
      call_id: 'call-9',
      payload: { output: '{"ok":true}', is_error: false },
    })
    const { client, emit } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' })],
      hold: true,
      // 第一页与拍板后的补读：同一张卡，从 pending 变成「已批准且有结果」。
      // 首读不带 `afterSeq`；补读带游标——分页之后「读了几次」不再等于「问到第几页」。
      listItems: async (_id: string, query: { afterSeq?: number }) =>
        query.afterSeq === undefined ? { items: [pendingCall()], nextAfter: null } : { items: [approved, output], nextAfter: null },
      decideApproval: async () => ({ runId: 'run-9' }),
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()
    expect(run.tools.value.map((tool) => [tool.status, tool.awaitingApproval])).toEqual([['running', true]])

    // 续跑的那条流一直挂着（`hold`）：不 await 拍板，否则这条用例永远不结束。
    void run.decideApproval('approve')
    await flushPromises()
    // 拍板后服务端的 output 落库并通知；补读要靠这条通知触发（与真机顺序一致）。
    emit(envelope(3, 'item.appended', { conversationId: 'c1', id: 'fco-9', seq: 3, type: 'function_call_output' }, 'run-9'))
    await flushPromises()

    expect(run.pendingApproval.value).toBeNull()
    // 结局和平常的调用一样：卡上不许再留「还在等」的标记，否则界面永远画成执行中。
    expect(run.tools.value.map((tool) => [tool.status, tool.awaitingApproval])).toEqual([['ok', undefined]])
    scope.stop()
  })

  it('keeps the pending approval when an incremental page does not contain it', async () => {
    let reads = 0
    const { client, emit } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' })],
      hold: true,
      // 首读整页：那张卡在。增量页：只有后来落库的一条消息——不含卡，不代表卡没了。
      listItems: async () => {
        reads += 1
        return reads === 1
          ? { items: [pendingCall()], nextAfter: 2 }
          : { items: [anItem({ id: 'msg-9', seq: 9, role: 'assistant', payload: { content: '后续答复' } })], nextAfter: 9 }
      },
    })
    const { run, scope } = mount(client)

    void run.start('把阀门关掉')
    await flushPromises()
    // 首读由第一条通知触发：整页 read（不带游标），那张卡铺出来。
    emit(envelope(2, 'item.appended', { conversationId: 'c1', id: 'fc-9', seq: 2, type: 'function_call' }))
    await flushPromises()
    expect(run.pendingApproval.value?.itemId).toBe('fc-9')

    // 任意一条与卡无关的条目落库都会触发一次增量补读；这一页里没有卡。
    emit(envelope(9, 'item.appended', { conversationId: 'c1', id: 'msg-9', seq: 9, type: 'message', role: 'assistant' }))
    await flushPromises()
    expect(reads).toBe(2)

    // 入口不能消失：绝对投影不是「这一页没有就没有」。
    expect(run.pendingApproval.value?.itemId).toBe('fc-9')
    scope.stop()
  })

  it('drops the pending approval once an incremental page shows it decided', async () => {
    let reads = 0
    const { client, emit } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' })],
      hold: true,
      listItems: async () => {
        reads += 1
        // 第二页带回同一张卡，但已经批过：这时候才该收口。
        // 第二页既带回那张卡（已批过）也带回更新的条目；触发这一页的是后面那条通知（seq 9）。
        return reads === 1
          ? { items: [pendingCall()], nextAfter: 2 }
          : {
              items: [pendingCall({ approval_status: 'approved' }), anItem({ id: 'msg-9', seq: 9, role: 'assistant', payload: { content: '后续答复' } })],
              nextAfter: 9,
            }
      },
    })
    const { run, scope } = mount(client)

    void run.start('把阀门关掉')
    await flushPromises()
    emit(envelope(2, 'item.appended', { conversationId: 'c1', id: 'fc-9', seq: 2, type: 'function_call' }))
    await flushPromises()
    expect(run.pendingApproval.value?.itemId).toBe('fc-9')

    emit(envelope(9, 'item.appended', { conversationId: 'c1', id: 'msg-9', seq: 9, type: 'message', role: 'assistant' }))
    await flushPromises()

    expect(run.pendingApproval.value).toBeNull()
    scope.stop()
  })

  it('keeps the screen on the conversation the user switched to when an old approval lands late', async () => {
    let resolveDecision: ((value: { runId: string }) => void) | undefined
    const { client } = conversationClient({
      hold: true,
      listItems: async () => ({ items: [pendingCall()], nextAfter: 2 }),
      decideApproval: async () =>
        await new Promise<{ runId: string }>((resolve) => {
          resolveDecision = resolve
        }),
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()
    expect(run.pendingApproval.value?.itemId).toBe('fc-9')

    // 拍板请求在飞的时候用户切走了：裁决属于 c1，不许接管 c2 的屏。
    void run.decideApproval('approve')
    await flushPromises()
    await run.restoreConversation('c2')
    await flushPromises()
    resolveDecision?.({ runId: 'run-9' })
    await flushPromises()

    expect(run.conversationId.value).toBe('c2')
    expect(run.runId.value).toBeUndefined()
    expect(run.status.value).not.toBe('streaming')
    scope.stop()
  })

  it('clears the previous conversation when a start names another one', async () => {
    const { client, spied } = conversationClient({
      hold: true,
      listItems: async () => ({ items: [pendingCall()], nextAfter: 2 }),
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()
    expect(run.messages.value).toEqual([])
    expect(run.pendingApproval.value?.itemId).toBe('fc-9')

    // 公开承诺：显式给了别的会话就用它。那就等于换一段历史——旧会话的消息与那张卡都不许留在屏上
    // （游标同理清空，否则新会话里 seq 更小的条目会被当成重连重发丢掉）。
    void run.start('B 会话的第一句', { conversationId: 'c2' })
    await flushPromises()

    expect(run.messages.value.map((message) => message.text)).toEqual(['B 会话的第一句'])
    expect(run.pendingApproval.value).toBeNull()
    expect(spied.createRun.mock.calls[0]?.[1]).toMatchObject({ conversationId: 'c2' })
    scope.stop()
  })

  it('retries the first item read at run.end when it failed, so the approval entry still appears', async () => {
    let reads = 0
    const { client } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' }), envelope(4, 'run.end', { status: 'completed' })],
      hold: true,
      // 首读失败一次（网络抖动）；服务端停在等审批之后不会再发条目通知，只剩收口那次补读能救。
      listItems: async () => {
        reads += 1
        if (reads === 1) throw new Error('socket hang up')
        return { items: [pendingCall()], nextAfter: 2 }
      },
    })
    const { run, scope } = mount(client)

    void run.start('把阀门关掉')
    await flushPromises()

    // 收口补读是最后一次机会：它必须无条件发生（首读失败时条目视图仍不算建立）。
    expect(reads).toBeGreaterThanOrEqual(2)
    expect(run.pendingApproval.value?.itemId).toBe('fc-9')
    scope.stop()
  })

  it('claims the local bubble instead of drawing the same words twice', async () => {
    const { client, emit } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' })],
      hold: true,
      listItems: async () => ({
        items: [
          anItem({ id: 'msg-1', seq: 1, role: 'user', payload: { content: '新问题' } }),
          anItem({ id: 'msg-2', seq: 2, role: 'assistant', payload: { content: '前半句后半句' } }),
        ],
        nextAfter: 2,
      }),
    })
    const { run, scope } = mount(client)

    void run.start('新问题')
    await flushPromises()
    // 答案正流到「后半句」，首读（整页）这时候回来：条目与本地是同一句话的两个身份。
    emit(envelope(2, 'message.delta', { text: '前半句' }))
    emit(envelope(3, 'message.delta', { text: '后半句' }))
    emit(envelope(4, 'item.appended', { conversationId: 'c1', id: 'msg-2', seq: 2, type: 'message', role: 'assistant' }))
    await flushPromises()

    expect(run.messages.value.map((message) => [message.role, message.text])).toEqual([
      ['user', '新问题'],
      ['assistant', '前半句后半句'],
    ])
    scope.stop()
  })

  it('does not take over the screen when a conversation being created answers late', async () => {
    let resolveCreate: ((value: { conversationId: string; title: string; createdAt: string }) => void) | undefined
    const { client } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' })],
      hold: true,
      createConversation: async () =>
        await new Promise((resolve) => {
          resolveCreate = resolve
        }),
    })
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()
    expect(run.conversationId.value).toBe('c1')

    // 建会话的请求还在飞，用户已经在当前会话里发了下一句。
    void run.newConversation()
    await flushPromises()
    void run.start('第二句')
    await flushPromises()
    resolveCreate?.({ conversationId: 'c-new', title: '新会话', createdAt: '2026-12-09T00:00:00.000Z' })
    await flushPromises()

    // 会话照建（调用方拿到了 id），但界面不许被这半拍清掉。
    expect(run.conversationId.value).toBe('c1')
    expect(run.messages.value.filter((message) => message.role === 'user').map((message) => message.text)).toEqual(['第一句', '第二句'])
    scope.stop()
  })

  it('cancels the run still streaming before it submits the next line', async () => {
    const { client, spied } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' })],
      hold: true,
    })
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()
    expect(run.status.value).toBe('streaming')

    // 同一会话只许一轮：不显式取消，服务端那一轮照跑照计费，这一句必撞 409 conversation_busy。
    void run.start('第二句')
    await flushPromises()

    expect((spied.cancelRun.mock.calls[0] as unknown as [string] | undefined)?.[0]).toBe('run-1')
    scope.stop()
  })

  it('clears the previous error once the resumed run is followed', async () => {
    const { client, spied, emit } = conversationClient({
      events: [
        envelope(1, 'run.start', { conversationId: 'c1' }),
        envelope(2, 'error', { code: 'INTERNAL', message: '上一轮炸了' }),
        envelope(3, 'run.end', { status: 'failed' }),
      ],
      hold: true,
      listItems: async () => ({ items: [pendingCall()], nextAfter: 2 }),
      decideApproval: async () => ({ runId: 'run-9' }),
    })
    spied.getRun.mockImplementation(async () => runDetail('Running'))
    const { run, scope } = mount(client)

    void run.start('第一句')
    await flushPromises()
    expect(run.error.value?.code).toBe('INTERNAL')

    emit(envelope(3, 'item.appended', { conversationId: 'c1', id: 'fc-9', seq: 2, type: 'function_call' }))
    await flushPromises()
    void run.decideApproval('approve')
    await flushPromises()

    // 错误属于上一轮：续跑的界面不该继续挂着它的红字。
    expect(run.error.value).toBeUndefined()
    scope.stop()
  })

  it('fills the answer of a later round even when an earlier round already answered', async () => {
    let reads = 0
    const { client } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' }), envelope(2, 'run.end', { status: 'completed', answer: '只有 answer 的答复' })],
      hold: true,
      listItems: async () => {
        reads += 1
        return {
          items: [anItem({ id: 'msg-1', seq: 1, role: 'assistant', payload: { content: '上一轮的答复' } })],
          nextAfter: 1,
        }
      },
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()
    expect(run.messages.value.map((message) => message.text)).toEqual(['上一轮的答复'])

    void run.start('第二句')
    await flushPromises()

    // 会话里早就有 assistant 气泡，但这一轮一条都没有：answer 必须补进来（按会话判会恒假）。
    expect(run.messages.value.map((message) => message.text)).toContain('只有 answer 的答复')
    expect(reads).toBeGreaterThan(0)
    scope.stop()
  })

  it('takes the item cursor from the server nextAfter, not from the visible page', async () => {
    let reads = 0
    const { client, spied, emit } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' })],
      hold: true,
      listItems: async () => {
        reads += 1
        // 服务端页尾是 9（后面几条对客户端不可见），可见的最后一条只有 2。
        return {
          items: [
            anItem({ id: 'msg-1', seq: 1, role: 'user', payload: { content: '问' } }),
            anItem({ id: 'msg-2', seq: 2, role: 'assistant', payload: { content: '答' } }),
          ],
          nextAfter: reads === 1 ? 9 : 10,
        }
      },
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()
    // 恢复本身不开流：起一条当前代的流，才能拿到补发通道。
    void run.start('再问一句')
    await flushPromises()
    emit(envelope(10, 'item.appended', { conversationId: 'c1', id: 'msg-10', seq: 10, type: 'message', role: 'assistant' }))
    await flushPromises()

    expect(spied.listConversationItems.mock.calls[1]?.[1]).toMatchObject({ afterSeq: 9 })
    scope.stop()
  })

  it('keeps the current conversation on screen when the next one fails to load', async () => {
    const { client } = conversationClient({
      listItems: async (conversationId: string) => {
        if (conversationId === 'c2') throw new Error('boom')
        return { items: [anItem({ id: 'msg-1', seq: 1, role: 'user', payload: { content: '原会话的问题' } })], nextAfter: null }
      },
    })
    const { run, scope } = mount(client)

    await run.restoreConversation('c1')
    await flushPromises()
    expect(run.messages.value.map((message) => message.text)).toEqual(['原会话的问题'])

    await run.restoreConversation('c2')
    await flushPromises()

    // 读失败是面板上的一次点击：屏不空、会话不变，只写一条错误。
    expect(run.conversationId.value).toBe('c1')
    expect(run.messages.value.map((message) => message.text)).toEqual(['原会话的问题'])
    expect(run.error.value).toBeDefined()
    scope.stop()
  })

  it('asks the store again when stop is pressed while waiting for the record', async () => {
    const getRun = vi.fn(async () => runDetail('Running'))
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun,
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        options.onEvent(envelope(1, 'run.end', { status: 'completed' }))
      }),
      cancelRun: vi.fn(async () => undefined),
    } as unknown as LodestarClient
    const { run, scope } = mount(client)

    await run.start('查报警')
    await flushPromises()
    await vi.waitFor(() => expect(getRun).toHaveBeenCalledTimes(2))
    expect(run.status.value).toBe('verifying')

    // 重试已用尽、连接也没了：此刻点停止不该是 no-op，至少再问库一次。
    run.stop()
    await vi.waitFor(() => expect(getRun).toHaveBeenCalledTimes(3))
    scope.stop()
  })

  it('runs the whole chain end to end: a start, an item.appended that puts the call on hold, one approval, then the resumed run', async () => {
    let reads = 0
    const { client, spied, emit } = conversationClient({
      events: [envelope(3, 'run.start', { conversationId: 'c1' })],
      hold: true,
      // 第一页（恢复）是空的；增量补读回来的才是那张还在等人的调用——`item.appended` 只是通知，正文在条目里。
      listItems: async () => {
        reads += 1
        return reads === 1 ? { items: [], nextAfter: null } : { items: [pendingCall()], nextAfter: 2 }
      },
      decideApproval: async () => ({ runId: 'run-9' }),
    })
    const { run, scope } = mount(client)

    // 面板的起手是「打开一个会话」：这一步把条目视图建立起来（`itemsLoaded`），后面的补读才有基准。
    await run.restoreConversation('c1')
    await flushPromises()
    expect(run.pendingApproval.value).toBeNull()

    // 订阅会一直挂着（`hold`）：不 await `start()`，否则这条用例永远不结束。
    void run.start('把阀门关掉')
    await flushPromises()
    expect(run.conversationId.value).toBe('c1')
    // 起手没有任何待审批：这条链上已经没有 `confirmation.required` 事件可依赖。
    expect(run.pendingApproval.value).toBeNull()

    emit(envelope(2, 'item.appended', { conversationId: 'c1', id: 'fc-9', seq: 2, type: 'function_call' }))
    await flushPromises()

    // 挂起来自「通知 + 补读」：读的是当前会话的条目，判据是条目里的 `approval_status`。
    expect(spied.listConversationItems.mock.calls.at(-1)?.[0]).toBe('c1')
    expect(run.pendingApproval.value).toEqual({
      itemId: 'fc-9',
      tool: 'device.add',
      arguments: '{"id":"d1"}',
      expiresAtMs: 1_760_000_060_000,
    })
    expect(run.tools.value.map((tool) => [tool.id, tool.awaitingApproval])).toEqual([['call-9', true]])

    void run.decideApproval('approve')
    await flushPromises()

    // 一个键的上行 → 清卡 → 订阅服务端续跑的那一轮。整条链不经过任何确认模块。
    expect(spied.decideApproval.mock.calls[0]).toEqual(['c1', 'fc-9', { decision: 'approve' }])
    expect(run.pendingApproval.value).toBeNull()
    expect(spied.subscribeEvents.mock.calls.at(-1)?.[0]).toBe('run-9')
    expect(run.runId.value).toBe('run-9')
    expect(run.status.value).toBe('streaming')
    scope.stop()
  })

  it('boots the item view with one full first read, so a fresh conversation that hangs on an approval is not ignored', async () => {
    let reads = 0
    const { client, spied, emit } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c-new' }), envelope(2, 'message.delta', { text: '先去关阀门' })],
      hold: true,
      // 第一页就是那张已经挂起的调用；之后没有新条目（只为数清调用次数）。
      listItems: async () => {
        reads += 1
        return reads === 1 ? { items: [pendingCall()], nextAfter: 2 } : { items: [], nextAfter: 2 }
      },
    })
    const { run, scope } = mount(client)

    // 从未 restore：这个会话的条目视图是空的（`itemsLoaded === false`），也就是「新开会话直接发第一句」。
    void run.start('把阀门关掉')
    await flushPromises()
    expect(run.pendingApproval.value).toBeNull()

    emit(envelope(3, 'item.appended', { conversationId: 'c-new', id: 'fc-9', seq: 2, type: 'function_call' }))
    await flushPromises()

    // 首读是**整表**（不带游标）：没有视图就没有增量基准，拿 `afterSeq: 0` 当增量读会漏掉 seq 0 那条。
    expect(spied.listConversationItems.mock.calls[0]).toEqual(['c-new', { limit: 200 }])
    // 于是新会话第一轮挂起的审批也能浮出来——这正是「吞掉 item.appended」会弄丢的那张卡。
    expect(run.pendingApproval.value?.itemId).toBe('fc-9')

    // 视图建立之后回到增量：两条通知合成一次带游标的补读。
    emit(envelope(4, 'item.appended', { conversationId: 'c-new', id: 'msg-3', seq: 3, type: 'message', role: 'assistant' }))
    emit(envelope(5, 'item.appended', { conversationId: 'c-new', id: 'msg-4', seq: 4, type: 'message', role: 'assistant' }))
    await flushPromises()

    expect(spied.listConversationItems).toHaveBeenCalledTimes(2)
    expect(spied.listConversationItems.mock.calls[1]).toEqual(['c-new', { afterSeq: 2, limit: 200 }])
    scope.stop()
  })

  it('settles a 409 approval silently, and reports a card that is gone', async () => {
    async function outcome(makeError: () => LodestarError) {
      let decided = false
      const { client, spied } = conversationClient({
        hold: true,
        // 409 之后的补读里这条已经不是 pending 了：服务端早就有结论。
        listItems: async () => ({ items: [pendingCall({ approval_status: decided ? 'approved' : 'pending' })], nextAfter: null }),
        decideApproval: async () => {
          decided = true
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
      // 首读给一条历史；增量页带回本轮刚落库的 user（与本地气泡同文）——认领它，别画第二遍。
      listItems: async () =>
        spied.listConversationItems.mock.calls.length <= 1
          ? { items: [anItem({ id: 'msg-4', seq: 4, role: 'user', payload: { content: '历史' } })], nextAfter: 4 }
          : { items: [anItem({ id: 'msg-5', seq: 5, role: 'user', payload: { content: '第二句' } })], nextAfter: 5 },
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
    // 增量页里带回了本轮刚落库的 user 条目：它与本地气泡是同一句话，屏上只能有一条。
    expect(run.messages.value.map((message) => message.text)).toEqual(['历史', '第二句'])
    scope.stop()
  })
  it('collapses the segments of one answer when the stored message arrives', async () => {
    // 真机（面板 D3）：一轮答复被切成两段、各成一条本地气泡，条目把整段带回来后，
    // 只认领第一条会让后半段留在屏上，用户看到同一句话说两遍。
    const { client, emit } = conversationClient({
      events: [envelope(1, 'run.start', { conversationId: 'c1' })],
      hold: true,
      listItems: async () => ({
        items: [
          anItem({ id: 'msg-1', seq: 1, role: 'user', payload: { content: '新问题' } }),
          anItem({ id: 'msg-2', seq: 2, role: 'assistant', payload: { content: '第一段第二段' } }),
        ],
        nextAfter: 2,
      }),
    })
    const { run, scope } = mount(client)

    void run.start('新问题')
    await flushPromises()
    emit(envelope(2, 'message.delta', { text: '第一段' }))
    emit(envelope(3, 'message.end', { text: '第一段' }))
    emit(envelope(4, 'message.delta', { text: '第二段' }))
    emit(envelope(5, 'message.end', { text: '第二段' }))
    await flushPromises()
    emit(envelope(6, 'item.appended', { conversationId: 'c1', id: 'msg-2', seq: 2, type: 'message', role: 'assistant' }))
    await flushPromises()

    expect(run.messages.value.map((message) => [message.role, message.text])).toEqual([
      ['user', '新问题'],
      ['assistant', '第一段第二段'],
    ])
    scope.stop()
  })
  describe('attachRun and resuming a conversation', () => {
    /** 会话详情桩：`activeRunId` 缺省**不出现这个键**（服务端口径：没有在跑的 run 就没有它）。 */
    function detailOf(activeRunId?: string) {
      return async (conversationId: string): Promise<ConversationDetail> => ({
        conversation: {
          id: conversationId,
          title: '会话',
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
          pendingApprovalCount: 0,
          ...(activeRunId === undefined ? {} : { activeRunId }),
        },
      })
    }

    it('attaches to a run, receives its events, and closes out on run.end — even after an earlier run already closed out', async () => {
      // `attachRun` 先读一次归属、`run.end` 之后校正再读一次：按 runId 给结论，不依赖调用顺序。
      const getRun = vi.fn(async (runId: string) => (runId === 'run-2' ? runDetail('Failed', undefined, 'c1') : runDetail('Completed', undefined, 'c1')))
      const { client } = conversationClient({
        eventsByCall: [
          [envelope(1, 'message.delta', { text: '第一轮' }), envelope(2, 'run.end', { status: 'Completed', answer: '第一轮' })],
          [envelope(1, 'message.delta', { text: '第二轮' }, 'run-2')],
        ],
        getRun,
      })
      const { run, scope } = mount(client)
      await run.restoreConversation('c1')

      await run.attachRun('run-1')
      await flushPromises()
      // 屏幕被切到这条 run 上（restore 之后 `runId` 本来是空的），事件照常进屏、run.end 收口。
      expect(run.runId.value).toBe('run-1')
      expect(run.messages.value.map((message) => message.text)).toContain('第一轮')
      expect(run.status.value).toBe('completed')
      expect(run.terminal.value?.authoritative).toBe(true)

      // 再来一条：订阅立刻结束、没有 run.end。上一轮的权威终态必须被丢掉，
      // 否则新 run 的收口会被「authoritative 就跳过校正」挡住，界面永远停在上一条的结论上。
      await run.attachRun('run-2')
      expect(run.messages.value.map((message) => message.text)).toContain('第二轮')
      expect(run.status.value).toBe('failed')
      expect(run.terminal.value?.authoritative).toBe(true)
      scope.stop()
    })

    it('resumes a conversation from the seq it was left at', async () => {
      const { client, emit, subscribeCalls } = conversationClient({
        events: [envelope(1, 'run.start', { conversationId: 'c1' }), envelope(2, 'message.delta', { text: '第一段' })],
        hold: 1,
        getConversation: detailOf('run-1'),
        // 归属校验要读这条 run 的会话：它属于 c1，才允许切回来。
        getRun: async () => runDetail('Running', undefined, 'c1'),
      })
      const { run, scope } = mount(client)

      void run.start('第一句')
      await flushPromises()
      emit(envelope(3, 'message.delta', { text: '第二段' }))
      await flushPromises()
      // 切走：读另一会话的历史，这一动会 `abortActive()` 断掉 c1 的流。
      await run.restoreConversation('c2')
      // 切回来接着看：先复原 c1 的屏，再从游标重订一次。
      await run.restoreConversation('c1', { resume: true })

      expect(subscribeCalls.map((call) => call.runId)).toEqual(['run-1', 'run-1'])
      // 不传游标等于从头回放：那样「第一段」会再来一遍、而真正断点之后的事件顺序也保不住。
      expect(subscribeCalls[1]?.lastEventId).toBe(3)
      scope.stop()
    })

    it('reads the history and subscribes to nothing when the conversation has no active run', async () => {
      const { client, spied } = conversationClient({
        listItems: async () => ({
          items: [anItem({ id: 'msg-1', seq: 1, role: 'user', payload: { content: '旧问题' } })],
          nextAfter: 1,
        }),
      })
      const { run, scope } = mount(client)

      await run.restoreConversation('c1', { resume: true })

      expect(spied.subscribeEvents).not.toHaveBeenCalled()
      expect(spied.getConversation).toHaveBeenCalledWith('c1')
      expect(run.messages.value.map((message) => message.text)).toEqual(['旧问题'])
      expect(run.status.value).toBe('idle')
      scope.stop()
    })

    it('keeps the restored screen and reports the real code when attaching fails', async () => {
      const { client, spied } = conversationClient({
        listItems: async () => ({
          items: [anItem({ id: 'msg-1', seq: 1, role: 'user', payload: { content: '旧问题' } })],
          nextAfter: 1,
        }),
        getConversation: detailOf('run-9'),
        getRun: async () => {
          throw new LodestarError('conversation_not_found', '会话不存在', { status: 404 })
        },
      })
      spied.subscribeEvents.mockRejectedValueOnce(new LodestarError('conversation_not_found', '会话不存在', { status: 404 }))
      const { run, scope } = mount(client)

      // 不抛：用户切回来是为了看历史，历史已经在屏幕上了。
      await expect(run.restoreConversation('c1', { resume: true })).resolves.toBeUndefined()

      expect(run.messages.value.map((message) => message.text)).toEqual(['旧问题'])
      expect(run.error.value?.code).toBe('conversation_not_found')
      scope.stop()
    })

    it('keeps the cursor per conversation, so neither session resumes at the other one’s position', async () => {
      const createRun = vi.fn().mockResolvedValueOnce({ runId: 'run-1' }).mockResolvedValueOnce({ runId: 'run-2' })
      const { client, emit, subscribeCalls } = conversationClient({
        createRun: createRun as unknown as () => Promise<{ runId: string }>,
        hold: 2,
        // 每条 run 归属它自己那个会话：归属校验按 runId 判。
        getRun: async (runId: string) => runDetail('Running', undefined, runId === 'run-2' ? 'c2' : 'c1'),
        getConversation: async (conversationId: string) => ({
          conversation: {
            id: conversationId,
            title: '会话',
            createdAt: '2026-12-09T00:00:00.000Z',
            updatedAt: '2026-12-09T00:00:00.000Z',
            pendingApprovalCount: 0,
            activeRunId: conversationId === 'c1' ? 'run-1' : 'run-2',
          },
        }),
      })
      const { run, scope } = mount(client)

      // c1：跑到 seq 5。
      void run.start('第一句')
      await flushPromises()
      emit(envelope(1, 'run.start', { conversationId: 'c1' }))
      emit(envelope(5, 'message.delta', { text: 'c1 的末条' }))
      await flushPromises()
      await run.restoreConversation('c2')

      // c2：跑到 seq 2。
      void run.start('第二句')
      await flushPromises()
      // 事件自带 runId：`handleEvent` 按「这条帧属于哪条 run」过滤，写错就被丢掉。
      emit(envelope(1, 'run.start', { conversationId: 'c2' }, 'run-2'))
      emit(envelope(2, 'message.delta', { text: 'c2 的末条' }, 'run-2'))
      await flushPromises()

      await run.restoreConversation('c1', { resume: true })
      await run.restoreConversation('c2', { resume: true })

      expect(subscribeCalls.map((call) => [call.runId, call.lastEventId])).toEqual([
        ['run-1', undefined],
        ['run-2', undefined],
        ['run-1', 5],
        ['run-2', 2],
      ])
      scope.stop()
    })

    it('refuses to attach while the screen has no conversation, and leaves the status alone', async () => {
      const { client, spied } = conversationClient()
      const { run, scope } = mount(client)

      await expect(run.attachRun('run-1')).rejects.toThrow('attachRun 需要屏上已有一个会话')
      // 连归属都没得判：这一支必须在读 run 之前就拒掉。
      expect(spied.getRun).not.toHaveBeenCalled()
      expect(run.status.value).toBe('idle')
      scope.stop()
    })

    it('attaches to a run that already finished and takes the terminal state from the store', async () => {
      const { client, spied } = conversationClient({ getRun: async () => runDetail('Completed', undefined, 'c1') })
      const { run, scope } = mount(client)
      await run.restoreConversation('c1')

      // 这条 run 早就跑完了：订阅立刻结束，一帧 `run.end` 都没有。
      await run.attachRun('run-7')

      expect(spied.subscribeEvents).toHaveBeenCalledTimes(1)
      expect(run.status.value).toBe('completed')
      expect(run.terminal.value?.authoritative).toBe(true)
      // 「流在 run.end 前结束」是切回来时的常态，不是故障：库说 Completed，error 必须干净。
      expect(run.error.value).toBeUndefined()
      scope.stop()
    })

    it('replays from the event head without drawing a second tool card, and tool.end still settles it', async () => {
      // 刷新页面 / 新标签页：`cursors` 为空，订阅从事件头回放。条目投影已经把 call-1 那张卡画出来了，
      // 回放的 tool.start 若再 push 一张同 id 的卡，屏上就是两张，而 tool.end 只认第一张——
      // 第二张会永远画成「运行中」。
      const { client } = conversationClient({
        listItems: async () => ({
          items: [
            anItem({ id: 'msg-1', seq: 1, role: 'user', payload: { content: '查报警' } }),
            anItem({ id: 'fc-1', seq: 2, type: 'function_call', role: null, call_id: 'call-1', payload: { name: 'alarm.query', arguments: '{}' } }),
            anItem({ id: 'fco-1', seq: 3, type: 'function_call_output', role: null, call_id: 'call-1', payload: { output: '{"ok":true}', is_error: false } }),
          ],
          nextAfter: 3,
        }),
        events: [
          envelope(1, 'run.start', { conversationId: 'c1' }),
          envelope(2, 'tool.start', { toolCallId: 'call-1', toolName: 'alarm.query', kind: 'business.query' }),
          envelope(3, 'tool.end', { toolCallId: 'call-1', toolName: 'alarm.query', ok: true, elapsedMs: 12 }),
          envelope(4, 'run.end', { status: 'Completed', answer: '好了' }),
        ],
        getRun: async () => runDetail('Completed', undefined, 'c1'),
      })
      const { run, scope } = mount(client)

      await run.restoreConversation('c1')
      // 条目先画出来的那张（恢复的是历史，还没有任何事件）。
      expect(run.tools.value).toHaveLength(1)

      await run.attachRun('run-1')
      await flushPromises()

      // 回放的三帧（start / end）不许把同一张卡画成两张。
      expect(run.tools.value).toHaveLength(1)
      // 而且那张卡必须被 tool.end 收口：不是一张 ok、一张永远 running。
      expect(run.tools.value[0]).toMatchObject({ id: 'call-1', name: 'alarm.query', status: 'ok', elapsedMs: 12 })
      expect(run.status.value).toBe('completed')
      scope.stop()
    })

    it('draws the chart a replayed conversation carries on its function_call_output', async () => {
      // 历史会话只读条目：图不挂在条目里，重放就是一张没有图的卡（这正是面板 0.3.2 报的那个问题）。
      const chart = { kind: 'line' as const, x: ['12-01', '12-02'], series: [{ name: '告警数', y: [3, 5] }] }
      const { client } = conversationClient({
        listItems: async () => ({
          items: [
            anItem({ id: 'msg-1', seq: 1, role: 'user', payload: { content: '近三天趋势' } }),
            anItem({ id: 'fc-1', seq: 2, type: 'function_call', role: null, call_id: 'call-1', payload: { name: 'alarm.trend', arguments: '{}' } }),
            anItem({
              id: 'fco-1',
              seq: 3,
              type: 'function_call_output',
              role: null,
              call_id: 'call-1',
              payload: { output: '{"ok":true}', is_error: false, chart },
            }),
          ],
          nextAfter: 3,
        }),
      })
      const { run, scope } = mount(client)

      await run.restoreConversation('c1')

      expect(run.tools.value).toHaveLength(1)
      expect(run.tools.value[0]?.status).toBe('ok')
      expect(run.tools.value[0]?.chart).toEqual(chart)
      scope.stop()
    })

    it('refuses a run that belongs to another conversation, and leaves the screen untouched', async () => {
      const { client, spied } = conversationClient({
        listItems: async () => ({
          items: [anItem({ id: 'msg-1', seq: 1, role: 'user', payload: { content: '旧问题' } })],
          nextAfter: 1,
        }),
        // 这条 run 属于 c2，而屏上是 c1：错传别人的 runId。
        getRun: async () => runDetail('Running', undefined, 'c2'),
      })
      const { run, scope } = mount(client)
      await run.restoreConversation('c1')
      const before = run.messages.value.map((message) => message.text)

      await expect(run.attachRun('run-2')).rejects.toThrow('attachRun 拒绝')

      // 一帧都没订阅：回放的 `run.start` 一旦进来，就会把 `conversationId` 写成 c2、整屏被静默换掉。
      expect(spied.subscribeEvents).not.toHaveBeenCalled()
      expect(run.conversationId.value).toBe('c1')
      expect(run.messages.value.map((message) => message.text)).toEqual(before)
      expect(run.runId.value).toBeUndefined()
      scope.stop()
    })

    it('stamps a live tool card with the run it belongs to and the event seq', async () => {
      const { client } = conversationClient({
        events: [
          envelope(1, 'run.start', { conversationId: 'c1' }),
          envelope(5, 'tool.start', { toolCallId: 'call-live', toolName: 'device.add', argsSummary: { id: 'd1' } }),
        ],
        hold: true,
      })
      const { run, scope } = mount(client)

      void run.start('把阀门关掉')
      await flushPromises()

      const card = run.tools.value.find((tool) => tool.id === 'call-live')
      // 面板要把这张卡插回时间轴：归属与源序只能来自事件本身（条目里还没有这条调用）。
      expect(card).toMatchObject({ runId: 'run-1', seq: 5 })
      // 事件里没有条目 id：实时建的卡看不见审批锚点，条目补读回来认领后才补上。
      expect(Object.hasOwn(card ?? {}, 'itemId')).toBe(false)
      // 事件没有落库时间：不拿「现在」冒充，实时阶段由面板用本地时钟。
      expect(Object.hasOwn(card ?? {}, 'createdAtMs')).toBe(false)
      scope.stop()
    })

    it('keeps the item-side seq and storage time when tool.start hits a card that came from items', async () => {
      const { client } = conversationClient({
        listItems: async () => ({
          items: [pendingCall({ seq: 2, run_id: 'run-1', created_at: 1_765_000_000_500 })],
          nextAfter: 2,
        }),
        events: [
          envelope(1, 'run.start', { conversationId: 'c1' }),
          envelope(9, 'tool.start', { toolCallId: 'call-9', toolName: 'device.add', argsSummary: { id: 'd1' } }),
        ],
        hold: true,
        getConversation: detailOf('run-1'),
        getRun: async () => runDetail('Running', undefined, 'c1'),
      })
      const { run, scope } = mount(client)

      // 刷新后打开一条正在跑的会话：条目先画出这张卡，事件流再从事件头回放同一个 `tool.start`。
      // 不 await：事件的订阅会一直挂着（`hold: true`），而回放的帧在 subscribe 调用里同步送到。
      void run.restoreConversation('c1', { resume: true })
      await flushPromises()

      expect(run.tools.value).toHaveLength(1)
      // 条目侧的值更权威：事件的 `seq: 9` 只是回放位置，不是这张卡的源序。
      expect(run.tools.value[0]).toMatchObject({ seq: 2, createdAtMs: 1_765_000_000_500 })
      scope.stop()
    })

    it('pages through a history longer than one page and lays every item down', async () => {
      // 450 条 = 200 / 200 / 50。只读一页会让这个会话的历史停在 200 条上，界面像本对话丢了一半。
      const all = Array.from({ length: 450 }, (_, index) =>
        anItem({ id: `m-${index + 1}`, seq: index + 1, role: 'user', payload: { content: `第 ${index + 1} 句` } })
      )
      const { client, spied } = conversationClient({
        listItems: async (_conversationId: string, query: { afterSeq?: number }) => {
          const cursor = query.afterSeq ?? -1
          const page = all.filter((item) => item.seq > cursor).slice(0, 200)
          // 与真实服务端同形：`nextAfter` 是本页最后一条的 `seq`，没有了才是 `null`。
          return { items: page, nextAfter: page.length === 0 ? null : page[page.length - 1]!.seq }
        },
      })
      const { run, scope } = mount(client)

      await run.restoreConversation('c1')
      await flushPromises()

      // 三次请求、每页按游标接力；最后那页只装了 50 条，不必再打一次空请求去换 `null`。
      expect(spied.listConversationItems).toHaveBeenCalledTimes(3)
      expect(spied.listConversationItems.mock.calls.map((call) => call[1])).toEqual([
        { limit: 200 },
        { afterSeq: 200, limit: 200 },
        { afterSeq: 400, limit: 200 },
      ])
      expect(run.messages.value).toHaveLength(450)
      expect(run.messages.value[449]?.text).toBe('第 450 句')
      scope.stop()
    })

    it('stops writing when the caller leaves the conversation halfway through the pages', async () => {
      const secondPage = deferred<{ items: Item[]; nextAfter: number | null }>()
      const { client } = conversationClient({
        listItems: async (conversationId: string, query: { afterSeq?: number }) => {
          if (conversationId === 'c2') {
            return { items: [anItem({ id: 'c2-1', seq: 1, role: 'user', payload: { content: 'c2 的历史' } })], nextAfter: null }
          }
          if (query.afterSeq === undefined) {
            // 首页必须是满页，才会继续翻下去（`seq` 无空洞：页尾 − 游标 = 本页原始条数）。
            return {
              items: Array.from({ length: 3 }, (_, index) =>
                anItem({ id: `c1-${index + 1}`, seq: index + 1, role: 'user', payload: { content: `c1 第 ${index + 1} 句` } })
              ),
              nextAfter: 200,
            }
          }
          return secondPage.promise
        },
      })
      const { run, scope } = mount(client)

      // 第一页回来之后用户切去了 c2：第二页这时才回来，它属于一个已经不看了的会话。
      const restoring = run.restoreConversation('c1')
      await flushPromises()
      await run.restoreConversation('c2')
      secondPage.resolve({ items: [anItem({ id: 'c1-201', seq: 201, role: 'user', payload: { content: 'c1 第 201 句' } })], nextAfter: null })
      await restoring
      await flushPromises()

      expect(run.conversationId.value).toBe('c2')
      expect(run.messages.value.map((message) => message.text)).toEqual(['c2 的历史'])
      scope.stop()
    })
  })
})

describe('renaming a conversation', () => {
  it('forwards the id and the title unchanged and hands back the client answer', async () => {
    const renameConversation = vi.fn(async (conversationId: string, title: string) => ({ conversationId, title }))
    const client = { renameConversation } as unknown as LodestarClient
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!

    await expect(run.renameConversation('c1', '新名字')).resolves.toEqual({ conversationId: 'c1', title: '新名字' })
    // 实参原样转发（M4：直接返回 `undefined` 时这里红在 `resolves`）。
    expect(renameConversation.mock.calls[0]).toEqual(['c1', '新名字'])
    // 改的是标题，不是「当前在哪个会话」：透传不写任何本地状态。
    expect(run.conversationId.value).toBeUndefined()
    expect(run.status.value).toBe('idle')
    scope.stop()
  })

  it('puts a failed rename into error instead of throwing at the panel', async () => {
    const client = {
      renameConversation: vi.fn(async () => {
        throw new LodestarError('invalid_title', 'body.title 必须是 1-100 字符的非空字符串', { status: 400 })
      }),
    } as unknown as LodestarClient
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!

    // 与 newConversation 同规矩：面板上的一次点击不抛，交给 `error` 与返回值。
    await expect(run.renameConversation('c1', '')).resolves.toBeUndefined()
    expect(run.error.value?.code).toBe('invalid_title')
    scope.stop()
  })
})

describe('archiving a conversation', () => {
  it('forwards the id and the flag unchanged and hands back the client answer', async () => {
    const archiveConversation = vi.fn(async (conversationId: string, archived: boolean) => ({
      conversationId,
      ...(archived ? { archivedAt: '2026-12-14T13:00:00.000Z' } : {}),
    }))
    const client = { archiveConversation } as unknown as LodestarClient
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!

    await expect(run.archiveConversation('c1', true)).resolves.toEqual({ conversationId: 'c1', archivedAt: '2026-12-14T13:00:00.000Z' })
    // 实参原样转发（布尔不翻成字符串）。
    expect(archiveConversation.mock.calls[0]).toEqual(['c1', true])
    // 归档的是会话本身，不是「当前在哪个会话」：不写任何本地状态。
    expect(run.conversationId.value).toBeUndefined()
    expect(run.status.value).toBe('idle')
    scope.stop()
  })

  it('puts a failed archive into error instead of throwing at the panel', async () => {
    const client = {
      archiveConversation: vi.fn(async () => {
        throw new LodestarError('conversation_not_found', '会话不存在', { status: 404 })
      }),
    } as unknown as LodestarClient
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!

    // 判据 4：404 不抛，写进 `error`，返回值是 `undefined`。
    await expect(run.archiveConversation('c1', true)).resolves.toBeUndefined()
    expect(run.error.value?.code).toBe('conversation_not_found')
    scope.stop()
  })
})

describe('projection traceability: runId, seq and createdAtMs for the timeline', () => {
  it('carries the run, the sequence and the storage time of a message item', () => {
    const { messages } = projectItems([anItem({ id: 'msg-7', run_id: 'run-3', seq: 7, created_at: 1_765_000_000_000 })])

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ id: 'msg-7', runId: 'run-3', seq: 7, createdAtMs: 1_765_000_000_000 })
  })

  it('leaves the runId key off when the item belongs to no run', () => {
    const { messages } = projectItems([anItem({ id: 'msg-8', run_id: null, seq: 3 })])

    // `run_id` 为 null 是「不属于任何一轮」，不是一个叫空串的组：这个键必须**不出现**。
    expect(Object.hasOwn(messages[0]!, 'runId')).toBe(false)
    expect(messages[0]?.seq).toBe(3)
  })

  it('carries them on the tool card projected from a function_call item', () => {
    const { tools, pending } = projectItems([pendingCall({ run_id: 'run-3', seq: 2, created_at: 1_765_000_000_500 })])

    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ id: 'call-9', runId: 'run-3', seq: 2, createdAtMs: 1_765_000_000_500 })
    expect(pending?.itemId).toBe('fc-9')
  })

  it('anchors the card to the item id the approval endpoint takes, not to the call id', () => {
    // 审批端点是 `POST /conversations/:cid/items/:itemId/approval`：锚定的是条目 id。
    const { tools } = projectItems([pendingCall()])

    expect(tools[0]).toMatchObject({ id: 'call-9', itemId: 'fc-9' })
    expect(tools[0]?.itemId).not.toBe(tools[0]?.id)
  })

  it('draws a call whose output carries a RUN_ code as cancelled, not as a failure', () => {
    const output = anItem({
      id: 'fco-9',
      seq: 3,
      type: 'function_call_output',
      role: null,
      run_id: 'run-3',
      call_id: 'call-9',
      payload: { output: '{"ok":false,"code":"RUN_CANCELLED"}', is_error: true, code: 'RUN_CANCELLED' },
    })
    const { tools } = projectItems([pendingCall({ run_id: 'run-3' }), output])

    // `is_error` 也是 true，但「取消」与「失败」在界面上是两种颜色：`RUN_` 前缀优先。
    expect(tools[0]).toMatchObject({ status: 'cancelled', code: 'RUN_CANCELLED' })
  })

  it('moves the per-call timings from the output payload onto the card, and omits waitMs nobody waited for', () => {
    const withWait = pendingCall({ run_id: 'run-3' })
    const timed = anItem({
      id: 'fco-timed',
      seq: 3,
      type: 'function_call_output',
      role: null,
      run_id: 'run-3',
      call_id: 'call-9',
      payload: { output: '{"ok":true}', is_error: false, elapsedMs: 12, waitMs: 3000 },
    })
    const withoutWait = pendingCall({ id: 'fc-8', seq: 5, call_id: 'call-8', run_id: 'run-3' })
    const quick = anItem({
      id: 'fco-quick',
      seq: 6,
      type: 'function_call_output',
      role: null,
      run_id: 'run-3',
      call_id: 'call-8',
      payload: { output: '{"ok":true}', is_error: false, elapsedMs: 7 },
    })

    const { tools } = projectItems([withWait, timed, withoutWait, quick])

    expect(tools[0]).toMatchObject({ id: 'call-9', elapsedMs: 12, waitMs: 3000 })
    expect(tools[1]).toMatchObject({ id: 'call-8', elapsedMs: 7 })
    // 载荷里没有 `waitMs` 就是「没等过人」，不拿 0 冒充。
    expect(Object.hasOwn(tools[1]!, 'waitMs')).toBe(false)
  })
})

describe('confirm-form projections: summary, card, missing and needsInput', () => {
  it('carries the summary and the card of a pending call from its function_call payload', () => {
    const { pending } = projectItems([
      pendingCall({ payload: { name: 'device.delete', arguments: '{"id":1005}', summary: '将物理删除设备：id=1005', card: 'delete' } }),
    ])

    expect(pending).toMatchObject({ itemId: 'fc-9', summary: '将物理删除设备：id=1005', card: 'delete' })
  })

  it('leaves summary and card off when they are absent, empty, or the card is outside the spec vocabulary', () => {
    const bare = projectItems([pendingCall()]).pending
    expect(Object.hasOwn(bare!, 'summary')).toBe(false)
    expect(Object.hasOwn(bare!, 'card')).toBe(false)

    const bogus = projectItems([pendingCall({ payload: { name: 'device.nuke', arguments: '{}', summary: '', card: 'destroy' as never } })]).pending
    // 空串不是摘要；词表外的类别一比一透传，会让面板按一张不存在的卡去分级渲染。
    expect(Object.hasOwn(bogus!, 'summary')).toBe(false)
    expect(Object.hasOwn(bogus!, 'card')).toBe(false)
  })

  it('records the missing fields a failed tool.end reports, and drops the key again once the call succeeds', async () => {
    let onEvent: ((event: SseEnvelope) => void) | undefined
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        onEvent = options.onEvent
      }),
    } as unknown as LodestarClient

    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
    void run.start('加一台设备')
    await flushPromises()

    onEvent!(envelope(1, 'tool.start', { toolCallId: 'call-1', toolName: 'device.add', kind: 'business.write' }))
    // 空数组不是缺参：面板用 `Object.hasOwn` 判要不要画提示，`missing: []` 不许把键立起来。
    onEvent!(envelope(2, 'tool.end', { toolCallId: 'call-1', toolName: 'device.add', ok: false, elapsedMs: 3, missing: [] }))
    await flushPromises()
    expect(Object.hasOwn(run.tools.value[0]!, 'missing')).toBe(false)

    onEvent!(envelope(3, 'tool.end', { toolCallId: 'call-1', toolName: 'device.add', ok: false, elapsedMs: 3, missing: ['type', 'description'] }))
    await flushPromises()
    expect(run.tools.value[0]?.missing).toEqual(['type', 'description'])

    onEvent!(envelope(4, 'tool.end', { toolCallId: 'call-1', toolName: 'device.add', ok: true, elapsedMs: 4 }))
    await flushPromises()
    expect(Object.hasOwn(run.tools.value[0]!, 'missing')).toBe(false)
    scope.stop()
  })

  it('marks the provisional terminal as needing input when run.end says so, keeping the event status as it came', async () => {
    async function provisionalFor(payload: Record<string, unknown>): Promise<LodestarProvisionalTerminal> {
      const record = deferred<RunDetail>()
      const client = {
        createRun: vi.fn(async () => ({ runId: 'run-1' })),
        // 权威读取挂着不回来：临时终态就是这段窗口里面板唯一看得到的东西。
        getRun: vi.fn(() => record.promise),
        subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
          options.onEvent(envelope(1, 'run.end', payload))
        }),
      } as unknown as LodestarClient
      const scope = effectScope()
      const run = scope.run(() => useLodestarTaskRun(client))!
      void run.start('加一台设备')
      await flushPromises()
      const provisional = run.terminal.value as LodestarProvisionalTerminal
      record.resolve(runDetail('Completed'))
      await flushPromises()
      scope.stop()
      return provisional
    }

    const flagged = await provisionalFor({ status: 'completed', needsInput: true })
    expect(flagged).toMatchObject({ authoritative: false, source: 'event', provisionalStatus: 'completed', needsInput: true })

    const plain = await provisionalFor({ status: 'completed' })
    expect(plain.provisionalStatus).toBe('completed')
    expect(Object.hasOwn(plain, 'needsInput')).toBe(false)
  })

  it('takes needsInput in the authoritative terminal from the record only, never from the event', async () => {
    async function authoritativeFor(record: RunDetail): Promise<unknown> {
      const client = {
        createRun: vi.fn(async () => ({ runId: 'run-1' })),
        getRun: vi.fn(async () => record),
        subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
          options.onEvent(envelope(1, 'run.end', { status: 'completed', needsInput: true }))
        }),
      } as unknown as LodestarClient
      const scope = effectScope()
      const run = scope.run(() => useLodestarTaskRun(client))!
      await run.start('加一台设备')
      await flushPromises()
      const terminal = run.terminal.value
      scope.stop()
      return terminal
    }

    // 记录说缺参 → 权威形态带 `needsInput: true`。
    const flagged = await authoritativeFor(runDetail('Completed', undefined, undefined, true))
    expect(flagged).toMatchObject({ authoritative: true, source: 'record', status: 'completed', needsInput: true })

    // 事件说有、记录还没有（落库晚于 run.end）：以记录为准，权威形态不许带这个键。
    const notYet = await authoritativeFor(runDetail('Completed'))
    expect(notYet).toMatchObject({ authoritative: true, source: 'record', status: 'completed' })
    expect(Object.hasOwn(notYet as object, 'needsInput')).toBe(false)
  })
})

describe('tool arguments: the raw JSON from a function_call item, never invented by the live stream', () => {
  it('carries the function_call payload arguments verbatim onto the tool card', () => {
    const raw = '{"sn":"X","description":"d"}'
    const { tools } = projectItems([pendingCall({ payload: { name: 'device.add', arguments: raw } })])

    // 原文照收：不解析成对象、不重排键、不美化空白——面板自己 JSON.parse 后拿去预填缺参表单。
    expect(tools[0]?.arguments).toBe(raw)
    expect(JSON.parse(tools[0]!.arguments!)).toEqual({ sn: 'X', description: 'd' })
  })

  it('leaves the arguments key off when the payload omits it, it is empty, or it is not a string', () => {
    const omitted = projectItems([pendingCall({ payload: { name: 'device.add' } as never })]).tools[0]!
    expect(Object.hasOwn(omitted, 'arguments')).toBe(false)

    const empty = projectItems([pendingCall({ payload: { name: 'device.add', arguments: '' } })]).tools[0]!
    // 空串不是入参：写 `''` 会让面板拿一个解析不了的原文去预填。
    expect(Object.hasOwn(empty, 'arguments')).toBe(false)

    const notAString = projectItems([pendingCall({ payload: { name: 'device.add', arguments: 42 as never } })]).tools[0]!
    expect(Object.hasOwn(notAString, 'arguments')).toBe(false)
  })

  it('does not fabricate arguments from argsSummary on the live tool.start / tool.end path', async () => {
    let onEvent: ((event: SseEnvelope) => void) | undefined
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Completed')),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        onEvent = options.onEvent
      }),
    } as unknown as LodestarClient
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!
    void run.start('加一台设备')
    await flushPromises()

    onEvent!(
      envelope(1, 'tool.start', {
        toolCallId: 'call-1',
        toolName: 'device.add',
        kind: 'business.write',
        argsSummary: { hash: '7959cae6', keys: ['sn', 'description'] },
      })
    )
    onEvent!(envelope(2, 'tool.end', { toolCallId: 'call-1', toolName: 'device.add', ok: false, elapsedMs: 3, missing: ['type', 'state'] }))
    await flushPromises()

    const tool = run.tools.value[0]!
    // 指纹照旧在（形状没改），但不能拿它拼一个假的入参原文。
    expect(tool.argsSummary).toEqual({ hash: '7959cae6', keys: ['sn', 'description'] })
    expect(tool.missing).toEqual(['type', 'state'])
    expect(Object.hasOwn(tool, 'arguments')).toBe(false)
    scope.stop()
  })

  it('keeps the projected arguments when a replayed tool.start updates the card the items already built', async () => {
    const raw = '{"sn":"LODESTAR-037-NEEDS","description":"缺参测试设备"}'
    const client = {
      createRun: vi.fn(async () => ({ runId: 'run-1' })),
      getRun: vi.fn(async () => runDetail('Running', undefined, 'c1')),
      listConversationItems: vi.fn(async () => ({
        items: [pendingCall({ seq: 2, run_id: 'run-1', payload: { name: 'device.add', arguments: raw } })],
        nextAfter: 2,
      })),
      getConversation: vi.fn(async (conversationId: string) => ({
        conversation: {
          id: conversationId,
          title: '会话',
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
          pendingApprovalCount: 0,
          activeRunId: 'run-1',
        },
      })),
      subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
        // 刷新后 attach 从事件头回放：同一张卡先由条目画出，再被 tool.start 就地更新。
        options.onEvent(
          envelope(9, 'tool.start', { toolCallId: 'call-9', toolName: 'device.add', argsSummary: { hash: '7959cae6', keys: ['sn', 'description'] } })
        )
      }),
    } as unknown as LodestarClient
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!

    void run.restoreConversation('c1', { resume: true })
    await flushPromises()

    expect(run.tools.value).toHaveLength(1)
    // tool.start 的就地更新是展开旧卡再覆盖事件字段：条目带来的入参原文必须原样留下。
    expect(run.tools.value[0]?.arguments).toBe(raw)
    scope.stop()
  })
})

describe('projected tool cards: missing fields rebuilt from the function_call_output item after a refresh', () => {
  /** 一条与 `pendingCall()` 的 `call-9` 配对的收口 output；`missing` 故意走 unknown，条目类型由 s9b 另行加键。 */
  function outputOf(payload: Record<string, unknown>, overrides: Partial<Item> = {}): Item {
    return anItem({
      id: 'fco-9',
      seq: 3,
      type: 'function_call_output',
      role: null,
      run_id: 'run-7',
      call_id: 'call-9',
      payload: payload as never,
      ...overrides,
    })
  }

  it('rebuilds the missing fields of a failed call from its function_call_output item', () => {
    const call = pendingCall({ payload: { name: 'device.add', arguments: '{"sn":"X"}' } })
    const output = outputOf({ output: 'INVALID_ARGUMENT', is_error: true, code: 'INVALID_ARGUMENT', missing: ['type', 'state', 'description'] })

    const { tools, pending } = projectItems([call, output])

    expect(tools).toHaveLength(1)
    // 逐项等于落库的清单；status / code 仍走既有的 is_error / code 判定，没被 missing 改写。
    expect(tools[0]?.missing).toEqual(['type', 'state', 'description'])
    expect(tools[0]).toMatchObject({ status: 'error', code: 'INVALID_ARGUMENT', arguments: '{"sn":"X"}' })
    // 有了收口 output 就不再是待审批：刷新后 rebuilding 靠的是这一对条目，不是审批入口。
    expect(pending).toBeNull()
  })

  it('leaves the missing key off when the recorded list is empty, not an array, null, or holds a non-string entry', () => {
    const call = pendingCall()
    const cardWith = (payload: Record<string, unknown>): LodestarToolState => projectItems([call, outputOf(payload)]).tools[0]!

    for (const dirty of [[], 'type', ['type', 42], null]) {
      // 脏清单不能当「缺这些字段」画表单：要么不设键，要么面板会去要求一个不存在的字段。
      expect(Object.hasOwn(cardWith({ output: 'x', is_error: true, code: 'INVALID_ARGUMENT', missing: dirty }), 'missing')).toBe(false)
    }

    // 载荷里根本没有 `missing` 这个键（0.3.7 之前落库的失败行就是这样）：同样不设键。
    expect(Object.hasOwn(cardWith({ output: 'x', is_error: true, code: 'INVALID_ARGUMENT' }), 'missing')).toBe(false)
  })

  it('leaves missing off a successful output and keeps its status ok', () => {
    const { tools } = projectItems([pendingCall(), outputOf({ output: '{"ok":true}', is_error: false })])

    expect(tools[0]?.status).toBe('ok')
    expect(Object.hasOwn(tools[0]!, 'missing')).toBe(false)
    expect(Object.hasOwn(tools[0]!, 'code')).toBe(false)
  })

  it('leaves missing off a pending call that has no output yet', () => {
    const { tools, pending } = projectItems([pendingCall({ payload: { name: 'device.add', arguments: '{"sn":"X"}' } })])

    // 还在跑 / 等审批：没有收口 output，缺参清单无从谈起（不能拿 `[]` 或 `null` 顶）。
    expect(tools[0]?.status).toBe('running')
    expect(tools[0]?.awaitingApproval).toBe(true)
    expect(Object.hasOwn(tools[0]!, 'missing')).toBe(false)
    expect(pending).not.toBeNull()
  })

  it('restores the missing list onto the run state after a refresh', async () => {
    const client = {
      listConversationItems: vi.fn(async () => ({
        items: [
          pendingCall({ payload: { name: 'device.add', arguments: '{"sn":"X"}' } }),
          outputOf({ output: 'x', is_error: true, code: 'INVALID_ARGUMENT', missing: ['type', 'state'] }),
        ],
        nextAfter: null,
      })),
    } as unknown as LodestarClient
    const scope = effectScope()
    const run = scope.run(() => useLodestarTaskRun(client))!

    await run.restoreConversation('c1')
    await flushPromises()

    // 面板 buildTurns 读的就是 `run.tools.value`：刷新后表单能重建，靠的是这张卡上有非空 missing。
    expect(run.tools.value).toHaveLength(1)
    expect(run.tools.value[0]).toMatchObject({
      name: 'device.add',
      status: 'error',
      code: 'INVALID_ARGUMENT',
      missing: ['type', 'state'],
      arguments: '{"sn":"X"}',
    })
    scope.stop()
  })
})
