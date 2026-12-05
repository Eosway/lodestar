import { describe, expect, it, beforeEach } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import {
  MemoryAuditSink,
  ToolRegistry,
  confirmationArgsDigest,
  mapValue,
  runTool,
  signConfirmation,
  type RuntimeContext,
  type ToolProvenance,
  type Transport,
  type TransportRequest,
} from '../src/index.js'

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
  audit: { logInput: false },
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
  confirmation: { required: true },
  idempotency: { required: true },
  timeoutMs: 15000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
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

const CONFIRMATION_SECRET = 'test-confirmation-secret'

/**
 * 铸一枚与 `buildContext` 匹配的令牌：`stepIndex` 为 0（`buildContext` 没有 steps 计数器，
 * `runTool` 里的 `ctx.steps?.next() ?? 0` 恒为 0），`exp` 取 60 分钟，而 `now` 固定 1000ms（第 0 分钟）。
 */
function signedToken(
  args: Record<string, unknown>,
  toolName = 'alarm.close',
  overrides: Partial<{ runId: string; stepIndex: number; actorId: string; exp: number }> = {}
): string {
  return signConfirmation(
    {
      runId: 'task-1',
      stepIndex: 0,
      toolName,
      argsHash: confirmationArgsDigest(args),
      actorId: 'u1',
      exp: 60,
      ...overrides,
    },
    CONFIRMATION_SECRET
  )
}

function buildContext(audit: MemoryAuditSink): RuntimeContext {
  return {
    registry: buildRegistry(),
    transport,
    audit,
    actor: { id: 'u1', name: '张三', permissions: ['alarm:read', 'alarm:close', 'alarm:dispatch'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: () => 1000,
    confirmationSecret: CONFIRMATION_SECRET,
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
      confirmationToken: signedToken({ items: [{ alarmId: 'A001' }] }, 'alarm.dispatch'),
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
      confirmationToken: signedToken({ items: [{ alarmId: 'A001' }, { alarmId: 'A002' }], handleResult: 'fixed' }),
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

  it('确认令牌有效时放行到下游', async () => {
    const audit = new MemoryAuditSink()
    const args = { items: [{ alarmId: 'A001' }], handleResult: 'fixed' }
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.close',
      args,
      confirmationToken: signedToken(args),
      idempotencyKey: 'idem-1',
    })

    expect(result.ok).toBe(true)
    expect(calls.some((call) => call.path === '/api/alert/data/close')).toBe(true)
  })

  it('令牌绑定的参数被改过时判 CONFIRMATION_INVALID，且不调用 transport', async () => {
    const audit = new MemoryAuditSink()
    const before = calls.length
    const approved = { items: [{ alarmId: 'A001' }], handleResult: 'fixed' }
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.close',
      // 人批的是 A001，模型改成 A002：令牌里的 argsHash 与这一份对不上。
      args: { items: [{ alarmId: 'A002' }], handleResult: 'fixed' },
      confirmationToken: signedToken(approved),
      idempotencyKey: 'idem-1',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('CONFIRMATION_INVALID')
      expect(result.reason).toBe('CONFIRMATION_TOKEN_ARGS')
    }
    expect(calls.length).toBe(before)
  })

  it('令牌过期判 CONFIRMATION_EXPIRED，且不调用 transport', async () => {
    const audit = new MemoryAuditSink()
    const before = calls.length
    const args = { items: [{ alarmId: 'A001' }], handleResult: 'fixed' }
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.close',
      args,
      // now 固定在第 0 分钟，exp 也取 0 —— 「到了过期时刻即失效」。
      confirmationToken: signedToken(args, 'alarm.close', { exp: 0 }),
      idempotencyKey: 'idem-1',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('CONFIRMATION_EXPIRED')
    expect(calls.length).toBe(before)
  })

  it('替别人签的令牌判 CONFIRMATION_INVALID', async () => {
    const audit = new MemoryAuditSink()
    const args = { items: [{ alarmId: 'A001' }], handleResult: 'fixed' }
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.close',
      args,
      confirmationToken: signedToken(args, 'alarm.close', { actorId: 'u2' }),
      idempotencyKey: 'idem-1',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('CONFIRMATION_INVALID')
      expect(result.reason).toBe('CONFIRMATION_TOKEN_BINDING')
    }
  })

  it('缺密钥时不静默放行：有令牌也按 CONFIRMATION_INVALID 拒绝', async () => {
    const audit = new MemoryAuditSink()
    const before = calls.length
    const args = { items: [{ alarmId: 'A001' }], handleResult: 'fixed' }
    const context = { ...buildContext(audit), confirmationSecret: undefined }
    const result = await runTool(context, {
      tool: 'alarm.close',
      args,
      confirmationToken: signedToken(args),
      idempotencyKey: 'idem-1',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('CONFIRMATION_INVALID')
      expect(result.reason).toBe('CONFIRMATION_SECRET_MISSING')
    }
    expect(calls.length).toBe(before)
  })

  it('写工具缺少幂等键时拒绝且不调用 transport', async () => {
    const audit = new MemoryAuditSink()
    const before = calls.length
    const result = await runTool(buildContext(audit), {
      tool: 'alarm.close',
      args: { items: [{ alarmId: 'A001' }], handleResult: 'fixed' },
      confirmationToken: signedToken({ items: [{ alarmId: 'A001' }], handleResult: 'fixed' }),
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
      confirmationToken: signedToken({ items: [{ alarmId: 'A001' }], handleResult: 'fixed' }),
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
      confirmationToken: signedToken({ items: [{ alarmId: 'A001' }], handleResult: 'fixed' }),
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

/** 审计载荷采样的专用夹具：一个只读工具 + 一个会被 header/body 校验的传输层。 */
function samplerContext(
  audit: MemoryAuditSink,
  policy: Record<string, unknown>,
  transportImpl: Transport,
  requestExtra: Record<string, unknown> = {},
  registered: {
    name?: string
    manifestExtra?: Record<string, unknown>
    provenance?: ToolProvenance
  } = {}
): RuntimeContext {
  const name = registered.name ?? 'alarm.sample'
  const manifest = {
    ...queryManifest,
    name,
    audit: policy,
    ...registered.manifestExtra,
  } as unknown as ToolManifest

  const binding: Binding = {
    tool: name,
    request: { type: 'http', method: 'POST', path: '/api/sample', headers: { 'x-api-key': '$.apiKey' }, body: { payload: '$.payload' }, ...requestExtra },
  }

  return {
    registry: new ToolRegistry().register({ manifest, binding, provenance: registered.provenance }),
    transport: transportImpl,
    audit,
    actor: { id: 'u1', name: '张三', permissions: ['alarm:read'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: () => 1000,
    confirmationSecret: CONFIRMATION_SECRET,
  }
}

const sampleResponse = { code: 0, data: { items: [{ status: 'closed' }] }, token: 'resp-secret-1' }

function sampleTransport(sink: TransportRequest[]): Transport {
  return {
    async request(request) {
      sink.push(request)
      return { status: 200, data: sampleResponse }
    },
  }
}

describe('runTool 的审计载荷采样', () => {
  it('运行期缺省不记：绕过装载期闸门直接注册空 audit 时，也只落哈希', async () => {
    // 装载期已要求读工具显式写 `logInput`（schema，`false` 合法）；这里测的是运行期兜底：
    // 手工 register 一份 `audit: {}` 的 manifest 时，采样仍然是「不记」，不因为缺字段就默认全记。
    const audit = new MemoryAuditSink()
    await runTool(samplerContext(audit, {}, sampleTransport([])), { tool: 'alarm.sample', args: { apiKey: 'k', payload: { a: 1 } } })

    const [event] = audit.all()
    expect('input' in event).toBe(false)
    expect('output' in event).toBe(false)
  })

  it('logInput: true 落脱敏入参，原文秘密不出现在事件里', async () => {
    const audit = new MemoryAuditSink()
    const result = await runTool(samplerContext(audit, { logInput: true }, sampleTransport([])), {
      tool: 'alarm.sample',
      args: {
        apiKey: 'sk-live-args',
        payload: { account: 'alice', access_token: 'sk-live-nested', phone: '13812345678' },
      },
    })

    expect(result.ok).toBe(true)
    const [event] = audit.all()
    expect(event.input).toEqual({
      value: { apiKey: '***', payload: { account: 'alice', access_token: '***', phone: '138****5678' } },
      truncated: false,
    })

    const serialized = JSON.stringify(event)
    expect(serialized).not.toContain('sk-live-args')
    expect(serialized).not.toContain('sk-live-nested')
  })

  it("logOutput: 'summary' 只落顶层键与字节数，不保留值", async () => {
    const audit = new MemoryAuditSink()
    await runTool(samplerContext(audit, { logOutput: 'summary' }, sampleTransport([])), { tool: 'alarm.sample', args: { payload: {} } })

    const [event] = audit.all()
    expect(event.output).toEqual({
      mode: 'summary',
      // `keysTruncated` 是「键名有没有被上限截过」的显式标记，不靠长度去猜。
      value: { keys: ['code', 'data', 'token'], bytes: Buffer.byteLength(JSON.stringify(sampleResponse), 'utf8'), keysTruncated: false },
      truncated: false,
    })
    expect(JSON.stringify(event.output)).not.toContain('closed')
  })

  it.each([
    [
      '环引用',
      (): unknown => {
        const circular: Record<string, unknown> = { code: 0 }
        circular.self = circular
        return circular
      },
    ],
    ['BigInt', (): unknown => ({ code: 0, big: 1n })],
  ])("logOutput: 'summary' 的摘要在算不出来时（%s）也落审计：只丢载荷，不整条消失", async (_label, makeData) => {
    const audit = new MemoryAuditSink()
    const transport: Transport = {
      async request() {
        return { status: 200, data: makeData() }
      },
    }

    const result = await runTool(samplerContext(audit, { logOutput: 'summary' }, transport), { tool: 'alarm.sample', args: { payload: {} } })

    // 调用本身成功；审计行仍在，只是没有 output（退化成「只落哈希」）。
    expect(result.ok).toBe(true)
    expect(audit.all()).toHaveLength(1)
    const [event] = audit.all()
    expect(event.reason).toBe('redact_failed')
    expect('output' in event).toBe(false)
    expect(event.inputHash).toMatch(/^[0-9a-f]{8}$/)
  })

  it('logOutput: true 落脱敏后的原始响应体（extract 之前）', async () => {
    const audit = new MemoryAuditSink()
    const result = await runTool(samplerContext(audit, { logOutput: true }, sampleTransport([])), { tool: 'alarm.sample', args: { payload: {} } })

    expect(result.ok).toBe(true)
    const [event] = audit.all()
    expect(event.output).toEqual({
      mode: 'full',
      value: { code: 0, data: { items: [{ status: 'closed' }] }, token: '***' },
      truncated: false,
    })
    // 落的是 extract 之前的响应体：extract 之后的 data 不进审计
    expect(JSON.stringify(event.output)).not.toContain('resp-secret-1')
  })

  it('出站请求带凭据，但入参采样只看模型给的 args', async () => {
    const calls: TransportRequest[] = []
    const audit = new MemoryAuditSink()
    await runTool(samplerContext(audit, { logInput: true }, sampleTransport(calls)), {
      tool: 'alarm.sample',
      args: { apiKey: 'sk-live-header', payload: { a: 1 } },
    })

    // 出站确实带了凭据（证明「没落」不是因为没发）
    expect(calls[0]?.headers).toEqual({ 'x-api-key': 'sk-live-header' })
    expect(JSON.stringify(audit.all()[0])).not.toContain('sk-live-header')
  })

  it('脱敏失败时仍然写审计，reason 追加 redact_failed', async () => {
    const audit = new MemoryAuditSink()
    const hostile = {
      toJSON: () => {
        throw new Error('boom')
      },
    }
    const result = await runTool(samplerContext(audit, { logInput: true }, sampleTransport([])), { tool: 'alarm.sample', args: { payload: hostile } })

    expect(result.ok).toBe(true)
    expect(audit.all()).toHaveLength(1)
    const [event] = audit.all()
    expect(event.reason).toBe('redact_failed')
    expect('input' in event).toBe(false)
    expect(event.inputHash).toMatch(/^[0-9a-f]{8}$/)
  })

  it('successWhen 不成立时也落输出载荷：看得到后端回了什么', async () => {
    const audit = new MemoryAuditSink()
    const backendError = { code: 10086, error: 'alarm not found', requestId: 'req-1' }
    const transport: Transport = {
      async request() {
        return { status: 200, data: backendError }
      },
    }

    const result = await runTool(samplerContext(audit, { logOutput: true }, transport, { successWhen: { path: '$.code', equals: 0 } }), {
      tool: 'alarm.sample',
      args: { payload: { alarmId: 'A001' } },
    })

    expect(result.ok).toBe(false)
    const [event] = audit.all()
    expect(event.ok).toBe(false)
    expect(event.code).toBe('PRECONDITION_FAILED')
    expect(event.output).toEqual({ mode: 'full', value: backendError, truncated: false })
    expect(JSON.stringify(event.output)).toContain('alarm not found')
  })

  it('HTTP 4xx 时也落输出载荷，并按 summary 收窄', async () => {
    const audit = new MemoryAuditSink()
    const transport: Transport = {
      async request() {
        return { status: 502, data: { message: 'upstream gone', trace: 'x'.repeat(32) } }
      },
    }

    await runTool(samplerContext(audit, { logOutput: 'summary' }, transport), { tool: 'alarm.sample', args: { payload: {} } })

    const [event] = audit.all()
    expect(event.ok).toBe(false)
    expect(event.httpStatus).toBe(502)
    expect(event.output).toEqual({
      mode: 'summary',
      value: {
        keys: ['message', 'trace'],
        bytes: Buffer.byteLength(JSON.stringify({ message: 'upstream gone', trace: 'x'.repeat(32) }), 'utf8'),
        keysTruncated: false,
      },
      truncated: false,
    })
    expect(JSON.stringify(event.output)).not.toContain('upstream gone')
  })

  it('载荷超限时 truncated 为 true，value 退化成带截断后缀的字符串', async () => {
    const audit = new MemoryAuditSink()

    await runTool(samplerContext(audit, { logInput: true, logOutput: true }, sampleTransport([])), {
      tool: 'alarm.sample',
      args: { payload: { blob: 'y'.repeat(9000) } },
    })

    const [event] = audit.all()
    expect(event.input?.truncated).toBe(true)
    expect(typeof event.input?.value).toBe('string')
    expect(String(event.input?.value)).toMatch(/…（截断）$/)
    // 输出侧同一套规则：响应体本身不大，没被截断
    expect(event.output?.truncated).toBe(false)
  })

  it('被步数闸门拦下的调用记真实归属（R2），结果仍记为未执行', async () => {
    const audit = new MemoryAuditSink()
    let step = 0
    const ctx: RuntimeContext = {
      ...samplerContext(
        audit,
        { logInput: true },
        sampleTransport([]),
        {},
        {
          name: 'alarm.high',
          manifestExtra: { riskLevel: 'R2' },
          provenance: { capset: 'capset-water', version: '1.2.0', dir: '/capsets/capset-water' },
        }
      ),
      steps: { next: () => (step += 1) },
      maxToolCalls: 0,
    }

    const result = await runTool(ctx, { tool: 'alarm.high', args: { apiKey: 'sk-live-gated', payload: { alarmId: 'A001' } } })

    expect(result).toEqual(expect.objectContaining({ ok: false, code: 'STEP_LIMIT', reason: 'TOOL_CALL_LIMIT_EXCEEDED' }))
    const [event] = audit.all()
    // 归属看「它想调什么」：名字、风险等级、能力集都取真实句柄，不能因为没执行就降级成 R0
    expect(event.tool).toBe('alarm.high')
    expect(event.riskLevel).toBe('R2')
    expect(event.capset).toBe('capset-water')
    expect(event.capsetVersion).toBe('1.2.0')
    // 结果看「发生了什么」：一步都没走，所以没有 HTTP 状态、没有输出
    expect(event.code).toBe('STEP_LIMIT')
    expect(event.httpStatus).toBeUndefined()
    expect(event.output).toBeUndefined()
    expect(event.details).toEqual({ max: 0, stepIndex: 1 })
    // 采样仍按 manifest 的 logInput：看得到它原本想传什么
    expect(event.input).toEqual({ value: { apiKey: '***', payload: { alarmId: 'A001' } }, truncated: false })
    expect(JSON.stringify(audit.all())).not.toContain('sk-live-gated')
  })

  it('被闸门拦下且工具名不在注册表时，句柄派生列留空、名字进 details', async () => {
    const audit = new MemoryAuditSink()
    let step = 0
    const ctx: RuntimeContext = {
      ...samplerContext(audit, { logInput: true }, sampleTransport([])),
      steps: { next: () => (step += 1) },
      maxToolCalls: 0,
    }

    await runTool(ctx, { tool: 'alarm.ghost', args: { alarmId: 'A001' } })

    const [event] = audit.all()
    expect(event.tool).toBe('alarm.ghost')
    // 未知工具名没有清单可读：风险等级留空，不能顶成 R0（R0 是判定结果，不是默认值）。
    expect(event.riskLevel).toBeUndefined()
    expect(event.capset).toBeUndefined()
    expect(event.details).toEqual({ max: 0, stepIndex: 1, blockedTool: 'alarm.ghost' })
    expect(event.input).toBeUndefined()
  })
})
