import { describe, expect, it } from 'vitest'

import {
  EventTranslator,
  MemoryAuditSink,
  compileCapset,
  confirmationArgsDigest,
  runTool,
  toAgentTool,
  type ApprovalDraft,
  type CapsetFiles,
  type RegisteredTool,
  type RuntimeContext,
  type Transport,
} from '../src/index.js'
import { precheckCall } from '../src/exec/run.js'
import { schemas } from './support/schemas.js'

/**
 * 预检先行（p1）：确认闸之前先跑 `runTool` 前段那三道确定性判定。
 *
 * 夹具照 `device.add` 的真实声明造，但加上 `confirmation.ttlSeconds`，这样一条条件齐全的写调用
 * 会走到审批接缝，能对照出「通过才请求审批」与「不通过就不请求」两条路。
 */
const setTool = {
  name: 'valve.set',
  version: '1.0.0',
  title: '设定阀门',
  description: '把阀门设到指定开度。',
  domain: 'valve',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['valve:write'],
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['siteId', 'target'],
    properties: { siteId: { type: 'string' }, target: { type: 'string' } },
  },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
  idempotency: { required: true },
  confirmation: { required: true, ttlSeconds: 30 },
}

const getTool = {
  ...setTool,
  name: 'valve.get',
  title: '查询阀门',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  permissions: ['valve:read'],
  inputSchema: { type: 'object' },
  audit: { logInput: false },
  confirmation: undefined,
  idempotency: undefined,
}

const files = (): CapsetFiles => ({
  manifest: { name: 'valve-control', version: '1.0.0', requiresKernel: '^1.0.0', capabilities: { supported: ['valve.set', 'valve.get'] } },
  tools: { 'valve.set.json': setTool, 'valve.get.json': getTool },
  bindings: {
    'valve.set.json': {
      tool: 'valve.set',
      request: { type: 'http', method: 'POST', path: '/api/valve/set', successWhen: { path: '$.code', equals: 0 } },
      verify: { tool: 'valve.get', args: { siteId: '$.siteId' }, expect: { path: '$.data.ok', equals: true } },
    },
    'valve.get.json': { tool: 'valve.get', request: { type: 'http', method: 'GET', path: '/api/valve/get' } },
  },
})

const capset = compileCapset(files(), schemas)
const NOW = 1_700_000_000_000
const VALID_ARGS = { siteId: 's-1', target: 't-1' }

const setToolOf = (): RegisteredTool => {
  const tool = capset.registry.get('valve.set')
  if (tool === undefined) throw new Error('valve.set 没被装进来')
  return tool
}

interface Harness {
  readonly ctx: RuntimeContext
  /** 可变的 actor：用来在同一次 run 里把权限收回（K4）。 */
  readonly actor: { id: string; name: string; permissions: string[] }
  readonly drafts: ApprovalDraft[]
  readonly callLog: string[]
  readonly transportHits: string[]
}

function harness(permissions: readonly string[] = ['valve:write', 'valve:read']): Harness {
  const drafts: ApprovalDraft[] = []
  const callLog: string[] = []
  const transportHits: string[] = []
  const actor = { id: 'u1', name: '张三', permissions: [...permissions] }

  const transport: Transport = {
    async request() {
      transportHits.push('request')
      return { status: 200, data: { code: 0, data: { ok: true } } }
    },
  }

  const ctx: RuntimeContext = {
    registry: capset.registry,
    transport,
    audit: new MemoryAuditSink(),
    actor,
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: () => NOW,
    toolCallRecorder: {
      recordToolCall() {
        callLog.push('call')
      },
    },
    toolResultRecorder: {
      recordModelVisibleText() {
        callLog.push('result')
      },
    },
    approvalRequester: {
      async request(draft) {
        callLog.push('request')
        drafts.push(draft)
      },
    },
  }

  return { ctx, actor, drafts, callLog, transportHits }
}

const textOf = (result: { content: { type: string; text?: string }[] }): string => result.content[0]?.text ?? ''

const asEvent = (value: unknown) => value as unknown as Parameters<EventTranslator['translate']>[0]

/** 把适配器交回给 pi 的那条失败结果喂给翻译层，取 `tool.end` 的载荷。 */
const toolEndOf = (result: unknown): Record<string, unknown> => {
  const translator = new EventTranslator({ runId: 'run-1', registry: capset.registry, now: () => new Date('2026-12-16T10:00:00+08:00') })
  const [event] = translator.translate(
    asEvent({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'valve.set', isError: true, result, durationMs: 3 })
  )
  return event?.payload as Record<string, unknown>
}

describe('precheck before approval (p1)', () => {
  it('K1: a write call lacking permission asks nobody for approval and fails on the normal path', async () => {
    const h = harness([])

    const result = await toAgentTool(setToolOf(), h.ctx).execute('call-1', VALID_ARGS)

    // 没有审批请求：注定失败的写调用不该先弹确认卡。
    expect(h.drafts).toEqual([])
    expect(h.callLog).not.toContain('request')
    // 走了原路：条目有落（call 先于 result），没有出站。
    expect(h.callLog).toEqual(['call', 'result'])
    expect(h.transportHits).toEqual([])
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('PERMISSION_DENIED')
    // 权限拒绝不是缺参：details 里没有 missingArgs 这个键，翻译层也不会给出 missing。
    expect(Object.hasOwn(result.details as object, 'missingArgs')).toBe(false)
    expect(Object.hasOwn(toolEndOf(result), 'missing')).toBe(false)

    // 直接调 runTool 对照：结果码同一个。
    const direct = await runTool(harness([]).ctx, { tool: 'valve.set', args: VALID_ARGS, toolCallId: 'call-1' })
    expect(direct.ok).toBe(false)
    if (!direct.ok) {
      expect(direct.code).toBe('PERMISSION_DENIED')
      expect(direct.reason).toBe('MISSING_PERMISSION')
      expect(textOf(result)).toContain(direct.code)
    }
  })

  it('K2: a permitted write call with missing required args asks nobody and names the fields', async () => {
    const h = harness()

    const result = await toAgentTool(setToolOf(), h.ctx).execute('call-2', {})

    expect(h.drafts).toEqual([])
    expect(h.callLog).not.toContain('request')
    expect(h.callLog).toEqual(['call', 'result'])
    expect(h.transportHits).toEqual([])
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('INVALID_ARGUMENT')

    const details = result.details as { missingArgs?: readonly string[] }
    expect([...(details.missingArgs ?? [])].sort()).toStrictEqual(['siteId', 'target'])
    const payload = toolEndOf(result)
    expect([...((payload.missing as readonly string[] | undefined) ?? [])].sort()).toStrictEqual(['siteId', 'target'])
  })

  it('K3: a fully valid write call still suspends for approval exactly once, as before', async () => {
    const h = harness()

    const result = await toAgentTool(setToolOf(), h.ctx).execute('call-3', VALID_ARGS)

    expect(h.drafts).toHaveLength(1)
    expect(h.callLog).toEqual(['request'])
    expect(h.transportHits).toEqual([])
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('本轮在等待审批，已结束')

    const draft = h.drafts[0]
    expect(draft?.toolCallId).toBe('call-3')
    expect(draft?.tool).toBe('valve.set')
    expect(draft?.riskLevel).toBe('R2')
    expect(JSON.parse(draft?.argumentsJson ?? '')).toStrictEqual(VALID_ARGS)
    expect(draft?.argsDigest).toBe(confirmationArgsDigest(VALID_ARGS))
    expect(draft?.expiresAt).toBe(NOW + 30_000)
  })

  it('K4: runTool still judges on its own, even after a precheck passed', async () => {
    // (a) 不经过适配器直接调 runTool：缺权限、缺参各自失败，执法者的判定没被删掉。
    const denied = await runTool(harness([]).ctx, { tool: 'valve.set', args: VALID_ARGS, toolCallId: 'c' })
    expect(denied.ok).toBe(false)
    if (!denied.ok) {
      expect(denied.code).toBe('PERMISSION_DENIED')
      expect(denied.reason).toBe('MISSING_PERMISSION')
    }

    const short = await runTool(harness().ctx, { tool: 'valve.set', args: {}, toolCallId: 'c' })
    expect(short.ok).toBe(false)
    if (!short.ok) {
      expect(short.code).toBe('INVALID_ARGUMENT')
      expect(short.reason).toBe('INPUT_SCHEMA_VIOLATION')
      expect([...((short.details as { missingArgs?: readonly string[] }).missingArgs ?? [])].sort()).toStrictEqual(['siteId', 'target'])
    }

    // (b) 预检通过之后权限被收回：同一个 ctx 再进 runTool，执行处的复判仍然拒。
    const h = harness()
    expect(precheckCall(h.ctx, { tool: 'valve.set', args: VALID_ARGS }).ok).toBe(true)
    h.actor.permissions.length = 0
    const after = await runTool(h.ctx, { tool: 'valve.set', args: VALID_ARGS, toolCallId: 'c' })
    expect(after.ok).toBe(false)
    if (!after.ok) {
      expect(after.code).toBe('PERMISSION_DENIED')
      expect(after.reason).toBe('MISSING_PERMISSION')
    }
    expect(h.drafts).toEqual([])
  })
})
