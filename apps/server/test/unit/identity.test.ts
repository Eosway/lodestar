import type { IncomingMessage } from 'node:http'

import { describe, expect, it } from 'vitest'

import { IdentityError, createDevIdentityResolver, createHeaderIdentityResolver } from '../../src/identity.js'

function request(headers: Record<string, string | string[]>, authorization: string | null = 'Bearer token-1'): IncomingMessage {
  return { headers: authorization === null ? headers : { ...headers, authorization } } as IncomingMessage
}

const resolver = createHeaderIdentityResolver()

function errorOf(run: () => unknown): IdentityError {
  try {
    run()
  } catch (error) {
    if (error instanceof IdentityError) return error
    throw error
  }
  throw new Error('预期抛出 IdentityError')
}

describe('createHeaderIdentityResolver', () => {
  it('parses the user, the permissions, and the downstream Bearer', () => {
    const identity = resolver.resolve(
      request(
        {
          'x-lodestar-user': 'v1;id=10086;u=zhangsan',
          'x-lodestar-permissions': 'alarm:read, alarm:rule:write,alarm:read',
        },
        'Bearer abc.def.ghi'
      )
    )

    expect(identity).toEqual({
      actor: {
        id: '10086',
        name: 'zhangsan',
        permissions: ['alarm:read', 'alarm:rule:write'],
      },
      authorization: 'Bearer abc.def.ghi',
    })
  })

  it('URL-decodes the user name', () => {
    const identity = resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=%E5%BC%A0%E4%B8%89', 'x-lodestar-permissions': 'alarm:read' }))

    expect(identity.actor.name).toBe('张三')
  })

  it('a missing permissions header reports missing_permissions instead of zero permissions', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan' }))).code).toBe('missing_permissions')
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan', 'x-lodestar-permissions': '   ' }))).code).toBe(
      'missing_permissions'
    )
  })

  it('a present but insufficient permissions header still parses, leaving the run-time tool authorization to deny', () => {
    const identity = resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan', 'x-lodestar-permissions': 'alarm:read' }))

    expect(identity.actor.permissions).toEqual(['alarm:read'])
    expect(identity.actor.permissions).not.toContain('alarm:rule:write')
  })

  it('a missing user header reports missing_identity', () => {
    expect(errorOf(() => resolver.resolve(request({}))).code).toBe('missing_identity')
  })

  it('a missing Bearer reports missing_credential', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan', 'x-lodestar-permissions': 'alarm:read' }, null))).code).toBe(
      'missing_credential'
    )
  })

  it('when both the credential and the permissions header are missing, missing_credential comes first', () => {
    // 顺序是「身份 → 凭证 → 权限」：先确认来路可验证，再看它被授予了什么。
    const error = errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan' }, null)))

    expect(error.code).toBe('missing_credential')
  })

  it('Authorization is preserved verbatim without rewriting the scheme', () => {
    const identity = resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan', 'x-lodestar-permissions': 'alarm:read' }, 'Basic abc'))
    expect(identity.authorization).toBe('Basic abc')
  })

  it('a missing u field reports missing_identity', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086' }))).code).toBe('missing_identity')
  })

  it('a wrong version reports invalid_identity', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v2;id=10086;u=zhangsan' }))).code).toBe('invalid_identity')
  })

  it('a duplicated field reports invalid_identity', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;id=10087;u=zhangsan' }))).code).toBe('invalid_identity')
  })

  it('a malformed permission reports invalid_identity', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan', 'x-lodestar-permissions': 'alarm read' }))).code).toBe(
      'invalid_identity'
    )
  })

  it('a duplicated user header is rejected', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': ['v1;id=1;u=a', 'v1;id=2;u=b'] }))).code).toBe('invalid_identity')
  })
})

describe('createDevIdentityResolver', () => {
  it('returns the fixed dev identity and an optional downstream credential', () => {
    const identity = createDevIdentityResolver({
      id: 'dev-user',
      name: '开发用户',
      permissions: ['alarm:read'],
      authorization: 'Bearer dev-token',
    }).resolve(request({}))

    expect(identity).toEqual({
      actor: { id: 'dev-user', name: '开发用户', permissions: ['alarm:read'] },
      authorization: 'Bearer dev-token',
    })
  })

  it('refuses an empty actor id instead of failing every request later', () => {
    // 从 500 里找原因太远：配置写错就在构造时报出来。
    expect(() => createDevIdentityResolver({ id: '  ', permissions: [] })).toThrow(IdentityError)
    expect(() => createDevIdentityResolver({ id: '  ', permissions: [] })).toThrow(/ACTOR_ID/)
  })

  it('refuses permissions that are not an array', () => {
    const broken = { id: 'dev-user', permissions: 'alarm:read' } as unknown as {
      id: string
      permissions: readonly string[]
    }

    expect(() => createDevIdentityResolver(broken)).toThrow(/ACTOR_PERMISSIONS/)
  })

  it('trims the id so a padded value cannot shadow the real one', () => {
    const identity = createDevIdentityResolver({ id: ' dev-user ', permissions: [] }).resolve(request({}))

    expect(identity.actor.id).toBe('dev-user')
    expect(identity.actor.name).toBe('dev-user')
  })
})
