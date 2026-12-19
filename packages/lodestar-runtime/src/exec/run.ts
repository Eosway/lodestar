import { authorize, safeAssertion } from '@eosway/lodestar-core'
import { describeError, ERROR_HTTP_STATUS, isWriteKind, type ErrorCode } from '@eosway/lodestar-spec'

import { hashInput } from '../audit.js'
import { confirmationArgsDigest, confirmationSecretProblem } from '../confirmation.js'
import { verifyOperationProof } from '../governance/proof.js'
import { applyExtract, type MappingContext } from '../mapping.js'
import { PathParamMissError } from '../path-template.js'
import type { RegisteredTool } from '../registry.js'
import type { TransportRequest, TransportResponse } from '../transport.js'
import { chartHintOf, projectChart } from './chart.js'
import { compose } from './compose.js'
import { admitWrite } from './write-slot.js'
import type { RuntimeContext, ToolCall, ToolRunResult } from './contracts.js'
import { nextAuditId } from './audit-id.js'
import { httpErrorCode, transportErrorCode } from './errors.js'
import { auditHead, auditTail, recordFailure } from './record.js'
import { buildRequest } from './request.js'
import { retryableCodesOf } from './retry.js'
import { sampleInput, sampleOutput, withRedactFlag } from './samples.js'
import { isUiToolKind, validateUiDraft, type UiCommand } from './ui.js'
import { verify } from './verify.js'

/**
 * 这个 `Content-Type` 是不是 JSON 家族。
 *
 * 认 `application/json`、`text/json`、`application/problem+json` 这类 `+json` 后缀；
 * 大小写与参数（`; charset=utf-8`）都不影响判定。空串按「不是 JSON」处理——传输层只在拿到
 * 头时才设置这个字段，空串意味着头存在但没值，与「没有头」不是一回事。
 */
function isJsonContentType(contentType: string): boolean {
  return /(^|[/+])json\b/i.test(contentType)
}

/**
 * 响应体的前 200 字符，给 `details.bodyPreview` 用。
 *
 * 字符串直接截（HTML 登录页就是字符串）；其它形状序列化后再截。序列化失败（循环引用）时只报
 * 类型名——这条路径是「让排查有据可查」，不该因为取样本身失败而盖掉真正的错误。
 */
function previewOf(data: unknown): string {
  const text =
    typeof data === 'string'
      ? data
      : (() => {
          try {
            return JSON.stringify(data) ?? String(data)
          } catch {
            return `[${typeof data}]`
          }
        })()
  return text.slice(0, 200)
}

/**
 * `precheckCall` 的结论：放行时带回注册项，拒绝时带回与 `runTool` 失败臂同形的四元组。
 */
export type PrecheckResult =
  | { readonly ok: true; readonly tool: RegisteredTool }
  | { readonly ok: false; readonly tool?: RegisteredTool; readonly code: ErrorCode; readonly reason: string; readonly details?: Record<string, unknown> }

/**
 * `runTool` 前段的确定性判定：注册表查找 → 执行平面 → 授权 → 组合 → 入参校验。
 *
 * **纯函数**：不写库、不发事件、不占写槽、不消耗步数（步数上限是 run 级预算，留在 `runTool`）。
 * 判定只有这一份实现：`runTool` 自己调它，适配器在请求审批之前也调它——预检不通过的写调用
 * 不该先弹一张注定被拒的确认卡。预检通过**不是**通行证：`runTool` 仍会再判一次（执法者在执行处），
 * 两次之间权限被收回、任务状态变了，照样在 `runTool` 被拒。
 */
export function precheckCall(ctx: RuntimeContext, call: { tool: string; args: Record<string, unknown> }): PrecheckResult {
  const tool = ctx.registry.get(call.tool)
  if (!tool) return { ok: false, code: 'NOT_FOUND', reason: 'TOOL_NOT_FOUND' }

  if (tool.manifest.executionPlane !== 'backend') {
    // 按 **kind** 白名单放行，不按 `executionPlane` 字段本身放行：只认识三个 UI kind，
    // 且它们必须声明为 frontend 平面。声明是资产写的，不是运行时校验过的能力。
    if (!isUiToolKind(tool.manifest.kind) || tool.manifest.executionPlane !== 'frontend') {
      return {
        ok: false,
        tool,
        code: 'PRECONDITION_FAILED',
        reason: 'EXECUTION_PLANE_NOT_SUPPORTED',
        details: { plane: tool.manifest.executionPlane },
      }
    }
  } else if (isUiToolKind(tool.manifest.kind)) {
    return {
      ok: false,
      tool,
      code: 'PRECONDITION_FAILED',
      reason: 'EXECUTION_PLANE_NOT_SUPPORTED',
      details: { plane: tool.manifest.executionPlane },
    }
  }

  const authorization = authorize({ actor: ctx.actor, tool: tool.manifest })
  if (!authorization.ok) return { ok: false, tool, code: authorization.code, reason: authorization.reason, details: authorization.details }

  const composition = compose(
    {
      status: ctx.statusProvider?.() ?? ctx.task.status,
      granularity: ctx.task.granularity,
      compensationTools: ctx.compensationTools,
    },
    { name: tool.manifest.name, kind: tool.manifest.kind, granularity: tool.manifest.granularity }
  )
  if (!composition.ok) return { ok: false, tool, code: composition.code, reason: composition.reason, details: composition.details }

  const inputCheck = tool.validateInput?.(call.args)
  if (inputCheck !== undefined && !inputCheck.ok) {
    // 结构化 errors 与 missing 一一透传；missing 恒为数组（pinned by v41-input-validator）。
    // 键名保持 `missingArgs`，与授权层 `details.missing`（缺的权限名）区分。
    return {
      ok: false,
      tool,
      code: 'INVALID_ARGUMENT',
      reason: 'INPUT_SCHEMA_VIOLATION',
      details: { errors: inputCheck.errors, missingArgs: inputCheck.missing },
    }
  }

  return { ok: true, tool }
}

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

  const pre = precheckCall(ctx, call)
  if (!pre.ok) return fail(pre.tool, pre.code, pre.reason, pre.details)
  const tool = pre.tool

  // 写类禁止并行（决策 52）：同一 run 内已有未结算的写调用时，这一笔直接拒，不排进闸门去等。
  // 读类不进槽，并行读是正常用法。
  const slot = admitWrite(ctx, tool.manifest, stepIndex)
  if (!slot.ok) {
    // 键名带 `holder`：同一行里 `tool` 是「这一笔想调什么」，`details.tool` 曾经是「在飞那笔是
    // 什么」——同名不同义，读审计的人几乎必然会认错一次。
    return fail(tool, 'PRECONDITION_FAILED', 'WRITE_IN_FLIGHT', {
      holderTool: slot.holder.tool,
      holderStepIndex: slot.holder.stepIndex,
      // 只给码，模型看到的是一句它无法行动的判决；这句提示是它下一轮唯一能照着做的事。
      hint: `a second write cannot start until the first one settles: ${slot.holder.tool} at step ${slot.holder.stepIndex} is still in flight`,
    })
  }

  try {
    // 旧确认闸门退场后，宿主执行缝内不再有等待分支；保留 0 供 tool.end 字段兼容。
    const waitMs = 0
    if (tool.manifest.confirmation?.required === true) {
      // 铸牌与验签必须用同一个摘要值：算一次、两处共用，各算一次只会在将来某次改动后悄悄分叉。
      const argsDigest = confirmationArgsDigest(call.args)
      if (call.operationProof !== undefined || call.operationProofBinding !== undefined) {
        const secretProblem = confirmationSecretProblem(ctx.confirmationSecret)
        const proofBinding = call.operationProofBinding
        let proofFailure: { code: ErrorCode; reason: string; details: Record<string, unknown> } | undefined
        if (call.operationProof === undefined) {
          proofFailure = { code: 'CONFIRMATION_REQUIRED', reason: 'CONFIRMATION_PROOF_REQUIRED', details: { tool: tool.manifest.name } }
        } else if (proofBinding === undefined) {
          proofFailure = {
            code: 'CONFIRMATION_INVALID',
            reason: 'CONFIRMATION_PROOF_BINDING_MISSING',
            details: { tool: tool.manifest.name },
          }
        } else if (secretProblem !== undefined) {
          proofFailure = {
            code: 'CONFIRMATION_INVALID',
            reason: 'CONFIRMATION_SECRET_MISSING',
            details: { tool: tool.manifest.name },
          }
        } else {
          const verdict = verifyOperationProof(call.operationProof, proofBinding, ctx.confirmationSecret ?? '', Math.floor(clock() / 60_000))
          if (!verdict.ok) {
            if (verdict.reason === 'expired') {
              proofFailure = {
                code: 'CONFIRMATION_EXPIRED',
                reason: 'CONFIRMATION_PROOF_EXPIRED',
                details: { tool: tool.manifest.name, exp: proofBinding.exp },
              }
            } else {
              proofFailure = {
                code: 'CONFIRMATION_INVALID',
                reason: `CONFIRMATION_PROOF_${verdict.reason.toUpperCase()}`,
                details: { tool: tool.manifest.name },
              }
            }
          } else if (proofBinding.actorId !== ctx.actor.id) {
            proofFailure = {
              code: 'CONFIRMATION_INVALID',
              reason: 'CONFIRMATION_PROOF_ACTOR_MISMATCH',
              details: { tool: tool.manifest.name },
            }
          } else if (proofBinding.argsDigest !== argsDigest) {
            proofFailure = {
              code: 'CONFIRMATION_INVALID',
              reason: 'CONFIRMATION_PROOF_ARGS',
              details: { tool: tool.manifest.name },
            }
          }
        }
        started = clock()
        if (proofFailure !== undefined) {
          return fail(tool, proofFailure.code, proofFailure.reason, proofFailure.details, undefined, undefined, 0)
        }
      } else {
        // 旧 v1 confirmationToken 路径已退场：无 v2 proof/binding 一律拒绝，不验签、不放行。
        started = clock()
        return fail(tool, 'CONFIRMATION_REQUIRED', 'CONFIRMATION_TOKEN_REQUIRED', { tool: tool.manifest.name }, undefined, undefined, 0)
      }
    }

    const idempotency = 'idempotency' in tool.manifest ? tool.manifest.idempotency : undefined
    if (idempotency?.required === true && !call.idempotencyKey) {
      return fail(tool, 'INVALID_ARGUMENT', 'IDEMPOTENCY_KEY_REQUIRED', { tool: tool.manifest.name })
    }

    // 前端平面在这里与后端分手：上面那一段（授权、组合、入参、确认、幂等）两边同路，
    // 下面每一行都是「准备把请求发出去」。UI 三 kind 不出站、不核验，只产出等待 server
    // 结算后持久化/发布的内部命令；参数语义只在本分支（经 UI 校验器）执法。
    if (tool.manifest.executionPlane === 'frontend') {
      const callToolCallId = call.toolCallId !== undefined && call.toolCallId.length > 0 ? call.toolCallId : undefined
      const contextToolCallId = ctx.toolCallId !== undefined && ctx.toolCallId.length > 0 ? ctx.toolCallId : undefined
      const inputToolCallId = callToolCallId ?? contextToolCallId
      const validated = validateUiDraft(tool, call.args, ctx.routes, inputToolCallId)
      if (!validated.ok) {
        // 失败详情只带工具名，不回显 route/query/target/text 原文或 secret。
        return fail(tool, validated.code, validated.reason, { tool: tool.manifest.name })
      }

      if (ctx.uiSink === undefined) {
        // 没有受治理 sink 等于命令无人接收；不得合成成功，也不得在这里发布/写库。
        return fail(tool, 'PRECONDITION_FAILED', 'ui_sink_unavailable', { tool: tool.manifest.name })
      }
      let prepared: ReturnType<typeof ctx.uiSink>
      try {
        prepared = ctx.uiSink(validated.draft)
      } catch {
        return fail(tool, 'PRECONDITION_FAILED', 'ui_sink_unavailable', { tool: tool.manifest.name })
      }
      if (prepared.status !== 'prepared') {
        return fail(
          tool,
          'PRECONDITION_FAILED',
          prepared.reason === 'ui_consumer_unavailable' || prepared.reason === 'ui_attempt_unavailable' ? prepared.reason : 'ui_sink_unavailable',
          { tool: tool.manifest.name }
        )
      }
      if (typeof prepared.operationId !== 'string' || prepared.operationId.length === 0) {
        return fail(tool, 'PRECONDITION_FAILED', 'ui_sink_unavailable', { tool: tool.manifest.name })
      }
      const sinkToolCallId = typeof prepared.toolCallId === 'string' && prepared.toolCallId.length > 0 ? prepared.toolCallId : undefined
      const toolCallId = sinkToolCallId ?? inputToolCallId
      let command: UiCommand
      if (validated.draft.command === 'navigate') {
        command = {
          command: 'navigate',
          operationId: prepared.operationId,
          ...(toolCallId === undefined ? {} : { toolCallId }),
          route: validated.draft.route,
          ...(validated.draft.query === undefined ? {} : { query: validated.draft.query }),
        }
      } else if (validated.draft.command === 'highlight') {
        command = {
          command: 'highlight',
          operationId: prepared.operationId,
          ...(toolCallId === undefined ? {} : { toolCallId }),
          target: validated.draft.target,
        }
      } else {
        command = {
          command: 'toast',
          operationId: prepared.operationId,
          ...(toolCallId === undefined ? {} : { toolCallId }),
          text: validated.draft.text,
        }
      }

      const elapsedMs = clock() - started
      const auditId = nextAuditId()
      const input = sampleInput(tool, call.args)

      // 审计行照常落：`httpStatus` 与 `output` 都没有——没有出站，也没有可采样的响应体。
      await ctx.audit.write({
        ...auditHead(ctx, auditId),
        tool: tool.manifest.name,
        riskLevel: tool.manifest.riskLevel,
        ok: true,
        // prepared 只表示已交给 server 待结算；是否持久化/发布由 server 结算事务决定，这里不等 ack。
        reason: withRedactFlag('UI_COMMAND_PREPARED', input.redactFailed),
        inputHash: hashInput(call.args),
        elapsedMs,
        stepIndex,
        ...(input.input === undefined ? {} : { input: input.input }),
        ...auditTail(tool),
      })

      return { ok: true, tool: tool.manifest.name, data: command, elapsedMs, auditId, waitMs }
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

    // 2xx 但不是 JSON：典型是基地址少一段、请求被网关路由成 SPA 页面，网关用 200 回一页登录 HTML。
    // 不拦这一下，后面 `successWhen` 判 `$.error === 0` 必然不成立，报 `PRECONDITION_FAILED /
    // SUCCESS_ASSERTION_FAILED`——六条调用全报同一个码，排查方向被带到 token 与参数上。
    // `contentType` 缺省时**不判定**：没有证据就保真，让老传输层的行为原样保留。
    if (response.contentType !== undefined && !isJsonContentType(response.contentType)) {
      return fail(
        tool,
        'UPSTREAM_NOT_JSON',
        'NON_JSON_CONTENT_TYPE',
        {
          contentType: response.contentType,
          // 审计行的 `httpStatus` 记的是「映射后的状态」（502，与 OUTPUT_INVALID 一致）；
          // 上游真实回的是 2xx，这个事实单独留在 details 里，否则排查时看不到「它居然回了 200」。
          upstreamStatus: response.status,
          bodyPreview: previewOf(response.data),
          hint: 'upstream returned a non-JSON body: a gateway login page or a wrong base URL looks like this (check the binding path and the transport base URL)',
        },
        ERROR_HTTP_STATUS.UPSTREAM_NOT_JSON,
        response.data
      )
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
    // 图表投影取自**原始响应体**（与 `outputSchema` 同一个观察对象）：资产声明的路径写的是后端字段，
    // 而 `data` 已经被 `extract` 投影过，再按原路径去取多半取不到。
    // 没声明 `ui.chart` 或取不全时返回 `undefined`——不发先空图，也不影响这次调用的成败。
    const chartHint = chartHintOf(tool.manifest.ui)
    const chart = chartHint === undefined ? undefined : projectChart(response.data, chartHint)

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
      ...(input.input === undefined ? {} : { input: input.input }),
      ...(output.output === undefined ? {} : { output: output.output }),
      ...auditTail(tool),
    })

    return { ok: true, tool: tool.manifest.name, data, ...(chart === undefined ? {} : { chart }), elapsedMs, auditId, waitMs }
  } finally {
    // 等待期间的取消、超时、异常都从这里出去：不在 finally 里注销，一次中止就会把写槽永久占住。
    slot.release()
  }
}
