import { describe, expect, it } from 'vitest'

import type { ToolAuthzRef } from '../src/authorize.js'
import { authorize, compose, evaluateAssertion, resolvePath } from '../src/index.js'

const actor = { id: 'u1', permissions: ['alarm:read', 'alarm:close'] }

const closeTool: ToolAuthzRef = {
  name: 'alarm.close',
  permissions: ['alarm:read', 'alarm:close'],
  riskLevel: 'R2',
}

describe('authorize', () => {
  it('权限齐全时放行', () => {
    expect(authorize({ actor, tool: closeTool }).ok).toBe(true)
  })

  it('缺少功能权限时拒绝', () => {
    const decision = authorize({ actor, tool: { ...closeTool, permissions: ['alarm:admin'] } })
    expect(decision.ok).toBe(false)
    if (!decision.ok) expect(decision.reason).toBe('MISSING_PERMISSION')
  })

  it('资源范围不通过时拒绝', () => {
    const decision = authorize({ actor, tool: closeTool, scope: { ok: false, reason: 'OUT_OF_REGION' } })
    expect(decision.ok).toBe(false)
    if (!decision.ok) expect(decision.reason).toBe('OUT_OF_REGION')
  })

  it('R4 未强授权时拒绝', () => {
    const decision = authorize({ actor, tool: { ...closeTool, riskLevel: 'R4' } })
    expect(decision.ok).toBe(false)
    if (!decision.ok) expect(decision.reason).toBe('R4_REQUIRES_STRONG_AUTH')
  })

  it('R4 已强授权时放行', () => {
    expect(authorize({ actor: { ...actor, allowR4: true }, tool: { ...closeTool, riskLevel: 'R4' } }).ok).toBe(true)
  })
})

describe('compose', () => {
  const plan = { status: 'Running', granularity: 'C3' } as const
  const queryTool = { name: 'alarm.query', kind: 'business.query', granularity: 'C1' } as const
  const closeC2 = { name: 'alarm.close', kind: 'business.command', granularity: 'C2' } as const

  it('Running 下允许只读查询', () => {
    expect(compose(plan, queryTool).ok).toBe(true)
  })

  it('Running 下允许 C2 写', () => {
    expect(compose(plan, closeC2).ok).toBe(true)
  })

  it('Queued 冻结，任何工具都拒绝', () => {
    const decision = compose({ status: 'Queued', granularity: 'C3' }, queryTool)
    expect(decision.ok).toBe(false)
    if (!decision.ok) expect(decision.reason).toBe('STATE_NOT_ALLOWED')
  })

  it('Verifying 不允许写', () => {
    const decision = compose({ status: 'Verifying', granularity: 'C3' }, closeC2)
    expect(decision.ok).toBe(false)
    if (!decision.ok) expect(decision.reason).toBe('STATE_NOT_ALLOWED')
  })

  it('C1 写被无条件拒绝', () => {
    const decision = compose({ status: 'Running', granularity: 'C3' }, { name: 'alarm.update', kind: 'business.command', granularity: 'C1' })
    expect(decision.ok).toBe(false)
    if (!decision.ok) expect(decision.reason).toBe('C1_WRITE_FORBIDDEN')
  })

  it('Compensating 只允许补偿清单内写工具', () => {
    const withoutList = compose({ status: 'Compensating', granularity: 'C3' }, closeC2)
    expect(withoutList.ok).toBe(false)
    if (!withoutList.ok) expect(withoutList.reason).toBe('COMPENSATION_TOOL_REQUIRED')

    expect(compose({ status: 'Compensating', granularity: 'C3', compensationTools: ['alarm.close'] }, closeC2).ok).toBe(true)
  })

  it('未知枚举结构化拒绝', () => {
    const unknownStatus = compose({ status: 'Bogus' as never, granularity: 'C3' }, queryTool)
    expect(unknownStatus.ok).toBe(false)
    if (!unknownStatus.ok) expect(unknownStatus.reason).toBe('INVALID_COMPOSITION_INPUT')

    const unknownKind = compose(plan, { name: 'x.y', kind: 'command' as never, granularity: 'C2' })
    expect(unknownKind.ok).toBe(false)
  })
})

describe('resolvePath', () => {
  it('取单值', () => {
    expect(resolvePath({ code: 0 }, '$.code')).toEqual([0])
  })

  it('展开数组', () => {
    const data = { items: [{ status: 'closed' }, { status: 'open' }] }
    expect(resolvePath(data, '$.items[*].status')).toEqual(['closed', 'open'])
  })

  it('路径断开时保留 undefined 哨兵', () => {
    expect(resolvePath({ a: 1 }, '$.a.b.c')).toEqual([undefined])
  })

  it('拒绝非受支持路径和原型链属性', () => {
    expect(() => resolvePath({}, '$foo')).toThrow('invalid assertion path')
    expect(() => resolvePath({}, '$.a..b')).toThrow('invalid assertion path')
    expect(resolvePath({}, '$.constructor')).toEqual([undefined])
  })
})

describe('evaluateAssertion', () => {
  const closedAll = { items: [{ status: 'closed' }, { status: 'closed' }], total: 12 }

  it('equals 命中', () => {
    expect(evaluateAssertion({ code: 0 }, { path: '$.code', equals: 0 })).toBe(true)
  })

  it('equals 未命中', () => {
    expect(evaluateAssertion({ code: 1 }, { path: '$.code', equals: 0 })).toBe(false)
  })

  it('allEquals 全部命中', () => {
    expect(evaluateAssertion(closedAll, { path: '$.items[*].status', allEquals: 'closed' })).toBe(true)
  })

  it('allEquals 有一个不满足即失败', () => {
    const data = { items: [{ status: 'closed' }, { status: 'open' }] }
    expect(evaluateAssertion(data, { path: '$.items[*].status', allEquals: 'closed' })).toBe(false)
  })

  it('in 命中枚举', () => {
    expect(evaluateAssertion({ code: 2 }, { path: '$.code', in: [0, 1, 2] })).toBe(true)
  })

  it('notEmpty / empty', () => {
    expect(evaluateAssertion(closedAll, { path: '$.items', notEmpty: true })).toBe(true)
    expect(evaluateAssertion({ items: [] }, { path: '$.items', empty: true })).toBe(true)
    expect(evaluateAssertion({ items: [] }, { path: '$.items', notEmpty: true })).toBe(false)
  })

  it('gte / lte 比较数值', () => {
    expect(evaluateAssertion(closedAll, { path: '$.total', gte: 10 })).toBe(true)
    expect(evaluateAssertion(closedAll, { path: '$.total', lte: 10 })).toBe(false)
    expect(evaluateAssertion({ total: 'x' }, { path: '$.total', gte: 10 })).toBe(false)
  })

  it('多个条件是 AND，不是第一个条件短路', () => {
    expect(evaluateAssertion({ total: 12 }, { path: '$.total', gte: 10, lte: 10 })).toBe(false)
    expect(evaluateAssertion({ total: 10 }, { path: '$.total', gte: 10, lte: 10 })).toBe(true)
    expect(evaluateAssertion({ code: 9 }, { path: '$.code', equals: 9, in: [0, 1] })).toBe(false)
  })

  it('无效或缺失运算符 fail-closed', () => {
    expect(evaluateAssertion({ items: [] }, { path: '$.items', empty: false })).toBe(false)
    expect(evaluateAssertion({ items: [1] }, { path: '$.items', empty: false })).toBe(true)
    expect(evaluateAssertion({ total: 1 }, { path: '$.total', gte: '10' as never })).toBe(false)
    expect(evaluateAssertion({ code: 1 }, { path: '$.code' })).toBe(true)
    expect(evaluateAssertion({}, { path: '$.code' })).toBe(false)
  })
})
