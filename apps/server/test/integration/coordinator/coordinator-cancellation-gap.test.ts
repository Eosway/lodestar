// 由 runtime-coordinator.test.ts 按 coordinator 场景拆分（Phase 2C：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, projectSessionEntries, type RegisteredTool, type SessionEntry, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import type { RequestIdentity } from '../../../src/identity.js'
import { createRunCoordinator, type CoordinatorBudgets, type RunCoordinator } from '../../../src/run/coordinator/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'

const ACTOR = 'actor_w2b'

const T0 = '2026-12-18T00:00:00.000Z'

const SYSTEM_PROMPT = 'You are the W2b scripted assistant.'

const MAX_CONTEXT_BYTES = 128_000

const CONVERSATION = 'conv_w2b'

const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'W2B Actor', permissions: ['alarm:read'], allowR4: false },
  authorization: 'Bearer w2b-test',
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
  id: 'gpt-w2a-scripted',
  name: 'W2B Scripted Model',
  api: 'w2a-test-api',
  provider: 'w2a-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: MAX_CONTEXT_BYTES,
  maxTokens: 4096,
}

const READ_TOOL: RegisteredTool = {
  manifest: {
    name: 'alarm.query',
    kind: 'business.query',
    title: '查询报警',
    description: '按条件查询报警列表。',
    permissions: ['alarm:read'],
    riskLevel: 'R0',
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string' } },
      additionalProperties: true,
    },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'alarm.query',
    request: { type: 'http', method: 'POST', path: '/api/alert/data/list' },
  } as unknown as Binding,
}

function registryWithRead(): ToolRegistry {
  return new ToolRegistry().register(READ_TOOL)
}

const tempDirs: string[] = []

function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function tickingClock(startMs = Date.parse(T0)): () => string {
  let tick = 0
  return () => new Date(startMs + tick++ * 1000).toISOString()
}

function sequentialIds(): (prefix: string) => string {
  let counter = 0
  return (prefix) => `${prefix}_${counter++}`
}

interface TransportHarness {
  readonly transport: Transport
  readonly calls: unknown[]
}

function fakeTransport(data: unknown): TransportHarness {
  const calls: unknown[] = []
  const transport: Transport = {
    async request(request) {
      calls.push(request)
      return { status: 200, data }
    },
  }
  return { transport, calls }
}

type ScriptedStep =
  | {
      readonly kind: 'message'
      readonly content: readonly unknown[]
      readonly stopReason?: AssistantMessage['stopReason']
      readonly errorMessage?: string
      readonly gate?: Promise<void>
    }
  | { readonly kind: 'error'; readonly errorMessage: string; readonly gate?: Promise<void> }

interface StreamHarness {
  readonly streamFn: StreamFn
  readonly contexts: Array<Record<string, unknown>>
  readonly streamOptions: unknown[]
}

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

function scriptedStream(
  steps: readonly ScriptedStep[],
  onCall?: (index: number, context: Record<string, unknown>, options: unknown) => void,
  resolveStep?: (index: number, context: Record<string, unknown>) => ScriptedStep | undefined
): StreamHarness {
  const contexts: Array<Record<string, unknown>> = []
  const streamOptions: unknown[] = []
  let index = 0
  const streamFn: StreamFn = (model, context, options) => {
    const callIndex = index
    index += 1
    const contextCopy = JSON.parse(JSON.stringify(context)) as Record<string, unknown>
    contexts.push(contextCopy)
    streamOptions.push(options)
    onCall?.(callIndex, contextCopy, options)
    const step = resolveStep === undefined ? steps[callIndex] : resolveStep(callIndex, contextCopy)
    const stream = createAssistantMessageEventStream()
    const emit = (): void => {
      if (step === undefined) {
        const errorMessage = 'scripted stream ran out of steps'
        const message = assistantMessage(model, [], 'error', errorMessage)
        stream.push({ type: 'start', partial: message })
        stream.push({ type: 'error', reason: 'error', error: message })
        return
      }
      if (step.kind === 'error') {
        const message = assistantMessage(model, [], 'error', step.errorMessage)
        stream.push({ type: 'start', partial: message })
        stream.push({ type: 'error', reason: 'error', error: message })
        return
      }
      const stopReason = step.stopReason ?? 'stop'
      const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason, step.errorMessage)
      stream.push({ type: 'start', partial: message })
      if (stopReason === 'error' || stopReason === 'aborted') {
        stream.push({ type: 'error', reason: stopReason, error: message })
        return
      }
      stream.push({
        type: 'done',
        reason: stopReason === 'length' ? 'length' : stopReason === 'toolUse' ? 'toolUse' : 'stop',
        message,
      })
    }
    if (step !== undefined && step.gate !== undefined) {
      void step.gate.then(emit)
    } else {
      emit()
    }
    return stream
  }
  return { streamFn, contexts, streamOptions }
}

function recordingStore(store: RuntimeStore, written: SessionEntry[], batches: (readonly SessionEntry[])[]): RuntimeStore {
  return new Proxy(store, {
    get(target, prop) {
      if (prop === 'appendSessionEntry') {
        return (...args: Parameters<RuntimeStore['appendSessionEntry']>) => {
          const result = target.appendSessionEntry(...args)
          written.push(result.entry)
          return result
        }
      }
      if (prop === 'applyToolBatch') {
        return (...args: Parameters<RuntimeStore['applyToolBatch']>) => {
          const result = target.applyToolBatch(...args)
          batches.push(result.entries)
          for (const entry of result.entries) {
            if (!written.some((candidate) => candidate.id === entry.id)) written.push(entry)
          }
          return result
        }
      }
      if (prop === 'acceptRunSubmission') {
        return (...args: Parameters<RuntimeStore['acceptRunSubmission']>) => {
          const result = target.acceptRunSubmission(...args)
          if (!result.replayed) {
            const actorId = args[0].actorId
            const conversationId = result.submission.conversationId ?? `conv_local_${result.run.id}`
            const entry = target
              .listConversationEntriesInternalForActor(actorId, conversationId)
              .entries.find((candidate) => candidate.kind === 'user_input' && candidate.runId === result.run.id)
            if (entry !== undefined && !written.some((candidate) => candidate.id === entry.id)) written.push(entry)
          }
          return result
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}

function projectionConfigFor(
  registry: ToolRegistry,
  options: { readonly systemPrompt?: string; readonly maxContextBytes?: number } = {}
): Parameters<typeof projectSessionEntries>[1] {
  return {
    systemSections: [{ id: 'base', order: 0, content: options.systemPrompt ?? SYSTEM_PROMPT }],
    toolLoadout: registry.values().map((tool) => ({
      name: tool.manifest.name,
      kind: tool.manifest.kind,
      description: tool.manifest.description,
      parameters: tool.manifest.inputSchema,
    })),
    budget: { maxContextBytes: options.maxContextBytes ?? MAX_CONTEXT_BYTES },
    model: { model: TEST_MODEL.id, provider: String(TEST_MODEL.provider), api: String(TEST_MODEL.api) },
  }
}

interface CoordinatorHarnessOptions {
  readonly registry?: ToolRegistry
  readonly transportData?: unknown
  readonly transport?: TransportHarness
  readonly budgets?: CoordinatorBudgets
  readonly path?: string
  readonly maxContextBytes?: number
  readonly now?: () => string
  readonly systemPrompt?: string
}

interface CoordinatorHarness {
  readonly raw: RuntimeStore
  readonly store: RuntimeStore
  readonly written: SessionEntry[]
  readonly coordinator: RunCoordinator
  readonly transportCalls: unknown[]
  readonly batches: (readonly SessionEntry[])[]
}

function createHarness(prefix: string, script: StreamHarness, options: CoordinatorHarnessOptions = {}): CoordinatorHarness {
  const path = options.path ?? tempDbPath(prefix)
  const raw = openRuntimeStore(path)
  // W6c：显式产品会话必须先存在（N7/N9 收紧后，显式 conversationId 不再隐式建会话）。
  raw.createConversation(ACTOR, { id: CONVERSATION, title: 'W2b test conversation', createdAt: T0 })
  const written: SessionEntry[] = []
  const batches: (readonly SessionEntry[])[] = []
  const store = recordingStore(raw, written, batches)
  const registry = options.registry ?? registryWithRead()
  const transport = options.transport ?? fakeTransport(options.transportData ?? { code: 0, data: { items: [{ id: 'a1' }] } })
  const coordinator = createRunCoordinator({
    store,
    registry,
    createTransport: () => transport.transport,
    model: TEST_MODEL,
    streamFn: script.streamFn,
    systemPrompt: options.systemPrompt ?? SYSTEM_PROMPT,
    maxContextBytes: options.maxContextBytes ?? MAX_CONTEXT_BYTES,
    now: options.now ?? tickingClock(),
    generateId: sequentialIds(),
    ...(options.budgets === undefined ? {} : { budgets: options.budgets }),
  })
  return { raw, store, written, coordinator, transportCalls: transport.calls, batches }
}

describe('v41-b5 server fixes', () => {
  it('settles an automatic batch as cancelled when cancellation races the dispatch claim', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_auto_cancel', name: 'alarm.query', arguments: { q: 'cancel-me' } }],
        stopReason: 'toolUse',
        gate,
      },
      { kind: 'message', content: [{ type: 'text', text: 'must not be requested' }], stopReason: 'stop' },
    ])
    const harness = createHarness('h03-cancel-race', script)
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-h03-cancel-race',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Query then cancel.',
        runId: 'run_h03_cancel_race',
      })
      for (let attempt = 0; attempt < 200 && script.contexts.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      expect(script.contexts).toHaveLength(1)
      const accepted = harness.raw.requestCancel(ACTOR, 'run_h03_cancel_race', T0)
      expect(accepted.accepted).toBe(true)
      release()
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('cancelled')
      expect(script.contexts).toHaveLength(1)
      expect(harness.transportCalls).toHaveLength(0)
      const operations = harness.raw.listOperations(ACTOR, 'run_h03_cancel_race')
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({ status: 'cancelled', outcome: { kind: 'cancelled', outbound: false } })
      const entries = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result'])
      const assistant = entries[1]!
      const toolResult = entries[2]!
      expect(harness.batches.some((batch) => batch.some((entry) => entry.id === assistant.id) && batch.some((entry) => entry.id === toolResult.id))).toBe(true)
      const result = entries[2] as Extract<SessionEntry, { kind: 'tool_result' }>
      expect(result).toMatchObject({
        operationId: operations[0]!.id,
        status: 'cancelled',
        isError: true,
        code: 'RUN_CANCELLED',
        text: '已取消，未执行',
      })
      const events = harness.raw.readRunEvents(ACTOR, 'run_h03_cancel_race').events
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
      expect(events.at(-1)).toMatchObject({ type: 'run.finished', payload: { status: 'cancelled' } })
      const projection = projectSessionEntries(entries, projectionConfigFor(registryWithRead(), { systemPrompt: SYSTEM_PROMPT }))
      expect(projection.kind).toBe('complete')
    } finally {
      await harness.coordinator.close()
      harness.raw.close()
    }
  })
})
