// Real HTTP UI coverage: durable navigation events, transient subscriptions and attempt gating.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { ToolRegistry, type Binding, type ToolManifest } from '@eosway/lodestar-capset'
import { UI_COMMAND_ISSUED_TEXT } from '@eosway/lodestar-runtime'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'
import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../support/integration/legacy-assembly/index.js'
import type { EnvSource } from '../../src/env/index.js'
import { createRuntimeOperationDispatcher, createStepBudget } from '../../src/run/coordinator/index.js'
import { DeltaBus, isValidTransientFrame, serializeTransientEvent } from '../../src/run/delta-bus.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'
import { findSafeLoopbackPort } from '../support/integration/safe-loopback.js'

const ACTOR = 'actor_ui'
const OTHER = 'actor_ui_other'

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
  id: 'gpt-ui-scripted',
  name: 'UI Scripted Model',
  api: 'ui-test-api',
  provider: 'ui-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

const IDENTITY = {
  actor: { id: ACTOR, name: 'UI Actor', permissions: ['alarm:read'], allowR4: false },
  authorization: 'Bearer ui-test-token',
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

const NAV_TOOL = uiTool('ui.navigate', '跳转页面', 'ui.location', {
  type: 'object',
  properties: { route: { type: 'string' }, query: { type: 'object' } },
  required: ['route'],
})

const HIGHLIGHT_TOOL = uiTool('ui.highlight', '高亮设备', 'ui.target', {
  type: 'object',
  properties: { target: { type: 'string', enum: ['device-card'] } },
  required: ['target'],
})

const TOAST_TOOL = uiTool('ui.toast', '提示用户', 'ui.notice', {
  type: 'object',
  properties: { text: { type: 'string', minLength: 1 } },
  required: ['text'],
})

function capsetFor(tools: readonly { manifest: ToolManifest; binding: Binding }[]): LoadedCapset {
  const registry = new ToolRegistry()
  for (const tool of tools) registry.register(tool as never)
  return {
    kind: 'index',
    manifest: { name: 'ui-demo', version: '1.0.0' },
    registry,
    diagnostics: [],
    members: [{ dir: 'ui', manifest: { name: 'ui', version: '1.0.0' }, toolCount: tools.length }],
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
  ACTOR_NAME: 'UI Actor',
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

function uiStream(steps: readonly ScriptStep[]): StreamFn {
  let calls = 0
  const streamFn: StreamFn = (model) => {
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
      const toolIndex = message.content.findIndex((item) => item.type === 'toolCall')
      if (toolIndex >= 0) {
        const toolCall = message.content[toolIndex]
        if (toolCall?.type === 'toolCall') {
          stream.push({ type: 'toolcall_start', contentIndex: toolIndex, partial: message })
          stream.push({ type: 'toolcall_end', contentIndex: toolIndex, toolCall, partial: message })
        }
      }
      stream.push({ type: 'done', reason: stopReason === 'toolUse' ? 'toolUse' : 'stop', message })
    }
    if (step.gate !== undefined) void step.gate.then(emit)
    else emit()
    return stream
  }
  return streamFn
}

function toolStep(name: string, args: Record<string, unknown>, gate?: Promise<void>): ScriptStep {
  return { content: [{ type: 'toolCall', id: `call_${name}`, name, arguments: args }], stopReason: 'toolUse', ...(gate === undefined ? {} : { gate }) }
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

async function until<T>(read: () => T | undefined, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function harness(
  streamFn: StreamFn,
  tools: readonly { manifest: ToolManifest; binding: Binding }[] = [NAV_TOOL, HIGHLIGHT_TOOL, TOAST_TOOL]
): Promise<{ store: RuntimeStore; composed: Awaited<ReturnType<typeof compose>> }> {
  const path = tempDbPath('ui-server')
  const store = openRuntimeStore(path)
  store.createConversation(ACTOR, { id: 'conv_ui', title: 'UI 会话', createdAt: T0 })
  const composed = await compose({
    settings: readSettings({ ...baseEnv, LODESTAR_DB_PATH: path }).settings,
    capset: capsetFor(tools),
    store,
    runtime: { streamFn, recoveryIntervalMs: 0 },
    logger: new TestLogger() as unknown as ServerLogger,
  })
  return { store, composed }
}

function submit(
  composed: Awaited<ReturnType<typeof compose>>,
  runId: string,
  routes?: readonly { path: string; title?: string }[]
): ReturnType<typeof composed.coordinator.submit> {
  return composed.coordinator.submit({
    idempotencyKey: `ui-key-${runId}`,
    identity: IDENTITY,
    conversationId: 'conv_ui',
    text: '执行界面操作。',
    runId,
    ...(routes === undefined ? {} : { routes }),
  })
}

interface SseCollector {
  readonly text: () => string
  readonly done: Promise<void>
  close: () => void
}

async function openSse(base: string, runId: string): Promise<SseCollector> {
  const controller = new AbortController()
  const response = await fetch(`${base}/runs/${runId}/events`, { headers: { accept: 'text/event-stream' }, signal: controller.signal })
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

async function withServer<T>(h: { composed: Awaited<ReturnType<typeof compose>> }, work: (base: string) => Promise<T>): Promise<T> {
  const base = await h.composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
  try {
    return await work(base)
  } finally {
    await h.composed.close()
  }
}

describe('UI durable navigate and transient subscriptions', () => {
  it('persists a navigate issued event in the Operation transaction even with no subscriber', async () => {
    const h = await harness(uiStream([toolStep('ui.navigate', { route: '/alarm', query: { page: 2 } }), textStep('已发出导航。')]))
    try {
      const submitted = submit(h.composed, 'run_nav_off', [{ path: '/alarm', title: '告警' }])
      const run = await submitted.completed
      expect(run.status).toBe('completed')
      const operations = h.store.listOperations(ACTOR, 'run_nav_off')
      expect(operations).toHaveLength(1)
      expect(operations[0]?.status).toBe('succeeded')
      expect(operations[0]?.outcome).toMatchObject({ kind: 'succeeded', outbound: true, result: { summary: UI_COMMAND_ISSUED_TEXT } })
      const events = h.store.readRunEvents(ACTOR, 'run_nav_off', { afterSeq: 0, limit: 200 }).events
      const issued = events.filter((event) => event.type === 'ui.navigate.issued')
      expect(issued).toHaveLength(1)
      expect(issued[0]?.payload).toMatchObject({ operationId: operations[0]?.id, toolCallId: operations[0]?.toolCallId, route: '/alarm', query: { page: 2 } })
      expect((events.map((event) => event.type) as string[]).includes('ui.navigate')).toBe(false)
      expect(events.map((event) => event.seq)).toEqual(events.map((_event, index) => index + 1))
      const entries = h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_ui', { afterSeq: 0, limit: 100 }).entries
      const result = entries.find((entry) => entry.kind === 'tool_result')
      expect(result).toMatchObject({ status: 'succeeded', isError: false, text: UI_COMMAND_ISSUED_TEXT })
    } finally {
      await h.composed.close()
      h.store.close()
    }
  })

  it('sends stream-ready once and replays navigate issued only as a durable run event', async () => {
    const blocked = gate()
    const h = await harness(uiStream([toolStep('ui.navigate', { route: '/alarm', query: { page: 2 } }, blocked.promise), textStep('已发出导航。')]))
    try {
      await withServer(h, async (base) => {
        const submitted = submit(h.composed, 'run_nav_on', [{ path: '/alarm', title: '告警' }])
        await submitted.created
        const sse = await openSse(base, 'run_nav_on')
        await until(() => (sse.text().includes('event: stream-ready') ? true : undefined), 3000, 'stream-ready')
        blocked.release()
        const run = await submitted.completed
        expect(run.status).toBe('completed')
        await sse.done
        const text = sse.text()
        const frames = parseFrames(text)
        expect(frames.filter((frame) => frame.event === 'stream-ready')).toHaveLength(1)
        expect(frames.some((frame) => frame.event === 'ui.navigate.issued')).toBe(false)
        const navigateEvent = frames.find((frame) => frame.event === 'run-event' && frame.data.type === 'ui.navigate.issued')
        expect(navigateEvent).toBeDefined()
        expect(navigateEvent?.id).toBeDefined()
        expect(navigateEvent?.data.payload).toMatchObject({ route: '/alarm', query: { page: 2 } })
        const readyIndex = text.indexOf('event: stream-ready')
        const navigateIndex = text.indexOf('"type":"ui.navigate.issued"')
        expect(readyIndex).toBeGreaterThanOrEqual(0)
        expect(navigateIndex).toBeGreaterThan(readyIndex)
      })
    } finally {
      blocked.release()
      h.store.close()
    }
  })

  it('streams a real driver tool call and a governed highlight frame without advancing the durable cursor', async () => {
    const blocked = gate()
    const h = await harness(uiStream([toolStep('ui.highlight', { target: 'device-card' }, blocked.promise), textStep('已发出高亮命令。')]))
    try {
      await withServer(h, async (base) => {
        const submitted = submit(h.composed, 'run_highlight')
        await submitted.created
        const sse = await openSse(base, 'run_highlight')
        await until(() => (sse.text().includes('event: stream-ready') ? true : undefined), 3000, 'stream-ready')
        blocked.release()
        const run = await submitted.completed
        expect(run.status).toBe('completed')
        await sse.done
        const frames = parseFrames(sse.text())
        const generated = frames.find((frame) => frame.event === 'tool.call.generated')
        const highlight = frames.find((frame) => frame.event === 'ui.highlight.issued')
        expect(generated).toBeDefined()
        expect(highlight).toBeDefined()
        expect(generated?.id).toBeUndefined()
        expect(highlight?.id).toBeUndefined()
        expect(highlight?.block).not.toContain('\nid:')
        expect(highlight?.data).toMatchObject({ v: 2, type: 'ui.highlight.issued', runId: 'run_highlight', target: 'device-card' })
        expect(highlight?.data.attemptId).toBe(generated?.data.attemptId)
        expect(String(highlight?.data.attemptId)).toMatch(/^attempt_/)
        expect(highlight?.data).not.toHaveProperty('seq')
        expect(highlight?.data).not.toHaveProperty('at')
        expect(generated?.data.toolName).toBe('ui.highlight')
        expect(generated?.data.title).toBe('高亮设备')
        const operations = h.store.listOperations(ACTOR, 'run_highlight')
        expect(operations[0]?.status).toBe('succeeded')
        expect(operations[0]?.outcome).toMatchObject({ kind: 'succeeded', result: { summary: UI_COMMAND_ISSUED_TEXT } })
        const entries = h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_ui', { afterSeq: 0, limit: 100 }).entries
        expect(entries.find((entry) => entry.kind === 'tool_result')).toMatchObject({ status: 'succeeded', text: UI_COMMAND_ISSUED_TEXT })
        const durable = h.store.readRunEvents(ACTOR, 'run_highlight', { afterSeq: 0, limit: 200 })
        const durableTypes = durable.events.map((event) => event.type) as string[]
        expect(durableTypes.some((type) => type === 'ui.highlight.issued' || type === 'message.delta' || type === 'tool.call.generated')).toBe(false)
        expect(run.lastEventSeq).toBe(durable.events.length)
      })
    } finally {
      blocked.release()
      h.store.close()
    }
  })

  it('publishes a toast frame only to a live subscriber, keeps it transient and does not persist it as a run event', async () => {
    const blocked = gate()
    const h = await harness(uiStream([toolStep('ui.toast', { text: '设备已保存' }, blocked.promise), textStep('已发出提示命令。')]))
    try {
      await withServer(h, async (base) => {
        const submitted = submit(h.composed, 'run_toast')
        await submitted.created
        const sse = await openSse(base, 'run_toast')
        await until(() => (sse.text().includes('event: stream-ready') ? true : undefined), 3000, 'stream-ready')
        blocked.release()
        const run = await submitted.completed
        expect(run.status).toBe('completed')
        await sse.done
        const frames = parseFrames(sse.text())
        const toast = frames.find((frame) => frame.event === 'ui.toast.issued')
        expect(toast).toBeDefined()
        expect(toast?.id).toBeUndefined()
        expect(toast?.data).toMatchObject({ v: 2, type: 'ui.toast.issued', runId: 'run_toast', text: '设备已保存' })
        expect(toast?.data.attemptId).toMatch(/^attempt_/)
        const durableTypes = h.store.readRunEvents(ACTOR, 'run_toast', { afterSeq: 0, limit: 200 }).events.map((event) => event.type) as string[]
        expect(durableTypes.includes('ui.toast.issued')).toBe(false)
        expect(h.store.listOperations(ACTOR, 'run_toast')[0]?.outcome).toMatchObject({ kind: 'succeeded', result: { summary: UI_COMMAND_ISSUED_TEXT } })
      })
    } finally {
      blocked.release()
      h.store.close()
    }
  })

  it('fails a highlight without an online subscriber as not dispatched and keeps the run usable', async () => {
    const h = await harness(uiStream([toolStep('ui.highlight', { target: 'device-card' }), textStep('没有在线客户，未执行高亮。')]))
    try {
      const run = await submit(h.composed, 'run_highlight_off').completed
      expect(run.status).toBe('completed')
      const operation = h.store.listOperations(ACTOR, 'run_highlight_off')[0]
      expect(operation).toMatchObject({
        status: 'failed',
        outcome: { kind: 'failed', outbound: false, code: 'PRECONDITION_FAILED', reason: 'ui_consumer_unavailable' },
      })
      const entry = h.store
        .listConversationEntriesInternalForActor(ACTOR, 'conv_ui', { afterSeq: 0, limit: 100 })
        .entries.find((item) => item.kind === 'tool_result')
      expect(entry).toMatchObject({ status: 'failed', isError: true, code: 'PRECONDITION_FAILED' })
    } finally {
      await h.composed.close()
      h.store.close()
    }
  })

  it('isolates transient subscriptions by actor/run, gates them by active attempt and bounds closed waits', async () => {
    const bus = new DeltaBus()
    const seenA: TransientDeltaFrame[] = []
    const seenB: TransientDeltaFrame[] = []
    const unsubscribeA = bus.subscribe(ACTOR, 'run_bus', (frame) => seenA.push(frame))
    const unsubscribeB = bus.subscribe(OTHER, 'run_bus', (frame) => seenB.push(frame))
    expect(bus.beginAttempt(ACTOR, 'run_bus', 'attempt_bus_1')).toBe(true)
    const toast: TransientDeltaFrame = {
      v: 2,
      type: 'ui.toast.issued',
      runId: 'run_bus',
      attemptId: 'attempt_bus_1',
      operationId: 'op_bus',
      toolCallId: 'tc_bus',
      text: 'hello',
    }
    expect(isValidTransientFrame(toast)).toBe(true)
    expect(serializeTransientEvent(toast)).toBe(`event: ui.toast.issued\ndata: ${JSON.stringify(toast)}\n\n`)
    expect(isValidTransientFrame({ ...toast, id: 1 })).toBe(false)
    expect(isValidTransientFrame({ ...toast, seq: 1 })).toBe(false)
    bus.publish(ACTOR, 'run_bus', toast)
    expect(seenA).toHaveLength(1)
    expect(seenB).toHaveLength(0)
    bus.publish(ACTOR, 'run_bus', { ...toast, attemptId: 'attempt_unknown' })
    expect(seenA).toHaveLength(1)
    bus.clearAttempt(ACTOR, 'run_bus', 'attempt_bus_1')
    bus.publish(ACTOR, 'run_bus', toast)
    expect(seenA).toHaveLength(1)
    unsubscribeA()
    unsubscribeB()
    let overflow = 0
    const removeChannel = bus.subscribeChannel(ACTOR, 'run_overflow', { deliver: () => false, overflow: () => (overflow += 1) })
    const messageFrame: TransientDeltaFrame = { v: 2, type: 'message.delta', runId: 'run_overflow', messageId: 'entry_1', text: 'x' }
    bus.publish(ACTOR, 'run_overflow', messageFrame)
    expect(overflow).toBe(1)
    bus.publish(ACTOR, 'run_overflow', messageFrame)
    expect(overflow).toBe(1)
    removeChannel()
    bus.closeRun(ACTOR, 'run_bus')
    const startedAt = Date.now()
    await bus.waitForEvents(ACTOR, 'run_bus', bus.eventVersion(ACTOR, 'run_bus'), 40)
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(25)
  })

  it('rolls back the navigate issued event when its settlement payload is invalid', () => {
    const path = tempDbPath('ui-rollback')
    const store = openRuntimeStore(path)
    try {
      store.createConversation(ACTOR, { id: 'conv_ui', title: 'UI 会话', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_rollback', conversationId: 'conv_ui', createdAt: T0 })
      store.updateRunStatus(ACTOR, 'run_rollback', { status: 'running', at: T0 })
      store.createOperation(ACTOR, {
        id: 'op_nav_rollback',
        runId: 'run_rollback',
        toolName: 'ui.navigate',
        toolKind: 'ui.location',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { route: '/alarm' },
        toolCallId: 'tc_rollback_1',
        createdAt: T0,
      })
      store.claimOperation(ACTOR, 'run_rollback', 'op_nav_rollback', T0)
      const before = store.readRunEvents(ACTOR, 'run_rollback', { afterSeq: 0, limit: 100 })
      expect(() =>
        store.settleOperation(ACTOR, 'run_rollback', 'op_nav_rollback', {
          at: T0,
          outcome: { kind: 'succeeded', outbound: true },
          followUpEvent: { type: 'ui.navigate.issued', payload: { operationId: 'op_nav_rollback', toolCallId: 'tc_wrong', route: '/alarm' } },
        })
      ).toThrow()
      const operation = store.getOperation(ACTOR, 'run_rollback', 'op_nav_rollback')
      expect(operation).toMatchObject({ status: 'dispatching' })
      expect(operation.outcome).toBeUndefined()
      const after = store.readRunEvents(ACTOR, 'run_rollback', { afterSeq: 0, limit: 100 })
      expect(after.events).toEqual(before.events)
      expect(after.lastEventSeq).toBe(before.lastEventSeq)
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_ui', { afterSeq: 0, limit: 100 }).entries
      expect(entries.some((entry) => entry.kind === 'tool_result')).toBe(false)
    } finally {
      store.close()
    }
  })

  it('rejects a transient UI command without a real active attempt', async () => {
    const path = tempDbPath('ui-attempt')
    const store = openRuntimeStore(path)
    try {
      store.createConversation(ACTOR, { id: 'conv_ui', title: 'UI 会话', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_attempt', conversationId: 'conv_ui', createdAt: T0 })
      store.updateRunStatus(ACTOR, 'run_attempt', { status: 'running', at: T0 })
      store.createOperation(ACTOR, {
        id: 'op_attempt',
        runId: 'run_attempt',
        toolName: 'ui.highlight',
        toolKind: 'ui.target',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { target: 'device-card' },
        toolCallId: 'tc_attempt_1',
        createdAt: T0,
      })
      const dispatcher = createRuntimeOperationDispatcher({
        store,
        actorId: ACTOR,
        identity: IDENTITY,
        runId: 'run_attempt',
        registry: capsetFor([HIGHLIGHT_TOOL]).registry,
        transport: { request: async () => ({ status: 500, headers: {}, body: '' }) } as never,
        steps: createStepBudget(),
        newId: () => 'id_ui',
        clock: () => T0,
      })
      const result = await dispatcher.dispatch({ operationId: 'op_attempt', inputVersion: 1, caller: 'agent_slice', toolCallId: 'tc_attempt_1' })
      expect(result.outcome).toBe('not_dispatched')
      expect(store.getOperation(ACTOR, 'run_attempt', 'op_attempt')).toMatchObject({
        status: 'failed',
        outcome: { kind: 'failed', outbound: false, code: 'PRECONDITION_FAILED', reason: 'ui_attempt_unavailable' },
      })
    } finally {
      store.close()
    }
  })
})
