import { describe, expect, it } from 'vitest'

import { CONFIRMATION_SECRET_MAX_BYTES, confirmationArgsDigest, confirmationSecretProblem } from '../../src/index.js'

describe('confirmation helpers', () => {
  it('hashes canonical sorted-key args deterministically and changes on any field/tamper/type change', () => {
    expect(confirmationArgsDigest({ b: 1, a: 2 })).toBe('d3626ac30a87e6f7a6428233b3c68299976865fa5508e4267c5415c76af7a772')
    expect(confirmationArgsDigest({ a: 2, b: 1 })).toBe(confirmationArgsDigest({ b: 1, a: 2 }))
    expect(confirmationArgsDigest({ b: undefined, a: 1 })).toBe(confirmationArgsDigest({ a: 1 }))
    const args = { operation: 'device.command', target: 'D-1', options: { force: false, retries: 2 } }
    const digest = confirmationArgsDigest(args)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(confirmationArgsDigest({ ...args, options: { retries: 2, force: false } })).toBe(digest)
    expect(confirmationArgsDigest({ ...args, target: 'D-2' })).not.toBe(digest)
    expect(confirmationArgsDigest({ ...args, options: { ...args.options, force: true } })).not.toBe(digest)
    expect(confirmationArgsDigest({ ...args, extra: 'x' })).not.toBe(digest)
    expect(confirmationArgsDigest({ a: 1 })).not.toBe(confirmationArgsDigest({ a: '1' }))
    expect(confirmationArgsDigest([1, 2])).not.toBe(confirmationArgsDigest([2, 1]))
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => confirmationArgsDigest(cyclic)).toThrow()
  })

  it('accepts non-blank secrets up to 64 UTF-8 bytes and rejects empty, whitespace-only or oversized values', () => {
    expect(CONFIRMATION_SECRET_MAX_BYTES).toBe(64)
    expect(confirmationSecretProblem('a'.repeat(64))).toBeUndefined()
    expect(confirmationSecretProblem(`  ${'a'.repeat(64)} \n`)).toBeUndefined()
    expect(confirmationSecretProblem('é'.repeat(32))).toBeUndefined()
    expect(confirmationSecretProblem('😀'.repeat(16))).toBeUndefined()
    for (const bad of [undefined, '', ' \t\n ', 'a'.repeat(65), 'é'.repeat(33), '你'.repeat(22), '😀'.repeat(17)]) {
      const problem = confirmationSecretProblem(bad)
      expect(typeof problem).toBe('string')
      expect(problem?.trim().length).toBeGreaterThan(0)
      if (bad !== undefined && bad.trim().length > 0) expect(problem).not.toContain(bad)
    }
  })
})
