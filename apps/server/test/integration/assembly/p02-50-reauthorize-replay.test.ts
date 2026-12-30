import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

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
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-50-reauth-${prefix}-`))
  tempDirs.push(dir)
  const path = join(dir, 'runtime.db')
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
  return path
}

async function minimalCapset() {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-p02-50-reauth-capset-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'tools'), { recursive: true })
  mkdirSync(join(dir, 'bindings'), { recursive: true })
  writeFileSync(
    join(dir, 'capset.json'),
    JSON.stringify({ name: 'p02-50-reauth', version: '0.1.0', requiresKernel: '>=0.0.0', capabilities: { supported: [] } }),
    'utf8'
  )
  return loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
}

async function startModelServer(): Promise<{
  readonly url: string
  readonly requests: number[]
  readonly setHold: (hold: Promise<void> | undefined) => void
}> {
  const requests: number[] = []
  let hold: Promise<void> | undefined
  const server = createServer(async (_request: IncomingMessage, response: ServerResponse) => {
    requests.push(Date.now())
    if (hold !== undefined) await hold
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
      response.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-p02-50-reauth',
          object: 'chat.completion.chunk',
          created: 1_700_000_000,
          model: 'p02-50-reauth-model',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`
      )
    chunk({ role: 'assistant', content: 'reauthorize answer' }, null)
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
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    setHold(value) {
      hold = value
    },
  }
}

function host() {
  let modelAllowed = false
  let executionAllowed = true
  const calls: Array<{ readonly action: string; readonly purpose: string }> = []
  const fixture: GovernedHost & {
    readonly setModelAllowed: (value: boolean) => void
    readonly calls: typeof calls
    readonly setExecutionAllowed: (value: boolean) => void
  } = {
    calls,
    authority: {
      async authorize(request) {
        calls.push({ action: request.action, purpose: request.purpose })
        if (request.action === 'model.request' && !modelAllowed) {
          return { outcome: 'denied', reason: 'temporarily-denied' }
        }
        return {
          outcome: 'granted',
          scope: request.scope,
          validUntil: request.now + 60_000,
          proofRef: `proof-${request.action}-${calls.length}`,
          fieldScope: request.fieldScope,
        }
      },
    },
    clock: { now: () => 1_700_000_000_000 },
    observeInvalidation() {
      return () => {}
    },
    async authorizeRunExecution(input) {
      if (!executionAllowed) return { outcome: 'revoked' as const, scope: input.scope, runId: input.runId }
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
    setExecutionAllowed(value: boolean) {
      executionAllowed = value
    },
    setModelAllowed(value: boolean) {
      modelAllowed = value
    },
  }
  return fixture
}

function env(databasePath: string, modelUrl: string) {
  return {
    BACKEND_BASE_URL: 'http://127.0.0.1:1/api',
    CAPSET_DIR: '/tmp/p02-50-unused-capset',
    MODEL_BASE_URL: modelUrl,
    MODEL_API_KEY: 'p02-50-model-key',
    MODEL_ID: 'p02-50-reauth-model',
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

describe('P02-50 reauthorize replay over real HTTP', () => {
  it('publishes once on a fresh accepted reauthorize and does not drive on replay', async () => {
    const databasePath = prepareDatabase('replay')
    const capset = await minimalCapset()
    const fixture = host()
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
      headers: { ...headers, 'idempotency-key': 'p02-50-reauth-create' },
      body: JSON.stringify({ input: 'blocked run' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      const snapshot = (await response.json()) as { readonly run: { readonly status?: string } }
      return snapshot.run.status === 'waiting'
    })
    const round = openRound(databasePath, runId)
    fixture.setModelAllowed(true)
    const body = { blockId: round.blockId, requestRevision: round.revision }

    const malformed = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-reauth-mixed' },
      body: JSON.stringify({ kind: 'resume-credentials', blockId: round.blockId }),
    })
    expect(malformed.status).toBe(200)
    expect(await malformed.json()).toEqual({ error: 11452, code: 'invalid_body' })

    fixture.setExecutionAllowed(false)
    const revoked = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-reauth-revoked' },
      body: JSON.stringify(body),
    })
    expect(revoked.status).toBe(200)
    expect(await revoked.json()).toEqual({ error: 11403, code: 'authorization_revoked' })
    expect(model.requests).toEqual([])
    fixture.setExecutionAllowed(true)

    let releaseModel!: () => void
    model.setHold(
      new Promise<void>((resolve) => {
        releaseModel = resolve
      })
    )
    const first = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-reauth-fresh' },
      body: JSON.stringify(body),
    })
    expect(first.status).toBe(202)
    const firstBody = (await first.json()) as { readonly acceptedRevision: number }
    await waitUntil(async () => model.requests.length === 1)
    const modelRequestsAfterFirst = fixture.calls.filter((call) => call.action === 'model.request').length
    const replay = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-reauth-fresh' },
      body: JSON.stringify(body),
    })
    expect(replay.status).toBe(202)
    expect((await replay.json()) as { readonly acceptedRevision: number }).toMatchObject({ acceptedRevision: firstBody.acceptedRevision })
    expect(model.requests).toHaveLength(1)
    expect(fixture.calls.filter((call) => call.action === 'model.request').length).toBe(modelRequestsAfterFirst)
    releaseModel()
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      const snapshot = (await response.json()) as { readonly run: { readonly status?: string } }
      return snapshot.run.status === 'completed'
    })
    expect(model.requests).toHaveLength(1)
  })

  it('rejects reauthorize without an idempotency key and preserves the strict legacy branch', async () => {
    const capset = await minimalCapset()
    const model = await startModelServer()
    const started = await startGovernedServer(env(prepareDatabase('strict'), model.url), {
      governanceHost: host(),
      signals: false,
      loadCapset: async () => capset,
      listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
    })
    startedServers.push(started)
    const address = started.address.replace(/\/$/, '')
    const created = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-reauth-no-key-create' },
      body: JSON.stringify({ input: 'no key' }),
    })
    const { runId } = (await created.json()) as { readonly runId: string }
    const missingKey = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ blockId: `blk_${'a'.repeat(32)}`, requestRevision: 1 }),
    })
    expect(missingKey.status).toBe(200)
    expect(await missingKey.json()).toEqual({ error: 11455, code: 'invalid_idempotency_key' })
  })
})
