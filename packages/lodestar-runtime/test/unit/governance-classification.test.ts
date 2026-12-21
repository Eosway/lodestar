import type { BusinessFailureDeclaration } from '@eosway/lodestar-capset'
import { describe, expect, it } from 'vitest'

import { classifyToolDispatchOutcome, type ToolDispatchClassificationInput } from '../../src/index.js'

const declaration: BusinessFailureDeclaration = { httpStatuses: [409, 422], when: { path: '$.ok', equals: false } }

function failedWrite(
  businessFailure: BusinessFailureDeclaration | undefined,
  evidence: { outbound?: boolean; httpStatus?: number; bodyIsJson?: boolean; data?: unknown }
): ToolDispatchClassificationInput {
  const response = evidence.httpStatus === undefined ? undefined : { status: evidence.httpStatus, bodyIsJson: evidence.bodyIsJson ?? true, data: evidence.data }
  return {
    toolKind: 'device.command',
    ...(businessFailure === undefined ? {} : { businessFailure }),
    result: { ok: false, code: 'UPSTREAM_UNAVAILABLE', reason: 'WRITE_FAILED' },
    evidence: { outbound: evidence.outbound ?? true, code: 'UPSTREAM_UNAVAILABLE', reason: 'WRITE_FAILED', ...(response ? { response } : {}) },
  }
}

describe('dispatch classification', () => {
  it('classifies success, frontend UI kinds, and pre-outbound failures as not dispatched', () => {
    expect(classifyToolDispatchOutcome({ toolKind: 'business.query', result: { ok: true } })).toEqual({
      outcome: 'succeeded',
      outbound: true,
      basis: 'tool_success',
    })
    expect(classifyToolDispatchOutcome({ toolKind: 'ui.location', result: { ok: true } })).toEqual({
      outcome: 'succeeded',
      outbound: true,
      basis: 'frontend_dispatched',
    })
    expect(
      classifyToolDispatchOutcome({
        toolKind: 'business.command',
        result: { ok: false, code: 'PERMISSION_DENIED', reason: 'PERMISSION_DENIED' },
        evidence: { outbound: false, code: 'PERMISSION_DENIED', reason: 'PERMISSION_DENIED' },
      })
    ).toEqual({ outcome: 'not_dispatched', outbound: false, code: 'PERMISSION_DENIED', reason: 'PERMISSION_DENIED' })
    expect(
      classifyToolDispatchOutcome({
        toolKind: 'ui.notice',
        result: { ok: false, code: 'PRECONDITION_FAILED', reason: 'ui_consumer_unavailable' },
        evidence: { outbound: true, code: 'PRECONDITION_FAILED', reason: 'ui_consumer_unavailable' },
      })
    ).toEqual({ outcome: 'not_dispatched', outbound: false, code: 'PRECONDITION_FAILED', reason: 'ui_consumer_unavailable' })
  })

  it('marks declared business failures as failed and all other outbound writes as unknown', () => {
    expect(classifyToolDispatchOutcome(failedWrite(declaration, { httpStatus: 409, data: { ok: true } }))).toEqual({
      outcome: 'failed',
      outbound: true,
      basis: 'business_failure_status',
      code: 'UPSTREAM_UNAVAILABLE',
      reason: 'WRITE_FAILED',
      httpStatus: 409,
    })
    expect(classifyToolDispatchOutcome(failedWrite(declaration, { httpStatus: 200, data: { ok: false } }))).toMatchObject({
      outcome: 'failed',
      outbound: true,
      basis: 'business_failure_when',
      httpStatus: 200,
    })
    expect(classifyToolDispatchOutcome(failedWrite(undefined, { httpStatus: 502, bodyIsJson: false }))).toEqual({
      outcome: 'unknown',
      outbound: true,
      reason: 'response_unverifiable',
    })
    expect(classifyToolDispatchOutcome(failedWrite(declaration, { httpStatus: 404, data: { ok: false } }))).toEqual({
      outcome: 'unknown',
      outbound: true,
      reason: 'response_unverifiable',
    })
    const read = classifyToolDispatchOutcome({
      ...(failedWrite(undefined, { httpStatus: 502 }) as Extract<ToolDispatchClassificationInput, { result: { ok: false } }>),
      toolKind: 'business.query',
    })
    expect(read).toMatchObject({ outcome: 'failed', outbound: true, basis: 'read_failure' })
  })
})
