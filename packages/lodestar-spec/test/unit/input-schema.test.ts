import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

describe('projectInputSchema', () => {
  it('projects panel-safe fields and labels without mutating the input', () => {
    const title = 'a🔧🔧🔧🔧🔧🔧🔧🔧🔧🔧🔧'
    const input = {
      $schema: 'https://eosway.dev/lodestar/schemas/tool.schema.json',
      examples: [{ a: 1 }],
      type: 'object',
      additionalProperties: false,
      required: ['a'],
      properties: {
        a: { type: 'string', title, description: '甲', default: { keep: true }, enum: ['x'] },
        b: { type: 'integer', default: 1 },
        status: { type: 'string', enum: ['a', 'b'], enumLabels: { a: '甲', b: '坏\u200b' } },
      },
    }
    const snapshot = structuredClone(input)
    const first = spec.projectInputSchema(input)
    const second = spec.projectInputSchema(input)

    expect(Object.keys(first.view).sort()).toStrictEqual(['additionalProperties', 'properties', 'required', 'type'])
    expect(Object.keys(first.view.properties ?? {})).toStrictEqual(['a', 'b', 'status'])
    expect(first.view.required).toStrictEqual(['a'])
    expect(first.view.properties?.a?.title).toBe(`a${'🔧'.repeat(7)}`)
    expect(first.view.properties?.a?.default).toEqual({ keep: true })
    expect(first.view.properties?.a?.enum).toEqual(['x'])
    expect(first.view.properties?.status?.enumLabels).toEqual({ a: '甲' })
    expect(first.bytes).toBe(new TextEncoder().encode(JSON.stringify(first.view)).length)
    ;(first.view.properties?.a?.default as { keep: boolean }).keep = false
    expect(input).toStrictEqual(snapshot)
    expect(second.view.properties?.a?.default).toEqual({ keep: true })
  })

  it('stays within 6 KiB by clipping descriptions before dropping fields and signals truncation', () => {
    const properties: Record<string, unknown> = {}
    for (let index = 0; index < 30; index += 1) properties[`field${index}`] = { type: 'string', description: '中'.repeat(200) }
    const { view, bytes, truncated } = spec.projectInputSchema({ type: 'object', additionalProperties: false, properties })

    expect(bytes).toBeLessThanOrEqual(6144)
    expect(truncated).toBe(true)
    expect(Object.keys(view.properties ?? {})).toHaveLength(30)
    expect(view.additionalProperties).toBe(false)
    const longest = Math.max(...Object.values(view.properties ?? {}).map((field) => Array.from(field.description ?? '').length))
    expect(longest).toBeLessThanOrEqual(120)
  })
})
