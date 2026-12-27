import { describe, expect, it } from 'vitest'

import { projectPublicInputSchema } from '../../src/protocol/public-input-schema.js'

describe('protocol/public-input-schema projection', () => {
  it('projects whitelisted fields, safe enum labels and frozen-size bytes', () => {
    const result = projectPublicInputSchema({
      type: 'object',
      description: 'root desc',
      properties: {
        kind: {
          type: 'integer',
          enum: [1, 2, 3],
          enumLabels: { '1': '流量计', '2': '', '3': '水泵' },
          description: '设备类型',
          secret: true,
        },
      },
      required: ['kind'],
      additionalProperties: false,
    })
    const properties = result.schema.properties as Record<string, Record<string, unknown>>
    expect(result.schema.description).toBeUndefined()
    expect(Object.hasOwn(properties.kind as object, 'secret')).toBe(false)
    expect(properties.kind?.enum).toEqual([1, 2, 3])
    expect(properties.kind?.enumLabels).toEqual({ '1': '流量计', '3': '水泵' })
    expect(result.bytes).toBe(new TextEncoder().encode(JSON.stringify(result.schema)).length)
    expect(result.truncated).toBe(false)
  })

  it('drops enumLabels from the end deterministically when the schema exceeds 6KiB', () => {
    const properties: Record<string, unknown> = {}
    for (let index = 0; index < 30; index += 1) {
      properties[`f${String(index).padStart(2, '0')}`] = {
        type: 'integer',
        enum: [1, 2, 3],
        enumLabels: { '1': 'x'.repeat(64), '2': 'y'.repeat(64), '3': 'z'.repeat(64) },
        description: 'desc',
      }
    }
    const raw = { type: 'object', properties, required: ['f00', 'f29'], additionalProperties: false }
    const first = projectPublicInputSchema(raw)
    const second = projectPublicInputSchema(raw)
    expect(first.truncated).toBe(true)
    expect(first.bytes).toBeLessThanOrEqual(6144)
    expect(JSON.stringify(first.schema)).toBe(JSON.stringify(second.schema))
    const out = first.schema.properties as Record<string, Record<string, unknown>>
    expect(Object.keys(out)).toEqual(Object.keys(properties))
    expect(first.schema.required).toEqual(['f00', 'f29'])
    const kept = Object.keys(out).filter((name) => Object.hasOwn(out[name] as object, 'enumLabels'))
    const dropped = Object.keys(out).filter((name) => !Object.hasOwn(out[name] as object, 'enumLabels'))
    expect(kept).toEqual(Object.keys(out).slice(0, kept.length))
    expect(kept.length).toBeGreaterThan(0)
    expect(dropped.length).toBeGreaterThan(0)
    for (const field of Object.values(out)) expect(field.enum).toEqual([1, 2, 3])
  })

  it('returns an empty schema for non-object input', () => {
    expect(projectPublicInputSchema(null).schema).toEqual({})
    expect(projectPublicInputSchema(null).truncated).toBe(false)
  })
})
