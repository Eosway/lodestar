// 由 runtime-conversations.test.ts 按 conversation 场景拆分（Phase 2F：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../../../src/assembly/index.js'
import type { EnvSource } from '../../../src/env/index.js'
import type { RequestIdentity } from '../../../src/identity.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'

const ACTOR = 'actor_w6c'

const OTHER_ACTOR = 'actor_w6c_other'

const T0 = '2026-12-18T13:05:00'

const MODEL: Model<Api> = {
  id: 'gpt-w6c-scripted',
  name: 'W6c Scripted Model',
  api: 'w6c-test-api',
  provider: 'w6c-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const OTHER_IDENTITY: RequestIdentity = {
  actor: { id: OTHER_ACTOR, name: 'W6c Other', permissions: ['alarm:read'], allowR4: false },
  authorization: 'Bearer w6c-other-token',
}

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
    inputSchema: { type: 'object', properties: { route: { type: 'string' } }, required: ['route'] },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true },
    ui: { renderer: 'link' },
  } as unknown as ToolManifest,
  binding: { tool: 'ui.navigate', request: { type: 'http', method: 'GET', path: '/ui/navigate' } } as unknown as Binding,
}

const WRITE_TOOL = {
  manifest: {
    name: 'device.add',
    version: '1.0.0',
    title: '新增设备',
    description: '登记一台设备。',
    domain: 'device',
    kind: 'device.command',
    granularity: 'C2',
    riskLevel: 'R2',
    executionPlane: 'backend',
    reversibility: 'irreversible',
    permissions: ['alarm:write'],
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string' } }, required: ['deviceId'] },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
    confirmation: { required: true, ttlSeconds: 300, card: 'create' },
    idempotency: { required: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.add', request: { type: 'http', method: 'POST', path: '/api/device/add' } } as unknown as Binding,
}

function fakeCapset(): LoadedCapset {
  const registry = new ToolRegistry().register(READ_TOOL).register(NAV_TOOL).register(WRITE_TOOL)
  return {
    kind: 'index',
    manifest: { name: 'demo', version: '1.0.0' },
    registry,
    diagnostics: [],
    members: [{ dir: 'alarm', manifest: { name: 'alarm', version: '1.0.0' }, toolCount: 3 }],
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
  MODEL_ID: MODEL.id,
  LODESTAR_SCOPE_POLICY: 'off',
  IDENTITY_MODE: 'dev',
  ACTOR_ID: ACTOR,
  ACTOR_NAME: 'W6c Actor',
  ACTOR_PERMISSIONS: 'alarm:read,alarm:write',
  LODESTAR_WRITE_TOOLS: 'off',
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

function alwaysAnswer(text = 'W6c answer.'): StreamFn {
  return (model) => {
    const stream = createAssistantMessageEventStream()
    const message = assistantMessage(model, [{ type: 'text', text }])
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: 'stop', message })
    return stream
  }
}

interface Harness {
  readonly path: string
  readonly store: RuntimeStore & import('../../../src/store/runtime/index.js').WaitInputReplayStore
  readonly composed: Awaited<ReturnType<typeof compose>>
  readonly clock: { now: string }
  readonly ids: { value: number }
  readonly loggerLines: string[]
}

async function harness(prefix: string, streamFn: StreamFn = alwaysAnswer()): Promise<Harness> {
  const path = tempDbPath(prefix)
  const store = openRuntimeStore(path)
  const clock = { now: T0 }
  const ids = { value: 0 }
  const loggerLines: string[] = []
  const baseLogger = new TestLogger()
  const logger = Object.assign(Object.create(baseLogger) as TestLogger, {
    info: (...args: unknown[]): void => {
      loggerLines.push(JSON.stringify(args))
    },
    warn: (...args: unknown[]): void => {
      loggerLines.push(JSON.stringify(args))
    },
    error: (...args: unknown[]): void => {
      loggerLines.push(JSON.stringify(args))
    },
  })
  const composed = await compose({
    settings: readSettings(env({ LODESTAR_DB_PATH: path, LODESTAR_APPROVAL_SWEEP_MS: '60000' })).settings,
    capset: fakeCapset(),
    store,
    runtime: {
      streamFn,
      recoveryIntervalMs: 0,
      now: () => clock.now,
      generateId: (valuePrefix) => `${valuePrefix}_${++ids.value}`,
    },
    logger: logger as unknown as ServerLogger,
  })
  return { path, store, composed, clock, ids, loggerLines }
}

async function inject(
  h: Harness,
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: unknown,
  key?: string
): Promise<{ status: number; json: Record<string, unknown>; headers: Record<string, unknown> }> {
  const response = await h.composed.app.inject({
    method,
    url,
    headers: {
      ...(key === undefined ? {} : { 'idempotency-key': key }),
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(payload === undefined
      ? {}
      : {
          payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
        }),
  })
  return { status: response.statusCode, json: response.json() as Record<string, unknown>, headers: response.headers as Record<string, unknown> }
}

async function until<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = fn()
    if (value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('v41 queued keyed submissions: enforced keys, effective conversation and replay', () => {
  it('requires an idempotency key for conversation-bound HTTP and internal submissions without writing', async () => {
    const h = await harness('v41-required-key')
    try {
      const created = await inject(h, 'POST', '/conversations', { title: 'Keyed only' })
      const id = created.json.conversationId as string
      for (const key of [undefined, '', '   ', 'k'.repeat(129), 'bad\u0001key']) {
        const response = await inject(h, 'POST', '/runs', { input: 'must not enter', conversationId: id }, key)
        expect(response.status, String(key)).toBe(400)
        expect(response.json, String(key)).toEqual({ error: 'invalid_idempotency_key' })
      }
      const own = h.store.createConversation(OTHER_ACTOR, { id: 'conv_w41_internal_key', title: 'Internal check', createdAt: T0 })
      const otherStore = h.store
      let thrown: unknown
      try {
        h.composed.coordinator.submit({
          identity: OTHER_IDENTITY,
          conversationId: own.id,
          text: 'must not enter either',
        })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toMatchObject({ code: 'invalid_idempotency_key' })
      const raw = new DatabaseSync(h.path)
      try {
        raw.exec('PRAGMA busy_timeout = 5000')
        expect((raw.prepare('SELECT COUNT(*) AS c FROM runtime_runs').get() as { c: number }).c).toBe(0)
        expect((raw.prepare('SELECT COUNT(*) AS c FROM runtime_run_submissions').get() as { c: number }).c).toBe(0)
        expect((raw.prepare('SELECT COUNT(*) AS c FROM runtime_session_entries').get() as { c: number }).c).toBe(0)
      } finally {
        raw.close()
      }
      expect((await inject(h, 'GET', `/conversations/${id}`)).json.conversation).not.toHaveProperty('activeRunId')
      void otherStore
    } finally {
      await h.composed.close()
    }
  })

  it('exposes a queued keyed run through N4/N5/N7/N9 and counts it in activeRunId and busy checks', async () => {
    let releaseFirst: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstStartedResolve: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve
    })
    const calls: string[] = []
    const streamFn: StreamFn = (model) => {
      const index = calls.length
      calls.push(index === 0 ? 'first' : 'second')
      const stream = createAssistantMessageEventStream()
      const text = index === 0 ? 'First queued answer.' : 'Second queued answer.'
      const message = assistantMessage(model, [{ type: 'text', text }])
      stream.push({ type: 'start', partial: message })
      if (index === 0) {
        firstStartedResolve?.()
        void gate.then(() => stream.push({ type: 'done', reason: 'stop', message }))
      } else {
        stream.push({ type: 'done', reason: 'stop', message })
      }
      return stream
    }
    const h = await harness('v41-queued-visible', streamFn)
    try {
      const created = await inject(h, 'POST', '/conversations', { title: 'Queue visible' })
      const conversationId = created.json.conversationId as string
      const first = await inject(h, 'POST', '/runs', { input: 'First queued input.', conversationId }, 'key_visible_1')
      expect(first.status).toBe(202)
      const firstRunId = first.json.runId as string
      await firstStarted
      const body = { input: 'Second queued input.', conversationId }
      const second = await inject(h, 'POST', '/runs', body, 'key_visible_2')
      expect(second.status).toBe(202)
      const secondRunId = second.json.runId as string
      expect(secondRunId).not.toBe(firstRunId)

      const n4 = await inject(h, 'GET', `/runs/${secondRunId}`)
      expect(n4.status).toBe(200)
      expect(n4.json).toMatchObject({ id: secondRunId, conversationId, status: 'queued' })
      const n5 = await inject(h, 'GET', `/runs/${secondRunId}/snapshot`)
      expect(n5.status).toBe(200)
      expect(n5.json.run).toMatchObject({ id: secondRunId, conversationId, status: 'queued', lastEventSeq: 1 })
      const replay = await inject(h, 'POST', '/runs', body, 'key_visible_2')
      expect(replay.status).toBe(202)
      expect(replay.json).toEqual({ runId: secondRunId, conversationId, replayed: true })
      const n9 = await inject(h, 'GET', `/conversations/${conversationId}/entries`)
      expect(n9.status).toBe(200)
      expect((n9.json.entries as Array<{ kind: string }>).map((entry) => entry.kind)).toEqual(['user_input'])

      const detail = await inject(h, 'GET', `/conversations/${conversationId}`)
      expect((detail.json.conversation as Record<string, unknown>).activeRunId).toBe(firstRunId)
      expect(() => h.store.archiveConversation(ACTOR, conversationId, true)).toThrowError(expect.objectContaining({ code: 'conversation_busy' }))
      expect((await inject(h, 'GET', `/conversations/${conversationId}`)).json.conversation).not.toHaveProperty('archivedAt')
      const raw = new DatabaseSync(h.path)
      try {
        raw.exec('PRAGMA busy_timeout = 5000')
        expect(raw.prepare('SELECT status, conversation_id FROM runtime_runs WHERE id = ?').get(secondRunId)).toEqual({
          status: 'queued',
          conversation_id: null,
        })
      } finally {
        raw.close()
      }
      expect((await inject(h, 'PATCH', `/conversations/${conversationId}`, { archived: true })).status).toBe(409)

      releaseFirst?.()
      await until(() => (h.store.getRun(ACTOR, firstRunId).status === 'completed' ? true : undefined))
      await until(() => (h.store.getRun(ACTOR, secondRunId).status === 'completed' ? true : undefined))
      expect(calls).toEqual(['first', 'second'])
      const entries = h.store.listConversationEntriesForActor(ACTOR, conversationId, 0, 100).entries
      expect(entries.map((entry) => [entry.kind, entry.runId])).toEqual([
        ['user_input', firstRunId],
        ['assistant_message', firstRunId],
        ['user_input', secondRunId],
        ['assistant_message', secondRunId],
      ])
      expect(h.store.getConversationDetail(ACTOR, conversationId).conversation).not.toHaveProperty('activeRunId')
    } finally {
      releaseFirst?.()
      await h.composed.close()
    }
  })

  it('aggregates pending wait counts from a queued keyed run through the effective conversation source', async () => {
    const h = await harness('v41-queued-counts')
    try {
      const created = await inject(h, 'POST', '/conversations', { title: 'Queued wait counts' })
      const id = created.json.conversationId as string
      h.store.createRun(ACTOR, { id: 'run_w41_count_active', conversationId: id, createdAt: T0 })
      h.store.acceptRunSubmission({
        actorId: ACTOR,
        idempotencyKey: 'key_w41_count_queued',
        bodyDigest: 'digest-w41-count',
        runId: 'run_w41_count_queued',
        conversationId: id,
        text: 'queued run with an open wait',
        entryId: 'entry_w41_count_queued',
        createdAt: T0,
      })
      h.store.createOperation(ACTOR, {
        id: 'op_w41_count_input',
        runId: 'run_w41_count_queued',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        status: 'awaiting_input',
        argsRaw: {},
        createdAt: T0,
      })
      h.store.openWait(ACTOR, {
        id: 'wait_w41_count_input',
        runId: 'run_w41_count_queued',
        operationId: 'op_w41_count_input',
        kind: 'input',
        createdAt: T0,
        expiresAt: '2099-01-01T00:00:00.000Z',
        form: { missing: ['q'], fields: [{ path: 'q', label: 'Q', required: true, schema: { type: 'string' } }] },
      })
      expect(h.store.getRun(ACTOR, 'run_w41_count_queued')).toMatchObject({
        id: 'run_w41_count_queued',
        status: 'queued',
        conversationId: id,
      })
      expect(h.store.listConversations(ACTOR).items.find((item) => item.id === id)).toMatchObject({
        pendingApprovalCount: 0,
        pendingInputCount: 1,
        pendingWaitCount: 1,
      })
      expect(h.store.getConversationDetail(ACTOR, id).conversation.activeRunId).toBe('run_w41_count_active')
      expect(() => h.store.archiveConversation(ACTOR, id, true)).toThrowError(expect.objectContaining({ code: 'conversation_busy' }))
      expect(h.store.getConversationDetail(ACTOR, id).conversation).not.toHaveProperty('archivedAt')
    } finally {
      await h.composed.close()
    }
  })

  it('recovers a queued keyed run after reopening without writing conv_local conversations', async () => {
    const hang: StreamFn = () => createAssistantMessageEventStream()
    const h = await harness('v41-queued-recover', hang)
    let reopened: Awaited<ReturnType<typeof compose>> | undefined
    let store2: ReturnType<typeof openRuntimeStore> | undefined
    try {
      const created = await inject(h, 'POST', '/conversations', { title: 'Recover queued' })
      const conversationId = created.json.conversationId as string
      const first = await inject(h, 'POST', '/runs', { input: 'First recoverable input.', conversationId }, 'key_recover_1')
      expect(first.status).toBe(202)
      const firstRunId = first.json.runId as string
      await until(() => (h.store.getRun(ACTOR, firstRunId).status === 'running' ? true : undefined))
      const second = await inject(h, 'POST', '/runs', { input: 'Second recoverable input.', conversationId }, 'key_recover_2')
      expect(second.status).toBe(202)
      const secondRunId = second.json.runId as string
      await h.composed.close()
      store2 = openRuntimeStore(h.path)
      reopened = await compose({
        settings: readSettings(env({ LODESTAR_DB_PATH: h.path, LODESTAR_APPROVAL_SWEEP_MS: '60000' })).settings,
        capset: fakeCapset(),
        store: store2,
        runtime: { streamFn: alwaysAnswer('Recovered queued answer.'), recoveryIntervalMs: 0, now: () => T0 },
        logger: new TestLogger() as unknown as ServerLogger,
      })
      await reopened.coordinator.recover()
      await until(() => (store2!.getRun(ACTOR, firstRunId).status === 'completed' ? true : undefined), 5000)
      await until(() => (store2!.getRun(ACTOR, secondRunId).status === 'completed' ? true : undefined), 5000)
      expect(store2.getRun(ACTOR, secondRunId)).toMatchObject({
        id: secondRunId,
        conversationId,
        status: 'completed',
        answer: 'Recovered queued answer.',
      })
      const entries = store2.listConversationEntriesForActor(ACTOR, conversationId, 0, 100).entries
      expect(entries.map((entry) => [entry.kind, entry.runId])).toEqual([
        ['user_input', firstRunId],
        ['assistant_message', firstRunId],
        ['user_input', secondRunId],
        ['assistant_message', secondRunId],
      ])
      const raw = new DatabaseSync(h.path)
      try {
        raw.exec('PRAGMA busy_timeout = 5000')
        expect(raw.prepare(`SELECT COUNT(*) AS c FROM runtime_conversations WHERE id LIKE 'conv_local_%'`).get()).toEqual({ c: 0 })
        expect(
          raw.prepare('SELECT COUNT(*) AS c FROM runtime_runs WHERE id IN (?, ?) AND conversation_id = ?').get(firstRunId, secondRunId, conversationId)
        ).toEqual({ c: 2 })
      } finally {
        raw.close()
      }
    } finally {
      await reopened?.close()
      if (reopened === undefined) store2?.close()
      if (h.composed !== undefined && typeof h.composed.close === 'function') await h.composed.close().catch(() => undefined)
    }
  })

  it('replays after terminal and archive states, rejects digest conflicts and isolates actors', async () => {
    const h = await harness('v41-queued-replay')
    try {
      const created = await inject(h, 'POST', '/conversations', { title: 'Replay order' })
      const conversationId = created.json.conversationId as string
      const body = { input: 'Replay this input.', conversationId }
      const first = await inject(h, 'POST', '/runs', body, 'key_replay_order')
      expect(first.status).toBe(202)
      const runId = first.json.runId as string
      await until(() => (h.store.getRun(ACTOR, runId).status === 'completed' ? true : undefined))
      const archived = await inject(h, 'PATCH', `/conversations/${conversationId}`, { archived: true })
      expect(archived.status).toBe(200)
      const replay = await inject(h, 'POST', '/runs', body, 'key_replay_order')
      expect(replay.status).toBe(202)
      expect(replay.json).toEqual({ runId, conversationId, replayed: true })
      const conflict = await inject(h, 'POST', '/runs', { input: 'Different body.', conversationId }, 'key_replay_order')
      expect(conflict.status).toBe(409)
      expect(conflict.json).toEqual({ error: 'idempotency_key_conflict' })
      const archivedNew = await inject(h, 'POST', '/runs', { input: 'New archived input.', conversationId }, 'key_replay_new')
      expect(archivedNew.status).toBe(409)
      expect(archivedNew.json).toEqual({ error: 'conversation_archived' })

      h.store.createConversation(OTHER_ACTOR, { id: 'conv_w41_other', title: 'Other own', createdAt: T0 })
      const otherSameKey = h.composed.waits.submitRun(OTHER_IDENTITY, { input: 'Other actor same key.', conversationId: 'conv_w41_other' }, 'key_replay_order')
      expect(otherSameKey.status).toBe(202)
      expect(otherSameKey.body.runId).not.toBe(runId)
      let crossError: unknown
      try {
        h.composed.waits.submitRun(OTHER_IDENTITY, body, 'key_other_owner_check')
      } catch (error) {
        crossError = error
      }
      expect(crossError).toMatchObject({ code: 'conversation_not_found', status: 404 })
    } finally {
      await h.composed.close()
    }
  })

  it('includes input, routes and conversationId in the idempotency digest and keeps standalone unkeyed runs working', async () => {
    const h = await harness('v41-queued-digest')
    try {
      const a = (await inject(h, 'POST', '/conversations', { title: 'Digest A' })).json.conversationId as string
      const b = (await inject(h, 'POST', '/conversations', { title: 'Digest B' })).json.conversationId as string
      const accepted = await inject(h, 'POST', '/runs', { input: 'Digest input.', conversationId: a, routes: [{ path: '/a' }] }, 'key_digest')
      expect(accepted.status).toBe(202)
      const runId = accepted.json.runId as string
      await until(() => (h.store.getRun(ACTOR, runId).status === 'completed' ? true : undefined))
      for (const [label, payload] of [
        ['input', { input: 'Changed input.', conversationId: a, routes: [{ path: '/a' }] }],
        ['routes', { input: 'Digest input.', conversationId: a, routes: [{ path: '/b' }] }],
        ['conversation', { input: 'Digest input.', conversationId: b, routes: [{ path: '/a' }] }],
      ] as const) {
        const response = await inject(h, 'POST', '/runs', payload, 'key_digest')
        expect(response.status, label).toBe(409)
        expect(response.json, label).toEqual({ error: 'idempotency_key_conflict' })
      }
      const standalone = await inject(h, 'POST', '/runs', { input: 'Standalone without conversation.' })
      expect(standalone.status).toBe(202)
      const standaloneId = standalone.json.runId as string
      await until(() => (h.store.getRun(ACTOR, standaloneId).status === 'completed' ? true : undefined))
      const standaloneRun = h.store.getRun(ACTOR, standaloneId)
      expect(standaloneRun).toMatchObject({ id: standaloneId, status: 'completed', answer: 'W6c answer.' })
      expect(standaloneRun).not.toHaveProperty('conversationId')
      const items = (await inject(h, 'GET', '/conversations')).json.items as Array<Record<string, unknown>>
      expect(items.map((item) => item.id).sort()).toEqual([a, b].sort())
      for (const item of items) {
        expect(item).toMatchObject({ pendingApprovalCount: 0, pendingInputCount: 0, pendingWaitCount: 0 })
      }
    } finally {
      await h.composed.close()
    }
  })

  it('cancels a queued keyed run before activation without running the model or leaving an activeRunId', async () => {
    let releaseFirst: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstStartedResolve: (() => void) | undefined
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve
    })
    const calls: number[] = []
    const streamFn: StreamFn = (model) => {
      const index = calls.length
      calls.push(index)
      const stream = createAssistantMessageEventStream()
      const message = assistantMessage(model, [{ type: 'text', text: index === 0 ? 'First stays.' : 'Second must not run.' }])
      stream.push({ type: 'start', partial: message })
      if (index === 0) {
        firstStartedResolve?.()
        void gate.then(() => stream.push({ type: 'done', reason: 'stop', message }))
      } else {
        stream.push({ type: 'done', reason: 'stop', message })
      }
      return stream
    }
    const h = await harness('v41-queued-cancel', streamFn)
    try {
      const id = (await inject(h, 'POST', '/conversations', { title: 'Queued cancel' })).json.conversationId as string
      const first = await inject(h, 'POST', '/runs', { input: 'First.', conversationId: id }, 'key_cancel_1')
      await firstStarted
      const firstRunId = first.json.runId as string
      const second = await inject(h, 'POST', '/runs', { input: 'Second.', conversationId: id }, 'key_cancel_2')
      expect(second.status).toBe(202)
      const secondRunId = second.json.runId as string
      const cancel = await inject(h, 'POST', `/runs/${secondRunId}/cancel`, {})
      expect(cancel.status).toBe(202)
      expect(cancel.json).toMatchObject({ runId: secondRunId, accepted: true })
      releaseFirst?.()
      await until(() => (h.store.getRun(ACTOR, firstRunId).status === 'completed' ? true : undefined))
      await until(() => (h.store.getRun(ACTOR, secondRunId).status === 'cancelled' ? true : undefined))
      expect(calls).toEqual([0])
      const entries = h.store.listConversationEntriesForActor(ACTOR, id, 0, 100).entries
      expect(entries.map((entry) => entry.runId)).toEqual([firstRunId, firstRunId])
      expect(h.store.getConversationDetail(ACTOR, id).conversation).not.toHaveProperty('activeRunId')
      const cancelAgain = await inject(h, 'POST', `/runs/${secondRunId}/cancel`, {})
      expect(cancelAgain.status).toBe(409)
      expect(cancelAgain.json).toEqual({ error: 'run_finished' })
    } finally {
      releaseFirst?.()
      await h.composed.close()
    }
  })

  it('coalesces concurrent submissions with the same key into one durable run', async () => {
    const h = await harness('v41-queued-concurrent')
    try {
      const id = (await inject(h, 'POST', '/conversations', { title: 'Concurrent key' })).json.conversationId as string
      const body = { input: 'Only one run.', conversationId: id }
      const [one, two] = await Promise.all([inject(h, 'POST', '/runs', body, 'key_concurrent'), inject(h, 'POST', '/runs', body, 'key_concurrent')])
      expect(one.status).toBe(202)
      expect(two.status).toBe(202)
      expect(one.json.runId).toBe(two.json.runId)
      expect([one.json, two.json].filter((entry) => entry.replayed === true)).toHaveLength(1)
      const runId = one.json.runId as string
      await until(() => (h.store.getRun(ACTOR, runId).status === 'completed' ? true : undefined))
      const raw = new DatabaseSync(h.path)
      try {
        raw.exec('PRAGMA busy_timeout = 5000')
        expect(raw.prepare('SELECT COUNT(*) AS c FROM runtime_runs').get()).toEqual({ c: 1 })
        expect(raw.prepare('SELECT COUNT(*) AS c FROM runtime_run_submissions').get()).toEqual({ c: 1 })
      } finally {
        raw.close()
      }
    } finally {
      await h.composed.close()
    }
  })
})
