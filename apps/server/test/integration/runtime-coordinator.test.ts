import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, projectSessionEntries, type RegisteredTool, type ProjectionSnapshot, type SessionEntry, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../../src/assembly/index.js'
import type { EnvSource } from '../../src/env/index.js'
import type { RequestIdentity } from '../../src/identity.js'
import { BASE_SYSTEM_PROMPT } from '../../src/prompt.js'
import {
  createRunCoordinator,
  createStepBudget,
  RuntimeOperationDispatcher,
  type CoordinatorBudgets,
  type CoordinatorRunTrace,
  type OperationDispatchObservation,
  type RunCoordinator,
} from '../../src/run/coordinator/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'
import { createLegacySchema } from '../support/integration/legacy-db.js'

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

function fakeCapset(): LoadedCapset {
  return {
    kind: 'index',
    manifest: { name: 'demo', version: '1.0.0' },
    registry: registryWithRead().register(writeTool),
    diagnostics: [],
    members: [{ dir: 'alarm', manifest: { name: 'alarm', version: '1.0.0' }, toolCount: 2 }],
    dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
  } as unknown as LoadedCapset
}

class TestLogger {
  level = 'info'

  trace(): void {}

  debug(): void {}

  info(): void {}

  warn(): void {}

  error(): void {}

  fatal(): void {}

  silent(): void {}

  child(): TestLogger {
    return this
  }
}

const baseEnv: EnvSource = {
  BACKEND_BASE_URL: 'http://backend.test',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://model.test',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: TEST_MODEL.id,
  LODESTAR_SCOPE_POLICY: 'off',
}

function env(overrides: EnvSource = {}): EnvSource {
  return { ...baseEnv, ...overrides }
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

function nonTerminalCount(path: string, conversationId: string): number {
  const db = new DatabaseSync(path)
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS c FROM runtime_runs r
         WHERE (r.conversation_id = ?
           OR (r.conversation_id IS NULL AND EXISTS (
             SELECT 1 FROM runtime_run_submissions s
             WHERE s.run_id = r.id AND s.actor_id = r.actor_id AND s.conversation_id = ?)))
           AND r.status NOT IN ('completed', 'failed', 'cancelled')`
      )
      .get(conversationId, conversationId) as { c: number }
    return row.c
  } finally {
    db.close()
  }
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

describe('W2b coordinator: per-conversation execution slot', () => {
  it('queues a second input as an independent run until the active run reaches a terminal state', async () => {
    let releaseFirst: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstCallStartedResolve: (() => void) | undefined
    const firstCallStarted = new Promise<void>((resolve) => {
      firstCallStartedResolve = resolve
    })
    const script = scriptedStream(
      [
        { kind: 'message', content: [{ type: 'text', text: 'Answer one.' }], stopReason: 'stop', gate },
        { kind: 'message', content: [{ type: 'text', text: 'Answer two.' }], stopReason: 'stop' },
      ],
      (index) => {
        if (index === 0) firstCallStartedResolve?.()
      }
    )
    const path = tempDbPath('w2b-queue')
    const raw = openRuntimeStore(path)
    raw.createConversation(ACTOR, { id: CONVERSATION, title: 'W2b queue', createdAt: T0 })
    const registry = registryWithRead()
    const transport = fakeTransport({ code: 0, data: {} })
    const coordinator = createRunCoordinator({
      store: raw,
      registry,
      createTransport: () => transport.transport,
      model: TEST_MODEL,
      streamFn: script.streamFn,
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: MAX_CONTEXT_BYTES,
      now: tickingClock(),
      generateId: sequentialIds(),
    })
    const first = coordinator.submit({ idempotencyKey: 'w41-coord-20', identity: IDENTITY, conversationId: CONVERSATION, text: 'first input', runId: 'run_q1' })
    try {
      await first.created
      await firstCallStarted
      expect(raw.getRun(ACTOR, 'run_q1').status).toBe('running')

      const second = coordinator.submit({
        idempotencyKey: 'w41-coord-21',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'second input',
        runId: 'run_q2',
      })
      const secondCreatedRun = await second.created
      expect(secondCreatedRun).toMatchObject({ id: 'run_q2', status: 'queued', conversationId: CONVERSATION })
      expect(raw.getRun(ACTOR, 'run_q2')).toMatchObject({ status: 'queued', conversationId: CONVERSATION })
      const rawDb = new DatabaseSync(path)
      try {
        rawDb.exec('PRAGMA busy_timeout = 5000')
        const queuedRow = rawDb.prepare('SELECT status, conversation_id FROM runtime_runs WHERE id = ?').get('run_q2') as {
          status: string
          conversation_id: string | null
        }
        expect(queuedRow).toEqual({ status: 'queued', conversation_id: null })
      } finally {
        rawDb.close()
      }
      expect(nonTerminalCount(path, CONVERSATION)).toBe(2)
      expect(raw.getConversationDetail(ACTOR, CONVERSATION).conversation.activeRunId).toBe('run_q1')
      expect(() => raw.archiveConversation(ACTOR, CONVERSATION, true)).toThrowError(expect.objectContaining({ code: 'conversation_busy' }))
      expect(raw.getRun(ACTOR, 'run_q1').status).toBe('running')

      releaseFirst?.()
      const firstTerminal = await first.completed
      expect(firstTerminal.status).toBe('completed')
      expect(firstTerminal.answer).toBe('Answer one.')
      expect(secondCreatedRun.id).toBe('run_q2')
      const secondTerminal = await second.completed
      expect(secondTerminal.status).toBe('completed')
      expect(secondTerminal.answer).toBe('Answer two.')
      await coordinator.drain()

      expect(nonTerminalCount(path, CONVERSATION)).toBe(0)
      const run1 = raw.getRun(ACTOR, 'run_q1')
      const run2 = raw.getRun(ACTOR, 'run_q2')
      expect(run1.id).toBe('run_q1')
      expect(run2.id).toBe('run_q2')
      expect(run1.endedAt).toBeDefined()
      expect(run2.createdAt).toBeDefined()
      expect(run2.startedAt).toBeDefined()
      expect(Date.parse(run2.startedAt!)).toBeGreaterThanOrEqual(Date.parse(run1.endedAt!))

      const internal = raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(internal.map((entry) => [entry.kind, entry.runId])).toEqual([
        ['user_input', 'run_q1'],
        ['assistant_message', 'run_q1'],
        ['user_input', 'run_q2'],
        ['assistant_message', 'run_q2'],
      ])

      // 第二个 run 从完整会话投影：能看到前一个 run 的已提交问答，且模型输入仍与纯投影逐字一致。
      const trace2 = traceOf(coordinator, 'run_q2')
      expect(trace2.driverRuns).toBe(1)
      expectCaptureMatches(trace2.modelRequests[0]!, snapshotFor(internal.slice(0, 3), registry))
      const requestText = JSON.stringify(trace2.modelRequests[0]?.messages)
      expect(requestText).toContain('Answer one.')
      expect(requestText).toContain('second input')

      const events1 = raw.readRunEvents(ACTOR, 'run_q1').events
      const events2 = raw.readRunEvents(ACTOR, 'run_q2').events
      for (const events of [events1, events2]) {
        expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
        expect(events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
        expect(events.at(-1)?.type).toBe('run.finished')
      }
    } finally {
      releaseFirst?.()
      await first.completed.catch(() => undefined)
      await coordinator.drain().catch(() => undefined)
      raw.close()
    }
  })

  it('drain waits for both the active run and every input queued behind it', async () => {
    let releaseFirst: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let releaseSecond: (() => void) | undefined
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    let firstCallStartedResolve: (() => void) | undefined
    const firstCallStarted = new Promise<void>((resolve) => {
      firstCallStartedResolve = resolve
    })
    const script = scriptedStream(
      [
        { kind: 'message', content: [{ type: 'text', text: 'Drained first.' }], stopReason: 'stop', gate },
        { kind: 'message', content: [{ type: 'text', text: 'Drained second.' }], stopReason: 'stop', gate: secondGate },
      ],
      (index) => {
        if (index === 0) firstCallStartedResolve?.()
      }
    )
    const path = tempDbPath('w2b-drain')
    const raw = openRuntimeStore(path)
    raw.createConversation(ACTOR, { id: CONVERSATION, title: 'W2b drain', createdAt: T0 })
    const registry = registryWithRead()
    const transport = fakeTransport({ code: 0, data: {} })
    const coordinator = createRunCoordinator({
      store: raw,
      registry,
      createTransport: () => transport.transport,
      model: TEST_MODEL,
      streamFn: script.streamFn,
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: MAX_CONTEXT_BYTES,
      now: tickingClock(),
      generateId: sequentialIds(),
    })
    const first = coordinator.submit({
      idempotencyKey: 'w41-coord-22',
      identity: IDENTITY,
      conversationId: CONVERSATION,
      text: 'drain input one',
      runId: 'run_drain_1',
    })
    const second = coordinator.submit({
      idempotencyKey: 'w41-coord-23',
      identity: IDENTITY,
      conversationId: CONVERSATION,
      text: 'drain input two',
      runId: 'run_drain_2',
    })
    try {
      await firstCallStarted
      // 不逐个 await created/completed：drain 自己必须等到排队输入也完成。
      void firstCallStarted.then(() => releaseFirst?.())
      // 第二轮的模型请求在稍后才被放行：只等待首个 job 快照的 drain 会在它完成前提前返回。
      setTimeout(() => releaseSecond?.(), 50)
      await coordinator.drain()
      const run1 = raw.getRun(ACTOR, 'run_drain_1')
      const run2 = raw.getRun(ACTOR, 'run_drain_2')
      expect(run1.status).toBe('completed')
      expect(run1.answer).toBe('Drained first.')
      expect(run2.status).toBe('completed')
      expect(run2.answer).toBe('Drained second.')
      expect(run1.endedAt).toBeDefined()
      expect(run2.startedAt).toBeDefined()
      expect(Date.parse(run2.startedAt!)).toBeGreaterThan(Date.parse(run1.endedAt!))
      expect(nonTerminalCount(path, CONVERSATION)).toBe(0)
      const entries = raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => [entry.kind, entry.runId])).toEqual([
        ['user_input', 'run_drain_1'],
        ['assistant_message', 'run_drain_1'],
        ['user_input', 'run_drain_2'],
        ['assistant_message', 'run_drain_2'],
      ])
    } finally {
      releaseFirst?.()
      releaseSecond?.()
      await first.completed.catch(() => undefined)
      await second.completed.catch(() => undefined)
      await coordinator.drain().catch(() => undefined)
      raw.close()
    }
  })
})

describe('W2b dispatcher: E4 strategy mapping and ordinary classification', () => {
  function makeOperation(store: RuntimeStore, runId: string, opId: string): void {
    store.createRun(ACTOR, { id: runId, createdAt: T0 })
    store.createOperation(ACTOR, {
      id: opId,
      runId,
      toolName: 'alarm.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'ready',
      argsRaw: { q: 'smoke' },
      createdAt: T0,
    })
  }

  it('maps only a running run to the Running adapter status and never calls runTool for a non-running run', async () => {
    const path = tempDbPath('w2b-e4')
    const store = openRuntimeStore(path)
    try {
      makeOperation(store, 'run_e4_queued', 'op_e4_queued')
      const transport = fakeTransport({ code: 0, data: { items: [{ id: 'a1' }] } })
      const observed: OperationDispatchObservation[] = []
      const makeDispatcher = (runId: string): RuntimeOperationDispatcher =>
        new RuntimeOperationDispatcher({
          store,
          actorId: ACTOR,
          identity: IDENTITY,
          runId,
          registry: registryWithRead(),
          transport: transport.transport,
          steps: createStepBudget(),
          newId: (prefix) => `${prefix}_e4`,
          clock: tickingClock(),
          onContext: (context) => observed.push(context),
        })

      const queuedResult = await makeDispatcher('run_e4_queued').dispatch({
        operationId: 'op_e4_queued',
        inputVersion: 1,
        caller: 'host_dispatch',
        toolCallId: 'call_e4_queued',
      })
      expect(queuedResult.outcome).toBe('not_dispatched')
      if (queuedResult.outcome === 'not_dispatched') {
        expect(queuedResult.outbound).toBe(false)
        expect(queuedResult.reason).toBe('NOT_ELIGIBLE')
      }
      expect(transport.calls).toHaveLength(0)
      expect(observed).toHaveLength(0)
      expect(store.getOperation(ACTOR, 'run_e4_queued', 'op_e4_queued').status).toBe('ready')

      // 终态 run 同样不得进入 runTool。
      makeOperation(store, 'run_e4_done', 'op_e4_done')
      store.updateRunStatus(ACTOR, 'run_e4_done', { status: 'cancelled', at: T0 })
      const doneResult = await makeDispatcher('run_e4_done').dispatch({
        operationId: 'op_e4_done',
        inputVersion: 1,
        caller: 'host_dispatch',
      })
      expect(doneResult.outcome).toBe('not_dispatched')
      expect(transport.calls).toHaveLength(0)
      expect(observed).toHaveLength(0)
      expect(store.getOperation(ACTOR, 'run_e4_done', 'op_e4_done').status).toBe('ready')

      // 只有 running → Running：任务适配入参是 Running，且不回写 run.status。
      makeOperation(store, 'run_e4_running', 'op_e4_running')
      store.updateRunStatus(ACTOR, 'run_e4_running', { status: 'running', at: T0 })
      const runningResult = await makeDispatcher('run_e4_running').dispatch({
        operationId: 'op_e4_running',
        inputVersion: 1,
        caller: 'host_dispatch',
        toolCallId: 'call_e4_running',
      })
      expect(runningResult.outcome).toBe('succeeded')
      expect(transport.calls).toHaveLength(1)
      expect(observed).toHaveLength(1)
      expect(observed[0]).toEqual({
        runId: 'run_e4_running',
        operationId: 'op_e4_running',
        toolName: 'alarm.query',
        actorId: ACTOR,
      })
      expect(observed[0]).not.toHaveProperty('confirmationSecret')
      expect(observed[0]).not.toHaveProperty('actor')
      expect(observed[0]).not.toHaveProperty('task')
      expect(store.getRun(ACTOR, 'run_e4_running').status).toBe('running')
      expect(store.getOperation(ACTOR, 'run_e4_running', 'op_e4_running').status).toBe('succeeded')
    } finally {
      store.close()
    }
  })

  it('does not dispatch a stale inputVersion or an already claimed operation', async () => {
    const path = tempDbPath('w2b-e4-cas')
    const store = openRuntimeStore(path)
    try {
      makeOperation(store, 'run_e4_cas', 'op_e4_cas')
      store.updateRunStatus(ACTOR, 'run_e4_cas', { status: 'running', at: T0 })
      const transport = fakeTransport({ code: 0, data: {} })
      const dispatcher = new RuntimeOperationDispatcher({
        store,
        actorId: ACTOR,
        identity: IDENTITY,
        runId: 'run_e4_cas',
        registry: registryWithRead(),
        transport: transport.transport,
        steps: createStepBudget(),
        newId: (prefix) => `${prefix}_cas`,
        clock: tickingClock(),
      })
      const stale = await dispatcher.dispatch({ operationId: 'op_e4_cas', inputVersion: 2, caller: 'host_dispatch' })
      expect(stale.outcome).toBe('not_dispatched')
      if (stale.outcome === 'not_dispatched') expect(stale.reason).toBe('INPUT_VERSION_MISMATCH')
      expect(transport.calls).toHaveLength(0)
      expect(store.getOperation(ACTOR, 'run_e4_cas', 'op_e4_cas').status).toBe('ready')

      store.claimOperation(ACTOR, 'run_e4_cas', 'op_e4_cas', T0)
      const claimed = await dispatcher.dispatch({ operationId: 'op_e4_cas', inputVersion: 1, caller: 'host_dispatch' })
      expect(claimed.outcome).toBe('not_dispatched')
      if (claimed.outcome === 'not_dispatched') expect(claimed.reason).toBe('NOT_ELIGIBLE')
      expect(transport.calls).toHaveLength(0)
    } finally {
      store.close()
    }
  })
})

describe('W5c single assembly: coordinator only, legacy tables untouched', () => {
  it('exposes only the coordinator path from the single compose factory', async () => {
    const path = tempDbPath('w5c-assembly')
    const store = openRuntimeStore(path)
    try {
      const settings = readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })).settings
      const composed = await compose({
        settings,
        capset: fakeCapset(),
        store,
        logger: new TestLogger() as unknown as ServerLogger,
        runtime: { recoveryIntervalMs: 0 },
      })
      expect(composed.activePaths).toEqual(['coordinator'])
      expect(composed.coordinator).toBeDefined()
      expect(composed.waits).toBeDefined()
      expect(composed.deltaBus).toBeDefined()
      expect(composed.app).toBeDefined()
      expect('runtimePath' in composed).toBe(false)
      expect('legacyPathActive' in composed).toBe(false)
      expect('hub' in composed).toBe(false)
      expect('runnerOptions' in composed).toBe(false)
      expect('audit' in composed).toBe(false)
      expect('reconcileLoop' in composed).toBe(false)
      expect('approvalSweeper' in composed).toBe(false)
      await composed.close()
    } finally {
      // close 已释放；此处幂等兜底。
      try {
        store.close()
      } catch {
        // 已关闭。
      }
    }
  })

  it('runs a tool through the single factory and writes audits only to runtime aggregates', async () => {
    const path = tempDbPath('w5c-assembly-run')
    const store = openRuntimeStore(path)
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_a', name: 'alarm.query', arguments: { q: 'assembly' } }],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'Assembly answer.' }], stopReason: 'stop' },
    ])
    const transport = fakeTransport({ code: 0, data: { items: [{ id: 'asm-1' }] } })
    try {
      const settings = readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })).settings
      const composed = await compose({
        settings,
        capset: fakeCapset(),
        store,
        runtime: {
          streamFn: script.streamFn,
          createTransport: () => transport.transport,
          now: tickingClock(),
          generateId: sequentialIds(),
          recoveryIntervalMs: 0,
        },
        logger: new TestLogger() as unknown as ServerLogger,
      })
      expect(composed.registry.has('alarm.query')).toBe(true)
      expect(composed.registry.has('device.add')).toBe(false)
      expect(composed.withheld.map((entry) => entry.tool)).toContain('device.add')

      store.createConversation(ACTOR, { id: 'conv_assembly', title: 'Assembly', createdAt: T0 })
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'w41-coord-24',
        identity: IDENTITY,
        conversationId: 'conv_assembly',
        text: 'Run through the factory.',
        runId: 'run_assembly',
      })
      const terminal = await submitted.completed
      await composed.coordinator.drain()
      expect(terminal.status).toBe('completed')
      expect(terminal.answer).toBe('Assembly answer.')
      expect(transport.calls).toHaveLength(1)
      expect(store.listAudits(ACTOR, 'run_assembly')).toHaveLength(1)
      expect(store.listOperations(ACTOR, 'run_assembly')).toHaveLength(1)
      await composed.close()
    } finally {
      try {
        store.close()
      } catch {
        // 已关闭。
      }
    }
  })

  it('keeps pre-existing legacy rows untouched when the coordinator path uses the same database file', async () => {
    const path = tempDbPath('w5c-legacy-untouched')
    const legacyDb = new DatabaseSync(path)
    try {
      createLegacySchema(legacyDb)
      legacyDb
        .prepare('INSERT INTO runs (id, conversation_id, actor_id, status, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('run_legacy_active', 'conv_legacy', 'u1', 'Running', '2026-12-01T00:00:00.000Z')
      legacyDb
        .prepare('INSERT INTO run_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)')
        .run('run_legacy_active', 1, 'run.start', '2026-12-01T00:00:00.000Z', JSON.stringify({ keep: 'yes' }))
    } finally {
      legacyDb.close()
    }
    const readLegacyRows = (): { runs: unknown[]; runEvents: unknown[] } => {
      const db = new DatabaseSync(path)
      try {
        return {
          runs: db.prepare('SELECT * FROM runs ORDER BY id').all(),
          runEvents: db.prepare('SELECT * FROM run_events ORDER BY run_id, seq').all(),
        }
      } finally {
        db.close()
      }
    }
    const before = readLegacyRows()
    expect(before.runs).toHaveLength(1)
    expect(before.runEvents).toHaveLength(1)
    const store = openRuntimeStore(path)
    try {
      const settings = readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })).settings
      const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'No legacy writes.' }], stopReason: 'stop' }])
      const composed = await compose({
        settings,
        capset: fakeCapset(),
        store,
        runtime: { streamFn: script.streamFn, now: tickingClock(), generateId: sequentialIds(), recoveryIntervalMs: 0 },
        logger: new TestLogger() as unknown as ServerLogger,
      })
      store.createConversation(ACTOR, { id: 'conv_new', title: 'New path only', createdAt: T0 })
      const terminal = await composed.coordinator.submit({
        idempotencyKey: 'w41-coord-25',
        identity: IDENTITY,
        conversationId: 'conv_new',
        text: 'New path only.',
        runId: 'run_new_only',
      }).completed
      expect(terminal.status).toBe('completed')
      expect(readLegacyRows()).toEqual(before)
      await composed.close()
    } finally {
      try {
        store.close()
      } catch {
        // 已关闭。
      }
    }
  })
})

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

  it('injects one current-time line in Asia/Shanghai before the base system prompt', async () => {
    const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: '好的。' }], stopReason: 'stop' }])
    const harness = createHarness('natural-current-time-prompt', script, {
      systemPrompt: BASE_SYSTEM_PROMPT,
      now: () => '2026-07-01T01:30:00.000Z',
    })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'w41-natural-fix-3-time',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: '查一下3号泵最近三天的运行历史。',
        runId: 'run_natural_time_prompt',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('completed')
      const system = traceOf(harness.coordinator, 'run_natural_time_prompt').modelRequests[0]?.system ?? ''
      const lines = system.split('\n')
      expect(lines[0]).toBe('当前时间：2026-07-01 09:30:00（Asia/Shanghai, UTC+08:00）')
      expect(system.match(/当前时间：/g)).toHaveLength(1)
      expect(system).toContain('不得沿用其他对象或旧任务')
      expect(system).toContain('只有无法判断工具或动作类型，或目标对象确实无法识别时')
    } finally {
      await harness.coordinator.close()
      harness.raw.close()
    }
  })
})
