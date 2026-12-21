import { describe, expect, it } from 'vitest'

import { bindingLabel, endpointLabel } from '../../src/index.js'

describe('diagnostic labels', () => {
  it('renders endpoint and binding labels with member prefixes only for assembly members', () => {
    expect(endpointLabel({ name: 'dictTypes', method: 'GET', path: '/api/dict/types', member: 'alarm' })).toBe('alarm:dictTypes')
    expect(endpointLabel({ name: 'dictTypes', method: 'GET', path: '/api/dict/types', member: '' })).toBe('dictTypes')
    expect(bindingLabel({ tools: [], method: 'GET', path: '/api/alert/data/list' })).toBe('GET /api/alert/data/list')
    expect(bindingLabel({ tools: ['alarm.query', 'alarm.list'], method: 'GET', path: '/api/alert/data/list' })).toBe(
      'alarm.query、alarm.list → GET /api/alert/data/list'
    )
    expect(bindingLabel({ tools: ['query'], method: 'POST', path: '/api/alert/data/x', member: 'alarm' })).toBe('alarm:query → POST /api/alert/data/x')
  })
})
