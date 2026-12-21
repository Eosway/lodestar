// 由 runtime-coordinator.test.ts 按 coordinator 场景拆分（Phase 2C：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, projectSessionEntries, type RegisteredTool, type ProjectionSnapshot, type SessionEntry, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import type { RequestIdentity } from '../../../src/identity.js'
import { createRunCoordinator, type CoordinatorRunTrace, type RunCoordinator } from '../../../src/run/coordinator/index.js'
import { openRuntimeStore } from '../../../src/store/index.js'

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
