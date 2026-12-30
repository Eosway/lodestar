import { randomBytes } from 'node:crypto'

import { Agent, type AgentEvent, type AgentTool, type StreamFn, type ThinkingLevel } from '@earendil-works/pi-agent-core'
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai'
import type { Api, AssistantMessage, AssistantMessageEvent, Message, Model, Tool, ToolCall, TranscriptContext } from '@earendil-works/pi-ai'
import { ERROR_CODES, type ErrorCode, type ToolChartPayload, type TransientDeltaFrame } from '@eosway/lodestar-spec'

import { isUiCommand, UI_COMMAND_ISSUED_TEXT } from '../exec/ui.js'
import type { AssistantPrivateState, ProjectionSnapshot } from '../session/index.js'

/**
 * W2a 冻结的 Driver ↔ 分发器端口（契约 §5.1 / D4）。
 *
 * 请求只带 operationId + inputVersion 两个持久键；调用方不得另传 args。
 * 结果四臂互斥：succeeded / failed(outbound:true) / unknown(outbound:true) / not_dispatched(outbound:false)。
 */
export interface OperationDispatchRequest {
  /** 持久 Operation id（op_…）；资格、幂等、proof 的主语。必填。 */
  readonly operationId: string
  /** 持久输入版本（正整数）。必填。 */
  readonly inputVersion: number
  /** 谁发起：模型片段内的工具边界，或宿主分发器（批准后直接执行）。 */
  readonly caller: 'agent_slice' | 'host_dispatch'
  /** 仅用于把结果/事件挂回模型消息里的调用槽；不参与资格、幂等、proof 绑定。 */
  readonly toolCallId?: string
}

export type OperationDispatchResult =
  | {
      readonly outcome: 'succeeded'
      readonly operationId: string
      readonly inputVersion: number
      readonly outbound: true
      readonly data: unknown
      readonly chart?: ToolChartPayload
      readonly elapsedMs: number
      readonly waitMs: number
      readonly auditId: string
      /** 可选：server 为 UI/恢复路径提供的固定模型可见文本；不携带内部命令字段。 */
      readonly modelText?: string
    }
  | {
      readonly outcome: 'failed'
      readonly operationId: string
      readonly inputVersion: number
      /** 字面量 true：仅已出站且有明确确定性业务失败证据。 */
      readonly outbound: true
      readonly code: ErrorCode
      readonly reason: string
      readonly details?: Record<string, unknown>
      readonly elapsedMs: number
      readonly waitMs: number
      readonly auditId?: string
      readonly modelText?: string
    }
  | {
      readonly outcome: 'unknown'
      readonly operationId: string
      readonly inputVersion: number
      readonly outbound: true
      readonly reason: 'transport_lost' | 'recovery_unconfirmed' | 'response_unverifiable'
      readonly details?: Record<string, unknown>
      readonly elapsedMs: number
      readonly auditId?: string
      readonly modelText?: string
    }
  | {
      readonly outcome: 'not_dispatched'
      readonly operationId: string
      readonly inputVersion: number
      /** 字面量 false：唯一未出站臂。 */
      readonly outbound: false
      readonly code: ErrorCode
      readonly reason: string
      readonly details?: Record<string, unknown>
      readonly modelText?: string
    }

export interface OperationDispatchPort {
  dispatch(request: OperationDispatchRequest, signal?: AbortSignal): Promise<OperationDispatchResult>
}

export interface AgentSliceModelToolCallFact {
  readonly toolCallId: string
  readonly toolName: string
  readonly arguments: Readonly<Record<string, unknown>>
}

/** 工具边界对单个模型调用的路由判定：本片段自动分发，或整批交还宿主分发器。 */
export type AgentSliceToolResolution =
  { readonly route: 'dispatch'; readonly request: OperationDispatchRequest } | { readonly route: 'host'; readonly reason: string }

/**
 * 工具边界接口：Agent 创建前声明本片段模型可见工具，执行前对整批调用做绑定判定。
 * 本阶段（W2a）只接普通自动工具；W3a 在此实现人工等待/治理边界与 proof/版本取得。
 */
export interface AgentSliceToolBoundary {
  /** Agent 创建前调用一次：传入本片段模型可见工具名（只能绑定本 run 当前批次已建立的操作）。 */
  bindLoadout?(toolNames: readonly string[]): void
  /** 纯判定：不执行工具、不写库、不决定审批；返回与 calls 等长且顺序一致的判定。 */
  resolveBatch(calls: readonly AgentSliceModelToolCallFact[]): Promise<readonly AgentSliceToolResolution[]> | readonly AgentSliceToolResolution[]
}

export type AgentSliceToolRequestResolver = (call: AgentSliceModelToolCallFact) => OperationDispatchRequest | undefined

/** 普通自动工具的默认边界：resolver 返回请求则自动分发；未绑定则整批交还宿主（保守）。 */
export function createAutoToolBoundary(resolve: AgentSliceToolRequestResolver): AgentSliceToolBoundary {
  return {
    resolveBatch(calls) {
      return calls.map((call) => {
        const request = resolve(call)
        return request === undefined ? { route: 'host', reason: 'unbound_tool_call' } : { route: 'dispatch', request }
      })
    },
  }
}

export interface AgentSliceAssistantFact {
  /** 仅用户可见正文（text block 拼接）；不含任何隐藏推理/提供方签名。 */
  readonly text: string
  /** 模型发出的工具调用（按出现顺序）；入参只用于建立/更新 Operation，执行以持久版本为准。 */
  readonly toolCalls: readonly AgentSliceModelToolCallFact[]
  /** 模型私有 opaque 状态：独立分区，只供宿主内部持久化，绝不进入公开投影/请求。 */
  readonly privateState?: AssistantPrivateState
  readonly stopReason: string
}

export type AgentSliceResolvedToolCall = AgentSliceModelToolCallFact &
  (
    | { readonly route: 'dispatch'; readonly request: OperationDispatchRequest }
    | { readonly route: 'host'; readonly hostReason: string }
    | { readonly route: 'not_resolved' }
  )

/** 仅由真实分发器确认的工具结果事实；pi 阻断/预检生成的占位错误不在此列。 */
export interface AgentSliceToolResultFact {
  readonly toolCallId: string
  readonly toolName: string
  readonly request: OperationDispatchRequest
  readonly result: OperationDispatchResult
  /** 本片段内交给 pi 的模型可见文本（不是持久 ToolResultEntry.text；后者由 W1b 构建器再脱敏/定界）。 */
  readonly modelText: string
  readonly isError: boolean
}

export type AgentSliceToolBatchDisposition = 'auto_executed' | 'host_required' | 'pi_rejected'

export interface AgentSliceToolBatchFact {
  readonly disposition: AgentSliceToolBatchDisposition
  readonly calls: readonly AgentSliceResolvedToolCall[]
  /** auto_executed：真实分发器结果（按调用顺序）；host_required/pi_rejected：空数组。 */
  readonly results: readonly AgentSliceToolResultFact[]
  /** 尚未取得真实结果的 dispatch 调用（不伪造结果；正常自动批次为空）。 */
  readonly unresolvedToolCallIds: readonly string[]
}

export interface AgentSliceRequestCapture {
  /** 真实交给 StreamFn 的 TranscriptContext.messages 的逐字 JSON 克隆。 */
  readonly messages: readonly Message[]
  /** 由 pi-ai 从上述消息回放的模型可见工具声明。 */
  readonly tools: readonly Tool[]
  /** 由 pi-ai 从上述消息回放的系统提示词文本。 */
  readonly system: string
  readonly model: {
    readonly id: string
    readonly provider: string
    readonly api: string
  }
}

/** 模型失败的结构化类别闭集：server 协调器按它做表驱动分类，不再依赖字符串启发式。 */
export type AgentSliceModelErrorKind = 'auth' | 'rate_limit' | 'unavailable' | 'timeout' | 'other'

/**
 * 模型失败的可选结构化元数据（仅 runtime 内部事实/结果使用，不是公开 DTO/事件/wire）。
 * status/code/errorType 来自真实 pi-ai 错误对象、流 error 事件或最终 assistant.diagnostics；
 * 缺失结构化字段时，才从诊断文本解析状态码/类别作为兜底。retryable 由 kind 确定性推导。
 */
export interface AgentSliceModelError {
  readonly status?: number
  readonly code?: string
  readonly errorType?: string
  readonly retryable: boolean
  readonly kind: AgentSliceModelErrorKind
  readonly message: string
}

export type AgentSliceFact =
  | { readonly type: 'model_request'; readonly capture: AgentSliceRequestCapture }
  | { readonly type: 'assistant_message'; readonly assistant: AgentSliceAssistantFact }
  | { readonly type: 'tool_batch'; readonly batch: AgentSliceToolBatchFact }
  | {
      readonly type: 'model_stopped'
      readonly stopReason: 'length' | 'error' | 'aborted'
      readonly errorMessage?: string
      readonly modelError?: AgentSliceModelError
    }

/** 协调器事实接收端口：Driver 只报告已发生事实，不调用审批/终态/持久化 API。 */
export interface AgentSliceCoordinatorPort {
  reportFact(fact: AgentSliceFact): void | Promise<void>
}

/**
 * W3d 可选瞬态观察端口：接收真实 pi text_delta 的 message.delta 与每个
 * toolcall_end 的 tool.call.generated；不进入协调器事实链、不落库、不产生持久条目。
 */
export interface AgentSliceDeltaObserver {
  /** 观察一次瞬态帧；同步抛错由 Driver 捕获并计数，不得影响循环/持久化。 */
  onDelta(frame: TransientDeltaFrame): void
}

export interface AgentSliceCommand {
  /** W1b 已确认的完整投影快照；Driver 原样交给 pi，不改写历史文本。 */
  readonly projection: ProjectionSnapshot
  /** pi 运行时模型对象（承载 baseUrl/contextWindow 等传输字段；须与投影 model 配置一致）。 */
  readonly model: Model<Api>
  /** 真实或脚本化模型流函数；Driver 包装它以记录实际请求输入。 */
  readonly streamFn: StreamFn
  /** 分发器：按 operationId + inputVersion 从持久 Operation 读取并执行。 */
  readonly dispatcher: OperationDispatchPort
  /** 工具边界：每批调用先整批判定 dispatch/host。 */
  readonly toolBoundary: AgentSliceToolBoundary
  /** 协调器事实端口。 */
  readonly coordinator: AgentSliceCoordinatorPort
  readonly signal?: AbortSignal
  readonly sessionId?: string
  readonly thinkingLevel?: ThinkingLevel
  /** run 上下文标识；配置 deltaObserver 时必填，只用于瞬态帧，不写回持久事实。 */
  readonly runId?: string
  /**
   * 可选本次调用的助手条目 id（通常由 server coordinator 生成的 `entry_` 前缀 id）。
   * 提供时本次 driver 调用的全部瞬态 `message.delta.messageId` 逐字符等于它；
   * 未提供时使用进程内唯一的 fallback，避免重试/下一工具轮复用同一 messageId。
   */
  readonly assistantEntryId?: string
  /** 可选瞬态 delta 观察端口；未配置时行为与 W2a 默认完全一致。 */
  readonly deltaObserver?: AgentSliceDeltaObserver
}

export type AgentSliceResultStatus = 'turn' | 'model_length' | 'model_error' | 'aborted'

export interface AgentSliceResult {
  readonly status: AgentSliceResultStatus
  /** 仅 stopReason 为 stop/toolUse 时的已完成助手事实。 */
  readonly assistant?: AgentSliceAssistantFact
  readonly toolBatch?: AgentSliceToolBatchFact
  readonly requests: readonly AgentSliceRequestCapture[]
  /** 被丢弃的 pi 占位/阻断/截断错误结果数量（绝不进入持久条目）。 */
  readonly discardedPlaceholderToolResults: number
  readonly agentEnded: boolean
  readonly errorMessage?: string
  /** 仅 status:'model_error' 且捕获/推导出模型失败元数据时出现。 */
  readonly modelError?: AgentSliceModelError
  /** 仅配置 deltaObserver 时出现：观察者抛错被隔离的次数（不影响循环/持久化）。 */
  readonly deltaObserverErrors?: number
  /** 仅配置 deltaObserver 时出现：本次 driver.run 内部生成的 attempt 标识，供 server 清理/关联瞬态帧。 */
  readonly attemptId?: string
}

export type AgentSliceContractErrorCode =
  | 'missing_operation_id'
  | 'invalid_operation_id'
  | 'missing_input_version'
  | 'invalid_input_version'
  | 'invalid_caller'
  | 'invalid_tool_call_id'
  | 'unexpected_request_field'
  | 'invalid_result'
  | 'dispatch_result_contract_violation'
  | 'invalid_resolution'
  | 'invalid_projection'
  | 'projection_model_mismatch'
  | 'duplicate_tool_call_id'
  | 'request_tool_call_mismatch'
  | 'invalid_delta_port'

export class AgentSliceContractError extends Error {
  readonly code: AgentSliceContractErrorCode

  constructor(code: AgentSliceContractErrorCode, message: string) {
    super(message)
    this.name = 'AgentSliceContractError'
    this.code = code
  }
}

interface AssistantTextObserver {
  push(delta: string): void
  close(): void
}

export interface AgentSliceDriver {
  run(command: AgentSliceCommand): Promise<AgentSliceResult>
  /** P02-45 persistent Pi session over multiple ordinary model turns. */
  startSession?(command: {
    readonly initialSnapshot: ProjectionSnapshot
    readonly model: Model<Api>
    readonly streamFn: StreamFn
    readonly observeAssistantText?: () => AssistantTextObserver | undefined
    readonly prepareRequest: (input: {
      readonly requestNumber: number
      readonly context: unknown
    }) => Promise<ProjectionSnapshot | undefined> | ProjectionSnapshot | undefined
    readonly finishTurn: (turn: {
      readonly assistant: AgentSliceAssistantFact
      readonly stopReason: string
      readonly errorMessage?: string
      readonly toolCallsHandedOff: boolean
    }) => Promise<{ readonly action: 'continue' | 'end' } | void> | { readonly action: 'continue' | 'end' } | void
    readonly sessionId?: string
    readonly thinkingLevel?: ThinkingLevel
  }): { readonly done: Promise<void>; stop(): void }
}

const REQUEST_KEYS = new Set(['operationId', 'inputVersion', 'caller', 'toolCallId'])
const UNKNOWN_RESULT_REASONS = new Set(['transport_lost', 'recovery_unconfirmed', 'response_unverifiable'])
const ERROR_CODE_SET = new Set<string>(ERROR_CODES)
const RESULT_ARM_ALLOWED_KEYS: Record<OperationDispatchResult['outcome'], ReadonlySet<string>> = {
  succeeded: new Set(['outcome', 'operationId', 'inputVersion', 'outbound', 'data', 'chart', 'elapsedMs', 'waitMs', 'auditId', 'modelText']),
  failed: new Set(['outcome', 'operationId', 'inputVersion', 'outbound', 'code', 'reason', 'details', 'elapsedMs', 'waitMs', 'auditId', 'modelText']),
  unknown: new Set(['outcome', 'operationId', 'inputVersion', 'outbound', 'reason', 'details', 'elapsedMs', 'auditId', 'modelText']),
  not_dispatched: new Set(['outcome', 'operationId', 'inputVersion', 'outbound', 'code', 'reason', 'details', 'modelText']),
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isOptionalNonEmptyString(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length > 0)
}

function isOptionalPlainRecord(value: unknown): boolean {
  return value === undefined || isPlainObject(value)
}

function assertResultArmKeys(candidate: Record<string, unknown>, outcome: OperationDispatchResult['outcome']): void {
  const allowedKeys = RESULT_ARM_ALLOWED_KEYS[outcome]
  for (const key of Object.keys(candidate)) {
    if (!allowedKeys.has(key)) {
      throw new AgentSliceContractError('dispatch_result_contract_violation', `${outcome} arm does not allow field: ${key}`)
    }
  }
}

function isAllowedFailureCode(value: unknown): boolean {
  return typeof value === 'string' && ERROR_CODE_SET.has(value) && value !== 'OPERATION_OUTCOME_UNKNOWN'
}

function isNonEmptyReason(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** 运行契约校验：缺 operationId / inputVersion、非法 caller 或多带字段一律拒绝。 */
export function assertOperationDispatchRequest(candidate: unknown): OperationDispatchRequest {
  if (!isPlainObject(candidate)) throw new AgentSliceContractError('invalid_operation_id', 'operation dispatch request must be an object')
  for (const key of Object.keys(candidate)) {
    if (!REQUEST_KEYS.has(key)) {
      throw new AgentSliceContractError(
        'unexpected_request_field',
        `operation dispatch request may only carry operationId/inputVersion/caller/toolCallId: ${key}`
      )
    }
  }
  const operationId = candidate.operationId
  if (operationId === undefined) throw new AgentSliceContractError('missing_operation_id', 'operationId is required')
  if (typeof operationId !== 'string' || operationId.trim().length === 0) {
    throw new AgentSliceContractError('invalid_operation_id', 'operationId must be a non-empty string')
  }
  const inputVersion = candidate.inputVersion
  if (inputVersion === undefined) throw new AgentSliceContractError('missing_input_version', 'inputVersion is required')
  if (typeof inputVersion !== 'number' || !Number.isInteger(inputVersion) || inputVersion <= 0) {
    throw new AgentSliceContractError('invalid_input_version', 'inputVersion must be a positive integer')
  }
  const caller = candidate.caller
  if (caller !== 'agent_slice' && caller !== 'host_dispatch') {
    throw new AgentSliceContractError('invalid_caller', 'caller must be agent_slice or host_dispatch')
  }
  const toolCallId = candidate.toolCallId
  if (!isOptionalNonEmptyString(toolCallId)) {
    throw new AgentSliceContractError('invalid_tool_call_id', 'toolCallId must be a non-empty string when present')
  }
  return {
    operationId,
    inputVersion,
    caller,
    ...(toolCallId === undefined ? {} : { toolCallId: toolCallId as string }),
  }
}

/** 运行契约校验：四臂互斥、outbound 字面量、结果键必须与请求的 operationId/inputVersion 一致。 */
export function assertOperationDispatchResult(
  candidate: unknown,
  request?: Pick<OperationDispatchRequest, 'operationId' | 'inputVersion'>
): OperationDispatchResult {
  if (!isPlainObject(candidate)) throw new AgentSliceContractError('invalid_result', 'operation dispatch result must be an object')
  const outcome = candidate.outcome
  const operationId = candidate.operationId
  const inputVersion = candidate.inputVersion
  if (typeof operationId !== 'string' || operationId.length === 0 || typeof inputVersion !== 'number' || !Number.isInteger(inputVersion) || inputVersion <= 0) {
    throw new AgentSliceContractError('dispatch_result_contract_violation', 'operation dispatch result needs operationId and positive integer inputVersion')
  }
  if (request !== undefined && (operationId !== request.operationId || inputVersion !== request.inputVersion)) {
    throw new AgentSliceContractError('dispatch_result_contract_violation', 'dispatch result keys do not match the dispatched request')
  }
  if (!isOptionalNonEmptyString(candidate.modelText)) {
    throw new AgentSliceContractError('dispatch_result_contract_violation', 'modelText must be a non-empty string when present')
  }
  switch (outcome) {
    case 'succeeded': {
      assertResultArmKeys(candidate, outcome)
      if (
        candidate.outbound !== true ||
        !Object.hasOwn(candidate, 'data') ||
        !isNonNegativeFinite(candidate.elapsedMs) ||
        !isNonNegativeFinite(candidate.waitMs) ||
        typeof candidate.auditId !== 'string' ||
        candidate.auditId.length === 0
      ) {
        throw new AgentSliceContractError('dispatch_result_contract_violation', 'succeeded arm requires outbound:true, data, elapsedMs, waitMs, auditId')
      }
      if (candidate.chart !== undefined && !isPlainObject(candidate.chart)) {
        throw new AgentSliceContractError('dispatch_result_contract_violation', 'succeeded chart must be an object when present')
      }
      return candidate as OperationDispatchResult
    }
    case 'failed': {
      assertResultArmKeys(candidate, outcome)
      if (
        candidate.outbound !== true ||
        !isAllowedFailureCode(candidate.code) ||
        !isNonEmptyReason(candidate.reason) ||
        !isNonNegativeFinite(candidate.elapsedMs) ||
        !isNonNegativeFinite(candidate.waitMs) ||
        !isOptionalNonEmptyString(candidate.auditId) ||
        !isOptionalPlainRecord(candidate.details)
      ) {
        throw new AgentSliceContractError('dispatch_result_contract_violation', 'failed arm requires outbound:true literal, code, reason, elapsedMs, waitMs')
      }
      return candidate as OperationDispatchResult
    }
    case 'unknown': {
      assertResultArmKeys(candidate, outcome)
      if (
        candidate.outbound !== true ||
        typeof candidate.reason !== 'string' ||
        !UNKNOWN_RESULT_REASONS.has(candidate.reason) ||
        !isNonNegativeFinite(candidate.elapsedMs) ||
        !isOptionalNonEmptyString(candidate.auditId) ||
        !isOptionalPlainRecord(candidate.details)
      ) {
        throw new AgentSliceContractError('dispatch_result_contract_violation', 'unknown arm requires outbound:true literal, known reason, elapsedMs')
      }
      return candidate as OperationDispatchResult
    }
    case 'not_dispatched': {
      assertResultArmKeys(candidate, outcome)
      if (
        candidate.outbound !== false ||
        !isAllowedFailureCode(candidate.code) ||
        !isNonEmptyReason(candidate.reason) ||
        !isOptionalPlainRecord(candidate.details)
      ) {
        throw new AgentSliceContractError('dispatch_result_contract_violation', 'not_dispatched arm requires outbound:false literal, code, reason')
      }
      return candidate as OperationDispatchResult
    }
    default:
      throw new AgentSliceContractError('dispatch_result_contract_violation', `unknown operation dispatch outcome: ${String(outcome)}`)
  }
}

function renderToolOutcomeText(result: OperationDispatchResult): string {
  if (result.outcome === 'succeeded') {
    // UI 内部命令数据绝不直接回显给模型：成功只表示命令已发出，无页面效果 ACK。
    if (result.modelText !== undefined) return result.modelText
    if (isUiCommand(result.data)) return UI_COMMAND_ISSUED_TEXT
    if (typeof result.data === 'string') return result.data
    try {
      return JSON.stringify(result.data ?? null)
    } catch {
      return 'null'
    }
  }
  if (result.modelText !== undefined) return result.modelText
  const payload: Record<string, unknown> = {
    outcome: result.outcome,
    outbound: result.outbound,
    reason: result.reason,
  }
  if (result.outcome === 'failed' || result.outcome === 'not_dispatched') payload.code = result.code
  return JSON.stringify(payload)
}

const ATTEMPT_ID_PATTERN = /^(?:attempt|dispatch)_[A-Za-z0-9_-]{1,120}$/
const TOOL_CALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const TOOL_TITLE_MAX_CODE_POINTS = 40

type ToolCallIdentityResolver = (contentIndex: number, block: ToolCall) => string
type ToolCallEndEvent = Extract<AssistantMessageEvent, { type: 'toolcall_end' }>

function generateAttemptId(): string {
  const attemptId = `attempt_${randomBytes(16).toString('base64url')}`
  if (!ATTEMPT_ID_PATTERN.test(attemptId)) throw new Error('failed to generate a valid attemptId')
  return attemptId
}

function generateCanonicalToolCallId(issued: Set<string>): string {
  let candidate: string
  do {
    candidate = `tc_${randomBytes(16).toString('base64url')}`
  } while (issued.has(candidate))
  if (!TOOL_CALL_ID_PATTERN.test(candidate)) throw new Error('failed to generate a valid canonical toolCallId')
  issued.add(candidate)
  return candidate
}

function isTitleControlCodePoint(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    codePoint === 0x7f ||
    (codePoint >= 0x80 && codePoint <= 0x9f) ||
    codePoint === 0x00ad ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    codePoint === 0x2060 ||
    (codePoint >= 0x2066 && codePoint <= 0x206f) ||
    codePoint === 0xfeff
  )
}

function sanitizeToolTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  let singleLine = ''
  for (const character of raw) {
    const codePoint = character.codePointAt(0) ?? 0
    singleLine += isTitleControlCodePoint(codePoint) ? ' ' : character
  }
  const normalized = singleLine.replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) return undefined
  const bounded = Array.from(normalized).slice(0, TOOL_TITLE_MAX_CODE_POINTS).join('').trimEnd()
  return bounded.length === 0 ? undefined : bounded
}

function extractModelToolCalls(message: AssistantMessage, resolveToolCallId: ToolCallIdentityResolver): AgentSliceModelToolCallFact[] {
  const calls: AgentSliceModelToolCallFact[] = []
  for (let contentIndex = 0; contentIndex < message.content.length; contentIndex += 1) {
    const block = message.content[contentIndex]
    if (block === undefined) continue
    if (block.type !== 'toolCall') continue
    calls.push({
      toolCallId: resolveToolCallId(contentIndex, block),
      toolName: block.name,
      arguments: cloneJson(block.arguments) as Readonly<Record<string, unknown>>,
    })
  }
  return calls
}

function extractAssistantFact(message: AssistantMessage, resolveToolCallId: ToolCallIdentityResolver): AgentSliceAssistantFact {
  const textParts: string[] = []
  const thinkingParts: string[] = []
  let thinkingSignature: string | undefined
  let encryptedContent: string | undefined
  const toolCalls: AgentSliceModelToolCallFact[] = []
  for (let contentIndex = 0; contentIndex < message.content.length; contentIndex += 1) {
    const block = message.content[contentIndex]
    if (block === undefined) continue
    if (block.type === 'text') {
      textParts.push(block.text)
    } else if (block.type === 'thinking') {
      if (block.thinking.length > 0) thinkingParts.push(block.thinking)
      if (typeof block.thinkingSignature === 'string' && block.thinkingSignature.length > 0) thinkingSignature = block.thinkingSignature
      // 上游 pi-ai 目前仅定义 thinkingSignature；若提供方扩展 carried opaque 字段，只进私有分区。
      const extension = (block as unknown as { encrypted_content?: unknown }).encrypted_content
      if (typeof extension === 'string' && extension.length > 0) encryptedContent = extension
    } else if (block.type === 'toolCall') {
      toolCalls.push({
        toolCallId: resolveToolCallId(contentIndex, block),
        toolName: block.name,
        arguments: cloneJson(block.arguments) as Readonly<Record<string, unknown>>,
      })
    }
  }
  const privateState: { reasoning?: string; thinkingSignature?: string; encrypted_content?: string } = {}
  if (thinkingParts.length > 0) privateState.reasoning = thinkingParts.join('\n')
  if (thinkingSignature !== undefined) privateState.thinkingSignature = thinkingSignature
  if (encryptedContent !== undefined) privateState.encrypted_content = encryptedContent
  return {
    text: textParts.join(''),
    toolCalls,
    ...(Object.keys(privateState).length === 0 ? {} : { privateState: privateState as AssistantPrivateState }),
    stopReason: message.stopReason,
  }
}

function canonicalAssistantFact(message: AssistantMessage): AgentSliceAssistantFact {
  const issued = new Set<string>()
  const byContentIndex = new Map<number, string>()
  const resolve: ToolCallIdentityResolver = (contentIndex, block) => {
    const existing = byContentIndex.get(contentIndex)
    if (existing !== undefined) return existing
    const generated = generateCanonicalToolCallId(issued)
    byContentIndex.set(contentIndex, generated)
    void block
    return generated
  }
  return extractAssistantFact(message, resolve)
}

const GENERIC_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'EvalError',
  'URIError',
  'AggregateError',
  'AbortError',
])
const MODEL_ERROR_BARE_STATUS_PATTERN = /(?:^|[^a-z0-9])(401|403|408|429|500|502|503|504|520|524|525)(?![a-z0-9])/i
const MODEL_ERROR_RATE_PATTERN = /rate[-_ ]?limit|too many requests|throttl|slow_down|resource_exhausted/
const MODEL_ERROR_TIMEOUT_PATTERN = /timeout|timed[-_ ]?out|etimedout|deadline[-_ ]?exceeded/
const MODEL_ERROR_UNAVAILABLE_PATTERN =
  /service[-_ ]?(?:is[-_ ]?)?(?:temporarily[-_ ]?)?unavailable|temporarily unavailable|overload|server[-_ ]?busy|high demand|at capacity|econnreset|econnrefused|econnaborted|epipe|enotfound|eai_again|fetch failed|network error|socket hang up|connection (?:closed|lost|reset)|reset before headers|stream (?:interrupted|ended|disconnected|failed)|pending stream|internal[-_ ]?server[-_ ]?error|internal[-_ ]?error|server[-_ ]?error|upstream (?:provider|request|stream)|provider returned (?:an )?error/
const MODEL_ERROR_AUTH_PATTERN =
  /unauthorized|unauthenticated|authentication|permission[-_ ]?denied|access[-_ ]?denied|invalid[-_ ]?api[-_ ]?key|incorrect[-_ ]?api[-_ ]?key|api[-_ ]?key[-_ ]?invalid|forbidden/

interface ExtractedModelErrorFields {
  status?: number
  code?: string
  errorType?: string
}

interface StreamModelErrorObserver {
  onEventError(message: AssistantMessage): void
  onThrown(error: unknown): void
}

type AssistantStream = Awaited<ReturnType<StreamFn>>

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as { then?: unknown }).then === 'function'
}

function normalizeHttpStatus(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && /^\d{3}$/.test(value.trim()) ? Number(value.trim()) : undefined
  if (numeric === undefined || !Number.isInteger(numeric) || numeric < 100 || numeric > 599) return undefined
  return numeric
}

function boundedToken(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed.slice(0, 200)
}

/** 按优先级抽取结构化字段；已填字段不被后续候选覆盖。只递归已知错误容器，避免误读响应正文。 */
function extractModelErrorFields(value: unknown, into: ExtractedModelErrorFields, depth = 0, seen = new Set<object>()): void {
  if (depth > 3 || value === null || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  const record = value as Record<string, unknown>
  if (into.status === undefined) {
    into.status =
      normalizeHttpStatus(record.status) ??
      normalizeHttpStatus(record.statusCode) ??
      normalizeHttpStatus(record.httpStatusCode) ??
      normalizeHttpStatus(record.httpStatus)
  }
  if (into.code === undefined) {
    into.code = boundedToken(record.code) ?? boundedToken(record.errorCode) ?? boundedToken(record.providerCode)
  }
  if (into.errorType === undefined) {
    const explicitType =
      boundedToken(record.errorType) ??
      (typeof record.type === 'string' && record.type.trim().toLowerCase() !== 'error' ? boundedToken(record.type) : undefined)
    if (explicitType !== undefined) into.errorType = explicitType
  }
  if (Array.isArray(record.diagnostics)) {
    for (const diagnostic of record.diagnostics) {
      if (!isPlainObject(diagnostic)) continue
      // 诊断 details 来自提供方错误体（如 pi-messages 的 error.type），先于泛化错误名。
      extractModelErrorFields(diagnostic.details, into, depth + 1, seen)
      extractModelErrorFields(diagnostic.error, into, depth + 1, seen)
    }
  }
  for (const key of ['error', 'cause', 'details', 'diagnosticDetails']) {
    const nested = record[key]
    if (nested !== undefined && nested !== null && typeof nested === 'object') {
      extractModelErrorFields(nested, into, depth + 1, seen)
    }
  }
  // SDK 响应/元数据对象只贡献 HTTP status，不把任意响应字段误判为 errorType。
  for (const key of ['$response', 'response', '$metadata', 'metadata']) {
    const nested = record[key]
    if (!isPlainObject(nested) || into.status !== undefined) continue
    into.status =
      normalizeHttpStatus(nested.status) ??
      normalizeHttpStatus(nested.statusCode) ??
      normalizeHttpStatus(nested.httpStatusCode) ??
      normalizeHttpStatus(nested.httpStatus)
  }
  if (into.errorType === undefined && typeof record.name === 'string' && !GENERIC_ERROR_NAMES.has(record.name)) {
    into.errorType = boundedToken(record.name)
  }
}

function parseStatusFromMessage(message: string): number | undefined {
  const text = message.slice(0, 65_536)
  const leading = /^\s*(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?(\d{3})(?=\s|:|$)/i.exec(text)
  if (leading !== null) {
    const status = normalizeHttpStatus(leading[1])
    if (status !== undefined) return status
  }
  const parenthesized = /\(\s*(?:(?:status(?:\s+code)?|HTTP(?:\/\d(?:\.\d)?)?)\s*)?(\d{3})\s*\)/i.exec(text)
  if (parenthesized !== null) {
    const status = normalizeHttpStatus(parenthesized[1])
    if (status !== undefined) return status
  }
  const labeled = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?:\s+code)?)\s*[:=]?\s*(\d{3})(?![a-z0-9])/i.exec(text)
  if (labeled !== null) {
    const status = normalizeHttpStatus(labeled[1])
    if (status !== undefined) return status
  }
  const bare = MODEL_ERROR_BARE_STATUS_PATTERN.exec(text)
  return bare === null ? undefined : normalizeHttpStatus(bare[1])
}

function kindFromStatus(status: number): AgentSliceModelErrorKind {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate_limit'
  if (status === 408 || status === 504) return 'timeout'
  if (status >= 500 && status <= 599) return 'unavailable'
  return 'other'
}

function kindFromTokens(tokens: string): AgentSliceModelErrorKind | undefined {
  if (tokens.length === 0) return undefined
  if (MODEL_ERROR_RATE_PATTERN.test(tokens)) return 'rate_limit'
  if (MODEL_ERROR_TIMEOUT_PATTERN.test(tokens)) return 'timeout'
  if (MODEL_ERROR_UNAVAILABLE_PATTERN.test(tokens)) return 'unavailable'
  if (MODEL_ERROR_AUTH_PATTERN.test(tokens)) return 'auth'
  return undefined
}

function isRetryableModelErrorKind(kind: AgentSliceModelErrorKind): boolean {
  return kind === 'rate_limit' || kind === 'unavailable' || kind === 'timeout'
}

function diagnosticMessageOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined
  if (value instanceof Error) return value.message.length > 0 ? value.message : undefined
  if (isPlainObject(value)) {
    if (typeof value.errorMessage === 'string' && value.errorMessage.length > 0) return value.errorMessage
    if (typeof value.message === 'string' && value.message.length > 0) return value.message
  }
  return undefined
}

function buildAgentSliceModelError(input: {
  readonly thrown: unknown
  readonly streamError: AssistantMessage | undefined
  readonly finalAssistant: AssistantMessage
  readonly message?: string
}): AgentSliceModelError {
  const fields: ExtractedModelErrorFields = {}
  if (input.thrown !== undefined) extractModelErrorFields(input.thrown, fields)
  if (input.streamError !== undefined) extractModelErrorFields(input.streamError, fields)
  extractModelErrorFields(input.finalAssistant, fields)
  const candidateMessage =
    input.message ?? diagnosticMessageOf(input.thrown) ?? diagnosticMessageOf(input.streamError) ?? diagnosticMessageOf(input.finalAssistant) ?? 'model error'
  const message = candidateMessage.trim().length === 0 ? 'model error' : candidateMessage
  // HTTP 状态优先：结构化 status > 结构化 code 为三位状态码 > 文本中的显式/裸状态码。
  const status = fields.status ?? normalizeHttpStatus(fields.code) ?? parseStatusFromMessage(message)
  const tokens = [fields.code, fields.errorType]
    .filter((part): part is string => part !== undefined)
    .join(' ')
    .toLowerCase()
  const kind: AgentSliceModelErrorKind =
    status !== undefined ? kindFromStatus(status) : (kindFromTokens(tokens) ?? kindFromTokens(message.slice(0, 65_536).toLowerCase()) ?? 'other')
  return {
    ...(status === undefined ? {} : { status }),
    ...(fields.code === undefined ? {} : { code: fields.code }),
    ...(fields.errorType === undefined ? {} : { errorType: fields.errorType }),
    retryable: isRetryableModelErrorKind(kind),
    kind,
    message,
  }
}

/** 观察真实流返回对象的错误事件与最终结果拒绝；既不消费流也不改写事件。 */
function observeStreamModelErrors(stream: unknown, observer: StreamModelErrorObserver): void {
  if (stream === null || typeof stream !== 'object') return
  const record = stream as { push?: unknown; result?: unknown }
  if (typeof record.push === 'function') {
    const originalPush = (record.push as (event: unknown) => void).bind(stream)
    try {
      record.push = (event: unknown): void => {
        if (isPlainObject(event) && event.type === 'error' && isPlainObject(event.error)) {
          observer.onEventError(event.error as unknown as AssistantMessage)
        }
        originalPush(event)
      }
    } catch {
      // 不可写流的错误事件仍进入最终助手消息，由最终消息兜底提取。
    }
  }
  if (typeof record.result === 'function') {
    const originalResult = (record.result as () => Promise<unknown>).bind(stream)
    try {
      record.result = (): Promise<unknown> =>
        originalResult().catch((error: unknown) => {
          observer.onThrown(error)
          throw error
        })
    } catch {
      // 同上，最终助手消息兜底提取。
    }
  }
}

type BatchPlan =
  | {
      readonly disposition: 'auto_executed'
      readonly calls: readonly AgentSliceResolvedToolCall[]
      readonly dispatchByCallId: ReadonlyMap<string, OperationDispatchRequest>
    }
  | {
      readonly disposition: 'host_required'
      readonly calls: readonly AgentSliceResolvedToolCall[]
      readonly dispatchByCallId: ReadonlyMap<string, OperationDispatchRequest>
    }

/** 无 assistantEntryId 时用于区分不同 driver 调用的进程内单调序号；仅影响瞬态 fallback id。 */
let fallbackDeltaCallSequence = 0

/** 临时 Agent 片段：每次 run 创建全新 Agent，不保留任何磁盘/内存持久状态。 */
export class PiAgentSliceDriver implements AgentSliceDriver {
  async run(command: AgentSliceCommand): Promise<AgentSliceResult> {
    validateCommand(command)
    const deltaObserver = command.deltaObserver
    const deltaRunId = command.runId
    const deltaAttemptId = generateAttemptId()
    const deltaAssistantEntryId = command.assistantEntryId
    let fallbackDeltaCallToken: number | undefined
    let deltaObserverErrors = 0
    const deltaStats = (): { readonly deltaObserverErrors?: number; readonly attemptId?: string } =>
      deltaObserver === undefined ? {} : { attemptId: deltaAttemptId, deltaObserverErrors }
    if (command.signal?.aborted === true) {
      return { status: 'aborted', requests: [], discardedPlaceholderToolResults: 0, agentEnded: false, ...deltaStats() }
    }

    const projection = command.projection
    const cloneMessages = cloneJson(projection.messages) as Message[]
    const cloneTools = cloneJson(projection.tools) as Tool[]
    const knownToolNames = new Set(cloneTools.map((tool) => tool.name))
    const rawToolTitles = projection.toolTitles ?? {}
    const issuedToolCallIds = new Set<string>()
    const canonicalByContentIndex = new Map<number, string>()
    const pendingCanonicalByProviderId = new Map<string, string[]>()
    const latestCanonicalByProviderId = new Map<string, string>()
    const announcedToolContentIndexes = new Set<number>()
    let nextToolCallIndex = 0
    const resolveToolCallIdentity: ToolCallIdentityResolver = (contentIndex, block) => {
      const existing = canonicalByContentIndex.get(contentIndex)
      if (existing !== undefined) return existing
      const generated = generateCanonicalToolCallId(issuedToolCallIds)
      canonicalByContentIndex.set(contentIndex, generated)
      const pending = pendingCanonicalByProviderId.get(block.id) ?? []
      pending.push(generated)
      pendingCanonicalByProviderId.set(block.id, pending)
      latestCanonicalByProviderId.set(block.id, generated)
      return generated
    }
    const requests: AgentSliceRequestCapture[] = []
    const plans = new WeakMap<AssistantMessage, Promise<BatchPlan>>()
    const resolvedPlans = new WeakMap<AssistantMessage, BatchPlan>()
    const executedResults = new Map<string, AgentSliceToolResultFact>()
    const toolNameByCallId = new Map<string, string>()
    const sharedDispatchByCallId = new Map<string, OperationDispatchRequest>()
    let hookContractError: AgentSliceContractError | undefined
    let dispatchContractError: AgentSliceContractError | undefined
    let finalAssistant: AssistantMessage | undefined
    let capturedThrownError: unknown
    let capturedStreamError: AssistantMessage | undefined
    let totalToolResultMessages = 0
    let agentEnded = false
    let deltaPermanentlyClosed = false
    let deltaOpen = false
    let assistantMessageOrdinal = 0
    let activeDeltaMessageId: string | undefined
    const pendingReports: Promise<void>[] = []
    const report = (fact: AgentSliceFact): void => {
      const pending = command.coordinator.reportFact(fact)
      if (pending !== undefined) pendingReports.push(Promise.resolve(pending))
    }

    const emitObserverFrame = (frame: TransientDeltaFrame): void => {
      if (deltaObserver === undefined) return
      Object.freeze(frame)
      try {
        const maybePending = deltaObserver.onDelta(frame) as unknown
        if (
          maybePending !== null &&
          (typeof maybePending === 'object' || typeof maybePending === 'function') &&
          typeof (maybePending as { then?: unknown }).then === 'function'
        ) {
          void Promise.resolve(maybePending).catch(() => {
            deltaObserverErrors += 1
          })
        }
      } catch {
        deltaObserverErrors += 1
      }
    }

    const emitTransientDelta = (text: unknown): void => {
      if (
        deltaObserver === undefined ||
        deltaRunId === undefined ||
        deltaPermanentlyClosed ||
        !deltaOpen ||
        activeDeltaMessageId === undefined ||
        typeof text !== 'string' ||
        text.length === 0
      ) {
        return
      }
      emitObserverFrame({
        v: 2,
        type: 'message.delta',
        runId: deltaRunId,
        messageId: activeDeltaMessageId,
        text,
        attemptId: deltaAttemptId,
      })
    }

    /**
     * pi 1.10.0 的 message_update 事件在助手消息流中依次携带 toolcall_start /
     * toolcall_delta / toolcall_end；只有 toolcall_end 拥有完整 ToolCall 与稳定 contentIndex，
     * 因此只在每个 toolcall_end 签发一个规范 toolCallId 并至多发一条瞬态帧。
     */
    const handleToolCallEnd = (event: ToolCallEndEvent): void => {
      const toolCall = event.toolCall
      if (!isPlainObject(toolCall) || typeof toolCall.id !== 'string' || typeof toolCall.name !== 'string') return
      const contentIndex = event.contentIndex
      if (typeof contentIndex !== 'number' || !Number.isSafeInteger(contentIndex) || contentIndex < 0) return
      let canonicalId = canonicalByContentIndex.get(contentIndex)
      if (canonicalId === undefined) {
        canonicalId = generateCanonicalToolCallId(issuedToolCallIds)
        canonicalByContentIndex.set(contentIndex, canonicalId)
      }
      if (announcedToolContentIndexes.has(contentIndex)) return
      announcedToolContentIndexes.add(contentIndex)
      const pending = pendingCanonicalByProviderId.get(toolCall.id) ?? []
      pending.push(canonicalId)
      pendingCanonicalByProviderId.set(toolCall.id, pending)
      latestCanonicalByProviderId.set(toolCall.id, canonicalId)
      const index = nextToolCallIndex
      if (!Number.isSafeInteger(index) || index < 0) return
      nextToolCallIndex += 1
      if (
        deltaObserver === undefined ||
        deltaRunId === undefined ||
        deltaPermanentlyClosed ||
        !deltaOpen ||
        activeDeltaMessageId === undefined ||
        !knownToolNames.has(toolCall.name)
      ) {
        return
      }
      const rawTitle = Object.hasOwn(rawToolTitles, toolCall.name) ? rawToolTitles[toolCall.name] : undefined
      const title = sanitizeToolTitle(rawTitle)
      emitObserverFrame({
        v: 2,
        type: 'tool.call.generated',
        runId: deltaRunId,
        attemptId: deltaAttemptId,
        messageId: activeDeltaMessageId,
        toolCallId: canonicalId,
        index,
        toolName: toolCall.name,
        ...(title === undefined ? {} : { title }),
      })
    }

    command.toolBoundary.bindLoadout?.(cloneTools.map((tool) => tool.name))

    const buildPlan = async (assistantMessage: AssistantMessage): Promise<BatchPlan> => {
      const modelCalls = extractModelToolCalls(assistantMessage, resolveToolCallIdentity)
      const seenCallIds = new Set<string>()
      for (const call of modelCalls) {
        if (seenCallIds.has(call.toolCallId)) {
          throw new AgentSliceContractError('duplicate_tool_call_id', `duplicate toolCallId in one assistant batch: ${call.toolCallId}`)
        }
        seenCallIds.add(call.toolCallId)
      }
      let resolutions: readonly AgentSliceToolResolution[]
      try {
        resolutions = await command.toolBoundary.resolveBatch(modelCalls)
      } catch (error) {
        if (error instanceof AgentSliceContractError) throw error
        throw new AgentSliceContractError(
          'invalid_resolution',
          `tool boundary failed to resolve batch: ${error instanceof Error ? error.message : String(error)}`
        )
      }
      if (!Array.isArray(resolutions) || resolutions.length !== modelCalls.length) {
        throw new AgentSliceContractError('invalid_resolution', 'tool boundary must return exactly one resolution per tool call in source order')
      }
      const calls: AgentSliceResolvedToolCall[] = []
      const dispatchByCallId = new Map<string, OperationDispatchRequest>()
      for (let index = 0; index < modelCalls.length; index += 1) {
        const call = modelCalls[index]!
        const resolution = resolutions[index]
        if (!isPlainObject(resolution)) throw new AgentSliceContractError('invalid_resolution', 'tool boundary resolution must be an object')
        if (resolution.route === 'dispatch') {
          const request = assertOperationDispatchRequest(resolution.request)
          if (request.caller !== 'agent_slice') {
            throw new AgentSliceContractError('invalid_caller', 'tool boundary dispatch requests must use caller agent_slice')
          }
          if (request.toolCallId !== undefined && request.toolCallId !== call.toolCallId) {
            throw new AgentSliceContractError('request_tool_call_mismatch', 'dispatch request toolCallId must match the routed model tool call')
          }
          dispatchByCallId.set(call.toolCallId, request)
          toolNameByCallId.set(call.toolCallId, call.toolName)
          calls.push({ ...call, route: 'dispatch', request })
        } else if (resolution.route === 'host') {
          if (typeof resolution.reason !== 'string' || resolution.reason.length === 0) {
            throw new AgentSliceContractError('invalid_resolution', 'host route requires a non-empty reason')
          }
          calls.push({ ...call, route: 'host', hostReason: resolution.reason })
        } else {
          throw new AgentSliceContractError('invalid_resolution', 'tool boundary resolution route must be dispatch or host')
        }
      }
      const disposition: BatchPlan['disposition'] = calls.some((call) => call.route === 'host') ? 'host_required' : 'auto_executed'
      for (const [callId, request] of dispatchByCallId) sharedDispatchByCallId.set(callId, request)
      return { disposition, calls, dispatchByCallId }
    }

    const getPlan = (assistantMessage: AssistantMessage): Promise<BatchPlan> => {
      const existing = plans.get(assistantMessage)
      if (existing !== undefined) return existing
      const created = buildPlan(assistantMessage)
      plans.set(assistantMessage, created)
      return created
    }

    const recordThrownError = (error: unknown): void => {
      if (capturedThrownError === undefined) capturedThrownError = error
    }
    const recordStreamError = (message: AssistantMessage): void => {
      if (capturedStreamError === undefined) capturedStreamError = message
    }
    const streamErrorObserver: StreamModelErrorObserver = {
      onEventError: recordStreamError,
      onThrown: recordThrownError,
    }
    const attachStreamObserver = (stream: AssistantStream): AssistantStream => {
      observeStreamModelErrors(stream, streamErrorObserver)
      return stream
    }

    const captureStreamFn: StreamFn = (model, context, options) => {
      const capture = captureRequest(model, context)
      requests.push(capture)
      report({ type: 'model_request', capture })
      let streamOrPromise: ReturnType<StreamFn>
      try {
        streamOrPromise = command.streamFn(model, context, options)
      } catch (error) {
        recordThrownError(error)
        throw error
      }
      if (isPromiseLike(streamOrPromise)) {
        return Promise.resolve(streamOrPromise).then(
          (stream) => attachStreamObserver(stream as AssistantStream),
          (error: unknown) => {
            recordThrownError(error)
            throw error
          }
        )
      }
      return attachStreamObserver(streamOrPromise as AssistantStream)
    }

    const agentTools: AgentTool[] = cloneTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      label: tool.name,
      // D.2：模型可见 schema 已在 W1b 投影中仅摘除顶层 required；此处不重复加工，确保与快照逐字一致。
      execute: async (providerToolCallId: string, params: unknown, signal?: AbortSignal) => {
        void params
        const pending = pendingCanonicalByProviderId.get(providerToolCallId)
        const toolCallId = pending?.shift() ?? latestCanonicalByProviderId.get(providerToolCallId)
        const request = toolCallId === undefined ? undefined : sharedDispatchByCallId.get(toolCallId)
        if (request === undefined || toolCallId === undefined) {
          return {
            content: [{ type: 'text', text: 'tool call was not routed to the operation dispatcher' }],
            details: {},
            isError: true,
            terminate: true,
          }
        }
        try {
          const raw = await command.dispatcher.dispatch(request, signal)
          const result = assertOperationDispatchResult(raw, request)
          const modelText = renderToolOutcomeText(result)
          const isError = result.outcome !== 'succeeded'
          executedResults.set(toolCallId, {
            toolCallId,
            toolName: toolNameByCallId.get(toolCallId) ?? '',
            request,
            result,
            modelText,
            isError,
          })
          return {
            content: [{ type: 'text', text: modelText }],
            details: {
              outcome: result.outcome,
              operationId: result.operationId,
              inputVersion: result.inputVersion,
            },
            isError,
          }
        } catch (error) {
          dispatchContractError ??=
            error instanceof AgentSliceContractError
              ? error
              : new AgentSliceContractError('dispatch_result_contract_violation', error instanceof Error ? error.message : String(error))
          throw error instanceof Error ? error : new Error(String(error))
        }
      },
    }))

    const agent = new Agent({
      initialState: {
        model: command.model,
        thinkingLevel: command.thinkingLevel ?? 'off',
        messages: cloneMessages,
        tools: agentTools,
      },
      streamFn: captureStreamFn,
      beforeToolCall: async (hookContext) => {
        try {
          const plan = await getPlan(hookContext.assistantMessage)
          resolvedPlans.set(hookContext.assistantMessage, plan)
          if (plan.disposition === 'host_required') {
            // 含人工边界/治理边界的批次整批交还宿主：阻止本批全部调用，不执行其中任何自动调用。
            return { block: true, reason: 'host_dispatch_required', terminate: true }
          }
          return undefined
        } catch (error) {
          hookContractError ??=
            error instanceof AgentSliceContractError
              ? error
              : new AgentSliceContractError('invalid_resolution', error instanceof Error ? error.message : String(error))
          return { block: true, reason: 'agent_slice_contract_violation', terminate: true }
        }
      },
      finishTurn: async () => {
        // 每个助手轮次结束都把控制权交回协调器；底层循环不自动开启下一次模型请求。
        return { action: 'end' }
      },
      ...(command.sessionId === undefined ? {} : { sessionId: command.sessionId }),
    })

    // 仅观察生命周期事实；agent_end 不写任何 run 终态、不调用协调器结算。
    const unsubscribe = agent.subscribe((event: AgentEvent) => {
      if (event.type === 'message_start') {
        if (event.message.role === 'assistant') {
          canonicalByContentIndex.clear()
          pendingCanonicalByProviderId.clear()
          latestCanonicalByProviderId.clear()
          announcedToolContentIndexes.clear()
          nextToolCallIndex = 0
          if (deltaObserver !== undefined && !deltaPermanentlyClosed) {
            assistantMessageOrdinal += 1
            if (deltaAssistantEntryId !== undefined) {
              activeDeltaMessageId = deltaAssistantEntryId
            } else {
              fallbackDeltaCallToken ??= fallbackDeltaCallSequence += 1
              activeDeltaMessageId = `${deltaRunId ?? ''}:${deltaAttemptId}:message:${fallbackDeltaCallToken}:${assistantMessageOrdinal}`
            }
            deltaOpen = true
          }
        }
      }
      if (event.type === 'message_update') {
        const assistantMessageEvent = event.assistantMessageEvent
        if (assistantMessageEvent.type === 'text_delta') {
          emitTransientDelta(assistantMessageEvent.delta)
        } else if (assistantMessageEvent.type === 'toolcall_end') {
          handleToolCallEnd(assistantMessageEvent)
        }
      }
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        deltaOpen = false
        activeDeltaMessageId = undefined
      }
      if (event.type === 'turn_end') {
        deltaOpen = false
        activeDeltaMessageId = undefined
      }
      if (event.type === 'agent_end') {
        agentEnded = true
        deltaOpen = false
        deltaPermanentlyClosed = true
        activeDeltaMessageId = undefined
      }
      if (event.type === 'message_end') {
        if (event.message.role === 'assistant') finalAssistant = event.message
        if (event.message.role === 'toolResult') totalToolResultMessages += 1
      }
    })

    const abortAgent = (): void => {
      agent.abort()
    }
    command.signal?.addEventListener('abort', abortAgent, { once: true })
    try {
      await agent.prompt([])
      await agent.waitForIdle()
    } finally {
      command.signal?.removeEventListener('abort', abortAgent)
      unsubscribe()
      deltaOpen = false
      deltaPermanentlyClosed = true
      activeDeltaMessageId = undefined
    }

    if (hookContractError !== undefined) throw hookContractError
    if (dispatchContractError !== undefined) throw dispatchContractError
    if (finalAssistant === undefined) {
      throw new AgentSliceContractError('invalid_resolution', 'pi run ended without a final assistant message')
    }

    const realResultsCount = executedResults.size
    const discardedPlaceholderToolResults = Math.max(0, totalToolResultMessages - realResultsCount)
    const stopReason = finalAssistant.stopReason

    if (stopReason === 'error' || stopReason === 'aborted' || stopReason === 'length') {
      const stoppedReason: 'length' | 'error' | 'aborted' = stopReason
      const errorMessage = finalAssistant.errorMessage
      const modelError =
        stoppedReason === 'error'
          ? buildAgentSliceModelError({
              thrown: capturedThrownError,
              streamError: capturedStreamError,
              finalAssistant,
              message: errorMessage,
            })
          : undefined
      report({
        type: 'model_stopped',
        stopReason: stoppedReason,
        ...(errorMessage === undefined ? {} : { errorMessage }),
        ...(modelError === undefined ? {} : { modelError }),
      })
      await Promise.all(pendingReports)
      return {
        status: stoppedReason === 'length' ? 'model_length' : stoppedReason === 'aborted' ? 'aborted' : 'model_error',
        requests,
        discardedPlaceholderToolResults,
        agentEnded,
        ...deltaStats(),
        ...(errorMessage === undefined ? {} : { errorMessage }),
        ...(modelError === undefined ? {} : { modelError }),
      }
    }

    if (stopReason !== 'stop' && stopReason !== 'toolUse') {
      const errorMessage = finalAssistant.errorMessage ?? `unexpected assistant stopReason: ${stopReason}`
      const modelError = buildAgentSliceModelError({
        thrown: capturedThrownError,
        streamError: capturedStreamError,
        finalAssistant,
        message: errorMessage,
      })
      report({ type: 'model_stopped', stopReason: 'error', errorMessage, modelError })
      await Promise.all(pendingReports)
      return {
        status: 'model_error',
        requests,
        discardedPlaceholderToolResults,
        agentEnded,
        errorMessage,
        modelError,
        ...deltaStats(),
      }
    }

    const assistant = extractAssistantFact(finalAssistant, resolveToolCallIdentity)
    report({ type: 'assistant_message', assistant })

    let toolBatch: AgentSliceToolBatchFact | undefined
    const modelCalls = extractModelToolCalls(finalAssistant, resolveToolCallIdentity)
    if (modelCalls.length > 0) {
      const resolvedPlan = resolvedPlans.get(finalAssistant)
      if (resolvedPlan === undefined) {
        toolBatch = {
          disposition: 'pi_rejected',
          calls: modelCalls.map((call) => ({ ...call, route: 'not_resolved' as const })),
          results: [],
          unresolvedToolCallIds: modelCalls.map((call) => call.toolCallId),
        }
      } else {
        const results: AgentSliceToolResultFact[] = []
        const unresolvedToolCallIds: string[] = []
        if (resolvedPlan.disposition === 'auto_executed') {
          for (const call of resolvedPlan.calls) {
            if (call.route !== 'dispatch') continue
            const executed = executedResults.get(call.toolCallId)
            if (executed === undefined) unresolvedToolCallIds.push(call.toolCallId)
            else results.push(executed)
          }
        }
        toolBatch = {
          disposition: resolvedPlan.disposition,
          calls: resolvedPlan.calls,
          results,
          unresolvedToolCallIds,
        }
      }
      report({ type: 'tool_batch', batch: toolBatch })
    }

    await Promise.all(pendingReports)
    return {
      status: 'turn',
      assistant,
      ...(toolBatch === undefined ? {} : { toolBatch }),
      requests,
      discardedPlaceholderToolResults,
      agentEnded,
      ...deltaStats(),
    }
  }

  startSession(command: {
    readonly initialSnapshot: ProjectionSnapshot
    readonly model: Model<Api>
    readonly streamFn: StreamFn
    readonly observeAssistantText?: () => AssistantTextObserver | undefined
    readonly prepareRequest: (input: {
      readonly requestNumber: number
      readonly context: unknown
    }) => Promise<ProjectionSnapshot | undefined> | ProjectionSnapshot | undefined
    readonly finishTurn: (turn: {
      readonly assistant: AgentSliceAssistantFact
      readonly stopReason: string
      readonly errorMessage?: string
      readonly toolCallsHandedOff: boolean
    }) => Promise<{ readonly action: 'continue' | 'end' } | void> | { readonly action: 'continue' | 'end' } | void
    readonly sessionId?: string
    readonly thinkingLevel?: ThinkingLevel
  }): { readonly done: Promise<void>; stop(): void } {
    if (!isPlainObject(command)) throw new AgentSliceContractError('invalid_projection', 'session command must be an object')
    if (!isPlainObject(command.initialSnapshot)) throw new AgentSliceContractError('invalid_projection', 'session initialSnapshot is required')
    if (!Array.isArray(command.initialSnapshot.messages) || !Array.isArray(command.initialSnapshot.tools)) {
      throw new AgentSliceContractError('invalid_projection', 'session snapshot messages/tools must be arrays')
    }
    if (typeof command.streamFn !== 'function') throw new AgentSliceContractError('invalid_projection', 'session streamFn must be a function')
    if (typeof command.prepareRequest !== 'function' || typeof command.finishTurn !== 'function') {
      throw new AgentSliceContractError('invalid_projection', 'session prepareRequest/finishTurn callbacks are required')
    }
    const buildTools = (tools: readonly unknown[]): AgentTool[] =>
      tools.map((raw) => {
        const tool = raw as Tool
        return {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          label: tool.name,
          execute: async () => ({
            content: [{ type: 'text', text: 'control-batch-handoff' }],
            details: {},
            isError: true,
            terminate: true,
          }),
        }
      })
    const handedOffCalls = new WeakSet<object>()
    let requestNumber = 0
    const agent = new Agent({
      initialState: {
        model: command.model,
        thinkingLevel: command.thinkingLevel ?? 'off',
        messages: cloneJson(command.initialSnapshot.messages) as Message[],
        tools: buildTools(command.initialSnapshot.tools),
      },
      streamFn: command.streamFn,
      prepareRequest: async (requestContext) => {
        requestNumber += 1
        const snapshot = await command.prepareRequest({ requestNumber, context: requestContext.context })
        if (snapshot === undefined) return undefined
        return {
          context: {
            ...requestContext.context,
            messages: cloneJson(snapshot.messages) as Message[],
            tools: buildTools(snapshot.tools),
          },
        }
      },
      beforeToolCall: async (hookContext) => {
        handedOffCalls.add(hookContext.toolCall)
        return { block: true, reason: 'control-batch-handoff', terminate: true }
      },
      finishTurn: async (turn) => {
        const assistant = canonicalAssistantFact(turn.message)
        const rawCalls = turn.message.content.filter((block) => block.type === 'toolCall')
        const uniqueCallIds = new Set(rawCalls.map((call) => call.id)).size === rawCalls.length
        const toolCallsHandedOff =
          uniqueCallIds &&
          rawCalls.length === turn.toolResults.length &&
          rawCalls.every((call, index) => {
            const result = turn.toolResults[index]
            return (
              handedOffCalls.has(call) &&
              result !== undefined &&
              result.toolCallId === call.id &&
              result.toolName === call.name &&
              result.isError === true &&
              result.content.some((block) => block.type === 'text' && block.text === 'control-batch-handoff')
            )
          })
        const decision = await command.finishTurn({
          assistant,
          stopReason: turn.message.stopReason,
          ...(turn.message.errorMessage === undefined ? {} : { errorMessage: turn.message.errorMessage }),
          toolCallsHandedOff,
        })
        if (decision?.action === 'continue') return { action: 'continue' as const }
        if (decision?.action === 'end') return { action: 'end' as const }
        return undefined
      },
      ...(command.sessionId === undefined ? {} : { sessionId: command.sessionId }),
    })
    let observer: AssistantTextObserver | undefined
    const closeObserver = (): void => {
      const current = observer
      observer = undefined
      try {
        current?.close()
      } catch {
        // Preview cleanup must not interrupt the agent.
      }
    }
    let unsubscribe =
      command.observeAssistantText === undefined
        ? undefined
        : agent.subscribe((event: AgentEvent) => {
            try {
              if (event.type === 'message_start' && event.message.role === 'assistant') {
                closeObserver()
                observer = command.observeAssistantText?.()
              } else if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
                if (event.assistantMessageEvent.delta.length > 0) observer?.push(event.assistantMessageEvent.delta)
              } else if ((event.type === 'message_end' && event.message.role === 'assistant') || event.type === 'turn_end' || event.type === 'agent_end') {
                closeObserver()
              }
            } catch {
              closeObserver()
            }
          })
    const stopObserving = (): void => {
      closeObserver()
      unsubscribe?.()
      unsubscribe = undefined
    }
    const done = Promise.resolve()
      .then(() => agent.continue())
      .then(() => undefined)
      .finally(stopObserving)
    return {
      done,
      stop() {
        stopObserving()
        agent.abort()
      },
    }
  }
}

export function createAgentSliceDriver(): AgentSliceDriver {
  return new PiAgentSliceDriver()
}

function captureRequest(model: Model<Api>, context: TranscriptContext): AgentSliceRequestCapture {
  const messages = cloneJson(context.messages) as Message[]
  return {
    messages,
    tools: getCurrentTools(messages),
    system: getCurrentSystemPrompt(messages),
    model: {
      id: model.id,
      provider: String(model.provider),
      api: String(model.api),
    },
  }
}

function validateCommand(command: AgentSliceCommand): void {
  if (!isPlainObject(command)) throw new AgentSliceContractError('invalid_projection', 'command must be an object')
  if (!isPlainObject(command.projection)) throw new AgentSliceContractError('invalid_projection', 'command.projection is required')
  if (!Array.isArray(command.projection.messages)) throw new AgentSliceContractError('invalid_projection', 'projection.messages must be an array')
  if (!Array.isArray(command.projection.tools)) throw new AgentSliceContractError('invalid_projection', 'projection.tools must be an array')
  if (!isPlainObject(command.projection.model)) throw new AgentSliceContractError('invalid_projection', 'projection.model is required')
  if (typeof command.projection.system !== 'string') throw new AgentSliceContractError('invalid_projection', 'projection.system must be a string')
  if (command.projection.toolTitles !== undefined) {
    if (!isPlainObject(command.projection.toolTitles))
      throw new AgentSliceContractError('invalid_projection', 'projection.toolTitles must be an object when present')
    for (const value of Object.values(command.projection.toolTitles)) {
      if (typeof value !== 'string') throw new AgentSliceContractError('invalid_projection', 'projection.toolTitles values must be strings')
    }
  }
  if (!isPlainObject(command.model)) throw new AgentSliceContractError('invalid_projection', 'command.model is required')
  const expected = command.projection.model
  if (command.model.id !== expected.model || String(command.model.provider) !== expected.provider) {
    throw new AgentSliceContractError('projection_model_mismatch', 'command.model must match projection.model id/provider')
  }
  if (expected.api !== undefined && String(command.model.api) !== expected.api) {
    throw new AgentSliceContractError('projection_model_mismatch', 'command.model.api must match projection.model.api when declared')
  }
  if (typeof command.streamFn !== 'function') throw new AgentSliceContractError('invalid_projection', 'command.streamFn must be a function')
  if (!isPlainObject(command.dispatcher) || typeof command.dispatcher.dispatch !== 'function') {
    throw new AgentSliceContractError('invalid_projection', 'command.dispatcher.dispatch is required')
  }
  if (!isPlainObject(command.toolBoundary) || typeof command.toolBoundary.resolveBatch !== 'function') {
    throw new AgentSliceContractError('invalid_projection', 'command.toolBoundary.resolveBatch is required')
  }
  if (!isPlainObject(command.coordinator) || typeof command.coordinator.reportFact !== 'function') {
    throw new AgentSliceContractError('invalid_projection', 'command.coordinator.reportFact is required')
  }
  if (command.runId !== undefined && (typeof command.runId !== 'string' || command.runId.trim().length === 0)) {
    throw new AgentSliceContractError('invalid_delta_port', 'command.runId must be a non-empty string when present')
  }
  if (Object.hasOwn(command, 'attemptId')) {
    throw new AgentSliceContractError('invalid_delta_port', 'command.attemptId is generated internally and cannot be supplied')
  }
  if (
    command.assistantEntryId !== undefined &&
    (typeof command.assistantEntryId !== 'string' || command.assistantEntryId.trim().length === 0 || command.assistantEntryId.length > 128)
  ) {
    throw new AgentSliceContractError('invalid_delta_port', 'command.assistantEntryId must be a non-empty string of at most 128 characters when present')
  }
  if (command.deltaObserver !== undefined) {
    if (typeof command.runId !== 'string' || command.runId.trim().length === 0) {
      throw new AgentSliceContractError('invalid_delta_port', 'command.runId is required when deltaObserver is configured')
    }
    if (!isPlainObject(command.deltaObserver) || typeof command.deltaObserver.onDelta !== 'function') {
      throw new AgentSliceContractError('invalid_delta_port', 'command.deltaObserver.onDelta must be a function')
    }
  }
}
