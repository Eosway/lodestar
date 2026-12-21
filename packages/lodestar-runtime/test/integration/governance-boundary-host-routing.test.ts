import { describe, expect, it } from 'vitest'

import type { StreamFn } from '@earendil-works/pi-agent-core'

import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type TextContent, type ToolCall } from '@earendil-works/pi-ai'

import {
  createAgentSliceDriver,
  createGovernedToolBoundary,
  createUserInputEntry,
  projectSessionEntries,
  type AgentSliceCommand,
  type AgentSliceCoordinatorPort,
  type AgentSliceFact,
  type AgentSliceModelToolCallFact,
  type AgentSliceToolBoundary,
  type GovernanceBatchCallBinding,
  type OperationDispatchPort,
  type OperationDispatchRequest,
  type OperationDispatchResult,
  type ProjectionConfig,
  type ProjectionSnapshot,
  type TransportRequest,
} from '../../src/index.js'

const CONVERSATION = 'conv-w3a'
const RUN_ID = 'run_w3a'
const AT = '2026-12-18T00:00:00.000Z'

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const TEST_MODEL: Model<Api> = {
  id: 'w3a-scripted-model',
  name: 'W3a Scripted Model',
  api: 'w3a-test-api',
  provider: 'w3a-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

function config(): ProjectionConfig {
  return {
    systemSections: [
      { id: 'routing', order: 2, content: 'Route requests carefully.' },
      { id: 'identity', order: 1, content: 'You are Lodestar.' },
    ],
    toolLoadout: [
      {
        name: 'device.get',
        kind: 'business.query',
        description: 'Read one device.',
        parameters: {
          type: 'object',
          properties: { sn: { type: 'string' }, filter: { type: 'object', required: ['kind'], properties: { kind: { type: 'string' } } } },
          required: ['sn'],
        },
      },
      {
        name: 'device.command',
        kind: 'business.command',
        description: 'Send a governed device command.',
        parameters: {
          type: 'object',
          properties: { sn: { type: 'string' }, level: { type: 'string' } },
          required: ['sn', 'level'],
        },
      },
    ],
    budget: { maxContextBytes: 128_000 },
    model: { model: TEST_MODEL.id, provider: String(TEST_MODEL.provider), api: String(TEST_MODEL.api) },
  }
}

function snapshot(): ProjectionSnapshot {
  const entry = createUserInputEntry({
    id: 'entry-1',
    conversationId: CONVERSATION,
    seq: 1,
    createdAt: AT,
    text: 'Check the device and send a command.',
  })
  const result = projectSessionEntries([entry], config())
  if (result.kind !== 'complete') throw new Error(`projection failed: ${result.kind}`)
  return result.snapshot
}

function assistantMessage(model: Model<Api>, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason,
    timestamp: 1_700_000_000_000,
  }
}

function textBlock(text: string): TextContent {
  return { type: 'text', text }
}

function toolCallBlock(id: string, name: string, args: ToolCall['arguments']): ToolCall {
  return { type: 'toolCall', id, name, arguments: args }
}

type ScriptedStep = readonly (string | TextContent | ToolCall)[]

function scriptedStream(steps: readonly ScriptedStep[]): { streamFn: StreamFn; contexts: unknown[] } {
  const contexts: unknown[] = []
  let index = 0
  const streamFn: StreamFn = (model, context) => {
    contexts.push(JSON.parse(JSON.stringify(context)) as unknown)
    const step = steps[index]
    index += 1
    const stream = createAssistantMessageEventStream()
    if (step === undefined) {
      const message = assistantMessage(model, [], 'error')
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'error', reason: 'error', error: message })
      return stream
    }
    const toolUse = step.some((item) => typeof item === 'object' && item.type === 'toolCall')
    const stopReason: AssistantMessage['stopReason'] = toolUse ? 'toolUse' : 'stop'
    const message = assistantMessage(model, step as AssistantMessage['content'], stopReason)
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: toolUse ? 'toolUse' : 'stop', message })
    return stream
  }
  return { streamFn, contexts }
}

function succeeded(request: OperationDispatchRequest, data: unknown): OperationDispatchResult {
  return {
    outcome: 'succeeded',
    operationId: request.operationId,
    inputVersion: request.inputVersion,
    outbound: true,
    data,
    elapsedMs: 1,
    waitMs: 0,
    auditId: `audit_${request.operationId}`,
  }
}

function governedRun(
  boundary: AgentSliceToolBoundary,
  steps: readonly ScriptedStep[],
  options: {
    dispatch: (request: OperationDispatchRequest, signal?: AbortSignal) => Promise<OperationDispatchResult>
    facts?: AgentSliceFact[]
    persisted?: string[]
    dispatcherCalls?: OperationDispatchRequest[]
  }
): { run: ReturnType<ReturnType<typeof createAgentSliceDriver>['run']>; facts: AgentSliceFact[]; contexts: unknown[] } {
  const facts = options.facts ?? []
  const persisted = options.persisted ?? []
  const dispatcherCalls = options.dispatcherCalls ?? []
  const coordinator: AgentSliceCoordinatorPort = {
    reportFact(fact) {
      facts.push(fact)
      if (fact.type === 'tool_batch' && fact.batch.disposition === 'auto_executed') {
        persisted.push(...fact.batch.results.map((item) => item.modelText))
      }
    },
  }
  const dispatcher: OperationDispatchPort = {
    async dispatch(request, signal) {
      dispatcherCalls.push(request)
      return options.dispatch(request, signal)
    },
  }
  const { streamFn, contexts } = scriptedStream(steps)
  const command: AgentSliceCommand = {
    projection: snapshot(),
    model: TEST_MODEL,
    streamFn,
    dispatcher,
    toolBoundary: boundary,
    coordinator,
  }
  return { run: createAgentSliceDriver().run(command), facts, contexts }
}

function boundaryWith(
  bindings: (calls: readonly AgentSliceModelToolCallFact[]) => readonly GovernanceBatchCallBinding[],
  requiresHost?: (call: AgentSliceModelToolCallFact) => boolean
): AgentSliceToolBoundary {
  return createGovernedToolBoundary({ runId: RUN_ID, bindBatch: bindings, ...(requiresHost === undefined ? {} : { requiresHost }) })
}

describe('governed tool boundary with real pi-agent-core', () => {
  it('does not call runTool in an all-auto batch when a host route appears, and sends no second model request', async () => {
    const facts: AgentSliceFact[] = []
    const persisted: string[] = []
    const dispatcherCalls: OperationDispatchRequest[] = []
    let runToolCalls = 0
    let backendCalls = 0
    const backendRequests: TransportRequest[] = []

    const boundary = boundaryWith((calls) =>
      calls.map((call): GovernanceBatchCallBinding => {
        if (call.toolName === 'device.command') {
          return { toolCallId: call.toolCallId, toolName: call.toolName, disposition: 'host', hostReason: 'approval_required' }
        }
        return {
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          disposition: 'dispatch',
          operationId: 'op_get_1',
          inputVersion: 1,
          runId: RUN_ID,
        }
      })
    )

    const steps: ScriptedStep[] = [
      [
        textBlock('I will read and then write.'),
        toolCallBlock('call_get', 'device.get', { sn: 'SN-1' }),
        toolCallBlock('call_cmd', 'device.command', { sn: 'SN-1', level: 'high' }),
      ],
      [textBlock('UNEXPECTED SECOND MODEL REQUEST')],
    ]
    const { run, contexts } = governedRun(boundary, steps, {
      facts,
      persisted,
      dispatcherCalls,
      dispatch: async (request) => {
        runToolCalls += 1
        backendCalls += 1
        backendRequests.push({ method: 'GET', path: `/backend/${request.operationId}` })
        return succeeded(request, `BACKEND_${request.operationId}`)
      },
    })
    const result = await run

    expect(dispatcherCalls).toHaveLength(0)
    expect(runToolCalls).toBe(0)
    expect(backendCalls).toBe(0)
    expect(backendRequests).toHaveLength(0)
    expect(contexts).toHaveLength(1)
    expect(result.requests).toHaveLength(1)
    expect(result.status).toBe('turn')
    expect(result.agentEnded).toBe(true)
    expect(result.toolBatch?.disposition).toBe('host_required')
    expect(result.toolBatch?.results).toEqual([])
    expect(result.toolBatch?.calls.map((call) => call.route)).toEqual(['host', 'host'])
    expect(result.toolBatch?.calls[1]).toMatchObject({ route: 'host', hostReason: 'approval_required' })
    expect(result.toolBatch?.calls[0]).toMatchObject({ route: 'host', hostReason: 'batch_host_required' })
    expect(result.discardedPlaceholderToolResults).toBe(2)
    expect(persisted).toEqual([])
    expect(facts.map((fact) => fact.type)).toEqual(['model_request', 'assistant_message', 'tool_batch'])
    const factsText = JSON.stringify(facts)
    expect(factsText).not.toContain('Tool execution was blocked')
    expect(factsText).not.toContain('host_dispatch_required')
    expect(factsText).not.toContain('UNEXPECTED SECOND MODEL REQUEST')
    expect(result.assistant?.text).toContain('I will read and then write.')
  })
})
