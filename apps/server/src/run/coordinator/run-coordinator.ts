import { randomUUID } from 'node:crypto'

import type { StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import {
  createAgentSliceDriver,
  confirmationArgsDigest,
  projectSessionEntries,
  type Actor,
  type AgentSliceAssistantFact,
  type AgentSliceCommand,
  type AgentSliceCoordinatorPort,
  type AgentSliceDriver,
  type AgentSliceRequestCapture,
  type AgentSliceResult,
  type AgentSliceToolResultFact,
  type ProjectionConfig,
  type ProjectionFailureSignal,
  type ProjectionSnapshot,
  type SessionEntry,
  type ToolResultOutcome,
  type Transport,
  type AgentSliceFact,
  type AgentSliceModelError,
  type AgentSliceModelErrorKind,
  type OperationDispatchResult,
  type RedactionMaskOptions,
  type AssistantPrivateState,
} from '@eosway/lodestar-runtime'
import type { ToolRegistry } from '@eosway/lodestar-capset'
import { isRetryable, isRunTerminal, type ErrorCode, type OperationView, type RouteHint, type RunFailure, type RunView } from '@eosway/lodestar-spec'

import type { RequestIdentity } from '../../identity.js'
import {
  composeRedaction,
  RuntimeStoreError,
  deriveSecretFieldPaths,
  requestBodyDigest,
  type CreateOperationInput,
  type OpenWaitInput,
  type AcceptRunSubmissionResult,
  type CheckpointRunView,
  type RuntimeStore,
  type RuntimeToolEvidenceView,
  type SessionEntryDraft,
} from '../../store/runtime/index.js'
import type { RuntimeFaultHooks } from '../fault-hooks.js'
import { finalizeRunWithAnswer } from '../lifecycle/index.js'
import { createStepBudget, RuntimeOperationDispatcher, type RuntimeOperationDispatcherOptions } from './operation-dispatcher.js'
import { CoordinatorToolBoundary, type CreatedOperationRecord, type PlannedInvalidCall } from './tool-boundary.js'
import { buildInputWaitForm } from '../waits/wait-form.js'
import type { DeltaBus } from '../delta-bus.js'
import { createRedactingDeltaObserver } from '../delta-bus.js'
import { withCurrentTimeSection, withRouteSection } from '../../prompt.js'

export interface CoordinatorBudgets {
  /** 传给 pi-ai stream options 的传输层重试次数（仅约束支持该参数的 provider）。 */
  readonly transportRetries?: number
  /** 宿主模型步骤重试预算：driver 返回可重试 model_error 时从最后已提交状态重新投影。 */
  readonly maxModelStepRetries?: number
  /** 压缩尝试预算：W2b 无摘要器，命中 needs_summary 记一次尝试后显式失败。 */
  readonly maxCompressionAttempts?: number
}

export interface RunCoordinatorOptions {
  readonly store: RuntimeStore
  readonly registry: ToolRegistry
  readonly createTransport: (identity: RequestIdentity) => Transport
  readonly model: Model<Api>
  readonly streamFn: StreamFn
  readonly thinkingLevel?: ThinkingLevel
  /** 条目投影的唯一系统段：与旧路径同源的 BASE_SYSTEM_PROMPT。 */
  readonly systemPrompt: string
  readonly maxContextBytes: number
  readonly maxToolCalls?: number
  readonly budgets?: CoordinatorBudgets
  /** 测试注入：真实 W2a driver 默认；脚本化 driver 可替换以验证提前终态等变异。 */
  readonly driver?: AgentSliceDriver
  readonly now?: () => string
  readonly generateId?: (prefix: string) => string
  /** 审批 proof 的瞬时 secret（只传 runTool，不进任何持久或日志）。 */
  readonly confirmationSecret?: string
  /** 审批等待默认 TTL（毫秒）；工具 manifest 的 ttlSeconds 优先。 */
  readonly approvalTtlMs?: number
  /** 缺参输入等待 TTL（毫秒）。 */
  readonly inputWaitTtlMs?: number
  /** W4：仅测试注入的进程级故障点钩子（转发给分发器）。 */
  readonly faultHooks?: RuntimeFaultHooks
  /** W4：重启恢复时按归属 actorId 还原运行者身份；缺省仅还原最小 actor（权限为空）。 */
  readonly resolveRecoveryIdentity?: (actorId: string) => RequestIdentity | undefined
  /** 进程内瞬态 delta 总线；缺省不下发 message.delta（持久事件不受影响）。 */
  readonly deltaBus?: DeltaBus
}

export interface CoordinatorInput {
  readonly identity: RequestIdentity
  /** 缺省为无会话一轮一跑：run.conversationId 缺键，内部用仅含本 run 条目的投影会话。 */
  readonly conversationId?: string
  readonly text: string
  readonly runId?: string
  readonly createdAt?: string
  readonly signal?: AbortSignal
  /** 本轮运行期页面白名单（只进本轮 prompt 与 dispatcher，不落库、不跨 run 继承）。 */
  readonly routes?: readonly RouteHint[]
  /** B-9：带 conversationId 时必须提供的幂等键；缺省仅无会话独立 run 可用。 */
  readonly idempotencyKey?: string
  /** 内部可选摘要覆写（测试/回放）；缺省按规范化 {input,routes,conversationId} 计算。 */
  readonly bodyDigest?: string
}

export interface SubmittedRun {
  /** 接受输入时即分配的 runId；真正落库发生在会话执行位轮到这个输入时。 */
  readonly runId: string
  /** run 行已创建（queued）。队列中等待时在上一 run 终止后才 resolve。 */
  readonly created: Promise<RunView>
  /** run 到达终态（completed/failed/cancelled）后 resolve 为终态 RunView。 */
  readonly completed: Promise<RunView>
}

export interface CoordinatorRunTrace {
  readonly runId: string
  /** 按时间顺序记录真实进入 pi 的模型请求（由 W2a driver 报告）。 */
  readonly modelRequests: AgentSliceRequestCapture[]
  driverRuns: number
  modelStepRetries: number
  compressionAttempts: number
  readonly transportRetries: number
  lastModelStop?: {
    readonly stopReason: 'length' | 'error' | 'aborted'
    readonly errorMessage?: string
    readonly modelError?: AgentSliceModelError
  }
}

export interface SubmitIdempotentInput {
  readonly identity: RequestIdentity
  readonly text: string
  readonly conversationId?: string
  readonly idempotencyKey: string
  readonly bodyDigest: string
  readonly routes?: readonly RouteHint[]
}

export interface RunCoordinator {
  submit(input: CoordinatorInput): SubmittedRun
  /** M-01：带幂等键的同步持久化受理（queued run + user_input + submission 同事务）。 */
  submitIdempotent(input: SubmitIdempotentInput): {
    readonly status: 202
    readonly body: { readonly runId: string; readonly conversationId?: string; readonly replayed?: true }
  }
  waitForRun(runId: string): Promise<RunView>
  /** 等待全部已接受输入（含排队与执行中）到达终态或失败。 */
  drain(): Promise<void>
  getTrace(runId: string): CoordinatorRunTrace | undefined
  /** W3b：决定/补参/取消/到期后由宿主调用，从最后已提交状态继续等待中的 run。 */
  resumeRun(runId: string, options?: ResumeRunOptions): Promise<void>
  /** W4：重启后扫描全部非终态 runtime run 并恢复/收口（只经持久状态，不重放已确定工具）。 */
  recover(): Promise<void>
  /** B-02：停止定时/等待 job 与瞬态订阅，幂等且有界；关闭后不再接受新输入或写入。 */
  close(): Promise<void>
}

export interface ResumeRunOptions {
  /** 处理批准请求时的内存身份；重启后不可还原时缺省，由分发器 fail-closed。 */
  readonly approver?: Actor
}

interface WaitingOutcome {
  readonly kind: 'waiting'
}

interface WaitingBlock {
  readonly job: InternalJob
  readonly conversationId: string
  readonly trace: CoordinatorRunTrace
  readonly approvers: Map<string, Actor>
  readonly resolve: (run: RunView) => void
  resuming?: Promise<void>
  wakeRequested?: boolean
}

interface InternalJob {
  readonly runId: string
  readonly identity: RequestIdentity
  readonly conversationId?: string
  readonly text: string
  readonly createdAt?: string
  readonly signal: AbortSignal
  readonly abort: AbortController
  readonly routes?: readonly RouteHint[]
  readonly created: Promise<RunView>
  readonly completed: Promise<RunView>
  readonly resolveCreated: (run: RunView) => void
  readonly rejectCreated: (error: unknown) => void
  readonly resolveCompleted: (run: RunView) => void
  readonly rejectCompleted: (error: unknown) => void
  createdSettled: boolean
  readonly adopted?: boolean
  readonly precreated?: boolean
  /** A04-2：扫描/唤醒时读到的持久 revision（领取 CAS 的期望值；在线新提交可缺省用最新读取）。 */
  expectedRevision?: number
}

interface RunOwner {
  readonly runId: string
  readonly key: string
  readonly job: InternalJob
  kind: 'job' | 'waiting'
  revisionSeen: number
}

interface DriverRunState {
  readonly assistantEntryId: string
  unknown: boolean
  hostRequired: boolean
  piRejected: boolean
  unresolved: boolean
  dispatchedCount: number
  assistantSeen: boolean
  assistantEntryCommitted: boolean
  toolBatchSeen: boolean
  toolBatchCommitted: boolean
  lastAssistantText?: string
  hostAssistant?: AgentSliceAssistantFact
  finalAssistant?: AgentSliceAssistantFact
}

const DEFAULT_BUDGETS = { transportRetries: 1, maxModelStepRetries: 1, maxCompressionAttempts: 1 } as const
const MAX_RETAINED_RUNS = 256
const CLOSE_WAIT_TIMEOUT_MS = 1000

/** 关闭后禁止后台 job 经 store 代理触发的持久写方法；读方法保持可用。 */
const CLOSING_BLOCKED_STORE_METHODS = new Set<string>([
  'createRun',
  'bindRunConversation',
  'acceptRunSubmission',
  'updateRunStatus',
  'requestCancel',
  'createOperation',
  'claimOperation',
  'settleOperation',
  'resolveUnknownOperation',
  'applyToolBatch',
  'recordRunSubmission',
  'openWait',
  'decideWait',
  'closeWait',
  'submitWaitInput',
  'appendSessionEntry',
  'appendAudit',
  'recordToolEvidence',
  'transaction',
])

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const MODEL_ERROR_KIND_TABLE: Readonly<Record<AgentSliceModelErrorKind, { readonly code: ErrorCode; readonly retryable: boolean } | undefined>> = {
  auth: { code: 'UPSTREAM_UNAUTHORIZED', retryable: false },
  rate_limit: { code: 'RATE_LIMITED', retryable: true },
  unavailable: { code: 'UPSTREAM_UNAVAILABLE', retryable: true },
  timeout: { code: 'TIMEOUT', retryable: true },
  other: undefined,
}

const MODEL_ERROR_TYPE_TABLE: ReadonlyArray<{ readonly pattern: RegExp; readonly code: ErrorCode; readonly retryable: boolean }> = [
  { pattern: /^(authentication|unauthorized|permission|invalid_api_key|auth)/i, code: 'UPSTREAM_UNAUTHORIZED', retryable: false },
  { pattern: /^(rate_limit|rate_limit_error|ratelimit|too_many_requests)/i, code: 'RATE_LIMITED', retryable: true },
  { pattern: /^(timeout|timeout_error|timed_out|etimedout)/i, code: 'TIMEOUT', retryable: true },
  { pattern: /^(invalid_request|bad_request|validation|schema_error)/i, code: 'INVALID_ARGUMENT', retryable: false },
  { pattern: /^(context_length|context_overflow|max_tokens|too_many_tokens)/i, code: 'CONTEXT_OVERFLOW', retryable: false },
  { pattern: /^(overloaded|overload_error|server_error|api_error|unavailable|upstream)/i, code: 'UPSTREAM_UNAVAILABLE', retryable: true },
]

function classifyByStatus(status: number | undefined): { code: ErrorCode; retryable: boolean } | undefined {
  if (status === undefined || !Number.isInteger(status)) return undefined
  if (status === 401 || status === 403) return { code: 'UPSTREAM_UNAUTHORIZED', retryable: false }
  if (status === 429) return { code: 'RATE_LIMITED', retryable: true }
  if (status === 408) return { code: 'TIMEOUT', retryable: true }
  if (status === 413) return { code: 'CONTEXT_OVERFLOW', retryable: false }
  if (status === 400 || status === 404 || status === 405 || status === 422) return { code: 'INVALID_ARGUMENT', retryable: false }
  if (status === 500 || status === 502 || status === 503 || status === 504 || status === 529) {
    return { code: 'UPSTREAM_UNAVAILABLE', retryable: true }
  }
  return undefined
}

function classifyModelFailure(modelError: AgentSliceModelError | undefined, message: string): { code: ErrorCode; retryable: boolean } {
  if (modelError !== undefined) {
    const direct = MODEL_ERROR_KIND_TABLE[modelError.kind]
    if (direct !== undefined) return direct
    const byStatus = classifyByStatus(modelError.status)
    if (byStatus !== undefined) return byStatus
    for (const field of [modelError.code, modelError.errorType]) {
      if (typeof field !== 'string') continue
      const matched = MODEL_ERROR_TYPE_TABLE.find((item) => item.pattern.test(field))
      if (matched !== undefined) return { code: matched.code, retryable: matched.retryable }
    }
  }
  // other/缺失时只做最低优先级诊断兜底：数字状态码先于文本关键词，避免混合文本误判（如 503 + invalid api key）。
  const statusMatch = /(?:^|\D)(400|401|403|404|405|408|413|422|429|500|502|503|504|529)(?:\D|$)/.exec(message)
  const byStatus = classifyByStatus(statusMatch === null ? undefined : Number(statusMatch[1]))
  if (byStatus !== undefined) return byStatus
  const lower = message.toLowerCase()
  if (/invalid request|bad request|malformed|schema|validation|too many tokens|token limit|context|maximum context|too long/.test(lower)) {
    return { code: /token limit|context|maximum context|too long|too many tokens/.test(lower) ? 'CONTEXT_OVERFLOW' : 'INVALID_ARGUMENT', retryable: false }
  }
  if (/timeout|timed out|etimedout|econnaborted/.test(lower)) return { code: 'TIMEOUT', retryable: true }
  if (/overload|temporar|transient|econnreset|econnrefused|fetch failed|network|socket|unavailable/.test(lower)) {
    return { code: 'UPSTREAM_UNAVAILABLE', retryable: true }
  }
  if (/unauthorized|authentication|invalid api key|api key|permission denied|forbidden/.test(lower)) {
    return { code: 'UPSTREAM_UNAUTHORIZED', retryable: false }
  }
  return { code: 'INTERNAL', retryable: false }
}

function projectionFailureCode(signal: ProjectionFailureSignal): ErrorCode {
  switch (signal) {
    case 'context_budget_exhausted':
      return 'CONTEXT_OVERFLOW'
    case 'tool_pairing_violation':
    case 'invalid_entry':
    case 'invalid_entry_sequence':
    case 'invalid_config':
    case 'conversation_mismatch':
      return 'INTERNAL'
    case 'assistant_text_too_large':
    case 'tool_result_text_too_large':
    case 'summary_coverage_invalid':
      return 'PRECONDITION_FAILED'
    case 'missing_current_user_input':
      return 'INVALID_ARGUMENT'
    default:
      return 'INTERNAL'
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * W2b RunCoordinator：唯一能创建/领取/结算 run 的宿主组件（本阶段普通路径）。
 *
 * - 输入按会话串行：同一会话任一时刻至多一个非终态 run；后续输入在内存队列等待，
 *   当前 run 到达终态后才为它创建独立 run（不合并）。
 * - 每个模型步骤由 W2a driver 执行一整批助手轮次；只有协调器能在整轮结束后提交终态。
 * - 事实通过串行队列处理：assistant_message → tool_batch，按持久条目逐条提交。
 */
export function createRunCoordinator(options: RunCoordinatorOptions): RunCoordinator {
  return new RuntimeRunCoordinator(options)
}

class RuntimeRunCoordinator implements RunCoordinator {
  readonly #options: RunCoordinatorOptions
  readonly #budgets: { readonly transportRetries: number; readonly maxModelStepRetries: number; readonly maxCompressionAttempts: number }
  readonly #now: () => string
  readonly #newId: (prefix: string) => string
  readonly #driver: AgentSliceDriver
  readonly #streamFn: StreamFn
  readonly #traces = new Map<string, CoordinatorRunTrace>()
  readonly #terminals = new Map<string, Promise<RunView>>()
  readonly #queues = new Map<string, InternalJob[]>()
  readonly #active = new Map<string, InternalJob>()
  readonly #allJobs = new Set<Promise<void>>()
  readonly #waitingBlocks = new Map<string, WaitingBlock>()
  /** A04-2：进程内执行所有权（唯一 active driver/等待块）；历史 Promise 保留不代表所有权。 */
  readonly #runOwners = new Map<string, RunOwner>()
  /** M-5：重启后首次 approve 时本次请求的真实审批身份，仅内存、只在该 run 恢复前暂存。 */
  readonly #pendingApprovers = new Map<string, Map<string, Actor>>()
  readonly #retentionOrder: string[] = []
  readonly #retentionSet = new Set<string>()
  #recovering: Promise<void> | undefined
  #closing = false
  #closePromise: Promise<void> | undefined
  #guardedRuntimeStore: RuntimeStore | undefined

  constructor(options: RunCoordinatorOptions) {
    this.#options = options
    const budgets = options.budgets ?? {}
    this.#budgets = {
      transportRetries: nonNegativeInt(budgets.transportRetries, DEFAULT_BUDGETS.transportRetries, 'transportRetries'),
      maxModelStepRetries: nonNegativeInt(budgets.maxModelStepRetries, DEFAULT_BUDGETS.maxModelStepRetries, 'maxModelStepRetries'),
      maxCompressionAttempts: nonNegativeInt(budgets.maxCompressionAttempts, DEFAULT_BUDGETS.maxCompressionAttempts, 'maxCompressionAttempts'),
    }
    this.#now = options.now ?? (() => new Date().toISOString())
    this.#newId = options.generateId ?? ((prefix) => `${prefix}_${randomUUID()}`)
    this.#driver = options.driver ?? createAgentSliceDriver()
    this.#streamFn = (model, context, streamOptions) => options.streamFn(model, context, { ...streamOptions, maxRetries: this.#budgets.transportRetries })
  }

  /** B-02：后台 job 专用的 store 视图；close 之后任何持久写都会在触达存储前被拒绝。 */
  #storeForBackgroundJob(): RuntimeStore {
    if (this.#guardedRuntimeStore !== undefined) return this.#guardedRuntimeStore
    const target = this.#options.store
    const guarded = new Proxy(target, {
      get: (object, property) => {
        const value = Reflect.get(object, property, object)
        if (typeof value !== 'function') return value
        if (typeof property === 'string' && CLOSING_BLOCKED_STORE_METHODS.has(property) && this.#closing) {
          return (): never => {
            throw new Error('coordinator is closed')
          }
        }
        return value.bind(object)
      },
    }) as RuntimeStore
    this.#guardedRuntimeStore = guarded
    return guarded
  }

  /** B-02：关闭后被唤醒/迟到回调读取当前持久视图；若 store 已关闭则返回仅用于内部收尾的非终态占位视图。 */
  #closingView(actorId: string, runId: string): RunView {
    try {
      return this.#options.store.getRun(actorId, runId)
    } catch {
      return { id: runId, actorId, status: 'running', createdAt: '', updatedAt: '', waitingCount: 0, lastEventSeq: 0 }
    }
  }

  /**
   * B-1(b)：无键 job 激活前复检会话可提交性；任何归档/归属/来源失败都返回 drop 错误，
   * 由 #runJob 在任何持久写或模型调用之前 fail-closed 丢弃。
   */
  #conversationDropError(actorId: string, conversationId: string): Error | undefined {
    try {
      const detail = this.#options.store.getConversationDetail(actorId, conversationId)
      if (detail.conversation.archivedAt !== undefined) {
        return new RuntimeStoreError('conversation_archived', 'conversation is archived', { conversationId })
      }
      return undefined
    } catch (error) {
      if (error instanceof RuntimeStoreError) {
        if (error.code === 'not_found' || error.code === 'not_owned') {
          return new RuntimeStoreError('not_found', 'conversation not found', { conversationId })
        }
        return error
      }
      return error instanceof Error ? error : new Error('conversation is not submittable')
    }
  }

  submit(input: CoordinatorInput): SubmittedRun {
    if (this.#closing) throw new Error('coordinator is closed')
    validateInput(input)
    if (input.conversationId !== undefined) {
      // B-9：带会话的内部提交必须经持久幂等受理；无键不得入内存队列或写入任何行。
      if (!isUsableIdempotencyKey(input.idempotencyKey)) throw invalidIdempotencyKeyError()
      const runId = input.runId ?? this.#newId('run')
      const createdAt = input.createdAt ?? this.#now()
      const bodyDigest = input.bodyDigest ?? requestBodyDigest(1, { input: input.text, routes: input.routes, conversationId: input.conversationId })
      const accepted = this.#options.store.acceptRunSubmission({
        actorId: input.identity.actor.id,
        idempotencyKey: input.idempotencyKey,
        bodyDigest,
        runId,
        conversationId: input.conversationId,
        text: input.text,
        entryId: this.#newId('entry'),
        createdAt,
      })
      if (accepted.replayed) {
        if (!isRunTerminal(accepted.run.status)) void this.recover().catch(() => undefined)
        const created = Promise.resolve(accepted.run)
        const completed = isRunTerminal(accepted.run.status) ? Promise.resolve(accepted.run) : this.waitForRun(accepted.submission.runId)
        return { runId: accepted.submission.runId, created, completed }
      }
      return this.#registerPrecreatedSubmission({
        runId,
        identity: input.identity,
        text: input.text,
        createdAt,
        conversationId: input.conversationId,
        ...(input.routes === undefined ? {} : { routes: input.routes }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        accepted,
      })
    }
    const runId = input.runId ?? this.#newId('run')
    const created = deferred<RunView>()
    const completed = deferred<RunView>()
    created.promise.catch(() => undefined)
    completed.promise.catch(() => undefined)
    const abort = createJobAbort(input.signal)
    const job: InternalJob = {
      runId,
      identity: input.identity,
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
      text: input.text,
      ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
      signal: abort.signal,
      abort: abort.abort,
      ...(input.routes === undefined ? {} : { routes: [...input.routes] }),
      created: created.promise,
      completed: completed.promise,
      resolveCreated: created.resolve,
      rejectCreated: created.reject,
      resolveCompleted: completed.resolve,
      rejectCompleted: completed.reject,
      createdSettled: false,
    }
    created.promise.then(
      () => {
        job.createdSettled = true
      },
      () => {
        job.createdSettled = true
      }
    )
    this.#traces.set(runId, {
      runId,
      modelRequests: [],
      driverRuns: 0,
      modelStepRetries: 0,
      compressionAttempts: 0,
      transportRetries: this.#budgets.transportRetries,
    })
    this.#terminals.set(runId, completed.promise)
    this.#rememberWhenFinalized(runId, completed.promise)
    const key = input.conversationId === undefined ? `__single__:${runId}` : input.conversationId
    const queue = this.#queues.get(key) ?? []
    queue.push(job)
    this.#queues.set(key, queue)
    this.#pump(key)
    return { runId, created: created.promise, completed: completed.promise }
  }

  submitIdempotent(input: SubmitIdempotentInput): {
    readonly status: 202
    readonly body: { readonly runId: string; readonly conversationId?: string; readonly replayed?: true }
  } {
    if (this.#closing) throw new Error('coordinator is closed')
    validateInput({
      identity: input.identity,
      text: input.text,
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
    })
    if (!isUsableIdempotencyKey(input.idempotencyKey)) throw invalidIdempotencyKeyError()
    if (typeof input.bodyDigest !== 'string' || input.bodyDigest.length === 0) throw new Error('bodyDigest must be a non-empty string')
    const runId = this.#newId('run')
    const createdAt = this.#now()
    const accepted = this.#options.store.acceptRunSubmission({
      actorId: input.identity.actor.id,
      idempotencyKey: input.idempotencyKey,
      bodyDigest: input.bodyDigest,
      runId,
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
      text: input.text,
      entryId: this.#newId('entry'),
      createdAt,
    })
    if (accepted.replayed) {
      if (!isRunTerminal(accepted.run.status)) void this.recover().catch(() => undefined)
      return {
        status: 202,
        body: {
          runId: accepted.submission.runId,
          ...(accepted.submission.conversationId === undefined ? {} : { conversationId: accepted.submission.conversationId }),
          replayed: true,
        },
      }
    }
    const submitted = this.#registerPrecreatedSubmission({
      runId,
      identity: input.identity,
      text: input.text,
      createdAt,
      ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
      ...(input.routes === undefined ? {} : { routes: input.routes }),
      accepted,
    })
    return {
      status: 202,
      body: { runId: submitted.runId, ...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }) },
    }
  }

  #registerPrecreatedSubmission(input: {
    readonly runId: string
    readonly identity: RequestIdentity
    readonly text: string
    readonly createdAt: string
    readonly conversationId?: string
    readonly routes?: readonly RouteHint[]
    readonly signal?: AbortSignal
    readonly accepted: AcceptRunSubmissionResult
  }): SubmittedRun {
    const { runId, identity, text, createdAt, conversationId, routes, signal, accepted } = input
    const created = deferred<RunView>()
    const completed = deferred<RunView>()
    completed.promise.catch(() => undefined)
    const abort = createJobAbort(signal)
    const job: InternalJob = {
      runId,
      identity,
      ...(conversationId === undefined ? {} : { conversationId }),
      text,
      createdAt,
      signal: abort.signal,
      abort: abort.abort,
      ...(routes === undefined ? {} : { routes: [...routes] }),
      created: created.promise,
      completed: completed.promise,
      resolveCreated: created.resolve,
      rejectCreated: created.reject,
      resolveCompleted: completed.resolve,
      rejectCompleted: completed.reject,
      createdSettled: true,
      precreated: true,
    }
    created.resolve(accepted.run)
    this.#traces.set(runId, {
      runId,
      modelRequests: [],
      driverRuns: 0,
      modelStepRetries: 0,
      compressionAttempts: 0,
      transportRetries: this.#budgets.transportRetries,
    })
    this.#terminals.set(runId, completed.promise)
    this.#rememberWhenFinalized(runId, completed.promise)
    const key = conversationId === undefined ? `__single__:${runId}` : conversationId
    const queue = this.#queues.get(key) ?? []
    queue.push(job)
    this.#queues.set(key, queue)
    this.#pump(key)
    return { runId, created: created.promise, completed: completed.promise }
  }

  #rememberWhenFinalized(runId: string, completed: Promise<RunView>): void {
    const retain = (): void => {
      if (this.#retentionSet.has(runId)) return
      this.#retentionSet.add(runId)
      this.#retentionOrder.push(runId)
      while (this.#retentionOrder.length > MAX_RETAINED_RUNS) {
        const oldest = this.#retentionOrder.shift()
        if (oldest === undefined) break
        this.#retentionSet.delete(oldest)
        this.#traces.delete(oldest)
        this.#terminals.delete(oldest)
      }
    }
    completed.then(retain, retain)
  }

  waitForRun(runId: string): Promise<RunView> {
    const terminal = this.#terminals.get(runId)
    if (terminal === undefined) return Promise.reject(new Error(`unknown run: ${runId}`))
    return terminal
  }

  async drain(): Promise<void> {
    // #pump 在上一 job 的 finally 里同步启动下一条排队输入并加入 #allJobs；
    // 因此必须反复清空执行中集合，直到没有执行中 job 且没有待排队输入。
    while (this.#allJobs.size > 0 || [...this.#queues.values()].some((queue) => queue.length > 0)) {
      const pending = [...this.#allJobs]
      if (pending.length === 0) {
        await Promise.resolve()
        continue
      }
      await Promise.allSettled(pending)
    }
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closing = true
    this.#closePromise = this.#closeInternal()
    return this.#closePromise
  }

  async #closeInternal(): Promise<void> {
    const { store } = this.#options
    // 1) 等待块：只释放进程内等待者与瞬态订阅，不改持久 run/wait 语义状态。
    for (const [runId, block] of [...this.#waitingBlocks]) {
      this.#waitingBlocks.delete(runId)
      this.#pendingApprovers.delete(runId)
      const actorId = block.job.identity.actor.id
      try {
        const current = store.getRun(actorId, runId)
        this.#options.deltaBus?.closeRun(actorId, runId)
        block.resolve(current)
      } catch {
        // 读失败时不伪造终态；等待者由活动 job 的有界清理兜底。
      }
    }
    this.#runOwners.clear()
    // 2) 尚未执行的排队输入：只清内存队列并拒绝等待者；已持久化 queued 行保持 queued。
    for (const [key, queue] of [...this.#queues]) {
      this.#queues.delete(key)
      for (const job of queue) {
        const actorId = job.identity.actor.id
        this.#options.deltaBus?.closeRun(actorId, job.runId)
        const error = new Error('coordinator is closed')
        if (job.precreated !== true && !job.createdSettled) job.rejectCreated(error)
        job.rejectCompleted(error)
      }
      queue.length = 0
    }
    // 3) 活动 job：只中止进程内信号，不写取消/失败/过期等任何持久状态；由下次 recover 按 W4 恢复表收口。
    for (const job of this.#active.values()) {
      job.abort.abort()
      this.#options.deltaBus?.closeRun(job.identity.actor.id, job.runId)
    }
    const activeJobs = [...this.#allJobs]
    if (activeJobs.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_WAIT_TIMEOUT_MS)
        timer.unref?.()
      })
      await Promise.race([Promise.allSettled(activeJobs).then(() => undefined), timeout])
      if (timer !== undefined) clearTimeout(timer)
      // 超时仍未结束的 job：拒绝其等待者，避免调用方永久挂起；后台 job 之后不得再写入（store 即将关闭）。
      for (const job of [...this.#active.values()]) {
        const error = new Error('coordinator is closed before the job finished')
        if (!job.createdSettled) job.rejectCreated(error)
        job.rejectCompleted(error)
        this.#options.deltaBus?.closeRun(job.identity.actor.id, job.runId)
      }
    }
  }

  getTrace(runId: string): CoordinatorRunTrace | undefined {
    return this.#traces.get(runId)
  }

  async recover(): Promise<void> {
    if (this.#closing) return
    if (this.#recovering !== undefined) {
      await this.#recovering
      return
    }
    const task = this.#recoverInternal().finally(() => {
      if (this.#recovering === task) this.#recovering = undefined
    })
    this.#recovering = task
    await task
  }

  async #recoverInternal(): Promise<void> {
    const { store } = this.#options
    const rows = store.listCheckpointRuns()
    // A04-2 旧 NULL-phase 行：仅同步受限本地对账（仅 dispatching 依据持久证据结算），不建 owner/job/slot，
    // 不 bump 检查点、不调用模型/业务出站、不改 Run 状态/答复/终态；结算与切换交 A04-5。
    for (const row of rows) {
      if (row.phase !== null) continue
      try {
        this.#reconcileLegacyRun(row.actorId, row.runId)
      } catch {
        // 旧行受限对账失败不阻塞其他恢复，保留原事实供 A04-5 处理。
      }
    }
    // A04-2 新生命周期行：按持久受理顺序（created_at, rowid）重建每会话 FIFO 队列。
    const byKey = new Map<string, CheckpointRunView[]>()
    for (const row of rows) {
      if (row.phase === null) continue
      const key = row.effectiveConversationId ?? `__single__:${row.runId}`
      const list = byKey.get(key) ?? []
      list.push(row)
      byKey.set(key, list)
    }
    for (const [key, list] of byKey) {
      for (const row of list) {
        const waitingBlock = this.#waitingBlocks.get(row.runId)
        if (waitingBlock !== undefined) {
          this.#maybeWakeWaitingBlock(waitingBlock)
          continue
        }
        const activeJob = this.#findJob(row.runId)
        if (activeJob !== undefined) {
          const owner = this.#runOwners.get(row.runId)
          if (owner !== undefined) owner.revisionSeen = row.revision
          continue
        }
        if (this.#hasQueuedJob(row.runId)) continue
        // 历史终态 Promise（或已终态）不代表所有权；非终态行若残留旧 Promise 也允许重新领取。
        if (this.#terminals.has(row.runId)) {
          const current = store.getRun(row.actorId, row.runId)
          if (isRunTerminal(current.status)) continue
          this.#terminals.delete(row.runId)
        }
        const job = this.#createAdoptedJob(row)
        const queue = this.#queues.get(key) ?? []
        queue.push(job)
        this.#queues.set(key, queue)
      }
      this.#pump(key)
    }
    // 让已调度 adopted job 走完同步恢复前缀（登记等待块或完成收口）后返回；长模型流在后台继续。
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  /** A04-2：旧 NULL-phase 行的受限本地对账：仅对 dispatching 操作依据持久证据结算，不做任何 Run 级写入/晋升。 */
  #reconcileLegacyRun(actorId: string, runId: string): void {
    const { store } = this.#options
    for (const operation of store.listOperations(actorId, runId)) {
      if (operation.status !== 'dispatching') continue
      try {
        this.#reconcileDispatchingOperation(actorId, runId, operation)
      } catch {
        // 证据不合约/结算被守卫拒绝时保留原 dispatching 事实，交 A04-5 处理。
      }
    }
  }

  #createAdoptedJob(row: CheckpointRunView): InternalJob {
    const identity = this.#recoveryIdentity(row.actorId)
    const created = deferred<RunView>()
    const completed = deferred<RunView>()
    created.promise.catch(() => undefined)
    completed.promise.catch(() => undefined)
    const abort = createJobAbort()
    const job: InternalJob = {
      runId: row.runId,
      identity,
      ...(row.effectiveConversationId === undefined ? {} : { conversationId: row.effectiveConversationId }),
      text: '',
      signal: abort.signal,
      abort: abort.abort,
      created: created.promise,
      completed: completed.promise,
      resolveCreated: created.resolve,
      rejectCreated: created.reject,
      resolveCompleted: completed.resolve,
      rejectCompleted: completed.reject,
      createdSettled: false,
      adopted: true,
      expectedRevision: row.revision,
    }
    created.promise.then(
      () => {
        job.createdSettled = true
      },
      () => {
        job.createdSettled = true
      }
    )
    this.#traces.set(row.runId, {
      runId: row.runId,
      modelRequests: [],
      driverRuns: 0,
      modelStepRetries: 0,
      compressionAttempts: 0,
      transportRetries: this.#budgets.transportRetries,
    })
    this.#terminals.set(row.runId, completed.promise)
    this.#rememberWhenFinalized(row.runId, completed.promise)
    completed.promise.catch(() => undefined)
    return job
  }

  #findJob(runId: string): InternalJob | undefined {
    for (const job of this.#active.values()) {
      if (job.runId === runId) return job
    }
    for (const queue of this.#queues.values()) {
      for (const job of queue) {
        if (job.runId === runId) return job
      }
    }
    return undefined
  }

  #hasQueuedJob(runId: string): boolean {
    for (const queue of this.#queues.values()) {
      if (queue.some((job) => job.runId === runId)) return true
    }
    return false
  }

  #markOwner(job: InternalJob, key: string, kind: 'job' | 'waiting', revision: number): void {
    this.#runOwners.set(job.runId, { runId: job.runId, key, job, kind, revisionSeen: revision })
  }

  #setOwnerRevision(runId: string, revision: number): void {
    const owner = this.#runOwners.get(runId)
    if (owner !== undefined) owner.revisionSeen = revision
  }

  #releaseOwner(runId: string, job?: InternalJob): void {
    const owner = this.#runOwners.get(runId)
    if (owner === undefined) return
    if (job !== undefined && owner.job !== job) return
    this.#runOwners.delete(runId)
  }

  /**
   * A04-2 领取：先登记唯一内存所有者（在异步执行/对账之前），再以持久 revision 做 CAS 领取。
   * 旧快照 CAS 失败时释放临时预留、重读现状（无派发权）；若仍可运行则按最新 revision 重新领取一次。
   */
  #claimRunOwnership(job: InternalJob, key: string, expectedRevision?: number): boolean {
    const { store } = this.#options
    const actorId = job.identity.actor.id
    const existing = this.#runOwners.get(job.runId)
    if (existing !== undefined && existing.job !== job) return false
    const first = store.getCheckpoint(actorId, job.runId)
    if (first.phase === null || first.phase === 'terminal') return false
    this.#markOwner(job, key, 'job', first.revision)
    const attempt = (expected: number): boolean => {
      const result = store.claimCheckpoint(actorId, job.runId, expected)
      if (result.claimed) {
        this.#setOwnerRevision(job.runId, result.checkpoint.revision)
        return true
      }
      return false
    }
    if (attempt(expectedRevision ?? first.revision)) return true
    // stale：释放临时预留、重读现状
    this.#releaseOwner(job.runId, job)
    const latest = store.getCheckpoint(actorId, job.runId)
    const runNow = store.getRun(actorId, job.runId)
    if (isRunTerminal(runNow.status) || latest.phase === null || latest.phase === 'terminal') return false
    this.#markOwner(job, key, 'job', latest.revision)
    if (attempt(latest.revision)) return true
    this.#releaseOwner(job.runId, job)
    return false
  }

  #recoveryIdentity(actorId: string): RequestIdentity {
    const resolved = this.#options.resolveRecoveryIdentity?.(actorId)
    if (resolved !== undefined) return resolved
    return { actor: { id: actorId, name: actorId, permissions: [], allowR4: false } }
  }

  /**
   * 同步对账一个非终态 run：dispatching 先按证据/unknown 收口，再处理取消与到期等待。
   * 返回 true 表示需要 adopt 进会话队列继续；false 表示已在恢复阶段收口为终态。
   */
  #reconcileActiveRun(run: RunView): boolean {
    const { store } = this.#options
    const actorId = run.actorId
    const runId = run.id
    const operations = store.listOperations(actorId, runId)
    for (const operation of operations) {
      if (operation.status !== 'dispatching') continue
      this.#reconcileDispatchingOperation(actorId, runId, operation)
    }
    const current = store.getRun(actorId, runId)
    if (isRunTerminal(current.status)) return false
    const afterOps = store.listOperations(actorId, runId)
    if (afterOps.some((operation) => operation.status === 'unknown')) {
      this.#failRun(actorId, runId, 'OPERATION_OUTCOME_UNKNOWN', 'unresolved unknown operation outcome blocks completion')
      return false
    }
    if (current.cancelRequestedAt !== undefined) {
      this.#cancelRun(actorId, runId)
      return false
    }
    const now = this.#now()
    const nowMs = Date.parse(now)
    for (const wait of store.listWaits(actorId, runId)) {
      if (wait.status !== 'open' || nowMs < Date.parse(wait.expiresAt)) continue
      try {
        store.closeWait(actorId, runId, wait.id, { status: 'expired', at: now })
      } catch (error) {
        if (error instanceof RuntimeStoreError && (error.code === 'wait_expired' || error.code === 'wait_not_open')) continue
        throw error
      }
    }
    return true
  }

  /**
   * dispatching 中断恢复：只读持久工具证据（同 run/operation/inputVersion 的终态证据）补记结局；
   * 无证据一律 unknown(recovery_unconfirmed)，绝不调用 runTool 或自动重投。
   */
  #reconcileDispatchingOperation(actorId: string, runId: string, operation: OperationView): void {
    const { store } = this.#options
    const evidences = store
      .listToolEvidence(actorId, runId, operation.id)
      .filter((item) => item.inputVersion === operation.inputVersion && item.kind === 'recovery')
      .filter((item) => {
        const createdAtMs = Date.parse(item.createdAt)
        const claimedAtMs = Date.parse(operation.updatedAt)
        return Number.isFinite(createdAtMs) && Number.isFinite(claimedAtMs) && createdAtMs >= claimedAtMs
      })
    const evidence = this.#selectTerminalEvidence(evidences)
    if (evidence === undefined) {
      this.#settleUnconfirmedUnknown(actorId, runId, operation.id)
      return
    }
    const hasSummary = typeof evidence.summary === 'string' && evidence.summary.trim().length > 0
    if (evidence.ok === true && evidence.outbound === true && hasSummary) {
      store.settleOperation(actorId, runId, operation.id, {
        at: this.#now(),
        outcome: {
          kind: 'succeeded',
          outbound: true,
          ...(evidence.auditId === undefined ? {} : { auditId: evidence.auditId }),
        },
        result: {
          summary: evidence.summary as string,
          ...(evidence.chart === undefined ? {} : { chart: evidence.chart }),
          ...(evidence.elapsedMs === undefined ? {} : { elapsedMs: evidence.elapsedMs }),
          ...(evidence.waitMs === undefined ? {} : { waitMs: evidence.waitMs }),
        },
      })
      return
    }
    if (evidence.ok !== false || evidence.outbound !== true || evidence.code === undefined || evidence.code === 'OPERATION_OUTCOME_UNKNOWN') {
      this.#settleUnconfirmedUnknown(actorId, runId, operation.id)
      return
    }
    const code = evidence.code
    const reason = evidence.reason ?? 'RECOVERY_EVIDENCE_FAILED'
    store.settleOperation(actorId, runId, operation.id, {
      at: this.#now(),
      outcome: {
        kind: 'failed',
        outbound: evidence.outbound,
        code,
        reason,
        retryable: isRetryable(code),
        ...(evidence.auditId === undefined ? {} : { auditId: evidence.auditId }),
      },
    })
  }

  #settleUnconfirmedUnknown(actorId: string, runId: string, operationId: string): void {
    this.#options.store.settleOperation(actorId, runId, operationId, {
      at: this.#now(),
      outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' },
    })
  }

  #selectTerminalEvidence(evidences: readonly RuntimeToolEvidenceView[]): RuntimeToolEvidenceView | undefined {
    // B-02：只接受唯一的 recovery 证据；多条互相竞争/矛盾时无法确认结局，回退 unknown。
    if (evidences.length !== 1) return undefined
    return evidences[0]
  }

  async resumeRun(runId: string, options: ResumeRunOptions = {}): Promise<void> {
    if (this.#closing) return
    const block = this.#waitingBlocks.get(runId)
    if (block !== undefined) {
      await this.#wakeWaitingBlock(block, options)
      return
    }
    const { store } = this.#options
    let row: CheckpointRunView | undefined
    try {
      row = store.listCheckpointRuns().find((item) => item.runId === runId)
    } catch {
      return
    }
    if (row === undefined) return
    // D1：旧 NULL-phase 行的在线变更/唤醒不推进旧 Run。
    if (row.phase === null) return
    if (options.approver !== undefined) {
      // M-5：重启后首次 decide-approve 尚无等待块：暂存本次请求的真实审批身份，恢复建块时只合并这一份内存身份。
      let pending = this.#pendingApprovers.get(runId)
      if (pending === undefined) {
        pending = new Map()
        this.#pendingApprovers.set(runId, pending)
      }
      pending.set(options.approver.id, options.approver)
    }
    if (this.#findJob(runId) !== undefined || this.#hasQueuedJob(runId)) return
    if (this.#terminals.has(runId)) {
      const current = store.getRun(row.actorId, runId)
      if (isRunTerminal(current.status)) return
      this.#terminals.delete(runId)
    }
    const key = row.effectiveConversationId ?? `__single__:${runId}`
    const job = this.#createAdoptedJob(row)
    const queue = this.#queues.get(key) ?? []
    queue.push(job)
    this.#queues.set(key, queue)
    this.#pump(key)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  #takePendingApprovers(runId: string): Map<string, Actor> {
    const pending = this.#pendingApprovers.get(runId)
    if (pending === undefined) return new Map()
    this.#pendingApprovers.delete(runId)
    return pending
  }

  async #wakeWaitingBlock(block: WaitingBlock, options: ResumeRunOptions = {}): Promise<void> {
    if (this.#closing) return
    if (this.#waitingBlocks.get(block.job.runId) !== block) return
    if (options.approver !== undefined) block.approvers.set(options.approver.id, options.approver)
    block.wakeRequested = true
    if (block.resuming !== undefined) {
      await block.resuming
      return
    }
    const task = this.#resumeWaiting(block).finally(() => {
      if (block.resuming === task) block.resuming = undefined
    })
    block.resuming = task
    await task
  }

  /** A04-2：遗漏唤醒复查——等待块持有会话槽期间，若持久状态已可推进/取消/终态则合并唤醒原块。 */
  #maybeWakeWaitingBlock(block: WaitingBlock): void {
    if (this.#closing) return
    if (this.#waitingBlocks.get(block.job.runId) !== block) return
    try {
      const { store } = this.#options
      const actorId = block.job.identity.actor.id
      const run = store.getRun(actorId, block.job.runId)
      if (isRunTerminal(run.status)) {
        this.#finishWaiting(block, run)
        return
      }
      const cp = store.getCheckpoint(actorId, block.job.runId)
      this.#setOwnerRevision(block.job.runId, cp.revision)
      if (run.cancelRequestedAt !== undefined || cp.phase !== 'wait') void this.#wakeWaitingBlock(block)
    } catch {
      // 读取失败保持等待，下次扫描/唤醒重试。
    }
  }

  #finishWaiting(block: WaitingBlock, run: RunView): void {
    if (this.#waitingBlocks.get(block.job.runId) === block) this.#waitingBlocks.delete(block.job.runId)
    this.#releaseOwner(block.job.runId, block.job)
    this.#options.deltaBus?.closeRun(block.job.identity.actor.id, block.job.runId)
    block.resolve(run)
  }

  #awaitWaitingBlock(waitingBlock: WaitingBlock): Promise<RunView> {
    return new Promise<RunView>((resolve) => {
      if (this.#closing) {
        resolve(this.#closingView(waitingBlock.job.identity.actor.id, waitingBlock.job.runId))
        return
      }
      const block: WaitingBlock = { ...waitingBlock, resolve, wakeRequested: false }
      this.#waitingBlocks.set(waitingBlock.job.runId, block)
      try {
        const { store } = this.#options
        const actorId = waitingBlock.job.identity.actor.id
        const cp = store.getCheckpoint(actorId, waitingBlock.job.runId)
        this.#markOwner(waitingBlock.job, waitingBlock.conversationId, 'waiting', cp.revision)
      } catch {
        // 保持 job 所有者登记，等待仍成立
      }
      this.#maybeWakeWaitingBlock(block)
    })
  }

  async #resumeWaiting(block: WaitingBlock): Promise<void> {
    const { job } = block
    const actorId = job.identity.actor.id
    const { store } = this.#options
    for (let pass = 0; pass < 32; pass += 1) {
      block.wakeRequested = false
      try {
        const outcome = await this.#resumeBatch(block)
        if (this.#closing) return
        if (!('kind' in outcome)) {
          this.#finishWaiting(block, outcome)
          return
        }
        const cp = store.getCheckpoint(actorId, job.runId)
        this.#setOwnerRevision(job.runId, cp.revision)
        if (block.wakeRequested) continue
        const run = store.getRun(actorId, job.runId)
        if (isRunTerminal(run.status)) {
          this.#finishWaiting(block, run)
          return
        }
        if (run.cancelRequestedAt !== undefined || cp.phase !== 'wait') continue
        return
      } catch (error) {
        if (this.#closing) return
        let finalRun: RunView | undefined
        try {
          const current = store.getRun(actorId, job.runId)
          finalRun = isRunTerminal(current.status) ? current : this.#failRun(actorId, job.runId, 'INTERNAL', messageOf(error))
        } catch {
          finalRun = undefined
        }
        if (finalRun !== undefined) this.#finishWaiting(block, finalRun)
        return
      }
    }
  }

  async #handleWaitBatch(
    job: InternalJob,
    conversationId: string,
    boundary: CoordinatorToolBoundary,
    state: DriverRunState,
    _trace: CoordinatorRunTrace,
    beforeTerminal?: () => void
  ): Promise<RunView | WaitingOutcome> {
    if (this.#closing) return this.#closingView(job.identity.actor.id, job.runId)
    const { store } = this.#options
    const actorId = job.identity.actor.id
    const assistant = state.hostAssistant
    const plan = boundary.hostPlan
    if (assistant === undefined || assistant.toolCalls.length === 0 || plan === undefined) {
      beforeTerminal?.()
      return this.#failRun(actorId, job.runId, 'INTERNAL', 'host tool batch is missing its plan or assistant message')
    }
    if (plan.kind === 'unresolvable') {
      beforeTerminal?.()
      return this.#failRun(actorId, job.runId, 'INTERNAL', `tool batch cannot be routed: ${plan.reason}`)
    }
    if (plan.kind !== 'wait') {
      beforeTerminal?.()
      return this.#failRun(actorId, job.runId, 'INTERNAL', 'invalid tool batch was routed to wait handling')
    }
    // 未配置确认密钥时无法签发审批 proof：保持 W2b 的保守行为（整批不落库、明确失败）。
    if (this.#options.confirmationSecret === undefined && plan.calls.some((item) => item.requiresApproval)) {
      beforeTerminal?.()
      return this.#failRun(
        actorId,
        job.runId,
        'CONFIRMATION_REQUIRED',
        'tool batch requires host dispatch (approval or unbound tool); confirmation secret is not configured'
      )
    }
    const plannedByCall = new Map(plan.calls.map((item) => [item.call.toolCallId, item]))
    const createdAt = this.#now()
    const operationInputs: CreateOperationInput[] = []
    const waitInputs: OpenWaitInput[] = []
    const toolCalls = []
    for (const call of assistant.toolCalls) {
      const planned = plannedByCall.get(call.toolCallId)
      if (planned === undefined) {
        beforeTerminal?.()
        return this.#failRun(actorId, job.runId, 'INTERNAL', 'host tool batch plan does not match assistant tool calls')
      }
      const manifest = planned.manifest
      const secretPaths = deriveSecretFieldPaths(manifest.inputSchema)
      const status: 'ready' | 'awaiting_input' | 'awaiting_approval' =
        planned.missing.length > 0 ? 'awaiting_input' : planned.requiresApproval ? 'awaiting_approval' : 'ready'
      const operationId = this.#newId('op')
      operationInputs.push({
        id: operationId,
        runId: job.runId,
        toolCallId: call.toolCallId,
        toolName: manifest.name,
        toolKind: manifest.kind,
        ...(manifest.riskLevel === undefined ? {} : { riskLevel: manifest.riskLevel }),
        status,
        argsRaw: { ...call.arguments },
        ...(status === 'awaiting_approval' ? { argsDigest: confirmationArgsDigest(call.arguments) } : {}),
        ...(secretPaths.length === 0 ? {} : { secretFieldPaths: secretPaths }),
        createdAt,
      })
      toolCalls.push({
        operationId,
        toolCallId: call.toolCallId,
        toolName: manifest.name,
        toolKind: manifest.kind,
        arguments: call.arguments,
      })
      if (status === 'awaiting_input') {
        const ttlMs = this.#options.inputWaitTtlMs ?? 300_000
        waitInputs.push({
          id: this.#newId('wait'),
          runId: job.runId,
          operationId,
          kind: 'input',
          createdAt,
          expiresAt: new Date(Date.parse(createdAt) + ttlMs).toISOString(),
          form: buildInputWaitForm(manifest, planned.missing),
        })
      } else if (status === 'awaiting_approval') {
        const ttlMs = manifest.confirmation?.ttlSeconds !== undefined ? manifest.confirmation.ttlSeconds * 1000 : (this.#options.approvalTtlMs ?? 300_000)
        waitInputs.push({
          id: this.#newId('wait'),
          runId: job.runId,
          operationId,
          kind: 'approval',
          createdAt,
          expiresAt: new Date(Date.parse(createdAt) + ttlMs).toISOString(),
          summary: `确认执行工具 ${manifest.title ?? manifest.name}`,
          ...(manifest.confirmation?.card === undefined ? {} : { card: manifest.confirmation.card }),
        })
      }
    }
    // M5 + B-03：Operation、含全部 toolCalls 的助手条目与全部等待记录在同一事务内落地，任一步失败整批回滚。
    store.applyToolBatch(actorId, job.runId, {
      operations: operationInputs,
      entries: [
        {
          draft: {
            id: state.assistantEntryId,
            conversationId,
            createdAt,
            runId: job.runId,
            kind: 'assistant_message',
            text: assistant.text,
            toolCalls,
            ...(assistant.privateState === undefined ? {} : { privateState: assistant.privateState }),
          },
          options: { redaction: this.#readRunRedaction(actorId, job.runId) },
        },
      ],
      waits: waitInputs,
    })
    state.assistantSeen = true
    state.lastAssistantText = assistant.text
    state.assistantEntryCommitted = true
    store.updateRunStatus(actorId, job.runId, { status: 'waiting', at: this.#now() })
    return { kind: 'waiting' }
  }

  /** 模型入参 schema 非法：整批不建 Operation/wait，只写助手原样调用与固定脱敏的合成失败 tool_result，进入下一轮自纠。 */
  async #handleInvalidBatch(
    job: InternalJob,
    conversationId: string,
    boundary: CoordinatorToolBoundary,
    state: DriverRunState,
    _trace: CoordinatorRunTrace,
    beforeTerminal?: () => void
  ): Promise<RunView | undefined> {
    if (this.#closing) return this.#closingView(job.identity.actor.id, job.runId)
    const { store } = this.#options
    const actorId = job.identity.actor.id
    const assistant = state.hostAssistant
    const plan = boundary.hostPlan
    if (assistant === undefined || assistant.toolCalls.length === 0 || plan === undefined || plan.kind !== 'invalid') {
      beforeTerminal?.()
      return this.#failRun(actorId, job.runId, 'INTERNAL', 'invalid tool batch is missing its plan or assistant message')
    }
    const plannedByCall = new Map(plan.calls.map((item) => [item.call.toolCallId, item]))
    if (plan.calls.length !== assistant.toolCalls.length) {
      beforeTerminal?.()
      return this.#failRun(actorId, job.runId, 'INTERNAL', 'invalid tool batch plan does not match assistant tool calls')
    }
    const createdAt = this.#now()
    const toolCalls: Array<{
      operationId: string
      toolCallId: string
      toolName: string
      toolKind: PlannedInvalidCall['manifest']['kind']
      arguments: Readonly<Record<string, unknown>>
    }> = []
    const results: SessionEntryDraft[] = []
    for (const call of assistant.toolCalls) {
      const planned = plannedByCall.get(call.toolCallId)
      if (planned === undefined) {
        beforeTerminal?.()
        return this.#failRun(actorId, job.runId, 'INTERNAL', 'invalid tool batch plan does not match assistant tool calls')
      }
      const syntheticOperationId = this.#newId('invalid')
      toolCalls.push({
        operationId: syntheticOperationId,
        toolCallId: call.toolCallId,
        toolName: planned.manifest.name,
        toolKind: planned.manifest.kind,
        arguments: call.arguments,
      })
      results.push({
        id: this.#newId('entry'),
        conversationId,
        createdAt,
        runId: job.runId,
        kind: 'tool_result',
        operationId: syntheticOperationId,
        status: 'failed',
        text: planned.message,
        truncated: false,
        isError: true,
        code: planned.code,
        syntheticFailure: true,
      })
    }
    // H-06：非法整批没有 Operation 可登记 secretFieldPaths，必须从各 planned manifest 派生路径，
    // 并以整批合法/非法 sibling 调用的原始参数作为字面值来源，避免助手调用参数泄漏 secret。
    const secretPaths = new Set<string>()
    const redactionSources: unknown[] = []
    for (const planned of plan.calls) {
      for (const path of deriveSecretFieldPaths(planned.manifest.inputSchema)) secretPaths.add(path)
      redactionSources.push(planned.call.arguments)
    }
    for (const call of assistant.toolCalls) redactionSources.push(call.arguments)
    const redaction = composeRedaction(this.#readRunRedaction(actorId, job.runId), [...secretPaths], redactionSources)
    store.applyToolBatch(actorId, job.runId, {
      entries: [
        {
          draft: {
            id: state.assistantEntryId,
            conversationId,
            createdAt,
            runId: job.runId,
            kind: 'assistant_message',
            text: assistant.text,
            toolCalls,
            ...(assistant.privateState === undefined ? {} : { privateState: assistant.privateState }),
          },
          options: { redaction },
        },
        ...results.map((draft) => ({ draft, options: { redaction } })),
      ],
    })
    state.assistantSeen = true
    state.lastAssistantText = assistant.text
    state.assistantEntryCommitted = true
    state.toolBatchSeen = true
    state.toolBatchCommitted = true
    return undefined
  }

  #rebuildWaitForAwaiting(job: InternalJob, operation: OperationView): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const { store, registry } = this.#options
    const actorId = job.identity.actor.id
    const tool = registry.get(operation.toolName)
    if (tool === undefined) return { ok: false, reason: 'tool_unavailable' }
    const manifest = tool.manifest
    const createdAt = this.#now()
    try {
      if (operation.status === 'awaiting_input') {
        if (typeof tool.validateInput !== 'function') return { ok: false, reason: 'validator_unavailable' }
        const args = store.readOperationExecutionArgs(actorId, job.runId, operation.id)
        const check = tool.validateInput(args)
        if (typeof check !== 'object' || check === null || typeof check.ok !== 'boolean') return { ok: false, reason: 'validator_contract' }
        if (check.ok) return { ok: false, reason: 'missing_validation_evidence' }
        const ttlMs = this.#options.inputWaitTtlMs ?? 300_000
        store.openWait(actorId, {
          id: this.#newId('wait'),
          runId: job.runId,
          operationId: operation.id,
          kind: 'input',
          createdAt,
          expiresAt: new Date(Date.parse(createdAt) + ttlMs).toISOString(),
          form: buildInputWaitForm(manifest, check.missing ?? []),
        })
        return { ok: true }
      }
      if (manifest.confirmation?.required !== true) return { ok: false, reason: 'approval_no_longer_required' }
      const ttlMs = manifest.confirmation.ttlSeconds !== undefined ? manifest.confirmation.ttlSeconds * 1000 : (this.#options.approvalTtlMs ?? 300_000)
      store.openWait(actorId, {
        id: this.#newId('wait'),
        runId: job.runId,
        operationId: operation.id,
        kind: 'approval',
        createdAt,
        expiresAt: new Date(Date.parse(createdAt) + ttlMs).toISOString(),
        summary: `确认执行工具 ${manifest.title ?? manifest.name}`,
        argsRedacted: operation.argsSummary ?? {},
        ...(manifest.confirmation.card === undefined ? {} : { card: manifest.confirmation.card }),
      })
      return { ok: true }
    } catch (error) {
      if (error instanceof RuntimeStoreError && error.code === 'conflict') {
        const openExists = store.listWaits(actorId, job.runId).some((wait) => wait.status === 'open' && wait.operationId === operation.id)
        if (openExists) return { ok: true }
      }
      return { ok: false, reason: messageOf(error) }
    }
  }

  async #resumeBatch(block: WaitingBlock): Promise<RunView | WaitingOutcome> {
    const { store } = this.#options
    const { job, conversationId, trace, approvers } = block
    const actorId = job.identity.actor.id
    if (this.#closing) return this.#closingView(actorId, job.runId)
    const current = store.getRun(actorId, job.runId)
    if (isRunTerminal(current.status)) return current
    if (signalAborted(job.signal)) return this.#cancelRun(actorId, job.runId)
    if (current.cancelRequestedAt !== undefined) return this.#cancelRun(actorId, job.runId)
    const operations = store.listOperations(actorId, job.runId)
    let entries = this.#loadAllEntries(actorId, conversationId)
    const resulted = new Set(
      entries.filter((entry): entry is Extract<SessionEntry, { kind: 'tool_result' }> => entry.kind === 'tool_result').map((entry) => entry.operationId)
    )
    const pending = operations.filter((operation) => !resulted.has(operation.id))
    if (pending.length === 0) {
      if (current.status === 'waiting') store.updateRunStatus(actorId, job.runId, { status: 'running', at: this.#now() })
      return this.#executeLoop(job, conversationId, trace)
    }
    if (this.#closing) return this.#closingView(actorId, job.runId)
    const awaiting = pending.filter((operation) => operation.status === 'awaiting_input' || operation.status === 'awaiting_approval')
    if (awaiting.length > 0) {
      const openWaits = store.listWaits(actorId, job.runId).filter((wait) => wait.status === 'open')
      for (const operation of awaiting) {
        if (openWaits.some((wait) => wait.operationId === operation.id)) continue
        // B-03 恢复兜底：持久状态里是 awaiting_* 却没有 open wait 时，只能按持久数据安全重建，或显式 fail-closed。
        const rebuilt = this.#rebuildWaitForAwaiting(job, operation)
        if (!rebuilt.ok) {
          return this.#failRun(actorId, job.runId, 'PRECONDITION_FAILED', `wait state is unrecoverable for operation ${operation.id}: ${rebuilt.reason}`)
        }
      }
      if (current.status !== 'waiting') store.updateRunStatus(actorId, job.runId, { status: 'waiting', at: this.#now() })
      return { kind: 'waiting' }
    }
    // 理论上的脏状态：open wait 已不对应任何 awaiting 操作。取消它以解除永久挂起，再继续正常恢复。
    for (const wait of store.listWaits(actorId, job.runId)) {
      if (wait.status !== 'open') continue
      try {
        store.closeWait(actorId, job.runId, wait.id, { status: 'cancelled', at: this.#now() })
      } catch (error) {
        if (!(error instanceof RuntimeStoreError && (error.code === 'wait_not_open' || error.code === 'wait_expired'))) throw error
      }
    }
    const pendingIds = new Set(pending.map((operation) => operation.id))
    const referenced = new Set<string>()
    for (const entry of entries) {
      if (entry.kind !== 'assistant_message') continue
      for (const call of entry.toolCalls) referenced.add(call.operationId)
    }
    const missingAssistant = pending.filter((operation) => !referenced.has(operation.id))
    if (missingAssistant.length > 0) {
      // W4：结果已持久化但 assistant_message 尚未落账时，只从持久 Operation 重建工具调用事实；
      // 不改变任何 Operation 状态，也不重新调用业务。
      const toolCalls = missingAssistant.map((operation) => {
        let args: Record<string, unknown>
        try {
          args = store.readOperationExecutionArgs(actorId, job.runId, operation.id)
        } catch {
          args = {}
        }
        return {
          operationId: operation.id,
          ...(operation.toolCallId === undefined ? {} : { toolCallId: operation.toolCallId }),
          toolName: operation.toolName,
          toolKind: operation.toolKind,
          arguments: args,
        }
      })
      store.appendSessionEntry(
        actorId,
        {
          id: this.#newId('entry'),
          conversationId,
          createdAt: this.#now(),
          runId: job.runId,
          kind: 'assistant_message',
          text: '',
          toolCalls,
        },
        { redaction: this.#readRunRedaction(actorId, job.runId) }
      )
      entries = this.#loadAllEntries(actorId, conversationId)
    }
    const assistantEntry = [...entries]
      .reverse()
      .find(
        (entry): entry is Extract<SessionEntry, { kind: 'assistant_message' }> =>
          entry.kind === 'assistant_message' && entry.toolCalls.some((call) => pendingIds.has(call.operationId))
      )
    if (assistantEntry === undefined) {
      return { kind: 'waiting' }
    }
    const orderedIds = assistantEntry.toolCalls.filter((call) => pendingIds.has(call.operationId)).map((call) => call.operationId)
    if (orderedIds.length !== pending.length) {
      throw new Error('pending operations do not match the committed assistant tool calls')
    }
    // 等待结束：run 回到 running 才能领取操作；后续若仍缺参/需确认会再次转 waiting。
    if (this.#closing) return this.#closingView(actorId, job.runId)
    store.updateRunStatus(actorId, job.runId, { status: 'running', at: this.#now() })
    const steps = createStepBudget()
    const transport = this.#options.createTransport(job.identity)
    const dispatcher = new RuntimeOperationDispatcher({
      store: this.#storeForBackgroundJob(),
      actorId,
      identity: job.identity,
      runId: job.runId,
      registry: this.#options.registry,
      transport,
      steps,
      newId: this.#newId,
      clock: this.#now,
      ...(this.#options.maxToolCalls === undefined ? {} : { maxToolCalls: this.#options.maxToolCalls }),
      ...(this.#options.confirmationSecret === undefined ? {} : { confirmationSecret: this.#options.confirmationSecret }),
      resolveApprover: (approverId) => approvers.get(approverId),
      ...(this.#options.faultHooks === undefined ? {} : { faultHooks: this.#options.faultHooks }),
      ...(this.#options.deltaBus === undefined ? {} : { deltaBus: this.#options.deltaBus }),
      ...(job.routes === undefined ? {} : { routes: job.routes.map((route) => route.path) }),
    })
    const modelTexts = new Map<string, string>()
    let unknown = false
    for (const operationId of orderedIds) {
      const operation = store.getOperation(actorId, job.runId, operationId)
      if (operation.status === 'ready') {
        const result = await dispatcher.dispatch({ operationId, inputVersion: operation.inputVersion, caller: 'host_dispatch' }, job.signal)
        if (this.#closing) return this.#closingView(actorId, job.runId)
        if (result.outcome === 'unknown') {
          unknown = true
          break
        }
        modelTexts.set(operationId, modelTextForDispatchResult(result))
      } else {
        if (operation.outcome?.kind === 'unknown' || operation.status === 'unknown') {
          unknown = true
          break
        }
        modelTexts.set(operationId, modelTextForOperation(operation))
      }
    }
    if (this.#closing) return this.#closingView(actorId, job.runId)
    if (unknown) {
      return this.#failRun(actorId, job.runId, 'OPERATION_OUTCOME_UNKNOWN', 'unresolved unknown operation outcome blocks completion')
    }
    const drafts: SessionEntryDraft[] = []
    for (const operationId of orderedIds) {
      const latest = store.getOperation(actorId, job.runId, operationId)
      if (latest.outcome === undefined || latest.status === 'unknown') {
        return this.#failRun(actorId, job.runId, 'OPERATION_OUTCOME_UNKNOWN', 'unresolved unknown operation outcome blocks completion')
      }
      const status = latest.status as ToolResultOutcome
      const code = latest.outcome.kind === 'failed' ? latest.outcome.code : undefined
      const chart = latest.outcome.kind === 'succeeded' ? latest.outcome.result?.chart : undefined
      drafts.push({
        id: this.#newId('entry'),
        conversationId,
        createdAt: this.#now(),
        runId: job.runId,
        kind: 'tool_result',
        operationId,
        status,
        text: modelTexts.get(operationId) ?? modelTextForOperation(latest),
        truncated: false,
        isError: status !== 'succeeded',
        ...(code === undefined ? {} : { code }),
        ...(chart === undefined ? {} : { chart }),
      })
    }
    if (this.#closing) return this.#closingView(actorId, job.runId)
    store.applyToolBatch(actorId, job.runId, { entries: drafts.map((draft) => ({ draft })) })
    return this.#executeLoop(job, conversationId, trace)
  }

  #pump(key: string): void {
    if (this.#closing) return
    if (this.#active.has(key)) return
    const queue = this.#queues.get(key)
    if (queue === undefined || queue.length === 0) {
      this.#queues.delete(key)
      return
    }
    const job = queue.shift()!
    this.#active.set(key, job)
    const task = this.#runJob(job).finally(() => {
      this.#releaseOwner(job.runId, job)
      this.#active.delete(key)
      this.#allJobs.delete(task)
      if (!this.#closing) this.#pump(key)
    })
    this.#allJobs.add(task)
  }

  /**
   * M-01：排队中的 keyed run 在验收 202 时不抢写会话条目（保持对话轮次顺序）；
   * 轮到执行时再从内部 submission 行取回原始输入与预定 entryId，补写 user_input。
   */
  #ensureUserEntry(job: InternalJob, conversationId: string): void {
    if (this.#closing) return
    const { store } = this.#options
    const actorId = job.identity.actor.id
    const entries = this.#loadAllEntries(actorId, conversationId)
    if (entries.some((entry) => entry.kind === 'user_input' && entry.runId === job.runId)) return
    let entryId = this.#newId('entry')
    let text = job.text
    let createdAt = job.createdAt ?? this.#now()
    if (job.adopted === true || job.precreated === true) {
      const submission = store.findRunSubmissionByRunId(job.runId)
      if (submission?.inputText !== undefined && submission.entryId !== undefined) {
        entryId = submission.entryId
        text = submission.inputText
        createdAt = submission.createdAt
      }
    }
    if (text.length === 0) return
    store.appendSessionEntry(actorId, {
      id: entryId,
      conversationId,
      createdAt,
      runId: job.runId,
      kind: 'user_input',
      text,
    })
  }

  async #runJob(job: InternalJob): Promise<void> {
    const { store } = this.#options
    const actorId = job.identity.actor.id
    const createdAt = job.createdAt ?? this.#now()
    const projectionConversationId = job.conversationId ?? `conv_local_${job.runId}`
    const trace = this.#traces.get(job.runId)!
    try {
      if (this.#closing) {
        const error = new Error('coordinator is closed')
        if (!job.createdSettled) job.rejectCreated(error)
        job.rejectCompleted(error)
        return
      }
      if (job.adopted !== true && job.precreated !== true && job.conversationId !== undefined) {
        const dropError = this.#conversationDropError(actorId, job.conversationId)
        if (dropError !== undefined) {
          if (!job.createdSettled) job.rejectCreated(dropError)
          job.rejectCompleted(dropError)
          return
        }
      }
      if (job.adopted === true || job.precreated === true) {
        let current = store.getRun(actorId, job.runId)
        if (job.precreated !== true) job.resolveCreated(current)
        if (isRunTerminal(current.status)) {
          this.#options.deltaBus?.closeRun(actorId, job.runId)
          job.resolveCompleted(current)
          return
        }
        // B-9：排队/恢复 run 的归属来自有效会话单源（RunView 已合并 submission 映射，submission 再兜底）。
        const submission = store.findRunSubmissionByRunId(job.runId)
        const effectiveConversationId = job.conversationId ?? current.conversationId ?? submission?.conversationId
        const claimKey = effectiveConversationId ?? `__single__:${job.runId}`
        if (!this.#claimRunOwnership(job, claimKey, job.expectedRevision)) {
          job.resolveCompleted(store.getRun(actorId, job.runId))
          return
        }
        // A04-2：本地对账先于后续驱动（dispatching 证据/unknown、取消、到期等待）。
        if (!this.#reconcileActiveRun(current)) {
          job.resolveCompleted(store.getRun(actorId, job.runId))
          return
        }
        current = store.getRun(actorId, job.runId)
        if (current.cancelRequestedAt !== undefined) {
          job.resolveCompleted(this.#cancelRun(actorId, job.runId))
          return
        }
        if (effectiveConversationId !== undefined) {
          current = store.bindRunConversation(actorId, job.runId, effectiveConversationId, this.#now())
        }
        const effectiveProjectionConversationId = effectiveConversationId ?? `conv_local_${job.runId}`
        this.#ensureUserEntry(job, effectiveProjectionConversationId)
        if (this.#closing) {
          job.resolveCompleted(store.getRun(actorId, job.runId))
          return
        }
        if (current.status === 'queued') {
          current = store.updateRunStatus(actorId, job.runId, { status: 'running', at: this.#now() }).run
        }
        const waitingBlock: WaitingBlock = {
          job,
          conversationId: effectiveProjectionConversationId,
          trace,
          approvers: this.#takePendingApprovers(job.runId),
          resolve: () => undefined,
        }
        const outcome = await this.#resumeBatch(waitingBlock)
        if ('kind' in outcome) {
          if (this.#closing) {
            job.rejectCompleted(new Error('coordinator is closed'))
            return
          }
          const terminal = await this.#awaitWaitingBlock(waitingBlock)
          job.resolveCompleted(terminal)
        } else {
          job.resolveCompleted(outcome)
        }
        return
      }
      let created
      try {
        created = store.createRun(actorId, {
          id: job.runId,
          ...(job.conversationId === undefined ? {} : { conversationId: job.conversationId }),
          createdAt,
        })
      } catch (error) {
        if (error instanceof RuntimeStoreError && (error.code === 'conversation_archived' || error.code === 'not_found' || error.code === 'not_owned')) {
          if (!job.createdSettled) job.rejectCreated(error)
          job.rejectCompleted(error)
          return
        }
        throw error
      }
      job.resolveCreated(created.run)
      const claimKey = job.conversationId ?? `__single__:${job.runId}`
      if (!this.#claimRunOwnership(job, claimKey, undefined)) {
        job.resolveCompleted(store.getRun(actorId, job.runId))
        return
      }
      store.appendSessionEntry(actorId, {
        id: this.#newId('entry'),
        conversationId: projectionConversationId,
        createdAt,
        runId: job.runId,
        kind: 'user_input',
        text: job.text,
      })
      store.updateRunStatus(actorId, job.runId, { status: 'running', at: this.#now() })
      const outcome = await this.#executeLoop(job, projectionConversationId, trace)
      if ('kind' in outcome) {
        if (this.#closing) {
          job.rejectCompleted(new Error('coordinator is closed'))
          return
        }
        const terminal = await this.#awaitWaitingBlock({
          job,
          conversationId: projectionConversationId,
          trace,
          approvers: this.#takePendingApprovers(job.runId),
          resolve: () => undefined,
        })
        job.resolveCompleted(terminal)
      } else {
        job.resolveCompleted(outcome)
      }
    } catch (error) {
      if (this.#closing) {
        if (!job.createdSettled) job.rejectCreated(error)
        job.rejectCompleted(error)
        return
      }
      let finalRun: RunView | undefined
      try {
        const current = store.getRun(actorId, job.runId)
        if (isRunTerminal(current.status)) finalRun = current
        else finalRun = this.#failRun(actorId, job.runId, 'INTERNAL', messageOf(error))
      } catch {
        finalRun = undefined
      }
      if (!job.createdSettled) job.rejectCreated(error)
      if (finalRun !== undefined) job.resolveCompleted(finalRun)
      else job.rejectCompleted(error)
    }
  }

  async #executeLoop(job: InternalJob, projectionConversationId: string, trace: CoordinatorRunTrace): Promise<RunView | WaitingOutcome> {
    const { store, registry, model } = this.#options
    const actorId = job.identity.actor.id
    const steps = createStepBudget()
    let modelStepRetries = 0
    let compressionAttempts = 0
    // B-01-r1：每个逻辑模型步骤只生成一次 assistantEntryId；同一步骤内的可重试模型错误复用，
    // 进入下一工具步骤后才生成新的 assistant 条目身份。
    let assistantEntryId = this.#newId('entry')

    for (;;) {
      if (this.#closing) return this.#closingView(actorId, job.runId)
      if (signalAborted(job.signal)) return this.#cancelRun(actorId, job.runId)
      const currentRun = store.getRun(actorId, job.runId)
      if (isRunTerminal(currentRun.status)) return currentRun
      if (currentRun.cancelRequestedAt !== undefined) return this.#cancelRun(actorId, job.runId)
      const entries = this.#loadAllEntries(actorId, projectionConversationId)
      const projection = projectSessionEntries(entries, this.#projectionConfig(job))

      if (projection.kind === 'needs_summary') {
        compressionAttempts += 1
        trace.compressionAttempts = compressionAttempts
        // W2b 无摘要器：预算只用于记账与显式失败，不伪造摘要条目、不新增存储模型。
        return this.#failRun(
          actorId,
          job.runId,
          'CONTEXT_OVERFLOW',
          `context requires summary (seq ${projection.candidate.fromSeq}-${projection.candidate.toSeq}, attempts ${compressionAttempts}/${this.#budgets.maxCompressionAttempts})`
        )
      }
      if (projection.kind === 'failed') {
        return this.#failRun(actorId, job.runId, projectionFailureCode(projection.signal), `projection failed: ${projection.signal}: ${projection.detail}`)
      }
      const snapshot: ProjectionSnapshot = projection.snapshot
      const state: DriverRunState = {
        assistantEntryId,
        unknown: false,
        hostRequired: false,
        piRejected: false,
        unresolved: false,
        dispatchedCount: 0,
        assistantSeen: false,
        assistantEntryCommitted: false,
        toolBatchSeen: false,
        toolBatchCommitted: false,
      }
      const jobStore = this.#storeForBackgroundJob()
      const boundary = new CoordinatorToolBoundary({
        store: jobStore,
        actorId,
        runId: job.runId,
        registry,
        newId: this.#newId,
        clock: this.#now,
      })
      const transport = this.#options.createTransport(job.identity)
      const deltaBus = this.#options.deltaBus
      const knownTools = new Map(this.#options.registry.values().map((tool) => [tool.manifest.name, normalizedToolTitle(tool.manifest.title)] as const))
      const redactingDelta =
        deltaBus === undefined
          ? undefined
          : createRedactingDeltaObserver(deltaBus, actorId, job.runId, () => this.#readRunRedaction(actorId, job.runId), {
              knownTools,
            })
      let driverAttemptId: string | undefined
      const finishDriverDelta = (): void => {
        redactingDelta?.flush()
        const attemptIds = new Set<string>()
        const resolved = driverAttemptId ?? redactingDelta?.currentAttemptId()
        if (resolved !== undefined) attemptIds.add(resolved)
        const observed = redactingDelta?.currentAttemptId()
        if (observed !== undefined) attemptIds.add(observed)
        for (const attempt of attemptIds) deltaBus?.clearAttempt(actorId, job.runId, attempt)
      }
      const dispatcherOptions: RuntimeOperationDispatcherOptions = {
        store: jobStore,
        actorId,
        identity: job.identity,
        runId: job.runId,
        registry,
        transport,
        steps,
        newId: this.#newId,
        clock: this.#now,
        ...(this.#options.maxToolCalls === undefined ? {} : { maxToolCalls: this.#options.maxToolCalls }),
        ...(this.#options.confirmationSecret === undefined ? {} : { confirmationSecret: this.#options.confirmationSecret }),
        ...(this.#options.faultHooks === undefined ? {} : { faultHooks: this.#options.faultHooks }),
        ...(job.routes === undefined ? {} : { routes: job.routes.map((route) => route.path) }),
        ...(deltaBus === undefined ? {} : { deltaBus }),
        ...(redactingDelta === undefined ? {} : { resolveAttemptId: (toolCallId?: string) => redactingDelta.resolveAttemptId(toolCallId) }),
        onContext: () => {
          state.dispatchedCount += 1
        },
      }
      const dispatcher = new RuntimeOperationDispatcher(dispatcherOptions)
      const factPort = this.#createFactPort(job, projectionConversationId, boundary, state, trace)

      trace.driverRuns += 1
      let result: AgentSliceResult
      try {
        // attemptId 由 runtime driver 按每次调用内部生成并回传到瞬态帧；协调器只提供 assistantEntryId。
        const driverCommand: AgentSliceCommand & { readonly assistantEntryId: string } = {
          projection: snapshot,
          model,
          streamFn: this.#streamFn,
          dispatcher,
          toolBoundary: boundary,
          coordinator: factPort.port,
          runId: job.runId,
          assistantEntryId: state.assistantEntryId,
          ...(redactingDelta === undefined ? {} : { deltaObserver: redactingDelta.observer }),
          signal: job.signal,
          ...(this.#options.thinkingLevel === undefined ? {} : { thinkingLevel: this.#options.thinkingLevel }),
        }
        result = await this.#driver.run(driverCommand)
        driverAttemptId = result.attemptId ?? redactingDelta?.currentAttemptId()
        if (this.#closing) return this.#closingView(actorId, job.runId)
      } catch (error) {
        if (this.#closing) return this.#closingView(actorId, job.runId)
        finishDriverDelta()
        await factPort.settled().catch(() => undefined)
        if (this.#closing) return this.#closingView(actorId, job.runId)
        if (signalAborted(job.signal)) return this.#cancelRun(actorId, job.runId)
        return this.#failRun(actorId, job.runId, 'INTERNAL', `driver contract failure: ${messageOf(error)}`)
      }
      try {
        await factPort.settled()
      } catch (error) {
        if (this.#closing) return this.#closingView(actorId, job.runId)
        finishDriverDelta()
        const afterFactError = store.getRun(actorId, job.runId)
        if (afterFactError.cancelRequestedAt !== undefined) return this.#cancelRun(actorId, job.runId)
        return this.#failRun(actorId, job.runId, 'INTERNAL', `fact processing failed: ${messageOf(error)}`)
      }

      if (this.#closing) return this.#closingView(actorId, job.runId)
      // H-02-r2：无工具/错误/完成等路径此时 secret 登记已完成；host_required 要等 #handleWaitBatch
      // 在一个事务里创建 Operation/等待并补登记 secretFieldPaths 之后才能 flush。
      if (!state.hostRequired) finishDriverDelta()
      if (result.status === 'aborted' || signalAborted(job.signal)) return this.#cancelRun(actorId, job.runId)
      const afterDriverRun = store.getRun(actorId, job.runId)
      if (afterDriverRun.cancelRequestedAt !== undefined && !state.unknown) return this.#cancelRun(actorId, job.runId)
      if (result.status === 'model_length') {
        return this.#failRun(actorId, job.runId, 'CONTEXT_OVERFLOW', result.errorMessage ?? 'model stopped due to length')
      }
      if (result.status === 'model_error') {
        const message = result.errorMessage ?? result.modelError?.message ?? 'model error'
        const classified = classifyModelFailure(result.modelError, message)
        if (state.dispatchedCount === 0 && classified.retryable && modelStepRetries < this.#budgets.maxModelStepRetries) {
          modelStepRetries += 1
          trace.modelStepRetries = modelStepRetries
          continue
        }
        return this.#failRun(actorId, job.runId, classified.code, message)
      }

      // status === 'turn'：事实已按顺序提交，以下只做终态判定或进入下一模型步骤。
      if (state.unknown) {
        return this.#failRun(actorId, job.runId, 'OPERATION_OUTCOME_UNKNOWN', 'unresolved unknown operation outcome blocks completion')
      }
      if (state.hostRequired) {
        const flushDelta = (): void => {
          finishDriverDelta()
        }
        try {
          if (boundary.hostPlan?.kind === 'invalid') {
            const handled = await this.#handleInvalidBatch(job, projectionConversationId, boundary, state, trace, flushDelta)
            if (handled !== undefined) return handled
            assistantEntryId = this.#newId('entry')
            continue
          }
          return await this.#handleWaitBatch(job, projectionConversationId, boundary, state, trace, flushDelta)
        } finally {
          flushDelta()
        }
      }
      if (state.piRejected || state.unresolved) {
        return this.#failRun(actorId, job.runId, 'INTERNAL', 'tool batch was not fully resolved to executed operations')
      }
      const toolCallCount = result.assistant?.toolCalls.length ?? 0
      if (toolCallCount === 0) {
        const finalAssistant = state.finalAssistant
        const answer = finalAssistant?.text ?? result.assistant?.text ?? state.lastAssistantText ?? ''
        if (finalAssistant === undefined) return this.#completeRun(actorId, job.runId, answer)
        return this.#completeRun(actorId, job.runId, answer, {
          entryId: state.assistantEntryId,
          conversationId: projectionConversationId,
          createdAt: this.#now(),
          text: finalAssistant.text,
          ...(finalAssistant.privateState === undefined ? {} : { privateState: finalAssistant.privateState }),
        })
      }
      if (result.toolBatch === undefined || result.toolBatch.results.length === 0) {
        return this.#failRun(actorId, job.runId, 'INTERNAL', 'assistant requested tools but driver reported no executed results')
      }
      // 多轮普通工具：下一模型步骤从刚提交的 assistant/tool_result 条目重新投影。
      assistantEntryId = this.#newId('entry')
      continue
    }
  }

  #loadAllEntries(actorId: string, conversationId: string): SessionEntry[] {
    const { store } = this.#options
    const all: SessionEntry[] = []
    let afterSeq: number | undefined
    for (;;) {
      const page = store.listConversationEntriesInternalForActor(actorId, conversationId, afterSeq === undefined ? { limit: 100 } : { afterSeq, limit: 100 })
      all.push(...page.entries)
      if (page.nextAfterSeq === null) break
      afterSeq = page.nextAfterSeq
    }
    return all
  }

  /** M-01：运行期 run 级脱敏选项；读取失败时退回默认词表，绝不把原始异常或 secret 写入输出。 */
  #readRunRedaction(actorId: string, runId: string): RedactionMaskOptions {
    try {
      return this.#options.store.readRunRedaction(actorId, runId)
    } catch {
      return composeRedaction()
    }
  }

  #projectionConfig(job: InternalJob): ProjectionConfig {
    const toolLoadout = this.#options.registry.values().map((tool) => ({
      name: tool.manifest.name,
      ...(typeof tool.manifest.title === 'string' && tool.manifest.title.length > 0 ? { title: tool.manifest.title } : {}),
      kind: tool.manifest.kind,
      description: tool.manifest.description,
      parameters: tool.manifest.inputSchema,
    }))
    return {
      systemSections: [
        {
          id: 'base',
          order: 0,
          content: withRouteSection(withCurrentTimeSection(this.#options.systemPrompt, this.#now()), job.routes, this.#options.registry.has('ui.navigate')),
        },
      ],
      toolLoadout,
      budget: { maxContextBytes: this.#options.maxContextBytes },
      model: {
        model: this.#options.model.id,
        provider: String(this.#options.model.provider),
        api: String(this.#options.model.api),
      },
    }
  }

  #createFactPort(
    job: InternalJob,
    conversationId: string,
    boundary: CoordinatorToolBoundary,
    state: DriverRunState,
    trace: CoordinatorRunTrace
  ): { readonly port: AgentSliceCoordinatorPort; readonly settled: () => Promise<void> } {
    const { store } = this.#options
    const actorId = job.identity.actor.id
    const queue: Promise<void>[] = []
    let chain: Promise<void> = Promise.resolve()
    let pendingAssistant: AgentSliceAssistantFact | undefined

    const handle = async (fact: AgentSliceFact): Promise<void> => {
      if (this.#closing) return
      switch (fact.type) {
        case 'model_request': {
          trace.modelRequests.push(fact.capture)
          return
        }
        case 'model_stopped': {
          trace.lastModelStop = {
            stopReason: fact.stopReason,
            ...(fact.errorMessage === undefined ? {} : { errorMessage: fact.errorMessage }),
            ...(fact.modelError === undefined ? {} : { modelError: fact.modelError }),
          }
          return
        }
        case 'assistant_message': {
          state.assistantSeen = true
          state.lastAssistantText = fact.assistant.text
          if (fact.assistant.toolCalls.length === 0) {
            // 无工具调用：最终答复缓冲到收口阶段，与会话条目、Run 终态、持久事件同事务提交。
            state.finalAssistant = fact.assistant
            return
          }
          // 含工具调用的助手消息先缓冲到同批 tool_batch 事实再决定是否提交：
          // 只有整批全部自动路由且有真实确定结果时才写 assistant + 紧随的 tool_result。
          pendingAssistant = fact.assistant
          return
        }
        case 'tool_batch': {
          state.toolBatchSeen = true
          const pending = pendingAssistant
          pendingAssistant = undefined
          if (fact.batch.disposition === 'host_required') {
            state.hostRequired = true
            state.hostAssistant = pending
            return
          }
          if (fact.batch.disposition === 'pi_rejected') {
            state.piRejected = true
            return
          }
          if (fact.batch.unresolvedToolCallIds.length > 0) {
            state.unresolved = true
            return
          }
          if (fact.batch.disposition !== 'auto_executed') {
            state.piRejected = true
            return
          }
          // §5.5：任一批次含 unknown 结果时不写任何不完整 assistant/tool_result 条目。
          if (fact.batch.results.some((result) => result.result.outcome === 'unknown')) {
            state.unknown = true
            return
          }
          if (pending === undefined || pending.toolCalls.length === 0) {
            state.unresolved = true
            return
          }
          // 按完整模型调用集合与真实确定结果一一配对，任何缺口都不提交半批条目。
          const resultByOperationId = new Map<string, AgentSliceToolResultFact>(fact.batch.results.map((result) => [result.request.operationId, result]))
          const toolCalls: Array<{
            operationId: string
            toolCallId: string
            toolName: string
            toolKind: CreatedOperationRecord['toolKind']
            arguments: Readonly<Record<string, unknown>>
          }> = []
          const orderedResults: AgentSliceToolResultFact[] = []
          for (const call of pending.toolCalls) {
            const record = boundary.records.get(call.toolCallId)
            if (record === undefined) {
              state.unresolved = true
              return
            }
            const result = resultByOperationId.get(record.operationId)
            if (result === undefined) {
              state.unresolved = true
              return
            }
            if (record.toolCallId !== call.toolCallId) {
              state.unresolved = true
              return
            }
            toolCalls.push({
              operationId: record.operationId,
              toolCallId: record.toolCallId,
              toolName: record.toolName,
              toolKind: record.toolKind,
              arguments: call.arguments,
            })
            orderedResults.push(result)
          }
          if (orderedResults.length !== fact.batch.results.length) {
            state.unresolved = true
            return
          }
          const redaction = this.#readRunRedaction(actorId, job.runId)
          const drafts: SessionEntryDraft[] = [
            {
              id: state.assistantEntryId,
              conversationId,
              createdAt: this.#now(),
              runId: job.runId,
              kind: 'assistant_message',
              text: pending.text,
              toolCalls,
              ...(pending.privateState === undefined ? {} : { privateState: pending.privateState }),
            },
          ]
          for (const result of orderedResults) {
            const outcome = result.result.outcome
            let operationStatus: string | undefined
            try {
              operationStatus = store.getOperation(actorId, job.runId, result.request.operationId).status
            } catch {
              operationStatus = undefined
            }
            const cancelled = outcome === 'not_dispatched' && (result.result.reason === 'RUN_CANCELLED' || operationStatus === 'cancelled')
            const status: ToolResultOutcome = cancelled ? 'cancelled' : outcome === 'succeeded' ? 'succeeded' : 'failed'
            const code = cancelled ? 'RUN_CANCELLED' : outcome === 'failed' || outcome === 'not_dispatched' ? result.result.code : undefined
            const chart = outcome === 'succeeded' ? result.result.chart : undefined
            drafts.push({
              id: this.#newId('entry'),
              conversationId,
              createdAt: this.#now(),
              runId: job.runId,
              kind: 'tool_result',
              operationId: result.request.operationId,
              status,
              text: cancelled ? '已取消，未执行' : result.modelText,
              truncated: false,
              isError: cancelled ? true : result.isError,
              ...(code === undefined ? {} : { code }),
              ...(chart === undefined ? {} : { chart }),
            })
          }
          // H-03：助手消息与整批 tool_result 必须在同一事务提交，取消/崩溃不能留下半批孤立条目。
          store.applyToolBatch(actorId, job.runId, {
            entries: drafts.map((draft) => ({ draft, options: { redaction } })),
          })
          state.assistantEntryCommitted = true
          state.toolBatchCommitted = true
          return
        }
        default:
          return
      }
    }

    return {
      port: {
        reportFact: (fact) => {
          const task = chain.then(() => handle(fact))
          chain = task.then(
            () => undefined,
            () => undefined
          )
          queue.push(task)
          return task
        },
      },
      settled: async () => {
        await Promise.all(queue)
      },
    }
  }

  #completeRun(
    actorId: string,
    runId: string,
    answer: string,
    finalEntry?: {
      readonly entryId: string
      readonly conversationId: string
      readonly createdAt: string
      readonly text: string
      readonly privateState?: AssistantPrivateState
    }
  ): RunView {
    if (this.#closing) return this.#closingView(actorId, runId)
    const { store } = this.#options
    const unknown = store.listOperations(actorId, runId).filter((operation) => operation.status === 'unknown')
    if (unknown.length > 0) {
      return this.#failRun(actorId, runId, 'OPERATION_OUTCOME_UNKNOWN', 'unresolved unknown operation outcome blocks completion')
    }
    const at = this.#now()
    // 最终答复条目、Run 终态与持久事件一次事务提交（窗口 2 收口）；无最终答复条目时维持原单事务终态。
    const finished =
      finalEntry === undefined
        ? store.updateRunStatus(actorId, runId, { status: 'completed', at, ...(answer.length > 0 ? { answer } : {}) }).run
        : finalizeRunWithAnswer(store, {
            actorId,
            runId,
            at,
            answer,
            entry: finalEntry,
            redaction: this.#readRunRedaction(actorId, runId),
            ...(this.#options.faultHooks === undefined ? {} : { faultHooks: this.#options.faultHooks }),
          }).run
    this.#options.deltaBus?.closeRun(actorId, runId)
    return finished
  }

  #cancelRun(actorId: string, runId: string): RunView {
    if (this.#closing) return this.#closingView(actorId, runId)
    const { store } = this.#options
    let current = store.getRun(actorId, runId)
    if (isRunTerminal(current.status)) return current
    try {
      // M-06：取消接受必须走单事务取消闭环（闭合 open waits、级联 ready/awaiting 操作、保留 dispatching），
      // 清理完遗留状态后才允许把 run 置为 cancelled。
      store.requestCancel(actorId, runId, this.#now())
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'run_finished' || error.code === 'run_terminal')) {
        current = store.getRun(actorId, runId)
        if (isRunTerminal(current.status)) return current
        return current
      }
      throw error
    }
    current = store.getRun(actorId, runId)
    if (isRunTerminal(current.status)) {
      this.#options.deltaBus?.closeRun(actorId, runId)
      return current
    }
    const operations = store.listOperations(actorId, runId)
    if (operations.some((operation) => operation.status === 'unknown' || operation.outcome?.kind === 'unknown')) {
      return this.#failRun(actorId, runId, 'OPERATION_OUTCOME_UNKNOWN', 'unresolved unknown operation outcome blocks completion')
    }
    if (operations.some((operation) => operation.status === 'dispatching')) return current
    const finished = store.updateRunStatus(actorId, runId, { status: 'cancelled', at: this.#now() }).run
    this.#options.deltaBus?.closeRun(actorId, runId)
    return finished
  }

  #failRun(actorId: string, runId: string, code: ErrorCode, message: string): RunView {
    if (this.#closing) return this.#closingView(actorId, runId)
    const { store } = this.#options
    const current = store.getRun(actorId, runId)
    if (isRunTerminal(current.status)) return current
    let failureCode = code
    let failureMessage = message
    try {
      const unknown = store.listOperations(actorId, runId).some((operation) => operation.status === 'unknown')
      if (unknown) {
        failureCode = 'OPERATION_OUTCOME_UNKNOWN'
        failureMessage = 'unresolved unknown operation outcome blocks completion'
      }
    } catch {
      // 读取操作列表失败时仍尝试用原码收口；下面 update 若被拒绝会由调用方兜底。
    }
    const failure: RunFailure = { code: failureCode, message: failureMessage, retryable: false }
    const finished = store.updateRunStatus(actorId, runId, { status: 'failed', at: this.#now(), failure }).run
    this.#options.deltaBus?.closeRun(actorId, runId)
    return finished
  }
}

function nonNegativeInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`)
  return value
}

function validateInput(input: CoordinatorInput): void {
  if (typeof input !== 'object' || input === null) throw new Error('coordinator input must be an object')
  if (typeof input.text !== 'string' || input.text.trim().length === 0) throw new Error('coordinator input text must be a non-empty string')
  if (input.text.length > 2000) throw new Error('coordinator input text exceeds 2000 characters')
  if (input.conversationId !== undefined && (typeof input.conversationId !== 'string' || input.conversationId.trim().length === 0)) {
    throw new Error('coordinator input conversationId must be a non-empty string when present')
  }
  if (typeof input.identity !== 'object' || input.identity === null || typeof input.identity.actor?.id !== 'string' || input.identity.actor.id.length === 0) {
    throw new Error('coordinator input identity.actor.id must be a non-empty string')
  }
  if (input.runId !== undefined && (typeof input.runId !== 'string' || input.runId.trim().length === 0)) {
    throw new Error('coordinator input runId must be a non-empty string when present')
  }
}

function isUsableIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim().length > 0 && !hasAsciiControl(value)
}

function hasAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function invalidIdempotencyKeyError(): Error & { readonly code: 'invalid_idempotency_key' } {
  const error = new Error('invalid_idempotency_key: conversationId requires a non-empty idempotencyKey of at most 128 characters') as Error & {
    readonly code: 'invalid_idempotency_key'
  }
  Object.defineProperty(error, 'code', { value: 'invalid_idempotency_key', enumerable: true })
  return error
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function createJobAbort(external?: AbortSignal): { readonly abort: AbortController; readonly signal: AbortSignal } {
  const abort = new AbortController()
  if (external === undefined) return { abort, signal: abort.signal }
  const merged = new AbortController()
  const forward = (): void => merged.abort()
  if (external.aborted) merged.abort()
  else external.addEventListener('abort', forward, { once: true })
  abort.signal.addEventListener('abort', forward, { once: true })
  return { abort, signal: merged.signal }
}

function modelTextForDispatchResult(result: OperationDispatchResult): string {
  switch (result.outcome) {
    case 'succeeded':
      return typeof result.data === 'string' ? result.data : JSON.stringify(result.data ?? null)
    case 'failed':
      return JSON.stringify({ outcome: 'failed', outbound: true, reason: result.reason, code: result.code })
    case 'not_dispatched':
      return JSON.stringify({ outcome: 'not_dispatched', outbound: false, reason: result.reason, code: result.code })
    case 'unknown':
      return JSON.stringify({ outcome: 'unknown', outbound: true, reason: result.reason })
  }
}

function modelTextForOperation(operation: OperationView): string {
  const outcome = operation.outcome
  if (outcome === undefined) return JSON.stringify({ outcome: operation.status })
  switch (outcome.kind) {
    case 'succeeded':
      return outcome.result?.summary ?? JSON.stringify({ outcome: 'succeeded', outbound: true })
    case 'failed':
      return JSON.stringify({ outcome: 'failed', outbound: outcome.outbound, reason: outcome.reason, code: outcome.code })
    case 'rejected':
      return JSON.stringify({ outcome: 'rejected', outbound: false, reason: 'USER_REJECTED' })
    case 'expired':
      return JSON.stringify({ outcome: 'expired', outbound: false, reason: 'WAIT_EXPIRED' })
    case 'cancelled':
      return JSON.stringify({ outcome: 'cancelled', outbound: false, reason: 'RUN_CANCELLED' })
    case 'unknown':
      return JSON.stringify({ outcome: 'unknown', outbound: true, reason: outcome.reason })
  }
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

/** 与 runtime driver 对 tool.call.generated 权威标题的规范化保持一致（同源规则本地独立实现）。 */
function normalizedToolTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  let singleLine = ''
  for (const character of raw) {
    const codePoint = character.codePointAt(0) ?? 0
    singleLine += isTitleControlCodePoint(codePoint) ? ' ' : character
  }
  const normalized = singleLine.replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) return undefined
  const bounded = Array.from(normalized).slice(0, 40).join('').trimEnd()
  return bounded.length === 0 ? undefined : bounded
}
