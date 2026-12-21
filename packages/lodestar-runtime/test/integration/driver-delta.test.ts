import { describe, expect, it } from 'vitest'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type TextContent, type ToolCall } from '@earendil-works/pi-ai'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

import {
  createAgentSliceDriver,
  createAutoToolBoundary,
  projectSessionEntries,
  type AgentSliceCoordinatorPort,
  type AgentSliceFact,
  type OperationDispatchPort,
  type OperationDispatchRequest,
  type OperationDispatchResult,
  type ProjectionConfig,
  type ProjectionSnapshot,
  type UserInputEntry,
} from '../../src/index.js'

const CONVERSATION = 'conv-w3d'
const CREATED_AT = '2026-12-18T00:00:00.000Z'

type MessageDeltaFrame = Extract<TransientDeltaFrame, { type: 'message.delta' }>

function messageDeltas(frames: readonly TransientDeltaFrame[]): MessageDeltaFrame[] {
  return frames.filter((frame): frame is MessageDeltaFrame => frame.type === 'message.delta')
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const TEST_MODEL: Model<Api> = {
  id: 'gpt-w3d-scripted',
  name: 'W3d Scripted Model',
  api: 'w3d-test-api',
  provider: 'w3d-test-provider',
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

const toolSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: { sn: { type: 'string' } },
  required: ['sn'],
}

const baseConfig: ProjectionConfig = {
  systemSections: [{ id: 'identity', order: 1, content: 'You are Lodestar.' }],
  toolLoadout: [
    {
      name: 'device.get',
      kind: 'business.query',
      description: 'Read one device by serial number.',
      parameters: toolSchema,
    },
  ],
  budget: { maxContextBytes: 128_000 },
  model: { model: TEST_MODEL.id, provider: String(TEST_MODEL.provider), api: String(TEST_MODEL.api) },
}

function snapshotOf(entries: readonly UserInputEntry[], config: ProjectionConfig = baseConfig): ProjectionSnapshot {
  const result = projectSessionEntries(entries, config)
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

const textBlock = (text: string): TextContent => ({ type: 'text', text })
const toolCallBlock = (id: string, name: string, args: ToolCall['arguments']): ToolCall => ({
  type: 'toolCall',
  id,
  name,
  arguments: args,
})

interface StreamSpec {
  readonly deltas: readonly string[]
  readonly stopReason: AssistantMessage['stopReason']
  readonly finalContent: (accumulated: string) => AssistantMessage['content']
}

function scriptedStream(spec: StreamSpec): StreamFn {
  return (model) => {
    const stream = createAssistantMessageEventStream()
    let accumulated = ''
    let partial = assistantMessage(model, [textBlock('')], spec.stopReason)
    stream.push({ type: 'start', partial })
    stream.push({ type: 'text_start', contentIndex: 0, partial })
    for (const delta of spec.deltas) {
      accumulated += delta
      partial = assistantMessage(model, [textBlock(accumulated)], spec.stopReason)
      stream.push({ type: 'text_delta', contentIndex: 0, delta, partial })
    }
    stream.push({ type: 'text_end', contentIndex: 0, content: accumulated, partial })
    const finalMessage = assistantMessage(model, spec.finalContent(accumulated), spec.stopReason)
    for (let contentIndex = 0; contentIndex < finalMessage.content.length; contentIndex += 1) {
      const block = finalMessage.content[contentIndex]
      if (block === undefined || block.type !== 'toolCall') continue
      stream.push({ type: 'toolcall_start', contentIndex, partial: finalMessage })
      stream.push({ type: 'toolcall_delta', contentIndex, delta: JSON.stringify(block.arguments), partial: finalMessage })
      stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: finalMessage })
    }
    stream.push({ type: 'done', reason: spec.stopReason === 'toolUse' ? 'toolUse' : 'stop', message: finalMessage })
    return stream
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

interface Harness {
  readonly facts: AgentSliceFact[]
  readonly dispatcherCalls: OperationDispatchRequest[]
  readonly coordinator: AgentSliceCoordinatorPort
  readonly dispatcher: OperationDispatchPort
  readonly driver: ReturnType<typeof createAgentSliceDriver>
}

function harness(onDispatch?: (request: OperationDispatchRequest) => void): Harness {
  const facts: AgentSliceFact[] = []
  const dispatcherCalls: OperationDispatchRequest[] = []
  const coordinator: AgentSliceCoordinatorPort = {
    reportFact(fact) {
      facts.push(fact)
    },
  }
  const dispatcher: OperationDispatchPort = {
    async dispatch(request) {
      dispatcherCalls.push(request)
      onDispatch?.(request)
      return succeededFor(request, { ok: true })
    },
  }
  return {
    facts,
    dispatcherCalls,
    coordinator,
    dispatcher,
    driver: createAgentSliceDriver(),
  }
}

const baseRun = (h: Harness, snapshot: ProjectionSnapshot, streamFn: StreamFn) => ({
  projection: snapshot,
  model: TEST_MODEL,
  streamFn,
  dispatcher: h.dispatcher,
  toolBoundary: createAutoToolBoundary(() => undefined),
  coordinator: h.coordinator,
})

describe('AgentSliceDriver transient delta observation port (W3d)', () => {
  it('emits ordered text delta frames from real pi streaming events with exact fields and no seq/at', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Stream the answer')])
    const h = harness()
    const frames: TransientDeltaFrame[] = []
    const result = await h.driver.run({
      ...baseRun(
        h,
        snapshot,
        scriptedStream({
          deltas: ['Hel', 'lo', '!'],
          stopReason: 'stop',
          finalContent: (text) => [textBlock(text)],
        })
      ),
      runId: 'run_delta_1',
      deltaObserver: {
        onDelta(frame) {
          frames.push(frame)
        },
      },
    })

    expect(result.status).toBe('turn')
    expect(result.deltaObserverErrors).toBe(0)
    const deltas = messageDeltas(frames)
    expect(deltas.map((frame) => frame.text)).toStrictEqual(['Hel', 'lo', '!'])
    const messageId = deltas[0]!.messageId
    const attemptId = deltas[0]!.attemptId
    expect(attemptId).toMatch(/^attempt_[A-Za-z0-9_-]{22}$/)
    expect(result.attemptId).toBe(attemptId)
    expect(messageId).toMatch(/^run_delta_1:attempt_[A-Za-z0-9_-]+:message:\d+:1$/)
    for (const frame of deltas) {
      expect(frame).toStrictEqual({
        v: 2,
        type: 'message.delta',
        runId: 'run_delta_1',
        messageId,
        text: frame.text,
        attemptId,
      })
      expect(Object.keys(frame)).toStrictEqual(['v', 'type', 'runId', 'messageId', 'text', 'attemptId'])
      expect('seq' in frame).toBe(false)
      expect('at' in frame).toBe(false)
    }
    expect(result.assistant?.text).toBe('Hello!')
    // 瞬态 delta 只经观察端口，不进入持久事实链/协调器报告。
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'assistant_message'])
    expect(JSON.stringify(h.facts)).not.toContain('"type":"message.delta"')
    expect(JSON.stringify(h.facts)).not.toContain('"message.delta"')
    // 轮次结束后不再发出 delta。
    const frameCountAtReturn = frames.length
    await Promise.resolve()
    expect(frames).toHaveLength(frameCountAtReturn)
  })

  it('generates attemptId for observer frames and preserves no-observer facts, requests and result bytes', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Compare observer modes')])
    const stream = (): StreamFn => scriptedStream({ deltas: ['A', 'B'], stopReason: 'stop', finalContent: (text) => [textBlock(text)] })

    const observedHarness = harness()
    const observedFrames: TransientDeltaFrame[] = []
    const observed = await observedHarness.driver.run({
      ...baseRun(observedHarness, snapshot, stream()),
      runId: 'run_delta_2',
      deltaObserver: {
        onDelta(frame) {
          observedFrames.push(frame)
        },
      },
    })
    const plainHarness = harness()
    const plain = await plainHarness.driver.run(baseRun(plainHarness, snapshot, stream()))

    expect(observedFrames).toHaveLength(2)
    const observedDeltas = messageDeltas(observedFrames)
    expect(observedDeltas[0]!.messageId).toMatch(/^run_delta_2:attempt_[A-Za-z0-9_-]+:message:\d+:1$/)
    expect(observedDeltas[0]).toStrictEqual({
      v: 2,
      type: 'message.delta',
      runId: 'run_delta_2',
      messageId: observedDeltas[0]!.messageId,
      text: 'A',
      attemptId: observedDeltas[0]!.attemptId,
    })
    expect(observedDeltas[0]!.attemptId).toMatch(/^attempt_[A-Za-z0-9_-]{22}$/)
    expect(observed.attemptId).toBe(observedDeltas[0]!.attemptId)
    expect(Object.keys(observedDeltas[0]!)).toStrictEqual(['v', 'type', 'runId', 'messageId', 'text', 'attemptId'])
    expect(observed.deltaObserverErrors).toBe(0)
    expect('deltaObserverErrors' in plain).toBe(false)
    expect('attemptId' in plain).toBe(false)
    expect(observedHarness.facts).toStrictEqual(plainHarness.facts)
    expect(observed.requests).toStrictEqual(plain.requests)
    expect(observed.assistant).toStrictEqual(plain.assistant)
    expect(observed.toolBatch).toStrictEqual(plain.toolBatch)
    const observedBase = { ...observed }
    delete observedBase.deltaObserverErrors
    delete observedBase.attemptId
    expect(observed.deltaObserverErrors).toBe(0)
    expect(JSON.stringify(observedBase)).toBe(JSON.stringify(plain))

    // 观察端口需要 run 上下文；缺失 runId 或非法观察者必须在进入 pi 前被拒绝。
    const missingRunIdHarness = harness()
    await expect(
      missingRunIdHarness.driver.run({
        ...baseRun(missingRunIdHarness, snapshot, stream()),
        deltaObserver: { onDelta() {} },
      })
    ).rejects.toMatchObject({ name: 'AgentSliceContractError', code: 'invalid_delta_port' })
    const badObserverHarness = harness()
    await expect(
      badObserverHarness.driver.run({
        ...baseRun(badObserverHarness, snapshot, stream()),
        runId: 'run_bad_observer',
        deltaObserver: { onDelta: 'not-a-function' } as unknown as { onDelta: (frame: TransientDeltaFrame) => void },
      })
    ).rejects.toMatchObject({ name: 'AgentSliceContractError', code: 'invalid_delta_port' })
    const badAttemptHarness = harness()
    const injectedAttemptCommand = Object.assign(
      {
        ...baseRun(badAttemptHarness, snapshot, stream()),
        runId: 'run_bad_attempt',
      },
      { attemptId: '' }
    )
    await expect(badAttemptHarness.driver.run(injectedAttemptCommand)).rejects.toMatchObject({ name: 'AgentSliceContractError', code: 'invalid_delta_port' })
  })

  it('isolates observer exceptions without affecting streaming, assistant commit or reported facts', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Keep going despite observer failure')])
    const h = harness()
    const observedTexts: string[] = []
    const result = await h.driver.run({
      ...baseRun(h, snapshot, scriptedStream({ deltas: ['A', 'B', 'C'], stopReason: 'stop', finalContent: (text) => [textBlock(text)] })),
      runId: 'run_delta_3',
      deltaObserver: {
        onDelta(frame) {
          if (frame.type !== 'message.delta') throw new Error('expected message.delta')
          observedTexts.push(frame.text)
          throw new Error('observer_down_canary')
        },
      },
    })

    expect(result.status).toBe('turn')
    expect(result.assistant?.text).toBe('ABC')
    expect(observedTexts).toStrictEqual(['A', 'B', 'C'])
    expect(result.deltaObserverErrors).toBe(3)
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'assistant_message'])
    expect(JSON.stringify(h.facts)).not.toContain('observer_down_canary')
    expect(JSON.stringify(result)).not.toContain('observer_down_canary')
    expect(result.agentEnded).toBe(true)
  })

  it('stops observing at message/turn end and never observes tool execution or placeholder lifecycle', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Check the device')])
    const frames: TransientDeltaFrame[] = []
    let framesDuringDispatch = -1
    const h = harness(() => {
      framesDuringDispatch = frames.length
    })
    const boundary = createAutoToolBoundary((call) => ({
      operationId: 'op-w3d-1',
      inputVersion: 1,
      caller: 'agent_slice',
      toolCallId: call.toolCallId,
    }))
    const result = await h.driver.run({
      ...baseRun(
        h,
        snapshot,
        scriptedStream({
          deltas: ['Checking.'],
          stopReason: 'toolUse',
          finalContent: (text) => [textBlock(text), toolCallBlock('call-w3d-1', 'device.get', { sn: 'A' })],
        })
      ),
      toolBoundary: boundary,
      runId: 'run_delta_4',
      deltaObserver: {
        onDelta(frame) {
          frames.push(frame)
        },
      },
    })

    expect(result.status).toBe('turn')
    expect(result.toolBatch?.disposition).toBe('auto_executed')
    expect(h.dispatcherCalls).toHaveLength(1)
    expect(framesDuringDispatch).toBe(2)
    expect(messageDeltas(frames).map((frame) => frame.text)).toStrictEqual(['Checking.'])
    const toolFrames = frames.filter((frame) => frame.type === 'tool.call.generated')
    expect(toolFrames).toHaveLength(1)
    expect(toolFrames[0]).toMatchObject({ toolName: 'device.get', index: 0, toolCallId: result.toolBatch?.results[0]?.toolCallId })
    expect(result.assistant?.text).toBe('Checking.')
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'assistant_message', 'tool_batch'])
    expect(result.requests).toHaveLength(1)
    expect(frames).toHaveLength(2)
  })

  it('uses the coordinator-provided assistantEntryId verbatim for every delta frame in the call', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Use the coordinator entry id')])
    const h = harness()
    const frames: TransientDeltaFrame[] = []
    const assistantEntryId = 'entry_assistant_from_coordinator_01'
    const result = await h.driver.run({
      ...baseRun(h, snapshot, scriptedStream({ deltas: ['A', 'B', 'C'], stopReason: 'stop', finalContent: (text) => [textBlock(text)] })),
      runId: 'run_delta_5',
      assistantEntryId,
      deltaObserver: {
        onDelta(frame) {
          frames.push(frame)
        },
      },
    })

    expect(result.status).toBe('turn')
    expect(frames).toHaveLength(3)
    const deltaFrames = messageDeltas(frames)
    expect(deltaFrames.map((frame) => frame.messageId)).toStrictEqual([assistantEntryId, assistantEntryId, assistantEntryId])
    for (const frame of deltaFrames) {
      expect(frame.messageId).toBe(assistantEntryId)
      expect(frame.runId).toBe('run_delta_5')
      expect(frame.attemptId).toMatch(/^attempt_[A-Za-z0-9_-]{22}$/)
      expect(frame.attemptId).toBe(result.attemptId)
      expect(Object.keys(frame)).toStrictEqual(['v', 'type', 'runId', 'messageId', 'text', 'attemptId'])
    }
    expect(result.assistant?.text).toBe('ABC')
  })

  it('never reuses a fallback messageId or attemptId across consecutive driver calls with the same runId', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Retry the same turn')])
    const h = harness()
    const firstFrames: TransientDeltaFrame[] = []
    const secondFrames: TransientDeltaFrame[] = []
    const stream = (): StreamFn => scriptedStream({ deltas: ['X', 'Y'], stopReason: 'stop', finalContent: (text) => [textBlock(text)] })

    const first = await h.driver.run({
      ...baseRun(h, snapshot, stream()),
      runId: 'run_delta_same',
      deltaObserver: { onDelta: (frame) => firstFrames.push(frame) },
    })
    const second = await h.driver.run({
      ...baseRun(h, snapshot, stream()),
      runId: 'run_delta_same',
      deltaObserver: { onDelta: (frame) => secondFrames.push(frame) },
    })

    expect(first.status).toBe('turn')
    expect(second.status).toBe('turn')
    const firstIds = new Set(messageDeltas(firstFrames).map((frame) => frame.messageId))
    const secondIds = new Set(messageDeltas(secondFrames).map((frame) => frame.messageId))
    expect(firstIds.size).toBe(1)
    expect(secondIds.size).toBe(1)
    expect([...firstIds][0]).toMatch(/^run_delta_same:attempt_[A-Za-z0-9_-]+:message:\d+:1$/)
    expect([...secondIds][0]).toMatch(/^run_delta_same:attempt_[A-Za-z0-9_-]+:message:\d+:1$/)
    expect([...firstIds][0]).not.toBe([...secondIds][0])
    expect(first.attemptId).not.toBe(second.attemptId)
  })

  it('rejects empty, whitespace, overlong or non-string assistantEntryId before entering pi', async () => {
    const snapshot = snapshotOf([userEntry(1, 'Validate the entry id')])
    const stream = (): StreamFn => scriptedStream({ deltas: ['Z'], stopReason: 'stop', finalContent: (text) => [textBlock(text)] })
    const invalidIds: unknown[] = ['', '   ', 'x'.repeat(129), 42, null]
    for (const assistantEntryId of invalidIds) {
      const h = harness()
      await expect(
        h.driver.run({
          ...baseRun(h, snapshot, stream()),
          runId: 'run_delta_bad_entry',
          deltaObserver: { onDelta() {} },
          assistantEntryId: assistantEntryId as string,
        })
      ).rejects.toMatchObject({ name: 'AgentSliceContractError', code: 'invalid_delta_port' })
    }

    const h = harness()
    const frames: TransientDeltaFrame[] = []
    const maxLengthId = 'e'.repeat(128)
    const result = await h.driver.run({
      ...baseRun(h, snapshot, stream()),
      runId: 'run_delta_max_entry',
      assistantEntryId: maxLengthId,
      deltaObserver: { onDelta: (frame) => frames.push(frame) },
    })
    expect(result.status).toBe('turn')
    expect(messageDeltas(frames).map((frame) => frame.messageId)).toStrictEqual([maxLengthId])
  })
})
