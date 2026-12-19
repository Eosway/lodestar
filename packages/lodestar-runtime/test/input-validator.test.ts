import Ajv2020 from 'ajv/dist/2020.js'
import type { ToolManifest } from '@eosway/lodestar-capset'
import { describe, expect, it } from 'vitest'

import { compileInput } from '../src/boot/capset/validators.js'
import type { InputCheck } from '../src/registry.js'

const ajv = new Ajv2020({ allErrors: true, strict: false })

const toolWith = (inputSchema: Record<string, unknown>): ToolManifest => ({
  name: 'demo.tool',
  version: '1.0.0',
  title: 'Demo',
  description: 'Demo input validation.',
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
})

const failure = (check: InputCheck): Extract<InputCheck, { ok: false }> => {
  if (check.ok) throw new Error('expected input validation to fail')
  return check
}

describe('compileInput structured validation', () => {
  it('uses the empty JSON Pointer for a root-level error', () => {
    const validate = compileInput(ajv, toolWith({ type: 'object', required: ['a'], properties: { a: { type: 'string' } } }))

    expect(validate('not-an-object')).toEqual({
      ok: false,
      errors: [{ path: '', message: '类型不符', keyword: 'type' }],
      missing: [],
    })
  })

  it('orders missing paths by required declaration and errors by property declaration', () => {
    const validate = compileInput(
      ajv,
      toolWith({
        type: 'object',
        required: ['zeta', 'alpha'],
        properties: {
          alpha: { type: 'string' },
          beta: { type: 'string' },
          zeta: { type: 'string' },
        },
      })
    )

    expect(validate({ beta: 'ok' })).toEqual({
      ok: false,
      errors: [
        { path: '/alpha', message: '必填字段缺失', keyword: 'required' },
        { path: '/zeta', message: '必填字段缺失', keyword: 'required' },
      ],
      missing: ['zeta', 'alpha'],
    })
  })

  it('reports nested required paths in dotted missing and leaf JSON Pointer form', () => {
    const validate = compileInput(
      ajv,
      toolWith({
        type: 'object',
        required: ['a'],
        properties: {
          a: {
            type: 'object',
            required: ['second', 'first'],
            properties: { first: { type: 'string' }, second: { type: 'string' } },
          },
          z: { type: 'string' },
        },
      })
    )

    expect(validate({ a: {} })).toEqual({
      ok: false,
      errors: [
        { path: '/a/first', message: '必填字段缺失', keyword: 'required' },
        { path: '/a/second', message: '必填字段缺失', keyword: 'required' },
      ],
      missing: ['a.second', 'a.first'],
    })
    expect(validate({})).toEqual({
      ok: false,
      errors: [{ path: '/a', message: '必填字段缺失', keyword: 'required' }],
      missing: ['a'],
    })
  })

  it('reports required fields inside array items with dotted missing and indexed pointer paths', () => {
    const validate = compileInput(
      ajv,
      toolWith({
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id'],
              properties: { id: { type: 'string' } },
            },
          },
        },
      })
    )

    expect(validate({ items: [{ id: 'ok' }, {}] })).toEqual({
      ok: false,
      errors: [{ path: '/items/1/id', message: '必填字段缺失', keyword: 'required' }],
      missing: ['items.1.id'],
    })
  })

  it('escapes unknown keys with RFC 6901 and keeps their submission order', () => {
    const validate = compileInput(
      ajv,
      toolWith({
        type: 'object',
        properties: { ok: { type: 'string' } },
        additionalProperties: false,
      })
    )

    const check = failure(validate({ ok: 'fine', 'a/b': 1, 'a~b': 2, 'a~1b': 3, z: 4 }))
    expect(check.errors).toEqual([
      { path: '/a~1b', message: '字段不允许', keyword: 'additionalProperties' },
      { path: '/a~0b', message: '字段不允许', keyword: 'additionalProperties' },
      { path: '/a~01b', message: '字段不允许', keyword: 'additionalProperties' },
      { path: '/z', message: '字段不允许', keyword: 'additionalProperties' },
    ])
    expect(check.missing).toEqual([])

    const nestedValidate = compileInput(
      ajv,
      toolWith({
        type: 'object',
        properties: {
          a: {
            type: 'object',
            properties: { x: { type: 'string' } },
            additionalProperties: false,
          },
        },
      })
    )
    const nested = failure(nestedValidate({ a: { x: 'ok', 'k/1': true, 'k~1': true } }))
    expect(nested.errors.map((error) => error.path)).toEqual(['/a/k~11', '/a/k~01'])
  })

  it('keeps declared property errors in schema order before unknown keys in submission order', () => {
    const validate = compileInput(
      ajv,
      toolWith({
        type: 'object',
        properties: {
          first: { type: 'string' },
          second: { type: 'number' },
          third: { type: 'string' },
        },
        additionalProperties: false,
      })
    )

    const check = failure(validate({ third: 1, second: 'bad', first: 5, extra: true, alsoExtra: false }))
    expect(check.errors).toEqual([
      { path: '/first', message: '类型不符', keyword: 'type' },
      { path: '/second', message: '类型不符', keyword: 'type' },
      { path: '/third', message: '类型不符', keyword: 'type' },
      { path: '/extra', message: '字段不允许', keyword: 'additionalProperties' },
      { path: '/alsoExtra', message: '字段不允许', keyword: 'additionalProperties' },
    ])
  })

  it('maps fixed messages without echoing submitted values and preserves keyword order per path', () => {
    const validate = compileInput(
      ajv,
      toolWith({
        type: 'object',
        properties: {
          code: { type: 'string', minLength: 3, pattern: '^x' },
          name: { type: 'string', enum: ['ok'] },
        },
      })
    )

    const check = failure(validate({ code: 'a', name: 'SECRET-CANARY' }))
    expect(check.errors).toEqual([
      { path: '/code', message: '长度不足', keyword: 'minLength' },
      { path: '/code', message: '格式不符', keyword: 'pattern' },
      { path: '/name', message: '取值不在允许范围内', keyword: 'enum' },
    ])
    expect(JSON.stringify(check.errors)).not.toContain('SECRET-CANARY')
    for (const error of check.errors) {
      expect(Array.from(error.message).length).toBeLessThanOrEqual(500)
    }
  })

  it('reports both missing paths and field errors for the same submission', () => {
    const validate = compileInput(
      ajv,
      toolWith({
        type: 'object',
        required: ['a', 'b'],
        properties: { a: { type: 'string' }, b: { type: 'number' } },
      })
    )

    expect(validate({ a: 5 })).toEqual({
      ok: false,
      errors: [
        { path: '/a', message: '类型不符', keyword: 'type' },
        { path: '/b', message: '必填字段缺失', keyword: 'required' },
      ],
      missing: ['b'],
    })
  })

  it('caps errors at 100 in deterministic order and caps pointers at 256 code points', () => {
    const validate = compileInput(ajv, toolWith({ type: 'object', properties: {}, additionalProperties: false }))
    const input: Record<string, number> = {}
    for (let index = 0; index < 120; index += 1) input[`k${index}`] = index

    const check = failure(validate(input))
    expect(check.errors).toHaveLength(100)
    expect(check.errors[0]).toEqual({ path: '/k0', message: '字段不允许', keyword: 'additionalProperties' })
    expect(check.errors[99]).toEqual({ path: '/k99', message: '字段不允许', keyword: 'additionalProperties' })

    const longPlain = failure(validate({ ['x'.repeat(300)]: 1 }))
    expect(Array.from(longPlain.errors[0].path).length).toBeLessThanOrEqual(256)
    expect(longPlain.errors[0].path.indexOf('/', 1)).toBe(-1)

    const longEscaped = failure(validate({ ['~'.repeat(300)]: 1 }))
    const pointer = longEscaped.errors[0].path
    expect(Array.from(pointer).length).toBeLessThanOrEqual(256)
    expect(pointer.startsWith('/')).toBe(true)
    for (let index = 0; index < pointer.length; index += 1) {
      if (pointer[index] === '~') {
        expect(['0', '1']).toContain(pointer[index + 1])
        index += 1
      }
    }
  })

  it('keeps InputCheck structured at the type level', () => {
    const accepted: InputCheck = {
      ok: false,
      errors: [{ path: '/a', message: '类型不符', keyword: 'type' }],
      missing: [],
    }
    // @ts-expect-error 旧的字符串数组 errors 已移除
    const legacy: InputCheck = { ok: false, errors: ['/a bad'], missing: [] }
    // @ts-expect-error 失败臂始终带 missing 数组
    const omitted: InputCheck = { ok: false, errors: [] }

    expect(accepted.ok).toBe(false)
    expect(legacy.ok).toBe(false)
    expect(omitted.ok).toBe(false)
  })
})
