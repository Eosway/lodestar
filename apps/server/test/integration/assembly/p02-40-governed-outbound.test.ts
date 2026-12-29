import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { enableLifecycleGovernance, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'
import type { TrustedScope } from '@eosway/lodestar-control'

import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'

import { bootstrap, type GovernedBootstrapDeps } from '../../support/integration/legacy-assembly/bootstrap.js'
import { createCapsetTooling } from '../../../src/assembly/capset-resolver.js'
import { createGovernedLifecycleRuntime } from '../../../src/assembly/governance.js'
import type { EnvSource } from '../../../src/env/index.js'
import type { GovernanceHost, OutboundAuthorizationInput } from '../../../src/identity.js'
import type { ServerLogger } from '../../../src/logging.js'
import { loadSchemas } from '../../../src/schemas.js'
import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

const MODEL_ID = 'p02-40-loopback-model'
const BACKEND_SECRET = 'p02-40-backend-secret'
const MODEL_KEY = 'p02-40-model-key'
const PROOF_SENTINEL = 'P02_40_PROOF_SENTINEL_4d1a'
const USER_SENTINEL = 'P02_40_USER_SENTINEL_7c2b'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function prepareLifecycle(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-40-${prefix}-`))
  tempDirs.push(dir)
  const path = join(dir, 'runtime.db')
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
  return path
}

function capsetManifest(name: string): Record<string, unknown> {
  return {
    name,
    version: '0.1.0',
    requiresKernel: '>=0.0.0',
    description: 'P02-40 synthetic loopback capability set',
    sources: {
      deviceList: { method: 'GET', path: '/device', dataScope: 'global' },
      deviceAdd: { method: 'POST', path: '/device/add', dataScope: 'global' },
    },
    capabilities: { supported: ['device.list', 'device.add'] },
  }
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
        pageSize: { type: 'integer' },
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
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-p02-40-capset-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'tools'), { recursive: true })
  mkdirSync(join(dir, 'bindings'), { recursive: true })
  writeFileSync(join(dir, 'capset.json'), JSON.stringify(capsetManifest(name)), 'utf8')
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
  setHandler(handler: ((request: RecordedRequest, response: ServerResponse) => void) | undefined): void
  close(): Promise<void>
}

async function startLoopbackServer(handler: (request: RecordedRequest, response: ServerResponse) => void): Promise<LoopbackFixture> {
  const requests: RecordedRequest[] = []
  let current = handler
  const port = await findSafeLoopbackPort()
  const server: Server = createHttpServer(async (request: IncomingMessage, response: ServerResponse) => {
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
    current(record, response)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    setHandler(next) {
      if (next !== undefined) current = next
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function writeSseChunk(response: ServerResponse, delta: Record<string, unknown>, finishReason: string | null): void {
  response.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-p02-40',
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

function respondModelToolCall(response: ServerResponse, toolName: string, args: Record<string, unknown>): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  writeSseChunk(
    response,
    {
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: 'call_p02_40_1',
          type: 'function',
          function: { name: toolName, arguments: JSON.stringify(args) },
        },
      ],
    },
    null
  )
  writeSseChunk(response, {}, 'tool_calls')
  response.write('data: [DONE]\n\n')
  response.end()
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

function defaultModelHandler(options: {
  readonly toolName: string
  readonly toolArgs: Record<string, unknown>
  readonly answer: string
}): (request: RecordedRequest, response: ServerResponse) => void {
  return (request, response) => {
    if (request.url === '/v1/redirect-target') {
      respondModelText(response, 'redirect should never be followed')
      return
    }
    if (hasToolResult(request.body)) respondModelText(response, options.answer)
    else respondModelToolCall(response, options.toolName, options.toolArgs)
  }
}

function defaultBackendHandler(
  options: {
    readonly getResponse?: (request: RecordedRequest, response: ServerResponse) => void
    readonly postResponse?: (request: RecordedRequest, response: ServerResponse) => void
  } = {}
): (request: RecordedRequest, response: ServerResponse) => void {
  return (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/api/device') {
      if (options.getResponse !== undefined) {
        options.getResponse(request, response)
        return
      }
      const sn = url.searchParams.get('sn') ?? 'SN-1'
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 0, result: { list: [{ sn }], pagination: { total: 1 } } }))
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/device/add') {
      if (options.postResponse !== undefined) {
        options.postResponse(request, response)
        return
      }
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
  readonly calls: Array<{ readonly action: string; readonly purpose: string; readonly target: string }>
  readonly currentChecksAfterGrant: () => number
}

interface HostOptions {
  /** For operation.execute grants: TTL relative to pre-grant clock, then advance the shared clock before returning. */
  readonly operationGrant?: { readonly ttl: number; readonly advanceClock: number }
  /** For capability.invoke (bound-read) grants: TTL relative to pre-grant clock, then advance the shared clock before returning. */
  readonly capabilityInvokeGrant?: { readonly ttl: number; readonly advanceClock: number }
  /** Number of true isCurrent() results allowed after an operation.execute grant; false afterwards. */
  readonly revokeAfterOperationGrantChecks?: number
  readonly outboundAuthorization?: (input: OutboundAuthorizationInput) => string | undefined | Promise<string | undefined>
}

function makeHost(options: HostOptions = {}): HostFixture {
  let now = 1_700_000_000_000
  const calls: HostFixture['calls'] = []
  let remainingChecks: number | undefined
  let checksAfterGrant = 0
  return {
    calls,
    currentChecksAfterGrant: () => checksAfterGrant,
    host: {
      ...(options.outboundAuthorization === undefined ? {} : { outboundAuthorization: options.outboundAuthorization }),
      authority: {
        async authorize(request) {
          calls.push({ action: request.action, purpose: request.purpose, target: request.target })
          const isOperationGrant = request.action === 'operation.execute'
          const isCapabilityInvoke = request.action === 'capability.invoke'
          const baseNow = now
          if (isOperationGrant && options.revokeAfterOperationGrantChecks !== undefined) {
            remainingChecks = options.revokeAfterOperationGrantChecks
          }
          if (isOperationGrant && options.operationGrant !== undefined) now += options.operationGrant.advanceClock
          if (isCapabilityInvoke && options.capabilityInvokeGrant !== undefined) now += options.capabilityInvokeGrant.advanceClock
          return {
            outcome: 'granted',
            scope: request.scope,
            validUntil:
              baseNow +
              (isOperationGrant && options.operationGrant !== undefined
                ? options.operationGrant.ttl
                : isCapabilityInvoke && options.capabilityInvokeGrant !== undefined
                  ? options.capabilityInvokeGrant.ttl
                  : 60_000),
            proofRef: `${PROOF_SENTINEL}_${request.purpose}_${calls.length}`,
            fieldScope: request.fieldScope,
          }
        },
      },
      clock: { now: () => now },
      async resolveTrustedRequest(request: FastifyRequest) {
        const subject = request.headers['x-test-subject']
        const domain = request.headers['x-test-domain']
        if (typeof subject !== 'string' || typeof domain !== 'string') return { kind: 'identity-error', code: 'missing_identity' }
        return {
          kind: 'trusted',
          context: {
            scope: { subjectId: subject, domainId: domain },
            authorizationRef: 'p02-40-ref',
            isCurrent: () => {
              if (remainingChecks !== undefined) {
                checksAfterGrant += 1
                if (remainingChecks <= 0) return false
                remainingChecks -= 1
                return true
              }
              return true
            },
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
    'x-test-subject': 'actor_p02_40',
    'x-test-domain': 'domain_p02_40',
    'content-type': 'application/json',
    authorization: `Bearer ${BACKEND_SECRET}`,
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

function mutateJsonFile(path: string, mutate: (value: Record<string, unknown>) => void): void {
  const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  mutate(value)
  writeFileSync(path, JSON.stringify(value), 'utf8')
}

function toolResultOf(databasePath: string, runId: string): { readonly tool_text?: string; readonly tool_is_error?: number } | undefined {
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    return db.prepare("SELECT tool_text, tool_is_error FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' LIMIT 1").get(runId) as
      { readonly tool_text?: string; readonly tool_is_error?: number } | undefined
  } finally {
    db.close()
  }
}

interface PersistedVerification {
  readonly conclusion: string | null
  readonly receipt_json: string | null
}

interface PersistedWriteState {
  readonly operation:
    | {
        readonly id: string
        readonly status: string
        readonly outcome_kind: string | null
        readonly outcome_code: string | null
        readonly outcome_reason: string | null
        readonly outcome_outbound: number | null
      }
    | undefined
  readonly call: { readonly conclusion: string | null; readonly result_ref: string | null } | undefined
  readonly verifications: readonly PersistedVerification[]
  readonly terminalCount: number
  readonly finalizeReceiptCount: number
}

function persistedWriteStateOf(databasePath: string, runId: string): PersistedWriteState {
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const operation = db
      .prepare(
        'SELECT id, status, outcome_kind, outcome_code, outcome_reason, outcome_outbound FROM runtime_operations WHERE run_id = ? ORDER BY created_at ASC LIMIT 1'
      )
      .get(runId) as PersistedWriteState['operation']
    const call = db
      .prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal ASC LIMIT 1')
      .get(runId) as PersistedWriteState['call']
    const verifications = db
      .prepare(
        `SELECT v.conclusion, v.receipt_json FROM runtime_lifecycle_verifications v
         JOIN runtime_lifecycle_dispatches d ON d.dispatch_id = v.dispatch_id
         WHERE d.run_id = ? ORDER BY d.operation_id ASC, v.attempt_number ASC`
      )
      .all(runId) as unknown as PersistedVerification[]
    const terminalCount = Number(
      (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { readonly count: number }).count
    )
    const finalizeReceiptCount = Number(
      (
        db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'").get(runId) as {
          readonly count: number
        }
      ).count
    )
    return { operation, call, verifications, terminalCount, finalizeReceiptCount }
  } finally {
    db.close()
  }
}

async function waitWriteState(
  databasePath: string,
  runId: string,
  predicate: (state: PersistedWriteState) => boolean,
  timeoutMs = 15_000
): Promise<PersistedWriteState> {
  return waitFor(async () => {
    const state = persistedWriteStateOf(databasePath, runId)
    return predicate(state) ? state : undefined
  }, timeoutMs)
}

function hasPersistedWriteBranch(state: PersistedWriteState): boolean {
  if (state.terminalCount > 0 || state.finalizeReceiptCount > 0) return true
  if (state.operation?.outcome_kind === null || state.operation?.outcome_kind === undefined) return false
  if (state.call?.conclusion === null || state.call?.conclusion === undefined) return false
  if (state.operation.outcome_kind === 'unknown') {
    return state.verifications.some((verification) => verification.conclusion !== null)
  }
  return true
}

function verificationMatchedOperation(receiptJson: string | null): boolean | undefined {
  if (receiptJson === null) return undefined
  try {
    const parsed = JSON.parse(receiptJson) as { readonly matchedOperation?: unknown }
    return parsed.matchedOperation === true
  } catch {
    return false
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

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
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

async function waitSnapshot(
  address: string,
  runId: string,
  predicate: (snapshot: Record<string, unknown>) => boolean,
  timeoutMs = 15_000
): Promise<Record<string, unknown>> {
  return waitFor(async () => {
    const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers: headers() })
    if (response.status !== 200) return undefined
    const snapshot = (await response.json()) as Record<string, unknown>
    return predicate(snapshot) ? snapshot : undefined
  }, timeoutMs)
}

function visibleRequests(requests: readonly RecordedRequest[]): string {
  return JSON.stringify(
    requests.map((request) => ({
      url: request.url,
      headers: request.headers,
      body: request.body,
    }))
  )
}

function expectModelRequestNoLeak(requests: readonly RecordedRequest[]): void {
  const visible = visibleRequests(requests)
  expect(visible).not.toContain(PROOF_SENTINEL)
  expect(visible).not.toContain(BACKEND_SECRET)
}

function expectBackendRequestNoLeak(requests: readonly RecordedRequest[]): void {
  const visible = visibleRequests(requests)
  expect(visible).not.toContain(PROOF_SENTINEL)
  expect(visible).not.toContain(MODEL_KEY)
}

describe('P02-40 normal governed outbound', () => {
  it('runs a real business read through normal bootstrap and a Capset binding without leaking proof or credentials', async () => {
    const path = prepareLifecycle('read')
    const capsetDir = writeCapsetDir('p02-40-read')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer(
      defaultModelHandler({ toolName: 'device.list', toolArgs: { current: 1, pageSize: 10, sn: 'SN-1' }, answer: 'P02-40 read answer' })
    )
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      expect(booted.mode).toBe('governed')
      const runId = await createRun(booted.address, 'p02-40-read-key')
      const snapshot = await waitSnapshot(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'completed')
      expect((snapshot.run as { readonly status: string }).status).toBe('completed')
      expect(model.requests.length).toBe(2)
      expect(backend.requests.filter((request) => request.method === 'GET' && request.url.startsWith('/api/device'))).toHaveLength(1)
      const readRequest = backend.requests.find((request) => request.method === 'GET')!
      expect(readRequest.headers.authorization).toBe(`Bearer ${BACKEND_SECRET}`)
      expect(readRequest.url).toContain('current=1')
      expect(readRequest.url).toContain('pageSize=10')
      expect(readRequest.url).toContain('sn=SN-1')
      expect(model.requests[0]!.headers.authorization).toBe(`Bearer ${MODEL_KEY}`)
      expectModelRequestNoLeak(model.requests)
      expectBackendRequestNoLeak(backend.requests)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('sends one confirmed write and one bound-read verification through real loopback services after approval', async () => {
    const path = prepareLifecycle('write')
    const capsetDir = writeCapsetDir('p02-40-write')
    let writeDropped = false
    const backend = await startLoopbackServer(
      defaultBackendHandler({
        postResponse: (_request, response) => {
          if (!writeDropped) {
            writeDropped = true
            response.destroy()
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0 }))
        },
        getResponse: (request, response) => {
          const url = new URL(request.url, 'http://127.0.0.1')
          const sn = url.searchParams.get('sn') ?? 'SN-9'
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0, result: { list: [{ sn }], pagination: { total: 1 } } }))
        },
      })
    )
    const model = await startLoopbackServer(
      defaultModelHandler({
        toolName: 'device.add',
        toolArgs: { sn: 'SN-9', type: 1, state: 1, description: 'loopback device' },
        answer: 'P02-40 write answer',
      })
    )
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-write-key')
      const waits = await waitFor(async () => {
        const response = await fetch(`${booted.address}/runs/${runId}/waits`, { headers: headers() })
        if (response.status !== 200) return undefined
        const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
        return body.waits.length === 1 ? body.waits[0] : undefined
      })
      expect(waits.kind).toBe('approval')
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(0)
      expect(backend.requests.filter((request) => request.method === 'GET')).toHaveLength(0)
      const decision = await fetch(`${booted.address}/runs/${runId}/waits/${waits.id}/decision`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decision.status)
      await waitFor(async () => (backend.requests.some((request) => request.method === 'POST') ? true : undefined), 10_000)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      const writeRequest = backend.requests.find((request) => request.method === 'POST')!
      expect(writeRequest.url).toBe('/api/device/add')
      expect(writeRequest.headers.authorization).toBe(`Bearer ${BACKEND_SECRET}`)
      expect(writeRequest.body).toMatchObject({ sn: 'SN-9', type: 1, state: 1, description: 'loopback device' })
      await waitFor(async () => (backend.requests.some((request) => request.method === 'GET') ? true : undefined), 10_000)
      const verifyRequest = backend.requests.find((request) => request.method === 'GET')!
      expect(verifyRequest.url).toContain('/api/device?')
      expect(verifyRequest.url).toContain('sn=SN-9')
      expect(verifyRequest.url).toContain('current=1')
      expect(verifyRequest.url).toContain('pageSize=20')
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      const snapshot = await waitSnapshot(booted.address, runId, (value) => {
        const status = (value.run as { readonly status?: string }).status
        return status === 'completed' || status === 'failed' || status === 'cancelled'
      })
      expect((snapshot.run as { readonly status: string }).status).toBe('completed')
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expectModelRequestNoLeak(model.requests)
      expectBackendRequestNoLeak(backend.requests)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('does not follow model redirects and does not retry a model 5xx', async () => {
    const path = prepareLifecycle('model-redirect')
    const capsetDir = writeCapsetDir('p02-40-model')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer((request, response) => {
      if (request.url === '/v1/redirect-target') {
        respondModelText(response, 'redirect should never be reached')
        return
      }
      response.writeHead(302, { location: '/v1/redirect-target' })
      response.end()
    })
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-redirect-key')
      await waitSnapshot(booted.address, runId, (value) => {
        const status = (value.run as { readonly status?: string }).status
        return status === 'failed' || status === 'completed' || status === 'cancelled'
      })
      expect(model.requests.length).toBe(1)
      expect(model.requests.some((request) => request.url === '/v1/redirect-target')).toBe(false)
      expect(backend.requests).toHaveLength(0)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('refuses governed transport and stream overrides before any outbound', async () => {
    const path = prepareLifecycle('bypass')
    const capsetDir = writeCapsetDir('p02-40-bypass')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer(defaultModelHandler({ toolName: 'device.list', toolArgs: {}, answer: 'never' }))
    const host = makeHost()
    const settings = baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path)
    const { composeGoverned } = await import('../../../src/assembly/compose.js')
    await expect(
      composeGoverned({
        settings: (await import('../../../src/assembly/settings.js')).readSettings(settings).settings,
        store: undefined as never,
        host: host.host,
        logger: undefined as never,
        capset: undefined as never,
        streamFn: (() => undefined) as never,
      } as never)
    ).rejects.toThrow(/refuses override/)
    expect(() =>
      createGovernedLifecycleRuntime({
        store: undefined as never,
        host: host.host,
        databasePath: path,
        modelService: undefined as never,
        capset: undefined as never,
        outbound: undefined as never,
        recoveryIntervalMs: 0,
        streamFn: (() => undefined) as never,
      } as never)
    ).toThrow(/refuses override/)
    expect(model.requests).toHaveLength(0)
    expect(backend.requests).toHaveLength(0)
    await model.close()
    await backend.close()
  })
  it('does not retry a model 500 and returns one failed/error outcome', async () => {
    const path = prepareLifecycle('model-500')
    const capsetDir = writeCapsetDir('p02-40-model-500')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer((request, response) => {
      if (request.url === '/v1/redirect-target') {
        respondModelText(response, 'unexpected follow')
        return
      }
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'synthetic upstream failure' } }))
    })
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-model-500-key')
      await waitSnapshot(booted.address, runId, (value) => {
        const status = (value.run as { readonly status?: string }).status
        return status === 'failed' || status === 'completed' || status === 'cancelled'
      })
      expect(model.requests.length).toBe(1)
      expect(backend.requests).toHaveLength(0)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('does not follow a business 302 redirect', async () => {
    const path = prepareLifecycle('backend-redirect')
    const capsetDir = writeCapsetDir('p02-40-backend-redirect')
    const backend = await startLoopbackServer(
      defaultBackendHandler({
        getResponse: (_request, response) => {
          response.writeHead(302, { location: '/api/device/redirect-target' })
          response.end()
        },
      })
    )
    const model = await startLoopbackServer(
      defaultModelHandler({ toolName: 'device.list', toolArgs: { current: 1, pageSize: 10, sn: 'SN-1' }, answer: 'P02-40 redirect answered' })
    )
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-backend-redirect-key')
      await waitSnapshot(booted.address, runId, (value) => {
        const status = (value.run as { readonly status?: string }).status
        return status === 'failed' || status === 'completed' || status === 'cancelled'
      })
      expect(backend.requests.filter((request) => request.method === 'GET')).toHaveLength(1)
      expect(backend.requests.some((request) => request.url.includes('redirect-target'))).toBe(false)
      expect(backend.requests.every((request) => request.url.startsWith('/api/device'))).toBe(true)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('host action port requires a consumed write qualification and sends navigation with zero HTTP', async () => {
    const backend = await startLoopbackServer(defaultBackendHandler())
    const { createControlledHttpEgress } = await import('../../../src/outbound/http.js')
    const { createHostActionOutbound } = await import('../../../src/outbound/host-actions.js')
    const now = 1_700_000_000_000
    const egress = createControlledHttpEgress({ baseUrl: backend.baseUrl, clock: { now: () => now }, authorization: () => 'Bearer backend-secret' })
    const port = createHostActionOutbound({ egress, clock: { now: () => now } })
    const scope: TrustedScope = { subjectId: 'actor_p02_40', domainId: 'domain_p02_40' }
    const requestDigest = 'a'.repeat(64)
    try {
      const navigate = await port.perform({
        permission: {
          permissionRef: 'proof_nav',
          scope,
          purpose: 'host-action',
          target: 'home',
          requestDigest,
          attemptId: 'attempt_nav',
          validUntil: now + 60_000,
        },
        action: { kind: 'navigate', target: 'home' },
        now,
      })
      expect(navigate.attemptId).toBe('attempt_nav')
      expect(backend.requests).toHaveLength(0)
      const approval = {
        confirmedBy: 'actor_p02_40',
        action: 'device.add',
        target: 'POST /api/device/add',
        normalizedInputDigest: requestDigest,
        capabilityRevision: '0.1.0',
        bindingRevision: 'binding-1',
        semantics: 'synthetic host write',
        confirmedAt: now,
        approvalDeadline: now + 60_000,
      }
      const qualification = {
        dispatchId: 'dispatch_host_1',
        operationId: 'op_host_1',
        scope,
        runId: 'run_host_1',
        owner: { instanceId: 'instance_host', epoch: 1 },
        inputRevision: 1,
        capabilityRevision: '0.1.0',
        bindingRevision: 'binding-1',
        requestDigest,
        actualAction: 'device.add',
        actualTarget: 'POST /api/device/add',
        approval,
        permissionRef: 'proof_write',
        consumedAt: now,
        qualificationConsumed: true as const,
      }
      const permission = {
        permissionRef: 'proof_write',
        scope,
        purpose: 'host-action' as const,
        target: 'POST /api/device/add',
        requestDigest,
        attemptId: 'attempt_write',
        dispatchId: 'dispatch_host_1',
        approval,
        validUntil: now + 60_000,
      }
      const refused = port.perform({
        permission,
        action: {
          kind: 'write',
          target: 'POST /api/device/add',
          requestDigest,
          qualification: { ...qualification, qualificationConsumed: false as never },
        },
        now,
      })
      await expect(refused).rejects.toThrow(/qualification is not consumed/)
      expect(backend.requests).toHaveLength(0)
      const written = await port.perform({
        permission,
        action: { kind: 'write', target: 'POST /api/device/add', requestDigest, qualification },
        now,
      })
      expect(written.responseDigest).toMatch(/^[0-9a-f]{64}$/)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
    } finally {
      await backend.close()
    }
  })
  it('B-1 rejects an operationExecutor send when the real control proof expires after beginCallExecution', async () => {
    const path = prepareLifecycle('b1-expired')
    const capsetDir = writeCapsetDir('p02-40-b1-expired')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer(
      defaultModelHandler({ toolName: 'device.list', toolArgs: { current: 1, pageSize: 10, sn: 'SN-1' }, answer: 'B1 expired answer' })
    )
    const host = makeHost({ operationGrant: { ttl: 10, advanceClock: 100 } })
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-b1-expired-key')
      const snapshot = await waitSnapshot(booted.address, runId, (value) => {
        const status = (value.run as { readonly status?: string }).status
        return status === 'completed' || status === 'failed' || status === 'cancelled'
      })
      expect((snapshot.run as { readonly status: string }).status).toBe('failed')
      expect(host.calls.some((call) => call.action === 'operation.execute')).toBe(true)
      expect(backend.requests).toHaveLength(0)
      expect(model.requests).toHaveLength(1)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('B-1 rejects an operationExecutor send when isCurrent becomes false after control checks', async () => {
    const path = prepareLifecycle('b1-revoked')
    const capsetDir = writeCapsetDir('p02-40-b1-revoked')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer(
      defaultModelHandler({ toolName: 'device.list', toolArgs: { current: 1, pageSize: 10, sn: 'SN-1' }, answer: 'B1 revoked answer' })
    )
    const host = makeHost({ revokeAfterOperationGrantChecks: 3 })
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      await createRun(booted.address, 'p02-40-b1-revoked-key')
      await waitFor(async () => (host.currentChecksAfterGrant() >= 4 ? true : undefined), 10_000)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(host.calls.some((call) => call.action === 'operation.execute')).toBe(true)
      expect(host.currentChecksAfterGrant()).toBeGreaterThanOrEqual(4)
      expect(backend.requests).toHaveLength(0)
      expect(model.requests).toHaveLength(1)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('B-2 rejects ordinary read capabilityRevision/bindingRevision drift with zero HTTP', async () => {
    const capsetDir = writeCapsetDir('p02-40-b2-read-drift')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const capset = await loadCapsetFromDisk({ dir: capsetDir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const tooling = createCapsetTooling({ capset })
    const definition = tooling.definitionFor('device.list')!
    const { createBusinessOutbound } = await import('../../../src/outbound/business.js')
    const { createControlledHttpEgress, localControlDigest } = await import('../../../src/outbound/http.js')
    const now = 1_700_000_000_000
    const scope: TrustedScope = { subjectId: 'actor_p02_40', domainId: 'domain_p02_40' }
    const args = { current: 1, pageSize: 10, sn: 'SN-1' }
    const egress = createControlledHttpEgress({
      baseUrl: `${backend.baseUrl}/api`,
      clock: { now: () => now },
      authorization: () => `Bearer ${BACKEND_SECRET}`,
    })
    const business = createBusinessOutbound({
      tooling,
      lifecycle: { readLifecycleRunState: async () => ({ ok: false, failure: { kind: 'not-found' } }) } as never,
      egress,
      clock: { now: () => now },
      pendingVerification: () => undefined,
    })
    const permission = {
      permissionRef: 'real-control-proof',
      scope,
      purpose: 'business-read' as const,
      target: '/runs/run_1/operations/op_1/execute',
      requestDigest: localControlDigest({ toolName: 'device.list', arguments: args }),
      attemptId: 'attempt_op_1_1',
      validUntil: now + 60_000,
    }
    try {
      const driftCapability = await business.operationExecutor.execute({
        scope,
        runId: 'run_1',
        operationId: 'op_1',
        toolName: 'device.list',
        inputRevision: 1,
        capabilityRevision: '9.9.9',
        bindingRevision: definition.bindingRevision,
        arguments: args,
        attemptId: 'attempt_op_1_1',
        permission,
        isCurrent: () => true,
      })
      expect(driftCapability.kind).toBe('failed')
      const driftBinding = await business.operationExecutor.execute({
        scope,
        runId: 'run_1',
        operationId: 'op_1',
        toolName: 'device.list',
        inputRevision: 1,
        capabilityRevision: definition.capabilityRevision,
        bindingRevision: 'binding-drift',
        arguments: args,
        attemptId: 'attempt_op_1_1',
        permission,
        isCurrent: () => true,
      })
      expect(driftBinding.kind).toBe('failed')
      expect(backend.requests).toHaveLength(0)
    } finally {
      await backend.close()
    }
  })

  it('B-2 rejects bound-read after Capset binding drift on restart with zero GET', async () => {
    const path = prepareLifecycle('b2-bound-drift')
    const capsetDir = writeCapsetDir('p02-40-b2-bound-drift')
    let dropped = false
    const backend = await startLoopbackServer(
      defaultBackendHandler({
        postResponse: (_request, response) => {
          if (!dropped) {
            dropped = true
            response.destroy()
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0 }))
        },
      })
    )
    const model = await startLoopbackServer(
      defaultModelHandler({
        toolName: 'device.add',
        toolArgs: { sn: 'SN-7', type: 1, state: 1, description: 'drift device' },
        answer: 'never',
      })
    )
    const host = makeHost()
    const env = baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path, { LODESTAR_APPROVAL_SWEEP_MS: '3600000' })
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    try {
      booted = await bootstrap(env, makeGovernedDeps(host.host))
      const runId = await createRun(booted.address, 'p02-40-b2-bound-drift-key')
      const waits = await waitFor(async () => {
        const response = await fetch(`${booted!.address}/runs/${runId}/waits`, { headers: headers() })
        if (response.status !== 200) return undefined
        const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
        return body.waits.length === 1 ? body.waits[0] : undefined
      })
      const decision = await fetch(`${booted.address}/runs/${runId}/waits/${waits.id}/decision`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decision.status)
      await waitFor(async () => (backend.requests.some((request) => request.method === 'POST') ? true : undefined), 10_000)
      expect(backend.requests.filter((request) => request.method === 'GET')).toHaveLength(0)
      await booted.close()
      booted = undefined
      mutateJsonFile(join(capsetDir, 'bindings', 'device.add.json'), (value) => {
        const verify = value.verify as { args: Record<string, unknown> }
        verify.args.pageSize = 10
      })
      booted = await bootstrap(env, makeGovernedDeps(host.host))
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(backend.requests.filter((request) => request.method === 'GET')).toHaveLength(0)
    } finally {
      if (booted !== undefined) await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('B-3 rejects a 2xx response failing validateOutput instead of recording success', async () => {
    const path = prepareLifecycle('b3-output')
    const capsetDir = writeCapsetDir('p02-40-b3-output')
    mutateJsonFile(join(capsetDir, 'tools', 'device.list.json'), (value) => {
      value.outputSchema = {
        type: 'object',
        required: ['error', 'msg'],
        properties: { error: { type: 'integer' }, msg: { type: 'string' } },
      }
    })
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer(
      defaultModelHandler({ toolName: 'device.list', toolArgs: { current: 1, pageSize: 10, sn: 'SN-1' }, answer: 'B3 output answer' })
    )
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-b3-output-key')
      const snapshot = await waitSnapshot(booted.address, runId, (value) => {
        const status = (value.run as { readonly status?: string }).status
        return status === 'completed' || status === 'failed' || status === 'cancelled'
      })
      expect((snapshot.run as { readonly status: string }).status).toBe('failed')
      expect(backend.requests).toHaveLength(1)
      expect(model.requests).toHaveLength(1)
      expect(toolResultOf(path, runId)?.tool_is_error).toBe(1)
      expect(toolResultOf(path, runId)?.tool_text ?? '').toContain('OUTPUT_INVALID')
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('B-3 rejects extract miss instead of falling back to raw data', async () => {
    const path = prepareLifecycle('b3-extract')
    const capsetDir = writeCapsetDir('p02-40-b3-extract')
    mutateJsonFile(join(capsetDir, 'bindings', 'device.list.json'), (value) => {
      const request = value.request as { extract: Record<string, unknown> }
      request.extract = { items: '$.result.missing' }
    })
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer(
      defaultModelHandler({ toolName: 'device.list', toolArgs: { current: 1, pageSize: 10, sn: 'SN-1' }, answer: 'B3 extract answer' })
    )
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-b3-extract-key')
      const snapshot = await waitSnapshot(booted.address, runId, (value) => {
        const status = (value.run as { readonly status?: string }).status
        return status === 'completed' || status === 'failed' || status === 'cancelled'
      })
      expect((snapshot.run as { readonly status: string }).status).toBe('failed')
      expect(backend.requests).toHaveLength(1)
      expect(model.requests).toHaveLength(1)
      expect(toolResultOf(path, runId)?.tool_is_error).toBe(1)
      expect(toolResultOf(path, runId)?.tool_text ?? '').toContain('EXTRACT_MISS')
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('B-3 rejects a 2xx businessFailure.when read response as failed', async () => {
    const path = prepareLifecycle('b3-read-business-failure')
    const capsetDir = writeCapsetDir('p02-40-b3-read-bf')
    mutateJsonFile(join(capsetDir, 'bindings', 'device.list.json'), (value) => {
      const request = value.request as Record<string, unknown>
      request.businessFailure = { when: { path: '$.flag', equals: 1 } }
    })
    const backend = await startLoopbackServer(
      defaultBackendHandler({
        getResponse: (_request, response) => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0, flag: 1, result: { list: [{ sn: 'SN-1' }], pagination: { total: 1 } } }))
        },
      })
    )
    const model = await startLoopbackServer(
      defaultModelHandler({ toolName: 'device.list', toolArgs: { current: 1, pageSize: 10, sn: 'SN-1' }, answer: 'B3 bf answer' })
    )
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-b3-read-bf-key')
      const snapshot = await waitSnapshot(booted.address, runId, (value) => {
        const status = (value.run as { readonly status?: string }).status
        return status === 'completed' || status === 'failed' || status === 'cancelled'
      })
      expect((snapshot.run as { readonly status: string }).status).toBe('failed')
      expect(backend.requests).toHaveLength(1)
      expect(model.requests).toHaveLength(1)
      expect(toolResultOf(path, runId)?.tool_is_error).toBe(1)
      expect(toolResultOf(path, runId)?.tool_text ?? '').toContain('BUSINESS_FAILURE')
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('B-3 rejects a 2xx businessFailure writing response as unknown, never a success receipt', async () => {
    const path = prepareLifecycle('b3-write-business-failure')
    const capsetDir = writeCapsetDir('p02-40-b3-write-bf')
    mutateJsonFile(join(capsetDir, 'bindings', 'device.add.json'), (value) => {
      const request = value.request as Record<string, unknown>
      request.businessFailure = { when: { path: '$.flag', equals: 1 } }
      request.extract = { error: '$.error' }
    })
    const backend = await startLoopbackServer(
      defaultBackendHandler({
        postResponse: (_request, response) => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0, flag: 1 }))
        },
        getResponse: (_request, response) => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0, result: { list: [], pagination: { total: 0 } } }))
        },
      })
    )
    const model = await startLoopbackServer(
      defaultModelHandler({
        toolName: 'device.add',
        toolArgs: { sn: 'SN-8', type: 1, state: 1, description: 'business failure device' },
        answer: 'never',
      })
    )
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-b3-write-bf-key')
      const waits = await waitFor(async () => {
        const response = await fetch(`${booted.address}/runs/${runId}/waits`, { headers: headers() })
        if (response.status !== 200) return undefined
        const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
        return body.waits.length === 1 ? body.waits[0] : undefined
      })
      const decision = await fetch(`${booted.address}/runs/${runId}/waits/${waits.id}/decision`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decision.status)
      await waitFor(async () => (backend.requests.some((request) => request.method === 'POST') ? true : undefined), 10_000)
      const persisted = await waitWriteState(path, runId, hasPersistedWriteBranch)
      expect(persisted.operation?.status).toBe('unknown')
      expect(persisted.operation?.outcome_kind).toBe('unknown')
      expect(persisted.operation?.outcome_code).toBe('OPERATION_OUTCOME_UNKNOWN')
      expect(persisted.operation?.outcome_outbound).toBe(1)
      expect(persisted.call?.conclusion).toBe('unknown')
      expect(persisted.verifications.length).toBeGreaterThan(0)
      for (const verification of persisted.verifications) {
        if (verification.conclusion === null) continue
        expect(verification.conclusion).toBe('unknown')
        expect(verificationMatchedOperation(verification.receipt_json)).toBe(false)
      }
      expect(persisted.terminalCount).toBe(0)
      expect(persisted.finalizeReceiptCount).toBe(0)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(model.requests).toHaveLength(1)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('B-3 normal successful write control persists succeeded and proves the unknown assertion is distinguishable', async () => {
    const path = prepareLifecycle('b3-write-success-control')
    const capsetDir = writeCapsetDir('p02-40-b3-write-success')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer(
      defaultModelHandler({
        toolName: 'device.add',
        toolArgs: { sn: 'SN-OK', type: 1, state: 1, description: 'normal success control' },
        answer: 'normal success control answer',
      })
    )
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-b3-write-success-key')
      const waits = await waitFor(async () => {
        const response = await fetch(`${booted.address}/runs/${runId}/waits`, { headers: headers() })
        if (response.status !== 200) return undefined
        const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
        return body.waits.length === 1 ? body.waits[0] : undefined
      })
      const decision = await fetch(`${booted.address}/runs/${runId}/waits/${waits.id}/decision`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decision.status)
      const persisted = await waitWriteState(
        path,
        runId,
        (state) => state.operation?.outcome_kind === 'succeeded' && state.terminalCount === 1 && state.finalizeReceiptCount === 1
      )
      expect(persisted.operation?.status).toBe('succeeded')
      expect(persisted.operation?.outcome_kind).toBe('succeeded')
      expect(persisted.operation?.outcome_outbound).toBe(1)
      expect(persisted.call?.conclusion).toBe('succeeded')
      expect(persisted.terminalCount).toBe(1)
      expect(persisted.finalizeReceiptCount).toBe(1)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('confirmed write rejects missing qualification variants with zero POST', async () => {
    const capsetDir = writeCapsetDir('p02-40-confirmed-write-gate')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const capset = await loadCapsetFromDisk({ dir: capsetDir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const tooling = createCapsetTooling({ capset })
    const definition = tooling.definitionFor('device.add')!
    const { createBusinessOutbound } = await import('../../../src/outbound/business.js')
    const { createControlledHttpEgress } = await import('../../../src/outbound/http.js')
    const now = 1_700_000_000_000
    const scope: TrustedScope = { subjectId: 'actor_p02_40', domainId: 'domain_p02_40' }
    const requestDigest = 'b'.repeat(64)
    const egress = createControlledHttpEgress({
      baseUrl: `${backend.baseUrl}/api`,
      clock: { now: () => now },
      authorization: () => `Bearer ${BACKEND_SECRET}`,
    })
    const business = createBusinessOutbound({
      tooling,
      lifecycle: { readLifecycleRunState: async () => ({ ok: false, failure: { kind: 'not-found' } }) } as never,
      egress,
      clock: { now: () => now },
      pendingVerification: () => undefined,
    })
    const approval = {
      confirmedBy: 'actor_p02_40',
      action: 'device.add',
      target: 'POST /api/device/add',
      normalizedInputDigest: requestDigest,
      capabilityRevision: definition.capabilityRevision,
      bindingRevision: definition.bindingRevision,
      semantics: 'synthetic qualification gate',
      confirmedAt: now,
      approvalDeadline: now + 60_000,
      waitId: 'wait_confirmed_gate',
      inputRevision: 1,
    }
    const qualification = {
      dispatchId: 'dispatch_confirmed_gate',
      operationId: 'op_confirmed_gate',
      scope,
      runId: 'run_confirmed_gate',
      owner: { instanceId: 'instance_confirmed_gate', epoch: 1 },
      inputRevision: 1,
      capabilityRevision: definition.capabilityRevision,
      bindingRevision: definition.bindingRevision,
      requestDigest,
      actualAction: 'device.add',
      actualTarget: 'POST /api/device/add',
      approval,
      permissionRef: 'proof_confirmed_gate',
      consumedAt: now,
      qualificationConsumed: true as const,
    }
    const permission = {
      permissionRef: 'proof_confirmed_gate',
      scope,
      purpose: 'confirmed-write' as const,
      target: 'POST /api/device/add',
      requestDigest,
      attemptId: 'attempt_confirmed_gate',
      dispatchId: 'dispatch_confirmed_gate',
      approval,
      validUntil: now + 60_000,
    }
    try {
      await expect(
        business.confirmedWrite.dispatch({
          permission,
          payloadDigest: requestDigest,
          now,
          dispatchQualification: { ...qualification, qualificationConsumed: false as never },
        })
      ).rejects.toThrow(/qualification is not consumed/)
      await expect(
        business.confirmedWrite.dispatch({
          permission: { ...permission, dispatchId: 'dispatch_wrong' },
          payloadDigest: requestDigest,
          now,
          dispatchQualification: qualification,
        })
      ).rejects.toThrow(/write dispatch id mismatch/)
      await expect(
        business.confirmedWrite.dispatch({
          permission: { ...permission, approval: { ...approval, confirmedBy: 'other_actor' } },
          payloadDigest: requestDigest,
          now,
          dispatchQualification: qualification,
        })
      ).rejects.toThrow(/write dispatch approval mismatch/)
      expect(backend.requests).toHaveLength(0)
    } finally {
      await backend.close()
    }
  })

  it('bound read requires a dispatched pending context and an unexpired read permission with zero GET', async () => {
    const capsetDir = writeCapsetDir('p02-40-bound-read-gate')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const capset = await loadCapsetFromDisk({ dir: capsetDir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const tooling = createCapsetTooling({ capset })
    const writeDefinition = tooling.definitionFor('device.add')!
    const { createBusinessOutbound } = await import('../../../src/outbound/business.js')
    const { createControlledHttpEgress, localControlDigest } = await import('../../../src/outbound/http.js')
    const now = 1_700_000_000_000
    const scope: TrustedScope = { subjectId: 'actor_p02_40', domainId: 'domain_p02_40' }
    const operationId = 'op_bound_gate'
    const dispatchId = 'dispatch_bound_gate'
    const runId = 'run_bound_gate'
    const verificationRevision = writeDefinition.bindingRevision
    const requestDigest = localControlDigest({ operationId, dispatchId, verificationRevision })
    const pending = {
      scope,
      runId,
      operationId,
      dispatchId,
      capabilityRevision: writeDefinition.capabilityRevision,
      bindingRevision: writeDefinition.bindingRevision,
      readCapabilityRef: 'device.list',
      verificationRevision,
    }
    let currentPending: typeof pending | undefined
    const egress = createControlledHttpEgress({
      baseUrl: `${backend.baseUrl}/api`,
      clock: { now: () => now },
      authorization: () => `Bearer ${BACKEND_SECRET}`,
    })
    const business = createBusinessOutbound({
      tooling,
      lifecycle: { readLifecycleRunState: async () => ({ ok: false, failure: { kind: 'not-found' } }) } as never,
      egress,
      clock: { now: () => now },
      pendingVerification: () => currentPending,
    })
    const permission = (validUntil: number) => ({
      permissionRef: 'proof_bound_gate',
      scope,
      purpose: 'bound-read' as const,
      target: 'GET /api/device',
      requestDigest,
      attemptId: 'attempt_bound_gate',
      dispatchId,
      validUntil,
    })
    try {
      await expect(
        business.boundRead.readBound({
          permission: permission(now + 60_000),
          payloadDigest: requestDigest,
          now,
          originalOperationId: operationId,
          readCapabilityRef: 'device.list',
        })
      ).rejects.toThrow(/pending verification context missing/)
      currentPending = pending
      await expect(
        business.boundRead.readBound({
          permission: permission(now - 1),
          payloadDigest: requestDigest,
          now,
          originalOperationId: operationId,
          readCapabilityRef: 'device.list',
        })
      ).rejects.toThrow(/permission expired/)
      expect(backend.requests).toHaveLength(0)
    } finally {
      await backend.close()
    }
  })

  it('bound read is not sent after dispatch when the read authority proof is already expired', async () => {
    const path = prepareLifecycle('b2-read-authority-expired')
    const capsetDir = writeCapsetDir('p02-40-read-authority-expired')
    let dropped = false
    const backend = await startLoopbackServer(
      defaultBackendHandler({
        postResponse: (_request, response) => {
          if (!dropped) {
            dropped = true
            response.destroy()
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0 }))
        },
      })
    )
    const model = await startLoopbackServer(
      defaultModelHandler({
        toolName: 'device.add',
        toolArgs: { sn: 'SN-AUTH', type: 1, state: 1, description: 'expired read authority' },
        answer: 'never',
      })
    )
    const host = makeHost({ capabilityInvokeGrant: { ttl: 10, advanceClock: 100 } })
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-read-authority-expired-key')
      const waits = await waitFor(async () => {
        const response = await fetch(`${booted.address}/runs/${runId}/waits`, { headers: headers() })
        if (response.status !== 200) return undefined
        const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
        return body.waits.length === 1 ? body.waits[0] : undefined
      })
      const decision = await fetch(`${booted.address}/runs/${runId}/waits/${waits.id}/decision`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decision.status)
      await waitFor(async () => (backend.requests.some((request) => request.method === 'POST') ? true : undefined), 10_000)
      const persisted = await waitWriteState(path, runId, (state) => state.operation?.outcome_kind === 'unknown' && state.call?.conclusion === 'unknown')
      await waitFor(async () => (host.calls.some((call) => call.action === 'capability.invoke') ? true : undefined), 10_000)
      expect(persisted.operation?.status).toBe('unknown')
      expect(persisted.verifications).toHaveLength(0)
      expect(persisted.terminalCount).toBe(0)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(backend.requests.filter((request) => request.method === 'GET')).toHaveLength(0)
      expect(model.requests).toHaveLength(1)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('bound-read expect mismatch is not attributed and never completes the write', async () => {
    const path = prepareLifecycle('b2-expect-mismatch')
    const capsetDir = writeCapsetDir('p02-40-expect-mismatch')
    mutateJsonFile(join(capsetDir, 'bindings', 'device.add.json'), (value) => {
      value.verify = {
        tool: 'device.list',
        args: { sn: '$.sn', current: 1, pageSize: 20 },
        expect: { path: '$.result.list[*].sn', allEquals: 'SN-MATCH' },
      }
    })
    let dropped = false
    const backend = await startLoopbackServer(
      defaultBackendHandler({
        postResponse: (_request, response) => {
          if (!dropped) {
            dropped = true
            response.destroy()
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0 }))
        },
        getResponse: (_request, response) => {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0, result: { list: [{ sn: 'SN-OTHER' }], pagination: { total: 1 } } }))
        },
      })
    )
    const model = await startLoopbackServer(
      defaultModelHandler({
        toolName: 'device.add',
        toolArgs: { sn: 'SN-EXPECT', type: 1, state: 1, description: 'expect mismatch write' },
        answer: 'never',
      })
    )
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path), makeGovernedDeps(host.host))
    try {
      const runId = await createRun(booted.address, 'p02-40-expect-mismatch-key')
      const waits = await waitFor(async () => {
        const response = await fetch(`${booted.address}/runs/${runId}/waits`, { headers: headers() })
        if (response.status !== 200) return undefined
        const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
        return body.waits.length === 1 ? body.waits[0] : undefined
      })
      const decision = await fetch(`${booted.address}/runs/${runId}/waits/${waits.id}/decision`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decision.status)
      await waitFor(async () => (backend.requests.some((request) => request.method === 'POST') ? true : undefined), 10_000)
      const persisted = await waitWriteState(path, runId, hasPersistedWriteBranch)
      expect(persisted.operation?.status).toBe('unknown')
      expect(persisted.operation?.outcome_kind).toBe('unknown')
      expect(persisted.call?.conclusion).toBe('unknown')
      expect(persisted.verifications.length).toBeGreaterThan(0)
      for (const verification of persisted.verifications) {
        if (verification.conclusion === null) continue
        expect(verification.conclusion).toBe('unknown')
        expect(verificationMatchedOperation(verification.receipt_json)).toBe(false)
      }
      expect(persisted.terminalCount).toBe(0)
      expect(persisted.finalizeReceiptCount).toBe(0)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(backend.requests.filter((request) => request.method === 'GET').length).toBeGreaterThanOrEqual(1)
      expect(model.requests).toHaveLength(1)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('bound read resolves a lost-response write after reopen without re-POSTing', async () => {
    const path = prepareLifecycle('b2-reopen-no-repost')
    const capsetDir = writeCapsetDir('p02-40-reopen-no-repost')
    let dropped = false
    const backend = await startLoopbackServer(
      defaultBackendHandler({
        postResponse: (_request, response) => {
          if (!dropped) {
            dropped = true
            response.destroy()
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0 }))
        },
      })
    )
    const model = await startLoopbackServer(
      defaultModelHandler({
        toolName: 'device.add',
        toolArgs: { sn: 'SN-REOPEN', type: 1, state: 1, description: 'reopen no repost' },
        answer: 'reopen verification answer',
      })
    )
    const host = makeHost()
    const env = baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path, { LODESTAR_APPROVAL_SWEEP_MS: '3600000' })
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    try {
      booted = await bootstrap(env, makeGovernedDeps(host.host))
      const runId = await createRun(booted.address, 'p02-40-reopen-no-repost-key')
      const waits = await waitFor(async () => {
        const response = await fetch(`${booted!.address}/runs/${runId}/waits`, { headers: headers() })
        if (response.status !== 200) return undefined
        const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
        return body.waits.length === 1 ? body.waits[0] : undefined
      })
      const decision = await fetch(`${booted.address}/runs/${runId}/waits/${waits.id}/decision`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decision.status)
      await waitFor(async () => (backend.requests.some((request) => request.method === 'POST') ? true : undefined), 10_000)
      const before = await waitWriteState(path, runId, (state) => state.operation?.outcome_kind === 'unknown' && state.call?.conclusion === 'unknown')
      expect(before.operation?.status).toBe('unknown')
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(backend.requests.filter((request) => request.method === 'GET')).toHaveLength(0)
      await booted.close()
      booted = undefined
      booted = await bootstrap(env, makeGovernedDeps(host.host))
      const resumed = await fetch(`${booted.address}/runs/${runId}/reauthorize`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': 'p02-40-reopen-no-repost-resume' },
        body: JSON.stringify({ kind: 'resume-credentials' }),
      })
      expect(resumed.status).toBe(202)
      const persisted = await waitWriteState(
        path,
        runId,
        (state) =>
          state.operation?.outcome_kind === 'succeeded' &&
          state.call?.conclusion === 'succeeded' &&
          state.terminalCount === 1 &&
          state.finalizeReceiptCount === 1,
        20_000
      )
      expect(persisted.operation?.status).toBe('succeeded')
      expect(persisted.operation?.outcome_outbound).toBe(1)
      expect(persisted.verifications.length).toBeGreaterThan(0)
      expect(
        persisted.verifications.some(
          (verification) => verification.conclusion === 'succeeded' && verificationMatchedOperation(verification.receipt_json) === true
        )
      ).toBe(true)
      expect(persisted.terminalCount).toBe(1)
      expect(persisted.finalizeReceiptCount).toBe(1)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(backend.requests.filter((request) => request.method === 'GET').length).toBeGreaterThanOrEqual(1)
    } finally {
      if (booted !== undefined) await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('B-4 verify mapping reuses runtime applyMapping for arrays, task context, nested paths and rejects missing path params', async () => {
    const capsetDir = writeCapsetDir('p02-40-b4-mapping')
    mutateJsonFile(join(capsetDir, 'bindings', 'device.list.json'), (value) => {
      const request = value.request as Record<string, unknown>
      request.path = '/device/{deviceId}'
      request.pathParams = { deviceId: '$.nested.id' }
      request.query = { sn: '$.sn', task: '$.id', nested: '$.nested.value' }
    })
    mutateJsonFile(join(capsetDir, 'bindings', 'device.add.json'), (value) => {
      value.verify = {
        tool: 'device.list',
        args: { sn: '$.items[*].sn', id: '{{ctx.task.id}}', nested: '$.nested' },
        expect: { path: '$.result.list[*].sn', notEmpty: true },
      }
    })
    const capset = await loadCapsetFromDisk({ dir: capsetDir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const tooling = createCapsetTooling({ capset })
    const call = tooling.buildVerifyHttp(
      'device.add',
      'device.list',
      { items: [{ sn: 'A' }, { sn: 'B' }], nested: { id: 'N-1', value: 'deep' } },
      'actor-1',
      'task-9'
    )
    expect(call.method).toBe('GET')
    expect(call.path).toBe('/device/N-1')
    expect(call.query).toEqual({ sn: ['A', 'B'], task: 'task-9', nested: 'deep' })
    expect(() => tooling.buildHttp('device.list', { nested: {} }, 'actor-1', 'task-9')).toThrow()
  })

  it('C-2 fails closed with zero HTTP when no business outbound credential is available', async () => {
    const path = prepareLifecycle('c2-no-credential')
    const capsetDir = writeCapsetDir('p02-40-c2-no-cred')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer(
      defaultModelHandler({ toolName: 'device.list', toolArgs: { current: 1, pageSize: 10, sn: 'SN-1' }, answer: 'C2 no credential answer' })
    )
    const host = makeHost()
    const booted = await bootstrap(baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path, { BACKEND_AUTHORIZATION: '' }), makeGovernedDeps(host.host))
    try {
      const created = await fetch(`${booted.address}/runs`, {
        method: 'POST',
        headers: {
          'x-test-subject': 'actor_p02_40',
          'x-test-domain': 'domain_p02_40',
          'content-type': 'application/json',
          'idempotency-key': 'p02-40-c2-no-cred-key',
        },
        body: JSON.stringify({ input: USER_SENTINEL }),
      })
      expect(created.status).toBe(202)
      const runId = ((await created.json()) as { readonly runId: string }).runId
      await waitFor(async () => (model.requests.length === 1 ? true : undefined), 5_000)
      const deferred = await fetch(`${booted.address}/runs/${runId}/snapshot`, { headers: headers() })
      expect(deferred.status).toBe(200)
      const deferredBody = (await deferred.json()) as { readonly run: { readonly status: string } }
      expect(['queued', 'running']).toContain(deferredBody.run.status)
      expect(backend.requests).toHaveLength(0)
      expect(model.requests).toHaveLength(1)
      expect(toolResultOf(path, runId)).toBeUndefined()
      const resumed = await fetch(`${booted.address}/runs/${runId}/reauthorize`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': 'p02-40-c2-no-cred-resume' },
        body: JSON.stringify({ kind: 'resume-credentials' }),
      })
      expect(resumed.status).toBe(202)
      const snapshot = await waitSnapshot(booted.address, runId, (value) => {
        const status = (value.run as { readonly status?: string }).status
        return status === 'completed' || status === 'failed' || status === 'cancelled'
      })
      expect((snapshot.run as { readonly status: string }).status).toBe('completed')
      expect(backend.requests).toHaveLength(1)
      expect(model.requests).toHaveLength(2)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('C-2 ignores GovernanceHost.outboundAuthorization and uses the accepted request Authorization', async () => {
    const path = prepareLifecycle('c2-host-authorization')
    const capsetDir = writeCapsetDir('p02-40-c2-host-auth')
    const backend = await startLoopbackServer(defaultBackendHandler())
    const model = await startLoopbackServer(
      defaultModelHandler({ toolName: 'device.list', toolArgs: { current: 1, pageSize: 10, sn: 'SN-1' }, answer: 'C2 host auth answer' })
    )
    const host = makeHost({ outboundAuthorization: () => 'Bearer host-provided-secret' })
    const booted = await bootstrap(
      baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path, { BACKEND_AUTHORIZATION: '', IDENTITY_MODE: 'header' }),
      makeGovernedDeps(host.host)
    )
    try {
      const runId = await createRun(booted.address, 'p02-40-c2-host-auth-key')
      await waitSnapshot(booted.address, runId, (value) => (value.run as { readonly status?: string }).status === 'completed')
      expect(backend.requests).toHaveLength(1)
      expect(backend.requests[0]!.headers.authorization).toBe(`Bearer ${BACKEND_SECRET}`)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  })

  it('real backend 401 and 403 on a consumed confirmed write keep unknown and never re-POST', async () => {
    for (const status of [401, 403] as const) {
      const path = prepareLifecycle(`real-reject-${status}`)
      const capsetDir = writeCapsetDir(`p02-40-real-reject-${status}`)
      const backend = await startLoopbackServer(
        defaultBackendHandler({
          postResponse: (_request, response) => {
            response.writeHead(status, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: status }))
          },
          getResponse: (_request, response) => {
            response.writeHead(status, { 'content-type': 'application/json' })
            response.end(JSON.stringify({ error: status }))
          },
        })
      )
      const model = await startLoopbackServer(
        defaultModelHandler({
          toolName: 'device.add',
          toolArgs: { sn: `SN-REJECT-${status}`, type: 1, state: 1, description: 'rejected write' },
          answer: 'rejected write answer',
        })
      )
      const host = makeHost()
      const booted = await bootstrap(
        baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path, { LODESTAR_APPROVAL_SWEEP_MS: '1000' }),
        makeGovernedDeps(host.host)
      )
      try {
        const runId = await createRun(booted.address, `p02-40-real-reject-${status}-key`)
        const waits = await waitFor(async () => {
          const response = await fetch(`${booted.address}/runs/${runId}/waits`, { headers: headers() })
          if (response.status !== 200) return undefined
          const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
          return body.waits.length === 1 ? body.waits[0] : undefined
        })
        const decision = await fetch(`${booted.address}/runs/${runId}/waits/${waits.id}/decision`, {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ decision: 'approve' }),
        })
        expect([200, 201]).toContain(decision.status)
        const persisted = await waitWriteState(
          path,
          runId,
          (state) => state.operation?.outcome_kind === 'unknown' && state.call?.conclusion === 'unknown',
          20_000
        )
        expect(persisted.operation?.status).toBe('unknown')
        expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
        const postsAfterReject = backend.requests.filter((request) => request.method === 'POST').length
        const getsAfterReject = backend.requests.filter((request) => request.method === 'GET').length
        await new Promise((resolve) => setTimeout(resolve, 1200))
        expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(postsAfterReject)
        expect(backend.requests.filter((request) => request.method === 'GET').length).toBeLessThanOrEqual(getsAfterReject + 1)
        const resumed = await fetch(`${booted.address}/runs/${runId}/reauthorize`, {
          method: 'POST',
          headers: { ...headers(), 'idempotency-key': `p02-40-real-reject-${status}-resume` },
          body: JSON.stringify({ kind: 'resume-credentials' }),
        })
        expect(resumed.status).toBe(202)
        await new Promise((resolve) => setTimeout(resolve, 150))
        expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
        const snapshot = await fetch(`${booted.address}/runs/${runId}/snapshot`, { headers: headers() })
        expect(snapshot.status).toBe(200)
        const operationStatus = await waitWriteState(path, runId, (state) => state.operation?.outcome_kind === 'unknown', 5_000)
        expect(operationStatus.operation?.status).toBe('unknown')
      } finally {
        await booted.close()
        await model.close()
        await backend.close()
      }
    }
  }, 30_000)

  it('restart with empty credentials performs zero verification claim/HTTP and only resumes after explicit token', async () => {
    const path = prepareLifecycle('restart-empty-creds')
    const capsetDir = writeCapsetDir('p02-40-restart-empty')
    let dropped = false
    const backend = await startLoopbackServer(
      defaultBackendHandler({
        postResponse: (_request, response) => {
          if (!dropped) {
            dropped = true
            response.destroy()
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0 }))
        },
      })
    )
    const model = await startLoopbackServer(
      defaultModelHandler({
        toolName: 'device.add',
        toolArgs: { sn: 'SN-RESTART', type: 1, state: 1, description: 'restart credential' },
        answer: 'restart empty credential answer',
      })
    )
    const host = makeHost()
    const env = baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path, { LODESTAR_APPROVAL_SWEEP_MS: '1000' })
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    try {
      booted = await bootstrap(env, makeGovernedDeps(host.host))
      const runId = await createRun(booted.address, 'p02-40-restart-empty-key')
      const waits = await waitFor(async () => {
        const response = await fetch(`${booted!.address}/runs/${runId}/waits`, { headers: headers() })
        if (response.status !== 200) return undefined
        const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
        return body.waits.length === 1 ? body.waits[0] : undefined
      })
      const decision = await fetch(`${booted.address}/runs/${runId}/waits/${waits.id}/decision`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decision.status)
      await waitWriteState(path, runId, (state) => state.operation?.outcome_kind === 'unknown', 20_000)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(backend.requests.filter((request) => request.method === 'GET')).toHaveLength(0)
      await booted.close()
      booted = undefined
      booted = await bootstrap(env, makeGovernedDeps(host.host))
      await new Promise((resolve) => setTimeout(resolve, 1200))
      const dormant = persistedWriteStateOf(path, runId)
      expect(dormant.operation?.outcome_kind).toBe('unknown')
      expect(dormant.verifications).toHaveLength(0)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(backend.requests.filter((request) => request.method === 'GET')).toHaveLength(0)
      const resumed = await fetch(`${booted.address}/runs/${runId}/reauthorize`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': 'p02-40-restart-empty-resume' },
        body: JSON.stringify({ kind: 'resume-credentials' }),
      })
      expect(resumed.status).toBe(202)
      const persisted = await waitWriteState(
        path,
        runId,
        (state) => state.operation?.outcome_kind === 'succeeded' && state.call?.conclusion === 'succeeded' && state.terminalCount === 1,
        20_000
      )
      expect(persisted.operation?.status).toBe('succeeded')
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(backend.requests.filter((request) => request.method === 'GET').length).toBeGreaterThanOrEqual(1)
      expect(persisted.verifications.some((verification) => verification.conclusion === 'succeeded')).toBe(true)
    } finally {
      if (booted !== undefined) await booted.close()
      await model.close()
      await backend.close()
    }
  }, 30_000)

  it('terminal cancellation retains accepted bound-read credential for a new verification attempt without resubmitting', async () => {
    const path = prepareLifecycle('terminal-retain-verify')
    const capsetDir = writeCapsetDir('p02-40-terminal-retain')
    let dropped = false
    const backend = await startLoopbackServer(
      defaultBackendHandler({
        postResponse: (_request, response) => {
          if (!dropped) {
            dropped = true
            response.destroy()
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 0 }))
        },
      })
    )
    const model = await startLoopbackServer(
      defaultModelHandler({
        toolName: 'device.add',
        toolArgs: { sn: 'SN-TERMINAL', type: 1, state: 1, description: 'terminal retention' },
        answer: 'terminal retention answer',
      })
    )
    const host = makeHost()
    const booted = await bootstrap(
      baseEnv(model.baseUrl, backend.baseUrl, capsetDir, path, { LODESTAR_APPROVAL_SWEEP_MS: '1000' }),
      makeGovernedDeps(host.host)
    )
    try {
      const runId = await createRun(booted.address, 'p02-40-terminal-retain-key')
      const waits = await waitFor(async () => {
        const response = await fetch(`${booted.address}/runs/${runId}/waits`, { headers: headers() })
        if (response.status !== 200) return undefined
        const body = (await response.json()) as { readonly waits: Array<{ readonly id: string; readonly kind: string }> }
        return body.waits.length === 1 ? body.waits[0] : undefined
      })
      const decision = await fetch(`${booted.address}/runs/${runId}/waits/${waits.id}/decision`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decision.status)
      await waitFor(async () => (backend.requests.some((request) => request.method === 'POST') ? true : undefined), 10_000)
      const cancelled = await fetch(`${booted.address}/runs/${runId}/cancel`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({}),
      })
      expect(cancelled.status).toBe(202)
      await waitFor(async () => {
        const state = persistedWriteStateOf(path, runId)
        return state.terminalCount === 1 ? true : undefined
      }, 10_000)
      const verified = await waitFor(async () => {
        const state = persistedWriteStateOf(path, runId)
        return state.verifications.some((verification) => verification.conclusion === 'succeeded') ? state : undefined
      }, 10_000)
      expect(verified.operation?.status).toBe('succeeded')
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      expect(backend.requests.filter((request) => request.method === 'GET').length).toBeGreaterThanOrEqual(1)
      expect(model.requests).toHaveLength(1)
    } finally {
      await booted.close()
      await model.close()
      await backend.close()
    }
  }, 20_000)
})
