import { describe, expect, it } from 'vitest'

import { WaitServiceError } from '../../src/http/wire-errors.js'

describe('http/wire-errors WaitServiceError', () => {
  it('preserves name, code, status and structured details', () => {
    const error = new WaitServiceError('invalid_wait_input', 400, {
      missing: ['orderId'],
      errors: [{ path: 'orderId', message: 'required' }],
    })
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('WaitServiceError')
    expect(error.message).toBe('invalid_wait_input')
    expect(error.code).toBe('invalid_wait_input')
    expect(error.status).toBe(400)
    expect(error.details).toEqual({
      missing: ['orderId'],
      errors: [{ path: 'orderId', message: 'required' }],
    })
  })

  it('supports scalar detail maps and omitted details', () => {
    const withMap = new WaitServiceError('conversation_busy', 409, { retryable: true })
    expect(withMap.details).toEqual({ retryable: true })
    const plain = new WaitServiceError('run_not_found', 404)
    expect(plain.details).toBeUndefined()
    expect(plain.status).toBe(404)
  })
})
