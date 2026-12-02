import { describe, expect, it } from 'vitest'

import { DEFAULT_RESULT_LIMITS, clampToolResult } from '../src/index.js'

describe('clampToolResult', () => {
  it('顶层数组超限时保留总数并标注', () => {
    const rows = Array.from({ length: 500 }, (_, index) => ({ id: index }))
    const { value, truncated } = clampToolResult(rows)

    expect(truncated).toBe(true)
    expect(value).toEqual(expect.objectContaining({ total: 500, shown: DEFAULT_RESULT_LIMITS.maxItems, truncated: true }))
    expect((value as { items: unknown[] }).items).toHaveLength(DEFAULT_RESULT_LIMITS.maxItems)
  })

  it('对象里的数组超限时按字段标注', () => {
    const payload = { total: 500, items: Array.from({ length: 500 }, (_, index) => index) }
    const { value, truncated } = clampToolResult(payload)

    expect(truncated).toBe(true)
    expect(value).toEqual(
      expect.objectContaining({
        total: 500,
        truncated: true,
        fields: [{ field: 'items', total: 500, shown: DEFAULT_RESULT_LIMITS.maxItems }],
      })
    )
    expect((value as { items: unknown[] }).items).toHaveLength(DEFAULT_RESULT_LIMITS.maxItems)
  })

  it('未超限时原样返回', () => {
    const payload = { items: [1, 2, 3], total: 3 }
    const { value, truncated } = clampToolResult(payload)

    expect(truncated).toBe(false)
    expect(value).toBe(payload)
  })

  it('序列化超过字节上限时退化为预览', () => {
    const payload = { text: 'x'.repeat(DEFAULT_RESULT_LIMITS.maxBytes + 100) }
    const { value, truncated } = clampToolResult(payload)

    expect(truncated).toBe(true)
    expect(value).toEqual(expect.objectContaining({ reason: 'size', limitBytes: DEFAULT_RESULT_LIMITS.maxBytes }))
  })

  it('上限可覆盖', () => {
    const { value } = clampToolResult([1, 2, 3], { maxItems: 1, maxBytes: 1024 })

    expect(value).toEqual({ items: [1], total: 3, shown: 1, truncated: true })
  })
})
