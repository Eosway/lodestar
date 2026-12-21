import { defineBinding, defineTool, type ToolManifest } from '@eosway/lodestar-capset'
import { describe, expect, it } from 'vitest'

import { MemoryAuditSink, ToolRegistry, runTool, type RuntimeContext, type Transport } from '../../src/index.js'

const closeTool = defineTool({
  name: 'alarm.close',
  version: '1.0.0',
  title: '关闭报警',
  description: '关闭报警。',
  domain: 'alarm',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  executionPlane: 'backend',
  reversibility: 'compensatable',
  permissions: ['alarm:close'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  idempotency: { required: true },
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest)

const dispatchTool = defineTool({
  ...closeTool,
  name: 'alarm.dispatch',
  title: '报警派单',
  permissions: ['alarm:dispatch'],
} as unknown as ToolManifest)

const bindingFor = (tool: string, path: string) => defineBinding({ tool, request: { type: 'http', method: 'POST', path } })
const readTool = defineTool({
  ...closeTool,
  name: 'alarm.query',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  permissions: ['alarm:read'],
  idempotency: { required: false },
  audit: { logInput: false },
} as unknown as ToolManifest)
const readBinding = defineBinding({ tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/read' } })

function manualTransport(): { transport: Transport; entered: () => Promise<void>; release: () => void } {
  let release: (data: unknown) => void = () => {}
  let markEntered: () => void = () => {}
  let calls = 0
  const wait = new Promise<void>((resolve) => {
    markEntered = resolve
  })
  const transport: Transport = {
    request() {
      if ((calls += 1) > 1) return Promise.resolve({ status: 200, data: { code: 0 } })
      markEntered()
      return new Promise((resolve) => {
        release = (data) => resolve({ status: 200, data })
      })
    },
  }
  return { transport, entered: () => wait, release: () => release({ code: 0 }) }
}

function context(transport: Transport): RuntimeContext {
  let step = 0
  return {
    registry: new ToolRegistry()
      .register({ manifest: closeTool, binding: bindingFor('alarm.close', '/api/close') })
      .register({ manifest: dispatchTool, binding: bindingFor('alarm.dispatch', '/api/dispatch') })
      .register({ manifest: readTool, binding: readBinding }),
    transport,
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', permissions: ['alarm:read', 'alarm:close', 'alarm:dispatch'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    steps: { next: () => (step += 1) },
  }
}

describe('write serialization per run', () => {
  it('rejects a second write while the first is in flight, then frees the slot once it settles', async () => {
    const manual = manualTransport()
    const ctx = context(manual.transport)
    const first = runTool(ctx, { tool: 'alarm.close', args: {}, idempotencyKey: 'run:task-1:1' })
    await manual.entered()
    const second = await runTool(ctx, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-1:2' })
    expect(second).toMatchObject({
      ok: false,
      code: 'PRECONDITION_FAILED',
      reason: 'WRITE_IN_FLIGHT',
      details: { holderTool: 'alarm.close', holderStepIndex: 1 },
    })
    manual.release()
    await expect(first).resolves.toMatchObject({ ok: true })
    const next = await runTool(ctx, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-1:3' })
    expect(next).toMatchObject({ ok: true })
  })

  it('lets reads run while a write is in flight', async () => {
    const manual = manualTransport()
    const ctx = context(manual.transport)
    const first = runTool(ctx, { tool: 'alarm.close', args: {}, idempotencyKey: 'run:task-1:1' })
    await manual.entered()
    const read = await runTool(ctx, { tool: 'alarm.query', args: {} })
    expect(read).toMatchObject({ ok: true })
    manual.release()
    await expect(first).resolves.toMatchObject({ ok: true })
  })
})
