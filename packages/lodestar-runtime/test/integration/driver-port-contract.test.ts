import { describe, expect, it } from 'vitest'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type TextContent, type ToolCall } from '@earendil-works/pi-ai'

import {
  createAgentSliceDriver,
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

describe('AgentSliceDriver port contract', () => {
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
