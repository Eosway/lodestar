import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableLifecycleGovernance, openSqliteStore, type LifecycleGovernedSqliteStore } from '@eosway/lodestar-persistence/sqlite'

import { bootstrap, type GovernedBootstrapDeps } from '../../support/integration/legacy-assembly/bootstrap.js'
import type { EnvSource } from '../../../src/env/index.js'
import type { GovernanceHost, OutboundAuthorizationInput } from '../../../src/identity.js'
import type { ServerLogger } from '../../../src/logging.js'
import { BASE_SYSTEM_PROMPT } from '../../../src/prompt.js'
import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

const piAgentCounts = vi.hoisted(() => ({ constructed: 0 }))
const lifecycleOpenState = vi.hoisted(() => ({ interceptors: [] as Array<(store: LifecycleGovernedSqliteStore) => void> }))
vi.mock('@eosway/lodestar-persistence/sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eosway/lodestar-persistence/sqlite')>()
  return {
    ...actual,
    openLifecycleGovernedSqliteStore(path: string) {
      const store = actual.openLifecycleGovernedSqliteStore(path)
      for (const intercept of lifecycleOpenState.interceptors) intercept(store)
      return store
    },
  }
})
vi.mock('@earendil-works/pi-agent-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-agent-core')>()
  class CountingAgent extends actual.Agent {
    constructor(...args: ConstructorParameters<typeof actual.Agent>) {
      super(...args)
      piAgentCounts.constructed += 1
    }
  }
  return { ...actual, Agent: CountingAgent }
})

const MODEL_ID = 'p02-45-loopback-model'
const BACKEND_SECRET = 'p02-45-backend-secret'
const MODEL_KEY = 'p02-45-model-key'
const USER_SENTINEL = 'P02_45_USER_SENTINEL_1a2b'
const PROOF_SENTINEL = 'P02_45_PROOF_SENTINEL_5c6d'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})
beforeEach(() => {
  piAgentCounts.constructed = 0
})

function installOpenInterceptor(intercept: (store: LifecycleGovernedSqliteStore) => void): () => void {
  lifecycleOpenState.interceptors.push(intercept)
  return () => {
    const index = lifecycleOpenState.interceptors.indexOf(intercept)
    if (index >= 0) lifecycleOpenState.interceptors.splice(index, 1)
  }
}

function prepareLifecycle(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-45-${prefix}-`))
  tempDirs.push(dir)
  const path = join(dir, 'runtime.db')
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
  return path
}

function readTool(): Record<string, unknown> {
  return {
    name: 'device.list',
    version: '0.1.0',
    title: 'Device list',
    description: 'List synthetic device records',
    kind: 'business.query',
    granularity: 'C1',
    domain: 'device',
    riskLevel: 'R0',
    executionPlane: 'backend',
    reversibility: 'reversible',
    permissions: ['device:read'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        current: { type: 'integer' },
        pageSize: { type: 'integer', minimum: 1 },
        sn: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['error'],
      properties: { error: { type: 'integer' }, result: { type: 'object' } },
    },
    timeoutMs: 5_000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true },
  }
}

function writeTool(): Record<string, unknown> {
  return {
    name: 'device.add',
    version: '0.1.0',
    title: 'Device add',
    description: 'Add a synthetic device record',
    kind: 'business.command',
    granularity: 'C2',
    domain: 'device',
    riskLevel: 'R2',
    executionPlane: 'backend',
    reversibility: 'compensatable',
    permissions: ['device:write'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sn', 'type', 'state', 'description'],
      properties: {
        sn: { type: 'string' },
        type: { type: 'integer' },
        state: { type: 'integer' },
        description: { type: 'string' },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['error'],
      properties: { error: { type: 'integer' }, msg: { type: 'string' } },
    },
    confirmation: { required: true, card: 'create', ttlSeconds: 120 },
    idempotency: { required: true, ttlSeconds: 86_400 },
    timeoutMs: 5_000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  }
}

function writeCapsetDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-p02-45-capset-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'tools'), { recursive: true })
  mkdirSync(join(dir, 'bindings'), { recursive: true })
  writeFileSync(
    join(dir, 'capset.json'),
    JSON.stringify({
      name,
      version: '0.1.0',
      requiresKernel: '>=0.0.0',
      description: 'P02-45 synthetic loopback capability set',
      sources: {
        deviceList: { method: 'GET', path: '/device', dataScope: 'global' },
        deviceAdd: { method: 'POST', path: '/device/add', dataScope: 'global' },
      },
      capabilities: { supported: ['device.list', 'device.add'] },
    }),
    'utf8'
  )
  writeFileSync(join(dir, 'tools', 'device.list.json'), JSON.stringify(readTool()), 'utf8')
  writeFileSync(join(dir, 'tools', 'device.add.json'), JSON.stringify(writeTool()), 'utf8')
  writeFileSync(
    join(dir, 'bindings', 'device.list.json'),
    JSON.stringify({
      tool: 'device.list',
      request: {
        type: 'http',
        method: 'GET',
        path: '/device',
        query: { current: '$.current', pageSize: '$.pageSize', sn: '$.sn' },
        successWhen: { path: '$.error', equals: 0 },
        extract: { items: '$.result.list', total: '$.result.pagination.total' },
      },
    }),
    'utf8'
  )
  writeFileSync(
    join(dir, 'bindings', 'device.add.json'),
    JSON.stringify({
      tool: 'device.add',
      request: {
        type: 'http',
        method: 'POST',
        path: '/device/add',
        body: { sn: '$.sn', type: '$.type', state: '$.state', description: '$.description' },
        successWhen: { path: '$.error', equals: 0 },
      },
      verify: {
        tool: 'device.list',
        args: { sn: '$.sn', current: 1, pageSize: 20 },
        expect: { path: '$.result.list[*].sn', notEmpty: true },
      },
    }),
    'utf8'
  )
  return dir
}

interface RecordedRequest {
  readonly method: string
  readonly url: string
  readonly headers: Record<string, string | string[] | undefined>
  readonly rawBody: string
  readonly body: unknown
}

interface LoopbackFixture {
  readonly baseUrl: string
  readonly requests: RecordedRequest[]
  close(): Promise<void>
}

async function startLoopbackServer(handler: (request: RecordedRequest, response: ServerResponse) => void | Promise<void>): Promise<LoopbackFixture> {
  const requests: RecordedRequest[] = []
  const port = await findSafeLoopbackPort()
  const server: ReturnType<typeof createHttpServer> = createHttpServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let body: unknown
    try {
      body = rawBody.length > 0 ? (JSON.parse(rawBody) as unknown) : undefined
    } catch {
      body = rawBody
    }
    const record: RecordedRequest = {
      method: request.method ?? '',
      url: request.url ?? '',
      headers: { ...request.headers },
      rawBody,
      body,
    }
    requests.push(record)
    await handler(record, response)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function writeSseChunk(response: ServerResponse, delta: Record<string, unknown>, finishReason: string | null): void {
  response.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-p02-45',
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model: MODEL_ID,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`
  )
}

function respondModelText(response: ServerResponse, text: string): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  writeSseChunk(response, { role: 'assistant', content: text }, null)
  writeSseChunk(response, {}, 'stop')
  response.write('data: [DONE]\n\n')
  response.end()
}

function respondModelToolCalls(
  response: ServerResponse,
  calls: ReadonlyArray<{ readonly id: string; readonly toolName: string; readonly args: Record<string, unknown> }>,
  finishReason: 'tool_calls' | 'length' = 'tool_calls'
): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  writeSseChunk(
    response,
    {
      role: 'assistant',
      tool_calls: calls.map((call, index) => ({
        index,
        id: call.id,
        type: 'function',
        function: { name: call.toolName, arguments: JSON.stringify(call.args) },
      })),
    },
    null
  )
  writeSseChunk(response, {}, finishReason)
  response.write('data: [DONE]\n\n')
  response.end()
}

function respondModelToolCall(response: ServerResponse, toolName: string, args: Record<string, unknown>): void {
  respondModelToolCalls(response, [{ id: 'call_p02_45_1', toolName, args }])
}

function hasToolResult(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false
  const messages = (body as { readonly messages?: unknown }).messages
  if (!Array.isArray(messages)) return false
  return messages.some((message) => {
    if (typeof message !== 'object' || message === null) return false
    const role = (message as { readonly role?: unknown }).role
    return role === 'tool' || role === 'toolResult'
  })
}

function defaultBackendHandler(): (request: RecordedRequest, response: ServerResponse) => void {
  return (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/api/device') {
      const sn = url.searchParams.get('sn') ?? 'SN-1'
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 0, result: { list: [{ sn }], pagination: { total: 1 } } }))
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/device/add') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 0 }))
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 1 }))
  }
}

interface HostFixture {
  readonly host: GovernanceHost
  setModelAllowed(allowed: boolean): void
}

function makeHost(
  options: { readonly outboundAuthorization?: (input: OutboundAuthorizationInput) => string | undefined; readonly now?: () => number } = {}
): HostFixture {
  const now = options.now ?? (() => 1_700_000_000_000)
  let modelAllowed = true
  const calls: Array<{ readonly action: string; readonly purpose: string; readonly target: string }> = []
  return {
    setModelAllowed(allowed) {
      modelAllowed = allowed
    },
    host: {
      ...(options.outboundAuthorization === undefined ? {} : { outboundAuthorization: options.outboundAuthorization }),
      authority: {
        async authorize(request) {
          calls.push({ action: request.action, purpose: request.purpose, target: request.target })
          if (request.purpose === 'model' && !modelAllowed) return { outcome: 'denied', reason: 'host-denied' }
          return {
            outcome: 'granted',
            scope: request.scope,
            validUntil: now() + 60_000,
            proofRef: `${PROOF_SENTINEL}_${request.purpose}_${calls.length}`,
            fieldScope: request.fieldScope,
          }
        },
      },
      clock: { now },
      async resolveTrustedRequest(request: FastifyRequest) {
        const subject = request.headers['x-test-subject']
        const domain = request.headers['x-test-domain']
        if (typeof subject !== 'string' || typeof domain !== 'string') return { kind: 'identity-error', code: 'missing_identity' }
        return {
          kind: 'trusted',
          context: {
            scope: { subjectId: subject, domainId: domain },
            authorizationRef: 'p02-45-ref',
            isCurrent: () => true,
          },
        }
      },
      observeInvalidation() {
        return () => {}
      },
    },
  }
}

function headers(): Record<string, string> {
  return {
    'x-test-subject': 'actor_p02_45',
    'x-test-domain': 'domain_p02_45',
    'content-type': 'application/json',
    authorization: 'Bearer client-token',
  }
}

function baseEnv(modelUrl: string, backendUrl: string, capsetDir: string, databasePath: string, overrides: EnvSource = {}): EnvSource {
  return {
    BACKEND_BASE_URL: `${backendUrl}/api`,
    BACKEND_AUTHORIZATION: `Bearer ${BACKEND_SECRET}`,
    CAPSET_DIR: capsetDir,
    MODEL_BASE_URL: `${modelUrl}/v1`,
    MODEL_API_KEY: MODEL_KEY,
    MODEL_ID,
    LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
    LODESTAR_SCOPE_POLICY: 'off',
    LODESTAR_WRITE_TOOLS: 'on',
    IDENTITY_MODE: 'dev',
    ACTOR_ID: 'actor-dev',
    LODESTAR_DB_PATH: databasePath,
    LODESTAR_APPROVAL_SWEEP_MS: '1000',
    LODESTAR_RUNTIME_MODE: 'governed',
    ...overrides,
  }
}

function makeGovernedDeps(host: GovernanceHost): GovernedBootstrapDeps {
  return {
    governed: { governanceHost: host },
    logger: {
      level: 'silent',
      trace() {},
      debug() {},
      info() {},
      warn() {},
      error() {},
      fatal() {},
      silent() {},
      child() {
        return this
      },
    } as unknown as ServerLogger,
    signals: false,
    listen: async (app) => app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' }),
  } as GovernedBootstrapDeps
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error('condition timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function createRun(address: string, key: string): Promise<string> {
  const created = await fetch(`${address}/runs`, {
    method: 'POST',
    headers: { ...headers(), 'idempotency-key': key },
    body: JSON.stringify({ input: USER_SENTINEL }),
  })
  expect(created.status).toBe(202)
  return ((await created.json()) as { readonly runId: string }).runId
}

async function waitSnapshotAsync(
  address: string,
  runId: string,
  predicate: (snapshot: Record<string, unknown>) => boolean,
  timeoutMs = 15_000
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers: headers() })
    if (response.status === 200) {
      const snapshot = (await response.json()) as Record<string, unknown>
      if (predicate(snapshot)) return snapshot
    }
    if (Date.now() >= deadline) throw new Error('snapshot condition timed out')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function sessionEntries(
  path: string,
  runId: string
): Array<{ readonly id: string; readonly seq: number; readonly kind: string; readonly text: string | null }> {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db
      .prepare(
        `SELECT id, seq, kind, COALESCE(user_text, assistant_text, tool_text, '') AS text
         FROM runtime_session_entries WHERE run_id = ? ORDER BY seq ASC`
      )
      .all(runId) as unknown as Array<{ readonly id: string; readonly seq: number; readonly kind: string; readonly text: string | null }>
  } finally {
    db.close()
  }
}

function countSessionEntries(path: string, runId: string, kind: string): number {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return Number(
      (db.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = ?').get(runId, kind) as { readonly count: number }).count
    )
  } finally {
    db.close()
  }
}

function eventCount(path: string, runId: string): number {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId) as { readonly count: number }).count)
  } finally {
    db.close()
  }
}

function tableCount(path: string, table: string, runId: string): number {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return Number((db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE run_id = ?`).get(runId) as { readonly count: number }).count)
  } finally {
    db.close()
  }
}

function runRow(
  path: string,
  runId: string
):
  | { readonly status: string; readonly failure_code: string | null; readonly failure_message: string | null; readonly failure_retryable: number | null }
  | undefined {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare('SELECT status, failure_code, failure_message, failure_retryable FROM runtime_runs WHERE id = ?').get(runId) as
      | { readonly status: string; readonly failure_code: string | null; readonly failure_message: string | null; readonly failure_retryable: number | null }
      | undefined
  } finally {
    db.close()
  }
}

function terminalRows(path: string, runId: string): Array<{ readonly outcome: string }> {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare('SELECT outcome FROM runtime_lifecycle_terminals WHERE run_id = ?').all(runId) as unknown as Array<{ readonly outcome: string }>
  } finally {
    db.close()
  }
}

function parseSseFrames(text: string): Array<{ readonly id?: number; readonly event?: string; readonly data?: unknown }> {
  const frames: Array<{ readonly id?: number; readonly event?: string; readonly data?: unknown }> = []
  for (const block of text.split('\n\n')) {
    let id: number | undefined
    let event: string | undefined
    let data: unknown
    let hasData = false
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) id = Number(line.slice(4))
      else if (line.startsWith('event: ')) event = line.slice(7)
      else if (line.startsWith('data: ')) {
        hasData = true
        try {
          data = JSON.parse(line.slice(6)) as unknown
        } catch {
          data = line.slice(6)
        }
      }
    }
    if (hasData) frames.push({ ...(id === undefined || Number.isNaN(id) ? {} : { id }), ...(event === undefined ? {} : { event }), data })
  }
  return frames
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (text: string) => boolean, timeoutMs: number): Promise<string> {
  const decoder = new TextDecoder()
  let text = ''
  const deadline = Date.now() + timeoutMs
  while (!predicate(text)) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`stream read timed out; got ${text.slice(0, 500)}`)
    const chunk = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('read timeout')), remaining))])
    if (chunk.done) break
    text += decoder.decode(chunk.value, { stream: true })
  }
  return text
}

function installCommitAbortTrigger(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec(
      `CREATE TRIGGER p02_45_commit_abort BEFORE INSERT ON runtime_session_entries ` +
        `WHEN NEW.kind = 'assistant_message' BEGIN SELECT RAISE(ABORT, 'p02-45 commit fault'); END`
    )
  } finally {
    db.close()
  }
}

function dropCommitAbortTrigger(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec('DROP TRIGGER IF EXISTS p02_45_commit_abort')
  } finally {
    db.close()
  }
}

function assistantCalls(path: string, runId: string): Array<{ readonly operationId?: string; readonly toolCallId?: string; readonly toolName?: string }> {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const rows = db
      .prepare("SELECT assistant_tool_calls FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message' ORDER BY seq ASC")
      .all(runId) as unknown as Array<{ readonly assistant_tool_calls: string | null }>
    return rows.flatMap((row) => {
      if (row.assistant_tool_calls === null) return []
      try {
        return JSON.parse(row.assistant_tool_calls) as Array<{ readonly operationId?: string; readonly toolCallId?: string; readonly toolName?: string }>
      } catch {
        return []
      }
    })
  } finally {
    db.close()
  }
}

function toolResults(path: string, runId: string): Array<{ readonly operationId: string | null; readonly text: string }> {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db
      .prepare(
        "SELECT tool_operation_id AS operationId, COALESCE(tool_text, '') AS text FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'"
      )
      .all(runId) as unknown as Array<{ readonly operationId: string | null; readonly text: string }>
  } finally {
    db.close()
  }
}

function firstWait(address: string, runId: string): Promise<{ readonly id: string; readonly kind: string }> {
  return waitForAsync(async () => {
    const response = await fetch(`${address}/runs/${runId}/waits`, { headers: headers() })
    if (response.status !== 200) return undefined
    const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
    return body.waits.length === 1 ? body.waits[0] : undefined
  })
}

async function waitForAsync<T>(read: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error('condition timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function approveWait(address: string, runId: string, waitId: string): Promise<void> {
  const decision = await fetch(`${address}/runs/${runId}/waits/${waitId}/decision`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ decision: 'approve' }),
  })
  expect([200, 201]).toContain(decision.status)
}

describe('P02-45 ordinary Pi continuation in normal governed assembly', () => {
  it('runs two turns in one real Pi session, commits before the second request, and replays SSE by cursor', async () => {
    const path = prepareLifecycle('two-turn')
    const capsetDir = writeCapsetDir('p02-45-two-turn')
    let now = Date.parse('2026-12-15T15:59:59.000Z')
    const handleBackend = defaultBackendHandler()
    const backend = await startLoopbackServer((request, response) => {
      now += 1_000
      handleBackend(request, response)
    })
    let runId = ''
    let secondBody: unknown
    let entriesAtSecond: ReturnType<typeof sessionEntries> = []
    let secondEntered = false
    let releaseSecond!: () => void
    const secondHold = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    const model = await startLoopbackServer(async (request, response) => {
      if (hasToolResult(request.body)) {
        secondBody = request.body
        entriesAtSecond = sessionEntries(path, runId)
        secondEntered = true
        await secondHold
        respondModelText(response, 'P02-45 two-turn final answer')
        return
      }
      respondModelToolCall(response, 'device.list', { current: 1, pageSize: 10, sn: 'SN-1' })
    })
    const host = makeHost({ now: () => now })
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      runId = await createRun(booted.address, 'p02-45-two-turn-key')
      await waitFor(() => (secondEntered ? true : undefined), 10_000)
      expect(model.requests).toHaveLength(2)
      expect(
        model.requests.map((request) => {
          const body = request.body as { readonly messages?: readonly { readonly role?: unknown; readonly content?: unknown }[] }
          return (Array.isArray(body.messages) ? body.messages : [])
            .filter((message) => message.role === 'system' || message.role === 'developer')
            .map((message) => ({ role: message.role, content: message.content }))
        })
      ).toEqual([
        [
          {
            role: expect.stringMatching(/^(?:system|developer)$/),
            content: `当前时间：2026-12-15 23:59:59（Asia/Shanghai, UTC+08:00）\n${BASE_SYSTEM_PROMPT}`,
          },
        ],
        [
          {
            role: expect.stringMatching(/^(?:system|developer)$/),
            content: `当前时间：2026-12-16 00:00:00（Asia/Shanghai, UTC+08:00）\n${BASE_SYSTEM_PROMPT}`,
          },
        ],
      ])
      expect(backend.requests.filter((request) => request.method === 'GET' && request.url.startsWith('/api/device'))).toHaveLength(1)
      expect(entriesAtSecond.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result'])
      expect(JSON.stringify(secondBody)).toContain('SN-1')
      expect(JSON.stringify(secondBody)).not.toContain('host_wait_required')
      expect(JSON.stringify(secondBody)).not.toContain('host_plan_missing')

      const controller = new AbortController()
      const live = await fetch(`${booted.address}/runs/${runId}/events?after=0`, { headers: headers(), signal: controller.signal })
      expect(live.status).toBe(200)
      expect(live.headers.get('content-type') ?? '').toContain('text/event-stream')
      const liveReader = live.body!.getReader()
      const liveText = await readUntil(liveReader, (text) => text.includes('stream-ready'), 5_000)
      const liveFrames = parseSseFrames(liveText).filter((frame) => frame.id !== undefined)
      expect(liveFrames.length).toBeGreaterThan(0)
      const cursor = Math.max(...liveFrames.map((frame) => frame.id!))
      controller.abort()
      await liveReader.cancel().catch(() => {})

      releaseSecond()
      const snapshot = await waitSnapshotAsync(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'completed')
      expect((snapshot.run as { readonly status: string }).status).toBe('completed')
      expect(model.requests).toHaveLength(2)
      expect(piAgentCounts.constructed).toBe(1)
      expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      expect(countSessionEntries(path, runId, 'tool_result')).toBe(1)
      expect(toolResults(path, runId)).toHaveLength(1)
      const calls = assistantCalls(path, runId)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.toolCallId).toMatch(/^tc_/)
      expect(calls[0]?.toolName).toBe('device.list')
      expect(toolResults(path, runId)[0]?.operationId).toBe(calls[0]?.operationId)

      const reconnectController = new AbortController()
      const reconnect = await fetch(`${booted.address}/runs/${runId}/events?after=0`, {
        headers: { ...headers(), 'last-event-id': String(cursor) },
        signal: reconnectController.signal,
      })
      expect(reconnect.status).toBe(200)
      const reconnectReader = reconnect.body!.getReader()
      const reconnectText = await readUntil(reconnectReader, (text) => text.includes('stream-ready') && text.includes('run.finished'), 5_000)
      const reconnectFrames = parseSseFrames(reconnectText).filter((frame) => frame.id !== undefined)
      const reconnectIds = reconnectFrames.map((frame) => frame.id!)
      expect(reconnectIds[0]).toBe(cursor + 1)
      expect(reconnectIds).toEqual(reconnectIds.map((id, index) => (index === 0 ? cursor + 1 : id === reconnectIds[index - 1]! + 1 ? id : -1)))
      expect(new Set(reconnectIds).size).toBe(reconnectIds.length)
      expect(reconnectIds[reconnectIds.length - 1]).toBeLessThanOrEqual(eventCount(path, runId))
      expect(reconnectText).toContain('P02-45 two-turn final answer')
      reconnectController.abort()
      await reconnectReader.cancel().catch(() => {})
    } finally {
      releaseSecond()
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('stops without a second model request when the turn commit rolls back in real SQLite', async () => {
    const path = prepareLifecycle('rollback')
    const capsetDir = writeCapsetDir('p02-45-rollback')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer((request, response) => {
      if (hasToolResult(request.body)) {
        respondModelText(response, 'P02-45 should not reach second answer')
        return
      }
      respondModelToolCall(response, 'device.list', { current: 1, pageSize: 10, sn: 'SN-1' })
    })
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      installCommitAbortTrigger(path)
      const runId = await createRun(booted.address, 'p02-45-rollback-key')
      await waitFor(() => (model.requests.length === 1 ? true : undefined), 10_000)
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(model.requests).toHaveLength(1)
      expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual(['user_input'])
      expect(countSessionEntries(path, runId, 'assistant_message')).toBe(0)
      expect(countSessionEntries(path, runId, 'tool_result')).toBe(0)
      expect(backend.requests.filter((request) => request.method === 'GET' && request.url.startsWith('/api/device'))).toHaveLength(1)
    } finally {
      dropCommitAbortTrigger(path)
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('hands a confirmation Wait back with zero outbound and continues through the same Run after approval', async () => {
    const path = prepareLifecycle('wait-continue')
    const capsetDir = writeCapsetDir('p02-45-wait-continue')
    const backend = await startLoopbackServer(defaultBackendHandler())
    let secondBody: unknown
    const model = await startLoopbackServer((request, response) => {
      if (hasToolResult(request.body)) {
        secondBody = request.body
        respondModelText(response, 'P02-45 wait continuation answer')
        return
      }
      respondModelToolCall(response, 'device.add', { sn: 'SN-9', type: 1, state: 1, description: 'loopback device' })
    })
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-45-wait-continue-key')
      const wait = await firstWait(booted.address, runId)
      expect(wait.kind).toBe('approval')
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toHaveLength(0)
      expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual(['user_input'])
      await approveWait(booted.address, runId, wait.id)
      await waitFor(() => (backend.requests.some((request) => request.method === 'POST') ? true : undefined), 10_000)
      const snapshot = await waitSnapshotAsync(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'completed')
      expect((snapshot.run as { readonly status: string }).status).toBe('completed')
      expect(model.requests).toHaveLength(2)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(JSON.stringify(secondBody)).toContain('SN-9')
      expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('reopens after a Wait without resending the model request or write and completes through recovery', async () => {
    const path = prepareLifecycle('reopen')
    const capsetDir = writeCapsetDir('p02-45-reopen')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer((request, response) => {
      if (hasToolResult(request.body)) {
        respondModelText(response, 'P02-45 reopened recovery answer')
        return
      }
      respondModelToolCall(response, 'device.add', { sn: 'SN-9', type: 1, state: 1, description: 'loopback device' })
    })
    const host = makeHost()
    const deps = makeGovernedDeps(host.host)
    const first = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), deps)
    let second: Awaited<ReturnType<typeof bootstrap>> | undefined
    try {
      const runId = await createRun(first.address, 'p02-45-reopen-key')
      const wait = await firstWait(first.address, runId)
      expect(wait.kind).toBe('approval')
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toHaveLength(0)
      const beforeClose = sessionEntries(path, runId)
      expect(beforeClose.map((entry) => entry.kind)).toEqual(['user_input'])
      await first.close()
      second = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), deps)
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toHaveLength(0)
      await approveWait(second.address, runId, wait.id)
      await waitFor(() => (backend.requests.some((request) => request.method === 'POST') ? true : undefined), 10_000)
      const snapshot = await waitSnapshotAsync(second.address, runId, (value) => (value.run as { readonly status?: string }).status === 'completed')
      expect((snapshot.run as { readonly status: string }).status).toBe('completed')
      expect(model.requests).toHaveLength(2)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      const after = sessionEntries(path, runId)
      expect(after.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      expect(after[0]?.id).toBe(beforeClose[0]?.id)
      expect(countSessionEntries(path, runId, 'assistant_message')).toBe(2)
      expect(countSessionEntries(path, runId, 'tool_result')).toBe(1)
    } finally {
      if (second !== undefined) await second.close()
      else await first.close().catch(() => {})
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('cancels an in-flight model turn with zero second request and zero tool outbound', async () => {
    const path = prepareLifecycle('cancel')
    const capsetDir = writeCapsetDir('p02-45-cancel')
    const backend = await startLoopbackServer(defaultBackendHandler())
    let releaseFirst!: () => void
    const holdFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const model = await startLoopbackServer(async (request, response) => {
      if (hasToolResult(request.body)) {
        respondModelText(response, 'P02-45 should not reach second answer')
        return
      }
      await holdFirst
      respondModelToolCall(response, 'device.list', { current: 1, pageSize: 10, sn: 'SN-1' })
    })
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-45-cancel-key')
      await waitFor(() => (model.requests.length === 1 ? true : undefined), 10_000)
      const cancelled = await fetch(`${booted.address}/runs/${runId}/cancel`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({}),
      })
      expect([200, 202]).toContain(cancelled.status)
      releaseFirst()
      const snapshot = await waitSnapshotAsync(booted.address, runId, (value) => {
        const status = (value.run as { readonly status?: string }).status
        return status === 'cancelled' || status === 'failed' || status === 'completed'
      })
      expect((snapshot.run as { readonly status: string }).status).toBe('cancelled')
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toHaveLength(0)
      expect(countSessionEntries(path, runId, 'tool_result')).toBe(0)
    } finally {
      releaseFirst()
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('rejects duplicate Pi tool call ids before handoff even when both arguments are valid', async () => {
    const path = prepareLifecycle('duplicate-valid')
    const capsetDir = writeCapsetDir('p02-45-duplicate-valid')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer((request, response) => {
      if (hasToolResult(request.body)) {
        respondModelText(response, 'P02-45 should not reach second answer')
        return
      }
      respondModelToolCalls(response, [
        { id: 'dup_same', toolName: 'device.list', args: { current: 1, pageSize: 10, sn: 'SN-1' } },
        { id: 'dup_same', toolName: 'device.list', args: { current: 1, pageSize: 10, sn: 'SN-2' } },
      ])
    })
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-45-duplicate-valid-key')
      const snapshot = await waitSnapshotAsync(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'failed')
      expect((snapshot.run as { readonly status: string }).status).toBe('failed')
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toHaveLength(0)
      expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual(['user_input'])
      expect(tableCount(path, 'runtime_operations', runId)).toBe(0)
      expect(tableCount(path, 'runtime_lifecycle_calls', runId)).toBe(0)
      expect(terminalRows(path, runId)).toHaveLength(1)
      expect(runRow(path, runId)).toMatchObject({
        status: 'failed',
        failure_code: 'INTERNAL',
        failure_message: 'Invalid model tool proposal.',
        failure_retryable: 0,
      })
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('rejects same-id mixed valid/invalid batches in either order as invalid-proposal', async () => {
    for (const order of ['valid-first', 'invalid-first'] as const) {
      const path = prepareLifecycle(`duplicate-mixed-${order}`)
      const capsetDir = writeCapsetDir(`p02-45-duplicate-mixed-${order}`)
      const backend = await startLoopbackServer(defaultBackendHandler())
      const valid = { id: 'dup_mixed', toolName: 'device.list', args: { current: 1, pageSize: 10, sn: 'SN-1' } }
      const invalid = { id: 'dup_mixed', toolName: 'device.list', args: { current: 1, pageSize: -1, sn: 'SN-2' } }
      const model = await startLoopbackServer((request, response) => {
        if (hasToolResult(request.body)) {
          respondModelText(response, 'P02-45 should not reach second answer')
          return
        }
        respondModelToolCalls(response, order === 'valid-first' ? [valid, invalid] : [invalid, valid])
      })
      const host = makeHost()
      const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
      try {
        const runId = await createRun(booted.address, `p02-45-duplicate-mixed-${order}-key`)
        const snapshot = await waitSnapshotAsync(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'failed')
        expect((snapshot.run as { readonly status: string }).status).toBe('failed')
        await new Promise((resolve) => setTimeout(resolve, 150))
        expect(model.requests).toHaveLength(1)
        expect(backend.requests).toHaveLength(0)
        expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual(['user_input'])
        expect(tableCount(path, 'runtime_operations', runId)).toBe(0)
        expect(tableCount(path, 'runtime_lifecycle_calls', runId)).toBe(0)
        expect(terminalRows(path, runId)).toHaveLength(1)
        expect(runRow(path, runId)).toMatchObject({
          status: 'failed',
          failure_code: 'INTERNAL',
          failure_message: 'Invalid model tool proposal.',
          failure_retryable: 0,
        })
      } finally {
        await booted.close()
        await model.close()
        await backend.close()
      }
    }
  }, 30_000)

  it('hands off and commits two different-id valid calls as a paired batch', async () => {
    const path = prepareLifecycle('multi-valid')
    const capsetDir = writeCapsetDir('p02-45-multi-valid')
    const backend = await startLoopbackServer(defaultBackendHandler())
    let secondBody: unknown
    const model = await startLoopbackServer((request, response) => {
      if (hasToolResult(request.body)) {
        secondBody = request.body
        respondModelText(response, 'P02-45 multi-call final answer')
        return
      }
      respondModelToolCalls(response, [
        { id: 'call_a', toolName: 'device.list', args: { current: 1, pageSize: 10, sn: 'SN-1' } },
        { id: 'call_b', toolName: 'device.list', args: { current: 1, pageSize: 10, sn: 'SN-2' } },
      ])
    })
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-45-multi-valid-key')
      const snapshot = await waitSnapshotAsync(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'completed')
      expect((snapshot.run as { readonly status: string }).status).toBe('completed')
      expect(model.requests).toHaveLength(2)
      expect(backend.requests.filter((request) => request.method === 'GET' && request.url.startsWith('/api/device'))).toHaveLength(2)
      expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual([
        'user_input',
        'assistant_message',
        'tool_result',
        'tool_result',
        'assistant_message',
      ])
      expect(tableCount(path, 'runtime_operations', runId)).toBe(2)
      expect(tableCount(path, 'runtime_lifecycle_calls', runId)).toBe(2)
      const calls = assistantCalls(path, runId)
      expect(calls).toHaveLength(2)
      expect(new Set(calls.map((call) => call.toolCallId)).size).toBe(2)
      expect(calls[0]?.toolCallId).not.toBe(calls[1]?.toolCallId)
      const results = toolResults(path, runId)
      expect(results).toHaveLength(2)
      expect(results.map((result) => result.operationId).sort()).toEqual(calls.map((call) => call.operationId).sort())
      expect(JSON.stringify(secondBody)).toContain('SN-1')
      expect(JSON.stringify(secondBody)).toContain('SN-2')
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('rejects a mixed valid/invalid Pi batch as invalid-proposal with zero plan, dispatch or business HTTP', async () => {
    const path = prepareLifecycle('pi-rejected')
    const capsetDir = writeCapsetDir('p02-45-pi-rejected')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer((request, response) => {
      if (hasToolResult(request.body)) {
        respondModelText(response, 'P02-45 should not reach second answer')
        return
      }
      respondModelToolCalls(response, [
        { id: 'call_valid', toolName: 'device.list', args: { current: 1, pageSize: 10, sn: 'SN-1' } },
        { id: 'call_invalid', toolName: 'device.list', args: { current: 1, pageSize: -1, sn: 'SN-1' } },
      ])
    })
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-45-pi-rejected-key')
      const snapshot = await waitSnapshotAsync(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'failed')
      expect((snapshot.run as { readonly status: string }).status).toBe('failed')
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toHaveLength(0)
      expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual(['user_input'])
      expect(tableCount(path, 'runtime_operations', runId)).toBe(0)
      expect(tableCount(path, 'runtime_lifecycle_calls', runId)).toBe(0)
      expect(terminalRows(path, runId)).toHaveLength(1)
      expect(runRow(path, runId)).toMatchObject({
        status: 'failed',
        failure_code: 'INTERNAL',
        failure_message: 'Invalid model tool proposal.',
        failure_retryable: 0,
      })
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('stops a length-truncated tool response with CONTEXT_OVERFLOW and zero plan, dispatch or second request', async () => {
    const path = prepareLifecycle('length')
    const capsetDir = writeCapsetDir('p02-45-length')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer((request, response) => {
      if (hasToolResult(request.body)) {
        respondModelText(response, 'P02-45 should not reach second answer')
        return
      }
      respondModelToolCalls(response, [{ id: 'call_truncated', toolName: 'device.list', args: { current: 1, pageSize: 10, sn: 'SN-1' } }], 'length')
    })
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-45-length-key')
      const snapshot = await waitSnapshotAsync(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'failed')
      expect((snapshot.run as { readonly status: string }).status).toBe('failed')
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toHaveLength(0)
      expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual(['user_input'])
      expect(tableCount(path, 'runtime_operations', runId)).toBe(0)
      expect(tableCount(path, 'runtime_lifecycle_calls', runId)).toBe(0)
      expect(terminalRows(path, runId)).toHaveLength(1)
      expect(runRow(path, runId)).toMatchObject({
        status: 'failed',
        failure_code: 'CONTEXT_OVERFLOW',
        failure_message: 'Model output exceeded the limit.',
        failure_retryable: 0,
      })
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('cancels while control holds the plan/commit gate after a tool proposal with zero continuation and one terminal', async () => {
    const path = prepareLifecycle('cancel-gate')
    const capsetDir = writeCapsetDir('p02-45-cancel-gate')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer((request, response) => {
      if (hasToolResult(request.body)) {
        respondModelText(response, 'P02-45 should not reach second answer')
        return
      }
      respondModelToolCall(response, 'device.list', { current: 1, pageSize: 10, sn: 'SN-1' })
    })
    let enteredGate!: () => void
    let releaseGate!: () => void
    const gateEntered = new Promise<void>((resolve) => {
      enteredGate = resolve
    })
    const gateRelease = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    const restoreGate = installOpenInterceptor((store) => {
      const raw = store.lifecycle as unknown as Record<string, unknown>
      const original = raw.recordBatchPlan as (...args: unknown[]) => Promise<unknown>
      raw.recordBatchPlan = async (...args: unknown[]) => {
        enteredGate()
        await gateRelease
        return original(...args)
      }
    })
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-45-cancel-gate-key')
      await gateEntered
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toHaveLength(0)
      const cancelled = await fetch(`${booted.address}/runs/${runId}/cancel`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({}),
      })
      expect([200, 202]).toContain(cancelled.status)
      expect(runRow(path, runId)?.status).toBe('cancelled')
      expect(terminalRows(path, runId)).toHaveLength(1)
      releaseGate()
      const snapshot = await waitSnapshotAsync(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'cancelled')
      expect((snapshot.run as { readonly status: string }).status).toBe('cancelled')
      await new Promise((resolve) => setTimeout(resolve, 250))
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toHaveLength(0)
      expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual(['user_input'])
      expect(tableCount(path, 'runtime_operations', runId)).toBe(0)
      expect(terminalRows(path, runId)).toHaveLength(1)
      expect(terminalRows(path, runId)[0]?.outcome).toBe('cancelled')
    } finally {
      releaseGate()
      restoreGate()
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('stops ordinary continuation with zero second model request when model authority is lost after the tool turn', async () => {
    const path = prepareLifecycle('authority-loss')
    const capsetDir = writeCapsetDir('p02-45-authority-loss')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const host = makeHost()
    const model = await startLoopbackServer((request, response) => {
      if (hasToolResult(request.body)) {
        respondModelText(response, 'P02-45 should not reach second answer')
        return
      }
      respondModelToolCall(response, 'device.list', { current: 1, pageSize: 10, sn: 'SN-1' })
      host.setModelAllowed(false)
    })
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-45-authority-loss-key')
      await waitFor(() => (backend.requests.some((request) => request.method === 'GET') ? true : undefined), 10_000)
      const snapshot = await waitSnapshotAsync(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'waiting')
      expect((snapshot.run as { readonly status: string }).status).toBe('waiting')
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(model.requests).toHaveLength(1)
      expect(sessionEntries(path, runId).map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result'])
      expect(countSessionEntries(path, runId, 'tool_result')).toBe(1)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)
})
