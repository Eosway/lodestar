// 由 runtime-coordinator.test.ts 按 coordinator 场景拆分（Phase 2C：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, projectSessionEntries, type RegisteredTool, type ProjectionSnapshot, type SessionEntry, type Transport } from '@eosway/lodestar-runtime'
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

const writeTool = {
  manifest: {
    name: 'device.add',
    kind: 'device.command',
    title: '新增设备',
    description: '登记一台设备。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: { type: 'object' },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'device.add',
    request: { type: 'http', method: 'POST', path: '/api/device/add' },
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

function snapshotFor(entries: readonly SessionEntry[], registry: ToolRegistry): ProjectionSnapshot {
  const projected = projectSessionEntries(entries, projectionConfigFor(registry))
  if (projected.kind !== 'complete') throw new Error(`projection failed: ${projected.kind}`)
  return projected.snapshot
}

function stripClockLine(text: string): string {
  return text.replace(/^当前时间：[^\n]*\n/, '')
}

function stripClockLineFromSystemMessage(message: unknown): unknown {
  if (message === null || typeof message !== 'object' || (message as { role?: unknown }).role !== 'system') return message
  const content = (message as { content?: unknown }).content
  const normalized: Record<string, unknown> = { ...message }
  if (typeof content === 'string') normalized.content = stripClockLine(content)
  if (Array.isArray(content)) {
    normalized.content = content.map((part) =>
      part !== null && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? { ...part, text: stripClockLine((part as { text: string }).text) }
        : part
    )
  }
  const sections = (message as { sections?: unknown }).sections
  if (sections !== null && typeof sections === 'object' && typeof (sections as { base?: unknown }).base === 'string') {
    normalized.sections = { ...sections, base: stripClockLine((sections as { base: string }).base) }
  }
  return normalized
}

function stripClockLineFromContextMessages(context: unknown): unknown {
  if (context === null || typeof context !== 'object') return context
  const normalized: Record<string, unknown> = { ...context }
  if (Array.isArray(normalized.messages)) normalized.messages = normalized.messages.map(stripClockLineFromSystemMessage)
  return normalized
}

function expectCaptureMatches(
  capture: {
    readonly messages: readonly unknown[]
    readonly tools: readonly unknown[]
    readonly system: string
    readonly model: { readonly id: string; readonly provider: string; readonly api: string }
  },
  snapshot: ProjectionSnapshot
): void {
  const messagesWithoutClock = capture.messages.map(stripClockLineFromSystemMessage)
  expect(messagesWithoutClock).toEqual(snapshot.messages)
  expect(capture.tools).toEqual(snapshot.tools)
  expect(stripClockLine(capture.system)).toBe(snapshot.system)
  expect(capture.model).toEqual({
    id: snapshot.model.model,
    provider: snapshot.model.provider,
    api: snapshot.model.api,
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

describe('W2b coordinator: ordinary execution paths', () => {
  it('commits one completed run for a plain question and round-trips every written entry', async () => {
    const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'Hello from the scripted model.' }], stopReason: 'stop' }])
    const harness = createHarness('w2b-qa', script)
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-1',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Hello?',
        runId: 'run_qa',
      })
      const created = await submitted.created
      expect(created.status).toBe('queued')
      const terminal = await submitted.completed
      expect(terminal.status).toBe('completed')
      expect(terminal.answer).toBe('Hello from the scripted model.')
      await harness.coordinator.drain()

      const internal = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION)
      expect(internal.entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
      expect(harness.written).toHaveLength(2)
      expect(internal.entries).toEqual(harness.written)
      expect(harness.raw.listOperations(ACTOR, 'run_qa')).toHaveLength(0)
      expect(harness.raw.listAudits(ACTOR, 'run_qa')).toHaveLength(0)

      const trace = traceOf(harness.coordinator, 'run_qa')
      expect(trace.driverRuns).toBe(1)
      expect(trace.modelStepRetries).toBe(0)
      expect(trace.modelRequests).toHaveLength(1)
      expectCaptureMatches(trace.modelRequests[0]!, snapshotFor([internal.entries[0]!], registryWithRead()))

      const events = harness.raw.readRunEvents(ACTOR, 'run_qa').events
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
      expect(events[0]?.type).toBe('run.status')
      expect(events.at(-1)?.type).toBe('run.finished')
      expect(events.at(-1)?.payload).toMatchObject({ status: 'completed', answer: 'Hello from the scripted model.' })
      const snapshot = harness.raw.getRunSnapshot(ACTOR, 'run_qa')
      expect(snapshot.run.status).toBe('completed')
      expect(snapshot.lastEventSeq).toBe(events.length)
    } finally {
      harness.raw.close()
    }
  })

  it('runs multiple ordinary tool rounds in one run and matches every pi model request to the pure projection', async () => {
    const path = tempDbPath('w2b-tools')
    const rawRef = openRuntimeStore(path)
    rawRef.createConversation(ACTOR, { id: CONVERSATION, title: 'W2b multi tool', createdAt: T0 })
    let statusDuringSecondRequest: string | undefined
    const script = scriptedStream(
      [
        {
          kind: 'message',
          content: [
            { type: 'thinking', thinking: 'hidden-chain-should-not-reach-model-request' },
            { type: 'text', text: 'Let me check the alarms.' },
            { type: 'toolCall', id: 'call_1', name: 'alarm.query', arguments: { q: 'smoke' } },
          ],
          stopReason: 'toolUse',
        },
        { kind: 'message', content: [{ type: 'text', text: 'Final answer from tool.' }], stopReason: 'stop' },
      ],
      (index) => {
        if (index === 1) statusDuringSecondRequest = rawRef.getRun(ACTOR, 'run_multi').status
      }
    )
    const written: SessionEntry[] = []
    const store = recordingStore(rawRef, written, [])
    const registry = registryWithRead()
    const transport = fakeTransport({ code: 0, data: { items: [{ id: 'a1' }] } })
    const coordinator = createRunCoordinator({
      store,
      registry,
      createTransport: () => transport.transport,
      model: TEST_MODEL,
      streamFn: script.streamFn,
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: MAX_CONTEXT_BYTES,
      now: tickingClock(),
      generateId: sequentialIds(),
    })
    try {
      const submitted = coordinator.submit({
        idempotencyKey: 'w41-coord-2',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Check the smoke alarm.',
        runId: 'run_multi',
      })
      const terminal = await submitted.completed
      await coordinator.drain()

      expect(terminal.status).toBe('completed')
      expect(terminal.answer).toBe('Final answer from tool.')
      expect(statusDuringSecondRequest).toBe('running')
      const trace = traceOf(coordinator, 'run_multi')
      expect(trace.driverRuns).toBe(2)
      expect(trace.modelStepRetries).toBe(0)
      expect(trace.modelRequests).toHaveLength(2)
      expect(script.contexts).toHaveLength(2)

      // 多轮：driver 首个 turn 返回后 run 仍 running，终态只由协调器在最后一个 turn 提交。
      const events = rawRef.readRunEvents(ACTOR, 'run_multi').events
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
      const finished = events.filter((event) => event.type === 'run.finished')
      expect(finished).toHaveLength(1)
      expect(finished[0]).toBe(events.at(-1))
      expect(finished[0]?.payload).toMatchObject({ status: 'completed', answer: 'Final answer from tool.' })

      // 普通工具经统一分发器执行一次，Operation 走 W1c CAS 领取/结算。
      expect(transport.calls).toHaveLength(1)
      const operations = rawRef.listOperations(ACTOR, 'run_multi')
      expect(operations).toHaveLength(1)
      const operation = operations[0]!
      expect(operation.toolName).toBe('alarm.query')
      expect(operation.toolKind).toBe('business.query')
      expect(operation.riskLevel).toBe('R0')
      expect(operation.status).toBe('succeeded')
      const canonicalToolCallId = operation.toolCallId
      expect(canonicalToolCallId).toMatch(/^tc_[A-Za-z0-9_-]+$/)
      expect(operation.outcome?.kind).toBe('succeeded')
      if (operation.outcome?.kind === 'succeeded') {
        expect(operation.outcome.outbound).toBe(true)
        expect(operation.outcome.auditId).toBeDefined()
        expect(operation.outcome.result?.summary).toContain('a1')
      }

      // 新审计只写 W1c 聚合审计表，带 outbound/ok 与采样输入输出。
      const audits = rawRef.listAudits(ACTOR, 'run_multi')
      expect(audits).toHaveLength(1)
      const audit = audits[0]!
      expect(audit).toMatchObject({
        runId: 'run_multi',
        operationId: operation.id,
        inputVersion: 1,
        actorId: ACTOR,
        tool: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        outbound: true,
        ok: true,
        providerCallId: canonicalToolCallId,
      })
      expect(audit.input?.value).toEqual({ q: 'smoke' })
      expect(audit.output?.mode).toBe('full')
      expect(JSON.stringify(audit.output?.value)).toContain('a1')
      if (operation.outcome?.kind === 'succeeded') expect(audit.id).toBe(operation.outcome.auditId)

      // D2：协调器写入的每一条 SessionEntry 与内部读回深度相等；隐藏推理仅留在内部条目。
      const internal = rawRef.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(written.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      expect(internal).toEqual(written)
      expect(internal).toHaveLength(4)
      const assistantCallEntry = internal[1]!
      expect(assistantCallEntry.kind).toBe('assistant_message')
      if (assistantCallEntry.kind === 'assistant_message') {
        expect(assistantCallEntry.text).toBe('Let me check the alarms.')
        expect(assistantCallEntry.privateState?.reasoning).toBe('hidden-chain-should-not-reach-model-request')
        expect(assistantCallEntry.toolCalls).toHaveLength(1)
        expect(assistantCallEntry.toolCalls[0]).toMatchObject({
          operationId: operation.id,
          toolCallId: canonicalToolCallId,
          toolName: 'alarm.query',
          toolKind: 'business.query',
          arguments: { q: 'smoke' },
        })
      }
      const messageCompleted = events.filter((event) => event.type === 'message.completed')
      expect(messageCompleted).toHaveLength(2)
      expect(messageCompleted[0]?.payload).toMatchObject({
        toolCalls: [{ operationId: operation.id, toolCallId: canonicalToolCallId }],
      })
      const toolResultEntry = internal[2]!
      expect(toolResultEntry.kind).toBe('tool_result')
      if (toolResultEntry.kind === 'tool_result') {
        expect(toolResultEntry.operationId).toBe(operation.id)
        expect(toolResultEntry.status).toBe('succeeded')
        expect(toolResultEntry.isError).toBe(false)
        expect(toolResultEntry.text).toContain('a1')
      }

      // D.5③：真实进入 pi 的请求输入（messages/tools/system/model）与 W1b 纯投影快照逐字一致。
      expectCaptureMatches(trace.modelRequests[0]!, snapshotFor([internal[0]!], registry))
      expectCaptureMatches(trace.modelRequests[1]!, snapshotFor([internal[0]!, internal[1]!, internal[2]!], registry))
      const secondRequestJson = JSON.stringify(trace.modelRequests[1])
      expect(secondRequestJson).not.toContain('hidden-chain-should-not-reach-model-request')
    } finally {
      rawRef.close()
    }
  })

  it('retries a transient model error from the last committed state within the host step budget', async () => {
    const script = scriptedStream([
      { kind: 'error', errorMessage: '503 service unavailable' },
      { kind: 'message', content: [{ type: 'text', text: 'Recovered after transient error.' }], stopReason: 'stop' },
    ])
    const harness = createHarness('w2b-retry', script, {
      budgets: { transportRetries: 2, maxModelStepRetries: 1, maxCompressionAttempts: 1 },
    })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-3',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Retry once.',
        runId: 'run_retry',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()

      expect(terminal.status).toBe('completed')
      expect(terminal.answer).toBe('Recovered after transient error.')
      const trace = traceOf(harness.coordinator, 'run_retry')
      expect(trace.driverRuns).toBe(2)
      expect(trace.modelStepRetries).toBe(1)
      expect(trace.modelRequests).toHaveLength(2)
      expect(trace.lastModelStop).toMatchObject({ stopReason: 'error', errorMessage: '503 service unavailable' })
      // 两层预算分离：pi-ai 传输重试由 stream options 约束，宿主步骤重试由协调器约束。
      expect(script.streamOptions).toHaveLength(2)
      for (const options of script.streamOptions) {
        expect(options).toMatchObject({ maxRetries: 2 })
      }
      // 重试从最后已提交状态继续：两次请求的上下文完全相同，用户输入不重复写入，也无未提交的半成品助手条目。
      expect(stripClockLineFromContextMessages(script.contexts[1])).toEqual(stripClockLineFromContextMessages(script.contexts[0]))
      const internal = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(internal.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
      expect(internal).toEqual(harness.written)
      expect(harness.transportCalls).toHaveLength(0)
    } finally {
      harness.raw.close()
    }
  })

  it('does not treat a tool-free retryable error as completed when the host retry budget is zero', async () => {
    const script = scriptedStream([{ kind: 'error', errorMessage: '429 rate limit exceeded' }])
    const harness = createHarness('w2b-retry-zero', script, {
      budgets: { transportRetries: 0, maxModelStepRetries: 0, maxCompressionAttempts: 1 },
    })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-4',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Fail now.',
        runId: 'run_retry_zero',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('failed')
      expect(terminal.failure).toEqual({ code: 'RATE_LIMITED', message: '429 rate limit exceeded', retryable: false })
      const trace = traceOf(harness.coordinator, 'run_retry_zero')
      expect(trace.driverRuns).toBe(1)
      expect(trace.modelStepRetries).toBe(0)
    } finally {
      harness.raw.close()
    }
  })

  it('fails non-retryable authorization errors without spending the host retry budget', async () => {
    const script = scriptedStream([{ kind: 'error', errorMessage: '401 unauthorized: invalid api key' }])
    const harness = createHarness('w2b-auth', script, {
      budgets: { transportRetries: 1, maxModelStepRetries: 3, maxCompressionAttempts: 1 },
    })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-5',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Auth fail.',
        runId: 'run_auth',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('failed')
      expect(terminal.failure).toMatchObject({ code: 'UPSTREAM_UNAUTHORIZED', retryable: false })
      const trace = traceOf(harness.coordinator, 'run_auth')
      expect(trace.driverRuns).toBe(1)
      expect(trace.modelStepRetries).toBe(0)
    } finally {
      harness.raw.close()
    }
  })

  it('never replays a determined tool result when a later model step fails with a retryable error', async () => {
    const script = scriptedStream([], undefined, (index, context) => {
      if (index === 0) {
        return {
          kind: 'message',
          content: [{ type: 'toolCall', id: 'call_1', name: 'alarm.query', arguments: { q: 'smoke' } }],
          stopReason: 'toolUse',
        }
      }
      if (index === 1) return { kind: 'error', errorMessage: '503 service unavailable' }
      // 只有从「最后已提交状态」（含 assistant toolCall + tool_result）重试的请求才看得到 a1；
      // 若重试回到旧投影、丢失已确定结果，模型会再次要求同一个工具。
      if (JSON.stringify(context.messages).includes('a1')) {
        return { kind: 'message', content: [{ type: 'text', text: 'Recovered after committed tool.' }], stopReason: 'stop' }
      }
      return {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_2', name: 'alarm.query', arguments: { q: 'smoke' } }],
        stopReason: 'toolUse',
      }
    })
    const harness = createHarness('w2b-no-replay', script, {
      budgets: { transportRetries: 0, maxModelStepRetries: 2, maxCompressionAttempts: 1 },
    })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-6',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Use a tool, then fail.',
        runId: 'run_no_replay',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('completed')
      expect(terminal.answer).toBe('Recovered after committed tool.')
      const trace = traceOf(harness.coordinator, 'run_no_replay')
      expect(trace.driverRuns).toBe(3)
      expect(trace.modelStepRetries).toBe(1)
      expect(trace.modelRequests).toHaveLength(3)
      expect(harness.transportCalls).toHaveLength(1)
      expect(harness.raw.listOperations(ACTOR, 'run_no_replay')).toHaveLength(1)
      const internal = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(internal.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      // 重试请求与「最后已提交状态」的纯投影逐字一致（含已确定工具结果），因此不会重放工具。
      expectCaptureMatches(trace.modelRequests[2]!, snapshotFor(internal.slice(0, 3), registryWithRead()))
    } finally {
      harness.raw.close()
    }
  })

  it('fails explicitly with CONTEXT_OVERFLOW when projection needs a summary and records the compression attempt', async () => {
    const path = tempDbPath('w2b-compress')
    const raw = openRuntimeStore(path)
    raw.createConversation(ACTOR, { id: CONVERSATION, title: 'W2b compression', createdAt: T0 })
    const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'must not be called' }] }])
    const transport = fakeTransport({ code: 0, data: {} })
    const coordinator = createRunCoordinator({
      store: raw,
      registry: registryWithRead(),
      createTransport: () => transport.transport,
      model: TEST_MODEL,
      streamFn: script.streamFn,
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 200,
      now: tickingClock(),
      generateId: sequentialIds(),
    })
    try {
      // 已有历史 user 输入足以让下一次投影超预算：W2b 没有摘要器，只能记账并显式失败。
      raw.appendSessionEntry(ACTOR, {
        id: 'entry_seed_1',
        conversationId: CONVERSATION,
        createdAt: T0,
        kind: 'user_input',
        text: `seeded history ${'x'.repeat(240)}`,
      })
      const submitted = coordinator.submit({
        idempotencyKey: 'w41-coord-7',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'new input that exceeds the tiny budget',
        runId: 'run_compress',
      })
      const terminal = await submitted.completed
      await coordinator.drain()
      expect(terminal.status).toBe('failed')
      expect(terminal.failure).toMatchObject({ code: 'CONTEXT_OVERFLOW', retryable: false })
      expect(terminal.failure?.message).toContain('context requires summary')
      const trace = traceOf(coordinator, 'run_compress')
      expect(trace.compressionAttempts).toBe(1)
      expect(trace.driverRuns).toBe(0)
      expect(trace.modelRequests).toHaveLength(0)
      expect(script.contexts).toHaveLength(0)
      const entries = raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'user_input'])
      const events = raw.readRunEvents(ACTOR, 'run_compress').events
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
      expect(events.at(-1)?.type).toBe('run.finished')
      expect(events.at(-1)?.payload).toMatchObject({ status: 'failed' })
    } finally {
      raw.close()
    }
  })

  it('cancels a run whose signal is already aborted without calling the driver or writing an answer', async () => {
    const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'must not be called' }] }])
    const harness = createHarness('w2b-aborted', script)
    try {
      const controller = new AbortController()
      controller.abort()
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-8',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Cancel me before starting.',
        runId: 'run_aborted',
        signal: controller.signal,
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('cancelled')
      expect(terminal.answer).toBeUndefined()
      const trace = traceOf(harness.coordinator, 'run_aborted')
      expect(trace.driverRuns).toBe(0)
      expect(trace.modelRequests).toHaveLength(0)
      expect(script.contexts).toHaveLength(0)
      expect(harness.transportCalls).toHaveLength(0)
      const internal = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(internal.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(internal).toEqual(harness.written)
      const events = harness.raw.readRunEvents(ACTOR, 'run_aborted').events
      expect(events.at(-1)?.type).toBe('run.finished')
      expect(events.at(-1)?.payload).toMatchObject({ status: 'cancelled' })
    } finally {
      harness.raw.close()
    }
  })

  it('routes confirmation-required tools to the host, discards the assistant fact, and lets a later input complete', async () => {
    const confirmTool: RegisteredTool = {
      manifest: {
        ...(READ_TOOL.manifest as unknown as Record<string, unknown>),
        name: 'device.add',
        kind: 'device.command',
        title: '新增设备',
        description: '需要人工确认的写工具。',
        permissions: ['alarm:write'],
        riskLevel: 'R2',
        confirmation: { required: true, ttlSeconds: 60 },
        idempotency: { required: true },
        audit: { logInput: true, logOutput: true },
      } as unknown as ToolManifest,
      binding: {
        tool: 'device.add',
        request: { type: 'http', method: 'POST', path: '/api/device/add' },
      } as unknown as Binding,
    }
    const registry = new ToolRegistry().register(confirmTool)
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_confirm', name: 'device.add', arguments: { sn: 'SN-1' } }],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'Recovered after host-required batch.' }], stopReason: 'stop' },
    ])
    const harness = createHarness('w2b-host', script, { registry })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-9',
        identity: { ...IDENTITY, actor: { ...IDENTITY.actor, permissions: ['alarm:read', 'alarm:write'] } },
        conversationId: CONVERSATION,
        text: 'Add a device.',
        runId: 'run_host_required',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('failed')
      expect(terminal.failure).toMatchObject({ code: 'CONFIRMATION_REQUIRED', retryable: false })
      expect(harness.transportCalls).toHaveLength(0)
      const trace = traceOf(harness.coordinator, 'run_host_required')
      expect(trace.driverRuns).toBe(1)
      expect(trace.modelRequests).toHaveLength(1)
      expect(harness.raw.listOperations(ACTOR, 'run_host_required')).toHaveLength(0)
      const entries = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      // B-02：host_required 批次不写不完整 assistant.toolCalls，也不伪造 tool_result。
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(entries).toEqual(harness.written)
      const events = harness.raw.readRunEvents(ACTOR, 'run_host_required').events
      expect(events.at(-1)?.type).toBe('run.finished')
      expect(events.at(-1)?.payload).toMatchObject({ status: 'failed' })

      // 同会话下一次输入从无悬挂调用的历史正常投影并完成。
      const next = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-10',
        identity: { ...IDENTITY, actor: { ...IDENTITY.actor, permissions: ['alarm:read', 'alarm:write'] } },
        conversationId: CONVERSATION,
        text: 'Continue after the host-required batch.',
        runId: 'run_host_after',
      })
      const nextTerminal = await next.completed
      await harness.coordinator.drain()
      expect(nextTerminal.status).toBe('completed')
      expect(nextTerminal.answer).toBe('Recovered after host-required batch.')
      const after = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(after.map((entry) => entry.kind)).toEqual(['user_input', 'user_input', 'assistant_message'])
      expect(after).toEqual(harness.written)
      expect(harness.transportCalls).toHaveLength(0)
    } finally {
      harness.raw.close()
    }
  })

  it('creates no operation for a mixed read+confirm batch and writes no partial tool pair before a later input', async () => {
    const confirmTool: RegisteredTool = {
      manifest: {
        ...(READ_TOOL.manifest as unknown as Record<string, unknown>),
        name: 'device.confirm',
        kind: 'device.command',
        title: '确认设备',
        description: '需要人工确认的写工具。',
        permissions: ['alarm:write'],
        riskLevel: 'R2',
        confirmation: { required: true, ttlSeconds: 60 },
        idempotency: { required: true },
        audit: { logInput: true, logOutput: true },
      } as unknown as ToolManifest,
      binding: {
        tool: 'device.confirm',
        request: { type: 'http', method: 'POST', path: '/api/device/confirm' },
      } as unknown as Binding,
    }
    const registry = new ToolRegistry().register(READ_TOOL).register(confirmTool)
    const script = scriptedStream([
      {
        kind: 'message',
        content: [
          { type: 'toolCall', id: 'call_mix_read', name: 'alarm.query', arguments: { q: 'mixed' } },
          { type: 'toolCall', id: 'call_mix_confirm', name: 'device.confirm', arguments: { sn: 'SN-MIX' } },
        ],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'Recovered after mixed batch.' }], stopReason: 'stop' },
    ])
    const harness = createHarness('w2b-mixed', script, { registry })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-11',
        identity: WRITE_IDENTITY,
        conversationId: CONVERSATION,
        text: 'Read and confirm together.',
        runId: 'run_mixed',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('failed')
      expect(terminal.failure).toMatchObject({ code: 'CONFIRMATION_REQUIRED', retryable: false })
      expect(harness.transportCalls).toHaveLength(0)
      expect(harness.raw.listOperations(ACTOR, 'run_mixed')).toHaveLength(0)
      const entries = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(entries).toEqual(harness.written)

      const next = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-12',
        identity: WRITE_IDENTITY,
        conversationId: CONVERSATION,
        text: 'Continue after mixed batch.',
        runId: 'run_mixed_after',
      })
      const nextTerminal = await next.completed
      await harness.coordinator.drain()
      expect(nextTerminal.status).toBe('completed')
      expect(nextTerminal.answer).toBe('Recovered after mixed batch.')
      const after = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(after.map((entry) => entry.kind)).toEqual(['user_input', 'user_input', 'assistant_message'])
      expect(after).toEqual(harness.written)
      expect(harness.raw.listOperations(ACTOR, 'run_mixed_after')).toHaveLength(0)
      expect(harness.transportCalls).toHaveLength(0)
    } finally {
      harness.raw.close()
    }
  })

  it('discards the assistant fact for an unregistered tool call and lets the next input project normally', async () => {
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_missing', name: 'missing.tool', arguments: { q: 'x' } }],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'Recovered after unknown tool.' }], stopReason: 'stop' },
    ])
    const harness = createHarness('w2b-unknown-tool', script)
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-13',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Call an unregistered tool.',
        runId: 'run_unknown_tool',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('failed')
      expect(terminal.failure).toMatchObject({ retryable: false })
      expect(harness.transportCalls).toHaveLength(0)
      expect(harness.raw.listOperations(ACTOR, 'run_unknown_tool')).toHaveLength(0)
      const entries = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(entries).toEqual(harness.written)

      const next = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-14',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Continue after unknown tool.',
        runId: 'run_unknown_tool_after',
      })
      const nextTerminal = await next.completed
      await harness.coordinator.drain()
      expect(nextTerminal.status).toBe('completed')
      expect(nextTerminal.answer).toBe('Recovered after unknown tool.')
      const after = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(after.map((entry) => entry.kind)).toEqual(['user_input', 'user_input', 'assistant_message'])
      expect(after).toEqual(harness.written)
    } finally {
      harness.raw.close()
    }
  })

  it('fails with OPERATION_OUTCOME_UNKNOWN without partial entries after an auto write settles unknown and keeps the conversation usable', async () => {
    const calls: unknown[] = []
    const failingTransport: TransportHarness = {
      calls,
      transport: {
        async request(request) {
          calls.push(request)
          throw new Error('socket hang up')
        },
      },
    }
    const registry = new ToolRegistry().register(writeTool)
    const script = scriptedStream([], undefined, (index) => {
      if (index === 0) {
        return {
          kind: 'message',
          content: [{ type: 'toolCall', id: 'call_unknown_write', name: 'device.add', arguments: { sn: 'SN-UNKNOWN' } }],
          stopReason: 'toolUse',
        }
      }
      return { kind: 'message', content: [{ type: 'text', text: 'Second run after unknown outcome.' }], stopReason: 'stop' }
    })
    const harness = createHarness('w2b-auto-unknown', script, { registry, transport: failingTransport })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-15',
        identity: WRITE_IDENTITY,
        conversationId: CONVERSATION,
        text: 'Write once with a broken connection.',
        runId: 'run_unknown',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('failed')
      expect(terminal.failure).toEqual({
        code: 'OPERATION_OUTCOME_UNKNOWN',
        message: 'unresolved unknown operation outcome blocks completion',
        retryable: false,
      })
      expect(calls).toHaveLength(1)
      const operations = harness.raw.listOperations(ACTOR, 'run_unknown')
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })
      expect(harness.raw.listAudits(ACTOR, 'run_unknown')[0]).toMatchObject({ outbound: true, ok: false })
      const entries = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(entries).toEqual(harness.written)

      const next = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-16',
        identity: WRITE_IDENTITY,
        conversationId: CONVERSATION,
        text: 'Continue after unknown outcome.',
        runId: 'run_after_unknown',
      })
      const nextTerminal = await next.completed
      await harness.coordinator.drain()
      expect(nextTerminal.status).toBe('completed')
      expect(nextTerminal.answer).toBe('Second run after unknown outcome.')
      const after = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(after.map((entry) => entry.kind)).toEqual(['user_input', 'user_input', 'assistant_message'])
      expect(after).toEqual(harness.written)
      expect(calls).toHaveLength(1)
      const trace2 = traceOf(harness.coordinator, 'run_after_unknown')
      expectCaptureMatches(trace2.modelRequests[0]!, snapshotFor(after.slice(0, 2), registry))
    } finally {
      harness.raw.close()
    }
  })

  it('keeps the whole conversation usable when the model reuses the same provider toolCallId across rounds', async () => {
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_1', name: 'alarm.query', arguments: { q: 'first' } }],
        stopReason: 'toolUse',
      },
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_1', name: 'alarm.query', arguments: { q: 'second' } }],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'Both rounds succeeded.' }], stopReason: 'stop' },
    ])
    const harness = createHarness('w2b-toolcall-reuse', script)
    const registry = registryWithRead()
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-17',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Query twice with a reused provider call id.',
        runId: 'run_call_reuse',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('completed')
      expect(terminal.answer).toBe('Both rounds succeeded.')
      expect(harness.transportCalls).toHaveLength(2)
      const operations = harness.raw.listOperations(ACTOR, 'run_call_reuse')
      expect(operations.map((operation) => operation.status)).toEqual(['succeeded', 'succeeded'])
      expect(new Set(operations.map((operation) => operation.id)).size).toBe(2)
      const firstCanonical = operations[0]?.toolCallId
      const secondCanonical = operations[1]?.toolCallId
      expect(firstCanonical).toMatch(/^tc_[A-Za-z0-9_-]+$/)
      expect(secondCanonical).toMatch(/^tc_[A-Za-z0-9_-]+$/)
      expect(firstCanonical).not.toBe(secondCanonical)
      expect(firstCanonical).not.toBe('call_1')
      expect(secondCanonical).not.toBe('call_1')
      const internal = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(internal.map((entry) => entry.kind)).toEqual([
        'user_input',
        'assistant_message',
        'tool_result',
        'assistant_message',
        'tool_result',
        'assistant_message',
      ])
      expect(internal).toEqual(harness.written)
      const firstAssistant = internal[1]!
      const secondAssistant = internal[3]!
      if (firstAssistant.kind === 'assistant_message' && secondAssistant.kind === 'assistant_message') {
        expect(firstAssistant.toolCalls[0]?.operationId).toBe(operations[0]?.id)
        expect(secondAssistant.toolCalls[0]?.operationId).toBe(operations[1]?.id)
        expect(firstAssistant.toolCalls[0]?.toolCallId).toBe(firstCanonical)
        expect(secondAssistant.toolCalls[0]?.toolCallId).toBe(secondCanonical)
      }
      const trace = traceOf(harness.coordinator, 'run_call_reuse')
      expect(trace.driverRuns).toBe(3)
      expect(trace.modelRequests).toHaveLength(3)
      expect(JSON.stringify(trace.modelRequests[1])).not.toContain('call_1')
      expect(JSON.stringify(trace.modelRequests[1])).toContain(firstCanonical)
      expectCaptureMatches(trace.modelRequests[2]!, snapshotFor(internal.slice(0, 5), registry))
    } finally {
      harness.raw.close()
    }
  })

  it('classifies an R4 local authorization rejection as not dispatched without blocking the run as unknown', async () => {
    const r4Tool: RegisteredTool = {
      manifest: {
        ...(writeTool.manifest as unknown as Record<string, unknown>),
        name: 'device.r4',
        title: '高危设备操作',
        riskLevel: 'R4',
        permissions: ['alarm:write'],
      } as unknown as ToolManifest,
      binding: {
        tool: 'device.r4',
        request: { type: 'http', method: 'POST', path: '/api/device/r4' },
      } as unknown as Binding,
    }
    const registry = new ToolRegistry().register(r4Tool)
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_r4', name: 'device.r4', arguments: { sn: 'SN-R4' } }],
        stopReason: 'toolUse',
      },
      { kind: 'error', errorMessage: '401 unauthorized: invalid api key' },
    ])
    const harness = createHarness('w2b-r4', script, { registry })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-18',
        identity: WRITE_IDENTITY,
        conversationId: CONVERSATION,
        text: 'Attempt an R4 write without strong auth.',
        runId: 'run_r4',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('failed')
      expect(terminal.failure).toMatchObject({ code: 'UPSTREAM_UNAUTHORIZED', retryable: false })
      expect(terminal.failure?.code).not.toBe('OPERATION_OUTCOME_UNKNOWN')
      expect(harness.transportCalls).toHaveLength(0)
      const operations = harness.raw.listOperations(ACTOR, 'run_r4')
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({
        status: 'failed',
        outcome: {
          kind: 'failed',
          outbound: false,
          code: 'PRECONDITION_FAILED',
          reason: 'R4_REQUIRES_STRONG_AUTH',
          retryable: false,
        },
      })
      expect(harness.raw.listAudits(ACTOR, 'run_r4')[0]).toMatchObject({
        outbound: false,
        ok: false,
        code: 'PRECONDITION_FAILED',
        reason: 'R4_REQUIRES_STRONG_AUTH',
      })
      const entries = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result'])
      const toolResult = entries[2]!
      expect(toolResult.kind).toBe('tool_result')
      if (toolResult.kind === 'tool_result') {
        expect(toolResult).toMatchObject({ status: 'failed', isError: true, code: 'PRECONDITION_FAILED' })
      }
    } finally {
      harness.raw.close()
    }
  })

  it('classifies a compose C1_WRITE_FORBIDDEN rejection as not dispatched with retryable false', async () => {
    const c1Tool: RegisteredTool = {
      manifest: {
        ...(writeTool.manifest as unknown as Record<string, unknown>),
        name: 'device.c1',
        title: 'C1 写工具',
        granularity: 'C1',
        permissions: ['alarm:write'],
      } as unknown as ToolManifest,
      binding: {
        tool: 'device.c1',
        request: { type: 'http', method: 'POST', path: '/api/device/c1' },
      } as unknown as Binding,
    }
    const registry = new ToolRegistry().register(c1Tool)
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_c1', name: 'device.c1', arguments: { sn: 'SN-C1' } }],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'C1 write was rejected locally.' }], stopReason: 'stop' },
    ])
    const harness = createHarness('w2b-c1', script, { registry })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-coord-19',
        identity: WRITE_IDENTITY,
        conversationId: CONVERSATION,
        text: 'Attempt a C1 write.',
        runId: 'run_c1',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('completed')
      expect(terminal.answer).toBe('C1 write was rejected locally.')
      expect(terminal.failure?.code).not.toBe('OPERATION_OUTCOME_UNKNOWN')
      expect(harness.transportCalls).toHaveLength(0)
      const operations = harness.raw.listOperations(ACTOR, 'run_c1')
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({
        status: 'failed',
        outcome: {
          kind: 'failed',
          outbound: false,
          code: 'PRECONDITION_FAILED',
          reason: 'C1_WRITE_FORBIDDEN',
          retryable: false,
        },
      })
      expect(harness.raw.listAudits(ACTOR, 'run_c1')[0]).toMatchObject({
        outbound: false,
        ok: false,
        code: 'PRECONDITION_FAILED',
        reason: 'C1_WRITE_FORBIDDEN',
      })
    } finally {
      harness.raw.close()
    }
  })
})
