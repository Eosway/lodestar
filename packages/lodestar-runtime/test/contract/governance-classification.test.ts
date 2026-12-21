import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, it } from 'vitest'

import type { BusinessFailureDeclaration } from '@eosway/lodestar-capset'

import { businessFailureDeclarationProblem, classifyToolDispatchOutcome, type ToolDispatchClassificationInput } from '../../src/index.js'
import { schemas } from '../support/contract/schemas.js'

const WRITE_DECLARATION: BusinessFailureDeclaration = {
  httpStatuses: [409, 422],
  when: { path: '$.ok', equals: false },
}

function failedWrite(
  declaration: BusinessFailureDeclaration | undefined,
  evidence: {
    outbound?: boolean
    httpStatus?: number
    bodyIsJson?: boolean
    data?: unknown
    unknownReason?: 'transport_lost' | 'recovery_unconfirmed' | 'response_unverifiable'
  }
): ToolDispatchClassificationInput {
  const response =
    evidence.httpStatus === undefined
      ? undefined
      : {
          status: evidence.httpStatus,
          bodyIsJson: evidence.bodyIsJson ?? true,
          ...(evidence.data === undefined ? {} : { data: evidence.data }),
        }
  return {
    toolKind: 'device.command',
    ...(declaration === undefined ? {} : { businessFailure: declaration }),
    result: { ok: false, code: 'UPSTREAM_UNAVAILABLE', reason: 'WRITE_FAILED' },
    evidence: {
      outbound: evidence.outbound ?? true,
      code: 'UPSTREAM_UNAVAILABLE',
      reason: 'WRITE_FAILED',
      ...(response === undefined ? {} : { response }),
      ...(evidence.unknownReason === undefined ? {} : { unknownReason: evidence.unknownReason }),
    },
  }
}

describe('businessFailure declaration validation (E7/R-c)', () => {
  const binding = (businessFailure: unknown) => ({
    tool: 'device.command',
    request: {
      type: 'http',
      method: 'POST',
      path: '/api/device/command',
      body: { sn: '$.sn' },
      businessFailure,
    },
  })
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schemas.binding)

  it('accepts legal declarations by helper and binding schema', () => {
    const legal: unknown[] = [
      undefined,
      { httpStatuses: [400, 404, 409, 422, 499] },
      { when: { path: '$.ok', equals: false } },
      { httpStatuses: [409], when: { path: '$.status', in: ['FAILED', 'REJECTED'] } },
    ]
    for (const declaration of legal) {
      expect(businessFailureDeclarationProblem(declaration)).toBeUndefined()
      expect(validate(binding(declaration)), JSON.stringify(declaration)).toBe(true)
    }
  })

  it('rejects illegal declarations by helper and binding schema', () => {
    const cases: Array<[unknown, string]> = [
      [null, 'not_object'],
      [[], 'not_object'],
      [{}, 'empty'],
      [{ httpStatuses: [409], extra: true }, 'unknown_key'],
      [{ httpStatuses: [] }, 'invalid_http_statuses'],
      [{ httpStatuses: '409' }, 'invalid_http_statuses'],
      [{ httpStatuses: ['409'] }, 'invalid_status_type'],
      [{ httpStatuses: [400.5] }, 'invalid_status_type'],
      [{ httpStatuses: [399] }, 'out_of_range_status'],
      [{ httpStatuses: [500] }, 'out_of_range_status'],
      [{ httpStatuses: [401] }, 'forbidden_status'],
      [{ httpStatuses: [403] }, 'forbidden_status'],
      [{ httpStatuses: [408] }, 'forbidden_status'],
      [{ httpStatuses: [429] }, 'forbidden_status'],
      [{ httpStatuses: [409, 409] }, 'duplicate_status'],
      [{ when: null }, 'invalid_when'],
      [{ when: {} }, 'invalid_when'],
      [{ when: { path: 'ok', equals: false } }, 'invalid_when'],
      [{ when: { path: '$.ok', equals: false, extra: 1 } }, 'invalid_when'],
      [{ when: { path: '$.ok', in: 'FAILED' } }, 'invalid_when'],
      [{ when: { path: '$.ok', notEmpty: 'yes' } }, 'invalid_when'],
      [{ when: { path: '$.ok', gte: '1' } }, 'invalid_when'],
    ]
    for (const [declaration, expected] of cases) {
      expect(businessFailureDeclarationProblem(declaration), JSON.stringify(declaration)).toBe(expected)
      expect(validate(binding(declaration)), JSON.stringify(declaration)).toBe(false)
    }
  })
})

describe('E1/E7 dispatch classification table (decision 60 R-c)', () => {
  it('classifies success arms, including the three frontend UI kinds', () => {
    expect(classifyToolDispatchOutcome({ toolKind: 'business.query', result: { ok: true } })).toEqual({
      outcome: 'succeeded',
      outbound: true,
      basis: 'tool_success',
    })
    for (const toolKind of ['ui.location', 'ui.target', 'ui.notice'] as const) {
      expect(classifyToolDispatchOutcome({ toolKind, result: { ok: true } })).toEqual({
        outcome: 'succeeded',
        outbound: true,
        basis: 'frontend_dispatched',
      })
    }
  })

  it('keeps deterministic pre-outbound failures as not_dispatched for reads and writes', () => {
    for (const toolKind of ['business.query', 'business.command', 'device.command', 'ui.location', 'ui.target', 'ui.notice'] as const) {
      expect(
        classifyToolDispatchOutcome({
          toolKind,
          result: { ok: false, code: 'PERMISSION_DENIED', reason: 'PERMISSION_DENIED' },
          evidence: { outbound: false, code: 'PERMISSION_DENIED', reason: 'PERMISSION_DENIED' },
        })
      ).toEqual({ outcome: 'not_dispatched', outbound: false, code: 'PERMISSION_DENIED', reason: 'PERMISSION_DENIED' })
    }
  })

  it('keeps every UI failure un-dispatched even when evidence claims outbound', () => {
    for (const toolKind of ['ui.location', 'ui.target', 'ui.notice'] as const) {
      expect(
        classifyToolDispatchOutcome({
          toolKind,
          result: { ok: false, code: 'PRECONDITION_FAILED', reason: 'ui_consumer_unavailable' },
          evidence: { outbound: true, code: 'PRECONDITION_FAILED', reason: 'ui_consumer_unavailable' },
        })
      ).toEqual({
        outcome: 'not_dispatched',
        outbound: false,
        code: 'PRECONDITION_FAILED',
        reason: 'ui_consumer_unavailable',
      })
    }
  })

  it('does not apply the write-protection default table to reads', () => {
    const failures = [
      failedWrite(undefined, { httpStatus: 502, bodyIsJson: true }),
      failedWrite(undefined, { httpStatus: 401, bodyIsJson: true }),
      failedWrite(undefined, { httpStatus: 200, bodyIsJson: false, data: 'html' }),
      failedWrite(undefined, {}),
    ]
    for (const base of failures) {
      const writeInput = base as Extract<ToolDispatchClassificationInput, { result: { ok: false } }>
      const readInput: ToolDispatchClassificationInput = { ...writeInput, toolKind: 'business.query' }
      const classified = classifyToolDispatchOutcome(readInput)
      expect(classified).toMatchObject({
        outcome: 'failed',
        outbound: true,
        basis: 'read_failure',
        code: 'UPSTREAM_UNAVAILABLE',
        reason: 'WRITE_FAILED',
      })
    }
  })

  it('maps declared business statuses and 2xx when=true to failed(outbound:true)', () => {
    expect(classifyToolDispatchOutcome(failedWrite(WRITE_DECLARATION, { httpStatus: 409, data: { ok: true } }))).toEqual({
      outcome: 'failed',
      outbound: true,
      basis: 'business_failure_status',
      code: 'UPSTREAM_UNAVAILABLE',
      reason: 'WRITE_FAILED',
      httpStatus: 409,
    })
    expect(classifyToolDispatchOutcome(failedWrite(WRITE_DECLARATION, { httpStatus: 422, bodyIsJson: false }))).toMatchObject({
      outcome: 'failed',
      outbound: true,
      basis: 'business_failure_status',
      httpStatus: 422,
    })
    expect(classifyToolDispatchOutcome(failedWrite(WRITE_DECLARATION, { httpStatus: 200, data: { ok: false } }))).toEqual({
      outcome: 'failed',
      outbound: true,
      basis: 'business_failure_when',
      code: 'UPSTREAM_UNAVAILABLE',
      reason: 'WRITE_FAILED',
      httpStatus: 200,
    })
    expect(classifyToolDispatchOutcome(failedWrite(WRITE_DECLARATION, { httpStatus: 201, data: { ok: false } }))).toMatchObject({
      outcome: 'failed',
      outbound: true,
      basis: 'business_failure_when',
      httpStatus: 201,
    })
  })

  it('maps every other outbound write failure to unknown(outbound:true), never failed', () => {
    const cases: Array<{ declaration?: BusinessFailureDeclaration; evidence: Parameters<typeof failedWrite>[1] }> = [
      { evidence: { httpStatus: 404, data: { ok: false } } },
      { evidence: { httpStatus: 400, data: { ok: false } } },
      { evidence: { httpStatus: 502, bodyIsJson: false } },
      { evidence: { httpStatus: 401, data: { ok: false } } },
      { evidence: { httpStatus: 403, data: { ok: false } } },
      { evidence: { httpStatus: 408, data: { ok: false } } },
      { evidence: { httpStatus: 429, data: { ok: false } } },
      { declaration: WRITE_DECLARATION, evidence: { httpStatus: 200, bodyIsJson: false, data: { ok: false } } },
      { declaration: WRITE_DECLARATION, evidence: { httpStatus: 200, bodyIsJson: true, data: { ok: true } } },
      { declaration: WRITE_DECLARATION, evidence: { httpStatus: 502, data: { ok: false } } },
      { declaration: WRITE_DECLARATION, evidence: { httpStatus: 404, data: { ok: false } } },
      { declaration: WRITE_DECLARATION, evidence: { httpStatus: 401, data: { ok: false } } },
      { declaration: WRITE_DECLARATION, evidence: { httpStatus: 429, data: { ok: false } } },
      { declaration: WRITE_DECLARATION, evidence: {} },
      { declaration: { httpStatuses: [409] }, evidence: { httpStatus: 200, data: { ok: false } } },
      // 非法声明（403 禁止）绝不能把写失败当成明确业务失败证据。
      { declaration: { httpStatuses: [403] }, evidence: { httpStatus: 403, data: { ok: false } } },
    ]
    for (const item of cases) {
      const result = classifyToolDispatchOutcome(failedWrite(item.declaration, item.evidence))
      expect(result, JSON.stringify(item.evidence)).toEqual({
        outcome: 'unknown',
        outbound: true,
        reason: item.evidence.httpStatus === undefined ? 'transport_lost' : 'response_unverifiable',
      })
    }
  })

  it('preserves an explicit unknown reason for outbound writes without a matching declaration', () => {
    expect(classifyToolDispatchOutcome(failedWrite(WRITE_DECLARATION, { unknownReason: 'recovery_unconfirmed' }))).toEqual({
      outcome: 'unknown',
      outbound: true,
      reason: 'recovery_unconfirmed',
    })
    expect(classifyToolDispatchOutcome(failedWrite(WRITE_DECLARATION, { httpStatus: 502, unknownReason: 'response_unverifiable' }))).toEqual({
      outcome: 'unknown',
      outbound: true,
      reason: 'response_unverifiable',
    })
  })

  it('keeps the run non-completed when a write reached a fake backend and its receipt was lost', async () => {
    let backendCalls = 0
    let runStatus: 'running' | 'completed' | 'failed_unknown' = 'running'
    const fakeBackend = async (): Promise<void> => {
      backendCalls += 1
      throw new Error('socket closed after the backend accepted the write')
    }
    const dispatch = async (): Promise<void> => {
      try {
        await fakeBackend()
        const classified = classifyToolDispatchOutcome({ toolKind: 'device.command', result: { ok: true } })
        if (classified.outcome === 'succeeded') runStatus = 'completed'
      } catch {
        const classified = classifyToolDispatchOutcome({
          toolKind: 'device.command',
          result: { ok: false, code: 'TIMEOUT', reason: 'TRANSPORT_TIMEOUT' },
          evidence: { outbound: true, code: 'TIMEOUT', reason: 'TRANSPORT_TIMEOUT' },
        })
        expect(classified).toEqual({ outcome: 'unknown', outbound: true, reason: 'transport_lost' })
        if (classified.outcome === 'unknown') runStatus = 'failed_unknown'
        if (classified.outcome === 'succeeded') runStatus = 'completed'
      }
    }
    await dispatch()
    expect(backendCalls).toBe(1)
    expect(runStatus).toBe('failed_unknown')
    expect(runStatus).not.toBe('completed')
  })
})
