import { defineBinding, defineTool, type ToolManifest } from '@eosway/lodestar-capset'
import { describe, expect, it } from 'vitest'

import { MemoryAuditSink, ToolRegistry, runTool, type RuntimeContext, type UiCommandDraft, type UiCommandSink } from '../../src/index.js'

const pageTool = defineTool({
  name: 'page.open',
  version: '1.0.0',
  title: '打开页面',
  description: '打开允许页面。',
  domain: 'page',
  kind: 'ui.location',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'frontend',
  reversibility: 'reversible',
  permissions: [],
  inputSchema: { type: 'object', properties: { route: { type: 'string' }, query: { type: 'object' } }, required: ['route'] },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false },
} as unknown as ToolManifest)

const pageBinding = defineBinding({ tool: 'page.open', request: { type: 'http', method: 'GET', path: '/ui/placeholder' } })

function context(uiSink?: UiCommandSink): RuntimeContext {
  return {
    registry: new ToolRegistry().register({ manifest: pageTool, binding: pageBinding }),
    transport: {
      async request() {
        throw new Error('UI tools must never reach backend transport')
      },
    },
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', permissions: [] },
    task: { id: 'run_ui', status: 'Running', granularity: 'C3' },
    routes: ['/devices/P-01', '/alerts'],
    ...(uiSink === undefined ? {} : { uiSink }),
  }
}

describe('UI runtime command dispatch', () => {
  it('prepares a frozen null-prototype command at the server sink without transport or leaking route into audit', async () => {
    const drafts: UiCommandDraft[] = []
    const audit = new MemoryAuditSink()
    const sink: UiCommandSink = (draft) => {
      drafts.push(draft)
      return { status: 'prepared', operationId: 'op_ui', toolCallId: 'tc_ui' }
    }
    const result = await runTool(
      { ...context(sink), audit },
      {
        tool: 'page.open',
        args: { route: '/devices/P-01', query: { device: 'P-01', tab: 'info' } },
        toolCallId: 'tc_ui',
      }
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data).toMatchObject({ command: 'navigate', operationId: 'op_ui', toolCallId: 'tc_ui', route: '/devices/P-01' })
    const query = (result.data as { query: Record<string, unknown> }).query
    expect(Object.getPrototypeOf(query)).toBeNull()
    expect(Object.isFrozen(query)).toBe(true)
    expect(drafts).toHaveLength(1)
    expect(JSON.stringify(audit.all())).not.toContain('P-01')
  })

  it('rejects non-allowlisted or malformed routes before the sink and fails closed without a sink', async () => {
    const drafts: UiCommandDraft[] = []
    const sink: UiCommandSink = (draft) => {
      drafts.push(draft)
      return { status: 'prepared', operationId: 'op_ui' }
    }
    const canary = 'CANARY_UI_SECRET'
    const badRoute = await runTool(context(sink), { tool: 'page.open', args: { route: `/${canary}?x=1` } })
    expect(badRoute).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'NAVIGATE_ROUTE_INVALID', details: { tool: 'page.open' } })
    expect(JSON.stringify(badRoute)).not.toContain(canary)
    const unknown = await runTool(context(sink), { tool: 'page.open', args: { route: '/admin' } })
    expect(unknown).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'NAVIGATE_ROUTE_UNKNOWN' })
    const noSink = await runTool(context(), { tool: 'page.open', args: { route: '/devices/P-01' } })
    expect(noSink).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED', reason: 'ui_sink_unavailable', details: { tool: 'page.open' } })
    expect(drafts).toHaveLength(0)
  })
})
