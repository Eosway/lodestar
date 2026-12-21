import { describe, expect, it } from 'vitest'

import {
  IdentityEncodingError,
  IdentityFormatError,
  formatIdentityHeader,
  formatPermissionsHeader,
  parseIdentityHeader,
  parsePermissionsHeader,
  USER_HEADER_LIMIT,
  PERMISSIONS_HEADER_LIMIT,
} from '../../src/index.js'

function formatErrorOf(run: () => unknown): IdentityFormatError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(IdentityFormatError)
    return error as IdentityFormatError
  }
  throw new Error('预期抛出 IdentityFormatError，但没有抛')
}

function encodingErrorOf(run: () => unknown): IdentityEncodingError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(IdentityEncodingError)
    return error as IdentityEncodingError
  }
  throw new Error('预期抛出 IdentityEncodingError，但没有抛')
}

describe('identity header codec', () => {
  it('round-trips through encode and parse, including a CJK name and separators', () => {
    // id 里带 `;` 是关键：不编码的话 `v1;id=u;10086;…` 会被拆成「缺 = 的段」直接解析失败。
    const user = { id: 'u;10086', name: '张三 / 值班员' }
    const header = formatIdentityHeader(user)
    expect(header.startsWith('v1;id=')).toBe(true)
    expect(header).not.toContain('u;10086')
    expect(parseIdentityHeader(header)).toEqual(user)
  })

  it('reports the offending field when a single value exceeds 128', () => {
    const error = encodingErrorOf(() => formatIdentityHeader({ id: '10086', name: '字'.repeat(129) }))
    expect(error.field).toBe('name')
    expect(error.limit).toBe(128)
    expect(error.actual).toBe(129)
  })

  it('reports the header field instead of truncating when the encoded header exceeds 1024', () => {
    // id 与 name 各自都在 128 字符以内，但编码后相加超过 1024：只有按编码后长度判才拦得住。
    const name = '张'.repeat(113) // 113 * 9 = 1017
    const error = encodingErrorOf(() => formatIdentityHeader({ id: '10086', name }))
    expect(error.field).toBe('header')
    expect(error.limit).toBe(USER_HEADER_LIMIT)
    expect(error.actual).toBeGreaterThan(USER_HEADER_LIMIT)
  })

  it('throws on an empty id or name instead of emitting a broken v1 header', () => {
    expect(encodingErrorOf(() => formatIdentityHeader({ id: '', name: '张三' })).field).toBe('id')
    expect(encodingErrorOf(() => formatIdentityHeader({ id: '10086', name: '' })).field).toBe('name')
  })

  it('parsing reports invalid_identity / missing_identity for bad segments, missing fields, duplicates, and empty values', () => {
    expect(formatErrorOf(() => parseIdentityHeader('v2;id=10086;u=zhangsan')).code).toBe('invalid_identity')
    expect(formatErrorOf(() => parseIdentityHeader('v1;id=10086')).code).toBe('missing_identity')
    expect(formatErrorOf(() => parseIdentityHeader('v1;id=10086;id=10087;u=zhangsan')).code).toBe('invalid_identity')
    expect(formatErrorOf(() => parseIdentityHeader('v1;id=;u=zhangsan')).code).toBe('missing_identity')
    expect(formatErrorOf(() => parseIdentityHeader('v1;id=%E4%B8;u=zhangsan')).code).toBe('invalid_identity')
  })
})

describe('permissions header codec', () => {
  it('encodes an empty list as an empty string, which the parser rejects as missing_permissions', () => {
    expect(formatPermissionsHeader([])).toBe('')
    expect(formatErrorOf(() => parsePermissionsHeader(formatPermissionsHeader([]))).code).toBe('missing_permissions')
  })

  it('encode and parse share one normalization: trim, drop empties, dedupe, keep order', () => {
    const header = formatPermissionsHeader([' alarm:read ', 'pipe:read', 'alarm:read', ''])
    expect(header).toBe('alarm:read,pipe:read')
    expect(parsePermissionsHeader(header)).toEqual(['alarm:read', 'pipe:read'])
  })

  it('permissions are not URL-encoded: illegal characters throw instead of becoming %3A', () => {
    expect(formatPermissionsHeader(['alarm:read', 'pipe:read'])).toBe('alarm:read,pipe:read')
    expect(encodingErrorOf(() => formatPermissionsHeader(['alarm read'])).field).toBe('permissions')
    expect(encodingErrorOf(() => formatPermissionsHeader(['权限:读'])).field).toBe('permissions')
  })

  it('reports the entry limit at 128 and the header limit at 2048, throwing instead of truncating', () => {
    const tooLong = 'a'.repeat(129)
    expect(encodingErrorOf(() => formatPermissionsHeader([tooLong])).limit).toBe(128)

    const many = Array.from({ length: 20 }, (_, index) => `p${index}:${'x'.repeat(120)}`)
    const error = encodingErrorOf(() => formatPermissionsHeader(many))
    expect(error.limit).toBe(PERMISSIONS_HEADER_LIMIT)
    expect(error.actual).toBeGreaterThan(PERMISSIONS_HEADER_LIMIT)
  })

  it('throws when the entry count exceeds 200', () => {
    const many = Array.from({ length: 201 }, (_, index) => `p${index}:read`)
    const error = encodingErrorOf(() => formatPermissionsHeader(many))
    expect(error.field).toBe('permissions')
    expect(error.limit).toBe(200)
    expect(error.actual).toBe(201)
  })
})
