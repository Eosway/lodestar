import { mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolRegistry } from '@eosway/lodestar-capset'
import { enableGovernance, openGovernedSqliteStore, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'

import { createGovernanceAssembly, type GovernanceAssembly } from '../support/integration/governance-assembly.js'
import { createRuntimeHttpServer } from '../../src/http/runtime-routes.js'
import { createDevIdentityResolver, type GovernanceHost } from '../../src/identity.js'
import { WaitService } from '../../src/run/waits/wait-service.js'
import { openRuntimeStore } from '../../src/store/index.js'

const tempDirs: string[] = []
const assemblies: GovernanceAssembly[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-20-route-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(async () => {
  while (assemblies.length > 0) await assemblies.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const scope = { subjectId: 'actor_a', domainId: 'domain_a' }
const digest = (c: string) => c.repeat(64)
const authHeaders = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a' }

interface HostFixture {
  readonly host: GovernanceHost
  readonly calls: Array<{ action: string; target: string; purpose: string; fieldScope?: readonly string[] }>
  setPolicy(
    fn: (request: {
      action: string
      target: string
      purpose: string
      scope: typeof scope
      now: number
      fieldScope?: readonly string[]
    }) => { outcome: 'granted' | 'denied' | 'unverifiable'; fieldScope?: readonly string[]; validUntil?: number; scope?: typeof scope } | undefined
  ): void
  revoke(): void
  setIsCurrent(fn: () => boolean): void
  advance(ms: number): void
}

function makeHost(): HostFixture {
  let now = 1_700_000_000_000
  let revoked = false
  let isCurrentOverride: (() => boolean) | undefined
  const listeners = new Set<() => void>()
  const calls: HostFixture['calls'] = []
  let policy:
    | ((request: {
        action: string
        target: string
        purpose: string
        scope: typeof scope
        now: number
        fieldScope?: readonly string[]
      }) => { outcome: 'granted' | 'denied' | 'unverifiable'; fieldScope?: readonly string[]; validUntil?: number; scope?: typeof scope } | undefined)
    | undefined
  const host: GovernanceHost = {
    authority: {
      async authorize(request) {
        calls.push({ action: request.action, target: request.target, purpose: request.purpose, fieldScope: request.fieldScope })
        const custom = policy?.(request)
        if (custom !== undefined) {
          if (custom.outcome !== 'granted') return { outcome: custom.outcome, reason: 'policy' }
          return {
            outcome: 'granted',
            scope: custom.scope ?? request.scope,
            validUntil: custom.validUntil ?? request.now + 60_000,
            proofRef: 'proof',
            fieldScope: custom.fieldScope ?? request.fieldScope,
          }
        }
        return { outcome: 'granted', scope: request.scope, validUntil: request.now + 60_000, proofRef: 'proof', fieldScope: request.fieldScope }
      },
    },
    clock: { now: () => now },
    async resolveTrustedRequest(request: FastifyRequest) {
      const subject = request.headers['x-test-subject']
      const domain = request.headers['x-test-domain']
      if (typeof subject !== 'string' || subject.length === 0 || typeof domain !== 'string' || domain.length === 0) {
        return { kind: 'identity-error', code: 'missing_identity' }
      }
      return {
        kind: 'trusted',
        context: {
          scope: { subjectId: subject, domainId: domain },
          authorizationRef: `ref-${subject}`,
          isCurrent: () => (isCurrentOverride === undefined ? !revoked : isCurrentOverride()),
        },
      }
    },
    observeInvalidation(_input, listener) {
      if (revoked) listener()
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  return {
    host,
    calls,
    setPolicy: (fn) => {
      policy = fn
    },
    revoke: () => {
      revoked = true
      for (const listener of [...listeners]) listener()
    },
    setIsCurrent: (fn) => {
      isCurrentOverride = fn
    },
    advance: (ms) => {
      now += ms
    },
  }
}

async function seedWorld(prefix: string): Promise<{ path: string; conversationId: string; runId: string }> {
  const path = tempDbPath(prefix)
  openSqliteStore(path).close()
  enableGovernance(path)
  const store = openGovernedSqliteStore(path)
  const created = await store.admission.createConversation({ scope, commandId: 'seed-c', now: 1000, title: 'Seeded', requestDigest: digest('a') })
  if (!created.ok || created.value.kind !== 'committed') throw new Error('seed create failed')
  const conversationId = created.value.value.conversation.id
  const run = await store.admission.acceptRun({
    scope,
    commandId: 'seed-r',
    target: { kind: 'existing-conversation', conversationId },
    text: 'seed hello',
    request: { requestDigest: digest('b') },
    now: 1000,
  })
  if (!run.ok || run.value.kind !== 'committed') throw new Error('seed accept failed')
  const runId = run.value.value.run.id
  store.close()
  const db = new DatabaseSync(path)
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(
    `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, created_at, updated_at)
     VALUES ('op_input', '${runId}', 'actor_a', 'tool_input', 'business.query', 'R1', 'awaiting_input', 1, '{}', '2026-12-24T00:00:01.000Z', '2026-12-24T00:00:01.000Z')`
  )
  db.exec(
    `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, created_at, updated_at)
     VALUES ('op_approval', '${runId}', 'actor_a', 'tool_approval', 'business.command', 'R1', 'awaiting_approval', 1, '{}', '2026-12-24T00:00:02.000Z', '2026-12-24T00:00:02.000Z')`
  )
  db.exec(
    `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, form_json)
     VALUES ('wait_input', '${runId}', 'op_input', 'actor_a', 'input', 'open', 1, 'tool_input', 'business.query', 'R1', '2026-12-24T00:00:01.000Z', '2026-12-25T00:00:01.000Z', '{"missing":["x"],"fields":[]}')`
  )
  db.exec(
    `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, summary, args_redacted)
     VALUES ('wait_approval', '${runId}', 'op_approval', 'actor_a', 'approval', 'open', 1, 'tool_approval', 'business.command', 'R1', '2026-12-24T00:00:02.000Z', '2026-12-25T00:00:02.000Z', 'approve?', '{}')`
  )
  db.exec(
    `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, resolved_at, form_json)
     VALUES ('wait_closed', '${runId}', 'op_input', 'actor_a', 'input', 'submitted', 1, 'tool_input', 'business.query', 'R1', '2026-12-24T00:00:03.000Z', '2026-12-25T00:00:03.000Z', '2026-12-24T00:00:04.000Z', '{"missing":[],"fields":[]}')`
  )
  db.exec(`UPDATE runtime_runs SET status = 'waiting', last_event_seq = 2 WHERE id = '${runId}'`)
  db.exec(
    `INSERT INTO runtime_session_entries (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text)
     VALUES ('entry_2', '${conversationId}', 'actor_a', 2, 'user_input', '2026-12-24T00:00:05.000Z', '${runId}', 'second')`
  )
  const oldConv = `old_${prefix}`
  db.exec(
    `INSERT INTO runtime_conversations (id, actor_id, created_at, title, origin) VALUES ('${oldConv}', 'actor_a', '2026-12-24T00:00:00.000Z', 'Old', 'product')`
  )
  db.close()
  return { path, conversationId, runId }
}

async function start(path: string, host: HostFixture): Promise<{ assembly: GovernanceAssembly; base: string }> {
  const assembly = createGovernanceAssembly({ dbPath: path, host: host.host })
  assemblies.push(assembly)
  const base = (await assembly.app.listen({ host: '127.0.0.1', port: 0 })).replace(/\/$/, '')
  return { assembly, base }
}

describe('P02-20 governed TCP routes, scope, projection and precheck gates', () => {
  it('serves conversation list/detail/entries/rename/archive with exact no-cursor shapes, counts and activeRunId', async () => {
    const world = await seedWorld('conv')
    const hs = makeHost()
    const { base } = await start(world.path, hs)
    const list = await fetch(`${base}/conversations?limit=1`, { headers: authHeaders })
    expect(list.status).toBe(200)
    const listBody = (await list.json()) as { items: Array<Record<string, unknown>>; cursor?: unknown; hasMore?: unknown }
    expect(Object.keys(listBody)).toEqual(['items'])
    expect(listBody.items).toHaveLength(1)
    expect(listBody.items[0]).toMatchObject({
      id: world.conversationId,
      title: 'Seeded',
      pendingApprovalCount: 1,
      pendingInputCount: 1,
      pendingWaitCount: 2,
    })
    expect(listBody.items[0]?.cursor).toBeUndefined()
    const detail = await fetch(`${base}/conversations/${world.conversationId}`, { headers: authHeaders })
    expect(detail.status).toBe(200)
    const detailBody = (await detail.json()) as { conversation: Record<string, unknown> }
    expect(detailBody.conversation).toMatchObject({ id: world.conversationId, pendingWaitCount: 2, activeRunId: world.runId })
    const hidden = await fetch(`${base}/conversations/old_conv`, { headers: authHeaders })
    expect(hidden.status).toBe(200)
    await expect(hidden.json()).resolves.toEqual({ error: 11436, code: 'conversation_not_found' })
    const cross = await fetch(`${base}/conversations/${world.conversationId}`, { headers: { 'x-test-subject': 'actor_a', 'x-test-domain': 'other' } })
    expect(cross.status).toBe(200)
    await expect(cross.json()).resolves.toEqual({ error: 11436, code: 'conversation_not_found' })
    const page1 = await fetch(`${base}/conversations/${world.conversationId}/entries?limit=1`, { headers: authHeaders })
    expect(page1.status).toBe(200)
    const p1 = (await page1.json()) as { entries: Array<Record<string, unknown>>; nextAfterSeq: number | null }
    expect(p1.entries).toHaveLength(1)
    expect(p1.entries[0]).toMatchObject({ kind: 'user_input', text: 'seed hello', seq: 1 })
    expect(p1.nextAfterSeq).toBe(1)
    const page2 = await fetch(`${base}/conversations/${world.conversationId}/entries?afterSeq=1&limit=1`, { headers: authHeaders })
    const p2 = (await page2.json()) as { entries: Array<Record<string, unknown>>; nextAfterSeq: number | null }
    expect(p2.entries[0]).toMatchObject({ seq: 2, text: 'second' })
    expect(p2.nextAfterSeq).toBeNull()
    const empty = await fetch(`${base}/conversations/${world.conversationId}/entries?afterSeq=99&limit=1`, { headers: authHeaders })
    await expect(empty.json()).resolves.toEqual({ entries: [], nextAfterSeq: null })
    const busy = await fetch(`${base}/conversations/${world.conversationId}`, {
      method: 'PATCH',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    })
    expect(busy.status).toBe(200)
    await expect(busy.json()).resolves.toEqual({ error: 11478, code: 'conversation_busy' })
    const renamed = await fetch(`${base}/conversations/${world.conversationId}`, {
      method: 'PATCH',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ title: ' Renamed ' }),
    })
    expect(renamed.status).toBe(200)
    await expect(renamed.json()).resolves.toEqual({ conversationId: world.conversationId, title: 'Renamed' })
    const created = await fetch(`${base}/conversations`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'No run' }),
    })
    expect(created.status).toBe(201)
    const createdBody = (await created.json()) as { conversationId: string }
    const archived = await fetch(`${base}/conversations/${createdBody.conversationId}`, {
      method: 'PATCH',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    })
    expect(archived.status).toBe(200)
    const archivedBody = (await archived.json()) as { conversationId: string; archivedAt?: string }
    expect(archivedBody.conversationId).toBe(createdBody.conversationId)
    expect(typeof archivedBody.archivedAt).toBe('string')
  })

  it('serves run detail/snapshot/waits from one scoped source and hides foreign/missing identically', async () => {
    const world = await seedWorld('run')
    const hs = makeHost()
    const { base } = await start(world.path, hs)
    const detail = await fetch(`${base}/runs/${world.runId}`, { headers: authHeaders })
    expect(detail.status).toBe(200)
    await expect(detail.json()).resolves.toMatchObject({
      id: world.runId,
      conversationId: world.conversationId,
      actorId: 'actor_a',
      status: 'waiting',
      waitingCount: 2,
      lastEventSeq: 2,
    })
    const snapshot = await fetch(`${base}/runs/${world.runId}/snapshot`, { headers: authHeaders })
    expect(snapshot.status).toBe(200)
    const snap = (await snapshot.json()) as { run: Record<string, unknown>; waits: unknown[]; operations: unknown[]; lastEventSeq: number }
    expect(snap.run.waitingCount).toBe(2)
    expect(snap.waits).toHaveLength(3)
    expect(snap.operations).toHaveLength(2)
    expect(snap.lastEventSeq).toBe(2)
    const waits = await fetch(`${base}/runs/${world.runId}/waits`, { headers: authHeaders })
    expect(waits.status).toBe(200)
    await expect(waits.json()).resolves.toMatchObject({ lastEventSeq: 2, waits: expect.any(Array) })
    const missing = await fetch(`${base}/runs/run_missing`, { headers: authHeaders })
    const foreign = await fetch(`${base}/runs/${world.runId}`, { headers: { 'x-test-subject': 'actor_a', 'x-test-domain': 'other' } })
    expect(missing.status).toBe(200)
    expect(foreign.status).toBe(200)
    await expect(missing.json()).resolves.toEqual({ error: 11435, code: 'run_not_found' })
    await expect(foreign.json()).resolves.toEqual({ error: 11435, code: 'run_not_found' })
  })

  it('closes Run/Wait/cancel advancement at the 20 gate after complete precheck, with no writes', async () => {
    const world = await seedWorld('gate')
    const hs = makeHost()
    const { base } = await start(world.path, hs)
    const before = await (await fetch(`${base}/conversations`, { headers: authHeaders })).json()
    const submitExisting = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json', 'idempotency-key': 'key-1' },
      body: JSON.stringify({ input: 'hello', conversationId: world.conversationId }),
    })
    expect(submitExisting.status).toBe(200)
    await expect(submitExisting.json()).resolves.toEqual({ error: 11500, code: 'INTERNAL', message: 'internal error' })
    const submitNew = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'new' }),
    })
    expect(submitNew.status).toBe(200)
    const after = await (await fetch(`${base}/conversations`, { headers: authHeaders })).json()
    expect(after).toEqual(before)
    const missingKey = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'hello', conversationId: world.conversationId }),
    })
    expect(missingKey.status).toBe(200)
    await expect(missingKey.json()).resolves.toEqual({ error: 11455, code: 'invalid_idempotency_key' })
    const waitInput = await fetch(`${base}/runs/${world.runId}/waits/wait_input/input`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ inputVersion: 1, values: { x: 'y' } }),
    })
    expect(waitInput.status).toBe(200)
    const waitDecision = await fetch(`${base}/runs/${world.runId}/waits/wait_approval/decision`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' }),
    })
    expect(waitDecision.status).toBe(200)
    const cancel = await fetch(`${base}/runs/${world.runId}/cancel`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(cancel.status).toBe(200)
    const missingRunCancel = await fetch(`${base}/runs/run_missing/cancel`, { method: 'POST', headers: authHeaders })
    expect(missingRunCancel.status).toBe(200)
    await expect(missingRunCancel.json()).resolves.toEqual({ error: 11435, code: 'run_not_found' })
    const invalidDecision = await fetch(`${base}/runs/${world.runId}/waits/wait_approval/decision`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'maybe' }),
    })
    expect(invalidDecision.status).toBe(200)
    await expect(invalidDecision.json()).resolves.toEqual({ error: 11454, code: 'invalid_decision' })
  })

  it('authorizes capabilities, reports malformed JSON credential/ownership order, and maps missing field proofs to 404', async () => {
    const world = await seedWorld('auth')
    const hs = makeHost()
    const { base } = await start(world.path, hs)
    const caps = await fetch(`${base}/capabilities`, { headers: authHeaders })
    expect(caps.status).toBe(200)
    await expect(caps.json()).resolves.toEqual({ tools: [] })
    const badJsonNoIdentity = await fetch(`${base}/conversations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    expect(badJsonNoIdentity.status).toBe(200)
    await expect(badJsonNoIdentity.json()).resolves.toEqual({ error: 11432, code: 'missing_identity' })
    const badJson = await fetch(`${base}/conversations`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: '{',
    })
    expect(badJson.status).toBe(200)
    await expect(badJson.json()).resolves.toEqual({ error: 11452, code: 'invalid_body' })
    const tooLarge = await fetch(`${base}/conversations`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x'.repeat(1024 * 1024) }),
    })
    expect(tooLarge.status).toBe(200)
    expect(tooLarge.headers.get('cache-control')).toBe('no-store')
    await expect(tooLarge.json()).resolves.toEqual({ error: 11413, code: 'routes_too_large' })
    const patchHiddenBadJson = await fetch(`${base}/conversations/old_conv`, {
      method: 'PATCH',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: '{',
    })
    expect(patchHiddenBadJson.status).toBe(200)
    await expect(patchHiddenBadJson.json()).resolves.toEqual({ error: 11436, code: 'conversation_not_found' })
    hs.setPolicy((request) => {
      if (request.action === 'conversation.detail') return { outcome: 'granted', fieldScope: (request.fieldScope ?? []).slice(1) }
      if (request.action === 'capability.list') return { outcome: 'denied' }
      return undefined
    })
    const missingField = await fetch(`${base}/conversations/${world.conversationId}`, { headers: authHeaders })
    expect(missingField.status).toBe(200)
    await expect(missingField.json()).resolves.toEqual({ error: 11436, code: 'conversation_not_found' })
    const deniedCaps = await fetch(`${base}/capabilities`, { headers: authHeaders })
    expect(deniedCaps.status).toBe(200)
    await expect(deniedCaps.json()).resolves.toEqual({ error: 11404, code: 'not_found' })
    const audit = hs.calls.find((call) => call.action === 'conversation.detail')
    expect(audit?.fieldScope).toEqual(expect.arrayContaining(['detail.conversation', 'conversation.activeRunId', 'conversation.pendingWaitCount']))
  })

  it('matches shared route, malformed-input, duplicate-key and cursor rules across ordinary and governed TCP servers', async () => {
    const world = await seedWorld('parity')
    const hs = makeHost()
    const { base: governedBase } = await start(world.path, hs)
    const ordPath = tempDbPath('parity-ord')
    openSqliteStore(ordPath).close()
    const raw = new DatabaseSync(ordPath)
    raw.exec(
      `INSERT INTO runtime_conversations (id, actor_id, created_at, title, origin)
       VALUES ('conv_ord', 'actor_a', '2026-12-24T00:00:00.000Z', 'Ordinary', 'product')`
    )
    raw.exec(
      `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, created_at, updated_at)
       VALUES ('run_ord', 'conv_ord', 'actor_a', 'waiting', 0, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`
    )
    raw.close()
    const ordStore = openRuntimeStore(ordPath, { lock: false })
    const waits = new WaitService({
      store: ordStore,
      registry: new ToolRegistry(),
      coordinator: {
        submit: () => {
          throw new Error('unused')
        },
        submitIdempotent: () => {
          throw new Error('unused')
        },
        resumeRun: async () => {},
        recover: async () => {},
      } as unknown as ConstructorParameters<typeof WaitService>[0]['coordinator'],
    })
    const ordinary = createRuntimeHttpServer({
      identity: createDevIdentityResolver({ id: 'actor_a', name: 'Actor A', permissions: ['alarm:read', 'alarm:write'], authorization: 'Bearer test' }),
      store: ordStore,
      waits,
      pollMs: 5,
      heartbeatMs: 1000,
    })
    const ordinaryBase = (await ordinary.listen({ host: '127.0.0.1', port: 0 })).replace(/\/$/, '')
    const json = { ...authHeaders, authorization: 'Bearer test', 'content-type': 'application/json' }
    const pair = async (
      path: string,
      init: RequestInit,
      governedPath = path,
      ordinaryPath = path
    ): Promise<{ ordinary: { status: number; body: unknown }; governed: { status: number; body: unknown } }> => {
      const [o, g] = await Promise.all([fetch(`${ordinaryBase}${ordinaryPath}`, init), fetch(`${governedBase}${governedPath}`, init)])
      return { ordinary: { status: o.status, body: await o.json() }, governed: { status: g.status, body: await g.json() } }
    }
    const rawDuplicate = (base: string): Promise<{ status: number; body: unknown }> =>
      new Promise((resolve, reject) => {
        const url = new URL(base)
        const payload = JSON.stringify({ input: 'hi' })
        const req = httpRequest(
          {
            hostname: url.hostname,
            port: Number(url.port),
            path: '/runs',
            method: 'POST',
            headers: {
              ...json,
              'content-length': Buffer.byteLength(payload),
              'idempotency-key': ['dup-a', 'dup-b'],
            },
          },
          (res) => {
            let text = ''
            res.on('data', (chunk) => (text += String(chunk)))
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as unknown }))
          }
        )
        req.on('error', reject)
        req.end(payload)
      })
    try {
      const missingRoute = await pair('/missing', { headers: json })
      expect(missingRoute.ordinary).toEqual({ status: 404, body: { error: 'not_found' } })
      expect(missingRoute.governed).toEqual({ status: 200, body: { error: 11404, code: 'not_found' } })

      const malformed = await pair('/conversations', { method: 'POST', headers: json, body: '{' })
      expect(malformed.ordinary).toEqual({ status: 400, body: { error: 'invalid_body' } })
      expect(malformed.governed).toEqual({ status: 200, body: { error: 11452, code: 'invalid_body' } })

      const governedNoIdentity = await fetch(`${governedBase}/conversations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      })
      expect(governedNoIdentity.status).toBe(200)
      await expect(governedNoIdentity.json()).resolves.toEqual({ error: 11432, code: 'missing_identity' })
      const ordinaryNoIdentity = await fetch(`${ordinaryBase}/conversations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      })
      expect(ordinaryNoIdentity.status).toBe(400)
      await expect(ordinaryNoIdentity.json()).resolves.toEqual({ error: 'invalid_body' })

      for (const [path, method] of [
        ['/conversations/missing', 'PATCH'],
        ['/runs/missing/cancel', 'POST'],
      ] as const) {
        const result = await pair(path, { method, headers: json, body: '{' })
        const expected = path.startsWith('/runs/') ? { error: 11435, code: 'run_not_found' } : { error: 11436, code: 'conversation_not_found' }
        expect(result.ordinary).toEqual({ status: 404, body: { error: expected.code } })
        expect(result.governed.body).toEqual(expected)
        expect(result.governed.status).toBe(200)
      }
      const ordinaryWaitMissing = await fetch(`${ordinaryBase}/runs/run_ord/waits/w_missing/input`, {
        method: 'POST',
        headers: json,
        body: '{',
      })
      const governedWaitMissing = await fetch(`${governedBase}/runs/${world.runId}/waits/w_missing/input`, {
        method: 'POST',
        headers: json,
        body: '{',
      })
      expect(ordinaryWaitMissing.status).toBe(404)
      await expect(ordinaryWaitMissing.json()).resolves.toEqual({ error: 'wait_not_found' })
      expect(governedWaitMissing.status).toBe(200)
      await expect(governedWaitMissing.json()).resolves.toEqual({ error: 11437, code: 'wait_not_found' })

      expect(await rawDuplicate(ordinaryBase)).toEqual({ status: 400, body: { error: 'invalid_idempotency_key' } })
      expect(await rawDuplicate(governedBase)).toEqual({ status: 200, body: { error: 11455, code: 'invalid_idempotency_key' } })

      const entriesBadAfter = await pair('/conversations/missing/entries?afterSeq=bad', { headers: json })
      expect(entriesBadAfter.ordinary).toEqual({ status: 404, body: { error: 'conversation_not_found' } })
      expect(entriesBadAfter.governed).toEqual({ status: 200, body: { error: 11436, code: 'conversation_not_found' } })
      const ordinaryEntries = await fetch(`${ordinaryBase}/conversations/conv_ord/entries?afterSeq=bad`, { headers: json })
      const governedEntries = await fetch(`${governedBase}/conversations/${world.conversationId}/entries?afterSeq=bad`, {
        headers: json,
      })
      expect(ordinaryEntries.status).toBe(400)
      await expect(ordinaryEntries.json()).resolves.toEqual({ error: 'invalid_after_seq' })
      expect(governedEntries.status).toBe(200)
      await expect(governedEntries.json()).resolves.toEqual({ error: 11458, code: 'invalid_after_seq' })
      const ordinaryLimit = await fetch(`${ordinaryBase}/conversations/conv_ord/entries?limit=0`, { headers: json })
      const governedLimit = await fetch(`${governedBase}/conversations/${world.conversationId}/entries?limit=0`, {
        headers: json,
      })
      expect(ordinaryLimit.status).toBe(400)
      await expect(ordinaryLimit.json()).resolves.toEqual({ error: 'invalid_limit' })
      expect(governedLimit.status).toBe(200)
      await expect(governedLimit.json()).resolves.toEqual({ error: 11456, code: 'invalid_limit' })

      const sseMissing = await pair('/runs/run_missing/events?after=bad', { headers: json })
      expect(sseMissing.ordinary).toEqual({ status: 404, body: { error: 'run_not_found' } })
      expect(sseMissing.governed).toEqual({ status: 200, body: { error: 11435, code: 'run_not_found' } })
      const ordinarySseBadAfter = await fetch(`${ordinaryBase}/runs/run_ord/events?after=bad`, { headers: json })
      const governedSseBadAfter = await fetch(`${governedBase}/runs/${world.runId}/events?after=bad`, { headers: json })
      expect(ordinarySseBadAfter.status).toBe(400)
      await expect(ordinarySseBadAfter.json()).resolves.toEqual({ error: 'invalid_after' })
      expect(governedSseBadAfter.status).toBe(200)
      await expect(governedSseBadAfter.json()).resolves.toEqual({ error: 11457, code: 'invalid_after' })

      const ordinaryWaitDecision = await fetch(`${ordinaryBase}/runs/run_ord/waits/w_missing/decision`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ decision: 'approve' }),
      })
      const governedWaitDecision = await fetch(`${governedBase}/runs/${world.runId}/waits/w_missing/decision`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(ordinaryWaitDecision.status).toBe(404)
      await expect(ordinaryWaitDecision.json()).resolves.toEqual({ error: 'wait_not_found' })
      expect(governedWaitDecision.status).toBe(200)
      await expect(governedWaitDecision.json()).resolves.toEqual({ error: 11437, code: 'wait_not_found' })
    } finally {
      await ordinary.close()
      ;(ordStore as unknown as { close?: () => void }).close?.()
    }
  })

  it('safely rejects without body on a final send check when isCurrent throws', async () => {
    const world = await seedWorld('current-final')
    const hs = makeHost()
    let calls = 0
    hs.setIsCurrent(() => {
      calls += 1
      if (calls >= 4) throw new Error('isCurrent final boom')
      return true
    })
    const { base } = await start(world.path, hs)
    const response = await fetch(`${base}/capabilities`, { headers: authHeaders })
    expect(calls).toBe(4)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ error: 11404, code: 'not_found' })
    const after = await fetch(`${base}/capabilities`, { headers: authHeaders })
    expect(calls).toBeGreaterThan(4)
    expect(after.status).toBe(200)
    await expect(after.json()).resolves.toEqual({ error: 11404, code: 'not_found' })
  })

  it('maps Invisible Run Wait input/decision to run_not_found and invisible Wait under a visible Run to wait_not_found', async () => {
    const world = await seedWorld('wait-404')
    const foreignStore = openGovernedSqliteStore(world.path)
    const foreign = await foreignStore.admission.acceptRun({
      scope: { subjectId: 'actor_b', domainId: 'domain_b' },
      commandId: 'foreign-r',
      target: { kind: 'new-conversation', title: 'Foreign' },
      text: 'foreign',
      request: { requestDigest: digest('f') },
      now: 1000,
    })
    if (!foreign.ok || foreign.value.kind !== 'committed') throw new Error('foreign seed failed')
    const foreignRunId = foreign.value.value.run.id
    foreignStore.close()
    const raw = new DatabaseSync(world.path)
    raw.exec('PRAGMA foreign_keys = ON')
    raw.exec(
      `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, created_at, updated_at)
       VALUES ('op_hidden_wait', '${world.runId}', 'actor_b', 'tool_input', 'business.query', 'R1', 'awaiting_input', 1, '{}', '2026-12-24T00:00:06.000Z', '2026-12-24T00:00:06.000Z')`
    )
    raw.exec(
      `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, form_json)
       VALUES ('wait_hidden', '${world.runId}', 'op_hidden_wait', 'actor_b', 'input', 'open', 1, 'tool_input', 'business.query', 'R1', '2026-12-24T00:00:06.000Z', '2026-12-25T00:00:06.000Z', '{"missing":[],"fields":[]}')`
    )
    raw.close()

    const hs = makeHost()
    const { base } = await start(world.path, hs)
    const post = async (
      runId: string,
      waitId: string,
      kind: 'input' | 'decision',
      mode: 'normal' | 'malformed'
    ): Promise<{ status: number; body: unknown }> => {
      const body =
        mode === 'malformed' ? '{' : kind === 'input' ? JSON.stringify({ inputVersion: 1, values: { x: '1' } }) : JSON.stringify({ decision: 'approve' })
      const response = await fetch(`${base}/runs/${runId}/waits/${waitId}/${kind}`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body,
      })
      return { status: response.status, body: await response.json() }
    }

    for (const runId of ['run_missing', foreignRunId]) {
      for (const kind of ['input', 'decision'] as const) {
        for (const mode of ['normal', 'malformed'] as const) {
          await expect(post(runId, 'w_missing', kind, mode)).resolves.toEqual({ status: 200, body: { error: 11435, code: 'run_not_found' } })
        }
      }
    }
    for (const waitId of ['w_missing', 'wait_hidden']) {
      for (const kind of ['input', 'decision'] as const) {
        for (const mode of ['normal', 'malformed'] as const) {
          await expect(post(world.runId, waitId, kind, mode)).resolves.toEqual({ status: 200, body: { error: 11437, code: 'wait_not_found' } })
        }
      }
    }

    await expect(post(world.runId, 'wait_input', 'input', 'normal')).resolves.toEqual({
      status: 200,
      body: { error: 11500, code: 'INTERNAL', message: 'internal error' },
    })
    await expect(post(world.runId, 'wait_input', 'input', 'malformed')).resolves.toEqual({
      status: 200,
      body: { error: 11453, code: 'invalid_wait_input' },
    })
    await expect(post(world.runId, 'wait_approval', 'decision', 'normal')).resolves.toEqual({
      status: 200,
      body: { error: 11500, code: 'INTERNAL', message: 'internal error' },
    })
    await expect(post(world.runId, 'wait_approval', 'decision', 'malformed')).resolves.toEqual({
      status: 200,
      body: { error: 11454, code: 'invalid_decision' },
    })
  })

  it('classifies Wait failures by the current parent Run proof across normal and malformed TCP requests', async () => {
    const world = await seedWorld('wait-dynamic')
    const hs = makeHost()
    const { base } = await start(world.path, hs)
    const post = async (waitId: string, kind: 'input' | 'decision', mode: 'normal' | 'malformed'): Promise<{ status: number; body: unknown }> => {
      const body =
        mode === 'malformed' ? '{' : kind === 'input' ? JSON.stringify({ inputVersion: 1, values: { x: '1' } }) : JSON.stringify({ decision: 'approve' })
      const response = await fetch(`${base}/runs/${world.runId}/waits/${waitId}/${kind}`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body,
      })
      return { status: response.status, body: await response.json() }
    }
    const failCurrent = (failed: (call: number) => boolean, throwOnFailure: boolean): void => {
      let call = 0
      hs.setIsCurrent(() => {
        call += 1
        if (failed(call)) {
          if (throwOnFailure) throw new Error('isCurrent boom')
          return false
        }
        return true
      })
    }

    for (const kind of ['input', 'decision'] as const) {
      const waitId = kind === 'input' ? 'wait_input' : 'wait_approval'
      for (const mode of ['normal', 'malformed'] as const) {
        for (const throws of [false, true]) {
          for (const failAt of [4, 5]) {
            failCurrent((call) => call === failAt, throws)
            await expect(post(waitId, kind, mode)).resolves.toEqual({ status: 200, body: { error: 11435, code: 'run_not_found' } })
          }
          failCurrent((call) => call >= 7, throws)
          await expect(post(waitId, kind, mode)).resolves.toEqual({ status: 200, body: { error: 11435, code: 'run_not_found' } })
          failCurrent((call) => call === 5, throws)
          await expect(post('w_missing', kind, mode)).resolves.toEqual({ status: 200, body: { error: 11435, code: 'run_not_found' } })
        }
      }
    }

    hs.setIsCurrent(() => true)
    hs.setPolicy((request) => {
      if (request.action === 'wait.input' || request.action === 'wait.decision') hs.advance(120_000)
      return undefined
    })
    for (const kind of ['input', 'decision'] as const) {
      const waitId = kind === 'input' ? 'wait_input' : 'wait_approval'
      for (const mode of ['normal', 'malformed'] as const) {
        await expect(post(waitId, kind, mode)).resolves.toEqual({ status: 200, body: { error: 11435, code: 'run_not_found' } })
      }
    }

    hs.setPolicy((request) => {
      if (request.action === 'wait.input' || request.action === 'wait.decision') {
        return { outcome: 'granted', validUntil: request.now + 5 }
      }
      return undefined
    })
    for (const kind of ['input', 'decision'] as const) {
      const waitId = kind === 'input' ? 'wait_input' : 'wait_approval'
      for (const mode of ['normal', 'malformed'] as const) {
        let call = 0
        hs.setIsCurrent(() => {
          call += 1
          if (call === 5) hs.advance(10)
          return true
        })
        await expect(post(waitId, kind, mode)).resolves.toEqual({ status: 200, body: { error: 11437, code: 'wait_not_found' } })
      }
    }
  })
})
