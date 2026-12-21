import Ajv2020 from 'ajv/dist/2020.js'
import type { ToolManifest } from '@eosway/lodestar-capset'
import { describe, expect, it } from 'vitest'

import { compileInput } from '../../src/boot/capset/validators.js'

const ajv = new Ajv2020({ allErrors: true, strict: false })
const toolWith = (inputSchema: Record<string, unknown>): ToolManifest =>
  ({
    name: 'demo.tool',
    version: '1.0.0',
    title: 'Demo',
    description: 'Demo.',
    domain: 'demo',
    kind: 'business.query',
    granularity: 'C1',
    riskLevel: 'R0',
    executionPlane: 'backend',
    reversibility: 'reversible',
    permissions: ['demo:read'],
    inputSchema,
    outputSchema: { type: 'object' },
    timeoutMs: 10000,
    retry: { maxAttempts: 0 },
    audit: { logInput: false },
  }) as unknown as ToolManifest

describe('input validation', () => {
  it('reports missing required fields by declaration order and keeps RFC 6901 pointers for other errors', () => {
    const validate = compileInput(
      ajv,
      toolWith({
        type: 'object',
        required: ['zeta', 'alpha'],
        additionalProperties: false,
        properties: { alpha: { type: 'string' }, zeta: { type: 'string', minLength: 3 } },
      })
    )
    expect(validate({})).toEqual({ ok: false, errors: [], missing: ['zeta', 'alpha'] })
    expect(validate({ alpha: 5, zeta: 'okay', 'a/b': 1 })).toEqual({
      ok: false,
      errors: [
        { path: '/alpha', message: '类型不符', keyword: 'type' },
        { path: '/a~1b', message: '字段不允许', keyword: 'additionalProperties' },
      ],
      missing: [],
    })
    expect(validate({ zeta: 'x', alpha: 'ok' })).toMatchObject({
      ok: false,
      errors: [{ path: '/zeta', keyword: 'minLength' }],
      missing: [],
    })
  })

  it('maps bounded non-echoing messages, combines missing and field errors, and caps count and pointer length', () => {
    const validate = compileInput(ajv, toolWith({ type: 'object', properties: { code: { type: 'string', pattern: '^x' } } }))
    const check = validate({ code: 'SECRET-CANARY' })
    expect(check).toMatchObject({ ok: false, missing: [] })
    if (!check.ok) {
      expect(check.errors).toEqual([{ path: '/code', message: '格式不符', keyword: 'pattern' }])
      expect(JSON.stringify(check.errors)).not.toContain('SECRET-CANARY')
      expect(Array.from(check.errors[0]?.message ?? '').length).toBeLessThanOrEqual(500)
    }

    const root = compileInput(ajv, toolWith({ type: 'object', required: ['a'], properties: { a: { type: 'string' } } }))
    expect(root('not-an-object')).toEqual({ ok: false, errors: [{ path: '', message: '类型不符', keyword: 'type' }], missing: [] })

    const wide = compileInput(ajv, toolWith({ type: 'object', properties: {}, additionalProperties: false }))
    const input: Record<string, number> = {}
    for (let index = 0; index < 120; index += 1) input[`k${index}`] = index
    const capped = wide(input)
    if (!capped.ok) {
      expect(capped.errors).toHaveLength(100)
      expect(capped.errors[0]?.path).toBe('/k0')
      expect(capped.errors[99]?.path).toBe('/k99')
    }
    const long = wide({ ['x'.repeat(300)]: 1 })
    if (!long.ok) expect(Array.from(long.errors[0]?.path ?? '').length).toBeLessThanOrEqual(256)
  })
})
