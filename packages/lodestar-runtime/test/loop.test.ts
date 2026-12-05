import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { MemoryAuditSink, ToolRegistry, createAgent, runTool, toAgentTool, type RuntimeContext, type Transport, type TransportRequest } from '../src/index.js'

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
  ...queryManifest,
  name: 'alarm.close',
  title: '关闭报警',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  reversibility: 'compensatable',
  permissions: ['alarm:read', 'alarm:close'],
  idempotency: { required: true },
  confirmation: { required: true },
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

const queryBinding: Binding = {
  tool: 'alarm.query',
  request: { type: 'http', method: 'GET', path: '/api/alert/data/list' },
}

const closeBinding: Binding = {
  tool: 'alarm.close',
  request: { type: 'http', method: 'POST', path: '/api/alert/data/close' },
}

const transport: Transport = {
  async request() {
    return { status: 200, data: { code: 0, data: { total: 3 } } }
  },
}

function buildContext(permissions: string[]): RuntimeContext {
  const registry = new ToolRegistry().register({ manifest: queryManifest, binding: queryBinding }).register({ manifest: closeManifest, binding: closeBinding })

  return {
    registry,
    transport,
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', permissions },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
  }
}

describe('toAgentTool', () => {
  it('执行成功时返回结构化内容与细节', async () => {
    const ctx = buildContext(['alarm:read'])
    const tool = toAgentTool(ctx.registry.values()[0], ctx)

    const result = await tool.execute('call-1', {})
    expect(result.content[0]).toEqual({ type: 'text', text: JSON.stringify({ code: 0, data: { total: 3 } }) })
    expect(result.details).toMatchObject({ auditId: expect.any(String), elapsedMs: expect.any(Number) })
  })

  it('结果超出预算时返回带标注的截断内容', async () => {
    const rows = Array.from({ length: 500 }, (_, index) => ({ id: index }))
    const ctx = buildContext(['alarm:read'])
    ctx.registry.get('alarm.query')!

    const bulkCtx: RuntimeContext = {
      ...ctx,
      transport: {
        async request() {
          return { status: 200, data: { code: 0, data: { list: rows } } }
        },
      },
    }
    const tool = toAgentTool(bulkCtx.registry.values()[0], bulkCtx)

    const result = await tool.execute('call-bulk', {})
    const text = (result.content[0] as { text: string }).text
    const parsed = JSON.parse(text) as { truncated?: boolean; fields?: unknown[]; data?: { list: unknown[] } }

    expect(parsed.truncated).toBe(true)
    expect(parsed.fields).toEqual([{ field: 'data.list', total: 500, shown: 20 }])
    expect(parsed.data?.list).toHaveLength(20)
    expect(result.details).toMatchObject({ truncated: true })
  })

  it('写工具在循环里拿不到确认令牌，返回 CONFIRMATION_REQUIRED', async () => {
    const ctx = buildContext(['alarm:read', 'alarm:close'])
    const closeTool = ctx.registry.get('alarm.close')!

    await expect(toAgentTool(closeTool, ctx).execute('call-close', {})).rejects.toThrow('CONFIRMATION_REQUIRED')
  })

  it('入参校验失败时把具体字段带给模型', async () => {
    const base = buildContext(['alarm:read'])
    const ctx: RuntimeContext = {
      ...base,
      registry: new ToolRegistry().register({
        manifest: queryManifest,
        binding: queryBinding,
        validateInput: () => ({ ok: false as const, errors: ['/pageSize must be <= 20'] }),
      }),
    }

    await expect(toAgentTool(ctx.registry.values()[0], ctx).execute('call-guard', {})).rejects.toThrow('/pageSize must be <= 20')
  })

  it('被治理拒绝时抛错，交给 pi 作为工具错误处理', async () => {
    const ctx = buildContext(['alarm:read'])
    const closeTool = ctx.registry.get('alarm.close')
    const tool = toAgentTool(closeTool!, ctx)

    await expect(tool.execute('call-2', {})).rejects.toThrow('PERMISSION_DENIED')
  })
})

describe('toAgentTool 合成幂等键', () => {
  // 不需要确认的写工具：确认令牌不在本卡范围，这里只隔离幂等键这一条链。
  const dispatchManifest = { ...closeManifest, name: 'alarm.dispatch', confirmation: undefined } as unknown as ToolManifest
  const dispatchBinding: Binding = {
    tool: 'alarm.dispatch',
    request: { type: 'http', method: 'POST', path: '/api/alert/dispatch' },
  }

  function buildWriteContext(taskId = 'task-9'): { ctx: RuntimeContext; calls: TransportRequest[] } {
    const calls: TransportRequest[] = []
    const ctx: RuntimeContext = {
      registry: new ToolRegistry().register({ manifest: dispatchManifest, binding: dispatchBinding }),
      transport: {
        async request(request) {
          calls.push(request)
          return { status: 200, data: { code: 0 } }
        },
      },
      audit: new MemoryAuditSink(),
      actor: { id: 'u1', permissions: ['alarm:read', 'alarm:close', 'alarm:dispatch'] },
      task: { id: taskId, status: 'Running', granularity: 'C3' },
    }
    return { ctx, calls }
  }

  it('写工具在循环里自动带上合成的键，并作为 idempotency-key 头透传', async () => {
    const { ctx, calls } = buildWriteContext()
    const tool = toAgentTool(ctx.registry.get('alarm.dispatch')!, ctx)

    await tool.execute('call-1', {})

    expect(calls).toHaveLength(1)
    expect(calls[0].headers).toMatchObject({ 'idempotency-key': 'run:task-9:1' })
  })

  it('同一 ctx 内连续两次调用拿到不同的键，序号递增', async () => {
    const { ctx, calls } = buildWriteContext()
    const tool = toAgentTool(ctx.registry.get('alarm.dispatch')!, ctx)

    await tool.execute('call-1', {})
    await tool.execute('call-2', {})

    expect(calls.map((call) => call.headers?.['idempotency-key'])).toEqual(['run:task-9:1', 'run:task-9:2'])
  })

  it('键随 task 走：另一个 ctx 从 1 重新计数', async () => {
    const first = buildWriteContext('task-a')
    const second = buildWriteContext('task-b')

    await toAgentTool(first.ctx.registry.get('alarm.dispatch')!, first.ctx).execute('call-1', {})
    await toAgentTool(second.ctx.registry.get('alarm.dispatch')!, second.ctx).execute('call-1', {})

    expect(first.calls[0].headers?.['idempotency-key']).toBe('run:task-a:1')
    expect(second.calls[0].headers?.['idempotency-key']).toBe('run:task-b:1')
  })

  it('读类不带键：读请求不该凭空多一个出站头', async () => {
    const calls: TransportRequest[] = []
    const ctx: RuntimeContext = {
      registry: new ToolRegistry().register({ manifest: queryManifest, binding: queryBinding }),
      transport: {
        async request(request) {
          calls.push(request)
          return { status: 200, data: { code: 0 } }
        },
      },
      audit: new MemoryAuditSink(),
      actor: { id: 'u1', permissions: ['alarm:read'] },
      task: { id: 'task-9', status: 'Running', granularity: 'C1' },
    }

    await toAgentTool(ctx.registry.get('alarm.query')!, ctx).execute('call-1', {})

    expect(calls).toHaveLength(1)
    // 合成键只为写类存在；读请求带上它等于凭空多一个出站头，还会占掉一个序号。
    expect(calls[0]?.headers?.['idempotency-key']).toBeUndefined()
  })

  it('直接调 runTool 不给键仍被拒：契约没放宽，只是循环自己满足了它', async () => {
    const { ctx, calls } = buildWriteContext()

    const result = await runTool(ctx, { tool: 'alarm.dispatch', args: {} })

    expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'IDEMPOTENCY_KEY_REQUIRED' })
    expect(calls).toHaveLength(0)
  })
})

describe('createAgent', () => {
  const fakeStream = (() => {
    throw new Error('streamFn should not be called during construction')
  }) as unknown as StreamFn

  const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

  it('把注册表中的工具全部挂到 Agent 上', () => {
    const ctx = buildContext(['alarm:read'])
    const agent = createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx })

    const names = agent.state.tools.map((tool) => tool.name)
    expect(names).toEqual(['alarm.query', 'alarm.close'])
  })

  it('系统提示写入状态', () => {
    const ctx = buildContext(['alarm:read'])
    const agent = createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx })

    expect(agent.state.systemPrompt).toContain('航标')
  })
})
