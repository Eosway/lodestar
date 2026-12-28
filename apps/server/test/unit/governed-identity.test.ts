import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'

import { GovernanceHostError, IdentityError, assertGovernedHost, createGovernedIdentityResolver } from '../../src/identity.js'

const resolver = createGovernedIdentityResolver()

function request(headers: Record<string, string | string[]>, authorization: string | null = 'Bearer governed-token'): IncomingMessage {
  return { headers: authorization === null ? headers : { ...headers, authorization } } as IncomingMessage
}

function codeOf(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof IdentityError) return error.code
    throw error
  }
  throw new Error('expected IdentityError')
}

describe('B1 governed identity resolver', () => {
  it('reads x-lodestar-user and Authorization while ignoring the permissions header', () => {
    const identity = resolver.resolve(
      request(
        {
          'x-lodestar-user': 'v1;id=u-1;u=%E7%8E%8B%E4%BA%94',
          'x-lodestar-permissions': 'not, a, valid, permissions',
        },
        'Basic abc'
      )
    )
    expect(identity).toEqual({
      actor: { id: 'u-1', name: '王五', permissions: [] },
      authorization: 'Basic abc',
    })
  })

  it('fails closed with exact codes for missing or malformed identity and credential headers', () => {
    expect(codeOf(() => resolver.resolve(request({}, 'Bearer x')))).toBe('missing_identity')
    expect(codeOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=1;u=a' }, null)))).toBe('missing_credential')
    expect(codeOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v2;id=1;u=a' })))).toBe('invalid_identity')
    expect(codeOf(() => resolver.resolve(request({ 'x-lodestar-user': ['v1;id=1;u=a', 'v1;id=2;u=b'] })))).toBe('invalid_identity')
    expect(codeOf(() => resolver.resolve(request({ 'x-lodestar-user': 'v1;id=1;u=a' }, 'x'.repeat(8193))))).toBe('invalid_identity')
  })

  it('requires a real authority and clock on the governed host and validates optional hooks', () => {
    expect(() => assertGovernedHost(undefined)).toThrowError(GovernanceHostError)
    try {
      assertGovernedHost(undefined)
    } catch (error) {
      expect((error as GovernanceHostError).code).toBe('governance_host_required')
    }
    try {
      assertGovernedHost({})
    } catch (error) {
      expect((error as GovernanceHostError).code).toBe('governance_host_invalid')
    }
    expect(() =>
      assertGovernedHost({
        authority: { authorize: async () => ({ outcome: 'denied', reason: 'x' }) },
        clock: { now: () => 1 },
        observeInvalidation: 'nope',
      })
    ).toThrowError(GovernanceHostError)
    expect(() =>
      assertGovernedHost({
        authority: { authorize: async () => ({ outcome: 'denied', reason: 'x' }) },
        clock: { now: () => 1 },
        observeInvalidation: () => () => {},
        authorizeRunExecution: async () => ({ outcome: 'unavailable', reason: 'x' }),
      })
    ).not.toThrow()
  })
})
