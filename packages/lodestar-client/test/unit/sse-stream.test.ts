import { describe, expect, it, vi } from 'vitest'

import { createLodestarClient } from '../../src/index.js'

import { RUN_ID, T1, event, frame, headersOf, json, sseResponse } from '../support/unit/client-fixtures.js'

const delta = (text: string) => ({ v: 2, type: 'message.delta', runId: RUN_ID, messageId: 'msg_1', text, attemptId: 'attempt_1' })

describe('SSE stream contracts', () => {
  it('rejects extra-key and missing-key stream-ready before live and only opens live on the exact five-key ready', async () => {
    const validReady = { v: 2, type: 'stream-ready', runId: RUN_ID, throughSeq: 0, terminal: false }
    const stream = [
      frame('stream-ready', { ...validReady, extra: true }),
      frame('stream-ready', { v: 2, type: 'stream-ready', runId: RUN_ID, throughSeq: 0 }),
      frame('message.delta', delta('before-ready')),
      frame('stream-ready', validReady),
      frame('message.delta', delta('after-ready')),
      frame('run-event', event(1, 'run.finished', { status: 'completed', answer: 'ok', endedAt: T1 }), 1),
    ].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const diagnostics: Array<{ code: string; event: string }> = []
    const ready: Array<{ throughSeq: number; terminal: boolean }> = []
    const deltas: string[] = []
    const events: number[] = []
    let ends = 0

    await client.subscribeEvents(RUN_ID, {
      onDiagnostic: ({ code, event: name }) => diagnostics.push({ code, event: name }),
      onStreamReady: (item) => ready.push(item),
      onDelta: (item) => deltas.push(item.type === 'message.delta' ? item.text : item.type),
      onEvent: (item) => events.push(item.seq),
      onEnd: () => {
        ends += 1
      },
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(diagnostics).toEqual([
      { code: 'invalid_stream_control', event: 'stream-ready' },
      { code: 'invalid_stream_control', event: 'stream-ready' },
      { code: 'invalid_transient_frame', event: 'message.delta' },
    ])
    expect(ready).toEqual([{ throughSeq: 0, terminal: false }])
    expect(deltas).toEqual(['after-ready'])
    expect(events).toEqual([1])
    expect(ends).toBe(1)
  })

  it('delivers valid transient and persistent frames while dropping malformed frames and unknown events', async () => {
    const streamReady = { v: 2, type: 'stream-ready', runId: RUN_ID, throughSeq: 1, terminal: false }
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
    const ready = frame('stream-ready', { v: 2, type: 'stream-ready', runId: RUN_ID, throughSeq: 5, terminal: true })
    const stream = [first, second, third, third, finished, late].map((item) => frame('run-event', item, item.seq)).join('') + ready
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

    expect(received).toEqual([3, 4, 5])
    expect(handle?.cursor).toBe(5)
    expect(ends).toBe(1)
  })

  it('reconnects across EOF and a network failure while preserving Last-Event-ID and deduplicating replay', async () => {
    const first = event(1, 'run.status', { status: 'running', waitingCount: 0 })
    const finished = event(2, 'run.finished', { status: 'completed', answer: 'ok', endedAt: T1 })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([frame('run-event', first, 1)]))
      .mockRejectedValueOnce(new TypeError('socket reset during reconnect'))
      .mockResolvedValueOnce(
        sseResponse([
          [
            frame('run-event', first, 1),
            frame('run-event', finished, 2),
            frame('stream-ready', { v: 2, type: 'stream-ready', runId: RUN_ID, throughSeq: 2, terminal: true }),
          ].join(''),
        ])
      )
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

  it('reconnects after a post-build reader.read failure from the last committed cursor without duplicate events or end', async () => {
    const first = event(1, 'run.status', { status: 'running', waitingCount: 0 })
    const finished = event(2, 'run.finished', { status: 'completed', answer: 'ok', endedAt: T1 })
    const encoder = new TextEncoder()
    const faulty = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(frame('run-event', first, 1)))
        },
        pull(controller) {
          controller.error(new TypeError('read failed after stream build'))
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    )
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(faulty)
      .mockResolvedValueOnce(
        sseResponse([
          [
            frame('run-event', first, 1),
            frame('run-event', finished, 2),
            frame('stream-ready', { v: 2, type: 'stream-ready', runId: RUN_ID, throughSeq: 2, terminal: true }),
          ].join(''),
        ])
      )
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const events: number[] = []
    const ends: Array<{ lastEventSeq: number; terminal: true }> = []
    let readys = 0

    await client.subscribeEvents(RUN_ID, {
      after: 0,
      reconnect: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0 },
      onStreamReady: () => {
        readys += 1
      },
      onEvent: (item) => events.push(item.seq),
      onEnd: (item) => ends.push(item),
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(headersOf(fetchMock.mock.calls[0]?.[1]).has('last-event-id')).toBe(false)
    expect(headersOf(fetchMock.mock.calls[1]?.[1]).get('last-event-id')).toBe('1')
    expect(events).toEqual([1, 2])
    expect(readys).toBe(1)
    expect(ends).toEqual([{ lastEventSeq: 2, terminal: true }])
  })

  it('stops post-build reader.read retries at the configured reconnect budget', async () => {
    const first = event(1, 'run.status', { status: 'running', waitingCount: 0 })
    const encoder = new TextEncoder()
    const faulty = (): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(frame('run-event', first, 1)))
          },
          pull(controller) {
            controller.error(new TypeError('read failed after stream build'))
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      )
    const fetchMock = vi.fn<typeof fetch>(async () => faulty())
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const events: number[] = []
    let ends = 0

    await expect(
      client.subscribeEvents(RUN_ID, {
        reconnect: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0 },
        onEvent: (item) => events.push(item.seq),
        onEnd: () => {
          ends += 1
        },
      })
    ).rejects.toMatchObject({ code: 'STREAM_ERROR', retryable: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(events).toEqual([1])
    expect(ends).toBe(0)
  })

  it('does not retry or commit the cursor when onEvent throws', async () => {
    const first = event(1, 'run.status', { status: 'running', waitingCount: 0 })
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([frame('run-event', first, 1)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    let handle: { readonly cursor: number } | undefined
    let calls = 0
    await expect(
      client.subscribeEvents(RUN_ID, {
        reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
        onCursorReady: (cursor) => {
          handle = cursor
        },
        onEvent: () => {
          calls += 1
          throw new Error('onEvent boom')
        },
      })
    ).rejects.toMatchObject({ code: 'STREAM_ERROR', retryable: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(calls).toBe(1)
    expect(handle?.cursor).toBe(0)
  })

  it('does not retry when onDelta throws after ready', async () => {
    const stream = [
      frame('stream-ready', { v: 2, type: 'stream-ready', runId: RUN_ID, throughSeq: 0, terminal: false }),
      frame('message.delta', delta('boom-delta')),
    ].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    let handle: { readonly cursor: number } | undefined
    let calls = 0
    await expect(
      client.subscribeEvents(RUN_ID, {
        reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
        onCursorReady: (cursor) => {
          handle = cursor
        },
        onDelta: () => {
          calls += 1
          throw new Error('onDelta boom')
        },
        onEvent: () => {},
      })
    ).rejects.toMatchObject({ code: 'STREAM_ERROR', retryable: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(calls).toBe(1)
    expect(handle?.cursor).toBe(0)
  })

  it('reconnects after a retryable HTTP response and completes on a later stream', async () => {
    const first = event(1, 'run.status', { status: 'running', waitingCount: 0 })
    const finished = event(2, 'run.finished', { status: 'completed', answer: 'ok', endedAt: T1 })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('upstream unavailable', { status: 503 }))
      .mockResolvedValueOnce(
        sseResponse([
          [
            frame('run-event', first, 1),
            frame('run-event', finished, 2),
            frame('stream-ready', { v: 2, type: 'stream-ready', runId: RUN_ID, throughSeq: 2, terminal: true }),
          ].join(''),
        ])
      )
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
    expect(events).toEqual([1, 2])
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
  it('requires exact five-key stream-ready and normalizes terminal ready without events', async () => {
    const readyFrame = (value: unknown) => frame('stream-ready', value)
    const stream = [
      readyFrame({ v: 2, type: 'stream-ready', runId: RUN_ID }),
      readyFrame({ v: 2, type: 'stream-ready', runId: RUN_ID, throughSeq: 0, terminal: true }),
    ].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const diagnostics: string[] = []
    const ready: Array<{ throughSeq: number; terminal: boolean }> = []
    const ends: Array<{ lastEventSeq: number; terminal: true }> = []
    await client.subscribeEvents(RUN_ID, {
      onDiagnostic: (item) => diagnostics.push(item.code),
      onStreamReady: (item) => ready.push(item),
      onEvent: () => {},
      onEnd: (item) => ends.push(item),
    })
    expect(diagnostics).toEqual(['invalid_stream_control'])
    expect(ready).toEqual([{ throughSeq: 0, terminal: true }])
    expect(ends).toEqual([{ lastEventSeq: 0, terminal: true }])
  })

  it('rejects a persistent sequence gap as a non-retryable protocol error', async () => {
    const first = event(1, 'run.status', { status: 'running', waitingCount: 0 })
    const third = event(3, 'run.status', { status: 'running', waitingCount: 0 })
    const stream = [frame('run-event', first, 1), frame('run-event', third, 3)].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    await expect(
      client.subscribeEvents(RUN_ID, {
        reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
        onEvent: () => {},
      })
    ).rejects.toMatchObject({ code: 'STREAM_ERROR', retryable: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not auto-retry an unaccepted authorization_unavailable 503', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json({ error: 'authorization_unavailable' }, 503))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    await expect(
      client.subscribeEvents(RUN_ID, {
        reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
        onEvent: () => {},
      })
    ).rejects.toMatchObject({ code: 'authorization_unavailable', status: 503, retryable: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it.each([
    [11401, 'missing_credential', 'missing_credential', 1],
    [11483, 'event_cursor_out_of_range', 'event_cursor_out_of_range', 0],
    [11401, 'event_cursor_out_of_range', 'HTTP_ERROR', 0],
  ])('decodes a rejected SSE handshake before reading frames or retrying (%s/%s)', async (error, code, expectedCode, notices) => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(JSON.stringify({ error, code }), {
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })
    )
    const onUnauthorized = vi.fn()
    const onEvent = vi.fn()
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch, onUnauthorized })
    await expect(client.subscribeEvents(RUN_ID, { onEvent, reconnect: { maxAttempts: 3 } })).rejects.toMatchObject({
      status: 200,
      code: expectedCode,
      retryable: false,
    })
    expect(fetch).toHaveBeenCalledOnce()
    expect(onEvent).not.toHaveBeenCalled()
    expect(onUnauthorized).toHaveBeenCalledTimes(notices)
  })
})
