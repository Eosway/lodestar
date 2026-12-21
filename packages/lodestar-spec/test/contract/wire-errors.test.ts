import { describe, expect, it } from 'vitest'

import * as spec from '../../src/index.js'

const AT = '2026-12-17T15:00:00.000Z'

/** 键是否存在（含可选键）；若期望 absent 而实际存在，`const x: false = ...` 会在 tsc 阶段报错。 */
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false

/** 结构相等（含可选性）；类型漂移时 `const x: true = ...` 编译失败。 */
type Equal<A, B> = (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false

describe('HTTP DTOs and type-level wire-code list', () => {
  it('CancelRunResponse is {runId,accepted:true,cancelRequestedAt} with no seventh status', () => {
    const accepted: spec.CancelRunResponse = { runId: 'run_1', accepted: true, cancelRequestedAt: AT }
    expect(Object.keys(accepted).sort()).toEqual(['accepted', 'cancelRequestedAt', 'runId'])
    const statusKey: HasKey<spec.CancelRunResponse, 'status'> = false
    expect(statusKey).toBe(false)
    // @ts-expect-error 取消响应不得带 status:'cancelling'
    const withStatus: spec.CancelRunResponse = { ...accepted, status: 'cancelling' }
    // @ts-expect-error accepted 只能是字面量 true
    const rejectedAccepted: spec.CancelRunResponse = { runId: 'run_1', accepted: false, cancelRequestedAt: AT }
    // @ts-expect-error cancelRequestedAt 必在
    const missingTime: spec.CancelRunResponse = { runId: 'run_1', accepted: true }
    expect('status' in withStatus).toBe(true)
    expect((withStatus as unknown as Record<string, unknown>).status).toBe('cancelling')
    expect([rejectedAccepted.accepted, missingTime.accepted]).toEqual([false, true])
  })

  it('CreateRunRequest / CreateRunResponse are the N7 logical-run entry shapes', () => {
    const request: spec.CreateRunRequest = { input: '关闭报警', routes: [{ path: '/alarm', title: '报警' }], conversationId: 'conv_1' }
    const created: spec.CreateRunResponse = { runId: 'run_1', conversationId: 'conv_1' }
    const replayed: spec.CreateRunResponse = { runId: 'run_1', replayed: true }
    expect(request.input).toBe('关闭报警')
    expect(created.runId.startsWith('run_')).toBe(true)
    expect(replayed.replayed).toBe(true)
    // @ts-expect-error replayed 只能是字面量 true（幂等重放）
    const falseReplay: spec.CreateRunResponse = { runId: 'run_1', replayed: false }
    // @ts-expect-error CreateRunResponse 不再返回 resumedRunId
    const resumed: spec.CreateRunResponse = { runId: 'run_1', resumedRunId: 'run_1' }
    expect([falseReplay.replayed, resumed.runId]).toEqual([false, 'run_1'])
  })

  it('the nine new wire codes are a type-only list (no runtime wire table in spec)', () => {
    const code: spec.WaitWireErrorCode = 'idempotency_key_conflict'
    const codes: readonly spec.WaitWireErrorCode[] = [
      'wait_not_found',
      'wait_already_decided',
      'wait_already_submitted',
      'wait_expired',
      'wait_cancelled',
      'wait_kind_mismatch',
      'wait_input_version_conflict',
      'invalid_wait_input',
      'idempotency_key_conflict',
    ]
    expect(new Set(codes).size).toBe(9)
    expect(code).toBe('idempotency_key_conflict')
    // @ts-expect-error 复用码 run_finished 不在 9 个新码清单里
    const reused: spec.WaitWireErrorCode = 'run_finished'
    expect(reused).toBe('run_finished')
    expect(Object.keys(spec)).not.toContain('WIRE_ERROR_CODES')
    expect(Object.keys(spec)).not.toContain('WAIT_WIRE_ERROR_CODES')
  })
})

describe('task-level OPERATION_OUTCOME_UNKNOWN error code', () => {
  it('is the 28th ERROR_CODE, maps to 500 and is not retryable', () => {
    expect(spec.ERROR_CODES).toHaveLength(28)
    expect(spec.ERROR_CODES.at(-1)).toBe('OPERATION_OUTCOME_UNKNOWN')
    expect(spec.ERROR_CODES as readonly string[]).not.toContain('wait_not_found')
    expect(spec.ERROR_HTTP_STATUS.OPERATION_OUTCOME_UNKNOWN).toBe(500)
    expect(spec.RETRYABLE_ERROR_CODES as readonly string[]).not.toContain('OPERATION_OUTCOME_UNKNOWN')
    expect(spec.isRetryable('OPERATION_OUTCOME_UNKNOWN')).toBe(false)
    expect(spec.errorBody('OPERATION_OUTCOME_UNKNOWN', 'write outcome unknown')).toEqual({
      code: 'OPERATION_OUTCOME_UNKNOWN',
      message: 'write outcome unknown',
      retryable: false,
    })
    const count: Equal<typeof spec.ERROR_CODES.length, 28> = true
    expect(count).toBe(true)
  })
})

const EXPECTED_HTTP_STATUS: Record<(typeof spec.ERROR_CODES)[number], number> = {
  INVALID_ARGUMENT: 400,
  NOT_FOUND: 404,
  PERMISSION_DENIED: 403,
  UPSTREAM_UNAUTHORIZED: 502,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  RATE_LIMITED: 429,
  TIMEOUT: 504,
  UPSTREAM_UNAVAILABLE: 502,
  CONFIRMATION_REQUIRED: 409,
  CONFIRMATION_EXPIRED: 409,
  CONFIRMATION_SUPERSEDED: 409,
  CONFIRMATION_INVALID: 409,
  IDEMPOTENCY_CONFLICT: 409,
  STREAM_GAP: 409,
  STEP_LIMIT: 429,
  OUTPUT_INVALID: 502,
  UPSTREAM_NOT_JSON: 502,
  INTERNAL: 500,
  ITEM_NOT_FOUND: 404,
  APPROVAL_NOT_FOUND: 404,
  APPROVAL_ALREADY_DECIDED: 409,
  TOOL_NOT_FOUND: 404,
  INVALID_ARGUMENTS: 400,
  CONTEXT_OVERFLOW: 413,
  RUN_CANCELLED: 500,
  USER_REJECTED: 500,
  OPERATION_OUTCOME_UNKNOWN: 500,
}

const EXPECTED_RETRYABLE: readonly (typeof spec.ERROR_CODES)[number][] = ['CONFLICT', 'RATE_LIMITED', 'TIMEOUT', 'UPSTREAM_UNAVAILABLE']

describe('error wire contract: HTTP status, retryability and errorBody', () => {
  it('maps every exported error code to its promised HTTP status, with no extra or missing keys', () => {
    expect(Object.keys(spec.ERROR_HTTP_STATUS).sort()).toEqual([...spec.ERROR_CODES].sort())
    expect(spec.ERROR_HTTP_STATUS).toEqual(EXPECTED_HTTP_STATUS)
  })

  it('classifies exactly the retryable error codes and isRetryable agrees for every code', () => {
    expect([...spec.RETRYABLE_ERROR_CODES].sort()).toEqual([...EXPECTED_RETRYABLE].sort())
    for (const code of spec.ERROR_CODES) {
      expect(spec.isRetryable(code), code).toBe(EXPECTED_RETRYABLE.includes(code))
    }
    expect(spec.isRetryable('UPSTREAM_NOT_JSON')).toBe(false)
    expect(spec.isRetryable('OPERATION_OUTCOME_UNKNOWN')).toBe(false)
    expect(spec.isRetryable('CONFIRMATION_EXPIRED')).toBe(false)
    expect(spec.isRetryable('STEP_LIMIT')).toBe(false)
    expect(spec.isRetryable('INTERNAL')).toBe(false)
  })

  it('builds errorBody with the message, matching retryable flag and no details key unless supplied', () => {
    for (const code of spec.ERROR_CODES) {
      const message = `message for ${code}`
      const body = spec.errorBody(code, message)
      expect(body).toEqual({ code, message, retryable: EXPECTED_RETRYABLE.includes(code) })
      expect('details' in body).toBe(false)
    }
  })

  it('includes provided details verbatim, including an empty object, without changing classification', () => {
    const details = { field: 'sn', attempts: [1, 2] }
    const body = spec.errorBody('CONFLICT', 'conflict message', details)
    expect(body).toEqual({ code: 'CONFLICT', message: 'conflict message', retryable: true, details })
    expect(Object.keys(body).sort()).toEqual(['code', 'details', 'message', 'retryable'])

    const empty = spec.errorBody('INVALID_ARGUMENT', 'bad input', {})
    expect(empty).toEqual({ code: 'INVALID_ARGUMENT', message: 'bad input', retryable: false, details: {} })
    expect('details' in spec.errorBody('INVALID_ARGUMENT', 'bad input', undefined)).toBe(false)
  })
})
