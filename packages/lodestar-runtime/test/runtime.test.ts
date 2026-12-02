import { describe, expect, it, beforeEach } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { MemoryAuditSink, ToolRegistry, mapValue, runTool, type RuntimeContext, type Transport, type TransportRequest } from '../src/index.js'

const queryManifest = {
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
  audit: { level: 'basic' },
} as unknown as ToolManifest

const closeManifest = {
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
  semantics: { effect: '关闭报警' },
  confirmation: { required: true, strategy: 'single' },
  idempotency: { required: true },
  timeoutMs: 15000,
  retry: { maxAttempts: 0 },
  audit: { level: 'full' },
} as unknown as ToolManifest

const queryBinding: Binding = {
  tool: 'alarm.query',
  request: {
    type: 'http',
    method: 'GET',
    path: '/api/alert/data/list',
    query: { ids: '$.alarmIds' },
  },
}

const closeBinding: Binding = {
  tool: 'alarm.close',
  request: {
    type: 'http',
    method: 'POST',
    path: '/api/alert/data/close',
    body: { ids: '$.items[*].alarmId', handleResult: '$.handleResult' },
    successWhen: { path: '$.code', equals: 0 },
  },
  verify: {
    tool: 'alarm.query',
    args: { alarmIds: '$.items[*].alarmId' },
    expect: { path: '$.data.items[*].status', allEquals: 'closed' },
  },
}

const dispatchManifest = {
  ...closeManifest,
  name: 'alarm.dispatch',
  title: '报警派单',
  permissions: ['alarm:read', 'alarm:dispatch'],
} as unknown as ToolManifest

const dispatchBinding: Binding = {
  tool: 'alarm.dispatch',
  request: {
    type: 'http',
    method: 'POST',
    path: '/api/alert/dispatch',
    body: { ids: '$.items[*].alarmId' },
    successWhen: { path: '$.code', equals: 0 },
  },
}

function buildRegistry(): ToolRegistry {
  return new ToolRegistry()
    .register({ manifest: queryManifest, binding: queryBinding })
    .register({ manifest: closeManifest, binding: closeBinding })
    .register({ manifest: dispatchManifest, binding: dispatchBinding })
}

let closedStatus = 'closed'
let closeStatus = 200
let listStatus = 200
let listEmpty = false
let calls: TransportRequest[] = []

const transport: Transport = {
  async request(request) {
    calls.push(request)
    if (request.path === '/api/alert/data/close') {
      return { status: closeStatus, data: { code: 0, data: { ids: ['A001', 'A002'] } } }
    }
    if (request.path === '/api/alert/data/list') {
      const items = listEmpty ? [] : [{ status: closedStatus }, { status: closedStatus }]
      return { status: listStatus, data: { code: 0, data: { items } } }
    }
    if (request.path === '/api/alert/dispatch') {
      return { status: 200, data: { code: 500, msg: 'dispatch failed' } }
    }
    return { status: 404, data: { code: 404 } }
  },
}

function buildContext(audit: MemoryAuditSink): RuntimeContext {
  return {
    registry: buildRegistry(),
    transport,
    audit,
    actor: { id: 'u1', name: '张三', permissions: ['alarm:read', 'alarm:close', 'alarm:dispatch'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: () => 1000,
  }
}

beforeEach(() => {
  closedStatus = 'closed'
  closeStatus = 200
  listStatus = 200
  listEmpty = false
  calls = []
})

describe('runTool', () => {
  it('查询成功并写入审计', async () => {
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(audit), { tool: 'alarm.query', args: { alarmIds: ['A001'] } })

    expect(result.ok).toBe(true)
    expect(audit.all()).toHaveLength(1)
    expect(audit.all()[0].ok).toBe(true)
    expect(audit.all()[0].actorName).toBe('张三')
  })

  it('超过工具调用上限后拒绝执行并给出 STEP_LIMIT', async () => {
    const audit = new MemoryAuditSink()
    let step = 0
    const ctx: RuntimeContext = {
      ...buildContext(audit),
      steps: { next: () => (step += 1) },
      maxToolCalls: 2,
    }

    const first = await runTool(ctx, { tool: 'alarm.query', args: { alarmIds: ['A001'] } })
    const second = await runTool(ctx, { tool: 'alarm.query', args: { alarmIds: ['A002'] } })
    const third = await runTool(ctx, { tool: 'alarm.query', args: { alarmIds: ['A003'] } })

    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(third).toEqual(expect.objectContaining({ ok: false, code: 'STEP_LIMIT', reason: 'TOOL_CALL_LIMIT_EXCEEDED' }))
    expect(audit.all().map((event) => event.stepIndex)).toEqual([1, 2, 3])
    expect(audit.all()[2].ok).toBe(false)
    expect(calls).toHaveLength(2)
  })

  it('statusProvider 决定组合判定使用的状态', async () => {
    const running = await runTool(
      { ...buildContext(new MemoryAuditSink()), statusProvider: () => 'Running' },
      { tool: 'alarm.query', args: { alarmIds: ['A001'] } }
    )
    const queued = await runTool(
      { ...buildContext(new MemoryAuditSink()), statusProvider: () => 'Queued' },
      { tool: 'alarm.query', args: { alarmIds: ['A001'] } }
    )

    expect(running.ok).toBe(true)
    expect(queued.ok).toBe(false)
  })

  it('入参不符合 inputSchema 时本地拒绝且不出站', async () => {
    const audit = new MemoryAuditSink()
    const ctx: RuntimeContext = {
      ...buildContext(audit),
      registry: new ToolRegistry().register({
        manifest: queryManifest,
        binding: queryBinding,
        validateInput: (value) => {
          const args = value as { alarmIds?: unknown }
          return Array.isArray(args.alarmIds) ? { ok: true } : { ok: false, errors: ['/alarmIds 必须是数组'] }
        },
      }),
    }

    const result = await runTool(ctx, { tool: 'alarm.query', args: {} })

    expect(result).toEqual(expect.objectContaining({ ok: false, code: 'INVALID_ARGUMENT', reason: 'INPUT_SCHEMA_VIOLATION' }))
    expect(calls).toHaveLength(0)
  })

  it('按 binding.request.extract 投影响应体', async () => {
    const audit = new MemoryAuditSink()
    const binding: Binding = {
      tool: 'alarm.query',
      request: { type: 'http', method: 'GET', path: '/api/alert/data/list', extract: { items: '$.data.items' } },
    }
    const ctx: RuntimeContext = {
      ...buildContext(audit),
      registry: new ToolRegistry().register({ manifest: queryManifest, binding }),
    }

    const result = await runTool(ctx, { tool: 'alarm.query', args: { alarmIds: ['A001'] } })

    expect(result.ok).toBe(true)
    expect(result.ok ? result.data : undefined).toEqual({ items: [{ status: 'closed' }, { status: 'closed' }] })
  })

  it('extract 的 [*] 走数组语义', async () => {
    const audit = new MemoryAuditSink()
    const binding: Binding = {
      tool: 'alarm.query',
      request: { type: 'http', method: 'GET', path: '/api/alert/data/list', extract: { states: '$.data.items[*].status' } },
    }
    const ctx: RuntimeContext = {
      ...buildContext(audit),
      registry: new ToolRegistry().register({ manifest: queryManifest, binding }),
    }

    const result = await runTool(ctx, { tool: 'alarm.query', args: { alarmIds: ['A001'] } })

    expect(result.ok ? result.data : undefined).toEqual({ states: ['closed', 'closed'] })
  })

  it('extract 未命中时失败并留下审计，而不是返回空对象', async () => {
    const audit = new MemoryAuditSink()
    const binding: Binding = {
      tool: 'alarm.query',
      request: { type: 'http', method: 'GET', path: '/api/alert/data/list', extract: { items: '$.data.nope' } },
    }
    const ctx: RuntimeContext = {
      ...buildContext(audit),
      registry: new ToolRegistry().register({ manifest: queryManifest, binding }),
    }

    const result = await runTool(ctx, { tool: 'alarm.query', args: { alarmIds: ['A001'] } })

    expect(result).toEqual(expect.objectContaining({ ok: false, code: 'INTERNAL', reason: 'RESPONSE_PROCESSING_FAILED' }))
    expect(audit.all()).toHaveLength(1)
    expect(audit.all()[0].ok).toBe(false)
    expect(audit.all()[0].code).toBe('INTERNAL')
  })

  it('未声明 extract 时返回完整响应体', async () => {
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(audit), { tool: 'alarm.query', args: { alarmIds: ['A001'] } })

    expect(result.ok ? result.data : undefined).toEqual({ code: 0, data: { items: [{ status: 'closed' }, { status: 'closed' }] } })
  })

  it('stepIndex 按调用递增，并带上工具来源', async () => {
    const audit = new MemoryAuditSink()
    let step = 0
    const ctx: RuntimeContext = {
      ...buildContext(audit),
      steps: { next: () => (step += 1) },
      registry: new ToolRegistry().register({
        manifest: queryManifest,
        binding: queryBinding,
        provenance: { capset: 'water-alarm', version: '0.1.0', dir: 'alarm' },
      }),
    }

    await runTool(ctx, { tool: 'alarm.query', args: { alarmIds: ['A001'] } })
    await runTool(ctx, { tool: 'alarm.query', args: { alarmIds: ['A002'] } })

    expect(audit.all().map((event) => event.stepIndex)).toEqual([1, 2])
    expect(audit.all()[0]).toEqual(expect.objectContaining({ purpose: 'unknown', capset: 'water-alarm', capsetVersion: '0.1.0' }))
  })

  it('工具不存在时返回 NOT_FOUND 并留痕', async () => {
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(audit), { tool: 'alarm.nope', args: {} })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('NOT_FOUND')
    expect(audit.all()).toHaveLength(1)
    expect(audit.all()[0].ok).toBe(false)
  })

  it('权限不足时拒绝', async () => {
    const audit = new MemoryAuditSink()
    const context = { ...buildContext(audit), actor: { id: 'u2', permissions: ['alarm:read'] } }
    const result = await runTool(context, { tool: 'alarm.close', args: { items: [{ alarmId: 'A001' }], handleResult: 'fixed' } })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('PERMISSION_DENIED')
  })

  it('空权限时拒绝所有工具且不发起出站请求', async () => {
    const audit = new MemoryAuditSink()
    const context = { ...buildContext(audit), actor: { id: 'u3', permissions: [] } }
    const result = await runTool(context, { tool: 'alarm.query', args: { alarmIds: [] } })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('PERMISSION_DENIED')
    expect(calls).toHaveLength(0)
  })

  it('空结果仍视为成功', async () => {
    listEmpty = true
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(audit), { tool: 'alarm.query', args: { alarmIds: [] } })

    expect(result.ok).toBe(true)
    expect(audit.all()[0].ok).toBe(true)
  })

  it('上游 401 归类为 UPSTREAM_UNAUTHORIZED', async () => {
    listStatus = 401
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(audit), { tool: 'alarm.query', args: { alarmIds: [] } })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('UPSTREAM_UNAUTHORIZED')
    expect(audit.all()[0].httpStatus).toBe(401)
  })

  it('状态不允许时拒绝', async () => {
    const audit = new MemoryAuditSink()
    const context = { ...buildContext(audit), task: { id: 'task-1', status: 'Queued' as const, granularity: 'C3' as const } }
    const result = await runTool(context, { tool: 'alarm.query', args: { alarmIds: [] } })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('PRECONDITION_FAILED')
      expect(result.reason).toBe('STATE_NOT_ALLOWED')
    }
  })

  it('successWhen 不满足时失败', async () => {
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.dispatch',
      args: { items: [{ alarmId: 'A001' }] },
      confirmationToken: 'confirm-1',
      idempotencyKey: 'idem-1',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('SUCCESS_ASSERTION_FAILED')
  })

  it('写操作映射参数并核验通过', async () => {
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.close',
      args: { items: [{ alarmId: 'A001' }, { alarmId: 'A002' }], handleResult: 'fixed' },
      confirmationToken: 'confirm-1',
      idempotencyKey: 'idem-1',
    })

    expect(result.ok).toBe(true)

    const closeCall = calls.find((call) => call.path === '/api/alert/data/close')
    expect(closeCall?.body).toEqual({ ids: ['A001', 'A002'], handleResult: 'fixed' })

    const verifyCall = calls.find((call) => call.path === '/api/alert/data/list')
    expect(verifyCall?.query).toEqual({ ids: ['A001', 'A002'] })
  })

  it('写工具缺少确认凭据时拒绝且不调用 transport', async () => {
    const audit = new MemoryAuditSink()
    const before = calls.length
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.close',
      args: { items: [{ alarmId: 'A001' }], handleResult: 'fixed' },
      idempotencyKey: 'idem-1',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('CONFIRMATION_REQUIRED')
    expect(calls.length).toBe(before)
  })

  it('写工具缺少幂等键时拒绝且不调用 transport', async () => {
    const audit = new MemoryAuditSink()
    const before = calls.length
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.close',
      args: { items: [{ alarmId: 'A001' }], handleResult: 'fixed' },
      confirmationToken: 'confirm-1',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('IDEMPOTENCY_KEY_REQUIRED')
    expect(calls.length).toBe(before)
  })

  it('非 2xx 响应判失败且审计记录 HTTP 状态', async () => {
    closeStatus = 500
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.close',
      args: { items: [{ alarmId: 'A001' }], handleResult: 'fixed' },
      confirmationToken: 'confirm-1',
      idempotencyKey: 'idem-1',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('UPSTREAM_UNAVAILABLE')
    expect(audit.all()[0].httpStatus).toBe(500)
  })

  it('核验不通过时判定失败', async () => {
    const audit = new MemoryAuditSink()
    closedStatus = 'open'
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.close',
      args: { items: [{ alarmId: 'A001' }], handleResult: 'fixed' },
      confirmationToken: 'confirm-1',
      idempotencyKey: 'idem-1',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('PRECONDITION_FAILED')
      expect(result.reason).toBe('VERIFY_ASSERTION_FAILED')
    }
  })
})

describe('mapValue', () => {
  const context = { args: { code: 'X1', items: [{ id: 'A' }, { id: 'B' }] }, actor: { id: 'u1' } }

  it('字面量原样返回', () => {
    expect(mapValue('literal', context)).toBe('literal')
    expect(mapValue(42, context)).toBe(42)
  })

  it('取单值', () => {
    expect(mapValue('$.code', context)).toBe('X1')
  })

  it('展开数组', () => {
    expect(mapValue('$.items[*].id', context)).toEqual(['A', 'B'])
  })

  it('读取上下文变量', () => {
    expect(mapValue('{{ctx.actor.id}}', context)).toBe('u1')
  })
})
