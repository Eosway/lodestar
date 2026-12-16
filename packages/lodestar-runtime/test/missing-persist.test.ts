import { describe, expect, it } from 'vitest'

import {
  EventTranslator,
  MemoryAuditSink,
  compileCapset,
  toAgentTool,
  type CapsetFiles,
  type RegisteredTool,
  type RuntimeContext,
  type Transport,
} from '../src/index.js'
import { schemas } from './support/schemas.js'

/**
 * 缺参清单落进 `function_call_output` 条目（s9b）：`recordModelVisibleText` 的第 8 参。
 *
 * 夹具照 `device.add` 的真实声明造（`required: ['sn','type','description']`），与 `missing-args.test.ts` 同形：
 * 写类工具绑定必须带后置核验，否则装载期就报「写类工具必须声明后置核验」。
 */
const addTool = {
  name: 'device.add',
  version: '1.0.0',
  title: '新增设备',
  description: '新增一台设备。',
  domain: 'device',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['device:write'],
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['sn', 'type', 'description'],
    properties: { sn: { type: 'string' }, type: { type: 'string' }, description: { type: 'string' } },
  },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
  idempotency: { required: true },
  confirmation: { required: true },
}

const getTool = {
  ...addTool,
  name: 'device.get',
  title: '查询设备',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  permissions: ['device:read'],
  inputSchema: { type: 'object' },
  audit: { logInput: false },
  confirmation: undefined,
  idempotency: undefined,
}

const files = (): CapsetFiles => ({
  manifest: { name: 'water-device', version: '1.0.0', requiresKernel: '^1.0.0', capabilities: { supported: ['device.add', 'device.get'] } },
  tools: { 'device.add.json': addTool, 'device.get.json': getTool },
  bindings: {
    'device.add.json': {
      tool: 'device.add',
      request: { type: 'http', method: 'POST', path: '/api/device/add', successWhen: { path: '$.code', equals: 0 } },
      verify: { tool: 'device.get', args: { sn: '$.sn' }, expect: { path: '$.data.sn', equals: '001' } },
    },
    'device.get.json': { tool: 'device.get', request: { type: 'http', method: 'GET', path: '/api/device/get' } },
  },
})

const capset = compileCapset(files(), schemas)

const toolOf = (name: string): RegisteredTool => {
  const tool = capset.registry.get(name)
  if (tool === undefined) throw new Error(`${name} 没被装进来`)
  return tool
}

interface Recorded {
  readonly args: readonly unknown[]
  readonly callIds: string[]
}

interface Harness {
  readonly ctx: RuntimeContext
  readonly recorded: Recorded
}

function harness(options: { permissions?: readonly string[]; approval?: boolean } = {}): Harness {
  const args: unknown[][] = []
  const callIds: string[] = []
  const transport: Transport = {
    async request() {
      return { status: 200, data: { code: 0, data: { sn: '001', ok: true } } }
    },
  }

  const ctx: RuntimeContext = {
    registry: capset.registry,
    transport,
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', name: '张三', permissions: options.permissions ?? ['device:write', 'device:read'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: () => 1000,
    toolResultRecorder: {
      recordModelVisibleText(...incoming) {
        callIds.push(incoming[0] as string)
        args.push(incoming)
      },
    },
    ...(options.approval === true
      ? {
          approvalRequester: {
            async request() {},
          },
        }
      : {}),
  }

  // `args` 每调一次追加一项；对外只暴露最后一次实参。
  const recorded = {
    get args() {
      return (args.at(-1) ?? []) as readonly unknown[]
    },
    callIds,
  }
  return { ctx, recorded }
}

const asEvent = (value: unknown) => value as unknown as Parameters<EventTranslator['translate']>[0]

/** 把适配器交回给 pi 的结果喂给翻译层，取 `tool.end` 的载荷（`missing` 与事件同源对照用）。 */
const toolEndOf = (name: string, result: unknown, isError: boolean): Record<string, unknown> => {
  const translator = new EventTranslator({ runId: 'run-1', registry: capset.registry, now: () => new Date('2026-12-16T10:00:00+08:00') })
  const [event] = translator.translate(asEvent({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: name, isError, result, durationMs: 3 }))
  return event?.payload as Record<string, unknown>
}

describe('missing list reaches the recorder as the 8th argument (s9b)', () => {
  it('R1: a missing-args failure hands the eighth argument the same list as tool.end.missing', async () => {
    const h = harness()

    const result = await toAgentTool(toolOf('device.add'), h.ctx).execute('call-1', {})

    expect(result.isError).toBe(true)
    // 8 个实参：前 7 个是旧签名，第 8 个才是缺参清单。
    expect(h.recorded.args).toHaveLength(8)
    const missing = h.recorded.args[7] as readonly string[]
    expect([...missing].sort()).toStrictEqual(['description', 'sn', 'type'])

    // 与事件同源、同序：`tool.end.missing` 读的是同一份 `details.missingArgs`。
    const payload = toolEndOf('device.add', result, true)
    expect(h.recorded.args[7]).toStrictEqual(payload.missing)
    // 同一个对象既进 pi 结果的 `details.missingArgs`，又给 recorder：不是各算一份。
    const details = result.details as { missingArgs?: readonly string[] }
    expect(h.recorded.args[7]).toBe(details.missingArgs)
  })

  it('R2: a type error and a permission denial pass undefined as the eighth argument, never an empty array', async () => {
    // 类型错：缺参清单只来自 `required` 缺项，这里的 `missing` 是 undefined。
    const wrongType = harness()
    const typed = await toAgentTool(toolOf('device.add'), wrongType.ctx).execute('call-1', { sn: 1, type: 'pump', description: 'd' })
    expect(typed.isError).toBe(true)
    expect(wrongType.recorded.args).toHaveLength(8)
    expect(wrongType.recorded.args[7]).toBeUndefined()
    expect(wrongType.recorded.args[7]).not.toStrictEqual([])
    expect(toolEndOf('device.add', typed, true)).not.toHaveProperty('missing')

    // 权限拒绝：`details` 里是 `missing`（缺的权限名），不是 `missingArgs`；第 8 参同样没有。
    const denied = harness({ permissions: [] })
    const rejected = await toAgentTool(toolOf('device.add'), denied.ctx).execute('call-2', { sn: '001', type: 'pump', description: 'd' })
    expect(rejected.isError).toBe(true)
    expect(denied.recorded.args).toHaveLength(8)
    expect(denied.recorded.args[7]).toBeUndefined()
    expect(denied.recorded.args[7]).not.toStrictEqual([])
    expect(toolEndOf('device.add', rejected, true)).not.toHaveProperty('missing')
  })

  it('R3: a successful call passes only the seven old arguments; a suspended call records nothing', async () => {
    const h = harness()

    const result = await toAgentTool(toolOf('device.get'), h.ctx).execute('call-1', {})

    expect(result.isError).toBeUndefined()
    expect(h.recorded.callIds).toEqual(['call-1'])
    expect(h.recorded.args).toHaveLength(7)
    // 第 7 参仍是图表（成功臂才有），不是被 `missing` 顶掉。
    expect(h.recorded.args[6]).toBeUndefined()

    // 挂起等待审批的早退路径：根本不调 recorder（现状不变）。
    const suspended = harness({ approval: true })
    const waiting = await toAgentTool(toolOf('device.add'), suspended.ctx).execute('call-1', { sn: '001', type: 'pump', description: 'd' })
    expect(waiting.isError).toBe(true)
    expect(suspended.recorded.callIds).toEqual([])
  })
})
