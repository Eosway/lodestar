import { beforeEach, describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { MemoryAuditSink, ToolRegistry, runTool, type RuntimeContext, type Transport, type TransportRequest } from '../../src/index.js'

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
  audit: { logInput: false },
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

describe('runTool path placeholders', () => {
  it('placeholders are filled from the input and URL-encoded before the request goes out', async () => {
    const result = await runTool(buildContext(new MemoryAuditSink()), { tool: 'device.get', args: { deviceId: 'a/b' } })

    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0].path).toBe('/api/device/a%2Fb')
  })

  it('a placeholder value can come from a ctx expression', async () => {
    const result = await runTool(buildContext(new MemoryAuditSink()), { tool: 'device.mine', args: {} })

    expect(result.ok).toBe(true)
    expect(calls[0].path).toBe('/api/user/u1/devices')
  })

  it('a missing placeholder value fails without sending a single request', async () => {
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(audit), { tool: 'device.get', args: {} })

    expect(result).toEqual({
      ok: false,
      code: 'INVALID_ARGUMENT',
      reason: 'PATH_PARAM_MISSING',
      details: { missing: 'deviceId' },
      elapsedMs: 0,
      // 没有确认就没有等待：这条失败在出站前发生，`waitMs` 必须是 0 而不是省略。
      waitMs: 0,
    })
    expect(calls).toHaveLength(0)

    const event = audit.all()[0]
    expect(event).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'PATH_PARAM_MISSING', details: { missing: 'deviceId' } })
    expect(event.httpStatus).toBeUndefined()
  })

  it('an empty placeholder value fails too and never produces /api/device/', async () => {
    const result = await runTool(buildContext(new MemoryAuditSink()), { tool: 'device.get', args: { deviceId: '' } })

    expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'PATH_PARAM_MISSING', details: { missing: 'deviceId' } })
    expect(calls).toHaveLength(0)
  })

  it.each(['..', '.'])('占位值是点段 %j 时在出站前失败：URL 解析会把点段归一，路径就分叉了', async (value) => {
    const result = await runTool(buildContext(new MemoryAuditSink()), { tool: 'device.get', args: { deviceId: value } })

    expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'PATH_PARAM_MISSING', details: { missing: 'deviceId' } })
    expect(calls).toHaveLength(0)
  })

  /**
   * 判据是「占位值不允许改变出站路径的形状」，不是「编码后不逃逸」：`/` 编码成 `%2F` 之后不再是分隔符，
   * WHATWG 只对**完整**点段做归一，所以这两组逃不出去，也就不该被拒——按「值里含 `..` 就拒」会把
   * `a..b` 这类合法设备号一起误拒。
   */
  it('a placeholder may not reshape the outbound path: an encoded value stays in one segment and parses back to the declared shape', async () => {
    for (const value of ['%2E%2E', 'a/../b']) {
      const result = await runTool(buildContext(new MemoryAuditSink()), { tool: 'device.get', args: { deviceId: value } })

      expect(result.ok).toBe(true)
    }

    expect(calls.map((call) => call.path)).toEqual(['/api/device/%252E%252E', '/api/device/a%2F..%2Fb'])
    // 归一发生在 URL 解析阶段：拼好的路径再过一遍 `URL`，pathname 必须与声明模板同形。
    expect(calls.map((call) => new URL(`http://h.test${call.path}`).pathname)).toEqual(['/api/device/%252E%252E', '/api/device/a%2F..%2Fb'])
  })
})

const checkManifest = { ...getManifest, name: 'device.check', title: '核对设备' } as unknown as ToolManifest

const closeManifest = {
  ...getManifest,
  name: 'device.close',
  title: '关闭设备',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  reversibility: 'compensatable',
  permissions: ['device:write'],
  semantics: { effect: '关闭设备' },
} as unknown as ToolManifest

const checkBinding: Binding = {
  tool: 'device.check',
  request: { type: 'http', method: 'GET', path: '/api/device/{deviceId}', pathParams: { deviceId: '$.deviceId' } },
}

/** `verify.args` 不供 `deviceId`：缺值出在核验侧，而主调用已经出站成功。 */
const closeBinding: Binding = {
  tool: 'device.close',
  request: {
    type: 'http',
    method: 'POST',
    path: '/api/device/close',
    body: { deviceId: '$.deviceId' },
    successWhen: { path: '$.code', equals: 0 },
  },
  verify: { tool: 'device.check', args: {}, expect: { path: '$.code', equals: 0 } },
}

function buildVerifyContext(audit: MemoryAuditSink): RuntimeContext {
  return {
    registry: new ToolRegistry().register({ manifest: checkManifest, binding: checkBinding }).register({ manifest: closeManifest, binding: closeBinding }),
    transport,
    audit,
    actor: { id: 'u1', name: '张三', permissions: ['device:read', 'device:write'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: () => 1000,
  }
}

describe('a missing path placeholder on the verify side', () => {
  it('reported as PRECONDITION_FAILED / VERIFY_PATH_PARAM_MISSING rather than a retryable argument error', async () => {
    const audit = new MemoryAuditSink()
    const result = await runTool(buildVerifyContext(audit), { tool: 'device.close', args: { deviceId: 'D001' } })

    expect(result).toMatchObject({
      ok: false,
      code: 'PRECONDITION_FAILED',
      reason: 'VERIFY_PATH_PARAM_MISSING',
      details: { missing: 'deviceId' },
    })
    // 主调用出站一次，核验侧在出站前就失败。
    expect(calls.map((call) => call.path)).toEqual(['/api/device/close'])

    const rows = audit.all()
    const verifyRow = rows.find((row) => row.tool === 'device.check')
    expect(verifyRow).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED', reason: 'VERIFY_PATH_PARAM_MISSING', details: { missing: 'deviceId' } })
    expect(verifyRow?.httpStatus).toBeUndefined()
    // 调用方那行也带着同一个结论：读码就知道是核验阶段，不是「改参数重试」。
    expect(rows.at(-1)).toMatchObject({ tool: 'device.close', code: 'PRECONDITION_FAILED', reason: 'VERIFY_PATH_PARAM_MISSING' })
  })
})
