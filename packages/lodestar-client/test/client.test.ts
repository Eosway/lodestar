import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it, vi } from 'vitest'

import { LodestarError, WIRE_ERROR_CODES, createLodestarClient, type ConfirmRunInput, type WireErrorCode } from '../src/index.js'
import type {
  ConversationDetail,
  ConversationItemsQuery,
  ConversationItemsResponse,
  ConversationListFilter,
  ConversationListResponse,
  ConversationMessage,
  ConversationMessagesQuery,
  ConversationMessagesResponse,
  ConversationSummary,
  CreateConversationOptions,
  CreateConversationResponse,
  DecideApprovalOptions,
  DecideApprovalResponse,
  FunctionCallOutputPayload,
  FunctionCallPayload,
  Item,
  ItemType,
  MessagePayload,
} from '../src/contract.js'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function headersOf(init?: RequestInit): Headers {
  return new Headers(init?.headers)
}

describe('LodestarClient event and audit paging', () => {
  it('builds the paging query and parses the response', async () => {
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
  it('creates, gets, and lists runs while carrying the identity header', async () => {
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

  it('sends the declared pages with the submission', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json({ runId: 'run-1' }, 202))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await client.createRun('打开报警', { routes: [{ path: '/alarm/allAlarm', title: '报警查询' }] })

    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      input: '打开报警',
      routes: [{ path: '/alarm/allAlarm', title: '报警查询' }],
    })
  })

  it('leaves the routes key out of the body when the caller declares none', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json({ runId: 'run-1' }, 202))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await client.createRun('你好')

    // 老服务端不认识 routes：不传就不该在 body 里出现这个键（哪怕值是 null）。
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ input: '你好' })
  })

  it('reads the capability surface through the same request path as every other endpoint', async () => {
    const view = {
      capset: 'water@1.0.0',
      writeTools: 'on',
      tools: [{ name: 'alarm.query', title: '查询报警', kind: 'business.query' }],
      withheld: [{ tool: 'device.add', kind: 'device.command', reason: 'write tools are off' }],
      diagnostics: [{ kind: 'degraded', tool: 'alarm.query', reason: 'upstream caps page size at 50' }],
    }
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json(view))
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      headers: () => ({ authorization: 'Bearer token' }),
      fetch: fetchMock as unknown as typeof fetch,
    })

    await expect(client.capabilities({ timeoutMs: 2500 })).resolves.toEqual(view)

    // 身份头与路径都由 `#request` 统一处理：面板不必再自己拼 URL、自己加头。
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://example.test/capabilities')
    expect(headersOf(fetchMock.mock.calls[0][1]).get('authorization')).toBe('Bearer token')
    expect(headersOf(fetchMock.mock.calls[0][1]).get('accept')).toBe('application/json')
  })

  it('reports a rejected capability read as a LodestarError with the wire code', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json({ error: 'missing_permissions' }, 401))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    // 401 的线上码原样保留（`missing_permissions`），面板才能区分「没凭证」与「凭证无效」。
    await expect(client.capabilities()).rejects.toMatchObject({ status: 401, code: 'missing_permissions' })
  })

  it('reports a non-JSON capability response as an HTTP_ERROR instead of returning a half-parsed object', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('<!doctype html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } })
    )
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.capabilities()).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 200 })
  })

  it('cancelRun always sends an empty JSON object, since a content-type without a body reads as illegal JSON server-side', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json({}, 202))

    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    await client.cancelRun('run-1')

    const init = fetchMock.mock.calls[0]?.[1]
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://example.test/runs/run-1/cancel')
    expect(init?.method).toBe('POST')
    expect(init?.body).toBe('{}')
    expect(headersOf(init).get('content-type')).toBe('application/json')
  })

  it('maps an HTTP 404 to a LodestarError', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ message: 'run_not_found' }, 404)) as unknown as typeof fetch,
    })

    await expect(client.getRun('missing')).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 })
  })

  it('findRunByIdempotencyKey hits the right path and escapes the key', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => json({ runId: 'run-1', status: 'Running' }))

    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })
    const found = await client.findRunByIdempotencyKey('a/b c')

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://example.test/runs/by-idempotency-key/a%2Fb%20c')
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBeUndefined()
    expect(found).toEqual({ runId: 'run-1', status: 'Running' })
  })

  it('findRunByIdempotencyKey returns undefined on a 404 instead of throwing', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ message: 'run_not_found' }, 404)) as unknown as typeof fetch,
    })

    // 「没提交过」是正常答案：调用方据此决定什么都不做。
    await expect(client.findRunByIdempotencyKey('unknown-key')).resolves.toBeUndefined()
  })

  it('findRunByIdempotencyKey still throws on other failures', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ message: 'boom' }, 500)) as unknown as typeof fetch,
    })

    await expect(client.findRunByIdempotencyKey('key-1')).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' })
  })

  it('parses SSE, skips heartbeats, and sends Last-Event-ID', async () => {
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

  it('an EOF without run.end counts as a stream error', async () => {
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

  it('a retryable stream break reconnects with Last-Event-ID', async () => {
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

  it('a DOMException abort maps to ABORTED', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError')
      }) as unknown as typeof fetch,
    })

    await expect(client.getRun('run-1')).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('the create request honours the signal: an abort throws ABORTED rather than a network error', async () => {
    const controller = new AbortController()
    const seen: (AbortSignal | null | undefined)[] = []
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init?.signal)
        if (init?.signal?.aborted === true) return Promise.reject(new DOMException('aborted', 'AbortError'))
        return new Promise<Response>(() => {})
      }) as unknown as typeof fetch,
    })

    controller.abort()
    await expect(client.createRun('查报警', { idempotencyKey: 'idem-1', signal: controller.signal })).rejects.toMatchObject({
      code: 'ABORTED',
    })
    // 传下去的是调用方的 signal（而不是被悄悄丢掉的 `undefined`）。
    expect(seen[0]?.aborted).toBe(true)
  })

  it('maps a network failure to NETWORK_ERROR', async () => {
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

describe('confirmation endpoints', () => {
  it('posts to the confirmation path with a JSON body that carries nothing but the decision', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return json({ confirmationId: 'cf-1', decision: 'confirm', expiresAt: '2026-12-04T00:10:00.000Z' }, 202)
    })
    const client = createLodestarClient({
      baseUrl: 'https://example.test/',
      headers: () => ({ authorization: 'Bearer t' }),
      fetch: fetchMock as unknown as typeof fetch,
    })

    await expect(client.confirmRun('run-1', 'cf-1', { decision: 'confirm' })).resolves.toEqual({
      confirmationId: 'cf-1',
      decision: 'confirm',
      expiresAt: '2026-12-04T00:10:00.000Z',
    })
    await client.confirmRun('run 1', 'cf/1', { decision: 'reject' })

    expect(calls[0].url).toBe('https://example.test/runs/run-1/confirmations/cf-1')
    expect(calls[0].init?.method).toBe('POST')
    expect(headersOf(calls[0].init).get('content-type')).toBe('application/json')
    expect(headersOf(calls[0].init).get('authorization')).toBe('Bearer t')
    // 路径段要转义，不能让 runId/confirmationId 里的斜杠、空格改变路由
    expect(calls[1].url).toBe('https://example.test/runs/run%201/confirmations/cf%2F1')
    // 逐字钉住上行字节：body 恰为 `{"decision":"reject"}`。多一个键（例如把理由塞回 comment）
    // 就是把「下一轮说的话」提前塞进这次裁决，等于给已删除的那条路留了后门。
    expect(calls[1].init?.body).toBe('{"decision":"reject"}')
    expect(calls.map((call) => JSON.parse(String(call.init?.body)))).toEqual([{ decision: 'confirm' }, { decision: 'reject' }])
  })

  it('ConfirmRunInput has no reason field: a comment key does not typecheck', () => {
    // 类型层，失败点在 `pnpm typecheck`（`tsconfig.test.json`）而不是这里：把 `comment?` 加回上行，这条先红。
    const input: ConfirmRunInput = { decision: 'reject' }
    // @ts-expect-error 0.3.0 起确认上行只有 decision：comment 是整个删除，不是改名。
    const withReason: ConfirmRunInput = { decision: 'reject', comment: '参数不对' }
    expect(input).toEqual({ decision: 'reject' })
    expect(withReason).toEqual({ decision: 'reject', comment: '参数不对' })
  })

  it('the uplink decision stays two-key: comment is not a decision confirmRun accepts', () => {
    // 类型层，同样判在 `pnpm typecheck`。spec 的记录词表宽到五值（含 `comment` / `cancel` 旧词），
    // 谁把上行接到那张词表上，就等于又给 `comment` 开了一条路——所以这里直接钉 `confirmRun` 的实参。
    const neverCalled = (client: ReturnType<typeof createLodestarClient>): void => {
      // @ts-expect-error 上行两键：comment 是下行旧词，不是能通过 confirmRun 提交的决策。
      void client.confirmRun('run-1', 'cf-1', { decision: 'comment' })
    }
    expect(neverCalled).toBeTypeOf('function')
  })

  it('a 4xx parses into a distinguishable confirmation code, and a 409 keeps the server verdict in details', async () => {
    const cases = [
      { status: 404, body: { error: 'confirmation_not_found' }, code: 'confirmation_not_found' },
      { status: 409, body: { error: 'confirmation_already_decided', decision: 'expired' }, code: 'confirmation_already_decided' },
      { status: 503, body: { error: 'confirmation_unavailable', message: '服务端没有可用的确认密钥' }, code: 'confirmation_unavailable' },
      { status: 400, body: { error: 'invalid_decision', message: 'body.decision 只能是 confirm 或 reject' }, code: 'invalid_decision' },
    ] as const

    for (const item of cases) {
      const client = createLodestarClient({
        baseUrl: 'https://example.test',
        fetch: vi.fn(async () => json(item.body, item.status)) as unknown as typeof fetch,
      })
      // 从 WIRE_ERROR_CODES 删掉任一确认码 → 落到 status 兜底（404→NOT_FOUND、409→CONFLICT），此处红。
      const caught = await client.confirmRun('run-1', 'cf-1', { decision: 'confirm' }).catch((error: unknown) => error)
      expect(caught).toBeInstanceOf(LodestarError)
      expect(caught).toMatchObject({ code: item.code, status: item.status })
    }

    // 409 的 decision 必须原样留着：UI 要能区分「已经确认过」与「已经过期」，不能压成一个 CONFLICT。
    const conflictCaught: unknown = await createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ error: 'confirmation_already_decided', decision: 'expired' }, 409)) as unknown as typeof fetch,
    })
      .confirmRun('run-1', 'cf-1', { decision: 'confirm' })
      .catch((error: unknown) => error)
    expect(conflictCaught).toBeInstanceOf(LodestarError)
    const conflict = conflictCaught as LodestarError
    expect(conflict.code).toBe('confirmation_already_decided')
    expect(conflict.retryable).toBe(false)
    expect(conflict.details).toMatchObject({ decision: 'expired' })
  })
})

describe('archiving and route-level error codes', () => {
  it('listRuns forwards includeArchived and omits it when unset', async () => {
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

  it('an archived run still parses, with archived true and run.archivedAt as an ISO string', async () => {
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

  it('a run_archived 404 parses into its own code instead of degrading to NOT_FOUND', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ error: 'run_archived' }, 404)) as unknown as typeof fetch,
    })

    // 删掉 errors.ts 里 WIRE_ERROR_CODES 的 'run_archived'（或 bodyCode 读 `body.error` 那半句）→ 退化成 NOT_FOUND，此断言红。
    await expect(client.getRunEvents('run-1')).rejects.toMatchObject({ code: 'run_archived', status: 404 })
  })

  it('an unknown code does not swallow a known error: the first recognizable value of code and error wins', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ code: 'SOMETHING_ELSE', error: 'run_archived' }, 404)) as unknown as typeof fetch,
    })

    // 把 errors.ts 的 bodyCode 改回「有 `code` 就用 `code`」→ 未知 code 被当成候选、识别失败后不再看 `error`，退化成 NOT_FOUND，此断言红。
    await expect(client.getRunEvents('run-1')).rejects.toMatchObject({ code: 'run_archived', status: 404 })
  })

  it('when both candidates are valid code wins, so the task-level body outranks the route-level one', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ code: 'INTERNAL', error: 'run_archived' }, 500)) as unknown as typeof fetch,
    })

    // 把 errors.ts 的遍历顺序换成 [body.error, body.code]，或改成「最后命中的赢」→ 取到 run_archived，此断言红。
    await expect(client.getRunEvents('run-1')).rejects.toMatchObject({ code: 'INTERNAL', status: 500 })
  })

  it('a missing_permissions 401 parses into its own code instead of degrading to UNAUTHENTICATED', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ error: 'missing_permissions', message: '缺少 X-Lodestar-Permissions 请求头' }, 401)) as unknown as typeof fetch,
    })

    // 删掉 WIRE_ERROR_CODES 的 'missing_permissions' → 落到 status 兜底的 UNAUTHENTICATED，此断言红。
    await expect(client.listRuns()).rejects.toMatchObject({ code: 'missing_permissions', status: 401 })
  })

  it('the four identity header codes stay distinguishable instead of collapsing into UNAUTHENTICATED', async () => {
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

describe('conversation endpoints', () => {
  it('sends exactly {"input":"x"} when neither routes nor conversationId are declared', async () => {
    const bodies: unknown[] = []
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(init?.body)
      return json({ runId: 'run-1' }, 202)
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await client.createRun('x')

    // 逐字节钉住上行：`conversationId: options.conversationId ?? null` 这类「恒发」写法会把它变成
    // `{"input":"x","conversationId":null}`——没指定会话却留了一个假字段，正是这里要挡住的那条。
    expect(bodies[0]).toBe('{"input":"x"}')
  })

  it('carries conversationId only when declared, and coexists with routes', async () => {
    const bodies: string[] = []
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(String(init?.body))
      return json({ runId: 'run-1' }, 202)
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await client.createRun('x', { conversationId: 'c1' })
    await client.createRun('x', { conversationId: 'c1', routes: [{ path: '/alarm/allAlarm', title: '报警查询' }] })

    expect(JSON.parse(bodies[0])).toEqual({ input: 'x', conversationId: 'c1' })
    expect(JSON.parse(bodies[1])).toEqual({ input: 'x', conversationId: 'c1', routes: [{ path: '/alarm/allAlarm', title: '报警查询' }] })
  })

  it('builds the four conversation requests with the documented methods and query strings', async () => {
    const calls: { url: string; method: string; body: unknown }[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body })
      if (init?.method === 'POST') return json({ conversationId: 'c/1', title: '新会话', createdAt: '2026-12-09T00:00:00.000Z' }, 201)
      if (url.includes('/messages')) return json({ items: [] })
      // 按「路径里出现过 conversation 段」匹配，不按转义后的字面量：这样去掉 `encodeURIComponent`
      // 时不会先在解析处失败，红点会精确落在那条 URL 断言上。
      if (!url.endsWith('/conversations') && url.includes('/conversations/'))
        return json({ conversation: { id: 'c/1', createdAt: '2026-12-09T00:00:00.000Z' } })
      return json({ items: [] })
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.createConversation({ title: '排查报警' })).resolves.toEqual({
      conversationId: 'c/1',
      title: '新会话',
      createdAt: '2026-12-09T00:00:00.000Z',
    })
    await client.createConversation()
    await client.listConversations({ limit: 5, includeArchived: true })
    await client.listConversations()
    await expect(client.getConversation('c/1')).resolves.toEqual({ conversation: { id: 'c/1', createdAt: '2026-12-09T00:00:00.000Z' } })
    // `afterSeq: 0` 就是服务端的缺省起点，与不传同义：这里三条都不该出现任何 query 键。
    await client.listConversationMessages('c/1', { afterSeq: 0 })
    await client.listConversationMessages('c/1', { afterSeq: 7, limit: 20 })
    await client.listConversationMessages('c/1')

    expect(calls.map((call) => `${call.method} ${call.url.replace('https://example.test', '')}`)).toEqual([
      'POST /conversations',
      'POST /conversations',
      'GET /conversations?limit=5&includeArchived=true',
      'GET /conversations',
      'GET /conversations/c%2F1',
      'GET /conversations/c%2F1/messages',
      'GET /conversations/c%2F1/messages?afterSeq=7&limit=20',
      'GET /conversations/c%2F1/messages',
    ])
    // body 恒有内容：声明了 application/json 却给空 body 会被服务端判成非法 JSON。
    expect(calls[0].body).toBe('{"title":"排查报警"}')
    expect(calls[1].body).toBe('{}')
  })

  it('the conversation route codes stay distinguishable instead of collapsing into the status fallback', async () => {
    const cases = [
      { status: 400, body: { error: 'invalid_limit', message: 'limit 必须是 1-200 的整数' }, code: 'invalid_limit' },
      { status: 400, body: { error: 'invalid_include_archived' }, code: 'invalid_include_archived' },
      { status: 400, body: { error: 'invalid_after_seq' }, code: 'invalid_after_seq' },
      { status: 400, body: { error: 'invalid_conversation_id' }, code: 'invalid_conversation_id' },
      { status: 404, body: { error: 'conversation_not_found' }, code: 'conversation_not_found' },
      { status: 409, body: { error: 'conversation_busy' }, code: 'conversation_busy' },
    ] as const

    for (const item of cases) {
      const client = createLodestarClient({
        baseUrl: 'https://example.test',
        fetch: vi.fn(async () => json(item.body, item.status)) as unknown as typeof fetch,
      })
      // 从 WIRE_ERROR_CODES 删掉任一会话码 → 落到 status 兜底（400→INVALID_ARGUMENT、404→NOT_FOUND、
      // 409→CONFLICT），此处红。
      await expect(client.listConversations()).rejects.toMatchObject({ code: item.code, status: item.status })
    }
  })

  it('a 400 invalid_title parses into its own code', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ error: 'invalid_title', message: 'body.title 必须是 1-100 字符的非空字符串' }, 400)) as unknown as typeof fetch,
    })

    await expect(client.createConversation({ title: '   ' })).rejects.toMatchObject({ code: 'invalid_title', status: 400 })
  })

  it('a 409 conversation_busy is not retryable and keeps activeRunId / confirmationId in details', async () => {
    const busy = {
      error: 'conversation_busy',
      message: '该会话还有一轮没有结束：请等它结束、取消它，或先处理它在等的确认卡',
      activeRunId: 'run-9',
      confirmationId: 'cf-9',
      tool: 'device.add',
      summary: '新增设备',
    }
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json(busy, 409)) as unknown as typeof fetch,
    })

    const caught: unknown = await client.createRun('再来一轮', { conversationId: 'c1' }).catch((error: unknown) => error)
    expect(caught).toBeInstanceOf(LodestarError)
    const error = caught as LodestarError
    expect(error.code).toBe('conversation_busy')
    // 409 不是「稍等再试就好」：同一会话同一时刻只允许一轮，重试只会再撞同一个 409。
    expect(error.retryable).toBe(false)
    // 详情原样留着：UI 要能把用户直接领到那张等着的确认卡上，而不是先看到「会话忙」再去翻。
    expect(error.details).toMatchObject({ activeRunId: 'run-9', confirmationId: 'cf-9', tool: 'device.add', summary: '新增设备' })
  })

  it('a message page without items is an HTTP_ERROR instead of an empty list', async () => {
    for (const response of [json({ messages: [] }), json({}), new Response('', { status: 200 })]) {
      const client = createLodestarClient({
        baseUrl: 'https://example.test',
        fetch: vi.fn(async () => response.clone()) as unknown as typeof fetch,
      })
      // 把畸形体当空列表交出去，症状是「会话历史永远空白」，既没异常也没日志可查。
      await expect(client.listConversationMessages('c1')).rejects.toMatchObject({ code: 'HTTP_ERROR' })
    }
  })
})

function anItem(overrides: Partial<Item> = {}): Item {
  return {
    id: 'fc_9',
    conversation_id: 'c/1',
    run_id: 'run-7',
    seq: 0,
    type: 'function_call',
    role: null,
    call_id: 'call_9',
    payload: { name: 'device.add', arguments: '{"id":"d1"}' },
    created_at: 1_760_000_000_000,
    completed_at: null,
    approval_status: 'pending',
    approval_expires_at: 1_760_000_060_000,
    approval_decided_at: null,
    approval_decided_by: null,
    ...overrides,
  }
}

describe('conversation items and approvals', () => {
  it('sends afterSeq=0 (the first system item is seq 0) and leaves a negative cursor off the wire', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(`GET ${String(input).replace('https://example.test', '')}`)
      return json({ items: [], nextAfter: null })
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await client.listConversationItems('c/1', { afterSeq: 0, limit: 10 })
    await client.listConversationItems('c/1', { afterSeq: -3 })
    await client.listConversationItems('c/1')

    // 头一条是 `system`、`seq` 就是 0：`afterSeq: 0` 若被当成「缺省」吞掉，服务端会从 -
    // 第一条之前重读，前端每次翻页都把同一段 system 再取一遍。
    expect(calls).toEqual(['GET /conversations/c%2F1/items?afterSeq=0&limit=10', 'GET /conversations/c%2F1/items', 'GET /conversations/c%2F1/items'])
  })

  it('decides an approval with exactly {"decision":"approve"}, and the same single key for reject', async () => {
    const calls: { url: string; method: string; body: unknown }[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input).replace('https://example.test', ''), method: init?.method ?? 'GET', body: init?.body })
      return json({ runId: 'run-7' }, 202)
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch })

    await expect(client.decideApproval('c/1', 'fc_9', { decision: 'approve' })).resolves.toEqual({ runId: 'run-7' })
    await client.decideApproval('c/1', 'fc_9', { decision: 'reject' })

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST /conversations/c%2F1/items/fc_9/approval',
      'POST /conversations/c%2F1/items/fc_9/approval',
    ])
    // 逐字节：`{"decision":"approve","comment":""}` 这类「顺手带一个空理由」的写法会被服务端拒，
    // 也会把「裁决」变成「裁决 + 理由」，与确认卡的单键口径分叉。
    expect(calls[0].body).toBe('{"decision":"approve"}')
    expect(calls[1].body).toBe('{"decision":"reject"}')
  })

  it('a vanished approval is approval_not_found and an already decided one is approval_already_decided', async () => {
    const cases = [
      { status: 404, body: { error: 'approval_not_found' }, code: 'approval_not_found' },
      { status: 409, body: { error: 'approval_already_decided' }, code: 'approval_already_decided' },
    ] as const

    for (const item of cases) {
      const client = createLodestarClient({
        baseUrl: 'https://example.test',
        fetch: vi.fn(async () => json(item.body, item.status)) as unknown as typeof fetch,
      })
      // 包成 HTTP_ERROR 的话，UI 只能显示「请求失败」，无法区分「别人已决过」（静默收敛）
      // 与「这张卡早就没了」（把用户领回去刷新）。
      await expect(client.decideApproval('c1', 'fc_9', { decision: 'approve' })).rejects.toMatchObject({
        code: item.code,
        status: item.status,
      })
    }
  })

  it('keeps nextAfter exactly as sent, null included', async () => {
    const pages = [json({ items: [anItem({ seq: 0 }), anItem({ id: 'msg_2', seq: 1 })], nextAfter: 1 }), json({ items: [anItem({ seq: 3 })], nextAfter: null })]
    let page = 0
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => pages[page++].clone()) as unknown as typeof fetch,
    })

    const first = await client.listConversationItems('c1')
    expect(first.nextAfter).toBe(1)
    expect(first.items.map((item) => item.seq)).toEqual([0, 1])

    // `null` 是「到头了」的答案，不是缺省值：被补成 0 或 undefined，翻页会重新从头读。
    const second = await client.listConversationItems('c1', { afterSeq: 1 })
    expect(second.nextAfter).toBeNull()
    expect(second).toEqual({ items: [anItem({ seq: 3 })], nextAfter: null })
  })

  it('an item page without items is an HTTP_ERROR instead of an empty list', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ nextAfter: null })) as unknown as typeof fetch,
    })

    await expect(client.listConversationItems('c1')).rejects.toMatchObject({ code: 'HTTP_ERROR' })
  })
})

/**
 * 判据 6 的**诚实版**：`Item` 原样转出 spec 的行形状，`payload` 是扁平联合。
 *
 * spec `packages/lodestar-spec/src/items.ts:61-63` 明写「payload 单独一个字段时无法靠 type 收窄」：
 * `item.type === 'function_call'` **不会**让 `item.payload` 变成 `{ name, arguments }`，
 * 直接读 `payload.arguments` 是类型错误。下面的 `@ts-expect-error` 钉住的就是这个陷阱——
 * 谁以为能靠 `type` 收窄，`pnpm typecheck` 会在这一行先红。
 * 读侧的正确姿势：按 `item.type` 分支后，把载荷断言成派生别名（`FunctionCallPayload` 等）。
 */
function pinsItemShape(item: Item): string | undefined {
  const types: readonly ItemType[] = ['message', 'function_call', 'function_call_output', 'system', 'summary', 'reasoning']
  expect(types).toHaveLength(6)

  if (item.type === 'function_call') {
    // @ts-expect-error payload 是扁平联合，`item.type` 收窄不了 payload（见上方注释）
    return item.payload.arguments
  }
  return undefined
}

it('the item shape narrows only through a cast, never through item.type alone', () => {
  const call: FunctionCallPayload = { name: 'device.add', arguments: '{}' }
  const output: FunctionCallOutputPayload = { output: 'ok', is_error: false }
  const message: MessagePayload = { content: '你好' }

  // 三个派生别名必须能被 spec 的载荷成员赋值（别名是从 `ItemPayload` 推的，不是另写的）。
  const payloads: Item['payload'][] = [call, output, message]
  expect(payloads).toHaveLength(3)
  // 运行期载荷里确实有 arguments，拿得到；收不到的只是**类型**上的窄化。
  expect(pinsItemShape(anItem())).toBe('{"id":"d1"}')
})

/** 条目面新增的名字必须都在 `contract.ts` 的名单里——漏一个，S10 的 vue 映射就拿不到。 */
type ContractItemTypes = readonly [
  Item,
  ItemType,
  Item['payload'],
  Item['approval_status'],
  FunctionCallPayload,
  FunctionCallOutputPayload,
  MessagePayload,
  ConversationItemsQuery,
  ConversationItemsResponse,
  DecideApprovalOptions,
  DecideApprovalResponse,
]

it('the contract entry re-exports the item and approval types', () => {
  const surface: ContractItemTypes | undefined = undefined
  expect(surface).toBeUndefined()
})

/** 上层封装包只依赖 `contract.ts`：九个会话类型必须都在那份名单里（漏一个 vue 就用不上）。 */

/** 上层封装包只依赖 `contract.ts`：九个会话类型必须都在那份名单里（漏一个 vue 就用不上）。 */
type ContractConversationTypes = readonly [
  ConversationSummary,
  ConversationDetail,
  ConversationListFilter,
  ConversationListResponse,
  ConversationMessage,
  ConversationMessagesQuery,
  ConversationMessagesResponse,
  CreateConversationOptions,
  CreateConversationResponse,
]

it('the contract entry re-exports all nine conversation types', () => {
  // 类型层，判在 `pnpm typecheck`：从 `contract.ts` 的 `export type { … }` 名单里删掉任一名字，
  // 上面那段 `import type … from '../src/contract.js'` 先红。
  const surface: ContractConversationTypes | undefined = undefined
  expect(surface).toBeUndefined()
})

describe('wire error code table', () => {
  /**
   * 服务端能发、表里此前没有、于是退化成 `HTTP_ERROR` 的那 12 个码。
   *
   * `satisfies readonly WireErrorCode[]` 是**类型级**守卫：少写一个码、或码拼错，这里就编译不过；
   * 数组本身的成员数又在运行时核一遍——类型对了但数组漏写时，`bodyCode` 仍会认不出来。
   */
  const NEW_CODES = [
    'run_finished',
    'run_not_found',
    'invalid_after',
    'invalid_offset',
    'invalid_ok',
    'invalid_status',
    'invalid_routes',
    'routes_too_large',
    'input_too_large',
    'invalid_idempotency_key',
    'invalid_input',
    'capabilities_unavailable',
  ] as const satisfies readonly WireErrorCode[]

  it('the twelve new codes are in the table and typed into WireErrorCode', () => {
    expect(NEW_CODES).toHaveLength(12)
    for (const code of NEW_CODES) expect(WIRE_ERROR_CODES).toContain(code)
    // 表里不许有重复：重复项会让「码数」这种计数型守卫（scripts/check-wire-codes.mjs 的黄金计数）失真。
    expect(new Set(WIRE_ERROR_CODES).size).toBe(WIRE_ERROR_CODES.length)
  })

  it('run_finished from the confirmation endpoint keeps its own code instead of a status guess', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ error: 'run_finished' }, 409)) as unknown as typeof fetch,
    })

    // 删掉表里的 run_finished → 退化成 CONFLICT：details 里仍是原文，但消费方不能只看 code 分支。
    await expect(client.confirmRun('run-1', 'cf-1', { decision: 'confirm' })).rejects.toMatchObject({
      code: 'run_finished',
      status: 409,
    })
  })

  it('run_not_found from the cancel endpoint keeps its own code instead of NOT_FOUND', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn(async () => json({ error: 'run_not_found' }, 404)) as unknown as typeof fetch,
    })

    await expect(client.cancelRun('run-404')).rejects.toMatchObject({ code: 'run_not_found', status: 404 })
  })

  it('every remaining request-level code reaches LodestarError.code instead of collapsing to HTTP_ERROR', async () => {
    for (const code of NEW_CODES) {
      const client = createLodestarClient({
        baseUrl: 'https://example.test',
        fetch: vi.fn(async () => json({ error: code }, code === 'capabilities_unavailable' ? 503 : 400)) as unknown as typeof fetch,
      })

      // 走一条真实端点：解析与端点无关，但钉住的正是「消费方不必读 details 就能按 code 分支」这条收益。
      await expect(client.listRuns()).rejects.toMatchObject({ code })
    }
  })
})
