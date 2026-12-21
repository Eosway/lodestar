import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'

const schemaDir = join(import.meta.dirname, '..', '..', 'src', 'schemas')

const load = (file: string): Record<string, unknown> => JSON.parse(readFileSync(join(schemaDir, file), 'utf8')) as Record<string, unknown>

const bindingSchema = load('binding.schema.json')

const ajv = new Ajv2020({ allErrors: true, strict: false })

describe('binding schema', () => {
  const validate = ajv.compile(bindingSchema)
  const withBusinessFailure = (businessFailure?: unknown): Record<string, unknown> => ({
    tool: 'alarm.query',
    request: {
      type: 'http',
      method: 'POST',
      path: '/api/alert/data/close',
      ...(businessFailure === undefined ? {} : { businessFailure }),
    },
  })

  it('a minimal binding passes', () => {
    expect(validate({ tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } })).toBe(true)
  })

  it('a binding without a path is rejected', () => {
    expect(validate({ tool: 'alarm.query', request: { type: 'http', method: 'GET' } })).toBe(false)
  })

  it('a relative path is rejected', () => {
    expect(validate({ tool: 'alarm.query', request: { type: 'http', method: 'GET', path: 'api/list' } })).toBe(false)
  })

  it('businessFailure is optional and does not change the successWhen assertion reference', () => {
    const request = (bindingSchema as { properties: { request: { properties: Record<string, unknown> } } }).properties.request
    expect(request.properties.businessFailure).toBeDefined()
    expect(request.properties.successWhen).toEqual({ $ref: '#/$defs/assertion' })
    expect(validate(withBusinessFailure())).toBe(true)
  })

  it('businessFailure accepts declared business-rejection statuses in 400–499 and/or a 2xx when assertion', () => {
    expect(validate(withBusinessFailure({ httpStatuses: [409, 422] }))).toBe(true)
    expect(validate(withBusinessFailure({ httpStatuses: [400, 499] }))).toBe(true)
    expect(validate(withBusinessFailure({ when: { path: '$.code', equals: 5001 } }))).toBe(true)
    expect(validate(withBusinessFailure({ when: { path: '$.items[*].status', allEquals: 'rejected' } }))).toBe(true)
    expect(validate(withBusinessFailure({ httpStatuses: [409], when: { path: '$.error', equals: 'closed' } }))).toBe(true)
  })

  it('businessFailure rejects empty arrays, empty objects and unknown keys', () => {
    expect(validate(withBusinessFailure({}))).toBe(false)
    expect(validate(withBusinessFailure({ httpStatuses: [] }))).toBe(false)
    expect(validate(withBusinessFailure({ httpStatuses: [409], extra: true }))).toBe(false)
    expect(validate(withBusinessFailure({ when: { path: '$.code', equals: 1 }, extra: true }))).toBe(false)
    expect(validate(withBusinessFailure(null))).toBe(false)
    expect(validate(withBusinessFailure([]))).toBe(false)
  })

  it('businessFailure.httpStatuses rejects 401/403/408/429 and statuses outside 400–499', () => {
    for (const status of [401, 403, 408, 429, 500, 502, 399, 200, 0]) {
      expect(validate(withBusinessFailure({ httpStatuses: [status] }))).toBe(false)
    }
  })

  it('businessFailure.httpStatuses rejects non-integers and duplicates', () => {
    expect(validate(withBusinessFailure({ httpStatuses: [409, 409] }))).toBe(false)
    expect(validate(withBusinessFailure({ httpStatuses: [409.5] }))).toBe(false)
    expect(validate(withBusinessFailure({ httpStatuses: ['409'] }))).toBe(false)
    expect(validate(withBusinessFailure({ httpStatuses: ['409,422'] }))).toBe(false)
  })

  it('businessFailure.when uses the shared assertion definition and rejects malformed assertions', () => {
    expect(validate(withBusinessFailure({ when: { equals: 1 } }))).toBe(false)
    expect(validate(withBusinessFailure({ when: { path: '$.code', unknownOp: true } }))).toBe(false)
    expect(validate(withBusinessFailure({ when: { path: '$.code', equals: 1 } }))).toBe(true)
  })

  it('successWhen keeps its original pass/fail semantics alongside businessFailure', () => {
    const withSuccessWhen = (successWhen: unknown) => ({
      tool: 'alarm.query',
      request: { type: 'http', method: 'POST', path: '/api/alert/data/close', successWhen },
    })
    expect(validate(withSuccessWhen({ path: '$.code', equals: 0 }))).toBe(true)
    expect(validate(withSuccessWhen({ path: '$.code', equals: 0, businessFailure: { httpStatuses: [409] } }))).toBe(false)
    expect(validate(withSuccessWhen({ equals: 0 }))).toBe(false)
  })
})
