import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const HTTP_STATUS: Record<(typeof spec.ERROR_CODES)[number], number> = {
  INVALID_ARGUMENT: 400,
  INVALID_ARGUMENTS: 400,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  ITEM_NOT_FOUND: 404,
  APPROVAL_NOT_FOUND: 404,
  TOOL_NOT_FOUND: 404,
  CONFLICT: 409,
  CONFIRMATION_REQUIRED: 409,
  CONFIRMATION_EXPIRED: 409,
  CONFIRMATION_SUPERSEDED: 409,
  CONFIRMATION_INVALID: 409,
  IDEMPOTENCY_CONFLICT: 409,
  STREAM_GAP: 409,
  APPROVAL_ALREADY_DECIDED: 409,
  PRECONDITION_FAILED: 412,
  CONTEXT_OVERFLOW: 413,
  RATE_LIMITED: 429,
  STEP_LIMIT: 429,
  INTERNAL: 500,
  RUN_CANCELLED: 500,
  USER_REJECTED: 500,
  OPERATION_OUTCOME_UNKNOWN: 500,
  AUTHORIZATION_REVOKED: 500,
  AUTHORIZATION_TIMEOUT: 500,
  UPSTREAM_UNAUTHORIZED: 502,
  UPSTREAM_UNAVAILABLE: 502,
  OUTPUT_INVALID: 502,
  UPSTREAM_NOT_JSON: 502,
  TIMEOUT: 504,
}

const RETRYABLE = ['CONFLICT', 'RATE_LIMITED', 'TIMEOUT', 'UPSTREAM_UNAVAILABLE'] as const

describe('public error contract', () => {
  it('maps every error code to its HTTP status with no missing or extra entries', () => {
    expect(Object.keys(spec.ERROR_HTTP_STATUS).sort()).toEqual([...spec.ERROR_CODES].sort())
    expect(spec.ERROR_HTTP_STATUS).toEqual(HTTP_STATUS)
  })

  it('classifies retryable codes and builds structured error bodies without details by default', () => {
    expect([...spec.RETRYABLE_ERROR_CODES].sort()).toEqual([...RETRYABLE].sort())
    for (const code of spec.ERROR_CODES) expect(spec.isRetryable(code), code).toBe((RETRYABLE as readonly string[]).includes(code))

    const retryable = spec.errorBody('CONFLICT', 'conflict')
    expect(retryable).toEqual({ code: 'CONFLICT', message: 'conflict', retryable: true })
    expect('details' in retryable).toBe(false)

    const withDetails = spec.errorBody('UPSTREAM_NOT_JSON', 'not json', { contentType: 'text/html' })
    expect(withDetails).toEqual({ code: 'UPSTREAM_NOT_JSON', message: 'not json', retryable: false, details: { contentType: 'text/html' } })
    expect(spec.errorBody('OPERATION_OUTCOME_UNKNOWN', 'unknown', undefined)).toEqual({
      code: 'OPERATION_OUTCOME_UNKNOWN',
      message: 'unknown',
      retryable: false,
    })
  })
})
