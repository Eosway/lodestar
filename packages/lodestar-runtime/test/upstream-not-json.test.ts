import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { MemoryAuditSink, ToolRegistry, runTool, toAgentTool, type RuntimeContext, type TransportResponse } from '../src/index.js'

/**
 * 上游回 2xx 但不是 JSON：真机上 `BACKEND_BASE_URL` 少一段，请求落到网关的 SPA 路由，
 * 网关用 200 回一页登录 HTML。修复前内核把它当正常响应，接着判 `successWhen`（`$.error === 0`）
 * 必然不成立，六条调用全报 `PRECONDITION_FAILED / SUCCESS_ASSERTION_FAILED`——排查方向被带到
 * token 与参数上。这里钉住「能不能判出上游不是这个接口」。
 */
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
  timeoutMs: 1000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false },
} as unknown as ToolManifest

const binding = {
  tool: 'alarm.query',
  request: {
    type: 'http',
    method: 'GET',
    path: '/api/alert/data/list',
    // 业务信封判据：`$.code === 0` 才成功。HTML 页面上取不到它，旧实现就停在这一步。
    successWhen: { path: '$.code', equals: 0 },
  },
} as unknown as Binding

function harness(response: TransportResponse): { ctx: RuntimeContext; audit: MemoryAuditSink } {
  const audit = new MemoryAuditSink()
  const registry = new ToolRegistry().register({ manifest, binding })

  const ctx: RuntimeContext = {
    registry,
    transport: {
      async request() {
        return response
      },
    },
    audit,
    actor: { id: 'u1', permissions: ['alarm:read'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: () => 1_000,
  }

  return { ctx, audit }
}

const htmlBody = '<!doctype html><html><head><title>登录</title></head><body>请重新登录</body></html>'

describe('a 2xx response that is not JSON', () => {
  it('is reported as UPSTREAM_NOT_JSON instead of a failed business assertion', async () => {
    const { ctx, audit } = harness({ status: 200, data: htmlBody, contentType: 'text/html; charset=utf-8' })

    const result = await runTool(ctx, { tool: 'alarm.query', args: {} })

    expect(result).toMatchObject({
      ok: false,
      code: 'UPSTREAM_NOT_JSON',
      reason: 'NON_JSON_CONTENT_TYPE',
      details: { contentType: 'text/html; charset=utf-8', upstreamStatus: 200, bodyPreview: htmlBody },
    })

    // 审计行照常落：出站已经发生，必须留下痕迹。`httpStatus` 是映射后的 502（与 `OUTPUT_INVALID`
    // 同口径），上游真实的 200 记在 `details.upstreamStatus` —— 「它居然回了 200」正是排查的起点。
    const [row] = audit.all()
    expect(row).toMatchObject({ code: 'UPSTREAM_NOT_JSON', httpStatus: 502 })
    expect(row?.details).toMatchObject({ upstreamStatus: 200, contentType: 'text/html; charset=utf-8' })
  })

  it('points the reader at the configuration instead of the parameters', async () => {
    const { ctx } = harness({ status: 200, data: htmlBody, contentType: 'text/html' })

    const result = await runTool(ctx, { tool: 'alarm.query', args: {} })

    // 这条 hint 是模型能看到的唯一线索：没有它，模型只会换个参数再试一次。
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(String(result.details?.hint)).toContain('base URL')
    // `successWhen` 没有被改语义，只是不再有机会被 HTML 骗到。
    expect(result.reason).not.toBe('SUCCESS_ASSERTION_FAILED')
  })

  it('keeps the body preview within 200 characters', async () => {
    const long = `<!doctype html>${'x'.repeat(500)}`
    const { ctx } = harness({ status: 200, data: long, contentType: 'text/html' })

    const result = await runTool(ctx, { tool: 'alarm.query', args: {} })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(String(result.details?.bodyPreview)).toHaveLength(200)
    expect(String(result.details?.bodyPreview).startsWith('<!doctype html>')).toBe(true)
  })

  it('leaves a JSON response alone', async () => {
    const { ctx } = harness({ status: 200, data: { code: 0, data: [] }, contentType: 'application/json; charset=utf-8' })

    const result = await runTool(ctx, { tool: 'alarm.query', args: {} })

    expect(result).toMatchObject({ ok: true })
  })

  it('accepts the +json family, which is still JSON', async () => {
    const { ctx } = harness({ status: 200, data: { code: 0, title: 'problem' }, contentType: 'application/problem+json' })

    const result = await runTool(ctx, { tool: 'alarm.query', args: {} })

    expect(result).toMatchObject({ ok: true })
  })

  it('does not judge a response whose transport gives no content type', async () => {
    // 缺省 = 传输层不提供这个信息：此时保真，行为与修复前一致（这里 `successWhen` 成立）。
    const { ctx } = harness({ status: 200, data: { code: 0 } })

    const result = await runTool(ctx, { tool: 'alarm.query', args: {} })

    expect(result).toMatchObject({ ok: true })
  })

  it('passes the configuration hint on to the model, not just a bare code', async () => {
    const { ctx } = harness({ status: 200, data: htmlBody, contentType: 'text/html' })
    const agentTool = toAgentTool(ctx.registry.get('alarm.query')!, ctx)

    const answer = await agentTool.execute('call-1', {})

    expect(answer.isError).toBe(true)
    const text = (answer.content as Array<{ text?: string }>)[0]?.text ?? ''
    expect(text.startsWith('UPSTREAM_NOT_JSON: NON_JSON_CONTENT_TYPE')).toBe(true)
    // 模型能看到「去查基地址」，而不是只能拿到一个码去猜。
    expect(text).toContain('base URL')
  })
})
