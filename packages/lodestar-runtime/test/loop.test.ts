import { Agent, type AgentOptions, type StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import type { Item } from '@eosway/lodestar-spec'

import {
  EventTranslator,
  MemoryAuditSink,
  ToolRegistry,
  createAgent,
  runTool,
  toAgentTool,
  type ConfirmationReply,
  type HistoryTurn,
  type RuntimeContext,
  type Transport,
  type TransportRequest,
} from '../src/index.js'

/**
 * 记录 createAgent 交给 pi 的 initialState：这是唯一能观察到「没写 messages 字段」的接缝。
 * 包一层真 Agent（不是替身），其余行为与生产一致。
 */
const recorded = vi.hoisted(() => ({ initialStates: [] as (AgentOptions['initialState'] | undefined)[] }))

vi.mock('@earendil-works/pi-agent-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-agent-core')>()
  class RecordingAgent extends actual.Agent {
    constructor(options: AgentOptions) {
      recorded.initialStates.push(options.initialState)
      super(options)
    }
  }
  return { ...actual, Agent: RecordingAgent }
})

const fakeStream = (() => {
  throw new Error('streamFn should not be called during construction')
}) as unknown as StreamFn

const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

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
  it('returns structured content and details on success', async () => {
    const ctx = buildContext(['alarm:read'])
    const tool = toAgentTool(ctx.registry.values()[0], ctx)

    const result = await tool.execute('call-1', {})
    expect(result.content[0]).toEqual({ type: 'text', text: JSON.stringify({ code: 0, data: { total: 3 } }) })
    expect(result.details).toMatchObject({ auditId: expect.any(String), elapsedMs: expect.any(Number) })
  })

  it('returns annotated truncated content when the result exceeds the budget', async () => {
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

  it('a write tool in the loop without a confirmation token returns CONFIRMATION_REQUIRED', async () => {
    const ctx = buildContext(['alarm:read', 'alarm:close'])
    const closeTool = ctx.registry.get('alarm.close')!

    // 失败是「工具跑完了」，走返回值而不是抛错：抛错会让 pi 用 createErrorToolResult 只留文本、丢掉 details。
    const result = await toAgentTool(closeTool, ctx).execute('call-close', {})
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('CONFIRMATION_REQUIRED')
  })

  it('carries the offending field back to the model when input validation fails', async () => {
    const base = buildContext(['alarm:read'])
    const ctx: RuntimeContext = {
      ...base,
      registry: new ToolRegistry().register({
        manifest: queryManifest,
        binding: queryBinding,
        validateInput: () => ({ ok: false as const, errors: ['/pageSize must be <= 20'] }),
      }),
    }

    const result = await toAgentTool(ctx.registry.values()[0], ctx).execute('call-guard', {})
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('/pageSize must be <= 20')
  })

  it('marks a denied call as a tool error and lets pi handle it', async () => {
    const ctx = buildContext(['alarm:read'])
    const closeTool = ctx.registry.get('alarm.close')
    const tool = toAgentTool(closeTool!, ctx)

    const result = await tool.execute('call-2', {})
    expect(result.isError).toBe(true)
    expect((result.content[0] as { text: string }).text).toContain('PERMISSION_DENIED')
  })

  describe('failure results keep the confirmation wait', () => {
    /** 可控时钟：gate 答复时把钟往前推 `advanceMs`，这样 `waitMs` 是可断言的确定值。 */
    function gatedContext(reply: ConfirmationReply, advanceMs = 30): RuntimeContext {
      let clock = 1_000_000
      return {
        ...buildContext(['alarm:read', 'alarm:close']),
        now: () => clock,
        confirmationSecret: 'loop-test-secret',
        confirmation: {
          async request() {
            clock += advanceMs
            return reply
          },
        },
      }
    }

    const cases: ReadonlyArray<readonly [string, ConfirmationReply, string]> = [
      ['rejected', { kind: 'rejected' }, 'CONFIRMATION_REJECTED'],
      ['cancelled', { kind: 'cancelled' }, 'CONFIRMATION_CANCELLED'],
      ['expired', { kind: 'expired' }, 'CONFIRMATION_EXPIRED'],
    ]

    it.each(cases)('%s keeps waitMs on the failure result, so tool.end can report the wait', async (_label, reply, code) => {
      const ctx = gatedContext(reply)
      const result = await toAgentTool(ctx.registry.get('alarm.close')!, ctx).execute('call-wait', {})

      expect(result.isError).toBe(true)
      expect((result.content[0] as { text: string }).text).toContain(code)
      // 这条是缺陷的靶心：抛错时 `details` 被 pi 换掉，`waitMs` 只能报 0。
      expect(result.details).toMatchObject({ waitMs: 30 })
      // 失败臂也带 `elapsedMs`：闸门之后立刻失败，所以是 0（不是「进门到现在」的 30）。
      expect(result.details).toMatchObject({ elapsedMs: 0 })

      // 再看事件层：pi 把返回的 result 原样放进 `tool_execution_end`，翻译层必须把它读出来。
      // `durationMs: 2400` 是 pi 的墙钟（含人停留的 30 + 其它开销的模拟值）：事件里必须是工具耗时 0，
      // 而不是这个数——否则同一个字段在成功与失败两条路径上变成两个意思。
      const translator = new EventTranslator({ runId: 'run-1', now: () => new Date('2026-12-07T04:00:00.000Z') })
      const [end] = translator.translate({
        type: 'tool_execution_end',
        toolCallId: 'call-wait',
        toolName: 'alarm.close',
        isError: result.isError === true,
        durationMs: 2400,
        result,
      } as never)
      expect(end?.payload).toMatchObject({ ok: false, waitMs: 30, elapsedMs: 0 })
    })
  })

  describe('failed calls report the tool time, not the wall clock', () => {
    /**
     * 两次出站（写 + 核验）都推进可控时钟，`elapsedMs` 就是这两段之和；
     * pi 的 `durationMs` 故意给一个大数（2400），用来区分「工具耗时」与「墙钟」。
     */
    it('keeps the outbound plus verify time when the post-write check fails', async () => {
      const verifiedManifest = {
        ...closeManifest,
        name: 'alarm.dispatch',
        confirmation: undefined,
      } as unknown as ToolManifest
      const verifiedBinding: Binding = {
        tool: 'alarm.dispatch',
        request: {
          type: 'http',
          method: 'POST',
          path: '/api/alert/dispatch',
          successWhen: { path: '$.code', equals: 0 },
        },
        verify: { tool: 'alarm.query', args: {}, expect: { path: '$.data.status', equals: 'closed' } },
      }

      let clock = 1_000_000
      const ctx: RuntimeContext = {
        ...buildContext(['alarm:read', 'alarm:close']),
        registry: new ToolRegistry()
          .register({ manifest: queryManifest, binding: queryBinding })
          .register({ manifest: verifiedManifest, binding: verifiedBinding }),
        now: () => clock,
        transport: {
          async request(request: TransportRequest) {
            const isVerify = request.path === '/api/alert/data/list'
            clock += isVerify ? 3 : 5
            return isVerify ? { status: 200, data: { code: 0, data: { status: 'open' } } } : { status: 200, data: { code: 0 } }
          },
        },
      }

      const result = await toAgentTool(ctx.registry.get('alarm.dispatch')!, ctx).execute('call-verify', {})

      expect(result.isError).toBe(true)
      expect((result.content[0] as { text: string }).text).toContain('VERIFY_ASSERTION_FAILED')
      expect(result.details).toMatchObject({ elapsedMs: 8, waitMs: 0 })

      const translator = new EventTranslator({ runId: 'run-1', now: () => new Date('2026-12-07T04:00:00.000Z') })
      const [end] = translator.translate({
        type: 'tool_execution_end',
        toolCallId: 'call-verify',
        toolName: 'alarm.dispatch',
        isError: true,
        durationMs: 2400,
        result,
      } as never)
      expect(end?.payload).toMatchObject({ ok: false, elapsedMs: 8, waitMs: 0 })
    })

    it('reports zero elapsed time when the call was blocked before it could leave', async () => {
      let clock = 1_000_000
      let step = 0
      const ctx: RuntimeContext = {
        ...buildContext(['alarm:read']),
        now: () => clock,
        steps: { next: () => (step += 1) },
        maxToolCalls: 1,
      }
      const tool = toAgentTool(ctx.registry.get('alarm.query')!, ctx)

      await tool.execute('call-1', {})
      clock += 900 // 模型在两次工具调用之间想了 900ms：那是墙钟，不属于任何一次工具执行。
      const blocked = await tool.execute('call-2', {})

      expect(blocked.isError).toBe(true)
      expect((blocked.content[0] as { text: string }).text).toContain('TOOL_CALL_LIMIT_EXCEEDED')
      expect(blocked.details).toMatchObject({ elapsedMs: 0, waitMs: 0 })

      const translator = new EventTranslator({ runId: 'run-1', now: () => new Date('2026-12-07T04:00:00.000Z') })
      const [end] = translator.translate({
        type: 'tool_execution_end',
        toolCallId: 'call-2',
        toolName: 'alarm.query',
        isError: true,
        durationMs: 900,
        result: blocked,
      } as never)
      expect(end?.payload).toMatchObject({ ok: false, elapsedMs: 0, waitMs: 0 })
    })
  })
})

describe('toAgentTool synthesized idempotency keys', () => {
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

  it('write tools in the loop carry the synthesized key through as the idempotency-key header', async () => {
    const { ctx, calls } = buildWriteContext()
    const tool = toAgentTool(ctx.registry.get('alarm.dispatch')!, ctx)

    await tool.execute('call-1', {})

    expect(calls).toHaveLength(1)
    expect(calls[0].headers).toMatchObject({ 'idempotency-key': 'run:task-9:1' })
  })

  it('two calls in the same ctx get different keys with an increasing sequence', async () => {
    const { ctx, calls } = buildWriteContext()
    const tool = toAgentTool(ctx.registry.get('alarm.dispatch')!, ctx)

    await tool.execute('call-1', {})
    await tool.execute('call-2', {})

    expect(calls.map((call) => call.headers?.['idempotency-key'])).toEqual(['run:task-9:1', 'run:task-9:2'])
  })

  it('keys follow the task: another ctx counts from 1 again', async () => {
    const first = buildWriteContext('task-a')
    const second = buildWriteContext('task-b')

    await toAgentTool(first.ctx.registry.get('alarm.dispatch')!, first.ctx).execute('call-1', {})
    await toAgentTool(second.ctx.registry.get('alarm.dispatch')!, second.ctx).execute('call-1', {})

    expect(first.calls[0].headers?.['idempotency-key']).toBe('run:task-a:1')
    expect(second.calls[0].headers?.['idempotency-key']).toBe('run:task-b:1')
  })

  it('read kinds carry no key: a read request should not grow an outbound header', async () => {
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

  it('calling runTool directly without a key is still rejected: the contract did not loosen, the loop just satisfies it', async () => {
    const { ctx, calls } = buildWriteContext()

    const result = await runTool(ctx, { tool: 'alarm.dispatch', args: {} })

    expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'IDEMPOTENCY_KEY_REQUIRED' })
    expect(calls).toHaveLength(0)
  })
})

describe('createAgent', () => {
  beforeEach(() => {
    recorded.initialStates.length = 0
  })

  it('attaches every registry tool to the agent', () => {
    const ctx = buildContext(['alarm:read'])
    const agent = createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx })

    const names = agent.state.tools.map((tool) => tool.name)
    expect(names).toEqual(['alarm.query', 'alarm.close'])
  })

  it('writes the system prompt into state', () => {
    const ctx = buildContext(['alarm:read'])
    const agent = createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx })

    expect(agent.state.systemPrompt).toContain('航标')
  })

  it('hands pi exactly the fields it handed it before history existed, byte for byte', () => {
    const ctx = buildContext(['alarm:read'])
    createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx })

    const [initialState] = recorded.initialStates
    // 「没传 messages」是结构事实，不是取值事实：空数组也是传了，两者的等价性没有文档保证。
    expect(Object.hasOwn(initialState as object, 'messages')).toBe(false)
    expect(Object.keys(initialState as object)).toEqual(['systemPrompt', 'model', 'tools'])

    const today = { systemPrompt: '你是航标', model: fakeModel, tools: ctx.registry.values().map((tool) => toAgentTool(tool, ctx)) }
    expect(JSON.stringify(initialState)).toBe(JSON.stringify(today))
  })

  it('sends the system prompt and the new message, and nothing else, on a history-free run', async () => {
    const ctx = buildContext(['alarm:read'])
    const messages = await firstRequest({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx })

    expect(messages.map((message) => message.role)).toEqual(['system', 'user'])
  })
})

describe('createAgent with thinking level', () => {
  beforeEach(() => {
    recorded.initialStates.length = 0
  })

  it('writes no thinkingLevel key when none is given, so pi keeps its own default', () => {
    const ctx = buildContext(['alarm:read'])
    const agent = createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx })

    const [initialState] = recorded.initialStates
    // 缺省是结构事实：pi 读 `initialState?.thinkingLevel ?? "off"`，写 `undefined` 与不写走同一分支，取值断言分辨不出来。
    expect(Object.hasOwn(initialState as object, 'thinkingLevel')).toBe(false)
    expect(agent.state.thinkingLevel).toBe('off')
  })

  it('hands the requested thinking level to pi', () => {
    const ctx = buildContext(['alarm:read'])
    const agent = createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx, thinkingLevel: 'low' })

    const [initialState] = recorded.initialStates
    expect((initialState as { thinkingLevel?: string }).thinkingLevel).toBe('low')
    expect(agent.state.thinkingLevel).toBe('low')
  })
})

describe('createAgent with items', () => {
  const items: Item[] = [
    { ...itemFixture(0, 'system', { content: '条目里的提示词' }), run_id: null },
    { ...itemFixture(1, 'message', { content: '查一号阀房' }), role: 'user' },
  ]

  beforeEach(() => {
    recorded.initialStates.length = 0
  })

  it('writes the projected transcript and the routes table into the initial state', () => {
    const ctx = buildContext(['alarm:read'])
    const agent = createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx, initialItems: items, routes: 'ROUTES' })

    expect(agent.state.messages.map((message) => message.role)).toEqual(['system', 'user'])
    expect(agent.state.messages[0]).toStrictEqual({ role: 'system', content: '条目里的提示词\n\nROUTES', timestamp: 0 })
  })

  it('throws context_overflow instead of handing the model a context it cannot afford', () => {
    const ctx = buildContext(['alarm:read'])
    const huge: Item[] = [
      { ...itemFixture(0, 'system', { content: '条目里的提示词' }), run_id: null },
      { ...itemFixture(1, 'message', { content: 'x'.repeat(9000) }), role: 'user' },
    ]

    expect(() => createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx, initialItems: huge })).toThrow(
      new RangeError('context_overflow')
    )
  })
})

/** 一条只填必需列的条目：组装只读 type/role/seq/payload/created_at/approval_status/call_id。 */
function itemFixture(seq: number, type: Item['type'], payload: Item['payload']): Item {
  return {
    id: `it-${seq}`,
    conversation_id: 'c1',
    run_id: 'run-1',
    seq,
    type,
    role: null,
    call_id: null,
    payload,
    created_at: 1_700_000_000_000 + seq,
    completed_at: null,
    approval_status: null,
    approval_expires_at: null,
    approval_decided_at: null,
    approval_decided_by: null,
  }
}

/**
 * 取第一份真正发给模型的上下文：streamFn 记录后立刻抛错，测试不模拟网络。
 * 这是「历史确实进了请求」与「转录形状」之间唯一可信的接缝——`agent.state` 只说明状态，不说明载荷。
 */
async function firstRequest(options: Parameters<typeof createAgent>[0]): Promise<{ role: string; content: unknown }[]> {
  const contexts: { messages: { role: string; content: unknown }[] }[] = []
  const recorder = ((_model: unknown, context: { messages: { role: string; content: unknown }[] }) => {
    contexts.push(context)
    throw new Error('captured: this test does not model the network')
  }) as unknown as StreamFn

  const agent = createAgent({ ...options, streamFn: recorder })
  await agent.prompt('查一下一号阀房').catch(() => undefined)

  expect(contexts).not.toHaveLength(0)
  return contexts[0]!.messages
}

describe('createAgent with history', () => {
  beforeEach(() => {
    recorded.initialStates.length = 0
  })

  const turns: readonly HistoryTurn[] = [{ userText: '查一号阀房', steps: [{ tool: 'pipe.searchDevices', outcome: 'ok' }], terminal: 'completed' }]

  function textOf(message: unknown): string {
    const content = (message as { content: string | { text: string }[] }).content
    if (typeof content === 'string') return content
    return content.map((block) => block.text).join('')
  }

  it('seeds the transcript with the system prompt first and then the history as text', () => {
    const ctx = buildContext(['alarm:read'])
    const agent = createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx, history: { turns, maxBytes: 4096 } })

    const messages = agent.state.messages
    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant'])
    expect(messages[0]).toMatchObject({ role: 'system', content: '你是航标' })
    expect(agent.state.systemPrompt).toContain('航标')
    expect(agent.state.tools.map((tool) => tool.name)).toEqual(['alarm.query', 'alarm.close'])
    expect(textOf(messages[1])).toBe('第 1 轮，用户说：查一号阀房')
    expect(textOf(messages[2])).toContain('pipe.searchDevices')
    expect(textOf(messages[2])).toContain('回答是：completed')
  })

  it('passes the history through pi initialState.messages', () => {
    const ctx = buildContext(['alarm:read'])
    createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx, history: { turns, maxBytes: 4096 } })

    const [initialState] = recorded.initialStates
    expect(Object.hasOwn(initialState as object, 'messages')).toBe(true)
    expect((initialState as { messages: readonly unknown[] }).messages).toHaveLength(2)
  })

  it('refuses an empty history: "no history" is expressed by omitting it', () => {
    const ctx = buildContext(['alarm:read'])

    expect(() => createAgent({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx, history: { turns: [], maxBytes: 4096 } })).toThrow(
      'history must carry at least one turn'
    )
  })

  it('sends the history to the model ahead of the new message, system prompt still first', async () => {
    const ctx = buildContext(['alarm:read'])
    const messages = await firstRequest({ streamFn: fakeStream, model: fakeModel, systemPrompt: '你是航标', ctx, history: { turns, maxBytes: 4096 } })

    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(messages[0]?.content).toContain('你是航标')
    expect(textOf(messages[1])).toBe('第 1 轮，用户说：查一号阀房')
    expect(textOf(messages[2])).toContain('回答是：completed')
    expect(textOf(messages[3])).toBe('查一下一号阀房')
  })
})

/**
 * pi 对 initialState 的实测语义（1.8.0）：注释说「systemPrompt 与 tools 成为首条 system 消息，
 * 除非 messages 已以 system 开头」。这里不转述注释，直接构造最小 Agent 断言转录形状。
 */
describe('pi initial state semantics measured', () => {
  function seed(options: ConstructorParameters<typeof Agent>[0]['initialState']): Agent {
    return new Agent({ initialState: options, streamFn: fakeStream })
  }

  it('turns systemPrompt into the leading system message when messages is absent', () => {
    const agent = seed({ systemPrompt: '你是航标', model: fakeModel, tools: [] })

    expect(agent.state.messages).toHaveLength(1)
    expect(agent.state.messages[0]).toMatchObject({ role: 'system', content: '你是航标' })
  })

  it('also turns systemPrompt into the leading system message when messages is an empty array', () => {
    const absent = seed({ systemPrompt: '你是航标', model: fakeModel, tools: [] })
    const empty = seed({ systemPrompt: '你是航标', model: fakeModel, tools: [], messages: [] })

    // 实测：两者转录逐字节相同。等价性出自实现细节，本仓不依赖它，注入与否只看「有没有 history」。
    expect(JSON.stringify(empty.state.messages)).toBe(JSON.stringify(absent.state.messages))
  })

  it('leaves the transcript alone when messages already starts with a system message', () => {
    const agent = seed({ systemPrompt: '被忽略的提示', model: fakeModel, tools: [], messages: [{ role: 'system', content: '自带的系统消息', timestamp: 0 }] })

    expect(agent.state.messages).toHaveLength(1)
    expect(agent.state.messages[0]).toMatchObject({ content: '自带的系统消息' })
    expect(agent.state.systemPrompt).toBe('自带的系统消息')
  })
})
