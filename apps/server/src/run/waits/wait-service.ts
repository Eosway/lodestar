import { randomUUID } from 'node:crypto'

import type { Actor, ToolRegistry } from '@eosway/lodestar-runtime'
import type { DecisionView, InvalidWaitInputDetails, InputSubmissionView, RouteHint, RunSnapshot, RunView, WaitListResponse } from '@eosway/lodestar-spec'

import type { RequestIdentity } from '../../identity.js'
import {
  RuntimeStoreError,
  type OpenWaitInput,
  type RuntimeStore,
  requestBodyDigest,
  mergeOperationArgs,
  deriveSecretFieldPaths,
} from '../../store/runtime/index.js'
import { triggerFault, type RuntimeFaultHooks } from '../fault-hooks.js'
import { buildInputWaitForm } from './wait-form.js'
import { normalizeInputCheck } from './wait-input-errors.js'
import type { WaitInputReplayStore } from '../../store/runtime/store.js'

export type WaitWireErrorCode =
  | 'run_not_found'
  | 'wait_not_found'
  | 'wait_already_decided'
  | 'wait_already_submitted'
  | 'wait_expired'
  | 'wait_cancelled'
  | 'wait_kind_mismatch'
  | 'wait_input_version_conflict'
  | 'invalid_wait_input'
  | 'invalid_decision'
  | 'invalid_idempotency_key'
  | 'idempotency_key_conflict'
  | 'run_finished'
  | 'run_terminal'
  | 'conversation_not_found'
  | 'invalid_after_seq'
  | 'invalid_limit'
  | 'invalid_input'
  | 'invalid_routes'
  | 'routes_too_large'
  | 'invalid_title'
  | 'invalid_body'
  | 'invalid_archived'
  | 'invalid_include_archived'
  | 'conversation_busy'
  | 'conversation_archived'

export class WaitServiceError extends Error {
  readonly code: WaitWireErrorCode
  readonly status: number
  readonly details: Readonly<Record<string, string | number | boolean>> | InvalidWaitInputDetails | undefined

  constructor(code: WaitWireErrorCode, status: number, details?: Readonly<Record<string, string | number | boolean>> | InvalidWaitInputDetails) {
    super(code)
    this.name = 'WaitServiceError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export interface CoordinatorResumePort {
  resumeRun(runId: string, options?: { readonly approver?: Actor }): Promise<void>
  recover?(): Promise<void>
  submit(input: {
    readonly identity: RequestIdentity
    readonly conversationId?: string
    readonly text: string
    readonly runId?: string
    readonly routes?: readonly RouteHint[]
  }): {
    readonly runId: string
    readonly created: Promise<RunView>
    readonly completed: Promise<RunView>
  }
  submitIdempotent(input: {
    readonly identity: RequestIdentity
    readonly text: string
    readonly conversationId?: string
    readonly idempotencyKey: string
    readonly bodyDigest: string
    readonly routes?: readonly RouteHint[]
  }): { readonly status: 202; readonly body: { readonly runId: string; readonly conversationId?: string; readonly replayed?: true } }
}

export interface WaitServiceOptions {
  /** A-09：必须有 replay 辅助能力；构造期由此类型保证，运行期不再做不安全 cast。 */
  readonly store: RuntimeStore & WaitInputReplayStore
  readonly registry: ToolRegistry
  readonly coordinator: CoordinatorResumePort
  readonly now?: () => string
  readonly generateId?: (prefix: string) => string
  readonly inputWaitTtlMs?: number
  readonly approvalTtlMs?: number
  readonly defaultApprovalTtlMs?: number
  /** W4：仅测试注入的进程级故障点钩子。 */
  readonly faultHooks?: RuntimeFaultHooks
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const MAX_CONVERSATION_ID = 128
const MAX_ROUTES = 512
const MAX_ROUTES_BYTES = 65_536
const MAX_ROUTE_PATH = 120
const MAX_ROUTE_TITLE = 40
const MAX_ROUTE_QUERY_KEYS = 8
const MAX_ROUTE_QUERY_KEY = 40
// eslint-disable-next-line no-control-regex -- 控制字符正是这里要拒掉的东西
const ROUTE_PATH_PATTERN = /^\/[^\s\u0000-\u001F\u007F-\u009F\u2028\u2029（）()]*$/

/** 解析并规范化本轮运行期页面白名单；多余字段、错误类型/超限一律明确拒绝。 */
function parseRouteHints(value: unknown): readonly RouteHint[] | undefined {
  if (value === undefined) return undefined
  let items: readonly unknown[]
  if (Array.isArray(value)) items = value
  else if (isPlainObject(value) && Object.keys(value).length === 0) items = []
  else throw new WaitServiceError('invalid_routes', 400)
  if (items.length > MAX_ROUTES) throw new WaitServiceError('routes_too_large', 413)
  const routes: RouteHint[] = []
  for (const item of items) {
    if (!isPlainObject(item)) throw new WaitServiceError('invalid_routes', 400)
    for (const key of Object.keys(item)) {
      if (key !== 'path' && key !== 'title' && key !== 'query') throw new WaitServiceError('invalid_routes', 400)
    }
    const path = item.path
    if (typeof path !== 'string' || path.length > MAX_ROUTE_PATH || !ROUTE_PATH_PATTERN.test(path)) {
      throw new WaitServiceError('invalid_routes', 400)
    }
    const title = item.title
    if (title !== undefined && (typeof title !== 'string' || title.length > MAX_ROUTE_TITLE)) {
      throw new WaitServiceError('invalid_routes', 400)
    }
    let query: string[] | undefined
    if (item.query !== undefined) {
      if (!Array.isArray(item.query) || item.query.length > MAX_ROUTE_QUERY_KEYS) {
        throw new WaitServiceError('invalid_routes', 400)
      }
      query = []
      for (const key of item.query) {
        if (typeof key !== 'string' || key.length > MAX_ROUTE_QUERY_KEY) throw new WaitServiceError('invalid_routes', 400)
        query.push(key)
      }
    }
    routes.push({
      path,
      ...(title === undefined ? {} : { title }),
      ...(query === undefined ? {} : { query }),
    })
  }
  if (Buffer.byteLength(JSON.stringify(routes), 'utf8') > MAX_ROUTES_BYTES) {
    throw new WaitServiceError('routes_too_large', 413)
  }
  return routes
}

function wireStatusFor(code: string): { readonly wire: WaitWireErrorCode; readonly status: number } {
  switch (code) {
    case 'invalid_decision':
      return { wire: 'invalid_decision', status: 400 }
    case 'wait_already_decided':
      return { wire: 'wait_already_decided', status: 409 }
    case 'wait_already_submitted':
      return { wire: 'wait_already_submitted', status: 409 }
    case 'wait_expired':
      return { wire: 'wait_expired', status: 409 }
    case 'wait_cancelled':
      return { wire: 'wait_cancelled', status: 409 }
    case 'wait_kind_mismatch':
      return { wire: 'wait_kind_mismatch', status: 409 }
    case 'wait_input_version_conflict':
      return { wire: 'wait_input_version_conflict', status: 409 }
    case 'invalid_wait_input':
      return { wire: 'invalid_wait_input', status: 400 }
    case 'invalid_idempotency_key':
      return { wire: 'invalid_idempotency_key', status: 400 }
    case 'idempotency_key_conflict':
      return { wire: 'idempotency_key_conflict', status: 409 }
    case 'run_finished':
    case 'run_terminal':
      return { wire: 'run_finished', status: 409 }
    case 'wait_not_open':
      return { wire: 'wait_already_decided', status: 409 }
    case 'not_found':
    case 'not_owned':
      return { wire: 'run_not_found', status: 404 }
    case 'invalid_routes':
      return { wire: 'invalid_routes', status: 400 }
    case 'routes_too_large':
      return { wire: 'routes_too_large', status: 413 }
    case 'invalid_title':
      return { wire: 'invalid_title', status: 400 }
    case 'invalid_body':
      return { wire: 'invalid_body', status: 400 }
    case 'invalid_archived':
      return { wire: 'invalid_archived', status: 400 }
    case 'invalid_include_archived':
      return { wire: 'invalid_include_archived', status: 400 }
    case 'conversation_busy':
      return { wire: 'conversation_busy', status: 409 }
    case 'conversation_archived':
      return { wire: 'conversation_archived', status: 409 }
    default:
      return { wire: 'invalid_input', status: 400 }
  }
}

export class WaitService {
  readonly #options: WaitServiceOptions
  readonly #now: () => string
  readonly #newId: (prefix: string) => string

  constructor(options: WaitServiceOptions) {
    this.#options = options
    this.#now = options.now ?? (() => new Date().toISOString())
    this.#newId = options.generateId ?? ((prefix) => `${prefix}_${randomUUID()}`)
  }

  #translate(method: 'decide' | 'submit', error: unknown): never {
    if (error instanceof WaitServiceError) throw error
    if (error instanceof RuntimeStoreError) {
      if (method === 'decide' && error.code === 'wait_not_open') throw new WaitServiceError('wait_already_decided', 409, error.details)
      if (method === 'submit' && error.code === 'wait_not_open') throw new WaitServiceError('wait_already_submitted', 409, error.details)
      const translatable = new Set([
        'invalid_decision',
        'wait_already_decided',
        'wait_already_submitted',
        'wait_expired',
        'wait_cancelled',
        'wait_kind_mismatch',
        'wait_input_version_conflict',
        'invalid_wait_input',
        'invalid_idempotency_key',
        'idempotency_key_conflict',
        'run_finished',
        'run_terminal',
        'not_found',
        'not_owned',
        'invalid_routes',
        'routes_too_large',
        'invalid_title',
        'invalid_body',
        'invalid_archived',
        'invalid_include_archived',
        'conversation_busy',
        'conversation_archived',
        'invalid_input',
      ])
      if (!translatable.has(error.code)) throw error
      const mapped = wireStatusFor(error.code)
      if (error.code === 'invalid_wait_input' && error.waitInputDetails !== undefined) {
        throw new WaitServiceError(mapped.wire, mapped.status, error.waitInputDetails)
      }
      throw new WaitServiceError(mapped.wire, mapped.status, error.details as Readonly<Record<string, string | number | boolean>> | undefined)
    }
    throw error
  }

  #ownedWait(actorId: string, runId: string, waitId: string): ReturnType<RuntimeStore['listWaits']>[number] {
    try {
      this.#options.store.getRun(actorId, runId)
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        throw new WaitServiceError('run_not_found', 404)
      }
      throw error
    }
    let waits
    try {
      waits = this.#options.store.listWaits(actorId, runId)
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        throw new WaitServiceError('wait_not_found', 404)
      }
      throw error
    }
    const wait = waits.find((item) => item.id === waitId)
    if (wait === undefined) throw new WaitServiceError('wait_not_found', 404)
    return wait
  }

  listWaits(identity: RequestIdentity, runId: string): WaitListResponse {
    const actorId = identity.actor.id
    let run: RunView
    try {
      run = this.#options.store.getRun(actorId, runId)
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        throw new WaitServiceError('run_not_found', 404)
      }
      throw error
    }
    let waits
    try {
      waits = [...this.#options.store.listWaits(actorId, runId)].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        throw new WaitServiceError('wait_not_found', 404)
      }
      throw error
    }
    return { lastEventSeq: run.lastEventSeq, waits }
  }

  /** M-03：路由层在解析请求 header/body/query 之前调用，保持 identity → 归属 404 → 严格 400 的四层顺序。 */
  assertRunOwned(identity: RequestIdentity, runId: string): void {
    try {
      this.#options.store.getRun(identity.actor.id, runId)
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        throw new WaitServiceError('run_not_found', 404)
      }
      throw error
    }
  }

  assertWaitOwned(identity: RequestIdentity, runId: string, waitId: string): void {
    this.#ownedWait(identity.actor.id, runId, waitId)
  }

  assertConversationOwned(identity: RequestIdentity, conversationId: string): void {
    try {
      this.#options.store.listConversationEntriesForActor(identity.actor.id, conversationId, 0, 1)
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        throw new WaitServiceError('conversation_not_found', 404)
      }
      throw error
    }
  }

  getRun(identity: RequestIdentity, runId: string): RunView {
    try {
      return this.#options.store.getRun(identity.actor.id, runId)
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        throw new WaitServiceError('run_not_found', 404)
      }
      throw error
    }
  }

  getSnapshot(identity: RequestIdentity, runId: string): RunSnapshot {
    try {
      return this.#options.store.getRunSnapshot(identity.actor.id, runId)
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        throw new WaitServiceError('run_not_found', 404)
      }
      throw error
    }
  }

  async decide(identity: RequestIdentity, runId: string, waitId: string, rawBody: unknown): Promise<{ status: 200 | 201; decision: DecisionView }> {
    const actorId = identity.actor.id
    this.#ownedWait(actorId, runId, waitId)
    if (!isPlainObject(rawBody)) throw new WaitServiceError('invalid_decision', 400)
    const keys = Object.keys(rawBody)
    const action = rawBody.decision
    if (keys.length !== 1 || keys[0] !== 'decision' || (action !== 'approve' && action !== 'reject')) {
      throw new WaitServiceError('invalid_decision', 400)
    }
    triggerFault(this.#options.faultHooks, 'before_decision_persist')
    let result: ReturnType<RuntimeStore['decideWait']>
    try {
      result = this.#options.store.decideWait(actorId, runId, waitId, {
        decisionId: this.#newId('dec'),
        action,
        ...(identity.actor.name === undefined ? {} : { actorName: identity.actor.name }),
        decidedAt: this.#now(),
      })
    } catch (error) {
      this.#translate('decide', error)
    }
    triggerFault(this.#options.faultHooks, 'after_decision_persist')
    if (!result.replayed) {
      void this.#options.coordinator.resumeRun(runId, action === 'approve' ? { approver: identity.actor } : {}).catch(() => undefined)
    }
    return { status: result.replayed ? 200 : 201, decision: result.decision }
  }

  async submitInput(
    identity: RequestIdentity,
    runId: string,
    waitId: string,
    rawBody: unknown,
    idempotencyKey?: string
  ): Promise<{ status: 200 | 201; submission: InputSubmissionView }> {
    const actorId = identity.actor.id
    this.#ownedWait(actorId, runId, waitId)
    if (!isPlainObject(rawBody)) throw new WaitServiceError('invalid_wait_input', 400)
    const keys = Object.keys(rawBody)
    if (keys.length !== 2 || !keys.includes('inputVersion') || !keys.includes('values')) {
      throw new WaitServiceError('invalid_wait_input', 400)
    }
    const inputVersion = rawBody.inputVersion
    if (typeof inputVersion !== 'number' || !Number.isSafeInteger(inputVersion) || inputVersion <= 0) {
      throw new WaitServiceError('invalid_wait_input', 400)
    }
    const values = rawBody.values
    if (!isPlainObject(values)) throw new WaitServiceError('invalid_wait_input', 400)
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0 || idempotencyKey.length > 128)) {
      throw new WaitServiceError('invalid_idempotency_key', 400)
    }

    // M-08：body/header 形态校验之后，先查不可变幂等记录与 wait 状态前置条件，再做 registry/工具校验；
    // 这样同 key 重放不依赖当前 registry/validator，且迟到提交按状态机返回 409 而非 400。
    let preflight: ReturnType<WaitInputReplayStore['preflightWaitInput']>
    try {
      preflight = this.#options.store.preflightWaitInput(actorId, runId, waitId, {
        inputVersion,
        values,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        at: this.#now(),
      })
    } catch (error) {
      this.#translate('submit', error)
    }
    if (preflight.kind === 'replay') {
      if (this.#isLegacyRun(actorId, runId)) return { status: 200, submission: preflight.submission }
      const replayTool = this.#options.registry.get(preflight.operation.toolName)
      this.#repairReplayedWait(actorId, runId, waitId, preflight.operation, replayTool)
      this.#afterReplay(preflight.operation, runId)
      return { status: 200, submission: preflight.submission }
    }
    const operation = preflight.operation

    // M-05：服务端重新校验合并后的完整入参，绝不让客户端自报 operationStatus，也绝不把校验异常吞成成功默认。
    const tool = this.#options.registry.get(operation.toolName)
    if (tool === undefined) throw new WaitServiceError('invalid_wait_input', 400)
    if (typeof tool.validateInput !== 'function') throw new WaitServiceError('invalid_wait_input', 400)
    let base: Record<string, unknown>
    try {
      base = this.#options.store.readOperationExecutionArgs(actorId, runId, operation.id)
    } catch {
      throw new WaitServiceError('invalid_wait_input', 400)
    }
    let merged: Record<string, unknown>
    try {
      merged = mergeOperationArgs(base, values)
    } catch {
      throw new WaitServiceError('invalid_wait_input', 400)
    }
    let rawCheck: unknown
    try {
      rawCheck = tool.validateInput(merged)
    } catch {
      throw new WaitServiceError('invalid_wait_input', 400)
    }
    let check: ReturnType<typeof normalizeInputCheck>
    try {
      check = normalizeInputCheck(rawCheck)
    } catch {
      throw new WaitServiceError('invalid_wait_input', 400)
    }
    if (!check.ok && check.errors.length === 0 && check.missing.length === 0) {
      throw new WaitServiceError('invalid_wait_input', 400)
    }
    const missing: readonly string[] = check.ok ? [] : check.missing
    const schemaErrors: readonly InvalidWaitInputDetails['errors'][number][] = check.ok ? [] : check.errors
    const needsApproval = tool.manifest.confirmation?.required === true
    const secretFieldPaths = deriveSecretFieldPaths(tool.manifest.inputSchema)
    const hasSchemaErrors = schemaErrors.length > 0
    const operationStatus: 'awaiting_input' | 'awaiting_approval' | 'ready' = hasSchemaErrors
      ? 'awaiting_input'
      : !check.ok
        ? 'awaiting_input'
        : needsApproval
          ? 'awaiting_approval'
          : 'ready'
    const nextWait = hasSchemaErrors ? undefined : this.#nextWaitInput(runId, operation.id, tool, operationStatus, missing)

    let result: ReturnType<RuntimeStore['submitWaitInput']>
    try {
      result = this.#options.store.submitWaitInput(actorId, runId, waitId, {
        submissionId: this.#newId('sub'),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        inputVersion,
        values,
        submittedAt: this.#now(),
        operationStatus,
        ...(missing.length === 0 ? {} : { missing }),
        ...(schemaErrors.length === 0 ? {} : { schemaErrors }),
        needsApproval,
        ...(secretFieldPaths.length === 0 ? {} : { secretFieldPaths }),
        ...(nextWait === undefined ? {} : { nextWait }),
      })
    } catch (error) {
      this.#translate('submit', error)
    }
    if (result.replayed) {
      if (this.#isLegacyRun(actorId, runId)) return { status: 200, submission: result.submission }
      const currentOperation = result.operation
      const replayTool = this.#options.registry.get(currentOperation.toolName)
      this.#repairReplayedWait(actorId, runId, waitId, currentOperation, replayTool)
      this.#afterReplay(currentOperation, runId)
      return { status: 200, submission: result.submission }
    }
    if (result.operation.status === 'ready') void this.#options.coordinator.resumeRun(runId).catch(() => undefined)
    return { status: result.replayed ? 200 : 201, submission: result.submission }
  }

  /** M-07：重放后按持久状态在 store 单事务内检查/补建 wait；不可补建留给协调器 fail-closed 收口。 */
  /** A04-2：旧 NULL-phase Run 的同键补参重放直接回读已保存结果：零写入、不调用 resumeRun/recover。 */
  #isLegacyRun(actorId: string, runId: string): boolean {
    try {
      return this.#options.store.getCheckpoint(actorId, runId).phase === null
    } catch {
      return false
    }
  }

  #repairReplayedWait(
    actorId: string,
    runId: string,
    waitId: string,
    operation: ReturnType<RuntimeStore['getOperation']>,
    tool: ReturnType<ToolRegistry['get']>
  ): void {
    let replayWait: OpenWaitInput | undefined
    if (operation.status === 'awaiting_approval') {
      // store 在同一补建事务内从持久 argsSummary 脱敏补齐 argsRedacted，与 submitWaitInput / applyToolBatch 同源。
      replayWait = this.#approvalWaitInput(runId, operation.id, tool, operation.toolName, this.#now())
    } else if (operation.status === 'awaiting_input') {
      if (tool !== undefined && typeof tool.validateInput === 'function') {
        try {
          const currentArgs = this.#options.store.readOperationExecutionArgs(actorId, runId, operation.id)
          const currentCheck = tool.validateInput(currentArgs)
          if (currentCheck.ok !== true) {
            replayWait = this.#inputWaitInput(runId, operation.id, tool.manifest, currentCheck.missing ?? [], this.#now())
          }
        } catch {
          replayWait = undefined
        }
      }
    } else {
      return
    }
    try {
      this.#options.store.repairReplayedWaitInput(actorId, runId, waitId, {
        ...(replayWait === undefined ? {} : { wait: replayWait }),
        at: this.#now(),
      })
    } catch (error) {
      if (!(error instanceof RuntimeStoreError)) throw error
      // 不可安全补建：不向重放客户端暴露 400；交给协调器恢复路径 fail-closed。
    }
  }

  #afterReplay(operation: ReturnType<RuntimeStore['getOperation']>, runId: string): void {
    if (operation.status === 'ready') {
      void this.#options.coordinator.resumeRun(runId).catch(() => undefined)
      void this.#options.coordinator.recover?.().catch(() => undefined)
    } else if (operation.status === 'awaiting_input' || operation.status === 'awaiting_approval') {
      void this.#options.coordinator.recover?.().catch(() => undefined)
    }
  }

  #inputWaitInput(
    runId: string,
    operationId: string,
    manifest: NonNullable<ReturnType<ToolRegistry['get']>>['manifest'],
    missing: readonly string[],
    createdAt: string
  ): OpenWaitInput {
    const ttlMs = this.#options.inputWaitTtlMs ?? 300_000
    return {
      id: this.#newId('wait'),
      runId,
      operationId,
      kind: 'input',
      createdAt,
      expiresAt: new Date(Date.parse(createdAt) + ttlMs).toISOString(),
      form: buildInputWaitForm(manifest, missing),
    }
  }

  #approvalWaitInput(runId: string, operationId: string, tool: ReturnType<ToolRegistry['get']>, titleFallback: string, createdAt: string): OpenWaitInput {
    const manifest = tool?.manifest
    const ttlMs =
      manifest?.confirmation?.ttlSeconds !== undefined
        ? manifest.confirmation.ttlSeconds * 1000
        : (this.#options.approvalTtlMs ?? this.#options.defaultApprovalTtlMs ?? 300_000)
    return {
      id: this.#newId('wait'),
      runId,
      operationId,
      kind: 'approval',
      createdAt,
      expiresAt: new Date(Date.parse(createdAt) + ttlMs).toISOString(),
      summary: `确认执行工具 ${manifest?.title ?? manifest?.name ?? titleFallback}`,
      ...(manifest?.confirmation?.card === undefined ? {} : { card: manifest.confirmation.card }),
    }
  }

  /** 构造同事务提交的下一条 wait（B-03）；approval 的 argsRedacted 由 store 从本次计算的 argsSummary 补齐。 */
  #nextWaitInput(
    runId: string,
    operationId: string,
    tool: NonNullable<ReturnType<ToolRegistry['get']>>,
    status: 'awaiting_input' | 'awaiting_approval',
    missing: readonly string[]
  ): OpenWaitInput
  #nextWaitInput(
    runId: string,
    operationId: string,
    tool: NonNullable<ReturnType<ToolRegistry['get']>>,
    status: 'awaiting_input' | 'awaiting_approval' | 'ready',
    missing: readonly string[]
  ): OpenWaitInput | undefined
  #nextWaitInput(
    runId: string,
    operationId: string,
    tool: NonNullable<ReturnType<ToolRegistry['get']>>,
    status: 'awaiting_input' | 'awaiting_approval' | 'ready',
    missing: readonly string[]
  ): OpenWaitInput | undefined {
    if (status === 'ready') return undefined
    const createdAt = this.#now()
    if (status === 'awaiting_input') {
      return this.#inputWaitInput(runId, operationId, tool.manifest, missing, createdAt)
    }
    return this.#approvalWaitInput(runId, operationId, tool, tool.manifest.name, createdAt)
  }

  async cancel(identity: RequestIdentity, runId: string): Promise<{ status: 202; body: { runId: string; accepted: true; cancelRequestedAt: string } }> {
    const actorId = identity.actor.id
    let result: ReturnType<RuntimeStore['requestCancel']>
    try {
      this.#options.store.getRun(actorId, runId)
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        throw new WaitServiceError('run_not_found', 404)
      }
      throw error
    }
    try {
      result = this.#options.store.requestCancel(actorId, runId, this.#now())
    } catch (error) {
      if (error instanceof RuntimeStoreError && (error.code === 'run_finished' || error.code === 'run_terminal')) {
        throw new WaitServiceError('run_finished', 409, error.details)
      }
      if (error instanceof RuntimeStoreError && (error.code === 'not_found' || error.code === 'not_owned')) {
        throw new WaitServiceError('run_not_found', 404)
      }
      throw error
    }
    if (result.events.length > 0) {
      void this.#options.coordinator.resumeRun(runId).catch(() => undefined)
      void this.#options.coordinator.recover?.().catch(() => undefined)
    }
    return { status: 202, body: { runId, accepted: true, cancelRequestedAt: result.cancelRequestedAt } }
  }

  submitRun(
    identity: RequestIdentity,
    rawBody: unknown,
    idempotencyKey?: string
  ): { status: 202; body: { runId: string; conversationId?: string; replayed?: true } } {
    if (!isPlainObject(rawBody)) throw new WaitServiceError('invalid_input', 400)
    const allowed = new Set(['input', 'routes', 'conversationId'])
    for (const key of Object.keys(rawBody)) {
      if (!allowed.has(key)) throw new WaitServiceError('invalid_input', 400)
    }
    if (typeof rawBody.input !== 'string' || rawBody.input.trim().length === 0 || rawBody.input.length > 2000) {
      throw new WaitServiceError('invalid_input', 400)
    }
    if (
      rawBody.conversationId !== undefined &&
      (typeof rawBody.conversationId !== 'string' || rawBody.conversationId.trim().length === 0 || rawBody.conversationId.length > MAX_CONVERSATION_ID)
    ) {
      throw new WaitServiceError('invalid_input', 400)
    }
    const routes = parseRouteHints(rawBody.routes)
    const conversationId = rawBody.conversationId as string | undefined
    // B-9：带 conversationId 的 N7 必须在 body/header 形状校验后、任何写库/入队前强制幂等键。
    if (conversationId !== undefined && idempotencyKey === undefined) {
      throw new WaitServiceError('invalid_idempotency_key', 400)
    }
    if (idempotencyKey !== undefined) {
      if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0 || idempotencyKey.length > 128 || hasAsciiControl(idempotencyKey)) {
        throw new WaitServiceError('invalid_idempotency_key', 400)
      }
      const digest = requestBodyDigest(1, { input: rawBody.input, routes, conversationId })
      try {
        return this.#options.coordinator.submitIdempotent({
          identity,
          text: rawBody.input,
          ...(conversationId === undefined ? {} : { conversationId }),
          ...(routes === undefined ? {} : { routes }),
          idempotencyKey,
          bodyDigest: digest,
        })
      } catch (error) {
        if (error instanceof RuntimeStoreError) {
          switch (error.code) {
            case 'idempotency_key_conflict':
              throw new WaitServiceError('idempotency_key_conflict', 409, error.details)
            case 'conversation_archived':
              throw new WaitServiceError('conversation_archived', 409, error.details)
            case 'conversation_busy':
              throw new WaitServiceError('conversation_busy', 409, error.details)
            case 'not_found':
            case 'not_owned':
              throw new WaitServiceError('conversation_not_found', 404, error.details)
            case 'invalid_input':
              throw new WaitServiceError('invalid_input', 400, error.details)
            default:
              throw error
          }
        }
        throw error
      }
    }
    const submitted = this.#options.coordinator.submit({
      identity,
      text: rawBody.input,
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(routes === undefined ? {} : { routes }),
    })
    submitted.created.catch(() => undefined)
    submitted.completed.catch(() => undefined)
    return { status: 202, body: { runId: submitted.runId, ...(conversationId === undefined ? {} : { conversationId }) } }
  }

  /** 内部时钟驱动的到期扫描：只过期 expires_at<=now 的 open wait，随后交给协调器继续处理。 */
  async sweepExpired(nowAt?: string): Promise<number> {
    const at = nowAt ?? this.#now()
    let expired = 0
    for (const run of this.#options.store.listActiveRuns()) {
      const waits = this.#options.store.listWaits(run.actorId, run.id)
      for (const wait of waits) {
        if (wait.status !== 'open' || Date.parse(at) < Date.parse(wait.expiresAt)) continue
        try {
          this.#options.store.closeWait(run.actorId, run.id, wait.id, { status: 'expired', at })
          expired += 1
          await this.#options.coordinator.resumeRun(run.id).catch(() => undefined)
        } catch (error) {
          if (error instanceof RuntimeStoreError && (error.code === 'wait_expired' || error.code === 'wait_not_open')) continue
          throw error
        }
      }
    }
    return expired
  }
}

function hasAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}
