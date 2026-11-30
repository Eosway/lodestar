import { afterEach, describe, expect, it, vi } from 'vitest'

import { createFetchTransport } from '../src/index.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createFetchTransport', () => {
  it('合并绑定 Header，并让透传 token 覆盖 Authorization', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)

    const transport = createFetchTransport({ baseUrl: 'https://example.test', token: () => 'Bearer user-token' })
    await transport.request({
      method: 'GET',
      path: '/api/alarm',
      headers: { 'x-trace-id': 'trace-1', authorization: 'Bearer stale-token' },
    })

    const init = fetchMock.mock.calls[0][1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers['x-trace-id']).toBe('trace-1')
    expect(headers.authorization).toBe('Bearer user-token')
  })
})
