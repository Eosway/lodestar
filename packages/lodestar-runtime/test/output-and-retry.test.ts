import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import {
  MemoryAuditSink,
  ToolRegistry,
  compileCapset,
  confirmationArgsDigest,
  runTool,
  signConfirmation,
  type CapsetFiles,
  type RuntimeContext,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from '../src/index.js'
import { schemas } from './support/schemas.js'

const queryTool = {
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
}

const capsetManifest = {
  name: 'water-alarm',
  version: '1.0.0',
  requiresKernel: '^1.0.0',
  capabilities: { supported: ['alarm.query'] },
}

/** 用真实的装载器编译：`validateOutput` 必须来自生产代码，不是测试里另写一份。 */
function registryOf(tool: Record<string, unknown>, binding: Record<string, unknown>): ToolRegistry {
  const files: CapsetFiles = {
    manifest: capsetManifest,
    tools: { 'alarm.query.json': tool },
    bindings: { 'alarm.query.json': binding },
  }
  return compileCapset(files, schemas).registry
}

interface Harness {
  readonly audit: MemoryAuditSink
  readonly calls: TransportRequest[]
  readonly ctx: RuntimeContext
}

/** `respond` 拿到的是第几次尝试（从 1 开始），重试用例靠它区分先后响应。 */
function harness(tool: Record<string, unknown>, binding: Record<string, unknown>, respond: (attempt: number) => TransportResponse): Harness {
  const audit = new MemoryAuditSink()
  const calls: TransportRequest[] = []
  const transport: Transport = {
    async request(request) {
      calls.push(request)
      return respond(calls.length)
    },
  }

  return {
    audit,
    calls,
    ctx: {
      registry: registryOf(tool, binding),
      transport,
      audit,
      actor: { id: 'u1', name: '张三', permissions: ['alarm:read'] },
      task: { id: 'task-1', status: 'Running', granularity: 'C3' },
      now: () => 1000,
    },
  }
}

const call = { tool: 'alarm.query', args: { alarmIds: ['A001'] } }

describe('outputSchema takes effect: it validates the upstream raw response body', () => {
  const binding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

  it('an output matching the declaration succeeds', async () => {
    const tool = {
      ...queryTool,
      outputSchema: { type: 'object', required: ['code'], properties: { code: { type: 'number' } } },
    }
    const h = harness(tool, binding, () => ({ status: 200, data: { code: 0, data: { items: [] } } }))

    const result = await runTool(h.ctx, call)

    expect(result.ok).toBe(true)
    expect(h.audit.all()[0].ok).toBe(true)
  })

  it('a mismatch fails as OUTPUT_INVALID (502) and the audit row is still written', async () => {
    const tool = { ...queryTool, outputSchema: { type: 'object', required: ['items'] } }
    const h = harness(tool, binding, () => ({ status: 200, data: { code: 0 } }))

    const result = await runTool(h.ctx, call)

    expect(result).toMatchObject({ ok: false, code: 'OUTPUT_INVALID', reason: 'OUTPUT_SCHEMA_VIOLATION' })
    if (result.ok) throw new Error('unreachable')
    // reason 要能定位：带 schema 名与 ajv 的第一条失败点，但不塞整段输出
    expect(result.details).toMatchObject({ schema: 'outputSchema', upstreamStatus: 200 })
    expect(String(result.details?.error)).toContain("required property 'items'")

    const events = h.audit.all()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ ok: false, code: 'OUTPUT_INVALID', httpStatus: 502 })
  })

  it('validates the raw body: a non-conforming raw response fails, and a non-conforming projection is irrelevant', async () => {
    const tool = { ...queryTool, outputSchema: { type: 'object', required: ['code'] } }

    // 没有 extract：原始响应体缺 required 的 code → 失败
    const bare = harness(tool, binding, () => ({ status: 200, data: { error: 'boom', errMsg: 'upstream failed' } }))
    expect(await runTool(bare.ctx, call)).toMatchObject({ ok: false, code: 'OUTPUT_INVALID' })

    // 有 extract：原始响应 { code, data } 符合 schema；投影成 { rows } 与 schema 无关 → 通过
    const projected = {
      ...binding,
      request: { ...binding.request, extract: { rows: '$.data.items' } },
    }
    const extracted = harness(tool, projected, () => ({ status: 200, data: { code: 0, data: { items: [{ status: 'closed' }] } } }))
    expect((await runTool(extracted.ctx, call)).ok).toBe(true)
  })

  it('failed responses skip outputSchema: the error code stays the upstream one', async () => {
    const tool = { ...queryTool, outputSchema: { type: 'object', required: ['code'] } }
    const withSuccessWhen = {
      ...binding,
      request: { ...binding.request, successWhen: { path: '$.code', equals: 0 } },
    }
    const h = harness(tool, withSuccessWhen, () => ({ status: 200, data: { code: 500, msg: 'backend said no' } }))

    const result = await runTool(h.ctx, call)

    expect(result).toMatchObject({ ok: false, code: 'PRECONDITION_FAILED', reason: 'SUCCESS_ASSERTION_FAILED' })
  })
})

describe('retry.retryableCodes takes effect', () => {
  const binding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

  it('declaring CONFLICT retries 409, which the hardcoded defaults would not', async () => {
    const tool = { ...queryTool, retry: { maxAttempts: 1, retryableCodes: ['CONFLICT'] } }
    const h = harness(tool, binding, (attempt) => (attempt === 1 ? { status: 409, data: { code: 409 } } : { status: 200, data: { code: 0 } }))

    const result = await runTool(h.ctx, call)

    expect(result.ok).toBe(true)
    expect(h.calls).toHaveLength(2)
  })

  it('declaring replaces the defaults: with only RATE_LIMITED declared, 503 is not retried', async () => {
    const tool = { ...queryTool, retry: { maxAttempts: 2, retryableCodes: ['RATE_LIMITED'] } }
    const h = harness(tool, binding, () => ({ status: 503, data: { code: 503 } }))

    const result = await runTool(h.ctx, call)

    expect(result).toMatchObject({ ok: false, code: 'UPSTREAM_UNAVAILABLE' })
    expect(h.calls).toHaveLength(1)
  })

  it('without a declaration 429 is still retried, matching the previous default surface', async () => {
    const tool = { ...queryTool, retry: { maxAttempts: 1 } }
    const h = harness(tool, binding, (attempt) => (attempt === 1 ? { status: 429, data: { code: 429 } } : { status: 200, data: { code: 0 } }))

    const result = await runTool(h.ctx, call)

    expect(result.ok).toBe(true)
    expect(h.calls).toHaveLength(2)
  })

  it('without a declaration 409 is not retried: the default surface is 429 and 5xx, not the whole retryable table', async () => {
    // `RETRYABLE_ERROR_CODES` 里也有 CONFLICT，但「HTTP 层面默认可重试」只有 429/≥500 两档。
    const tool = { ...queryTool, retry: { maxAttempts: 2 } }
    const h = harness(tool, binding, () => ({ status: 409, data: { code: 409 } }))

    const result = await runTool(h.ctx, call)

    expect(result).toMatchObject({ ok: false, code: 'CONFLICT' })
    expect(h.calls).toHaveLength(1)
  })

  it('the canRetry gate wins: a write kind has no idempotency key, so even a retryable 429 is not retried', async () => {
    // 手搭注册项：合法清单里写类必须 `idempotency.required: true`，于是调用缺键会在发请求前就被拒，
    // 这条闸在 schema 合法路径上走不到。这里直接验证闸的数学，不假装清单能表达它。
    const manifest = {
      ...queryTool,
      name: 'alarm.close',
      kind: 'business.command',
      granularity: 'C2',
      riskLevel: 'R2',
      reversibility: 'compensatable',
      confirmation: { required: true },
      idempotency: { required: false },
      semantics: { effect: '关闭报警' },
      audit: { logInput: true, logOutput: true },
      retry: { maxAttempts: 1, retryableCodes: ['RATE_LIMITED'] },
    } as unknown as ToolManifest
    const writeBinding: Binding = {
      tool: 'alarm.close',
      request: { type: 'http', method: 'POST', path: '/api/alert/data/close' },
    }

    const audit = new MemoryAuditSink()
    const calls: TransportRequest[] = []
    const ctx: RuntimeContext = {
      registry: new ToolRegistry().register({ manifest, binding: writeBinding }),
      transport: {
        async request(request) {
          calls.push(request)
          return { status: 429, data: { code: 429 } }
        },
      },
      audit,
      actor: { id: 'u1', name: '张三', permissions: ['alarm:read', 'alarm:close'] },
      task: { id: 'task-1', status: 'Running', granularity: 'C3' },
      now: () => 1000,
      confirmationSecret: 'test-confirmation-secret',
    }

    // 令牌必须真的能验过，否则这条用例会停在闸门上，测不到重试。
    const args = { alarmIds: ['A001'] }
    const token = signConfirmation(
      { runId: 'task-1', stepIndex: 0, toolName: 'alarm.close', argsHash: confirmationArgsDigest(args), actorId: 'u1', exp: 60 },
      'test-confirmation-secret'
    )
    const result = await runTool(ctx, { tool: 'alarm.close', args, confirmationToken: token })

    expect(result).toMatchObject({ ok: false, code: 'RATE_LIMITED' })
    expect(calls).toHaveLength(1)
  })

  it.each([
    [429, 'RATE_LIMITED'],
    [503, 'UPSTREAM_UNAVAILABLE'],
  ])('写类即使给了键、manifest 写 maxAttempts: 3，%i 下也只发一次请求', async (status, code) => {
    // 「有键就能重试」是漏洞：后端不认这个键，重试就是真的重复写。
    const manifest = {
      ...queryTool,
      name: 'alarm.close',
      kind: 'business.command',
      granularity: 'C2',
      riskLevel: 'R2',
      reversibility: 'compensatable',
      confirmation: { required: false },
      idempotency: { required: true },
      semantics: { effect: '关闭报警' },
      audit: { logInput: true, logOutput: true },
      retry: { maxAttempts: 3, retryableCodes: ['RATE_LIMITED', 'UPSTREAM_UNAVAILABLE'] },
    } as unknown as ToolManifest
    const writeBinding: Binding = {
      tool: 'alarm.close',
      request: { type: 'http', method: 'POST', path: '/api/alert/data/close' },
    }

    const calls: TransportRequest[] = []
    const ctx: RuntimeContext = {
      registry: new ToolRegistry().register({ manifest, binding: writeBinding }),
      transport: {
        async request(request) {
          calls.push(request)
          return { status, data: { code: status } }
        },
      },
      audit: new MemoryAuditSink(),
      actor: { id: 'u1', name: '张三', permissions: ['alarm:read', 'alarm:close'] },
      task: { id: 'task-1', status: 'Running', granularity: 'C3' },
      now: () => 1000,
      confirmationSecret: 'test-confirmation-secret',
    }

    const result = await runTool(ctx, { tool: 'alarm.close', args: { alarmIds: ['A001'] }, idempotencyKey: 'run:task-1:1' })

    expect(result).toMatchObject({ ok: false, code })
    expect(calls).toHaveLength(1)
  })
})
