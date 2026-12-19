import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'

import {
  createLodestarClient,
  useLodestarTaskRun,
  type EventStreamCursor,
  type RunSnapshot,
  type SubscribeEventsOptions,
  type TransientDeltaFrame,
} from '../src/index.js'
import { T0, assistantEntry, entriesPage, inputWait, makeClient, operationView, runEvent, runSnapshot, runView, userEntry, type MockClient } from './support.js'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function controlStreams(mock: MockClient) {
  const options = new Map<string, SubscribeEventsOptions>()
  mock.subscribeEvents.mockImplementation(async (runId, subscribeOptions) => {
    options.set(runId, subscribeOptions)
    const cursor: EventStreamCursor = {
      cursor: 0,
      alignTo(snapshotLastEventSeq: number) {
        this.cursor = Math.max(this.cursor, snapshotLastEventSeq)
      },
    }
    subscribeOptions.onCursorReady?.(cursor)
  })
  return {
    options(runId: string): SubscribeEventsOptions {
      const value = options.get(runId)
      if (value === undefined) throw new Error(`subscribeEvents was not called for ${runId}`)
      return value
    },
    emit(runId: string, event: Parameters<SubscribeEventsOptions['onEvent']>[0]): void {
      this.options(runId).onEvent(event)
    },
    delta(runId: string, frame: TransientDeltaFrame): void {
      this.options(runId).onDelta?.(frame)
    },
    reset(runId: string): void {
      this.options(runId).onStreamReset?.()
    },
    ready(runId: string): void {
      this.options(runId).onStreamReady?.()
    },
  }
}

function toolFrame(overrides: Partial<Extract<TransientDeltaFrame, { type: 'tool.call.generated' }>> = {}): TransientDeltaFrame {
  return {
    v: 2,
    type: 'tool.call.generated',
    runId: 'run-1',
    attemptId: 'attempt_1',
    messageId: 'msg_1',
    toolCallId: 'call_1',
    index: 0,
    toolName: 'device.get',
    ...overrides,
  }
}

function highlightFrame(operationId: string, overrides: Partial<Extract<TransientDeltaFrame, { type: 'ui.highlight.issued' }>> = {}): TransientDeltaFrame {
  return {
    v: 2,
    type: 'ui.highlight.issued',
    runId: 'run-1',
    attemptId: 'attempt_1',
    operationId,
    target: 'latest-answer',
    ...overrides,
  }
}

function toastFrame(
  operationId: string,
  text: string,
  overrides: Partial<Extract<TransientDeltaFrame, { type: 'ui.toast.issued' }>> = {}
): TransientDeltaFrame {
  return {
    v: 2,
    type: 'ui.toast.issued',
    runId: 'run-1',
    attemptId: 'attempt_1',
    operationId,
    text,
    ...overrides,
  }
}

function navigateEvent(seq: number, operationId: string, runId = 'run-1') {
  return runEvent(seq, 'ui.navigate.issued', { operationId, route: '/devices' }, { runId })
}

function sseFrame(event: string, data: unknown, id?: number): string {
  return `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

describe('v41 live UI callbacks', () => {
  it('gates navigation on stream-ready and emits live navigation once per operationId across reconnects', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const navigates: string[] = []
    const task = useLodestarTaskRun(mock.client, { onNavigate: (view) => navigates.push(view.operationId) })
    await task.attachRun('run-1')

    streams.emit('run-1', navigateEvent(1, 'op_nav_1'))
    expect(navigates).toEqual([])
    expect(task.lastEventSeq.value).toBe(1)

    streams.reset('run-1')
    streams.emit('run-1', navigateEvent(2, 'op_nav_2'))
    expect(navigates).toEqual([])

    streams.ready('run-1')
    streams.emit('run-1', navigateEvent(3, 'op_nav_2'))
    streams.emit('run-1', navigateEvent(4, 'op_nav_2'))
    streams.emit('run-1', navigateEvent(5, 'op_nav_3'))
    expect(navigates).toEqual(['op_nav_2', 'op_nav_3'])

    streams.reset('run-1')
    streams.emit('run-1', navigateEvent(6, 'op_nav_4'))
    expect(navigates).toEqual(['op_nav_2', 'op_nav_3'])
    streams.ready('run-1')
    streams.emit('run-1', navigateEvent(7, 'op_nav_4'))
    streams.emit('run-1', navigateEvent(8, 'op_nav_4'))
    expect(navigates).toEqual(['op_nav_2', 'op_nav_3', 'op_nav_4'])
  })

  it('delivers highlight and toast only from transient frames once per operationId and isolates callback failures', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const onNavigate = vi.fn()
    const onHighlight = vi.fn((view: Extract<TransientDeltaFrame, { type: 'ui.highlight.issued' }>) => {
      if (view.operationId === 'op_h1') throw new Error('application callback failed')
    })
    const onToast = vi.fn()
    const task = useLodestarTaskRun(mock.client, { onNavigate, onHighlight, onToast })
    await task.attachRun('run-1')

    streams.delta('run-1', highlightFrame('op_h1'))
    streams.delta('run-1', highlightFrame('op_h1'))
    expect(onHighlight).toHaveBeenCalledTimes(1)

    streams.delta('run-1', highlightFrame('op_h2'))
    expect(onHighlight).toHaveBeenCalledTimes(2)

    streams.delta('run-1', toastFrame('op_h1', '已保存'))
    streams.delta('run-1', toastFrame('op_h1', '已保存'))
    streams.delta('run-1', toastFrame('op_t2', '已刷新'))
    expect(onToast).toHaveBeenCalledTimes(2)
    expect(onToast.mock.calls[0]?.[0]).toMatchObject({ operationId: 'op_h1', text: '已保存' })
    expect(onToast.mock.calls[1]?.[0]).toMatchObject({ operationId: 'op_t2', text: '已刷新' })
    expect(onNavigate).not.toHaveBeenCalled()
    expect(task.error.value).toBeUndefined()
  })

  it('keys placeholders by toolCallId, updates in place, takes over from operations and completed calls, and rejects late frames', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.delta('run-1', toolFrame({ toolCallId: 'call_a', messageId: 'msg_1', index: 0, title: '读取设备' }))
    expect(task.pendingToolCalls.value).toEqual([
      {
        toolCallId: 'call_a',
        runId: 'run-1',
        attemptId: 'attempt_1',
        messageId: 'msg_1',
        index: 0,
        toolName: 'device.get',
        title: '读取设备',
      },
    ])

    streams.delta('run-1', toolFrame({ toolCallId: 'call_a', messageId: 'msg_2', index: 1, title: '读取设备（更新）' }))
    streams.delta('run-1', toolFrame({ toolCallId: 'call_b', messageId: 'msg_3', index: 0, toolName: 'device.get' }))
    expect(task.pendingToolCalls.value.map((call) => [call.toolCallId, call.index, call.messageId])).toEqual([
      ['call_b', 0, 'msg_3'],
      ['call_a', 1, 'msg_2'],
    ])

    streams.emit(
      'run-1',
      runEvent(1, 'operation.updated', {
        operation: operationView({ id: 'op_a', toolCallId: 'call_a' }),
      })
    )
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])
    streams.delta('run-1', toolFrame({ toolCallId: 'call_a', messageId: 'msg_4', index: 2 }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])

    streams.emit(
      'run-1',
      runEvent(2, 'message.completed', {
        entryId: 'entry_e1',
        messageId: 'msg_b',
        text: '已完成',
        toolCalls: [{ operationId: 'op_b', toolCallId: 'call_b' }],
      })
    )
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', toolFrame({ toolCallId: 'call_b', messageId: 'msg_5', index: 3 }))
    expect(task.pendingToolCalls.value).toEqual([])
    expect(task.messages.value).toHaveLength(1)
    expect(task.messages.value[0]).toMatchObject({ id: 'entry_e1', messageId: 'msg_b', text: '已完成' })
  })

  it('clears retired attempt frames, resets action idempotency on a new attempt, and removes old placeholders', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const onHighlight = vi.fn()
    const task = useLodestarTaskRun(mock.client, { onHighlight })
    await task.attachRun('run-1')

    streams.delta('run-1', toolFrame({ attemptId: 'attempt_1', toolCallId: 'call_a' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_a'])

    streams.delta('run-1', {
      v: 2,
      type: 'message.delta',
      runId: 'run-1',
      messageId: 'msg_1',
      text: '新一轮',
      attemptId: 'attempt_2',
    })
    expect(task.pendingToolCalls.value).toEqual([])

    streams.delta('run-1', toolFrame({ attemptId: 'attempt_2', toolCallId: 'call_b' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])

    streams.delta('run-1', toolFrame({ attemptId: 'attempt_1', toolCallId: 'call_late' }))
    streams.delta('run-1', highlightFrame('op_h1', { attemptId: 'attempt_1' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_b'])
    expect(onHighlight).not.toHaveBeenCalled()

    streams.delta('run-1', highlightFrame('op_h1', { attemptId: 'attempt_2' }))
    streams.delta('run-1', highlightFrame('op_h1', { attemptId: 'attempt_2' }))
    expect(onHighlight).toHaveBeenCalledTimes(1)

    streams.delta('run-1', highlightFrame('op_h1', { attemptId: 'dispatch_3' }))
    expect(onHighlight).toHaveBeenCalledTimes(2)
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', toolFrame({ attemptId: 'attempt_2', toolCallId: 'call_late_2' }))
    expect(task.pendingToolCalls.value).toEqual([])
  })

  it('clears placeholders on authoritative snapshot take-over, stream reset, run switch, reset, and terminal finish', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'running', waitingCount: 0 }),
        operations: [],
      })
    )
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.delta('run-1', toolFrame({ toolCallId: 'call_snap' }))
    expect(task.pendingToolCalls.value).toHaveLength(1)
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'running', waitingCount: 0 }),
        operations: [operationView({ toolCallId: 'call_snap' })],
      })
    )
    await task.reconcile()
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', toolFrame({ toolCallId: 'call_snap', index: 1 }))
    expect(task.pendingToolCalls.value).toEqual([])

    streams.delta('run-1', toolFrame({ toolCallId: 'call_reset' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_reset'])
    streams.reset('run-1')
    expect(task.pendingToolCalls.value).toEqual([])

    streams.delta('run-1', toolFrame({ toolCallId: 'call_reset' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_reset'])
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ id: 'run-2', status: 'running', waitingCount: 0 }),
        operations: [],
      })
    )
    await task.attachRun('run-2')
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-2', toolFrame({ runId: 'run-2', toolCallId: 'call_c' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_c'])
    task.reset()
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-2', toolFrame({ runId: 'run-2', toolCallId: 'call_after_reset' }))
    expect(task.pendingToolCalls.value).toEqual([])

    await task.attachRun('run-1')
    streams.delta('run-1', toolFrame({ toolCallId: 'call_terminal' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_terminal'])
    streams.emit(
      'run-1',
      runEvent(1, 'run.finished', {
        status: 'failed',
        failure: { code: 'INTERNAL', message: 'model failed', retryable: false },
      })
    )
    expect(task.pendingToolCalls.value).toEqual([])
    streams.delta('run-1', toolFrame({ toolCallId: 'call_too_late' }))
    await flushPromises()
    expect(task.pendingToolCalls.value).toEqual([])
    expect(task.isTerminal.value).toBe(true)
  })

  it('takes over dispatch_* placeholders through N9 history without mixing same-name, same-index calls', async () => {
    const mock = makeClient()
    const streams = controlStreams(mock)
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    streams.delta('run-1', toolFrame({ attemptId: 'dispatch_7', toolCallId: 'call_dispatch_a' }))
    streams.delta('run-1', toolFrame({ attemptId: 'dispatch_7', toolCallId: 'call_dispatch_b', title: '读取设备' }))
    expect(task.pendingToolCalls.value).toEqual([
      {
        toolCallId: 'call_dispatch_a',
        runId: 'run-1',
        attemptId: 'dispatch_7',
        messageId: 'msg_1',
        index: 0,
        toolName: 'device.get',
      },
      {
        toolCallId: 'call_dispatch_b',
        runId: 'run-1',
        attemptId: 'dispatch_7',
        messageId: 'msg_1',
        index: 0,
        toolName: 'device.get',
        title: '读取设备',
      },
    ])

    mock.listConversationItems.mockResolvedValue(
      entriesPage([
        userEntry(1, '查报警'),
        assistantEntry(
          2,
          '答复',
          [{ operationId: 'op_n9', toolCallId: 'call_dispatch_a', toolName: 'device.get', toolKind: 'business.query', arguments: {} }],
          { id: 'entry_n9', runId: 'run-1' }
        ),
      ])
    )
    streams.emit('run-1', runEvent(1, 'entry.appended', { entryId: 'entry_n9', seq: 2, kind: 'assistant_message' }))
    await vi.waitFor(() => expect(mock.listConversationItems).toHaveBeenCalled())
    await flushPromises()
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_dispatch_b'])

    streams.delta('run-1', toolFrame({ attemptId: 'dispatch_7', toolCallId: 'call_dispatch_a', index: 1 }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_dispatch_b'])

    streams.delta('run-1', toolFrame({ attemptId: 'dispatch_8', toolCallId: 'call_dispatch_c' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_dispatch_c'])
    streams.delta('run-1', toolFrame({ attemptId: 'dispatch_7', toolCallId: 'call_dispatch_d' }))
    expect(task.pendingToolCalls.value.map((call) => call.toolCallId)).toEqual(['call_dispatch_c'])
  })
})

describe('v41 input idempotency and real SSE integration', () => {
  it('defaults N3 idempotencyKey to wait.operationId while preserving explicit and unknown-wait behavior', async () => {
    const mock = makeClient()
    controlStreams(mock)
    const wait = inputWait()
    mock.getSnapshot.mockResolvedValue(
      runSnapshot({
        run: runView({ status: 'waiting', waitingCount: 1 }),
        waits: [wait],
      })
    )
    const task = useLodestarTaskRun(mock.client)
    await task.attachRun('run-1')

    await task.submitForm(wait.id, { deviceId: 42 })
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', wait.id, {
      inputVersion: 1,
      values: { deviceId: 42 },
      idempotencyKey: 'op-i1',
    })

    await task.submitForm(wait.id, { deviceId: 43 }, { idempotencyKey: 'op_explicit' })
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', wait.id, {
      inputVersion: 1,
      values: { deviceId: 43 },
      idempotencyKey: 'op_explicit',
    })

    await task.submitForm('wait-unknown', { deviceId: 44 }, { inputVersion: 7 })
    expect(mock.submitForm).toHaveBeenLastCalledWith('run-1', 'wait-unknown', {
      inputVersion: 7,
      values: { deviceId: 44 },
    })
  })

  it('buffers pre-ready navigation as history in the real parser, delivers live actions once, and survives malformed transient frames', async () => {
    const encoder = new TextEncoder()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(next) {
        controller = next
      },
    })
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const client = createLodestarClient({ baseUrl: 'http://lodestar.test', fetch: fetchMock })
    const snapshotGate = deferred<RunSnapshot>()
    vi.spyOn(client, 'getSnapshot').mockImplementation(() => snapshotGate.promise)
    vi.spyOn(client, 'listConversationItems').mockResolvedValue(entriesPage([]))
    const navigates: string[] = []
    const highlights: string[] = []
    const toasts: string[] = []
    const task = useLodestarTaskRun(client, {
      onNavigate: (view) => navigates.push(view.operationId),
      onHighlight: (view) => highlights.push(view.operationId),
      onToast: (view) => toasts.push(view.operationId),
    })

    const attaching = task.attachRun('run_1')
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const push = (chunk: string) => controller.enqueue(encoder.encode(chunk))
    const nav = (seq: number, operationId: string) =>
      sseFrame(
        'run-event',
        {
          v: 2,
          seq,
          runId: 'run_1',
          type: 'ui.navigate.issued',
          at: T0,
          payload: { operationId, route: '/devices' },
        },
        seq
      )

    push(nav(1, 'op_nav_live'))
    push(sseFrame('stream-ready', { v: 2, type: 'stream-ready', runId: 'run_1' }))
    push(nav(2, 'op_nav_live'))
    await flushPromises()
    expect(navigates).toEqual([])

    snapshotGate.resolve(
      runSnapshot({
        run: runView({ id: 'run_1', status: 'running', waitingCount: 0 }),
      })
    )
    await attaching
    await flushPromises()
    expect(navigates).toEqual(['op_nav_live'])
    expect(task.lastEventSeq.value).toBe(2)

    push(nav(3, 'op_nav_live'))
    await flushPromises()
    expect(navigates).toEqual(['op_nav_live'])

    push(
      sseFrame('ui.toast.issued', {
        v: 2,
        type: 'ui.toast.issued',
        runId: 'run_1',
        attemptId: 'attempt_1',
        operationId: 'op_toast_1',
        text: '已保存',
        seq: 3,
      })
    )
    push(
      sseFrame('ui.toast.issued', {
        v: 2,
        type: 'ui.toast.issued',
        runId: 'run_1',
        attemptId: 'attempt_1',
        operationId: 'op_toast_1',
        text: '已保存',
      })
    )
    push(
      sseFrame('ui.highlight.issued', {
        v: 2,
        type: 'ui.highlight.issued',
        runId: 'run_1',
        attemptId: 'attempt_1',
        operationId: 'op_hl_1',
        target: 'latest-answer',
      })
    )
    push(
      sseFrame('ui.toast.issued', {
        v: 2,
        type: 'ui.toast.issued',
        runId: 'run_1',
        attemptId: 'attempt_1',
        operationId: 'op_toast_1',
        text: '已保存',
      })
    )
    await vi.waitFor(() => expect(toasts).toEqual(['op_toast_1']))
    await vi.waitFor(() => expect(highlights).toEqual(['op_hl_1']))
    expect(navigates).toEqual(['op_nav_live'])

    controller.close()
    await flushPromises()
    expect(task.error.value).toMatchObject({ code: 'STREAM_ERROR' })
  })
})
