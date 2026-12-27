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
import { applyExtract } from '@eosway/lodestar-runtime'

import type { RealCapsetTooling, ResolvedHttpCall } from '../assembly/capset-resolver.js'
import { OutboundHttpError, type ControlledHttpEgress, type ControlledHttpExchange, sha256Canonical } from './http.js'

export interface PendingVerificationContext {
  readonly scope: TrustedScope
  readonly runId: string
  readonly operationId: OperationId
  readonly dispatchId: string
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

function successOf(exchange: ControlledHttpExchange, call: ResolvedHttpCall): boolean {
  if (exchange.status < 200 || exchange.status >= 300) return false
  if (call.successWhen !== undefined) return safeAssertion(exchange.data, call.successWhen)
  return true
}

function textOf(call: ResolvedHttpCall, exchange: ControlledHttpExchange): string {
  let projected: unknown = exchange.data
  if (call.extract !== undefined) {
    try {
      projected = applyExtract(call.extract, exchange.data)
    } catch {
      projected = exchange.data
    }
  }
  const text = typeof projected === 'string' ? projected : JSON.stringify(projected)
  return text.length > 0 ? text : 'ok'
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
    readonly permission: OutboundPermissionBinding
    readonly signal?: AbortSignal
  }): Promise<ControlledHttpExchange> => {
    if (input.permission.purpose !== 'bound-read' && input.call.target !== input.permission.target) {
      throw new OutboundHttpError('target-mismatch', '出站目标与许可不一致')
    }
    return egress.send({
      permission: input.permission,
      request: requestFor(input.permission, clock.now()),
      expectedTarget: input.call.target,
      http: {
        method: input.call.method,
        path: input.call.path,
        ...(input.call.query === undefined ? {} : { query: input.call.query }),
        ...(input.call.headers === undefined ? {} : { headers: input.call.headers }),
        ...(input.call.body === undefined ? {} : { body: input.call.body }),
        timeoutMs: input.call.timeoutMs,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
    })
  }

  const executeOperation: LifecycleOperationExecutor['execute'] = async (input) => {
    const tool = tooling.toolFor(input.toolName)
    if (tool === undefined) return { kind: 'failed', text: '业务工具未在能力集中注册。', isError: true, truncated: false }
    if (isWriteKind(tool.manifest.kind)) {
      return { kind: 'failed', text: '写类工具只能经受控确认派发执行。', isError: true, truncated: false }
    }
    const definition = tooling.definitionFor(input.toolName)
    if (definition === undefined) return { kind: 'failed', text: '业务工具定义缺失。', isError: true, truncated: false }
    let call: ResolvedHttpCall
    try {
      call = tooling.buildHttp(input.toolName, input.arguments, input.scope.subjectId)
    } catch {
      return { kind: 'failed', text: '业务工具请求映射失败。', isError: true, truncated: false }
    }
    const requestDigest = sha256Canonical({ toolName: input.toolName, arguments: input.arguments })
    const now = clock.now()
    const permission = permissionFor({
      permissionRef: `control-operation:${input.attemptId}`,
      scope: input.scope,
      purpose: 'business-read',
      target: definition.target ?? call.target,
      requestDigest,
      attemptId: input.attemptId,
      validUntil: now + 300_000,
    })
    let exchange: ControlledHttpExchange
    try {
      exchange = await sendResolved({ call, permission })
    } catch (error) {
      const outbound = error instanceof OutboundHttpError ? error.outbound : false
      return {
        kind: outbound ? 'unknown' : 'failed',
        text: outbound ? '业务读请求结果不明。' : '业务读请求未发送。',
        isError: true,
        truncated: false,
      }
    }
    if (!successOf(exchange, call)) {
      return { kind: 'failed', text: `业务读失败（HTTP ${exchange.status}）。`, isError: true, truncated: false }
    }
    return { kind: 'succeeded', text: textOf(call, exchange), isError: false, truncated: false }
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
      const args = parseArgs(call)
      const resolved = tooling.buildHttp(call.toolName, args, permission.scope.subjectId)
      if (resolved.target !== qualification.actualTarget) throw new Error('write dispatch resolved target mismatch')
      if (resolved.bindingRevision !== qualification.bindingRevision) throw new Error('write dispatch resolved binding revision mismatch')
      const exchange = await sendResolved({ call: resolved, permission })
      if (!successOf(exchange, resolved)) throw new Error(`confirmed write failed with HTTP ${exchange.status}`)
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
      const now = clock.now()
      if (!Number.isSafeInteger(permission.validUntil) || now >= permission.validUntil) throw new Error('bound read permission expired')
      const state = await readRunState(pending.scope, pending.runId)
      const call = callOf(state, request.originalOperationId)
      const tool = tooling.toolFor(call.toolName)
      if (tool === undefined || !isWriteKind(tool.manifest.kind)) throw new Error('bound read original operation is not a registered write capability')
      if (tool.binding.verify === undefined || tool.binding.verify.tool !== request.readCapabilityRef) {
        throw new Error('bound read is not the declared verify capability')
      }
      const args = parseArgs(call)
      const verifyCall = tooling.buildVerifyHttp(call.toolName, request.readCapabilityRef, args, permission.scope.subjectId)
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
      const exchange = await sendResolved({ call: verifyCall, permission: readPermission })
      if (exchange.status < 200 || exchange.status >= 300 || !safeAssertion(exchange.data, verifyCall.expect)) {
        throw new Error('bound read verification assertion failed')
      }
      return {
        requestDigest: request.payloadDigest,
        attemptId: permission.attemptId,
        receivedAt: exchange.receivedAt,
        responseDigest: exchange.responseDigest,
        evidenceRef: exchange.evidenceRef,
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
    readCapabilityRef: fact.readCapabilityRef,
    verificationRevision: fact.verificationRevision,
  }
}
