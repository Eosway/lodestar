import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it, vi } from 'vitest'

import { LodestarError, createLodestarClient } from '../src/index.js'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function headersOf(init?: RequestInit): Headers {
  return new Headers(init?.headers)
}

describe('LodestarClient 事件与审计分页', () => {
  it('拼接分页参数并解析响应', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      if (url.includes('/events/history'))
        return json({
          items: [{ runId: 'run-1', seq: 6, type: 'message.delta', at: '2026-11-30T00:00:06.000Z', payload: { text: '你好' } }],
          nextAfter: null,
          status: 'Completed',
        })
      if (url.includes('/invocations')) return json({ items: [], total: 0 })
      return json({ error: 'not_found' }, 404)
    })

    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    const page = await client.getRunEvents('run-1', { after: 5, limit: 20 })
    expect(page.status).toBe('Completed')
    expect(page.items.map((item) => item.seq)).toEqual([6])
    // 历史记录没有协议版本 v：类型与真实响应一致。
    expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(['at', 'payload', 'runId', 'seq', 'type'])
    await expect(client.getRunInvocations('run-1', { tool: 'alarm.search', ok: false, limit: 10, offset: 20 })).resolves.toEqual({
      items: [],
      total: 0,
    })

    expect(urls[0]).toBe('https://example.test/runs/run-1/events/history?after=5&limit=20')
    expect(urls[1]).toBe('https://example.test/runs/run-1/invocations?tool=alarm.search&ok=false&limit=10&offset=20')
  })
})

describe('LodestarClient', () => {
  it('创建、查询与列出 run，并携带身份 Header', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/runs') && init?.method === 'POST') return json({ runId: 'run-1' }, 202)
      if (url.endsWith('/runs/run-1')) {
        return json({
          run: {
            id: 'run-1',
            ownerId: 'u1',
            status: 'Completed',
            input: '查报警',
            createdAt: '2026-11-30T00:00:00.000Z',
          },
          invocations: [],
        })
      }
      if (url.includes('/runs?')) return json({ items: [] })
      return json({ error: 'not_found' }, 404)
    })

    const client = createLodestarClient({
      baseUrl: 'https://example.test/',
      headers: () => ({ authorization: 'Bearer token', 'x-lodestar-user': 'v1;id=u1;u=alice' }),
      fetch: fetchMock as unknown as typeof fetch,
    })

    await expect(client.createRun('查报警', { idempotencyKey: 'idem-1' })).resolves.toEqual({ runId: 'run-1' })
    await expect(client.getRun('run-1')).resolves.toMatchObject({ run: { id: 'run-1' } })
    await expect(client.listRuns({ status: 'Completed', limit: 10 })).resolves.toEqual({ items: [] })

    expect(headersOf(fetchMock.mock.calls[0][1]).get('authorization')).toBe('Bearer token')
    expect(headersOf(fetchMock.mock.calls[0][1]).get('idempotency-key')).toBe('idem-1')
    expect(String(fetchMock.mock.calls[2][0])).toContain('/runs?status=Completed&limit=10')
  })

  it('把 HTTP 404 映射为 LodestarError', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ message: 'run_not_found' }, 404)) as unknown as typeof fetch,
    })

    await expect(client.getRun('missing')).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 })
  })

  it('解析 SSE，忽略心跳，并发送 Last-Event-ID', async () => {
    const encoder = new TextEncoder()
    const first = { v: 1, seq: 6, runId: 'run-1', type: 'message.delta', at: '2026-11-30T00:00:00.000Z', payload: { text: '你' } }
    const second = { v: 1, seq: 7, runId: 'run-1', type: 'run.end', at: '2026-11-30T00:00:01.000Z', payload: { status: 'completed' } }
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(first)}\n\n`))
        controller.enqueue(encoder.encode('event: ping\n\n'))
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(second)}\n\n`))
        controller.close()
      },
    })
    const fetchMock = vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      headers: () => ({ authorization: 'Bearer token' }),
      fetch: fetchMock as unknown as typeof fetch,
    })

    const events: SseEnvelope[] = []
    await client.subscribeEvents('run-1', { lastEventId: 5, onEvent: (event) => events.push(event) })

    expect(events.map((event) => event.seq)).toEqual([6, 7])
    expect(headersOf(fetchMock.mock.calls[0][1]).get('last-event-id')).toBe('5')
  })

  it('EOF 未收到 run.end 时判 stream error', async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ v: 1, seq: 1, runId: 'run-1', type: 'message.delta', at: 'x', payload: { text: '半截' } })}\n\n`)
        )
        controller.close()
      },
    })
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch,
    })

    await expect(client.subscribeEvents('run-1', { onEvent: () => {} })).rejects.toMatchObject({ code: 'STREAM_ERROR' })
  })

  it('可重试断流会携带 Last-Event-ID 重连', async () => {
    const encoder = new TextEncoder()
    const first = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ v: 1, seq: 1, runId: 'run-1', type: 'message.delta', at: 'x', payload: { text: '你' } })}\n\n`)
        )
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ v: 1, seq: 2, runId: 'run-1', type: 'message.delta', at: 'x', payload: { text: '好' } })}\n\n`)
        )
        controller.close()
      },
    })
    const second = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ v: 1, seq: 3, runId: 'run-1', type: 'run.end', at: 'x', payload: { status: 'completed' } })}\n\n`)
        )
        controller.close()
      },
    })
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(first, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
      .mockResolvedValueOnce(new Response(second, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const events: SseEnvelope[] = []
    const onEnd = vi.fn()

    await client.subscribeEvents('run-1', { reconnect: { maxAttempts: 1, initialDelayMs: 1, maxDelayMs: 1 }, onEvent: (event) => events.push(event), onEnd })

    expect(events.map((event) => event.seq)).toEqual([1, 2, 3])
    expect(headersOf(fetchMock.mock.calls[1][1]).get('last-event-id')).toBe('2')
    expect(onEnd).toHaveBeenCalledOnce()
  })

  it('DOMException abort 映射为 ABORTED', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as unknown as typeof fetch,
    })

    await expect(client.getRun('run-1')).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('把网络异常映射为 NETWORK_ERROR', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => {
        throw new Error('offline')
      }) as unknown as typeof fetch,
    })

    await expect(client.createRun('查报警')).rejects.toBeInstanceOf(LodestarError)
    await expect(client.createRun('查报警')).rejects.toMatchObject({ code: 'NETWORK_ERROR' })
  })
})
