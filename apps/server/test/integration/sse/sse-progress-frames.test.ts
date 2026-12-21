// 由 runtime-progress-server.test.ts 按 SSE 场景拆分（Phase 2H：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, UI_COMMAND_ISSUED_TEXT } from '@eosway/lodestar-runtime'
import type { RunSnapshot } from '@eosway/lodestar-spec'
import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../../../src/assembly/index.js'
import type { EnvSource } from '../../../src/env/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

const ACTOR = 'actor_progress'

const T0 = '2026-12-19T00:00:00.000Z'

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

const IDENTITY = {
  actor: { id: ACTOR, name: 'Progress Actor', permissions: ['alarm:read'], allowR4: false },
  authorization: 'Bearer progress-test-token',
} as const

function uiTool(
  name: string,
  title: string,
  kind: 'ui.location' | 'ui.target' | 'ui.notice',
  inputSchema: Record<string, unknown>
): { manifest: ToolManifest; binding: Binding } {
  return {
    manifest: {
      name,
      version: '1.0.0',
      title,
      description: `${title}。`,
      domain: 'ui',
      kind,
      granularity: 'C1',
      riskLevel: 'R0',
      executionPlane: 'frontend',
      reversibility: 'reversible',
      permissions: ['alarm:read'],
      inputSchema,
      outputSchema: { type: 'object' },
      timeoutMs: 1000,
      retry: { maxAttempts: 0 },
      audit: { logInput: true },
    } as unknown as ToolManifest,
    binding: { tool: name, request: { type: 'http', method: 'GET', path: `/ui/${name}` } } as unknown as Binding,
  }
}

const TOAST_TOOL = uiTool('ui.toast', '提示用户', 'ui.notice', {
  type: 'object',
  properties: { text: { type: 'string', minLength: 1 } },
  required: ['text'],
})

const HIGHLIGHT_BASE = uiTool('ui.highlight', '高亮设备', 'ui.target', {
  type: 'object',
  properties: { target: { type: 'string', enum: ['device-card'] } },
  required: ['target'],
})

const HIGHLIGHT_TOOL = {
  ...HIGHLIGHT_BASE,
  validateInput: (args: Record<string, unknown>) => {
    if (typeof args.target === 'string' && args.target.length > 0) return { ok: true }
    return { ok: false, errors: [], missing: ['target'] }
  },
}

function capsetFor(tools: readonly unknown[]): LoadedCapset {
  const registry = new ToolRegistry()
  for (const tool of tools) registry.register(tool as never)
  return {
    kind: 'index',
    manifest: { name: 'progress-demo', version: '1.0.0' },
    registry,
    diagnostics: [],
    members: [{ dir: 'progress', manifest: { name: 'progress', version: '1.0.0' }, toolCount: tools.length }],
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
  ACTOR_NAME: 'Progress Actor',
  ACTOR_PERMISSIONS: 'alarm:read',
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

interface ScriptStep {
  readonly content: readonly unknown[]
  readonly stopReason?: AssistantMessage['stopReason']
  readonly gate?: Promise<void>
}

function multiToolStream(steps: readonly ScriptStep[]): StreamFn {
  let calls = 0
  return (model) => {
    const step = steps[calls]
    calls += 1
    const stream = createAssistantMessageEventStream()
    if (step === undefined) {
      const message = assistantMessage(model, [], 'error')
      stream.push({ type: 'error', reason: 'error', error: { ...message, errorMessage: 'script out of steps' } })
      return stream
    }
    const stopReason = step.stopReason ?? 'stop'
    const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason)
    stream.push({ type: 'start', partial: message })
    const emit = (): void => {
      for (let index = 0; index < message.content.length; index += 1) {
        const item = message.content[index]
        if (item?.type === 'toolCall') {
          stream.push({ type: 'toolcall_start', contentIndex: index, partial: message })
          stream.push({ type: 'toolcall_end', contentIndex: index, toolCall: item, partial: message })
        }
      }
      stream.push({ type: 'done', reason: stopReason === 'toolUse' ? 'toolUse' : 'stop', message })
    }
    if (step.gate !== undefined) void step.gate.then(emit)
    else emit()
    return stream
  }
}

function toolCallsStep(calls: readonly { id: string; name: string; arguments: Record<string, unknown> }[], gate?: Promise<void>): ScriptStep {
  return {
    content: calls.map((call) => ({ type: 'toolCall', id: call.id, name: call.name, arguments: call.arguments })),
    stopReason: 'toolUse',
    ...(gate === undefined ? {} : { gate }),
  }
}

function textStep(text: string): ScriptStep {
  return { content: [{ type: 'text', text }] }
}

function gate(): { promise: Promise<void>; release: () => void } {
  let release: (() => void) | undefined
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release: () => release?.() }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor<T>(read: () => Promise<T | undefined> | T | undefined, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await delay(10)
  }
}

async function harness(
  streamFn: StreamFn,
  tools: readonly unknown[] = [TOAST_TOOL]
): Promise<{ store: RuntimeStore; composed: Awaited<ReturnType<typeof compose>> }> {
  const path = tempDbPath('v41-progress-server')
  const store = openRuntimeStore(path)
  store.createConversation(ACTOR, { id: 'conv_progress', title: '进度会话', createdAt: T0 })
  const composed = await compose({
    settings: readSettings({ ...baseEnv, LODESTAR_DB_PATH: path }).settings,
    capset: capsetFor(tools),
    store,
    runtime: { streamFn, recoveryIntervalMs: 0 },
    logger: new TestLogger() as unknown as ServerLogger,
  })
  return { store, composed }
}

interface SseCollector {
  readonly text: () => string
  readonly done: Promise<void>
  close: () => void
}

async function openSse(base: string, runId: string): Promise<SseCollector> {
  const controller = new AbortController()
  const response = await fetch(`${base}/runs/${runId}/events`, {
    headers: { accept: 'text/event-stream' },
    signal: controller.signal,
  })
  expect(response.status).toBe(200)
  let text = ''
  const done = (async () => {
    const reader = response.body?.getReader()
    if (reader === undefined) return
    const decoder = new TextDecoder()
    try {
      for (;;) {
        const piece = await reader.read()
        if (piece.done) break
        text += decoder.decode(piece.value, { stream: true })
      }
    } catch {
      // 主动取消读取时结束。
    }
  })()
  return { text: () => text, done, close: () => controller.abort() }
}

function parseFrames(text: string): Array<{ event: string; id?: string; data: Record<string, unknown>; block: string }> {
  return text
    .split('\n\n')
    .filter((block) => block.trim().length > 0)
    .map((block) => {
      const lines = block.split('\n')
      const event = lines.find((line) => line.startsWith('event: '))?.slice('event: '.length) ?? ''
      const id = lines.find((line) => line.startsWith('id: '))?.slice('id: '.length)
      const dataLine = lines.find((line) => line.startsWith('data: '))?.slice('data: '.length) ?? '{}'
      return { event, ...(id === undefined ? {} : { id }), data: JSON.parse(dataLine) as Record<string, unknown>, block }
    })
}

async function httpJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(url, init)
  return { status: response.status, body: (await response.json()) as T }
}

describe('v41-progress-server: real progress frames, host dispatch attempts, wake and backpressure', () => {
  it('streams tool.call.generated frames with canonical toolCallIds consistent across N4, N5 and N9', async () => {
    const firstGate = gate()
    const h = await harness(
      multiToolStream([
        toolCallsStep(
          [
            { id: 'call_shared', name: 'ui.toast', arguments: { text: 'first' } },
            { id: 'call_second', name: 'ui.toast', arguments: { text: 'second' } },
          ],
          firstGate.promise
        ),
        toolCallsStep([{ id: 'call_shared', name: 'ui.toast', arguments: { text: 'third' } }]),
        textStep('全部完成。'),
      ]),
      [TOAST_TOOL]
    )
    const base = await h.composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
    const runId = 'run_prog_multi'
    const submitted = h.composed.coordinator.submit({
      idempotencyKey: 'progress-key-multi',
      identity: IDENTITY,
      conversationId: 'conv_progress',
      text: '连续执行三次提示。',
      runId,
    })
    const sse = await openSse(base, runId)
    try {
      await waitFor(() => (sse.text().includes('event: stream-ready') ? true : undefined), 5000, 'stream ready')
      firstGate.release()
      const run = await submitted.completed
      expect(run.status).toBe('completed')
      await waitFor(() => (sse.text().includes('event: run-event') && sse.text().includes('"status":"completed"') ? true : undefined), 5000, 'terminal event')
      const frames = parseFrames(sse.text())
      const generated = frames.filter((frame) => frame.event === 'tool.call.generated')
      expect(generated).toHaveLength(3)
      for (const frame of generated) {
        expect(frame.id).toBeUndefined()
        expect(frame.block.includes('\nid:')).toBe(false)
        expect(frame.block.includes('retry:')).toBe(false)
        expect(Object.keys(frame.data).sort()).toEqual(['attemptId', 'index', 'messageId', 'runId', 'title', 'toolCallId', 'toolName', 'type', 'v'])
        expect(frame.data.v).toBe(2)
        expect(frame.data.type).toBe('tool.call.generated')
        expect(frame.data.runId).toBe(runId)
        expect(frame.data.toolName).toBe('ui.toast')
        expect(frame.data.title).toBe('提示用户')
        expect(frame.data.attemptId).toMatch(/^attempt_[A-Za-z0-9_-]{1,120}$/)
        expect(frame.data.messageId).toMatch(/^entry_/)
        expect(frame.data.toolCallId).toMatch(/^tc_[A-Za-z0-9_-]{1,128}$/)
        expect(frame.data.toolCallId).not.toBe('call_shared')
        expect(frame.data.toolCallId).not.toBe('call_second')
        expect(Number.isSafeInteger(frame.data.index)).toBe(true)
      }
      expect(generated[0]?.data.attemptId).toBe(generated[1]?.data.attemptId)
      expect(generated[2]?.data.attemptId).not.toBe(generated[0]?.data.attemptId)
      expect(generated[0]?.data.messageId).toBe(generated[1]?.data.messageId)
      expect(generated[2]?.data.messageId).not.toBe(generated[0]?.data.messageId)
      const canonicalIds = generated.map((frame) => frame.data.toolCallId as string)
      expect(new Set(canonicalIds).size).toBe(3)
      expect(new Set(generated.map((frame) => frame.data.attemptId as string)).size).toBe(2)
      for (const frame of frames) {
        if (frame.event === 'run-event') expect(frame.id).toMatch(/^\d+$/)
        if (frame.event === 'tool.call.generated') expect(frame.id).toBeUndefined()
      }
      const n4 = await httpJson<{ status: string }>(`${base}/runs/${runId}`)
      expect(n4.status).toBe(200)
      expect(n4.body.status).toBe('completed')
      const n5 = await httpJson<RunSnapshot>(`${base}/runs/${runId}/snapshot`)
      expect(n5.status).toBe(200)
      const n9 = await httpJson<{ entries: Array<Record<string, unknown>> }>(`${base}/conversations/conv_progress/entries?afterSeq=0&limit=200`)
      expect(n9.status).toBe(200)
      const entries = n9.body.entries
      const assistants = entries.filter((entry) => entry.kind === 'assistant_message')
      expect(assistants).toHaveLength(3)
      const toolResults = entries.filter((entry) => entry.kind === 'tool_result')
      expect(toolResults).toHaveLength(3)
      const assistantCalls = assistants.flatMap((entry) =>
        ((entry.toolCalls as Array<Record<string, unknown>>) ?? []).map((call) => ({ messageId: entry.id as string, call }))
      )
      expect(assistantCalls).toHaveLength(3)
      for (const frame of generated) {
        const match = assistantCalls.find((item) => item.call.toolCallId === frame.data.toolCallId)
        expect(match).toBeDefined()
        expect(match?.messageId).toBe(frame.data.messageId)
        const operation = n5.body.operations.find((op) => op.id === match?.call.operationId)
        expect(operation?.toolCallId).toBe(frame.data.toolCallId)
        const result = toolResults.find((entry) => entry.operationId === operation?.id)
        expect(result?.status).toBe('succeeded')
      }
      const durable = h.store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 })
      expect(durable.lastEventSeq).toBe(durable.events.length)
      expect(durable.events.some((event) => String(event.type) === 'tool.call.generated' || String(event.type) === 'message.delta')).toBe(false)
      const updatedOps = durable.events
        .filter((event) => event.type === 'operation.updated')
        .map((event) => (event.payload as unknown as { operation: Record<string, unknown> }).operation)
      for (const operation of n5.body.operations) {
        expect(operation.toolCallId).toMatch(/^tc_/)
        const updated = updatedOps.find((item) => item.id === operation.id)
        expect(updated?.toolCallId).toBe(operation.toolCallId)
        expect(operation.outcome?.kind).toBe('succeeded')
        expect((operation.outcome as { result?: { summary?: string } } | undefined)?.result?.summary).toBe(UI_COMMAND_ISSUED_TEXT)
      }
      const completedEvents = durable.events.filter((event) => event.type === 'message.completed')
      expect(completedEvents).toHaveLength(3)
      for (const event of completedEvents) {
        const payload = event.payload as { messageId: string; toolCalls?: Array<{ operationId: string; toolCallId?: string }> }
        const entry = assistants.find((item) => item.id === payload.messageId)
        const calls = (entry?.toolCalls as Array<Record<string, unknown>>) ?? []
        expect(payload.toolCalls?.map((call) => call.operationId) ?? []).toEqual(calls.map((call) => call.operationId))
        expect(payload.toolCalls?.map((call) => call.toolCallId) ?? []).toEqual(calls.map((call) => call.toolCallId))
      }
      const streamAttemptIds = new Set(generated.map((frame) => frame.data.attemptId as string))
      const persistedJson = JSON.stringify({ snapshot: n5.body, entries, events: durable.events })
      for (const attemptId of streamAttemptIds) expect(persistedJson.includes(attemptId)).toBe(false)
    } finally {
      firstGate.release()
      sse.close()
      await h.composed.close()
    }
  })

  it('generates a distinct transient dispatch_* attempt for each host dispatch and never persists or accepts it from HTTP', async () => {
    const firstGate = gate()
    const h = await harness(
      multiToolStream([
        toolCallsStep(
          [
            { id: 'provider_p1', name: 'ui.highlight', arguments: {} },
            { id: 'provider_p2', name: 'ui.highlight', arguments: {} },
          ],
          firstGate.promise
        ),
        textStep('补齐后完成。'),
      ]),
      [HIGHLIGHT_TOOL]
    )
    const base = await h.composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
    const runId = 'run_prog_host'
    const submitted = h.composed.coordinator.submit({
      idempotencyKey: 'progress-key-host',
      identity: IDENTITY,
      conversationId: 'conv_progress',
      text: '高亮两处。',
      runId,
    })
    const sse = await openSse(base, runId)
    try {
      await waitFor(() => (sse.text().includes('event: stream-ready') ? true : undefined), 5000, 'stream ready')
      firstGate.release()
      const waitsResponse = await waitFor(
        async () => {
          const page = await httpJson<{ waits: Array<Record<string, unknown>> }>(`${base}/runs/${runId}/waits`)
          return page.status === 200 && page.body.waits.length === 2 ? page.body : undefined
        },
        5000,
        'two input waits'
      )
      const waits = waitsResponse.waits
      for (const wait of waits) {
        expect(wait.kind).toBe('input')
        expect(wait.status).toBe('open')
      }
      const before = await httpJson<RunSnapshot>(`${base}/runs/${runId}/snapshot`)
      expect(before.body.run.status).toBe('waiting')
      expect(before.body.operations).toHaveLength(2)
      for (const operation of before.body.operations) {
        expect(operation.status).toBe('awaiting_input')
        expect(operation.toolCallId).toMatch(/^tc_/)
      }
      const generatedBefore = parseFrames(sse.text()).filter((frame) => frame.event === 'tool.call.generated')
      expect(generatedBefore).toHaveLength(2)
      const firstWait = waits[0] as { id: string; operationId: string; inputVersion: number }
      const injectedResponse = await httpJson<Record<string, unknown>>(`${base}/runs/${runId}/waits/${firstWait.id}/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': firstWait.operationId },
        body: JSON.stringify({ inputVersion: firstWait.inputVersion, values: { target: 'device-card' }, attemptId: 'dispatch_injected' }),
      })
      expect(injectedResponse.status).toBe(400)
      expect(injectedResponse.body).toEqual({ error: 'invalid_wait_input' })
      const afterInjected = await httpJson<RunSnapshot>(`${base}/runs/${runId}/snapshot`)
      expect(afterInjected.body.run.status).toBe('waiting')
      expect(afterInjected.body.operations.map((op) => op.status)).toEqual(['awaiting_input', 'awaiting_input'])
      for (const wait of waits) {
        const current = wait as { id: string; operationId: string; inputVersion: number }
        const submittedInput = await httpJson<Record<string, unknown>>(`${base}/runs/${runId}/waits/${current.id}/input`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': current.operationId },
          body: JSON.stringify({ inputVersion: current.inputVersion, values: { target: 'device-card' } }),
        })
        expect(submittedInput.status).toBe(201)
        expect(submittedInput.body.operationStatus).toBe('ready')
      }
      const run = await submitted.completed
      expect(run.status).toBe('completed')
      await waitFor(() => (sse.text().includes('"status":"completed"') ? true : undefined), 5000, 'terminal event')
      const frames = parseFrames(sse.text())
      const generated = frames.filter((frame) => frame.event === 'tool.call.generated')
      const highlights = frames.filter((frame) => frame.event === 'ui.highlight.issued')
      expect(generated).toHaveLength(2)
      expect(highlights).toHaveLength(2)
      const snapshot = await httpJson<RunSnapshot>(`${base}/runs/${runId}/snapshot`)
      const operationByToolCallId = new Map(snapshot.body.operations.map((op) => [op.toolCallId as string, op]))
      const dispatchAttemptIds: string[] = []
      for (const frame of highlights) {
        expect(frame.id).toBeUndefined()
        expect(frame.block.includes('\nid:')).toBe(false)
        expect(frame.block.includes('retry:')).toBe(false)
        expect(Object.keys(frame.data).sort()).toEqual(['attemptId', 'operationId', 'runId', 'target', 'toolCallId', 'type', 'v'])
        expect(frame.data.type).toBe('ui.highlight.issued')
        expect(frame.data.runId).toBe(runId)
        expect(frame.data.attemptId).toMatch(/^dispatch_[A-Za-z0-9_-]{1,120}$/)
        expect(frame.data.target).toBe('device-card')
        const toolCallId = frame.data.toolCallId as string
        const operation = operationByToolCallId.get(toolCallId)
        expect(operation?.id).toBe(frame.data.operationId)
        expect(operation?.status).toBe('succeeded')
        expect(operation?.outcome?.kind).toBe('succeeded')
        expect((operation?.outcome as { result?: { summary?: string } } | undefined)?.result?.summary).toBe(UI_COMMAND_ISSUED_TEXT)
        const generatedFrame = generated.find((item) => item.data.toolCallId === toolCallId)
        expect(generatedFrame).toBeDefined()
        expect(generatedFrame?.data.attemptId).toMatch(/^attempt_/)
        expect(generatedFrame?.data.attemptId).not.toBe(frame.data.attemptId)
        dispatchAttemptIds.push(frame.data.attemptId as string)
      }
      expect(new Set(dispatchAttemptIds).size).toBe(2)
      const durable = h.store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 })
      expect(durable.events.some((event) => String(event.type) === 'ui.highlight.issued' || String(event.type) === 'ui.toast.issued')).toBe(false)
      const allEntries = (await httpJson<{ entries: Array<Record<string, unknown>> }>(`${base}/conversations/conv_progress/entries?afterSeq=0&limit=200`)).body
        .entries
      const toolResults = allEntries.filter((entry) => entry.kind === 'tool_result')
      expect(toolResults.filter((entry) => entry.status === 'succeeded' && entry.text === UI_COMMAND_ISSUED_TEXT)).toHaveLength(2)
      const persisted = JSON.stringify({ snapshot: snapshot.body, entries: allEntries, events: durable.events })
      for (const attemptId of dispatchAttemptIds) expect(persisted.includes(attemptId)).toBe(false)
      const assistants = allEntries.filter((entry) => entry.kind === 'assistant_message')
      const assistantCalls = assistants.flatMap((entry) => (entry.toolCalls as Array<Record<string, unknown>>) ?? [])
      for (const operation of snapshot.body.operations) {
        const call = assistantCalls.find((item) => item.operationId === operation.id)
        expect(call?.toolCallId).toBe(operation.toolCallId)
        expect(call?.toolCallId).toMatch(/^tc_/)
      }
      const onContextPayload = durable.events
        .filter((event) => event.type === 'operation.updated')
        .map((event) => (event.payload as unknown as { operation: Record<string, unknown> }).operation)
      for (const updated of onContextPayload) expect(updated.attemptId).toBeUndefined()
    } finally {
      firstGate.release()
      sse.close()
      await h.composed.close()
    }
  })
})
