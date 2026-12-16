import { describe, expect, it } from 'vitest'

import { validateToolArguments } from '@earendil-works/pi-ai'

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
 * 缺参派生：内核要能说清「缺哪几个字段」，而不是把 Ajv 的英文串丢给人解析。
 *
 * 夹具照 `device.add` 的真实声明造（`required: ['sn','type','description']`）。
 * `device.add` 是写类工具，所以绑定必须带后置核验，否则装载期就报「写类工具必须声明后置核验」。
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
const validate = capset.registry.get('device.add')?.validateInput

/** 只回答「成功」，用来证明缺参在出站之前就被挡住（若有请求，`calls` 会非空）。 */
const calls: unknown[] = []
const transport: Transport = {
  async request(request) {
    calls.push(request)
    return { status: 200, data: { code: 0, data: {} } }
  },
}

const context = (): RuntimeContext => ({
  registry: capset.registry,
  transport,
  audit: new MemoryAuditSink(),
  actor: { id: 'u1', name: '张三', permissions: ['device:write', 'device:read'] },
  task: { id: 'task-1', status: 'Running', granularity: 'C3' },
  now: () => 1000,
})

const asEvent = (value: unknown) => value as unknown as Parameters<EventTranslator['translate']>[0]

const toolEndOf = async (name: string, args: Record<string, unknown>, isError = true): Promise<Record<string, unknown>> => {
  const tool = capset.registry.get(name)
  if (tool === undefined) throw new Error(`${name} 没被装进来`)
  const result = await toAgentTool(tool, context()).execute('call-1', args)
  const translator = new EventTranslator({ runId: 'run-1', registry: capset.registry, now: () => new Date('2026-12-16T10:00:00+08:00') })
  const [event] = translator.translate(asEvent({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: name, isError, result, durationMs: 3 }))
  return event?.payload as Record<string, unknown>
}

describe('missing arguments derivation', () => {
  it('lists every missing required field, not just the first', () => {
    const check = validate?.({ sn: '001' })

    expect(check?.ok).toBe(false)
    const missing = (check as { missing?: readonly string[] }).missing
    // 顺序不计（Ajv 报告的次序不是契约），集合必须齐。
    expect([...(missing ?? [])].sort()).toStrictEqual(['description', 'type'])
  })

  it('does not invent missing fields for a type error, even though its message names the field', () => {
    const check = validate?.({ sn: 1, type: 'pump', description: 'd' })

    expect(check?.ok).toBe(false)
    // 键根本不存在：不是空数组。空数组会被读成「查过、没缺」。
    expect(Object.hasOwn(check as object, 'missing')).toBe(false)
    // 这条断言解释了为什么不能解析文本：错误正文里确实出现了字段名 `sn`，
    // 从散文里正则抠字段名，就会把「传错类型」误判成「没填 sn」。
    expect(((check as { errors: readonly string[] }).errors ?? []).join(' ')).toContain('sn')
  })

  it('passes missing through details and onto tool.end, and keeps it off success and type errors', async () => {
    const missing = await toolEndOf('device.add', { sn: '001' })
    expect(missing.code).toBe('INVALID_ARGUMENT')
    expect(missing.ok).toBe(false)
    expect(missing.missing).toStrictEqual(['type', 'description'])
    // 缺参在出站之前就被挡住：一个请求都没发。
    expect(calls).toHaveLength(0)

    const typeError = await toolEndOf('device.add', { sn: 1, type: 'pump', description: 'd' })
    expect(typeError.code).toBe('INVALID_ARGUMENT')
    expect(Object.hasOwn(typeError, 'missing')).toBe(false)

    // 成功事件也不带这个键。用只读工具走通成功路径：写类工具没有确认令牌就停在本轮挂起，
    // 那是 s6a 的接缝，与本卡无关。
    const ok = await toolEndOf('device.get', {}, false)
    expect(ok.ok).toBe(true)
    expect(Object.hasOwn(ok, 'missing')).toBe(false)
  })
})

/**
 * 交给 pi 的 schema 与内核执法者的分工。
 *
 * pi 在 `execute` 之前先按同一份 schema 校验（`agent-loop.js:498`），缺参调用到不了内核；
 * 所以顶层 `required` 不给 pi，缺参由内核的 `validateInput` 判并回 `missing`。
 */
describe('the schema handed to pi', () => {
  const nestedSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['siteId', 'mode'],
    properties: {
      siteId: { type: 'string' },
      mode: { type: 'string', enum: ['manual', 'auto'] },
      items: { type: 'array', items: { type: 'object', required: ['kind'], properties: { kind: { type: 'string' } } } },
    },
  }

  /** 换一份 schema 的注册项：其余字段照真工具，避免手搓 manifest 把无关校验也拖进来。 */
  const toolWith = (inputSchema: Record<string, unknown>): RegisteredTool => {
    const base = capset.registry.get('device.add')
    if (base === undefined) throw new Error('device.add 没被装进来')
    return { ...base, manifest: { ...base.manifest, inputSchema } }
  }

  it('drops the required list at the top only, and leaves every field where it was', () => {
    const tool = toolWith(nestedSchema)
    const parameters = toAgentTool(tool, context()).parameters as Record<string, unknown>

    expect(Object.hasOwn(parameters, 'required')).toBe(false)
    const properties = parameters.properties as Record<string, Record<string, unknown>>
    // 字段一个不少：面板与模型都靠它，删字段等于删输入项。
    expect(Object.keys(properties).sort()).toStrictEqual(['items', 'mode', 'siteId'])
    expect(properties.siteId?.type).toBe('string')
    expect(properties.mode?.enum).toStrictEqual(['manual', 'auto'])
    expect(parameters.additionalProperties).toBe(false)
    // 嵌套子 schema 的 required 是结构描述，必须原样留着。
    const items = properties.items?.items as Record<string, unknown>
    expect(items.required).toStrictEqual(['kind'])
    // 入参没被改：别的读方（面板出表单、装载期编译校验器）看到的是同一份原文。
    expect(nestedSchema.required).toStrictEqual(['siteId', 'mode'])
  })

  it('hands back the very same schema object when there is no top-level required', () => {
    const tool = capset.registry.get('device.get')
    if (tool === undefined) throw new Error('device.get 没被装进来')

    expect(toAgentTool(tool, context()).parameters).toBe(tool.manifest.inputSchema)
  })

  it('lets an incomplete call through to the kernel, which answers with the field names', async () => {
    const tool = capset.registry.get('device.add')
    if (tool === undefined) throw new Error('device.add 没被装进来')
    const agentTool = toAgentTool(tool, context())

    // pi 的预检就是这一步（agent-loop.js:498 调的是同一个函数）：必须放行，
    // 放行了 `execute` 才会被调、`function_call` 条目才会写、`missing` 才有机会进 `tool.end`。
    const params = validateToolArguments(agentTool, { type: 'toolCall', id: 'call-7', name: 'device.add', arguments: {} })

    const result = await agentTool.execute('call-7', params as Record<string, unknown>)
    expect(result.isError).toBe(true)

    const check = tool.validateInput?.({})
    expect(check?.ok).toBe(false)
    expect([...((check as { missing?: readonly string[] }).missing ?? [])].sort()).toStrictEqual(['description', 'sn', 'type'])
  })

  it('still reports a type error as a type error, with no missing list', () => {
    const tool = capset.registry.get('device.add')
    if (tool === undefined) throw new Error('device.add 没被装进来')

    const check = tool.validateInput?.({ sn: 3, type: 'pump', description: 'd' })
    expect(check?.ok).toBe(false)
    expect(Object.hasOwn(check as object, 'missing')).toBe(false)
  })
})

/**
 * `details.missing` 撞名（0.3.7 线上事故）。
 *
 * 权限拒绝往 `details.missing` 里放的是**缺的权限名**（`packages/lodestar-core/src/authorize.ts:35`），
 * 入参校验往同一个键里放的是**缺的字段名**。翻译层过去只认键名不认出处，于是权限被拒被报成
 * 「等你填字段」（`run.end.needsInput: true`）。
 *
 * 修法：内核 details 里「缺的入参」改名 `missingArgs`；翻译层只读 `details.missingArgs`，并且只在
 * 原因是 `INPUT_SCHEMA_VIOLATION` 时才认。公开事件字段 `tool.end.missing` 的名字与语义都不变。
 */
describe('a permission denial is not missing arguments', () => {
  const translator = () => new EventTranslator({ runId: 'run-col', registry: capset.registry, now: () => new Date('2026-12-16T10:00:00+08:00') })

  const toolEndFrom = (result: unknown): Record<string, unknown> => {
    const [event] = translator().translate(
      asEvent({ type: 'tool_execution_end', toolCallId: 'call-9', toolName: 'device.get', isError: true, result, durationMs: 3 })
    )
    return event?.payload as Record<string, unknown>
  }

  it('N1: a permission denial keeps the permission name in details, and tool.end carries no missing key', async () => {
    const tool = capset.registry.get('device.get')
    if (tool === undefined) throw new Error('device.get 没被装进来')
    // 调用者缺 `device:read`。
    const denied: RuntimeContext = {
      ...context(),
      actor: { id: 'u1', name: '张三', permissions: ['device:write'] },
    }

    const result = await toAgentTool(tool, denied).execute('call-9', {})
    // 适配器不再把授权层的 `details.missing`（缺的权限名）搬进 pi 结果的 details。
    expect(JSON.stringify(result.details)).not.toContain('device:read')

    const payload = toolEndFrom(result)
    expect(payload.code).toBe('PERMISSION_DENIED')
    expect(payload.reason).toBe('MISSING_PERMISSION')
    // 修前这里会是 ['device:read']——权限名被当成了缺的入参。
    expect(Object.hasOwn(payload, 'missing')).toBe(false)
  })

  it('N2: a real schema violation still reports the missing fields on tool.end.missing', async () => {
    const payload = await toolEndOf('device.add', {})

    expect(payload.code).toBe('INVALID_ARGUMENT')
    expect(payload.reason).toBe('INPUT_SCHEMA_VIOLATION')
    expect([...(payload.missing as readonly string[])].sort()).toStrictEqual(['description', 'sn', 'type'])
  })

  it('N3: only INPUT_SCHEMA_VIOLATION is trusted, even when details.missingArgs holds an array', () => {
    const details = { elapsedMs: 0, waitMs: 0, missingArgs: ['sn'] }
    const raw = (text: string): unknown => ({ content: [{ type: 'text', text }], details, isError: true })

    // 同一份 details：原因对得上才认。
    const schemaViolation = toolEndFrom(raw('INVALID_ARGUMENT: INPUT_SCHEMA_VIOLATION — errors'))
    expect(schemaViolation.missing).toStrictEqual(['sn'])

    // 原因不是入参校验失败：哪怕 details.missingArgs 里恰好有数组，也不带 missing。
    const pathParam = toolEndFrom(raw('INVALID_ARGUMENT: PATH_PARAM_MISSING — errors'))
    expect(Object.hasOwn(pathParam, 'missing')).toBe(false)
    const permission = toolEndFrom(raw('PERMISSION_DENIED: MISSING_PERMISSION'))
    expect(Object.hasOwn(permission, 'missing')).toBe(false)
  })
})
