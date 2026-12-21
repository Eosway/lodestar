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
  type AgentSliceModelError,
  type AgentSliceModelToolCallFact,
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

const textBlock = (text: string): TextContent => ({ type: 'text', text })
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

describe('PiAgentSliceDriver real pi-agent-core slice contract', () => {
  it('D.5 #3: preserves the W1b projection request verbatim and hides private reasoning', async () => {
    const privateCanaries = ['REASONING_PRIVATE_CANARY_W2A', 'SIGNATURE_PRIVATE_CANARY_W2A', 'ENCRYPTED_PRIVATE_CANARY_W2A']
    const entries: SessionEntry[] = [
      userEntry(1, 'What is the pump status?'),
      {
        kind: 'assistant_message',
        id: 'entry-a-2',
        conversationId: CONVERSATION,
        seq: 2,
        createdAt: CREATED_AT,
        text: 'Checking the pump.',
        toolCalls: [
          {
            operationId: 'op-status',
            toolCallId: 'call-status',
            toolName: 'device.get',
            toolKind: 'business.query',
            arguments: { sn: 'P-01' },
          },
        ],
        privateState: {
          reasoning: privateCanaries[0],
          thinkingSignature: privateCanaries[1],
          encrypted_content: privateCanaries[2],
        },
      },
      {
        kind: 'tool_result',
        id: 'entry-r-3',
        conversationId: CONVERSATION,
        seq: 3,
        createdAt: CREATED_AT,
        operationId: 'op-status',
        status: 'succeeded',
        text: '{"status":"running"}',
        truncated: false,
        isError: false,
      },
      userEntry(4, 'Thanks, summarize.'),
    ]
    const config = baseConfig()
    const snapshot = snapshotOf(entries, config)
    const originalSnapshot = JSON.parse(JSON.stringify(snapshot)) as ProjectionSnapshot

    // 系统 section 稳定排序；工具参数已摘除顶层 required，嵌套 required 保留。
    expect(snapshot.systemSections.map((section) => section.id)).toStrictEqual(['identity', 'routing'])
    expect(snapshot.system).toBe('You are Lodestar.\n\nRoute requests carefully.')
    const serializedTools = JSON.stringify(snapshot.tools)
    expect(serializedTools).not.toContain('"required":["sn"]')
    const firstToolParams = snapshot.tools[0]!.parameters as Record<string, unknown>
    const firstToolProperties = firstToolParams.properties as Record<string, Record<string, unknown>>
    expect(JSON.stringify(firstToolProperties.filter)).toContain('"required":["kind"]')

    const h = harness(snapshot, async (request) => succeededFor(request, { ok: true }))
    const result = await h.run(
      createAutoToolBoundary(() => undefined),
      [{ kind: 'message', content: [textBlock('The pump is running.')] }]
    )

    expect(result.status).toBe('turn')
    expect(result.requests).toHaveLength(1)
    const capture = result.requests[0]!
    expect(capture.messages).toStrictEqual(snapshot.messages)
    expect(capture.tools).toStrictEqual(snapshot.tools)
    expect(capture.system).toBe(snapshot.system)
    expect(JSON.stringify(capture)).toBe(JSON.stringify({ messages: snapshot.messages, tools: snapshot.tools, system: snapshot.system, model: capture.model }))
    for (const canary of privateCanaries) expect(JSON.stringify(capture)).not.toContain(canary)
    expect(JSON.stringify(snapshot)).not.toContain(privateCanaries[0]!)

    // Driver 不改写历史文本，也不修改投影输入对象。
    expect(snapshot).toStrictEqual(originalSnapshot)
    expect(result.assistant?.text).toBe('The pump is running.')
    expect(result.assistant?.privateState).toBeUndefined()
    expect(result.agentEnded).toBe(true)
    expect(h.terminals).toStrictEqual([])
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'assistant_message'])
  })

  it('D.2: a call missing a top-level required field reaches the dispatcher instead of failing pi preflight', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Read the device without providing a serial number')])
    const boundaryCalls: AgentSliceModelToolCallFact[] = []
    const dispatcherCalls: OperationDispatchRequest[] = []
    const h = harness(snapshot, async (request) => {
      dispatcherCalls.push(request)
      return succeededFor(request, { reachedDispatcher: true })
    })
    const boundary: AgentSliceToolBoundary = {
      bindLoadout(toolNames) {
        expect(toolNames).toStrictEqual(['device.command', 'device.get'])
      },
      resolveBatch(calls) {
        boundaryCalls.push(...calls)
        return calls.map((call) => ({
          route: 'dispatch' as const,
          request: { operationId: 'op-missing-arg', inputVersion: 4, caller: 'agent_slice' as const, toolCallId: call.toolCallId },
        }))
      },
    }

    const result = await h.run(boundary, [{ kind: 'message', content: [toolCallBlock('call-missing-arg', 'device.get', {})], stopReason: 'toolUse' }])

    // pi 的预检放行了缺参调用；真实分发器收到了按持久键定位的请求。
    expect(boundaryCalls).toHaveLength(1)
    const canonicalCallId = boundaryCalls[0]!.toolCallId
    expect(canonicalCallId).toMatch(/^tc_[A-Za-z0-9_-]{22,}$/)
    expect(boundaryCalls[0]).toStrictEqual({ toolCallId: canonicalCallId, toolName: 'device.get', arguments: {} })
    expect(dispatcherCalls).toStrictEqual([{ operationId: 'op-missing-arg', inputVersion: 4, caller: 'agent_slice', toolCallId: canonicalCallId }])
    expect(result.status).toBe('turn')
    expect(result.requests).toHaveLength(1)
    expect(result.toolBatch?.disposition).toBe('auto_executed')
    expect(result.toolBatch?.results).toHaveLength(1)
    expect(result.toolBatch?.results[0]?.request).toStrictEqual(dispatcherCalls[0])
    expect(result.toolBatch?.results[0]?.result.outcome).toBe('succeeded')
    expect(result.discardedPlaceholderToolResults).toBe(0)
    expect(result.toolBatch?.unresolvedToolCallIds).toStrictEqual([])
    expect(result.agentEnded).toBe(true)
    expect(result.assistant?.text).toBe('')
    expect(result.assistant?.toolCalls).toStrictEqual([{ toolCallId: canonicalCallId, toolName: 'device.get', arguments: {} }])
    // 一个批次结束后交还控制权：只有第一次模型请求，没有自动续发的第二次请求；agent_end 未触发任何结算。
    expect(h.terminals).toStrictEqual([])
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'assistant_message', 'tool_batch'])
  })

  it('R1: a mixed batch is conservatively handed to the host as a whole and never triggers an automatic next request', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Read then command the device')])
    const h = harness(snapshot, async (request) => succeededFor(request, { shouldNotBeCalled: true }))
    const boundary: AgentSliceToolBoundary = {
      resolveBatch(calls) {
        const canonicalIds = calls.map((call) => call.toolCallId)
        expect(canonicalIds).toHaveLength(2)
        expect(new Set(canonicalIds).size).toBe(2)
        for (const id of canonicalIds) expect(id).toMatch(/^tc_[A-Za-z0-9_-]{22,}$/)
        expect(calls.map((call) => call.toolName)).toStrictEqual(['device.get', 'device.command'])
        return calls.map((call) =>
          call.toolName === 'device.command'
            ? { route: 'host' as const, reason: 'approval_required' }
            : { route: 'dispatch' as const, request: { operationId: 'op-auto', inputVersion: 1, caller: 'agent_slice' as const, toolCallId: call.toolCallId } }
        )
      },
    }

    const result = await h.run(boundary, [
      {
        kind: 'message',
        content: [
          textBlock('Planning both calls.'),
          toolCallBlock('call-auto', 'device.get', { sn: 'A' }),
          toolCallBlock('call-host', 'device.command', { sn: 'B' }),
        ],
        stopReason: 'toolUse',
      },
    ])

    // 混合批次里一个调用进入人工/治理边界：整批交宿主，普通自动调用也没有被 pi 执行。
    expect(h.dispatcherCalls).toStrictEqual([])
    expect(result.status).toBe('turn')
    expect(result.toolBatch?.disposition).toBe('host_required')
    expect(result.toolBatch?.calls.map((call) => call.route)).toStrictEqual(['dispatch', 'host'])
    expect(result.toolBatch?.results).toStrictEqual([])
    expect(result.toolBatch?.unresolvedToolCallIds).toStrictEqual([])
    // pi 为被阻断调用生成的占位错误结果只在临时片段内，并被显式丢弃、不作为持久事实报告。
    expect(result.discardedPlaceholderToolResults).toBe(2)
    expect(result.requests).toHaveLength(1)
    expect(result.agentEnded).toBe(true)
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'assistant_message', 'tool_batch'])
    const serializedFacts = JSON.stringify(h.facts)
    expect(serializedFacts).not.toContain('host_dispatch_required')
    expect(serializedFacts).not.toContain('Tool execution was blocked')
    for (const fact of h.facts) {
      expect(['model_request', 'assistant_message', 'tool_batch', 'model_stopped']).toContain(fact.type)
    }
    expect(h.terminals).toStrictEqual([])
  })

  it('keeps same-name tool calls distinguishable by operationId + inputVersion and refuses interchanged results', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Read two devices')])
    const resolvedRequests: OperationDispatchRequest[] = []
    const h = harness(snapshot, async (request) => succeededFor(request, { device: request.operationId, version: request.inputVersion }))
    const boundary: AgentSliceToolBoundary = {
      resolveBatch: (calls) => {
        // 模型只给出 provider 内部 call id；边界与分发器看到的是由 runtime 签发的规范 tc_ id。
        expect(calls.map((call) => call.toolName)).toStrictEqual(['device.get', 'device.get'])
        const requests = calls.map((call, index) => ({
          operationId: index === 0 ? 'op-A' : 'op-B',
          inputVersion: index === 0 ? 1 : 7,
          caller: 'agent_slice' as const,
          toolCallId: call.toolCallId,
        }))
        resolvedRequests.splice(0, resolvedRequests.length, ...requests)
        return requests.map((request) => ({ route: 'dispatch' as const, request }))
      },
    }

    const result = await h.run(boundary, [
      {
        kind: 'message',
        content: [toolCallBlock('call-a', 'device.get', { sn: 'A' }), toolCallBlock('call-b', 'device.get', { sn: 'B' })],
        stopReason: 'toolUse',
      },
    ])

    expect(h.dispatcherCalls).toStrictEqual([resolvedRequests[0], resolvedRequests[1]])
    expect(result.toolBatch?.results.map((entry) => entry.request)).toStrictEqual([resolvedRequests[0], resolvedRequests[1]])
    expect(new Set(resolvedRequests.map((request) => request.toolCallId)).size).toBe(2)
    expect(resolvedRequests.map((request) => request.operationId)).toStrictEqual(['op-A', 'op-B'])
    expect(resolvedRequests.map((request) => request.inputVersion)).toStrictEqual([1, 7])
    expect(result.toolBatch?.results.map((entry) => entry.modelText)).toStrictEqual([
      JSON.stringify({ device: 'op-A', version: 1 }),
      JSON.stringify({ device: 'op-B', version: 7 }),
    ])
    const resultB = result.toolBatch?.results[1]?.result
    expect(resultB?.outcome).toBe('succeeded')
    // 把 op-B 的结果挂回 op-A 请求必须被契约拒绝：同工具名不能掩盖身份互换。
    expect(() => assertOperationDispatchResult(resultB, resolvedRequests[0])).toThrowError(AgentSliceContractError)
  })

  it('returns model_error from a scripted provider error without reporting an assistant fact or settling the run', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Trigger a model error')])
    const h = harness(snapshot, async (request) => succeededFor(request, { ok: true }))
    const result = await h.run(
      createAutoToolBoundary(() => undefined),
      [{ kind: 'error', errorMessage: 'scripted provider failure' }]
    )

    expect(result.status).toBe('model_error')
    expect(result.assistant).toBeUndefined()
    expect(result.toolBatch).toBeUndefined()
    expect(result.agentEnded).toBe(true)
    expect(result.requests).toHaveLength(1)
    expect(result.errorMessage).toContain('scripted provider failure')
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'model_stopped'])
    expect(h.terminals).toStrictEqual([])
  })

  it('treats a length stop as model_length without fabricating a completed assistant fact', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Truncate the output')])
    const h = harness(snapshot, async (request) => succeededFor(request, { ok: true }))
    const result = await h.run(
      createAutoToolBoundary(() => undefined),
      [{ kind: 'message', content: [toolCallBlock('call-truncated', 'device.get', { sn: 'A' })], stopReason: 'length' }]
    )

    expect(result.status).toBe('model_length')
    expect(result.assistant).toBeUndefined()
    expect(result.toolBatch).toBeUndefined()
    expect(result.agentEnded).toBe(true)
    expect(result.requests).toHaveLength(1)
    expect(h.dispatcherCalls).toStrictEqual([])
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'model_stopped'])
    expect(h.terminals).toStrictEqual([])
  })

  it('discards a temporary slice and rebuilds deterministically from the same persistent projection', async () => {
    const entries: SessionEntry[] = [
      userEntry(1, 'First question'),
      {
        kind: 'assistant_message',
        id: 'entry-a-2',
        conversationId: CONVERSATION,
        seq: 2,
        createdAt: CREATED_AT,
        text: 'First answer',
        toolCalls: [],
      },
      userEntry(3, 'Second question'),
    ]
    const snapshot = snapshotOf(entries)
    const frozen = JSON.stringify(snapshot)
    const steps: ScriptedStep[] = [{ kind: 'message', content: [textBlock('Rebuilt answer')] }]

    const first = harness(snapshot, async (request) => succeededFor(request, { ok: true }))
    const firstResult = await first.run(
      createAutoToolBoundary(() => undefined),
      steps
    )
    // 丢弃第一个临时片段后，同一份持久投影重新建一个新的临时 Agent 片段。
    const second = harness(snapshot, async (request) => succeededFor(request, { ok: true }))
    const secondResult = await second.run(
      createAutoToolBoundary(() => undefined),
      steps
    )

    expect(JSON.stringify(snapshot)).toBe(frozen)
    expect(secondResult.status).toBe('turn')
    expect(secondResult.requests[0]).toStrictEqual(firstResult.requests[0])
    expect(JSON.stringify(secondResult.requests[0])).toBe(JSON.stringify(firstResult.requests[0]))
    expect(secondResult.assistant?.text).toBe('Rebuilt answer')
    expect(first.terminals).toStrictEqual([])
    expect(second.terminals).toStrictEqual([])
  })
})

describe('AgentSliceDriver structured model error metadata (W3+W4 M-04 runtime)', () => {
  function errorAssistantWithDiagnostics(model: Model<Api>, errorMessage: string, diagnostics: NonNullable<AssistantMessage['diagnostics']>): AssistantMessage {
    return {
      ...assistantMessage(model, [], 'error', errorMessage),
      diagnostics,
    }
  }

  async function runWithStream(streamFn: StreamFn): Promise<{ h: Harness; result: AgentSliceResult }> {
    const snapshot = snapshotOf([userEntry(1, 'Trigger a model error')])
    const h = harness(snapshot, async (request) => succeededFor(request, { ok: true }))
    const result = await h.run(
      createAutoToolBoundary(() => undefined),
      [],
      { streamFn }
    )
    return { h, result }
  }

  function errorEventStream(streamError: AssistantMessage): StreamFn {
    return (model) => {
      const stream = createAssistantMessageEventStream()
      const partial = assistantMessage(model, [], 'error', streamError.errorMessage)
      stream.push({ type: 'start', partial })
      stream.push({ type: 'error', reason: 'error', error: streamError })
      return stream
    }
  }

  it('prefers structured diagnostics status over misleading api-key text in error messages', async () => {
    const errorMessage = 'OpenAI API error (503): Service Unavailable: invalid api key pool'
    const streamFn: StreamFn = (model) =>
      errorEventStream(
        errorAssistantWithDiagnostics(model, errorMessage, [
          {
            type: 'provider_failure',
            timestamp: 1,
            details: { status: 503, error: { code: 'upstream_busy', type: 'service_unavailable' } },
          },
        ])
      )(model, {} as never)

    const { h, result } = await runWithStream(streamFn)

    expect(result.status).toBe('model_error')
    expect(result.modelError).toStrictEqual({
      status: 503,
      code: 'upstream_busy',
      errorType: 'service_unavailable',
      retryable: true,
      kind: 'unavailable',
      message: errorMessage,
    })
    expect(h.facts.at(-1)).toMatchObject({ type: 'model_stopped', stopReason: 'error', errorMessage, modelError: result.modelError })
    expect(h.terminals).toStrictEqual([])
  })

  it('extracts provider error status/code/type from real pi-messages diagnostic details', async () => {
    const errorMessage = '401 Unauthorized: invalid api key pool'
    const streamFn = errorEventStream({
      ...assistantMessage(TEST_MODEL, [], 'error', errorMessage),
      diagnostics: [
        {
          type: 'pi_messages_response_failure',
          timestamp: 1,
          error: { name: 'PiMessagesResponseError', message: errorMessage, code: 'invalid_api_key' },
          details: {
            version: 1,
            provider: 'w2a-test-provider',
            model: TEST_MODEL.id,
            url: 'http://127.0.0.1:0',
            status: 401,
            statusText: 'Unauthorized',
            error: { message: 'invalid api key pool', code: 'invalid_api_key', type: 'authentication_error' },
          },
        },
      ],
    })

    const { h, result } = await runWithStream(streamFn)

    expect(result.modelError).toStrictEqual({
      status: 401,
      code: 'invalid_api_key',
      errorType: 'authentication_error',
      retryable: false,
      kind: 'auth',
      message: errorMessage,
    })
    const stopped = h.facts.find((fact) => fact.type === 'model_stopped')
    expect(stopped?.modelError).toStrictEqual(result.modelError)
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'model_stopped'])
    expect(h.terminals).toStrictEqual([])
  })

  it('captures structured status from a synchronously thrown streamFn error with status priority', async () => {
    const streamFn: StreamFn = () => {
      throw Object.assign(new Error('503 Service Unavailable: invalid api key pool'), {
        status: 401,
        code: 'invalid_api_key',
        name: 'AuthenticationError',
      })
    }

    const { h, result } = await runWithStream(streamFn)

    expect(result.status).toBe('model_error')
    expect(result.errorMessage).toBe('503 Service Unavailable: invalid api key pool')
    expect(result.modelError).toStrictEqual({
      status: 401,
      code: 'invalid_api_key',
      errorType: 'AuthenticationError',
      retryable: false,
      kind: 'auth',
      message: '503 Service Unavailable: invalid api key pool',
    })
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'model_stopped'])
    expect(h.facts.at(-1)).toMatchObject({ type: 'model_stopped', stopReason: 'error', modelError: result.modelError })
    expect(h.terminals).toStrictEqual([])
  })

  it('captures structured status from a rejected promise-returning streamFn (429 rate limit)', async () => {
    const streamFn: StreamFn = () => Promise.reject(Object.assign(new Error('rate limit exceeded'), { status: 429, code: 'rate_limit_exceeded' }))

    const { h, result } = await runWithStream(streamFn)

    expect(result.modelError).toStrictEqual({
      status: 429,
      code: 'rate_limit_exceeded',
      retryable: true,
      kind: 'rate_limit',
      message: 'rate limit exceeded',
    })
    expect(result.status).toBe('model_error')
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'model_stopped'])
    expect(h.terminals).toStrictEqual([])
  })

  it('classifies structured timeout codes without HTTP status', async () => {
    const streamFn: StreamFn = () => {
      throw Object.assign(new Error('socket closed'), { code: 'ETIMEDOUT', name: 'TimeoutError' })
    }

    const { result } = await runWithStream(streamFn)

    expect(result.modelError).toStrictEqual({
      code: 'ETIMEDOUT',
      errorType: 'TimeoutError',
      retryable: true,
      kind: 'timeout',
      message: 'socket closed',
    })
  })

  it('parses mixed 503 + invalid api key text only as fallback when no structured fields exist', async () => {
    const errorMessage = '503 Service Unavailable: invalid api key pool'
    const { result } = await runWithStream(errorEventStream(assistantMessage(TEST_MODEL, [], 'error', errorMessage)))

    expect(result.modelError).toStrictEqual({
      status: 503,
      retryable: true,
      kind: 'unavailable',
      message: errorMessage,
    })
    expect(Object.keys(result.modelError ?? {})).toStrictEqual(['status', 'retryable', 'kind', 'message'])
  })

  it('falls back to kind other when no structured field or diagnostic status exists', async () => {
    const errorMessage = 'scripted provider failure'
    const { h, result } = await runWithStream(errorEventStream(assistantMessage(TEST_MODEL, [], 'error', errorMessage)))

    expect(result.modelError).toStrictEqual({
      retryable: false,
      kind: 'other',
      message: errorMessage,
    })
    expect(h.facts.at(-1)).toStrictEqual({
      type: 'model_stopped',
      stopReason: 'error',
      errorMessage,
      modelError: result.modelError,
    })
  })

  it('keeps error output valid when the error event carries no errorMessage', async () => {
    const { result } = await runWithStream(errorEventStream(assistantMessage(TEST_MODEL, [], 'error')))

    expect(result.status).toBe('model_error')
    expect('errorMessage' in result).toBe(false)
    expect(result.modelError).toStrictEqual({
      retryable: false,
      kind: 'other',
      message: 'model error',
    })
  })

  it('captures diagnostics from an asynchronously emitted stream error event after a promise-returning streamFn', async () => {
    const streamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream()
      const errorMessage = '429 Too Many Requests'
      const message = errorAssistantWithDiagnostics(model, errorMessage, [
        { type: 'provider_failure', timestamp: 1, details: { status: 429, errorCode: 'rate_limit_exceeded' } },
      ])
      queueMicrotask(() => {
        queueMicrotask(() => {
          const partial = assistantMessage(model, [], 'error', errorMessage)
          stream.push({ type: 'start', partial })
          stream.push({ type: 'error', reason: 'error', error: message })
        })
      })
      return Promise.resolve(stream)
    }

    const { result } = await runWithStream(streamFn)

    expect(result.modelError).toStrictEqual({
      status: 429,
      code: 'rate_limit_exceeded',
      retryable: true,
      kind: 'rate_limit',
      message: '429 Too Many Requests',
    })
  })

  it('keeps no-error results and facts byte-identical with no modelError key', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Hello')])
    const runOnce = async (): Promise<{ h: Harness; result: AgentSliceResult }> => {
      const h = harness(snapshot, async (request) => succeededFor(request, { ok: true }))
      const result = await h.run(
        createAutoToolBoundary(() => undefined),
        [{ kind: 'message', content: [textBlock('Hi')] }]
      )
      return { h, result }
    }
    const first = await runOnce()
    const second = await runOnce()
    const expectedError: AgentSliceModelError | undefined = undefined

    expect(JSON.stringify(first.result)).toBe(JSON.stringify(second.result))
    expect('modelError' in first.result).toBe(false)
    expect(Object.keys(first.result)).not.toContain('modelError')
    expect(JSON.stringify(first.h.facts)).not.toContain('modelError')
    expect(expectedError).toBeUndefined()
  })
})
