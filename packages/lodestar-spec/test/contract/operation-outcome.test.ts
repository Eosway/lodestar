import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const AT = '2026-12-17T15:00:00.000Z'

/** 键是否存在（含可选键）；若期望 absent 而实际存在，`const x: false = ...` 会在 tsc 阶段报错。 */
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false

/** 结构相等（含可选性）；类型漂移时 `const x: true = ...` 编译失败。 */
type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false

const operation: spec.OperationView = {
  id: 'op_1',
  runId: 'run_1',
  toolName: 'alarm.close',
  toolKind: 'business.command',
  riskLevel: 'R2',
  status: 'awaiting_approval',
  inputVersion: 1,
  argsSummary: { alarmId: 'A1' },
  createdAt: AT,
  updatedAt: AT,
  waitId: 'wait_1',
}

describe('OperationOutcome / OperationView DTOs', () => {
  it('persists all six outcome kinds as a discriminated union keyed by kind', () => {
    const outcomes: readonly spec.OperationOutcome[] = [
      { kind: 'succeeded', outbound: true, auditId: 'aud_1', result: { summary: 'ok', elapsedMs: 12, waitMs: 0 } },
      { kind: 'failed', outbound: true, code: 'PRECONDITION_FAILED', reason: 'business_rejected', retryable: false, auditId: 'aud_2' },
      { kind: 'failed', outbound: false, code: 'INVALID_ARGUMENTS', reason: 'precheck_failed', retryable: false },
      { kind: 'rejected', outbound: false, decisionId: 'dec_1' },
      { kind: 'expired', outbound: false, waitId: 'wait_2' },
      { kind: 'cancelled', outbound: false },
      { kind: 'unknown', outbound: true, reason: 'transport_lost', auditId: 'aud_3' },
    ]
    expect(outcomes.map((o) => o.kind)).toEqual(['succeeded', 'failed', 'failed', 'rejected', 'expired', 'cancelled', 'unknown'])
    expect(outcomes.filter((o) => o.kind === 'unknown')).toHaveLength(1)
  })

  it('outbound literals per arm: failed is boolean (persistent), succeeded/unknown true, rejected/expired/cancelled false', () => {
    const failedOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'failed' }>['outbound'], boolean> = true
    const succeededOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'succeeded' }>['outbound'], true> = true
    const unknownOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'unknown' }>['outbound'], true> = true
    const rejectedOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'rejected' }>['outbound'], false> = true
    const expiredOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'expired' }>['outbound'], false> = true
    const cancelledOutbound: Equal<Extract<spec.OperationOutcome, { kind: 'cancelled' }>['outbound'], false> = true
    expect([failedOutbound, succeededOutbound, unknownOutbound, rejectedOutbound, expiredOutbound, cancelledOutbound]).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
    ])
  })

  it('type-level: unknown never degrades into a failed-shaped outcome and only allows its three reasons', () => {
    // @ts-expect-error succeeded 臂必须 outbound:true
    const succeededOffline: spec.OperationOutcome = { kind: 'succeeded', outbound: false }
    // @ts-expect-error unknown 臂必须 outbound:true
    const unknownOffline: spec.OperationOutcome = { kind: 'unknown', outbound: false, reason: 'transport_lost' }
    // @ts-expect-error unknown 的 reason 只有 transport_lost/recovery_unconfirmed/response_unverifiable
    const unknownBadReason: spec.OperationOutcome = { kind: 'unknown', outbound: true, reason: 'business_rejected' }
    // @ts-expect-error failed 臂必须有 code/reason/retryable，不能只写 outbound
    const failedSkeleton: spec.OperationOutcome = { kind: 'failed', outbound: true }
    // 持久 failed 臂不接受 unknown 专用的任何 reason 键
    const failedAsUnknown: spec.OperationOutcome = {
      kind: 'failed',
      outbound: true,
      code: 'OPERATION_OUTCOME_UNKNOWN',
      reason: 'x',
      retryable: false,
      // @ts-expect-error unknown 臂的 reason 键结构不是 failed 臂的合法字段
      unknownReason: 'transport_lost',
    }
    expect([succeededOffline.kind, unknownOffline.kind, unknownBadReason.kind, failedSkeleton.kind, failedAsUnknown.kind]).toEqual([
      'succeeded',
      'unknown',
      'unknown',
      'failed',
      'failed',
    ])
  })

  it('OperationView carries waitId/decisionId/outcome optionally and unknown outcome is present when status is unknown', () => {
    const awaiting = operation
    expect(Object.hasOwn(awaiting, 'outcome')).toBe(false)
    const unknownOp: spec.OperationView = {
      ...awaiting,
      status: 'unknown',
      outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed', auditId: 'aud_9' },
    }
    expect(unknownOp.status).toBe('unknown')
    expect(unknownOp.outcome?.kind).toBe('unknown')
    const succeededOp: spec.OperationView = {
      id: 'op_2',
      runId: 'run_1',
      toolName: 'alarm.query',
      toolKind: 'business.query',
      status: 'succeeded',
      inputVersion: 1,
      createdAt: AT,
      updatedAt: AT,
      outcome: { kind: 'succeeded', outbound: true, result: { summary: 'ok' } },
    }
    // 未知工具缺 riskLevel 键（不是填 R0）
    expect(Object.hasOwn(succeededOp, 'riskLevel')).toBe(false)
    expect(succeededOp.outcome?.kind).toBe('succeeded')
    // @ts-expect-error riskLevel 只能是 spec RISK_LEVELS 五值
    const badRisk: spec.OperationView = { ...awaiting, riskLevel: 'R9' }
    // @ts-expect-error outcome 判别键只能是六种 kind
    const badOutcome: spec.OperationView = { ...awaiting, outcome: { kind: 'done', outbound: true } }
    expect([badRisk.riskLevel, badOutcome.status]).toEqual(['R9', 'awaiting_approval'])
  })

  it('OperationView carries canonical toolCallId optionally and never exposes provider or attempt internals', () => {
    const withToolCallId: spec.OperationView = { ...operation, toolCallId: 'tc_0123456789abcdef' }
    expect(withToolCallId.toolCallId).toBe('tc_0123456789abcdef')
    const updated: spec.OperationUpdatedView = { operation: withToolCallId }
    expect(updated.operation.toolCallId).toBe('tc_0123456789abcdef')
    const hasToolCallId: HasKey<spec.OperationView, 'toolCallId'> = true
    const hasProviderToolCallId: HasKey<spec.OperationView, 'providerToolCallId'> = false
    const hasAttemptId: HasKey<spec.OperationView, 'attemptId'> = false
    expect([hasToolCallId, hasProviderToolCallId, hasAttemptId]).toEqual([true, false, false])
    const hostInternal: spec.OperationView = { ...operation }
    expect(Object.hasOwn(hostInternal, 'toolCallId')).toBe(false)
    // @ts-expect-error toolCallId 只接受 string
    const badToolCallId: spec.OperationView = { ...operation, toolCallId: 42 }
    // @ts-expect-error provider 原始 id 属内部字段，不进 OperationView
    const withProvider: spec.OperationView = { ...operation, providerToolCallId: 'call_1' }
    expect([badToolCallId.status, withProvider.status]).toEqual(['awaiting_approval', 'awaiting_approval'])
  })
})
