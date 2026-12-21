// 由 runtime-cutover.test.ts 按 cutover 场景拆分（Phase 2D：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../../../src/assembly/index.js'
import type { EnvSource } from '../../../src/env/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { RuntimeStoreError } from '../../../src/store/runtime/errors.js'
import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

const ACTOR = 'actor_w5'

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const TEST_MODEL: Model<Api> = {
  id: 'gpt-w5-scripted',
  name: 'W5 Scripted Model',
  api: 'w5-test-api',
  provider: 'w5-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

const IDENTITY = {
  actor: { id: ACTOR, name: 'W5 Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer w5-test-token',
} as const

const T0 = '2026-12-18T00:00:00.000Z'

const READ_TOOL = {
  manifest: {
    name: 'alarm.query',
    version: '1.0.0',
    title: '查询告警',
    description: '查询告警列表。',
    domain: 'alarm',
    kind: 'business.query',
    granularity: 'C2',
    riskLevel: 'R0',
    executionPlane: 'backend',
    reversibility: 'reversible',
    permissions: ['alarm:read'],
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'alarm.query',
    request: { type: 'http', method: 'POST', path: '/api/alert/data/list' },
  } as unknown as Binding,
}

const NAV_TOOL = {
  manifest: {
    name: 'ui.navigate',
    version: '1.0.0',
    title: '跳转页面',
    description: '让界面跳到指定路由。',
    domain: 'nav',
    kind: 'ui.location',
    granularity: 'C1',
    riskLevel: 'R0',
    executionPlane: 'frontend',
    reversibility: 'reversible',
    permissions: ['alarm:read'],
    inputSchema: { type: 'object', properties: { route: { type: 'string' }, query: { type: 'object' } }, required: ['route'] },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'ui.navigate', request: { type: 'http', method: 'GET', path: '/ui/navigate' } } as unknown as Binding,
}

function fakeCapset(includeNavigate = false, extraTools: readonly (typeof READ_TOOL)[] = []): LoadedCapset {
  const registry = new ToolRegistry().register(READ_TOOL)
  if (includeNavigate) registry.register(NAV_TOOL)
  for (const tool of extraTools) registry.register(tool)
  return {
    kind: 'index',
    manifest: { name: 'demo', version: '1.0.0' },
    registry,
    diagnostics: [],
    members: [{ dir: 'alarm', manifest: { name: 'alarm', version: '1.0.0' }, toolCount: 1 }],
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
  BACKEND_BASE_URL: 'http://127.0.0.1:1',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://127.0.0.1:1',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: TEST_MODEL.id,
  LODESTAR_SCOPE_POLICY: 'off',
  IDENTITY_MODE: 'dev',
  ACTOR_ID: ACTOR,
  ACTOR_NAME: 'W5 Actor',
  ACTOR_PERMISSIONS: 'alarm:read,alarm:write',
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

/** W6c：显式会话必须是本人未归档 product 会话；为既有 W5 场景幂等预置。 */
function ensureProductConversation(store: RuntimeStore, conversationId: string): void {
  try {
    store.getConversationDetail(ACTOR, conversationId)
    return
  } catch (error) {
    if (!(error instanceof RuntimeStoreError) || (error.code !== 'not_found' && error.code !== 'not_owned')) throw error
  }
  store.createConversation(ACTOR, { id: conversationId, title: `W5 ${conversationId}`, createdAt: T0 })
}

function assistantMessage(model: Model<Api>, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage {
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

type ChunkedStep =
  | {
      kind: 'message'
      chunks?: readonly string[]
      content: readonly unknown[]
      stopReason?: AssistantMessage['stopReason']
    }
  | { kind: 'error'; chunks?: readonly string[]; errorMessage: string }

/** 流式脚本化模型：按 text_delta 分片推送，用于核对瞬态 delta 与持久 assistant 的对应关系。 */
function chunkedStream(steps: readonly ChunkedStep[]): { streamFn: StreamFn; readonly calls: number } {
  let calls = 0
  const inner: StreamFn = (model) => {
    const step = steps[calls]
    calls += 1
    const stream = createAssistantMessageEventStream()
    if (step === undefined) {
      const message = assistantMessage(model, [], 'error')
      const withError = { ...message, errorMessage: 'script out of steps' }
      stream.push({ type: 'start', partial: withError })
      stream.push({ type: 'error', reason: 'error', error: withError })
      return stream
    }
    stream.push({ type: 'start', partial: assistantMessage(model, [{ type: 'text', text: '' }]) })
    let accumulated = ''
    for (const chunk of step.chunks ?? []) {
      accumulated += chunk
      stream.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: chunk,
        partial: assistantMessage(model, [{ type: 'text', text: accumulated }]),
      })
    }
    if (step.kind === 'error') {
      const withError = {
        ...assistantMessage(model, accumulated.length > 0 ? [{ type: 'text', text: accumulated }] : [], 'error'),
        errorMessage: step.errorMessage,
      }
      stream.push({ type: 'error', reason: 'error', error: withError })
      return stream
    }
    const stopReason = step.stopReason ?? 'stop'
    const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason)
    stream.push({
      type: 'done',
      reason: stopReason === 'length' ? 'length' : stopReason === 'toolUse' ? 'toolUse' : 'stop',
      message,
    })
    return stream
  }
  return {
    streamFn: (model, context, options) => inner(model, context, options),
    get calls() {
      return calls
    },
  }
}

describe('W5 fix-3: per-step assistant identity and per-attempt delta identity', () => {
  it('streams retried attempts on one SSE message id with distinct attempt ids and commits one assistant', async () => {
    const path = tempDbPath('w5fix3-retry-sse')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_fix3_retry')
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let signalFirst: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve
    })
    let calls = 0
    const streamFn: StreamFn = (model) => {
      calls += 1
      const call = calls
      const stream = createAssistantMessageEventStream()
      stream.push({ type: 'start', partial: assistantMessage(model, [{ type: 'text', text: '' }]) })
      if (call === 1) {
        signalFirst?.()
        void firstGate.then(() => {
          const partial = assistantMessage(model, [{ type: 'text', text: 'partial from failed attempt' }])
          stream.push({ type: 'text_delta', contentIndex: 0, delta: 'partial from failed attempt', partial })
          const error = {
            ...assistantMessage(model, [{ type: 'text', text: 'partial from failed attempt' }], 'error'),
            errorMessage: '503 service unavailable',
          }
          stream.push({ type: 'error', reason: 'error', error })
        })
      } else {
        const finalText = 'Recovered after retry.'
        const final = assistantMessage(model, [{ type: 'text', text: finalText }])
        stream.push({ type: 'text_delta', contentIndex: 0, delta: finalText, partial: final })
        stream.push({ type: 'done', reason: 'stop', message: final })
      }
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: {
        streamFn,
        recoveryIntervalMs: 0,
        budgets: { transportRetries: 0, maxModelStepRetries: 1, maxCompressionAttempts: 0 },
      },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    try {
      const base = await composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-fix3-retry' },
        body: JSON.stringify({ input: 'Retry over SSE.', conversationId: 'conv_fix3_retry' }),
      })
      expect(create.status).toBe(202)
      const { runId } = (await create.json()) as { runId: string }
      await firstStarted
      const streamResponse = await fetch(`${base}/runs/${runId}/events`, { headers: { accept: 'text/event-stream' } })
      expect(streamResponse.status).toBe(200)
      await new Promise((resolve) => setTimeout(resolve, 30))
      releaseFirst?.()
      const sse = await streamResponse.text()
      const blocks = sse.split('\n\n').filter((block) => block.trim().length > 0)
      const deltaBlocks = blocks.filter((block) => block.includes('event: message.delta'))
      const durableBlocks = blocks.filter((block) => block.includes('event: run-event'))
      expect(calls).toBe(2)
      expect(deltaBlocks.length).toBeGreaterThan(0)
      const deltaFrames = deltaBlocks.map((block) => {
        const line = block.split('\n').find((item) => item.startsWith('data: '))
        expect(line).toBeDefined()
        return JSON.parse((line as string).slice('data: '.length)) as {
          readonly messageId: string
          readonly text: string
          readonly attemptId?: string
        }
      })
      const messageIds = [...new Set(deltaFrames.map((frame) => frame.messageId))]
      expect(messageIds).toHaveLength(1)
      const messageId = messageIds[0] as string
      const attemptIds = [...new Set(deltaFrames.map((frame) => frame.attemptId))]
      expect(attemptIds).toHaveLength(2)
      for (const attemptId of attemptIds) {
        expect(typeof attemptId).toBe('string')
        expect((attemptId as string).trim().length).toBeGreaterThan(0)
        expect((attemptId as string).length).toBeLessThanOrEqual(128)
      }
      const textByAttempt = new Map<string, string>()
      for (const frame of deltaFrames) {
        expect(typeof frame.attemptId).toBe('string')
        const attemptId = frame.attemptId as string
        textByAttempt.set(attemptId, (textByAttempt.get(attemptId) ?? '') + frame.text)
      }
      const failedAttempt = [...textByAttempt.entries()].find(([, text]) => text.includes('partial from failed'))?.[0]
      const recoveredAttempt = [...textByAttempt.entries()].find(([, text]) => text.includes('Recovered after retry'))?.[0]
      expect(failedAttempt).toBeDefined()
      expect(recoveredAttempt).toBeDefined()
      expect(failedAttempt).not.toBe(recoveredAttempt)
      expect(textByAttempt.get(failedAttempt as string)).toBe('partial from failed attempt')
      expect(textByAttempt.get(recoveredAttempt as string)).toBe('Recovered after retry.')
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      expect(durable.at(-1)?.type).toBe('run.finished')
      expect(durable.at(-1)?.payload).toMatchObject({ status: 'completed', answer: 'Recovered after retry.' })
      expect(durable.some((event) => (event.type as string) === 'message.delta')).toBe(false)
      const completedEvents = durable.filter((event) => event.type === 'message.completed')
      expect(completedEvents).toHaveLength(1)
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_fix3_retry', { afterSeq: 0, limit: 100 }).entries
      const assistants = entries.filter((entry) => entry.kind === 'assistant_message')
      expect(assistants).toHaveLength(1)
      const assistantId = assistants[0]?.id
      expect(assistantId).toBe(messageId)
      expect(completedEvents[0]?.payload).toMatchObject({ entryId: messageId, messageId })
      expect(durableBlocks.some((block) => block.includes('message.completed'))).toBe(true)
    } finally {
      releaseFirst?.()
      await composed.close()
    }
  })

  it('emits no message.completed when a partial-delta attempt ends in a non-retryable run.finished failure', async () => {
    const path = tempDbPath('w5fix3-final-fail-sse')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_fix3_fail')
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let signalFirst: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve
    })
    let calls = 0
    const streamFn: StreamFn = (model) => {
      calls += 1
      const stream = createAssistantMessageEventStream()
      stream.push({ type: 'start', partial: assistantMessage(model, [{ type: 'text', text: '' }]) })
      signalFirst?.()
      void firstGate.then(() => {
        const text = 'partial final failure text'
        stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: assistantMessage(model, [{ type: 'text', text }]) })
        const error = { ...assistantMessage(model, [{ type: 'text', text }], 'error'), errorMessage: '401 unauthorized: invalid api key' }
        stream.push({ type: 'error', reason: 'error', error })
      })
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: {
        streamFn,
        recoveryIntervalMs: 0,
        budgets: { transportRetries: 0, maxModelStepRetries: 1, maxCompressionAttempts: 0 },
      },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    try {
      const base = await composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-fix3-fail' },
        body: JSON.stringify({ input: 'Fail over SSE.', conversationId: 'conv_fix3_fail' }),
      })
      expect(create.status).toBe(202)
      const { runId } = (await create.json()) as { runId: string }
      await firstStarted
      const streamResponse = await fetch(`${base}/runs/${runId}/events`, { headers: { accept: 'text/event-stream' } })
      expect(streamResponse.status).toBe(200)
      await new Promise((resolve) => setTimeout(resolve, 30))
      releaseFirst?.()
      const sse = await streamResponse.text()
      const blocks = sse.split('\n\n').filter((block) => block.trim().length > 0)
      const deltaBlocks = blocks.filter((block) => block.includes('event: message.delta'))
      expect(calls).toBe(1)
      const deltaFrames = deltaBlocks.map((block) => {
        const line = block.split('\n').find((item) => item.startsWith('data: '))
        return JSON.parse((line as string).slice('data: '.length)) as {
          readonly messageId: string
          readonly text: string
          readonly attemptId?: string
        }
      })
      expect(deltaFrames.length).toBeGreaterThan(0)
      expect(new Set(deltaFrames.map((frame) => frame.messageId)).size).toBe(1)
      expect(new Set(deltaFrames.map((frame) => frame.attemptId)).size).toBe(1)
      expect(deltaFrames.every((frame) => typeof frame.attemptId === 'string' && frame.attemptId.length > 0 && frame.attemptId.length <= 128)).toBe(true)
      expect(deltaFrames.map((frame) => frame.text).join('')).toBe('partial final failure text')
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      expect(durable.some((event) => event.type === 'message.completed')).toBe(false)
      expect(durable.some((event) => (event.type as string) === 'message.delta')).toBe(false)
      const finished = durable.at(-1)
      expect(finished?.type).toBe('run.finished')
      expect(finished?.payload).toMatchObject({ status: 'failed', failure: { code: 'UPSTREAM_UNAUTHORIZED', retryable: false } })
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_fix3_fail', { afterSeq: 0, limit: 100 }).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(durable.some((event) => (event.type as string) === 'message.completed')).toBe(false)
    } finally {
      releaseFirst?.()
      await composed.close()
    }
  })
})

describe('W5 fix-1: assistant identity, bounded close, run-level redaction and HTTP client errors', () => {
  it('aligns transient delta message ids with each persisted assistant entry across tool rounds', async () => {
    const path = tempDbPath('w5fix-ids-rounds')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_ids_rounds')
    const transport: Transport = {
      async request() {
        return { status: 200, data: { ok: true, devices: [] } }
      },
    }
    const script = chunkedStream([
      {
        kind: 'message',
        stopReason: 'toolUse',
        chunks: ['正在', '查询。'],
        content: [
          { type: 'text', text: '正在查询。' },
          { type: 'toolCall', id: 'call_align', name: 'alarm.query', arguments: { q: 'align' } },
        ],
      },
      { kind: 'message', chunks: ['查到', '结果。'], content: [{ type: 'text', text: '查到结果。' }] },
    ])
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: { streamFn: script.streamFn, createTransport: () => transport, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const runId = 'run_ids_rounds'
    const frames: Array<{ readonly messageId: string; readonly text: string; readonly attemptId?: string }> = []
    const unsubscribe = composed.deltaBus.subscribe(ACTOR, runId, (frame) => {
      if (frame.type === 'message.delta') frames.push(frame)
    })
    try {
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'w41-cutover-1',
        identity: IDENTITY,
        conversationId: 'conv_ids_rounds',
        text: '请查询两次。',
        runId,
      })
      await submitted.completed
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_ids_rounds', { afterSeq: 0, limit: 100 }).entries
      const assistants = entries.filter((entry) => entry.kind === 'assistant_message')
      expect(assistants).toHaveLength(2)
      const assistantIds = assistants.map((entry) => entry.id)
      expect(new Set(assistantIds).size).toBe(2)
      expect(assistants[0]?.kind === 'assistant_message' && assistants[0].text).toBe('正在查询。')
      expect(assistants[1]?.kind === 'assistant_message' && assistants[1].text).toBe('查到结果。')
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      const messageCompleted = durable
        .filter((event) => event.type === 'message.completed')
        .map((event) => event.payload as { entryId: string; messageId: string })
      expect(messageCompleted).toHaveLength(2)
      for (let index = 0; index < assistants.length; index += 1) {
        expect(messageCompleted[index]).toMatchObject({ entryId: assistantIds[index], messageId: assistantIds[index] })
      }
      const byMessage = new Map<string, string>()
      const attemptByMessage = new Map<string, Set<string>>()
      for (const frame of frames) {
        expect(assistantIds).toContain(frame.messageId)
        byMessage.set(frame.messageId, (byMessage.get(frame.messageId) ?? '') + frame.text)
        const attempts = attemptByMessage.get(frame.messageId) ?? new Set<string>()
        attempts.add(frame.attemptId ?? '')
        attemptByMessage.set(frame.messageId, attempts)
      }
      expect([...byMessage.keys()].sort()).toEqual([...assistantIds].sort())
      expect(byMessage.get(assistantIds[0] as string)).toBe('正在查询。')
      expect(byMessage.get(assistantIds[1] as string)).toBe('查到结果。')
      for (const assistantId of assistantIds) {
        const attempts = [...(attemptByMessage.get(assistantId) ?? new Set<string>())]
        expect(attempts).toHaveLength(1)
        expect(attempts[0]).toBeTruthy()
        expect((attempts[0] as string).length).toBeLessThanOrEqual(128)
      }
      const firstStepAttempt = [...(attemptByMessage.get(assistantIds[0] as string) ?? new Set<string>())][0]
      const secondStepAttempt = [...(attemptByMessage.get(assistantIds[1] as string) ?? new Set<string>())][0]
      expect(firstStepAttempt).not.toBe(secondStepAttempt)
    } finally {
      unsubscribe()
      await composed.close()
    }
  })

  it('keeps one message id across a failed and retried attempt with distinct attempt ids', async () => {
    const path = tempDbPath('w5fix-ids-retry')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_ids_retry')
    const script = chunkedStream([
      { kind: 'error', chunks: ['first attempt partial text long enough'], errorMessage: '503 service unavailable' },
      {
        kind: 'message',
        chunks: ['Recovered ', 'after retry successfully.'],
        content: [{ type: 'text', text: 'Recovered after retry successfully.' }],
      },
    ])
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: {
        streamFn: script.streamFn,
        recoveryIntervalMs: 0,
        budgets: { transportRetries: 0, maxModelStepRetries: 1, maxCompressionAttempts: 0 },
      },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const runId = 'run_ids_retry'
    const frames: Array<{ readonly messageId: string; readonly text: string; readonly attemptId?: string }> = []
    const unsubscribe = composed.deltaBus.subscribe(ACTOR, runId, (frame) => {
      if (frame.type === 'message.delta') frames.push(frame)
    })
    try {
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'w41-cutover-2',
        identity: IDENTITY,
        conversationId: 'conv_ids_retry',
        text: '请重试。',
        runId,
      })
      const terminal = await submitted.completed
      expect(terminal.status, JSON.stringify(terminal.failure)).toBe('completed')
      expect(terminal.answer).toBe('Recovered after retry successfully.')
      expect(script.calls).toBe(2)
      expect(composed.coordinator.getTrace(runId)?.modelStepRetries).toBe(1)
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_ids_retry', { afterSeq: 0, limit: 100 }).entries
      const assistant = entries.find((entry) => entry.kind === 'assistant_message')
      expect(assistant?.kind).toBe('assistant_message')
      const persistedId = assistant?.id
      expect(persistedId).toBeDefined()
      const ids = [...new Set(frames.map((frame) => frame.messageId))]
      expect(ids).toEqual([persistedId])
      const attemptIds = [...new Set(frames.map((frame) => frame.attemptId))]
      expect(attemptIds).toHaveLength(2)
      expect(attemptIds).not.toContain(undefined)
      for (const attemptId of attemptIds) {
        expect(typeof attemptId).toBe('string')
        expect((attemptId as string).trim().length).toBeGreaterThan(0)
        expect((attemptId as string).length).toBeLessThanOrEqual(128)
      }
      const failedAttemptId = frames.find((frame) => frame.text.includes('first attempt'))?.attemptId
      const successfulAttemptId = frames.find((frame) => frame.text.includes('Recovered'))?.attemptId
      expect(failedAttemptId).toBeDefined()
      expect(successfulAttemptId).toBeDefined()
      expect(failedAttemptId).not.toBe(successfulAttemptId)
      const persistedText = frames
        .filter((frame) => frame.attemptId === successfulAttemptId)
        .map((frame) => frame.text)
        .join('')
      expect(persistedText).toBe('Recovered after retry successfully.')
      expect(
        frames
          .filter((frame) => frame.attemptId === failedAttemptId)
          .map((frame) => frame.text)
          .join('')
      ).toContain('first attempt')
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      const completedEvent = durable.find((event) => event.type === 'message.completed')
      expect(completedEvent?.payload).toMatchObject({ entryId: persistedId, messageId: persistedId })
    } finally {
      unsubscribe()
      await composed.close()
    }
  })
})
