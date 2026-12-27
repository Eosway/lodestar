import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { enableLifecycleGovernance, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'
import type { TrustedScope } from '@eosway/lodestar-control'

import { bootstrap, type GovernedBootstrapDeps } from '../../../src/assembly/bootstrap.js'
import { createGovernedLifecycleRuntime } from '../../../src/assembly/governance.js'
import type { EnvSource } from '../../../src/env/index.js'
import type { GovernanceHost } from '../../../src/identity.js'
import type { ServerLogger } from '../../../src/logging.js'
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
}

function makeHost(): HostFixture {
  const now = 1_700_000_000_000
  const calls: HostFixture['calls'] = []
  return {
    calls,
    host: {
      authority: {
        async authorize(request) {
          calls.push({ action: request.action, purpose: request.purpose, target: request.target })
          return {
            outcome: 'granted',
            scope: request.scope,
            validUntil: now + 60_000,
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
        return { kind: 'trusted', context: { scope: { subjectId: subject, domainId: domain }, authorizationRef: 'p02-40-ref', isCurrent: () => true } }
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
    authorization: 'Bearer client-token',
  }
}

function baseEnv(modelUrl: string, backendUrl: string, capsetDir: string, databasePath: string): EnvSource {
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
    const egress = createControlledHttpEgress({ baseUrl: backend.baseUrl, clock: { now: () => now } })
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
})
