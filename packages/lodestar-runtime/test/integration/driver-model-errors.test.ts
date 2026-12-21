import { describe, expect, it } from 'vitest'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type TextContent, type ToolCall } from '@earendil-works/pi-ai'

import {
  createAgentSliceDriver,
  createAutoToolBoundary,
  projectSessionEntries,
  type AgentSliceCommand,
  type AgentSliceCoordinatorPort,
  type AgentSliceFact,
  type AgentSliceModelError,
  type AgentSliceResult,
  type AgentSliceToolBoundary,
  type OperationDispatchPort,
  type OperationDispatchRequest,
  type OperationDispatchResult,
  type ProjectionConfig,
  type ProjectionSnapshot,
  type SessionEntry,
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
