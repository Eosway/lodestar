import { afterEach, describe, expect, it, vi } from 'vitest'

import { createFetchTransport } from '../../src/index.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createFetchTransport', () => {
  it('merges binding headers and overrides Authorization as given', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    )
    vi.stubGlobal('fetch', fetchMock)

    const transport = createFetchTransport({ baseUrl: 'https://example.test', authorization: () => 'Bearer user-token' })
    await transport.request({
      method: 'GET',
      path: '/api/alarm',
      headers: { 'x-trace-id': 'trace-1', Authorization: 'Bearer stale-token' },
    })

    const init = fetchMock.mock.calls[0][1] as RequestInit
    const headers = new Headers(init.headers)
    expect(headers.get('x-trace-id')).toBe('trace-1')
    expect(headers.get('authorization')).toBe('Bearer user-token')
  })
})
