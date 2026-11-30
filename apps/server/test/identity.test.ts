import type { IncomingMessage } from 'node:http'

import { describe, expect, it } from 'vitest'

import { IdentityError, createDevIdentityResolver, createHeaderIdentityResolver } from '../src/index.js'

function request(headers: Record<string, string | string[]>): IncomingMessage {
  return { headers } as IncomingMessage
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
  it('解析用户与权限', () => {
    const actor = resolver.resolve(
      request({
        'x-lodestar-user': 'v1;id=10086;u=zhangsan',
        'x-lodestar-permissions': 'alarm:read, alarm:rule:write,alarm:read',
      })
    )

    expect(actor).toEqual({
      id: '10086',
      name: 'zhangsan',
      permissions: ['alarm:read', 'alarm:rule:write'],
    })
  })

  it('URL 解码用户名', () => {
    const actor = resolver.resolve(request({ 'x-lodestar-user': 'v1;id=10086;u=%E5%BC%A0%E4%B8%89' }))

    expect(actor.name).toBe('张三')
  })

  it('缺少用户头时报 missing_identity', () => {
    expect(errorOf(() => resolver.resolve(request({}))).code).toBe('missing_identity')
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
  it('返回固定开发身份', () => {
    const actor = createDevIdentityResolver({ id: 'dev-user', name: '开发用户', permissions: ['alarm:read'] }).resolve(request({}))

    expect(actor).toEqual({ id: 'dev-user', name: '开发用户', permissions: ['alarm:read'] })
  })
})
