import { describe, expect, it } from 'vitest'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type TextContent, type ToolCall } from '@earendil-works/pi-ai'

import {
  AgentSliceContractError,
  assertOperationDispatchRequest,
  assertOperationDispatchResult,
  createAgentSliceDriver,
  createAutoToolBoundary,
  projectSessionEntries,
  type AgentSliceCommand,
  type AgentSliceCoordinatorPort,
  type AgentSliceFact,
  type AgentSliceResult,
  type AgentSliceToolBoundary,
  type OperationDispatchPort,
  type OperationDispatchRequest,
  type OperationDispatchResult,
  type ProjectionConfig,
  type ProjectionSnapshot,
  type SessionEntry,
  UI_COMMAND_ISSUED_TEXT,
  type UserInputEntry,
} from '../../src/index.js'

const CONVERSATION = 'conv-w2a'
const CREATED_AT = '2026-12-18T00:00:00.000Z'

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const TEST_MODEL: Model<Api> = {
  id: 'gpt-w2a-scripted',
  name: 'W2a Scripted Model',
  api: 'w2a-test-api',
  provider: 'w2a-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

const userEntry = (seq: number, text: string): UserInputEntry => ({
  kind: 'user_input',
  id: `entry-u-${seq}`,
  conversationId: CONVERSATION,
  seq,
  createdAt: CREATED_AT,
  text,
})

const toolSchema = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'object',
  additionalProperties: false,
  properties: {
    sn: { type: 'string' },
    filter: {
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string' } },
    },
  },
  required: ['sn'],
  ...extra,
})

const baseConfig = (overrides: Partial<ProjectionConfig> = {}): ProjectionConfig => ({
  systemSections: [
    { id: 'routing', order: 2, content: 'Route requests carefully.' },
    { id: 'identity', order: 1, content: 'You are Lodestar.' },
  ],
  toolLoadout: [
    {
      name: 'device.get',
      kind: 'business.query',
      description: 'Read one device by serial number.',
      parameters: toolSchema(),
    },
    {
      name: 'device.command',
      kind: 'business.command',
      description: 'Send a governed device command.',
      parameters: toolSchema(),
    },
  ],
  budget: { maxContextBytes: 128_000 },
  model: { model: TEST_MODEL.id, provider: String(TEST_MODEL.provider), api: String(TEST_MODEL.api) },
  ...overrides,
})

function snapshotOf(entries: readonly SessionEntry[], config: ProjectionConfig = baseConfig()): ProjectionSnapshot {
  const result = projectSessionEntries(entries, config)
  if (result.kind !== 'complete') throw new Error(`projection failed: ${result.kind}: ${result.kind === 'failed' ? result.signal : ''}`)
  return result.snapshot
}

type ScriptedStep =
  | {
      readonly kind: 'message'
      readonly content: (string | TextContent | ToolCall)[]
      readonly stopReason?: AssistantMessage['stopReason']
      readonly errorMessage?: string
    }
  | { readonly kind: 'error'; readonly errorMessage: string }

function assistantMessage(
  model: Model<Api>,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'],
  errorMessage?: string
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason,
    ...(errorMessage === undefined ? {} : { errorMessage }),
    timestamp: 1_700_000_000_000,
  }
}

function scriptedStream(steps: readonly ScriptedStep[]): { streamFn: StreamFn; contexts: unknown[] } {
  const contexts: unknown[] = []
  let index = 0
  const streamFn: StreamFn = (model, context) => {
    contexts.push(JSON.parse(JSON.stringify(context)))
    const step = steps[index]
    index += 1
    const stream = createAssistantMessageEventStream()
    if (step === undefined) {
      const errorMessage = 'scripted stream ran out of steps'
      const message = assistantMessage(model, [], 'error', errorMessage)
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'error', reason: 'error', error: message })
      return stream
    }
    if (step.kind === 'error') {
      const message = assistantMessage(model, [], 'error', step.errorMessage)
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'error', reason: 'error', error: message })
      return stream
    }
    const stopReason = step.stopReason ?? 'stop'
    const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason, step.errorMessage)
    stream.push({ type: 'start', partial: message })
    if (stopReason === 'error' || stopReason === 'aborted') {
      stream.push({ type: 'error', reason: stopReason, error: message })
      return stream
    }
    stream.push({
      type: 'done',
      reason: stopReason === 'length' ? 'length' : stopReason === 'toolUse' ? 'toolUse' : 'stop',
      message,
    })
    return stream
  }
  return { streamFn, contexts }
}

const toolCallBlock = (id: string, name: string, args: ToolCall['arguments']): ToolCall => ({
  type: 'toolCall',
  id,
  name,
  arguments: args,
})

interface Harness {
  readonly facts: AgentSliceFact[]
  readonly terminals: string[]
  readonly dispatcherCalls: OperationDispatchRequest[]
  readonly coordinator: AgentSliceCoordinatorPort
  readonly dispatcher: OperationDispatchPort
  run(boundary: AgentSliceToolBoundary, steps: readonly ScriptedStep[], overrides?: Partial<AgentSliceCommand>): Promise<AgentSliceResult>
}

function harness(
  snapshot: ProjectionSnapshot,
  dispatch: (request: OperationDispatchRequest, signal?: AbortSignal) => Promise<OperationDispatchResult>
): Harness {
  const facts: AgentSliceFact[] = []
  const terminals: string[] = []
  const dispatcherCalls: OperationDispatchRequest[] = []
  const coordinator: AgentSliceCoordinatorPort & { settleRun?: (status: string) => void } = {
    reportFact(fact) {
      facts.push(fact)
    },
    settleRun(status) {
      terminals.push(status)
    },
  }
  const dispatcher: OperationDispatchPort = {
    async dispatch(request, signal) {
      dispatcherCalls.push(request)
      return dispatch(request, signal)
    },
  }
  const driver = createAgentSliceDriver()
  return {
    facts,
    terminals,
    dispatcherCalls,
    coordinator,
    dispatcher,
    run(boundary, steps, overrides) {
      const { streamFn } = scriptedStream(steps)
      return driver.run({
        projection: snapshot,
        model: TEST_MODEL,
        streamFn,
        dispatcher,
        toolBoundary: boundary,
        coordinator,
        ...overrides,
      })
    },
  }
}

const succeededFor = (request: OperationDispatchRequest, data: unknown): OperationDispatchResult => ({
  outcome: 'succeeded',
  operationId: request.operationId,
  inputVersion: request.inputVersion,
  outbound: true,
  data,
  elapsedMs: 1,
  waitMs: 0,
  auditId: `audit-${request.operationId}`,
})

describe('AgentSliceDriver port contract (D4)', () => {
  it('rejects requests missing operationId or inputVersion at runtime', () => {
    expect(() => assertOperationDispatchRequest({ inputVersion: 1, caller: 'agent_slice' })).toThrowError(AgentSliceContractError)
    try {
      assertOperationDispatchRequest({ inputVersion: 1, caller: 'agent_slice' })
    } catch (error) {
      expect((error as AgentSliceContractError).code).toBe('missing_operation_id')
    }
    try {
      assertOperationDispatchRequest({ operationId: 'op-1', caller: 'agent_slice' })
    } catch (error) {
      expect((error as AgentSliceContractError).code).toBe('missing_input_version')
    }
    expect(() => assertOperationDispatchRequest({ operationId: 'op-1', inputVersion: 0, caller: 'agent_slice' })).toThrowError(AgentSliceContractError)
    expect(() => assertOperationDispatchRequest({ operationId: 'op-1', inputVersion: 1.5, caller: 'agent_slice' })).toThrowError(AgentSliceContractError)
    expect(() => assertOperationDispatchRequest({ operationId: 'op-1', inputVersion: 1, caller: 'agent_slice', args: { sn: 'A' } })).toThrowError(
      AgentSliceContractError
    )
  })

  it('accepts only the two callers and keeps toolCallId slot metadata optional', () => {
    expect(assertOperationDispatchRequest({ operationId: 'op-1', inputVersion: 1, caller: 'agent_slice' })).toStrictEqual({
      operationId: 'op-1',
      inputVersion: 1,
      caller: 'agent_slice',
    })
    expect(assertOperationDispatchRequest({ operationId: 'op-2', inputVersion: 3, caller: 'host_dispatch', toolCallId: 'call-1' })).toStrictEqual({
      operationId: 'op-2',
      inputVersion: 3,
      caller: 'host_dispatch',
      toolCallId: 'call-1',
    })
    expect(() => assertOperationDispatchRequest({ operationId: 'op-1', inputVersion: 1, caller: 'model' })).toThrowError(AgentSliceContractError)
    expect(() => assertOperationDispatchRequest({ operationId: '', inputVersion: 1, caller: 'agent_slice' })).toThrowError(AgentSliceContractError)
  })

  it('keeps the four result arms mutually exclusive with literal outbound flags', () => {
    const request: OperationDispatchRequest = { operationId: 'op-1', inputVersion: 2, caller: 'agent_slice' }
    const succeeded = succeededFor(request, { ok: true })
    const failed = {
      outcome: 'failed' as const,
      operationId: 'op-1',
      inputVersion: 2,
      outbound: true as const,
      code: 'INTERNAL' as const,
      reason: 'upstream_rejected',
      elapsedMs: 5,
      waitMs: 0,
    }
    const unknown = {
      outcome: 'unknown' as const,
      operationId: 'op-1',
      inputVersion: 2,
      outbound: true as const,
      reason: 'transport_lost' as const,
      elapsedMs: 5,
    }
    const notDispatched = {
      outcome: 'not_dispatched' as const,
      operationId: 'op-1',
      inputVersion: 2,
      outbound: false as const,
      code: 'INTERNAL' as const,
      reason: 'no_proof',
    }

    expect(assertOperationDispatchResult(succeeded, request)).toBe(succeeded)
    expect(assertOperationDispatchResult(failed, request)).toBe(failed)
    expect(assertOperationDispatchResult(unknown, request)).toBe(unknown)
    expect(assertOperationDispatchResult(notDispatched, request)).toBe(notDispatched)

    expect(() => assertOperationDispatchResult({ ...failed, outbound: false }, request)).toThrowError(AgentSliceContractError)
    expect(() => assertOperationDispatchResult({ ...unknown, outbound: false }, request)).toThrowError(AgentSliceContractError)
    expect(() => assertOperationDispatchResult({ ...notDispatched, outbound: true }, request)).toThrowError(AgentSliceContractError)
    expect(() => assertOperationDispatchResult({ ...unknown, code: 'INTERNAL' }, request)).toThrowError(AgentSliceContractError)
    expect(() => assertOperationDispatchResult({ ...failed, data: { ok: true } }, request)).toThrowError(AgentSliceContractError)
    expect(() => assertOperationDispatchResult({ ...succeeded, reason: 'double_arm' }, request)).toThrowError(AgentSliceContractError)
    expect(() => assertOperationDispatchResult({ ...notDispatched, elapsedMs: 0 }, request)).toThrowError(AgentSliceContractError)
    expect(() =>
      assertOperationDispatchResult(
        { outcome: 'succeeded', operationId: 'op-other', inputVersion: 2, outbound: true, data: 1, elapsedMs: 0, waitMs: 0, auditId: 'a' },
        request
      )
    ).toThrowError(AgentSliceContractError)
    expect(() =>
      assertOperationDispatchResult(
        { outcome: 'succeeded', operationId: 'op-1', inputVersion: 9, outbound: true, data: 1, elapsedMs: 0, waitMs: 0, auditId: 'a' },
        request
      )
    ).toThrowError(AgentSliceContractError)
    expect(() => assertOperationDispatchResult({ outcome: 'invented', operationId: 'op-1', inputVersion: 2, outbound: true }, request)).toThrowError(
      AgentSliceContractError
    )
  })

  it('accepts minimal and full variants of all four result arms', () => {
    const request: OperationDispatchRequest = { operationId: 'op-1', inputVersion: 2, caller: 'agent_slice' }
    const base = { operationId: 'op-1', inputVersion: 2 }
    const succeededMinimal: Record<string, unknown> = {
      ...base,
      outcome: 'succeeded',
      outbound: true,
      data: null,
      elapsedMs: 0,
      waitMs: 0,
      auditId: 'audit-s',
    }
    const failedMinimal: Record<string, unknown> = {
      ...base,
      outcome: 'failed',
      outbound: true,
      code: 'INTERNAL',
      reason: 'upstream_rejected',
      elapsedMs: 0,
      waitMs: 0,
    }
    const unknownMinimal: Record<string, unknown> = {
      ...base,
      outcome: 'unknown',
      outbound: true,
      reason: 'transport_lost',
      elapsedMs: 0,
    }
    const notDispatchedMinimal: Record<string, unknown> = {
      ...base,
      outcome: 'not_dispatched',
      outbound: false,
      code: 'INTERNAL',
      reason: 'no_proof',
    }
    const legal: ReadonlyArray<{ label: string; candidate: Record<string, unknown> }> = [
      { label: 'succeeded minimal', candidate: succeededMinimal },
      {
        label: 'succeeded full',
        candidate: {
          ...succeededMinimal,
          data: { ok: true },
          chart: { kind: 'line', title: 't', x: ['a'], series: [{ name: 's', y: [1] }] },
          elapsedMs: 12.5,
          waitMs: 3,
          auditId: 'audit-s-full',
        },
      },
      { label: 'failed minimal', candidate: failedMinimal },
      {
        label: 'failed full',
        candidate: { ...failedMinimal, details: { stage: 'write' }, auditId: 'audit-f', elapsedMs: 4, waitMs: 1 },
      },
      { label: 'unknown minimal', candidate: unknownMinimal },
      {
        label: 'unknown full',
        candidate: { ...unknownMinimal, reason: 'response_unverifiable', details: { endpoint: 'x' }, auditId: 'audit-u', elapsedMs: 4 },
      },
      { label: 'not_dispatched minimal', candidate: notDispatchedMinimal },
      {
        label: 'not_dispatched full',
        candidate: { ...notDispatchedMinimal, code: 'PRECONDITION_FAILED', reason: 'schema_mismatch', details: { field: 'sn' } },
      },
    ]
    for (const { label, candidate } of legal) {
      expect(assertOperationDispatchResult(candidate, request), label).toBe(candidate)
    }
  })

  it('rejects every disallowed cross-arm key and unknown key on each result arm', () => {
    const request: OperationDispatchRequest = { operationId: 'op-1', inputVersion: 2, caller: 'agent_slice' }
    const base = { operationId: 'op-1', inputVersion: 2 }
    const strayValues: Record<string, unknown> = {
      data: { ok: true },
      chart: { kind: 'line', x: [], series: [] },
      code: 'INTERNAL',
      reason: 'double_arm',
      details: { stage: 'stray' },
      elapsedMs: 1,
      waitMs: 0,
      auditId: 'audit-stray',
      bogus: true,
    }
    const allExtraKeys = Object.keys(strayValues)
    const allowedExtraKeys: Record<OperationDispatchResult['outcome'], ReadonlySet<string>> = {
      succeeded: new Set(['data', 'chart', 'elapsedMs', 'waitMs', 'auditId']),
      failed: new Set(['code', 'reason', 'details', 'elapsedMs', 'waitMs', 'auditId']),
      unknown: new Set(['reason', 'details', 'elapsedMs', 'auditId']),
      not_dispatched: new Set(['code', 'reason', 'details']),
    }
    const arms: ReadonlyArray<{ outcome: OperationDispatchResult['outcome']; base: Record<string, unknown> }> = [
      {
        outcome: 'succeeded',
        base: { ...base, outcome: 'succeeded', outbound: true, data: null, elapsedMs: 0, waitMs: 0, auditId: 'audit-s' },
      },
      {
        outcome: 'failed',
        base: { ...base, outcome: 'failed', outbound: true, code: 'INTERNAL', reason: 'upstream_rejected', elapsedMs: 0, waitMs: 0 },
      },
      { outcome: 'unknown', base: { ...base, outcome: 'unknown', outbound: true, reason: 'transport_lost', elapsedMs: 0 } },
      {
        outcome: 'not_dispatched',
        base: { ...base, outcome: 'not_dispatched', outbound: false, code: 'INTERNAL', reason: 'no_proof' },
      },
    ]
    for (const arm of arms) {
      const forbidden = allExtraKeys.filter((key) => !allowedExtraKeys[arm.outcome].has(key))
      expect(forbidden.length, `${arm.outcome} should have forbidden keys`).toBeGreaterThan(0)
      for (const key of forbidden) {
        try {
          assertOperationDispatchResult({ ...arm.base, [key]: strayValues[key] }, request)
          expect.unreachable(`${arm.outcome} must reject ${key}`)
        } catch (error) {
          expect(error, `${arm.outcome} rejects ${key}`).toBeInstanceOf(AgentSliceContractError)
          expect((error as AgentSliceContractError).code, `${arm.outcome} rejects ${key}`).toBe('dispatch_result_contract_violation')
        }
      }
    }
  })

  it('rejects missing required fields, invalid values and forbidden failure codes on each result arm', () => {
    const request: OperationDispatchRequest = { operationId: 'op-1', inputVersion: 2, caller: 'agent_slice' }
    const base = { operationId: 'op-1', inputVersion: 2 }
    const without = (value: Record<string, unknown>, key: string): Record<string, unknown> =>
      Object.fromEntries(Object.entries(value).filter(([entryKey]) => entryKey !== key))
    const succeededMinimal: Record<string, unknown> = {
      ...base,
      outcome: 'succeeded',
      outbound: true,
      data: null,
      elapsedMs: 0,
      waitMs: 0,
      auditId: 'audit-s',
    }
    const failedMinimal: Record<string, unknown> = {
      ...base,
      outcome: 'failed',
      outbound: true,
      code: 'INTERNAL',
      reason: 'upstream_rejected',
      elapsedMs: 0,
      waitMs: 0,
    }
    const unknownMinimal: Record<string, unknown> = {
      ...base,
      outcome: 'unknown',
      outbound: true,
      reason: 'transport_lost',
      elapsedMs: 0,
    }
    const notDispatchedMinimal: Record<string, unknown> = {
      ...base,
      outcome: 'not_dispatched',
      outbound: false,
      code: 'INTERNAL',
      reason: 'no_proof',
    }
    const invalid: ReadonlyArray<{ label: string; candidate: Record<string, unknown> }> = [
      { label: 'succeeded outbound:false', candidate: { ...succeededMinimal, outbound: false } },
      { label: 'succeeded missing data', candidate: without(succeededMinimal, 'data') },
      { label: 'succeeded missing elapsedMs', candidate: without(succeededMinimal, 'elapsedMs') },
      { label: 'succeeded missing waitMs', candidate: without(succeededMinimal, 'waitMs') },
      { label: 'succeeded missing auditId', candidate: without(succeededMinimal, 'auditId') },
      { label: 'succeeded elapsedMs negative', candidate: { ...succeededMinimal, elapsedMs: -1 } },
      { label: 'succeeded elapsedMs NaN', candidate: { ...succeededMinimal, elapsedMs: Number.NaN } },
      { label: 'succeeded elapsedMs Infinity', candidate: { ...succeededMinimal, elapsedMs: Number.POSITIVE_INFINITY } },
      { label: 'succeeded waitMs negative', candidate: { ...succeededMinimal, waitMs: -1 } },
      { label: 'succeeded waitMs Infinity', candidate: { ...succeededMinimal, waitMs: Number.POSITIVE_INFINITY } },
      { label: 'succeeded auditId empty', candidate: { ...succeededMinimal, auditId: '' } },
      { label: 'succeeded auditId non-string', candidate: { ...succeededMinimal, auditId: 42 } },
      { label: 'succeeded chart null', candidate: { ...succeededMinimal, chart: null } },
      { label: 'succeeded chart array', candidate: { ...succeededMinimal, chart: [] } },
      { label: 'succeeded chart string', candidate: { ...succeededMinimal, chart: 'line' } },
      { label: 'failed outbound:false', candidate: { ...failedMinimal, outbound: false } },
      { label: 'failed missing code', candidate: without(failedMinimal, 'code') },
      { label: 'failed missing reason', candidate: without(failedMinimal, 'reason') },
      { label: 'failed missing elapsedMs', candidate: without(failedMinimal, 'elapsedMs') },
      { label: 'failed missing waitMs', candidate: without(failedMinimal, 'waitMs') },
      { label: 'failed code OPERATION_OUTCOME_UNKNOWN', candidate: { ...failedMinimal, code: 'OPERATION_OUTCOME_UNKNOWN' } },
      { label: 'failed code unknown', candidate: { ...failedMinimal, code: 'NOT_A_CODE' } },
      { label: 'failed code empty', candidate: { ...failedMinimal, code: '' } },
      { label: 'failed reason empty', candidate: { ...failedMinimal, reason: '' } },
      { label: 'failed reason whitespace', candidate: { ...failedMinimal, reason: '   ' } },
      { label: 'failed reason non-string', candidate: { ...failedMinimal, reason: 42 } },
      { label: 'failed details null', candidate: { ...failedMinimal, details: null } },
      { label: 'failed details array', candidate: { ...failedMinimal, details: [] } },
      { label: 'failed details string', candidate: { ...failedMinimal, details: 'x' } },
      { label: 'failed elapsedMs negative', candidate: { ...failedMinimal, elapsedMs: -1 } },
      { label: 'failed waitMs negative', candidate: { ...failedMinimal, waitMs: -1 } },
      { label: 'failed auditId empty', candidate: { ...failedMinimal, auditId: '' } },
      { label: 'unknown outbound:false', candidate: { ...unknownMinimal, outbound: false } },
      { label: 'unknown missing reason', candidate: without(unknownMinimal, 'reason') },
      { label: 'unknown missing elapsedMs', candidate: without(unknownMinimal, 'elapsedMs') },
      { label: 'unknown reason empty', candidate: { ...unknownMinimal, reason: '' } },
      { label: 'unknown reason not in closed set', candidate: { ...unknownMinimal, reason: 'mystery' } },
      { label: 'unknown reason padded', candidate: { ...unknownMinimal, reason: 'transport_lost ' } },
      { label: 'unknown details null', candidate: { ...unknownMinimal, details: null } },
      { label: 'unknown details array', candidate: { ...unknownMinimal, details: [] } },
      { label: 'unknown elapsedMs negative', candidate: { ...unknownMinimal, elapsedMs: -1 } },
      { label: 'unknown auditId empty', candidate: { ...unknownMinimal, auditId: '' } },
      { label: 'not_dispatched outbound:true', candidate: { ...notDispatchedMinimal, outbound: true } },
      { label: 'not_dispatched missing code', candidate: without(notDispatchedMinimal, 'code') },
      { label: 'not_dispatched missing reason', candidate: without(notDispatchedMinimal, 'reason') },
      { label: 'not_dispatched code OPERATION_OUTCOME_UNKNOWN', candidate: { ...notDispatchedMinimal, code: 'OPERATION_OUTCOME_UNKNOWN' } },
      { label: 'not_dispatched code unknown', candidate: { ...notDispatchedMinimal, code: 'NOT_A_CODE' } },
      { label: 'not_dispatched reason empty', candidate: { ...notDispatchedMinimal, reason: '' } },
      { label: 'not_dispatched reason whitespace', candidate: { ...notDispatchedMinimal, reason: '  ' } },
      { label: 'not_dispatched reason non-string', candidate: { ...notDispatchedMinimal, reason: 5 } },
      { label: 'not_dispatched details null', candidate: { ...notDispatchedMinimal, details: null } },
      { label: 'not_dispatched details array', candidate: { ...notDispatchedMinimal, details: [] } },
    ]
    for (const { label, candidate } of invalid) {
      try {
        assertOperationDispatchResult(candidate, request)
        expect.unreachable(`${label} must be rejected`)
      } catch (error) {
        expect(error, label).toBeInstanceOf(AgentSliceContractError)
        expect((error as AgentSliceContractError).code, label).toBe('dispatch_result_contract_violation')
      }
    }
  })

  it('has type-level literal outbound flags and refuses missing request keys', () => {
    type FailedOutbound = Extract<OperationDispatchResult, { outcome: 'failed' }>['outbound']
    type NotDispatchedOutbound = Extract<OperationDispatchResult, { outcome: 'not_dispatched' }>['outbound']
    type UnknownOutbound = Extract<OperationDispatchResult, { outcome: 'unknown' }>['outbound']
    const failedOutbound: FailedOutbound = true
    const notDispatchedOutbound: NotDispatchedOutbound = false
    const unknownOutbound: UnknownOutbound = true
    expect([failedOutbound, notDispatchedOutbound, unknownOutbound]).toStrictEqual([true, false, true])

    // @ts-expect-error failed outbound 只能是字面量 true
    const badFailedOutbound: FailedOutbound = false
    // @ts-expect-error not_dispatched outbound 只能是字面量 false
    const badNotDispatchedOutbound: NotDispatchedOutbound = true
    // @ts-expect-error unknown outbound 只能是字面量 true
    const badUnknownOutbound: UnknownOutbound = false
    expect([badFailedOutbound, badNotDispatchedOutbound, badUnknownOutbound]).toHaveLength(3)

    // @ts-expect-error 请求必须带 operationId
    const missingOperationId: OperationDispatchRequest = { inputVersion: 1, caller: 'agent_slice' }
    // @ts-expect-error 请求必须带 inputVersion
    const missingInputVersion: OperationDispatchRequest = { operationId: 'op-1', caller: 'agent_slice' }
    expect([missingOperationId, missingInputVersion]).toHaveLength(2)

    type CoordinatorKeys = keyof AgentSliceCoordinatorPort
    const coordinatorKeys: CoordinatorKeys[] = [
      'reportFact',
      // @ts-expect-error 协调器端口没有终态结算方法
      'settleRun',
    ]
    expect(coordinatorKeys).toHaveLength(2)
  })

  it('rejects an invalid dispatch request from the boundary before pi executes anything', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Check the device')])
    let dispatcherCalled = false
    const h = harness(snapshot, async (request) => {
      dispatcherCalled = true
      return succeededFor(request, { ok: true })
    })
    const boundary: AgentSliceToolBoundary = {
      resolveBatch: (calls) =>
        calls.map((call) => ({
          route: 'dispatch' as const,
          // 故意缺 inputVersion：运行契约必须拒绝。
          request: { operationId: 'op-missing-version', caller: 'agent_slice' as const, toolCallId: call.toolCallId } as unknown as OperationDispatchRequest,
        })),
    }
    await expect(
      h.run(boundary, [{ kind: 'message', content: [toolCallBlock('call-bad', 'device.get', { sn: 'A' })], stopReason: 'toolUse' }])
    ).rejects.toMatchObject({ name: 'AgentSliceContractError', code: 'missing_input_version' })
    expect(dispatcherCalled).toBe(false)
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request'])
    expect(h.terminals).toStrictEqual([])
  })
})

describe('UI internal command model text (v41-ui-runtime)', () => {
  const uiCommand = {
    command: 'navigate',
    operationId: 'op-ui',
    toolCallId: 'call-ui',
    route: '/devices/P-01',
  } as const
  const boundary = createAutoToolBoundary((call) => ({
    operationId: 'op-ui',
    inputVersion: 1,
    caller: 'agent_slice',
    toolCallId: call.toolCallId,
  }))

  it('renders the fixed issued text instead of serializing internal UI command data', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Open the device page')])
    const h = harness(snapshot, async (request) => succeededFor(request, uiCommand))
    const result = await h.run(boundary, [{ kind: 'message', content: [toolCallBlock('call-ui', 'device.get', { sn: 'P-01' })], stopReason: 'toolUse' }])
    expect(result.toolBatch?.results[0]?.modelText).toBe(UI_COMMAND_ISSUED_TEXT)
    expect(JSON.stringify(result.toolBatch?.results[0]?.modelText)).not.toContain('/devices/P-01')
    const executed = result.toolBatch?.results[0]
    expect(executed?.result.outcome).toBe('succeeded')
    if (executed?.result.outcome === 'succeeded') expect(executed.result.data).toStrictEqual(uiCommand)
    expect(executed?.isError).toBe(false)
  })

  it('prefers explicit non-empty modelText on generic results and rejects empty modelText', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Query the device')])
    const h = harness(snapshot, async (request) => ({
      ...succeededFor(request, { status: 'running' }),
      modelText: 'device is running',
    }))
    const result = await h.run(boundary, [{ kind: 'message', content: [toolCallBlock('call-ui', 'device.get', { sn: 'P-01' })], stopReason: 'toolUse' }])
    expect(result.toolBatch?.results[0]?.modelText).toBe('device is running')

    const request: OperationDispatchRequest = { operationId: 'op-ui', inputVersion: 1, caller: 'agent_slice' }
    expect(() => assertOperationDispatchResult({ ...succeededFor(request, { ok: true }), modelText: '' }, request)).toThrowError(AgentSliceContractError)
    expect(assertOperationDispatchResult({ ...succeededFor(request, { ok: true }), modelText: 'stable' }, request).modelText).toBe('stable')
  })
})
