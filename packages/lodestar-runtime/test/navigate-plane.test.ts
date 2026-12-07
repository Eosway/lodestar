import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import {
  EventTranslator,
  MemoryAuditSink,
  ToolRegistry,
  runTool,
  toAgentTool,
  type RuntimeContext,
  type ToolRunResult,
  type TransportRequest,
} from '../src/index.js'

const navigateManifest = {
  name: 'nav.openDetail',
  version: '1.0.0',
  title: '打开报警详情',
  description: '让界面跳到报警详情页。',
  domain: 'nav',
  kind: 'ui.navigate',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'frontend',
  reversibility: 'reversible',
  permissions: ['nav:open'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  timeoutMs: 1000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false },
} as unknown as ToolManifest

const queryManifest = {
  ...navigateManifest,
  name: 'alarm.query',
  title: '查询报警',
  kind: 'business.query',
  executionPlane: 'backend',
  permissions: ['alarm:read'],
} as unknown as ToolManifest

/**
 * 前端平面的绑定不会被用到（不出站），但注册表结构与装载器都要求同名绑定存在——
 * 「ui.navigate 到底要不要绑定」是资产工具的课题，本卡不改装载器。
 */
const navigateBinding = { tool: 'nav.openDetail', request: { type: 'http', method: 'GET', path: '/ui/navigate' } } as unknown as Binding
const queryBinding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } } as unknown as Binding

interface Harness {
  readonly ctx: RuntimeContext
  readonly audit: MemoryAuditSink
  readonly requests: TransportRequest[]
  readonly navigations: unknown[]
}

function harness(options: { readonly permissions?: readonly string[]; readonly sink?: boolean; readonly routes?: readonly string[] } = {}): Harness {
  const requests: TransportRequest[] = []
  const navigations: unknown[] = []
  const audit = new MemoryAuditSink()
  const registry = new ToolRegistry()
    .register({ manifest: navigateManifest, binding: navigateBinding })
    .register({ manifest: queryManifest, binding: queryBinding })

  const ctx: RuntimeContext = {
    registry,
    transport: {
      async request(request) {
        requests.push(request)
        return { status: 200, data: { code: 0 } }
      },
    },
    audit,
    actor: { id: 'u1', permissions: [...(options.permissions ?? ['nav:open', 'alarm:read'])] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: () => 1_000,
    ...(options.sink === false ? {} : { navigate: (payload) => navigations.push(payload) }),
    // 声明了才校验：与 `agent-runner` 的接线一致（没带 routes 时不出现这个键）。
    ...(options.routes === undefined ? {} : { routes: options.routes }),
  }

  return { ctx, audit, requests, navigations }
}

describe('the frontend plane admits ui.navigate only', () => {
  it('runs a ui.navigate tool without a single outbound request, reports the payload, and audits it as ok', async () => {
    const { ctx, audit, requests, navigations } = harness()

    const result = await runTool(ctx, { tool: 'nav.openDetail', args: { route: 'alarm-detail', query: { id: 'A1' } } })

    expect(result).toMatchObject({ ok: true, tool: 'nav.openDetail', waitMs: 0 })
    expect((result as Extract<ToolRunResult, { ok: true }>).data).toEqual({ toolCallId: 'step-0', route: 'alarm-detail', query: { id: 'A1' } })
    expect(navigations).toEqual([{ toolCallId: 'step-0', route: 'alarm-detail', query: { id: 'A1' } }])
    // 「不出站」的硬判据：前端平面的工具不该碰 transport 一次。
    expect(requests).toEqual([])

    const rows = audit.all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ tool: 'nav.openDetail', ok: true, riskLevel: 'R0' })
    // 没有出站，就没有状态码与可采样的响应体。
    expect(rows[0]?.httpStatus).toBeUndefined()
    expect(rows[0]?.output).toBeUndefined()
    // 成功也要说清「下发成功」，而不是留空让读日志的人猜。
    expect(rows[0]?.reason).toBe('NAVIGATE_DISPATCHED')
  })

  it('omits the query key when the call does not pass one', async () => {
    const { ctx, navigations } = harness()

    const result = await runTool(ctx, { tool: 'nav.openDetail', args: { route: 'alarm-detail' } })

    expect(result.ok).toBe(true)
    expect(navigations).toEqual([{ toolCallId: 'step-0', route: 'alarm-detail' }])
  })

  it('rejects a route the client never declared', async () => {
    const { ctx, requests, navigations } = harness({ routes: ['/alarm/allAlarm'] })

    const result = await runTool(ctx, { tool: 'nav.openDetail', args: { route: '/alarm/other' } })

    expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'NAVIGATE_ROUTE_UNKNOWN', details: { route: '/alarm/other' } })
    // 被拦下的指令谁也不该收到：没有事件、没有出站。
    expect(navigations).toEqual([])
    expect(requests).toEqual([])
  })

  it('admits a route the client did declare', async () => {
    const { ctx, navigations } = harness({ routes: ['/alarm/allAlarm'] })

    const result = await runTool(ctx, { tool: 'nav.openDetail', args: { route: '/alarm/allAlarm' } })

    expect(result.ok).toBe(true)
    expect(navigations).toEqual([{ toolCallId: 'step-0', route: '/alarm/allAlarm' }])
  })

  it('rejects every route when the client declared an empty whitelist', async () => {
    // `[]` 与 undefined 不是一回事：声明了「一个页面都没有」就该 fail closed。
    const { ctx, requests, navigations } = harness({ routes: [] })

    const result = await runTool(ctx, { tool: 'nav.openDetail', args: { route: '/alarm/allAlarm' } })

    expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'NAVIGATE_ROUTE_UNKNOWN', details: { route: '/alarm/allAlarm' } })
    expect(navigations).toEqual([])
    expect(requests).toEqual([])
  })

  it('skips the whitelist when the client declared nothing at all', async () => {
    const { ctx, navigations } = harness()

    const result = await runTool(ctx, { tool: 'nav.openDetail', args: { route: '/anything' } })

    expect(result.ok).toBe(true)
    expect(navigations).toEqual([{ toolCallId: 'step-0', route: '/anything' }])
  })

  it('rejects a frontend tool whose kind is not ui.navigate: the plane alone is not a pass', async () => {
    const { ctx, requests, navigations } = harness()
    // 同一个注册表里塞一个「声明成 frontend 的普通查询」：白名单必须是 kind，不是 plane 字段。
    ctx.registry.register({
      manifest: { ...queryManifest, name: 'alarm.preview', executionPlane: 'frontend' } as unknown as ToolManifest,
      binding: { ...queryBinding, tool: 'alarm.preview' } as unknown as Binding,
    })

    const result = await runTool(ctx, { tool: 'alarm.preview', args: {} })

    expect(result).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED', reason: 'EXECUTION_PLANE_NOT_SUPPORTED' })
    expect(navigations).toEqual([])
    expect(requests).toEqual([])
  })

  it('fails when no sink is wired instead of auditing a success nobody receives', async () => {
    const { ctx, audit, navigations } = harness({ sink: false })

    const result = await runTool(ctx, { tool: 'nav.openDetail', args: { route: 'alarm-detail' } })

    expect(result).toMatchObject({ ok: false, code: 'INTERNAL', reason: 'NAVIGATE_SINK_MISSING' })
    expect(navigations).toEqual([])
    // 失败也要留痕，且不能记成 ok。
    expect(audit.all()).toHaveLength(1)
    expect(audit.all()[0]).toMatchObject({ ok: false, code: 'INTERNAL', reason: 'NAVIGATE_SINK_MISSING' })
  })

  it('rejects a query whose values cannot ride in a URL instead of shipping [object Object]', async () => {
    const { ctx, navigations } = harness()

    const result = await runTool(ctx, { tool: 'nav.openDetail', args: { route: 'alarm-detail', query: { filter: { id: 'A1' } } } })

    expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'NAVIGATE_QUERY_INVALID' })
    expect(navigations).toEqual([])
  })

  it('rejects a missing route: a navigate without a target is not a navigate', async () => {
    const { ctx, navigations } = harness()

    const result = await runTool(ctx, { tool: 'nav.openDetail', args: { query: { id: 'A1' } } })

    expect(result).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'NAVIGATE_ROUTE_MISSING' })
    expect(navigations).toEqual([])
  })

  it('still applies permissions: widening the plane does not widen who may call it', async () => {
    const { ctx, navigations } = harness({ permissions: [] })

    const result = await runTool(ctx, { tool: 'nav.openDetail', args: { route: 'alarm-detail' } })

    expect(result).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' })
    expect(navigations).toEqual([])
  })

  it('leaves backend tools working in the same context after a navigation', async () => {
    const { ctx, requests, navigations } = harness()

    await runTool(ctx, { tool: 'nav.openDetail', args: { route: 'alarm-detail' } })
    const result = await runTool(ctx, { tool: 'alarm.query', args: {} })

    expect(result.ok).toBe(true)
    expect(navigations).toHaveLength(1)
    expect(requests).toHaveLength(1)
  })
})

describe('event order for a navigation', () => {
  it('emits tool.start, then ui.navigate, then tool.end{ok:true} through the real adapter and translator', async () => {
    const { ctx, audit } = harness()
    const translator = new EventTranslator({ runId: 'run-1', now: () => new Date('2026-12-07T04:00:00.000Z') })
    const events: Array<{ type: string; payload: unknown }> = []

    const wired: RuntimeContext = {
      ...ctx,
      navigate: (payload) => {
        events.push(translator.emit('ui.navigate', payload) as { type: string; payload: unknown })
      },
    }

    events.push(
      ...(translator.translate({
        type: 'tool_execution_start',
        toolCallId: 'call-1',
        toolName: 'nav.openDetail',
        args: { route: 'alarm-detail', query: { id: 'A1' } },
      } as never) as Array<{ type: string; payload: unknown }>)
    )

    const result = await toAgentTool(wired.registry.get('nav.openDetail')!, wired).execute('call-1', {
      route: 'alarm-detail',
      query: { id: 'A1' },
    })

    events.push(
      ...(translator.translate({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'nav.openDetail',
        isError: result.isError === true,
        durationMs: 3,
        result,
      } as never) as Array<{ type: string; payload: unknown }>)
    )

    expect(events.map((event) => event.type)).toEqual(['tool.start', 'ui.navigate', 'tool.end'])
    // 跳转与同轮 tool.start 共用同一个调用 id：前端两套键必须对得上。
    expect(events[1]?.payload).toEqual({ toolCallId: 'call-1', route: 'alarm-detail', query: { id: 'A1' } })
    expect((events[0]?.payload as { toolCallId?: string }).toolCallId).toBe('call-1')
    expect(events[2]?.payload).toMatchObject({ toolName: 'nav.openDetail', ok: true, waitMs: 0 })
    expect(audit.all()).toHaveLength(1)
  })
})
