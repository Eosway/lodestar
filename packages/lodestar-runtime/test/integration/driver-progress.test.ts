import { describe, expect, it } from 'vitest'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type TextContent, type ToolCall } from '@earendil-works/pi-ai'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

import {
  createAgentSliceDriver,
  createAutoToolBoundary,
  projectSessionEntries,
  type AgentSliceCommand,
  type AgentSliceCoordinatorPort,
  type AgentSliceDeltaObserver,
  type AgentSliceFact,
  type AgentSliceModelToolCallFact,
  type OperationDispatchPort,
  type OperationDispatchRequest,
  type OperationDispatchResult,
  type ProjectionConfig,
  type ProjectionSnapshot,
  type UserInputEntry,
} from '../../src/index.js'

const CONVERSATION = 'conv-progress'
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
  id: 'gpt-progress-scripted',
  name: 'Progress Scripted Model',
  api: 'progress-test-api',
  provider: 'progress-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

const textBlock = (text: string): TextContent => ({ type: 'text', text })
const toolCallBlock = (id: string, name: string, args: ToolCall['arguments'] = {}): ToolCall => ({
  type: 'toolCall',
  id,
  name,
  arguments: args,
})

function userEntry(seq: number, text: string): UserInputEntry {
  return {
    kind: 'user_input',
    id: `entry-u-${seq}`,
    conversationId: CONVERSATION,
    seq,
    createdAt: CREATED_AT,
    text,
  }
}

function assistantMessage(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: TEST_MODEL.api,
    provider: TEST_MODEL.provider,
    model: TEST_MODEL.id,
    usage: ZERO_USAGE,
    stopReason,
    timestamp: 1_700_000_000_000,
  }
}

function baseConfig(overrides: Partial<ProjectionConfig> = {}): ProjectionConfig {
  return {
    systemSections: [{ id: 'identity', order: 1, content: 'You are Lodestar.' }],
    toolLoadout: [
      {
        name: 'device.get',
        kind: 'business.query',
        description: 'Read one device.',
        parameters: { type: 'object', properties: { sn: { type: 'string' } } },
        title: 'Device read',
      },
      {
        name: 'device.command',
        kind: 'business.command',
        description: 'Send one governed command.',
        parameters: { type: 'object', properties: { sn: { type: 'string' } } },
      },
    ],
    budget: { maxContextBytes: 128_000 },
    model: { model: TEST_MODEL.id, provider: String(TEST_MODEL.provider), api: String(TEST_MODEL.api) },
    ...overrides,
  }
}

function snapshotOf(config: ProjectionConfig = baseConfig()): ProjectionSnapshot {
  const result = projectSessionEntries([userEntry(1, 'Progress check')], config)
  if (result.kind !== 'complete') throw new Error(`projection failed: ${result.kind}`)
  return result.snapshot
}

/** 真实 pi 流：顺序模拟 text/toolcall_start/toolcall_delta/toolcall_end，最后 done。 */
function scriptedToolStream(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'toolUse'): StreamFn {
  return () => {
    const stream = createAssistantMessageEventStream()
    const message = assistantMessage(content, stopReason)
    stream.push({ type: 'start', partial: message })
    let textContentIndex = -1
    for (let contentIndex = 0; contentIndex < message.content.length; contentIndex += 1) {
      const block = message.content[contentIndex]
      if (block === undefined) continue
      if (block.type === 'text') {
        textContentIndex = contentIndex
        stream.push({ type: 'text_start', contentIndex, partial: message })
        stream.push({ type: 'text_delta', contentIndex, delta: block.text, partial: message })
        stream.push({ type: 'text_end', contentIndex, content: block.text, partial: message })
      }
    }
    void textContentIndex
    for (let contentIndex = 0; contentIndex < message.content.length; contentIndex += 1) {
      const block = message.content[contentIndex]
      if (block === undefined || block.type !== 'toolCall') continue
      stream.push({ type: 'toolcall_start', contentIndex, partial: message })
      stream.push({ type: 'toolcall_delta', contentIndex, delta: JSON.stringify(block.arguments), partial: message })
      stream.push({ type: 'toolcall_delta', contentIndex, delta: '   ', partial: message })
      stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: message })
    }
    stream.push({ type: 'done', reason: stopReason === 'toolUse' ? 'toolUse' : 'stop', message })
    return stream
  }
}

const succeededFor = (request: OperationDispatchRequest): OperationDispatchResult => ({
  outcome: 'succeeded',
  operationId: request.operationId,
  inputVersion: request.inputVersion,
  outbound: true,
  data: { ok: true },
  elapsedMs: 1,
  waitMs: 0,
  auditId: `audit-${request.operationId}`,
})

interface Harness {
  readonly facts: AgentSliceFact[]
  readonly boundaryCalls: AgentSliceModelToolCallFact[][]
  readonly dispatcherCalls: OperationDispatchRequest[]
  readonly frames: TransientDeltaFrame[]
  readonly coordinator: AgentSliceCoordinatorPort
  readonly dispatcher: OperationDispatchPort
  readonly boundary: ReturnType<typeof createAutoToolBoundary>
  readonly driver: ReturnType<typeof createAgentSliceDriver>
}

function harness(): Harness {
  const facts: AgentSliceFact[] = []
  const boundaryCalls: AgentSliceModelToolCallFact[][] = []
  const dispatcherCalls: OperationDispatchRequest[] = []
  const frames: TransientDeltaFrame[] = []
  let operationOrdinal = 0
  const coordinator: AgentSliceCoordinatorPort = {
    reportFact(fact) {
      facts.push(fact)
    },
  }
  const dispatcher: OperationDispatchPort = {
    async dispatch(request) {
      dispatcherCalls.push(request)
      return succeededFor(request)
    },
  }
  const boundary = createAutoToolBoundary((call) => {
    operationOrdinal += 1
    return {
      operationId: `op-progress-${operationOrdinal}`,
      inputVersion: 1,
      caller: 'agent_slice',
      toolCallId: call.toolCallId,
    }
  })
  const originalResolve = boundary.resolveBatch
  boundary.resolveBatch = (calls) => {
    boundaryCalls.push([...calls])
    return originalResolve.call(boundary, calls)
  }
  return {
    facts,
    boundaryCalls,
    dispatcherCalls,
    frames,
    coordinator,
    dispatcher,
    boundary,
    driver: createAgentSliceDriver(),
  }
}

function baseRun(h: Harness, snapshot: ProjectionSnapshot, streamFn: StreamFn): Omit<AgentSliceCommand, 'runId' | 'deltaObserver'> {
  return {
    projection: snapshot,
    model: TEST_MODEL,
    streamFn,
    dispatcher: h.dispatcher,
    toolBoundary: h.boundary,
    coordinator: h.coordinator,
  }
}

function observerInto(h: Harness): AgentSliceDeltaObserver {
  return {
    onDelta(frame) {
      h.frames.push(frame)
    },
  }
}

describe('AgentSliceDriver canonical toolCallId and transient tool.call.generated (v41 progress runtime)', () => {
  it('emits one canonical tool.call.generated per toolcall_end, never per delta, with exact fields', async () => {
    const snapshot = snapshotOf()
    const h = harness()
    const providerIds = ['prov:raw/1\n', 'prov:raw/2', 'call_same']
    const result = await h.driver.run({
      ...baseRun(
        h,
        snapshot,
        scriptedToolStream([
          toolCallBlock(providerIds[0]!, 'device.get', { sn: 'A' }),
          toolCallBlock(providerIds[1]!, 'device.command', { sn: 'B' }),
          toolCallBlock(providerIds[2]!, 'device.get', { sn: 'C' }),
        ])
      ),
      runId: 'run_progress_1',
      assistantEntryId: 'entry_progress_1',
      deltaObserver: observerInto(h),
    })

    expect(result.status).toBe('turn')
    const toolFrames = h.frames.filter((frame): frame is Extract<TransientDeltaFrame, { type: 'tool.call.generated' }> => frame.type === 'tool.call.generated')
    expect(toolFrames).toHaveLength(3)
    expect(h.frames.filter((frame) => frame.type === 'message.delta')).toHaveLength(0)
    expect(result.attemptId).toMatch(/^(?:attempt|dispatch)_[A-Za-z0-9_-]{1,120}$/)
    expect(toolFrames.map((frame) => frame.index)).toStrictEqual([0, 1, 2])
    expect(toolFrames.map((frame) => frame.toolName)).toStrictEqual(['device.get', 'device.command', 'device.get'])
    expect(new Set(toolFrames.map((frame) => frame.toolCallId)).size).toBe(3)
    for (const frame of toolFrames) {
      expect(frame).toStrictEqual({
        v: 2,
        type: 'tool.call.generated',
        runId: 'run_progress_1',
        attemptId: result.attemptId,
        messageId: 'entry_progress_1',
        toolCallId: frame.toolCallId,
        index: frame.index,
        toolName: frame.toolName,
        ...(frame.toolName === 'device.get' ? { title: 'Device read' } : {}),
      })
      expect(frame.toolCallId).toMatch(/^tc_[A-Za-z0-9_-]{22,}$/)
      expect(frame.toolCallId).toMatch(/^[A-Za-z0-9_-]{1,128}$/)
      expect(Object.keys(frame).sort()).toStrictEqual(
        (frame.toolName === 'device.get'
          ? ['v', 'type', 'runId', 'attemptId', 'messageId', 'toolCallId', 'index', 'toolName', 'title']
          : ['v', 'type', 'runId', 'attemptId', 'messageId', 'toolCallId', 'index', 'toolName']
        ).sort()
      )
      for (const forbidden of ['seq', 'at', 'id', 'retry', 'arguments', 'args', 'result', 'thinking', 'secret']) {
        expect(forbidden in frame).toBe(false)
      }
    }
    expect(JSON.stringify(toolFrames)).not.toContain('prov:raw')
    expect(JSON.stringify(toolFrames)).not.toContain('call_same')
  })

  it('reuses no canonical toolCallId or attemptId across driver runs with the same provider id', async () => {
    const snapshot = snapshotOf()
    const h = harness()
    const commands: AgentSliceCommand[] = []
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const command: AgentSliceCommand = {
        ...baseRun(h, snapshot, scriptedToolStream([toolCallBlock('call_1', 'device.get', { sn: 'A' })])),
        runId: 'run_progress_same',
        deltaObserver: observerInto(h),
      }
      commands.push(command)
      const result = await h.driver.run(command)
      expect(result.attemptId).toMatch(/^attempt_[A-Za-z0-9_-]{1,120}$/)
    }
    const toolFrames = h.frames.filter((frame): frame is Extract<TransientDeltaFrame, { type: 'tool.call.generated' }> => frame.type === 'tool.call.generated')
    expect(toolFrames).toHaveLength(2)
    expect(toolFrames[0]!.toolCallId).not.toBe(toolFrames[1]!.toolCallId)
    expect(toolFrames[0]!.attemptId).not.toBe(toolFrames[1]!.attemptId)
    expect(new Set(toolFrames.map((frame) => frame.attemptId)).size).toBe(2)
    for (const frame of toolFrames) expect(frame.toolCallId).toMatch(/^tc_[A-Za-z0-9_-]{22,}$/)
  })

  it('fails closed for unknown tool names and never leaks provider ids into frames', async () => {
    const snapshot = snapshotOf()
    const h = harness()
    const result = await h.driver.run({
      ...baseRun(h, snapshot, scriptedToolStream([toolCallBlock('provider:secret\ncall', 'device.secret', { password: 'CANARY-SECRET' })], 'stop')),
      runId: 'run_progress_unknown',
      deltaObserver: observerInto(h),
    })
    expect(result.status).toBe('turn')
    expect(h.frames).toHaveLength(0)
    expect(result.toolBatch?.disposition).toBe('pi_rejected')
    expect(JSON.stringify(h.frames)).not.toContain('device.secret')
    expect(JSON.stringify(h.frames)).not.toContain('provider:secret')
    expect(JSON.stringify(h.frames)).not.toContain('CANARY-SECRET')
  })

  it('sanitizes authoritative title to one line of at most 40 code points and omits empty titles', async () => {
    const snapshot = snapshotOf(
      baseConfig({
        toolLoadout: [
          { name: 'device.get', kind: 'business.query', description: 'Read.', parameters: { type: 'object' }, title: `${'😀'.repeat(45)}\n` },
          { name: 'device.command', kind: 'business.command', description: 'Write.', parameters: { type: 'object' }, title: '  设备\n状态\u0000 查询\t\n' },
          { name: 'device.other', kind: 'business.query', description: 'Other.', parameters: { type: 'object' }, title: '\u0000\u0001   ' },
        ],
      })
    )
    const h = harness()
    const result = await h.driver.run({
      ...baseRun(
        h,
        snapshot,
        scriptedToolStream([
          toolCallBlock('call_a', 'device.get', {}),
          toolCallBlock('call_b', 'device.command', {}),
          toolCallBlock('call_c', 'device.other', {}),
        ])
      ),
      runId: 'run_progress_title',
      deltaObserver: observerInto(h),
    })
    expect(result.status).toBe('turn')
    const toolFrames = h.frames.filter((frame): frame is Extract<TransientDeltaFrame, { type: 'tool.call.generated' }> => frame.type === 'tool.call.generated')
    expect(toolFrames).toHaveLength(3)
    expect(toolFrames[0]!.title).toBe('😀'.repeat(40))
    expect(Array.from(toolFrames[0]!.title ?? '')).toHaveLength(40)
    expect(toolFrames[1]!.title).toBe('设备 状态 查询')
    const hasControlCharacter = Array.from(toolFrames[1]!.title ?? '').some((character) => {
      const codePoint = character.codePointAt(0) ?? 0
      return codePoint <= 0x1f || codePoint === 0x7f || (codePoint >= 0x80 && codePoint <= 0x9f)
    })
    expect(hasControlCharacter).toBe(false)
    expect('title' in toolFrames[2]!).toBe(false)
  })

  it('isolates synchronous throw and async rejection from observer without affecting facts', async () => {
    const snapshot = snapshotOf()
    const h = harness()
    let calls = 0
    const observer = {
      onDelta(_frame: TransientDeltaFrame) {
        calls += 1
        if (calls === 1) throw new Error('sync-observer-canary')
        return Promise.reject(new Error('async-observer-canary'))
      },
    } as unknown as AgentSliceDeltaObserver
    const result = await h.driver.run({
      ...baseRun(h, snapshot, scriptedToolStream([textBlock('Working'), toolCallBlock('call_1', 'device.get', { sn: 'A' })])),
      runId: 'run_progress_errors',
      deltaObserver: observer,
    })
    expect(result.status).toBe('turn')
    expect(calls).toBe(2)
    expect(result.deltaObserverErrors).toBe(2)
    expect(h.dispatcherCalls).toHaveLength(1)
    expect(result.toolBatch?.results).toHaveLength(1)
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'assistant_message', 'tool_batch'])
    expect(JSON.stringify(result)).not.toContain('observer-canary')
  })

  it('carries the canonical id through boundary calls, dispatcher request, facts and toolBatch while provider id stays internal', async () => {
    const snapshot = snapshotOf()
    const h = harness()
    const result = await h.driver.run({
      ...baseRun(h, snapshot, scriptedToolStream([toolCallBlock('provider-raw-one', 'device.get', { sn: 'A' })])),
      runId: 'run_progress_binding',
      deltaObserver: observerInto(h),
    })
    const toolFrame = h.frames.find((frame): frame is Extract<TransientDeltaFrame, { type: 'tool.call.generated' }> => frame.type === 'tool.call.generated')
    expect(toolFrame).toBeDefined()
    const canonical = toolFrame!.toolCallId
    expect(h.boundaryCalls).toHaveLength(1)
    expect(h.boundaryCalls[0]![0]!.toolCallId).toBe(canonical)
    expect(h.dispatcherCalls).toHaveLength(1)
    expect(h.dispatcherCalls[0]!.toolCallId).toBe(canonical)
    expect(h.dispatcherCalls[0]!.operationId).toBe('op-progress-1')
    expect(h.dispatcherCalls[0]!.inputVersion).toBe(1)
    expect(result.assistant?.toolCalls[0]!.toolCallId).toBe(canonical)
    expect(result.toolBatch?.calls[0]!.toolCallId).toBe(canonical)
    expect(result.toolBatch?.results[0]!.toolCallId).toBe(canonical)
    expect(result.toolBatch?.results[0]!.toolCallId).not.toBe('provider-raw-one')
    const assistantFact = h.facts.find((fact): fact is Extract<AgentSliceFact, { type: 'assistant_message' }> => fact.type === 'assistant_message')
    const batchFact = h.facts.find((fact): fact is Extract<AgentSliceFact, { type: 'tool_batch' }> => fact.type === 'tool_batch')
    expect(assistantFact?.assistant.toolCalls[0]!.toolCallId).toBe(canonical)
    expect(batchFact?.batch.calls[0]!.toolCallId).toBe(canonical)
    expect(JSON.stringify(h.frames)).not.toContain('provider-raw-one')
    expect(JSON.stringify(h.facts)).not.toContain('provider-raw-one')
    expect(JSON.stringify(result)).not.toContain('provider-raw-one')
  })

  it('keeps no-observer facts, requests, assistant and toolBatch shape unchanged and exposes no attempt metadata', async () => {
    const snapshot = snapshotOf()
    const h = harness()
    const result = await h.driver.run({
      ...baseRun(h, snapshot, scriptedToolStream([toolCallBlock('provider-raw-two', 'device.get', { sn: 'A' })])),
      runId: 'run_progress_plain',
    })
    expect(result.status).toBe('turn')
    expect('attemptId' in result).toBe(false)
    expect('deltaObserverErrors' in result).toBe(false)
    expect(h.frames).toHaveLength(0)
    expect(h.facts.map((fact) => fact.type)).toStrictEqual(['model_request', 'assistant_message', 'tool_batch'])
    expect(result.assistant?.toolCalls).toHaveLength(1)
    expect(result.toolBatch?.disposition).toBe('auto_executed')
    expect(result.toolBatch?.results).toHaveLength(1)
    expect(h.dispatcherCalls).toHaveLength(1)
    expect(h.dispatcherCalls[0]!.toolCallId).toMatch(/^tc_[A-Za-z0-9_-]{22,}$/)
    expect(h.dispatcherCalls[0]!.toolCallId).toBe(result.assistant?.toolCalls[0]!.toolCallId)
    expect(JSON.stringify(result)).not.toContain('provider-raw-two')
  })
})
