import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import { enableGovernance, openGovernedSqliteStore, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'

import { createGovernanceAssembly, type GovernanceAssembly } from '../support/integration/governance-assembly.js'
import { serializeTransientEvent } from '../../src/run/delta-bus.js'
import { GovernedEventDelivery, GovernedStreamQueue } from '../../src/http/event-delivery.js'
import type { GovernanceHost } from '../../src/identity.js'

const tempDirs: string[] = []
const assemblies: GovernanceAssembly[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-20-stream-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(async () => {
  while (assemblies.length > 0) await assemblies.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const scope = { subjectId: 'actor_a', domainId: 'domain_a' }
const authHeaders = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a' }
const digest = (c: string) => c.repeat(64)

interface StreamHost {
  readonly host: GovernanceHost
  revoke(): void
  hang(action: string, enabled: boolean): void
  hangAfter(action: string, callNumber: number): void
  dropField(field: string | undefined): void
  setValidUntilOffset(ms: number): void
  advance(ms: number): void
  readonly calls: Array<{ action: string; fieldScope?: readonly string[] }>
}

function makeHost(): StreamHost {
  let now = 1_700_000_000_000
  let revoked = false
  let validUntilOffset = 60_000
  let droppedField: string | undefined
  const listeners = new Set<() => void>()
  const calls: Array<{ action: string; fieldScope?: readonly string[] }> = []
  const hanging = new Set<string>()
  const hangAfter = new Map<string, number>()
  const actionCounts = new Map<string, number>()
  const host: GovernanceHost = {
    authority: {
      async authorize(request) {
        calls.push({ action: request.action, fieldScope: request.fieldScope })
        const callNumber = (actionCounts.get(request.action) ?? 0) + 1
        actionCounts.set(request.action, callNumber)
        const hangingFrom = hangAfter.get(request.action)
        if (hanging.has(request.action) || (hangingFrom !== undefined && callNumber >= hangingFrom)) return await new Promise(() => {})
        return {
          outcome: 'granted',
          scope: request.scope,
          validUntil: request.now + validUntilOffset,
          proofRef: 'proof',
          fieldScope: droppedField === undefined ? request.fieldScope : (request.fieldScope ?? []).filter((field) => field !== droppedField),
        }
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
    hang: (action, enabled) => {
      if (enabled) {
        hanging.add(action)
      } else {
        hanging.delete(action)
        hangAfter.delete(action)
      }
    },
    hangAfter: (action, callNumber) => {
      hangAfter.set(action, callNumber)
    },
    dropField: (field) => {
      droppedField = field
    },
    setValidUntilOffset: (ms) => {
      validUntilOffset = ms
    },
    advance: (ms) => {
      now += ms
    },
  }
}

async function seed(prefix: string): Promise<{ path: string; conversationId: string; runId: string }> {
  const path = tempDbPath(prefix)
  openSqliteStore(path).close()
  enableGovernance(path)
  const store = openGovernedSqliteStore(path)
  const run = await store.admission.acceptRun({
    scope,
    commandId: 'stream-run',
    target: { kind: 'new-conversation', title: 'Stream' },
    text: 'stream input',
    request: { requestDigest: digest('b') },
    now: 1000,
  })
  if (!run.ok || run.value.kind !== 'committed') throw new Error('seed run failed')
  const runId = run.value.value.run.id
  const conversationId = run.value.value.run.conversationId
  store.close()
  return { path, conversationId, runId }
}

async function start(path: string, hs: StreamHost): Promise<{ assembly: GovernanceAssembly; base: string }> {
  const assembly = createGovernanceAssembly({ dbPath: path, host: hs.host, heartbeatMs: 200, pollMs: 20 })
  assemblies.push(assembly)
  const base = (await assembly.app.listen({ host: '127.0.0.1', port: 0 })).replace(/\/$/, '')
  return { assembly, base }
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (text: string) => boolean, timeoutMs: number): Promise<string> {
  const decoder = new TextDecoder()
  let text = ''
  const deadline = Date.now() + timeoutMs
  while (!predicate(text)) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(`timed out waiting for stream; got ${text.slice(0, 500)}`)
    const chunk = await Promise.race([reader.read(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('read timeout')), remaining))])
    if (chunk.done) break
    text += decoder.decode(chunk.value, { stream: true })
  }
  return text
}

describe('P02-20 governed SSE authorization, lifecycle, revocation, timeout and queue budgets', () => {
  it('rejects unauthorized and hanging first checks before hijack and enforces the 1000ms authority cap', async () => {
    const world = await seed('first-check')
    const hs = makeHost()
    const { base } = await start(world.path, hs)
    const unauth = await fetch(`${base}/runs/${world.runId}/events`)
    expect(unauth.status).toBe(200)
    await expect(unauth.json()).resolves.toEqual({ error: 11432, code: 'missing_identity' })
    hs.hang('run.events', true)
    const started = Date.now()
    const hung = await fetch(`${base}/runs/${world.runId}/events`, { headers: authHeaders })
    const elapsed = Date.now() - started
    expect(hung.status).toBe(200)
    await expect(hung.json()).resolves.toEqual({ error: 11435, code: 'run_not_found' })
    expect(elapsed).toBeGreaterThanOrEqual(900)
    expect(elapsed).toBeLessThan(3000)
  })

  it('streams stream-ready, historical events, transient frames with attempt checks, and header cursor precedence', async () => {
    const world = await seed('stream')
    const hs = makeHost()
    const { assembly, base } = await start(world.path, hs)
    const controller = new AbortController()
    const response = await fetch(`${base}/runs/${world.runId}/events`, { headers: authHeaders, signal: controller.signal })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = response.body!.getReader()
    const initial = await readUntil(reader, (text) => text.includes('stream-ready') && text.includes('id: 2') && text.includes('entry.appended'), 3000)
    expect(initial).toContain('event: run-event')
    expect(initial).toContain('id: 1')
    expect(initial).toContain('"type":"run.status"')
    expect(initial).toContain('id: 2')

    assembly.delivery.setAttemptCurrent(scope, world.runId, 'attempt-1', true)
    expect(
      assembly.delivery.offer(scope, world.runId, 'attempt-1', {
        v: 2 as const,
        type: 'message.delta',
        runId: world.runId,
        messageId: 'm1',
        text: 'delta-body',
        attemptId: 'attempt-1',
      })
    ).toBe(true)
    const delta = await readUntil(reader, (text) => text.includes('delta-body'), 3000)
    expect(delta).toContain('message.delta')
    expect(delta).not.toContain('id: 2')
    assembly.delivery.setAttemptCurrent(scope, world.runId, 'attempt-1', false)
    expect(
      assembly.delivery.offer(scope, world.runId, 'attempt-1', {
        v: 2 as const,
        type: 'message.delta',
        runId: world.runId,
        messageId: 'm2',
        text: 'stale-body',
        attemptId: 'attempt-1',
      })
    ).toBe(false)
    controller.abort()
    await reader.cancel().catch(() => {})

    const headerController = new AbortController()
    const second = await fetch(`${base}/runs/${world.runId}/events?after=0`, {
      headers: { ...authHeaders, 'last-event-id': '2' },
      signal: headerController.signal,
    })
    expect(second.status).toBe(200)
    const secondReader = second.body!.getReader()
    const secondText = await readUntil(secondReader, (text) => text.includes('stream-ready'), 3000)
    expect(secondText).not.toContain('id: 1')
    expect(secondText).not.toContain('id: 2')
    headerController.abort()
    await secondReader.cancel().catch(() => {})
  })

  it('stops an established stream immediately on trusted invalidation and on delivery timeout without late writes', async () => {
    const world = await seed('revoke')
    const hs = makeHost()
    const { base } = await start(world.path, hs)
    const controller = new AbortController()
    const response = await fetch(`${base}/runs/${world.runId}/events`, { headers: authHeaders, signal: controller.signal })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    await readUntil(reader, (text) => text.includes('stream-ready') && text.includes('id: 2'), 3000)
    hs.revoke()
    const ended = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2000)
      void (async () => {
        try {
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) {
              clearTimeout(timer)
              resolve(true)
              return
            }
          }
        } catch {
          clearTimeout(timer)
          resolve(true)
        }
      })()
    })
    expect(ended).toBe(true)
    controller.abort()

    const world2 = await seed('timeout')
    const hs2 = makeHost()
    const { base: base2 } = await start(world2.path, hs2)
    const c2 = new AbortController()
    const r2 = await fetch(`${base2}/runs/${world2.runId}/events`, { headers: authHeaders, signal: c2.signal })
    expect(r2.status).toBe(200)
    const reader2 = r2.body!.getReader()
    await readUntil(reader2, (text) => text.includes('stream-ready'), 3000)
    hs2.hang('run.events', true)
    const started = Date.now()
    // Trigger a heartbeat-driven delivery authorization; the configured 1000ms cap terminates the stream.
    const endedByTimeout = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2500)
      void (async () => {
        try {
          for (;;) {
            const chunk = await reader2.read()
            if (chunk.done) {
              clearTimeout(timer)
              resolve(true)
              return
            }
          }
        } catch {
          clearTimeout(timer)
          resolve(true)
        }
      })()
    })
    expect(endedByTimeout).toBe(true)
    expect(Date.now() - started).toBeLessThan(2500)
    c2.abort()
  })

  it('enforces live TCP 256 KiB/256-frame budgets after stream-ready, missing-field closure and expiry equality', async () => {
    const waitEnded = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<boolean> =>
      await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1800)
        void (async () => {
          try {
            for (;;) {
              const chunk = await reader.read()
              if (chunk.done) {
                clearTimeout(timer)
                resolve(true)
                return
              }
            }
          } catch {
            clearTimeout(timer)
            resolve(true)
          }
        })()
      })

    const bytesWorld = await seed('budget-bytes')
    const bytesHost = makeHost()
    const { assembly: bytesAssembly, base: bytesBase } = await start(bytesWorld.path, bytesHost)
    const bytesController = new AbortController()
    const bytesResponse = await fetch(`${bytesBase}/runs/${bytesWorld.runId}/events`, {
      headers: authHeaders,
      signal: bytesController.signal,
    })
    expect(bytesResponse.status).toBe(200)
    const bytesReader = bytesResponse.body!.getReader()
    await readUntil(bytesReader, (text) => text.includes('stream-ready'), 3000)
    bytesHost.hang('run.events', true)
    bytesAssembly.delivery.setAttemptCurrent(scope, bytesWorld.runId, 'attempt-bytes', true)
    for (let index = 0; index < 5; index += 1) {
      bytesAssembly.delivery.offer(scope, bytesWorld.runId, 'attempt-bytes', {
        v: 2 as const,
        type: 'message.delta',
        runId: bytesWorld.runId,
        messageId: `big-${index}`,
        text: `MARKER${index}:` + 'x'.repeat(60 * 1024),
        attemptId: 'attempt-bytes',
      })
    }
    expect(await waitEnded(bytesReader)).toBe(true)
    bytesController.abort()

    const frameWorld = await seed('budget-frames')
    const frameHost = makeHost()
    const { assembly: frameAssembly, base: frameBase } = await start(frameWorld.path, frameHost)
    const frameController = new AbortController()
    const frameResponse = await fetch(`${frameBase}/runs/${frameWorld.runId}/events`, {
      headers: authHeaders,
      signal: frameController.signal,
    })
    expect(frameResponse.status).toBe(200)
    const frameReader = frameResponse.body!.getReader()
    await readUntil(frameReader, (text) => text.includes('stream-ready'), 3000)
    frameHost.hang('run.events', true)
    frameAssembly.delivery.setAttemptCurrent(scope, frameWorld.runId, 'attempt-frames', true)
    for (let index = 0; index < 257; index += 1) {
      frameAssembly.delivery.offer(scope, frameWorld.runId, 'attempt-frames', {
        v: 2 as const,
        type: 'message.delta',
        runId: frameWorld.runId,
        messageId: `tiny-${index}`,
        text: `tiny-${index}`,
        attemptId: 'attempt-frames',
      })
    }
    expect(await waitEnded(frameReader)).toBe(true)
    frameController.abort()

    const fieldWorld = await seed('missing-field')
    const fieldHost = makeHost()
    const { assembly: fieldAssembly, base: fieldBase } = await start(fieldWorld.path, fieldHost)
    const fieldController = new AbortController()
    const fieldResponse = await fetch(`${fieldBase}/runs/${fieldWorld.runId}/events`, {
      headers: authHeaders,
      signal: fieldController.signal,
    })
    expect(fieldResponse.status).toBe(200)
    const fieldReader = fieldResponse.body!.getReader()
    await readUntil(fieldReader, (text) => text.includes('stream-ready'), 3000)
    fieldHost.dropField('transient.message.delta.text')
    fieldAssembly.delivery.setAttemptCurrent(scope, fieldWorld.runId, 'attempt-field', true)
    expect(
      fieldAssembly.delivery.offer(scope, fieldWorld.runId, 'attempt-field', {
        v: 2 as const,
        type: 'message.delta',
        runId: fieldWorld.runId,
        messageId: 'missing-field',
        text: 'SHOULD_NOT_APPEAR',
        attemptId: 'attempt-field',
      })
    ).toBe(true)
    const fieldRemainder = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve(''), 1800)
      void (async () => {
        const decoder = new TextDecoder()
        let text = ''
        try {
          for (;;) {
            const chunk = await fieldReader.read()
            if (chunk.done) break
            text += decoder.decode(chunk.value, { stream: true })
          }
        } catch {
          // stream destroyed after missing proof
        }
        clearTimeout(timer)
        resolve(text)
      })()
    })
    expect(fieldRemainder).not.toContain('SHOULD_NOT_APPEAR')
    fieldController.abort()

    const expiryHost = makeHost()
    expiryHost.setValidUntilOffset(0)
    const expiryWorld = await seed('expiry-equality')
    const { base: expiryBase } = await start(expiryWorld.path, expiryHost)
    const equality = await fetch(`${expiryBase}/runs/${expiryWorld.runId}/events`, { headers: authHeaders })
    expect(equality.status).toBe(200)
    await expect(equality.json()).resolves.toEqual({ error: 11435, code: 'run_not_found' })
  })

  it('enforces pending frame/byte budgets before stream-ready on live TCP and cleans up subscriptions', async () => {
    const waitFor = async (predicate: () => boolean, timeoutMs = 1500): Promise<void> => {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error('timed out waiting for condition')
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
    const collectEnded = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<{ ended: boolean; text: string }> => {
      const decoder = new TextDecoder()
      let text = ''
      let ended = false
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 1800)
        void (async () => {
          try {
            for (;;) {
              const chunk = await reader.read()
              if (chunk.done) break
              text += decoder.decode(chunk.value, { stream: true })
            }
            ended = true
          } catch {
            ended = true
          } finally {
            clearTimeout(timer)
            resolve()
          }
        })()
      })
      return { ended, text }
    }

    const frameWorld = await seed('pre-ready-frames')
    const frameHost = makeHost()
    const { assembly: frameAssembly, base: frameBase } = await start(frameWorld.path, frameHost)
    frameHost.hangAfter('run.events', 2)
    const frameController = new AbortController()
    const frameResponse = await fetch(`${frameBase}/runs/${frameWorld.runId}/events`, {
      headers: authHeaders,
      signal: frameController.signal,
    })
    expect(frameResponse.status).toBe(200)
    const frameReader = frameResponse.body!.getReader()
    await waitFor(() => frameHost.calls.filter((call) => call.action === 'run.events').length >= 2)
    frameAssembly.delivery.setAttemptCurrent(scope, frameWorld.runId, 'attempt-pre-frames', true)
    const preFrame = (index: number) => ({
      v: 2 as const,
      type: 'message.delta' as const,
      runId: frameWorld.runId,
      messageId: `pre-${index}`,
      text: `pre-${index}`,
      attemptId: 'attempt-pre-frames',
    })
    for (let index = 0; index < 257; index += 1) {
      expect(frameAssembly.delivery.offer(scope, frameWorld.runId, 'attempt-pre-frames', preFrame(index))).toBe(true)
    }
    expect(frameAssembly.delivery.offer(scope, frameWorld.runId, 'attempt-pre-frames', preFrame(999))).toBe(false)
    const frameEnd = await collectEnded(frameReader)
    expect(frameEnd.ended).toBe(true)
    expect(frameEnd.text).not.toContain('stream-ready')
    expect(frameEnd.text).not.toContain('event: message.delta')
    frameController.abort()

    frameHost.hang('run.events', false)
    const freshController = new AbortController()
    const fresh = await fetch(`${frameBase}/runs/${frameWorld.runId}/events`, {
      headers: authHeaders,
      signal: freshController.signal,
    })
    expect(fresh.status).toBe(200)
    const freshReader = fresh.body!.getReader()
    const freshText = await readUntil(freshReader, (text) => text.includes('stream-ready'), 3000)
    expect(freshText).toContain('stream-ready')
    freshController.abort()

    const bytesWorld = await seed('pre-ready-bytes')
    const bytesHost = makeHost()
    const { assembly: bytesAssembly, base: bytesBase } = await start(bytesWorld.path, bytesHost)
    bytesHost.hangAfter('run.events', 2)
    const bytesController = new AbortController()
    const bytesResponse = await fetch(`${bytesBase}/runs/${bytesWorld.runId}/events`, {
      headers: authHeaders,
      signal: bytesController.signal,
    })
    expect(bytesResponse.status).toBe(200)
    const bytesReader = bytesResponse.body!.getReader()
    await waitFor(() => bytesHost.calls.filter((call) => call.action === 'run.events').length >= 2)
    bytesAssembly.delivery.setAttemptCurrent(scope, bytesWorld.runId, 'attempt-pre-bytes', true)
    for (let index = 0; index < 5; index += 1) {
      expect(
        bytesAssembly.delivery.offer(scope, bytesWorld.runId, 'attempt-pre-bytes', {
          v: 2 as const,
          type: 'message.delta',
          runId: bytesWorld.runId,
          messageId: `pre-big-${index}`,
          text: `pre-marker${index}:` + 'x'.repeat(60 * 1024),
          attemptId: 'attempt-pre-bytes',
        })
      ).toBe(true)
    }
    const bytesEnd = await collectEnded(bytesReader)
    expect(bytesEnd.ended).toBe(true)
    expect(bytesEnd.text).not.toContain('stream-ready')
    expect(bytesEnd.text).not.toContain('pre-marker')
    bytesController.abort()
  })

  it('streams multi-page catch-up through fixed high watermark before ready and closes at validUntil expiry', async () => {
    const world = await seed('pages')
    const path = world.path
    const raw = new DatabaseSync(path)
    const insert = raw.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)')
    for (let seq = 3; seq <= 205; seq += 1) {
      insert.run(world.runId, seq, 'run.status', '2026-12-24T00:00:01.000Z', JSON.stringify({ status: 'running', waitingCount: 0 }))
    }
    raw.exec(`UPDATE runtime_runs SET last_event_seq = 205 WHERE id = '${world.runId}'`)
    raw.close()
    const hs = makeHost()
    const { base } = await start(path, hs)
    const controller = new AbortController()
    const response = await fetch(`${base}/runs/${world.runId}/events?after=0`, {
      headers: authHeaders,
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const text = await readUntil(reader, (value) => value.includes('stream-ready'), 5000)
    expect((text.match(/event: run-event/g) ?? []).length).toBe(205)
    expect(text).toContain('id: 205')
    expect(text.indexOf('id: 205')).toBeLessThan(text.indexOf('event: stream-ready'))
    controller.abort()
    await reader.cancel().catch(() => {})

    const expiryWorld = await seed('valid-until')
    const expiryHost = makeHost()
    expiryHost.setValidUntilOffset(120)
    const { base: expiryBase } = await start(expiryWorld.path, expiryHost)
    const expiryController = new AbortController()
    const expiryResponse = await fetch(`${expiryBase}/runs/${expiryWorld.runId}/events`, {
      headers: authHeaders,
      signal: expiryController.signal,
    })
    expect(expiryResponse.status).toBe(200)
    const expiryReader = expiryResponse.body!.getReader()
    await readUntil(expiryReader, (value) => value.includes('stream-ready'), 3000)
    expiryHost.advance(120)
    const ended = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500)
      void (async () => {
        try {
          for (;;) {
            const chunk = await expiryReader.read()
            if (chunk.done) {
              clearTimeout(timer)
              resolve(true)
              return
            }
          }
        } catch {
          clearTimeout(timer)
          resolve(true)
        }
      })()
    })
    expect(ended).toBe(true)
    expiryController.abort()
  })

  it('streams historical operation and wait snapshots after current rows advance', async () => {
    const world = await seed('historical-sse')
    const raw = new DatabaseSync(world.path)
    raw.exec('PRAGMA foreign_keys = ON')
    raw
      .prepare(
        `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, created_at, updated_at, outcome_kind)
         VALUES ('op_hist', ?, 'actor_a', 'tool_input', 'business.query', 'R1', 'succeeded', 2, '{}', ?, ?, 'succeeded')`
      )
      .run(world.runId, '2026-12-24T00:00:01.000Z', '2026-12-24T00:00:02.000Z')
    raw
      .prepare(
        `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, resolved_at, form_json, summary, args_redacted)
         VALUES ('wait_hist', ?, 'op_hist', 'actor_a', 'approval', 'approved', 2, 'tool_input', 'business.query', 'R1', ?, ?, ?, '{"missing":[],"fields":[]}', 'Approve?', '{}')`
      )
      .run(world.runId, '2026-12-24T00:00:01.000Z', '2026-12-25T00:00:01.000Z', '2026-12-24T00:00:03.000Z')
    const operation = {
      operation: {
        id: 'op_hist',
        runId: world.runId,
        toolName: 'tool_input',
        toolKind: 'business.query',
        riskLevel: 'R1',
        status: 'ready',
        inputVersion: 1,
        createdAt: '2026-12-24T00:00:01.000Z',
        updatedAt: '2026-12-24T00:00:02.000Z',
      },
    }
    const wait = (status: string, inputVersion: number) => ({
      wait: {
        id: 'wait_hist',
        runId: world.runId,
        operationId: 'op_hist',
        toolName: 'tool_input',
        kind: 'approval',
        status,
        inputVersion,
        createdAt: '2026-12-24T00:00:01.000Z',
        expiresAt: '2026-12-25T00:00:01.000Z',
        toolKind: 'business.query',
        riskLevel: 'R1',
        summary: 'Approve?',
        argsRedacted: {},
        decisionRule: 'single_actor',
        ...(status === 'approved' ? { resolvedAt: '2026-12-24T00:00:03.000Z', decisionId: 'dec_hist' } : {}),
      },
    })
    const insert = raw.prepare('INSERT INTO runtime_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)')
    insert.run(world.runId, 3, 'operation.updated', '2026-12-24T00:00:01.000Z', JSON.stringify(operation))
    insert.run(world.runId, 4, 'wait.opened', '2026-12-24T00:00:01.000Z', JSON.stringify(wait('open', 1)))
    insert.run(world.runId, 5, 'wait.closed', '2026-12-24T00:00:03.000Z', JSON.stringify(wait('approved', 2)))
    raw.exec(`UPDATE runtime_runs SET last_event_seq = 5 WHERE id = '${world.runId}'`)
    raw.close()
    const hs = makeHost()
    const { base } = await start(world.path, hs)
    const controller = new AbortController()
    const response = await fetch(`${base}/runs/${world.runId}/events?after=2`, {
      headers: authHeaders,
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const text = await readUntil(reader, (value) => value.includes('stream-ready'), 4000)
    expect(text).toContain('id: 3')
    expect(text).toContain('operation.updated')
    expect(text).toContain('"status":"ready"')
    expect(text).toContain('wait.opened')
    expect(text).toContain('"status":"open"')
    expect(text).toContain('wait.closed')
    expect(text).toContain('"status":"approved"')
    controller.abort()
    await reader.cancel().catch(() => {})
  })

  it('enforces governed queue frame/pending budgets, commit/cancel-once and clears on close', () => {
    const pendingSocket = 0
    let overflowed = 0
    let cleaned = 0
    const writes: string[] = []
    const queue = new GovernedStreamQueue({
      onWake: () => {
        writes.push('wake')
      },
      pendingSocketBytes: () => pendingSocket,
      onOverflow: () => {
        overflowed += 1
      },
      onCleanup: () => {
        cleaned += 1
      },
    })
    const frame = { v: 2 as const, type: 'message.delta' as const, runId: 'run_1', messageId: 'm', text: 'x', attemptId: 'a' }
    const bytes = Buffer.byteLength(serializeTransientEvent(frame), 'utf8')
    expect(queue.deliver(frame, 64 * 1024 + 1)).toBe(false)
    const reservation = queue.reserve(bytes)
    expect(reservation).toBeDefined()
    reservation!.cancel()
    reservation!.cancel()
    const reservation2 = queue.reserve(bytes)
    expect(reservation2).toBeDefined()
    reservation2!.commit(frame, bytes)
    reservation2!.commit(frame, bytes)
    expect(overflowed).toBe(0)
    queue.close()
    queue.close()
    expect(cleaned).toBe(1)
    expect(queue.closed).toBe(true)
    expect(queue.deliver(frame, 10)).toBe(false)
  })

  it('keeps the governed delivery hub separate from actor-only channels and accepts only current attempts', () => {
    const hub = new GovernedEventDelivery()
    const got: string[] = []
    const unsub = hub.subscribe(scope, 'run_1', (frame) => got.push(frame.type))
    const frame = { v: 2 as const, type: 'message.delta' as const, runId: 'run_1', messageId: 'm', text: 'x' }
    expect(hub.offer({ subjectId: 'other', domainId: 'domain_a' }, 'run_1', 'attempt', frame)).toBe(false)
    hub.setAttemptCurrent(scope, 'run_1', 'attempt', true)
    expect(hub.offer(scope, 'run_1', 'attempt', frame)).toBe(true)
    expect(got).toEqual(['message.delta'])
    hub.setAttemptCurrent(scope, 'run_1', 'attempt', false)
    expect(hub.offer(scope, 'run_1', 'attempt', frame)).toBe(false)
    unsub()
    unsub()
    expect(hub.offer(scope, 'run_1', 'attempt', frame)).toBe(false)
  })
})
