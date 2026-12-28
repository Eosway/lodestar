import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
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
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-50-resume-${prefix}-`))
  tempDirs.push(dir)
  const path = join(dir, 'runtime.db')
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
  return path
}

async function minimalCapset() {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-p02-50-resume-capset-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'tools'), { recursive: true })
  mkdirSync(join(dir, 'bindings'), { recursive: true })
  writeFileSync(
    join(dir, 'capset.json'),
    JSON.stringify({ name: 'p02-50-resume', version: '0.1.0', requiresKernel: '>=0.0.0', capabilities: { supported: [] } }),
    'utf8'
  )
  return loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
}

async function startModelServer(): Promise<{ readonly url: string; readonly requests: number[] }> {
  const requests: number[] = []
  const server = createServer((_request: IncomingMessage, response: ServerResponse) => {
    requests.push(Date.now())
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
      response.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-p02-50-resume',
          object: 'chat.completion.chunk',
          created: 1_700_000_000,
          model: 'p02-50-resume-model',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`
      )
    chunk({ role: 'assistant', content: 'resume answer' }, null)
    chunk({}, 'stop')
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

function host() {
  let modelAllowed = false
  return {
    setModelAllowed(value: boolean) {
      modelAllowed = value
    },
    authority: {
      async authorize(request) {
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
  } satisfies GovernedHost & { setModelAllowed(value: boolean): void }
}

function env(databasePath: string, modelUrl: string) {
  return {
    BACKEND_BASE_URL: 'http://127.0.0.1:1/api',
    CAPSET_DIR: '/tmp/p02-50-unused-capset',
    MODEL_BASE_URL: modelUrl,
    MODEL_API_KEY: 'p02-50-model-key',
    MODEL_ID: 'p02-50-resume-model',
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

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('condition timed out')
}

describe('P02-50 resume-credentials over real HTTP', () => {
  it('publishes/wakes on a fresh resume, replays 202 by idempotency key without re-driving, and rejects terminal runs', async () => {
    const capset = await minimalCapset()
    const fixture = host()
    const model = await startModelServer()
    const started = await startGovernedServer(env(prepareDatabase('flow'), model.url), {
      governanceHost: fixture,
      signals: false,
      loadCapset: async () => capset,
      listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
    })
    startedServers.push(started)
    const address = started.address.replace(/\/$/, '')
    const created = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-resume-create' },
      body: JSON.stringify({ input: 'waiting run' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'waiting'
    })

    const malformed = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-resume-bad' },
      body: JSON.stringify({ kind: 'resume-credentials', extra: true }),
    })
    expect(malformed.status).toBe(400)
    const noKey = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect(noKey.status).toBe(400)

    const resumed = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-resume-fresh' },
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect(resumed.status).toBe(202)
    expect(await resumed.json()).toEqual({ runId, accepted: true })
    const replay = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-resume-fresh' },
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect(replay.status).toBe(202)
    expect(await replay.json()).toEqual({ runId, accepted: true })

    fixture.setModelAllowed(true)
    const completedRun = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-resume-completed' },
      body: JSON.stringify({ input: 'normal run' }),
    })
    expect(completedRun.status).toBe(202)
    const completedId = ((await completedRun.json()) as { readonly runId: string }).runId
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${completedId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'completed'
    })
    expect(model.requests.length).toBeGreaterThanOrEqual(1)
    const terminal = await fetch(`${address}/runs/${completedId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-resume-terminal' },
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect(terminal.status).toBe(409)
    expect(await terminal.json()).toMatchObject({ error: 'run_not_resumable' })
  })

  it('requires the governed credential header for resume', async () => {
    const capset = await minimalCapset()
    const model = await startModelServer()
    const started = await startGovernedServer(env(prepareDatabase('auth'), model.url), {
      governanceHost: host(),
      signals: false,
      loadCapset: async () => capset,
      listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
    })
    startedServers.push(started)
    const address = started.address.replace(/\/$/, '')
    const response = await fetch(`${address}/runs/run_missing/reauthorize`, {
      method: 'POST',
      headers: {
        'x-lodestar-user': 'v1;id=actor_a;u=A',
        'content-type': 'application/json',
        'idempotency-key': 'p02-50-resume-no-auth',
      },
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect(response.status).toBe(401)
    expect(model.requests).toHaveLength(0)
  })
})
