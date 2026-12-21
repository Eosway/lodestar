import { describe, expect, it } from 'vitest'

import { describeError } from '../../src/errors.js'

describe('describeError', () => {
  it('returns Error messages verbatim and stringifies other values', () => {
    const message = 'upstream said no: Authorization: Bearer abc123, password=hunter2'
    expect(describeError(new Error(message))).toBe(message)
    expect(describeError('plain')).toBe('plain')
    expect(describeError(42)).toBe('42')
  })
})
