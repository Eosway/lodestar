import { expect, it } from 'vitest'

import { HTTP_ERROR_NUMBERS, isHttpErrorCode } from '../../src/index.js'

it('keeps the published HTTP error number assignments stable', () => {
  expect(HTTP_ERROR_NUMBERS).toMatchObject({
    missing_identity: 11432,
    missing_credential: 11401,
    missing_permissions: 11433,
    invalid_identity: 11434,
    authorization_revoked: 11403,
    authorization_unavailable: 11503,
    authorization_context_lost: 11480,
    stale_authorization_revision: 11481,
    reauthorization_not_required: 11482,
    invalid_input: 11400,
    invalid_body: 11452,
    invalid_wait_input: 11453,
    invalid_decision: 11454,
    invalid_idempotency_key: 11455,
    invalid_limit: 11456,
    invalid_after: 11457,
    invalid_after_seq: 11458,
    invalid_routes: 11459,
    routes_too_large: 11413,
    invalid_title: 11464,
    invalid_archived: 11465,
    invalid_include_archived: 11466,
    not_found: 11404,
    run_not_found: 11435,
    conversation_not_found: 11436,
    wait_not_found: 11437,
    run_finished: 11470,
    run_not_resumable: 11471,
    wait_already_decided: 11472,
    wait_already_submitted: 11473,
    wait_expired: 11474,
    wait_cancelled: 11475,
    wait_kind_mismatch: 11476,
    wait_input_version_conflict: 11477,
    idempotency_key_conflict: 11409,
    conversation_busy: 11478,
    conversation_archived: 11479,
    event_cursor_out_of_range: 11483,
    INTERNAL: 11500,
  })
  const numbers = Object.values(HTTP_ERROR_NUMBERS)
  expect(new Set(numbers).size).toBe(numbers.length)
  expect(numbers.every((number) => Number.isInteger(number) && number >= 11000 && number <= 11999)).toBe(true)
  expect(isHttpErrorCode('missing_identity')).toBe(true)
  expect(isHttpErrorCode('constructor')).toBe(false)
  expect(isHttpErrorCode(11432)).toBe(false)
})
