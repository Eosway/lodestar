// 由 runtime-progress-server.test.ts 按 SSE 场景拆分（Phase 2H：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { get as httpGet, ServerResponse, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry } from '@eosway/lodestar-runtime'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'
import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../../../src/assembly/index.js'
import type { EnvSource } from '../../../src/env/index.js'
import { measureTransientEventBytes } from '../../../src/run/delta-bus.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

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

describe('v41-progress-server: real progress frames, host dispatch attempts, wake and backpressure', () => {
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
        // 预热到慢连接真实写背压：raw.writableLength 持续大于 0 才继续，避免依赖内核缓冲区大小猜测。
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
        for (let i = 0; i < 256; i += 1) {
          h.composed.deltaBus.publish(ACTOR, runId, messageFrame(runId, `bf_in_${i}`, 't', 'attempt_bp_frames'))
          await delay(1)
        }
        await delay(50)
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
        for (let i = 0; i < 256; i += 1) {
          h.composed.deltaBus.publish(ACTOR, runId, messageFrame(runId, `bf_over_${i}`, 't', 'attempt_bp_frames'))
          await delay(1)
        }
        await delay(50)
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
})
