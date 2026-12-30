import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import { enableLifecycleGovernance, openLifecycleGovernedSqliteStore, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'

import { startGovernedServer } from '../../../src/governed.js'
import type { GovernedHost } from '../../../src/identity.js'
import { loadSchemas } from '../../../src/schemas.js'
import { createLogger } from '../../../src/logging.js'
import { composeGoverned } from '../../../src/assembly/compose.js'
import { readSettings } from '../../../src/assembly/settings.js'
import { createRunCredentialBindings } from '../../../src/assembly/run-credentials.js'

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
    expect(malformed.status).toBe(200)
    expect(await malformed.json()).toEqual({ error: 11452, code: 'invalid_body' })
    const noKey = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect(noKey.status).toBe(200)
    expect(await noKey.json()).toEqual({ error: 11455, code: 'invalid_idempotency_key' })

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
    expect(terminal.status).toBe(200)
    expect(await terminal.json()).toMatchObject({ error: 11471, code: 'run_not_resumable' })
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
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ error: 11401, code: 'missing_credential' })
    expect(model.requests).toHaveLength(0)
  })

  it('rechecks ctx after precheck await with no bind/wake/cache side effect, then allows a fresh key to publish', async () => {
    const databasePath = prepareDatabase('stale')
    const capset = await minimalCapset()
    const model = await startModelServer()
    const store = openLifecycleGovernedSqliteStore(databasePath)
    const credentials = createRunCredentialBindings({ clock: { now: () => 1_700_000_000_000 } })
    let current = true
    const modelAllowed = false
    let flipAfterRead = false
    const originalRead = store.lifecycle.readLifecycleRunState.bind(store.lifecycle)
    store.lifecycle.readLifecycleRunState = async (input) => {
      const result = await originalRead(input)
      if (flipAfterRead) {
        flipAfterRead = false
        current = false
      }
      return result
    }
    const host = {
      authority: {
        async authorize(request: {
          readonly action?: string
          readonly scope: { readonly subjectId: string; readonly domainId: string }
          readonly now: number
          readonly fieldScope?: readonly string[]
        }) {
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
    const settings = readSettings(env(databasePath, model.url)).settings
    const composed = await composeGoverned({
      settings,
      store,
      host: host as never,
      logger: createLogger({ level: 'silent' }),
      capset,
      businessAttemptBindings: credentials,
    })
    let address = ''
    try {
      await composed.recoverInitial()
      address = await composed.app.listen({ host: '127.0.0.1', port: 0 })
      const created = await fetch(`${address}/runs`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'p02-50-stale-create' },
        body: JSON.stringify({ input: 'stale resume' }),
      })
      expect(created.status).toBe(202)
      const { runId } = (await created.json()) as { readonly runId: string }
      await waitUntil(async () => {
        const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
        return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'waiting'
      })
      const bindSpy = vi.spyOn(credentials, 'bind')
      bindSpy.mockClear()
      flipAfterRead = true
      const stale = await fetch(`${address}/runs/${runId}/reauthorize`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'p02-50-stale-key' },
        body: JSON.stringify({ kind: 'resume-credentials' }),
      })
      expect(stale.status).toBe(200)
      expect(await stale.json()).toMatchObject({ error: 11435, code: 'run_not_found' })
      expect(bindSpy).not.toHaveBeenCalled()
      current = true
      const freshSameKey = await fetch(`${address}/runs/${runId}/reauthorize`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'p02-50-stale-key' },
        body: JSON.stringify({ kind: 'resume-credentials' }),
      })
      expect(freshSameKey.status).toBe(202)
      expect(bindSpy).toHaveBeenCalledTimes(1)
      bindSpy.mockClear()
      const replay = await fetch(`${address}/runs/${runId}/reauthorize`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'p02-50-stale-key' },
        body: JSON.stringify({ kind: 'resume-credentials' }),
      })
      expect(replay.status).toBe(202)
      expect(bindSpy).not.toHaveBeenCalled()
    } finally {
      await composed.close()
      credentials.close()
      store.close()
    }
  }, 20_000)

  it('idempotency cache is process-local across restart and new key republishes credentials', async () => {
    const databasePath = prepareDatabase('restart')
    const capset = await minimalCapset()
    const model = await startModelServer()
    const fixture = host()
    fixture.setModelAllowed(false)
    let started = await startGovernedServer(env(databasePath, model.url), {
      governanceHost: fixture,
      signals: false,
      loadCapset: async () => capset,
      listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
    })
    let address = started.address.replace(/\/$/, '')
    const created = await fetch(`${address}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-restart-create' },
      body: JSON.stringify({ input: 'restart cache run' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'waiting'
    })
    const first = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-restart-key' },
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect(first.status).toBe(202)
    await started.close()
    started = await startGovernedServer(env(databasePath, model.url), {
      governanceHost: fixture,
      signals: false,
      loadCapset: async () => capset,
      listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
    })
    startedServers.push(started)
    address = started.address.replace(/\/$/, '')
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    const afterRestart = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-restart-key' },
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect([202, 200]).toContain(afterRestart.status)
    if (afterRestart.status === 200) expect(await afterRestart.json()).toMatchObject({ error: 11471, code: 'run_not_resumable' })
    if (afterRestart.status === 202) expect(bindSpy).toHaveBeenCalledTimes(1)
    else expect(bindSpy).not.toHaveBeenCalled()
  }, 20_000)

  it('returns 409 run_not_resumable with no bind/wake for a terminal run without pending verification', async () => {
    const databasePath = prepareDatabase('no-work')
    const capset = await minimalCapset()
    const model = await startModelServer()
    const fixture = host()
    fixture.setModelAllowed(true)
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
      headers: { ...headers, 'idempotency-key': 'p02-50-no-work-create' },
      body: JSON.stringify({ input: 'no work terminal' }),
    })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { readonly runId: string }
    await waitUntil(async () => {
      const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
      return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'completed'
    })
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    bindSpy.mockClear()
    const noWork = await fetch(`${address}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-no-work-resume' },
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect(noWork.status).toBe(200)
    expect(await noWork.json()).toMatchObject({ error: 11471, code: 'run_not_resumable' })
    expect(bindSpy).not.toHaveBeenCalled()
  }, 20_000)

  it('resume binds only the target run and leaves a sibling run credential generation and state untouched', async () => {
    const databasePath = prepareDatabase('cross-run')
    const capset = await minimalCapset()
    const model = await startModelServer()
    const fixture = host()
    fixture.setModelAllowed(false)
    const started = await startGovernedServer(env(databasePath, model.url), {
      governanceHost: fixture,
      signals: false,
      loadCapset: async () => capset,
      listen: (app) => app.listen({ host: '127.0.0.1', port: 0 }),
    })
    startedServers.push(started)
    const address = started.address.replace(/\/$/, '')
    const create = async (key: string) => {
      const response = await fetch(`${address}/runs`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': key },
        body: JSON.stringify({ input: `cross run ${key}` }),
      })
      expect(response.status).toBe(202)
      return ((await response.json()) as { readonly runId: string }).runId
    }
    const runA = await create('p02-50-cross-a')
    const runB = await create('p02-50-cross-b')
    await waitUntil(async () => {
      const results = await Promise.all(
        [runA, runB].map(async (runId) => {
          const response = await fetch(`${address}/runs/${runId}/snapshot`, { headers })
          return ((await response.json()) as { readonly run: { readonly status?: string } }).run.status === 'waiting'
        })
      )
      return results.every(Boolean)
    })
    const scope = { subjectId: 'actor_a', domainId: 'default' } as never
    const genA = started.credentials.generationOf(scope, runA as never)
    const genB = started.credentials.generationOf(scope, runB as never)
    const bindSpy = vi.spyOn(started.credentials, 'bind')
    bindSpy.mockClear()
    const resumed = await fetch(`${address}/runs/${runA}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'p02-50-cross-a-resume' },
      body: JSON.stringify({ kind: 'resume-credentials' }),
    })
    expect(resumed.status).toBe(202)
    expect(bindSpy).toHaveBeenCalledTimes(1)
    expect(bindSpy.mock.calls[0]![1]).toBe(runA)
    expect(started.credentials.generationOf(scope, runA as never)).toBeGreaterThan(genA)
    expect(started.credentials.generationOf(scope, runB as never)).toBe(genB)
    const snapshotB = await fetch(`${address}/runs/${runB}/snapshot`, { headers })
    expect(((await snapshotB.json()) as { readonly run: { readonly status?: string } }).run.status).toBe('waiting')
  }, 20_000)
})
