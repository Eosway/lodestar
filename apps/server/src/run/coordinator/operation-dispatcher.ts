import type {
  AuditEvent,
  AuditSink,
  OperationDispatchPort,
  OperationDispatchRequest,
  OperationDispatchResult,
  RegisteredTool,
  RuntimeContext,
  StepCounter,
  ToolRegistry,
  ToolRunResult,
  Transport,
} from '@eosway/lodestar-runtime'
import { hashInput, runTool } from '@eosway/lodestar-runtime'
import type { ToolManifest } from '@eosway/lodestar-capset'
import { isRetryable, type ErrorCode, type OperationOutcome, type OperationView, type ToolKind } from '@eosway/lodestar-spec'

import type { RequestIdentity } from '../../identity.js'
import { AUDIT_DETAILS_ALLOWED_KEYS, type RuntimeStore } from '../../store/runtime/index.js'

/**
 * 工具层判定为「未出站」的确定性本地失败 reason。
 * 来源：core authorize/compose、runtime exec/run 与 confirm-gate、navigate 前端分支、绑定映射。
 */
const LOCAL_FAILURE_REASONS = new Set<string>([
  'TOOL_NOT_FOUND',
  'EXECUTION_PLANE_NOT_SUPPORTED',
  'AUTHORIZATION_FAILED',
  'MISSING_PERMISSION',
  'R4_REQUIRES_STRONG_AUTH',
  'INVALID_COMPOSITION_INPUT',
  'STATE_NOT_ALLOWED',
  'COMPENSATION_TOOL_REQUIRED',
  'C1_WRITE_FORBIDDEN',
  'INPUT_SCHEMA_VIOLATION',
  'TOOL_CALL_LIMIT_EXCEEDED',
  'WRITE_IN_FLIGHT',
  'CONFIRMATION_REQUIRED',
  'CONFIRMATION_INVALID',
  'CONFIRMATION_EXPIRED',
  'CONFIRMATION_TOKEN_REQUIRED',
  'CONFIRMATION_SECRET_MISSING',
  'CONFIRMATION_TOKEN_EXPIRED',
  'IDEMPOTENCY_KEY_REQUIRED',
  'NAVIGATE_SINK_MISSING',
  'NAVIGATE_ROUTE_MISSING',
  'NAVIGATE_ROUTE_UNKNOWN',
  'NAVIGATE_QUERY_INVALID',
  'NAVIGATE_PAYLOAD_INVALID',
  'PATH_PARAM_MISSING',
  'PATH_PARAM_INVALID',
  'BINDING_INVALID',
  'PERMISSION_DENIED',
])

/** 工具层判定为「已出站后失败」的 reason 或前缀。 */
const POST_OUTBOUND_REASONS = new Set<string>([
  'TRANSPORT_ERROR',
  'UPSTREAM_RETRY_EXHAUSTED',
  'NON_JSON_CONTENT_TYPE',
  'SUCCESS_ASSERTION_FAILED',
  'OUTPUT_SCHEMA_VIOLATION',
  'VERIFY_FAILED',
  'VERIFY_ASSERTION_FAILED',
  'RESPONSE_PROCESSING_FAILED',
])

function isPostOutboundFailure(reason: string): boolean {
  return POST_OUTBOUND_REASONS.has(reason) || reason.startsWith('HTTP_STATUS_') || reason.startsWith('VERIFY_')
}

function isLocalFailure(reason: string, code: ErrorCode): boolean {
  if (LOCAL_FAILURE_REASONS.has(reason)) return true
  if (reason.startsWith('CONFIRMATION_TOKEN_')) return true
  if (reason === 'STEP_LIMIT' || code === 'STEP_LIMIT') return true
  if (code === 'PERMISSION_DENIED') return true
  if (code === 'CONFIRMATION_REQUIRED' || code === 'CONFIRMATION_INVALID' || code === 'CONFIRMATION_EXPIRED') return true
  if (code === 'IDEMPOTENCY_CONFLICT') return true
  return false
}

function isWriteToolKind(kind: string): boolean {
  return kind === 'business.command' || kind === 'device.command' || kind === 'external.notify'
}

interface ClassifiedFailure {
  readonly outcome: 'not_dispatched' | 'failed' | 'unknown'
  readonly outbound: boolean
  readonly code?: ErrorCode
  readonly reason?: string
  readonly unknownReason?: 'transport_lost' | 'recovery_unconfirmed' | 'response_unverifiable'
  readonly retryable?: boolean
}

/**
 * W2b 的最小分类：读工具失败沿用确定失败分类，写工具出站后无确定证据只能是 unknown。
 * businessFailure 的声明解析属 W3a；本层不把没有证据的写失败伪造成 failed。
 */
export function classifyToolFailure(tool: RegisteredTool, result: Extract<ToolRunResult, { ok: false }>, httpStatus?: number): ClassifiedFailure {
  const toolKind = tool.manifest.kind
  if (isLocalFailure(result.reason, result.code)) {
    return { outcome: 'not_dispatched', outbound: false, code: result.code, reason: result.reason, retryable: isRetryable(result.code) }
  }
  const postOutbound = isPostOutboundFailure(result.reason) || httpStatus !== undefined
  if (!postOutbound) {
    // 写类遇到不在本地失败清单中的未知原因仍保持保守的 unknown；清单必须覆盖 runTool 的全部
    // 未出站确定性失败（见 LOCAL_FAILURE_REASONS），不能靠兜底把预检拒绝当成「未出站」。
    if (isWriteToolKind(toolKind)) {
      return { outcome: 'unknown', outbound: true, unknownReason: 'transport_lost' }
    }
    return { outcome: 'not_dispatched', outbound: false, code: result.code, reason: result.reason, retryable: isRetryable(result.code) }
  }
  if (isWriteToolKind(toolKind)) {
    const reason = result.reason === 'TRANSPORT_ERROR' || result.code === 'TIMEOUT' ? 'transport_lost' : 'response_unverifiable'
    return { outcome: 'unknown', outbound: true, unknownReason: reason }
  }
  return { outcome: 'failed', outbound: true, code: result.code, reason: result.reason, retryable: isRetryable(result.code) }
}

export interface RuntimeOperationDispatcherOptions {
  readonly store: RuntimeStore
  readonly actorId: string
  readonly identity: RequestIdentity
  readonly runId: string
  readonly registry: ToolRegistry
  readonly transport: Transport
  readonly steps: StepCounter
  readonly newId: (prefix: string) => string
  readonly clock: () => string
  readonly maxToolCalls?: number
  /** 每次 claim 后、调用 runTool 前触发；用于 E4 测试与被用作重试安全边界。 */
  readonly onContext?: (context: RuntimeContext) => void
}

interface AuditCollector extends AuditSink {
  readonly events: AuditEvent[]
}

function createAuditCollector(): AuditCollector {
  const events: AuditEvent[] = []
  return {
    events,
    write(event) {
      events.push(event)
    },
  }
}

const AUDIT_DETAIL_KEYS = new Set<string>(AUDIT_DETAILS_ALLOWED_KEYS)

/** runTool 审计事件的 details 带有各自模块的诊断键；W1c 审计只收白名单内的短标量，其余丢弃。 */
function auditDetailsForStore(details: unknown): Record<string, unknown> | undefined {
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return undefined
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(details as Record<string, unknown>)) {
    if (!AUDIT_DETAIL_KEYS.has(key) || value === undefined) continue
    if (typeof value === 'string' || typeof value === 'boolean' || value === null || (typeof value === 'number' && Number.isFinite(value))) {
      out[key] = value
    } else if (
      Array.isArray(value) &&
      value.length <= 32 &&
      value.every((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
    ) {
      out[key] = value
    }
  }
  return Object.keys(out).length === 0 ? undefined : out
}

interface StepBudget extends StepCounter {
  value: number
  next(): number
}

export function createStepBudget(): StepBudget {
  const counter: StepBudget = {
    value: 0,
    next() {
      counter.value += 1
      return counter.value
    },
  }
  return counter
}

interface AuditContext {
  readonly operationId: string
  readonly operation: OperationView
  readonly inputVersion: number
  readonly toolName: string
  readonly toolKind: ToolKind
  readonly riskLevel?: OperationView['riskLevel']
  readonly providerCallId?: string
}

/**
 * W2b 的普通工具分发器：唯一调用 runTool 的宿主组件。
 *
 * 每个请求按持久 Operation 的 inputVersion 精确领取；领取之前只读核验 run 必须为 running，
 * 适配给 runTool 的任务状态恒为 Running，绝不把 TaskStatus 写回 run.status。
 */
export class RuntimeOperationDispatcher implements OperationDispatchPort {
  readonly #options: RuntimeOperationDispatcherOptions

  constructor(options: RuntimeOperationDispatcherOptions) {
    this.#options = options
  }

  async dispatch(request: OperationDispatchRequest, signal?: AbortSignal): Promise<OperationDispatchResult> {
    const { store, actorId, runId, clock } = this.#options
    const notDispatched = (code: ErrorCode, reason: string): OperationDispatchResult => ({
      outcome: 'not_dispatched',
      operationId: request.operationId,
      inputVersion: request.inputVersion,
      outbound: false,
      code,
      reason,
    })

    let operation: OperationView
    try {
      operation = store.getOperation(actorId, runId, request.operationId)
    } catch {
      return notDispatched('PRECONDITION_FAILED', 'OPERATION_NOT_AVAILABLE')
    }
    if (request.inputVersion !== operation.inputVersion) {
      return notDispatched('CONFLICT', 'INPUT_VERSION_MISMATCH')
    }
    const run = store.getRun(actorId, runId)
    if (run.status !== 'running' || operation.status !== 'ready') {
      return notDispatched('PRECONDITION_FAILED', 'NOT_ELIGIBLE')
    }
    const tool = this.#options.registry.get(operation.toolName)
    if (tool === undefined) {
      return notDispatched('NOT_FOUND', 'TOOL_NOT_FOUND')
    }
    if (tool.manifest.confirmation?.required === true) {
      return notDispatched('CONFIRMATION_REQUIRED', 'CONFIRMATION_REQUIRED')
    }

    let claimed: { readonly operation: OperationView }
    try {
      claimed = store.claimOperation(actorId, runId, request.operationId, clock())
    } catch {
      return notDispatched('PRECONDITION_FAILED', 'CLAIM_FAILED')
    }
    const inputVersion = claimed.operation.inputVersion
    const auditContext: AuditContext = {
      operationId: operation.id,
      operation: claimed.operation,
      inputVersion,
      toolName: operation.toolName,
      toolKind: operation.toolKind,
      ...(operation.riskLevel === undefined ? {} : { riskLevel: operation.riskLevel }),
      ...(request.toolCallId === undefined ? {} : { providerCallId: request.toolCallId }),
    }
    const createdAt = clock()

    let args: Record<string, unknown>
    try {
      args = store.readOperationExecutionArgs(actorId, runId, request.operationId)
    } catch {
      const event = this.#fallbackEvent(tool, {}, false, 'INTERNAL', 'EXECUTION_ARGS_UNAVAILABLE', createdAt)
      await this.#appendAuditEvent(auditContext, event, false, 0)
      store.settleOperation(actorId, runId, request.operationId, {
        at: clock(),
        outcome: { kind: 'failed', outbound: false, code: 'INTERNAL', reason: 'EXECUTION_ARGS_UNAVAILABLE', retryable: false, auditId: event.id },
      })
      return {
        outcome: 'not_dispatched',
        operationId: request.operationId,
        inputVersion,
        outbound: false,
        code: 'INTERNAL',
        reason: 'EXECUTION_ARGS_UNAVAILABLE',
      }
    }

    const collector = createAuditCollector()
    const context: RuntimeContext = {
      registry: this.#options.registry,
      transport: this.#options.transport,
      audit: collector,
      actor: this.#options.identity.actor,
      task: { id: runId, status: 'Running', granularity: 'C2' },
      signal,
      now: () => Date.parse(clock()),
      steps: this.#options.steps,
      statusProvider: () => 'Running',
      ...(this.#options.maxToolCalls === undefined ? {} : { maxToolCalls: this.#options.maxToolCalls }),
    }
    this.#options.onContext?.(context)

    let runResult: ToolRunResult | undefined
    let thrown: unknown
    try {
      runResult = await runTool(context, {
        tool: operation.toolName,
        args,
        ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
        idempotencyKey: request.operationId,
      })
    } catch (error) {
      thrown = error
    }

    const lastEvent = collector.events[collector.events.length - 1]
    const recordedAt = lastEvent?.at ?? createdAt
    if (runResult === undefined) {
      const message = thrown instanceof Error ? thrown.message : String(thrown)
      const reason = 'RUN_TOOL_THREW'
      const event = this.#fallbackEvent(tool, args, false, 'INTERNAL', `${reason}: ${message}`.slice(0, 512), recordedAt)
      await this.#appendAuditEvent(auditContext, event, true, 0)
      if (isWriteToolKind(operation.toolKind)) {
        const unknownReason = 'transport_lost' as const
        store.settleOperation(actorId, runId, request.operationId, {
          at: clock(),
          outcome: { kind: 'unknown', outbound: true, reason: unknownReason, auditId: event.id },
        })
        return { outcome: 'unknown', operationId: request.operationId, inputVersion, outbound: true, reason: unknownReason, elapsedMs: 0, auditId: event.id }
      }
      store.settleOperation(actorId, runId, request.operationId, {
        at: clock(),
        outcome: { kind: 'failed', outbound: true, code: 'INTERNAL', reason, retryable: false, auditId: event.id },
      })
      return {
        outcome: 'failed',
        operationId: request.operationId,
        inputVersion,
        outbound: true,
        code: 'INTERNAL',
        reason,
        elapsedMs: 0,
        waitMs: 0,
        auditId: event.id,
      }
    }

    if (runResult.ok) {
      const events = collector.events.length > 0 ? collector.events : [this.#fallbackEvent(tool, args, true, undefined, undefined, recordedAt)]
      for (const event of events) await this.#appendAuditEvent(auditContext, event, true, runResult.waitMs)
      const auditId = events[events.length - 1]!.id
      const summary = typeof runResult.data === 'string' ? runResult.data : JSON.stringify(runResult.data ?? null)
      const outcome: OperationOutcome = { kind: 'succeeded', outbound: true, auditId }
      store.settleOperation(actorId, runId, request.operationId, {
        at: clock(),
        outcome,
        result: {
          summary,
          ...(runResult.chart === undefined ? {} : { chart: runResult.chart }),
          elapsedMs: runResult.elapsedMs,
          waitMs: runResult.waitMs,
        },
      })
      return {
        outcome: 'succeeded',
        operationId: request.operationId,
        inputVersion,
        outbound: true,
        data: runResult.data,
        ...(runResult.chart === undefined ? {} : { chart: runResult.chart }),
        elapsedMs: runResult.elapsedMs,
        waitMs: runResult.waitMs,
        auditId,
      }
    }

    const events = collector.events.length > 0 ? collector.events : [this.#fallbackEvent(tool, args, false, runResult.code, runResult.reason, recordedAt)]
    const httpStatus = events[events.length - 1]!.httpStatus
    const classified = classifyToolFailure(tool, runResult, httpStatus)
    for (const event of events) await this.#appendAuditEvent(auditContext, event, classified.outbound, runResult.waitMs)
    const auditId = events[events.length - 1]!.id
    const at = clock()
    if (classified.outcome === 'unknown') {
      const unknownReason = classified.unknownReason ?? 'response_unverifiable'
      store.settleOperation(actorId, runId, request.operationId, {
        at,
        outcome: { kind: 'unknown', outbound: true, reason: unknownReason, auditId },
      })
      return {
        outcome: 'unknown',
        operationId: request.operationId,
        inputVersion,
        outbound: true,
        reason: unknownReason,
        ...(runResult.details === undefined ? {} : { details: runResult.details }),
        elapsedMs: runResult.elapsedMs,
        auditId,
      }
    }
    const code = classified.code ?? runResult.code
    const reason = classified.reason ?? runResult.reason
    store.settleOperation(actorId, runId, request.operationId, {
      at,
      outcome: { kind: 'failed', outbound: classified.outbound, code, reason, retryable: classified.retryable ?? isRetryable(code), auditId },
    })
    if (classified.outcome === 'not_dispatched') {
      return {
        outcome: 'not_dispatched',
        operationId: request.operationId,
        inputVersion,
        outbound: false,
        code,
        reason,
        ...(runResult.details === undefined ? {} : { details: runResult.details }),
      }
    }
    return {
      outcome: 'failed',
      operationId: request.operationId,
      inputVersion,
      outbound: true,
      code,
      reason,
      ...(runResult.details === undefined ? {} : { details: runResult.details }),
      elapsedMs: runResult.elapsedMs,
      waitMs: runResult.waitMs,
      auditId,
    }
  }

  #fallbackEvent(
    tool: RegisteredTool,
    args: Record<string, unknown>,
    ok: boolean,
    code: ErrorCode | undefined,
    reason: string | undefined,
    at: string
  ): AuditEvent {
    const steps = this.#options.steps as StepBudget
    return {
      id: this.#options.newId('audit'),
      at,
      actorId: this.#options.actorId,
      actorName: this.#options.identity.actor.name,
      taskId: this.#options.runId,
      tool: tool.manifest.name,
      ...(tool.manifest.riskLevel === undefined ? {} : { riskLevel: tool.manifest.riskLevel }),
      ok,
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
      inputHash: hashInput(args),
      elapsedMs: 0,
      stepIndex: typeof steps.value === 'number' ? steps.value : 0,
    }
  }

  async #appendAuditEvent(context: AuditContext, event: AuditEvent, outbound: boolean, waitMs: number | undefined): Promise<void> {
    const capture: { logInput?: boolean; rawInput?: unknown; logOutput?: false | 'summary' | true; rawOutput?: unknown } = {}
    if (event.input !== undefined) {
      capture.logInput = true
      capture.rawInput = event.input.value
    }
    if (event.output !== undefined) {
      if (event.output.mode === 'full') {
        capture.logOutput = true
        capture.rawOutput = event.output.value
      } else {
        capture.logOutput = 'summary'
        capture.rawOutput = event.output.value
      }
    }
    const details = auditDetailsForStore(event.details)
    this.#options.store.appendAudit(this.#options.actorId, {
      id: event.id,
      runId: this.#options.runId,
      operationId: context.operationId,
      inputVersion: context.inputVersion,
      createdAt: event.at,
      at: event.at,
      actorName: event.actorName ?? this.#options.identity.actor.name,
      toolName: context.toolName,
      toolKind: context.toolKind,
      ...(context.riskLevel === undefined ? {} : { riskLevel: context.riskLevel }),
      ...(context.providerCallId === undefined ? {} : { providerCallId: context.providerCallId }),
      outbound,
      ok: event.ok,
      ...(event.code === undefined ? {} : { code: event.code }),
      ...(event.reason === undefined ? {} : { reason: event.reason }),
      ...(details === undefined ? {} : { details }),
      ...(event.httpStatus === undefined ? {} : { httpStatus: event.httpStatus }),
      inputHash: event.inputHash,
      elapsedMs: event.elapsedMs,
      ...(waitMs === undefined ? {} : { waitMs }),
      ...(event.capset === undefined ? {} : { capset: event.capset }),
      ...(event.capsetVersion === undefined ? {} : { capsetVersion: event.capsetVersion }),
      ...capture,
    })
  }
}

export function createRuntimeOperationDispatcher(options: RuntimeOperationDispatcherOptions): RuntimeOperationDispatcher {
  return new RuntimeOperationDispatcher(options)
}

/** 给测试与边界诊断用：判断一个工具 manifest 是否属写类。 */
export function isWriteManifest(manifest: ToolManifest): boolean {
  return isWriteToolKind(manifest.kind)
}
