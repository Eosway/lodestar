import type { IncomingMessage } from 'node:http'

import { describe, expect, it } from 'vitest'

import { IdentityError, createDevIdentityResolver, createHeaderIdentityResolver } from '../src/index.js'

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
  it('解析用户、权限与下游 Bearer', () => {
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

  it('URL 解码用户名', () => {
    const identity = resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=%E5%BC%A0%E4%B8%89', 'x-lodestar-permissions': 'alarm:read' }))

    expect(identity.actor.name).toBe('张三')
  })

  it('缺少权限头时报 missing_permissions，而不是当成零权限', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan' }))).code).toBe('missing_permissions')
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan', 'x-lodestar-permissions': '   ' }))).code).toBe(
      'missing_permissions'
    )
  })

  it('权限头存在但权限不足时照常解析，交由 run 内的工具授权拒绝', () => {
    const identity = resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan', 'x-lodestar-permissions': 'alarm:read' }))

    expect(identity.actor.permissions).toEqual(['alarm:read'])
    expect(identity.actor.permissions).not.toContain('alarm:rule:write')
  })

  it('缺少用户头时报 missing_identity', () => {
    expect(errorOf(() => resolver.resolve(request({}))).code).toBe('missing_identity')
  })

  it('缺少 Bearer 时报 missing_credential', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan', 'x-lodestar-permissions': 'alarm:read' }, null))).code).toBe(
      'missing_credential'
    )
  })

  it('凭证与权限头同时缺失时先报 missing_credential', () => {
    // 顺序是「身份 → 凭证 → 权限」：先确认来路可验证，再看它被授予了什么。
    const error = errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan' }, null)))

    expect(error.code).toBe('missing_credential')
  })

  it('Authorization 原样保留，不改写 scheme', () => {
    const identity = resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan', 'x-lodestar-permissions': 'alarm:read' }, 'Basic abc'))
    expect(identity.authorization).toBe('Basic abc')
  })

  it('缺少 u 时报 missing_identity', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086' }))).code).toBe('missing_identity')
  })

  it('版本错误时报 invalid_identity', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v2;id=10086;u=zhangsan' }))).code).toBe('invalid_identity')
  })

  it('重复字段时报 invalid_identity', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;id=10087;u=zhangsan' }))).code).toBe('invalid_identity')
  })

  it('权限格式非法时报 invalid_identity', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=zhangsan', 'x-lodestar-permissions': 'alarm read' }))).code).toBe(
      'invalid_identity'
    )
  })

  it('重复的用户头被拒绝', () => {
    expect(errorOf(() => resolver.resolve(request({ 'x-lodestar-user': ['v1;id=1;u=a', 'v1;id=2;u=b'] }))).code).toBe('invalid_identity')
  })
})

describe('createDevIdentityResolver', () => {
  it('返回固定开发身份与可选下游凭证', () => {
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
})
