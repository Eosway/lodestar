import { authorize, compose } from '@eosway/lodestar-core'
import { describeError, ERROR_HTTP_STATUS, isWriteKind, type ErrorCode } from '@eosway/lodestar-spec'

import { hashInput } from '../audit.js'
import { confirmationArgsDigest, normalizeConfirmationSecret, verifyConfirmation } from '../confirmation.js'
import { applyExtract, type MappingContext } from '../mapping.js'
import { PathParamMissError } from '../path-template.js'
import type { RegisteredTool } from '../registry.js'
import type { TransportRequest, TransportResponse } from '../transport.js'
import { awaitConfirmation } from './confirmation.js'
import {
  DEFAULT_CONFIRMATION_WAIT_MS,
  DEFAULT_STEP_PURPOSE,
  type ConfirmationDecision,
  type RuntimeContext,
  type ToolCall,
  type ToolRunResult,
} from './contracts.js'
import { nextAuditId } from './audit-id.js'
import { httpErrorCode, transportErrorCode } from './errors.js'
import { recordFailure } from './record.js'
import { buildRequest } from './request.js'
import { retryableCodesOf } from './retry.js'
import { safeAssertion, sampleInput, sampleOutput, withRedactFlag } from './samples.js'
import { verify } from './verify.js'

/**
 * 单步执行：解析工具 → 授权 → 组合 → 确认/幂等 → 执行 → 核验 → 审计。
 *
 * 选工具这一环由调用方（模型或规则）负责，运行时只接收已确定的调用。
 */
export async function runTool(ctx: RuntimeContext, call: ToolCall): Promise<ToolRunResult> {
  const clock = ctx.now ?? Date.now
  const started = clock()
  const stepIndex = ctx.steps?.next() ?? 0
  const fail = (
    tool: RegisteredTool | undefined,
    code: ErrorCode,
    reason: string,
    details?: Record<string, unknown>,
    httpStatus?: number,
    responseData?: unknown
  ): Promise<ToolRunResult> => recordFailure(ctx, call, started, stepIndex, tool, code, reason, details, httpStatus, responseData)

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

  if (tool.manifest.confirmation?.required === true) {
    // 铸牌与验签必须用同一个摘要值：算一次、两处共用，各算一次只会在将来某次改动后悄悄分叉。
    const argsDigest = confirmationArgsDigest(call.args)
    let token = call.confirmationToken
    if (token === undefined) {
      // 没有令牌且没有 gate：保持旧行为，立刻失败。已有部署与用例都走这条，不受影响。
      if (ctx.confirmation === undefined) {
        return fail(tool, 'CONFIRMATION_REQUIRED', 'CONFIRMATION_TOKEN_REQUIRED', { tool: tool.manifest.name })
      }

      // 有 gate：把「等人」这件事交给上层。runtime 不铸牌、不脱敏——只把这次调用的要素递过去，
      // 让服务端拿着它去请人确认，并决定签不签牌。
      const clock = ctx.now ?? Date.now
      const ttlMs = (tool.manifest.confirmation.ttlSeconds ?? DEFAULT_CONFIRMATION_WAIT_MS / 1000) * 1000
      const deadline = clock() + ttlMs
      const signal = ctx.signal ?? new AbortController().signal
      let decision: ConfirmationDecision
      try {
        decision = await awaitConfirmation(
          ctx.confirmation,
          {
            runId: ctx.task.id,
            stepIndex,
            tool: tool.manifest.name,
            riskLevel: tool.manifest.riskLevel,
            args: call.args,
            argsHash: argsDigest,
            actorId: ctx.actor.id,
            signal,
            expiresAt: new Date(deadline).toISOString(),
          },
          signal,
          deadline,
          clock
        )
      } catch {
        // gate 自己坏了，不能当成「人拒绝了」：那是两件不同的事，混起来会让人以为用户点过取消。
        // 内部串（例如 `SQLITE_BUSY: /var/data/lodestar.db is locked`）不进结果——它会流进事件、
        // 审计与模型上下文，只回一个固定短码，原串由实现方自己记到服务端日志。
        return fail(tool, 'INTERNAL', 'CONFIRMATION_GATE_FAILED', { tool: tool.manifest.name, reason: 'GATE_FAILED' })
      }

      switch (decision.kind) {
        case 'token':
          token = decision.token
          break
        case 'rejected':
          return fail(tool, 'CONFIRMATION_REJECTED', 'CONFIRMATION_REJECTED_BY_ACTOR', {
            tool: tool.manifest.name,
            ...(decision.comment === undefined || decision.comment.length === 0 ? {} : { comment: decision.comment }),
          })
        case 'cancelled':
          return fail(tool, 'CONFIRMATION_CANCELLED', 'CONFIRMATION_CANCELLED_BY_ACTOR', { tool: tool.manifest.name })
        case 'expired':
          return fail(tool, 'CONFIRMATION_EXPIRED', 'CONFIRMATION_WAIT_EXPIRED', { tool: tool.manifest.name })
      }
    }

    // 缺密钥不是「跳过验签」：调用方明明给了令牌却无法验证，只能按失败处理。
    // 取 CONFIRMATION_INVALID 而不是 CONFIRMATION_REQUIRED —— 后者会说「请提供令牌」，
    // 而调用方已经提供了；真实原因是服务端没配密钥，属于配置问题，不该让模型反复重试同一件事。
    // 空串与纯空白同样算未配置：空密钥等于公开密钥，任何人都能铸牌（decision 44）。
    const secret = normalizeConfirmationSecret(ctx.confirmationSecret)
    if (secret === undefined) {
      return fail(tool, 'CONFIRMATION_INVALID', 'CONFIRMATION_SECRET_MISSING', { tool: tool.manifest.name })
    }

    const verdict = verifyConfirmation(
      token,
      {
        runId: ctx.task.id,
        stepIndex,
        toolName: tool.manifest.name,
        argsHash: argsDigest,
        actorId: ctx.actor.id,
      },
      secret,
      Math.floor((ctx.now?.() ?? Date.now()) / 60_000)
    )
    if (!verdict.ok) {
      return verdict.kind === 'expired'
        ? fail(tool, 'CONFIRMATION_EXPIRED', 'CONFIRMATION_TOKEN_EXPIRED', { tool: tool.manifest.name, exp: verdict.exp })
        : fail(tool, 'CONFIRMATION_INVALID', `CONFIRMATION_TOKEN_${verdict.reason}`, { tool: tool.manifest.name })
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
    id: auditId,
    at: new Date().toISOString(),
    actorId: ctx.actor.id,
    actorName: ctx.actor.name,
    taskId: ctx.task.id,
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
    capset: tool.provenance?.capset,
    capsetVersion: tool.provenance?.version,
  })

  return { ok: true, tool: tool.manifest.name, data, elapsedMs, auditId }
}
