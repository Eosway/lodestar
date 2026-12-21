// 由 runtime-coordinator.test.ts 按 coordinator 场景拆分（Phase 2C：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type RegisteredTool, type SessionEntry, type Transport } from '@eosway/lodestar-runtime'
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

const WRITE_IDENTITY: RequestIdentity = {
  actor: { ...IDENTITY.actor, permissions: ['alarm:read', 'alarm:write'] },
  authorization: IDENTITY.authorization,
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
  it('redacts secret sibling arguments when a whole invalid model batch is rejected without operations', async () => {
    const CANARY = 'VALIDATION_SECRET_CANARY_9f7e'
    const secretTool: RegisteredTool = {
      manifest: {
        name: 'device.enroll',
        kind: 'device.command',
        title: '登记设备',
        description: '登记设备并写入凭证。',
        permissions: ['alarm:write'],
        riskLevel: 'R2',
        inputSchema: {
          type: 'object',
          properties: {
            sn: { type: 'string' },
            unlockCode: { type: 'string', secret: true },
            note: { type: 'string' },
          },
          required: ['sn', 'unlockCode'],
          additionalProperties: false,
        },
        executionPlane: 'backend',
        granularity: 'C2',
        timeoutMs: 1000,
        retry: { maxAttempts: 0 },
        audit: { logInput: true, logOutput: true },
      } as unknown as ToolManifest,
      binding: {
        tool: 'device.enroll',
        request: { type: 'http', method: 'POST', path: '/api/device/enroll' },
      } as unknown as Binding,
      validateInput: (value) => {
        const args = (value ?? {}) as Record<string, unknown>
        if (typeof args.sn !== 'string') return { ok: false, errors: [{ path: 'sn', message: 'sn must be a string', keyword: 'type' }], missing: [] }
        return { ok: true }
      },
    }
    const registry = new ToolRegistry().register(secretTool)
    const script = scriptedStream([
      {
        kind: 'message',
        content: [
          { type: 'text', text: '登记并修好参数。' },
          { type: 'toolCall', id: 'call_invalid_secret', name: 'device.enroll', arguments: { sn: 123, unlockCode: CANARY, note: 'keep sibling' } },
        ],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: '已自纠。' }], stopReason: 'stop' },
    ])
    const harness = createHarness('h06-invalid-secret', script, { registry })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-h06-secret',
        identity: WRITE_IDENTITY,
        conversationId: CONVERSATION,
        text: '登记设备。',
        runId: 'run_h06_secret',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('completed')
      expect(terminal.answer).toBe('已自纠。')
      expect(harness.raw.listOperations(ACTOR, 'run_h06_secret')).toHaveLength(0)
      expect(harness.transportCalls).toHaveLength(0)
      const entries = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      const assistant = entries[1] as Extract<SessionEntry, { kind: 'assistant_message' }>
      expect(assistant.toolCalls[0]?.arguments).toMatchObject({ unlockCode: '***', note: 'keep sibling' })
      const result = entries[2] as Extract<SessionEntry, { kind: 'tool_result' }>
      expect(result).toMatchObject({ status: 'failed', isError: true, code: 'INVALID_ARGUMENT' })
      expect(JSON.stringify(entries)).not.toContain(CANARY)
      expect(JSON.stringify(harness.written)).not.toContain(CANARY)
      expect(JSON.stringify(harness.raw.readRunEvents(ACTOR, 'run_h06_secret').events)).not.toContain(CANARY)
      expect(JSON.stringify(script.contexts)).not.toContain(CANARY)
      expect(JSON.stringify(script.contexts[1])).toContain('keep sibling')
    } finally {
      await harness.coordinator.close()
      harness.raw.close()
    }
  })
})
