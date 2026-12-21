import { describe, expect, it } from 'vitest'

import type { ToolManifest } from '@eosway/lodestar-capset'
import { INPUT_SCHEMA_MAX_BYTES } from '@eosway/lodestar-spec'

import { projectCapabilitiesCatalog } from '../../../src/http/conversation-validation.js'
import { buildInputWaitForm } from '../../../src/run/waits/wait-form.js'
import { projectPublicInputSchema, sanitizeWaitForm } from '../../../src/store/runtime/helpers.js'

function fieldAtPath(root: Record<string, unknown>, path: string): Record<string, unknown> {
  let current: unknown = root
  for (const segment of path.split('.').filter((item) => item.length > 0)) {
    const record = current as { properties?: Record<string, unknown> }
    current = record.properties?.[segment]
  }
  return current as Record<string, unknown>
}

describe('external asset schema projection, budget and wait-form contract', () => {
  it('projects safe frozen enum-label views, bounds oversized schemas deterministically, and aligns wait-form schemas with the capabilities catalog projection', () => {
    const rawSchema = {
      type: 'object',
      description: 'root desc',
      required: ['type', 'state', 'code', 'nested'],
      additionalProperties: false,
      properties: {
        type: {
          type: 'integer',
          enum: [1, 2, 3],
          enumLabels: { '1': '流量计', '2': '', '3': '水泵' },
          description: '设备类型',
          maxLength: 9,
          secret: true,
        },
        state: { type: 'integer', enum: [0, 1], enumLabels: { '0': '关闭', '1': '开启' }, description: '设备状态' },
        code: { type: 'string', description: '设备编号', minLength: 1 },
        nested: {
          type: 'object',
          properties: { kind: { type: 'string', enum: ['a', 'b'], enumLabels: { a: '甲', b: '乙' }, description: '类别' } },
          required: ['kind'],
        },
      },
    }
    const tool = { name: 'device.demo', title: '设备演示', kind: 'business.command', ui: { card: 'device' }, inputSchema: rawSchema }
    const first = projectCapabilitiesCatalog([tool])
    const second = projectCapabilitiesCatalog([tool])
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.tools)).toBe(true)
    expect(Object.isFrozen(first.tools[0])).toBe(true)
    expect(Object.isFrozen(first.tools[0]?.ui)).toBe(true)
    const schema = first.tools[0]?.inputSchema as Record<string, unknown>
    const properties = schema.properties as Record<string, Record<string, unknown>>
    expect(schema).not.toBe(rawSchema)
    expect(Object.isFrozen(schema)).toBe(true)
    expect(Object.isFrozen(properties.type)).toBe(true)
    expect(Object.isFrozen(properties.type?.enum)).toBe(true)
    expect(Object.isFrozen(properties.type?.enumLabels)).toBe(true)
    expect(Object.getPrototypeOf(properties.type?.enumLabels)).toBeNull()
    expect(properties.type?.enumLabels).toEqual({ '1': '流量计', '3': '水泵' })
    expect(Object.hasOwn(properties.type as Record<string, unknown>, 'secret')).toBe(false)
    expect(Object.hasOwn(properties.type as Record<string, unknown>, 'maxLength')).toBe(false)
    expect((rawSchema.properties.type as Record<string, unknown>).secret).toBe(true)
    const cyclic: Record<string, unknown> = { type: 'object' }
    cyclic.properties = cyclic
    expect(projectCapabilitiesCatalog([{ name: 'cyclic', title: '循环', kind: 'business.query', inputSchema: cyclic }]).tools[0]?.inputSchema).toEqual({})

    const manifest = { inputSchema: rawSchema } as unknown as ToolManifest
    const rawForm = buildInputWaitForm(manifest, ['type', 'state', 'code', 'nested.kind'])
    const sanitized = sanitizeWaitForm(rawForm)
    const n14Schema = first.tools[0]?.inputSchema as Record<string, unknown>
    for (const field of sanitized.fields) {
      const n14Field = fieldAtPath(n14Schema, field.path)
      expect(JSON.stringify(field.schema), field.path).toBe(JSON.stringify(n14Field))
      expect(rawForm.fields.find((candidate) => candidate.path === field.path)?.schema).toEqual(field.schema)
    }
    expect(sanitized.fields.find((field) => field.path === 'type')?.schema.enumLabels).toEqual({ '1': '流量计', '3': '水泵' })

    const bigProperties: Record<string, unknown> = {}
    for (let index = 0; index < 30; index += 1) {
      bigProperties[`f${String(index).padStart(2, '0')}`] = {
        type: 'integer',
        enum: [1, 2, 3],
        enumLabels: { '1': 'x'.repeat(64), '2': 'y'.repeat(64), '3': 'z'.repeat(64) },
        description: 'desc',
      }
    }
    const bigSchema = { type: 'object', properties: bigProperties, required: ['f00', 'f29'], additionalProperties: false }
    const budgeted = projectPublicInputSchema(bigSchema)
    const budgetedAgain = projectPublicInputSchema(bigSchema)
    expect(budgeted.truncated).toBe(true)
    expect(budgeted.bytes).toBeLessThanOrEqual(INPUT_SCHEMA_MAX_BYTES)
    expect(JSON.stringify(budgeted.schema)).toBe(JSON.stringify(budgetedAgain.schema))
    expect(budgeted.schema.required).toEqual(['f00', 'f29'])
    expect(budgeted.schema.additionalProperties).toBe(false)
    const outProperties = budgeted.schema.properties as Record<string, Record<string, unknown>>
    expect(Object.keys(outProperties)).toEqual(Object.keys(bigProperties))
    const kept = Object.keys(outProperties).filter((name) => Object.hasOwn(outProperties[name] as object, 'enumLabels'))
    const dropped = Object.keys(outProperties).filter((name) => !Object.hasOwn(outProperties[name] as object, 'enumLabels'))
    expect(kept.length).toBeGreaterThan(0)
    expect(dropped.length).toBeGreaterThan(0)
    expect(kept).toEqual(Object.keys(outProperties).slice(0, kept.length))
    for (const field of Object.values(outProperties)) expect(field.enum).toEqual([1, 2, 3])
    const n14Budget = projectCapabilitiesCatalog([{ name: 'budget.tool', title: '预算', kind: 'business.query', inputSchema: bigSchema }])
    const n14BudgetSchema = n14Budget.tools[0]?.inputSchema as Record<string, unknown>
    expect(Buffer.byteLength(JSON.stringify(n14BudgetSchema), 'utf8')).toBeLessThanOrEqual(INPUT_SCHEMA_MAX_BYTES)
    expect(JSON.stringify(n14BudgetSchema)).toBe(JSON.stringify(budgeted.schema))
  })
})
