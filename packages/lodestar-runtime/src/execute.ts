import { authorize, compose, evaluateAssertion, type Actor, type ScopeCheck } from '@eosway/lodestar-core'
import type { Binding } from '@eosway/lodestar-capset'
import type { ErrorCode, Granularity, TaskStatus } from '@eosway/lodestar-spec'

import { hashInput, type AuditSink } from './audit.js'
import { applyMapping, type MappingContext } from './mapping.js'
import type { RegisteredTool, ToolRegistry } from './registry.js'
import type { Transport, TransportRequest, TransportResponse } from './transport.js'

export interface RuntimeTask {
  readonly id: string
  readonly status: TaskStatus
  readonly granularity: Granularity
}

export interface RuntimeContext {
  readonly registry: ToolRegistry
  readonly transport: Transport
  readonly audit: AuditSink
  readonly actor: Actor & { readonly token?: string }
  readonly task: RuntimeTask
  readonly scope?: ScopeCheck
  readonly now?: () => number
}

export interface ToolCall {
  readonly tool: string
  readonly args: Record<string, unknown>
}

export type ToolRunResult =
  | { readonly ok: true; readonly tool: string; readonly data: unknown; readonly elapsedMs: number; readonly auditId: string }
  | { readonly ok: false; readonly code: ErrorCode; readonly reason: string; readonly details?: Record<string, unknown>; readonly elapsedMs: number }

let auditSequence = 0

function nextAuditId(): string {
  auditSequence += 1
  return `audit-${auditSequence.toString(36).padStart(4, '0')}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function buildRequest(binding: Binding, mapping: MappingContext): TransportRequest {
  const { request } = binding
  return {
    method: request.method,
    path: request.path,
    headers: applyMapping(request.headers, mapping) as Record<string, string> | undefined,
    query: applyMapping(request.query, mapping),
    body: applyMapping(request.body, mapping),
  }
}

async function recordFailure(
  ctx: RuntimeContext,
  call: ToolCall,
  started: number,
  tool: RegisteredTool | undefined,
  code: ErrorCode,
  reason: string,
  details?: Record<string, unknown>
): Promise<ToolRunResult> {
  const elapsedMs = (ctx.now ?? Date.now)() - started
  const auditId = nextAuditId()

  await ctx.audit.write({
    id: auditId,
    at: new Date().toISOString(),
    actorId: ctx.actor.id,
    actorName: ctx.actor.name,
    taskId: ctx.task.id,
    tool: call.tool,
    riskLevel: tool?.manifest.riskLevel ?? 'R0',
    ok: false,
    code,
    inputHash: hashInput(call.args),
    elapsedMs,
  })

  return details ? { ok: false, code, reason, details, elapsedMs } : { ok: false, code, reason, elapsedMs }
}

interface VerificationOutcome {
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly reason?: string
  readonly details?: Record<string, unknown>
}

async function verify(ctx: RuntimeContext, tool: RegisteredTool, mapping: MappingContext): Promise<VerificationOutcome> {
  const spec = tool.binding.verify
  if (!spec) return { ok: true }

  const target = ctx.registry.get(spec.tool)
  if (!target) return { ok: false, code: 'NOT_FOUND', reason: 'VERIFY_TOOL_NOT_FOUND', details: { tool: spec.tool } }

  const verifyArgs = applyMapping(spec.args, mapping) ?? {}
  const verifyMapping: MappingContext = { ...mapping, args: verifyArgs }

  let response: TransportResponse
  try {
    response = await ctx.transport.request(buildRequest(target.binding, verifyMapping))
  } catch (error) {
    return { ok: false, code: 'UPSTREAM_UNAVAILABLE', reason: 'VERIFY_TRANSPORT_ERROR', details: { message: errorMessage(error) } }
  }

  if (!evaluateAssertion(response.data, spec.expect)) {
    return { ok: false, code: 'PRECONDITION_FAILED', reason: 'VERIFY_ASSERTION_FAILED', details: { tool: spec.tool } }
  }

  return { ok: true }
}

/**
 * 单步执行：解析工具 → 授权 → 组合 → 执行 → 核验 → 审计。
 *
 * 选工具这一环由调用方（模型或规则）负责，运行时只接收已确定的调用。
 */
export async function runTool(ctx: RuntimeContext, call: ToolCall): Promise<ToolRunResult> {
  const clock = ctx.now ?? Date.now
  const started = clock()

  const tool = ctx.registry.get(call.tool)
  if (!tool) return recordFailure(ctx, call, started, undefined, 'NOT_FOUND', 'TOOL_NOT_FOUND')

  const authorization = authorize({ actor: ctx.actor, tool: tool.manifest, scope: ctx.scope })
  if (!authorization.ok) return recordFailure(ctx, call, started, tool, authorization.code, authorization.reason, authorization.details)

  const composition = compose(
    { status: ctx.task.status, granularity: ctx.task.granularity },
    { name: tool.manifest.name, kind: tool.manifest.kind, granularity: tool.manifest.granularity }
  )
  if (!composition.ok) return recordFailure(ctx, call, started, tool, composition.code, composition.reason, composition.details)

  const mapping: MappingContext = {
    args: call.args,
    actor: { id: ctx.actor.id, token: ctx.actor.token },
    task: { id: ctx.task.id },
  }

  let response: TransportResponse
  try {
    response = await ctx.transport.request(buildRequest(tool.binding, mapping))
  } catch (error) {
    return recordFailure(ctx, call, started, tool, 'UPSTREAM_UNAVAILABLE', 'TRANSPORT_ERROR', { message: errorMessage(error) })
  }

  const successWhen = tool.binding.request.successWhen
  if (successWhen && !evaluateAssertion(response.data, successWhen)) {
    return recordFailure(ctx, call, started, tool, 'PRECONDITION_FAILED', 'SUCCESS_ASSERTION_FAILED')
  }

  const verification = await verify(ctx, tool, mapping)
  if (!verification.ok) {
    return recordFailure(ctx, call, started, tool, verification.code ?? 'PRECONDITION_FAILED', verification.reason ?? 'VERIFY_FAILED', verification.details)
  }

  const elapsedMs = clock() - started
  const auditId = nextAuditId()

  await ctx.audit.write({
    id: auditId,
    at: new Date().toISOString(),
    actorId: ctx.actor.id,
    actorName: ctx.actor.name,
    taskId: ctx.task.id,
    tool: tool.manifest.name,
    riskLevel: tool.manifest.riskLevel,
    ok: true,
    inputHash: hashInput(call.args),
    elapsedMs,
  })

  return { ok: true, tool: tool.manifest.name, data: response.data, elapsedMs, auditId }
}
