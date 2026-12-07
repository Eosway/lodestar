import type { ErrorCode } from '@eosway/lodestar-spec'

import { hashInput } from '../audit.js'
import type { RegisteredTool } from '../registry.js'
import type { AuditEvent } from '../audit.js'
import { DEFAULT_STEP_PURPOSE, type RuntimeContext, type ToolCall, type ToolRunResult } from './contracts.js'
import { nextAuditId } from './audit-id.js'
import { sampleInput, sampleOutput, withRedactFlag } from './samples.js'

/**
 * 审计行的公共头：每条记录都带、且都排在最前面。
 *
 * 只装配这些字段，是因为四处审计行的差异（`ok`/`code`/`reason`/`details`/`httpStatus`/采样/耗时）比共性大——
 * 硬收成一个 builder 会把判断藏进布尔参数里。
 */
export function auditHead(ctx: RuntimeContext, auditId: string): Pick<AuditEvent, 'id' | 'at' | 'actorId' | 'actorName' | 'taskId'> {
  return {
    id: auditId,
    at: new Date().toISOString(),
    actorId: ctx.actor.id,
    actorName: ctx.actor.name,
    taskId: ctx.task.id,
  }
}

/** 审计行的公共尾：归属信息，排在最后两个键。没有句柄就没有能力集来源。 */
export function auditTail(tool: RegisteredTool | undefined): Pick<AuditEvent, 'capset' | 'capsetVersion'> {
  return { capset: tool?.provenance?.capset, capsetVersion: tool?.provenance?.version }
}

export async function recordFailure(
  ctx: RuntimeContext,
  call: ToolCall,
  started: number,
  stepIndex: number,
  tool: RegisteredTool | undefined,
  code: ErrorCode,
  reason: string,
  details?: Record<string, unknown>,
  httpStatus?: number,
  responseData?: unknown,
  waitMs = 0
): Promise<ToolRunResult> {
  const elapsedMs = (ctx.now ?? Date.now)() - started
  const auditId = nextAuditId()
  const input = sampleInput(tool, call.args)
  // 失败也要留下「后端回了什么」：4xx/5xx、成功断言不成立时最需要的正是这段。
  // 传输层没有 response（超时、连接失败）时 `responseData` 是 undefined，就不落。
  const output = responseData === undefined ? { redactFailed: false } : sampleOutput(tool, responseData)

  await ctx.audit.write({
    ...auditHead(ctx, auditId),
    tool: call.tool,
    // 没有句柄就没有风险等级：R0 是判定结果，不是默认值。
    riskLevel: tool?.manifest.riskLevel,
    ok: false,
    code,
    reason: withRedactFlag(reason, input.redactFailed || output.redactFailed),
    details,
    httpStatus,
    inputHash: hashInput(call.args),
    elapsedMs,
    stepIndex,
    purpose: DEFAULT_STEP_PURPOSE,
    ...(input.input === undefined ? {} : { input: input.input }),
    ...(output.output === undefined ? {} : { output: output.output }),
    ...auditTail(tool),
  })

  return details ? { ok: false, code, reason, details, elapsedMs, waitMs } : { ok: false, code, reason, elapsedMs, waitMs }
}
