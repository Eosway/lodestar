import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { MemoryAuditSink, ToolRegistry, createAgent, toAgentTool, type RuntimeContext, type Transport } from '../src/index.js'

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
  audit: {},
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
