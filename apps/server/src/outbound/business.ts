import { secretInputPolicy } from '../assembly/secret-input-policy.js'
import type { createWaitInputSecrets } from '../assembly/wait-input-secrets.js'
import type {
  BoundReadPort,
  BusinessReadPort,
  ClockPort,
  ConfirmedWritePort,
  ContentDigest,
  LifecycleOperationExecutor,
  LifecyclePersistence,
  LifecycleRunState,
  OperationId,
  OutboundPermissionBinding,
  OutboundReceipt,
  OutboundRequest,
  PendingVerificationFact,
  TrustedScope,
  WriteDispatchFact,
} from '@eosway/lodestar-control'
import { isWriteKind } from '@eosway/lodestar-spec'
import { applyExtract, businessFailureDeclarationProblem } from '@eosway/lodestar-runtime'

import { bindingRevisionOf, type RealCapsetTooling, type ResolvedHttpCall } from '../assembly/capset-resolver.js'
import { localControlDigest, OutboundHttpError, sha256Text, type ControlledHttpEgress, type ControlledHttpExchange } from './http.js'

export interface PendingVerificationContext {
  readonly scope: TrustedScope
  readonly runId: string
  readonly operationId: OperationId
  readonly dispatchId: string
  readonly capabilityRevision: string
  readonly bindingRevision: string
  readonly readCapabilityRef: string | undefined
  readonly verificationRevision: string | undefined
}

export interface BusinessOutboundOptions {
  readonly tooling: RealCapsetTooling
  readonly lifecycle: LifecyclePersistence
  readonly egress: ControlledHttpEgress
  readonly clock: ClockPort
  readonly pendingVerification: (dispatchId: string) => PendingVerificationContext | undefined
}

export interface BusinessOutbound {
  readonly operationExecutor: LifecycleOperationExecutor
  readonly confirmedWrite: ConfirmedWritePort
  readonly boundRead: BoundReadPort
  readonly businessRead: BusinessReadPort
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function sameScope(left: TrustedScope, right: TrustedScope): boolean {
  return left.subjectId === right.subjectId && left.domainId === right.domainId
}

function sameApproval(left: OutboundPermissionBinding['approval'], right: OutboundPermissionBinding['approval']): boolean {
  if (left === undefined || right === undefined) return left === right
  return (
    left.confirmedBy === right.confirmedBy &&
    left.action === right.action &&
    left.target === right.target &&
    left.normalizedInputDigest === right.normalizedInputDigest &&
    left.capabilityRevision === right.capabilityRevision &&
    left.bindingRevision === right.bindingRevision &&
    left.semantics === right.semantics &&
    left.confirmedAt === right.confirmedAt &&
    left.approvalDeadline === right.approvalDeadline &&
    left.waitId === right.waitId &&
    left.inputRevision === right.inputRevision
  )
}

function parseArgs(call: LifecycleRunState['calls'][number]): Record<string, unknown> {
  if (call.executionArgs === undefined) throw new Error('operation execution arguments are missing')
  let parsed: unknown
  try {
    parsed = JSON.parse(call.executionArgs) as unknown
  } catch {
    throw new Error('operation execution arguments are invalid')
  }
  if (!isRecord(parsed)) throw new Error('operation execution arguments are not an object')
  return parsed
}

function resolvePath(data: unknown, expression: string): unknown[] {
  if (!expression.startsWith('$')) return [undefined]
  const rest = expression.slice(1).replace(/^\./, '')
  if (rest.length === 0) return [data]
  let current: unknown[] = [data]
  for (const segment of rest.split('.')) {
    const expand = segment.endsWith('[*]')
    const key = expand ? segment.slice(0, -3) : segment
    const next: unknown[] = []
    for (const item of current) {
      if (key.length === 0) {
        if (Array.isArray(item)) next.push(...item)
        else next.push(item)
        continue
      }
      if (isRecord(item) && Object.hasOwn(item, key)) {
        const value = item[key]
        if (expand) {
          if (Array.isArray(value)) next.push(...value)
          else if (value !== undefined) next.push(value)
        } else {
          next.push(value)
        }
      }
    }
    current = next
  }
  return current
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== typeof right) return false
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((value, index) => deepEqual(value, right[index]))
  if (Array.isArray(left) !== Array.isArray(right)) return false
  if (typeof left === 'object' && left !== null && typeof right === 'object' && right !== null) {
    const a = left as Record<string, unknown>
    const b = right as Record<string, unknown>
    const aKeys = Object.keys(a)
    return aKeys.length === Object.keys(b).length && aKeys.every((key) => deepEqual(a[key], b[key]))
  }
  return false
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string' || Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

function safeAssertion(data: unknown, raw: unknown): boolean {
  if (!isRecord(raw)) return false
  try {
    const values = resolvePath(data, typeof raw.path === 'string' ? raw.path : '$')
    let checked = false
    if (Object.hasOwn(raw, 'empty')) {
      checked = true
      if (typeof raw.empty !== 'boolean') return false
      const empty = values.length === 0 || values.every(isEmptyValue)
      if (raw.empty !== empty) return false
    }
    if (Object.hasOwn(raw, 'notEmpty')) {
      checked = true
      if (typeof raw.notEmpty !== 'boolean') return false
      const notEmpty = values.length > 0 && values.some((value) => !isEmptyValue(value))
      if (raw.notEmpty !== notEmpty) return false
    }
    if (Object.hasOwn(raw, 'equals')) {
      checked = true
      if (values.length === 0 || !values.every((value) => deepEqual(value, raw.equals))) return false
    }
    if (Object.hasOwn(raw, 'allEquals')) {
      checked = true
      if (values.length === 0 || !values.every((value) => deepEqual(value, raw.allEquals))) return false
    }
    if (Object.hasOwn(raw, 'in')) {
      checked = true
      if (!Array.isArray(raw.in) || values.length === 0) return false
      if (!values.every((value) => (raw.in as unknown[]).some((candidate) => deepEqual(value, candidate)))) return false
    }
    if (Object.hasOwn(raw, 'gte')) {
      checked = true
      if (typeof raw.gte !== 'number' || values.length === 0) return false
      if (!values.every((value) => typeof value === 'number' && value >= (raw.gte as number))) return false
    }
    if (Object.hasOwn(raw, 'lte')) {
      checked = true
      if (typeof raw.lte !== 'number' || values.length === 0) return false
      if (!values.every((value) => typeof value === 'number' && value <= (raw.lte as number))) return false
    }
    return checked ? true : values.some((value) => value !== undefined)
  } catch {
    return false
  }
}

interface ResponseEvaluation {
  readonly ok: boolean
  readonly text: string
}

function isJsonContentType(contentType: string): boolean {
  return /(^|[/+])json\b/i.test(contentType)
}

/**
 * B-3: keep response semantics aligned with runtime `runTool`:
 * 2xx + successWhen, then declared businessFailure, outputSchema envelope
 * validation, and strict applyExtract (no fallback). Any failure is never a
 * successful operation result.
 */
function evaluateResponse(call: ResolvedHttpCall, exchange: ControlledHttpExchange): ResponseEvaluation {
  if (exchange.status < 200 || exchange.status >= 300) {
    return { ok: false, text: `HTTP ${exchange.status}` }
  }
  if (exchange.contentType !== undefined && !isJsonContentType(exchange.contentType)) {
    return { ok: false, text: 'UPSTREAM_NOT_JSON' }
  }
  const binding = call.binding
  const successWhen = binding.request?.successWhen
  if (successWhen !== undefined && !safeAssertion(exchange.data, successWhen)) {
    return { ok: false, text: 'SUCCESS_ASSERTION_FAILED' }
  }
  const businessFailure = binding.request?.businessFailure
  if (businessFailure !== undefined && businessFailureDeclarationProblem(businessFailure) === undefined) {
    const statusHit = businessFailure.httpStatuses?.includes(exchange.status) === true
    const whenHit =
      exchange.status >= 200 &&
      exchange.status < 300 &&
      exchange.bodyIsJson &&
      businessFailure.when !== undefined &&
      safeAssertion(exchange.data, businessFailure.when)
    if (statusHit || whenHit) return { ok: false, text: 'BUSINESS_FAILURE' }
  }
  if (call.validateOutput !== undefined) {
    let outputCheck: { readonly ok: true } | { readonly ok: false; readonly error: string }
    try {
      outputCheck = call.validateOutput(exchange.data)
    } catch {
      outputCheck = { ok: false, error: 'validator threw' }
    }
    if (!outputCheck.ok) return { ok: false, text: `OUTPUT_INVALID:${outputCheck.error}` }
  }
  let projected: unknown
  try {
    projected = applyExtract(binding.request?.extract, exchange.data)
  } catch {
    return { ok: false, text: 'EXTRACT_MISS' }
  }
  const text = typeof projected === 'string' ? projected : JSON.stringify(projected)
  return { ok: true, text: text.length > 0 ? text : 'ok' }
}

function permissionFor(input: {
  readonly permissionRef: string
  readonly scope: TrustedScope
  readonly purpose: OutboundPermissionBinding['purpose']
  readonly target: string
  readonly requestDigest: ContentDigest
  readonly attemptId: string
  readonly dispatchId?: string
  readonly approval?: OutboundPermissionBinding['approval']
  readonly validUntil: number
}): OutboundPermissionBinding {
  return {
    permissionRef: input.permissionRef,
    scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
    purpose: input.purpose,
    target: input.target,
    requestDigest: input.requestDigest,
    attemptId: input.attemptId,
    ...(input.dispatchId === undefined ? {} : { dispatchId: input.dispatchId }),
    ...(input.approval === undefined ? {} : { approval: input.approval }),
    validUntil: input.validUntil,
  }
}

function requestFor(permission: OutboundPermissionBinding, now: number): OutboundRequest {
  return { permission, payloadDigest: permission.requestDigest, now }
}

function ensureNotSettled(qualification: WriteDispatchFact): void {
  if (qualification.settled !== undefined) throw new Error('write dispatch is already settled')
}

export interface BusinessOutboundOptions {
  readonly formSecrets?: Pick<ReturnType<typeof createWaitInputSecrets>, 'pinnedValues'>
  readonly attemptCredentials?: import('@eosway/lodestar-control').BusinessAttemptBindingPort
  readonly recordAuthorizationRejected?: (input: {
    readonly scope: TrustedScope
    readonly runId: string
    readonly purpose: 'business-read' | 'confirmed-write' | 'bound-read'
    readonly attemptId: string
    readonly dispatchId?: string
    readonly operationId?: string
  }) => void
}

export function createBusinessOutbound(options: BusinessOutboundOptions): BusinessOutbound {
  const { tooling, lifecycle, egress, clock } = options

  const readRunState = async (scope: TrustedScope, runId: string): Promise<LifecycleRunState> => {
    const result = await lifecycle.readLifecycleRunState({ scope, runId })
    if (!result.ok) throw new Error(`lifecycle run state unavailable: ${result.failure.kind}`)
    return result.value
  }

  const callOf = (state: LifecycleRunState, operationId: string): LifecycleRunState['calls'][number] => {
    const call = state.calls.find((candidate) => candidate.operationId === operationId)
    if (call === undefined) throw new Error(`operation not found in run state: ${operationId}`)
    return call
  }

  const sendResolved = async (input: {
    readonly call: ResolvedHttpCall
    readonly bodyOverride?: Readonly<Record<string, unknown>>
    readonly permission: OutboundPermissionBinding
    readonly signal?: AbortSignal
    readonly authorizationContext?: { readonly operationId?: string; readonly runId?: string }
    readonly preSendCheck?: () => boolean | Promise<boolean>
  }): Promise<ControlledHttpExchange> => {
    if (input.permission.purpose !== 'bound-read' && input.call.target !== input.permission.target) {
      throw new OutboundHttpError('target-mismatch', '出站目标与许可不一致')
    }
    return egress.send({
      permission: input.permission,
      request: requestFor(input.permission, clock.now()),
      expectedTarget: input.call.target,
      ...(input.authorizationContext === undefined ? {} : { authorizationContext: input.authorizationContext }),
      ...(input.preSendCheck === undefined ? {} : { preSendCheck: input.preSendCheck }),
      http: {
        method: input.call.method,
        path: input.call.path,
        ...(input.call.query === undefined ? {} : { query: input.call.query }),
        ...(input.call.headers === undefined ? {} : { headers: input.call.headers }),
        ...(input.bodyOverride === undefined && input.call.body === undefined ? {} : { body: input.bodyOverride ?? input.call.body }),
        timeoutMs: input.call.timeoutMs,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
    })
  }

  const recordRejected = (input: {
    readonly scope: TrustedScope
    readonly runId: string
    readonly purpose: 'business-read' | 'confirmed-write' | 'bound-read'
    readonly attemptId: string
    readonly dispatchId?: string
    readonly operationId?: string
  }): void => {
    try {
      options.recordAuthorizationRejected?.(input)
    } catch {
      // Rejection accounting must not mask the transport result.
    }
  }

  const executeOperation: LifecycleOperationExecutor['execute'] = async (input) => {
    const tool = tooling.toolFor(input.toolName)
    if (tool === undefined) return { kind: 'failed', text: '业务工具未在能力集中注册。', isError: true, truncated: false }
    if (isWriteKind(tool.manifest.kind)) {
      return { kind: 'failed', text: '写类工具只能经受控确认派发执行。', isError: true, truncated: false }
    }
    const definition = tooling.definitionFor(input.toolName)
    if (definition === undefined) return { kind: 'failed', text: '业务工具定义缺失。', isError: true, truncated: false }
    if (definition.capabilityRevision !== input.capabilityRevision || definition.bindingRevision !== input.bindingRevision) {
      return { kind: 'failed', text: '业务工具修订已漂移，未发送。', isError: true, truncated: false }
    }
    const controlPermission = input.permission
    if (
      controlPermission === undefined ||
      controlPermission.purpose !== 'business-read' ||
      controlPermission.scope.subjectId !== input.scope.subjectId ||
      controlPermission.scope.domainId !== input.scope.domainId ||
      controlPermission.attemptId !== input.attemptId ||
      !nonEmpty(controlPermission.permissionRef) ||
      !Number.isSafeInteger(controlPermission.validUntil) ||
      controlPermission.target !== `/runs/${input.runId}/operations/${input.operationId}/execute` ||
      controlPermission.requestDigest !== localControlDigest({ toolName: input.toolName, arguments: input.arguments }) ||
      clock.now() >= controlPermission.validUntil
    ) {
      return { kind: 'failed', text: '业务读缺少有效的 control 许可，未发送。', isError: true, truncated: false }
    }
    let call: ResolvedHttpCall
    try {
      call = tooling.buildHttp(input.toolName, input.arguments, input.scope.subjectId, input.runId)
    } catch {
      return { kind: 'failed', text: '业务工具请求映射失败。', isError: true, truncated: false }
    }
    if (call.bindingRevision !== input.bindingRevision || call.target !== definition.target) {
      return { kind: 'failed', text: '业务工具请求修订漂移，未发送。', isError: true, truncated: false }
    }
    const outboundPermission = permissionFor({
      permissionRef: controlPermission.permissionRef,
      scope: input.scope,
      purpose: 'business-read',
      target: call.target,
      requestDigest: controlPermission.requestDigest,
      attemptId: input.attemptId,
      validUntil: controlPermission.validUntil,
    })
    const preSendCheck = async (): Promise<boolean> => {
      try {
        if (input.isCurrent === undefined || input.isCurrent() !== true) return false
        if (input.checkCurrent !== undefined && !(await input.checkCurrent())) return false
        return clock.now() < controlPermission.validUntil
      } catch {
        return false
      }
    }
    const readCredential = await options.attemptCredentials?.acquire({
      scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
      runId: input.runId as never,
      purpose: 'business-read',
      attemptId: input.attemptId as never,
      operationId: input.operationId as never,
    })
    if (readCredential?.kind === 'deferred') {
      return { kind: 'failed', text: '业务凭据不可用，未发送。', isError: true, truncated: false }
    }
    let exchange: ControlledHttpExchange
    try {
      try {
        exchange = await sendResolved({
          call,
          permission: outboundPermission,
          authorizationContext: { operationId: input.operationId, runId: input.runId },
          preSendCheck,
        })
      } catch (error) {
        const outbound = error instanceof OutboundHttpError ? error.outbound : false
        return {
          kind: outbound ? 'unknown' : 'failed',
          text: outbound ? '业务读请求结果不明。' : '业务读请求未发送。',
          isError: true,
          truncated: false,
        }
      }
      if (exchange.status === 401 || exchange.status === 403) {
        recordRejected({
          scope: input.scope,
          runId: input.runId,
          purpose: 'business-read',
          attemptId: input.attemptId,
          operationId: input.operationId,
        })
      }
    } finally {
      if (readCredential?.kind === 'ready') readCredential.release()
    }
    const evaluation = evaluateResponse(call, exchange)
    if (!evaluation.ok) return { kind: 'failed', text: `业务读失败：${evaluation.text}`, isError: true, truncated: false }
    return { kind: 'succeeded', text: evaluation.text, isError: false, truncated: false }
  }

  const confirmedWrite: ConfirmedWritePort = {
    async dispatch(request): Promise<OutboundReceipt> {
      const permission = request.permission
      const qualification = request.dispatchQualification
      if (permission.purpose !== 'confirmed-write') throw new Error('confirmed write purpose mismatch')
      if (qualification.qualificationConsumed !== true) throw new Error('write dispatch qualification is not consumed')
      ensureNotSettled(qualification)
      if (!nonEmpty(permission.dispatchId) || permission.dispatchId !== qualification.dispatchId) throw new Error('write dispatch id mismatch')
      if (!sameScope(permission.scope, qualification.scope)) throw new Error('write dispatch scope mismatch')
      if (permission.permissionRef !== qualification.permissionRef) throw new Error('write dispatch permission mismatch')
      if (permission.target !== qualification.actualTarget) throw new Error('write dispatch target mismatch')
      if (permission.requestDigest !== qualification.requestDigest || request.payloadDigest !== qualification.requestDigest) {
        throw new Error('write dispatch digest mismatch')
      }
      if (permission.approval === undefined || !sameApproval(permission.approval, qualification.approval)) {
        throw new Error('write dispatch approval mismatch')
      }
      const now = clock.now()
      if (now >= permission.validUntil || now >= qualification.approval.approvalDeadline) throw new Error('write dispatch permission expired')
      const state = await readRunState(permission.scope, qualification.runId)
      const call = callOf(state, qualification.operationId)
      if (
        call.toolName !== qualification.actualAction ||
        call.capabilityRevision !== qualification.capabilityRevision ||
        call.bindingRevision !== qualification.bindingRevision
      ) {
        throw new Error('write dispatch call binding mismatch')
      }
      if (call.dispatchId !== undefined && call.dispatchId !== qualification.dispatchId) throw new Error('write dispatch call id mismatch')
      if (call.approval === undefined || !sameApproval(call.approval, permission.approval)) throw new Error('write dispatch call approval mismatch')
      if (call.argsDigest !== undefined && call.argsDigest !== qualification.requestDigest) throw new Error('write dispatch call args digest mismatch')
      const tool = tooling.toolFor(call.toolName)
      if (tool === undefined || !isWriteKind(tool.manifest.kind)) throw new Error('confirmed write tool is not a registered write capability')
      const definition = tooling.definitionFor(call.toolName)
      if (
        definition === undefined ||
        definition.capabilityRevision !== call.capabilityRevision ||
        definition.bindingRevision !== qualification.bindingRevision ||
        tool.manifest.version !== qualification.capabilityRevision
      ) {
        throw new Error('confirmed write definition revision mismatch')
      }
      const args = parseArgs(call)
      const secret = call.secretInput
      const secretIdentity =
        secret?.generation === undefined
          ? undefined
          : {
              scope: permission.scope,
              runId: qualification.runId,
              operationId: qualification.operationId,
              inputRevision: call.inputRevision,
              paths: secret.paths,
              generation: secret.generation,
            }
      if (
        secret !== undefined &&
        (secretIdentity === undefined ||
          call.inputRevision !== qualification.inputRevision ||
          lifecycle.digestSecretInput?.(
            {
              ...secretIdentity,
              action: qualification.actualAction,
              target: qualification.actualTarget,
              capabilityRevision: qualification.capabilityRevision,
              bindingRevision: qualification.bindingRevision,
            },
            args
          ) !== qualification.requestDigest)
      ) {
        throw new Error('secret input dispatch binding mismatch')
      }
      const resolved = tooling.buildHttp(call.toolName, args, permission.scope.subjectId, qualification.runId)
      if (resolved.target !== qualification.actualTarget) throw new Error('write dispatch resolved target mismatch')
      if (resolved.bindingRevision !== qualification.bindingRevision) throw new Error('write dispatch resolved binding revision mismatch')
      const writeCredential = await options.attemptCredentials?.acquire({
        scope: permission.scope,
        runId: qualification.runId,
        purpose: 'confirmed-write',
        attemptId: permission.attemptId,
        ...(permission.dispatchId === undefined ? {} : { dispatchId: permission.dispatchId }),
        operationId: qualification.operationId,
      })
      if (writeCredential?.kind === 'deferred') {
        throw new OutboundHttpError('credential-unavailable', '业务凭据不可用，未发送。', { outbound: false })
      }
      let exchange: ControlledHttpExchange
      try {
        let bodyOverride: Record<string, unknown> | undefined
        if (secretIdentity !== undefined) {
          const policy = secretInputPolicy(tool)
          const values = options.formSecrets?.pinnedValues(secretIdentity, permission.attemptId)
          if (
            policy === undefined ||
            values === undefined ||
            JSON.stringify(policy.paths) !== JSON.stringify(secretIdentity.paths) ||
            resolved.body === undefined ||
            resolved.body === null ||
            typeof resolved.body !== 'object' ||
            Array.isArray(resolved.body)
          ) {
            throw new Error('secret input pin unavailable')
          }
          bodyOverride = { ...resolved.body }
          for (const { path, bodyKey } of policy.selectors) bodyOverride[bodyKey] = values[path]
        }
        exchange = await sendResolved({
          call: resolved,
          ...(bodyOverride === undefined ? {} : { bodyOverride }),
          permission,
          authorizationContext: { operationId: qualification.operationId, runId: qualification.runId },
          preSendCheck: () =>
            clock.now() < permission.validUntil &&
            clock.now() < qualification.approval.approvalDeadline &&
            (secretIdentity === undefined || options.formSecrets?.pinnedValues(secretIdentity, permission.attemptId) !== undefined),
        })
        if (exchange.status === 401 || exchange.status === 403) {
          recordRejected({
            scope: permission.scope,
            runId: qualification.runId,
            purpose: 'confirmed-write',
            attemptId: permission.attemptId,
            ...(permission.dispatchId === undefined ? {} : { dispatchId: permission.dispatchId }),
            operationId: qualification.operationId,
          })
        }
      } finally {
        if (writeCredential?.kind === 'ready') writeCredential.release()
      }
      const evaluation = evaluateResponse(resolved, exchange)
      if (!evaluation.ok) throw new Error(secret === undefined ? `confirmed write not successful: ${evaluation.text}` : 'confirmed write not successful')
      if (secret !== undefined) return { requestDigest: permission.requestDigest, attemptId: permission.attemptId, receivedAt: exchange.receivedAt }
      return {
        requestDigest: permission.requestDigest,
        attemptId: permission.attemptId,
        receivedAt: exchange.receivedAt,
        responseDigest: exchange.responseDigest,
        evidenceRef: exchange.evidenceRef,
      }
    },
  }

  const boundRead: BoundReadPort = {
    async readBound(request): Promise<OutboundReceipt> {
      const permission = request.permission
      if (permission.purpose !== 'bound-read') throw new Error('bound read purpose mismatch')
      if (!nonEmpty(permission.dispatchId)) throw new Error('bound read dispatch id missing')
      if (permission.requestDigest !== request.payloadDigest) throw new Error('bound read digest mismatch')
      const pending = options.pendingVerification(permission.dispatchId)
      if (pending === undefined) throw new Error('bound read pending verification context missing')
      if (
        pending.operationId !== request.originalOperationId ||
        pending.scope.subjectId !== permission.scope.subjectId ||
        pending.scope.domainId !== permission.scope.domainId
      ) {
        throw new Error('bound read pending verification mismatch')
      }
      if (pending.readCapabilityRef !== undefined && pending.readCapabilityRef !== request.readCapabilityRef) {
        throw new Error('bound read capability mismatch')
      }
      if (
        pending.verificationRevision === undefined ||
        pending.bindingRevision !== pending.verificationRevision ||
        pending.capabilityRevision.length === 0 ||
        pending.bindingRevision.length === 0
      ) {
        throw new Error('bound read verification revision missing')
      }
      if (
        permission.requestDigest !==
        localControlDigest({
          operationId: request.originalOperationId,
          dispatchId: permission.dispatchId,
          verificationRevision: pending.verificationRevision,
        })
      ) {
        throw new Error('bound read control request digest mismatch')
      }
      const now = clock.now()
      if (!Number.isSafeInteger(permission.validUntil) || now >= permission.validUntil) throw new Error('bound read permission expired')
      const state = await readRunState(pending.scope, pending.runId)
      const call = callOf(state, request.originalOperationId)
      if (call.capabilityRevision !== pending.capabilityRevision || call.bindingRevision !== pending.bindingRevision) {
        throw new Error('bound read call revision mismatch')
      }
      const definition = tooling.definitionFor(call.toolName)
      if (
        definition === undefined ||
        definition.capabilityRevision !== pending.capabilityRevision ||
        definition.bindingRevision !== pending.verificationRevision
      ) {
        throw new Error('bound read current definition revision mismatch')
      }
      const tool = tooling.toolFor(call.toolName)
      if (tool === undefined || !isWriteKind(tool.manifest.kind)) throw new Error('bound read original operation is not a registered write capability')
      if (bindingRevisionOf(tool.binding) !== pending.verificationRevision) throw new Error('bound read write binding revision mismatch')
      if (tool.binding.verify === undefined || tool.binding.verify.tool !== request.readCapabilityRef) {
        throw new Error('bound read is not the declared verify capability')
      }
      const args = parseArgs(call)
      const verifyCall = tooling.buildVerifyHttp(call.toolName, request.readCapabilityRef, args, permission.scope.subjectId, pending.runId)
      const readPermission = permissionFor({
        permissionRef: permission.permissionRef,
        scope: permission.scope,
        purpose: 'bound-read',
        target: verifyCall.target,
        requestDigest: permission.requestDigest,
        attemptId: permission.attemptId,
        dispatchId: permission.dispatchId,
        validUntil: permission.validUntil,
      })
      const verifyCredential = await options.attemptCredentials?.acquire({
        scope: permission.scope,
        runId: pending.runId,
        purpose: 'bound-read',
        attemptId: permission.attemptId,
        ...(permission.dispatchId === undefined ? {} : { dispatchId: permission.dispatchId }),
        operationId: request.originalOperationId,
      })
      if (verifyCredential?.kind === 'deferred') {
        throw new Error('bound read credential unavailable')
      }
      let exchange: ControlledHttpExchange
      try {
        exchange = await sendResolved({
          call: verifyCall,
          permission: readPermission,
          authorizationContext: { operationId: request.originalOperationId, runId: pending.runId },
          preSendCheck: () => clock.now() < permission.validUntil,
        })
        if (exchange.status === 401 || exchange.status === 403) {
          recordRejected({
            scope: permission.scope,
            runId: pending.runId,
            purpose: 'bound-read',
            attemptId: permission.attemptId,
            ...(permission.dispatchId === undefined ? {} : { dispatchId: permission.dispatchId }),
            operationId: request.originalOperationId,
          })
        }
      } finally {
        if (verifyCredential?.kind === 'ready') verifyCredential.release()
      }
      if (exchange.status < 200 || exchange.status >= 300 || !safeAssertion(exchange.data, verifyCall.expect)) {
        throw new Error('bound read verification assertion failed')
      }
      return {
        requestDigest: request.payloadDigest,
        attemptId: permission.attemptId,
        receivedAt: exchange.receivedAt,
        ...(call.secretInput === undefined
          ? { responseDigest: exchange.responseDigest, evidenceRef: exchange.evidenceRef }
          : {
              responseDigest: sha256Text(JSON.stringify(['bound-read', 'matched', exchange.status, pending.verificationRevision])),
              evidenceRef: 'bound-read:matched',
            }),
        attribution: {
          operationId: request.originalOperationId,
          dispatchId: permission.dispatchId,
          target: permission.target,
          requestDigest: request.payloadDigest,
        },
      }
    },
  }

  const businessRead: BusinessReadPort = {
    async read(request): Promise<OutboundReceipt> {
      const permission = request.permission
      if (permission.purpose !== 'business-read') throw new Error('business read purpose mismatch')
      if (permission.requestDigest !== request.payloadDigest) throw new Error('business read digest mismatch')
      if (clock.now() >= permission.validUntil) throw new Error('business read permission expired')
      const match = /^([A-Z]+)\s+(\/\S*)$/.exec(permission.target)
      if (match === null) throw new OutboundHttpError('target-mismatch', 'business read target must be METHOD /path')
      const fakeBinding = {
        request: { method: match[1] as never, path: match[2]! },
        tool: 'business-read',
      } as never
      const resolved: ResolvedHttpCall = {
        toolName: 'business-read',
        method: match[1]!,
        path: match[2]!,
        timeoutMs: 10_000,
        target: permission.target,
        binding: fakeBinding,
        manifest: {} as never,
        bindingRevision: '',
      }
      const exchange = await sendResolved({ call: resolved, permission })
      if (exchange.status < 200 || exchange.status >= 300) throw new Error(`business read failed with HTTP ${exchange.status}`)
      return {
        requestDigest: request.payloadDigest,
        attemptId: permission.attemptId,
        receivedAt: exchange.receivedAt,
        responseDigest: exchange.responseDigest,
        evidenceRef: exchange.evidenceRef,
      }
    },
  }

  return { operationExecutor: { execute: executeOperation }, confirmedWrite, boundRead, businessRead }
}

export function pendingContextFromFact(scope: TrustedScope, fact: PendingVerificationFact): PendingVerificationContext {
  return {
    scope: { subjectId: scope.subjectId, domainId: scope.domainId },
    runId: fact.runId,
    operationId: fact.operationId,
    dispatchId: fact.dispatchId,
    capabilityRevision: fact.capabilityRevision,
    bindingRevision: fact.bindingRevision,
    readCapabilityRef: fact.readCapabilityRef,
    verificationRevision: fact.verificationRevision,
  }
}
