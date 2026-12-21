import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import {
  isUiCommand,
  isUiToolKind,
  MemoryAuditSink,
  runTool,
  ToolRegistry,
  UI_COMMAND_ISSUED_TEXT,
  UI_TOOL_KINDS,
  type RuntimeContext,
  type UiCommandDraft,
  type UiCommandSink,
} from '../../src/index.js'

const ROUTES = ['/devices/P-01', '/alerts'] as const

const baseManifest = {
  name: 'page.open',
  version: '1.0.0',
  title: '打开页面',
  description: '打开允许列表中的页面。',
  domain: 'ui',
  kind: 'ui.location',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'frontend',
  reversibility: 'reversible',
  permissions: [],
  inputSchema: {
    type: 'object',
    properties: {
      route: { type: 'string' },
      query: { type: 'object' },
    },
    required: ['route'],
  },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false },
} as unknown as ToolManifest

const highlightManifest = {
  ...baseManifest,
  name: 'page.highlight',
  title: '高亮目标',
  kind: 'ui.target',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      target: { type: 'string', enum: ['latest-answer', 'summary'] },
    },
    required: ['target'],
  },
} as unknown as ToolManifest

const toastManifest = {
  ...baseManifest,
  name: 'page.toast',
  title: '显示提示',
  kind: 'ui.notice',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
} as unknown as ToolManifest

const bindingFor = (name: string): Binding => ({ tool: name, request: { type: 'http', method: 'GET', path: '/ui/placeholder' } }) as Binding

function registry(): ToolRegistry {
  return new ToolRegistry()
    .register({ manifest: baseManifest, binding: bindingFor(baseManifest.name) })
    .register({ manifest: highlightManifest, binding: bindingFor(highlightManifest.name) })
    .register({ manifest: toastManifest, binding: bindingFor(toastManifest.name) })
}

interface ContextOptions {
  readonly routes?: readonly string[]
  readonly uiSink?: UiCommandSink
  readonly toolCallId?: string
  readonly audit?: MemoryAuditSink
  readonly status?: RuntimeContext['task']['status']
}

function context(options: ContextOptions = {}): RuntimeContext {
  return {
    registry: registry(),
    transport: {
      async request() {
        throw new Error('UI tools must never reach the backend transport')
      },
    },
    audit: options.audit ?? new MemoryAuditSink(),
    actor: { id: 'actor_ui', permissions: [] },
    task: { id: 'run_ui', status: options.status ?? 'Running', granularity: 'C3' },
    steps: {
      next() {
        return 99
      },
    },
    ...('routes' in options ? { routes: options.routes } : { routes: ROUTES }),
    ...(options.uiSink === undefined ? {} : { uiSink: options.uiSink }),
    ...(options.toolCallId === undefined ? {} : { toolCallId: options.toolCallId }),
  }
}

function preparedSink(operationId = 'op_ui_1', toolCallId?: string): { readonly sink: UiCommandSink; readonly drafts: UiCommandDraft[] } {
  const drafts: UiCommandDraft[] = []
  const sink: UiCommandSink = (draft) => {
    drafts.push(draft)
    return {
      status: 'prepared',
      operationId,
      ...(toolCallId === undefined ? {} : { toolCallId }),
    }
  }
  return { sink, drafts }
}

describe('UI runtime dispatch (v41-ui-runtime)', () => {
  it('exposes exactly the three UI kinds and the fixed issued text', () => {
    expect(UI_TOOL_KINDS).toStrictEqual(['ui.location', 'ui.target', 'ui.notice'])
    expect(UI_COMMAND_ISSUED_TEXT).toBe('命令已发出，实际页面效果未确认')
    expect(isUiToolKind('ui.location')).toBe(true)
    expect(isUiToolKind('ui.target')).toBe(true)
    expect(isUiToolKind('ui.notice')).toBe(true)
    expect(isUiToolKind('business.query')).toBe(false)
    expect(isUiCommand({ command: 'navigate', operationId: 'op', route: '/x' })).toBe(true)
    expect(isUiCommand({ command: 'toast', operationId: 'op', text: 'x' })).toBe(true)
    expect(isUiCommand({ command: 'highlight', operationId: 'op', target: 'latest-answer' })).toBe(true)
    expect(isUiCommand({ command: 'navigate', route: '/x' })).toBe(false)
    expect(isUiCommand({ outcome: 'succeeded' })).toBe(false)
  })

  it('prepares a frozen null-prototype record only at the server sink, never calls transport, and keeps the internal command', async () => {
    const audit = new MemoryAuditSink()
    const { sink, drafts } = preparedSink('op_ui_nav')
    const result = await runTool(context({ audit, uiSink: sink }), {
      tool: 'page.open',
      args: { route: '/devices/P-01', query: { device: 'P-01', tab: 'info' } },
      toolCallId: 'tc_ui_nav',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected success')
    expect(result.data).toMatchObject({
      command: 'navigate',
      operationId: 'op_ui_nav',
      toolCallId: 'tc_ui_nav',
      route: '/devices/P-01',
      query: { device: 'P-01', tab: 'info' },
    })
    const query = (result.data as { query: Record<string, unknown> }).query
    expect(Object.getPrototypeOf(query)).toBeNull()
    expect(Object.isFrozen(query)).toBe(true)
    expect(drafts).toHaveLength(1)
    expect(drafts[0]).toMatchObject({
      command: 'navigate',
      toolCallId: 'tc_ui_nav',
      route: '/devices/P-01',
      query: { device: 'P-01', tab: 'info' },
    })
    // Sink drafts cannot be mutated into a different settlement payload.
    const firstDraft = drafts[0]!
    expect(firstDraft.command).toBe('navigate')
    if (firstDraft.command === 'navigate') expect(Object.isFrozen(firstDraft.query)).toBe(true)
    const event = audit.all().at(-1)!
    expect(event.reason).toBe('UI_COMMAND_PREPARED')
    expect(event.httpStatus).toBeUndefined()
    expect(event.output).toBeUndefined()
    expect(event.tool).toBe('page.open')
    expect(JSON.stringify(event)).not.toContain('P-01')
  })

  it('returns fixed error shapes without echoing route, query, target, or text', async () => {
    const canary = 'CANARY_UI_SECRET'
    const audit = new MemoryAuditSink()
    const { sink } = preparedSink()
    const failures = [
      await runTool(context({ audit, uiSink: sink }), {
        tool: 'page.open',
        args: { route: `/${canary}?x=1` },
      }),
      await runTool(context({ audit, uiSink: sink }), {
        tool: 'page.highlight',
        args: { target: canary },
      }),
      await runTool(context({ audit, uiSink: sink }), {
        tool: 'page.toast',
        args: { text: `${canary}\u202e` },
      }),
    ]
    for (const result of failures) {
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error('expected failure')
      expect(result.code).toBe('INVALID_ARGUMENT')
      expect(result.details).toStrictEqual({ tool: expect.any(String) })
      expect(JSON.stringify(result)).not.toContain(canary)
    }
    expect(JSON.stringify(audit.all())).not.toContain(canary)
  })

  it('fails closed without a sink or when the sink reports unavailable/throwing/empty operationId', async () => {
    const noSink = await runTool(context(), { tool: 'page.open', args: { route: '/devices/P-01' } })
    expect(noSink).toMatchObject({
      ok: false,
      code: 'PRECONDITION_FAILED',
      reason: 'ui_sink_unavailable',
      details: { tool: 'page.open' },
    })

    const cases: Array<[UiCommandSink, string]> = [
      [() => ({ status: 'unavailable', reason: 'ui_consumer_unavailable' }), 'ui_consumer_unavailable'],
      [() => ({ status: 'unavailable', reason: 'ui_attempt_unavailable' }), 'ui_attempt_unavailable'],
      [() => ({ status: 'unavailable', reason: 'invented' as never }), 'ui_sink_unavailable'],
      [
        () => {
          throw new Error('sink exploded')
        },
        'ui_sink_unavailable',
      ],
      [() => ({ status: 'prepared', operationId: '' }), 'ui_sink_unavailable'],
      [() => ({ status: 'prepared', operationId: 'op_ui_1', toolCallId: '' }), 'prepared'],
    ]
    for (const [sink, reason] of cases) {
      const result = await runTool(context({ uiSink: sink }), { tool: 'page.toast', args: { text: '已保存' } })
      if (reason === 'prepared') {
        expect(result.ok).toBe(true)
        if (result.ok) expect(result.data).toStrictEqual({ command: 'toast', operationId: 'op_ui_1', text: '已保存' })
      } else {
        expect(result).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED', reason, details: { tool: 'page.toast' } })
      }
    }
  })

  it('enforces route whitelist and route grammar fail-closed', async () => {
    const { sink, drafts } = preparedSink()
    const invalidRoutes = [
      'devices/P-01',
      '//evil.example/x',
      '/devices/P-01?tab=info',
      '/devices/P-01#top',
      '/devices\\P-01',
      '/devices/ P-01',
      `/${'x'.repeat(512)}`,
    ]
    for (const route of invalidRoutes) {
      const result = await runTool(context({ uiSink: sink }), { tool: 'page.open', args: { route } })
      expect(result, route).toMatchObject({
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'NAVIGATE_ROUTE_INVALID',
        details: { tool: 'page.open' },
      })
    }
    const missing = await runTool(context({ uiSink: sink }), { tool: 'page.open', args: {} })
    expect(missing).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'NAVIGATE_ROUTE_MISSING' })
    const unknown = await runTool(context({ uiSink: sink }), { tool: 'page.open', args: { route: '/admin' } })
    expect(unknown).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'NAVIGATE_ROUTE_UNKNOWN' })
    for (const routes of [undefined, [], ['/devices/P-01', 7] as unknown as readonly string[]]) {
      const result = await runTool(context({ routes, uiSink: sink }), {
        tool: 'page.open',
        args: { route: '/devices/P-01' },
      })
      expect(result).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED', reason: 'NAVIGATE_ROUTE_UNKNOWN' })
    }
    expect(drafts).toHaveLength(0)
  })

  it('binds query keys, values, entry count, prototype safety, and serialized byte budget', async () => {
    const { sink } = preparedSink()
    const manyKeys = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`k${index}`, index]))
    const forbiddenKeys = ['__proto__', 'constructor', 'prototype']
    const badQueries: unknown[] = [
      null,
      [],
      'x=1',
      { 'bad key': 'x' },
      { ['k'.repeat(65)]: 'x' },
      manyKeys,
      { a: NaN },
      { a: Infinity },
      { a: true },
      { a: { nested: 'x' } },
      { a: `x`.repeat(513) },
      { a: 'x\u2028y' },
      { a: 'x\u200by' },
      { big: 'x'.repeat(5000) },
    ]
    for (const key of forbiddenKeys) {
      badQueries.push(JSON.parse(`{"${key}":"x"}`))
    }
    for (const query of badQueries) {
      const result = await runTool(context({ uiSink: sink }), { tool: 'page.open', args: { route: '/devices/P-01', query } })
      expect(result, JSON.stringify(query)).toMatchObject({
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'NAVIGATE_QUERY_INVALID',
      })
    }
    const valid = await runTool(context({ uiSink: sink }), {
      tool: 'page.open',
      args: { route: '/devices/P-01', query: { ok: 1, tab: '信息' } },
    })
    expect(valid).toMatchObject({ ok: true, data: { command: 'navigate', query: { ok: 1, tab: '信息' } } })
  })

  it('validates highlight targets against the manifest closed enum and rejects extra fields', async () => {
    const { sink, drafts } = preparedSink()
    const ok = await runTool(context({ uiSink: sink }), {
      tool: 'page.highlight',
      args: { target: 'latest-answer' },
      toolCallId: 'tc_hl',
    })
    expect(ok).toMatchObject({
      ok: true,
      data: { command: 'highlight', operationId: 'op_ui_1', toolCallId: 'tc_hl', target: 'latest-answer' },
    })
    expect(drafts).toStrictEqual([{ command: 'highlight', toolCallId: 'tc_hl', target: 'latest-answer' }])
    for (const target of ['unknown', 'Latest-Answer', '1bad', 'a'.repeat(65), '#app', '']) {
      const result = await runTool(context({ uiSink: sink }), { tool: 'page.highlight', args: { target } })
      expect(result.ok, target).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe('INVALID_ARGUMENT')
        expect(['HIGHLIGHT_TARGET_INVALID', 'HIGHLIGHT_TARGET_UNKNOWN']).toContain(result.reason)
      }
    }
    const extra = await runTool(context({ uiSink: sink }), {
      tool: 'page.highlight',
      args: { target: 'latest-answer', selector: '#x' },
    })
    expect(extra).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'HIGHLIGHT_ARGS_INVALID' })
  })

  it('trims toast text and counts Unicode code points, rejecting forbidden code points', async () => {
    const { sink } = preparedSink()
    const ok = await runTool(context({ uiSink: sink }), {
      tool: 'page.toast',
      args: { text: '  已保存 😀  ' },
      toolCallId: 'tc_toast',
    })
    expect(ok).toMatchObject({
      ok: true,
      data: { command: 'toast', operationId: 'op_ui_1', toolCallId: 'tc_toast', text: '已保存 😀' },
    })
    const exactly200 = '😀'.repeat(200)
    const accepted = await runTool(context({ uiSink: sink }), { tool: 'page.toast', args: { text: exactly200 } })
    expect(accepted.ok).toBe(true)
    const invalidTexts = [
      '',
      '   ',
      '😀'.repeat(201),
      'a\u0000b',
      'a\nb',
      'a\u007fb',
      'a\u00adb',
      'a\u061cb',
      'a\u200bb',
      'a\u200fb',
      'a\u202eb',
      'a\u2066b',
      'a\ufeffb',
      'a\uFE0Fb',
      'a\u{E0041}b',
    ]
    for (const text of invalidTexts) {
      const result = await runTool(context({ uiSink: sink }), { tool: 'page.toast', args: { text } })
      expect(result, JSON.stringify(text)).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'TOAST_TEXT_INVALID' })
    }
    const extra = await runTool(context({ uiSink: sink }), { tool: 'page.toast', args: { text: 'ok', level: 'error' } })
    expect(extra).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'TOAST_ARGS_INVALID' })
  })

  it('passes through canonical toolCallId precedence without synthesizing step ids', async () => {
    const fromCall = preparedSink()
    const callResult = await runTool(context({ uiSink: fromCall.sink, toolCallId: 'tc_ctx' }), {
      tool: 'page.open',
      args: { route: '/devices/P-01' },
      toolCallId: 'tc_call',
    })
    expect(callResult).toMatchObject({ ok: true, data: { toolCallId: 'tc_call' } })
    expect(JSON.stringify(callResult)).not.toContain('step-')

    const fromContext = preparedSink()
    const contextResult = await runTool(context({ uiSink: fromContext.sink, toolCallId: 'tc_ctx' }), {
      tool: 'page.open',
      args: { route: '/devices/P-01' },
    })
    expect(contextResult).toMatchObject({ ok: true, data: { toolCallId: 'tc_ctx' } })

    const fromSink = preparedSink('op_ui_1', 'tc_sink')
    const sinkResult = await runTool(context({ uiSink: fromSink.sink }), {
      tool: 'page.open',
      args: { route: '/devices/P-01' },
      toolCallId: 'tc_call',
    })
    expect(sinkResult).toMatchObject({ ok: true, data: { toolCallId: 'tc_sink' } })

    const absent = preparedSink()
    const absentResult = await runTool(context({ uiSink: absent.sink }), {
      tool: 'page.open',
      args: { route: '/devices/P-01' },
    })
    expect(absentResult.ok).toBe(true)
    if (absentResult.ok) {
      expect(Object.keys(absentResult.data as Record<string, unknown>).sort()).toStrictEqual(['command', 'operationId', 'route'])
    }
  })

  it('rejects plane/kind mismatches and keeps UI kinds usable while read-only', async () => {
    const { sink } = preparedSink()
    const backendRegistry = new ToolRegistry().register({
      manifest: { ...baseManifest, executionPlane: 'backend' } as ToolManifest,
      binding: bindingFor(baseManifest.name),
    })
    const wrongPlane = await runTool({ ...context({ uiSink: sink }), registry: backendRegistry }, { tool: 'page.open', args: { route: '/devices/P-01' } })
    expect(wrongPlane).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED', reason: 'EXECUTION_PLANE_NOT_SUPPORTED' })

    const backendFrontend = new ToolRegistry().register({
      manifest: { ...baseManifest, kind: 'business.query' } as ToolManifest,
      binding: bindingFor(baseManifest.name),
    })
    const wrongKind = await runTool({ ...context({ uiSink: sink }), registry: backendFrontend }, { tool: 'page.open', args: { route: '/devices/P-01' } })
    expect(wrongKind).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED', reason: 'EXECUTION_PLANE_NOT_SUPPORTED' })

    const readOnly = await runTool(context({ uiSink: sink, status: 'Verifying' }), {
      tool: 'page.open',
      args: { route: '/devices/P-01' },
    })
    expect(readOnly.ok).toBe(true)
    const frozen = await runTool(context({ uiSink: sink, status: 'Queued' }), {
      tool: 'page.open',
      args: { route: '/devices/P-01' },
    })
    expect(frozen).toMatchObject({ ok: false, reason: 'STATE_NOT_ALLOWED' })
  })
})
