import type { ErrorCode } from '@eosway/lodestar-spec'

import { hashInput } from '../audit.js'
import type { RegisteredTool } from '../registry.js'
import { DEFAULT_STEP_PURPOSE, type RuntimeContext, type ToolCall, type ToolRunResult } from './contracts.js'
import { nextAuditId } from './audit-id.js'
import { sampleInput, sampleOutput, withRedactFlag } from './samples.js'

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
  responseData?: unknown
): Promise<ToolRunResult> {
  const elapsedMs = (ctx.now ?? Date.now)() - started
  const auditId = nextAuditId()
  const input = sampleInput(tool, call.args)
  // 失败也要留下「后端回了什么」：4xx/5xx、成功断言不成立时最需要的正是这段。
  // 传输层没有 response（超时、连接失败）时 `responseData` 是 undefined，就不落。
  const output = responseData === undefined ? { redactFailed: false } : sampleOutput(tool, responseData)

  await ctx.audit.write({
    id: auditId,
    at: new Date().toISOString(),
    actorId: ctx.actor.id,
    actorName: ctx.actor.name,
    taskId: ctx.task.id,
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
    capset: tool?.provenance?.capset,
    capsetVersion: tool?.provenance?.version,
  })

  return details ? { ok: false, code, reason, details, elapsedMs } : { ok: false, code, reason, elapsedMs }
}
