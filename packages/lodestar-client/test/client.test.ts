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
          // 详情端点总会带 archived（apps/server/src/http.ts:151）；未归档时 run 上没有 archivedAt。
          archived: false,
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

  it('cancelRun 恒发 JSON 空对象：声明了 content-type 却没 body 会被服务端判成非法 JSON', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json({}, 202))

    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    await client.cancelRun('run-1')

    const init = fetchMock.mock.calls[0]?.[1]
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://example.test/runs/run-1/cancel')
    expect(init?.method).toBe('POST')
    expect(init?.body).toBe('{}')
    expect(headersOf(init).get('content-type')).toBe('application/json')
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
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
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

describe('归档与路由级错误码', () => {
  it('listRuns 透传 includeArchived，不传时不带该参数', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return json({ items: [] })
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await client.listRuns({ includeArchived: true })
    await client.listRuns({ includeArchived: false })
    await client.listRuns()

    // 删掉 client.ts:111 `query.set('includeArchived', …)` 则 urls[0]/urls[1] 都不会带参数，前两条断言即红。
    expect(urls[0]).toBe('https://example.test/runs?includeArchived=true')
    expect(urls[1]).toBe('https://example.test/runs?includeArchived=false')
    // 不传时行为不变（向后兼容）：不能凭空补成 true 或 false。
    expect(urls[2]).toBe('https://example.test/runs')
  })

  it('已归档 run 的详情照常解析，archived 为 true 且 run.archivedAt 是 ISO 串', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      // 与 apps/server/src/http.ts:149 的真实响应同形：`{ run, archived, invocations }`，归档时间在 run 上。
      fetch: vi.fn(async () =>
        json({
          run: {
            id: 'run-1',
            ownerId: 'u1',
            status: 'Completed',
            input: '查报警',
            createdAt: '2026-11-30T00:00:00.000Z',
            archivedAt: '2026-12-01T00:00:00.000Z',
          },
          archived: true,
          invocations: [],
        })
      ) as unknown as typeof fetch,
    })

    const detail = await client.getRun('run-1')
    // 钉住「解析路径不丢字段」：服务端顶层给 archived，归档时间只在 run 上。
    // （注意：本仓 test 目录不进 tsc 图——见 packages/lodestar-vue/tsconfig.json 的 include 只有 src——
    //   所以这不是类型层守，是运行时守。）
    expect(detail.archived).toBe(true)
    expect(detail.run.archivedAt).toBe('2026-12-01T00:00:00.000Z')
  })

  it('run_archived 404 被解析成可判别的错误码，不退化成 NOT_FOUND', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ error: 'run_archived' }, 404)) as unknown as typeof fetch,
    })

    // 删掉 errors.ts 里 WIRE_ERROR_CODES 的 'run_archived'（或 bodyCode 读 `body.error` 那半句）→ 退化成 NOT_FOUND，此断言红。
    await expect(client.getRunEvents('run-1')).rejects.toMatchObject({ code: 'run_archived', status: 404 })
  })

  it('未知的 code 不会吞掉已知的 error：取 [code, error] 里第一个能识别的', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ code: 'SOMETHING_ELSE', error: 'run_archived' }, 404)) as unknown as typeof fetch,
    })

    // 把 errors.ts 的 bodyCode 改回「有 `code` 就用 `code`」→ 未知 code 被当成候选、识别失败后不再看 `error`，退化成 NOT_FOUND，此断言红。
    await expect(client.getRunEvents('run-1')).rejects.toMatchObject({ code: 'run_archived', status: 404 })
  })

  it('两个候选都合法时取 `code`：任务级错误体优先于路由级', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ code: 'INTERNAL', error: 'run_archived' }, 500)) as unknown as typeof fetch,
    })

    // 把 errors.ts 的遍历顺序换成 [body.error, body.code]，或改成「最后命中的赢」→ 取到 run_archived，此断言红。
    await expect(client.getRunEvents('run-1')).rejects.toMatchObject({ code: 'INTERNAL', status: 500 })
  })

  it('missing_permissions 401 被解析成可判别的错误码，不退化成 UNAUTHENTICATED', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ error: 'missing_permissions', message: '缺少 X-Lodestar-Permissions 请求头' }, 401)) as unknown as typeof fetch,
    })

    // 删掉 WIRE_ERROR_CODES 的 'missing_permissions' → 落到 status 兜底的 UNAUTHENTICATED，此断言红。
    await expect(client.listRuns()).rejects.toMatchObject({ code: 'missing_permissions', status: 401 })
  })

  it('四个身份头错误码各自可判别，不合并成一个 UNAUTHENTICATED', async () => {
    // 与 apps/server/src/identity.ts:18 的 IdentityErrorCode 一一对应（http.ts:42 原样回 { error: code }）。
    const identityCodes = ['missing_identity', 'missing_credential', 'missing_permissions', 'invalid_identity'] as const

    for (const code of identityCodes) {
      const client = createLodestarClient({
        baseUrl: 'https://example.test',
        fetch: vi.fn(async () => json({ error: code, message: code }, 401)) as unknown as typeof fetch,
      })
      // 从 WIRE_ERROR_CODES 删掉任一身份码 → 该 code 退化成 UNAUTHENTICATED，此处红。
      await expect(client.listRuns()).rejects.toMatchObject({ code, status: 401 })
    }
  })
})
