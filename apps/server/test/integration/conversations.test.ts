import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import { compose, readSettings, type LoadedCapset, type ServerLogger } from '../../src/assembly/index.js'
import type { EnvSource } from '../../src/env/index.js'
import type { RequestIdentity } from '../../src/identity.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'

const ACTOR = 'actor_a'
const OTHER_ACTOR = 'actor_b'
const T0 = '2026-12-18T13:05:00'
const MODEL: Model<Api> = {
  id: 'gpt-scripted',
  name: 'Scripted Model',
  api: 'test-api',
  provider: 'test-provider',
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
  actor: { id: OTHER_ACTOR, name: 'Other Actor', permissions: ['alarm:read'], allowR4: false },
  authorization: 'Bearer other-token',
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
  binding: { tool: 'alarm.query', request: { type: 'http', method: 'POST', path: '/api/alert/data/list' } } as unknown as Binding,
}

function fakeCapset(): LoadedCapset {
  const registry = new ToolRegistry().register(READ_TOOL)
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
  MODEL_ID: MODEL.id,
  LODESTAR_SCOPE_POLICY: 'off',
  IDENTITY_MODE: 'dev',
  ACTOR_ID: ACTOR,
  ACTOR_NAME: 'Test Actor',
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

function assistantMessage(model: Model<Api>, content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason: 'stop',
    timestamp: 1_700_000_000_000,
  }
}
function alwaysAnswer(text = 'Scripted answer.'): StreamFn {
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
  readonly store: RuntimeStore
  readonly composed: Awaited<ReturnType<typeof compose>>
  readonly clock: { now: string }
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
  return { path, store, composed, clock, loggerLines }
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
    ...(payload === undefined ? {} : { payload: typeof payload === 'string' ? payload : JSON.stringify(payload) }),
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

describe('conversation HTTP surface', () => {
  it('creates conversations with default/explicit titles and preserves unicode title length', async () => {
    const h = await harness('create')
    try {
      const created = await inject(h, 'POST', '/conversations')
      expect(created.status).toBe(201)
      expect(created.json).toEqual({ conversationId: 'conv_1', title: '新会话 2026-12-18 13:05', createdAt: T0 })
      expect(created.headers['cache-control']).toBe('no-store')
      h.clock.now = '2026-12-18T13:06:00'
      const explicit = await inject(h, 'POST', '/conversations', { title: '  Plan  ' })
      expect(explicit.json).toEqual({ conversationId: 'conv_2', title: 'Plan', createdAt: '2026-12-18T13:06:00' })
      expect((await inject(h, 'POST', '/conversations', { title: '😀'.repeat(100) })).status).toBe(201)
    } finally {
      await h.composed.close()
    }
  })

  it('rejects invalid conversation titles and malformed request bodies', async () => {
    const h = await harness('create-invalid')
    try {
      for (const title of ['', '   ', 'x'.repeat(101), '\u2028', 42, null, 'a\nb', 'a\u202Eb', 'a\u200Bb', 'a\uFEFFb']) {
        const invalid = await inject(h, 'POST', '/conversations', { title })
        expect(invalid.status, JSON.stringify(title)).toBe(400)
        expect(invalid.json).toEqual({ error: 'invalid_title' })
      }
      for (const bad of [{ title: 'ok', extra: 1 }, { extra: 1 }, ['title'], 'null', '{"__proto__":{"x":1}}', '{"title":']) {
        const invalid = await inject(h, 'POST', '/conversations', bad)
        expect(invalid.status, JSON.stringify(bad)).toBe(400)
        expect(invalid.json).toEqual({ error: 'invalid_body' })
      }
    } finally {
      await h.composed.close()
    }
  })

  it('lists and details only owned product conversations with activeRunId and validates paging', async () => {
    const h = await harness('list')
    try {
      const firstId = (await inject(h, 'POST', '/conversations', { title: 'First' })).json.conversationId as string
      h.clock.now = '2026-12-18T13:07:00'
      const secondId = (await inject(h, 'POST', '/conversations', { title: 'Second' })).json.conversationId as string
      h.store.appendSessionEntry(ACTOR, {
        id: 'entry_internal',
        conversationId: 'conv_local_internal',
        createdAt: T0,
        kind: 'user_input',
        text: 'internal only',
      })
      h.store.createConversation(OTHER_ACTOR, { id: 'conv_other', title: 'Other', createdAt: T0 })
      h.store.createRun(ACTOR, { id: 'run_active', conversationId: firstId, createdAt: T0 })
      h.store.updateRunStatus(ACTOR, 'run_active', { status: 'running', at: T0 })
      const listed = await inject(h, 'GET', '/conversations')
      expect(listed.status).toBe(200)
      const items = listed.json.items as Array<Record<string, unknown>>
      expect(items.map((item) => item.id)).toEqual([secondId, firstId])
      expect(JSON.stringify(items)).not.toContain('origin')
      expect(JSON.stringify(items)).not.toContain(OTHER_ACTOR)
      for (const item of items) expect(item).toMatchObject({ pendingApprovalCount: 0, pendingInputCount: 0, pendingWaitCount: 0 })
      const detail = await inject(h, 'GET', `/conversations/${firstId}`)
      expect(detail.status).toBe(200)
      expect(detail.json.conversation).toMatchObject({ id: firstId, title: 'First', activeRunId: 'run_active' })
      h.store.updateRunStatus(ACTOR, 'run_active', { status: 'completed', at: T0, answer: 'done' })
      expect((await inject(h, 'GET', `/conversations/${firstId}`)).json.conversation).not.toHaveProperty('activeRunId')
      for (const id of ['conv_local_internal', 'conv_other', 'missing', ' ', 'x'.repeat(129)]) {
        const response = await inject(h, 'GET', `/conversations/${encodeURIComponent(id)}`)
        expect(response.status, id).toBe(404)
        expect(response.json).toEqual({ error: 'conversation_not_found' })
      }
    } finally {
      await h.composed.close()
    }
  })

  it('validates paging query parameters on owned conversations', async () => {
    const h = await harness('paging')
    try {
      const firstId = (await inject(h, 'POST', '/conversations', { title: 'Paging' })).json.conversationId as string
      for (const url of [
        `/conversations/${firstId}/entries?afterSeq=not-a-number`,
        `/conversations/${firstId}/entries?limit=0`,
        '/conversations?includeArchived=TRUE',
        '/conversations?limit=0',
        '/conversations?limit=201',
      ]) {
        const response = await inject(h, 'GET', url)
        expect(response.status, url).toBe(400)
        expect(response.json.error, url).toBe(
          url.includes('afterSeq')
            ? 'invalid_after_seq'
            : url.includes('/entries')
              ? 'invalid_limit'
              : url.includes('includeArchived')
                ? 'invalid_include_archived'
                : 'invalid_limit'
        )
      }
    } finally {
      await h.composed.close()
    }
  })

  it('renames and archives idempotently, rejects archived/busy writes, and validates wire errors', async () => {
    const h = await harness('patch')
    try {
      const id = (await inject(h, 'POST', '/conversations', { title: 'Before' })).json.conversationId as string
      const beforeUpdatedAt = ((await inject(h, 'GET', `/conversations/${id}`)).json.conversation as Record<string, unknown>).updatedAt
      h.clock.now = '2026-12-18T13:08:00'
      const renamed = await inject(h, 'PATCH', `/conversations/${id}`, { title: '  After  ' })
      expect(renamed).toMatchObject({ status: 200, json: { conversationId: id, title: 'After' } })
      expect(((await inject(h, 'GET', `/conversations/${id}`)).json.conversation as Record<string, unknown>).updatedAt).toBe(beforeUpdatedAt)
      expect(await inject(h, 'PATCH', `/conversations/${id}`, { archived: true })).toMatchObject({
        status: 200,
        json: { conversationId: id, archivedAt: h.clock.now },
      })
      const archivedAt = h.clock.now
      h.clock.now = '2026-12-18T13:09:00'
      expect(await inject(h, 'PATCH', `/conversations/${id}`, { archived: true })).toMatchObject({ status: 200, json: { conversationId: id, archivedAt } })
      expect(await inject(h, 'PATCH', `/conversations/${id}`, { archived: false })).toMatchObject({ status: 200, json: { conversationId: id } })
      expect(await inject(h, 'PATCH', `/conversations/${id}`, { archived: false })).toMatchObject({ status: 200, json: { conversationId: id } })
      h.store.createRun(ACTOR, { id: 'run_busy', conversationId: id, createdAt: T0 })
      expect(await inject(h, 'PATCH', `/conversations/${id}`, { archived: true })).toMatchObject({ status: 409, json: { error: 'conversation_busy' } })
      h.store.updateRunStatus(ACTOR, 'run_busy', { status: 'completed', at: T0, answer: 'done' })
      for (const [body, code] of [
        [{ title: '' }, 'invalid_title'],
        [{ unknown: true }, 'invalid_body'],
        [{ archived: 'yes' }, 'invalid_archived'],
      ] as const) {
        const response = await inject(h, 'PATCH', `/conversations/${id}`, body)
        expect(response).toMatchObject({ status: 400, json: { error: code } })
      }
      expect(await inject(h, 'GET', '/conversations?includeArchived=nope')).toMatchObject({ status: 400, json: { error: 'invalid_include_archived' } })
      await inject(h, 'PATCH', `/conversations/${id}`, { archived: true })
      expect(await inject(h, 'POST', '/runs', { input: 'blocked', conversationId: id }, 'key_archived')).toMatchObject({
        status: 409,
        json: { error: 'conversation_archived' },
      })
    } finally {
      await h.composed.close()
    }
  })

  it('does not write conversation titles, headers, bodies or SQL errors to the logger', async () => {
    const h = await harness('logger')
    try {
      const titleCanary = 'TITLE_CANARY_91f3'
      const bodyCanary = 'BODY_CANARY_7b2e'
      const authCanary = 'Bearer AUTH_CANARY_44aa'
      const created = await inject(h, 'POST', '/conversations', { title: titleCanary })
      const id = created.json.conversationId as string
      expect(
        (
          await h.composed.app.inject({
            method: 'PATCH',
            url: `/conversations/${id}`,
            headers: { 'content-type': 'application/json', authorization: authCanary },
            payload: JSON.stringify({ title: `${titleCanary}_next` }),
          })
        ).statusCode
      ).toBe(200)
      expect(
        (
          await h.composed.app.inject({
            method: 'POST',
            url: '/conversations',
            headers: { 'content-type': 'application/json', authorization: authCanary },
            payload: JSON.stringify({ title: titleCanary, [bodyCanary]: 'x' }),
          })
        ).statusCode
      ).toBe(400)
      expect(
        (
          await h.composed.app.inject({
            method: 'POST',
            url: '/conversations',
            headers: { 'content-type': 'application/json', authorization: authCanary },
            payload: `{"title":"${titleCanary}"`,
          })
        ).statusCode
      ).toBe(400)
      const logs = h.loggerLines.join('\n')
      expect(logs).not.toContain(titleCanary)
      expect(logs).not.toContain(bodyCanary)
      expect(logs).not.toContain(authCanary)
      expect(logs).not.toContain('SQLITE')
    } finally {
      await h.composed.close()
    }
  })

  it('rejects HTTP attempts to supply toolCallId and never persists a run', async () => {
    const h = await harness('forged-id')
    try {
      const conversationId = (await inject(h, 'POST', '/conversations', { title: 'Forged binding' })).json.conversationId as string
      const response = await inject(h, 'POST', '/runs', { input: 'Try to forge a toolCallId.', conversationId, toolCallId: 'tc_forged_from_http' })
      expect(response).toMatchObject({ status: 400, json: { error: 'invalid_input' } })
      const db = new DatabaseSync(h.path)
      try {
        expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as { count: number }).count).toBe(0)
        expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_operations').get() as { count: number }).count).toBe(0)
      } finally {
        db.close()
      }
      expect((await inject(h, 'GET', `/conversations/${conversationId}`)).json.conversation).not.toHaveProperty('activeRunId')
    } finally {
      await h.composed.close()
    }
  })
})

describe('queued keyed submissions', () => {
  it('requires an idempotency key for conversation-bound HTTP and internal submissions without writing', async () => {
    const h = await harness('required-key')
    try {
      const id = (await inject(h, 'POST', '/conversations', { title: 'Keyed only' })).json.conversationId as string
      for (const key of [undefined, '', '   ', 'k'.repeat(129), 'bad\u0001key']) {
        const response = await inject(h, 'POST', '/runs', { input: 'must not enter', conversationId: id }, key)
        expect(response, String(key)).toMatchObject({ status: 400, json: { error: 'invalid_idempotency_key' } })
      }
      const own = h.store.createConversation(OTHER_ACTOR, { id: 'conv_internal_key', title: 'Internal check', createdAt: T0 })
      let thrown: unknown
      try {
        h.composed.coordinator.submit({ identity: OTHER_IDENTITY, conversationId: own.id, text: 'must not enter either' })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toMatchObject({ code: 'invalid_idempotency_key' })
      const raw = new DatabaseSync(h.path)
      try {
        raw.exec('PRAGMA busy_timeout = 5000')
        for (const table of ['runtime_runs', 'runtime_run_submissions', 'runtime_session_entries']) {
          expect((raw.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c, table).toBe(0)
        }
      } finally {
        raw.close()
      }
      expect((await inject(h, 'GET', `/conversations/${id}`)).json.conversation).not.toHaveProperty('activeRunId')
    } finally {
      await h.composed.close()
    }
  })

  it('replays after terminal and archive states, rejects digest conflicts and isolates actors', async () => {
    const h = await harness('queued-replay')
    try {
      const conversationId = (await inject(h, 'POST', '/conversations', { title: 'Replay order' })).json.conversationId as string
      const body = { input: 'Replay this input.', conversationId }
      const first = await inject(h, 'POST', '/runs', body, 'key_replay_order')
      expect(first.status).toBe(202)
      const runId = first.json.runId as string
      await until(() => (h.store.getRun(ACTOR, runId).status === 'completed' ? true : undefined))
      expect((await inject(h, 'PATCH', `/conversations/${conversationId}`, { archived: true })).status).toBe(200)
      expect(await inject(h, 'POST', '/runs', body, 'key_replay_order')).toMatchObject({
        status: 202,
        json: { runId, conversationId, replayed: true },
      })
      expect(await inject(h, 'POST', '/runs', { input: 'Different body.', conversationId }, 'key_replay_order')).toMatchObject({
        status: 409,
        json: { error: 'idempotency_key_conflict' },
      })
      expect(await inject(h, 'POST', '/runs', { input: 'New archived input.', conversationId }, 'key_replay_new')).toMatchObject({
        status: 409,
        json: { error: 'conversation_archived' },
      })
      h.store.createConversation(OTHER_ACTOR, { id: 'conv_other', title: 'Other own', createdAt: T0 })
      const otherSameKey = h.composed.waits.submitRun(OTHER_IDENTITY, { input: 'Other actor same key.', conversationId: 'conv_other' }, 'key_replay_order')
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

  it('coalesces concurrent submissions with the same key into one durable run', async () => {
    const h = await harness('concurrent')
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

  it('includes input, routes and conversationId in the idempotency digest and keeps standalone unkeyed runs working', async () => {
    const h = await harness('digest')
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
        expect(response, label).toMatchObject({ status: 409, json: { error: 'idempotency_key_conflict' } })
      }
      const standalone = await inject(h, 'POST', '/runs', { input: 'Standalone without conversation.' })
      expect(standalone.status).toBe(202)
      const standaloneId = standalone.json.runId as string
      await until(() => (h.store.getRun(ACTOR, standaloneId).status === 'completed' ? true : undefined))
      const standaloneRun = h.store.getRun(ACTOR, standaloneId)
      expect(standaloneRun).toMatchObject({ id: standaloneId, status: 'completed', answer: 'Scripted answer.' })
      expect(standaloneRun).not.toHaveProperty('conversationId')
      const items = (await inject(h, 'GET', '/conversations')).json.items as Array<Record<string, unknown>>
      expect(items.map((item) => item.id).sort()).toEqual([a, b].sort())
      for (const item of items) expect(item).toMatchObject({ pendingApprovalCount: 0, pendingInputCount: 0, pendingWaitCount: 0 })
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
    const h = await harness('queued-cancel', streamFn)
    try {
      const id = (await inject(h, 'POST', '/conversations', { title: 'Queued cancel' })).json.conversationId as string
      const first = await inject(h, 'POST', '/runs', { input: 'First.', conversationId: id }, 'key_cancel_1')
      await firstStarted
      const firstRunId = first.json.runId as string
      const second = await inject(h, 'POST', '/runs', { input: 'Second.', conversationId: id }, 'key_cancel_2')
      expect(second.status).toBe(202)
      const secondRunId = second.json.runId as string
      const cancel = await inject(h, 'POST', `/runs/${secondRunId}/cancel`, {})
      expect(cancel).toMatchObject({ status: 202, json: { runId: secondRunId, accepted: true } })
      releaseFirst?.()
      await until(() => (h.store.getRun(ACTOR, firstRunId).status === 'completed' ? true : undefined))
      await until(() => (h.store.getRun(ACTOR, secondRunId).status === 'cancelled' ? true : undefined))
      expect(calls).toEqual([0])
      const entries = h.store.listConversationEntriesForActor(ACTOR, id, 0, 100).entries
      expect(entries.map((entry) => entry.runId)).toEqual([firstRunId, firstRunId])
      expect(h.store.getConversationDetail(ACTOR, id).conversation).not.toHaveProperty('activeRunId')
      expect(await inject(h, 'POST', `/runs/${secondRunId}/cancel`, {})).toMatchObject({ status: 409, json: { error: 'run_finished' } })
    } finally {
      releaseFirst?.()
      await h.composed.close()
    }
  })

  it('exposes a queued keyed run through detail, snapshot, submission replay and entry list endpoints and counts it in activeRunId and busy checks', async () => {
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
      const message = assistantMessage(model, [{ type: 'text', text: index === 0 ? 'First queued answer.' : 'Second queued answer.' }])
      stream.push({ type: 'start', partial: message })
      if (index === 0) {
        firstStartedResolve?.()
        void gate.then(() => stream.push({ type: 'done', reason: 'stop', message }))
      } else {
        stream.push({ type: 'done', reason: 'stop', message })
      }
      return stream
    }
    const h = await harness('queued-visible', streamFn)
    try {
      const conversationId = (await inject(h, 'POST', '/conversations', { title: 'Queue visible' })).json.conversationId as string
      const first = await inject(h, 'POST', '/runs', { input: 'First queued input.', conversationId }, 'key_visible_1')
      expect(first.status).toBe(202)
      const firstRunId = first.json.runId as string
      await firstStarted
      const body = { input: 'Second queued input.', conversationId }
      const second = await inject(h, 'POST', '/runs', body, 'key_visible_2')
      expect(second.status).toBe(202)
      const secondRunId = second.json.runId as string
      expect(secondRunId).not.toBe(firstRunId)
      expect(await inject(h, 'GET', `/runs/${secondRunId}`)).toMatchObject({
        status: 200,
        json: { id: secondRunId, conversationId, status: 'queued' },
      })
      expect(await inject(h, 'GET', `/runs/${secondRunId}/snapshot`)).toMatchObject({
        status: 200,
        json: { run: { id: secondRunId, conversationId, status: 'queued', lastEventSeq: 1 } },
      })
      expect(await inject(h, 'POST', '/runs', body, 'key_visible_2')).toMatchObject({
        status: 202,
        json: { runId: secondRunId, conversationId, replayed: true },
      })
      const n9 = await inject(h, 'GET', `/conversations/${conversationId}/entries`)
      expect(n9.status).toBe(200)
      expect((n9.json.entries as Array<{ kind: string }>).map((entry) => entry.kind)).toEqual(['user_input'])
      expect(((await inject(h, 'GET', `/conversations/${conversationId}`)).json.conversation as Record<string, unknown>).activeRunId).toBe(firstRunId)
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
})
