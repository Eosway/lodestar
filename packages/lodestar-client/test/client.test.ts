import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it, vi } from 'vitest'

import { LodestarError, createLodestarClient } from '../src/index.js'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function headersOf(init?: RequestInit): Headers {
  return new Headers(init?.headers)
}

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

    await expect(client.createRun('查报警')).resolves.toEqual({ runId: 'run-1' })
    await expect(client.getRun('run-1')).resolves.toMatchObject({ run: { id: 'run-1' } })
    await expect(client.listRuns({ status: 'Completed', limit: 10 })).resolves.toEqual({ items: [] })

    expect(headersOf(fetchMock.mock.calls[0][1]).get('authorization')).toBe('Bearer token')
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
