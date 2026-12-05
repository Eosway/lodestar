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
} from '../src/index.js'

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

describe('身份头编解码', () => {
  it('编码后再解析回到同一身份（含中文名与分隔符）', () => {
    // id 里带 `;` 是关键：不编码的话 `v1;id=u;10086;…` 会被拆成「缺 = 的段」直接解析失败。
    const user = { id: 'u;10086', name: '张三 / 值班员' }
    const header = formatIdentityHeader(user)
    expect(header.startsWith('v1;id=')).toBe(true)
    expect(header).not.toContain('u;10086')
    expect(parseIdentityHeader(header)).toEqual(user)
  })

  it('单字段超 128 时报 name/id 字段', () => {
    const error = encodingErrorOf(() => formatIdentityHeader({ id: '10086', name: '字'.repeat(129) }))
    expect(error.field).toBe('name')
    expect(error.limit).toBe(128)
    expect(error.actual).toBe(129)
  })

  it('编码后整头超过 1024 时报 header 字段，而不是截断', () => {
    // id 与 name 各自都在 128 字符以内，但编码后相加超过 1024：只有按编码后长度判才拦得住。
    const name = '张'.repeat(113) // 113 * 9 = 1017
    const error = encodingErrorOf(() => formatIdentityHeader({ id: '10086', name }))
    expect(error.field).toBe('header')
    expect(error.limit).toBe(USER_HEADER_LIMIT)
    expect(error.actual).toBeGreaterThan(USER_HEADER_LIMIT)
  })

  it('id 或 name 为空时抛错，不生成 ``v1;id=;u=`` 这种头', () => {
    expect(encodingErrorOf(() => formatIdentityHeader({ id: '', name: '张三' })).field).toBe('id')
    expect(encodingErrorOf(() => formatIdentityHeader({ id: '10086', name: '' })).field).toBe('name')
  })

  it('解析非法段、缺字段、重复字段、空值都报 invalid_identity / missing_identity', () => {
    expect(formatErrorOf(() => parseIdentityHeader('v2;id=10086;u=zhangsan')).code).toBe('invalid_identity')
    expect(formatErrorOf(() => parseIdentityHeader('v1;id=10086')).code).toBe('missing_identity')
    expect(formatErrorOf(() => parseIdentityHeader('v1;id=10086;id=10087;u=zhangsan')).code).toBe('invalid_identity')
    expect(formatErrorOf(() => parseIdentityHeader('v1;id=;u=zhangsan')).code).toBe('missing_identity')
    expect(formatErrorOf(() => parseIdentityHeader('v1;id=%E4%B8;u=zhangsan')).code).toBe('invalid_identity')
  })
})

describe('权限头编解码', () => {
  it('空列表编码成空串（解析端会按 missing_permissions 拒绝，这是既有语义）', () => {
    expect(formatPermissionsHeader([])).toBe('')
    expect(formatErrorOf(() => parsePermissionsHeader(formatPermissionsHeader([]))).code).toBe('missing_permissions')
  })

  it('编码与解析同一套归一化：去空白、去空项、去重且保序', () => {
    const header = formatPermissionsHeader([' alarm:read ', 'pipe:read', 'alarm:read', ''])
    expect(header).toBe('alarm:read,pipe:read')
    expect(parsePermissionsHeader(header)).toEqual(['alarm:read', 'pipe:read'])
  })

  it('权限串不做 URL 编码：含非法字符时直接抛错，而不是编成 %3A 让解析端看不懂', () => {
    expect(formatPermissionsHeader(['alarm:read', 'pipe:read'])).toBe('alarm:read,pipe:read')
    expect(encodingErrorOf(() => formatPermissionsHeader(['alarm read'])).field).toBe('permissions')
    expect(encodingErrorOf(() => formatPermissionsHeader(['权限:读'])).field).toBe('permissions')
  })

  it('单条超 128 与整头超 2048 分别报错，且都是抛错不截断', () => {
    const tooLong = 'a'.repeat(129)
    expect(encodingErrorOf(() => formatPermissionsHeader([tooLong])).limit).toBe(128)

    const many = Array.from({ length: 20 }, (_, index) => `p${index}:${'x'.repeat(120)}`)
    const error = encodingErrorOf(() => formatPermissionsHeader(many))
    expect(error.limit).toBe(PERMISSIONS_HEADER_LIMIT)
    expect(error.actual).toBeGreaterThan(PERMISSIONS_HEADER_LIMIT)
  })

  it('条目数超过 200 时报错', () => {
    const many = Array.from({ length: 201 }, (_, index) => `p${index}:read`)
    const error = encodingErrorOf(() => formatPermissionsHeader(many))
    expect(error.field).toBe('permissions')
    expect(error.limit).toBe(200)
    expect(error.actual).toBe(201)
  })
})
