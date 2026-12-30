import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import { createGovernanceAssembly, type GovernanceAssembly } from '../../support/integration/governance-assembly.js'
import { compose } from '../../support/integration/legacy-assembly/compose.js'
import type { GovernanceHost } from '../../../src/identity.js'
import { enableGovernance, openGovernedSqliteStore, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'

const tempDirs: string[] = []
const assemblies: GovernanceAssembly[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-20-server-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(async () => {
  while (assemblies.length > 0) await assemblies.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function makeHost(): { host: GovernanceHost; revoke: () => void; calls: Array<Record<string, unknown>> } {
  const now = 1_700_000_000_000
  let revoked = false
  const listeners = new Set<() => void>()
  const calls: Array<Record<string, unknown>> = []
  const host: GovernanceHost = {
    authority: {
      async authorize(request) {
        calls.push({ action: request.action, purpose: request.purpose, target: request.target })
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
        context: { scope: { subjectId: subject, domainId: domain }, authorizationRef: `ref-${subject}`, isCurrent: () => !revoked },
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
    revoke: () => {
      revoked = true
      for (const listener of [...listeners]) listener()
    },
  }
}

function prepareGoverned(prefix: string): string {
  const path = tempDbPath(prefix)
  const base = openSqliteStore(path)
  base.close()
  enableGovernance(path)
  return path
}

async function listen(assembly: GovernanceAssembly): Promise<string> {
  const address = await assembly.app.listen({ host: '127.0.0.1', port: 0 })
  return address.replace(/\/$/, '')
}

describe('P02-20 governance assembly and open boundaries', () => {
  it('opens only governed file, owns close/lock responsibility and rejects missing/bad/locked inputs', async () => {
    expect(() => createGovernanceAssembly({ dbPath: join(tmpdir(), 'missing-p02-20.db'), host: makeHost().host })).toThrow()
    const path = tempDbPath('ordinary')
    openSqliteStore(path).close()
    expect(() => createGovernanceAssembly({ dbPath: path, host: makeHost().host })).toThrow()
    const governedPath = prepareGoverned('assembly')
    expect(existsSync(`${governedPath}.lock`)).toBe(false)
    const assembly = createGovernanceAssembly({ dbPath: governedPath, host: makeHost().host })
    assemblies.push(assembly)
    expect(existsSync(`${governedPath}.lock`)).toBe(true)
    expect(() => openGovernedSqliteStore(governedPath)).toThrow()
    await assembly.close()
    assemblies.pop()
    expect(existsSync(`${governedPath}.lock`)).toBe(false)
    const reopened = openGovernedSqliteStore(governedPath)
    reopened.close()
  })

  it('ordinary compose refuses a governance handle before doing ordinary work', async () => {
    const governedLike = { access: {}, admission: {}, subscribeRunCommits: () => () => {} }
    await expect(
      compose({
        store: governedLike as never,
        settings: {} as never,
        capset: {} as never,
        logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
      })
    ).rejects.toThrow('ordinary compose refuses a governance handle')
  })

  it('serves real TCP governed requests through named capabilities with trusted host identity and zero ordinary store access', async () => {
    const path = prepareGoverned('tcp')
    const hs = makeHost()
    const assembly = createGovernanceAssembly({ dbPath: path, host: hs.host })
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/conversations`, { method: 'POST', headers, body: JSON.stringify({ title: ' HTTP ' }) })
    if (created.status !== 201) throw new Error(`create failed ${created.status} ${await created.clone().text()}`)
    expect(created.status).toBe(201)
    const body = (await created.json()) as { conversationId: string; title: string; createdAt: string }
    expect(body.title).toBe('HTTP')
    expect(body.conversationId.length).toBeGreaterThan(0)
    const list = await fetch(`${base}/conversations`, { headers })
    expect(list.status).toBe(200)
    await expect(list.json()).resolves.toEqual({ items: [expect.objectContaining({ id: body.conversationId, title: 'HTTP', pendingWaitCount: 0 })] })
    const caps = await fetch(`${base}/capabilities`, { headers })
    expect(caps.status).toBe(200)
    await expect(caps.json()).resolves.toEqual({ tools: [] })
    const unauth = await fetch(`${base}/conversations`)
    expect(unauth.status).toBe(200)
    await expect(unauth.json()).resolves.toEqual({ error: 11432, code: 'missing_identity' })
    // Fake ordinary identity headers must not change trusted subject/domain or create persisted actors.
    const spoofHeaders = { ...headers, 'x-lodestar-user': '{"id":"mallory","name":"Mallory"}' }
    const spoof = await fetch(`${base}/conversations`, { method: 'POST', headers: spoofHeaders, body: JSON.stringify({ title: 'Spoof' }) })
    expect(spoof.status).toBe(201)
    const spoofBody = (await spoof.json()) as { conversationId: string }
    const detail = await fetch(`${base}/conversations/${spoofBody.conversationId}`, { headers: { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a' } })
    expect(detail.status).toBe(200)
    const otherDomain = await fetch(`${base}/conversations/${spoofBody.conversationId}`, {
      headers: { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_b' },
    })
    expect(otherDomain.status).toBe(200)
    await expect(otherDomain.json()).resolves.toEqual({ error: 11436, code: 'conversation_not_found' })
    await assembly.close()
    assemblies.pop()
    const raw = new (await import('node:sqlite')).DatabaseSync(path)
    const actors = raw.prepare('SELECT actor_id, origin FROM runtime_conversations ORDER BY title').all()
    expect(actors).toEqual([
      { actor_id: 'actor_a', origin: 'product' },
      { actor_id: 'actor_a', origin: 'product' },
    ])
    raw.close()
  })
})
