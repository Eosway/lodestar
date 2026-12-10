import { describe, expect, it } from 'vitest'

import { projectToolResult } from '../src/index.js'

describe('projectToolResult', () => {
  it('derives count and entities from the structure, never from text', () => {
    const projection = projectToolResult({ data: { total: 8, rows: [{ id: 'p-3', name: '三期3号泵' }] } }, 'business.query')

    expect(projection).toStrictEqual({ action: 'query', count: 8, entities: [{ id: 'p-3', name: '三期3号泵' }] })
  })

  it('ignores id-shaped text inside a string value', () => {
    // 只按结构：正文字符串里写着 `"id":"fake-1"` 也不该冒出一个实体——解析文本等于重新依赖格式。
    const projection = projectToolResult({ note: '{"id":"fake-1"}', rows: [{ id: 'p-9' }] }, 'business.query')

    expect(projection.entities).toStrictEqual([{ id: 'p-9' }])
  })

  it('keeps at most five entities, truncates the id at 64 chars and omits a missing name', () => {
    const rows = Array.from({ length: 60 }, (_, index) => ({ id: `p-${index}`, name: `泵-${index}` }))
    const capped = projectToolResult(rows, 'business.query')

    expect(capped.entities).toHaveLength(5)
    expect(capped.entities[0]).toStrictEqual({ id: 'p-0', name: '泵-0' })

    const long = projectToolResult([{ id: 'x'.repeat(100) }], 'business.query')
    expect(long.entities[0]?.id).toBe('x'.repeat(64))
    // 没有 name 就不带这个键：空串会被渲染成一个空位，缺键才是「没有名字」。
    expect(Object.hasOwn(long.entities[0] as object, 'name')).toBe(false)
  })

  it('takes the count from an array, then total/count, then a nested data array', () => {
    expect(projectToolResult([{ id: 'a' }, { id: 'b' }], 'business.query').count).toBe(2)
    expect(projectToolResult({ count: 7 }, 'business.query').count).toBe(7)
    expect(projectToolResult({ data: [{ id: 'a' }] }, 'business.query').count).toBe(1)
    // 三样都没有就不带 count——不猜、不填 0。
    expect(Object.hasOwn(projectToolResult({ rows: [{ id: 'a' }] }, 'business.query'), 'count')).toBe(false)
  })

  it('reads the action from the manifest kind and does not invent entities for a failure', () => {
    expect(projectToolResult({ id: 'p-1' }, 'business.command').action).toBe('write')
    expect(projectToolResult(undefined, 'business.command')).toStrictEqual({ action: 'write', entities: [] })
    expect(Object.hasOwn(projectToolResult(undefined, 'business.query'), 'count')).toBe(false)
  })

  it('stops walking deeper than three levels', () => {
    const deep = { a: { b: { c: { d: { id: 'too-deep' } } } } }

    expect(projectToolResult(deep, 'business.query').entities).toStrictEqual([])
  })
})
