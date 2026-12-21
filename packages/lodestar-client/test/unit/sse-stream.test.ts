import { describe, expect, it, vi } from 'vitest'

import { createLodestarClient } from '../../src/index.js'

import { RUN_ID, T1, event, frame, headersOf, json, sseResponse } from '../support/unit/client-fixtures.js'

const delta = (text: string) => ({ v: 2, type: 'message.delta', runId: RUN_ID, messageId: 'msg_1', text, attemptId: 'attempt_1' })

describe('SSE stream contracts', () => {
  it('delivers valid transient and persistent frames while dropping malformed frames and unknown events', async () => {
    const streamReady = { v: 2, type: 'stream-ready', runId: RUN_ID }
    const toast = { v: 2, type: 'ui.toast.issued', runId: RUN_ID, attemptId: 'attempt_1', operationId: 'op_toast', toolCallId: 'call_1', text: '完成' }
    const stream = [
      frame('run-event', event(1, 'run.status', { status: 'running', waitingCount: 0 }), 1),
      frame('stream-ready', streamReady),
      frame('message.delta', delta('你')),
      frame('ui.toast.issued', toast),
      frame('message.delta', { ...delta('bad'), seq: 1 }),
      frame('message.delta', { ...delta('foreign'), runId: 'run_other' }),
      frame('stream-ready', { ...streamReady, extra: true }),
      frame('future.event', { ignored: true }),
      frame('run-event', event(2, 'run.finished', { status: 'completed', answer: 'ok', endedAt: T1 }), 2),
    ].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const deltas: string[] = []
    const diagnostics: Array<{ code: string; event: string; reason: string }> = []
    const events: number[] = []
    let handle: { readonly cursor: number } | undefined
    let cursorAtDelta: number | undefined
    let readys = 0

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onStreamReady: () => {
        readys += 1
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      onDelta: (item) => {
        if (cursorAtDelta === undefined) cursorAtDelta = handle?.cursor
        deltas.push(item.type === 'message.delta' ? item.text : item.type)
      },
      onEvent: (item) => events.push(item.seq),
    })

    expect(deltas).toEqual(['你', 'ui.toast.issued'])
    expect(diagnostics.map(({ code, event: name }) => [code, name])).toEqual([
      ['invalid_transient_frame', 'message.delta'],
      ['invalid_transient_frame', 'message.delta'],
      ['invalid_stream_control', 'stream-ready'],
    ])
    expect(diagnostics.every((item) => item.reason.length > 0)).toBe(true)
    expect(readys).toBe(1)
    expect(events).toEqual([1, 2])
    expect(cursorAtDelta).toBe(1)
    expect(handle?.cursor).toBe(2)
  })

  it('drops snapshot-covered, duplicate, and post-terminal persistent events while advancing the cursor monotonically', async () => {
    const first = event(1, 'run.status', { status: 'running', waitingCount: 0 })
    const second = event(2, 'run.status', { status: 'waiting', waitingCount: 1 })
    const third = event(3, 'run.status', { status: 'running', waitingCount: 0 })
    const finished = event(4, 'run.finished', { status: 'completed', answer: 'ok', endedAt: T1 })
    const late = event(5, 'run.status', { status: 'running', waitingCount: 0 })
    const stream = [first, second, third, third, finished, late].map((item) => frame('run-event', item, item.seq)).join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const received: number[] = []
    let handle: { readonly cursor: number } | undefined
    let ends = 0

    await client.subscribeEvents(RUN_ID, {
      snapshotLastEventSeq: 2,
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onEvent: (item) => received.push(item.seq),
      onEnd: () => {
        ends += 1
      },
    })

    expect(received).toEqual([3, 4])
    expect(handle?.cursor).toBe(4)
    expect(ends).toBe(1)
  })

  it('reconnects across EOF and a network failure while preserving Last-Event-ID and deduplicating replay', async () => {
    const first = event(1, 'run.status', { status: 'running', waitingCount: 0 })
    const finished = event(2, 'run.finished', { status: 'completed', answer: 'ok', endedAt: T1 })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([frame('run-event', first, 1)]))
      .mockRejectedValueOnce(new TypeError('socket reset during reconnect'))
      .mockResolvedValueOnce(sseResponse([[frame('run-event', first, 1), frame('run-event', finished, 2)].join('')]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const events: number[] = []
    let handle: { readonly cursor: number } | undefined
    let resets = 0

    await client.subscribeEvents(RUN_ID, {
      after: 0,
      reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onStreamReset: () => {
        resets += 1
      },
      onEvent: (item) => events.push(item.seq),
    })

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(resets).toBe(3)
    expect(headersOf(fetchMock.mock.calls[0]?.[1]).has('last-event-id')).toBe(false)
    expect(headersOf(fetchMock.mock.calls[1]?.[1]).get('last-event-id')).toBe('1')
    expect(headersOf(fetchMock.mock.calls[2]?.[1]).get('last-event-id')).toBe('1')
    expect(events).toEqual([1, 2])
    expect(handle?.cursor).toBe(2)
  })

  it('reconnects after a retryable HTTP response and completes on a later stream', async () => {
    const finished = event(2, 'run.finished', { status: 'completed', answer: 'ok', endedAt: T1 })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('upstream unavailable', { status: 503 }))
      .mockResolvedValueOnce(sseResponse([frame('run-event', finished, 2)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const events: number[] = []
    let ends = 0

    await client.subscribeEvents(RUN_ID, {
      reconnect: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0 },
      onEvent: (item) => events.push(item.seq),
      onEnd: () => {
        ends += 1
      },
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(events).toEqual([2])
    expect(ends).toBe(1)
  })

  it('stops retrying at the configured attempt limit and surfaces the final retryable HTTP error', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('upstream unavailable', { status: 503 }))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    await expect(
      client.subscribeEvents(RUN_ID, {
        reconnect: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0 },
        onEvent: () => {},
      })
    ).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', status: 503, retryable: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not retry a non-retryable HTTP error', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json({ error: 'run_not_found' }, 404))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    await expect(
      client.subscribeEvents(RUN_ID, {
        reconnect: { maxAttempts: 3, initialDelayMs: 0, maxDelayMs: 0 },
        onEvent: () => {},
      })
    ).rejects.toMatchObject({ code: 'run_not_found', status: 404, retryable: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('notifies onUnauthorized once for an SSE 401 and does not reconnect it', async () => {
    const onUnauthorized = vi.fn()
    const fetchMock = vi.fn<typeof fetch>(async () => json({ error: 'missing_identity' }, 401))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock, onUnauthorized })

    await expect(
      client.subscribeEvents(RUN_ID, {
        reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
        onEvent: () => {},
      })
    ).rejects.toMatchObject({ code: 'missing_identity', status: 401 })
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
