// Real HTTP SSE streaming coverage: catch-up, transient frames, backpressure and subscriber limits.
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { get as httpGet, ServerResponse, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { ToolRegistry, type Binding, type ToolManifest } from '@eosway/lodestar-capset'
import type { Transport } from '@eosway/lodestar-runtime'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'
import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../support/integration/legacy-assembly/index.js'
import type { EnvSource } from '../../src/env/index.js'
import { measureTransientEventBytes } from '../../src/run/delta-bus.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'
import { findSafeLoopbackPort } from '../support/integration/safe-loopback.js'

const ACTOR = 'actor_progress'

const T0 = '2026-12-19T00:00:00.000Z'

const T1 = '2026-12-19T00:00:01.000Z'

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

const SECRET_TOOL = {
  manifest: {
    name: 'device.enroll',
    version: '1.0.0',
    title: '登记凭证',
    description: '登记带敏感凭据的设备。',
    domain: 'device',
    kind: 'device.command',
    granularity: 'C2',
    riskLevel: 'R2',
    executionPlane: 'backend',
    reversibility: 'irreversible',
    permissions: ['alarm:write'],
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string' },
        pinCode: { type: 'string', secret: true },
        deviceCode: { type: 'string', writeOnly: true },
        profile: { type: 'object', properties: { pin: { type: 'string', secret: true }, alias: { type: 'string' } } },
      },
      required: ['deviceId', 'pinCode', 'deviceCode', 'profile'],
    },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
    idempotency: { required: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.enroll', request: { type: 'http', method: 'POST', path: '/api/device/enroll' } } as unknown as Binding,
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

interface ChunkedEchoStep {
  readonly chunks?: readonly string[]
  readonly content: readonly unknown[]
  readonly stopReason?: AssistantMessage['stopReason']
  readonly gate?: Promise<void>
}

function chunkedEchoStream(steps: readonly ChunkedEchoStep[]): { readonly streamFn: StreamFn } {
  let calls = 0
  const streamFn: StreamFn = (model) => {
    const step = steps[calls]
    calls += 1
    const stream = createAssistantMessageEventStream()
    const stopReason = step?.stopReason ?? 'stop'
    stream.push({ type: 'start', partial: assistantMessage(model, [{ type: 'text', text: '' }]) })
    const emit = (): void => {
      if (step === undefined) {
        const message = assistantMessage(model, [], 'error')
        stream.push({ type: 'error', reason: 'error', error: { ...message, errorMessage: 'script out of steps' } })
        return
      }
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
      const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason)
      for (let index = 0; index < message.content.length; index += 1) {
        const item = message.content[index]
        if (item?.type === 'toolCall') {
          stream.push({ type: 'toolcall_start', contentIndex: index, partial: message })
          stream.push({ type: 'toolcall_end', contentIndex: index, toolCall: item, partial: message })
        }
      }
      stream.push({ type: 'done', reason: stopReason === 'toolUse' ? 'toolUse' : 'stop', message })
    }
    if (step?.gate !== undefined) void step.gate.then(emit)
    else emit()
    return stream
  }
  return { streamFn }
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
): Promise<{ store: RuntimeStore; composed: Awaited<ReturnType<typeof compose>>; path: string }> {
  const path = tempDbPath('progress-server')
  const store = openRuntimeStore(path)
  store.createConversation(ACTOR, { id: 'conv_progress', title: '进度会话', createdAt: T0 })
  const composed = await compose({
    settings: readSettings({ ...baseEnv, LODESTAR_DB_PATH: path }).settings,
    capset: capsetFor(tools),
    store,
    runtime: { streamFn, recoveryIntervalMs: 0 },
    logger: new TestLogger() as unknown as ServerLogger,
  })
  return { store, composed, path }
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

interface SlowSse {
  readonly text: () => string
  readonly ended: Promise<void>
  readonly isClosed: () => boolean
  readonly localPort: () => number | undefined
  pause: () => void
  resume: () => void
  abort: () => void
}

function openSlowSse(base: string, runId: string): SlowSse {
  const url = new URL(base)
  let text = ''
  let closed = false
  let pausedAfterReady = false
  let response: IncomingMessage | undefined
  let localPort: number | undefined
  let resolveEnded: () => void = () => undefined
  const ended = new Promise<void>((resolve) => {
    resolveEnded = resolve
  })
  const finish = (): void => {
    if (closed) return
    closed = true
    resolveEnded()
  }
  const request = httpGet(
    {
      host: url.hostname,
      port: Number(url.port),
      path: `/runs/${encodeURIComponent(runId)}/events`,
      headers: { accept: 'text/event-stream' },
    },
    (incoming) => {
      response = incoming
      incoming.setEncoding('utf8')
      incoming.on('data', (chunk: string) => {
        text += chunk
        if (!pausedAfterReady && text.includes('event: stream-ready')) {
          pausedAfterReady = true
          incoming.pause()
        }
      })
      incoming.on('end', finish)
      incoming.on('close', finish)
      incoming.on('error', finish)
    }
  )
  request.on('socket', (socket) => {
    localPort = socket.localPort
  })
  request.on('error', finish)
  return {
    text: () => text,
    ended,
    isClosed: () => closed,
    localPort: () => localPort,
    pause: () => response?.pause(),
    resume: () => response?.resume(),
    abort: () => {
      request.destroy()
      response?.destroy()
    },
  }
}

function messageFrame(runId: string, messageId: string, text: string, attemptId?: string): TransientDeltaFrame {
  return {
    v: 2,
    type: 'message.delta',
    runId,
    messageId,
    text,
    ...(attemptId === undefined ? {} : { attemptId }),
  }
}

function sizedFrame(runId: string, messageId: string, attemptId: string, targetBytes: number): TransientDeltaFrame {
  const empty = messageFrame(runId, messageId, '', attemptId)
  const overhead = measureTransientEventBytes(empty)
  const frame = messageFrame(runId, messageId, 'x'.repeat(Math.max(1, targetBytes - overhead)), attemptId)
  if (measureTransientEventBytes(frame) > targetBytes) throw new Error('sized frame exceeded its target')
  return frame
}

interface SlowSseWriteProbe {
  readonly state: { last?: { raw: ServerResponse; returned: boolean } }
  setSlowPort: (port: number | undefined) => void
  restore: () => void
}

/** 观测慢连接上的 SSE 写入：只有 write 返回 false 且可写缓冲仍有残留，才视为进入真实背压。 */
function createSlowSseWriteProbe(): SlowSseWriteProbe {
  const originalWrite = ServerResponse.prototype.write
  let slowPort: number | undefined
  const state: { last?: { raw: ServerResponse; returned: boolean } } = {}
  const writeSpy = vi.spyOn(ServerResponse.prototype, 'write').mockImplementation(function (this: ServerResponse, chunk: unknown, ...args: unknown[]): boolean {
    const returned = Reflect.apply(originalWrite, this, [chunk, ...args]) as boolean
    if (typeof chunk === 'string' && chunk.startsWith('event: message.delta') && slowPort !== undefined && this.socket?.remotePort === slowPort) {
      state.last = { raw: this, returned }
    }
    return returned
  })
  return {
    state,
    setSlowPort: (port) => {
      slowPort = port
    },
    restore: () => {
      writeSpy.mockRestore()
    },
  }
}

/**
 * 保留有间隔的真实背压预热：40KB 预热帧也会广播给健康连接，帧间等待让健康连接持续排空；
 * 确认慢连接 write 返回 false 且 raw.writableLength > 0 后返回，调用方随即在同一微任务串内同步突发，
 * 中间不会插入 drain 事件，帧队列（或字节计数）才会按同一 JS turn 的发布次数稳定累积。
 */
async function fillSlowSocketBackpressure(probe: SlowSseWriteProbe, publish: (index: number) => void, label: string): Promise<void> {
  probe.state.last = undefined
  for (let index = 0; index < 200; index += 1) {
    publish(index)
    await delay(15)
    const last = probe.state.last as { raw: ServerResponse; returned: boolean } | undefined
    if (last !== undefined && last.returned === false && last.raw.writableLength > 0) {
      await delay(30)
      if (last.raw.writableLength > 0) return
    }
  }
  throw new Error(`could not fill the slow socket send buffer (${label})`)
}

describe('streaming backpressure and transient SSE frames', () => {
  it('emits stream-ready once after historical catch-up and forwards live transient frames as they are published', async () => {
    const h = await harness(multiToolStream([]), [TOAST_TOOL])
    const base = await h.composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
    const runId = 'run_prog_hist'
    try {
      h.store.createConversation(ACTOR, { id: 'conv_hist', title: '历史', createdAt: T0 })
      h.store.createRun(ACTOR, { id: runId, conversationId: 'conv_hist', createdAt: T0 })
      h.store.updateRunStatus(ACTOR, runId, { status: 'running', at: T1 })
      const historical = h.store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 100 })
      expect(historical.events.length).toBe(2)
      const sse = await openSse(base, runId)
      try {
        await waitFor(() => (sse.text().includes('event: stream-ready') ? true : undefined), 3000, 'stream ready')
        const beforeReady = sse.text().split('event: stream-ready')[0] ?? ''
        expect((beforeReady.match(/event: run-event/g) ?? []).length).toBe(historical.events.length)
        expect((sse.text().match(/event: stream-ready/g) ?? []).length).toBe(1)
        expect(h.composed.deltaBus.beginAttempt(ACTOR, runId, 'attempt_live_1')).toBe(true)
        h.composed.deltaBus.publish(ACTOR, runId, messageFrame(runId, 'entry_live', '实时帧', 'attempt_live_1'))
        await waitFor(() => (sse.text().includes('"text":"实时帧"') ? true : undefined), 3000, 'live delta')
        expect((sse.text().match(/event: stream-ready/g) ?? []).length).toBe(1)
      } finally {
        sse.close()
      }
    } finally {
      await h.composed.close()
    }
  })

  it('holds ordinary-route transient frames until the five-key ready under real TCP backpressure', async () => {
    const h = await harness(multiToolStream([]), [TOAST_TOOL])
    const base = await h.composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
    const runId = 'run_prog_pre_ready'
    try {
      h.store.createConversation(ACTOR, { id: 'conv_pre_ready', title: '预就绪', createdAt: T0 })
      h.store.createRun(ACTOR, { id: runId, conversationId: 'conv_pre_ready', createdAt: T0 })
      h.store.updateRunStatus(ACTOR, runId, { status: 'running', at: T1 })
      const db = new DatabaseSync(h.path)
      try {
        const insert = db.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)')
        const payload = JSON.stringify({ status: 'running', waitingCount: 0, pad: 'h'.repeat(32_000) })
        for (let seq = 3; seq <= 32; seq += 1) insert.run(runId, seq, 'run.status', T1, payload)
        db.prepare('UPDATE runtime_runs SET last_event_seq = 32 WHERE id = ?').run(runId)
      } finally {
        db.close()
      }
      const url = new URL(base)
      let response: IncomingMessage | undefined
      let text = ''
      let localPort: number | undefined
      let headersSeen!: () => void
      const headersPromise = new Promise<void>((resolve) => {
        headersSeen = resolve
      })
      const request = httpGet(
        {
          host: url.hostname,
          port: Number(url.port),
          path: `/runs/${encodeURIComponent(runId)}/events`,
          headers: { accept: 'text/event-stream' },
        },
        (incoming) => {
          response = incoming
          incoming.setEncoding('utf8')
          incoming.pause()
          incoming.on('data', (chunk: string) => {
            text += chunk
          })
          headersSeen()
        }
      )
      request.on('socket', (socket) => {
        localPort = socket.localPort
      })
      const originalWrite = ServerResponse.prototype.write
      let backpressured = false
      const writeSpy = vi.spyOn(ServerResponse.prototype, 'write').mockImplementation(function (
        this: ServerResponse,
        chunk: unknown,
        ...args: unknown[]
      ): boolean {
        const returned = Reflect.apply(originalWrite, this, [chunk, ...args]) as boolean
        if (
          typeof chunk === 'string' &&
          chunk.startsWith('id: ') &&
          localPort !== undefined &&
          this.socket?.remotePort === localPort &&
          returned === false &&
          this.writableLength > 0
        ) {
          backpressured = true
        }
        return returned
      })
      try {
        await headersPromise
        await waitFor(() => (backpressured ? true : undefined), 4000, 'ordinary backpressure before ready')
        expect(text).toBe('')
        expect(h.composed.deltaBus.beginAttempt(ACTOR, runId, 'attempt_pre_ready')).toBe(true)
        h.composed.deltaBus.publish(ACTOR, runId, messageFrame(runId, 'entry_pre_ready', 'pre-ready-transient', 'attempt_pre_ready'))
        await delay(50)
        response?.resume()
        await waitFor(
          () => (text.includes('event: stream-ready') && text.includes('pre-ready-transient') ? true : undefined),
          4000,
          'ordinary ready and queued transient'
        )
        const beforeReady = text.split('event: stream-ready')[0] ?? ''
        expect(text.match(/event: stream-ready/g) ?? []).toHaveLength(1)
        expect(text.indexOf('event: stream-ready')).toBeLessThan(text.indexOf('pre-ready-transient'))
        expect(text.match(/pre-ready-transient/g) ?? []).toHaveLength(1)
        expect(beforeReady).not.toContain('pre-ready-transient')
        expect(beforeReady).not.toContain('event: message.delta')
      } finally {
        writeSpy.mockRestore()
        request.destroy()
        response?.destroy()
      }
    } finally {
      await h.composed.close()
    }
  }, 15_000)

  it('closes only a slow SSE subscriber when pending bytes exceed the limit while a healthy subscriber keeps receiving', async () => {
    const h = await harness(multiToolStream([]), [TOAST_TOOL])
    const base = await h.composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
    const runId = 'run_prog_bp'
    const slowWrites = createSlowSseWriteProbe()
    try {
      h.store.createConversation(ACTOR, { id: 'conv_bp', title: '背压', createdAt: T0 })
      h.store.createRun(ACTOR, { id: runId, conversationId: 'conv_bp', createdAt: T0 })
      h.store.updateRunStatus(ACTOR, runId, { status: 'running', at: T1 })
      const healthy = await openSse(base, runId)
      const slow = openSlowSse(base, runId)
      try {
        slowWrites.setSlowPort(await waitFor(() => slow.localPort() ?? undefined, 2000, 'slow local port'))
        await waitFor(() => (slow.text().includes('event: stream-ready') ? true : undefined), 3000, 'slow stream ready')
        await waitFor(() => (healthy.text().includes('event: stream-ready') ? true : undefined), 3000, 'healthy stream ready')
        expect(h.composed.deltaBus.beginAttempt(ACTOR, runId, 'attempt_bp_1')).toBe(true)
        for (let i = 0; i < 4; i += 1) {
          h.composed.deltaBus.publish(ACTOR, runId, sizedFrame(runId, `bp_within_${i}`, 'attempt_bp_1', 58_000))
        }
        await delay(100)
        expect(slow.isClosed()).toBe(false)
        slow.resume()
        await waitFor(() => (slow.text().includes('bp_within_3') ? true : undefined), 4000, 'slow within frames')
        expect((slow.text().match(/event: message\.delta/g) ?? []).length).toBeGreaterThanOrEqual(4)
        await waitFor(() => (healthy.text().includes('bp_within_3') ? true : undefined), 4000, 'healthy within frames')
        expect(slow.isClosed()).toBe(false)
        await delay(100)
        slow.pause()
        await fillSlowSocketBackpressure(
          slowWrites,
          (index) => {
            h.composed.deltaBus.publish(ACTOR, runId, sizedFrame(runId, `bp_prefill_over_${index}`, 'attempt_bp_1', 40_000))
          },
          'over'
        )
        for (let i = 0; i < 20; i += 1) {
          h.composed.deltaBus.publish(ACTOR, runId, sizedFrame(runId, `bp_over_${i}`, 'attempt_bp_1', 58_000))
          await delay(5)
        }
        slow.resume()
        await slow.ended
        expect(slow.isClosed()).toBe(true)
        const marker = messageFrame(runId, 'bp_after', '仍在线', 'attempt_bp_1')
        h.composed.deltaBus.publish(ACTOR, runId, marker)
        await waitFor(() => (healthy.text().includes('bp_after') ? true : undefined), 3000, 'healthy after overflow')
        expect(slow.text().includes('bp_after')).toBe(false)
      } finally {
        slow.abort()
        healthy.close()
      }
    } finally {
      slowWrites.restore()
      await h.composed.close()
    }
  }, 30_000)

  it('enforces the 256-frame pending limit for a slow subscriber without closing a healthy subscriber', async () => {
    const h = await harness(multiToolStream([]), [TOAST_TOOL])
    const base = await h.composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
    const runId = 'run_prog_frames'
    const slowWrites = createSlowSseWriteProbe()
    try {
      h.store.createConversation(ACTOR, { id: 'conv_frames', title: '帧上限', createdAt: T0 })
      h.store.createRun(ACTOR, { id: runId, conversationId: 'conv_frames', createdAt: T0 })
      h.store.updateRunStatus(ACTOR, runId, { status: 'running', at: T1 })
      const healthy = await openSse(base, runId)
      const slow = openSlowSse(base, runId)
      try {
        slowWrites.setSlowPort(await waitFor(() => slow.localPort() ?? undefined, 2000, 'slow local port'))
        await waitFor(() => (slow.text().includes('event: stream-ready') ? true : undefined), 3000, 'slow stream ready')
        await waitFor(() => (healthy.text().includes('event: stream-ready') ? true : undefined), 3000, 'healthy stream ready')
        expect(h.composed.deltaBus.beginAttempt(ACTOR, runId, 'attempt_bp_frames')).toBe(true)
        // 预热到慢连接真实写背压：raw.writableLength 持续大于 0 才继续，避免依赖内核缓冲区大小猜测。
        await fillSlowSocketBackpressure(
          slowWrites,
          (index) => {
            h.composed.deltaBus.publish(ACTOR, runId, sizedFrame(runId, `bf_prefill_within_${index}`, 'attempt_bp_frames', 40_000))
          },
          'within'
        )
        // 同步填满 256 帧队列：与后续断言同一 JS turn，期间任何 drain 事件都无法插入并提前 flush deltaQueue。
        for (let i = 0; i < 256; i += 1) {
          h.composed.deltaBus.publish(ACTOR, runId, messageFrame(runId, `bf_in_${i}`, 't', 'attempt_bp_frames'))
        }
        // 恰好 256 帧在待发队列内：不应关闭。
        expect(slow.isClosed()).toBe(false)
        slow.resume()
        await waitFor(() => (slow.text().includes('bf_in_255') ? true : undefined), 5000, 'slow within-frame limit')
        expect((slow.text().match(/event: message\.delta/g) ?? []).length).toBeGreaterThanOrEqual(256)
        expect(slow.isClosed()).toBe(false)
        await waitFor(() => (healthy.text().includes('bf_in_255') ? true : undefined), 5000, 'healthy within-frame limit')
        await delay(150)
        slow.pause()
        await fillSlowSocketBackpressure(
          slowWrites,
          (index) => {
            h.composed.deltaBus.publish(ACTOR, runId, sizedFrame(runId, `bf_prefill_over_${index}`, 'attempt_bp_frames', 40_000))
          },
          'over'
        )
        // 同步突发 256 帧并立即在同一 turn 断言、发布第 257 帧：期间不 await，drain 无法提前 flush
        // deltaQueue 使 pendingFrames() 下降；第 257 帧才会稳定命中 pendingFrames() >= 256 的拒绝分支。
        for (let i = 0; i < 256; i += 1) {
          h.composed.deltaBus.publish(ACTOR, runId, messageFrame(runId, `bf_over_${i}`, 't', 'attempt_bp_frames'))
        }
        expect(slow.isClosed()).toBe(false)
        // 第 257 帧在同一订阅者待发队列满时被拒绝：只关闭该慢连接。
        h.composed.deltaBus.publish(ACTOR, runId, messageFrame(runId, 'bf_over_256', 't', 'attempt_bp_frames'))
        slow.resume()
        const closed = await Promise.race([slow.ended.then(() => true), delay(3000).then(() => false)])
        expect(closed).toBe(true)
        expect(slow.isClosed()).toBe(true)
        h.composed.deltaBus.publish(ACTOR, runId, messageFrame(runId, 'bf_after', '仍在线', 'attempt_bp_frames'))
        await waitFor(() => (healthy.text().includes('bf_after') ? true : undefined), 5000, 'healthy after frame overflow')
        expect(slow.text().includes('bf_after')).toBe(false)
      } finally {
        slow.abort()
        healthy.close()
      }
    } finally {
      slowWrites.restore()
      await h.composed.close()
    }
  }, 30_000)

  it('fails closed an oversized transient frame without delivering it and closes the SSE connection', async () => {
    const h = await harness(multiToolStream([]), [TOAST_TOOL])
    const base = await h.composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
    const runId = 'run_prog_oversize'
    try {
      h.store.createConversation(ACTOR, { id: 'conv_oversize', title: '超大帧', createdAt: T0 })
      h.store.createRun(ACTOR, { id: runId, conversationId: 'conv_oversize', createdAt: T0 })
      h.store.updateRunStatus(ACTOR, runId, { status: 'running', at: T1 })
      const sse = await openSse(base, runId)
      try {
        await waitFor(() => (sse.text().includes('event: stream-ready') ? true : undefined), 3000, 'stream ready')
        expect(h.composed.deltaBus.beginAttempt(ACTOR, runId, 'attempt_oversize')).toBe(true)
        const oversized = messageFrame(runId, 'oversize_marker', 'z'.repeat(70_000), 'attempt_oversize')
        expect(measureTransientEventBytes(oversized)).toBeGreaterThan(64 * 1024)
        h.composed.deltaBus.publish(ACTOR, runId, oversized)
        const closed = await Promise.race([sse.done.then(() => true), delay(3000).then(() => false)])
        expect(closed).toBe(true)
        expect(sse.text().includes('oversize_marker')).toBe(false)
      } finally {
        sse.close()
      }
    } finally {
      await h.composed.close()
    }
  })

  it('redacts secret field values echoed across streaming chunks from raw SSE, transient frames and persisted run output', async () => {
    const path = tempDbPath('secret-echo')
    const store = openRuntimeStore(path)
    store.createConversation(ACTOR, { id: 'conv_secret_echo', title: 'secret echo', createdAt: T0 })
    const PIN_CODE = 'P1nCodeSecret-9472'
    const DEVICE_CODE = 'DevCodeSecret-8831'
    const PROFILE_PIN = '445566'
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    const echoed = `设备 d1 已登记：pinCode=${PIN_CODE} deviceCode=${DEVICE_CODE} profile.pin=${PROFILE_PIN} alias=device-one`
    const script = chunkedEchoStream([
      {
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'call_secret',
            name: 'device.enroll',
            arguments: {
              deviceId: 'd1',
              pinCode: PIN_CODE,
              deviceCode: DEVICE_CODE,
              profile: { pin: PROFILE_PIN, alias: 'device-one' },
            },
          },
        ],
      },
      {
        chunks: ['设备 d1 已登记：pinCode=P1n', 'CodeSecret-9472 deviceCode=DevCodeSecret-8831 profile.pin=445', '566 alias=device-one'],
        content: [{ type: 'text', text: echoed }],
        gate,
      },
    ])
    const transport: Transport = {
      async request() {
        return { status: 200, data: { ok: true } }
      },
    }
    const composed = await compose({
      settings: readSettings({
        ...baseEnv,
        LODESTAR_DB_PATH: path,
        LODESTAR_WRITE_TOOLS: 'on',
        ACTOR_PERMISSIONS: 'alarm:read,alarm:write',
      }).settings,
      capset: capsetFor([SECRET_TOOL]),
      store,
      runtime: { streamFn: script.streamFn, createTransport: () => transport, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    const base = await composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
    const runId = 'run_secret_echo'
    let sse: SseCollector | undefined
    try {
      const submitted = composed.coordinator.submit({
        idempotencyKey: 'secret-echo-run',
        identity: {
          actor: { id: ACTOR, name: 'Progress Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
          authorization: 'Bearer secret-test',
        },
        conversationId: 'conv_secret_echo',
        text: '登记设备 d1。',
        runId,
      })
      await submitted.created
      sse = await openSse(base, runId)
      await waitFor(() => (sse!.text().includes('event: stream-ready') ? true : undefined), 3000, 'secret echo stream ready')
      release()
      const terminal = await submitted.completed
      await composed.coordinator.drain()
      await waitFor(
        () => (sse!.text().includes('event: message.delta') && sse!.text().includes('device-one') ? true : undefined),
        5000,
        'redacted secret echo delta'
      )
      const rawSse = sse.text()
      expect(terminal.status, JSON.stringify(terminal.failure)).toBe('completed')
      expect(terminal.answer).toContain('***')
      expect(rawSse).toContain('***')
      expect(rawSse).toContain('device-one')
      const deltaFrames = rawSse
        .split('\n\n')
        .filter((block) => block.startsWith('event: message.delta'))
        .map((block) => {
          const dataLine = block.split('\n').find((line) => line.startsWith('data: ')) ?? ''
          return (JSON.parse(dataLine.slice('data: '.length)) as { text?: string }).text ?? ''
        })
      expect(deltaFrames.length).toBeGreaterThan(0)
      const deltaText = deltaFrames.join('')
      expect(deltaText).toContain('***')
      expect(deltaText).toContain('device-one')
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_secret_echo', { afterSeq: 0, limit: 100 }).entries
      const publicEntries = store.listConversationEntriesForActor(ACTOR, 'conv_secret_echo', 0, 100)
      const audits = store.listAudits(ACTOR, runId)
      for (const canary of [PIN_CODE, DEVICE_CODE, PROFILE_PIN]) {
        expect(rawSse).not.toContain(canary)
        expect(deltaText).not.toContain(canary)
        expect(terminal.answer ?? '').not.toContain(canary)
        expect(JSON.stringify(entries)).not.toContain(canary)
        expect(JSON.stringify(publicEntries)).not.toContain(canary)
        expect(JSON.stringify(audits)).not.toContain(canary)
        expect(JSON.stringify(store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events)).not.toContain(canary)
        expect(JSON.stringify(store.getRunSnapshot(ACTOR, runId))).not.toContain(canary)
      }
      for (const prefix of ['P1n', 'CodeSecret-9472', 'DevCodeSecret', '445', '566']) {
        for (const frame of deltaFrames) expect(frame).not.toContain(prefix)
      }
      const assistant = entries.filter((entry) => entry.kind === 'assistant_message').at(-1)
      expect(assistant?.kind).toBe('assistant_message')
      if (assistant?.kind === 'assistant_message') {
        expect(assistant.text).toContain('device-one')
        expect(assistant.text).toContain('d1')
        expect(assistant.text).toContain('***')
      }
    } finally {
      release()
      sse?.close()
      await composed.close()
    }
  }, 30_000)
})
