import { HTTP_ERROR_NUMBERS } from '@eosway/lodestar-spec'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import type { AuthorityPort } from '@eosway/lodestar-control'
import { enableLifecycleGovernance, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'
import type { WaitListResponse, WaitView } from '@eosway/lodestar-spec'
import { expect, it } from 'vitest'

import { startGovernedServer } from '../../../src/governed.js'
import { projectedWaitInputSafe } from '../../../src/protocol/public-input-schema.js'
import { loadSchemas } from '../../../src/schemas.js'

interface ScriptedToolCall {
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
}

interface ScriptedBackend {
  readonly url: string
  readonly close: () => Promise<void>
  setCall: (call: ScriptedToolCall) => void
}

async function startScriptedBackend(writes: unknown[], verificationQueries: string[], initial: ScriptedToolCall): Promise<ScriptedBackend> {
  let current = initial
  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    request.setEncoding('utf8')
    let body = ''
    for await (const chunk of request) body += chunk
    if (url.pathname === '/v1/chat/completions') {
      const { messages } = JSON.parse(body) as { messages: Array<{ role: string }> }
      const hasResult = messages.some((message) => message.role === 'tool')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (delta: object, finishReason: string | null) => {
        response.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-non-secret-wait',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: 'wait-model',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`
        )
      }
      send(
        hasResult
          ? { role: 'assistant', content: 'Device created.' }
          : {
              role: 'assistant',
              tool_calls: [{ index: 0, id: 'call_add', type: 'function', function: { name: current.name, arguments: JSON.stringify(current.args) } }],
            },
        null
      )
      send({}, hasResult ? 'stop' : 'tool_calls')
      response.end('data: [DONE]\n\n')
      return
    }
    response.setHeader('content-type', 'application/json')
    if (url.pathname === '/api/device/add' && request.method === 'POST') {
      writes.push(JSON.parse(body))
      response.end(JSON.stringify({ error: 0 }))
    } else if (url.pathname === '/api/device' && request.method === 'GET') {
      verificationQueries.push(url.searchParams.get('sn') ?? '')
      response.end(JSON.stringify({ error: 0, result: { list: [{ sn: url.searchParams.get('sn') ?? '' }], pagination: { total: 1 } } }))
    } else {
      response.writeHead(404).end(JSON.stringify({ error: 1 }))
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing loopback server address')
  return {
    url: `http://127.0.0.1:${address.port}`,
    setCall: (call) => {
      current = call
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** 捕获该 run 在所有带 run_id 列的表中的行；用于断言拒绝无任何新增持久事实。 */
function captureRunRows(databasePath: string, runId: string): Record<string, readonly string[]> {
  const db = new DatabaseSync(databasePath, { readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ readonly name: string }>
    const result: Record<string, readonly string[]> = {}
    for (const { name } of tables) {
      const columns = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ readonly name: string }>
      if (!columns.some((column) => column.name === 'run_id')) continue
      const rows = db
        .prepare(`SELECT * FROM "${name}" WHERE run_id = ?`)
        .all(runId)
        .map((row) => JSON.stringify(row))
      result[name] = rows.sort()
    }
    return result
  } finally {
    db.close()
  }
}

async function waitUntil<T>(probe: () => Promise<T | undefined>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value !== undefined) return value
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`waitUntil timeout: ${String(last)}`)
}

function makeCapsetDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'lodestar-non-secret-wait-'))
}

async function writeProbeCapset(directory: string, tools: Readonly<Record<string, { readonly inputSchema: unknown }>>): Promise<void> {
  await mkdir(join(directory, 'tools'), { recursive: true })
  await mkdir(join(directory, 'bindings'), { recursive: true })
  const names = Object.keys(tools)
  await writeFile(
    join(directory, 'capset.json'),
    JSON.stringify({
      name: 'p02-50-wait-form-probes',
      version: '0.1.0',
      requiresKernel: '>=0.0.0',
      sources: { device: { method: 'GET', path: '/device', dataScope: 'global' } },
      capabilities: { supported: names },
    }),
    'utf8'
  )
  for (const name of names) {
    const tool = tools[name]!
    await writeFile(
      join(directory, 'tools', `${name}.json`),
      JSON.stringify({
        name,
        version: '0.1.0',
        title: name,
        description: name,
        kind: 'business.query',
        granularity: 'C1',
        domain: 'device',
        riskLevel: 'R0',
        executionPlane: 'backend',
        reversibility: 'reversible',
        permissions: ['device:read'],
        inputSchema: tool.inputSchema,
        outputSchema: { type: 'object', required: ['error'], properties: { error: { type: 'integer' }, result: { type: 'object' } } },
        timeoutMs: 5_000,
        retry: { maxAttempts: 0 },
        audit: { logInput: true },
      }),
      'utf8'
    )
    await writeFile(
      join(directory, 'bindings', `${name}.json`),
      JSON.stringify({
        tool: name,
        request: {
          type: 'http',
          method: 'GET',
          path: '/device',
          query: { sn: '$.sn' },
          successWhen: { path: '$.error', equals: 0 },
        },
      }),
      'utf8'
    )
  }
}

const AUTHORITY: AuthorityPort = {
  async authorize(request) {
    return {
      outcome: 'granted',
      scope: request.scope,
      validUntil: request.now + 60_000,
      proofRef: `proof-${request.action}`,
      fieldScope: request.fieldScope,
    }
  },
}

it('opens a real non-secret input Wait before approval and uses the validated values for the confirmed write', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lodestar-non-secret-wait-'))
  const databasePath = join(directory, 'runtime.db')
  const capsetPath = fileURLToPath(new URL('../../../../../tools/eval/selftest/fixtures/eval-harness-capset/', import.meta.url))
  const writes: unknown[] = []
  const verificationQueries: string[] = []
  const serial = 'SN-NON-SECRET-WAIT'
  const modelCanary = 'CANARY-WAIT-FORM-SECRET-DO-NOT-STORE'
  const backendAndModel = await startScriptedBackend(writes, verificationQueries, { name: 'device.add', args: { sn: serial } })
  let started: Awaited<ReturnType<typeof startGovernedServer>> | undefined
  let clockOffset = 0
  try {
    const store = openSqliteStore(databasePath)
    store.close()
    enableLifecycleGovernance(databasePath)
    started = await startGovernedServer(
      {
        BACKEND_BASE_URL: `${backendAndModel.url}/api`,
        CAPSET_DIR: capsetPath,
        MODEL_BASE_URL: `${backendAndModel.url}/v1`,
        MODEL_API_KEY: 'test-model-key',
        MODEL_ID: 'wait-model',
        LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
        LODESTAR_SCOPE_POLICY: 'off',
        LODESTAR_WRITE_TOOLS: 'on',
        LODESTAR_APPROVAL_SWEEP_MS: '3600000',
        LODESTAR_DB_PATH: databasePath,
      },
      {
        governanceHost: {
          clock: { now: () => Date.now() + clockOffset },
          authority: AUTHORITY,
        },
        signals: false,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    const headers = { 'x-lodestar-user': 'v1;id=actor_wait;u=Wait%20Actor', authorization: 'Bearer test-token', 'content-type': 'application/json' }
    const baseUrl = started.address.replace(/\/$/, '')
    const post = (path: string, value: object) => fetch(`${baseUrl}${path}`, { headers, method: 'POST', body: JSON.stringify(value) })
    const readWaitsFor = async (id: string): Promise<readonly WaitView[]> => {
      const response = await fetch(`${baseUrl}/runs/${id}/waits`, { headers })
      expect(response.status).toBe(200)
      return ((await response.json()) as WaitListResponse).waits
    }
    const readSnapshot = async (id: string) => {
      const response = await fetch(`${baseUrl}/runs/${id}/snapshot`, { headers })
      expect(response.status).toBe(200)
      return (await response.json()) as { readonly run?: { readonly status?: string } }
    }
    const created = await post('/runs', { input: 'Add a device.' })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { runId: string }
    const waitPath = `/runs/${runId}/waits`
    const readWaits = () => readWaitsFor(runId)
    const wait = await waitUntil(async () => (await readWaits()).find((candidate) => candidate.kind === 'input'))
    expect((await readWaits()).map((candidate) => candidate.kind)).toEqual(['input'])
    expect(wait).toMatchObject({
      kind: 'input',
      status: 'open',
      inputVersion: 1,
      form: {
        missing: ['type', 'state', 'description'],
        fields: [
          { path: 'type', schema: { type: 'integer', enum: [1, 2, 4, 5, 6] } },
          { path: 'state', schema: { type: 'integer', enum: [0, 1] } },
          { path: 'description', schema: { type: 'string' } },
        ],
      },
    })
    const initialExpiresAt = wait.expiresAt
    expect(typeof initialExpiresAt).toBe('string')
    expect(writes).toEqual([])
    expect(verificationQueries).toEqual([])
    const baselineRows = captureRunRows(databasePath, runId)

    const expectWaitUnchangedWithZeroOutbound = async () => {
      const current = await readWaits()
      expect(current).toHaveLength(1)
      expect(current[0]).toMatchObject({ id: wait.id, kind: 'input', status: 'open', inputVersion: 1, expiresAt: initialExpiresAt })
      expect(captureRunRows(databasePath, runId)).toEqual(baselineRows)
      expect(writes).toEqual([])
      expect(verificationQueries).toEqual([])
    }
    const inputPath = `${waitPath}/${wait.id}/input`
    const expectRejection = async (body: object, code: keyof typeof HTTP_ERROR_NUMBERS) => {
      const response = await post(inputPath, body)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ error: HTTP_ERROR_NUMBERS[code], code })
      await expectWaitUnchangedWithZeroOutbound()
    }

    await expectRejection({ inputVersion: 1, values: { type: 1 } }, 'invalid_wait_input')
    await expectRejection({ inputVersion: 1, values: { type: 3, state: 1, description: 'Device' } }, 'invalid_wait_input')
    await expectRejection({ inputVersion: 1, values: { type: 1, state: 1, description: '' } }, 'invalid_wait_input')
    await expectRejection({ inputVersion: 1, values: { type: 1, state: 1, description: 'Device', extra: 'x' } }, 'invalid_wait_input')
    await expectRejection({ inputVersion: 1, values: { type: 1, state: 1, description: 'Device', apiKey: modelCanary } }, 'invalid_wait_input')
    expect(JSON.stringify(await readWaits())).not.toContain(modelCanary)
    expect(JSON.stringify(await readSnapshot(runId))).not.toContain(modelCanary)
    const credentialCanary = 'sk-CANARY-CREDENTIAL-DO-NOT-STORE'
    await expectRejection({ inputVersion: 1, values: { type: 1, state: 1, description: credentialCanary } }, 'invalid_wait_input')
    expect(JSON.stringify(await readWaits())).not.toContain(credentialCanary)
    expect(JSON.stringify(await readSnapshot(runId))).not.toContain(credentialCanary)

    const values = { type: 1, state: 1, description: 'Device' }
    await expectRejection({ inputVersion: 2, values }, 'wait_input_version_conflict')

    const submitted = await post(inputPath, { inputVersion: 1, values })
    expect(submitted.status).toBe(201)
    expect(await submitted.json()).toMatchObject({ operationStatus: 'awaiting_approval' })
    const approval = (await readWaits()).find((candidate) => candidate.kind === 'approval')
    expect(approval).toMatchObject({
      status: 'open',
      operationId: wait.operationId,
      inputVersion: 2,
      expiresAt: initialExpiresAt,
      argsRedacted: { sn: serial, ...values },
    })
    expect(writes).toEqual([])

    const approved = await post(`${waitPath}/${approval!.id}/decision`, { decision: 'approve' })
    expect(approved.status).toBe(201)
    await waitUntil(async () => ((await readSnapshot(runId)).run?.status === 'completed' ? true : undefined))
    expect(writes).toEqual([{ sn: serial, ...values }])
    expect(verificationQueries).toEqual([])

    // Deterministic clock: original Wait deadline boundary stays intact for the second run.
    clockOffset = 0
    const writesBeforeSecond = writes.length
    const verificationBeforeSecond = verificationQueries.length
    const createdSecond = await post('/runs', { input: 'Add another device.' })
    expect(createdSecond.status).toBe(202)
    const { runId: secondRunId } = (await createdSecond.json()) as { runId: string }
    const secondWait = await waitUntil(async () => (await readWaitsFor(secondRunId)).find((candidate) => candidate.kind === 'input'))
    const secondDeadline = Date.parse(secondWait.expiresAt)
    expect(Number.isFinite(secondDeadline)).toBe(true)
    const secondBaseRows = captureRunRows(databasePath, secondRunId)
    const expectSecondWaitUnchanged = async () => {
      const current = await readWaitsFor(secondRunId)
      expect(current).toHaveLength(1)
      expect(current[0]).toMatchObject({
        id: secondWait.id,
        kind: 'input',
        status: 'open',
        inputVersion: 1,
        expiresAt: secondWait.expiresAt,
      })
      expect(captureRunRows(databasePath, secondRunId)).toEqual(secondBaseRows)
      expect(writes.length).toBe(writesBeforeSecond)
      expect(verificationQueries.length).toBe(verificationBeforeSecond)
    }
    const secondInputPath = `/runs/${secondRunId}/waits/${secondWait.id}/input`
    clockOffset = secondDeadline - 5_000 - Date.now()
    const beforeDeadline = await post(secondInputPath, { inputVersion: 1, values: { type: 1 } })
    expect(beforeDeadline.status).toBe(200)
    expect(await beforeDeadline.json()).toMatchObject({ error: 11453, code: 'invalid_wait_input' })
    await expectSecondWaitUnchanged()
    clockOffset = secondDeadline + 1_000 - Date.now()
    const atDeadline = await post(secondInputPath, { inputVersion: 1, values })
    expect(atDeadline.status).toBe(200)
    expect(await atDeadline.json()).toMatchObject({ error: 11474, code: 'wait_expired' })
    await expectSecondWaitUnchanged()
    clockOffset = 0
  } finally {
    clockOffset = 0
    await started?.close().catch(() => undefined)
    await backendAndModel.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

it('fails closed on sensitive or unconfirmable schemas for the new projected input Wait', async () => {
  const directory = await makeCapsetDir()
  const databasePath = join(directory, 'runtime.db')
  const capsetDir = join(directory, 'capset')
  const writes: unknown[] = []
  const verificationQueries: string[] = []
  const canaries = ['CANARY-PROVIDED-SECRET-2', 'CANARY-NESTED-SECRET-3', 'CANARY-ARRAY-SECRET-4', 'CANARY-MARKED-SECRET-6', 'CANARY-INDEPENDENT-SECRET-7']
  const backendAndModel = await startScriptedBackend(writes, verificationQueries, { name: 'device.provided', args: {} })
  let started: Awaited<ReturnType<typeof startGovernedServer>> | undefined
  try {
    await writeProbeCapset(capsetDir, {
      'device.sensitive': {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['sn', 'pin'],
          properties: { sn: { type: 'string' }, pin: { type: 'string' } },
        },
      },
      'device.provided': {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['sn', 'description'],
          properties: { sn: { type: 'string' }, description: { type: 'string' }, api_key: { type: 'string' } },
        },
      },
      'device.array': {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['sn', 'description'],
          properties: {
            sn: { type: 'string' },
            description: { type: 'string' },
            itemsList: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['note'],
                properties: { note: { type: 'string' }, token: { type: 'string' } },
              },
            },
          },
        },
      },
      'device.marked': {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['sn', 'description'],
          properties: { sn: { type: 'string' }, description: { type: 'string' }, code: { type: 'string', secret: true } },
        },
      },
      'device.independent': {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['sn', 'description'],
          properties: { sn: { type: 'string' }, description: { type: 'string' }, otpCode: { type: 'string' } },
        },
      },
      'device.safeWords': {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['shipping', 'mapping', 'description'],
          properties: { shipping: { type: 'string' }, mapping: { type: 'string' }, description: { type: 'string' } },
        },
      },
      'device.nested': {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['sn', 'description'],
          properties: {
            sn: { type: 'string' },
            description: { type: 'string' },
            meta: {
              type: 'object',
              additionalProperties: false,
              required: ['note'],
              properties: { note: { type: 'string' }, token: { type: 'string' } },
            },
          },
        },
      },
      'device.unsupported': {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['sn', 'description'],
          properties: {
            sn: { type: 'string' },
            description: { type: 'string' },
            meta: { type: 'object', additionalProperties: { type: 'string' } },
          },
        },
      },
      'device.nestedOk': {
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['sn', 'description'],
          properties: {
            sn: { type: 'string' },
            description: { type: 'string' },
            meta: {
              type: 'object',
              additionalProperties: false,
              required: ['note'],
              properties: { note: { type: 'string' } },
            },
          },
        },
      },
    })
    const store = openSqliteStore(databasePath)
    store.close()
    enableLifecycleGovernance(databasePath)
    started = await startGovernedServer(
      {
        BACKEND_BASE_URL: `${backendAndModel.url}/api`,
        CAPSET_DIR: capsetDir,
        MODEL_BASE_URL: `${backendAndModel.url}/v1`,
        MODEL_API_KEY: 'test-model-key',
        MODEL_ID: 'wait-model',
        LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
        LODESTAR_SCOPE_POLICY: 'off',
        LODESTAR_WRITE_TOOLS: 'on',
        LODESTAR_APPROVAL_SWEEP_MS: '3600000',
        LODESTAR_DB_PATH: databasePath,
      },
      {
        governanceHost: { clock: { now: Date.now }, authority: AUTHORITY },
        signals: false,
        loadCapset: async () => loadCapsetFromDisk({ dir: capsetDir, schemas: loadSchemas(), dataScopePolicy: 'off' }),
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    const headers = { 'x-lodestar-user': 'v1;id=actor_wait;u=Wait%20Actor', authorization: 'Bearer test-token', 'content-type': 'application/json' }
    const baseUrl = started.address.replace(/\/$/, '')
    const post = (path: string, value: object) => fetch(`${baseUrl}${path}`, { headers, method: 'POST', body: JSON.stringify(value) })
    const readWaitsFor = async (id: string): Promise<readonly WaitView[]> => {
      const response = await fetch(`${baseUrl}/runs/${id}/waits`, { headers })
      expect(response.status).toBe(200)
      return ((await response.json()) as WaitListResponse).waits
    }
    const readSnapshot = async (id: string) => {
      const response = await fetch(`${baseUrl}/runs/${id}/snapshot`, { headers })
      expect(response.status).toBe(200)
      return (await response.json()) as { readonly run?: { readonly status?: string } }
    }

    const scenarios: Array<{ readonly label: string; readonly call: ScriptedToolCall; readonly canaries: readonly string[] }> = [
      { label: 'missing sensitive field', call: { name: 'device.sensitive', args: { sn: 'SN-SENSITIVE-1' } }, canaries: [] },
      {
        label: 'provided normalized sensitive value',
        call: { name: 'device.provided', args: { sn: 'SN-PROVIDED-2', api_key: canaries[0]! } },
        canaries: [canaries[0]!],
      },
      {
        label: 'nested sensitive value',
        call: { name: 'device.nested', args: { sn: 'SN-NESTED-3', meta: { note: 'ok', token: canaries[1]! } } },
        canaries: [canaries[1]!],
      },
      {
        label: 'nested array sensitive value',
        call: { name: 'device.array', args: { sn: 'SN-ARRAY-4', itemsList: [{ note: 'ok', token: canaries[2]! }] } },
        canaries: [canaries[2]!],
      },
      {
        label: 'declared schema secret marker',
        call: { name: 'device.marked', args: { sn: 'SN-MARKED-6', code: canaries[3]! } },
        canaries: [canaries[3]!],
      },
      {
        label: 'independent camel sensitive word',
        call: { name: 'device.independent', args: { sn: 'SN-INDEPENDENT-7', otpCode: canaries[4]! } },
        canaries: [canaries[4]!],
      },
      { label: 'unsupported schema structure', call: { name: 'device.unsupported', args: { sn: 'SN-UNSUPPORTED-5' } }, canaries: [] },
    ]
    for (const scenario of scenarios) {
      backendAndModel.setCall(scenario.call)
      const writesBefore = writes.length
      const verificationBefore = verificationQueries.length
      const created = await post('/runs', { input: `sensitive scenario ${scenario.label}` })
      expect(created.status).toBe(202)
      const { runId } = (await created.json()) as { runId: string }
      const snapshot = await waitUntil(async () => {
        const body = await readSnapshot(runId)
        return body.run?.status === 'failed' ? body : undefined
      })
      expect(snapshot.run?.status).toBe('failed')
      const db = new DatabaseSync(databasePath, { readOnly: true })
      try {
        const row = db.prepare('SELECT failure_code, failure_message, failure_retryable FROM runtime_runs WHERE id = ?').get(runId)
        expect(row).toMatchObject({ failure_code: 'INTERNAL', failure_message: 'Invalid model tool proposal.', failure_retryable: 0 })
      } finally {
        db.close()
      }
      const waitsBody = (await fetch(`${baseUrl}/runs/${runId}/waits`, { headers }).then((response) => response.json())) as WaitListResponse
      expect(waitsBody.waits).toEqual([])
      const rows = captureRunRows(databasePath, runId)
      for (const table of ['runtime_waits', 'runtime_operations', 'runtime_lifecycle_calls', 'runtime_lifecycle_dispatches']) {
        expect(rows[table] ?? [], `${scenario.label}: ${table}`).toEqual([])
      }
      const publicFaces = [JSON.stringify(snapshot), JSON.stringify(waitsBody), JSON.stringify(rows)]
      for (const canary of scenario.canaries) {
        for (const face of publicFaces) expect(face, `${scenario.label} canary`).not.toContain(canary)
      }
      expect(writes.length, scenario.label).toBe(writesBefore)
      expect(verificationQueries.length, scenario.label).toBe(verificationBefore)
    }

    // Non-sensitive control: a safe nested object still opens the projected input Wait.
    backendAndModel.setCall({ name: 'device.nestedOk', args: { sn: 'SN-NESTED-OK-5', meta: { note: 'hello' } } })
    const createdOk = await post('/runs', { input: 'safe nested object' })
    expect(createdOk.status).toBe(202)
    const { runId: okRunId } = (await createdOk.json()) as { runId: string }
    const okWait = await waitUntil(async () => (await readWaitsFor(okRunId)).find((candidate) => candidate.kind === 'input'))
    expect(okWait).toMatchObject({ kind: 'input', status: 'open', form: { missing: ['description'] } })
    expect(writes).toEqual([])
    expect(verificationQueries).toEqual([])

    // Safe words shipping/mapping are not sensitive; independent pin/otp words remain guarded.
    backendAndModel.setCall({ name: 'device.safeWords', args: { shipping: 'SHIP-1', mapping: 'MAP-1' } })
    const createdSafe = await post('/runs', { input: 'safe shipping and mapping words' })
    expect(createdSafe.status).toBe(202)
    const { runId: safeRunId } = (await createdSafe.json()) as { runId: string }
    const safeWait = await waitUntil(async () => (await readWaitsFor(safeRunId)).find((candidate) => candidate.kind === 'input'))
    expect(safeWait).toMatchObject({ kind: 'input', status: 'open', form: { missing: ['description'] } })
    const keySchema = {
      type: 'object',
      additionalProperties: false,
      required: ['shipping', 'mapping', 'description'],
      properties: {
        shipping: { type: 'string' },
        mapping: { type: 'string' },
        shippingAddress: { type: 'string' },
        mappingId: { type: 'string' },
        description: { type: 'string' },
        pin: { type: 'string' },
        user_pin: { type: 'string' },
        otpCode: { type: 'string' },
        pin2: { type: 'string' },
        'x-api-key': { type: 'string' },
        xApiKey: { type: 'string' },
        userApiKey: { type: 'string' },
        apiKeyId: { type: 'string' },
        userVerificationCode: { type: 'string' },
        verificationCodeId: { type: 'string' },
        userSmsCode: { type: 'string' },
        userPrivateKey: { type: 'string' },
      },
    }
    expect(projectedWaitInputSafe(keySchema, { shipping: 'SHIP-1', mapping: 'MAP-1' }, ['description'])).toBe(true)
    expect(projectedWaitInputSafe(keySchema, { shipping: 'SHIP-1' }, ['mapping'])).toBe(true)
    expect(projectedWaitInputSafe(keySchema, { shippingAddress: 'SAFE-1', mappingId: 'SAFE-2' }, ['description'])).toBe(true)
    const syntheticKeyValue = 'SYNTHETIC-NOT-A-CREDENTIAL'
    for (const key of [
      'user_pin',
      'otpCode',
      'pin2',
      'pin',
      'x-api-key',
      'xApiKey',
      'userApiKey',
      'apiKeyId',
      'userVerificationCode',
      'verificationCodeId',
      'userSmsCode',
      'userPrivateKey',
    ]) {
      expect(projectedWaitInputSafe(keySchema, { [key]: syntheticKeyValue }, ['description']), key).toBe(false)
    }
    expect(writes).toEqual([])
    expect(verificationQueries).toEqual([])
  } finally {
    await started?.close().catch(() => undefined)
    await backendAndModel.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

it('rejects non-string legacy fields:[] input over real HTTP with 400 invalid_wait_input and no persistence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lodestar-legacy-wait-'))
  const databasePath = join(directory, 'runtime.db')
  const capsetPath = fileURLToPath(new URL('../../../../../tools/eval/selftest/fixtures/eval-harness-capset/', import.meta.url))
  const writes: unknown[] = []
  const verificationQueries: string[] = []
  const serial = 'SN-LEGACY-INPUT'
  const backendAndModel = await startScriptedBackend(writes, verificationQueries, { name: 'device.add', args: { sn: serial } })
  let started: Awaited<ReturnType<typeof startGovernedServer>> | undefined
  try {
    const store = openSqliteStore(databasePath)
    store.close()
    enableLifecycleGovernance(databasePath)
    started = await startGovernedServer(
      {
        BACKEND_BASE_URL: `${backendAndModel.url}/api`,
        CAPSET_DIR: capsetPath,
        MODEL_BASE_URL: `${backendAndModel.url}/v1`,
        MODEL_API_KEY: 'test-model-key',
        MODEL_ID: 'wait-model',
        LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
        LODESTAR_SCOPE_POLICY: 'off',
        LODESTAR_WRITE_TOOLS: 'on',
        LODESTAR_APPROVAL_SWEEP_MS: '3600000',
        LODESTAR_DB_PATH: databasePath,
      },
      {
        governanceHost: { clock: { now: Date.now }, authority: AUTHORITY },
        signals: false,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    const headers = { 'x-lodestar-user': 'v1;id=actor_wait;u=Wait%20Actor', authorization: 'Bearer test-token', 'content-type': 'application/json' }
    const baseUrl = started.address.replace(/\/$/, '')
    const post = (path: string, value: object) => fetch(`${baseUrl}${path}`, { headers, method: 'POST', body: JSON.stringify(value) })
    const readWaitsFor = async (id: string): Promise<readonly WaitView[]> => {
      const response = await fetch(`${baseUrl}/runs/${id}/waits`, { headers })
      expect(response.status).toBe(200)
      return ((await response.json()) as WaitListResponse).waits
    }
    const created = await post('/runs', { input: 'Legacy form input.' })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { runId: string }
    const wait = await waitUntil(async () => (await readWaitsFor(runId)).find((candidate) => candidate.kind === 'input'))
    // Controlled legacy fixture: rewrite the persisted projected form to the old fields:[] shape.
    const db = new DatabaseSync(databasePath)
    try {
      db.prepare('UPDATE runtime_waits SET form_json = ? WHERE id = ?').run(JSON.stringify({ missing: ['description'], fields: [] }), wait.id)
    } finally {
      db.close()
    }
    const baselineRows = captureRunRows(databasePath, runId)
    const inputPath = `/runs/${runId}/waits/${wait.id}/input`
    for (const [label, description] of [
      ['legacy number', 123],
      ['legacy boolean', true],
    ] as const) {
      const response = await post(inputPath, { inputVersion: 1, values: { description } })
      expect(response.status, label).toBe(200)
      expect(await response.json()).toEqual({ error: 11453, code: 'invalid_wait_input' })
      const current = await readWaitsFor(runId)
      expect(current, label).toHaveLength(1)
      expect(current[0], label).toMatchObject({ id: wait.id, kind: 'input', status: 'open', inputVersion: 1, expiresAt: wait.expiresAt })
      expect(captureRunRows(databasePath, runId), label).toEqual(baselineRows)
      expect(writes, label).toEqual([])
      expect(verificationQueries, label).toEqual([])
    }
    const accepted = await post(inputPath, { inputVersion: 1, values: { description: 'Legacy device' } })
    expect(accepted.status).toBe(201)
    expect(await accepted.json()).toMatchObject({ operationStatus: 'awaiting_approval' })
    expect(writes).toEqual([])
  } finally {
    await started?.close().catch(() => undefined)
    await backendAndModel.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

interface ReceiptModelCall {
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
}

interface ReceiptBackend {
  readonly url: string
  readonly requests: ReadonlyArray<Record<string, unknown>>
  readonly writes: ReadonlyArray<unknown>
  readonly close: () => Promise<void>
  pushCall: (call: ReceiptModelCall | null) => void
}

async function startReceiptBackend(): Promise<ReceiptBackend> {
  const requests: Record<string, unknown>[] = []
  const writes: unknown[] = []
  const calls: Array<ReceiptModelCall | null> = []
  let callIndex = 0
  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    request.setEncoding('utf8')
    let body = ''
    for await (const chunk of request) body += chunk
    if (url.pathname === '/v1/chat/completions') {
      const parsed = JSON.parse(body) as Record<string, unknown>
      requests.push(parsed)
      const messages = Array.isArray(parsed.messages) ? (parsed.messages as Array<Record<string, unknown>>) : []
      const hasResult = messages.some((message) => message.role === 'tool' || message.role === 'toolResult')
      const next = hasResult ? null : calls.shift()
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (delta: object, finishReason: string | null) => {
        response.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-ordinary-receipt',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: 'wait-model',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`
        )
      }
      if (next === undefined || next === null) {
        send({ role: 'assistant', content: 'Receipt acknowledged.' }, null)
        send({}, 'stop')
      } else {
        callIndex += 1
        send(
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call_${callIndex}`,
                type: 'function',
                function: { name: next.name, arguments: JSON.stringify(next.args) },
              },
            ],
          },
          null
        )
        send({}, 'tool_calls')
      }
      response.end('data: [DONE]\n\n')
      return
    }
    response.setHeader('content-type', 'application/json')
    if (url.pathname === '/api/device/add' && request.method === 'POST') {
      writes.push(JSON.parse(body))
      response.end(JSON.stringify({ error: 0 }))
    } else if (url.pathname === '/api/device' && request.method === 'GET') {
      response.end(JSON.stringify({ error: 0, result: { list: [], pagination: { total: 0 } } }))
    } else {
      response.writeHead(404).end(JSON.stringify({ error: 1 }))
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Missing loopback server address')
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    writes,
    pushCall: (call) => {
      calls.push(call)
    },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function parseModelReceipts(request: Record<string, unknown>): Array<{
  readonly toolCallId: string
  readonly userSuppliedInputs: Record<string, unknown>
  readonly result: Record<string, unknown>
}> {
  const messages = Array.isArray(request.messages) ? (request.messages as Array<Record<string, unknown>>) : []
  const open = '[lodestar-tool-execution-receipt:v1]'
  const close = '[/lodestar-tool-execution-receipt:v1]'
  const receipts: Array<{ readonly toolCallId: string; readonly userSuppliedInputs: Record<string, unknown>; readonly result: Record<string, unknown> }> = []
  for (const message of messages) {
    if (message.role !== 'tool' && message.role !== 'toolResult') continue
    const content = message.content
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .map((part) =>
                typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''
              )
              .join('')
          : ''
    let cursor = 0
    while (true) {
      const start = text.indexOf(open, cursor)
      if (start < 0) break
      const end = text.indexOf(close, start + open.length)
      if (end < 0) break
      const parsed = JSON.parse(text.slice(start + open.length, end).trim()) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('receipt envelope must be an object')
      const envelope = parsed as Record<string, unknown>
      if (
        typeof envelope.toolCallId !== 'string' ||
        typeof envelope.userSuppliedInputs !== 'object' ||
        envelope.userSuppliedInputs === null ||
        Array.isArray(envelope.userSuppliedInputs) ||
        typeof envelope.result !== 'object' ||
        envelope.result === null ||
        Array.isArray(envelope.result)
      ) {
        throw new Error('receipt envelope shape is invalid')
      }
      receipts.push({
        toolCallId: envelope.toolCallId,
        userSuppliedInputs: envelope.userSuppliedInputs as Record<string, unknown>,
        result: envelope.result as Record<string, unknown>,
      })
      cursor = end + close.length
    }
  }
  return receipts
}

it('governed commits ordinary form receipt before the next model request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lodestar-ordinary-receipt-'))
  const databasePath = join(directory, 'runtime.db')
  const capsetPath = fileURLToPath(new URL('../../../../../tools/eval/selftest/fixtures/eval-harness-capset/', import.meta.url))
  const serial = 'SN-ORDINARY-RECEIPT'
  const values = { type: 1, state: 1, description: 'Receipt device' }
  const backend = await startReceiptBackend()
  backend.pushCall({ name: 'device.add', args: { sn: serial } })
  let started: Awaited<ReturnType<typeof startGovernedServer>> | undefined
  try {
    const store = openSqliteStore(databasePath)
    store.close()
    enableLifecycleGovernance(databasePath)
    started = await startGovernedServer(
      {
        BACKEND_BASE_URL: `${backend.url}/api`,
        CAPSET_DIR: capsetPath,
        MODEL_BASE_URL: `${backend.url}/v1`,
        MODEL_API_KEY: 'test-model-key',
        MODEL_ID: 'wait-model',
        LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
        LODESTAR_SCOPE_POLICY: 'off',
        LODESTAR_WRITE_TOOLS: 'on',
        LODESTAR_APPROVAL_SWEEP_MS: '3600000',
        LODESTAR_DB_PATH: databasePath,
      },
      {
        governanceHost: { clock: { now: Date.now }, authority: AUTHORITY },
        signals: false,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    const headers = { 'x-lodestar-user': 'v1;id=actor_wait;u=Wait%20Actor', authorization: 'Bearer test-token', 'content-type': 'application/json' }
    const baseUrl = started.address.replace(/\/$/, '')
    const post = (path: string, value: object, extraHeaders: Record<string, string> = {}) =>
      fetch(`${baseUrl}${path}`, { headers: { ...headers, ...extraHeaders }, method: 'POST', body: JSON.stringify(value) })
    const readWaitsFor = async (id: string): Promise<readonly WaitView[]> => {
      const response = await fetch(`${baseUrl}/runs/${id}/waits`, { headers })
      expect(response.status).toBe(200)
      return ((await response.json()) as WaitListResponse).waits
    }
    const readSnapshot = async (id: string) => {
      const response = await fetch(`${baseUrl}/runs/${id}/snapshot`, { headers })
      expect(response.status).toBe(200)
      return (await response.json()) as { readonly run?: { readonly status?: string } }
    }
    const created = await post('/runs', { input: 'Add a device.' })
    expect(created.status).toBe(202)
    const createdBody = (await created.json()) as { readonly runId: string; readonly conversationId?: string }
    const runId = createdBody.runId
    expect(typeof createdBody.conversationId).toBe('string')
    const wait = await waitUntil(async () => (await readWaitsFor(runId)).find((candidate) => candidate.kind === 'input'))
    const inputPath = `/runs/${runId}/waits/${wait.id}/input`
    const rejected = await post(inputPath, { inputVersion: 1, values: { type: 1 } })
    expect(rejected.status).toBe(200)
    expect(await rejected.json()).toMatchObject({ error: 11453, code: 'invalid_wait_input' })
    expect(backend.requests).toHaveLength(1)
    expect(backend.writes).toEqual([])

    const submitHeaders = { 'idempotency-key': 'ordinary-receipt-submit' }
    const submitted = await post(inputPath, { inputVersion: 1, values }, submitHeaders)
    expect(submitted.status).toBe(201)
    const submittedBody = await submitted.text()
    expect(JSON.parse(submittedBody)).toMatchObject({ operationStatus: 'awaiting_approval' })
    expect(submittedBody).not.toContain(values.description)
    const replayed = await post(inputPath, { inputVersion: 1, values }, submitHeaders)
    expect(replayed.status).toBe(200)
    const replayedBody = await replayed.text()
    expect(JSON.parse(replayedBody)).toMatchObject({ operationStatus: 'awaiting_approval' })
    expect(replayedBody).not.toContain(values.description)
    expect(backend.requests).toHaveLength(1)
    expect(backend.writes).toEqual([])
    const approval = await waitUntil(async () => (await readWaitsFor(runId)).find((candidate) => candidate.kind === 'approval'))
    const approved = await post(`/runs/${runId}/waits/${approval.id}/decision`, { decision: 'approve' })
    expect(approved.status).toBe(201)
    await waitUntil(async () => ((await readSnapshot(runId)).run?.status === 'completed' ? true : undefined))
    expect(backend.writes).toEqual([{ sn: serial, ...values }])
    expect(backend.requests).toHaveLength(2)

    const firstRequest = backend.requests[0]!
    expect(parseModelReceipts(firstRequest)).toEqual([])
    expect(JSON.stringify(firstRequest)).not.toContain(values.description)
    const secondRequest = backend.requests[1]!
    expect(JSON.stringify(secondRequest)).not.toContain('"role":"system","content":"Receipt device"')
    const secondReceipts = parseModelReceipts(secondRequest)
    expect(secondReceipts).toHaveLength(1)
    const secondMessages = Array.isArray(secondRequest.messages) ? (secondRequest.messages as Array<Record<string, unknown>>) : []
    const originalCallIds = [
      ...secondMessages
        .filter((message) => message.role === 'tool' && typeof message.tool_call_id === 'string')
        .map((message) => message.tool_call_id as string),
      ...secondMessages
        .filter((message) => message.role === 'assistant' && Array.isArray(message.tool_calls))
        .flatMap((message) => (message.tool_calls as Array<Record<string, unknown>>).map((call) => call.id))
        .filter((id): id is string => typeof id === 'string'),
    ]
    expect(originalCallIds).toContain(secondReceipts[0]?.toolCallId)
    expect(secondReceipts[0]?.result).toEqual({ status: 'succeeded', isError: false, truncated: false })
    expect(secondReceipts[0]?.userSuppliedInputs).toEqual({
      via: 'lodestar_wait_form',
      inputVersion: 2,
      fields: [
        { path: 'description', value: values.description },
        { path: 'state', value: values.state },
        { path: 'type', value: values.type },
      ],
      truncated: false,
    })

    const db = new DatabaseSync(databasePath, { readOnly: true })
    try {
      const toolRows = db
        .prepare(
          "SELECT tool_text, tool_status, tool_is_error, tool_code, tool_user_supplied_inputs FROM runtime_session_entries WHERE run_id = ? AND kind = 'tool_result'"
        )
        .all(runId) as Array<Record<string, unknown>>
      expect(toolRows).toHaveLength(1)
      expect(toolRows[0]?.tool_status).toBe('succeeded')
      expect(toolRows[0]?.tool_is_error).toBe(0)
      expect(String(toolRows[0]?.tool_text)).not.toContain(values.description)
      expect(JSON.parse(String(toolRows[0]?.tool_user_supplied_inputs))).toEqual(secondReceipts[0]?.userSuppliedInputs)
      const receipts = db
        .prepare("SELECT command_id, target_id, result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'wait.input'")
        .all(runId) as Array<Record<string, unknown>>
      expect(receipts).toHaveLength(1)
      const resultJson = JSON.parse(String(receipts[0]?.result_json)) as Record<string, unknown>
      expect(resultJson.receiptInput).toMatchObject({ v: 1, valuesRedacted: values })
      expect(String(receipts[0]?.result_json)).not.toContain('SN-ORDINARY-RECEIPT')
    } finally {
      db.close()
    }

    backend.pushCall(null)
    const secondRun = await fetch(`${baseUrl}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'ordinary-receipt-next-run' },
      body: JSON.stringify({ input: 'Summarize the previous result.', conversationId: createdBody.conversationId }),
    })
    expect(secondRun.status).toBe(202)
    const secondRunId = ((await secondRun.json()) as { readonly runId: string }).runId
    await waitUntil(async () => ((await readSnapshot(secondRunId)).run?.status === 'completed' ? true : undefined))
    expect(backend.requests).toHaveLength(3)
    const nextFirstRequest = backend.requests[2]!
    const nextReceipts = parseModelReceipts(nextFirstRequest)
    expect(nextReceipts).toEqual(secondReceipts)
    expect(JSON.stringify(nextFirstRequest).match(/\[lodestar-tool-execution-receipt:v1\]/g) ?? []).toHaveLength(1)
  } finally {
    await started?.close().catch(() => undefined)
    await backend.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

it('ordinary receipt codec masks trusted sensitive paths and bounds long or hostile values', async () => {
  const { createGovernedOrdinaryReceiptCodec } = await import('../../../src/store/runtime/tool-receipt.js')
  const codec = createGovernedOrdinaryReceiptCodec()
  let projectedSecretReads = 0
  const codecValues = { description: 'safe', apiKey: '***' }
  Object.defineProperty(codecValues, 'secretCode', {
    enumerable: true,
    get() {
      projectedSecretReads += 1
      return 'RAW-SECRET-CANARY'
    },
  })
  const captured = codec.captureSubmission({
    operationId: 'op_codec',
    waitId: 'wait_codec',
    inputRevision: 2,
    fields: [
      { path: 'description', required: true, schema: { type: 'string' } },
      { path: 'secretCode', secret: true, required: true, schema: { type: 'string' } },
    ],
    secretFieldPaths: ['apiKey'],
    values: codecValues,
  })
  expect(projectedSecretReads).toBe(0)
  expect(captured).toEqual({ v: 1, valuesRedacted: { description: 'safe', secretCode: '***', apiKey: '***' } })
  expect(JSON.stringify(captured)).not.toContain('RAW-SECRET-CANARY')
  const metadata = codec.formatMetadata({
    operationId: 'op_codec',
    inputVersion: 2,
    secretFieldPaths: ['apiKey'],
    submissions: [{ inputVersion: 2, valuesRedacted: captured!.valuesRedacted }],
  })
  expect(metadata).toBeDefined()
  const parsedMetadata = JSON.parse(metadata!) as {
    readonly via: string
    readonly inputVersion: number
    readonly truncated: boolean
    readonly fields: readonly Record<string, unknown>[]
  }
  expect(parsedMetadata).toMatchObject({ via: 'lodestar_wait_form', inputVersion: 2, truncated: false })
  expect(parsedMetadata.fields).toEqual([
    { path: 'apiKey', masked: true, value: '***' },
    { path: 'description', value: 'safe' },
    { path: 'secretCode', masked: true, value: '***' },
  ])
  expect(Buffer.byteLength(metadata!, 'utf8')).toBeLessThanOrEqual(4096)
  expect(metadata).not.toContain('RAW-SECRET-CANARY')

  const longValue = 'x'.repeat(5000)
  const longCaptured = codec.captureSubmission({
    operationId: 'op_codec_long',
    waitId: 'wait_codec_long',
    inputRevision: 2,
    fields: [{ path: 'description', required: true, schema: { type: 'string' } }],
    secretFieldPaths: [],
    values: { description: longValue },
  })
  expect(longCaptured).toBeDefined()
  expect(Buffer.byteLength(JSON.stringify(longCaptured), 'utf8')).toBeLessThanOrEqual(16 * 1024)
  const longMetadata = codec.formatMetadata({
    operationId: 'op_codec_long',
    inputVersion: 2,
    secretFieldPaths: [],
    submissions: [{ inputVersion: 2, valuesRedacted: longCaptured!.valuesRedacted }],
  })
  expect(longMetadata).toBeDefined()
  expect(Buffer.byteLength(longMetadata!, 'utf8')).toBeLessThanOrEqual(4096)
  const longParsed = JSON.parse(longMetadata!) as { readonly truncated: boolean; readonly fields: Array<{ readonly path: string; readonly value: string }> }
  expect(longParsed.truncated).toBe(true)
  expect(longParsed.fields[0]?.path).toBe('description')
  expect(longParsed.fields[0]?.value.length).toBeLessThan(longValue.length)
  expect(longParsed.fields[0]?.value).toContain('…[truncated]')

  const hostile = 'line\n\u2028\u2029\u202e\u200b\u0000\\"end'
  const hostileCaptured = codec.captureSubmission({
    operationId: 'op_codec_hostile',
    waitId: 'wait_codec_hostile',
    inputRevision: 2,
    fields: [{ path: 'description', required: true, schema: { type: 'string' } }],
    secretFieldPaths: [],
    values: { description: hostile },
  })
  expect(hostileCaptured).toBeDefined()
  const hostileMetadata = codec.formatMetadata({
    operationId: 'op_codec_hostile',
    inputVersion: 2,
    secretFieldPaths: [],
    submissions: [{ inputVersion: 2, valuesRedacted: hostileCaptured!.valuesRedacted }],
  })
  expect(hostileMetadata).toBeDefined()
  expect(hostileMetadata).not.toContain('\u2028')
  expect(hostileMetadata).not.toContain('\u2029')
  expect(hostileMetadata).not.toContain('\u202e')
  expect(hostileMetadata).not.toContain('\u200b')
  const hostileParsed = JSON.parse(hostileMetadata!) as { readonly fields: Array<{ readonly value: string }> }
  expect(hostileParsed.fields[0]?.value).toBe(hostile)

  const oversized = 'y'.repeat(20_000)
  const oversizedCaptured = codec.captureSubmission({
    operationId: 'op_codec_oversized',
    waitId: 'wait_codec_oversized',
    inputRevision: 2,
    fields: [{ path: 'description', required: true, schema: { type: 'string' } }],
    secretFieldPaths: [],
    values: { description: oversized },
  })
  expect(oversizedCaptured).toEqual({ v: 1, valuesRedacted: { truncated: true, preview: '' } })
  const oversizedMetadata = codec.formatMetadata({
    operationId: 'op_codec_oversized',
    inputVersion: 2,
    secretFieldPaths: [],
    submissions: [{ inputVersion: 2, valuesRedacted: oversizedCaptured!.valuesRedacted }],
  })
  expect(oversizedMetadata).toBeDefined()
  expect(Buffer.byteLength(oversizedMetadata!, 'utf8')).toBeLessThanOrEqual(4096)
  const oversizedParsed = JSON.parse(oversizedMetadata!) as { readonly fields: unknown[]; readonly truncated: boolean }
  expect(oversizedParsed.fields).toEqual([])
  expect(oversizedParsed.truncated).toBe(true)
})

it('stops before the model when context field proof omits entry.userSuppliedInputs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lodestar-ordinary-receipt-field-scope-'))
  const databasePath = join(directory, 'runtime.db')
  const capsetPath = fileURLToPath(new URL('../../../../../tools/eval/selftest/fixtures/eval-harness-capset/', import.meta.url))
  const backend = await startReceiptBackend()
  backend.pushCall(null)
  const trimmedAuthority: AuthorityPort = {
    async authorize(request) {
      return {
        outcome: 'granted',
        scope: request.scope,
        validUntil: request.now + 60_000,
        proofRef: `proof-${request.action}`,
        fieldScope: (request.fieldScope ?? []).filter((field) => field !== 'entry.userSuppliedInputs'),
      }
    },
  }
  let started: Awaited<ReturnType<typeof startGovernedServer>> | undefined
  try {
    const store = openSqliteStore(databasePath)
    store.close()
    enableLifecycleGovernance(databasePath)
    started = await startGovernedServer(
      {
        BACKEND_BASE_URL: `${backend.url}/api`,
        CAPSET_DIR: capsetPath,
        MODEL_BASE_URL: `${backend.url}/v1`,
        MODEL_API_KEY: 'test-model-key',
        MODEL_ID: 'wait-model',
        LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
        LODESTAR_SCOPE_POLICY: 'off',
        LODESTAR_WRITE_TOOLS: 'on',
        LODESTAR_APPROVAL_SWEEP_MS: '3600000',
        LODESTAR_DB_PATH: databasePath,
      },
      {
        governanceHost: { clock: { now: Date.now }, authority: trimmedAuthority },
        signals: false,
        listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
      }
    )
    const headers = { 'x-lodestar-user': 'v1;id=actor_wait;u=Wait%20Actor', authorization: 'Bearer test-token', 'content-type': 'application/json' }
    const created = await fetch(`${started.address.replace(/\/$/, '')}/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input: 'Need context proof.' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    await waitUntil(async () => {
      const db = new DatabaseSync(databasePath, { readOnly: true })
      try {
        const row = db.prepare('SELECT COUNT(*) AS count FROM runtime_authorization_blocks WHERE run_id = ?').get(runId) as { readonly count: number }
        return row.count > 0 ? true : undefined
      } finally {
        db.close()
      }
    })
    expect(backend.requests).toHaveLength(0)
    expect(backend.writes).toEqual([])
    const db = new DatabaseSync(databasePath, { readOnly: true })
    try {
      expect(
        db.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind IN ('assistant_message','tool_result')").get(runId)
      ).toEqual({ count: 0 })
      expect(db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").get(runId)).toEqual({ count: 0 })
    } finally {
      db.close()
    }
  } finally {
    await started?.close().catch(() => undefined)
    await backend.close().catch(() => undefined)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
