import { describe, expect, it } from 'vitest'

import { defineBinding, defineCapset, defineTool } from '../src/index.js'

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

const closeTool = defineTool({
  name: 'alarm.close',
  version: '1.0.0',
  title: '关闭报警',
  description: '把指定报警置为已处置。',
  domain: 'alarm',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  executionPlane: 'backend',
  reversibility: 'compensatable',
  permissions: ['alarm:read', 'alarm:close'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  semantics: {
    effect: '把指定报警置为已处置',
    requires: ['handleResult'],
    postcondition: '所有目标报警状态为 closed',
  },
  confirmation: { required: true, ttlSeconds: 300 },
  idempotency: { required: true, ttlSeconds: 86400 },
  timeoutMs: 15000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
})

describe('defineTool', () => {
  it('returns the same object reference', () => {
    const input = { ...queryTool }
    expect(defineTool(input)).toBe(input)
  })

  it('write tools carry idempotency and full audit', () => {
    expect(closeTool.granularity).toBe('C2')
    expect(closeTool.idempotency.required).toBe(true)
    expect(closeTool.audit.logInput).toBe(true)
    expect(closeTool.audit.logOutput).toBe(true)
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

  it('a verify can be described by structural assertion', () => {
    const binding = defineBinding({
      tool: 'alarm.close',
      request: {
        type: 'http',
        method: 'POST',
        path: '/api/alert/data/close',
        body: { ids: '$.items[*].alarmId' },
        successWhen: { path: '$.code', equals: 0 },
      },
      verify: {
        tool: 'alarm.query',
        args: { alarmIds: '$.items[*].alarmId' },
        expect: { path: '$.items[*].status', allEquals: 'closed' },
      },
    })
    expect(binding.verify.expect.allEquals).toBe('closed')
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
