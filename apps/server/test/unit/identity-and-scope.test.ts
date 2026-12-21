import type { IncomingMessage } from 'node:http'

import type { DataScopeEndpoint, DataScopeReport, UncoveredBinding } from '@eosway/lodestar-runtime'
import { describe, expect, it } from 'vitest'

import { IdentityError, createDevIdentityResolver, createHeaderIdentityResolver } from '../../src/identity.js'
import { LOG_LEVEL, SCOPE_POLICY, WRITE_TOOLS, readEnum } from '../../src/env/index.js'
import { scopeLog } from '../../src/scope-policy.js'

const resolver = createHeaderIdentityResolver()

function request(headers: Record<string, string | string[]>, authorization: string | null = 'Bearer token-1'): IncomingMessage {
  return { headers: authorization === null ? headers : { ...headers, authorization } } as IncomingMessage
}

function identityErrorOf(run: () => unknown): IdentityError {
  try {
    run()
  } catch (error) {
    if (error instanceof IdentityError) return error
    throw error
  }
  throw new Error('expected IdentityError')
}

function endpoint(name: string, dataScope?: 'actor' | 'global', member?: string): DataScopeEndpoint {
  return { name, method: 'GET', path: `/api/${name}`, ...(member === undefined ? {} : { member }), ...(dataScope === undefined ? {} : { dataScope }) }
}

function report(endpoints: readonly DataScopeEndpoint[], unsourced: readonly UncoveredBinding[] = []): DataScopeReport {
  return {
    endpoints,
    undeclared: endpoints.filter((item) => item.dataScope === undefined),
    global: endpoints.filter((item) => item.dataScope === 'global'),
    unsourced,
  }
}

describe('identity resolvers', () => {
  it('parses header identity, deduplicates permissions, URL-decodes the name and preserves downstream Authorization verbatim', () => {
    const identity = resolver.resolve(
      request(
        {
          'x-lodestar-user': 'v1;id=10086;u=%E5%BC%A0%E4%B8%89',
          'x-lodestar-permissions': 'alarm:read, alarm:rule:write,alarm:read',
        },
        'Basic abc'
      )
    )
    expect(identity).toEqual({
      actor: { id: '10086', name: '张三', permissions: ['alarm:read', 'alarm:rule:write'] },
      authorization: 'Basic abc',
    })
  })

  it('fails closed for missing credentials, missing permissions and missing identity with a precise code', () => {
    expect(identityErrorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=1;u=a' }, null))).code).toBe('missing_credential')
    expect(identityErrorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=1;u=a' }))).code).toBe('missing_permissions')
    expect(identityErrorOf(() => resolver.resolve(request({ 'x-lodestar-permissions': 'alarm:read' }))).code).toBe('missing_identity')
  })

  it('rejects malformed or duplicate identity envelopes', () => {
    expect(identityErrorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v2;id=1;u=a', 'x-lodestar-permissions': 'alarm:read' }))).code).toBe(
      'invalid_identity'
    )
    expect(identityErrorOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=1;id=2;u=a', 'x-lodestar-permissions': 'alarm:read' }))).code).toBe(
      'invalid_identity'
    )
    expect(
      identityErrorOf(() => resolver.resolve(request({ 'x-lodestar-user': ['v1;id=1;u=a', 'v1;id=2;u=b'], 'x-lodestar-permissions': 'alarm:read' }))).code
    ).toBe('invalid_identity')
  })

  it('creates a fixed dev identity and rejects unusable dev configuration', () => {
    const identity = createDevIdentityResolver({
      id: ' dev-user ',
      name: '开发用户',
      permissions: ['alarm:read'],
      authorization: 'Bearer dev-token',
    }).resolve(request({}))
    expect(identity).toEqual({
      actor: { id: 'dev-user', name: '开发用户', permissions: ['alarm:read'] },
      authorization: 'Bearer dev-token',
    })
    expect(() => createDevIdentityResolver({ id: '  ', permissions: [] })).toThrow(IdentityError)
    expect(() => createDevIdentityResolver({ id: 'dev-user', permissions: 'alarm:read' } as unknown as { id: string; permissions: readonly string[] })).toThrow(
      IdentityError
    )
  })
})

describe('scope policy and logging', () => {
  it('reads scope/write/log enum values with case and whitespace normalization and rejects illegal values', () => {
    expect(readEnum({ LODESTAR_SCOPE_POLICY: undefined }, SCOPE_POLICY)).toBe('require')
    expect(readEnum({ LODESTAR_SCOPE_POLICY: ' OFF ' }, SCOPE_POLICY)).toBe('off')
    expect(readEnum({ LODESTAR_SCOPE_POLICY: 'enforce' }, SCOPE_POLICY)).toBeUndefined()
    expect(readEnum({ LODESTAR_WRITE_TOOLS: ' ON ' }, WRITE_TOOLS)).toBe('on')
    expect(readEnum({ LOG_LEVEL: ' DEBUG ' }, LOG_LEVEL)).toBe('debug')
    expect(readEnum({ LOG_LEVEL: 'verbose' }, LOG_LEVEL)).toBeUndefined()
  })

  it('warns separately about undeclared endpoints and unsourced bindings and counts both', () => {
    const entry = scopeLog(
      report(
        [endpoint('pipeHistory'), endpoint('deviceTypes', 'global')],
        [{ tools: ['alarm.query', 'alarm.list'], method: 'POST', path: '/api/alert/data/list' }]
      )
    )
    expect(entry.level).toBe('warn')
    expect(entry.fields).toEqual({
      dimension: 'dataScope',
      undeclared: 1,
      unsourcedCount: 1,
      unsourced: ['alarm.query、alarm.list → POST /api/alert/data/list'],
      global: ['deviceTypes'],
    })
  })

  it('reports info when all endpoints are declared and keeps index members distinct in global names', () => {
    const declared = scopeLog(report([endpoint('accountAlarms', 'actor'), endpoint('dictTypes', 'global')]))
    expect(declared.level).toBe('info')
    expect(declared.fields).toMatchObject({ undeclared: 0, unsourcedCount: 0, global: ['dictTypes'] })
    const indexed = scopeLog(report([endpoint('dictTypes', 'global', 'alarm'), endpoint('dictTypes', 'global', 'pump')]))
    expect(indexed.fields.global).toEqual(['alarm:dictTypes', 'pump:dictTypes'])
    expect(scopeLog(report([])).fields).toMatchObject({ undeclared: 0, unsourcedCount: 0, global: [] })
  })
})
