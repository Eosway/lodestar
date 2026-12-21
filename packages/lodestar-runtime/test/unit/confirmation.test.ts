import { describe, expect, it } from 'vitest'

import { CONFIRMATION_SECRET_MAX_BYTES, confirmationArgsDigest, confirmationSecretProblem } from '../../src/index.js'

const SHA256_HEX = /^[0-9a-f]{64}$/
const DIGEST_A2_B1 = 'd3626ac30a87e6f7a6428233b3c68299976865fa5508e4267c5415c76af7a772'
const DIGEST_A1 = '015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862'

describe('confirmationArgsDigest', () => {
  it('hashes the canonical sorted-key JSON with SHA-256 lowercase hex', () => {
    const input = { b: 1, a: 2 }
    const before = JSON.stringify(input)

    expect(confirmationArgsDigest(input)).toBe(DIGEST_A2_B1)
    expect(confirmationArgsDigest({ a: 2, b: 1 })).toBe(DIGEST_A2_B1)
    expect(confirmationArgsDigest(input)).toMatch(SHA256_HEX)
    expect(JSON.stringify(input)).toBe(before)
  })

  it('is independent of object key order at every nesting level while array order remains significant', () => {
    const left = { outer: { z: [{ b: 1, a: 2 }], a: 'x' }, flag: true }
    const right = { flag: true, outer: { a: 'x', z: [{ a: 2, b: 1 }] } }

    expect(confirmationArgsDigest(left)).toBe(confirmationArgsDigest(right))
    expect(confirmationArgsDigest([1, 2])).not.toBe(confirmationArgsDigest([2, 1]))
    expect(confirmationArgsDigest({ values: [1, 2] })).not.toBe(confirmationArgsDigest({ values: [2, 1] }))
  })

  it('omits undefined object fields but distinguishes null, missing fields and value types', () => {
    expect(confirmationArgsDigest({ b: undefined, a: 1 })).toBe(DIGEST_A1)
    expect(confirmationArgsDigest({ a: 1, nested: { b: undefined } })).toBe(confirmationArgsDigest({ a: 1, nested: {} }))

    expect(confirmationArgsDigest({ a: null })).not.toBe(confirmationArgsDigest({}))
    expect(confirmationArgsDigest({ a: 1 })).not.toBe(confirmationArgsDigest({ a: '1' }))
    expect(confirmationArgsDigest({ a: true })).not.toBe(confirmationArgsDigest({ a: 'true' }))
    expect(confirmationArgsDigest({ a: null })).not.toBe(confirmationArgsDigest({ a: 'null' }))
    expect(confirmationArgsDigest({ a: 1 })).not.toBe(confirmationArgsDigest({ b: 1 }))
    expect(confirmationArgsDigest({ a: 1 })).not.toBe(confirmationArgsDigest({ a: { b: 1 } }))
    expect(confirmationArgsDigest({ a: 1 })).not.toBe(confirmationArgsDigest({ a: [1] }))
  })

  it('binds every field and value so tampering with any part changes the digest', () => {
    const base = { operation: 'device.command', target: 'D-1', options: { force: false, retries: 2 } }
    const digest = confirmationArgsDigest(base)

    expect(confirmationArgsDigest({ ...base, options: { ...base.options } })).toBe(digest)
    expect(confirmationArgsDigest({ ...base, target: 'D-2' })).not.toBe(digest)
    expect(confirmationArgsDigest({ ...base, operation: 'device.query' })).not.toBe(digest)
    expect(confirmationArgsDigest({ ...base, options: { ...base.options, force: true } })).not.toBe(digest)
    expect(confirmationArgsDigest({ ...base, options: { ...base.options, retries: 3 } })).not.toBe(digest)
    expect(confirmationArgsDigest({ ...base, extra: 'x' })).not.toBe(digest)
    expect(confirmationArgsDigest({ operation: 'device.command', target: 'D-1', options: { force: false } })).not.toBe(digest)
  })

  it('rejects circular references instead of hashing a partial structure', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic

    expect(() => confirmationArgsDigest(cyclic)).toThrow()
  })
})

describe('confirmationSecretProblem', () => {
  it('rejects missing and whitespace-only secrets with a non-empty description', () => {
    for (const secret of [undefined, '', ' ', '\t\n', '   \r\n  ']) {
      const problem = confirmationSecretProblem(secret)
      expect(typeof problem).toBe('string')
      expect(problem?.trim().length).toBeGreaterThan(0)
    }
  })

  it('accepts non-blank secrets up to 64 UTF-8 bytes after trimming outer whitespace', () => {
    expect(CONFIRMATION_SECRET_MAX_BYTES).toBe(64)
    expect(confirmationSecretProblem('a')).toBeUndefined()
    expect(confirmationSecretProblem('a'.repeat(64))).toBeUndefined()
    expect(confirmationSecretProblem(`  ${'a'.repeat(64)} \n`)).toBeUndefined()
    expect(confirmationSecretProblem('a b')).toBeUndefined()
    expect(confirmationSecretProblem('é'.repeat(32))).toBeUndefined()
    expect(confirmationSecretProblem('你'.repeat(21))).toBeUndefined()
    expect(confirmationSecretProblem('😀'.repeat(16))).toBeUndefined()
  })

  it('rejects secrets over 64 UTF-8 bytes by byte count, not character count, without echoing the secret', () => {
    const tooLong = ['a'.repeat(65), 'é'.repeat(33), '你'.repeat(22), '😀'.repeat(17), `  ${'a'.repeat(65)}  `, `${'é'.repeat(32)}a`]

    for (const secret of tooLong) {
      const problem = confirmationSecretProblem(secret)
      expect(typeof problem, `length=${secret.length}`).toBe('string')
      expect(problem?.trim().length, `length=${secret.length}`).toBeGreaterThan(0)
      expect(problem, `length=${secret.length}`).not.toContain(secret)
    }
  })
})
