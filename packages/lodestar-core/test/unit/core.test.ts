import { describe, expect, it } from 'vitest'

import type { ToolAuthzRef } from '../../src/authorize.js'
import { authorize, evaluateAssertion, resolvePath, safeAssertion } from '../../src/index.js'

const actor = { id: 'u1', permissions: ['alarm:read', 'alarm:close'] }
const tool: ToolAuthzRef = { name: 'alarm.close', permissions: ['alarm:read', 'alarm:close'], riskLevel: 'R2' }

describe('authorization', () => {
  it('allows when the actor holds every permission', () => {
    expect(authorize({ actor, tool }).ok).toBe(true)
  })

  it('denies missing permissions and lists only the missing ones in declaration order', () => {
    const decision = authorize({
      actor: { id: 'u1', permissions: ['alarm:read', 'alarm:other'] },
      tool: { ...tool, permissions: ['alarm:audit', 'alarm:read', 'alarm:admin'] },
    })
    expect(decision).toMatchObject({
      ok: false,
      code: 'PERMISSION_DENIED',
      reason: 'MISSING_PERMISSION',
      details: { missing: ['alarm:audit', 'alarm:admin'] },
    })
  })

  it('requires strong authorization only for R4', () => {
    expect(authorize({ actor, tool: { ...tool, riskLevel: 'R4' } })).toMatchObject({
      ok: false,
      code: 'PRECONDITION_FAILED',
      reason: 'R4_REQUIRES_STRONG_AUTH',
    })
    expect(authorize({ actor: { ...actor, allowR4: true }, tool: { ...tool, riskLevel: 'R4' } }).ok).toBe(true)
  })
})

describe('pure rules', () => {
  it('resolves paths and rejects invalid or prototype paths', () => {
    expect(resolvePath({ items: [{ s: 'a' }, { s: 'b' }] }, '$.items[*].s')).toEqual(['a', 'b'])
    expect(resolvePath({ a: 1 }, '$.a.b.c')).toEqual([undefined])
    expect(() => resolvePath({}, '$foo')).toThrow()
    expect(resolvePath({}, '$.constructor')).toEqual([undefined])
  })

  it('evaluates assertions deterministically and fails closed on malformed input', () => {
    expect(evaluateAssertion({ items: [{ s: 'closed' }, { s: 'closed' }] }, { path: '$.items[*].s', allEquals: 'closed' })).toBe(true)
    expect(evaluateAssertion({ total: 12 }, { path: '$.total', gte: 10, lte: 10 })).toBe(false)
    expect(evaluateAssertion({ code: 1 }, { path: '$.code' })).toBe(true)
    expect(evaluateAssertion({}, { path: '$.code' })).toBe(false)
    expect(() => evaluateAssertion({}, { path: 'not-a-path' })).toThrow()
    expect(safeAssertion({}, { path: 'not-a-path' })).toBe(false)
    expect(safeAssertion({ code: 0 }, { path: '$.code', equals: 0 })).toBe(true)
  })
})
