import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import type { AuthorityRequest, RunExecutionAuthorizationBinding } from '@eosway/lodestar-control'
import { enableLifecycleGovernance, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'

import { startGovernedServer } from '../../../src/governed.js'
import type { GovernedHost } from '../../../src/identity.js'
import { loadSchemas } from '../../../src/schemas.js'

const tempDirs: string[] = []
const servers: Server[] = []
const startedServers: Array<Awaited<ReturnType<typeof startGovernedServer>>> = []
afterEach(async () => {
  while (startedServers.length > 0) await startedServers.pop()!.close()
  while (servers.length > 0) {
    const server = servers.pop()!
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function prepareDatabase(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-50-order-${prefix}-`))
  tempDirs.push(dir)
  const path = join(dir, 'runtime.db')
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
  return path
}

async function minimalCapset() {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-p02-50-order-capset-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'tools'), { recursive: true })
  mkdirSync(join(dir, 'bindings'), { recursive: true })
  writeFileSync(
    join(dir, 'capset.json'),
    JSON.stringify({ name: 'p02-50-order', version: '0.1.0', requiresKernel: '>=0.0.0', capabilities: { supported: [] } }),
    'utf8'
  )
  return loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
}

async function startModelServer(tool?: {
  readonly name: string
  readonly args: Record<string, unknown>
}): Promise<{ readonly url: string; readonly requests: number[] }> {
  const requests: number[] = []
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    requests.push(Date.now())
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString('utf8')
    let hasToolResult: boolean
    try {
      const parsed = raw.length > 0 ? (JSON.parse(raw) as { readonly messages?: readonly { readonly role?: string }[] }) : {}
      hasToolResult = parsed.messages?.some((message) => message.role === 'tool' || message.role === 'toolResult') === true
    } catch {
      hasToolResult = false
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
      response.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-p02-50-order',
          object: 'chat.completion.chunk',
          created: 1_700_000_000,
          model: 'p02-50-order-model',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`
      )
    if (tool !== undefined && !hasToolResult) {
      chunk(
        {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_p02_50_wait',
              type: 'function',
              function: { name: tool.name, arguments: JSON.stringify(tool.args) },
            },
          ],
        },
        null
      )
      chunk({}, 'tool_calls')
    } else {
      chunk({ role: 'assistant', content: 'order answer' }, null)
      chunk({}, 'stop')
    }
    response.write('data: [DONE]\n\n')
    response.end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('model server address unavailable')
  return { url: `http://127.0.0.1:${address.port}/v1`, requests }
}

function makeHost() {
  let modelAllowed = false
  let executionGate: { readonly entered: () => void; readonly release: Promise<void> } | undefined
  const executionCalls: number[] = []
  const fixture = {
    executionCalls,
    setModelAllowed(value: boolean) {
      modelAllowed = value
    },
    setExecutionGate(gate: { readonly entered: () => void; readonly release: Promise<void> } | undefined) {
      executionGate = gate
    },
    authority: {
      async authorize(request: AuthorityRequest) {
        if (request.action === 'model.request' && !modelAllowed) {
          return { outcome: 'denied' as const, reason: 'temporarily-denied' }
        }
        return {
          outcome: 'granted' as const,
          scope: request.scope,
          validUntil: request.now + 60_000,
          proofRef: `proof-${request.action}`,
          fieldScope: request.fieldScope,
        }
      },
    },
    clock: { now: () => 1_700_000_000_000 },
    observeInvalidation() {
      return () => {}
    },
    async authorizeRunExecution(input: RunExecutionAuthorizationBinding & { readonly now: number }) {
      executionCalls.push(Date.now())
      if (executionGate !== undefined) {
        executionGate.entered()
        await executionGate.release
      }
      return {
        outcome: 'granted' as const,
        scope: input.scope,
        runId: input.runId,
        roundId: input.roundId,
        requestRevision: input.requestRevision,
        pendingStep: input.pendingStep,
        checkpointRevision: input.checkpointRevision,
        proofRef: `exec-proof-${input.roundId}-${input.requestRevision}`,
        grantValidUntil: input.now + 30_000,
      }
    },
  }
  return fixture satisfies GovernedHost & {
    setModelAllowed(value: boolean): void
    setExecutionGate(gate: { readonly entered: () => void; readonly release: Promise<void> } | undefined): void
  }
}

function env(databasePath: string, modelUrl: string) {
  return {
    BACKEND_BASE_URL: 'http://127.0.0.1:1/api',
    CAPSET_DIR: '/tmp/p02-50-unused-capset',
    MODEL_BASE_URL: modelUrl,
    MODEL_API_KEY: 'p02-50-model-key',
    MODEL_ID: 'p02-50-order-model',
    LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
    LODESTAR_SCOPE_POLICY: 'off',
    LODESTAR_WRITE_TOOLS: 'off',
    LODESTAR_DB_PATH: databasePath,
    LODESTAR_APPROVAL_SWEEP_MS: '1000',
  } as const
}

const headers = {
  'x-lodestar-user': 'v1;id=actor_a;u=Actor%20A',
  authorization: 'Bearer p02-50-request-token',
  'content-type': 'application/json',
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('condition timed out')
}

function openRound(databasePath: string, runId: string): { blockId: string; revision: number } {
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const row = db
      .prepare(
        `SELECT b.block_id AS blockId, b.opening_revision AS revision
         FROM runtime_lifecycle_authorization_rounds r
         JOIN runtime_authorization_blocks b ON b.run_id = r.run_id AND b.round_id = r.round_id
         WHERE r.run_id = ? AND r.status = 'open'
         ORDER BY r.rowid DESC LIMIT 1`
      )
      .get(runId) as { blockId: string; revision: number } | undefined
    if (row === undefined) throw new Error('open round not found')
    return row
  } finally {
    db.close()
  }
}

async function startBackendServer(): Promise<{ readonly url: string; readonly requests: Array<{ readonly method: string; readonly url: string }> }> {
  const requests: Array<{ readonly method: string; readonly url: string }> = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    requests.push({ method: request.method ?? '', url: request.url ?? '' })
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/api/device') {
      const sn = url.searchParams.get('sn') ?? 'SN-50'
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
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('backend address unavailable')
  return { url: `http://127.0.0.1:${address.port}`, requests }
}

async function writeCapsetDir(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-p02-50-order-capset-tool-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'tools'), { recursive: true })
  mkdirSync(join(dir, 'bindings'), { recursive: true })
  writeFileSync(
    join(dir, 'capset.json'),
    JSON.stringify({
      name: 'p02-50-order-tools',
      version: '0.1.0',
      requiresKernel: '>=0.0.0',
      sources: {
        deviceList: { method: 'GET', path: '/device', dataScope: 'global' },
        deviceAdd: { method: 'POST', path: '/device/add', dataScope: 'global' },
      },
      capabilities: { supported: ['device.list', 'device.add'] },
    }),
    'utf8'
  )
  writeFileSync(
    join(dir, 'tools', 'device.list.json'),
    JSON.stringify({
      name: 'device.list',
      version: '0.1.0',
      title: 'Device list',
      description: 'List devices',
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
        properties: { current: { type: 'integer' }, pageSize: { type: 'integer' }, sn: { type: 'string' } },
      },
      outputSchema: { type: 'object', required: ['error'], properties: { error: { type: 'integer' }, result: { type: 'object' } } },
      timeoutMs: 5_000,
      retry: { maxAttempts: 0 },
      audit: { logInput: true },
    }),
    'utf8'
  )
  writeFileSync(
    join(dir, 'tools', 'device.add.json'),
    JSON.stringify({
      name: 'device.add',
      version: '0.1.0',
      title: 'Device add',
      description: 'Add device',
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
        properties: { sn: { type: 'string' }, type: { type: 'integer' }, state: { type: 'integer' }, description: { type: 'string' } },
      },
      outputSchema: { type: 'object', required: ['error'], properties: { error: { type: 'integer' }, msg: { type: 'string' } } },
      confirmation: { required: true, card: 'create', ttlSeconds: 120 },
      idempotency: { required: true, ttlSeconds: 86_400 },
      timeoutMs: 5_000,
      retry: { maxAttempts: 0 },
      audit: { logInput: true, logOutput: true },
    }),
    'utf8'
  )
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

describe('P02-50 lifecycle command gate order over real HTTP', () => {
  it('returns 409 conversation_busy for concurrent reauthorize/cancel/resume while the first request holds the gate', async () => {
    const databasePath = prepareDatabase('gate')
    const capset = await minimalCapset()
    const fixture = makeHost()
    const model = await startModelServer()
    const started = await startGovernedServer(env(databasePath, model.url), {
      governanceHost: fixture,
      signals: false,
      loadCapset: async () => capset,
      listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
    })
    startedServers.push(started)
    const address = started.address.replace(/\/$/, '')
    const created = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-order-create' },
      body: JSON.stringify({ input: 'blocked for gate' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'waiting'
    })
    const round = openRound(databasePath, runId)
    fixture.setModelAllowed(true)

    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve
    })
    fixture.setExecutionGate({ entered, release: releasePromise })

    const executionBefore = fixture.executionCalls.length
    const first = fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-order-gate-fresh' },
      body: JSON.stringify({ blockId: round.blockId, requestRevision: round.revision }),
    })
    await enteredPromise

    const busyReauthorize = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-order-gate-second' },
      body: JSON.stringify({ blockId: round.blockId, requestRevision: round.revision }),
    })
    const busyReauthorizeBody = (await busyReauthorize.json()) as Record<string, unknown>
    const busyCancel = await fetch(`${address}/runs/${runId}/cancel`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    const busyCancelBody = (await busyCancel.json()) as Record<string, unknown>
    const busyResume = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-order-gate-resume' },
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    const busyResumeBody = (await busyResume.json()) as Record<string, unknown>
    expect(fixture.executionCalls).toHaveLength(executionBefore + 1)
    release()
    fixture.setExecutionGate(undefined)
    expect(busyReauthorize.status).toBe(409)
    expect(busyReauthorizeBody).toMatchObject({ error: 'conversation_busy' })
    expect(busyCancel.status).toBe(409)
    expect(busyCancelBody).toMatchObject({ error: 'conversation_busy' })
    expect(busyResume.status).toBe(409)
    expect(busyResumeBody).toMatchObject({ error: 'conversation_busy' })
    const firstResponse = await first
    expect(firstResponse.status).toBe(202)
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'completed'
    })
    expect(model.requests).toHaveLength(1)
    expect(fixture.executionCalls).toHaveLength(executionBefore + 1)
  })

  it('accepts a qualified approval decision over HTTP and drives the run once with the request credential', async () => {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase('wait')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    const backend = await startBackendServer()
    const model = await startModelServer({ name: 'device.add', args: { sn: 'SN-50', type: 1, state: 1, description: 'wait device' } })
    const started = await startGovernedServer(
      { ...env(databasePath, model.url), BACKEND_BASE_URL: `${backend.url}/api`, LODESTAR_WRITE_TOOLS: 'on' },
      {
        governanceHost: fixture,
        signals: false,
        loadCapset: async () => capset,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    startedServers.push(started)
    const address = started.address.replace(/\/$/, '')
    fixture.setModelAllowed(true)
    const created = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-order-wait-create' },
      body: JSON.stringify({ input: 'write wait' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    let waitId: string | undefined
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { readonly waits?: readonly { readonly id?: string; readonly kind?: string }[] }
      const wait = body.waits?.find((candidate) => candidate.kind === 'approval')
      waitId = wait?.id
      return waitId !== undefined
    })
    const decided = await fetch(`${address}/runs/${runId}/waits/${waitId}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect([200, 201]).toContain(decided.status)
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'completed'
    })
    expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
    expect(model.requests).toHaveLength(2)
  })
})
