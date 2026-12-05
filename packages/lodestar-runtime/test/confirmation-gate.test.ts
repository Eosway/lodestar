import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import {
  MemoryAuditSink,
  ToolRegistry,
  confirmationArgsDigest,
  runTool,
  signConfirmation,
  type ConfirmationDecision,
  type ConfirmationGate,
  type ConfirmationRequest,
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

interface GateCall {
  readonly input: ConfirmationRequest
}

function buildContext(
  decision: ConfirmationDecision | Error,
  recorded: GateCall[] = [],
  audit = new MemoryAuditSink(),
  options: { readonly manifest?: ToolManifest; readonly now?: () => number } = {}
): RuntimeContext {
  const gate: ConfirmationGate = {
    async request(input) {
      recorded.push({ input })
      if (decision instanceof Error) throw decision
      return decision
    },
  }

  return {
    registry: new ToolRegistry().register({ manifest: options.manifest ?? closeManifest, binding: closeBinding }),
    transport,
    audit,
    actor: { id: 'u1', name: '张三', permissions: ['alarm:close'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: options.now ?? (() => 1000),
    confirmationSecret: SECRET,
    confirmation: gate,
  }
}

/** 一个永远不答复的 gate：用来验证「runtime 不会因为它永久挂住」。 */
function hangingContext(template: ToolManifest, signal: AbortSignal, seen: ConfirmationRequest[]): RuntimeContext {
  return {
    registry: new ToolRegistry().register({ manifest: template, binding: closeBinding }),
    transport,
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', name: '张三', permissions: ['alarm:close'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    now: () => 1000,
    confirmationSecret: SECRET,
    signal,
    confirmation: {
      request(input) {
        seen.push(input)
        return new Promise<ConfirmationDecision>(() => {
          // 故意永不 resolve：gate 不理 signal、也不按时答复。
        })
      },
    },
  }
}

const call = { tool: 'alarm.close', args: ARGS, idempotencyKey: 'idem-1' }

describe('确认闸门：无令牌时把等待交给 gate', () => {
  it('没有 gate 时保持旧行为：直接 CONFIRMATION_REQUIRED', async () => {
    requests = []
    const ctx = { ...buildContext({ kind: 'expired' }), confirmation: undefined }
    const result = await runTool(ctx, call)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('CONFIRMATION_REQUIRED')
      expect(result.reason).toBe('CONFIRMATION_TOKEN_REQUIRED')
    }
    expect(requests).toHaveLength(0)
  })

  it('gate 带回有效令牌时照常执行，并且递过去的要素完整', async () => {
    requests = []
    const recorded: GateCall[] = []
    const result = await runTool(buildContext({ kind: 'token', token: validToken() }, recorded), call)

    expect(result.ok).toBe(true)
    expect(requests).toHaveLength(1)
    expect(recorded).toHaveLength(1)
    expect(recorded[0].input).toMatchObject({
      runId: 'task-1',
      stepIndex: 0,
      tool: 'alarm.close',
      riskLevel: 'R2',
      argsHash: confirmationArgsDigest(ARGS),
      actorId: 'u1',
    })
    // 原始入参照传（含未脱敏的原文），脱敏是 gate 侧的事。
    expect(recorded[0].input.args).toEqual(ARGS)
    // ttlSeconds=120，now=1000ms → 1000 + 120_000。
    expect(recorded[0].input.expiresAt).toBe(new Date(1000 + 120_000).toISOString())
  })

  it('gate 带回的令牌验不过时仍然是 CONFIRMATION_INVALID', async () => {
    requests = []
    const result = await runTool(buildContext({ kind: 'token', token: 'forged.token' }), call)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('CONFIRMATION_INVALID')
      expect(result.reason).toBe('CONFIRMATION_TOKEN_MALFORMED')
    }
    expect(requests).toHaveLength(0)
  })

  it('gate 带回为别人签的令牌时也是 CONFIRMATION_INVALID', async () => {
    requests = []
    const token = signConfirmation(
      { runId: 'task-1', stepIndex: 0, toolName: 'alarm.close', argsHash: confirmationArgsDigest(ARGS), actorId: 'u2', exp: 60 },
      SECRET
    )
    const result = await runTool(buildContext({ kind: 'token', token }), call)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('CONFIRMATION_TOKEN_BINDING')
    expect(requests).toHaveLength(0)
  })

  it('人「提意见」：该次调用以 CONFIRMATION_REJECTED 失败，意见进 details', async () => {
    requests = []
    const result = await runTool(buildContext({ kind: 'rejected', comment: '只关 A001 不行，要同时派单' }), call)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('CONFIRMATION_REJECTED')
      expect(result.reason).toBe('CONFIRMATION_REJECTED_BY_ACTOR')
      expect(result.details).toEqual({ tool: 'alarm.close', comment: '只关 A001 不行，要同时派单' })
    }
    expect(requests).toHaveLength(0)
  })

  it('提意见但没写内容时不额外塞空 comment', async () => {
    requests = []
    const result = await runTool(buildContext({ kind: 'rejected', comment: '' }), call)

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.details).toEqual({ tool: 'alarm.close' })
  })

  it('人取消：该次调用以 CONFIRMATION_CANCELLED 失败', async () => {
    requests = []
    const result = await runTool(buildContext({ kind: 'cancelled' }), call)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('CONFIRMATION_CANCELLED')
      expect(result.reason).toBe('CONFIRMATION_CANCELLED_BY_ACTOR')
    }
    expect(requests).toHaveLength(0)
  })

  it('等超时：CONFIRMATION_EXPIRED，且与令牌过期用不同的 reason', async () => {
    requests = []
    const result = await runTool(buildContext({ kind: 'expired' }), call)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('CONFIRMATION_EXPIRED')
      expect(result.reason).toBe('CONFIRMATION_WAIT_EXPIRED')
    }
    expect(requests).toHaveLength(0)
  })

  it('gate 自己抛错：按 INTERNAL 失败，且只回固定短码，内部串不进结果与审计', async () => {
    requests = []
    const audit = new MemoryAuditSink()
    const result = await runTool(buildContext(new Error('SQLITE_BUSY: /var/data/lodestar.db is locked'), [], audit), call)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('INTERNAL')
      expect(result.reason).toBe('CONFIRMATION_GATE_FAILED')
      expect(result.details).toEqual({ tool: 'alarm.close', reason: 'GATE_FAILED' })
    }
    // 内部串会流进事件、审计与模型上下文：它一个字符都不能出现在对外结果里。
    expect(JSON.stringify(result)).not.toContain('SQLITE_BUSY')
    expect(JSON.stringify(audit.all())).not.toContain('SQLITE_BUSY')
    expect(requests).toHaveLength(0)
  })

  it('gate 不理 signal 也能被取消：abort 之后 runTool 不再挂住', async () => {
    requests = []
    const controller = new AbortController()
    const seen: ConfirmationRequest[] = []
    const pending = runTool(hangingContext(closeManifest, controller.signal, seen), call)

    // 等 gate 真的收到请求，再取消——测的是「等待中」被中止，不是「还没开始」。
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(seen).toHaveLength(1)
    expect(seen[0].signal).toBe(controller.signal)
    expect(typeof seen[0].expiresAt).toBe('string')

    controller.abort()
    const result = await pending

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('CONFIRMATION_CANCELLED')
      expect(result.reason).toBe('CONFIRMATION_CANCELLED_BY_ACTOR')
    }
    expect(requests).toHaveLength(0)
  })

  it('gate 永不答复时，到 expiresAt 按 expired 收口（不会永久挂住）', async () => {
    requests = []
    const seen: ConfirmationRequest[] = []
    // 资产不写 ttlSeconds 时走运行期默认 120 秒；这里给一个极短值，让用例不必真等两分钟。
    const fastExpiry = { ...closeManifest, confirmation: { required: true, ttlSeconds: 0.02 } } as unknown as ToolManifest
    const result = await runTool(hangingContext(fastExpiry, new AbortController().signal, seen), call)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('CONFIRMATION_EXPIRED')
      expect(result.reason).toBe('CONFIRMATION_WAIT_EXPIRED')
    }
    expect(seen).toHaveLength(1)
    expect(requests).toHaveLength(0)
  })

  it('调用方自己带了令牌时不打扰 gate', async () => {
    requests = []
    const recorded: GateCall[] = []
    const result = await runTool(buildContext({ kind: 'cancelled' }, recorded), { ...call, confirmationToken: validToken() })

    expect(result.ok).toBe(true)
    expect(recorded).toHaveLength(0)
    expect(requests).toHaveLength(1)
  })

  it('manifest 没写 ttlSeconds 时，expiresAt 按运行期默认 120 秒算', async () => {
    // 「没写 ttlSeconds 时按 120 秒」过去只靠注释活着：把常量改成 60 秒，原来的用例全绿。
    // 用固定时钟把这条钉死：expiresAt 必须恰好是 now + 120 秒，不多不少。
    requests = []
    const recorded: GateCall[] = []
    const nowMs = 1_700_000_000_000
    const withoutTtl = { ...closeManifest, confirmation: { required: true } } as unknown as ToolManifest
    // 令牌的 `exp` 跟着固定时钟走，否则它会相对真实时间早已过期，runTool 直接失败。
    const token = signConfirmation(
      { runId: 'task-1', stepIndex: 0, toolName: 'alarm.close', argsHash: confirmationArgsDigest(ARGS), actorId: 'u1', exp: Math.floor(nowMs / 60_000) + 120 },
      SECRET
    )

    const result = await runTool(buildContext({ kind: 'token', token }, recorded, undefined, { manifest: withoutTtl, now: () => nowMs }), call)

    expect(result.ok).toBe(true)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.input.expiresAt).toBe(new Date(nowMs + 120_000).toISOString())
  })
})
