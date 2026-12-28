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
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-50-adm-${prefix}-`))
  tempDirs.push(dir)
  const path = join(dir, 'runtime.db')
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
  return path
}

async function minimalCapset() {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-p02-50-adm-capset-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'tools'), { recursive: true })
  mkdirSync(join(dir, 'bindings'), { recursive: true })
  writeFileSync(
    join(dir, 'capset.json'),
    JSON.stringify({ name: 'p02-50-adm', version: '0.1.0', requiresKernel: '>=0.0.0', capabilities: { supported: [] } }),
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
          id: 'chatcmpl-p02-50-adm',
          object: 'chat.completion.chunk',
          created: 1_700_000_000,
          model: 'p02-50-adm-model',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`
      )
    chunk({ role: 'assistant', content: 'admission answer' }, null)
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

function host(): GovernedHost {
  return {
    authority: {
      async authorize(request) {
        return {
          outcome: 'granted',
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
  }
}

function env(databasePath: string, modelUrl: string) {
  return {
    BACKEND_BASE_URL: 'http://127.0.0.1:1/api',
    CAPSET_DIR: '/tmp/p02-50-unused-capset',
    MODEL_BASE_URL: modelUrl,
    MODEL_API_KEY: 'p02-50-model-key',
    MODEL_ID: 'p02-50-adm-model',
    LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
    LODESTAR_SCOPE_POLICY: 'off',
    LODESTAR_WRITE_TOOLS: 'off',
    LODESTAR_DB_PATH: databasePath,
    LODESTAR_APPROVAL_SWEEP_MS: '1000',
  } as const
}

const identityHeaders = {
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

describe('P02-50 admission facts over the governed entry', () => {
  it('accepts a committed run, replays the same idempotency key without a second drive, and completes once', async () => {
    const capset = await minimalCapset()
    const model = await startModelServer()
    const started = await startGovernedServer(env(prepareDatabase('committed'), model.url), {
      governanceHost: host(),
      signals: false,
      loadCapset: async () => capset,
      listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
    })
    startedServers.push(started)
    const address = started.address.replace(/\/$/, '')
    const created = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...identityHeaders, 'idempotency-key': 'p02-50-adm-committed' },
      body: JSON.stringify({ input: 'admission input' }),
    })
    expect(created.status).toBe(202)
    const first = (await created.json()) as { readonly runId: string; readonly replayed?: boolean }
    expect(first.replayed).not.toBe(true)
    const replay = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...identityHeaders, 'idempotency-key': 'p02-50-adm-committed' },
      body: JSON.stringify({ input: 'admission input' }),
    })
    expect(replay.status).toBe(202)
    expect(await replay.json()).toMatchObject({ runId: first.runId, replayed: true })
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${first.runId}/snapshot`, { headers: identityHeaders })
      if (response.status !== 200) return false
      const snapshot = (await response.json()) as { readonly run: { readonly status?: string } }
      return snapshot.run.status === 'completed'
    })
    expect(model.requests).toHaveLength(1)
  })

  it('fails closed before admission when the governed double header is incomplete', async () => {
    const capset = await minimalCapset()
    const model = await startModelServer()
    const started = await startGovernedServer(env(prepareDatabase('headers'), model.url), {
      governanceHost: host(),
      signals: false,
      loadCapset: async () => capset,
      listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
    })
    startedServers.push(started)
    const address = started.address.replace(/\/$/, '')
    const missingCredential = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { 'x-lodestar-user': 'v1;id=actor_a;u=A', 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'x' }),
    })
    expect(missingCredential.status).toBe(401)
    const missingIdentity = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'x' }),
    })
    expect(missingIdentity.status).toBe(401)
    expect(model.requests).toHaveLength(0)
  })
})
