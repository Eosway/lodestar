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
        pinCode: { type: 'string' },
        deviceCode: { type: 'string', writeOnly: true },
        profile: { type: 'object', properties: { pin: { type: 'string' }, alias: { type: 'string' } } },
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

describe('W5c cutover: transient deltas, runtime routes and restart approval', () => {
  it('streams redacted transient text deltas over SSE without touching the durable outbox', async () => {
    const path = tempDbPath('w5c-delta')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_delta')
    const raw = '开场白，' + '密码：Abc12345 已记录，' + 'Bearer top-secret-token-12345。\n' + '第二行 😀 结束'
    const chunks = ['开场', '白，', '密', '码：Ab', 'c12345', ' 已记录，', 'Bear', 'er top-secret-token-12345', '。\n第二行 ', '😀 结束']
    expect(chunks.join('')).toBe(raw)
    let releaseDeltas: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseDeltas = resolve
    })
    let signalStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve
    })
    const streamFn: StreamFn = (model) => {
      const stream = createAssistantMessageEventStream()
      const first = assistantMessage(model, [{ type: 'text', text: '' }])
      stream.push({ type: 'start', partial: first })
      signalStarted?.()
      void gate.then(() => {
        const partial = (text: string): AssistantMessage => assistantMessage(model, [{ type: 'text', text }])
        stream.push({ type: 'thinking_delta', contentIndex: 0, delta: 'THINKING_CANARY_INTERNAL', partial: partial('') })
        stream.push({ type: 'toolcall_delta', contentIndex: 0, delta: 'TOOL_CALL_CANARY', partial: partial('') })
        let accumulated = ''
        for (const chunk of chunks) {
          accumulated += chunk
          stream.push({ type: 'text_delta', contentIndex: 0, delta: chunk, partial: partial(accumulated) })
        }
        stream.push({ type: 'text_end', contentIndex: 0, content: accumulated, partial: partial(accumulated) })
        stream.push({ type: 'done', reason: 'stop', message: partial(accumulated) })
      })
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path })).settings,
      capset: fakeCapset(),
      store,
      runtime: { streamFn, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    let base: string | undefined
    try {
      base = await composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-delta' },
        body: JSON.stringify({ input: 'Stream this.', conversationId: 'conv_delta' }),
      })
      expect(create.status).toBe(202)
      const created = (await create.json()) as { runId: string }
      await started
      const streamResponsePromise = fetch(`${base}/runs/${created.runId}/events`, {
        headers: { accept: 'text/event-stream' },
      })
      const streamResponse = await streamResponsePromise
      expect(streamResponse.status).toBe(200)
      expect(streamResponse.headers.get('content-type')).toContain('text/event-stream')
      await new Promise((resolve) => setTimeout(resolve, 30))
      releaseDeltas?.()
      const sse = await streamResponse.text()

      const blocks = sse.split('\n\n').filter((block) => block.trim().length > 0)
      const deltaBlocks = blocks.filter((block) => block.includes('event: message.delta'))
      const durableBlocks = blocks.filter((block) => block.includes('event: run-event'))
      expect(deltaBlocks.length).toBeGreaterThan(0)
      expect(durableBlocks.length).toBeGreaterThan(0)
      const deltaFrames = deltaBlocks.map((block) => {
        expect(block).not.toMatch(/^id:/m)
        expect(block).not.toMatch(/^retry:/m)
        const lines = block.split('\n')
        const dataLine = lines.find((line) => line.startsWith('data: '))
        expect(dataLine).toBeDefined()
        const frame = JSON.parse((dataLine as string).slice('data: '.length)) as Record<string, unknown>
        expect(Object.keys(frame).sort()).toEqual(
          frame.attemptId === undefined ? ['messageId', 'runId', 'text', 'type', 'v'] : ['attemptId', 'messageId', 'runId', 'text', 'type', 'v']
        )
        expect(frame).toMatchObject({ v: 2, type: 'message.delta', runId: created.runId })
        expect(frame).not.toHaveProperty('seq')
        expect(frame).not.toHaveProperty('at')
        return frame as { readonly text: string; readonly messageId: string }
      })
      const concatenated = deltaFrames.map((frame) => frame.text).join('')
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_delta', { afterSeq: 0, limit: 100 }).entries
      const assistant = entries.find((entry) => entry.kind === 'assistant_message')
      expect(assistant?.kind).toBe('assistant_message')
      if (assistant?.kind === 'assistant_message') expect(concatenated).toBe(assistant.text)
      expect(concatenated).not.toContain('Abc12345')
      expect(concatenated).not.toContain('top-secret-token-12345')
      expect(concatenated).toContain('***')
      expect(sse).not.toContain('THINKING_CANARY_INTERNAL')
      expect(sse).not.toContain('TOOL_CALL_CANARY')
      expect(sse).not.toContain('Abc12345')
      expect(sse).not.toContain('top-secret-token-12345')
      const run = store.getRun(ACTOR, created.runId)
      expect(run.status).toBe('completed')
      const durable = store.readRunEvents(ACTOR, created.runId, { afterSeq: 0, limit: 500 })
      expect(durable.lastEventSeq).toBe(run.lastEventSeq)
      expect(durable.events.map((event) => event.seq)).toEqual(Array.from({ length: durable.events.length }, (_, index) => index + 1))
      expect(durable.events.some((event) => (event.type as string) === 'message.delta')).toBe(false)
      expect(durable.events.at(-1)?.type).toBe('run.finished')
    } finally {
      releaseDeltas?.()
      await composed.close()
    }
  })
})

describe('W5 fix-1: assistant identity, bounded close, run-level redaction and HTTP client errors', () => {
  it('buffers one assistant message until its secret tool batch is registered before publishing SSE deltas', async () => {
    const path = tempDbPath('w6fix1-h02r2-sse')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_h02r2_echo')
    const PIN = 'PIN_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let signalFirst: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve
    })
    let transportCalls = 0
    const transport: Transport = {
      async request() {
        transportCalls += 1
        return { status: 200, data: { ok: true } }
      },
    }
    let calls = 0
    const streamFn: StreamFn = (model) => {
      calls += 1
      const call = calls
      const stream = createAssistantMessageEventStream()
      if (call === 1) {
        stream.push({ type: 'start', partial: assistantMessage(model, [{ type: 'text', text: '' }]) })
        signalFirst?.()
        void firstGate.then(() => {
          const chunks = ['echo: PIN_ABCDEFG', 'HIJKLMNOPQRSTUVWXYZ01234', '56789 device=d1']
          let accumulated = ''
          for (const chunk of chunks) {
            accumulated += chunk
            stream.push({
              type: 'text_delta',
              contentIndex: 0,
              delta: chunk,
              partial: assistantMessage(model, [{ type: 'text', text: accumulated }]),
            })
          }
          const message = assistantMessage(
            model,
            [
              { type: 'text', text: accumulated },
              {
                type: 'toolCall',
                id: 'call_h02r2_enroll',
                name: 'device.enroll',
                arguments: {
                  deviceId: 'd1',
                  pinCode: PIN,
                  deviceCode: 'DevCode-H02R2',
                  profile: { pin: '445566', alias: 'device-h02' },
                },
              },
            ],
            'toolUse'
          )
          stream.push({ type: 'done', reason: 'toolUse', message })
        })
        return stream
      }
      const finalMessage = assistantMessage(model, [{ type: 'text', text: 'done device=d1' }], 'stop')
      stream.push({ type: 'start', partial: finalMessage })
      stream.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: 'done device=d1',
        partial: assistantMessage(model, [{ type: 'text', text: 'done device=d1' }]),
      })
      stream.push({ type: 'done', reason: 'stop', message: finalMessage })
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path, LODESTAR_WRITE_TOOLS: 'on' })).settings,
      capset: fakeCapset(false, [SECRET_TOOL]),
      store,
      runtime: { streamFn, createTransport: () => transport, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    try {
      const base = await composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-h02r2-echo' },
        body: JSON.stringify({ input: '登记 d1。', conversationId: 'conv_h02r2_echo' }),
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
      expect(deltaBlocks.length).toBeGreaterThan(0)
      const deltaFrames = deltaBlocks.map((block) => {
        const line = block.split('\n').find((item) => item.startsWith('data: '))
        expect(line).toBeDefined()
        return JSON.parse((line as string).slice('data: '.length)) as { readonly messageId: string; readonly text: string }
      })
      expect(deltaFrames.every((frame) => !frame.text.includes('\n'))).toBe(true)
      for (const frame of deltaFrames) {
        for (let size = 1; size <= PIN.length; size += 1) expect(frame.text).not.toContain(PIN.slice(0, size))
      }
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_h02r2_echo', { afterSeq: 0, limit: 100 }).entries
      const assistants = entries.filter((entry) => entry.kind === 'assistant_message')
      expect(assistants).toHaveLength(2)
      const firstAssistant = assistants[0]
      expect(firstAssistant?.kind).toBe('assistant_message')
      expect(firstAssistant?.kind === 'assistant_message' ? firstAssistant.text : '').toBe('echo: *** device=d1')
      expect(firstAssistant?.kind === 'assistant_message' && firstAssistant.toolCalls[0]?.toolName).toBe('device.enroll')
      expect(assistants[1]?.kind === 'assistant_message' ? assistants[1].text : '').toBe('done device=d1')
      for (const assistant of assistants) {
        if (assistant.kind !== 'assistant_message') continue
        const frames = deltaFrames.filter((frame) => frame.messageId === assistant.id)
        expect(frames.length, JSON.stringify({ assistantId: assistant.id, assistantText: assistant.text, deltaFrames })).toBeGreaterThan(0)
        expect(frames.map((frame) => frame.text).join('')).toBe(assistant.text)
      }
      const firstFramesText = deltaFrames
        .filter((frame) => frame.messageId === firstAssistant?.id)
        .map((frame) => frame.text)
        .join('')
      expect(firstFramesText).toBe('echo: *** device=d1')
      expect(firstFramesText.split('echo:').length - 1).toBe(1)
      expect(firstFramesText).not.toContain(PIN)
      expect(transportCalls).toBe(1)
      expect(calls).toBe(2)
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      expect(durable.at(-1)?.type).toBe('run.finished')
      expect(durable.at(-1)?.payload).toMatchObject({ status: 'completed', answer: 'done device=d1' })
      expect(durable.some((event) => (event.type as string) === 'message.delta')).toBe(false)
      expect(JSON.stringify(durable)).not.toContain(PIN)
      expect(JSON.stringify(entries)).not.toContain(PIN)
    } finally {
      releaseFirst?.()
      await composed.close()
    }
  })

  it('chunks a large secret-bearing assistant message into SSE frames that reassemble to the persisted text', async () => {
    const path = tempDbPath('b69-large-sse')
    const store = openRuntimeStore(path)
    ensureProductConversation(store, 'conv_b69_large')
    const PIN = 'SECRET_PIN_123456'
    const filler = '密😀'.repeat(9357)
    const rawText = `echo: ${PIN} ${filler}`
    const expectedText = `echo: *** ${filler}`
    const transport: Transport = {
      async request() {
        return { status: 200, data: { ok: true } }
      },
    }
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
      if (calls === 1) {
        const message = assistantMessage(
          model,
          [
            {
              type: 'toolCall',
              id: 'call_b69_enroll',
              name: 'device.enroll',
              arguments: { deviceId: 'd1', pinCode: PIN, deviceCode: 'DevCode-B69', profile: { pin: '445566', alias: 'device-b69' } },
            },
          ],
          'toolUse'
        )
        stream.push({ type: 'start', partial: message })
        signalFirst?.()
        void firstGate.then(() => stream.push({ type: 'done', reason: 'toolUse', message }))
        return stream
      }
      const finalMessage = assistantMessage(model, [{ type: 'text', text: rawText }], 'stop')
      stream.push({ type: 'start', partial: finalMessage })
      stream.push({ type: 'text_delta', contentIndex: 0, delta: rawText, partial: finalMessage })
      stream.push({ type: 'done', reason: 'stop', message: finalMessage })
      return stream
    }
    const composed = await compose({
      settings: readSettings(env({ LODESTAR_DB_PATH: path, LODESTAR_WRITE_TOOLS: 'on' })).settings,
      capset: fakeCapset(false, [SECRET_TOOL]),
      store,
      runtime: { streamFn, createTransport: () => transport, recoveryIntervalMs: 0 },
      logger: new TestLogger() as unknown as ServerLogger,
    })
    try {
      const base = await composed.app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
      const create = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'cutover-b69-large' },
        body: JSON.stringify({ input: '回显大消息。', conversationId: 'conv_b69_large' }),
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
      expect(deltaBlocks.length).toBeGreaterThan(1)
      const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
      const deltaFrames = deltaBlocks.map((block) => {
        expect(Buffer.byteLength(`${block}\n\n`, 'utf8')).toBeLessThanOrEqual(64 * 1024)
        const line = block.split('\n').find((item) => item.startsWith('data: '))
        expect(line).toBeDefined()
        return JSON.parse((line as string).slice('data: '.length)) as { readonly messageId: string; readonly text: string }
      })
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_b69_large', { afterSeq: 0, limit: 100 }).entries
      const assistants = entries.filter((entry) => entry.kind === 'assistant_message')
      expect(assistants).toHaveLength(2)
      const second = assistants[1]
      expect(second?.kind).toBe('assistant_message')
      const persistedText = second?.kind === 'assistant_message' ? second.text : ''
      expect(persistedText).toBe(expectedText)
      expect(Buffer.byteLength(persistedText, 'utf8')).toBeGreaterThan(65_000)
      const secondFrames = deltaFrames.filter((frame) => frame.messageId === second?.id)
      expect(secondFrames.length).toBeGreaterThan(1)
      expect(secondFrames.map((frame) => frame.text).join('')).toBe(persistedText)
      expect(secondFrames[0]?.text.startsWith('echo: *** ')).toBe(true)
      expect(secondFrames.at(-1)?.text.endsWith('😀')).toBe(true)
      expect(
        secondFrames
          .map((frame) => frame.text)
          .join('')
          .split('echo:').length - 1
      ).toBe(1)
      for (const frame of secondFrames) {
        expect(frame.text).not.toMatch(loneSurrogate)
        for (let size = 1; size <= PIN.length; size += 1) expect(frame.text).not.toContain(PIN.slice(0, size))
      }
      expect(calls).toBe(2)
      const durable = store.readRunEvents(ACTOR, runId, { afterSeq: 0, limit: 500 }).events
      expect(durable.at(-1)?.type).toBe('run.finished')
      expect(durable.at(-1)?.payload).toMatchObject({ status: 'completed', answer: expectedText })
      expect(durable.some((event) => (event.type as string) === 'message.delta')).toBe(false)
      expect(JSON.stringify(durable)).not.toContain(PIN)
      expect(JSON.stringify(entries)).not.toContain(PIN)
    } finally {
      releaseFirst?.()
      await composed.close()
    }
  })
})
