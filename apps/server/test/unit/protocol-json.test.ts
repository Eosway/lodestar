import { describe, expect, it } from 'vitest'

import { canonicalJson, isPlainObject, requestBodyDigest, sha256Hex, utf8ByteLength } from '../../src/protocol/json.js'

describe('protocol/json pure primitives', () => {
  it('isPlainObject accepts only object literals and null-prototype records', () => {
    expect(isPlainObject({})).toBe(true)
    expect(isPlainObject(Object.create(null))).toBe(true)
    expect(isPlainObject(null)).toBe(false)
    expect(isPlainObject([])).toBe(false)
    class Sample {}
    expect(isPlainObject(new Sample())).toBe(false)
  })

  it('canonicalJson emits lexicographic keys and fixed byte vectors', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
    expect(canonicalJson({ inputVersion: 1, values: { b: 2, a: 1 } })).toBe('{"inputVersion":1,"values":{"a":1,"b":2}}')
    expect(canonicalJson({ a: undefined, b: 1, c: () => 1, d: Symbol('x') })).toBe('{"b":1}')
    expect(canonicalJson([undefined, 1])).toBe('[null,1]')
    expect(canonicalJson(10n)).toBe('"10"')
    expect(canonicalJson(undefined)).toBe('null')
  })

  it('utf8ByteLength measures UTF-8 bytes rather than code units', () => {
    expect(utf8ByteLength('abc')).toBe(3)
    expect(utf8ByteLength('é')).toBe(2)
    expect(utf8ByteLength('hé😀')).toBe(7)
  })

  it('sha256Hex and requestBodyDigest match fixed vectors', () => {
    const canonical = '{"inputVersion":1,"values":{"a":1,"b":2}}'
    const digest = '4161183530edcf8cde62531cf26069d636da4479cfe95e7081b89b22d125246c'
    expect(sha256Hex(canonical)).toBe(digest)
    expect(requestBodyDigest(1, { b: 2, a: 1 })).toBe(digest)
  })
})
