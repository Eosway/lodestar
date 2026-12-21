import { describe, expect, it, vi } from 'vitest'

import { LodestarError, createLodestarClient } from '../../src/index.js'

import { RUN_ID, json } from '../support/unit/client-fixtures.js'

describe('LodestarClient error mapping', () => {
  it.each([
    [400, 'INVALID_ARGUMENT', false],
    [401, 'UNAUTHENTICATED', false],
    [403, 'PERMISSION_DENIED', false],
    [404, 'NOT_FOUND', false],
    [409, 'CONFLICT', true],
    [412, 'PRECONDITION_FAILED', false],
    [418, 'HTTP_ERROR', false],
    [422, 'INVALID_ARGUMENT', false],
    [429, 'RATE_LIMITED', true],
    [500, 'UPSTREAM_UNAVAILABLE', true],
    [503, 'UPSTREAM_UNAVAILABLE', true],
    [504, 'TIMEOUT', true],
  ])('maps an unrecognized HTTP %i error body to %s and preserves plain-text details', async (status, code, retryable) => {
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

  it('honors recognized code/error fields and explicit server retryability without changing the raw details', async () => {
    const busy = { error: 'conversation_busy', message: 'busy' }
    const timeout = { code: 'TIMEOUT', message: 'upstream timed out' }
    const fallback = { code: 'gateway_unknown_code', error: 'conversation_not_found', message: 'missing' }
    const overridden = { code: 'UPSTREAM_UNAVAILABLE', message: 'explicitly not retryable', retryable: false }
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(busy, 409))
      .mockResolvedValueOnce(json(timeout, 504))
      .mockResolvedValueOnce(json(fallback, 404))
      .mockResolvedValueOnce(json(overridden, 503))
    const client = createLodestarClient({ baseUrl: 'https://example.test', fetch: fetchMock })

    const failures: Array<LodestarError | undefined> = []
    for (let call = 0; call < 4; call += 1) {
      failures.push(
        await client.getRun(RUN_ID).then(
          () => undefined,
          (error: unknown) => error as LodestarError
        )
      )
    }

    expect(failures[0]).toMatchObject({ code: 'conversation_busy', status: 409, retryable: false, details: busy })
    expect(failures[1]).toMatchObject({ code: 'TIMEOUT', status: 504, retryable: true, details: timeout })
    expect(failures[2]).toMatchObject({ code: 'conversation_not_found', status: 404, retryable: false, details: fallback })
    expect(failures[3]).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', status: 503, retryable: false, details: overridden })
  })
})
