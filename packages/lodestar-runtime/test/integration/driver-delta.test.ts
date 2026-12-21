import { describe, expect, it } from 'vitest'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type TextContent } from '@earendil-works/pi-ai'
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

describe('AgentSliceDriver transient delta observation', () => {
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
})
