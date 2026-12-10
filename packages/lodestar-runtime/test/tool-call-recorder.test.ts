import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { MemoryAuditSink, ToolRegistry, toAgentTool, type RuntimeContext, type ToolCallRecorder, type Transport } from '../src/index.js'

const manifest = {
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

const binding: Binding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

interface RecordedCall {
  readonly toolCallId: string
  readonly toolName: string
  readonly argumentsJson: string
}

/** 记录调用参数，并把「记录」这件事本身按发生顺序记进共享的 `order`。 */
function spyRecorder(order: string[]): ToolCallRecorder & { readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  return {
    calls,
    recordToolCall(toolCallId, toolName, argumentsJson) {
      order.push(`call:${toolCallId}`)
      calls.push({ toolCallId, toolName, argumentsJson })
    },
  }
}

function buildContext(transport: Transport, recorder?: ToolCallRecorder): RuntimeContext {
  return {
    registry: new ToolRegistry().register({ manifest, binding }),
    transport,
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', permissions: ['alarm:read'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    ...(recorder === undefined ? {} : { toolCallRecorder: recorder }),
  }
}

/** 出站请求也是一次「执行」：把它也记进同一串，才看得出记录发生在执行之前。 */
function orderedTransport(order: string[], data: unknown, failure?: Error): Transport {
  return {
    request: async () => {
      order.push('transport')
      if (failure !== undefined) throw failure
      return { status: 200, data }
    },
  }
}

const ARGS = { room: '一号阀房', limit: 2, nested: { deep: [true, null] } }

describe('tool call channel', () => {
  it('hands the call to the host before the tool runs, with parseable arguments that equal what the tool got', async () => {
    const order: string[] = []
    const recorder = spyRecorder(order)
    const ctx = buildContext(orderedTransport(order, { code: 0, data: { total: 0 } }), recorder)
    const tool = toAgentTool(ctx.registry.values()[0], ctx)

    await tool.execute('call-1', ARGS)

    // 顺序即证据：记录先于出站，所以条目一定早于它的 output。
    expect(order).toEqual(['call:call-1', 'transport'])
    expect(recorder.calls).toHaveLength(1)
    expect(recorder.calls[0]?.toolCallId).toBe('call-1')
    expect(recorder.calls[0]?.toolName).toBe('alarm.query')
    // `argumentsJson` 必须能解析回原对象：它不是调试字符串，是要落库的事实。
    expect(JSON.parse(recorder.calls[0]?.argumentsJson ?? '')).toStrictEqual(ARGS)
  })

  it('keeps the recorded order equal to the execution order across several calls', async () => {
    const order: string[] = []
    const recorder = spyRecorder(order)
    const ctx = buildContext(orderedTransport(order, { code: 0, data: {} }), recorder)
    const tool = toAgentTool(ctx.registry.values()[0], ctx)

    await tool.execute('call-1', { n: 1 })
    await tool.execute('call-2', { n: 2 })
    await tool.execute('call-3', { n: 3 })

    expect(order).toEqual(['call:call-1', 'transport', 'call:call-2', 'transport', 'call:call-3', 'transport'])
  })

  it('records the call before the tool fails, so a failed call still leaves its function_call behind', async () => {
    const order: string[] = []
    const recorder = spyRecorder(order)
    const ctx = buildContext(orderedTransport(order, undefined, new Error('upstream down')), recorder)
    const tool = toAgentTool(ctx.registry.values()[0], ctx)

    const result = await tool.execute('call-bad', ARGS)

    expect(result.isError).toBe(true)
    expect(order).toEqual(['call:call-bad', 'transport'])
    expect(JSON.parse(recorder.calls[0]?.argumentsJson ?? '')).toStrictEqual(ARGS)
  })

  it('leaves the assembly and the result byte for byte unchanged when no recorder is given', async () => {
    const order: string[] = []
    const withoutRecorder = buildContext(orderedTransport(order, { code: 0, data: { total: 1 } }))
    const withNoop = buildContext(orderedTransport(order, { code: 0, data: { total: 1 } }), { recordToolCall: () => {} })

    // 「没传」是结构事实：配 ctx 时不写这个键，装配就不该多出任何东西。
    expect(Object.hasOwn(withoutRecorder as object, 'toolCallRecorder')).toBe(false)

    const bare = await toAgentTool(withoutRecorder.registry.values()[0], withoutRecorder).execute('call-1', { n: 1 })
    const noop = await toAgentTool(withNoop.registry.values()[0], withNoop).execute('call-1', { n: 1 })

    // 审计 id 是每次运行现铸的，不是装配产物：比形状时把它归一，其余逐字节。
    expect(canonical(bare)).toBe(canonical(noop))
    expect(Object.keys(bare.details as object).sort()).toEqual(['auditId', 'elapsedMs', 'truncated', 'waitMs'])
  })
})

function canonical(result: { content: unknown; details?: unknown; isError?: boolean }): string {
  const details = result.details as Record<string, unknown> | undefined
  return JSON.stringify({
    content: result.content,
    // 审计 id 是每次运行现铸的、耗时是墙钟读数：比形状时都归一，其余逐字节。
    details: details === undefined ? undefined : { ...details, auditId: '<audit>', elapsedMs: '<elapsed>' },
    isError: result.isError,
  })
}
