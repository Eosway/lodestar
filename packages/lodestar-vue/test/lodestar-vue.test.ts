import { LodestarError, type LodestarClient, type RunDetail } from '@eosway/lodestar-client'
import type { ErrorCode, SseEnvelope, TaskStatus } from '@eosway/lodestar-spec'
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, watch } from 'vue'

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
      envelope(4, 'tool.end', { toolCallId: 'call-1', toolName: 'alarm.query', ok: true, elapsedMs: 12, resultSummary: '3 条' }),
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
    expect(run.tools.value).toMatchObject([{ name: 'alarm.query', status: 'ok', elapsedMs: 12, resultSummary: '3 条' }])
    expect(run.lastEventId.value).toBe('6')
    expect(onNavigate).toHaveBeenCalledWith({ route: 'alarm-detail', params: { id: 'A1' } })
    scope.stop()
  })
})

it('创建期间 stop 阻止旧 run 继续订阅', async () => {
  let resolveCreate: (value: { runId: string }) => void = () => {}
  const subscribeEvents = vi.fn(async () => {})
  const client = {
    createRun: vi.fn(
      () =>
        new Promise<{ runId: string }>((resolve) => {
          resolveCreate = resolve
        })
    ),
    subscribeEvents,
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  const pending = run.start('查报警')
  run.stop()
  resolveCreate({ runId: 'run-1' })
  await pending

  expect(subscribeEvents).not.toHaveBeenCalled()
  expect(run.status.value).toBe('stopped')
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

it('EOF 未收到 run.end 判失败', async () => {
  const client = {
    createRun: vi.fn(async () => ({ runId: 'run-1' })),
    subscribeEvents: vi.fn(async (_runId: string, options: { onEvent: (event: SseEnvelope) => void }) => {
      options.onEvent(envelope(1, 'message.delta', { text: '半截' }))
    }),
  } as unknown as LodestarClient

  const scope = effectScope()
  const run = scope.run(() => useLodestarRun(client))!
  await run.start('查报警')
  await flushPromises()

  expect(run.status.value).toBe('failed')
  expect(run.error.value?.code).toBe('STREAM_ERROR')
  expect(run.messages.value[1]?.streaming).toBe(false)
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
  })
})
