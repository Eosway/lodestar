import { describe, expect, it } from 'vitest'

import {
  IdentityEncodingError,
  IdentityFormatError,
  formatIdentityHeader,
  formatPermissionsHeader,
  parseIdentityHeader,
  parsePermissionsHeader,
} from '../../src/index.js'

function codeOf(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error) {
    return error instanceof IdentityFormatError ? error.code : undefined
  }
  return undefined
}

describe('identity and permissions headers', () => {
  it('round-trips escaped identities and rejects malformed or oversized headers', () => {
    const user = { id: 'u;10086', name: '张三 / 值班员' }
    const header = formatIdentityHeader(user)
    expect(header.startsWith('v1;id=')).toBe(true)
    expect(header).not.toContain('u;10086')
    expect(parseIdentityHeader(header)).toEqual(user)
    expect(() => formatIdentityHeader({ id: '10086', name: '字'.repeat(129) })).toThrow(IdentityEncodingError)
    expect(codeOf(() => parseIdentityHeader('v1;id=10086'))).toBe('missing_identity')
    expect(codeOf(() => parseIdentityHeader('v2;id=10086;u=zhangsan'))).toBe('invalid_identity')
  })

  it('normalizes permissions and rejects empty, illegal or overlong permission lists', () => {
    expect(formatPermissionsHeader([])).toBe('')
    expect(codeOf(() => parsePermissionsHeader(''))).toBe('missing_permissions')
    const header = formatPermissionsHeader([' alarm:read ', 'pipe:read', 'alarm:read', ''])
    expect(header).toBe('alarm:read,pipe:read')
    expect(parsePermissionsHeader(header)).toEqual(['alarm:read', 'pipe:read'])
    expect(() => formatPermissionsHeader(['权限:读'])).toThrow(IdentityEncodingError)
    expect(() => formatPermissionsHeader(['a'.repeat(129)])).toThrow(IdentityEncodingError)
  })
})
