import type { DecisionAction, OperationStatus, RunStatus, WaitKind, WaitStatus } from '@eosway/lodestar-spec'

import { confirmationExpiry, confirmationSecretProblem } from '../confirmation.js'
import type { OperationDispatchRequest } from '../driver/agent-slice.js'
import {
  OPERATION_PROOF_VERSION,
  readOperationProofExpiry,
  signOperationProof,
  verifyOperationProof,
  type OperationProofBinding,
  type OperationProofToken,
} from './proof.js'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
/** 持久记录的只读结构子集（与 spec OperationView / DecisionView / WaitView / RunView 结构兼容）。 */
export interface GovernanceOperationRecord {
  readonly id: string
  readonly runId: string
  readonly status: OperationStatus
  readonly inputVersion: number
  readonly decisionId?: string
  readonly decisionActorId?: string
  readonly waitId?: string
}

export interface GovernanceDecisionRecord {
  readonly id: string
  readonly waitId: string
  readonly operationId: string
  readonly inputVersion: number
  readonly action: DecisionAction
  readonly actorId: string
  readonly decidedAt: string
}

export interface GovernanceWaitRecord {
  readonly id: string
  readonly runId: string
  readonly operationId: string
  readonly kind: WaitKind
  readonly status: WaitStatus
  readonly inputVersion: number
  readonly expiresAt: string
  readonly decisionId?: string
}

export interface GovernanceRunRecord {
  readonly id: string
  readonly status: RunStatus
  /**
   * 持久 RunView.cancelRequestedAt（取消请求被接受后置位；可能领先于 status 变为 cancelled）。
   * W3b 必须把持久 run 的该字段原样传入；非空即拒绝 proof 签发与校验。
   */
  readonly cancelRequestedAt?: string
}

/** 宿主从持久表读出的记录快照 + 内部 argsDigest；不接受当前模型参数现算摘要替代。 */
export interface ApprovedOperationRecords {
  readonly operation: GovernanceOperationRecord
  readonly decision: GovernanceDecisionRecord
  readonly wait: GovernanceWaitRecord
  readonly run: GovernanceRunRecord
  /** 持久 Operation 的内部 args_digest 列（confirmationArgsDigest 同源 SHA-256 hex）。 */
  readonly argsDigest: string
}

export type OperationProofEligibilityDenial =
  | 'run_mismatch'
  | 'run_cancelled'
  | 'run_terminal'
  | 'decision_not_approve'
  | 'decision_wait_mismatch'
  | 'decision_operation_mismatch'
  | 'operation_decision_mismatch'
  | 'operation_actor_mismatch'
  | 'decision_input_version_mismatch'
  | 'wait_operation_mismatch'
  | 'wait_not_approval'
  | 'wait_not_approved'
  | 'wait_cancelled'
  | 'wait_expired'
  | 'wait_input_version_mismatch'
  | 'operation_not_ready'
  | 'invalid_args_digest'

/**
 * 批准后的执行资格纯判定（D.3 / E5）：只用持久记录，不看步号、Agent 生命周期、工具名同参等价。
 * 正常返回 `undefined`；否则返回具体拒绝码。过期/取消后的批准在此被拒，拿不到 proof。
 */
export function approvedOperationEligibilityProblem(records: ApprovedOperationRecords, nowMs: number): OperationProofEligibilityDenial | undefined {
  const { operation, decision, wait, run, argsDigest } = records
  if (!Number.isFinite(nowMs) || nowMs < 0) return 'wait_expired'
  if (run.id !== operation.runId || wait.runId !== operation.runId) return 'run_mismatch'
  // 取消请求一旦被接受（cancelRequestedAt 置位）或 run 已进入 cancelled，立即失去资格——
  // 即使 status 仍停留在 queued/running/waiting（评审 60：取消接受后不得批准/恢复/签发或校验 proof）。
  if (run.cancelRequestedAt !== undefined && run.cancelRequestedAt !== '') return 'run_cancelled'
  if (run.status === 'cancelled') return 'run_cancelled'
  if (run.status !== 'running') return 'run_terminal'
  if (decision.action !== 'approve') return 'decision_not_approve'
  if (decision.waitId !== wait.id) return 'decision_wait_mismatch'
  if (decision.operationId !== operation.id) return 'decision_operation_mismatch'
  if (operation.decisionId !== decision.id) return 'operation_decision_mismatch'
  if (operation.decisionActorId !== undefined && operation.decisionActorId !== decision.actorId) {
    return 'operation_actor_mismatch'
  }
  if (decision.actorId.length === 0) return 'operation_actor_mismatch'
  if (decision.inputVersion !== operation.inputVersion) return 'decision_input_version_mismatch'
  if (wait.operationId !== operation.id) return 'wait_operation_mismatch'
  if (wait.kind !== 'approval') return 'wait_not_approval'
  if (wait.status === 'cancelled') return 'wait_cancelled'
  if (wait.status === 'expired') return 'wait_expired'
  if (wait.status !== 'approved') return 'wait_not_approved'
  if (wait.decisionId !== decision.id) return 'decision_wait_mismatch'
  if (wait.inputVersion !== operation.inputVersion) return 'wait_input_version_mismatch'
  const expiresAtMs = Date.parse(wait.expiresAt)
  if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) return 'wait_expired'
  if (operation.status !== 'ready') return 'operation_not_ready'
  if (!SHA256_HEX_RE.test(argsDigest)) return 'invalid_args_digest'
  return undefined
}

export type OperationProofIssuanceDenial = OperationProofEligibilityDenial | 'invalid_secret' | 'invalid_ttl' | 'invalid_clock'

export interface IssueOperationProofInput extends ApprovedOperationRecords {
  readonly secret: string
  readonly nowMs: number
  readonly ttlMinutes: number
}

export type OperationProofIssuanceResult =
  | { readonly ok: true; readonly binding: OperationProofBinding; readonly token: OperationProofToken }
  | { readonly ok: false; readonly reason: OperationProofIssuanceDenial }

/**
 * 为已登记批准决定、仍 ready 的同一 Operation 即时签发新 proof（D.3：不新建 run / 不调 hub.start）。
 * 纯函数：不写库；调用方须与持久状态读取/条件抢占用同一事务窗口，并自行用 claimOperation 保证一次投递资格。
 */
export function issueOperationProofForApprovedOperation(input: IssueOperationProofInput): OperationProofIssuanceResult {
  if (!Number.isFinite(input.nowMs) || input.nowMs < 0) return { ok: false, reason: 'invalid_clock' }
  const eligibility = approvedOperationEligibilityProblem(input, input.nowMs)
  if (eligibility !== undefined) return { ok: false, reason: eligibility }
  if (!Number.isSafeInteger(input.ttlMinutes) || input.ttlMinutes <= 0) return { ok: false, reason: 'invalid_ttl' }
  if (confirmationSecretProblem(input.secret) !== undefined) return { ok: false, reason: 'invalid_secret' }

  const binding: OperationProofBinding = {
    v: OPERATION_PROOF_VERSION,
    operationId: input.operation.id,
    inputVersion: input.operation.inputVersion,
    argsDigest: input.argsDigest,
    decisionId: input.decision.id,
    actorId: input.decision.actorId,
    exp: confirmationExpiry(input.nowMs, input.ttlMinutes),
  }
  return { ok: true, binding, token: signOperationProof(binding, input.secret) }
}

export type OperationDispatchQualificationDenial =
  | OperationProofEligibilityDenial
  | 'request_operation_mismatch'
  | 'request_version_mismatch'
  | 'proof_required'
  | 'proof_malformed'
  | 'proof_signature'
  | 'proof_expired'
  | 'proof_binding'
  | 'proof_args'
  | 'invalid_secret'
  | 'invalid_clock'

export interface VerifyOperationProofForDispatchInput extends ApprovedOperationRecords {
  readonly request: OperationDispatchRequest
  readonly token: OperationProofToken | undefined
  readonly secret: string
  readonly nowMs: number
}

export type OperationDispatchQualificationResult =
  { readonly ok: true; readonly binding: OperationProofBinding } | { readonly ok: false; readonly reason: OperationDispatchQualificationDenial }

/**
 * 宿主分发器投递前校验：请求双键必须逐字匹配持久 Operation；持久资格仍有效；v2 proof 通过验签、
 * 过期、绑定与 argsDigest 校验。operation.status 必须仍为 ready（首次投递须原子 claim，
 * 第二次投递时 status 已非 ready → operation_not_ready，保证同一 Operation 一次投递资格）。
 */
export function verifyOperationProofForDispatch(input: VerifyOperationProofForDispatchInput): OperationDispatchQualificationResult {
  if (!Number.isFinite(input.nowMs) || input.nowMs < 0) return { ok: false, reason: 'invalid_clock' }
  const eligibility = approvedOperationEligibilityProblem(input, input.nowMs)
  if (eligibility !== undefined) return { ok: false, reason: eligibility }
  if (input.request.operationId !== input.operation.id) return { ok: false, reason: 'request_operation_mismatch' }
  if (input.request.inputVersion !== input.operation.inputVersion) return { ok: false, reason: 'request_version_mismatch' }
  if (input.token === undefined || input.token.length === 0) return { ok: false, reason: 'proof_required' }
  if (confirmationSecretProblem(input.secret) !== undefined) return { ok: false, reason: 'invalid_secret' }

  const exp = readOperationProofExpiry(input.token)
  if (exp === undefined) return { ok: false, reason: 'proof_malformed' }
  const expected: OperationProofBinding = {
    v: OPERATION_PROOF_VERSION,
    operationId: input.operation.id,
    inputVersion: input.operation.inputVersion,
    argsDigest: input.argsDigest,
    decisionId: input.decision.id,
    actorId: input.decision.actorId,
    exp,
  }
  const verdict = verifyOperationProof(input.token, expected, input.secret, Math.floor(input.nowMs / 60_000))
  if (!verdict.ok) return { ok: false, reason: `proof_${verdict.reason}` }
  return { ok: true, binding: expected }
}
