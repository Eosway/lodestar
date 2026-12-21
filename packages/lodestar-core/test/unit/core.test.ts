import { describe, expect, it } from 'vitest'

import type { ToolAuthzRef } from '../../src/authorize.js'
import { authorize, evaluateAssertion, resolvePath, safeAssertion } from '../../src/index.js'

const actor = { id: 'u1', permissions: ['alarm:read', 'alarm:close'] }

const closeTool: ToolAuthzRef = {
  name: 'alarm.close',
  permissions: ['alarm:read', 'alarm:close'],
  riskLevel: 'R2',
}

describe('authorize', () => {
  it('allows when the actor holds every permission', () => {
    expect(authorize({ actor, tool: closeTool }).ok).toBe(true)
  })

  it('denies when a required permission is missing', () => {
    const decision = authorize({ actor, tool: { ...closeTool, permissions: ['alarm:admin'] } })
    expect(decision.ok).toBe(false)
    if (!decision.ok) {
      expect(decision.code).toBe('PERMISSION_DENIED')
      expect(decision.reason).toBe('MISSING_PERMISSION')
      expect(decision.details).toEqual({ missing: ['alarm:admin'] })
    }
  })

  it('lists only missing permissions, in the tool declaration order', () => {
    const decision = authorize({
      actor: { id: 'u1', permissions: ['alarm:read', 'alarm:other'] },
      tool: { ...closeTool, permissions: ['alarm:audit', 'alarm:read', 'alarm:admin'] },
    })
    expect(decision.ok).toBe(false)
    if (!decision.ok) {
      expect(decision.code).toBe('PERMISSION_DENIED')
      expect(decision.reason).toBe('MISSING_PERMISSION')
      expect(decision.details).toEqual({ missing: ['alarm:audit', 'alarm:admin'] })
      expect(decision.details?.missing).not.toContain('alarm:read')
    }
  })

  it('denies R4 without strong authorization', () => {
    const decision = authorize({ actor, tool: { ...closeTool, riskLevel: 'R4' } })
    expect(decision.ok).toBe(false)
    if (!decision.ok) expect(decision.reason).toBe('R4_REQUIRES_STRONG_AUTH')
  })

  it('allows R4 with strong authorization', () => {
    expect(authorize({ actor: { ...actor, allowR4: true }, tool: { ...closeTool, riskLevel: 'R4' } }).ok).toBe(true)
  })
})

describe('resolvePath', () => {
  it('reads a single value', () => {
    expect(resolvePath({ code: 0 }, '$.code')).toEqual([0])
  })

  it('expands arrays', () => {
    const data = { items: [{ status: 'closed' }, { status: 'open' }] }
    expect(resolvePath(data, '$.items[*].status')).toEqual(['closed', 'open'])
  })

  it('keeps an undefined sentinel when the path breaks', () => {
    expect(resolvePath({ a: 1 }, '$.a.b.c')).toEqual([undefined])
  })

  it('rejects unsupported paths and prototype properties', () => {
    expect(() => resolvePath({}, '$foo')).toThrow('invalid assertion path')
    expect(() => resolvePath({}, '$.a..b')).toThrow('invalid assertion path')
    expect(resolvePath({}, '$.constructor')).toEqual([undefined])
  })
})

describe('evaluateAssertion', () => {
  const closedAll = { items: [{ status: 'closed' }, { status: 'closed' }], total: 12 }

  it('equals matches', () => {
    expect(evaluateAssertion({ code: 0 }, { path: '$.code', equals: 0 })).toBe(true)
  })

  it('equals misses', () => {
    expect(evaluateAssertion({ code: 1 }, { path: '$.code', equals: 0 })).toBe(false)
  })

  it('allEquals matches every element', () => {
    expect(evaluateAssertion(closedAll, { path: '$.items[*].status', allEquals: 'closed' })).toBe(true)
  })

  it('allEquals fails when one element misses', () => {
    const data = { items: [{ status: 'closed' }, { status: 'open' }] }
    expect(evaluateAssertion(data, { path: '$.items[*].status', allEquals: 'closed' })).toBe(false)
  })

  it('in matches an enum member', () => {
    expect(evaluateAssertion({ code: 2 }, { path: '$.code', in: [0, 1, 2] })).toBe(true)
  })

  it('notEmpty / empty', () => {
    expect(evaluateAssertion(closedAll, { path: '$.items', notEmpty: true })).toBe(true)
    expect(evaluateAssertion({ items: [] }, { path: '$.items', empty: true })).toBe(true)
    expect(evaluateAssertion({ items: [] }, { path: '$.items', notEmpty: true })).toBe(false)
  })

  it('gte / lte compare numbers', () => {
    expect(evaluateAssertion(closedAll, { path: '$.total', gte: 10 })).toBe(true)
    expect(evaluateAssertion(closedAll, { path: '$.total', lte: 10 })).toBe(false)
    expect(evaluateAssertion({ total: 'x' }, { path: '$.total', gte: 10 })).toBe(false)
  })

  it('multiple conditions are ANDed, with no short-circuit on the first', () => {
    expect(evaluateAssertion({ total: 12 }, { path: '$.total', gte: 10, lte: 10 })).toBe(false)
    expect(evaluateAssertion({ total: 10 }, { path: '$.total', gte: 10, lte: 10 })).toBe(true)
    expect(evaluateAssertion({ code: 9 }, { path: '$.code', equals: 9, in: [0, 1] })).toBe(false)
  })

  it('an invalid or missing operator fails closed', () => {
    expect(evaluateAssertion({ items: [] }, { path: '$.items', empty: false })).toBe(false)
    expect(evaluateAssertion({ items: [1] }, { path: '$.items', empty: false })).toBe(true)
    expect(evaluateAssertion({ total: 1 }, { path: '$.total', gte: '10' as never })).toBe(false)
    expect(evaluateAssertion({ code: 1 }, { path: '$.code' })).toBe(true)
    expect(evaluateAssertion({}, { path: '$.code' })).toBe(false)
  })
})

describe('safeAssertion', () => {
  it('returns false instead of throwing when the assertion itself is malformed', () => {
    const data = { code: 0 }

    expect(() => evaluateAssertion(data, { path: 'not-a-path' })).toThrow()
    expect(safeAssertion(data, { path: 'not-a-path' })).toBe(false)
  })

  it('still answers true when the assertion holds', () => {
    expect(safeAssertion({ code: 0 }, { path: '$.code', equals: 0 })).toBe(true)
  })
})
