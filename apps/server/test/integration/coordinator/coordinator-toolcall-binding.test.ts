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
import { createRunCoordinator, type CoordinatorBudgets, type CoordinatorRunTrace, type RunCoordinator } from '../../../src/run/coordinator/index.js'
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

function traceOf(coordinator: RunCoordinator, runId: string): CoordinatorRunTrace {
  const trace = coordinator.getTrace(runId)
  if (trace === undefined) throw new Error(`missing trace for ${runId}`)
  return trace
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

describe('v41 Operation toolCallId binding', () => {
  it('persists distinct canonical ids for same-name calls and exposes them through events, snapshots and entries', async () => {
    const script = scriptedStream([
      {
        kind: 'message',
        content: [
          { type: 'toolCall', id: 'call_A', name: 'alarm.query', arguments: { q: 'one' } },
          { type: 'toolCall', id: 'call_B', name: 'alarm.query', arguments: { q: 'two' } },
        ],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'Both queried.' }], stopReason: 'stop' },
    ])
    const harness = createHarness('v41-tc-multi', script)
    try {
      const terminal = await harness.coordinator.submit({
        idempotencyKey: 'w41-coord-26',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Query both alarms.',
        runId: 'run_tc_multi',
      }).completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('completed')
      expect(terminal.answer).toBe('Both queried.')
      expect(harness.transportCalls).toHaveLength(2)

      const operations = harness.raw.listOperations(ACTOR, 'run_tc_multi')
      expect(operations).toHaveLength(2)
      const ids = operations.map((operation) => operation.toolCallId)
      for (const id of ids) expect(id).toMatch(/^tc_[A-Za-z0-9_-]+$/)
      expect(new Set(ids).size).toBe(2)
      expect(ids).not.toContain('call_A')
      expect(ids).not.toContain('call_B')

      const snapshot = harness.raw.getRunSnapshot(ACTOR, 'run_tc_multi')
      expect(snapshot.operations.map((operation) => operation.toolCallId)).toEqual(ids)
      const events = harness.raw.readRunEvents(ACTOR, 'run_tc_multi').events
      for (const operation of operations) {
        const updates = events.filter(
          (event) => event.type === 'operation.updated' && (event.payload as { operation?: { id?: string } }).operation?.id === operation.id
        )
        expect(updates.length).toBeGreaterThan(0)
        for (const update of updates) {
          expect((update.payload as { operation?: { toolCallId?: string } }).operation?.toolCallId).toBe(operation.toolCallId)
        }
      }

      const internal = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      const assistantEntries = internal.filter((entry): entry is Extract<SessionEntry, { kind: 'assistant_message' }> => entry.kind === 'assistant_message')
      expect(assistantEntries).toHaveLength(2)
      expect(assistantEntries[0]!.toolCalls.map((call) => call.operationId)).toEqual(operations.map((operation) => operation.id))
      expect(assistantEntries[0]!.toolCalls.map((call) => call.toolCallId)).toEqual(ids)
      const completed = events.filter((event) => event.type === 'message.completed')
      expect(completed).toHaveLength(2)
      expect((completed[0]!.payload as { toolCalls?: unknown }).toolCalls).toEqual(
        operations.map((operation) => ({ operationId: operation.id, toolCallId: operation.toolCallId }))
      )

      const audits = harness.raw.listAudits(ACTOR, 'run_tc_multi')
      expect(audits.map((audit) => audit.providerCallId).sort()).toEqual([...ids].sort())
      const trace = traceOf(harness.coordinator, 'run_tc_multi')
      const secondRequest = JSON.stringify(trace.modelRequests[1])
      expect(secondRequest).toContain(ids[0])
      expect(secondRequest).toContain(ids[1])
      expect(secondRequest).not.toContain('call_A')
      expect(secondRequest).not.toContain('call_B')
      const publicJson = JSON.stringify({ terminal, snapshot, events, entries: internal, audits })
      expect(publicJson).not.toContain('call_A')
      expect(publicJson).not.toContain('call_B')
    } finally {
      harness.raw.close()
    }
  })

  it('persists canonical toolCallId for awaiting operations and their assistant anchor', async () => {
    const inputTool: RegisteredTool = {
      ...READ_TOOL,
      manifest: {
        ...(READ_TOOL.manifest as unknown as Record<string, unknown>),
        name: 'device.fix',
        title: '登记缺失设备',
        inputSchema: {
          type: 'object',
          properties: { deviceId: { type: 'string' }, token: { type: 'string', format: 'password' } },
          required: ['deviceId', 'token'],
        },
      } as unknown as ToolManifest,
      validateInput: () => ({ ok: false, errors: [], missing: ['deviceId', 'token'] }),
    }
    const registry = new ToolRegistry().register(inputTool)
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_wait', name: 'device.fix', arguments: {} }],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'Never reached.' }], stopReason: 'stop' },
    ])
    const harness = createHarness('v41-tc-wait', script, { registry })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-27',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Fix missing device.',
        runId: 'run_tc_wait',
      })
      await submitted.created
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (harness.raw.getRun(ACTOR, 'run_tc_wait').status === 'waiting') break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(harness.raw.getRun(ACTOR, 'run_tc_wait').status).toBe('waiting')
      const operations = harness.raw.listOperations(ACTOR, 'run_tc_wait')
      expect(operations).toHaveLength(1)
      const operation = operations[0]!
      expect(operation.status).toBe('awaiting_input')
      expect(operation.toolCallId).toMatch(/^tc_[A-Za-z0-9_-]+$/)
      expect(operation.toolCallId).not.toBe('call_wait')
      const internal = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      const assistantEntry = internal.find((entry) => entry.kind === 'assistant_message')
      expect(assistantEntry?.kind).toBe('assistant_message')
      if (assistantEntry?.kind === 'assistant_message') {
        expect(assistantEntry.toolCalls[0]).toMatchObject({
          operationId: operation.id,
          toolCallId: operation.toolCallId,
        })
      }
      const events = harness.raw.readRunEvents(ACTOR, 'run_tc_wait').events
      const created = events.find((event) => event.type === 'operation.updated')
      expect((created?.payload as { operation?: { toolCallId?: string } }).operation?.toolCallId).toBe(operation.toolCallId)
      expect(JSON.stringify({ operations, entries: internal, events })).not.toContain('call_wait')
      await harness.coordinator.close()
    } finally {
      harness.raw.close()
    }
  })

  it('keeps canonical toolCallId when recovery rebuilds the missing assistant anchor and executes a ready operation', async () => {
    const path = tempDbPath('v41-tc-recover')
    const store = openRuntimeStore(path)
    const conversationId = 'conv_tc_recover'
    const runId = 'run_tc_recover'
    try {
      store.createConversation(ACTOR, { id: conversationId, title: 'Recovery', createdAt: T0 })
      store.createRun(ACTOR, { id: runId, conversationId, createdAt: T0 })
      store.updateRunStatus(ACTOR, runId, { status: 'running', at: T0 })
      store.appendSessionEntry(ACTOR, {
        id: 'entry_user_tc',
        conversationId,
        createdAt: T0,
        runId,
        kind: 'user_input',
        text: 'Recover canonical binding.',
      })
      const created = store.createOperation(ACTOR, {
        id: 'op_tc_recover',
        runId,
        toolCallId: 'tc_recover_123',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'recover' },
        createdAt: T0,
      })
      expect(created.operation.toolCallId).toBe('tc_recover_123')
      const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'Recovered canonical.' }], stopReason: 'stop' }])
      const transport = fakeTransport({ code: 0, data: { items: [{ id: 'a1' }] } })
      const coordinator = createRunCoordinator({
        store,
        registry: registryWithRead(),
        createTransport: () => transport.transport,
        model: TEST_MODEL,
        streamFn: script.streamFn,
        systemPrompt: SYSTEM_PROMPT,
        maxContextBytes: MAX_CONTEXT_BYTES,
        now: tickingClock(),
        generateId: sequentialIds(),
        resolveRecoveryIdentity: (actorId) => (actorId === ACTOR ? IDENTITY : undefined),
      })
      try {
        await coordinator.recover()
        await coordinator.drain()
        expect(store.getRun(ACTOR, runId).status).toBe('completed')
        expect(transport.calls).toHaveLength(1)
        const operation = store.getOperation(ACTOR, runId, 'op_tc_recover')
        expect(operation.status).toBe('succeeded')
        expect(operation.toolCallId).toBe('tc_recover_123')
        const internal = store.listConversationEntriesInternalForActor(ACTOR, conversationId).entries
        const assistantEntries = internal.filter((entry): entry is Extract<SessionEntry, { kind: 'assistant_message' }> => entry.kind === 'assistant_message')
        expect(assistantEntries).toHaveLength(2)
        expect(assistantEntries[0]!.toolCalls).toHaveLength(1)
        expect(assistantEntries[0]!.toolCalls[0]).toMatchObject({
          operationId: 'op_tc_recover',
          toolCallId: 'tc_recover_123',
          toolName: 'alarm.query',
          toolKind: 'business.query',
          arguments: { q: 'recover' },
        })
        expect(JSON.stringify(script.contexts[0])).toContain('tc_recover_123')
        const snapshot = store.getRunSnapshot(ACTOR, runId)
        expect(snapshot.operations[0]?.toolCallId).toBe('tc_recover_123')
      } finally {
        await coordinator.close()
      }
    } finally {
      store.close()
    }
  })
})
