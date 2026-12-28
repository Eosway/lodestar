import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { afterEach, beforeAll, describe, expect, it } from 'vitest'

const PACKAGE_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const ACTOR_ID = 'actor_d2'
const MODEL_API_KEY_CANARY = 'model-api-key-canary-42'
const SECRET_CANARY = 'token-canary-9472'
const IDENTITY_HEADERS = {
  authorization: 'Bearer d2-backend-token',
  'x-lodestar-user': 'v1;id=actor_d2;u=D2%20Actor',
  'x-lodestar-permissions': 'alarm:read',
} as const

const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

interface RuntimeReading {
  readonly operationId: string
  readonly argsSummary?: Record<string, unknown>
}

interface RuntimeHandle {
  readonly baseUrl: string
  readonly port: number
  dispatchingOperations(actorId: string, runId: string): readonly RuntimeReading[]
  close(): Promise<void>
}

interface RuntimeOptions {
  readonly capsetDir: string
  readonly databasePath: string
  readonly backendBaseUrl: string
  readonly model: {
    readonly baseUrl: string
    readonly apiKey: string
    readonly modelId: string
    readonly reasoning?: boolean
    readonly contextWindow?: number
    readonly maxTokens?: number
  }
  readonly writeToolsMode?: 'off' | 'on'
  readonly scopePolicy?: 'require' | 'off'
  readonly limits?: Record<string, number>
  readonly overrides?: {
    readonly createTransport?: () => { request(request: unknown): Promise<{ status: number; data: unknown }> }
    readonly now?: () => string
    readonly generateId?: (prefix: string) => string
    readonly recoveryIntervalMs?: number
  }
  readonly host?: string
  readonly port?: number
}

type StartRuntime = (options: RuntimeOptions) => Promise<RuntimeHandle>

let startInProcessRuntime: StartRuntime
const tempDirs: string[] = []

beforeAll(async () => {
  const module = (await import(pathToFileURL(join(PACKAGE_ROOT, 'dist/testing.js')).href)) as { startInProcessRuntime: StartRuntime }
  startInProcessRuntime = module.startInProcessRuntime
})

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

const CAPSET_MANIFEST = {
  name: 'd2-contract',
  version: '1.0.0',
  requiresKernel: '^1.0.0',
  capabilities: { supported: ['alarm.query'] },
  sources: { alarmList: { method: 'GET', path: '/api/alert/data/list', dataScope: 'global' } },
}
const QUERY_TOOL = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询告警',
  description: '按条件查询告警。',
  domain: 'alarm',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['alarm:read'],
  inputSchema: {
    type: 'object',
    properties: { token: { type: 'string' }, note: { type: 'string' } },
  },
  outputSchema: { type: 'object' },
  timeoutMs: 1000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true },
}
const QUERY_BINDING = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

interface PreparedRoot {
  readonly root: string
  readonly dbPath: string
  readonly capsetDir: string
}

function prepareRoot(label: string): PreparedRoot {
  const root = mkdtempSync(join(tmpdir(), `lodestar-d2-${label}-`))
  tempDirs.push(root)
  const capsetDir = join(root, 'capset')
  mkdirSync(join(capsetDir, 'tools'), { recursive: true })
  mkdirSync(join(capsetDir, 'bindings'), { recursive: true })
  writeFileSync(join(capsetDir, 'capset.json'), JSON.stringify(CAPSET_MANIFEST), 'utf8')
  writeFileSync(join(capsetDir, 'tools', 'alarm.query.json'), JSON.stringify(QUERY_TOOL), 'utf8')
  writeFileSync(join(capsetDir, 'bindings', 'alarm.query.json'), JSON.stringify(QUERY_BINDING), 'utf8')
  return { root, dbPath: join(root, 'runtime.db'), capsetDir }
}

function baseOptions(prepared: PreparedRoot, modelBaseUrl = 'http://127.0.0.1:1/v1'): RuntimeOptions {
  return {
    capsetDir: prepared.capsetDir,
    databasePath: prepared.dbPath,
    backendBaseUrl: 'http://127.0.0.1:1',
    model: { baseUrl: modelBaseUrl, apiKey: MODEL_API_KEY_CANARY, modelId: 'd2-scripted' },
    writeToolsMode: 'off',
    scopePolicy: 'require',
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

async function listenServer<T extends { listen: (port: number, host: string, cb: () => void) => unknown }>(
  create: () => T,
  close: (server: T) => Promise<void>
): Promise<{ port: number; server: T }> {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const server = create()
    try {
      await new Promise<void>((resolve, reject) => {
        server.listen(0, '127.0.0.1', () => resolve())
        // Node emits error asynchronously; closeServer below never runs before listening.
        ;(server as unknown as { once: (event: string, listener: (error: Error) => void) => void }).once('error', reject)
      })
    } catch (error) {
      await close(server).catch(() => undefined)
      throw error
    }
    const port = (server as unknown as { address: () => AddressInfo }).address().port
    if (!BLOCKED_PORTS.has(port)) return { port, server }
    await close(server)
  }
  throw new Error('could not bind a fetch-safe test server port')
}

async function startSafeHttpServer(handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>): Promise<{
  readonly origin: string
  readonly port: number
  readonly close: () => Promise<void>
}> {
  const { port, server } = await listenServer(
    () =>
      createHttpServer((request, response) => {
        void handler(request, response).catch(() => {
          if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'test handler failed' }))
        })
      }),
    (target) => new Promise<void>((resolve) => target.close(() => resolve()))
  )
  return { origin: `http://127.0.0.1:${port}`, port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

async function startSafeTcpBlocker(): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const { port, server } = await listenServer(
    () => createNetServer(),
    (target) => new Promise<void>((resolve) => target.close(() => resolve()))
  )
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

interface ModelStep {
  readonly toolCalls?: readonly { readonly name: string; readonly arguments?: unknown }[]
  readonly text?: string
}

async function startScriptedModel(steps: readonly ModelStep[]): Promise<{
  readonly origin: string
  readonly close: () => Promise<void>
}> {
  const queue = [...steps]
  const server = await startSafeHttpServer(async (request, response) => {
    for await (const chunk of request) {
      // Drain the request body before answering.
      void chunk
    }
    if (request.method !== 'POST' || !String(request.url).startsWith('/v1/responses')) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'unsupported route' } }))
      return
    }
    const next = queue.shift()
    if (next === undefined) {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'script exhausted', type: 'script_error' } }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const responseId = 'resp_d2'
    let sequenceNumber = 0
    const send = (event: { type: string } & Record<string, unknown>): void => {
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    send({ type: 'response.created', sequence_number: sequenceNumber, response: { id: responseId, object: 'response', status: 'in_progress', output: [] } })
    const output: unknown[] = []
    const toolCalls = next.toolCalls ?? []
    for (let index = 0; index < toolCalls.length; index += 1) {
      const call = toolCalls[index]!
      const itemId = `fc_d2_${index}`
      const callId = `call_d2_${index}`
      const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {})
      const item = { id: itemId, type: 'function_call', call_id: callId, name: call.name, arguments: '', status: 'in_progress' }
      send({ type: 'response.output_item.added', sequence_number: ++sequenceNumber, output_index: output.length, item })
      send({ type: 'response.function_call_arguments.delta', sequence_number: ++sequenceNumber, item_id: itemId, output_index: output.length, delta: args })
      const doneItem = { ...item, arguments: args, status: 'completed' }
      send({ type: 'response.output_item.done', sequence_number: ++sequenceNumber, output_index: output.length, item: doneItem })
      output.push(doneItem)
    }
    const text = next.text ?? (toolCalls.length === 0 ? 'done' : '')
    if (text.length > 0) {
      const itemId = 'msg_d2'
      const start = { id: itemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] }
      send({ type: 'response.output_item.added', sequence_number: ++sequenceNumber, output_index: output.length, item: start })
      send({
        type: 'response.output_text.delta',
        sequence_number: ++sequenceNumber,
        item_id: itemId,
        output_index: output.length,
        content_index: 0,
        delta: text,
      })
      const doneItem = { id: itemId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
      send({ type: 'response.output_item.done', sequence_number: ++sequenceNumber, output_index: output.length, item: doneItem })
      output.push(doneItem)
    }
    send({
      type: 'response.completed',
      sequence_number: sequenceNumber + 1,
      response: {
        id: responseId,
        object: 'response',
        status: 'completed',
        output,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    })
    response.write('data: [DONE]\n\n')
    response.end()
  })
  return { origin: server.origin, close: server.close }
}

describe('in-process runtime testing subpath artifact contract', () => {
  it('resolves only the testing subpath to dist, exports one value and keeps production entries separate', async () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
      exports?: unknown
      scripts?: Record<string, string>
    }
    expect(manifest.exports).toEqual({
      './testing': { import: './dist/testing.js' },
      './governed': { import: './dist/governed.js' },
    })
    expect(manifest.scripts?.['test:contract:dist']).toBe(
      'node ../../scripts/check-dist-fresh.mjs @eosway/lodestar-server && vitest run --project contract-artifact'
    )
    expect(existsSync(join(PACKAGE_ROOT, '../../scripts/check-dist-fresh.mjs'))).toBe(true)

    const probe = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "const m = await import('@eosway/lodestar-server/testing'); console.log(JSON.stringify({ keys: Object.keys(m).sort(), resolved: import.meta.resolve('@eosway/lodestar-server/testing') }))",
        ],
        { cwd: PACKAGE_ROOT, encoding: 'utf8' }
      ).trim()
    ) as { keys: string[]; resolved: string }
    expect(probe.keys).toEqual(['startInProcessRuntime'])
    expect(probe.resolved).toMatch(/\/apps\/server\/dist\/testing\.js$/)

    const testingModule = (await import(pathToFileURL(join(PACKAGE_ROOT, 'dist/testing.js')).href)) as Record<string, unknown>
    expect(Object.keys(testingModule)).toEqual(['startInProcessRuntime'])
    expect(typeof testingModule.startInProcessRuntime).toBe('function')
    const builtRoot = (await import(pathToFileURL(join(PACKAGE_ROOT, 'dist/index.js')).href)) as Record<string, unknown>
    expect(Object.keys(builtRoot).sort()).toEqual([
      'DeltaBus',
      'IdentityError',
      'WaitService',
      'WaitServiceError',
      'compose',
      'createDevIdentityResolver',
      'createHeaderIdentityResolver',
      'createRuntimeHttpServer',
      'openRuntimeStore',
    ])

    for (const rel of ['dist/main.js', 'dist/index.js']) {
      const text = readFileSync(join(PACKAGE_ROOT, rel), 'utf8')
      expect(text).not.toContain('startInProcessRuntime')
      expect(text).not.toMatch(/testing(?:\.js)?['"]/)
    }
    for (const rel of ['src/main.ts', 'src/assembly/bootstrap.ts', 'src/assembly/compose.ts', 'src/index.ts']) {
      const text = readFileSync(join(PACKAGE_ROOT, rel), 'utf8')
      expect(text).not.toMatch(/(?:from|import\()\s*['"][^'"]*testing(?:\.js)?['"]/)
      expect(text).not.toContain('startInProcessRuntime')
    }

    const prepared = prepareRoot('shape')
    const runtime = await startInProcessRuntime(baseOptions(prepared))
    try {
      expect(Object.keys(runtime).sort()).toEqual(['baseUrl', 'close', 'dispatchingOperations', 'port'])
      expect(Reflect.ownKeys(runtime).map(String).sort()).toEqual(['baseUrl', 'close', 'dispatchingOperations', 'port'])
      expect(runtime.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(typeof runtime.port).toBe('number')
      expect(runtime.port).toBeGreaterThan(0)
      expect(runtime.baseUrl).toBe(`http://127.0.0.1:${runtime.port}`)
      expect(typeof runtime.dispatchingOperations).toBe('function')
      expect(typeof runtime.close).toBe('function')
      for (const forbidden of [
        'store',
        'composed',
        'app',
        'settings',
        'registry',
        'coordinator',
        'waits',
        'deltaBus',
        'confirmationSecret',
        'proof',
        'model',
        'streamFn',
        'databasePath',
        'capsetDir',
      ]) {
        expect(forbidden in runtime, forbidden).toBe(false)
      }
      const serialized = JSON.stringify(runtime)
      expect(serialized).toBe(JSON.stringify({ baseUrl: runtime.baseUrl, port: runtime.port }))
      for (const secret of [MODEL_API_KEY_CANARY, SECRET_CANARY, 'Bearer', 'confirmationSecret', 'proof']) {
        expect(serialized).not.toContain(secret)
      }
    } finally {
      await runtime.close()
    }
  })

  it('rejects invalid options and non-loopback hosts before touching the database, and fails clearly on blocked or occupied ports', async () => {
    const invalidCases: Array<{ readonly label: string; readonly patch: Partial<RuntimeOptions>; readonly match: RegExp }> = [
      { label: 'blank capsetDir', patch: { capsetDir: '   ' }, match: /capsetDir/ },
      {
        label: 'blank model.apiKey',
        patch: {
          model: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: '  ', modelId: 'd2-scripted' },
        },
        match: /model\.apiKey/,
      },
      { label: 'wildcard host', patch: { host: '0.0.0.0' }, match: /host must be one of/ },
      { label: 'hostname prefix trick', patch: { host: '127.0.0.1.evil.com' }, match: /host must be one of/ },
      { label: 'blocked fetch port', patch: { port: 6000 }, match: /blocked/ },
      { label: 'out-of-range port', patch: { port: 70000 }, match: /port must be an integer/ },
    ]
    for (const item of invalidCases) {
      const prepared = prepareRoot('invalid')
      const options = { ...baseOptions(prepared), ...item.patch }
      let error: unknown
      try {
        await startInProcessRuntime(options)
      } catch (caught) {
        error = caught
      }
      expect(error, item.label).toBeInstanceOf(Error)
      expect(String(error), item.label).toMatch(item.match)
      expect(existsSync(prepared.dbPath), item.label).toBe(false)
      expect(existsSync(`${prepared.dbPath}.lock`), item.label).toBe(false)
    }

    const secretPrepared = prepareRoot('error-secret')
    const base = baseOptions(secretPrepared)
    let hostError: unknown
    try {
      await startInProcessRuntime({
        ...base,
        host: '0.0.0.0',
        model: { ...base.model, apiKey: MODEL_API_KEY_CANARY },
      })
    } catch (caught) {
      hostError = caught
    }
    expect(String(hostError)).toMatch(/host must be one of/)
    expect(String(hostError)).not.toContain(MODEL_API_KEY_CANARY)

    const blocker = await startSafeTcpBlocker()
    try {
      const prepared = prepareRoot('occupied')
      await expect(startInProcessRuntime({ ...baseOptions(prepared), port: blocker.port })).rejects.toThrow(/EADDRINUSE|address already in use/i)
      expect(existsSync(`${prepared.dbPath}.lock`)).toBe(false)
    } finally {
      await blocker.close()
    }
  })

  it('serves capabilities with header identity, closes idempotently, releases lock and port, and registers no signals', async () => {
    const prepared = prepareRoot('lifecycle')
    const signalsBefore = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')] as const
    const runtime = await startInProcessRuntime(baseOptions(prepared))
    try {
      expect(BLOCKED_PORTS.has(runtime.port)).toBe(false)
      const capabilities = await fetch(`${runtime.baseUrl}/capabilities`, { headers: IDENTITY_HEADERS })
      expect(capabilities.status).toBe(200)
      expect(capabilities.headers.get('cache-control')).toBe('no-store')
      const body = (await capabilities.json()) as { tools?: unknown }
      expect(Array.isArray(body.tools)).toBe(true)
      expect(existsSync(`${prepared.dbPath}.lock`)).toBe(true)
      expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual([...signalsBefore])

      let concurrentError: unknown
      try {
        await startInProcessRuntime(baseOptions(prepared))
      } catch (caught) {
        concurrentError = caught
      }
      expect((concurrentError as { code?: unknown } | undefined)?.code).toBe('DATABASE_LOCKED')
      expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual([...signalsBefore])

      const firstClose = runtime.close()
      const secondClose = runtime.close()
      expect(secondClose).toBe(firstClose)
      await Promise.all([firstClose, secondClose])
      expect(existsSync(`${prepared.dbPath}.lock`)).toBe(false)
      expect(() => runtime.dispatchingOperations(ACTOR_ID, 'run_missing')).toThrow('in-process runtime is closed')

      const rebound = createNetServer()
      await new Promise<void>((resolve, reject) => {
        rebound.once('error', reject)
        rebound.listen(runtime.port, '127.0.0.1', () => {
          rebound.off('error', reject)
          resolve()
        })
      })
      await new Promise<void>((resolve) => rebound.close(() => resolve()))

      const restarted = await startInProcessRuntime(baseOptions(prepared))
      try {
        const response = await fetch(`${restarted.baseUrl}/capabilities`, { headers: IDENTITY_HEADERS })
        expect(response.status).toBe(200)
        await response.arrayBuffer()
      } finally {
        await restarted.close()
      }
      expect(existsSync(`${prepared.dbPath}.lock`)).toBe(false)
      expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual([...signalsBefore])
    } finally {
      await runtime.close().catch(() => undefined)
    }
  })

  it('returns only frozen deep-copied dispatching readings with masked args and no internal objects or secrets', async () => {
    const prepared = prepareRoot('dispatching')
    let releaseTransport!: () => void
    let markTransportEntered!: () => void
    const transportGate = new Promise<void>((resolve) => {
      releaseTransport = resolve
    })
    const transportEntered = new Promise<void>((resolve) => {
      markTransportEntered = resolve
    })
    const model = await startScriptedModel([{ toolCalls: [{ name: 'alarm.query', arguments: { token: SECRET_CANARY, note: 'keep-me' } }] }, { text: 'done' }])
    const runtime = await startInProcessRuntime({
      ...baseOptions(prepared, `${model.origin}/v1`),
      overrides: {
        createTransport: () => ({
          async request() {
            markTransportEntered()
            await transportGate
            return { status: 200, data: { ok: true } }
          },
        }),
      },
    })
    try {
      const submitted = await fetch(`${runtime.baseUrl}/runs`, {
        method: 'POST',
        headers: { ...IDENTITY_HEADERS, 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'run the query' }),
      })
      expect(submitted.status).toBe(202)
      const runId = ((await submitted.json()) as { runId: string }).runId
      await Promise.race([
        transportEntered,
        delay(5000).then(() => {
          throw new Error('scripted transport was not called')
        }),
      ])
      const readings = await waitFor(
        () => {
          const list = runtime.dispatchingOperations(ACTOR_ID, runId)
          return list.length === 1 ? list : undefined
        },
        5000,
        'dispatching reading'
      )
      expect(Object.isFrozen(readings)).toBe(true)
      const reading = readings[0]!
      expect(Object.isFrozen(reading)).toBe(true)
      expect(Object.keys(reading).sort()).toEqual(['argsSummary', 'operationId'])
      const summary = reading.argsSummary as Record<string, unknown>
      expect(Object.keys(summary).sort()).toEqual(['note', 'token'])
      expect(summary).toEqual({ token: '***', note: 'keep-me' })
      expect(Object.isFrozen(summary)).toBe(true)
      expect(() => {
        ;(reading as { operationId: string }).operationId = 'mutated'
      }).toThrow(TypeError)
      expect(() => {
        summary.note = 'mutated'
      }).toThrow(TypeError)
      expect(JSON.stringify(reading)).not.toContain(SECRET_CANARY)
      expect(JSON.stringify(reading)).not.toMatch(/"(?:status|inputVersion|proof|argsRaw|values_internal)"/)

      const nextRead = runtime.dispatchingOperations(ACTOR_ID, runId)
      expect(nextRead).not.toBe(readings)
      expect(nextRead[0]).not.toBe(reading)
      expect(nextRead[0]?.argsSummary).not.toBe(reading.argsSummary)
      expect(nextRead).toEqual(readings)

      const snapshotResponse = await fetch(`${runtime.baseUrl}/runs/${runId}/snapshot`, { headers: IDENTITY_HEADERS })
      expect(snapshotResponse.status).toBe(200)
      const snapshot = (await snapshotResponse.json()) as { operations?: Array<{ id: string; status: string; argsSummary?: Record<string, unknown> }> }
      const publicOperation = snapshot.operations?.find((operation) => operation.id === reading.operationId)
      expect(publicOperation).toMatchObject({ id: reading.operationId, status: 'dispatching' })
      expect(publicOperation?.argsSummary).toEqual(summary)

      for (const forbidden of ['store', 'composed', 'app', 'settings', 'registry', 'coordinator', 'waits', 'deltaBus', 'confirmationSecret', 'proof']) {
        expect(forbidden in runtime, forbidden).toBe(false)
      }
      const handleJson = JSON.stringify(runtime)
      for (const secret of [SECRET_CANARY, MODEL_API_KEY_CANARY, 'Bearer', 'confirmationSecret', 'proof']) {
        expect(handleJson).not.toContain(secret)
      }

      const otherReadings = [
        runtime.dispatchingOperations('other_actor', runId),
        runtime.dispatchingOperations(ACTOR_ID, 'run_missing'),
        runtime.dispatchingOperations('', ''),
        runtime.dispatchingOperations(null as never, undefined as never),
      ]
      for (const list of otherReadings) {
        expect(Object.isFrozen(list)).toBe(true)
        expect(list).toEqual([])
      }

      releaseTransport()
      await waitFor(
        async () => {
          const response = await fetch(`${runtime.baseUrl}/runs/${runId}`, { headers: IDENTITY_HEADERS })
          const view = (await response.json()) as { status?: string }
          if (view.status === 'completed') return true
          if (view.status === 'failed') throw new Error(`run failed: ${JSON.stringify(view)}`)
          return undefined
        },
        5000,
        'run completion'
      )
      await waitFor(() => (runtime.dispatchingOperations(ACTOR_ID, runId).length === 0 ? true : undefined), 5000, 'empty dispatching')
      expect(runtime.dispatchingOperations(ACTOR_ID, runId)).toEqual([])
    } finally {
      releaseTransport()
      await runtime.close().catch(() => undefined)
      await model.close().catch(() => undefined)
    }
  })
})
