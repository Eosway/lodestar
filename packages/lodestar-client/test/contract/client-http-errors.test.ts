import { describe, expect, it, vi } from 'vitest'

import { LodestarError, createLodestarClient } from '../../src/index.js'

import { CONVERSATION_ID, RUN_ID, headersOf, json } from '../support/unit/client-fixtures.js'

const pendingFetch = (onSignal: (signal: AbortSignal | null | undefined) => void = () => {}) =>
  vi.fn<typeof fetch>(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        onSignal(signal)
        if (!signal) return reject(new Error('request did not receive an abort signal'))
        if (signal.aborted) return reject(signal.reason)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
  )

describe('HTTP request and error contracts', () => {
  it.each([
    [11432, 'missing_identity'],
    [11401, 'missing_credential'],
    [11433, 'missing_permissions'],
    [11434, 'invalid_identity'],
  ])('notifies once for HTTP 200 paired identity error %s/%s', async (error, code) => {
    const onUnauthorized = vi.fn(() => {
      throw new Error('consumer callback')
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: async () => json({ error, code }), onUnauthorized })
    await expect(client.getRun(RUN_ID)).rejects.toMatchObject({ status: 200, code, details: { error, code }, retryable: false })
    expect(onUnauthorized).toHaveBeenCalledOnce()
  })

  it.each([
    { code: 'missing_credential' },
    { error: 11401 },
    { error: 11401, code: 'authorization_revoked' },
    { error: 11401, code: 'future_error' },
    { error: 11999, code: 'missing_credential' },
    { error: '11401', code: 'missing_credential' },
    { error: 11401, code: '' },
    { error: '', code: 'missing_credential' },
    { code: 11401, error: 'missing_credential' },
    { error: 0, code: 'missing_credential' },
    { error: -11401, code: 'missing_credential' },
    { error: 11401.5, code: 'missing_credential' },
    { error: Number.MAX_SAFE_INTEGER + 1, code: 'missing_credential' },
  ])('rejects malformed pairs before success decoding without notifying: %j', async (body) => {
    const onUnauthorized = vi.fn()
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: async () => json(body), onUnauthorized })
    await expect(client.getRun(RUN_ID)).rejects.toMatchObject({ status: 200, code: 'HTTP_ERROR', retryable: false, details: undefined })
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('keeps Wait details and handles run-scoped authorization without triggering session handling', async () => {
    const onUnauthorized = vi.fn()
    const waitError = { error: 11453, code: 'invalid_wait_input', details: { missing: ['deviceId'], errors: [{ path: '/deviceId', message: 'Required' }] } }
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json(waitError))
      .mockResolvedValueOnce(json({ error: 11403, code: 'authorization_revoked' }))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch, onUnauthorized })
    await expect(client.getRun(RUN_ID)).rejects.toMatchObject({ code: 'invalid_wait_input', details: waitError })
    await expect(client.getRun(RUN_ID)).rejects.toMatchObject({ code: 'authorization_revoked', retryable: false })
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it.each([
    { error: 11403, code: 'missing_credential' },
    { code: 11403 },
    { code: 11403, error: 'missing_credential' },
    { error: '11403', code: 'missing_credential' },
  ])('rejects a malformed numeric error body even if transported as HTTP 401: %j', async (body) => {
    const onUnauthorized = vi.fn()
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: async () => json(body, 401),
      onUnauthorized,
    })
    await expect(client.getRun(RUN_ID)).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 401, retryable: false, details: undefined })
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it.each([
    [400, 'INVALID_ARGUMENT', false],
    [404, 'NOT_FOUND', false],
    [409, 'CONFLICT', true],
    [418, 'HTTP_ERROR', false],
    [429, 'RATE_LIMITED', true],
    [503, 'UPSTREAM_UNAVAILABLE', true],
  ])('maps HTTP %i without a recognized error code to %s with retryable=%s and preserves plain-text details', async (status, code, retryable) => {
    const raw = `gateway failure ${status}`
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn<typeof fetch>(async () => new Response(raw, { status })),
    })
    const caught = await client.getRun(RUN_ID).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(caught).toBeInstanceOf(LodestarError)
    expect(caught).toMatchObject({ code, status, retryable })
    expect((caught as LodestarError).details).toBe(raw)
  })

  it('recognizes wire and task error codes and falls back from an unknown code to a known error field', async () => {
    const busy = { error: 'conversation_busy', message: 'busy' }
    const timeout = { code: 'TIMEOUT', message: 'upstream timed out' }
    const fallback = { code: 'gateway_unknown_code', error: 'conversation_not_found', message: 'missing' }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(busy, 409))
      .mockResolvedValueOnce(json(timeout, 504))
      .mockResolvedValueOnce(json(fallback, 404))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const fail = () =>
      client.getRun(RUN_ID).then(
        () => undefined,
        (error: unknown) => error as LodestarError
      )

    expect(await fail()).toMatchObject({ code: 'conversation_busy', status: 409, retryable: false, details: busy })
    expect(await fail()).toMatchObject({ code: 'TIMEOUT', status: 504, retryable: true, details: timeout })
    expect(await fail()).toMatchObject({ code: 'conversation_not_found', status: 404, retryable: false, details: fallback })
  })

  it('honors an explicit retryability value from the server error body', async () => {
    const body = { code: 'UPSTREAM_UNAVAILABLE', message: 'explicitly not retryable', retryable: false }
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn<typeof fetch>(async () => json(body, 503)),
    })

    await expect(client.getRun(RUN_ID)).rejects.toMatchObject({
      code: 'UPSTREAM_UNAVAILABLE',
      status: 503,
      retryable: false,
      details: body,
    })
  })

  it('sends run creation with its idempotency key and strips non-public response fields', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json({ runId: RUN_ID, conversationId: CONVERSATION_ID, replayed: true, extra: 'drop' }, 202))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const request = { input: '检查设备', conversationId: CONVERSATION_ID }

    const created = await client.createRun(request, { idempotencyKey: 'idem-1' })

    expect(created).toEqual({ runId: RUN_ID, conversationId: CONVERSATION_ID, replayed: true })
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://example.test/runs')
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST')
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual(request)
    expect(headersOf(fetchMock.mock.calls[0]?.[1]).get('idempotency-key')).toBe('idem-1')
  })

  it('forwards the caller AbortSignal and maps caller cancellation to ABORTED', async () => {
    const controller = new AbortController()
    let seenSignal: AbortSignal | null | undefined
    const fetchMock = pendingFetch((signal) => {
      seenSignal = signal
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const pending = client.getRun(RUN_ID, { signal: controller.signal }).then(
      () => undefined,
      (error: unknown) => error
    )

    await vi.waitFor(() => expect(seenSignal).toBeDefined())
    expect(seenSignal).toBe(controller.signal)
    controller.abort()
    const caught = await pending
    expect(caught).toBeInstanceOf(LodestarError)
    expect(caught).toMatchObject({ code: 'ABORTED' })
    expect(seenSignal?.aborted).toBe(true)
  })

  it('maps a request timeout to NETWORK_ERROR rather than caller ABORTED', async () => {
    const fetchMock = pendingFetch()
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const caught = await client.getRun(RUN_ID, { timeoutMs: 20 }).then(
      () => undefined,
      (error: unknown) => error
    )

    expect(caught).toBeInstanceOf(LodestarError)
    expect(caught).toMatchObject({ code: 'NETWORK_ERROR' })
  })

  it('lets caller cancellation win when a timeout budget is also configured', async () => {
    const controller = new AbortController()
    let seenSignal: AbortSignal | null | undefined
    const fetchMock = pendingFetch((signal) => {
      seenSignal = signal
    })
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })
    const pending = client.getRun(RUN_ID, { signal: controller.signal, timeoutMs: 5000 }).then(
      () => undefined,
      (error: unknown) => error
    )

    await vi.waitFor(() => expect(seenSignal).toBeDefined())
    expect(seenSignal?.aborted).toBe(false)
    controller.abort()
    const caught = await pending
    expect(caught).toBeInstanceOf(LodestarError)
    expect(caught).toMatchObject({ code: 'ABORTED' })
    expect(seenSignal?.aborted).toBe(true)
  })

  it('B1 resumeRunCredentials requires an idempotency key and rejects mismatched or extra response fields', async () => {
    const client = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn<typeof fetch>(async () => json({ runId: RUN_ID, accepted: true })),
    })
    await expect(client.resumeRunCredentials(RUN_ID, { idempotencyKey: '  ' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(client.resumeRunCredentials('', { idempotencyKey: 'idem' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    const wrongRun = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn<typeof fetch>(async () => json({ runId: 'run_other', accepted: true })),
    })
    await expect(wrongRun.resumeRunCredentials(RUN_ID, { idempotencyKey: 'idem' })).rejects.toMatchObject({ code: 'HTTP_ERROR' })
    const extra = createLodestarClient({
      baseUrl: 'https://example.test',
      fetch: vi.fn<typeof fetch>(async () => json({ runId: RUN_ID, accepted: true, token: 'must-not-leak' })),
    })
    await expect(extra.resumeRunCredentials(RUN_ID, { idempotencyKey: 'idem' })).rejects.toMatchObject({ code: 'HTTP_ERROR' })
  })
})
