import { describe, expect, it } from 'vitest'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type TextContent, type ToolCall } from '@earendil-works/pi-ai'

import {
  AgentSliceContractError,
  assertOperationDispatchResult,
  createAgentSliceDriver,
  createAutoToolBoundary,
  projectSessionEntries,
  type AgentSliceCommand,
  type AgentSliceCoordinatorPort,
  type AgentSliceFact,
  type AgentSliceModelToolCallFact,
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
    const frozen = JSON.parse(JSON.stringify(snapshot)) as ProjectionSnapshot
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

    expect(snapshot).toStrictEqual(frozen)
    expect(secondResult.status).toBe('turn')
    expect(secondResult.requests[0]).toStrictEqual(firstResult.requests[0])
    expect(Object.keys(secondResult.requests[0] ?? {}).sort()).toStrictEqual(['messages', 'model', 'system', 'tools'])
    expect(secondResult.assistant?.text).toBe('Rebuilt answer')
    expect(first.terminals).toStrictEqual([])
    expect(second.terminals).toStrictEqual([])
  })
})
