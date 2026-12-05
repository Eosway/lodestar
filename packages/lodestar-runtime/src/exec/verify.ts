import { authorize, compose } from '@eosway/lodestar-core'
import { describeError, isWriteKind, type ErrorCode } from '@eosway/lodestar-spec'

import { hashInput } from '../audit.js'
import { applyMapping, type MappingContext } from '../mapping.js'
import { PathParamMissError } from '../path-template.js'
import type { RegisteredTool } from '../registry.js'
import type { TransportResponse } from '../transport.js'
import { DEFAULT_STEP_PURPOSE, type RuntimeContext } from './contracts.js'
import { nextAuditId } from './audit-id.js'
import { httpErrorCode, transportErrorCode } from './errors.js'
import { buildRequest } from './request.js'
import { safeAssertion } from './samples.js'

export interface VerificationOutcome {
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly reason?: string
  readonly details?: Record<string, unknown>
}

export async function verify(ctx: RuntimeContext, tool: RegisteredTool, mapping: MappingContext, stepIndex: number): Promise<VerificationOutcome> {
  const spec = tool.binding.verify
  if (!spec) return { ok: true }

  const target = ctx.registry.get(spec.tool)
  if (!target) return { ok: false, code: 'NOT_FOUND', reason: 'VERIFY_TOOL_NOT_FOUND', details: { tool: spec.tool } }
  if (isWriteKind(target.manifest.kind)) {
    return { ok: false, code: 'PRECONDITION_FAILED', reason: 'VERIFY_TOOL_MUST_BE_READONLY', details: { tool: spec.tool } }
  }
  if (target.binding.verify) {
    return { ok: false, code: 'PRECONDITION_FAILED', reason: 'VERIFY_TOOL_MUST_BE_SIMPLE', details: { tool: spec.tool } }
  }

  const authorization = authorize({ actor: ctx.actor, tool: target.manifest })
  if (!authorization.ok) return authorization

  const composition = compose(
    {
      status: ctx.statusProvider?.() ?? ctx.task.status,
      granularity: ctx.task.granularity,
      compensationTools: ctx.compensationTools,
    },
    { name: target.manifest.name, kind: target.manifest.kind, granularity: target.manifest.granularity }
  )
  if (!composition.ok) return composition

  const verifyArgs = applyMapping(spec.args, mapping) ?? {}
  const verifyMapping: MappingContext = { ...mapping, args: verifyArgs }
  const clock = ctx.now ?? Date.now
  const started = clock()
  let response: TransportResponse
  try {
    response = await ctx.transport.request(buildRequest(target.binding, verifyMapping, { timeoutMs: target.manifest.timeoutMs, signal: ctx.signal }))
  } catch (error) {
    // 核验路径出站前的占位缺值同样是参数问题，不能被说成上游不可用。
    // 但不能记成调用方的 `INVALID_ARGUMENT`：主调用已经出站成功，写类工具会被当成「改参数重试」
    // 再发一次同样的写。判 `PRECONDITION_FAILED`，并用 `VERIFY_` 前缀与主调用侧的
    // `PATH_PARAM_MISSING` 区分开——两条审计行只有阶段不同，码相同会让读者以为是同一件事。
    const missed = error instanceof PathParamMissError
    const code = missed ? 'PRECONDITION_FAILED' : transportErrorCode(error)
    const reason = missed ? 'VERIFY_PATH_PARAM_MISSING' : 'VERIFY_TRANSPORT_ERROR'
    const details = missed ? { missing: error.param } : { message: describeError(error) }
    await ctx.audit.write({
      id: nextAuditId(),
      at: new Date().toISOString(),
      actorId: ctx.actor.id,
      actorName: ctx.actor.name,
      taskId: ctx.task.id,
      tool: target.manifest.name,
      riskLevel: target.manifest.riskLevel,
      ok: false,
      code,
      reason,
      details,
      inputHash: hashInput(verifyArgs),
      elapsedMs: clock() - started,
      stepIndex,
      purpose: DEFAULT_STEP_PURPOSE,
      capset: target.provenance?.capset,
      capsetVersion: target.provenance?.version,
    })
    return { ok: false, code, reason, details }
  }

  const httpOk = response.status >= 200 && response.status < 300
  const assertionOk = httpOk && safeAssertion(response.data, spec.expect)
  const code = httpOk ? (assertionOk ? undefined : 'PRECONDITION_FAILED') : httpErrorCode(response.status)
  const reason = httpOk ? (assertionOk ? undefined : 'VERIFY_ASSERTION_FAILED') : `VERIFY_HTTP_STATUS_${response.status}`

  await ctx.audit.write({
    id: nextAuditId(),
    at: new Date().toISOString(),
    actorId: ctx.actor.id,
    actorName: ctx.actor.name,
    taskId: ctx.task.id,
    tool: target.manifest.name,
    riskLevel: target.manifest.riskLevel,
    ok: httpOk && assertionOk,
    code,
    reason,
    details: { expected: spec.expect },
    httpStatus: response.status,
    inputHash: hashInput(verifyArgs),
    elapsedMs: clock() - started,
    stepIndex,
    purpose: DEFAULT_STEP_PURPOSE,
    capset: target.provenance?.capset,
    capsetVersion: target.provenance?.version,
  })

  if (!httpOk) return { ok: false, code, reason, details: { status: response.status } }
  if (!assertionOk) return { ok: false, code: 'PRECONDITION_FAILED', reason: 'VERIFY_ASSERTION_FAILED', details: { tool: spec.tool } }
  return { ok: true }
}
