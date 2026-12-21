import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { MemoryAuditSink, ToolRegistry, runTool, type RuntimeContext } from '../../src/index.js'

const baseManifest = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
  description: '按条件查询报警。',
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

const writeManifest = {
  ...baseManifest,
  name: 'alarm.close',
  title: '关闭报警',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  reversibility: 'compensatable',
  permissions: ['alarm:read', 'alarm:close'],
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

const c1WriteManifest = { ...writeManifest, name: 'alarm.update', granularity: 'C1' } as unknown as ToolManifest

const queryBinding: Binding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/alarm' } }
const closeBinding: Binding = { tool: 'alarm.close', request: { type: 'http', method: 'POST', path: '/close' } }
const updateBinding: Binding = { tool: 'alarm.update', request: { type: 'http', method: 'POST', path: '/update' } }

function context(status: RuntimeContext['task']['status'], compensationTools?: readonly string[]): RuntimeContext {
  const registry = new ToolRegistry()
    .register({ manifest: baseManifest, binding: queryBinding })
    .register({ manifest: writeManifest, binding: closeBinding })
    .register({ manifest: c1WriteManifest, binding: updateBinding })
  return {
    registry,
    transport: {
      async request() {
        return { status: 200, data: { code: 0 } }
      },
    },
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', permissions: ['alarm:read', 'alarm:close'] },
    task: { id: 'run-1', status, granularity: 'C3' },
    ...(compensationTools === undefined ? {} : { compensationTools }),
  }
}

describe('exec internal policy/compose behavior (W5d)', () => {
  it('Queued freezes every tool; Running allows read and C2 write', async () => {
    const frozen = await runTool(context('Queued'), { tool: 'alarm.query', args: {} })
    expect(frozen).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED', reason: 'STATE_NOT_ALLOWED' })
    const allowedRead = await runTool(context('Running'), { tool: 'alarm.query', args: {} })
    expect(allowedRead.ok).toBe(true)
    const allowedWrite = await runTool(context('Running'), { tool: 'alarm.close', args: {}, idempotencyKey: 'idem-1' })
    expect(allowedWrite.ok).toBe(true)
  })

  it('Verifying denies writes but still allows read-only queries', async () => {
    const denied = await runTool(context('Verifying'), { tool: 'alarm.close', args: {}, idempotencyKey: 'idem-2' })
    expect(denied).toMatchObject({ ok: false, reason: 'STATE_NOT_ALLOWED' })
    const read = await runTool(context('Verifying'), { tool: 'alarm.query', args: {} })
    expect(read.ok).toBe(true)
  })

  it('C1 write is forbidden even while Running', async () => {
    const result = await runTool(context('Running'), { tool: 'alarm.update', args: {} })
    expect(result).toMatchObject({ ok: false, reason: 'C1_WRITE_FORBIDDEN' })
  })

  it('Compensating requires the write tool to be on the compensation allowlist', async () => {
    const denied = await runTool(context('Compensating'), { tool: 'alarm.close', args: {}, idempotencyKey: 'idem-3' })
    expect(denied).toMatchObject({ ok: false, reason: 'COMPENSATION_TOOL_REQUIRED' })
    const allowed = await runTool(context('Compensating', ['alarm.close']), { tool: 'alarm.close', args: {}, idempotencyKey: 'idem-4' })
    expect(allowed.ok).toBe(true)
  })
})
