import type {
  Actor,
  AuditEvent,
  AuditSink,
  OperationDispatchPort,
  OperationDispatchRequest,
  OperationDispatchResult,
  RegisteredTool,
  RuntimeContext,
  StepCounter,
  ToolCall,
  ToolRegistry,
  ToolRunResult,
  Transport,
  TransportResponse,
} from '@eosway/lodestar-runtime'
import { classifyToolDispatchOutcome, hashInput, issueOperationProofForApprovedOperation, runTool } from '@eosway/lodestar-runtime'
import type { ToolManifest } from '@eosway/lodestar-capset'
import { isRetryable, type ErrorCode, type OperationOutcome, type OperationView, type ToolKind } from '@eosway/lodestar-spec'

import type { RequestIdentity } from '../../identity.js'
import { triggerFault, type RuntimeFaultHooks } from '../fault-hooks.js'
import { AUDIT_DETAILS_ALLOWED_KEYS, type RuntimeStore } from '../../store/runtime/index.js'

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
  /** 审批型工具执行所需的瞬时 secret；绝不进入 DTO/事件/审计/日志。 */
  readonly confirmationSecret?: string
  /** 批准者身份只来自处理决定请求时的内存身份；重启后不可还原即 fail-closed。 */
  readonly resolveApprover?: (actorId: string) => Actor | undefined
  /** 审批 proof 的短期 TTL（分钟）。 */
  readonly proofTtlMinutes?: number
  /** 每次 claim 后、调用 runTool 前触发的安全观察副本；绝不暴露 secret/权限/RuntimeContext。 */
  readonly onContext?: (view: OperationDispatchObservation) => void
  /** 本次 run 的运行期页面白名单（不落库、不跨 run 继承）。 */
  readonly routes?: readonly string[]
  /** W4：仅测试注入的进程级故障点钩子。 */
  readonly faultHooks?: RuntimeFaultHooks
}

/** M-1：onContext 的唯一可见形状（无 headers、无 secret、无权限对象）。 */
export interface OperationDispatchObservation {
  readonly runId: string
  readonly operationId: string
  readonly toolName: string
  readonly actorId: string
  readonly decidedBy?: string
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
  readonly decidedBy?: string
}

interface RawObservation {
  readonly called: boolean
  readonly response?: TransportResponse
}

function createObservingTransport(base: Transport): { readonly transport: Transport; readonly snapshot: () => RawObservation } {
  let called = false
  let response: TransportResponse | undefined
  return {
    transport: {
      async request(request) {
        called = true
        const result = await base.request(request)
        response = result
        return result
      },
    },
    snapshot: () => ({ called, ...(response === undefined ? {} : { response }) }),
  }
}

function bodyIsJson(data: unknown): boolean {
  if (typeof data === 'string') {
    try {
      JSON.parse(data)
      return true
    } catch {
      return false
    }
  }
  return data !== undefined
}

function businessFailureOf(tool: RegisteredTool): unknown {
  const binding = tool.binding as unknown as { readonly request?: { readonly businessFailure?: unknown } } | undefined
  return binding?.request?.businessFailure
}

/**
 * W3b 宿主分发器：唯一调用 runTool 的组件。
 *
 * - 普通（非审批）操作：用观测传输层记录真实原始响应，交给 W3a `classifyToolDispatchOutcome` 分类；
 * - 审批操作：仅当持久决定为 approve 且操作 ready 时签发 proof（只进瞬时 runTool 调用），
 *   批准者身份来自内存；不可还原时结算 failed(outbound:false) 而绝不猜想出站。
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
    const requiresApproval = tool.manifest.confirmation?.required === true
    const approved = operation.decisionId !== undefined
    let approver: Actor | undefined
    let proof: { readonly token: string; readonly binding: unknown } | undefined
    if (requiresApproval || approved) {
      if (!approved) return notDispatched('CONFIRMATION_REQUIRED', 'CONFIRMATION_REQUIRED')
      if (run.cancelRequestedAt !== undefined) return notDispatched('PRECONDITION_FAILED', 'RUN_CANCELLED')
      const snapshot = store.readApprovedOperation(actorId, runId, request.operationId)
      if (snapshot === undefined) return notDispatched('CONFIRMATION_REQUIRED', 'APPROVAL_DECISION_MISSING')
      approver = this.#options.resolveApprover?.(snapshot.decision.actorId)
      if (approver === undefined) {
        let claimed: { readonly operation: OperationView }
        try {
          claimed = store.claimOperation(actorId, runId, request.operationId, clock())
        } catch {
          return notDispatched('PRECONDITION_FAILED', 'CLAIM_FAILED')
        }
        const createdAt = clock()
        const auditContext = this.#auditContext(request, claimed.operation, createdAt)
        const event = this.#fallbackEvent(tool, {}, false, 'PERMISSION_DENIED', 'APPROVAL_PERMISSION_UNAVAILABLE', createdAt)
        await this.#appendAuditEvent(auditContext, event, false, 0)
        store.settleOperation(actorId, runId, request.operationId, {
          at: clock(),
          outcome: {
            kind: 'failed',
            outbound: false,
            code: 'PERMISSION_DENIED',
            reason: 'APPROVAL_PERMISSION_UNAVAILABLE',
            retryable: false,
            auditId: event.id,
          },
        })
        return {
          outcome: 'not_dispatched',
          operationId: request.operationId,
          inputVersion: request.inputVersion,
          outbound: false,
          code: 'PERMISSION_DENIED',
          reason: 'APPROVAL_PERMISSION_UNAVAILABLE',
        }
      }
      const issued = issueOperationProofForApprovedOperation({
        operation: { ...snapshot.operation },
        decision: { ...snapshot.decision },
        wait: { ...snapshot.wait },
        run: {
          id: snapshot.run.id,
          status: snapshot.run.status,
          ...(snapshot.run.cancelRequestedAt === undefined ? {} : { cancelRequestedAt: snapshot.run.cancelRequestedAt }),
        },
        argsDigest: snapshot.argsDigest,
        secret: this.#options.confirmationSecret ?? '',
        nowMs: Date.parse(clock()),
        ttlMinutes: this.#options.proofTtlMinutes ?? 5,
      })
      if (!issued.ok) {
        return notDispatched('PRECONDITION_FAILED', `APPROVAL_PROOF_${issued.reason.toUpperCase()}`)
      }
      proof = { token: issued.token, binding: issued.binding }
    }

    let claimed: { readonly operation: OperationView }
    try {
      claimed = store.claimOperation(actorId, runId, request.operationId, clock())
    } catch {
      return notDispatched('PRECONDITION_FAILED', 'CLAIM_FAILED')
    }
    const inputVersion = claimed.operation.inputVersion
    const auditContext = this.#auditContext(request, claimed.operation, clock(), approver?.id)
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

    const observing = createObservingTransport(this.#options.transport)
    const collector = createAuditCollector()
    const context: RuntimeContext = {
      registry: this.#options.registry,
      transport: observing.transport,
      audit: collector,
      actor: approver ?? this.#options.identity.actor,
      task: { id: runId, status: 'Running', granularity: 'C2' },
      signal,
      now: () => Date.parse(clock()),
      steps: this.#options.steps,
      statusProvider: () => 'Running',
      ...(this.#options.confirmationSecret === undefined ? {} : { confirmationSecret: this.#options.confirmationSecret }),
      ...(this.#options.maxToolCalls === undefined ? {} : { maxToolCalls: this.#options.maxToolCalls }),
      ...(this.#options.routes === undefined ? {} : { routes: this.#options.routes }),
    }
    this.#options.onContext?.({
      runId,
      operationId: operation.id,
      toolName: operation.toolName,
      actorId,
      ...(approver === undefined ? {} : { decidedBy: approver.id }),
    })

    const call: ToolCall = {
      tool: operation.toolName,
      args,
      ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
      idempotencyKey: request.operationId,
      ...(proof === undefined
        ? {}
        : { operationProof: proof.token as ToolCall['operationProof'], operationProofBinding: proof.binding as ToolCall['operationProofBinding'] }),
    }
    triggerFault(this.#options.faultHooks, 'before_outbound')
    let runResult: ToolRunResult | undefined
    let thrown: unknown
    try {
      runResult = await runTool(context, call)
    } catch (error) {
      thrown = error
    }

    const lastEvent = collector.events[collector.events.length - 1]
    const recordedAt = lastEvent?.at ?? createdAt
    const observation = observing.snapshot()
    triggerFault(this.#options.faultHooks, 'after_outbound_before_persist')

    if (runResult === undefined) {
      const message = thrown instanceof Error ? thrown.message : String(thrown)
      const reason = 'RUN_TOOL_THREW'
      const event = this.#fallbackEvent(tool, args, false, 'INTERNAL', `${reason}: ${message}`.slice(0, 512), recordedAt)
      const evidence =
        observation.response !== undefined
          ? {
              outbound: observation.called,
              code: 'INTERNAL' as ErrorCode,
              reason,
              response: { status: observation.response.status, bodyIsJson: bodyIsJson(observation.response.data), data: observation.response.data },
            }
          : { outbound: observation.called, code: 'INTERNAL' as ErrorCode, reason }
      const classified = classifyToolDispatchOutcome({ toolKind: operation.toolKind, result: { ok: false, code: 'INTERNAL', reason }, evidence })
      await this.#appendAuditEvent(auditContext, event, classified.outbound, 0)
      const at = clock()
      if (classified.outcome === 'unknown') {
        store.settleOperation(actorId, runId, request.operationId, {
          at,
          outcome: { kind: 'unknown', outbound: true, reason: classified.reason, auditId: event.id },
        })
        return {
          outcome: 'unknown',
          operationId: request.operationId,
          inputVersion,
          outbound: true,
          reason: classified.reason,
          elapsedMs: 0,
          auditId: event.id,
        }
      }
      const code =
        classified.outcome === 'failed' && classified.code !== undefined
          ? classified.code
          : classified.outcome === 'not_dispatched'
            ? classified.code
            : ('INTERNAL' as ErrorCode)
      const classifiedReason =
        classified.outcome === 'failed' && classified.reason !== undefined
          ? classified.reason
          : classified.outcome === 'not_dispatched'
            ? classified.reason
            : reason
      store.settleOperation(actorId, runId, request.operationId, {
        at,
        outcome: { kind: 'failed', outbound: classified.outbound, code, reason: classifiedReason, retryable: isRetryable(code), auditId: event.id },
      })
      if (classified.outcome === 'not_dispatched') {
        return { outcome: 'not_dispatched', operationId: request.operationId, inputVersion, outbound: false, code, reason: classifiedReason }
      }
      return {
        outcome: 'failed',
        operationId: request.operationId,
        inputVersion,
        outbound: true,
        code,
        reason: classifiedReason,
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
      triggerFault(this.#options.faultHooks, 'after_result_before_transcript')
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
    const evidence =
      observation.response !== undefined
        ? {
            outbound: observation.called,
            code: runResult.code,
            reason: runResult.reason,
            response: { status: observation.response.status, bodyIsJson: bodyIsJson(observation.response.data), data: observation.response.data },
            ...(runResult.reason === 'TRANSPORT_ERROR' ? { unknownReason: 'transport_lost' as const } : {}),
          }
        : {
            outbound: observation.called,
            code: runResult.code,
            reason: runResult.reason,
            ...(runResult.reason === 'TRANSPORT_ERROR' || runResult.code === 'TIMEOUT' ? { unknownReason: 'transport_lost' as const } : {}),
          }
    const classified = classifyToolDispatchOutcome({
      toolKind: operation.toolKind,
      businessFailure: businessFailureOf(tool) as never,
      result: { ok: false, code: runResult.code, reason: runResult.reason },
      evidence,
    })
    for (const event of events) await this.#appendAuditEvent(auditContext, event, classified.outbound, runResult.waitMs)
    const auditId = events[events.length - 1]!.id
    const at = clock()
    if (classified.outcome === 'unknown') {
      store.settleOperation(actorId, runId, request.operationId, {
        at,
        outcome: { kind: 'unknown', outbound: true, reason: classified.reason, auditId },
      })
      return {
        outcome: 'unknown',
        operationId: request.operationId,
        inputVersion,
        outbound: true,
        reason: classified.reason,
        ...(runResult.details === undefined ? {} : { details: runResult.details }),
        elapsedMs: runResult.elapsedMs,
        auditId,
      }
    }
    const code =
      classified.outcome === 'failed' && classified.code !== undefined
        ? classified.code
        : classified.outcome === 'not_dispatched'
          ? classified.code
          : evidence.code
    const reason =
      classified.outcome === 'failed' && classified.reason !== undefined
        ? classified.reason
        : classified.outcome === 'not_dispatched'
          ? classified.reason
          : evidence.reason
    store.settleOperation(actorId, runId, request.operationId, {
      at,
      outcome: { kind: 'failed', outbound: classified.outbound, code, reason, retryable: isRetryable(code), auditId },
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

  #auditContext(request: OperationDispatchRequest, operation: OperationView, _createdAt: string, approverId?: string): AuditContext {
    return {
      operationId: operation.id,
      operation,
      inputVersion: operation.inputVersion,
      toolName: operation.toolName,
      toolKind: operation.toolKind,
      ...(operation.riskLevel === undefined ? {} : { riskLevel: operation.riskLevel }),
      ...(request.toolCallId === undefined ? {} : { providerCallId: request.toolCallId }),
      ...(approverId === undefined ? {} : { decidedBy: approverId }),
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
      actorName: this.#options.identity.actor.name ?? this.#options.actorId,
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
      ...(context.decidedBy === undefined ? {} : { decidedBy: context.decidedBy }),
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

/** 给测试与边界诊断用：判断一个 tool manifest 是否属写类。 */
export function isWriteManifest(manifest: ToolManifest): boolean {
  const kind = manifest.kind
  return kind === 'business.command' || kind === 'device.command' || kind === 'external.notify'
}
