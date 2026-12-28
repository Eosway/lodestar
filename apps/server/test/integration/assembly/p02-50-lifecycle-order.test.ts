import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import type { AuthorityRequest, RunExecutionAuthorizationBinding } from '@eosway/lodestar-control'
import { enableLifecycleGovernance, openLifecycleGovernedSqliteStore, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'

import { startGovernedServer } from '../../../src/governed.js'
import type { GovernedHost } from '../../../src/identity.js'
import { loadSchemas } from '../../../src/schemas.js'
import { createLogger } from '../../../src/logging.js'
import { composeGoverned } from '../../../src/assembly/compose.js'
import { readSettings } from '../../../src/assembly/settings.js'
import { createRunCredentialBindings } from '../../../src/assembly/run-credentials.js'

const verificationInjection = vi.hoisted(() => ({
  recordFailures: [] as Array<{ readonly kind: string; readonly message: string }>,
  cleanupFactFailures: [] as Array<{ readonly kind: string; readonly message: string }>,
}))

const controlCalls = vi.hoisted(() => ({
  registerAdmissionGate: 0,
  releaseAdmissionGate: 0,
  requestWake: 0,
  drainPendingWake: 0,
  drive: 0,
  submitWaitInput: 0,
  decideWait: 0,
  cancelRun: 0,
  reauthorize: 0,
  resumeAuthorization: 0,
}))

vi.mock('@eosway/lodestar-control', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eosway/lodestar-control')>()
  return {
    ...actual,
    createLifecycleApplication(deps: Parameters<typeof actual.createLifecycleApplication>[0]) {
      const lifecycle = deps.lifecycle as unknown as {
        recordVerificationEvidence?: (...args: unknown[]) => Promise<unknown>
      }
      if (typeof lifecycle.recordVerificationEvidence === 'function') {
        const original = lifecycle.recordVerificationEvidence
        lifecycle.recordVerificationEvidence = async (...args: unknown[]) => {
          const failure = verificationInjection.recordFailures.shift()
          if (failure !== undefined) return { ok: false as const, failure }
          return original.apply(lifecycle, args)
        }
      }
      const cleanupLifecycle = deps.lifecycle as unknown as {
        readVerificationCleanupFact?: (...args: unknown[]) => Promise<unknown>
      }
      if (typeof cleanupLifecycle.readVerificationCleanupFact === 'function') {
        const originalCleanup = cleanupLifecycle.readVerificationCleanupFact
        cleanupLifecycle.readVerificationCleanupFact = async (...args: unknown[]) => {
          const failure = verificationInjection.cleanupFactFailures.shift()
          if (failure !== undefined) return { ok: false as const, failure }
          return originalCleanup.apply(cleanupLifecycle, args)
        }
      }
      const app = actual.createLifecycleApplication(deps) as unknown as Record<string, unknown>
      for (const name of [
        'registerAdmissionGate',
        'releaseAdmissionGate',
        'requestWake',
        'drainPendingWake',
        'drive',
        'submitWaitInput',
        'decideWait',
        'cancelRun',
        'reauthorize',
        'resumeAuthorization',
      ] as const) {
        const original = app[name]
        if (typeof original === 'function') {
          app[name] = (...args: unknown[]) => {
            controlCalls[name] += 1
            return (original as (...values: unknown[]) => unknown).apply(app, args)
          }
        }
      }
      return app as unknown as ReturnType<typeof actual.createLifecycleApplication>
    },
  }
})

const tempDirs: string[] = []
const servers: Server[] = []
const startedServers: Array<Awaited<ReturnType<typeof startGovernedServer>>> = []
beforeEach(() => {
  for (const key of Object.keys(controlCalls) as Array<keyof typeof controlCalls>) controlCalls[key] = 0
  verificationInjection.recordFailures.length = 0
  verificationInjection.cleanupFactFailures.length = 0
})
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
  let authorityGate: { readonly entered: () => void; readonly release: Promise<void> } | undefined
  const executionCalls: number[] = []
  const authorityCalls: Array<{ readonly action: string; readonly authorizationRef: string | undefined }> = []
  const invalidationListeners: Array<() => void> = []
  const fixture = {
    executionCalls,
    authorityCalls,
    setModelAllowed(value: boolean) {
      modelAllowed = value
    },
    setExecutionGate(gate: { readonly entered: () => void; readonly release: Promise<void> } | undefined) {
      executionGate = gate
    },
    setAuthorityGate(gate: { readonly entered: () => void; readonly release: Promise<void> } | undefined) {
      authorityGate = gate
    },
    triggerInvalidation() {
      for (const listener of [...invalidationListeners]) listener()
    },
    authority: {
      async authorize(request: AuthorityRequest) {
        authorityCalls.push({ action: request.action, authorizationRef: request.authorizationRef })
        if (authorityGate !== undefined) {
          authorityGate.entered()
          await authorityGate.release
        }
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
    observeInvalidation(_input: unknown, listener: () => void) {
      invalidationListeners.push(listener)
      return () => {
        const index = invalidationListeners.indexOf(listener)
        if (index >= 0) invalidationListeners.splice(index, 1)
      }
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

async function startBackendServer(
  options: {
    readonly dropFirstPost?: boolean
    readonly getGate?: { readonly entered: () => void; readonly release: Promise<void> }
    readonly getResponse?: (
      index: number
    ) => { readonly status: number; readonly body?: unknown } | Promise<{ readonly status: number; readonly body?: unknown }>
  } = {}
): Promise<{ readonly url: string; readonly requests: Array<{ readonly method: string; readonly url: string }> }> {
  const requests: Array<{ readonly method: string; readonly url: string }> = []
  let postDropped = false
  let getCount = 0
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    requests.push({ method: request.method ?? '', url: request.url ?? '' })
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname === '/api/device') {
      if (options.getGate !== undefined) {
        options.getGate.entered()
        await options.getGate.release
      }
      if (options.getResponse !== undefined) {
        const reply = await options.getResponse(getCount)
        getCount += 1
        response.writeHead(reply.status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(reply.body ?? {}))
        return
      }
      const sn = url.searchParams.get('sn') ?? 'SN-50'
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 0, result: { list: [{ sn }], pagination: { total: 1 } } }))
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/device/add') {
      if (options.dropFirstPost === true && !postDropped) {
        postDropped = true
        response.destroy()
        return
      }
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

function convertWaitToInput(databasePath: string, waitId: string, expiresAt?: number): void {
  const db = new DatabaseSync(databasePath)
  try {
    const wait = db.prepare('SELECT operation_id FROM runtime_waits WHERE id = ?').get(waitId) as { readonly operation_id?: string } | undefined
    if (wait?.operation_id === undefined) throw new Error('wait not found')
    db.prepare(
      "UPDATE runtime_waits SET kind = 'input', form_json = ?, card_json = NULL, summary = ?, tool_kind = 'business.query', expires_at = COALESCE(?, expires_at) WHERE id = ?"
    ).run(JSON.stringify({ missing: ['description'], fields: [] }), 'device.add input', expiresAt ?? null, waitId)
    db.prepare("UPDATE runtime_operations SET status = 'awaiting_input', updated_at = updated_at WHERE id = ?").run(wait.operation_id)
  } finally {
    db.close()
  }
}

async function startFetchBackend(mode: 'resolve' | 'reject' | 'timeout'): Promise<{
  readonly url: string
  readonly requests: Array<{ readonly method: string; readonly url: string }>
  readonly entered: () => Promise<void>
  readonly release: () => void
}> {
  const requests: Array<{ readonly method: string; readonly url: string }> = []
  let resolveEntered!: () => void
  const enteredPromise = new Promise<void>((resolve) => {
    resolveEntered = resolve
  })
  let releaseGate!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    requests.push({ method: request.method ?? '', url: request.url ?? '' })
    if (mode === 'reject') {
      request.socket.destroy()
      return
    }
    if (mode === 'timeout') {
      resolveEntered()
      await new Promise(() => {})
      return
    }
    resolveEntered()
    await gate
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const sn = url.searchParams.get('sn') ?? 'SN-FETCH'
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 0, result: { list: [{ sn }], pagination: { total: 1 } } }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fetch backend address unavailable')
  const entered = async (): Promise<void> => {
    if (mode === 'reject') return
    await Promise.race([enteredPromise, new Promise<void>((resolve) => setTimeout(resolve, 5_000))])
  }
  return { url: `http://127.0.0.1:${address.port}`, requests, entered, release: () => releaseGate() }
}

function capsetWithReadTimeout(dir: string, timeoutMs: number): void {
  const file = join(dir, 'tools', 'device.list.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  manifest.timeoutMs = timeoutMs
  writeFileSync(file, JSON.stringify(manifest), 'utf8')
}

function markRunDeterminateForCleanup(databasePath: string, runId: string): void {
  const db = new DatabaseSync(databasePath)
  try {
    const dispatch = db.prepare('SELECT operation_id FROM runtime_lifecycle_dispatches WHERE run_id = ? LIMIT 1').get(runId) as
      { readonly operation_id?: string } | undefined
    if (dispatch?.operation_id === undefined) throw new Error('dispatch not found')
    db.prepare("UPDATE runtime_lifecycle_calls SET conclusion = 'succeeded' WHERE run_id = ? AND operation_id = ?").run(runId, dispatch.operation_id)
    db.prepare("UPDATE runtime_operations SET status = 'succeeded', outcome_kind = 'succeeded' WHERE id = ? AND run_id = ?").run(dispatch.operation_id, runId)
  } finally {
    db.close()
  }
}

async function resumeVerification(address: string, runId: string, key: string, token?: string): Promise<void> {
  const response = await fetch(`${address}/runs/${runId}/reauthorize`, {
    method: 'POST',
    headers: {
      ...headers,
      ...(token === undefined ? {} : { authorization: token }),
      'idempotency-key': key,
    },
    body: JSON.stringify({ kind: 'resume-credentials' }),
  })
  expect(response.status).toBe(202)
}

async function readCleanupPersistenceProof(
  databasePath: string,
  runId: string
): Promise<{
  readonly page: readonly unknown[]
  readonly cleanupFact: { readonly attempts: number; readonly callConclusion?: string; readonly operationOutcomeKind?: string } | null
}> {
  const db = new DatabaseSync(databasePath, { readOnly: true })
  let subjectId: string
  let domainId: string
  let dispatchId: string
  try {
    const admission = db.prepare('SELECT subject_id AS subjectId, domain_id AS domainId FROM runtime_governance_run_admissions WHERE run_id = ?').get(runId) as
      { readonly subjectId?: string; readonly domainId?: string } | undefined
    const dispatch = db.prepare('SELECT dispatch_id FROM runtime_lifecycle_dispatches WHERE run_id = ? LIMIT 1').get(runId) as
      { readonly dispatch_id?: string } | undefined
    if (admission?.subjectId === undefined || admission.domainId === undefined || dispatch?.dispatch_id === undefined) {
      throw new Error('cleanup proof scope missing')
    }
    subjectId = admission.subjectId
    domainId = admission.domainId
    dispatchId = dispatch.dispatch_id
  } finally {
    db.close()
  }
  const store = openLifecycleGovernedSqliteStore(databasePath)
  try {
    const scope = { subjectId: subjectId as never, domainId: domainId as never }
    const page = await store.lifecycle.readPendingVerificationPage({ scope })
    if (!page.ok) throw new Error('normal page read failed')
    const fact = await store.lifecycle.readVerificationCleanupFact?.({
      scope,
      runId: runId as never,
      dispatchId: dispatchId as never,
    })
    const wrongScope = await store.lifecycle.readVerificationCleanupFact?.({
      scope: { subjectId: 'other-subject' as never, domainId: 'other-domain' as never },
      runId: runId as never,
      dispatchId: dispatchId as never,
    })
    const wrongRun = await store.lifecycle.readVerificationCleanupFact?.({
      scope,
      runId: 'run_other' as never,
      dispatchId: dispatchId as never,
    })
    expect(wrongScope === undefined || (wrongScope.ok && wrongScope.value === null)).toBe(true)
    expect(wrongRun === undefined || (wrongRun.ok && wrongRun.value === null)).toBe(true)
    return {
      page: page.value,
      cleanupFact: fact !== undefined && fact.ok ? fact.value : null,
    }
  } finally {
    store.close()
  }
}

async function startCanceledUnknownRun(address: string, databasePath: string, prefix: string): Promise<string> {
  const created = await fetch(`${address}/runs`, {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': `${prefix}-create` },
    body: JSON.stringify({ input: 'cleanup verification' }),
  })
  expect(created.status).toBe(202)
  const { runId } = (await created.json()) as { readonly runId: string }
  let waitId: string | undefined
  await waitUntil(async () => {
    const response = await fetch(`${address}/runs/${runId}/waits`, { headers })
    if (response.status !== 200) return false
    const body = (await response.json()) as { readonly waits?: readonly { readonly id?: string; readonly kind?: string }[] }
    waitId = body.waits?.find((candidate) => candidate.kind === 'approval')?.id
    return waitId !== undefined
  })
  const decided = await fetch(`${address}/runs/${runId}/waits/${waitId}/decision`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision: 'approve' }),
  })
  expect([200, 201]).toContain(decided.status)
  await waitUntil(async () => {
    const db = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const row = db.prepare("SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ? AND outcome_kind = 'unknown'").get(runId) as {
        readonly count?: number
      }
      return Number(row.count ?? 0) >= 1
    } finally {
      db.close()
    }
  })
  const cancelled = await fetch(`${address}/runs/${runId}/cancel`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  })
  expect(cancelled.status).toBe(202)
  await waitUntil(async () => {
    const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
    if (response.status !== 200) return false
    return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'cancelled'
  })
  return runId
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

  it('real HTTP Wait decide qualified/replay/conflict matrix uses request ctx authorizationRef and releases gate exactly once', async () => {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase('wait-matrix')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    const backend = await startBackendServer()
    const model = await startModelServer({ name: 'device.add', args: { sn: 'SN-MATRIX', type: 1, state: 1, description: 'matrix device' } })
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
      headers: { ...headers, 'idempotency-key': 'p02-50-wait-matrix-create' },
      body: JSON.stringify({ input: 'wait matrix' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    let waitId: string | undefined
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { readonly waits?: readonly { readonly id?: string; readonly kind?: string }[] }
      waitId = body.waits?.find((candidate) => candidate.kind === 'approval')?.id
      return waitId !== undefined
    })
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    const resetCounters = () => {
      for (const key of Object.keys(controlCalls) as Array<keyof typeof controlCalls>) controlCalls[key] = 0
    }
    resetCounters()
    bindSpy.mockClear()
    fixture.authorityCalls.length = 0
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
    expect(bindSpy).toHaveBeenCalledTimes(1)
    expect(controlCalls.requestWake).toBe(1)
    expect(controlCalls.releaseAdmissionGate).toBe(1)
    expect(controlCalls.drainPendingWake).toBe(1)
    expect(controlCalls.drive).toBe(0)
    expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
    expect(model.requests).toHaveLength(2)
    expect(fixture.authorityCalls.find((call) => call.action === 'model.request')?.authorizationRef).toBe('header-user:actor_a')

    resetCounters()
    bindSpy.mockClear()
    const replay = await fetch(`${address}/runs/${runId}/waits/${waitId}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect(replay.status).toBe(200)
    expect(bindSpy).not.toHaveBeenCalled()
    expect(controlCalls.requestWake).toBe(0)
    expect(controlCalls.drive).toBe(0)

    const conflictScenario = await fetch(`${address}/runs/${runId}/waits/${waitId}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'reject' }),
    })
    expect(conflictScenario.status).toBe(409)
    expect(controlCalls.drive).toBe(0)
  })

  it('real HTTP conflicting Wait decide and missing wait leave zero bind/wake/drive side effects', async () => {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase('wait-conflict')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    const backend = await startBackendServer()
    const model = await startModelServer({ name: 'device.add', args: { sn: 'SN-CONFLICT', type: 1, state: 1, description: 'conflict device' } })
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
      headers: { ...headers, 'idempotency-key': 'p02-50-wait-conflict-create' },
      body: JSON.stringify({ input: 'wait conflict' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    let waitId: string | undefined
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { readonly waits?: readonly { readonly id?: string; readonly kind?: string }[] }
      waitId = body.waits?.find((candidate) => candidate.kind === 'approval')?.id
      return waitId !== undefined
    })
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    for (const key of Object.keys(controlCalls) as Array<keyof typeof controlCalls>) controlCalls[key] = 0
    bindSpy.mockClear()
    const wrongMethod = await fetch(`${address}/runs/${runId}/waits/${waitId}/input`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-wait-conflict-wrong-method' },
      body: JSON.stringify({ inputVersion: 1, values: {} }),
    })
    expect(wrongMethod.status).toBe(409)
    const missing = await fetch(`${address}/runs/${runId}/waits/wait_missing/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect(missing.status).toBe(404)
    expect(bindSpy).not.toHaveBeenCalled()
    expect(controlCalls.requestWake).toBe(0)
    expect(controlCalls.drive).toBe(0)
    expect(controlCalls.releaseAdmissionGate).toBe(1)
    expect(controlCalls.drainPendingWake).toBe(1)
  })

  it('gate rejection has zero bind/wake/release/drain/control-command side effects while first request succeeds', async () => {
    const databasePath = prepareDatabase('gate-side-effects')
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
      headers: { ...headers, 'idempotency-key': 'p02-50-gate-side-create' },
      body: JSON.stringify({ input: 'gate side effects' }),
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
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    for (const key of Object.keys(controlCalls) as Array<keyof typeof controlCalls>) controlCalls[key] = 0
    bindSpy.mockClear()
    const first = fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-gate-side-fresh' },
      body: JSON.stringify({ blockId: round.blockId, requestRevision: round.revision }),
    })
    await enteredPromise
    const callsBefore = { ...controlCalls }
    const bindBefore = bindSpy.mock.calls.length
    const busyReauthorize = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-gate-side-second' },
      body: JSON.stringify({ blockId: round.blockId, requestRevision: round.revision }),
    })
    const busyCancel = await fetch(`${address}/runs/${runId}/cancel`, { method: 'POST', headers, body: JSON.stringify({}) })
    const busyResume = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-gate-side-resume' },
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect(busyReauthorize.status).toBe(409)
    expect(busyCancel.status).toBe(409)
    expect(busyResume.status).toBe(409)
    expect(controlCalls).toEqual(callsBefore)
    expect(bindSpy.mock.calls.length).toBe(bindBefore)
    release()
    fixture.setExecutionGate(undefined)
    expect((await first).status).toBe(202)
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'completed'
    })
  })

  it('close-before-publish rejects publish/register/wake and preserves only the committed admission fact', async () => {
    const databasePath = prepareDatabase('close-before-publish')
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
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve
    })
    fixture.setAuthorityGate({ entered, release: releasePromise })
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    for (const key of Object.keys(controlCalls) as Array<keyof typeof controlCalls>) controlCalls[key] = 0
    bindSpy.mockClear()
    const request = fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-close-before-create' },
      body: JSON.stringify({ input: 'close before publish' }),
    })
    await enteredPromise
    const closing = started.close()
    release()
    fixture.setAuthorityGate(undefined)
    await closing.catch(() => undefined)
    await request.catch(() => undefined)
    expect(bindSpy).not.toHaveBeenCalled()
    expect(controlCalls.requestWake).toBe(0)
    expect(controlCalls.registerAdmissionGate).toBe(0)
    expect(controlCalls.releaseAdmissionGate).toBe(0)
    expect(controlCalls.drainPendingWake).toBe(0)
    expect(controlCalls.drive).toBe(0)
    const db = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const count = Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as { readonly count: number }).count)
      expect(count).toBe(0)
    } finally {
      db.close()
    }
  }, 20_000)

  it('observeInvalidation clears credentials and uses the safe public drive wrapper with no side effect after close', async () => {
    const databasePath = prepareDatabase('invalidate-547')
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
      headers: { ...headers, 'idempotency-key': 'p02-50-invalidation-create' },
      body: JSON.stringify({ input: 'waiting for invalidation' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'waiting'
    })
    expect(started.credentials.currentCount()).toBeGreaterThan(0)
    const stream = await fetch(`${address}/runs/${runId}/events`, {
      headers: { ...headers, accept: 'text/event-stream' },
    })
    const reader = stream.body?.getReader()
    if (reader !== undefined) await reader.read()
    fixture.triggerInvalidation()
    await waitUntil(async () => started.credentials.currentCount() === 0)
    if (reader !== undefined) await reader.cancel().catch(() => undefined)
    const snapshot = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
    expect(snapshot.status).toBe(200)
  })

  it('real HTTP Wait submit input returns nextWait with publish only, replays idempotently, and leaves open wait on expired/conflict', async () => {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase('wait-submit')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    const backend = await startBackendServer()
    const model = await startModelServer({ name: 'device.add', args: { sn: 'SN-SUBMIT', type: 1, state: 1, description: 'submit device' } })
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
      headers: { ...headers, 'idempotency-key': 'p02-50-wait-submit-create' },
      body: JSON.stringify({ input: 'wait submit' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    let waitId: string | undefined
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { readonly waits?: readonly { readonly id?: string; readonly kind?: string }[] }
      waitId = body.waits?.find((candidate) => candidate.kind === 'approval')?.id
      return waitId !== undefined
    })
    convertWaitToInput(databasePath, waitId!)
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    for (const key of Object.keys(controlCalls) as Array<keyof typeof controlCalls>) controlCalls[key] = 0
    bindSpy.mockClear()
    const submit = await fetch(`${address}/runs/${runId}/waits/${waitId}/input`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-wait-submit-key' },
      body: JSON.stringify({ inputVersion: 1, values: { description: 'updated via wait input' } }),
    })
    expect(submit.status).toBe(201)
    const submitBody = (await submit.json()) as Record<string, unknown>
    expect(submitBody).toMatchObject({ waitId, operationStatus: 'awaiting_approval' })
    expect(bindSpy).toHaveBeenCalledTimes(1)
    expect(controlCalls.requestWake).toBe(0)
    expect(controlCalls.releaseAdmissionGate).toBe(1)
    expect(controlCalls.drainPendingWake).toBe(1)
    expect(controlCalls.drive).toBe(0)
    let nextWaitId: string | undefined
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { readonly waits?: readonly { readonly id?: string; readonly kind?: string }[] }
      nextWaitId = body.waits?.find((candidate) => candidate.kind === 'approval' && candidate.id !== waitId)?.id
      return nextWaitId !== undefined
    })
    for (const key of Object.keys(controlCalls) as Array<keyof typeof controlCalls>) controlCalls[key] = 0
    bindSpy.mockClear()
    const replay = await fetch(`${address}/runs/${runId}/waits/${waitId}/input`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-wait-submit-key' },
      body: JSON.stringify({ inputVersion: 1, values: { description: 'updated via wait input' } }),
    })
    expect(replay.status).toBe(200)
    expect(bindSpy).not.toHaveBeenCalled()
    expect(controlCalls.requestWake).toBe(0)
    expect(controlCalls.drive).toBe(0)

    // Expired input wait remains open and has zero side effects.
    const createdExpired = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-wait-submit-expired-create' },
      body: JSON.stringify({ input: 'expired submit wait' }),
    })
    expect(createdExpired.status).toBe(202)
    const expiredRunId = ((await createdExpired.json()) as { readonly runId: string }).runId
    let expiredWaitId: string | undefined
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${expiredRunId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { readonly waits?: readonly { readonly id?: string; readonly kind?: string }[] }
      expiredWaitId = body.waits?.find((candidate) => candidate.kind === 'approval')?.id
      return expiredWaitId !== undefined
    })
    convertWaitToInput(databasePath, expiredWaitId!, 1_699_999_000_000)
    for (const key of Object.keys(controlCalls) as Array<keyof typeof controlCalls>) controlCalls[key] = 0
    bindSpy.mockClear()
    const expired = await fetch(`${address}/runs/${expiredRunId}/waits/${expiredWaitId}/input`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-wait-submit-expired' },
      body: JSON.stringify({ inputVersion: 1, values: { description: 'too late' } }),
    })
    expect(expired.status).toBe(409)
    expect(await expired.json()).toMatchObject({ error: 'wait_expired' })
    expect(bindSpy).not.toHaveBeenCalled()
    expect(controlCalls.requestWake).toBe(0)
    expect(controlCalls.drive).toBe(0)
    expect(controlCalls.releaseAdmissionGate).toBe(1)
    expect(controlCalls.drainPendingWake).toBe(1)
  }, 20_000)

  it('releases business binding handles on fetch resolve, reject, and timeout abort', async () => {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase('fetch-release')
    const fixture = makeHost()
    fixture.setModelAllowed(true)
    const backend = await startFetchBackend('resolve')
    const model = await startModelServer({ name: 'device.list', args: { current: 1, pageSize: 10, sn: 'SN-FETCH' } })
    const started = await startGovernedServer(
      { ...env(databasePath, model.url), BACKEND_BASE_URL: `${backend.url}/api`, LODESTAR_WRITE_TOOLS: 'off' },
      {
        governanceHost: fixture,
        signals: false,
        loadCapset: async () => capset,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    startedServers.push(started)
    const address = started.address.replace(/\/$/, '')
    const created = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-fetch-resolve' },
      body: JSON.stringify({ input: 'fetch resolve' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    await backend.entered()
    await waitUntil(async () => started.credentials.activeHandleCount() > 0)
    backend.release()
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'completed'
    })
    expect(started.credentials.activeHandleCount()).toBe(0)

    const rejectDir = await writeCapsetDir()
    const rejectCapset = await loadCapsetFromDisk({ dir: rejectDir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const rejectPath = prepareDatabase('fetch-reject')
    const rejectFixture = makeHost()
    rejectFixture.setModelAllowed(true)
    const rejectBackend = await startFetchBackend('reject')
    const rejectModel = await startModelServer({ name: 'device.list', args: { current: 1, pageSize: 10, sn: 'SN-REJECT' } })
    const rejectStarted = await startGovernedServer(
      { ...env(rejectPath, rejectModel.url), BACKEND_BASE_URL: `${rejectBackend.url}/api`, LODESTAR_WRITE_TOOLS: 'off' },
      {
        governanceHost: rejectFixture,
        signals: false,
        loadCapset: async () => rejectCapset,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    startedServers.push(rejectStarted)
    const rejectAddress = rejectStarted.address.replace(/\/$/, '')
    const rejectCreated = await fetch(`${rejectAddress}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-fetch-reject' },
      body: JSON.stringify({ input: 'fetch reject' }),
    })
    expect(rejectCreated.status).toBe(202)
    await waitUntil(async () => rejectBackend.requests.length > 0)
    await waitUntil(async () => rejectStarted.credentials.activeHandleCount() === 0)
    expect(rejectStarted.credentials.activeHandleCount()).toBe(0)

    const timeoutDir = await writeCapsetDir()
    capsetWithReadTimeout(timeoutDir, 1000)
    const timeoutCapset = await loadCapsetFromDisk({ dir: timeoutDir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const timeoutPath = prepareDatabase('fetch-timeout')
    const timeoutFixture = makeHost()
    timeoutFixture.setModelAllowed(true)
    const timeoutBackend = await startFetchBackend('timeout')
    const timeoutModel = await startModelServer({ name: 'device.list', args: { current: 1, pageSize: 10, sn: 'SN-TIMEOUT' } })
    const timeoutStarted = await startGovernedServer(
      { ...env(timeoutPath, timeoutModel.url), BACKEND_BASE_URL: `${timeoutBackend.url}/api`, LODESTAR_WRITE_TOOLS: 'off' },
      {
        governanceHost: timeoutFixture,
        signals: false,
        loadCapset: async () => timeoutCapset,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    startedServers.push(timeoutStarted)
    const timeoutAddress = timeoutStarted.address.replace(/\/$/, '')
    const timeoutCreated = await fetch(`${timeoutAddress}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-fetch-timeout' },
      body: JSON.stringify({ input: 'fetch timeout' }),
    })
    expect(timeoutCreated.status).toBe(202)
    await timeoutBackend.entered()
    await waitUntil(async () => timeoutStarted.credentials.activeHandleCount() === 0, 10_000)
    expect(timeoutStarted.credentials.activeHandleCount()).toBe(0)
    await timeoutStarted.close()
  }, 30_000)

  it('expired ctx over real HTTP Wait decide and input returns not-found with zero bind/wake/state mutation', async () => {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase('wait-expired-ctx')
    const model = await startModelServer({ name: 'device.add', args: { sn: 'SN-EXPIRED', type: 1, state: 1, description: 'expired ctx' } })
    const backend = await startBackendServer()
    const store = openLifecycleGovernedSqliteStore(databasePath)
    const credentials = createRunCredentialBindings({ clock: { now: () => 1_700_000_000_000 } })
    let current = true
    const host = {
      authority: {
        async authorize(request: AuthorityRequest) {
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
      async resolveTrustedRequest() {
        return {
          kind: 'trusted' as const,
          context: {
            scope: { subjectId: 'actor_a' as never, domainId: 'default' as never },
            authorizationRef: 'header-user:actor_a' as never,
            isCurrent: () => current,
          },
        }
      },
      observeInvalidation() {
        return () => {}
      },
    }
    const settings = readSettings({ ...env(databasePath, model.url), BACKEND_BASE_URL: `${backend.url}/api`, LODESTAR_WRITE_TOOLS: 'on' }).settings
    const composed = await composeGoverned({
      settings,
      store,
      host: host as never,
      logger: createLogger({ level: 'silent' }),
      capset,
      businessAttemptBindings: credentials,
    })
    try {
      await composed.recoverInitial()
      const address = await composed.app.listen({ host: '127.0.0.1', port: 0 })
      const created = await fetch(`${address}/runs`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'p02-50-wait-stale-create' },
        body: JSON.stringify({ input: 'wait stale context' }),
      })
      expect(created.status).toBe(202)
      const { runId } = (await created.json()) as { readonly runId: string }
      let waitId: string | undefined
      await waitUntil(async () => {
        const response = await fetch(`${address}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        const body = (await response.json()) as { readonly waits?: readonly { readonly id?: string; readonly kind?: string }[] }
        waitId = body.waits?.find((candidate) => candidate.kind === 'approval')?.id
        return waitId !== undefined
      })
      const bindSpy = vi.spyOn(credentials, 'bind')
      bindSpy.mockClear()
      current = false
      const staleDecision = await fetch(`${address}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(staleDecision.status).toBe(404)
      expect(bindSpy).not.toHaveBeenCalled()
      current = true
      const stillOpen = await fetch(`${address}/runs/${runId}/waits`, { headers })
      expect(((await stillOpen.json()) as { readonly waits: readonly unknown[] }).waits).toHaveLength(1)
      convertWaitToInput(databasePath, waitId!)
      current = false
      bindSpy.mockClear()
      const staleInput = await fetch(`${address}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'p02-50-wait-stale-input' },
        body: JSON.stringify({ inputVersion: 1, values: { description: 'stale' } }),
      })
      expect(staleInput.status).toBe(404)
      expect(bindSpy).not.toHaveBeenCalled()
      current = true
      const stillWaiting = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      const snapshot = (await stillWaiting.json()) as { readonly run: { readonly status?: string } }
      expect(snapshot.run.status).toBe('waiting')
      expect(backend.requests).toHaveLength(0)
      expect(model.requests).toHaveLength(1)
    } finally {
      await composed.close()
      credentials.close()
      store.close()
    }
  }, 20_000)

  it('keeps pending unknown non-terminal, preserves terminal verify across cancel replay, and cleans after verification', async () => {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase('unknown-terminal')
    const fixture = makeHost()
    fixture.setModelAllowed(true)
    let getEntered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      getEntered = resolve
    })
    let releaseGet!: () => void
    const getRelease = new Promise<void>((resolve) => {
      releaseGet = resolve
    })
    const backend = await startBackendServer({
      dropFirstPost: true,
      getGate: { entered: getEntered, release: getRelease },
    })
    const model = await startModelServer({ name: 'device.add', args: { sn: 'SN-UNKNOWN', type: 1, state: 1, description: 'unknown terminal' } })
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
    const created = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-unknown-terminal-create' },
      body: JSON.stringify({ input: 'unknown terminal' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    let waitId: string | undefined
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { readonly waits?: readonly { readonly id?: string; readonly kind?: string }[] }
      waitId = body.waits?.find((candidate) => candidate.kind === 'approval')?.id
      return waitId !== undefined
    })
    const decided = await fetch(`${address}/runs/${runId}/waits/${waitId}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect([200, 201]).toContain(decided.status)
    await waitUntil(() => backend.requests.some((request) => request.method === 'POST'))
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      const body = (await response.json()) as { readonly run: { readonly status?: string } }
      if (body.run.status === 'completed' || body.run.status === 'failed' || body.run.status === 'cancelled') return false
      const countDb = new DatabaseSync(databasePath, { readOnly: true })
      try {
        const unknownCount = Number(
          (
            countDb.prepare("SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ? AND outcome_kind = 'unknown'").get(runId) as {
              readonly count: number
            }
          ).count
        )
        return unknownCount >= 1
      } finally {
        countDb.close()
      }
    })
    const pendingDb = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const unknownCount = Number(
        (
          pendingDb.prepare("SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ? AND outcome_kind = 'unknown'").get(runId) as {
            readonly count: number
          }
        ).count
      )
      expect(unknownCount).toBeGreaterThanOrEqual(1)
    } finally {
      pendingDb.close()
    }
    expect(started.credentials.currentCount()).toBeGreaterThan(0)
    expect(started.credentials.terminalVerifyCount()).toBe(0)

    const cancelled = await fetch(`${address}/runs/${runId}/cancel`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    expect(cancelled.status).toBe(202)
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'cancelled'
    })
    expect(started.credentials.currentCount()).toBe(0)
    expect(started.credentials.terminalVerifyCount()).toBe(1)

    const cancelReplay = await fetch(`${address}/runs/${runId}/cancel`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    expect(cancelReplay.status).toBe(202)
    expect(await cancelReplay.json()).toMatchObject({ runId, accepted: true })
    expect(started.credentials.terminalVerifyCount()).toBe(1)

    await enteredPromise
    releaseGet()
    await waitUntil(() => started.credentials.terminalVerifyCount() === 0)
    expect(started.credentials.currentCount()).toBe(0)
    expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
    expect(backend.requests.filter((request) => request.method === 'GET').length).toBeGreaterThanOrEqual(1)
    expect(model.requests).toHaveLength(1)
  }, 30_000)
  it('real SQLite cleanup retires exhausted filtered dispatch after last claim record rejection and keeps unknown/transient grants', async () => {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase('cleanup-exhausted-real')
    const fixture = makeHost()
    fixture.setModelAllowed(true)
    let releaseThirdGet!: () => void
    const thirdGetGate = new Promise<void>((resolve) => {
      releaseThirdGet = resolve
    })
    const backend = await startBackendServer({
      dropFirstPost: true,
      getResponse: async (index: number) => {
        if (index === 0) return { status: 401, body: { error: 1 } }
        if (index === 1) return { status: 500, body: { error: 1 } }
        await thirdGetGate
        return { status: 500, body: { error: 1 } }
      },
    })
    const model = await startModelServer({ name: 'device.add', args: { sn: 'SN-CLEAN-EXHAUST', type: 1, state: 1, description: 'cleanup exhausted' } })
    const started = await startGovernedServer(
      { ...env(databasePath, model.url), BACKEND_BASE_URL: `${backend.url}/api`, LODESTAR_WRITE_TOOLS: 'on' },
      {
        governanceHost: fixture,
        signals: false,
        loadCapset: async () => capset,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    try {
      const address = started.address.replace(/\/$/, '')
      const runId = await startCanceledUnknownRun(address, databasePath, 'cleanup-exhausted-real')
      expect(started.credentials.terminalVerifyCount()).toBe(1)
      await resumeVerification(address, runId, 'cleanup-exhausted-1')
      await waitUntil(async () => {
        const db = new DatabaseSync(databasePath, { readOnly: true })
        try {
          const row = db
            .prepare(
              'SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications v JOIN runtime_lifecycle_dispatches d ON d.dispatch_id = v.dispatch_id WHERE d.run_id = ? AND v.recorded_at IS NOT NULL'
            )
            .get(runId) as { readonly count?: number }
          return Number(row.count ?? 0) >= 1
        } finally {
          db.close()
        }
      })
      expect(started.credentials.terminalVerifyCount()).toBe(1)
      expect(started.credentials.suppressionCount()).toBeGreaterThanOrEqual(1)

      verificationInjection.recordFailures.push({ kind: 'conflict', message: 'concurrent verification record' })
      await resumeVerification(address, runId, 'cleanup-exhausted-2', 'Bearer rotated-cleanup-token-2')
      await waitUntil(async () => {
        if (verificationInjection.recordFailures.length > 0) return false
        const db = new DatabaseSync(databasePath, { readOnly: true })
        try {
          const row = db
            .prepare(
              'SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications v JOIN runtime_lifecycle_dispatches d ON d.dispatch_id = v.dispatch_id WHERE d.run_id = ?'
            )
            .get(runId) as { readonly count?: number }
          return Number(row.count ?? 0) >= 2
        } finally {
          db.close()
        }
      })
      expect(started.credentials.terminalVerifyCount()).toBe(1)

      await resumeVerification(address, runId, 'cleanup-exhausted-3', 'Bearer rotated-cleanup-token-3')
      await waitUntil(async () => {
        const db = new DatabaseSync(databasePath, { readOnly: true })
        try {
          const row = db
            .prepare(
              'SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications v JOIN runtime_lifecycle_dispatches d ON d.dispatch_id = v.dispatch_id WHERE d.run_id = ?'
            )
            .get(runId) as { readonly count?: number }
          return Number(row.count ?? 0) >= 3
        } finally {
          db.close()
        }
      })
      verificationInjection.recordFailures.push({ kind: 'conflict', message: 'concurrent verification record' })
      releaseThirdGet()
      await waitUntil(() => started.credentials.terminalVerifyCount() === 0)
      expect(started.credentials.suppressionCount()).toBe(0)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      await started.close()
      const proof = await readCleanupPersistenceProof(databasePath, runId)
      expect(proof.page).toEqual([])
      expect(proof.cleanupFact?.attempts).toBe(3)
    } finally {
      releaseThirdGet()
      const index = startedServers.indexOf(started)
      if (index >= 0) startedServers.splice(index, 1)
      await started.close().catch(() => undefined)
    }
  }, 30_000)

  it('real SQLite record conflict on determinate call retires a filtered dispatch and proves the normal page excludes it', async () => {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase('cleanup-conflict-real')
    const fixture = makeHost()
    fixture.setModelAllowed(true)
    let getEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      getEntered = resolve
    })
    let releaseGet!: () => void
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve
    })
    const backend = await startBackendServer({ dropFirstPost: true, getGate: { entered: getEntered, release: getGate } })
    const model = await startModelServer({ name: 'device.add', args: { sn: 'SN-CLEAN-CONFLICT', type: 1, state: 1, description: 'cleanup conflict' } })
    const started = await startGovernedServer(
      { ...env(databasePath, model.url), BACKEND_BASE_URL: `${backend.url}/api`, LODESTAR_WRITE_TOOLS: 'on' },
      {
        governanceHost: fixture,
        signals: false,
        loadCapset: async () => capset,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    try {
      const address = started.address.replace(/\/$/, '')
      const runId = await startCanceledUnknownRun(address, databasePath, 'cleanup-conflict-real')
      expect(started.credentials.terminalVerifyCount()).toBe(1)
      await resumeVerification(address, runId, 'cleanup-conflict-1')
      await entered
      markRunDeterminateForCleanup(databasePath, runId)
      releaseGet()
      await waitUntil(() => started.credentials.terminalVerifyCount() === 0)
      expect(started.credentials.suppressionCount()).toBe(0)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      await started.close()
      const proof = await readCleanupPersistenceProof(databasePath, runId)
      expect(proof.page).toEqual([])
      expect(proof.cleanupFact?.callConclusion).toBe('succeeded')
      expect(proof.cleanupFact?.operationOutcomeKind).toBe('succeeded')
    } finally {
      releaseGet()
      const index = startedServers.indexOf(started)
      if (index >= 0) startedServers.splice(index, 1)
      await started.close().catch(() => undefined)
    }
  }, 30_000)

  it('real SQLite periodic cleanup sweep ignores lookup read failures and retires a terminal dispatch without the normal page', async () => {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase('cleanup-sweep-failure')
    const fixture = makeHost()
    fixture.setModelAllowed(true)
    let releaseGet!: () => void
    const getGate = new Promise<void>((resolve) => {
      releaseGet = resolve
    })
    const backend = await startBackendServer({ dropFirstPost: true, getGate: { entered: () => {}, release: getGate } })
    const model = await startModelServer({ name: 'device.add', args: { sn: 'SN-CLEAN-SWEEP', type: 1, state: 1, description: 'cleanup sweep' } })
    const started = await startGovernedServer(
      { ...env(databasePath, model.url), BACKEND_BASE_URL: `${backend.url}/api`, LODESTAR_WRITE_TOOLS: 'on' },
      {
        governanceHost: fixture,
        signals: false,
        loadCapset: async () => capset,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    try {
      const address = started.address.replace(/\/$/, '')
      const runId = await startCanceledUnknownRun(address, databasePath, 'cleanup-sweep-failure')
      expect(started.credentials.terminalVerifyCount()).toBe(1)
      markRunDeterminateForCleanup(databasePath, runId)
      verificationInjection.cleanupFactFailures.push(
        { kind: 'storage-failure', message: 'synthetic cleanup lookup failure 1' },
        { kind: 'storage-failure', message: 'synthetic cleanup lookup failure 2' },
        { kind: 'storage-failure', message: 'synthetic cleanup lookup failure 3' }
      )
      await new Promise((resolve) => setTimeout(resolve, 1_200))
      expect(started.credentials.terminalVerifyCount()).toBe(1)
      {
        const db = new DatabaseSync(databasePath, { readOnly: true })
        try {
          const row = db
            .prepare(
              `SELECT COUNT(*) AS count
               FROM runtime_lifecycle_dispatches d
               JOIN runtime_operations o ON o.id = d.operation_id
               WHERE d.run_id = ?
                 AND d.max_attempts > 0
                 AND (SELECT COUNT(*) FROM runtime_lifecycle_verifications v WHERE v.dispatch_id = d.dispatch_id) < d.max_attempts
                 AND (o.outcome_kind IS NULL OR o.outcome_kind = 'unknown')`
            )
            .get(runId) as { readonly count?: number }
          expect(Number(row.count ?? 0)).toBe(0)
        } finally {
          db.close()
        }
      }
      await waitUntil(() => started.credentials.terminalVerifyCount() === 0, 10_000)
      releaseGet()
      expect(started.credentials.suppressionCount()).toBe(0)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      await started.close()
      const proof = await readCleanupPersistenceProof(databasePath, runId)
      expect(proof.page).toEqual([])
      expect(proof.cleanupFact?.callConclusion).toBe('succeeded')
    } finally {
      releaseGet()
      const index = startedServers.indexOf(started)
      if (index >= 0) startedServers.splice(index, 1)
      await started.close().catch(() => undefined)
    }
  }, 30_000)

  type B2WaitingRun = {
    readonly address: string
    readonly databasePath: string
    readonly fixture: ReturnType<typeof makeHost>
    readonly backend: Awaited<ReturnType<typeof startBackendServer>>
    readonly model: Awaited<ReturnType<typeof startModelServer>>
    readonly started: Awaited<ReturnType<typeof startGovernedServer>>
    readonly runId: string
    readonly waitId: string
  }

  type B2WaitIdentity = {
    readonly waitId: string
    readonly operationId: string
    readonly inputVersion: number
    readonly expiresAt: string
  }

  type B2DecisionView = {
    readonly id: string
    readonly waitId: string
    readonly operationId: string
    readonly inputVersion: number
    readonly action: 'approve' | 'reject'
    readonly actorId: string
    readonly decidedAt: string
  }

  type B2State = {
    readonly run: Record<string, unknown> | undefined
    readonly waits: readonly Record<string, unknown>[]
    readonly operations: readonly Record<string, unknown>[]
    readonly calls: readonly Record<string, unknown>[]
    readonly decisions: readonly Record<string, unknown>[]
    readonly rejectedAudits: readonly Record<string, unknown>[]
    readonly events: readonly { readonly seq: number; readonly type: string; readonly payload: string }[]
    readonly toolResults: readonly Record<string, unknown>[]
    readonly receipts: readonly { readonly kind: string; readonly count: number }[]
    readonly terminals: number
    readonly approvals: number
  }

  function b2ResetControl(): void {
    for (const key of Object.keys(controlCalls) as Array<keyof typeof controlCalls>) controlCalls[key] = 0
  }

  function b2WaitIdentity(databasePath: string, waitId: string): B2WaitIdentity {
    const db = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const row = db.prepare('SELECT operation_id, input_version, expires_at FROM runtime_waits WHERE id = ?').get(waitId) as
        { readonly operation_id?: string; readonly input_version?: number; readonly expires_at?: string } | undefined
      if (row?.operation_id === undefined || row.input_version === undefined || row.expires_at === undefined) {
        throw new Error('wait identity missing')
      }
      return { waitId, operationId: row.operation_id, inputVersion: row.input_version, expiresAt: row.expires_at }
    } finally {
      db.close()
    }
  }

  function b2Snapshot(databasePath: string, runId: string): string {
    const db = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{
          readonly name: string
        }>
      ).map((row) => row.name)
      const runRow = db.prepare('SELECT conversation_id FROM runtime_runs WHERE id = ?').get(runId) as { readonly conversation_id?: string } | undefined
      const snapshot: Record<string, readonly string[]> = {}
      for (const table of tables) {
        const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ readonly name: string }>).map((column) => column.name)
        let rows: unknown[] = []
        if (table === 'runtime_runs') rows = db.prepare('SELECT * FROM runtime_runs WHERE id = ?').all(runId)
        else if (table === 'runtime_conversations') {
          rows = runRow?.conversation_id === undefined ? [] : db.prepare('SELECT * FROM runtime_conversations WHERE id = ?').all(runRow.conversation_id)
        } else if (columns.includes('run_id')) rows = db.prepare(`SELECT * FROM ${table} WHERE run_id = ?`).all(runId)
        else if (table === 'runtime_session_entry_internal') {
          rows = db
            .prepare('SELECT * FROM runtime_session_entry_internal WHERE entry_id IN (SELECT id FROM runtime_session_entries WHERE run_id = ?)')
            .all(runId)
        } else if (table === 'runtime_operation_inputs') {
          rows = db.prepare('SELECT * FROM runtime_operation_inputs WHERE operation_id IN (SELECT id FROM runtime_operations WHERE run_id = ?)').all(runId)
        } else if (table === 'runtime_lifecycle_verifications') {
          rows = db
            .prepare(
              'SELECT * FROM runtime_lifecycle_verifications WHERE dispatch_id IN (SELECT dispatch_id FROM runtime_lifecycle_dispatches WHERE run_id = ?)'
            )
            .all(runId)
        }
        snapshot[table] = rows.map((row) => JSON.stringify(row)).sort()
      }
      return JSON.stringify(snapshot)
    } finally {
      db.close()
    }
  }

  function b2State(databasePath: string, runId: string): B2State {
    const db = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const count = (sql: string, ...args: string[]): number => Number((db.prepare(sql).get(...args) as { readonly count?: number } | undefined)?.count ?? 0)
      return {
        run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(runId) as Record<string, unknown> | undefined,
        waits: db.prepare('SELECT * FROM runtime_waits WHERE run_id = ?').all(runId) as Array<Record<string, unknown>>,
        operations: db.prepare('SELECT * FROM runtime_operations WHERE run_id = ?').all(runId) as Array<Record<string, unknown>>,
        calls: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId) as Array<Record<string, unknown>>,
        decisions: db.prepare('SELECT * FROM runtime_decisions WHERE run_id = ?').all(runId) as Array<Record<string, unknown>>,
        rejectedAudits: db.prepare("SELECT * FROM runtime_audit_log WHERE run_id = ? AND code = 'WAIT_REJECTED'").all(runId) as Array<Record<string, unknown>>,
        events: db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(runId) as Array<{
          readonly seq: number
          readonly type: string
          readonly payload: string
        }>,
        toolResults: db.prepare("SELECT * FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result' ORDER BY seq").all(runId) as Array<
          Record<string, unknown>
        >,
        receipts: db
          .prepare('SELECT kind, COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? GROUP BY kind ORDER BY kind')
          .all(runId) as Array<{ readonly kind: string; readonly count: number }>,
        terminals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?', runId),
        approvals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals WHERE run_id = ?', runId),
      }
    } finally {
      db.close()
    }
  }

  function b2ReceiptCount(state: B2State, kind: string): number {
    return Number(state.receipts.find((receipt) => receipt.kind === kind)?.count ?? 0)
  }

  function b2ExpectCommittedReject(state: B2State, runId: string, identity: B2WaitIdentity, decisionId: string): string {
    expect(state.decisions).toHaveLength(1)
    expect(state.decisions[0]).toMatchObject({
      id: decisionId,
      wait_id: identity.waitId,
      operation_id: identity.operationId,
      run_id: runId,
      input_version: identity.inputVersion,
      action: 'reject',
      actor_id: 'actor_a',
      actor_name: null,
    })
    expect(state.rejectedAudits).toHaveLength(1)
    const audit = state.rejectedAudits[0]!
    expect(audit).toMatchObject({
      run_id: runId,
      operation_id: identity.operationId,
      input_version: identity.inputVersion,
      decision_id: null,
      actor_id: 'actor_a',
      outbound: 0,
      ok: 0,
      code: 'WAIT_REJECTED',
      reason: 'rejected',
    })
    const auditId = String(audit.id)
    expect(state.waits).toHaveLength(1)
    expect(state.waits[0]).toMatchObject({
      id: identity.waitId,
      status: 'rejected',
      decision_id: decisionId,
      input_version: identity.inputVersion,
      expires_at: identity.expiresAt,
    })
    expect(state.operations).toHaveLength(1)
    expect(state.operations[0]).toMatchObject({
      status: 'rejected',
      outcome_kind: 'rejected',
      outcome_outbound: 0,
      outcome_audit_id: auditId,
      outcome_decision_id: decisionId,
      outcome_wait_id: identity.waitId,
      decision_id: decisionId,
      decision_actor_id: 'actor_a',
      current_wait_id: null,
      input_version: identity.inputVersion,
    })
    expect(state.calls).toHaveLength(1)
    expect(state.calls[0]).toMatchObject({ conclusion: 'not-executed', result_ref: auditId })
    const decisionEvents = state.events.filter(
      (event) => event.type === 'decision.recorded' || event.type === 'wait.closed' || event.type === 'operation.updated'
    )
    expect(decisionEvents.map((event) => event.type)).toEqual(['decision.recorded', 'wait.closed', 'operation.updated'])
    for (let index = 1; index < decisionEvents.length; index += 1) {
      expect(decisionEvents[index]!.seq).toBe(decisionEvents[index - 1]!.seq + 1)
    }
    const decisionPayload = JSON.parse(decisionEvents[0]!.payload) as { readonly decision?: Record<string, unknown> }
    expect(decisionPayload.decision).toMatchObject({
      id: decisionId,
      action: 'reject',
      actorId: 'actor_a',
      waitId: identity.waitId,
      operationId: identity.operationId,
    })
    const waitPayload = JSON.parse(decisionEvents[1]!.payload) as { readonly wait?: Record<string, unknown> }
    expect(waitPayload.wait).toMatchObject({ id: identity.waitId, status: 'rejected', decisionId })
    const operationPayload = JSON.parse(decisionEvents[2]!.payload) as { readonly operation?: Record<string, unknown> }
    expect(operationPayload.operation).toMatchObject({
      id: identity.operationId,
      status: 'rejected',
      decisionId,
      decisionActorId: 'actor_a',
      outcome: { kind: 'rejected', outbound: false, decisionId },
    })
    return auditId
  }

  function b2ParseSse(text: string): Array<Record<string, unknown>> {
    const parsed: Array<Record<string, unknown>> = []
    for (const frame of text.split('\n\n')) {
      if (!frame.includes('event: run-event')) continue
      const line = frame.split('\n').find((candidate) => candidate.startsWith('data: '))
      if (line === undefined) continue
      parsed.push(JSON.parse(line.slice('data: '.length)) as Record<string, unknown>)
    }
    return parsed
  }

  async function b2StartWaitingRun(prefix: string, sweepMs = '600000'): Promise<B2WaitingRun> {
    const dir = await writeCapsetDir()
    const capset = await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
    const databasePath = prepareDatabase(prefix)
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    const backend = await startBackendServer()
    const model = await startModelServer({
      name: 'device.add',
      args: { sn: 'SN-B2', type: 1, state: 1, description: `b2 reject ${prefix}` },
    })
    const started = await startGovernedServer(
      { ...env(databasePath, model.url), BACKEND_BASE_URL: `${backend.url}/api`, LODESTAR_WRITE_TOOLS: 'on', LODESTAR_APPROVAL_SWEEP_MS: sweepMs },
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
      headers: { ...headers, 'idempotency-key': `b2-reject-create-${prefix}` },
      body: JSON.stringify({ input: `b2 reject ${prefix}` }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    let waitId: string | undefined
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { readonly waits?: readonly { readonly id?: string; readonly kind?: string }[] }
      waitId = body.waits?.find((candidate) => candidate.kind === 'approval')?.id
      return waitId !== undefined
    }, 10_000)
    return { address, databasePath, fixture, backend, model, started, runId, waitId: waitId! }
  }

  async function b2PostDecision(address: string, runId: string, waitId: string, decision: 'approve' | 'reject'): Promise<Awaited<ReturnType<typeof fetch>>> {
    return fetch(`${address}/runs/${runId}/waits/${waitId}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision }),
    })
  }

  async function b2WaitCompleted(address: string, runId: string, timeoutMs = 15_000): Promise<void> {
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { readonly run?: { readonly status?: string } }).run?.status === 'completed'
    }, timeoutMs)
  }

  async function b2ConcurrentDecisions(
    scenario: B2WaitingRun,
    actions: readonly ['reject' | 'approve', 'reject' | 'approve']
  ): Promise<{
    readonly first: { readonly status: number; readonly body: Record<string, unknown> }
    readonly second: { readonly status: number; readonly body: Record<string, unknown> }
  }> {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const send = async (decision: 'reject' | 'approve'): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> => {
      await gate
      const response = await b2PostDecision(scenario.address, scenario.runId, scenario.waitId, decision)
      return { status: response.status, body: (await response.json()) as Record<string, unknown> }
    }
    const first = send(actions[0])
    const second = send(actions[1])
    release()
    const [firstResult, secondResult] = await Promise.all([first, second])
    return { first: firstResult, second: secondResult }
  }

  async function b2ZeroRowRejectCase(prefix: string, table: 'runtime_waits' | 'runtime_operations' | 'runtime_lifecycle_calls'): Promise<void> {
    const scenario = await b2StartWaitingRun(prefix)
    const { address, databasePath, started, model, backend, runId, waitId } = scenario
    const identity = b2WaitIdentity(databasePath, waitId)
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    b2ResetControl()
    bindSpy.mockClear()
    const triggerName = `b2_zero_row_${table}`
    const triggerDb = new DatabaseSync(databasePath)
    try {
      triggerDb.exec(`CREATE TRIGGER ${triggerName} BEFORE UPDATE ON ${table} WHEN OLD.run_id = '${runId}' BEGIN SELECT RAISE(IGNORE); END`)
    } finally {
      triggerDb.close()
    }
    const before = b2Snapshot(databasePath, runId)
    const rejected = await b2PostDecision(address, runId, waitId, 'reject')
    const rejectedBody = (await rejected.json()) as Record<string, unknown>
    expect(b2Snapshot(databasePath, runId)).toBe(before)
    expect(rejected.status).toBe(409)
    expect(rejectedBody).toMatchObject({ error: 'wait_already_decided' })
    expect(bindSpy).not.toHaveBeenCalled()
    expect(controlCalls).toMatchObject({ decideWait: 1, requestWake: 0, releaseAdmissionGate: 1, drainPendingWake: 1, drive: 0 })
    expect(model.requests).toHaveLength(1)
    expect(backend.requests).toEqual([])
    const failed = b2State(databasePath, runId)
    expect(failed.decisions).toHaveLength(0)
    expect(failed.rejectedAudits).toHaveLength(0)
    expect(failed.waits[0]).toMatchObject({ status: 'open', decision_id: null })
    expect(failed.operations[0]).toMatchObject({ status: 'awaiting_approval', current_wait_id: waitId, decision_id: null })
    expect(failed.calls[0]).toMatchObject({ conclusion: null, result_ref: null })
    const dropDb = new DatabaseSync(databasePath)
    try {
      dropDb.exec(`DROP TRIGGER ${triggerName}`)
    } finally {
      dropDb.close()
    }
    b2ResetControl()
    bindSpy.mockClear()
    const recovered = await b2PostDecision(address, runId, waitId, 'reject')
    expect(recovered.status).toBe(201)
    const decision = (await recovered.json()) as { readonly id: string }
    await b2WaitCompleted(address, runId)
    const settled = b2State(databasePath, runId)
    b2ExpectCommittedReject(settled, runId, identity, decision.id)
    expect(settled.decisions).toHaveLength(1)
    expect(settled.toolResults).toHaveLength(1)
    expect(settled.toolResults[0]).toMatchObject({
      tool_operation_id: identity.operationId,
      tool_status: 'rejected',
      tool_is_error: 1,
    })
    expect(settled.terminals).toBe(1)
    expect(b2ReceiptCount(settled, 'turn.commit')).toBe(1)
    expect(model.requests).toHaveLength(2)
    expect(backend.requests).toEqual([])
  }

  it('B2 reject commits and settles once with a single shared audit and natural wake recovery', async () => {
    const scenario = await b2StartWaitingRun('b2-reject-normal')
    const { address, databasePath, backend, model, started, runId, waitId } = scenario
    const identity = b2WaitIdentity(databasePath, waitId)
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    b2ResetControl()
    bindSpy.mockClear()
    const rejected = await b2PostDecision(address, runId, waitId, 'reject')
    expect(rejected.status).toBe(201)
    const decision = (await rejected.json()) as {
      readonly id: string
      readonly waitId: string
      readonly operationId: string
      readonly inputVersion: number
      readonly action: string
      readonly actorId: string
      readonly decidedAt: string
    }
    expect(decision).toMatchObject({
      waitId,
      operationId: identity.operationId,
      inputVersion: identity.inputVersion,
      action: 'reject',
      actorId: 'actor_a',
    })
    expect(bindSpy).toHaveBeenCalledTimes(1)
    expect(controlCalls.requestWake).toBe(1)
    expect(controlCalls).toMatchObject({ decideWait: 1, requestWake: 1, releaseAdmissionGate: 1, drainPendingWake: 1, drive: 0 })
    const committed = b2State(databasePath, runId)
    const auditId = b2ExpectCommittedReject(committed, runId, identity, decision.id)
    expect(auditId).toBe(String(committed.rejectedAudits[0]!.id))
    await b2WaitCompleted(address, runId)
    await waitUntil(() => started.credentials.currentCount() === 0, 5_000)
    const settled = b2State(databasePath, runId)
    expect(settled.run).toMatchObject({ status: 'completed' })
    expect(settled.decisions).toHaveLength(1)
    expect(settled.rejectedAudits).toHaveLength(1)
    expect(settled.toolResults).toHaveLength(1)
    expect(settled.toolResults[0]).toMatchObject({
      kind: 'tool_result',
      run_id: runId,
      tool_operation_id: identity.operationId,
      tool_status: 'rejected',
      tool_text: '该调用未执行。',
      tool_is_error: 1,
    })
    expect(settled.terminals).toBe(1)
    expect(b2ReceiptCount(settled, 'wait.decision')).toBe(1)
    expect(b2ReceiptCount(settled, 'turn.commit')).toBe(1)
    expect(settled.approvals).toBe(0)
    expect(model.requests).toHaveLength(2)
    expect(backend.requests).toEqual([])

    const snapshotResponse = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
    expect(snapshotResponse.status).toBe(200)
    const snapshot = (await snapshotResponse.json()) as {
      readonly run: Record<string, unknown>
      readonly waits: ReadonlyArray<Record<string, unknown>>
      readonly operations: ReadonlyArray<Record<string, unknown>>
      readonly lastEventSeq: number
    }
    expect(snapshot.run).toMatchObject({ id: runId, status: 'completed' })
    const operationView = snapshot.operations.find((candidate) => candidate.id === identity.operationId)
    expect(operationView).toMatchObject({
      id: identity.operationId,
      status: 'rejected',
      decisionId: decision.id,
      decisionActorId: 'actor_a',
      outcome: { kind: 'rejected', outbound: false, decisionId: decision.id },
    })
    expect(operationView).not.toHaveProperty('waitId')
    const waitView = snapshot.waits.find((candidate) => candidate.id === waitId)
    expect(waitView).toMatchObject({ id: waitId, kind: 'approval', status: 'rejected', decisionId: decision.id })

    const eventsResponse = await fetch(`${address}/runs/${runId}/events`, { headers })
    expect(eventsResponse.status).toBe(200)
    const eventsText = await eventsResponse.text()
    expect(eventsText).toContain('event: run-event')
    const sseEvents = b2ParseSse(eventsText)
    expect(sseEvents.length).toBeGreaterThan(0)
    for (const event of sseEvents) expect(typeof event.type).toBe('string')
    const sseDecisionTypes = sseEvents
      .filter((event) => event.type === 'decision.recorded' || event.type === 'wait.closed' || event.type === 'operation.updated')
      .map((event) => event.type)
    expect(sseDecisionTypes).toEqual(['decision.recorded', 'wait.closed', 'operation.updated'])
    expect(sseEvents.find((event) => event.type === 'decision.recorded')).toMatchObject({
      type: 'decision.recorded',
      payload: { decision: { id: decision.id, action: 'reject', actorId: 'actor_a' } },
    })
    expect(sseEvents.find((event) => event.type === 'operation.updated')).toMatchObject({
      type: 'operation.updated',
      payload: { operation: { id: identity.operationId, status: 'rejected', decisionId: decision.id, decisionActorId: 'actor_a' } },
    })

    const stableSnapshot = b2Snapshot(databasePath, runId)
    b2ResetControl()
    bindSpy.mockClear()
    const modelCount = model.requests.length
    const replay = await b2PostDecision(address, runId, waitId, 'reject')
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(decision)
    const reverse = await b2PostDecision(address, runId, waitId, 'approve')
    expect(reverse.status).toBe(409)
    expect(await reverse.json()).toMatchObject({ error: 'wait_already_decided' })
    expect(b2Snapshot(databasePath, runId)).toBe(stableSnapshot)
    expect(bindSpy).not.toHaveBeenCalled()
    expect(controlCalls).toMatchObject({ decideWait: 0, requestWake: 0, releaseAdmissionGate: 0, drainPendingWake: 0, drive: 0 })
    expect(model.requests).toHaveLength(modelCount)
    expect(backend.requests).toEqual([])
  }, 30_000)

  function b2ExpectRaceLoser(
    loser: { readonly status: number; readonly body: Record<string, unknown> },
    winnerBody: Record<string, unknown>,
    sameAction: boolean
  ): 'closed-same' | 'conversation_busy' | 'wait_already_decided' {
    if (sameAction && loser.status === 200) {
      expect(loser.body).toEqual(winnerBody)
      return 'closed-same'
    }
    expect(loser.status).toBe(409)
    expect(loser.body.error === 'conversation_busy' || loser.body.error === 'wait_already_decided').toBe(true)
    return loser.body.error === 'conversation_busy' ? 'conversation_busy' : 'wait_already_decided'
  }

  function b2ExpectRaceControlCounts(phase: 'closed-same' | 'conversation_busy' | 'wait_already_decided'): void {
    expect(controlCalls.requestWake).toBe(1)
    expect(controlCalls.drive).toBe(0)
    if (phase === 'wait_already_decided') {
      expect([1, 2]).toContain(controlCalls.decideWait)
      expect(controlCalls.registerAdmissionGate).toBe(controlCalls.decideWait)
      expect(controlCalls.releaseAdmissionGate).toBe(controlCalls.decideWait)
      expect(controlCalls.drainPendingWake).toBe(controlCalls.decideWait)
      return
    }
    expect(controlCalls.decideWait).toBe(1)
    expect(controlCalls.registerAdmissionGate).toBe(1)
    expect(controlCalls.releaseAdmissionGate).toBe(1)
    expect(controlCalls.drainPendingWake).toBe(1)
  }

  it('B2 reject has one HTTP decision winner for concurrent decisions plus an ordered approve control', async () => {
    {
      const scenario = await b2StartWaitingRun('b2-race-reject-reject')
      const { address, databasePath, backend, model, started, runId, waitId } = scenario
      const identity = b2WaitIdentity(databasePath, waitId)
      const bindSpy = vi.spyOn(started.credentials, 'bind')
      b2ResetControl()
      bindSpy.mockClear()
      const { first, second } = await b2ConcurrentDecisions(scenario, ['reject', 'reject'])
      const created = [first, second].filter((result) => result.status === 201)
      expect(created).toHaveLength(1)
      const winner = created[0]!
      const loser = first === winner ? second : first
      expect(winner.body).toMatchObject({
        waitId,
        operationId: identity.operationId,
        inputVersion: identity.inputVersion,
        action: 'reject',
        actorId: 'actor_a',
      })
      const phase = b2ExpectRaceLoser(loser, winner.body, true)
      expect(bindSpy).toHaveBeenCalledTimes(1)
      b2ExpectRaceControlCounts(phase)
      await b2WaitCompleted(address, runId)
      const state = b2State(databasePath, runId)
      b2ExpectCommittedReject(state, runId, identity, String(winner.body.id))
      expect(state.decisions).toHaveLength(1)
      expect(state.approvals).toBe(0)
      expect(state.toolResults).toHaveLength(1)
      expect(state.toolResults[0]).toMatchObject({ tool_status: 'rejected', tool_is_error: 1 })
      expect(state.terminals).toBe(1)
      expect(model.requests).toHaveLength(2)
      expect(backend.requests).toEqual([])
      const stableSnapshot = b2Snapshot(databasePath, runId)
      b2ResetControl()
      bindSpy.mockClear()
      const modelCount = model.requests.length
      const backendCount = backend.requests.length
      const replay = await b2PostDecision(address, runId, waitId, 'reject')
      expect(replay.status).toBe(200)
      expect(await replay.json()).toEqual(winner.body)
      const reverse = await b2PostDecision(address, runId, waitId, 'approve')
      expect(reverse.status).toBe(409)
      expect(await reverse.json()).toMatchObject({ error: 'wait_already_decided' })
      expect(b2Snapshot(databasePath, runId)).toBe(stableSnapshot)
      expect(bindSpy).not.toHaveBeenCalled()
      expect(controlCalls).toMatchObject({
        decideWait: 0,
        requestWake: 0,
        registerAdmissionGate: 0,
        releaseAdmissionGate: 0,
        drainPendingWake: 0,
        drive: 0,
      })
      expect(model.requests).toHaveLength(modelCount)
      expect(backend.requests).toHaveLength(backendCount)
    }
    {
      const scenario = await b2StartWaitingRun('b2-race-reject-approve')
      const { address, databasePath, backend, model, started, runId, waitId } = scenario
      const identity = b2WaitIdentity(databasePath, waitId)
      const bindSpy = vi.spyOn(started.credentials, 'bind')
      b2ResetControl()
      bindSpy.mockClear()
      const { first, second } = await b2ConcurrentDecisions(scenario, ['reject', 'approve'])
      const created = [first, second].filter((result) => result.status === 201)
      expect(created).toHaveLength(1)
      const winner = created[0]!
      const loser = first === winner ? second : first
      const winnerAction = winner.body.action
      expect(winnerAction === 'reject' || winnerAction === 'approve').toBe(true)
      expect(winner.body).toMatchObject({
        waitId,
        operationId: identity.operationId,
        inputVersion: identity.inputVersion,
        actorId: 'actor_a',
      })
      const phase = b2ExpectRaceLoser(loser, winner.body, false)
      expect(phase === 'conversation_busy' || phase === 'wait_already_decided').toBe(true)
      expect(bindSpy).toHaveBeenCalledTimes(1)
      b2ExpectRaceControlCounts(phase)
      await b2WaitCompleted(address, runId)
      const state = b2State(databasePath, runId)
      expect(state.decisions).toHaveLength(1)
      expect(state.decisions[0]).toMatchObject({ id: winner.body.id, wait_id: waitId, action: winnerAction, actor_id: 'actor_a' })
      if (winnerAction === 'reject') {
        b2ExpectCommittedReject(state, runId, identity, String(winner.body.id))
        expect(state.approvals).toBe(0)
        expect(state.toolResults).toHaveLength(1)
        expect(state.toolResults[0]).toMatchObject({ tool_status: 'rejected', tool_is_error: 1 })
        expect(state.terminals).toBe(1)
        expect(model.requests).toHaveLength(2)
        expect(backend.requests).toEqual([])
      } else {
        expect(state.approvals).toBe(1)
        expect(state.rejectedAudits).toHaveLength(0)
        expect(state.toolResults).toHaveLength(1)
        expect(state.toolResults[0]).toMatchObject({ tool_status: 'succeeded', tool_is_error: 0 })
        expect(state.terminals).toBe(1)
        expect(model.requests).toHaveLength(2)
        expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      }
      const stableSnapshot = b2Snapshot(databasePath, runId)
      b2ResetControl()
      bindSpy.mockClear()
      const modelCount = model.requests.length
      const backendCount = backend.requests.length
      const action = winnerAction as 'approve' | 'reject'
      const replay = await b2PostDecision(address, runId, waitId, action)
      expect(replay.status).toBe(200)
      expect(await replay.json()).toEqual(winner.body)
      const reverse = await b2PostDecision(address, runId, waitId, action === 'reject' ? 'approve' : 'reject')
      expect(reverse.status).toBe(409)
      expect(await reverse.json()).toMatchObject({ error: 'wait_already_decided' })
      expect(b2Snapshot(databasePath, runId)).toBe(stableSnapshot)
      expect(bindSpy).not.toHaveBeenCalled()
      expect(controlCalls).toMatchObject({
        decideWait: 0,
        requestWake: 0,
        registerAdmissionGate: 0,
        releaseAdmissionGate: 0,
        drainPendingWake: 0,
        drive: 0,
      })
      expect(model.requests).toHaveLength(modelCount)
      expect(backend.requests).toHaveLength(backendCount)
    }
    {
      const scenario = await b2StartWaitingRun('b2-ordered-approve-reject')
      const { address, databasePath, backend, model, started, runId, waitId } = scenario
      const identity = b2WaitIdentity(databasePath, waitId)
      const bindSpy = vi.spyOn(started.credentials, 'bind')
      b2ResetControl()
      bindSpy.mockClear()
      const approvedResponse = await b2PostDecision(address, runId, waitId, 'approve')
      expect(approvedResponse.status).toBe(201)
      const approved = (await approvedResponse.json()) as B2DecisionView
      expect(approved).toMatchObject({
        waitId,
        operationId: identity.operationId,
        inputVersion: identity.inputVersion,
        action: 'approve',
        actorId: 'actor_a',
      })
      expect(bindSpy).toHaveBeenCalledTimes(1)
      expect(controlCalls).toMatchObject({
        decideWait: 1,
        requestWake: 1,
        registerAdmissionGate: 1,
        releaseAdmissionGate: 1,
        drainPendingWake: 1,
        drive: 0,
      })
      const rejectedAfterApprove = await b2PostDecision(address, runId, waitId, 'reject')
      expect(rejectedAfterApprove.status).toBe(409)
      expect(await rejectedAfterApprove.json()).toMatchObject({ error: 'wait_already_decided' })
      expect(bindSpy).toHaveBeenCalledTimes(1)
      expect(controlCalls).toMatchObject({
        decideWait: 1,
        requestWake: 1,
        registerAdmissionGate: 1,
        releaseAdmissionGate: 1,
        drainPendingWake: 1,
        drive: 0,
      })
      await b2WaitCompleted(address, runId)
      const state = b2State(databasePath, runId)
      expect(state.decisions).toHaveLength(1)
      expect(state.decisions[0]).toMatchObject({ id: approved.id, wait_id: waitId, action: 'approve', actor_id: 'actor_a' })
      expect(state.approvals).toBe(1)
      expect(state.rejectedAudits).toHaveLength(0)
      expect(state.toolResults).toHaveLength(1)
      expect(state.toolResults[0]).toMatchObject({ tool_status: 'succeeded', tool_is_error: 0 })
      expect(state.terminals).toBe(1)
      expect(b2ReceiptCount(state, 'wait.decision')).toBe(1)
      expect(b2ReceiptCount(state, 'turn.commit')).toBe(1)
      expect(model.requests).toHaveLength(2)
      expect(backend.requests.filter((request) => request.method === 'POST')).toHaveLength(1)
      const stableSnapshot = b2Snapshot(databasePath, runId)
      b2ResetControl()
      bindSpy.mockClear()
      const modelCount = model.requests.length
      const backendCount = backend.requests.length
      const replay = await b2PostDecision(address, runId, waitId, 'approve')
      expect(replay.status).toBe(200)
      expect(await replay.json()).toEqual(approved)
      const reverse = await b2PostDecision(address, runId, waitId, 'reject')
      expect(reverse.status).toBe(409)
      expect(await reverse.json()).toMatchObject({ error: 'wait_already_decided' })
      expect(b2Snapshot(databasePath, runId)).toBe(stableSnapshot)
      expect(bindSpy).not.toHaveBeenCalled()
      expect(controlCalls).toMatchObject({
        decideWait: 0,
        requestWake: 0,
        registerAdmissionGate: 0,
        releaseAdmissionGate: 0,
        drainPendingWake: 0,
        drive: 0,
      })
      expect(model.requests).toHaveLength(modelCount)
      expect(backend.requests).toHaveLength(backendCount)
    }
  }, 60_000)

  it('B2 reject rolls back a zero-row wait update', async () => {
    await b2ZeroRowRejectCase('b2-zero-wait', 'runtime_waits')
  }, 30_000)

  it('B2 reject rolls back a zero-row operation update', async () => {
    await b2ZeroRowRejectCase('b2-zero-operation', 'runtime_operations')
  }, 30_000)

  it('B2 reject rolls back a zero-row call update', async () => {
    await b2ZeroRowRejectCase('b2-zero-call', 'runtime_lifecycle_calls')
  }, 30_000)

  it('B2 reject rolls back mismatched current_wait_id operation predicate', async () => {
    const scenario = await b2StartWaitingRun('b2-current-wait-mismatch')
    const { address, databasePath, backend, model, started, runId, waitId } = scenario
    const identity = b2WaitIdentity(databasePath, waitId)
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    const mismatchDb = new DatabaseSync(databasePath)
    try {
      const changed = mismatchDb
        .prepare("UPDATE runtime_operations SET current_wait_id = 'wait_b2_mismatch' WHERE id = ? AND run_id = ?")
        .run(identity.operationId, runId)
      expect(Number(changed.changes)).toBe(1)
    } finally {
      mismatchDb.close()
    }
    b2ResetControl()
    bindSpy.mockClear()
    const before = b2Snapshot(databasePath, runId)
    const rejected = await b2PostDecision(address, runId, waitId, 'reject')
    const rejectedBody = (await rejected.json()) as Record<string, unknown>
    expect(b2Snapshot(databasePath, runId)).toBe(before)
    expect(rejected.status).toBe(409)
    expect(rejectedBody).toMatchObject({ error: 'wait_already_decided' })
    expect(bindSpy).not.toHaveBeenCalled()
    expect(controlCalls).toMatchObject({ decideWait: 1, requestWake: 0, releaseAdmissionGate: 1, drainPendingWake: 1, drive: 0 })
    expect(model.requests).toHaveLength(1)
    expect(backend.requests).toEqual([])
    const failed = b2State(databasePath, runId)
    expect(failed.decisions).toHaveLength(0)
    expect(failed.rejectedAudits).toHaveLength(0)
    expect(failed.waits[0]).toMatchObject({ status: 'open', decision_id: null })
    expect(failed.operations[0]).toMatchObject({ status: 'awaiting_approval', current_wait_id: 'wait_b2_mismatch' })
    expect(failed.calls[0]).toMatchObject({ conclusion: null, result_ref: null })
    const restoreDb = new DatabaseSync(databasePath)
    try {
      const restored = restoreDb
        .prepare('UPDATE runtime_operations SET current_wait_id = ? WHERE id = ? AND run_id = ?')
        .run(waitId, identity.operationId, runId)
      expect(Number(restored.changes)).toBe(1)
    } finally {
      restoreDb.close()
    }
    b2ResetControl()
    bindSpy.mockClear()
    const recovered = await b2PostDecision(address, runId, waitId, 'reject')
    expect(recovered.status).toBe(201)
    const decision = (await recovered.json()) as { readonly id: string }
    await b2WaitCompleted(address, runId)
    const settled = b2State(databasePath, runId)
    b2ExpectCommittedReject(settled, runId, identity, decision.id)
    expect(settled.decisions).toHaveLength(1)
    expect(settled.toolResults).toHaveLength(1)
    expect(settled.terminals).toBe(1)
    expect(model.requests).toHaveLength(2)
    expect(backend.requests).toEqual([])
  }, 30_000)

  it('B2 reject recovers after a real turn.commit failure with the same result and terminal', async () => {
    const scenario = await b2StartWaitingRun('b2-commit-failure', '1000')
    const { address, databasePath, backend, model, started, runId, waitId } = scenario
    const identity = b2WaitIdentity(databasePath, waitId)
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    const triggerDb = new DatabaseSync(databasePath)
    try {
      triggerDb.exec(
        `CREATE TRIGGER b2_turn_commit_fault BEFORE INSERT ON runtime_lifecycle_receipts
         WHEN NEW.run_id = '${runId}' AND NEW.kind = 'turn.commit'
         BEGIN SELECT RAISE(ABORT, 'injected b2 reject turn.commit failure'); END`
      )
    } finally {
      triggerDb.close()
    }
    const { StatementSync } = await import('node:sqlite')
    const proto = StatementSync.prototype as unknown as {
      run: (this: { readonly sourceSQL?: string }, ...args: unknown[]) => unknown
    }
    const originalRun = proto.run
    const observedFailures: Array<{ readonly sql: string; readonly message: string }> = []
    proto.run = function (this: { readonly sourceSQL?: string }, ...args: unknown[]) {
      try {
        return originalRun.apply(this, args)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (
          typeof this.sourceSQL === 'string' &&
          this.sourceSQL.includes('INSERT INTO runtime_lifecycle_receipts') &&
          args[0] === runId &&
          args[1] === 'turn.commit'
        ) {
          observedFailures.push({ sql: this.sourceSQL, message })
        }
        throw error
      }
    }
    try {
      b2ResetControl()
      bindSpy.mockClear()
      const rejected = await b2PostDecision(address, runId, waitId, 'reject')
      expect(rejected.status).toBe(201)
      const decision = (await rejected.json()) as B2DecisionView
      expect(bindSpy).toHaveBeenCalledTimes(1)
      expect(controlCalls).toMatchObject({ decideWait: 1, requestWake: 1, releaseAdmissionGate: 1, drainPendingWake: 1, drive: 0 })
      await waitUntil(() => observedFailures.length >= 1, 10_000)
      expect(observedFailures[0]!.sql).toContain('INSERT INTO runtime_lifecycle_receipts')
      expect(observedFailures[0]!.message).toContain('injected b2 reject turn.commit failure')
      const committed = b2State(databasePath, runId)
      b2ExpectCommittedReject(committed, runId, identity, decision.id)
      expect(committed.toolResults).toHaveLength(0)
      expect(b2ReceiptCount(committed, 'turn.commit')).toBe(0)
      expect(b2ReceiptCount(committed, 'wait.decision')).toBe(1)
      expect(committed.terminals).toBe(0)
      expect(committed.run).not.toMatchObject({ status: 'completed' })
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toEqual([])

      b2ResetControl()
      bindSpy.mockClear()
      const replay = await b2PostDecision(address, runId, waitId, 'reject')
      expect(replay.status).toBe(200)
      expect(await replay.json()).toEqual(decision)
      const reverse = await b2PostDecision(address, runId, waitId, 'approve')
      expect(reverse.status).toBe(409)
      expect(await reverse.json()).toMatchObject({ error: 'wait_already_decided' })
      expect(bindSpy).not.toHaveBeenCalled()
      expect(controlCalls.requestWake).toBe(0)
      expect(model.requests).toHaveLength(1)
      expect(backend.requests).toEqual([])
      const stillFailed = b2State(databasePath, runId)
      expect(stillFailed.decisions).toHaveLength(1)
      expect(stillFailed.rejectedAudits).toHaveLength(1)
      expect(stillFailed.toolResults).toHaveLength(0)
      expect(b2ReceiptCount(stillFailed, 'turn.commit')).toBe(0)
      expect(stillFailed.terminals).toBe(0)

      const dropDb = new DatabaseSync(databasePath)
      try {
        dropDb.exec('DROP TRIGGER b2_turn_commit_fault')
      } finally {
        dropDb.close()
      }
      const wakeBeforeRecovery = controlCalls.requestWake
      await b2WaitCompleted(address, runId)
      expect(controlCalls.requestWake).toBe(wakeBeforeRecovery)
      await waitUntil(() => started.credentials.currentCount() === 0, 5_000)
      const settled = b2State(databasePath, runId)
      expect(settled.run).toMatchObject({ status: 'completed' })
      b2ExpectCommittedReject(settled, runId, identity, decision.id)
      expect(settled.decisions).toHaveLength(1)
      expect(settled.rejectedAudits).toHaveLength(1)
      expect(settled.toolResults).toHaveLength(1)
      expect(settled.toolResults[0]).toMatchObject({
        kind: 'tool_result',
        run_id: runId,
        tool_operation_id: identity.operationId,
        tool_status: 'rejected',
        tool_text: '该调用未执行。',
        tool_is_error: 1,
      })
      expect(b2ReceiptCount(settled, 'wait.decision')).toBe(1)
      expect(b2ReceiptCount(settled, 'turn.commit')).toBe(1)
      expect(settled.terminals).toBe(1)
      expect(model.requests).toHaveLength(2)
      expect(backend.requests).toEqual([])
    } finally {
      proto.run = originalRun
      const dropDb = new DatabaseSync(databasePath)
      try {
        dropDb.exec('DROP TRIGGER IF EXISTS b2_turn_commit_fault')
      } catch {
        // Cleanup must not mask the test failure.
      } finally {
        dropDb.close()
      }
    }
  }, 40_000)
})
