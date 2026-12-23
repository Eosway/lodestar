import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'

const bindingSchema = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'src', 'schemas', 'binding.schema.json'), 'utf8')) as Record<
  string,
  unknown
>
const ajv = new Ajv2020({ allErrors: true, strict: false })
const validate = ajv.compile(bindingSchema)

const withDefaults = (queryDefaults: unknown, requestPatch: Record<string, unknown> = {}): Record<string, unknown> => ({
  tool: 'pump.efficiencyCurve',
  request: {
    type: 'http',
    method: 'GET',
    path: '/pumpIntelligentAnalysis/getDeviceEffCurve',
    query: { deviceId: '$.deviceId', pageIndex: '$.pageIndex', pageSize: '$.pageSize' },
    queryDefaults,
    ...requestPatch,
  },
})

const errorsOf = (value: unknown): readonly { instancePath?: string }[] => {
  validate(value)
  return (validate.errors ?? []) as readonly { instancePath?: string }[]
}

describe('binding queryDefaults contract', () => {
  it('accepts request.queryDefaults with scalar values', () => {
    expect(validate(withDefaults({ pageIndex: 1, pageSize: 100 }))).toBe(true)
    expect(validate(withDefaults({ label: 'x', ratio: 0.5, enabled: false }))).toBe(true)
  })

  it('rejects unknown request properties and non-scalar queryDefaults', () => {
    expect(validate(withDefaults({ pageIndex: 1 }, { unknownRequestField: true }))).toBe(false)
    expect(errorsOf(withDefaults({ pageIndex: 1 }, { unknownRequestField: true })).some((error) => error.instancePath === '/request')).toBe(true)

    expect(validate(withDefaults({ pageIndex: null }))).toBe(false)
    expect(validate(withDefaults({ pageIndex: { nested: 1 } }))).toBe(false)
    expect(validate(withDefaults({ pageIndex: [1] }))).toBe(false)
    expect(validate(withDefaults({}))).toBe(false)
    expect(validate(withDefaults('not-an-object'))).toBe(false)
    expect(validate(withDefaults(null))).toBe(false)

    const nonScalarPaths = [
      errorsOf(withDefaults({ pageIndex: null })),
      errorsOf(withDefaults({ pageIndex: { nested: 1 } })),
      errorsOf(withDefaults({ pageIndex: [1] })),
    ]
    for (const errors of nonScalarPaths) {
      expect(errors.some((error) => (error.instancePath ?? '').startsWith('/request/queryDefaults'))).toBe(true)
    }
    expect(errorsOf(withDefaults({}))).toEqual(expect.arrayContaining([expect.objectContaining({ instancePath: '/request/queryDefaults' })]))
    expect(errorsOf(withDefaults('not-an-object')).some((error) => error.instancePath === '/request/queryDefaults')).toBe(true)
  })
})
