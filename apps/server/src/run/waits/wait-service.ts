import { randomUUID } from 'node:crypto'

import type { Actor, ToolRegistry } from '@eosway/lodestar-runtime'
import type { DecisionView, InputSubmissionView, RunSnapshot, RunView, WaitListResponse } from '@eosway/lodestar-spec'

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

export class WaitServiceError extends Error {
  readonly code: WaitWireErrorCode
  readonly status: number
  readonly details: Readonly<Record<string, string | number | boolean>> | undefined

  constructor(code: WaitWireErrorCode, status: number, details?: Readonly<Record<string, string | number | boolean>>) {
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
  submit(input: { readonly identity: RequestIdentity; readonly conversationId?: string; readonly text: string; readonly runId?: string }): {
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
  }): { readonly status: 202; readonly body: { readonly runId: string; readonly conversationId?: string; readonly replayed?: true } }
}

export interface WaitServiceOptions {
  readonly store: RuntimeStore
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

/** store 的 replay 辅助方法在 InternalStore 上实现；wait-service 与其在同一进程内成对使用。 */
function replayStore(store: RuntimeStore): RuntimeStore & WaitInputReplayStore {
  return store as RuntimeStore & WaitInputReplayStore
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
      const mapped = wireStatusFor(error.code)
      throw new WaitServiceError(mapped.wire, mapped.status, error.details)
    }
    throw error
  }

  #ownedWait(actorId: string, runId: string, waitId: string): ReturnType<RuntimeStore['listWaits']>[number] {
    try {
      this.#options.store.getRun(actorId, runId)
    } catch {
      throw new WaitServiceError('run_not_found', 404)
    }
    let waits
    try {
      waits = this.#options.store.listWaits(actorId, runId)
    } catch {
      throw new WaitServiceError('wait_not_found', 404)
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
    } catch {
      throw new WaitServiceError('run_not_found', 404)
    }
    const waits = [...this.#options.store.listWaits(actorId, runId)].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    return { lastEventSeq: run.lastEventSeq, waits }
  }

  /** M-03：路由层在解析请求 header/body/query 之前调用，保持 identity → 归属 404 → 严格 400 的四层顺序。 */
  assertRunOwned(identity: RequestIdentity, runId: string): void {
    try {
      this.#options.store.getRun(identity.actor.id, runId)
    } catch {
      throw new WaitServiceError('run_not_found', 404)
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
    } catch {
      throw new WaitServiceError('run_not_found', 404)
    }
  }

  getSnapshot(identity: RequestIdentity, runId: string): RunSnapshot {
    try {
      return this.#options.store.getRunSnapshot(identity.actor.id, runId)
    } catch {
      throw new WaitServiceError('run_not_found', 404)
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
      preflight = replayStore(this.#options.store).preflightWaitInput(actorId, runId, waitId, {
        inputVersion,
        values,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        at: this.#now(),
      })
    } catch (error) {
      this.#translate('submit', error)
    }
    if (preflight.kind === 'replay') {
      const replayTool = this.#options.registry.get(preflight.operation.toolName)
      this.#repairReplayedWait(actorId, runId, waitId, preflight.operation, replayTool)
      this.#afterReplay(preflight.operation, runId)
      return { status: 200, submission: preflight.submission }
    }
    const operation = preflight.operation

    // M-05：服务端重新校验合并后的完整入参，绝不让客户端自报 operationStatus，也绝不把校验异常吞成成功默认。
    const tool = this.#options.registry.get(operation.toolName)
    if (tool === undefined) throw new WaitServiceError('invalid_wait_input', 400, { reason: 'tool_unavailable' })
    if (typeof tool.validateInput !== 'function') throw new WaitServiceError('invalid_wait_input', 400, { reason: 'validator_unavailable' })
    let base: Record<string, unknown>
    try {
      base = this.#options.store.readOperationExecutionArgs(actorId, runId, operation.id)
    } catch {
      throw new WaitServiceError('invalid_wait_input', 400, { reason: 'arguments_unavailable' })
    }
    let merged: Record<string, unknown>
    try {
      merged = mergeOperationArgs(base, values)
    } catch {
      throw new WaitServiceError('invalid_wait_input', 400, { reason: 'arguments_merge_failed' })
    }
    let check: ReturnType<NonNullable<typeof tool.validateInput>>
    try {
      check = tool.validateInput(merged)
    } catch {
      throw new WaitServiceError('invalid_wait_input', 400, { reason: 'validator_failed' })
    }
    if (typeof check !== 'object' || check === null || typeof check.ok !== 'boolean') {
      throw new WaitServiceError('invalid_wait_input', 400, { reason: 'validator_contract' })
    }
    const missing: readonly string[] = check.ok ? [] : (check.missing ?? [])
    const validationErrors: readonly string[] = check.ok ? [] : (check.errors ?? [])
    const needsApproval = tool.manifest.confirmation?.required === true
    const secretFieldPaths = deriveSecretFieldPaths(tool.manifest.inputSchema)
    const operationStatus: 'awaiting_input' | 'awaiting_approval' | 'ready' = !check.ok ? 'awaiting_input' : needsApproval ? 'awaiting_approval' : 'ready'
    const nextWait = this.#nextWaitInput(runId, operation.id, tool, operationStatus, missing)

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
        ...(validationErrors.length === 0 ? {} : { validationErrors }),
        needsApproval,
        ...(secretFieldPaths.length === 0 ? {} : { secretFieldPaths }),
        ...(nextWait === undefined ? {} : { nextWait }),
      })
    } catch (error) {
      this.#translate('submit', error)
    }
    if (result.replayed) {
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
      replayStore(this.#options.store).repairReplayedWaitInput(actorId, runId, waitId, {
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
    } catch {
      throw new WaitServiceError('run_not_found', 404)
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
    if (rawBody.conversationId !== undefined && (typeof rawBody.conversationId !== 'string' || rawBody.conversationId.trim().length === 0)) {
      throw new WaitServiceError('invalid_input', 400)
    }
    if (rawBody.routes !== undefined && !isPlainObject(rawBody.routes) && !Array.isArray(rawBody.routes)) {
      throw new WaitServiceError('invalid_input', 400)
    }
    if (
      rawBody.routes !== undefined &&
      ((Array.isArray(rawBody.routes) && rawBody.routes.length > 0) || (isPlainObject(rawBody.routes) && Object.keys(rawBody.routes).length > 0))
    ) {
      // W5c 之前协调器不支持路由；空清单等价于未提供，非空清单必须明确拒绝。
      throw new WaitServiceError('invalid_routes', 400)
    }
    const conversationId = rawBody.conversationId as string | undefined
    if (idempotencyKey !== undefined) {
      if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0 || idempotencyKey.length > 128) {
        throw new WaitServiceError('invalid_idempotency_key', 400)
      }
      const digest = requestBodyDigest(1, { input: rawBody.input, routes: rawBody.routes, conversationId })
      try {
        return this.#options.coordinator.submitIdempotent({
          identity,
          text: rawBody.input,
          ...(conversationId === undefined ? {} : { conversationId }),
          idempotencyKey,
          bodyDigest: digest,
        })
      } catch (error) {
        if (error instanceof RuntimeStoreError && error.code === 'idempotency_key_conflict') {
          throw new WaitServiceError('idempotency_key_conflict', 409, error.details)
        }
        throw error
      }
    }
    const submitted = this.#options.coordinator.submit({
      identity,
      text: rawBody.input,
      ...(conversationId === undefined ? {} : { conversationId }),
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
