import { describe, expect, it, vi } from 'vitest'

import type { RunEventEnvelope, TransientDeltaFrame } from '../../src/index.js'
import { createLodestarClient } from '../../src/index.js'

import {
  RUN_FINISHED,
  RUN_ID,
  deltaFrame,
  deltaText,
  frame,
  headersOf,
  highlightIssued,
  persistent,
  sseResponse,
  streamReady,
  toastIssued,
  toolCallGenerated,
} from '../support/unit/client-fixtures.js'

describe('LodestarClient v41 SSE transient frames and stream controls', () => {
  it('delivers all four transient kinds without advancing the cursor or counting stream-ready as data', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const parts: Array<{ event: string; payload: unknown }> = [
      { event: 'message.delta', payload: deltaFrame('你') },
      { event: 'tool.call.generated', payload: toolCallGenerated() },
      { event: 'ui.highlight.issued', payload: highlightIssued() },
      { event: 'ui.toast.issued', payload: toastIssued() },
    ]
    const stream = [
      frame('run-event', e1, 1),
      frame('stream-ready', streamReady()),
      ...parts.map((part) => frame(part.event, part.payload)),
      frame('run-event', RUN_FINISHED, 2),
    ].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const received: TransientDeltaFrame[] = []
    const events: number[] = []
    let handle: { readonly cursor: number } | undefined
    let cursorAtFirstTransient: number | undefined
    let resets = 0
    let readys = 0

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onStreamReset: () => {
        resets += 1
      },
      onStreamReady: () => {
        readys += 1
      },
      onDelta: (frameValue) => {
        if (cursorAtFirstTransient === undefined) cursorAtFirstTransient = handle?.cursor
        received.push(frameValue)
      },
      onEvent: (event) => events.push(event.seq),
    })

    expect(received.map((item) => item.type)).toEqual(['message.delta', 'tool.call.generated', 'ui.highlight.issued', 'ui.toast.issued'])
    const byType = Object.fromEntries(received.map((item) => [item.type, item]))
    expect(byType['message.delta']).toMatchObject({ messageId: 'msg_tmp', text: '你', attemptId: 'attempt_1' })
    expect(byType['tool.call.generated']).toMatchObject({
      attemptId: 'attempt_1',
      messageId: 'msg_tmp',
      toolCallId: 'call_1',
      index: 0,
      toolName: 'alarm.query',
      title: '查询报警',
    })
    expect(byType['ui.highlight.issued']).toMatchObject({
      attemptId: 'attempt_1',
      operationId: 'op_highlight',
      toolCallId: 'call_1',
      target: 'latest-answer',
    })
    expect(byType['ui.toast.issued']).toMatchObject({
      attemptId: 'attempt_1',
      operationId: 'op_toast',
      toolCallId: 'call_1',
      text: '查询完成',
    })
    expect(cursorAtFirstTransient).toBe(1)
    expect(handle?.cursor).toBe(2)
    expect(events).toEqual([1, 2])
    expect(resets).toBe(1)
    expect(readys).toBe(1)
  })

  it('drops each malformed transient frame with diagnostics while keeping the persistent stream alive', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const toolWithoutTitle = toolCallGenerated()
    delete toolWithoutTitle.title
    const highlightWithoutAttempt = highlightIssued()
    delete highlightWithoutAttempt.attemptId
    const badChunks = [
      frame('message.delta', undefined, undefined, '{oops'),
      frame('message.delta', { ...deltaFrame('extra'), seq: 1 }),
      frame('message.delta', { ...deltaFrame('foreign'), runId: 'run_other' }),
      frame('message.delta', deltaFrame('with-id'), 7),
      frame('message.delta', deltaFrame('a'.repeat(64 * 1024))),
      frame('message.delta', { ...deltaFrame('control-id'), messageId: 'msg\u0007' }),
      `retry: 1000\nevent: message.delta\ndata: ${JSON.stringify(deltaFrame('with-retry'))}\n\n`,
      'event: message.delta\ndata:\n\n',
      frame('tool.call.generated', toolCallGenerated({ attemptId: 'not-an-attempt' })),
      frame('tool.call.generated', toolCallGenerated({ toolCallId: 'bad call id' })),
      frame('tool.call.generated', toolCallGenerated({ index: -1 })),
      frame('tool.call.generated', toolCallGenerated({ messageId: '' })),
      frame('tool.call.generated', toolCallGenerated({ toolName: 'Not Valid!' })),
      frame('tool.call.generated', { ...toolWithoutTitle, arguments: { secret: 'x' } }),
      frame('tool.call.generated', toolCallGenerated({ title: '标'.repeat(41) })),
      frame('tool.call.generated', toolCallGenerated({ title: '两行\n标题' })),
      frame('tool.call.generated', toolCallGenerated({ title: '   ' })),
      frame('tool.call.generated', toolCallGenerated({ title: '标\u202e题' })),
      frame('tool.call.generated', toolCallGenerated({ title: '标\u200b题' })),
      frame('ui.highlight.issued', highlightWithoutAttempt),
      frame('ui.highlight.issued', highlightIssued({ target: 'Latest' })),
      frame('ui.toast.issued', toastIssued({ text: '两行\n提示' })),
      frame('ui.toast.issued', toastIssued({ text: ` ${'x'.repeat(200)}` })),
      frame('ui.toast.issued', toastIssued({ text: '提示\u202e' })),
      frame('ui.toast.issued', toastIssued({ text: '\u200b提示' })),
      frame('ui.toast.issued', toastIssued({ text: 'x'.repeat(201) })),
      frame('ui.toast.issued', toastIssued({ text: '   ' })),
      frame('ui.toast.issued', { ...toastIssued(), probe: true }),
      frame('ui.toast.issued', undefined, undefined, '{bad'),
    ]
    const stream = [frame('run-event', e1, 1), ...badChunks, frame('message.delta', deltaFrame('仍然送达')), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const diagnostics: Array<{ code: string; event: string; reason: string }> = []
    const deltas: string[] = []
    const events: number[] = []
    let handle: { readonly cursor: number } | undefined
    let cursorAtDelta: number | undefined

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      onDelta: (frameValue) => {
        if (cursorAtDelta === undefined) cursorAtDelta = handle?.cursor
        deltas.push(deltaText(frameValue))
      },
      onEvent: (event) => events.push(event.seq),
    })

    expect(diagnostics).toHaveLength(badChunks.length)
    expect(diagnostics.every((item) => item.code === 'invalid_transient_frame')).toBe(true)
    expect(new Set(diagnostics.map((item) => item.event))).toEqual(new Set(['message.delta', 'tool.call.generated', 'ui.highlight.issued', 'ui.toast.issued']))
    expect(diagnostics.every((item) => item.reason.length > 0)).toBe(true)
    expect(deltas).toEqual(['仍然送达'])
    expect(cursorAtDelta).toBe(1)
    expect(events).toEqual([1, 2])
    expect(handle?.cursor).toBe(2)
  })

  it('keeps the persistent stream alive when the diagnostic callback throws', async () => {
    const stream = [frame('ui.toast.issued', toastIssued({ text: '' })), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const events: number[] = []

    await expect(
      client.subscribeEvents(RUN_ID, {
        onDiagnostic: () => {
          throw new Error('diagnostic observer failed')
        },
        onEvent: (event) => events.push(event.seq),
      })
    ).resolves.toBeUndefined()
    expect(events).toEqual([2])
  })

  it('resets before every connection and exposes stream-ready only after a strict valid control', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const badControls = [
      frame('stream-ready', { ...streamReady(), extra: true }),
      frame('stream-ready', streamReady(), 9),
      `retry: 500\nevent: stream-ready\ndata: ${JSON.stringify(streamReady())}\n\n`,
      frame('stream-ready', undefined, undefined, '{bad'),
      frame('stream-ready', streamReady('run_other')),
      'event: stream-ready\ndata:\n\n',
    ]
    const first = [frame('stream-ready', streamReady()), ...badControls, frame('run-event', e1, 1)].join('')
    const second = [frame('stream-ready', streamReady()), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([first]))
      .mockResolvedValueOnce(sseResponse([second]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const order: string[] = []
    const diagnostics: Array<{ code: string; event: string }> = []
    const events: number[] = []
    let handle: { readonly cursor: number } | undefined

    await client.subscribeEvents(RUN_ID, {
      after: 0,
      reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onStreamReset: () => order.push('reset'),
      onStreamReady: () => order.push('ready'),
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      onEvent: (event) => events.push(event.seq),
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(order).toEqual(['reset', 'ready', 'reset', 'ready'])
    expect(diagnostics).toHaveLength(badControls.length)
    expect(diagnostics.every((item) => item.code === 'invalid_stream_control' && item.event === 'stream-ready')).toBe(true)
    expect(events).toEqual([1, 2])
    expect(handle?.cursor).toBe(2)
    expect(headersOf(fetchMock.mock.calls[0]?.[1]).get('last-event-id')).toBeNull()
    expect(headersOf(fetchMock.mock.calls[1]?.[1]).get('last-event-id')).toBe('1')
  })

  it('ignores unknown SSE event names without parsing, diagnosing, or moving the cursor', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const stream = [
      frame('future.event', undefined, undefined, 'not-json'),
      frame('ui.navigate.issued', { operationId: 'op_nav', route: '/alarm' }),
      frame('ui.navigate', { target: '/legacy' }, 3),
      frame('run-event', e1, 1),
      frame('run-event', RUN_FINISHED, 2),
    ].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const diagnostics: unknown[] = []
    const deltas: unknown[] = []
    const events: number[] = []
    let handle: { readonly cursor: number } | undefined

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      onDelta: (frameValue) => deltas.push(frameValue),
      onEvent: (event) => events.push(event.seq),
    })

    expect(diagnostics).toEqual([])
    expect(deltas).toEqual([])
    expect(events).toEqual([1, 2])
    expect(handle?.cursor).toBe(2)
  })

  it('delivers persistent ui.navigate.issued and message toolCalls references without reclassifying them as transient', async () => {
    const nav = persistent(1, 'ui.navigate.issued', {
      operationId: 'op_nav',
      toolCallId: 'call_1',
      route: '/alarm',
      query: { page: 2 },
    })
    const completed = persistent(2, 'message.completed', {
      entryId: 'entry_1',
      messageId: 'msg_1',
      text: '完成',
      toolCalls: [{ operationId: 'op_1', toolCallId: 'call_1' }],
    })
    const finished = persistent(3, 'run.finished', { status: 'completed', answer: '完成' })
    const stream = [frame('stream-ready', streamReady()), frame('run-event', nav, 1), frame('run-event', completed, 2), frame('run-event', finished, 3)].join(
      ''
    )
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const events: RunEventEnvelope[] = []
    const deltas: unknown[] = []
    let handle: { readonly cursor: number } | undefined

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onDelta: (frameValue) => deltas.push(frameValue),
      onEvent: (event) => events.push(event),
    })

    expect(deltas).toEqual([])
    expect(events.map((event) => [event.seq, event.type])).toEqual([
      [1, 'ui.navigate.issued'],
      [2, 'message.completed'],
      [3, 'run.finished'],
    ])
    expect(events[0]?.payload).toEqual({ operationId: 'op_nav', toolCallId: 'call_1', route: '/alarm', query: { page: 2 } })
    expect(events[1]?.payload).toEqual({
      entryId: 'entry_1',
      messageId: 'msg_1',
      text: '完成',
      toolCalls: [{ operationId: 'op_1', toolCallId: 'call_1' }],
    })
    expect(handle?.cursor).toBe(3)
  })
})
