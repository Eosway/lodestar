import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'

import { businessFailureDeclarationProblem } from '../../src/index.js'
import { schemas } from '../support/contract/schemas.js'

describe('businessFailure declaration validation (E7/R-c)', () => {
  const binding = (businessFailure: unknown) => ({
    tool: 'device.command',
    request: {
      type: 'http',
      method: 'POST',
      path: '/api/device/command',
      body: { sn: '$.sn' },
      businessFailure,
    },
  })
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schemas.binding)

  it('accepts legal declarations by helper and binding schema', () => {
    const legal: unknown[] = [
      undefined,
      { httpStatuses: [400, 404, 409, 422, 499] },
      { when: { path: '$.ok', equals: false } },
      { httpStatuses: [409], when: { path: '$.status', in: ['FAILED', 'REJECTED'] } },
    ]
    for (const declaration of legal) {
      expect(businessFailureDeclarationProblem(declaration)).toBeUndefined()
      expect(validate(binding(declaration)), JSON.stringify(declaration)).toBe(true)
    }
  })

  it('rejects illegal declarations by helper and binding schema', () => {
    const cases: Array<[unknown, string]> = [
      [null, 'not_object'],
      [[], 'not_object'],
      [{}, 'empty'],
      [{ httpStatuses: [409], extra: true }, 'unknown_key'],
      [{ httpStatuses: [] }, 'invalid_http_statuses'],
      [{ httpStatuses: '409' }, 'invalid_http_statuses'],
      [{ httpStatuses: ['409'] }, 'invalid_status_type'],
      [{ httpStatuses: [400.5] }, 'invalid_status_type'],
      [{ httpStatuses: [399] }, 'out_of_range_status'],
      [{ httpStatuses: [500] }, 'out_of_range_status'],
      [{ httpStatuses: [401] }, 'forbidden_status'],
      [{ httpStatuses: [403] }, 'forbidden_status'],
      [{ httpStatuses: [408] }, 'forbidden_status'],
      [{ httpStatuses: [429] }, 'forbidden_status'],
      [{ httpStatuses: [409, 409] }, 'duplicate_status'],
      [{ when: null }, 'invalid_when'],
      [{ when: {} }, 'invalid_when'],
      [{ when: { path: 'ok', equals: false } }, 'invalid_when'],
      [{ when: { path: '$.ok', equals: false, extra: 1 } }, 'invalid_when'],
      [{ when: { path: '$.ok', in: 'FAILED' } }, 'invalid_when'],
      [{ when: { path: '$.ok', notEmpty: 'yes' } }, 'invalid_when'],
      [{ when: { path: '$.ok', gte: '1' } }, 'invalid_when'],
    ]
    for (const [declaration, expected] of cases) {
      expect(businessFailureDeclarationProblem(declaration), JSON.stringify(declaration)).toBe(expected)
      expect(validate(binding(declaration)), JSON.stringify(declaration)).toBe(false)
    }
  })
})
