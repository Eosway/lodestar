import { describe, expect, it, vi } from 'vitest'

import type { RunEventEnvelope } from '../../src/index.js'
import { createLodestarClient } from '../../src/index.js'

import { RUN_FINISHED, RUN_ID, T0, T1, deltaFrame, deltaText, frame, headersOf, json, persistent, sseResponse } from '../support/unit/client-fixtures.js'

describe('LodestarClient N6 framing, cursor, and reconnect', () => {
  it('prefers Last-Event-ID over after and sends snapshot alignment as Last-Event-ID', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([frame('run-event', RUN_FINISHED, 2)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await client.subscribeEvents(RUN_ID, { lastEventId: 7, after: 2, snapshotLastEventSeq: 5, onEvent: () => {} })
    expect(headersOf(fetchMock.mock.calls[0][1]).get('last-event-id')).toBe('7')
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/events?after=2`)

    fetchMock.mockClear()
    await client.subscribeEvents(RUN_ID, { after: 2, snapshotLastEventSeq: 5, onEvent: () => {} })
    expect(headersOf(fetchMock.mock.calls[0][1]).get('last-event-id')).toBe('5')

    fetchMock.mockClear()
    await client.subscribeEvents(RUN_ID, { after: 2, onEvent: () => {} })
    expect(headersOf(fetchMock.mock.calls[0][1]).has('last-event-id')).toBe(false)
    expect(String(fetchMock.mock.calls[0][0])).toBe(`https://example.test/runs/${RUN_ID}/events?after=2`)
  })

  it('drops persistent events covered by the snapshot cursor and advances monotonically', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const e2 = persistent(2, 'run.status', { status: 'waiting', waitingCount: 1 })
    const e3 = persistent(3, 'run.status', { status: 'running', waitingCount: 0 })
    const finished = persistent(4, 'run.finished', { status: 'completed', answer: 'ok', endedAt: T1 })
    // 重复的 3、终态之后的 5 都不能再交付。
    const stream = [e1, e2, e3, e3, finished, persistent(5, 'run.status', { status: 'running', waitingCount: 0 })]
      .map((event) => frame('run-event', event, event.seq))
      .join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const received: number[] = []
    let handle: { readonly cursor: number } | undefined
    let ends = 0

    await client.subscribeEvents(RUN_ID, {
      snapshotLastEventSeq: 2,
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onEnd: () => {
        ends += 1
      },
      onEvent: (event) => {
        received.push(event.seq)
      },
    })

    expect(received).toEqual([3, 4])
    expect(handle?.cursor).toBe(4)
    expect(ends).toBe(1)
  })

  it('drops the boundary seq equal to snapshot.lastEventSeq rather than only seq below it', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([frame('run-event', RUN_FINISHED, 2)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const seen: number[] = []

    await client.subscribeEvents(RUN_ID, {
      snapshotLastEventSeq: 2,
      onEvent: (event) => seen.push(event.seq),
    })
    expect(seen).toEqual([])
  })

  it('delivers message.delta only to onDelta without advancing the cursor or deduplicating persistent events', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const stream = [
      frame('message.delta', deltaFrame('你')),
      frame('message.delta', deltaFrame('好')),
      frame('run-event', e1, 1),
      frame('run-event', RUN_FINISHED, 2),
    ].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const deltas: string[] = []
    const persistentSeqs: number[] = []
    let cursorAtFirstDelta: number | undefined
    let handleCursor: (() => number) | undefined

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (handle) => {
        handleCursor = () => handle.cursor
      },
      onDelta: (delta) => {
        if (cursorAtFirstDelta === undefined) cursorAtFirstDelta = handleCursor?.()
        deltas.push(deltaText(delta))
      },
      onEvent: (event) => {
        persistentSeqs.push(event.seq)
      },
    })

    expect(deltas).toEqual(['你', '好'])
    expect(persistentSeqs).toEqual([1, 2])
    expect(cursorAtFirstDelta).toBe(0)
    expect(handleCursor?.()).toBe(2)
  })

  it('ignores delta frames after run.finished and ignores deltas from another run', async () => {
    const foreign = { ...deltaFrame('别人的'), runId: 'run_other' }
    const stream = [frame('run-event', RUN_FINISHED, 2), frame('message.delta', deltaFrame('迟到')), frame('message.delta', foreign)].join('')
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([stream]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const deltas: string[] = []

    await client.subscribeEvents(RUN_ID, { onDelta: (delta) => deltas.push(deltaText(delta)), onEvent: () => {} })
    expect(deltas).toEqual([])
  })

  it('aligns a late N5 snapshot through the cursor handle and drops buffered frames at or below it', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const e2 = persistent(2, 'run.status', { status: 'waiting', waitingCount: 1 })
    const e3 = persistent(3, 'run.status', { status: 'running', waitingCount: 0 })
    const e4 = persistent(4, 'run.finished', { status: 'cancelled', endedAt: T1 })
    // 第一个块只到 seq 3，测试在流还开着时对齐到 2；剩下的块由 timers 推进。
    const encoder = new TextEncoder()
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
        controller.enqueue(encoder.encode(frame('run-event', e1, 1) + frame('run-event', e2, 2) + frame('run-event', e3, 3)))
      },
    })
    // 预先把 e4 写入并在结束时关闭流，避免依赖真实网络时序。
    queueMicrotask(() => {
      setTimeout(() => {
        streamController?.enqueue(encoder.encode(frame('run-event', e4, 4)))
        streamController?.close()
      }, 0)
    })
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: RunEventEnvelope[] = []
    let handle: Parameters<NonNullable<Parameters<typeof client.subscribeEvents>[1]['onCursorReady']>>[0] | undefined

    await client.subscribeEvents(RUN_ID, {
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onEvent: (event) => {
        events.push(event)
        // 收到 seq 1 时 N5 快照才到：alignTo(2) 让同块里随后到达的 seq 2 被去重丢弃，3、4 继续交付。
        if (event.seq === 1) handle?.alignTo(2)
      },
    })

    expect(handle?.cursor).toBe(4)
    expect(events.map((event) => event.seq)).toEqual([1, 3, 4])
  })

  it('reconnects after a non-terminal EOF with Last-Event-ID and does not double-apply duplicates', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const firstChunk = frame('run-event', e1, 1)
    const secondChunk = [frame('run-event', e1, 1), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([firstChunk]))
      .mockResolvedValueOnce(sseResponse([secondChunk]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: number[] = []

    await client.subscribeEvents(RUN_ID, {
      after: 0,
      reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
      onEvent: (event) => events.push(event.seq),
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(headersOf(fetchMock.mock.calls[0][1]).has('last-event-id')).toBe(false)
    expect(headersOf(fetchMock.mock.calls[1][1]).get('last-event-id')).toBe('1')
    expect(String(fetchMock.mock.calls[1][0])).toBe(`https://example.test/runs/${RUN_ID}/events`)
    expect(events).toEqual([1, 2])
  })

  it('reconnects with Last-Event-ID equal to the last persistent seq even after transient deltas', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const firstChunk = [frame('run-event', e1, 1), frame('message.delta', deltaFrame('临时甲')), frame('message.delta', deltaFrame('临时乙'))].join('')
    const secondChunk = [frame('run-event', e1, 1), frame('run-event', RUN_FINISHED, 2)].join('')
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([firstChunk]))
      .mockResolvedValueOnce(sseResponse([secondChunk]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: number[] = []
    const deltas: string[] = []

    await client.subscribeEvents(RUN_ID, {
      after: 0,
      reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
      onEvent: (event) => events.push(event.seq),
      onDelta: (delta) => deltas.push(deltaText(delta)),
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(headersOf(fetchMock.mock.calls[0][1]).has('last-event-id')).toBe(false)
    expect(headersOf(fetchMock.mock.calls[1][1]).get('last-event-id')).toBe('1')
    expect(events).toEqual([1, 2])
    expect(deltas).toEqual(['临时甲', '临时乙'])
  })

  it('does not report a non-terminal EOF as a run failure and throws retryable STREAM_ERROR without reconnect', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([frame('run-event', e1, 1)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: number[] = []

    await expect(client.subscribeEvents(RUN_ID, { onEvent: (event) => events.push(event.seq) })).rejects.toMatchObject({
      code: 'STREAM_ERROR',
      retryable: true,
    })
    expect(events).toEqual([1])
  })

  it('rejects malformed persistent frames and runId mismatches as STREAM_ERROR', async () => {
    const badShape = frame('run-event', { v: 2, seq: 1, runId: RUN_ID, type: 'not.a.real.event', at: T0, payload: {} }, 1)
    const mismatched = frame('run-event', { ...RUN_FINISHED, runId: 'run_other' }, 2)
    const legacyNavigate = frame('run-event', { v: 2, seq: 1, runId: RUN_ID, type: 'ui.navigate', at: T0, payload: { target: '/old' } }, 1)
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([badShape]))
      .mockResolvedValueOnce(sseResponse([mismatched]))
      .mockResolvedValueOnce(sseResponse([legacyNavigate]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.subscribeEvents(RUN_ID, { onEvent: () => {} })).rejects.toMatchObject({ code: 'STREAM_ERROR' })
    await expect(client.subscribeEvents(RUN_ID, { onEvent: () => {} })).rejects.toMatchObject({ code: 'STREAM_ERROR' })
    await expect(client.subscribeEvents(RUN_ID, { onEvent: () => {} })).rejects.toMatchObject({ code: 'STREAM_ERROR' })
  })

  it('rejects invalid cursor values locally before opening a stream', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => sseResponse([frame('run-event', RUN_FINISHED, 2)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.subscribeEvents(RUN_ID, { lastEventId: 'abc', onEvent: () => {} })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(client.subscribeEvents(RUN_ID, { after: -1, onEvent: () => {} })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('maps an aborted subscription to ABORTED', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn<typeof fetch>(async (_input: RequestInfo | URL, init?: RequestInit) => {
      controller.abort()
      const error = new Error('aborted')
      error.name = 'AbortError'
      void init
      return Promise.reject(error)
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.subscribeEvents(RUN_ID, { signal: controller.signal, onEvent: () => {} })).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('retries a network failure during reconnect while keeping Last-Event-ID and deduplicating replayed events', async () => {
    const e1 = persistent(1, 'run.status', { status: 'running', waitingCount: 0 })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse([frame('run-event', e1, 1)]))
      .mockRejectedValueOnce(new TypeError('socket reset during reconnect'))
      .mockResolvedValueOnce(sseResponse([[frame('run-event', e1, 1), frame('run-event', RUN_FINISHED, 2)].join('')]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: number[] = []
    let resets = 0
    let handle: { readonly cursor: number } | undefined

    await client.subscribeEvents(RUN_ID, {
      after: 0,
      reconnect: { maxAttempts: 2, initialDelayMs: 0, maxDelayMs: 0 },
      onCursorReady: (cursor) => {
        handle = cursor
      },
      onStreamReset: () => {
        resets += 1
      },
      onEvent: (event) => events.push(event.seq),
    })

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(resets).toBe(3)
    expect(headersOf(fetchMock.mock.calls[0]?.[1]).has('last-event-id')).toBe(false)
    expect(headersOf(fetchMock.mock.calls[1]?.[1]).get('last-event-id')).toBe('1')
    expect(headersOf(fetchMock.mock.calls[2]?.[1]).get('last-event-id')).toBe('1')
    expect(events).toEqual([1, 2])
    expect(handle?.cursor).toBe(2)
  })

  it('throws NETWORK_ERROR after exhausting network reconnect attempts', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError('network unavailable')
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(
      client.subscribeEvents(RUN_ID, {
        reconnect: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0 },
        onEvent: () => {},
      })
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('reconnects after a retryable HTTP response and completes on a later stream', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('upstream unavailable', { status: 503 }))
      .mockResolvedValueOnce(sseResponse([frame('run-event', RUN_FINISHED, 2)]))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: number[] = []
    let ends = 0

    await client.subscribeEvents(RUN_ID, {
      reconnect: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0 },
      onEvent: (event) => events.push(event.seq),
      onEnd: () => {
        ends += 1
      },
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(events).toEqual([2])
    expect(ends).toBe(1)
  })

  it('throws the final retryable HTTP error when reconnects are exhausted', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('upstream unavailable', { status: 503 }))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(
      client.subscribeEvents(RUN_ID, {
        reconnect: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0 },
        onEvent: () => {},
      })
    ).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', status: 503, retryable: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not reconnect a non-retryable HTTP error', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json({ error: 'run_not_found' }, 404))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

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
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: fetchMock as unknown as typeof fetch,
      onUnauthorized,
    })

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
