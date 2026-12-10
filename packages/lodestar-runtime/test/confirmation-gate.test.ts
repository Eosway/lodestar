import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import {
  MemoryAuditSink,
  ToolRegistry,
  confirmationArgsDigest,
  runTool,
  signConfirmation,
  type RuntimeContext,
  type Transport,
  type TransportRequest,
} from '../src/index.js'

const SECRET = 'gate-test-secret'

const closeManifest = {
  name: 'alarm.close',
  version: '1.0.0',
  title: '关闭报警',
  description: '把指定报警置为已处置。',
  domain: 'alarm',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  executionPlane: 'backend',
  reversibility: 'compensatable',
  permissions: ['alarm:close'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  semantics: { effect: '关闭报警' },
  confirmation: { required: true, ttlSeconds: 120 },
  idempotency: { required: true },
  timeoutMs: 15000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

const closeBinding: Binding = {
  tool: 'alarm.close',
  request: {
    type: 'http',
    method: 'POST',
    path: '/api/alert/data/close',
    body: { ids: '$.items[*].alarmId', handleResult: '$.handleResult' },
    successWhen: { path: '$.code', equals: 0 },
  },
}

const ARGS = { items: [{ alarmId: 'A001' }], handleResult: 'fixed' }

/** 第 0 分钟（`now` 固定 1000ms），`exp` 给 60 分钟 —— 验签能过。 */
function validToken(args: Record<string, unknown> = ARGS): string {
  return signConfirmation({ runId: 'task-1', stepIndex: 0, toolName: 'alarm.close', argsHash: confirmationArgsDigest(args), actorId: 'u1', exp: 60 }, SECRET)
}

let requests: TransportRequest[] = []

const transport: Transport = {
  async request(request) {
    requests.push(request)
    return { status: 200, data: { code: 0, data: { ids: ['A001'] } } }
  },
}

function buildContext(options: { readonly manifest?: ToolManifest; readonly now?: () => number; readonly secret?: string | undefined } = {}): RuntimeContext {
  return {
    registry: new ToolRegistry().register({ manifest: options.manifest ?? closeManifest, binding: closeBinding }),
    transport,
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', name: '张三', permissions: ['alarm:close'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: options.now ?? (() => 1000),
    ...('secret' in options ? (options.secret === undefined ? {} : { confirmationSecret: options.secret }) : { confirmationSecret: SECRET }),
  }
}

const call = { tool: 'alarm.close', args: ARGS, idempotencyKey: 'idem-1' }

describe('confirmation gate: verify the token, never wait for a person', () => {
  it('without a token the call fails at once with CONFIRMATION_REQUIRED', async () => {
    requests = []
    const result = await runTool(buildContext(), call)

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.code).toBe('CONFIRMATION_REQUIRED')
    expect(result.reason).toBe('CONFIRMATION_TOKEN_REQUIRED')
    // 键集合逐个钉：details 只写 `tool`，多一点都是凭空多的事实。
    expect(Object.keys(result.details ?? {})).toEqual(['tool'])
    expect(result.details?.['tool']).toBe('alarm.close')
    // 等人这段没了，等待时长必须是 0，而不是某次等待的残值。
    expect(result.waitMs).toBe(0)
    expect(requests).toHaveLength(0)
  })

  it('a valid token lets the call through with no waiting anywhere', async () => {
    requests = []
    const audit = new MemoryAuditSink()
    const ctx = { ...buildContext(), audit }
    const result = await runTool(ctx, { ...call, confirmationToken: validToken() })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable')
    expect(result.waitMs).toBe(0)
    expect(requests).toHaveLength(1)
    expect(audit.all().length).toBeGreaterThan(0)
  })

  it('an expired token is CONFIRMATION_EXPIRED with the deadline in details', async () => {
    const result = await runTool(buildContext(), { ...call, confirmationToken: validToken() })
    expect(result.ok).toBe(true)

    // `exp` 取 0 分钟：`now` 也在第 0 分钟，`nowMinutes >= exp` 立刻命中过期臂。
    const expired = signConfirmation(
      { runId: 'task-1', stepIndex: 0, toolName: 'alarm.close', argsHash: confirmationArgsDigest(ARGS), actorId: 'u1', exp: 0 },
      SECRET
    )
    const denied = await runTool(buildContext(), { ...call, confirmationToken: expired })
    expect(denied.ok).toBe(false)
    if (denied.ok) throw new Error('unreachable')
    expect(denied.code).toBe('CONFIRMATION_EXPIRED')
    expect(denied.reason).toBe('CONFIRMATION_TOKEN_EXPIRED')
    expect(Object.keys(denied.details ?? {})).toEqual(['tool', 'exp'])
    expect(denied.details?.['exp']).toBe(0)
  })

  it('a token that fails its signature is CONFIRMATION_INVALID, not expired', async () => {
    const forged = validToken().replace(/\.[^.]+$/, '.forgedsecret')
    const result = await runTool(buildContext(), { ...call, confirmationToken: forged })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.code).toBe('CONFIRMATION_INVALID')
    expect(result.reason).toBe('CONFIRMATION_TOKEN_SIGNATURE')
  })

  it('a token minted for another actor does not authorize this call', async () => {
    const other = signConfirmation(
      { runId: 'task-1', stepIndex: 0, toolName: 'alarm.close', argsHash: confirmationArgsDigest(ARGS), actorId: 'u2', exp: 60 },
      SECRET
    )
    const result = await runTool(buildContext(), { ...call, confirmationToken: other })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.code).toBe('CONFIRMATION_INVALID')
    expect(result.reason).toBe('CONFIRMATION_TOKEN_BINDING')
  })

  it('a token bound to different arguments does not authorize this call', async () => {
    const other = validToken({ items: [{ alarmId: 'A999' }], handleResult: 'fixed' })
    const result = await runTool(buildContext(), { ...call, confirmationToken: other })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.code).toBe('CONFIRMATION_INVALID')
    expect(result.reason).toBe('CONFIRMATION_TOKEN_ARGS')
  })

  it('a missing secret is CONFIRMATION_SECRET_MISSING: the token cannot be verified', async () => {
    const result = await runTool(buildContext({ secret: undefined }), { ...call, confirmationToken: validToken() })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.code).toBe('CONFIRMATION_INVALID')
    expect(result.reason).toBe('CONFIRMATION_SECRET_MISSING')
    expect(Object.keys(result.details ?? {})).toEqual(['tool'])
  })

  it('a blank secret counts as unconfigured, not as a public key', async () => {
    const result = await runTool(buildContext({ secret: '   ' }), { ...call, confirmationToken: validToken() })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('unreachable')
    expect(result.reason).toBe('CONFIRMATION_SECRET_MISSING')
  })

  it('a manifest without ttlSeconds still verifies tokens: the ttl only sizes the suspension', async () => {
    const withoutTtl = { ...closeManifest, confirmation: { required: true } } as unknown as ToolManifest
    const result = await runTool(buildContext({ manifest: withoutTtl }), { ...call, confirmationToken: validToken() })

    expect(result.ok).toBe(true)
  })

  it('a slow upstream shows up in elapsedMs, and waitMs stays zero', async () => {
    const slow: Transport = {
      async request() {
        await new Promise((resolve) => setTimeout(resolve, 25))
        return { status: 200, data: { code: 0, data: { ids: ['A001'] } } }
      },
    }
    // 真实时钟：`elapsedMs` 由 `ctx.now` 量，注一个固定时刻就只剩 0 可看。
    // 令牌的 `exp` 按真实分钟数铸，否则它按「第 60 分钟过期」一出生就死了。
    const ctx = { ...buildContext({ now: () => Date.now() }), transport: slow }
    const realClockToken = signConfirmation(
      {
        runId: 'task-1',
        stepIndex: 0,
        toolName: 'alarm.close',
        argsHash: confirmationArgsDigest(ARGS),
        actorId: 'u1',
        exp: Math.floor(Date.now() / 60_000) + 60,
      },
      SECRET
    )
    const result = await runTool(ctx, { ...call, confirmationToken: realClockToken })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('unreachable')
    expect(result.elapsedMs).toBeGreaterThanOrEqual(10)
    expect(result.waitMs).toBe(0)
  })
})
