import { describe, expect, it } from 'vitest'

import { defineBinding, defineCapset, defineTool } from '../../src/index.js'

describe('definition helpers', () => {
  it('returns the same tool and capset object references', () => {
    const tool = defineTool({
      name: 'alarm.query',
      version: '1.0.0',
      title: '查询',
      description: '查询报警。',
      domain: 'alarm',
      kind: 'business.query',
      granularity: 'C1',
      riskLevel: 'R0',
      executionPlane: 'backend',
      reversibility: 'reversible',
      permissions: ['alarm:read'],
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      timeoutMs: 10000,
      retry: { maxAttempts: 0 },
      audit: { logInput: false },
    })
    const capset = { name: 'water-alarm', version: '1.0.0', requiresKernel: '^1.0.0', capabilities: { supported: ['alarm.query'] } } as const
    expect(defineTool(tool)).toBe(tool)
    expect(defineCapset(capset)).toBe(capset)
  })

  it('returns the same binding reference including a structural verify target', () => {
    const binding = {
      tool: 'alarm.query',
      request: { type: 'http', method: 'GET', path: '/api/list' },
      verify: { tool: 'alarm.query', args: {}, expect: { path: '$.ok', equals: true } },
    } as const
    expect(defineBinding(binding)).toBe(binding)
  })
})
