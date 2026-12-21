import { describe, expect, it, vi } from 'vitest'
import { LodestarError, createLodestarClient, identityHeaders } from '../../src/index.js'
import { RUN_ID, RUN_JSON, json } from '../support/unit/client-fixtures.js'

describe('identity headers', () => {
  it('reads identity for each request, encodes the headers, and omits empty permissions', async () => {
    let token = 'tok-1'
    let permissions: string[] = ['alarm:read']
    const sent: Headers[] = []
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      sent.push(new Headers(init?.headers))
      return json(RUN_JSON)
    })
    const client = createLodestarClient({
      baseUrl: '/agent-api',
      headers: identityHeaders(() => ({ token, id: 'u1', name: '张三', permissions })),
      fetch: fetchMock,
    })

    await client.getRun(RUN_ID)
    token = 'tok-2'
    permissions = []
    await client.getRun(RUN_ID)

    expect(sent.map((headers) => headers.get('authorization'))).toEqual(['tok-1', 'tok-2'])
    expect(sent[0]?.get('x-lodestar-user')).toBe('v1;id=u1;u=%E5%BC%A0%E4%B8%89')
    expect(sent[0]?.get('x-lodestar-permissions')).toBe('alarm:read')
    expect(sent[1]?.has('x-lodestar-permissions')).toBe(false)
  })

  it('rejects an unusable identity before sending any request', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const client = createLodestarClient({
      baseUrl: '/agent-api',
      headers: identityHeaders(() => ({ token: '   ', id: 'u1', name: '张三' })),
      fetch: fetchMock,
    })

    await expect(client.getRun(RUN_ID)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('notifies onUnauthorized once and preserves the 401 error when the callback throws', async () => {
    let calls = 0
    const fetchMock = vi.fn<typeof fetch>(async () => json({ error: 'missing_credential', message: 'expired' }, 401))
    const client = createLodestarClient({
      baseUrl: '/agent-api',
      fetch: fetchMock,
      onUnauthorized: () => {
        calls += 1
        throw new Error('application notification failed')
      },
    })
    const caught = await client.getRun(RUN_ID).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(calls).toBe(1)
    expect(caught).toBeInstanceOf(LodestarError)
    expect(caught).toMatchObject({ code: 'missing_credential', status: 401 })
  })

  it('calls the default fetch with globalThis as its receiver', async () => {
    const receivers: unknown[] = []
    const original = globalThis.fetch
    const spy = vi.fn(function (this: unknown) {
      receivers.push(this)
      return Promise.resolve(json(RUN_JSON))
    })
    globalThis.fetch = spy as unknown as typeof fetch
    try {
      const client = createLodestarClient({ baseUrl: '/agent-api' })
      await client.getRun(RUN_ID)
    } finally {
      globalThis.fetch = original
    }

    expect(receivers).toHaveLength(1)
    expect(receivers[0]).toBe(globalThis)
  })
})
