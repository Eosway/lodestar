import { describe, expect, it } from 'vitest'

import { ToolRegistry, type Binding, type ToolManifest } from '@eosway/lodestar-capset'

import { MemoryAuditSink, runTool, type RuntimeContext } from '../../src/index.js'

const base = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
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
} as unknown as ToolManifest

const write = {
  ...base,
  name: 'alarm.close',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  permissions: ['alarm:read', 'alarm:close'],
} as unknown as ToolManifest
const c1Write = { ...write, name: 'alarm.update', granularity: 'C1', permissions: ['alarm:read', 'alarm:update'] } as unknown as ToolManifest
const binding = (tool: string, method: 'GET' | 'POST', path: string): Binding => ({ tool, request: { type: 'http', method, path } })

function context(status: RuntimeContext['task']['status'], compensationTools?: readonly string[]): RuntimeContext {
  const registry = new ToolRegistry()
    .register({ manifest: base, binding: binding('alarm.query', 'GET', '/alarm') })
    .register({ manifest: write, binding: binding('alarm.close', 'POST', '/close') })
    .register({ manifest: c1Write, binding: binding('alarm.update', 'POST', '/update') })
  return {
    registry,
    transport: {
      async request() {
        return { status: 200, data: { code: 0 } }
      },
    },
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', permissions: ['alarm:read', 'alarm:close', 'alarm:update'] },
    task: { id: 'run-1', status, granularity: 'C3' },
    ...(compensationTools === undefined ? {} : { compensationTools }),
  }
}

describe('runTool state composition policy', () => {
  it('freezes Queued, allows Running read/C2 but forbids C1 writes, and limits Compensating writes', async () => {
    expect(await runTool(context('Queued'), { tool: 'alarm.query', args: {} })).toMatchObject({ ok: false, reason: 'STATE_NOT_ALLOWED' })
    expect(await runTool(context('Running'), { tool: 'alarm.query', args: {} })).toMatchObject({ ok: true })
    expect(await runTool(context('Running'), { tool: 'alarm.close', args: {}, idempotencyKey: 'idem-1' })).toMatchObject({ ok: true })
    expect(await runTool(context('Running'), { tool: 'alarm.update', args: {} })).toMatchObject({ ok: false, reason: 'C1_WRITE_FORBIDDEN' })
    expect(await runTool(context('Compensating'), { tool: 'alarm.close', args: {}, idempotencyKey: 'idem-2' })).toMatchObject({
      ok: false,
      reason: 'COMPENSATION_TOOL_REQUIRED',
    })
    expect(await runTool(context('Compensating', ['alarm.close']), { tool: 'alarm.close', args: {}, idempotencyKey: 'idem-3' })).toMatchObject({ ok: true })
  })
})
