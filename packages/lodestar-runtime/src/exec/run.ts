import { authorize, compose, safeAssertion } from '@eosway/lodestar-core'
import { describeError, ERROR_HTTP_STATUS, isWriteKind, type ErrorCode } from '@eosway/lodestar-spec'

import { hashInput } from '../audit.js'
import { confirmationArgsDigest } from '../confirmation.js'
import { applyExtract, type MappingContext } from '../mapping.js'
import { PathParamMissError } from '../path-template.js'
import type { RegisteredTool } from '../registry.js'
import type { TransportRequest, TransportResponse } from '../transport.js'
import { confirmGate } from './confirm-gate.js'
import { DEFAULT_STEP_PURPOSE, type RuntimeContext, type ToolCall, type ToolRunResult } from './contracts.js'
import { nextAuditId } from './audit-id.js'
import { httpErrorCode, transportErrorCode } from './errors.js'
import { auditHead, auditTail, recordFailure } from './record.js'
import { buildRequest } from './request.js'
import { retryableCodesOf } from './retry.js'
import { sampleInput, sampleOutput, withRedactFlag } from './samples.js'
import { verify } from './verify.js'

/**
 * 单步执行：解析工具 → 授权 → 组合 → 确认/幂等 → 执行 → 核验 → 审计。
 *
 * 选工具这一环由调用方（模型或规则）负责，运行时只接收已确定的调用。
 */
export async function runTool(ctx: RuntimeContext, call: ToolCall): Promise<ToolRunResult> {
  const clock = ctx.now ?? Date.now
  /**
   * `elapsedMs` 的计时起点。
   *
   * 它不是「调用进门」的时刻：确认闸门之前那一段（等人按下按钮）单独记在 `waitMs` 里，
   * 一旦闸门放行就把它推到那一刻，`elapsedMs` 只覆盖**出站 + 核验**——否则一条等了 5 分钟的
   * 调用会在审计里显示成「工具执行了 5 分钟」，而真正花时间的是人。
   *
   * 闸门之前就失败的调用（步数上限、工具不存在、授权、组合、入参校验、确认被拒）用它算出的
   * 值接近 0：那几段都是本地判断，没有等待也没有出站。
   */
  let started = clock()
  const stepIndex = ctx.steps?.next() ?? 0
  const fail = (
    tool: RegisteredTool | undefined,
    code: ErrorCode,
    reason: string,
    details?: Record<string, unknown>,
    httpStatus?: number,
    responseData?: unknown,
    waitMs = 0
  ): Promise<ToolRunResult> => recordFailure(ctx, call, started, stepIndex, tool, code, reason, details, httpStatus, responseData, waitMs)

  if (stepIndex > 0 && ctx.maxToolCalls !== undefined && stepIndex > ctx.maxToolCalls) {
    // 归属看「它想调什么」，结果看「发生了什么」（decision 32）：被拦下的调用要调的就是这个工具，
    // 风险等级与能力集照实记；但结果侧仍是「未执行」——没有 httpStatus、没有 output。
    // 未知工具名（句柄拿不到）只能记「有个调用被拦」，名字进 details 供筛选用。
    const blocked = ctx.registry.get(call.tool)
    return fail(blocked, 'STEP_LIMIT', 'TOOL_CALL_LIMIT_EXCEEDED', {
      max: ctx.maxToolCalls,
      stepIndex,
      ...(blocked === undefined ? { blockedTool: call.tool } : {}),
    })
  }

  const tool = ctx.registry.get(call.tool)
  if (!tool) return fail(undefined, 'NOT_FOUND', 'TOOL_NOT_FOUND')

  if (tool.manifest.executionPlane !== 'backend') {
    return fail(tool, 'PRECONDITION_FAILED', 'EXECUTION_PLANE_NOT_SUPPORTED', {
      plane: tool.manifest.executionPlane,
    })
  }

  const authorization = authorize({ actor: ctx.actor, tool: tool.manifest })
  if (!authorization.ok) return fail(tool, authorization.code, authorization.reason, authorization.details)

  const composition = compose(
    {
      status: ctx.statusProvider?.() ?? ctx.task.status,
      granularity: ctx.task.granularity,
      compensationTools: ctx.compensationTools,
    },
    { name: tool.manifest.name, kind: tool.manifest.kind, granularity: tool.manifest.granularity }
  )
  if (!composition.ok) return fail(tool, composition.code, composition.reason, composition.details)

  const inputCheck = tool.validateInput?.(call.args)
  if (inputCheck !== undefined && !inputCheck.ok) {
    return fail(tool, 'INVALID_ARGUMENT', 'INPUT_SCHEMA_VIOLATION', { errors: inputCheck.errors })
  }

  // 确认等待时长：只在这一处累加，成功/失败都带出去，tool.end 才有「其中多少时间在等人」。
  let waitMs = 0
  if (tool.manifest.confirmation?.required === true) {
    // 铸牌与验签必须用同一个摘要值：算一次、两处共用，各算一次只会在将来某次改动后悄悄分叉。
    const argsDigest = confirmationArgsDigest(call.args)
    const outcome = await confirmGate(ctx, tool, call, stepIndex, argsDigest)
    waitMs = outcome.waitMs
    // 闸门之后重新起表：等人那段时间已经在 `waitMs` 里，再算进 `elapsedMs` 就是把两件事记成一笔。
    started = clock()
    if (!outcome.ok) {
      const { code, reason, details } = outcome.failure
      return fail(tool, code, reason, details, undefined, undefined, waitMs)
    }
  }

  const idempotency = 'idempotency' in tool.manifest ? tool.manifest.idempotency : undefined
  if (idempotency?.required === true && !call.idempotencyKey) {
    return fail(tool, 'INVALID_ARGUMENT', 'IDEMPOTENCY_KEY_REQUIRED', { tool: tool.manifest.name })
  }

  const mapping: MappingContext = {
    args: call.args,
    actor: { id: ctx.actor.id },
    task: { id: ctx.task.id },
  }
  let request: TransportRequest
  try {
    request = buildRequest(tool.binding, mapping, {
      timeoutMs: tool.manifest.timeoutMs,
      signal: ctx.signal,
      idempotencyKey: call.idempotencyKey,
    })
  } catch (error) {
    // 占位缺值在这里就失败：一次出站都不发，避免打到别的资源上。
    if (error instanceof PathParamMissError) {
      return fail(tool, 'INVALID_ARGUMENT', 'PATH_PARAM_MISSING', { missing: error.param })
    }
    throw error
  }

  // 幂等键是调用标识，不是重复写的许可：后端不认这个键，重试就是真的重复写。
  // 所以写类恒发一次，manifest 声明多少都不放宽；读类才按 retry 配置重试。
  const write = isWriteKind(tool.manifest.kind)
  const maxAttempts = write ? 1 : Math.max(1, tool.manifest.retry.maxAttempts + 1)
  const canRetry = !write
  const retryable = retryableCodesOf(tool.manifest)
  let response: TransportResponse | undefined
  let lastError: unknown

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      response = await ctx.transport.request(request)
      // `status >= 400` 是前置条件：`httpErrorCode` 对 3xx 也给 `UPSTREAM_UNAVAILABLE`，
      // 不加这道判断会顺手把重定向也变成可重试，等于扩大默认面。
      if (response.status >= 400 && canRetry && attempt < maxAttempts - 1 && retryable.has(httpErrorCode(response.status))) {
        response = undefined
        continue
      }
      break
    } catch (error) {
      lastError = error
      if (!canRetry || attempt === maxAttempts - 1) break
    }
  }

  if (!response) {
    const code = lastError === undefined ? 'UPSTREAM_UNAVAILABLE' : transportErrorCode(lastError)
    return fail(tool, code, lastError === undefined ? 'UPSTREAM_RETRY_EXHAUSTED' : 'TRANSPORT_ERROR', {
      message: lastError === undefined ? 'upstream retry exhausted' : describeError(lastError),
    })
  }

  if (response.status < 200 || response.status >= 300) {
    const code = httpErrorCode(response.status)
    return fail(tool, code, `HTTP_STATUS_${response.status}`, { status: response.status }, response.status, response.data)
  }

  let data: unknown
  // 审计采样点：成功判定之后、extract 之前的原始响应体（不含响应头）。
  let rawOutput: unknown
  try {
    const successWhen = tool.binding.request.successWhen
    if (successWhen && !safeAssertion(response.data, successWhen)) {
      return fail(tool, 'PRECONDITION_FAILED', 'SUCCESS_ASSERTION_FAILED', undefined, response.status, response.data)
    }

    rawOutput = response.data

    // 校验的是**上游原始响应体**（信封），不是投影后的值：`outputSchema` 在真实能力包里描述的是
    // `error` / `errMsg` / `result` 这层信封，投影形状由 binding 的 `extract` 决定、错了由
    // `ExtractMissError` 兜。失败响应不会走到这里（`successWhen` 不成立在上面就返回了）。
    const outputCheck = tool.validateOutput?.(response.data)
    if (outputCheck !== undefined && !outputCheck.ok) {
      return fail(
        tool,
        'OUTPUT_INVALID',
        'OUTPUT_SCHEMA_VIOLATION',
        { schema: 'outputSchema', error: outputCheck.error, upstreamStatus: response.status },
        ERROR_HTTP_STATUS.OUTPUT_INVALID,
        response.data
      )
    }

    data = applyExtract(tool.binding.request.extract, response.data)

    const verification = await verify(ctx, tool, mapping, stepIndex)
    if (!verification.ok) {
      return fail(
        tool,
        verification.code ?? 'PRECONDITION_FAILED',
        verification.reason ?? 'VERIFY_FAILED',
        verification.details,
        response.status,
        response.data
      )
    }
  } catch (error) {
    // 出站已经发生，必须留下失败审计，不能把异常直接抛给上层。
    return fail(tool, 'INTERNAL', 'RESPONSE_PROCESSING_FAILED', { message: describeError(error) }, response.status, response.data)
  }

  const elapsedMs = clock() - started
  const auditId = nextAuditId()
  const input = sampleInput(tool, call.args)
  const output = sampleOutput(tool, rawOutput)

  await ctx.audit.write({
    ...auditHead(ctx, auditId),
    tool: tool.manifest.name,
    riskLevel: tool.manifest.riskLevel,
    ok: true,
    reason: withRedactFlag(undefined, input.redactFailed || output.redactFailed),
    httpStatus: response.status,
    inputHash: hashInput(call.args),
    elapsedMs,
    stepIndex,
    purpose: DEFAULT_STEP_PURPOSE,
    ...(input.input === undefined ? {} : { input: input.input }),
    ...(output.output === undefined ? {} : { output: output.output }),
    ...auditTail(tool),
  })

  return { ok: true, tool: tool.manifest.name, data, elapsedMs, auditId, waitMs }
}
