import { safeAssertion, type Assertion } from '@eosway/lodestar-core'
import { isWriteKind, type ErrorCode, type ToolKind } from '@eosway/lodestar-spec'

import type { BusinessFailureDeclaration } from '@eosway/lodestar-capset'
import { isUiToolKind } from '../exec/ui.js'

/**
 * E1 / E7 / R-c 分发分类：写操作只有在命中声明的明确业务失败证据时才可 `failed(outbound:true)`；
 * 其余已出站写失败一律 `unknown(outbound:true)`，未出站走 `not_dispatched(outbound:false)`。
 * 读操作无副作用，已出站失败仍按确定失败分类（不进入写保护 unknown 分支）。
 * UI 三 kind 不出站：成功 basis 为 `frontend_dispatched`，任何失败（即使 evidence 标了 outbound）
 * 都必须落 `not_dispatched(outbound:false)`，绝不进入 read_failure / unknown。
 */

export type BusinessFailureDeclarationProblem =
  | 'not_object'
  | 'empty'
  | 'unknown_key'
  | 'invalid_http_statuses'
  | 'invalid_status_type'
  | 'out_of_range_status'
  | 'forbidden_status'
  | 'duplicate_status'
  | 'invalid_when'

const DECLARATION_KEYS = new Set(['httpStatuses', 'when'])
const ASSERTION_KEYS = new Set(['$schema', 'path', 'equals', 'allEquals', 'in', 'notEmpty', 'empty', 'gte', 'lte'])
const FORBIDDEN_BUSINESS_FAILURE_STATUSES = new Set([401, 403, 408, 429])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value) as unknown
  return proto === Object.prototype || proto === null
}

function assertionShapeProblem(value: unknown): boolean {
  if (!isPlainRecord(value)) return true
  for (const key of Object.keys(value)) {
    if (!ASSERTION_KEYS.has(key)) return true
  }
  if (typeof value.path !== 'string' || !/^\$\./.test(value.path)) return true
  if (value.in !== undefined && !Array.isArray(value.in)) return true
  if (value.notEmpty !== undefined && typeof value.notEmpty !== 'boolean') return true
  if (value.empty !== undefined && typeof value.empty !== 'boolean') return true
  if (value.gte !== undefined && (typeof value.gte !== 'number' || !Number.isFinite(value.gte))) return true
  if (value.lte !== undefined && (typeof value.lte !== 'number' || !Number.isFinite(value.lte))) return true
  if (value.$schema !== undefined && typeof value.$schema !== 'string') return true
  return false
}

/**
 * 与 `binding.schema.json#/properties/request/properties/businessFailure` 同口径的装载期校验。
 * 返回 `undefined` 表示声明合法；非法声明必须拒绝，不得悄悄当成有效证据。
 */
export function businessFailureDeclarationProblem(value: unknown): BusinessFailureDeclarationProblem | undefined {
  if (value === undefined) return undefined
  if (!isPlainRecord(value)) return 'not_object'
  const keys = Object.keys(value)
  if (keys.length === 0) return 'empty'
  for (const key of keys) {
    if (!DECLARATION_KEYS.has(key)) return 'unknown_key'
  }
  if (value.httpStatuses !== undefined) {
    if (!Array.isArray(value.httpStatuses) || value.httpStatuses.length === 0) return 'invalid_http_statuses'
    const seen = new Set<number>()
    for (const status of value.httpStatuses) {
      if (typeof status !== 'number' || !Number.isInteger(status)) return 'invalid_status_type'
      if (status < 400 || status > 499) return 'out_of_range_status'
      if (FORBIDDEN_BUSINESS_FAILURE_STATUSES.has(status)) return 'forbidden_status'
      if (seen.has(status)) return 'duplicate_status'
      seen.add(status)
    }
  }
  if (value.when !== undefined && assertionShapeProblem(value.when)) return 'invalid_when'
  return undefined
}

export type DispatchUnknownReason = 'transport_lost' | 'recovery_unconfirmed' | 'response_unverifiable'

/** 宿主分发器在 `runTool` 失败后必须提供的原始观测；不能用审计里的映射后 httpStatus 代替。 */
export interface ToolFailureEvidence {
  /** 是否已跨出站边界。false = 确定性未出站（本地拒绝/传输层确定未送达）。 */
  readonly outbound: boolean
  readonly code: ErrorCode
  readonly reason: string
  /** 传输层收到的原始 HTTP 响应；bodyIsJson 表示响应体是否为合法 JSON（不是 content-type）。 */
  readonly response?: {
    readonly status: number
    readonly bodyIsJson: boolean
    readonly data?: unknown
  }
  /** 已出站写失败时的结果不明原因；缺省按是否收到响应推导。 */
  readonly unknownReason?: DispatchUnknownReason
}

export type ToolDispatchClassificationInput =
  | {
      readonly toolKind: ToolKind
      readonly businessFailure?: BusinessFailureDeclaration
      readonly result: { readonly ok: true }
    }
  | {
      readonly toolKind: ToolKind
      readonly businessFailure?: BusinessFailureDeclaration
      readonly result: { readonly ok: false; readonly code: ErrorCode; readonly reason: string }
      readonly evidence: ToolFailureEvidence
    }

export type ToolDispatchClassification =
  | { readonly outcome: 'succeeded'; readonly outbound: true; readonly basis: 'tool_success' | 'frontend_dispatched' }
  | {
      readonly outcome: 'failed'
      readonly outbound: true
      readonly basis: 'business_failure_status' | 'business_failure_when' | 'read_failure'
      readonly code?: ErrorCode
      readonly reason?: string
      readonly httpStatus?: number
    }
  | { readonly outcome: 'unknown'; readonly outbound: true; readonly reason: DispatchUnknownReason }
  | { readonly outcome: 'not_dispatched'; readonly outbound: false; readonly code: ErrorCode; readonly reason: string }

/**
 * 表驱动分类（纯函数）。非法 `businessFailure` 声明绝不产生业务失败证据，按缺省安全规则落到
 * `unknown(outbound:true)`；装载/校验期应由 `businessFailureDeclarationProblem` 与 binding schema 拒绝。
 */
export function classifyToolDispatchOutcome(input: ToolDispatchClassificationInput): ToolDispatchClassification {
  if (input.result.ok) {
    return {
      outcome: 'succeeded',
      outbound: true,
      basis: isUiToolKind(input.toolKind) ? 'frontend_dispatched' : 'tool_success',
    }
  }

  const evidence = (input as Extract<ToolDispatchClassificationInput, { result: { ok: false } }>).evidence
  if (isUiToolKind(input.toolKind)) {
    return { outcome: 'not_dispatched', outbound: false, code: evidence.code, reason: evidence.reason }
  }
  if (!evidence.outbound) {
    return { outcome: 'not_dispatched', outbound: false, code: evidence.code, reason: evidence.reason }
  }

  if (!isWriteKind(input.toolKind)) {
    return {
      outcome: 'failed',
      outbound: true,
      basis: 'read_failure',
      code: evidence.code,
      reason: evidence.reason,
      ...(evidence.response === undefined ? {} : { httpStatus: evidence.response.status }),
    }
  }

  const declaration = input.businessFailure
  if (declaration !== undefined && businessFailureDeclarationProblem(declaration) === undefined && evidence.response !== undefined) {
    const response = evidence.response
    if (declaration.httpStatuses?.includes(response.status) === true) {
      return {
        outcome: 'failed',
        outbound: true,
        basis: 'business_failure_status',
        code: evidence.code,
        reason: evidence.reason,
        httpStatus: response.status,
      }
    }
    if (
      response.status >= 200 &&
      response.status < 300 &&
      response.bodyIsJson &&
      declaration.when !== undefined &&
      safeAssertion(response.data, declaration.when as Assertion)
    ) {
      return {
        outcome: 'failed',
        outbound: true,
        basis: 'business_failure_when',
        code: evidence.code,
        reason: evidence.reason,
        httpStatus: response.status,
      }
    }
  }

  const reason: DispatchUnknownReason = evidence.unknownReason ?? (evidence.response === undefined ? 'transport_lost' : 'response_unverifiable')
  return { outcome: 'unknown', outbound: true, reason }
}
