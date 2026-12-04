import { beforeEach, describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { MemoryAuditSink, ToolRegistry, runTool, type RuntimeContext, type Transport, type TransportRequest } from '../src/index.js'

const getManifest = {
  name: 'device.get',
  version: '1.0.0',
  title: '查询设备',
  description: '按设备编号查询。',
  domain: 'device',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['device:read'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: {},
} as unknown as ToolManifest

const getBinding: Binding = {
  tool: 'device.get',
  request: {
    type: 'http',
    method: 'GET',
    path: '/api/device/{deviceId}',
    pathParams: { deviceId: '$.deviceId' },
  },
}

const actorBinding: Binding = {
  tool: 'device.mine',
  request: {
    type: 'http',
    method: 'GET',
    path: '/api/user/{userId}/devices',
    pathParams: { userId: '{{ctx.actor.id}}' },
  },
}

const mineManifest = { ...getManifest, name: 'device.mine', title: '查我的设备', permissions: ['device:read'] } as unknown as ToolManifest

let calls: TransportRequest[] = []

const transport: Transport = {
  async request(request) {
    calls.push(request)
    return { status: 200, data: { code: 0 } }
  },
}

function buildContext(audit: MemoryAuditSink): RuntimeContext {
  return {
    registry: new ToolRegistry().register({ manifest: getManifest, binding: getBinding }).register({ manifest: mineManifest, binding: actorBinding }),
    transport,
    audit,
    actor: { id: 'u1', name: '张三', permissions: ['device:read'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C1' },
    now: () => 1000,
  }
}

beforeEach(() => {
  calls = []
})

describe('runTool 路径占位', () => {
  it('占位按入参填好并做 URL 编码后再出站', async () => {
    const result = await runTool(buildContext(new MemoryAuditSink()), { tool: 'device.get', args: { deviceId: 'a/b' } })

    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].path).toBe('/api/device/a%2Fb')
  })

  it('占位值可以来自 ctx 表达式', async () => {
    const result = await runTool(buildContext(new MemoryAuditSink()), { tool: 'device.mine', args: {} })

    expect(result.ok).toBe(true)
    expect(calls[0].path).toBe('/api/user/u1/devices')
  })

  it('占位缺值时失败且一次出站都不发', async () => {
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(audit), { tool: 'device.get', args: {} })

    expect(result).toEqual({
      ok: false,
      code: 'INVALID_ARGUMENT',
      reason: 'PATH_PARAM_MISSING',
      details: { missing: 'deviceId' },
      elapsedMs: 0,
    })
    expect(calls).toHaveLength(0)

    const event = audit.all()[0]
    expect(event).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'PATH_PARAM_MISSING', details: { missing: 'deviceId' } })
    expect(event.httpStatus).toBeUndefined()
  })

  it('占位值是空串时同样失败，不会拼出 /api/device/', async () => {
    const result = await runTool(buildContext(new MemoryAuditSink()), { tool: 'device.get', args: { deviceId: '' } })

    expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'PATH_PARAM_MISSING', details: { missing: 'deviceId' } })
    expect(calls).toHaveLength(0)
  })
})
