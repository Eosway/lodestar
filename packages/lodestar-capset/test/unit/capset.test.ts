import { describe, expect, it } from 'vitest'

import { defineBinding, defineCapset, defineTool } from '../../src/index.js'

const queryTool = defineTool({
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
  description: '按条件查询报警，只读。',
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
  audit: {},
})

describe('defineTool', () => {
  it('returns the same object reference', () => {
    const input = { ...queryTool }
    expect(defineTool(input)).toBe(input)
  })

  it('accepts the three ui.* kinds as read tools and rejects the removed ui.navigate kind at type level', () => {
    const uiBase = {
      ...queryTool,
      name: 'ui.navigate',
      executionPlane: 'frontend' as const,
      riskLevel: 'R0' as const,
      permissions: ['ui:dispatch'],
    }
    const location = defineTool({ ...uiBase, kind: 'ui.location' as const })
    const target = defineTool({ ...uiBase, kind: 'ui.target' as const })
    const notice = defineTool({ ...uiBase, kind: 'ui.notice' as const })
    expect([location.kind, target.kind, notice.kind]).toEqual(['ui.location', 'ui.target', 'ui.notice'])
    // @ts-expect-error 旧 ui.navigate kind 已删除，不再属于 ToolKind
    const removed = defineTool({ ...uiBase, kind: 'ui.navigate' as const })
    expect(removed.kind).toBe('ui.navigate')
  })
})

describe('defineBinding', () => {
  it('returns the same object reference', () => {
    const binding = {
      tool: 'alarm.query',
      request: { type: 'http', method: 'GET', path: '/api/alert/data/list' },
    } as const
    expect(defineBinding(binding)).toBe(binding)
  })
})

describe('defineCapset', () => {
  it('returns the same object reference', () => {
    const capset = {
      name: 'water-alarm',
      version: '1.0.0',
      requiresKernel: '^1.0.0',
      capabilities: { supported: ['alarm.query'] },
    } as const
    expect(defineCapset(capset)).toBe(capset)
  })
})
