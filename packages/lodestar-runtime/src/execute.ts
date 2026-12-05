import { authorize, compose, evaluateAssertion, type Actor } from '@eosway/lodestar-core'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ERROR_HTTP_STATUS, isWriteKind, type ErrorCode, type Granularity, type RiskLevel, type TaskStatus } from '@eosway/lodestar-spec'

import { hashInput, type AuditSink } from './audit.js'
import { confirmationArgsDigest, normalizeConfirmationSecret, verifyConfirmation } from './confirmation.js'
import { applyExtract, applyMapping, type MappingContext } from './mapping.js'
import { fillPath, PathParamMissError } from './path-template.js'
import { redact, summarizeOutput } from './redact.js'
import type { RegisteredTool, ToolRegistry } from './registry.js'
import type { Transport, TransportRequest, TransportResponse } from './transport.js'

export interface RuntimeTask {
  /**
   * 必须在一个 run 内唯一：循环侧合成的幂等键是 `run:<id>:<n>`，撞 id 就会撞键。
   * 服务端传的是 runId，别改成会话级或用户级 id。
   */
  readonly id: string
  readonly status: TaskStatus
  readonly granularity: Granularity
}

/** 每次 run 一个计数器；runTool 每次调用递增一次。 */
export interface StepCounter {
  next(): number
}

/** 第一阶段没有步骤规划，目的统一记为 unknown。 */
const DEFAULT_STEP_PURPOSE = 'unknown'

export interface RuntimeContext {
  readonly registry: ToolRegistry
  readonly transport: Transport
  readonly audit: AuditSink
  readonly actor: Actor
  readonly task: RuntimeTask
  /** 补偿状态下允许调用的工具白名单。 */
  readonly compensationTools?: readonly string[]
  readonly signal?: AbortSignal
  readonly now?: () => number
  readonly steps?: StepCounter
  /** 读取任务的实时状态；缺省时使用 `task.status`。 */
  readonly statusProvider?: () => TaskStatus
  /** 单次 run 允许的工具调用次数上限；未设置表示不限制。 */
  readonly maxToolCalls?: number
  /**
   * 确认令牌的 HMAC 密钥。未配置时写工具的令牌一律按验签失败处理（`CONFIRMATION_INVALID`），
   * 不静默放行——见 `decision-log/35`。
   */
  readonly confirmationSecret?: string
  /**
   * 确认接缝。未提供时「需确认且无令牌」仍然立刻返回 `CONFIRMATION_REQUIRED`（向后兼容）；
   * 提供后该情形改为把请求交给 gate，等它带回令牌或人的结论。
   */
  readonly confirmation?: ConfirmationGate
}

/** 交给上层去请人确认的那一份材料（decision 36：确认发生在会话内）。 */
export interface ConfirmationRequest {
  readonly runId: string
  /** 调用序号：令牌与确认记录都绑它，一次确认只对一次调用有效。 */
  readonly stepIndex: number
  readonly tool: string
  readonly riskLevel: RiskLevel
  /**
   * 模型给出的**原始**入参。脱敏不在这里做：runtime 只负责把东西递过去，
   * 「给人看什么样」属于呈现层（服务端 gate 用 `redact()`）。
   */
  readonly args: Record<string, unknown>
  /** 与审计同源的入参指纹；服务端据此校验「确认的还是不是这一份参数」。 */
  readonly argsHash: string
  readonly actorId: string
  /**
   * 取消信号：与这次 runtime 调用同源。gate **必须**在它中止时尽快给出答复（通常直接返回 `cancelled`），
   * 而不是继续挂着等一个不会来的答案。
   */
  readonly signal: AbortSignal
  /**
   * 这次等待的截止时刻（由 manifest 的 `confirmation.ttlSeconds` 推来，缺省按运行期默认 120 秒）。
   * 它既是给界面的倒计时提示，也是 runtime 侧兜底的锚：到点还没答复就按 `expired` 收口。
   */
  readonly expiresAt: string
}

/** 上层请人确认后的答复。只有 `token` 能让调用继续。 */
export type ConfirmationDecision =
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'rejected'; readonly comment?: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'expired' }

/**
 * 确认接缝：实现方负责发事件、等人答复、铸牌；runtime 只等一个决定。
 *
 * 实现方的义务（两条至少做到一条）：在 `expiresAt` 之前 resolve，或响应 `input.signal`。
 * runtime 侧还有一层兜底（中止即 `cancelled`、到点即 `expired`），但那是防线不是许可——
 * 靠兜底收口意味着界面上那张卡永远没人来关。
 */
export interface ConfirmationGate {
  request(input: ConfirmationRequest): Promise<ConfirmationDecision>
}

/**
 * 确认等待的上限（毫秒）：资产没写 `confirmation.ttlSeconds` 时用它。
 *
 * 与服务端 `DEFAULT_CONFIRMATION_TTL_MS`（`apps/server/src/run-hub.ts`）保持一致——
 * 改一处就要改两处，否则同一件事会有两个「默认 120 秒」慢慢漂开。
 */
const DEFAULT_CONFIRMATION_WAIT_MS = 120_000

/**
 * 等 gate 给答复，但**不无限等**。
 *
 * 三条收口：gate 自己 resolve/reject；`signal` 中止 → `cancelled`；到 `deadline` → `expired`。
 * 后两条是给「不理 signal、也不按时回复」的实现兜底——没有它们，第三方 gate 能让 run 永久卡死。
 */
function awaitConfirmation(
  gate: ConfirmationGate,
  input: ConfirmationRequest,
  signal: AbortSignal,
  deadline: number,
  clock: () => number
): Promise<ConfirmationDecision> {
  if (signal.aborted) return Promise.resolve({ kind: 'cancelled' })

  // 同步抛错直接上抛给调用方，由它转成 CONFIRMATION_GATE_FAILED；这里只处理异步结果。
  const pending = gate.request(input)

  return new Promise<ConfirmationDecision>((resolve, reject) => {
    let settled = false

    const finish = (apply: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      apply()
    }

    const onAbort = (): void => finish(() => resolve({ kind: 'cancelled' }))
    const timer = setTimeout(() => finish(() => resolve({ kind: 'expired' })), Math.max(0, deadline - clock()))
    ;(timer as { unref?: () => void }).unref?.()

    signal.addEventListener('abort', onAbort, { once: true })

    // 两个分支都挂上：输掉 race 之后 gate 的 rejection 不会变成未处理的 rejection。
    void pending.then(
      (decision) => finish(() => resolve(decision)),
      (error: unknown) => finish(() => reject(error instanceof Error ? error : new Error(String(error))))
    )
  })
}

export interface ToolCall {
  readonly tool: string
  readonly args: Record<string, unknown>
  /** 已获得的确认凭据；R2 起写工具必须提供。 */
  readonly confirmationToken?: string
  /** 调用级幂等键；写工具必须提供并会透传给下游。 */
  readonly idempotencyKey?: string
}

export type ToolRunResult =
  | { readonly ok: true; readonly tool: string; readonly data: unknown; readonly elapsedMs: number; readonly auditId: string }
  | { readonly ok: false; readonly code: ErrorCode; readonly reason: string; readonly details?: Record<string, unknown>; readonly elapsedMs: number }

let auditSequence = 0

function nextAuditId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (crypto?.randomUUID) return `audit-${crypto.randomUUID()}`

  auditSequence += 1
  return `audit-${Date.now().toString(36)}-${auditSequence.toString(36)}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function transportErrorCode(error: unknown): ErrorCode {
  const name = (error as { name?: unknown } | undefined)?.name
  return name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'UPSTREAM_UNAVAILABLE'
}

function httpErrorCode(status: number): ErrorCode {
  if (status === 429) return 'RATE_LIMITED'
  if (status === 401 || status === 403) return 'UPSTREAM_UNAUTHORIZED'
  if (status === 404) return 'NOT_FOUND'
  if (status === 409) return 'CONFLICT'
  if (status >= 400 && status < 500) return 'PRECONDITION_FAILED'
  return 'UPSTREAM_UNAVAILABLE'
}

/**
 * 未声明 `retryableCodes` 时的默认可重试面。
 *
 * 必须与历史硬编码的「429 / ≥500」完全等价：`httpErrorCode` 把 429 归到 `RATE_LIMITED`、把 5xx 归到
 * `UPSTREAM_UNAVAILABLE`，所以这两个码就是那两档，不是顺手扩大的集合。
 */
const DEFAULT_RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set(['RATE_LIMITED', 'UPSTREAM_UNAVAILABLE'])

/** 声明即**替换**默认，不是并集：收紧（只想重试 503）必须表达得出来。 */
function retryableCodesOf(manifest: ToolManifest): ReadonlySet<ErrorCode> {
  const declared = manifest.retry.retryableCodes
  return declared === undefined ? DEFAULT_RETRYABLE_CODES : new Set(declared)
}

function safeAssertion(data: unknown, assertion: Parameters<typeof evaluateAssertion>[1]): boolean {
  try {
    return evaluateAssertion(data, assertion)
  } catch {
    return false
  }
}

interface InputSample {
  readonly input?: { readonly value: unknown; readonly truncated: boolean }
  readonly redactFailed: boolean
}

/**
 * 入参采样：只按 manifest 的 `audit.logInput` 决定，采的是模型给出的 `call.args`
 * （与 `inputHash` 同一对象，哈希与载荷永远对得上）。
 *
 * 成功路径、失败路径与步数闸门都调这一份判断；闸门传的也是真实句柄（decision 32），
 * 所以「要不要采」不会因为从哪条路径进来而不同。
 *
 * 脱敏自己就是「可能抛错」的一步（敌意 `toJSON`、`BigInt`），所以这里兜住：
 * 失败退化成「只落哈希」，由调用方把 `redact_failed` 追加进 `reason`。
 */
function sampleInput(tool: RegisteredTool | undefined, args: unknown): InputSample {
  if (tool?.manifest.audit?.logInput !== true) return { redactFailed: false }
  try {
    const redacted = redact(args)
    return { input: { value: redacted.value, truncated: redacted.truncated }, redactFailed: false }
  } catch {
    return { redactFailed: true }
  }
}

interface OutputSample {
  readonly output?: { readonly mode: 'summary' | 'full'; readonly value: unknown; readonly truncated: boolean }
  readonly redactFailed: boolean
}

/** 输出采样：`false`/缺省不落、`'summary'` 只落键与字节、`true` 落脱敏值。成功与失败路径共用。 */
function sampleOutput(tool: RegisteredTool | undefined, data: unknown): OutputSample {
  const mode = tool?.manifest.audit?.logOutput
  if (mode === undefined || mode === false) return { redactFailed: false }
  if (mode === 'summary') {
    // `summarizeOutput` 内部要 `JSON.stringify`，环引用与 `BigInt` 都会抛（review 19 的 L2 有探针）。
    // 与 `'full'` 及 `sampleInput` 同一降级口径：审计不能因为「摘要算不出来」整条消失，
    // 失败退化成「只落哈希」，由调用方把 `redact_failed` 追加进 `reason`。
    try {
      return { output: { mode: 'summary', value: summarizeOutput(data), truncated: false }, redactFailed: false }
    } catch {
      return { redactFailed: true }
    }
  }
  try {
    const redacted = redact(data)
    return { output: { mode: 'full', value: redacted.value, truncated: redacted.truncated }, redactFailed: false }
  } catch {
    return { redactFailed: true }
  }
}

/** 脱敏失败只追加到 `reason`：审计不能因为这个失败而缺失，也不为此新造 ErrorCode。 */
function withRedactFlag(reason: string | undefined, failed: boolean): string | undefined {
  if (!failed) return reason
  return reason === undefined ? 'redact_failed' : `${reason}:redact_failed`
}

function buildRequest(
  binding: Binding,
  mapping: MappingContext,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal; readonly idempotencyKey?: string } = {}
): TransportRequest {
  const { request } = binding
  const mappedHeaders = applyMapping(request.headers, mapping) as Record<string, string> | undefined
  const headers = options.idempotencyKey ? { ...(mappedHeaders ?? {}), 'idempotency-key': options.idempotencyKey } : mappedHeaders
  // 占位缺值时 `fillPath` 抛错：宁可整次调用失败，也不能拼出缺段的路径打到别的资源上。
  const pathParams = applyMapping(request.pathParams, mapping) ?? {}

  return {
    method: request.method,
    path: fillPath(request.path, pathParams),
    headers,
    query: applyMapping(request.query, mapping),
    body: applyMapping(request.body, mapping),
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  }
}

async function recordFailure(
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

interface VerificationOutcome {
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly reason?: string
  readonly details?: Record<string, unknown>
}

async function verify(ctx: RuntimeContext, tool: RegisteredTool, mapping: MappingContext, stepIndex: number): Promise<VerificationOutcome> {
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
    const details = missed ? { missing: error.param } : { message: errorMessage(error) }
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
      message: lastError === undefined ? 'upstream retry exhausted' : errorMessage(lastError),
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
    return fail(tool, 'INTERNAL', 'RESPONSE_PROCESSING_FAILED', { message: errorMessage(error) }, response.status, response.data)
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
