import { describe, expect, it } from 'vitest'

import { DEFAULT_RESULT_LIMITS, clampToolResult } from '../src/index.js'

describe('clampToolResult', () => {
  it('a top-level array over the limit keeps its total and is annotated', () => {
    const rows = Array.from({ length: 500 }, (_, index) => ({ id: index }))
    const { value, truncated } = clampToolResult(rows)

    expect(truncated).toBe(true)
    expect(value).toEqual(expect.objectContaining({ total: 500, shown: DEFAULT_RESULT_LIMITS.maxItems, truncated: true }))
    expect((value as { items: unknown[] }).items).toHaveLength(DEFAULT_RESULT_LIMITS.maxItems)
  })

  it('arrays inside an object over the limit are annotated per field', () => {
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

  it('returned unchanged when under the limit', () => {
    const payload = { items: [1, 2, 3], total: 3 }
    const { value, truncated } = clampToolResult(payload)

    expect(truncated).toBe(false)
    expect(value).toBe(payload)
  })

  it('a serialized payload over the byte limit degrades to a preview', () => {
    const payload = { text: 'x'.repeat(DEFAULT_RESULT_LIMITS.maxBytes + 100) }
    const { value, truncated } = clampToolResult(payload)

    expect(truncated).toBe(true)
    expect(value).toEqual(expect.objectContaining({ reason: 'size', limitBytes: DEFAULT_RESULT_LIMITS.maxBytes }))
  })

  it('the limit can be overridden', () => {
    const { value } = clampToolResult([1, 2, 3], { maxItems: 1, maxBytes: 1024 })

    expect(value).toEqual({ items: [1], total: 3, shown: 1, truncated: true })
  })
})
