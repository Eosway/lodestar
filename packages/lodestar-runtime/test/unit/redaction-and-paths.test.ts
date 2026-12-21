import { defineBinding, defineTool, type ToolManifest } from '@eosway/lodestar-capset'
import { describe, expect, it } from 'vitest'

import {
  MemoryAuditSink,
  PathParamMissError,
  REDACT_MAX_BYTES,
  SUMMARY_MAX_KEYS,
  ToolRegistry,
  fillPath,
  placeholdersOf,
  redact,
  runTool,
  summarizeOutput,
  type RuntimeContext,
  type TransportRequest,
} from '../../src/index.js'

describe('redaction', () => {
  it('masks sensitive object keys recursively and masks phone/credential shapes in text', () => {
    const result = redact({
      token: 'sk-live-1',
      password: 123456,
      x_api_key: { nested: 'deep' },
      cookie: ['a=1', 'b=2'],
      alarmIds: ['A001'],
      outer: { inner: { secret: 'x', keep: 'ok' } },
      note: '联系 13812345678 用 Bearer sk-live-abcdef',
      contact: 'ops@example.com',
    })
    expect(result).toMatchObject({
      truncated: false,
      value: {
        token: '***',
        password: '***',
        x_api_key: '***',
        cookie: '***',
        alarmIds: ['A001'],
        outer: { inner: { secret: '***', keep: 'ok' } },
        note: '联系 138****5678 用 Bearer ***',
        contact: 'ops@example.com',
      },
    })
  })

  it('bounds oversized values, keeps cycles harmless, and summarizes only top-level keys', () => {
    const cyclic: Record<string, unknown> = { name: 'a' }
    cyclic.self = cyclic
    expect(redact(cyclic).value).toEqual({ name: 'a', self: '[循环引用]' })

    const huge = redact({ blob: 'x'.repeat(REDACT_MAX_BYTES * 2) })
    expect(huge.truncated).toBe(true)
    expect(typeof huge.value).toBe('string')
    expect(Buffer.byteLength(huge.value as string, 'utf8')).toBeLessThanOrEqual(REDACT_MAX_BYTES)

    const wide = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`col${index}`, index]))
    const summary = summarizeOutput(wide)
    expect(summary.keys).toHaveLength(SUMMARY_MAX_KEYS)
    expect(summary.keysTruncated).toBe(true)
    expect(summary.bytes).toBe(Buffer.byteLength(JSON.stringify(wide), 'utf8'))
    expect(summarizeOutput({ code: 0, data: { secret: 'hidden' } })).toMatchObject({ keys: ['code', 'data'] })
  })
})

const queryManifest = defineTool({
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
  audit: { logInput: false },
} as unknown as ToolManifest)

const queryBinding = defineBinding({
  tool: 'device.get',
  request: { type: 'http', method: 'GET', path: '/api/device/{deviceId}', pathParams: { deviceId: '$.deviceId' } },
})

describe('path templates and request filling', () => {
  it('finds unique placeholders in order and fills/encodes values while rejecting missing traversal values', async () => {
    expect(placeholdersOf('/api/{kind}/{id}/detail/{zone}/{id}')).toEqual(['kind', 'id', 'zone'])
    expect(placeholdersOf('/api/{}')).toEqual([])
    expect(fillPath('/api/{zone}/{id}', { zone: '水厂', id: 'a/b' })).toBe(`/api/${encodeURIComponent('水厂')}/a%2Fb`)
    expect(fillPath('/api/{flag}', { flag: false })).toBe('/api/false')
    expect(() => fillPath('/api/device/{deviceId}', {})).toThrow(PathParamMissError)
    expect(() => fillPath('/api/device/{deviceId}', { deviceId: '..' })).toThrow(PathParamMissError)

    const calls: TransportRequest[] = []
    const context = (): RuntimeContext => ({
      registry: new ToolRegistry().register({ manifest: queryManifest, binding: queryBinding }),
      transport: {
        async request(request) {
          calls.push(request)
          return { status: 200, data: { code: 0 } }
        },
      },
      audit: new MemoryAuditSink(),
      actor: { id: 'u1', permissions: ['device:read'] },
      task: { id: 'task-1', status: 'Running', granularity: 'C1' },
      now: () => 1000,
    })
    const ok = await runTool(context(), { tool: 'device.get', args: { deviceId: 'a/b' } })
    expect(ok.ok).toBe(true)
    expect(calls[0]?.path).toBe('/api/device/a%2Fb')

    calls.length = 0
    const missing = await runTool(context(), { tool: 'device.get', args: {} })
    expect(missing).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'PATH_PARAM_MISSING', details: { missing: 'deviceId' } })
    expect(calls).toHaveLength(0)
  })
})
