import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { Agent, request as httpRequest } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { hostname as osHostname, tmpdir } from 'node:os'
import { createConnection } from 'node:net'
import { pathToFileURL } from 'node:url'

import type { AssistantMessage, Model, Api } from '@earendil-works/pi-ai'
import type { FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableLifecycleGovernance, openLifecycleGovernedSqliteStore, openSqliteStore } from '@eosway/lodestar-persistence/sqlite'
import type {
  CommitTurnInput,
  LifecycleToolDefinition,
  RunExecutionAuthorizationBinding,
  RunExecutionAuthorizationDecision,
  TrustedResourceRequest,
} from '@eosway/lodestar-control'

import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'
import {
  createLifecycleGovernanceAssembly,
  type LifecycleGovernanceAssembly,
  type LifecycleGovernanceAssemblyOptions,
} from '../../support/integration/lifecycle-governance-assembly.js'
import { createLifecycleModelExecution } from '../../support/integration/lifecycle-model-execution.js'
import type { GovernanceHost } from '../../../src/identity.js'
import type { GovernedHttpCapabilities, GovernedHttpLifecycleCommands } from '../../../src/http/resource-endpoints.js'

type ForbiddenSurfaceKeys =
  | 'acceptRun'
  | 'readModelContextBody'
  | 'resumeAuthorization'
  | 'mintResumeContext'
  | 'drive'
  | 'driveFromRecovery'
  | 'authority'
  | 'executionInstances'
  | 'lifecycle'
  | 'confirmedDispatch'
  | 'context'
  | 'recovery'
type NoCapabilityLeak = Extract<keyof GovernedHttpCapabilities, ForbiddenSurfaceKeys> extends never ? true : never
type NoCommandLeak = Extract<keyof GovernedHttpLifecycleCommands, ForbiddenSurfaceKeys | 'submitWaitDecision' | 'dispatch'> extends never ? true : never
const httpSurfaceTypeChecks: NoCapabilityLeak & NoCommandLeak = true
void httpSurfaceTypeChecks

const tempDirs: string[] = []
const assemblies: LifecycleGovernanceAssembly[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p02-30-server-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(async () => {
  while (assemblies.length > 0) await assemblies.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

interface HostFixture {
  readonly host: GovernanceHost
  readonly calls: Array<{ readonly action: string; readonly purpose: string; readonly target: string }>
  readonly setModelAllowed: (allowed: boolean) => void
  readonly setAuthorityPolicy: (
    policy: ((request: { readonly action: string; readonly purpose: string; readonly target: string }) => 'granted' | 'denied' | undefined) | undefined
  ) => void
  readonly setAuthorityGate: (gate: { readonly action?: string; readonly entered: () => void; readonly release: Promise<void> } | undefined) => void
  readonly setAuthorityGrantTtl: (ttl: number | undefined) => void
  readonly revoke: () => void
  now: number
}

function makeHost(): HostFixture {
  let revoked = false
  let modelAllowed = true
  let authorityPolicy:
    ((request: { readonly action: string; readonly purpose: string; readonly target: string }) => 'granted' | 'denied' | undefined) | undefined
  let authorityGate: { readonly action?: string; readonly entered: () => void; readonly release: Promise<void> } | undefined
  let authorityGrantTtl: number | undefined
  const listeners = new Set<() => void>()
  const calls: Array<{ readonly action: string; readonly purpose: string; readonly target: string }> = []
  const fixture: HostFixture = {
    now: 1_700_000_000_000,
    calls,
    setModelAllowed(allowed) {
      modelAllowed = allowed
    },
    setAuthorityPolicy(policy) {
      authorityPolicy = policy
    },
    setAuthorityGate(gate) {
      authorityGate = gate
    },
    setAuthorityGrantTtl(ttl) {
      authorityGrantTtl = ttl
    },
    revoke() {
      revoked = true
      for (const listener of [...listeners]) listener()
    },
    host: {
      authority: {
        async authorize(request) {
          calls.push({ action: request.action, purpose: request.purpose, target: request.target })
          const issuedAt = fixture.now
          if (authorityGate !== undefined && (authorityGate.action === undefined || authorityGate.action === request.action)) {
            authorityGate.entered()
            await authorityGate.release
          }
          if (authorityPolicy?.(request) === 'denied') {
            return { outcome: 'denied', reason: 'host-denied' }
          }
          if (request.action === 'model.request' && !modelAllowed) {
            return { outcome: 'denied', reason: 'host-denied' }
          }
          return {
            outcome: 'granted',
            scope: request.scope,
            validUntil: issuedAt + (authorityGrantTtl ?? 60_000),
            proofRef: `proof_${request.purpose}_${calls.length}`,
            fieldScope: request.fieldScope,
          }
        },
      },
      clock: { now: () => fixture.now },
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
    },
  }
  return fixture
}

const definitions: readonly LifecycleToolDefinition[] = [
  {
    toolName: 'orders.read',
    toolKind: 'business.query',
    riskLevel: 'R1',
    capabilityRef: 'cap.orders.read',
    capabilityRevision: '1' as never,
    bindingRevision: 'binding-1',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
]

function message(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions' as Api,
    provider: 'synthetic',
    model: 'synthetic-model',
    stopReason,
    timestamp: Date.now(),
    usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }
}

const model = {
  id: 'synthetic-model',
  name: 'Synthetic',
  provider: 'synthetic',
  api: 'openai-completions',
  baseUrl: 'http://127.0.0.1:0',
  contextWindow: 128_000,
  maxTokens: 1024,
} as unknown as Model<Api>

function scripted(input: { readonly messages: readonly unknown[] }): AssistantMessage {
  const hasToolResult = input.messages.some((raw) => {
    if (typeof raw !== 'object' || raw === null) return false
    const role = (raw as { role?: unknown }).role
    return role === 'toolResult' || role === 'tool'
  })
  if (!hasToolResult) {
    return message([{ type: 'toolCall', id: 'call_1', name: 'orders.read', arguments: { id: '42' } }], 'toolUse')
  }
  return message([{ type: 'text', text: 'done' }], 'stop')
}

function digestText(value: string): string {
  let out = ''
  for (let seed = 0; seed < 8; seed += 1) {
    let hash = 2166136261 ^ Math.imul(seed + 1, 0x9e3779b9)
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 16777619)
    }
    out += (hash >>> 0).toString(16).padStart(8, '0')
  }
  return out
}

function prepare(prefix: string): string {
  const path = tempDbPath(prefix)
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
  return path
}

async function seedCancelledUnknown(path: string, prefix: string): Promise<{ runId: string; operationId: string; dispatchId: string; checkpoint: number }> {
  const scope = { subjectId: 'actor_a', domainId: 'domain_a' }
  const store = openLifecycleGovernedSqliteStore(path)
  try {
    const accepted = await store.admission.acceptRun({
      scope,
      commandId: `${prefix}_accept` as never,
      target: { kind: 'new-conversation', title: 'Cancel verify' },
      text: 'seed cancelled write',
      request: { requestDigest: 'a'.repeat(64) },
      now: 1_000,
      routes: [{ path: '/orders' }],
    })
    if (!accepted.ok || accepted.value.kind !== 'committed') throw new Error('seed admission failed')
    const runId = accepted.value.value.run.id as string
    const operationId = `op_${prefix}`
    const dispatchId = `dispatch_${prefix}`
    const batchId = `batch_${prefix}`
    const waitId = `wait_${prefix}`
    const lifecycle = store.lifecycle!
    const seedOwner = { instanceId: `inst_${prefix}`, epoch: 1 }
    const claimed = await lifecycle.claimRun({
      scope,
      commandId: `${prefix}_claim` as never,
      runId: runId as never,
      expectedCheckpointRevision: 1,
      owner: seedOwner,
      now: 2_000,
    })
    if (!claimed.ok) throw new Error(claimed.failure.message)
    const planned = await lifecycle.recordBatchPlan({
      scope,
      commandId: `${prefix}_plan` as never,
      runId: runId as never,
      owner: seedOwner,
      expectedCheckpointRevision: 1,
      now: 2_001,
      batchId: batchId as never,
      assistantEntryId: `entry_${prefix}`,
      assistantText: 'confirming cancelled write',
      capsetRef: 'lifecycle',
      plannedAt: 2_001,
      calls: [
        {
          toolCallId: 'call_w',
          operationId: operationId as never,
          toolName: 'orders.write',
          toolKind: 'business.command',
          riskLevel: 'R2',
          inputRevision: 1,
          argsSummary: '{"tool":"orders.write"}',
          argsDigest: 'b'.repeat(64),
          executionArgs: '{"id":"7"}',
          capabilityRef: 'cap.orders.write',
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
          evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.read' },
          actualAction: 'write',
          actualTarget: 'orders/7',
          wait: {
            waitId: waitId as never,
            operationId: operationId as never,
            kind: 'confirmation',
            inputRevision: 1,
            deadline: 90_000,
          },
        },
      ],
      initialWait: null,
    })
    if (!planned.ok) throw new Error(planned.failure.message)
    const approved = await lifecycle.resolveWait({
      scope,
      commandId: `${prefix}_approve` as never,
      runId: runId as never,
      waitId: waitId as never,
      expectedInputRevision: 1,
      decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
      now: 2_002,
    })
    if (!approved.ok || approved.value.approval === undefined) throw new Error('seed approval missing')
    const consumed = await lifecycle.consumeWriteDispatch({
      scope,
      commandId: `${prefix}_consume` as never,
      runId: runId as never,
      owner: seedOwner,
      operationId: operationId as never,
      expectedCheckpointRevision: 3,
      expectedInputRevision: 1,
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-write',
      approval: approved.value.approval,
      permissionRef: `perm_${prefix}` as never,
      permissionValidUntil: 1_700_000_200_000,
      actualAction: 'write',
      actualTarget: 'orders/7',
      requestDigest: 'b'.repeat(64) as never,
      dispatchId: dispatchId as never,
      now: 2_010,
      batchId: batchId as never,
      waitId: waitId as never,
      verifyPlan: {
        readCapabilityRef: 'cap.read' as never,
        verificationRevision: 'binding-write',
        boundReadTarget: 'orders/7',
        maxAttempts: 2,
        verificationDeadline: 1_700_000_100_000,
      },
    })
    if (!consumed.ok) throw new Error(consumed.failure.message)
    const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
    const unknown = await lifecycle.recordWriteOutcome({
      scope,
      commandId: `${prefix}_unknown` as never,
      dispatchId: dispatchId as never,
      expectedCheckpointRevision: afterConsume.value.checkpointRevision,
      nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
      outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
      now: 2_020,
      inputRevision: 1,
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-write',
    })
    if (!unknown.ok) throw new Error(unknown.failure.message)
    const afterUnknown = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!afterUnknown.ok) throw new Error(afterUnknown.failure.message)
    const finalized = await lifecycle.finalizeRun({
      scope,
      commandId: `${prefix}_final` as never,
      runId: runId as never,
      expectedCheckpointRevision: afterUnknown.value.checkpointRevision,
      expectedOwner: seedOwner,
      outcome: 'cancelled',
      cancelRequested: true,
      now: 2_030,
    })
    if (!finalized.ok) throw new Error(finalized.failure.message)
    const afterFinal = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
    if (!afterFinal.ok) throw new Error(afterFinal.failure.message)
    return { runId, operationId, dispatchId, checkpoint: afterFinal.value.checkpointRevision }
  } finally {
    store.close()
  }
}

async function listen(assembly: LifecycleGovernanceAssembly): Promise<string> {
  const port = await findSafeLoopbackPort()
  const address = await assembly.app.listen({ host: '127.0.0.1', port })
  return address.replace(/\/$/, '')
}

async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text()
  try {
    return JSON.parse(text) as T
  } catch (error) {
    console.error('BAD_JSON_RESPONSE', response.status, response.headers.get('content-type'), text.slice(0, 400))
    throw error
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('timed out waiting for condition')
}

function waitFactSnapshot(path: string, runId: string): string {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const tables = [
      'runtime_runs',
      'runtime_governance_run_admissions',
      'runtime_session_entries',
      'runtime_waits',
      'runtime_operations',
      'runtime_decisions',
      'runtime_input_submissions',
      'runtime_lifecycle_runs',
      'runtime_lifecycle_batches',
      'runtime_lifecycle_receipts',
      'runtime_lifecycle_approvals',
      'runtime_lifecycle_authorization_rounds',
      'runtime_lifecycle_calls',
      'runtime_lifecycle_dispatches',
      'runtime_lifecycle_terminals',
      'runtime_events',
      'runtime_audit_log',
    ] as const
    const dump: Record<string, unknown> = {}
    for (const table of tables) {
      const column = table === 'runtime_runs' ? 'id' : 'run_id'
      dump[table] = db.prepare(`SELECT * FROM ${table} WHERE ${column} = ? ORDER BY rowid`).all(runId)
    }
    return JSON.stringify(dump, (_key, value) => (typeof value === 'bigint' ? Number(value) : value))
  } finally {
    db.close()
  }
}

function options(path: string, fixture: HostFixture, overrides: Partial<LifecycleGovernanceAssemblyOptions> = {}): LifecycleGovernanceAssemblyOptions {
  return {
    dbPath: path,
    host: fixture.host,
    definitions,
    syntheticModel: { model, respond: (input) => scripted(input) },
    ...overrides,
  }
}

describe('P02-30 governed lifecycle assembly over real TCP', () => {
  it('runs a complete tool turn, commits formal results and completes with one admission', async () => {
    const path = prepare('simple')
    const fixture = makeHost()
    let outbound = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        syntheticCapabilities: {
          async execute(input: { readonly toolName: string }) {
            outbound += 1
            return { kind: 'succeeded', text: `result:${input.toolName}`, isError: false, truncated: false }
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'hello', routes: [{ path: '/orders' }] }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const createdBody = (await created.json()) as { runId: string; conversationId: string }
    expect(createdBody.runId).toBeTruthy()
    let snapshot: Record<string, unknown> | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${createdBody.runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      snapshot = await readJson<Record<string, unknown>>(response)
      return snapshot.run !== undefined && (snapshot.run as { status?: string }).status === 'completed'
    })
    expect((snapshot!.run as { status: string }).status).toBe('completed')
    expect(outbound).toBe(1)
    expect(fixture.calls.some((call) => call.purpose === 'model')).toBe(true)
    const events = await fetch(`${base}/runs/${createdBody.runId}/events`, { headers })
    expect(events.status).toBe(200)
    const eventsText = await events.text()
    expect(eventsText).toContain('"type":"run.finished"')
  })

  it('blocks a run when model authority is denied, then resumes through the private command once', async () => {
    const path = prepare('resume')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    let modelCalls = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        syntheticModel: {
          model,
          respond(input) {
            modelCalls += 1
            return scripted(input)
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'hello' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const createdBody = (await created.json()) as { runId: string }
    let state: Record<string, unknown> | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${createdBody.runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      state = (await response.json()) as Record<string, unknown>
      return (state.run as { status?: string }).status === 'waiting'
    })
    expect(modelCalls).toBe(0)
    const db = new (await import('node:sqlite')).DatabaseSync(path, { readOnly: true })
    const roundRow = db
      .prepare(
        `SELECT r.round_id, r.revision, r.deadline, r.pending_step, r.checkpoint_revision
         FROM runtime_lifecycle_authorization_rounds r
         JOIN runtime_governance_run_admissions a ON a.run_id = r.run_id
         WHERE r.run_id = ? AND a.subject_id = ? AND a.domain_id = ? AND r.status = 'open'`
      )
      .get(createdBody.runId, 'actor_a', 'domain_a') as { round_id: string; revision: number; deadline: number }
    db.close()
    expect(roundRow.round_id).toBeTruthy()
    fixture.setModelAllowed(true)
    const trusted = {
      scope: { subjectId: 'actor_a' as never, domainId: 'domain_a' as never },
      authorizationRef: 'private_ref' as never,
      isCurrent: () => true,
    }
    const resumed = await assembly.resumeAuthorization(trusted, {
      runId: createdBody.runId as never,
      roundId: roundRow.round_id,
      requestRevision: roundRow.revision,
      commandId: 'private-resume-1' as never,
    })
    if (resumed.kind !== 'ok') throw new Error(`resume failed ${JSON.stringify(resumed)}`)
    expect(resumed.kind).toBe('ok')
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${createdBody.runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      state = (await response.json()) as Record<string, unknown>
      return (state.run as { status?: string }).status === 'completed'
    })
    expect(modelCalls).toBeGreaterThan(0)
  })

  it('opens a confirmation wait, approves over HTTP, executes once and completes', async () => {
    const path = prepare('approval')
    const fixture = makeHost()
    let outbound = 0
    const approvalDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        definitions: approvalDefinitions,
        syntheticOutbound: {
          confirmedWrite: {
            async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
              outbound += 1
              return {
                requestDigest: request.payloadDigest,
                attemptId: request.permission.attemptId,
                receivedAt: fixture.now,
                evidenceRef: 'ev-approved-write',
              }
            },
          },
        },
        syntheticCapabilities: {
          async execute() {
            throw new Error('confirmed write must not fall back to ordinary executor')
          },
        },
        syntheticModel: {
          model,
          respond(input) {
            const hasToolResult = input.messages.some((raw) => {
              if (typeof raw !== 'object' || raw === null) return false
              const role = (raw as { role?: unknown }).role
              return role === 'toolResult' || role === 'tool'
            })
            if (!hasToolResult) {
              return message([{ type: 'toolCall', id: 'call_w', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
            }
            return message([{ type: 'text', text: 'approved and done' }], 'stop')
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'write it' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const createdBody = (await created.json()) as { runId: string }
    let waitsBody: { waits: Array<{ id: string; kind: string; inputVersion?: number }> } | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${createdBody.runId}/waits`, { headers })
      if (response.status !== 200) return false
      waitsBody = (await response.json()) as { waits: Array<{ id: string; kind: string; inputVersion?: number }> }
      return waitsBody.waits.length === 1
    })
    expect(waitsBody!.waits[0]?.kind).toBe('approval')
    expect(outbound).toBe(0)
    const waitId = waitsBody!.waits[0]!.id
    const decision = await fetch(`${base}/runs/${createdBody.runId}/waits/${waitId}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve' }),
    })
    if (decision.status !== 200 && decision.status !== 201) throw new Error(`decision failed ${decision.status} ${await decision.text()}`)
    let snapshot: Record<string, unknown> | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${createdBody.runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      snapshot = (await response.json()) as Record<string, unknown>
      return (snapshot.run as { status?: string }).status === 'completed'
    })
    expect(outbound).toBe(1)
    expect((snapshot!.run as { status: string }).status).toBe('completed')
  })

  it('wires production confirmed write qualification and bound-read verification recovery', async () => {
    const path = prepare('a1-production-write')
    const fixture = makeHost()
    let confirmedWrites = 0
    let boundReads = 0
    let ordinaryExecutions = 0
    const approvalDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        definitions: approvalDefinitions,
        recoveryIntervalMs: 20,
        resolver: {
          async resolve(request) {
            return {
              outcome: 'resolved' as const,
              value: {
                capabilityRef: request.capabilityRef,
                revision: request.capabilityRevision,
                preparableFields: ['arguments'],
                confirmationRequired: false,
                requestMapping: { bindingRevision: 'verify-1', normalizedInputDigest: request.inputDigest },
                evidenceRule: { kind: 'bound-read' as const, readCapabilityRef: 'cap.orders.read' as never },
              },
            }
          },
        },
        syntheticCapabilities: {
          async execute() {
            ordinaryExecutions += 1
            return { kind: 'succeeded', text: 'ordinary-path', isError: false, truncated: false }
          },
        },
        syntheticOutbound: {
          confirmedWrite: {
            async dispatch() {
              confirmedWrites += 1
              throw new Error('lost synthetic response')
            },
          },
          boundRead: {
            async readBound(request: {
              readonly payloadDigest: string
              readonly originalOperationId: string
              readonly readCapabilityRef: string
              readonly permission: { readonly attemptId: string; readonly dispatchId: string; readonly target: string }
            }) {
              boundReads += 1
              return {
                requestDigest: request.payloadDigest,
                attemptId: request.permission.attemptId,
                receivedAt: fixture.now,
                responseDigest: 'd'.repeat(64),
                evidenceRef: 'ev-bound-1',
                attribution: {
                  operationId: request.originalOperationId,
                  dispatchId: request.permission.dispatchId,
                  target: request.permission.target,
                  requestDigest: request.payloadDigest,
                  serialNumber: 'sn-bound-after',
                  priorSerialNumber: 'sn-bound-before',
                },
              }
            },
          },
        },
        syntheticModel: {
          model,
          respond(input) {
            const hasToolResult = input.messages.some((raw) => {
              if (typeof raw !== 'object' || raw === null) return false
              const role = (raw as { role?: unknown }).role
              return role === 'toolResult' || role === 'tool'
            })
            if (!hasToolResult) {
              return message([{ type: 'toolCall', id: 'call_w', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
            }
            return message([{ type: 'text', text: 'must not be fabricated' }], 'stop')
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'write it' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const createdBody = (await created.json()) as { runId: string }
    let waitId: string | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${createdBody.runId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { waits: Array<{ id: string }> }
      waitId = body.waits[0]?.id
      return waitId !== undefined
    })
    const decision = await fetch(`${base}/runs/${createdBody.runId}/waits/${waitId!}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve' }),
    })
    if (decision.status !== 200 && decision.status !== 201) throw new Error(`decision failed ${decision.status}`)
    await waitFor(async () => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const row = db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ?').get(createdBody.runId) as { conclusion?: string } | undefined
        const terminal = db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(createdBody.runId) as { count: number }
        return row?.conclusion === 'succeeded' && Number(terminal.count) === 1
      } finally {
        db.close()
      }
    })
    expect(confirmedWrites).toBe(1)
    expect(boundReads).toBe(1)
    expect(ordinaryExecutions).toBe(0)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const dispatches = db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get() as { count: number }
      const plan = db
        .prepare(
          'SELECT consumed_at, verification_deadline, max_attempts, verification_revision, bound_read_target, read_capability_ref FROM runtime_lifecycle_dispatches'
        )
        .get() as {
        consumed_at: number
        verification_deadline: number
        max_attempts: number
        verification_revision: string
        bound_read_target: string
        read_capability_ref: string
      }
      expect(plan.max_attempts).toBe(3)
      expect(plan.verification_deadline).toBe(plan.consumed_at + 300_000)
      expect(plan.verification_revision).toBe('verify-1')
      const approvalTarget = db.prepare('SELECT target FROM runtime_lifecycle_approvals ORDER BY confirmed_at DESC LIMIT 1').get() as { target: string }
      expect(plan.bound_read_target).toBe(approvalTarget.target)
      expect(plan.read_capability_ref).toBe('cap.orders.read')
      const verifications = db.prepare('SELECT conclusion, permission_valid_until, receipt_json FROM runtime_lifecycle_verifications').all() as Array<{
        conclusion: string
        permission_valid_until: number
        receipt_json: string
      }>
      const terminals = db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get() as { count: number }
      expect(Number(dispatches.count)).toBe(1)
      expect(verifications).toHaveLength(1)
      expect(verifications[0]).toMatchObject({ conclusion: 'succeeded' })
      expect(verifications[0]!.permission_valid_until).toBeLessThanOrEqual(fixture.now + 60_000)
      expect(JSON.parse(verifications[0]!.receipt_json) as Record<string, unknown>).toMatchObject({
        v: 1,
        inputConclusion: 'succeeded',
        matchedOperation: true,
      })
      const privateAudits = db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE details_json IS NOT NULL').get() as { count: number }
      expect(Number(privateAudits.count)).toBe(0)
      expect(Number(terminals.count)).toBe(1)
    } finally {
      db.close()
    }
    expect(fixture.calls.some((call) => call.action === 'context.read-content' && call.purpose === 'model')).toBe(true)
  })

  it('replays the production write path across crash-before/after/success windows with 0/1/1 writes and independent reads', async () => {
    const modes = ['throw-before', 'throw-after', 'succeed', 'wrong-object', 'same-sn', 'no-attribution', 'permission-equality', 'plan-equality'] as const
    for (const mode of modes) {
      const path = prepare(`a1-window-${mode}`)
      const fixture = makeHost()
      let writes = 0
      let reads = 0
      let tails = 0
      let modelCalls = 0
      let secondModelEntered = 0
      let releaseSecond: (() => void) | undefined
      let secondReleased = false
      let observedRunId = ''
      const holdsThird = mode === 'permission-equality' || mode === 'plan-equality'
      let releaseThird: (() => void) | undefined
      const thirdResponse = new Promise<void>((resolve) => {
        releaseThird = resolve
      })
      const inFlightProgress: Array<{
        read: number
        checkpointRevision: number
        eventSequence: number
        attemptCount: number
        lastRecordedAt: number | null
      }> = []
      const definitions: readonly LifecycleToolDefinition[] = [
        {
          toolName: 'orders.write',
          toolKind: 'business.command',
          riskLevel: 'R2',
          capabilityRef: 'cap.orders.write',
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
          confirmation: true,
        },
        {
          toolName: 'orders.read',
          toolKind: 'business.query',
          riskLevel: 'R1',
          capabilityRef: 'cap.orders.read',
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-1',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        },
      ]
      const build = async (recoveryMs?: number): Promise<LifecycleGovernanceAssembly> =>
        createLifecycleGovernanceAssembly(
          options(path, fixture, {
            definitions,
            ...(recoveryMs === undefined ? {} : { recoveryIntervalMs: recoveryMs }),
            resolver: {
              async resolve(request) {
                return {
                  outcome: 'resolved' as const,
                  value: {
                    capabilityRef: request.capabilityRef,
                    revision: request.capabilityRevision,
                    preparableFields: ['arguments'],
                    confirmationRequired: false,
                    requestMapping: { bindingRevision: 'verify-1', normalizedInputDigest: request.inputDigest },
                    evidenceRule: { kind: 'bound-read' as const, readCapabilityRef: 'cap.orders.read' as never },
                  },
                }
              },
            },
            syntheticOutbound: {
              confirmedWrite: {
                async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                  if (mode === 'throw-before') throw new Error('connection reset before write')
                  writes += 1
                  if (mode !== 'succeed') throw new Error('response lost after write')
                  return {
                    requestDigest: request.payloadDigest,
                    attemptId: request.permission.attemptId,
                    receivedAt: fixture.now,
                    evidenceRef: 'ev-window-write',
                  }
                },
              },
              boundRead: {
                async readBound(request: {
                  readonly payloadDigest: string
                  readonly originalOperationId: string
                  readonly readCapabilityRef: string
                  readonly permission: { readonly attemptId: string; readonly dispatchId: string; readonly target: string }
                }) {
                  reads += 1
                  const probe = new DatabaseSync(path, { readOnly: true })
                  try {
                    const stateRow = probe.prepare('SELECT checkpoint_revision, last_event_seq FROM runtime_runs WHERE id = ?').get(observedRunId) as {
                      checkpoint_revision: number
                      last_event_seq: number
                    }
                    const attempts = probe
                      .prepare('SELECT attempt_number, recorded_at FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number')
                      .all(request.permission.dispatchId) as Array<{ attempt_number: number; recorded_at: number | null }>
                    inFlightProgress.push({
                      read: reads,
                      checkpointRevision: Number(stateRow.checkpoint_revision),
                      eventSequence: Number(stateRow.last_event_seq),
                      attemptCount: attempts.length,
                      lastRecordedAt: attempts.at(-1)?.recorded_at ?? null,
                    })
                  } finally {
                    probe.close()
                  }
                  if (holdsThird && reads === 3) await thirdResponse
                  if (mode === 'throw-before') {
                    return {
                      requestDigest: request.payloadDigest,
                      attemptId: request.permission.attemptId,
                      receivedAt: fixture.now,
                    }
                  }
                  const baseAttribution = {
                    operationId: request.originalOperationId,
                    dispatchId: request.permission.dispatchId,
                    target: request.permission.target,
                    requestDigest: request.payloadDigest,
                    serialNumber: `sn-${mode}-after`,
                    priorSerialNumber: `sn-${mode}-before`,
                  }
                  const attribution =
                    mode === 'no-attribution' || holdsThird
                      ? undefined
                      : mode === 'wrong-object'
                        ? { ...baseAttribution, target: 'orders/9' }
                        : mode === 'same-sn'
                          ? { ...baseAttribution, priorSerialNumber: baseAttribution.serialNumber }
                          : baseAttribution
                  return {
                    requestDigest: request.payloadDigest,
                    attemptId: request.permission.attemptId,
                    responseDigest: (mode === 'throw-after' ? 'd' : 'e').repeat(64),
                    evidenceRef: `ev-window-read:${request.payloadDigest}`,
                    receivedAt: fixture.now,
                    ...(attribution === undefined ? {} : { attribution }),
                  }
                },
              },
            } as never,
            syntheticCapabilities: {
              async execute() {
                tails += 1
                return { kind: 'succeeded', text: 'tail read', isError: false, truncated: false }
              },
            },
            syntheticModel: {
              model,
              async respond(input) {
                modelCalls += 1
                const hasToolResult = input.messages.some((raw) => {
                  if (typeof raw !== 'object' || raw === null) return false
                  const role = (raw as { role?: unknown }).role
                  return role === 'toolResult' || role === 'tool'
                })
                if (!hasToolResult) {
                  return message(
                    [
                      { type: 'toolCall', id: 'call_w', name: 'orders.write', arguments: { id: '7' } },
                      { type: 'toolCall', id: 'call_t', name: 'orders.read', arguments: { id: '7' } },
                    ],
                    'toolUse'
                  )
                }
                if (mode === 'succeed' && !secondReleased) {
                  secondModelEntered += 1
                  return await new Promise<AssistantMessage>((resolve) => {
                    releaseSecond = () => {
                      secondReleased = true
                      resolve(message([{ type: 'text', text: 'window done' }], 'stop'))
                    }
                  })
                }
                return message([{ type: 'text', text: 'window done' }], 'stop')
              },
            },
          })
        )
      const assembly = await build()
      assemblies.push(assembly)
      const base = await listen(assembly)
      const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'window' }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status}`)
      const runId = ((await created.json()) as { runId: string }).runId
      observedRunId = runId
      let waitId = ''
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        const body = (await response.json()) as { waits: Array<{ id: string; kind: string }> }
        const approval = body.waits.find((wait) => wait.kind === 'approval')
        if (approval === undefined) return false
        waitId = approval.id
        return true
      })
      expect(writes).toBe(0)
      const decidedPromise = fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      if (mode === 'succeed') {
        await waitFor(async () => secondModelEntered >= 1, 5000)
      } else {
        const decided = await decidedPromise
        if (decided.status !== 200 && decided.status !== 201) throw new Error(`decision failed ${decided.status}`)
        const dbBefore = new DatabaseSync(path, { readOnly: true })
        try {
          const dispatches = (dbBefore.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get() as { count: number }).count
          const terminals = (dbBefore.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get() as { count: number }).count
          const call = dbBefore.prepare('SELECT conclusion FROM runtime_lifecycle_calls ORDER BY ordinal LIMIT 1').get() as { conclusion: string | null }
          const receipts = (dbBefore.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit'").get() as { count: number })
            .count
          expect(dispatches).toBe(1)
          expect(call.conclusion).toBe('unknown')
          expect(receipts).toBe(1)
          expect(terminals).toBe(0)
          expect(reads).toBe(0)
        } finally {
          dbBefore.close()
        }
      }
      await assembly.close()
      await decidedPromise.catch(() => undefined)
      if (mode === 'succeed') {
        expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
        const dbBefore = new DatabaseSync(path, { readOnly: true })
        try {
          const dispatches = (dbBefore.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get() as { count: number }).count
          const terminals = (dbBefore.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get() as { count: number }).count
          const call = dbBefore.prepare('SELECT conclusion FROM runtime_lifecycle_calls ORDER BY ordinal LIMIT 1').get() as { conclusion: string | null }
          const receipts = (dbBefore.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit'").get() as { count: number })
            .count
          expect(dispatches).toBe(1)
          expect(call.conclusion).toBe('succeeded')
          expect(receipts).toBe(1)
          expect(terminals).toBe(0)
        } finally {
          dbBefore.close()
        }
        releaseSecond?.()
        await waitFor(async () => {
          try {
            const probe = openLifecycleGovernedSqliteStore(path)
            probe.close()
            return true
          } catch {
            return false
          }
        }, 5000)
      }
      if (holdsThird) fixture.setAuthorityGrantTtl(mode === 'permission-equality' ? 10_000 : 86_400_000)
      const reopened = await build(15)
      assemblies.push(reopened)
      if (holdsThird) {
        const read = () => {
          const db = new DatabaseSync(path, { readOnly: true })
          try {
            db.exec('BEGIN')
            return {
              run: db.prepare('SELECT checkpoint_revision, last_event_seq, failure_code, failure_retryable, answer FROM runtime_runs WHERE id = ?').get(runId),
              owner: db.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId),
              plan: db.prepare('SELECT verification_deadline FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId),
              attempts: db.prepare('SELECT * FROM runtime_lifecycle_verifications ORDER BY attempt_number').all(),
              entries: db.prepare('SELECT * FROM runtime_session_entries WHERE run_id = ? ORDER BY seq').all(runId),
              operations: db.prepare('SELECT * FROM runtime_operations WHERE run_id = ? ORDER BY rowid').all(runId),
              audit: db.prepare('SELECT * FROM runtime_audit_log WHERE run_id = ? ORDER BY id').all(runId),
              pair: db.prepare("SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").all(runId),
              terminals: db
                .prepare('SELECT outcome, checkpoint_revision, event_seq, answer_entry_id FROM runtime_lifecycle_terminals WHERE run_id = ?')
                .all(runId),
              events: db.prepare('SELECT seq, type FROM runtime_events WHERE run_id = ? AND seq >= 20 ORDER BY seq').all(runId),
            }
          } finally {
            db.close()
          }
        }
        let before: ReturnType<typeof read>
        try {
          await waitFor(async () => reads === 3, 5000)
          before = read()
          expect(before.run).toMatchObject({ checkpoint_revision: 7, last_event_seq: 21 })
          expect(before.attempts).toHaveLength(3)
          expect(before.attempts[2]).toMatchObject({ recorded_at: null, conclusion: null, evidence_digest: null, receipt_json: null })
          expect(before.terminals).toEqual([])
          await reopened.close()
        } finally {
          releaseThird?.()
        }
        await waitFor(async () => {
          try {
            const probe = openLifecycleGovernedSqliteStore(path)
            probe.close()
            return true
          } catch {
            return false
          }
        }, 5000)
        expect(read()).toEqual(before)
        const deadline = Number(before.plan?.verification_deadline)
        const permissionUntil = Number(before.attempts[2]!.permission_valid_until)
        const boundary = Math.min(deadline, permissionUntil)
        expect(permissionUntil < deadline).toBe(mode === 'permission-equality')
        expect(deadline < permissionUntil).toBe(mode === 'plan-equality')
        fixture.now = boundary - 1
        const originalPrepare = DatabaseSync.prototype.prepare
        let runPageHits = 0
        let emptyPendingHits = 0
        const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
          const statement = originalPrepare.call(this, sql)
          const isRunPage = sql.includes('SELECT r.id AS run_id, r.status, r.checkpoint_revision,')
          const isPendingPage = sql.includes('SELECT d.*, (SELECT COUNT(*) FROM runtime_lifecycle_verifications')
          if (isRunPage || isPendingPage) {
            const all = statement.all.bind(statement)
            Object.defineProperty(statement, 'all', {
              value: (...args: Parameters<typeof statement.all>) => {
                const rows = all(...args)
                if (isRunPage && rows.some((row) => row.run_id === runId)) runPageHits += 1
                if (isPendingPage && rows.length === 0) emptyPendingHits += 1
                return rows
              },
            })
          }
          return statement
        })
        let replacement: LifecycleGovernanceAssembly | undefined
        try {
          const authorityCount = fixture.calls.length
          replacement = await build(15)
          assemblies.push(replacement)
          await waitFor(async () => runPageHits >= 2 && emptyPendingHits >= 2, 5000)
          expect(read()).toEqual(before)
          fixture.now = boundary
          await waitFor(async () => read().terminals.length === 1, 5000)
          const after = read()
          expect(after).toEqual({
            ...before,
            run: { checkpoint_revision: 8, last_event_seq: 22, failure_code: 'OPERATION_OUTCOME_UNKNOWN', failure_retryable: 0, answer: null },
            terminals: [{ outcome: 'failed', checkpoint_revision: 8, event_seq: 22, answer_entry_id: null }],
            events: [...before.events, { seq: 22, type: 'run.finished' }],
          })
          expect(fixture.calls).toHaveLength(authorityCount)
          expect({ reads, writes, modelCalls, tails }).toEqual({ reads: 3, writes: 1, modelCalls: 1, tails: 0 })
          const resumedBase = await listen(replacement)
          const response = await fetch(`${resumedBase}/runs/${runId}/snapshot`, { headers })
          expect(response.status).toBe(200)
          const snapshot = await response.json()
          expect(snapshot).toMatchObject({ run: { status: 'failed' } })
          const previousEmpty = emptyPendingHits
          await waitFor(async () => emptyPendingHits >= previousEmpty + 2, 5000)
          expect(read()).toEqual(after)
        } finally {
          try {
            await replacement?.close()
          } finally {
            spy.mockRestore()
          }
        }
        continue
      }
      if (mode === 'succeed') {
        await waitFor(async () => {
          const probe = new DatabaseSync(path, { readOnly: true })
          try {
            return (probe.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get() as { count: number }).count === 1
          } finally {
            probe.close()
          }
        }, 5000)
        expect(writes).toBe(1)
        expect(reads).toBe(0)
        expect(tails).toBe(1)
      } else if (mode === 'throw-after') {
        await waitFor(async () => {
          if (reads < 1) return false
          const probe = new DatabaseSync(path, { readOnly: true })
          try {
            return (probe.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get() as { count: number }).count === 1
          } finally {
            probe.close()
          }
        }, 5000)
        await new Promise((resolve) => setTimeout(resolve, 120))
      } else {
        await waitFor(async () => {
          if (reads !== 3) return false
          const probe = new DatabaseSync(path, { readOnly: true })
          try {
            return probe.prepare('SELECT 1 FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) !== undefined
          } finally {
            probe.close()
          }
        }, 5000)
      }
      const expectedWrites = mode === 'throw-before' ? 0 : 1
      const expectedReads = mode === 'succeed' ? 0 : mode === 'throw-after' ? 1 : 3
      expect(writes, `mode ${mode} writes`).toBe(expectedWrites)
      expect(reads, `mode ${mode} reads`).toBe(expectedReads)
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const dispatches = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get() as { count: number }).count
        const terminals = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get() as { count: number }).count
        expect(dispatches).toBe(1)
        expect(terminals, `mode ${mode} terminals`).toBe(1)
        const conclusions = db.prepare('SELECT conclusion FROM runtime_lifecycle_calls ORDER BY ordinal').all() as Array<{ conclusion: string | null }>
        expect(conclusions[0]?.conclusion, `mode ${mode} conclusion`).toBe(mode === 'throw-after' || mode === 'succeed' ? 'succeeded' : 'unknown')
        const verificationConclusions = db.prepare('SELECT conclusion FROM runtime_lifecycle_verifications ORDER BY attempt_id').all() as Array<{
          conclusion: string | null
        }>
        if (mode === 'throw-after') {
          expect(verificationConclusions).toEqual([{ conclusion: 'succeeded' }])
        } else if (mode === 'succeed') {
          expect(verificationConclusions).toEqual([])
        } else {
          expect(verificationConclusions.length).toBe(3)
          expect(verificationConclusions.every((row) => row.conclusion === 'unknown')).toBe(true)
        }
        const operation = db.prepare('SELECT outcome_kind, outcome_outbound, outcome_retryable FROM runtime_operations ORDER BY rowid LIMIT 1').get() as {
          outcome_kind: string
          outcome_outbound: number
          outcome_retryable: number | null
        }
        expect(operation, `mode ${mode} operation`).toEqual({
          outcome_kind: mode === 'throw-after' || mode === 'succeed' ? 'succeeded' : 'unknown',
          outcome_outbound: 1,
          outcome_retryable: mode === 'throw-after' || mode === 'succeed' ? null : 0,
        })
        const verificationProgress = db
          .prepare('SELECT conclusion, receipt_json FROM runtime_lifecycle_verifications ORDER BY attempt_number ASC')
          .all() as Array<{ conclusion: string | null; receipt_json: string | null }>
        const progressOf = (rows: typeof verificationProgress) =>
          rows.map((row) => {
            const receipt = JSON.parse(row.receipt_json ?? '{}') as { checkpointRevision?: number; eventSequence?: number }
            return { conclusion: row.conclusion, checkpointRevision: receipt.checkpointRevision, eventSequence: receipt.eventSequence }
          })
        if (mode === 'throw-after') {
          expect(inFlightProgress, `mode ${mode} in-flight progress`).toEqual([
            { read: 1, checkpointRevision: 7, eventSequence: 19, attemptCount: 1, lastRecordedAt: null },
          ])
          expect(progressOf(verificationProgress), `mode ${mode} verification progress`).toEqual([
            { conclusion: 'succeeded', checkpointRevision: 8, eventSequence: 20 },
          ])
        } else if (mode === 'succeed') {
          expect(inFlightProgress).toEqual([])
        } else {
          expect(inFlightProgress, `mode ${mode} in-flight progress`).toEqual([
            { read: 1, checkpointRevision: 7, eventSequence: 19, attemptCount: 1, lastRecordedAt: null },
            { read: 2, checkpointRevision: 7, eventSequence: 20, attemptCount: 2, lastRecordedAt: null },
            { read: 3, checkpointRevision: 7, eventSequence: 21, attemptCount: 3, lastRecordedAt: null },
          ])
          expect(progressOf(verificationProgress), `mode ${mode} verification progress`).toEqual([
            { conclusion: 'unknown', checkpointRevision: 7, eventSequence: 20 },
            { conclusion: 'unknown', checkpointRevision: 7, eventSequence: 21 },
            { conclusion: 'unknown', checkpointRevision: 7, eventSequence: 22 },
          ])
          expect(
            db.prepare('SELECT outcome, checkpoint_revision, event_seq, answer_entry_id FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)
          ).toEqual({
            outcome: 'failed',
            checkpoint_revision: 8,
            event_seq: 23,
            answer_entry_id: null,
          })
          expect(db.prepare('SELECT failure_code, failure_retryable, answer FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
            failure_code: 'OPERATION_OUTCOME_UNKNOWN',
            failure_retryable: 0,
            answer: null,
          })
          expect(db.prepare('SELECT seq, type FROM runtime_events WHERE run_id = ? AND seq > 22 ORDER BY seq').all(runId)).toEqual([
            { seq: 23, type: 'run.finished' },
          ])
          expect(conclusions.map((row) => row.conclusion)).toEqual(['unknown', 'not-executed'])
          expect(
            db
              .prepare(
                "SELECT kind, COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind IN ('turn.commit', 'run.finalize') GROUP BY kind ORDER BY kind"
              )
              .all(runId)
          ).toEqual([
            { kind: 'run.finalize', count: 1 },
            { kind: 'turn.commit', count: 1 },
          ])
          expect(modelCalls).toBe(1)
          expect(tails).toBe(0)
        }
      } finally {
        db.close()
      }
      await reopened.close()
      expect(modelCalls).toBeGreaterThanOrEqual(1)
    }
  })

  it('records real child-process consume and lost-response crashes, reopens attribution, and keeps the second reopen at zero delta', async () => {
    const scenarios = [
      {
        key: '5a-empty',
        scenario: 'consume-only',
        childPhase: 'before-write',
        attribution: 'empty',
        expectedWrites: 0,
        expectedReads: 3,
        expectedAttempts: 3,
        expectedConclusion: 'unknown',
        expectedOperation: 'unknown',
      },
      {
        key: '5a-shape-only',
        scenario: 'consume-only',
        childPhase: 'before-write',
        attribution: 'shape-only',
        expectedWrites: 0,
        expectedReads: 3,
        expectedAttempts: 3,
        expectedConclusion: 'unknown',
        expectedOperation: 'unknown',
      },
      {
        key: '5b-valid',
        scenario: 'write-received',
        childPhase: 'after-write',
        attribution: 'valid',
        expectedWrites: 1,
        expectedReads: 1,
        expectedAttempts: 1,
        expectedConclusion: 'succeeded',
        expectedOperation: 'succeeded',
      },
      {
        key: '5b-wrong-identity',
        scenario: 'write-received',
        childPhase: 'after-write',
        attribution: 'wrong-identity',
        expectedWrites: 1,
        expectedReads: 3,
        expectedAttempts: 3,
        expectedConclusion: 'unknown',
        expectedOperation: 'unknown',
      },
      {
        key: '5b-same-sn',
        scenario: 'write-received',
        childPhase: 'after-write',
        attribution: 'same-sn',
        expectedWrites: 1,
        expectedReads: 3,
        expectedAttempts: 3,
        expectedConclusion: 'unknown',
        expectedOperation: 'unknown',
      },
    ] as const
    const serverRoot = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../..')
    const persistenceEntry = resolve(serverRoot, 'node_modules/@eosway/lodestar-persistence/dist/index.js')
    expect(existsSync(persistenceEntry), `missing built persistence at ${persistenceEntry}`).toBe(true)
    const privateOut = mkdtempSync(join(serverRoot, '.tmp-private-t5-'))
    tempDirs.push(privateOut)
    const governanceEntry = join(privateOut, 'lifecycle-governance-assembly.js')
    const tsdownEntry = resolve(serverRoot, 'node_modules/tsdown/dist/run.mjs')
    const buildCode = await new Promise<number>((resolveExit, rejectExit) => {
      const build = spawn(
        process.execPath,
        [tsdownEntry, 'test/support/integration/lifecycle-governance-assembly.ts', '--out-dir', privateOut, '--format', 'esm', '--no-dts', '--clean'],
        {
          cwd: serverRoot,
          stdio: 'ignore',
        }
      )
      build.on('error', rejectExit)
      build.on('exit', (code) => resolveExit(code ?? 1))
    })
    expect(buildCode).toBe(0)
    expect(existsSync(governanceEntry), `missing private governance at ${governanceEntry}`).toBe(true)
    const scriptDir = mkdtempSync(join(tmpdir(), 'lodestar-p02-30-server-t5-child-'))
    tempDirs.push(scriptDir)
    const scriptPath = join(scriptDir, 't5-crash-child.mjs')
    const lifecycleDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
      {
        toolName: 'orders.read',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'cap.orders.read',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-1',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      },
    ]
    const childLines = [
      "import { writeFileSync } from 'node:fs'",
      'const [persistenceUrl, governanceUrl, dbPath, markerPath, writesPath, childReadsPath, childInstanceId, scenario] = process.argv.slice(2)',
      'const persistence = await import(persistenceUrl)',
      'const { createLifecycleGovernanceAssembly } = await import(governanceUrl)',
      'const base = persistence.openSqliteStore(dbPath)',
      'base.close()',
      'persistence.enableLifecycleGovernance(dbPath)',
      'let now = 1700000000000',
      'let proofSeq = 0',
      'const host = {',
      '  authority: { async authorize(request) { proofSeq += 1; return { outcome: "granted", scope: request.scope, validUntil: now + 60000, proofRef: "proof_child_" + proofSeq, fieldScope: request.fieldScope } } },',
      '  clock: { now: () => now },',
      '  async resolveTrustedRequest(request) {',
      '    const subject = request.headers["x-test-subject"]',
      '    const domain = request.headers["x-test-domain"]',
      '    if (typeof subject !== "string" || typeof domain !== "string") return { kind: "identity-error", code: "missing_identity" }',
      '    return { kind: "trusted", context: { scope: { subjectId: subject, domainId: domain }, authorizationRef: "child_ref", isCurrent: () => true } }',
      '  },',
      '  observeInvalidation() { return () => {} },',
      '}',
      'const definitions = [',
      '  { toolName: "orders.write", toolKind: "business.command", riskLevel: "R2", capabilityRef: "cap.orders.write", capabilityRevision: "1", bindingRevision: "binding-write", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false }, confirmation: true },',
      '  { toolName: "orders.read", toolKind: "business.query", riskLevel: "R1", capabilityRef: "cap.orders.read", capabilityRevision: "1", bindingRevision: "binding-1", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } },',
      ']',
      'const model = { id: "synthetic-model", name: "Synthetic", provider: "synthetic", api: "openai-completions", baseUrl: "http://127.0.0.1:0", contextWindow: 128000, maxTokens: 1024 }',
      'const message = (content, stopReason) => ({ role: "assistant", content, api: "openai-completions", provider: "synthetic", model: "synthetic-model", stopReason, timestamp: Date.now(), usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })',
      'const resolver = { async resolve(request) { return { outcome: "resolved", value: { capabilityRef: request.capabilityRef, revision: request.capabilityRevision, preparableFields: ["arguments"], confirmationRequired: false, requestMapping: { bindingRevision: "verify-1", normalizedInputDigest: request.inputDigest }, evidenceRule: { kind: "bound-read", readCapabilityRef: "cap.orders.read" } } } } }',
      'let runId = ""',
      'const assembly = await createLifecycleGovernanceAssembly({',
      '  dbPath,',
      '  host,',
      '  definitions,',
      '  resolver,',
      '  instanceId: childInstanceId,',
      '  syntheticModel: { model, respond(input) { const hasToolResult = input.messages.some((raw) => typeof raw === "object" && raw !== null && (raw.role === "toolResult" || raw.role === "tool")); if (!hasToolResult) return message([{ type: "toolCall", id: "call_w", name: "orders.write", arguments: { id: "7" } }, { type: "toolCall", id: "call_t", name: "orders.read", arguments: { id: "7" } }], "toolUse"); return message([{ type: "text", text: "child done" }], "stop") } },',
      '  syntheticOutbound: {',
      '    confirmedWrite: { async dispatch(request) { if (scenario === "write-received") { writeFileSync(writesPath, "1"); writeFileSync(markerPath, JSON.stringify({ pid: process.pid, runId, phase: "after-write" })) } else { writeFileSync(markerPath, JSON.stringify({ pid: process.pid, runId, phase: "before-write" })) } await new Promise(() => {}) } },',
      '    boundRead: { async readBound(request) { writeFileSync(childReadsPath, "1"); return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: now } } },',
      '  },',
      '})',
      'const address = (await assembly.app.listen({ host: "127.0.0.1", port: 0 })).replace(/\\/$/, "")',
      'const headers = { "x-test-subject": "actor_a", "x-test-domain": "domain_a", "content-type": "application/json" }',
      'const created = await fetch(address + "/runs", { method: "POST", headers, body: JSON.stringify({ input: "child crash window", routes: [{ path: "/orders" }] }) })',
      'if (created.status !== 202) throw new Error("child create failed " + created.status + " " + await created.text())',
      'runId = (await created.json()).runId',
      'let waitId = ""',
      'for (let attempt = 0; attempt < 400; attempt += 1) {',
      '  const response = await fetch(address + "/runs/" + runId + "/waits", { headers })',
      '  if (response.status === 200) { const body = await response.json(); const approval = body.waits.find((wait) => wait.kind === "approval"); if (approval !== undefined) { waitId = approval.id; break } }',
      '  await new Promise((resolve) => setTimeout(resolve, 10))',
      '}',
      'if (waitId === "") throw new Error("child approval wait missing")',
      'void fetch(address + "/runs/" + runId + "/waits/" + waitId + "/decision", { method: "POST", headers, body: JSON.stringify({ decision: "approve" }) }).catch(() => {})',
      'setInterval(() => {}, 1000)',
    ]
    writeFileSync(scriptPath, childLines.join('\n'), 'utf8')
    type Snapshot = {
      readonly dispatches: readonly {
        readonly dispatch_id: string
        readonly consumed_at: number
        readonly max_attempts: number
        readonly verification_deadline: number
      }[]
      readonly verifications: readonly { readonly attempt_id: string; readonly attempt_number: number; readonly conclusion: string | null }[]
      readonly audits: number
      readonly events: number
      readonly operationUpdated: number
      readonly turnCommits: number
      readonly toolResults: number
      readonly terminals: number
      readonly callConclusion: string | null
      readonly operation:
        { readonly outcome_kind: string | null; readonly outcome_outbound: number | null; readonly outcome_retryable: number | null } | undefined
    }
    const snapshot = (dbPath: string): Snapshot => {
      const read = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const count = (sql: string): number => Number((read.prepare(sql).get() as { count: number }).count)
        return {
          dispatches: read
            .prepare('SELECT dispatch_id, consumed_at, max_attempts, verification_deadline FROM runtime_lifecycle_dispatches ORDER BY dispatch_id')
            .all() as unknown as Snapshot['dispatches'],
          verifications: read
            .prepare('SELECT attempt_id, attempt_number, conclusion FROM runtime_lifecycle_verifications ORDER BY attempt_number')
            .all() as unknown as Snapshot['verifications'],
          audits: count('SELECT COUNT(*) AS count FROM runtime_audit_log'),
          events: count('SELECT COUNT(*) AS count FROM runtime_events'),
          operationUpdated: count("SELECT COUNT(*) AS count FROM runtime_events WHERE type = 'operation.updated'"),
          turnCommits: count("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit'"),
          toolResults: count("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE kind = 'tool_result'"),
          terminals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals'),
          callConclusion:
            (read.prepare('SELECT conclusion FROM runtime_lifecycle_calls ORDER BY ordinal LIMIT 1').get() as { conclusion: string | null } | undefined)
              ?.conclusion ?? null,
          operation: read
            .prepare('SELECT outcome_kind, outcome_outbound, outcome_retryable FROM runtime_operations ORDER BY rowid LIMIT 1')
            .get() as Snapshot['operation'],
        }
      } finally {
        read.close()
      }
    }
    for (const item of scenarios) {
      const path = tempDbPath(`t5-real-${item.key}`)
      const dir = dirname(path)
      const markerPath = join(dir, 'crash.marker.json')
      const writesPath = join(dir, 'actual-writes.txt')
      const childReadsPath = join(dir, 'child-reads.txt')
      const childLog = join(dir, 'crash-child.log')
      const childInstanceId = `inst_child_${item.key}`
      const childFd = openSync(childLog, 'w')
      const child = spawn(
        process.execPath,
        [
          scriptPath,
          pathToFileURL(persistenceEntry).href,
          pathToFileURL(governanceEntry).href,
          path,
          markerPath,
          writesPath,
          childReadsPath,
          childInstanceId,
          item.scenario,
        ],
        { cwd: serverRoot, stdio: ['ignore', childFd, childFd] }
      )
      const childExit = new Promise<number>((resolveExit, rejectExit) => {
        child.on('error', rejectExit)
        child.on('exit', (code) => resolveExit(code ?? 1))
      })
      try {
        await waitFor(async () => existsSync(markerPath), 10_000)
      } catch {
        child.kill('SIGKILL')
        await childExit
        closeSync(childFd)
        throw new Error(`crash child failed before marker (${item.key}): ${readFileSync(childLog, 'utf8')}`)
      }
      const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { pid: number; runId: string; phase: string }
      expect(marker.phase, item.key).toBe(item.childPhase)
      expect(marker.pid, item.key).toBe(child.pid)
      child.kill('SIGKILL')
      await childExit
      closeSync(childFd)
      expect(existsSync(childReadsPath), item.key).toBe(false)
      if (item.expectedWrites === 0) expect(existsSync(writesPath), item.key).toBe(false)
      else expect(readFileSync(writesPath, 'utf8'), item.key).toBe('1')
      const beforeReopen = snapshot(path)
      expect(beforeReopen.dispatches, item.key).toHaveLength(1)
      expect(beforeReopen.dispatches[0]!.consumed_at, item.key).toBeGreaterThan(0)
      expect(beforeReopen.dispatches[0]!.max_attempts, item.key).toBe(3)
      expect(beforeReopen.dispatches[0]!.verification_deadline - beforeReopen.dispatches[0]!.consumed_at, item.key).toBe(300_000)
      expect(beforeReopen.verifications, item.key).toEqual([])
      expect(beforeReopen.turnCommits, item.key).toBe(0)
      expect(beforeReopen.toolResults, item.key).toBe(0)
      expect(beforeReopen.terminals, item.key).toBe(0)
      expect(beforeReopen.callConclusion, item.key).toBeNull()
      const fixture = makeHost()
      const makeParentOptions = (
        instanceId: string,
        counters: { writes: number; reads: number; tails: number; model: number }
      ): LifecycleGovernanceAssemblyOptions =>
        options(path, fixture, {
          definitions: lifecycleDefinitions,
          resolver: {
            async resolve(request) {
              return {
                outcome: 'resolved' as const,
                value: {
                  capabilityRef: request.capabilityRef,
                  revision: request.capabilityRevision,
                  preparableFields: ['arguments'],
                  confirmationRequired: false,
                  requestMapping: { bindingRevision: 'verify-1', normalizedInputDigest: request.inputDigest },
                  evidenceRule: { kind: 'bound-read' as const, readCapabilityRef: 'cap.orders.read' as never },
                },
              }
            },
          },
          instanceId,
          recoveryIntervalMs: 15,
          executionInstances: {
            async isActive(id: string) {
              return id !== childInstanceId
            },
          },
          syntheticModel: {
            model,
            respond() {
              counters.model += 1
              return message([{ type: 'text', text: 'recovered done' }], 'stop')
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                counters.writes += 1
                return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now, evidenceRef: 'parent-write' }
              },
            },
            boundRead: {
              async readBound(request: {
                readonly payloadDigest: string
                readonly originalOperationId: string
                readonly readCapabilityRef: string
                readonly permission: { readonly attemptId: string; readonly dispatchId: string; readonly target: string }
              }) {
                counters.reads += 1
                const baseAttribution = {
                  operationId: request.originalOperationId,
                  dispatchId: request.permission.dispatchId,
                  target: request.permission.target,
                  requestDigest: request.payloadDigest,
                  serialNumber: `sn-${item.key}-after-${counters.reads}`,
                  priorSerialNumber: `sn-${item.key}-before`,
                }
                if (item.attribution === 'empty')
                  return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now }
                if (item.attribution === 'shape-only') {
                  return {
                    requestDigest: request.payloadDigest,
                    attemptId: request.permission.attemptId,
                    responseDigest: 'e'.repeat(64),
                    evidenceRef: `ev-${item.key}-${counters.reads}`,
                    receivedAt: fixture.now,
                  }
                }
                return {
                  requestDigest: item.attribution === 'wrong-identity' ? 'f'.repeat(64) : request.payloadDigest,
                  attemptId: item.attribution === 'wrong-identity' ? `verify_wrong_${counters.reads}` : request.permission.attemptId,
                  responseDigest: 'd'.repeat(64),
                  evidenceRef: `ev-${item.key}-${counters.reads}`,
                  receivedAt: fixture.now,
                  attribution: item.attribution === 'same-sn' ? { ...baseAttribution, priorSerialNumber: baseAttribution.serialNumber } : baseAttribution,
                }
              },
            },
          } as never,
          syntheticCapabilities: {
            async execute() {
              counters.tails += 1
              return { kind: 'succeeded', text: 'tail should not run', isError: false, truncated: false }
            },
          },
        })
      const counters = { writes: 0, reads: 0, tails: 0, model: 0 }
      const reopened = await createLifecycleGovernanceAssembly(makeParentOptions(`inst_parent_${item.key}`, counters))
      assemblies.push(reopened)
      await waitFor(async () => {
        const probe = new DatabaseSync(path, { readOnly: true })
        try {
          return probe.prepare('SELECT 1 FROM runtime_lifecycle_terminals WHERE run_id = ?').get(marker.runId) !== undefined
        } finally {
          probe.close()
        }
      }, 10_000)
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(counters.reads, item.key).toBe(item.expectedReads)
      expect(counters.writes, item.key).toBe(0)
      expect(counters.tails, item.key).toBe(0)
      if (item.expectedWrites === 0) expect(existsSync(writesPath), item.key).toBe(false)
      else expect(readFileSync(writesPath, 'utf8'), item.key).toBe('1')
      const confirmed = snapshot(path)
      expect(confirmed.verifications, item.key).toEqual(
        Array.from({ length: item.expectedAttempts }, (_, index) => ({
          attempt_id: expect.any(String),
          attempt_number: index + 1,
          conclusion: item.expectedConclusion,
        }))
      )
      expect(confirmed.dispatches, item.key).toEqual(beforeReopen.dispatches)
      expect(confirmed.callConclusion, item.key).toBe(item.expectedConclusion)
      expect(confirmed.operation, item.key).toEqual({
        outcome_kind: item.expectedOperation,
        outcome_outbound: 1,
        outcome_retryable: item.expectedOperation === 'succeeded' ? null : 0,
      })
      expect(confirmed.turnCommits, item.key).toBe(1)
      expect(confirmed.toolResults, item.key).toBe(2)
      expect(confirmed.terminals, item.key).toBe(1)
      if (item.expectedConclusion === 'unknown') {
        const probe = new DatabaseSync(path, { readOnly: true })
        try {
          expect(probe.prepare('SELECT status, failure_code, failure_retryable, answer FROM runtime_runs WHERE id = ?').get(marker.runId), item.key).toEqual({
            status: 'failed',
            failure_code: 'OPERATION_OUTCOME_UNKNOWN',
            failure_retryable: 0,
            answer: null,
          })
          expect(counters.model, item.key).toBe(0)
        } finally {
          probe.close()
        }
      }
      const confirmedDelta =
        item.expectedConclusion === 'succeeded' ? { audits: 3, events: 14, operationUpdated: 3 } : { audits: 5, events: 13, operationUpdated: 5 }
      expect(confirmed.audits, item.key).toBe(beforeReopen.audits + confirmedDelta.audits)
      expect(confirmed.events, item.key).toBe(beforeReopen.events + confirmedDelta.events)
      expect(confirmed.operationUpdated, item.key).toBe(beforeReopen.operationUpdated + confirmedDelta.operationUpdated)
      await reopened.close()
      const stable = snapshot(path)
      const second = { writes: 0, reads: 0, tails: 0, model: 0 }
      const secondReopen = await createLifecycleGovernanceAssembly(makeParentOptions(`inst_second_${item.key}`, second))
      assemblies.push(secondReopen)
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(second, item.key).toEqual({ writes: 0, reads: 0, tails: 0, model: 0 })
      expect(snapshot(path), item.key).toEqual(stable)
    }
  }, 90_000)

  it('replays a persisted but unpaired confirmed write result through recovery without rewrite or reread', async () => {
    const path = prepare('a1-unpaired-result')
    const scope = { subjectId: 'actor_a', domainId: 'domain_a' }
    const store = openLifecycleGovernedSqliteStore(path)
    let runId: string
    try {
      const accepted = await store.admission.acceptRun({
        scope,
        commandId: 'seed_accept' as never,
        target: { kind: 'new-conversation', title: 'Seed' },
        text: 'seed write',
        request: { requestDigest: 'a'.repeat(64) },
        now: 1_000,
        routes: [{ path: '/orders' }],
      })
      if (!accepted.ok || accepted.value.kind !== 'committed') throw new Error('seed admission failed')
      runId = accepted.value.value.run.id as string
      const lifecycle = store.lifecycle!
      const seedOwner = { instanceId: 'inst_seed', epoch: 1 }
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'seed_claim' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner: seedOwner,
        now: 2_000,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'seed_plan' as never,
        runId: runId as never,
        owner: seedOwner,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_seed' as never,
        assistantEntryId: 'entry_seed',
        assistantText: 'confirming write',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: 'call_w',
            operationId: 'op_seed_write' as never,
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
            inputRevision: 1,
            argsSummary: '{"tool":"orders.write"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"7"}',
            capabilityRef: 'cap.orders.write',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-write',
            evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' },
            actualAction: 'write',
            actualTarget: 'orders/7',
            wait: {
              waitId: 'wait_seed' as never,
              operationId: 'op_seed_write' as never,
              kind: 'confirmation',
              inputRevision: 1,
              deadline: 90_000,
            },
          },
        ],
        initialWait: null,
      })
      if (!planned.ok) throw new Error(planned.failure.message)
      const approved = await lifecycle.resolveWait({
        scope,
        commandId: 'seed_approve' as never,
        runId: runId as never,
        waitId: 'wait_seed' as never,
        expectedInputRevision: 1,
        decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
        now: 2_002,
      })
      if (!approved.ok || approved.value.approval === undefined) throw new Error('seed approval missing')
      const consumed = await lifecycle.consumeWriteDispatch({
        scope,
        commandId: 'seed_consume' as never,
        runId: runId as never,
        owner: seedOwner,
        operationId: 'op_seed_write' as never,
        expectedCheckpointRevision: 3,
        expectedInputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        approval: approved.value.approval,
        permissionRef: 'perm_seed' as never,
        permissionValidUntil: 80_000,
        actualAction: 'write',
        actualTarget: 'orders/7',
        requestDigest: 'b'.repeat(64) as never,
        dispatchId: 'dispatch_seed' as never,
        now: 2_010,
        batchId: 'batch_seed' as never,
        waitId: 'wait_seed' as never,
        verifyPlan: {
          readCapabilityRef: 'cap.orders.read' as never,
          verificationRevision: 'binding-write',
          boundReadTarget: 'orders/7',
          maxAttempts: 2,
          verificationDeadline: 50_000,
        },
      })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const stateAfterConsume = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!stateAfterConsume.ok) throw new Error(stateAfterConsume.failure.message)
      const outcome = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'seed_outcome' as never,
        dispatchId: 'dispatch_seed' as never,
        expectedCheckpointRevision: stateAfterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: stateAfterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'succeeded', conclusion: 'succeeded', recordedAt: 2_020 },
        now: 2_020,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!outcome.ok) throw new Error(outcome.failure.message)
      const stateAfterOutcome = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!stateAfterOutcome.ok) throw new Error(stateAfterOutcome.failure.message)
      const released = await lifecycle.releaseRun({
        scope,
        commandId: 'seed_release' as never,
        runId: runId as never,
        expectedCheckpointRevision: stateAfterOutcome.value.checkpointRevision,
        owner: seedOwner,
        now: 2_025,
      })
      if (!released.ok) throw new Error(released.failure.message)
      const beforeClose = new DatabaseSync(path, { readOnly: true })
      try {
        const operation = beforeClose.prepare('SELECT outcome_kind, outcome_outbound FROM runtime_operations WHERE id = ?').get('op_seed_write') as {
          outcome_kind: string
          outcome_outbound: number
        }
        expect(operation).toEqual({ outcome_kind: 'succeeded', outcome_outbound: 1 })
        const call = beforeClose.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ?').get(runId) as { conclusion: string }
        expect(call.conclusion).toBe('succeeded')
        const dispatches = (beforeClose.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId) as { count: number })
          .count
        expect(dispatches).toBe(1)
        const commits = (
          beforeClose.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").get(runId) as {
            count: number
          }
        ).count
        expect(commits).toBe(0)
        const terminals = (beforeClose.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number })
          .count
        expect(terminals).toBe(0)
        const run = beforeClose.prepare('SELECT status FROM runtime_runs WHERE id = ?').get(runId) as { status: string }
        expect(['completed', 'failed', 'cancelled']).not.toContain(run.status)
      } finally {
        beforeClose.close()
      }
    } finally {
      store.close()
    }
    const fixture = makeHost()
    let writes = 0
    let reads = 0
    let modelCalls = 0
    let tails = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        definitions: [
          {
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
            capabilityRef: 'cap.orders.write',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-write',
            parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
            confirmation: true,
          },
        ],
        recoveryIntervalMs: 15,
        syntheticOutbound: {
          confirmedWrite: {
            async dispatch() {
              writes += 1
              return { requestDigest: 'c'.repeat(64), attemptId: 'attempt_unexpected' as never, receivedAt: fixture.now }
            },
          },
          boundRead: {
            async readBound() {
              reads += 1
              return { requestDigest: 'c'.repeat(64), attemptId: 'attempt_unexpected' as never, receivedAt: fixture.now }
            },
          },
        } as never,
        syntheticCapabilities: {
          async execute() {
            tails += 1
            return { kind: 'succeeded', text: 'must not run', isError: false, truncated: false }
          },
        },
        syntheticModel: {
          model,
          async respond(input) {
            modelCalls += 1
            const hasToolResult = input.messages.some((raw) => {
              if (typeof raw !== 'object' || raw === null) return false
              const role = (raw as { role?: unknown }).role
              return role === 'toolResult' || role === 'tool'
            })
            return hasToolResult ? message([{ type: 'text', text: 'recovered answer' }], 'stop') : message([], 'stop')
          },
        },
      })
    )
    assemblies.push(assembly)
    await waitFor(async () => {
      const probe = new DatabaseSync(path, { readOnly: true })
      try {
        return (probe.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get() as { count: number }).count === 1
      } finally {
        probe.close()
      }
    }, 5000)
    expect(writes).toBe(0)
    expect(reads).toBe(0)
    expect(tails).toBe(0)
    expect(modelCalls).toBe(1)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const call = db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ?').get(runId) as { conclusion: string }
      expect(call.conclusion).toBe('succeeded')
      const receipts = (
        db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").get(runId) as {
          count: number
        }
      ).count
      expect(receipts).toBe(1)
      const terminal = db.prepare('SELECT outcome FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { outcome: string }
      expect(terminal.outcome).toBe('completed')
      const terminals = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count
      expect(terminals).toBe(1)
      const finished = (db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId) as { count: number })
        .count
      expect(finished).toBe(1)
      const dispatches = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId) as { count: number }).count
      expect(dispatches).toBe(1)
    } finally {
      db.close()
    }
  })

  it('recovers a real child crash after a determined result audit and before turn commit, pairs once from original references, then the first model reads that pairing', async () => {
    const serverRoot = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../..')
    const persistenceEntry = resolve(serverRoot, 'node_modules/@eosway/lodestar-persistence/dist/index.js')
    expect(existsSync(persistenceEntry), `missing built persistence at ${persistenceEntry}`).toBe(true)
    const privateOut = mkdtempSync(join(serverRoot, '.tmp-private-card6-'))
    tempDirs.push(privateOut)
    const governanceEntry = join(privateOut, 'lifecycle-governance-assembly.js')
    const tsdownEntry = resolve(serverRoot, 'node_modules/tsdown/dist/run.mjs')
    const buildCode = await new Promise<number>((resolveExit, rejectExit) => {
      const build = spawn(
        process.execPath,
        [tsdownEntry, 'test/support/integration/lifecycle-governance-assembly.ts', '--out-dir', privateOut, '--format', 'esm', '--no-dts', '--clean'],
        {
          cwd: serverRoot,
          stdio: 'ignore',
        }
      )
      build.on('error', rejectExit)
      build.on('exit', (code) => resolveExit(code ?? 1))
    })
    expect(buildCode).toBe(0)
    expect(existsSync(governanceEntry), `missing private governance at ${governanceEntry}`).toBe(true)
    const scriptDir = mkdtempSync(join(tmpdir(), 'lodestar-p02-30-server-card6-child-'))
    tempDirs.push(scriptDir)
    const scriptPath = join(scriptDir, 'card6-child.mjs')
    const lifecycleDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    const childLines = [
      "import { writeFileSync } from 'node:fs'",
      "import { DatabaseSync } from 'node:sqlite'",
      'const [persistenceUrl, governanceUrl, dbPath, markerPath, writesPath, childReadsPath, childInstanceId] = process.argv.slice(2)',
      'const persistence = await import(persistenceUrl)',
      'const { createLifecycleGovernanceAssembly } = await import(governanceUrl)',
      'const base = persistence.openSqliteStore(dbPath)',
      'base.close()',
      'persistence.enableLifecycleGovernance(dbPath)',
      'let now = 1700000000000',
      'let proofSeq = 0',
      'let runId = ""',
      'let stopped = false',
      'const stopAfterOutcome = () => {',
      '  if (stopped) return',
      '  try {',
      '    const probe = new DatabaseSync(dbPath, { readOnly: true })',
      '    try {',
      '      const operation = probe.prepare("SELECT outcome_kind FROM runtime_operations ORDER BY rowid LIMIT 1").get()',
      '      const commits = probe.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE kind = \'turn.commit\'").get()',
      '      if (operation !== undefined && operation.outcome_kind === "succeeded" && Number(commits.count) === 0) {',
      '        stopped = true',
      '        writeFileSync(markerPath, JSON.stringify({ pid: process.pid, runId, phase: "outcome-before-pair" }))',
      '        while (true) {}',
      '      }',
      '    } finally {',
      '      probe.close()',
      '    }',
      '  } catch {}',
      '}',
      'const host = {',
      '  authority: { async authorize(request) { proofSeq += 1; return { outcome: "granted", scope: request.scope, validUntil: now + 60000, proofRef: "proof_card6_" + proofSeq, fieldScope: request.fieldScope } } },',
      '  clock: { now: () => { stopAfterOutcome(); return now } },',
      '  async resolveTrustedRequest(request) {',
      '    const subject = request.headers["x-test-subject"]',
      '    const domain = request.headers["x-test-domain"]',
      '    if (typeof subject !== "string" || typeof domain !== "string") return { kind: "identity-error", code: "missing_identity" }',
      '    return { kind: "trusted", context: { scope: { subjectId: subject, domainId: domain }, authorizationRef: "child_ref", isCurrent: () => true } }',
      '  },',
      '  observeInvalidation() { return () => {} },',
      '}',
      'const definitions = [{ toolName: "orders.write", toolKind: "business.command", riskLevel: "R2", capabilityRef: "cap.orders.write", capabilityRevision: "1", bindingRevision: "binding-write", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false }, confirmation: true }]',
      'const model = { id: "synthetic-model", name: "Synthetic", provider: "synthetic", api: "openai-completions", baseUrl: "http://127.0.0.1:0", contextWindow: 128000, maxTokens: 1024 }',
      'const message = (content, stopReason) => ({ role: "assistant", content, api: "openai-completions", provider: "synthetic", model: "synthetic-model", stopReason, timestamp: Date.now(), usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })',
      'const resolver = { async resolve(request) { return { outcome: "resolved", value: { capabilityRef: request.capabilityRef, revision: request.capabilityRevision, preparableFields: ["arguments"], confirmationRequired: false, requestMapping: { bindingRevision: "verify-1", normalizedInputDigest: request.inputDigest }, evidenceRule: { kind: "bound-read", readCapabilityRef: "cap.orders.read" } } } } }',
      'const assembly = await createLifecycleGovernanceAssembly({',
      '  dbPath,',
      '  host,',
      '  definitions,',
      '  resolver,',
      '  instanceId: childInstanceId,',
      '  syntheticModel: { model, respond(input) { const hasToolResult = input.messages.some((raw) => typeof raw === "object" && raw !== null && (raw.role === "toolResult" || raw.role === "tool")); if (!hasToolResult) return message([{ type: "toolCall", id: "call_card6", name: "orders.write", arguments: { id: "7" } }], "toolUse"); return message([{ type: "text", text: "child done" }], "stop") } },',
      '  syntheticOutbound: {',
      '    confirmedWrite: { async dispatch(request) { writeFileSync(writesPath, "1"); return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: now, evidenceRef: "ev-card6-write" } } },',
      '    boundRead: { async readBound(request) { writeFileSync(childReadsPath, "1"); return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: now } } },',
      '  },',
      '})',
      'const address = (await assembly.app.listen({ host: "127.0.0.1", port: 0 })).replace(/\\/$/, "")',
      'const headers = { "x-test-subject": "actor_a", "x-test-domain": "domain_a", "content-type": "application/json" }',
      'const created = await fetch(address + "/runs", { method: "POST", headers, body: JSON.stringify({ input: "card6 crash", routes: [{ path: "/orders" }] }) })',
      'if (created.status !== 202) throw new Error("child create failed " + created.status + " " + await created.text())',
      'runId = (await created.json()).runId',
      'let waitId = ""',
      'for (let attempt = 0; attempt < 400; attempt += 1) {',
      '  const response = await fetch(address + "/runs/" + runId + "/waits", { headers })',
      '  if (response.status === 200) { const body = await response.json(); const approval = body.waits.find((wait) => wait.kind === "approval"); if (approval !== undefined) { waitId = approval.id; break } }',
      '  await new Promise((resolve) => setTimeout(resolve, 10))',
      '}',
      'if (waitId === "") throw new Error("child approval wait missing")',
      'void fetch(address + "/runs/" + runId + "/waits/" + waitId + "/decision", { method: "POST", headers, body: JSON.stringify({ decision: "approve" }) }).catch(() => {})',
      'setInterval(() => {}, 1000)',
    ]
    writeFileSync(scriptPath, childLines.join('\n'), 'utf8')
    type Card6Snapshot = {
      readonly dispatches: readonly {
        readonly dispatch_id: string
        readonly consumed_at: number
        readonly max_attempts: number
        readonly verification_deadline: number
      }[]
      readonly verifications: readonly { readonly attempt_id: string; readonly attempt_number: number; readonly conclusion: string | null }[]
      readonly audits: number
      readonly events: number
      readonly operationUpdated: number
      readonly turnCommits: number
      readonly toolResults: number
      readonly assistantMessages: number
      readonly entries: number
      readonly terminals: number
      readonly terminalOutcome: string | null
      readonly runStatus: string
      readonly callConclusion: string | null
      readonly callResultRef: string | null
      readonly operation:
        | {
            readonly outcome_kind: string | null
            readonly outcome_outbound: number | null
            readonly outcome_retryable: number | null
            readonly outcome_audit_id: string | null
          }
        | undefined
      readonly outcomeAuditPresent: boolean
    }
    const snapshot = (dbPath: string): Card6Snapshot => {
      const read = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const count = (sql: string): number => Number((read.prepare(sql).get() as { count: number }).count)
        const operation = read
          .prepare('SELECT outcome_kind, outcome_outbound, outcome_retryable, outcome_audit_id FROM runtime_operations ORDER BY rowid LIMIT 1')
          .get() as Card6Snapshot['operation']
        const call = read.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls ORDER BY ordinal LIMIT 1').get() as
          { conclusion: string | null; result_ref: string | null } | undefined
        const terminal = read.prepare('SELECT outcome FROM runtime_lifecycle_terminals ORDER BY rowid LIMIT 1').get() as { outcome: string } | undefined
        const run = read.prepare('SELECT status FROM runtime_runs ORDER BY rowid LIMIT 1').get() as { status: string }
        const outcomeAuditId = operation?.outcome_audit_id ?? null
        return {
          dispatches: read
            .prepare('SELECT dispatch_id, consumed_at, max_attempts, verification_deadline FROM runtime_lifecycle_dispatches ORDER BY dispatch_id')
            .all() as unknown as Card6Snapshot['dispatches'],
          verifications: read
            .prepare('SELECT attempt_id, attempt_number, conclusion FROM runtime_lifecycle_verifications ORDER BY attempt_number')
            .all() as unknown as Card6Snapshot['verifications'],
          audits: count('SELECT COUNT(*) AS count FROM runtime_audit_log'),
          events: count('SELECT COUNT(*) AS count FROM runtime_events'),
          operationUpdated: count("SELECT COUNT(*) AS count FROM runtime_events WHERE type = 'operation.updated'"),
          turnCommits: count("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit'"),
          toolResults: count("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE kind = 'tool_result'"),
          assistantMessages: count("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE kind = 'assistant_message'"),
          entries: count('SELECT COUNT(*) AS count FROM runtime_session_entries'),
          terminals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals'),
          terminalOutcome: terminal?.outcome ?? null,
          runStatus: run.status,
          callConclusion: call?.conclusion ?? null,
          callResultRef: call?.result_ref ?? null,
          operation,
          outcomeAuditPresent:
            outcomeAuditId !== null && read.prepare('SELECT 1 AS found FROM runtime_audit_log WHERE id = ?').get(outcomeAuditId) !== undefined,
        }
      } finally {
        read.close()
      }
    }
    const path = tempDbPath('card6-real')
    const dir = dirname(path)
    const markerPath = join(dir, 'outcome.marker.json')
    const writesPath = join(dir, 'actual-writes.txt')
    const childReadsPath = join(dir, 'child-reads.txt')
    const childLog = join(dir, 'card6-child.log')
    const childInstanceId = 'inst_card6_child'
    const childFd = openSync(childLog, 'w')
    const child = spawn(
      process.execPath,
      [scriptPath, pathToFileURL(persistenceEntry).href, pathToFileURL(governanceEntry).href, path, markerPath, writesPath, childReadsPath, childInstanceId],
      { cwd: serverRoot, stdio: ['ignore', childFd, childFd] }
    )
    const childExit = new Promise<number>((resolveExit, rejectExit) => {
      child.on('error', rejectExit)
      child.on('exit', (code) => resolveExit(code ?? 1))
    })
    try {
      await waitFor(async () => existsSync(markerPath), 10_000)
    } catch {
      child.kill('SIGKILL')
      await childExit
      closeSync(childFd)
      throw new Error(`card6 child failed before marker: ${readFileSync(childLog, 'utf8')}`)
    }
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { pid: number; runId: string; phase: string }
    expect(marker.phase).toBe('outcome-before-pair')
    expect(marker.pid).toBe(child.pid)
    child.kill('SIGKILL')
    await childExit
    closeSync(childFd)
    expect(readFileSync(writesPath, 'utf8')).toBe('1')
    expect(existsSync(childReadsPath)).toBe(false)
    const beforeReopen = snapshot(path)
    expect(beforeReopen.dispatches).toHaveLength(1)
    expect(beforeReopen.dispatches[0]!.consumed_at).toBeGreaterThan(0)
    expect(beforeReopen.verifications).toEqual([])
    expect(beforeReopen.turnCommits).toBe(0)
    expect(beforeReopen.toolResults).toBe(0)
    expect(beforeReopen.assistantMessages).toBe(0)
    expect(beforeReopen.entries).toBe(1)
    expect(beforeReopen.terminals).toBe(0)
    expect(beforeReopen.terminalOutcome).toBeNull()
    expect(['completed', 'failed', 'cancelled']).not.toContain(beforeReopen.runStatus)
    expect(beforeReopen.callConclusion).toBe('succeeded')
    expect(beforeReopen.operation).toMatchObject({ outcome_kind: 'succeeded', outcome_outbound: 1, outcome_retryable: null })
    expect(beforeReopen.operation?.outcome_audit_id).toEqual(expect.any(String))
    expect(beforeReopen.callResultRef).toBe(beforeReopen.operation?.outcome_audit_id)
    expect(beforeReopen.outcomeAuditPresent).toBe(true)
    const dbIdentity = new DatabaseSync(path, { readOnly: true })
    let originalToolCallId = ''
    let originalOperationId: string
    let originalBatchId: string
    let originalOutcomeAuditId: string
    try {
      const callRow = dbIdentity.prepare('SELECT tool_call_id, operation_id, batch_id FROM runtime_lifecycle_calls ORDER BY ordinal LIMIT 1').get() as {
        tool_call_id: string
        operation_id: string
        batch_id: string
      }
      originalToolCallId = callRow.tool_call_id
      originalOperationId = callRow.operation_id
      originalBatchId = callRow.batch_id
      originalOutcomeAuditId = beforeReopen.operation?.outcome_audit_id ?? ''
    } finally {
      dbIdentity.close()
    }
    const fixture = makeHost()
    let modelObservation:
      { readonly turnCommits: number; readonly toolResults: number; readonly terminals: number; readonly messages: readonly unknown[] } | undefined
    const makeParentOptions = (
      instanceId: string,
      counters: { writes: number; reads: number; tails: number; model: number },
      captureModel: boolean
    ): LifecycleGovernanceAssemblyOptions =>
      options(path, fixture, {
        definitions: lifecycleDefinitions,
        resolver: {
          async resolve(request) {
            return {
              outcome: 'resolved' as const,
              value: {
                capabilityRef: request.capabilityRef,
                revision: request.capabilityRevision,
                preparableFields: ['arguments'],
                confirmationRequired: false,
                requestMapping: { bindingRevision: 'verify-1', normalizedInputDigest: request.inputDigest },
                evidenceRule: { kind: 'bound-read' as const, readCapabilityRef: 'cap.orders.read' as never },
              },
            }
          },
        },
        instanceId,
        recoveryIntervalMs: 15,
        executionInstances: {
          async isActive(id: string) {
            return id !== childInstanceId
          },
        },
        syntheticModel: {
          model,
          respond(input) {
            counters.model += 1
            if (captureModel) {
              const observed = snapshot(path)
              modelObservation = {
                turnCommits: observed.turnCommits,
                toolResults: observed.toolResults,
                terminals: observed.terminals,
                messages: input.messages,
              }
            }
            return message([{ type: 'text', text: 'recovered paired answer' }], 'stop')
          },
        },
        syntheticOutbound: {
          confirmedWrite: {
            async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
              counters.writes += 1
              return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now, evidenceRef: 'parent-write' }
            },
          },
          boundRead: {
            async readBound(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
              counters.reads += 1
              return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now }
            },
          },
        } as never,
        syntheticCapabilities: {
          async execute() {
            counters.tails += 1
            return { kind: 'succeeded', text: 'must not run', isError: false, truncated: false }
          },
        },
      })
    const counters = { writes: 0, reads: 0, tails: 0, model: 0 }
    const reopened = await createLifecycleGovernanceAssembly(makeParentOptions('inst_parent_card6', counters, true))
    assemblies.push(reopened)
    await waitFor(async () => {
      const probe = new DatabaseSync(path, { readOnly: true })
      try {
        return Number((probe.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get() as { count: number }).count) === 1
      } finally {
        probe.close()
      }
    }, 10_000)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(counters).toEqual({ writes: 0, reads: 0, tails: 0, model: 1 })
    expect(modelObservation).toBeDefined()
    expect(modelObservation!.turnCommits).toBe(1)
    expect(modelObservation!.toolResults).toBe(1)
    expect(modelObservation!.terminals).toBe(0)
    const modelMessages = modelObservation!.messages as readonly Record<string, unknown>[]
    const modelJson = JSON.stringify(modelObservation!.messages)
    expect(modelJson).toContain(originalToolCallId)
    expect(modelMessages.some((entry) => (entry.role === 'toolResult' || entry.role === 'tool') && JSON.stringify(entry).includes(originalToolCallId))).toBe(
      true
    )
    const confirmed = snapshot(path)
    expect(confirmed.dispatches).toEqual(beforeReopen.dispatches)
    expect(confirmed.verifications).toEqual([])
    expect(confirmed.turnCommits).toBe(1)
    expect(confirmed.toolResults).toBe(1)
    expect(confirmed.assistantMessages).toBe(beforeReopen.assistantMessages + 2)
    expect(confirmed.entries).toBe(beforeReopen.entries + 3)
    expect(confirmed.terminals).toBe(1)
    expect(confirmed.terminalOutcome).toBe('completed')
    expect(confirmed.runStatus).toBe('completed')
    expect(confirmed.callConclusion).toBe('succeeded')
    expect(confirmed.callResultRef).toBe(originalOutcomeAuditId)
    expect(confirmed.operation).toEqual(beforeReopen.operation)
    expect(confirmed.outcomeAuditPresent).toBe(true)
    expect(confirmed.audits).toBe(beforeReopen.audits)
    expect(confirmed.events).toBe(beforeReopen.events + 8)
    expect(confirmed.operationUpdated).toBe(beforeReopen.operationUpdated)
    const dbAfter = new DatabaseSync(path, { readOnly: true })
    try {
      const receipt = dbAfter.prepare("SELECT target_id FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit'").all() as { target_id: string }[]
      expect(receipt).toEqual([{ target_id: originalBatchId }])
      const toolResultRow = dbAfter
        .prepare("SELECT tool_operation_id, tool_status, tool_text, tool_is_error FROM runtime_session_entries WHERE kind = 'tool_result'")
        .all() as { tool_operation_id: string; tool_status: string; tool_text: string; tool_is_error: number }[]
      expect(toolResultRow).toEqual([{ tool_operation_id: originalOperationId, tool_status: 'succeeded', tool_text: '操作完成。', tool_is_error: 0 }])
    } finally {
      dbAfter.close()
    }
    await reopened.close()
    const stable = snapshot(path)
    const second = { writes: 0, reads: 0, tails: 0, model: 0 }
    const secondReopen = await createLifecycleGovernanceAssembly(makeParentOptions('inst_second_card6', second, false))
    assemblies.push(secondReopen)
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(second).toEqual({ writes: 0, reads: 0, tails: 0, model: 0 })
    expect(snapshot(path)).toEqual(stable)
  }, 90_000)

  it('verifies a cancelled terminal consumed-unknown dispatch with valid attribution and zero model or rewrite', async () => {
    const path = prepare('cancel-late-verify')
    const scope = { subjectId: 'actor_a', domainId: 'domain_a' }
    const store = openLifecycleGovernedSqliteStore(path)
    let runId: string
    let checkpointBeforeVerify: number
    try {
      const accepted = await store.admission.acceptRun({
        scope,
        commandId: 'cancel_seed_accept' as never,
        target: { kind: 'new-conversation', title: 'Cancel verify' },
        text: 'seed cancelled write',
        request: { requestDigest: 'a'.repeat(64) },
        now: 1_000,
        routes: [{ path: '/orders' }],
      })
      if (!accepted.ok || accepted.value.kind !== 'committed') throw new Error('seed admission failed')
      runId = accepted.value.value.run.id as string
      const lifecycle = store.lifecycle!
      const seedOwner = { instanceId: 'inst_cancel_seed', epoch: 1 }
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: 'cancel_seed_claim' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner: seedOwner,
        now: 2_000,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: 'cancel_seed_plan' as never,
        runId: runId as never,
        owner: seedOwner,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: 'batch_cancel_seed' as never,
        assistantEntryId: 'entry_cancel_seed',
        assistantText: 'confirming cancelled write',
        capsetRef: 'lifecycle',
        plannedAt: 2_001,
        calls: [
          {
            toolCallId: 'call_w',
            operationId: 'op_cancel_seed' as never,
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
            inputRevision: 1,
            argsSummary: '{"tool":"orders.write"}',
            argsDigest: 'b'.repeat(64),
            executionArgs: '{"id":"7"}',
            capabilityRef: 'cap.orders.write',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-write',
            evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' },
            actualAction: 'write',
            actualTarget: 'orders/7',
            wait: {
              waitId: 'wait_cancel_seed' as never,
              operationId: 'op_cancel_seed' as never,
              kind: 'confirmation',
              inputRevision: 1,
              deadline: 90_000,
            },
          },
        ],
        initialWait: null,
      })
      if (!planned.ok) throw new Error(planned.failure.message)
      const approved = await lifecycle.resolveWait({
        scope,
        commandId: 'cancel_seed_approve' as never,
        runId: runId as never,
        waitId: 'wait_cancel_seed' as never,
        expectedInputRevision: 1,
        decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
        now: 2_002,
      })
      if (!approved.ok || approved.value.approval === undefined) throw new Error('seed approval missing')
      const consumed = await lifecycle.consumeWriteDispatch({
        scope,
        commandId: 'cancel_seed_consume' as never,
        runId: runId as never,
        owner: seedOwner,
        operationId: 'op_cancel_seed' as never,
        expectedCheckpointRevision: 3,
        expectedInputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        approval: approved.value.approval,
        permissionRef: 'perm_cancel_seed' as never,
        permissionValidUntil: 1_700_000_200_000,
        actualAction: 'write',
        actualTarget: 'orders/7',
        requestDigest: 'b'.repeat(64) as never,
        dispatchId: 'dispatch_cancel_seed' as never,
        now: 2_010,
        batchId: 'batch_cancel_seed' as never,
        waitId: 'wait_cancel_seed' as never,
        verifyPlan: {
          readCapabilityRef: 'cap.orders.read' as never,
          verificationRevision: 'binding-write',
          boundReadTarget: 'orders/7',
          maxAttempts: 2,
          verificationDeadline: 1_700_000_100_000,
        },
      })
      if (!consumed.ok) throw new Error(consumed.failure.message)
      const afterConsume = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!afterConsume.ok) throw new Error(afterConsume.failure.message)
      const unknown = await lifecycle.recordWriteOutcome({
        scope,
        commandId: 'cancel_seed_unknown' as never,
        dispatchId: 'dispatch_cancel_seed' as never,
        expectedCheckpointRevision: afterConsume.value.checkpointRevision,
        nextProgress: { checkpointRevision: afterConsume.value.checkpointRevision + 1, eventSequence: 0 },
        outcome: { status: 'unknown', conclusion: 'unknown', recordedAt: 2_020 },
        now: 2_020,
        inputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
      })
      if (!unknown.ok) throw new Error(unknown.failure.message)
      const afterUnknown = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!afterUnknown.ok) throw new Error(afterUnknown.failure.message)
      const finalized = await lifecycle.finalizeRun({
        scope,
        commandId: 'cancel_seed_final' as never,
        runId: runId as never,
        expectedCheckpointRevision: afterUnknown.value.checkpointRevision,
        expectedOwner: seedOwner,
        outcome: 'cancelled',
        cancelRequested: true,
        now: 2_030,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
      const afterFinal = await lifecycle.readLifecycleRunState({ scope, runId: runId as never })
      if (!afterFinal.ok) throw new Error(afterFinal.failure.message)
      checkpointBeforeVerify = afterFinal.value.checkpointRevision
    } finally {
      store.close()
    }
    const fixture = makeHost()
    let writes = 0
    let reads = 0
    let tails = 0
    let modelCalls = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        definitions: [
          {
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
            capabilityRef: 'cap.orders.write',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-write',
            parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
            confirmation: true,
          },
        ],
        recoveryIntervalMs: 15,
        syntheticOutbound: {
          confirmedWrite: {
            async dispatch() {
              writes += 1
              return { requestDigest: 'c'.repeat(64), attemptId: 'attempt_unexpected' as never, receivedAt: fixture.now }
            },
          },
          boundRead: {
            async readBound(request: {
              readonly payloadDigest: string
              readonly originalOperationId: string
              readonly readCapabilityRef: string
              readonly permission: { readonly attemptId: string; readonly dispatchId: string; readonly target: string }
            }) {
              reads += 1
              return {
                requestDigest: request.payloadDigest,
                attemptId: request.permission.attemptId,
                receivedAt: fixture.now,
                responseDigest: 'f'.repeat(64),
                evidenceRef: `ev-cancel-read:${request.payloadDigest}`,
                attribution: {
                  operationId: request.originalOperationId,
                  dispatchId: request.permission.dispatchId,
                  target: request.permission.target,
                  requestDigest: request.payloadDigest,
                  serialNumber: 'sn-cancel-after',
                  priorSerialNumber: 'sn-cancel-before',
                },
              }
            },
          },
        } as never,
        syntheticCapabilities: {
          async execute() {
            tails += 1
            return { kind: 'succeeded', text: 'must not run', isError: false, truncated: false }
          },
        },
        syntheticModel: {
          model,
          async respond() {
            modelCalls += 1
            return message([{ type: 'text', text: 'must not fabricate' }], 'stop')
          },
        },
      })
    )
    assemblies.push(assembly)
    await waitFor(async () => {
      const probe = new DatabaseSync(path, { readOnly: true })
      try {
        const op = probe.prepare('SELECT outcome_kind FROM runtime_operations WHERE id = ?').get('op_cancel_seed') as { outcome_kind?: string }
        return op.outcome_kind === 'succeeded'
      } finally {
        probe.close()
      }
    }, 5000)
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(reads).toBe(1)
    expect(writes).toBe(0)
    expect(tails).toBe(0)
    expect(modelCalls).toBe(0)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const run = db.prepare('SELECT status, answer, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId) as {
        status: string
        answer: string | null
        checkpoint_revision: number
      }
      expect(run).toEqual({ status: 'cancelled', answer: null, checkpoint_revision: checkpointBeforeVerify })
      const terminal = db.prepare('SELECT outcome, answer_entry_id FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as {
        outcome: string
        answer_entry_id: string | null
      }
      expect(terminal).toEqual({ outcome: 'cancelled', answer_entry_id: null })
      const call = db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ?').get(runId) as { conclusion: string }
      expect(call.conclusion).toBe('unknown')
      const op = db.prepare('SELECT outcome_kind, outcome_outbound FROM runtime_operations WHERE id = ?').get('op_cancel_seed') as {
        outcome_kind: string
        outcome_outbound: number
      }
      expect(op).toEqual({ outcome_kind: 'succeeded', outcome_outbound: 1 })
      const dispatches = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId) as { count: number }).count
      expect(dispatches).toBe(1)
      const finished = (db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId) as { count: number })
        .count
      expect(finished).toBe(1)
      const commits = (
        db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").get(runId) as { count: number }
      ).count
      expect(commits).toBe(0)
      const verification = db.prepare('SELECT conclusion FROM runtime_lifecycle_verifications WHERE dispatch_id = ?').all('dispatch_cancel_seed')
      expect(verification).toEqual([{ conclusion: 'succeeded' }])
      const updated = (
        db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'operation.updated'").get(runId) as { count: number }
      ).count
      expect(Number(updated)).toBeGreaterThanOrEqual(2)
    } finally {
      db.close()
    }
  })

  it('4a authority denial and read-proof expiry produce zero verification attempts and reads for a cancelled terminal dispatch', async () => {
    for (const mode of ['denied-read', 'expired-read'] as const) {
      const path = prepare(`4a-${mode}`)
      const seeded = await seedCancelledUnknown(path, `4a_${mode.replace('-', '_')}`)
      const fixture = makeHost()
      const authCalls: Array<{
        readonly action: string
        readonly purpose: string
        readonly target: string
        readonly fieldScope?: readonly string[]
        readonly now: number
      }> = []
      const originalAuthorize = fixture.host.authority.authorize.bind(fixture.host.authority)
      let allowInvoke = mode === 'denied-read' ? false : true
      let delayedOnce = false
      ;(fixture.host as unknown as { authority: { authorize: (request: Record<string, unknown>) => Promise<unknown> } }).authority = {
        async authorize(request) {
          authCalls.push({
            action: String(request.action),
            purpose: String(request.purpose),
            target: String(request.target),
            ...(Array.isArray(request.fieldScope) ? { fieldScope: request.fieldScope as readonly string[] } : {}),
            now: Number(request.now),
          })
          if (request.action === 'capability.invoke') {
            if (mode === 'denied-read' && !allowInvoke) return { outcome: 'denied', reason: 'revoked' }
            if (mode === 'expired-read') {
              if (!delayedOnce) {
                delayedOnce = true
                await new Promise((resolve) => setTimeout(resolve, 50))
                fixture.now += 1_000
                return {
                  outcome: 'granted',
                  scope: request.scope,
                  validUntil: Number(request.now) + 500,
                  proofRef: 'proof_expired_read',
                  fieldScope: request.fieldScope,
                }
              }
              return { outcome: 'denied', reason: 'revoked' }
            }
          }
          return await originalAuthorize(request as never)
        },
      }
      const beforeDb = new DatabaseSync(path, { readOnly: true })
      const eventCounts = (db: DatabaseSync): { total: number; operationUpdated: number; runFinished: number } => {
        const total = Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(seeded.runId) as { count: number }).count)
        const operationUpdated = Number(
          (db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'operation.updated'").get(seeded.runId) as { count: number })
            .count
        )
        const runFinished = Number(
          (
            db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(seeded.runId) as {
              count: number
            }
          ).count
        )
        return { total, operationUpdated, runFinished }
      }
      const before = eventCounts(beforeDb)
      beforeDb.close()
      let writes = 0
      let reads = 0
      let models = 0
      let tails = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: [
            {
              toolName: 'orders.write',
              toolKind: 'business.command',
              riskLevel: 'R2',
              capabilityRef: 'cap.orders.write',
              capabilityRevision: '1' as never,
              bindingRevision: 'binding-write',
              parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
              confirmation: true,
            },
          ],
          recoveryIntervalMs: 20,
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch() {
                writes += 1
                return { requestDigest: 'c'.repeat(64), attemptId: 'attempt_unexpected' as never, receivedAt: fixture.now }
              },
            },
            boundRead: {
              async readBound(request: {
                readonly payloadDigest: string
                readonly originalOperationId: string
                readonly permission: { readonly attemptId: string; readonly dispatchId?: string; readonly target: string }
              }) {
                reads += 1
                return {
                  requestDigest: request.payloadDigest,
                  attemptId: request.permission.attemptId,
                  receivedAt: fixture.now,
                  responseDigest: 'f'.repeat(64),
                  evidenceRef: `ev-4a-read:${request.payloadDigest}`,
                  attribution: {
                    operationId: request.originalOperationId,
                    dispatchId: request.permission.dispatchId ?? seeded.dispatchId,
                    target: request.permission.target,
                    requestDigest: request.payloadDigest,
                    serialNumber: 'sn-4a-after',
                    priorSerialNumber: 'sn-4a-before',
                  },
                }
              },
            },
          } as never,
          syntheticCapabilities: {
            async execute() {
              tails += 1
              return { kind: 'succeeded', text: 'must not run', isError: false, truncated: false }
            },
          },
          syntheticModel: {
            model,
            async respond() {
              models += 1
              return message([{ type: 'text', text: 'must not fabricate' }], 'stop')
            },
          },
        })
      )
      assemblies.push(assembly)
      await new Promise((resolve) => setTimeout(resolve, 140))
      expect(reads, mode).toBe(0)
      expect(writes, mode).toBe(0)
      expect(models, mode).toBe(0)
      expect(tails, mode).toBe(0)
      expect(
        authCalls.some((call) => call.action === 'capability.invoke'),
        mode
      ).toBe(true)
      const zeroDb = new DatabaseSync(path, { readOnly: true })
      try {
        const verifications = Number(
          (
            zeroDb.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications WHERE dispatch_id = ?').get(seeded.dispatchId) as {
              count: number
            }
          ).count
        )
        expect(verifications, mode).toBe(0)
        expect(eventCounts(zeroDb), mode).toEqual(before)
        const op = zeroDb.prepare('SELECT outcome_kind, outcome_outbound FROM runtime_operations WHERE id = ?').get(seeded.operationId) as {
          outcome_kind: string
          outcome_outbound: number
        }
        expect(op, mode).toEqual({ outcome_kind: 'unknown', outcome_outbound: 1 })
      } finally {
        zeroDb.close()
      }
      if (mode === 'denied-read') {
        allowInvoke = true
        await waitFor(async () => {
          const probe = new DatabaseSync(path, { readOnly: true })
          try {
            const op = probe.prepare('SELECT outcome_kind FROM runtime_operations WHERE id = ?').get(seeded.operationId) as {
              outcome_kind?: string
            }
            return op.outcome_kind === 'succeeded'
          } finally {
            probe.close()
          }
        }, 5000)
        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(reads).toBe(1)
        expect(writes).toBe(0)
        expect(models).toBe(0)
        expect(tails).toBe(0)
        expect(authCalls.some((call) => call.action === 'capability.invoke' && call.target === '/capabilities/cap.read/targets/orders%2F7')).toBe(true)
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          const verifications = db
            .prepare('SELECT attempt_number, conclusion, permission_valid_until, receipt_json FROM runtime_lifecycle_verifications WHERE dispatch_id = ?')
            .all(seeded.dispatchId) as Array<{ attempt_number: number; conclusion: string; permission_valid_until: number; receipt_json: string }>
          expect(verifications).toHaveLength(1)
          expect(verifications[0]).toMatchObject({ attempt_number: 1, conclusion: 'succeeded', permission_valid_until: 1_700_000_060_000 })
          expect(Object.keys(JSON.parse(verifications[0]!.receipt_json) as Record<string, unknown>).sort()).toEqual([
            'auditId',
            'checkpointRevision',
            'eventSequence',
            'inputConclusion',
            'matchedOperation',
            'receipt',
            'v',
          ])
          const after = eventCounts(db)
          expect(after.total - before.total).toBe(1)
          expect(after.operationUpdated - before.operationUpdated).toBe(1)
          expect(after.runFinished - before.runFinished).toBe(0)
          const run = db.prepare('SELECT status, answer, checkpoint_revision FROM runtime_runs WHERE id = ?').get(seeded.runId) as {
            status: string
            answer: string | null
            checkpoint_revision: number
          }
          expect(run).toEqual({ status: 'cancelled', answer: null, checkpoint_revision: seeded.checkpoint })
          const call = db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ?').get(seeded.runId) as { conclusion: string }
          expect(call.conclusion).toBe('unknown')
          const dispatchCount = Number(
            (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(seeded.runId) as { count: number }).count
          )
          expect(dispatchCount).toBe(1)
          const commits = Number(
            (
              db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'").get(seeded.runId) as {
                count: number
              }
            ).count
          )
          expect(commits).toBe(0)
          const op = db.prepare('SELECT outcome_kind, outcome_outbound, outcome_audit_id FROM runtime_operations WHERE id = ?').get(seeded.operationId) as {
            outcome_kind: string
            outcome_outbound: number
            outcome_audit_id: string
          }
          expect(op.outcome_kind).toBe('succeeded')
          expect(op.outcome_outbound).toBe(1)
          expect(
            Number(
              (
                db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE operation_id = ? AND details_json IS NOT NULL').get(seeded.operationId) as {
                  count: number
                }
              ).count
            )
          ).toBe(0)
        } finally {
          db.close()
        }
      } else {
        await new Promise((resolve) => setTimeout(resolve, 80))
      }
      await assembly.close()
      const closedIndex = assemblies.indexOf(assembly)
      if (closedIndex >= 0) assemblies.splice(closedIndex, 1)
    }
  })

  it('4b reads verification receipt over live authority with only the whitelist public and zero writes', async () => {
    const readFields = [
      'operation',
      'operation.operationId',
      'operation.scope',
      'operation.scope.subjectId',
      'operation.scope.domainId',
      'operation.runId',
      'operation.dispatchId',
      'operation.attemptId',
      'operation.conclusion',
      'operation.resultRef',
      'operation.evidenceRef',
      'operation.recordedAt',
      'operation.resultText',
      'operation.isError',
      'operation.truncated',
      'evidenceRef',
      'progress',
      'progress.checkpointRevision',
      'progress.eventSequence',
      'receipt',
      'receipt.id',
      'receipt.scope',
      'receipt.scope.subjectId',
      'receipt.scope.domainId',
      'receipt.commandId',
      'receipt.target',
      'receipt.target.runId',
      'receipt.target.operationId',
      'receipt.requestDigest',
      'receipt.committedAt',
      'event',
      'event.id',
      'event.scope',
      'event.scope.subjectId',
      'event.scope.domainId',
      'event.conversationId',
      'event.runId',
      'event.sequence',
      'event.kind',
      'event.committedAt',
    ]
    const shapePaths = (value: unknown, prefix = ''): string[] => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return prefix === '' ? [] : [prefix]
      return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
        const path = prefix === '' ? key : `${prefix}.${key}`
        return typeof child === 'object' && child !== null && !Array.isArray(child) ? [path, ...shapePaths(child, path)] : [path]
      })
    }
    const path = prepare('4b-receipt-read')
    const seeded = await seedCancelledUnknown(path, '4b_receipt')
    const evidenceDigest = 'e'.repeat(64)
    let attemptId: string
    const seedStore = openLifecycleGovernedSqliteStore(path)
    try {
      const scope = { subjectId: 'actor_a', domainId: 'domain_a' }
      const claimed = await seedStore.lifecycle!.claimVerificationAttempt({
        scope,
        commandId: 'cmd_4b_receipt_claim' as never,
        operationId: seeded.operationId as never,
        dispatchId: seeded.dispatchId as never,
        capabilityRevision: '1' as never,
        verificationRevision: 'binding-write',
        expectedAttempts: 0,
        maxAttempts: 2,
        permissionRef: 'perm_4b_receipt' as never,
        boundReadTarget: 'orders/7',
        deadline: 1_700_000_100_000,
        permissionValidUntil: 1_700_000_060_000,
        now: 1_700_000_000_000,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      attemptId = claimed.value.attempt.attemptId as string
      const recorded = await seedStore.lifecycle!.recordVerificationEvidence({
        scope,
        commandId: 'cmd_4b_receipt_evidence' as never,
        attemptId: attemptId as never,
        operationId: seeded.operationId as never,
        dispatchId: seeded.dispatchId as never,
        verificationRevision: 'binding-write',
        evidenceDigest: evidenceDigest as never,
        conclusion: 'unknown',
        matchedOperation: false,
        nextProgress: { checkpointRevision: 0, eventSequence: 0 },
        now: 1_700_000_001_000,
      })
      if (!recorded.ok) throw new Error(recorded.failure.message)
      expect(recorded.value.operation.conclusion).toBe('unknown')
    } finally {
      seedStore.close()
    }
    const snapshot = (): string => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return JSON.stringify({
          run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(seeded.runId),
          operation: db.prepare('SELECT * FROM runtime_operations WHERE id = ?').get(seeded.operationId),
          verifications: db.prepare('SELECT * FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number').all(seeded.dispatchId),
          audits: db.prepare('SELECT * FROM runtime_audit_log WHERE operation_id = ? ORDER BY id').all(seeded.operationId),
          events: db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(seeded.runId),
          receipts: db.prepare('SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY kind, command_id').all(seeded.runId),
        })
      } finally {
        db.close()
      }
    }
    const fixture = makeHost()
    const authorizeCalls: Array<{ action: string; purpose: string; target: string; fieldScope?: readonly string[] }> = []
    let denyReceipt = false
    const originalAuthority = fixture.host.authority
    const wrappedHost: GovernanceHost = {
      ...fixture.host,
      authority: {
        async authorize(request) {
          authorizeCalls.push({
            action: request.action,
            purpose: request.purpose,
            target: request.target,
            ...(request.fieldScope === undefined ? {} : { fieldScope: request.fieldScope }),
          })
          if (request.action === 'operation.verification.receipt' && denyReceipt) return { outcome: 'denied', reason: 'revoked' }
          return await originalAuthority.authorize(request)
        },
      },
    }
    const assembly = await createLifecycleGovernanceAssembly(options(path, fixture, { host: wrappedHost }))
    assemblies.push(assembly)
    const ctx = { scope: { subjectId: 'actor_a', domainId: 'domain_a' }, authorizationRef: 'ref', isCurrent: () => true }
    const input = {
      commandId: 'cmd_4b_receipt_evidence',
      attemptId,
      operationId: seeded.operationId,
      dispatchId: seeded.dispatchId,
      verificationRevision: 'binding-write',
      evidenceDigest: evidenceDigest as never,
      conclusion: 'unknown' as const,
      matchedOperation: false,
    }
    const before = snapshot()
    const ok = await assembly.lifecycle.readVerificationReceipt(ctx as never, input as never)
    expect(ok.kind).toBe('ok')
    if (ok.kind !== 'ok') throw new Error('expected ok')
    const receiptCalls = authorizeCalls.filter((call) => call.action === 'operation.verification.receipt')
    expect(receiptCalls).toHaveLength(1)
    expect(receiptCalls[0]).toMatchObject({
      purpose: 'read',
      target: `/runs/${seeded.runId}/operations/${seeded.operationId}/dispatches/${seeded.dispatchId}/verifications/${attemptId}/receipt`,
    })
    expect(receiptCalls[0]!.fieldScope).toEqual(readFields)
    expect(shapePaths(ok.value).sort()).toEqual([...readFields].sort())
    expect(ok.value.operation).toMatchObject({
      operationId: seeded.operationId,
      runId: seeded.runId,
      dispatchId: seeded.dispatchId,
      attemptId,
      conclusion: 'unknown',
      resultText: '操作结果不明。',
      isError: true,
      truncated: false,
    })
    expect(ok.value.progress.checkpointRevision).toBe(seeded.checkpoint)
    expect(ok.value.progress.eventSequence).toBeGreaterThanOrEqual(0)
    expect(ok.value.receipt.target).toEqual({ runId: seeded.runId, operationId: seeded.operationId })
    expect(ok.value.receipt.scope).toEqual({ subjectId: 'actor_a', domainId: 'domain_a' })
    expect(ok.value.receipt.scope).toEqual(ok.value.operation.scope)
    expect(ok.value.receipt.scope).toEqual(ok.value.event.scope)
    const okText = JSON.stringify(ok.value)
    expect(okText).not.toContain('inputConclusion')
    expect(okText).not.toContain('matchedOperation')
    expect(okText).not.toContain(evidenceDigest)
    expect(snapshot()).toBe(before)
    const originalNow = fixture.now
    fixture.now = 1_700_000_500_000
    const stalePermissionRead = await assembly.lifecycle.readVerificationReceipt(ctx as never, input as never)
    expect(stalePermissionRead.kind).toBe('ok')
    if (stalePermissionRead.kind === 'ok') expect(stalePermissionRead.value.receipt.scope).toEqual(ok.value.receipt.scope)
    expect(snapshot()).toBe(before)
    fixture.now = originalNow

    for (const mutated of [
      { ...input, conclusion: 'succeeded' as const },
      { ...input, matchedOperation: true },
      { ...input, conclusion: 'succeeded' as const, matchedOperation: true },
    ]) {
      const conflict = await assembly.lifecycle.readVerificationReceipt(ctx as never, mutated as never)
      expect(conflict).toEqual({ kind: 'conflict', code: 'verification_receipt_conflict' })
      expect(snapshot()).toBe(before)
    }
    denyReceipt = true
    for (const candidate of [input, { ...input, conclusion: 'failed' as const }]) {
      const denied = await assembly.lifecycle.readVerificationReceipt(ctx as never, candidate as never)
      expect(denied.kind).toBe('not-found')
    }
    denyReceipt = false
    const authBefore = authorizeCalls.length
    const wrongScope = await assembly.lifecycle.readVerificationReceipt(
      { ...ctx, scope: { subjectId: 'actor_b', domainId: 'domain_a' } } as never,
      input as never
    )
    expect(wrongScope.kind).toBe('not-found')
    expect(authorizeCalls.length).toBe(authBefore)
    expect(snapshot()).toBe(before)

    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a' }
    const snapshotResponse = await fetch(`${base}/runs/${seeded.runId}/snapshot`, { headers })
    expect(snapshotResponse.status).toBe(200)
    const snapshotText = await snapshotResponse.text()
    const eventsResponse = await fetch(`${base}/runs/${seeded.runId}/events`, { headers })
    expect(eventsResponse.status).toBe(200)
    const eventsText = await eventsResponse.text()
    const readDb = new DatabaseSync(path, { readOnly: true })
    let conversationId: string
    let receiptId: string
    let admissionScope: { subjectId: string; domainId: string } | undefined
    try {
      const admission = readDb
        .prepare('SELECT conversation_id, subject_id, domain_id FROM runtime_governance_run_admissions WHERE run_id = ?')
        .get(seeded.runId) as {
        conversation_id: string
        subject_id: string
        domain_id: string
      }
      conversationId = admission.conversation_id
      admissionScope = { subjectId: admission.subject_id, domainId: admission.domain_id }
      const row = readDb.prepare('SELECT receipt_json FROM runtime_lifecycle_verifications WHERE attempt_id = ?').get(attemptId) as {
        receipt_json: string
      }
      receiptId = (JSON.parse(row.receipt_json) as { receipt: { id: string } }).receipt.id
    } finally {
      readDb.close()
    }
    expect(ok.value.receipt.scope).toEqual(admissionScope)
    const entriesResponse = await fetch(`${base}/conversations/${conversationId}/entries`, { headers })
    expect(entriesResponse.status).toBe(200)
    const entriesText = await entriesResponse.text()
    for (const text of [snapshotText, eventsText, entriesText]) {
      expect(text).not.toContain('inputConclusion')
      expect(text).not.toContain('matchedOperation')
      expect(text).not.toContain('receipt_json')
      expect(text).not.toContain(receiptId)
    }
    expect(eventsText).toContain('operation.updated')
    expect(snapshot()).toBe(before)
  })

  it('13b reads the original turn commit receipt after a lost response and reopen without rewriting or driving', async () => {
    const path = prepare('13b-private-read')
    const fixture = makeHost()
    let modelCalls = 0
    let executes = 0
    const makeAssembly = () =>
      createLifecycleGovernanceAssembly(
        options(path, fixture, {
          instanceId: 'inst_13b_private',
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              executes += 1
              return { kind: 'succeeded', text: 'result:orders.read', isError: false, truncated: false }
            },
          },
        })
      )
    const first = await makeAssembly()
    assemblies.push(first)
    const base = await listen(first)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input: 'read order', routes: [{ path: '/orders' }] }),
    })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
    })
    expect(modelCalls).toBe(2)
    expect(executes).toBe(1)
    let batch: { batch_id: string; assistant_entry_id: string; assistant_text: string }
    let callRows: Array<{ tool_call_id: string; operation_id: string; result_ref: string; conclusion: string }>
    let receiptRow: { command_id: string; target_id: string; digest: string; receipt_id: string; result_json: string; committed_at: number }
    let ownerEpoch: number
    {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        batch = db
          .prepare('SELECT batch_id, assistant_entry_id, assistant_text FROM runtime_lifecycle_batches WHERE run_id = ? ORDER BY ordinal')
          .get(runId) as typeof batch
        callRows = db
          .prepare('SELECT tool_call_id, operation_id, result_ref, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? AND batch_id = ? ORDER BY ordinal')
          .all(runId, batch.batch_id) as typeof callRows
        receiptRow = db
          .prepare(
            "SELECT command_id, target_id, digest, receipt_id, result_json, committed_at FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'"
          )
          .get(runId) as typeof receiptRow
        const owner = db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId) as {
          owner_instance: string | null
          owner_epoch: number
        }
        ownerEpoch = Number(owner.owner_epoch)
      } finally {
        db.close()
      }
    }
    const storedResult = JSON.parse(receiptRow.result_json) as {
      readonly completion: CommitTurnInput['completion']
      readonly nextProgress: { readonly checkpointRevision: number; readonly eventSequence: number }
      readonly progress: { readonly checkpointRevision: number; readonly eventSequence: number }
    }
    expect(receiptRow.target_id).toBe(batch.batch_id)
    expect(receiptRow.command_id).toBe(`commit_${batch.batch_id}`)
    const expectedCheckpointRevision = storedResult.nextProgress.checkpointRevision - 1
    const originalInput: CommitTurnInput = {
      scope: { subjectId: 'actor_a', domainId: 'domain_a' } as never,
      commandId: receiptRow.command_id as never,
      runId: runId as never,
      owner: { instanceId: 'inst_13b_private', epoch: ownerEpoch },
      expectedProgress: {
        checkpointRevision: expectedCheckpointRevision as never,
        eventSequence: storedResult.nextProgress.eventSequence,
      },
      expectedCheckpointRevision: expectedCheckpointRevision as never,
      batchId: batch.batch_id as never,
      assistant: {
        messageId: batch.assistant_entry_id,
        toolCallIds: callRows.map((call) => call.tool_call_id),
        contentDigest: digestText(batch.assistant_text) as never,
        createdAt: receiptRow.committed_at,
      },
      results: callRows.map((call) => ({
        toolCallId: call.tool_call_id,
        operationId: call.operation_id as never,
        resultRef: call.result_ref,
        conclusion: call.conclusion as never,
        committedAt: receiptRow.committed_at,
      })),
      completion: storedResult.completion,
      nextProgress: storedResult.nextProgress as never,
      now: receiptRow.committed_at,
    }
    await first.close()
    const firstIndex = assemblies.indexOf(first)
    if (firstIndex >= 0) assemblies.splice(firstIndex, 1)
    const authorityRequests: Array<{
      readonly action: string
      readonly purpose: string
      readonly target: string
      readonly fieldScope?: readonly string[]
    }> = []
    const originalAuthorize = fixture.host.authority.authorize.bind(fixture.host.authority)
    let allowReceiptRead = true
    ;(fixture.host as unknown as { authority: { authorize: (request: Record<string, unknown>) => Promise<unknown> } }).authority = {
      async authorize(request) {
        authorityRequests.push({
          action: String(request.action),
          purpose: String(request.purpose),
          target: String(request.target),
          ...(Array.isArray(request.fieldScope) ? { fieldScope: request.fieldScope as readonly string[] } : {}),
        })
        if (request.action === 'turn.commit.receipt' && !allowReceiptRead) return { outcome: 'denied', reason: 'revoked' }
        return await originalAuthorize(request as never)
      },
    }
    const reopened = await makeAssembly()
    assemblies.push(reopened)
    const expectedReceiptFields = [
      'receipt.id',
      'receipt.scope',
      'receipt.scope.subjectId',
      'receipt.scope.domainId',
      'receipt.commandId',
      'receipt.target',
      'receipt.target.runId',
      'receipt.requestDigest',
      'receipt.committedAt',
      'progress.checkpointRevision',
      'progress.eventSequence',
      'continuation',
    ]
    const snapshot = (): string => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return JSON.stringify({
          run: db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(runId),
          lifecycleRun: db.prepare('SELECT * FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId),
          batches: db.prepare('SELECT * FROM runtime_lifecycle_batches WHERE run_id = ? ORDER BY ordinal').all(runId),
          calls: db.prepare('SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId),
          receipts: db.prepare('SELECT * FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY kind, command_id').all(runId),
          entries: db
            .prepare(
              'SELECT * FROM runtime_session_entries WHERE conversation_id = (SELECT conversation_id FROM runtime_governance_run_admissions WHERE run_id = ?) ORDER BY seq'
            )
            .all(runId),
          events: db.prepare('SELECT * FROM runtime_events WHERE run_id = ? ORDER BY seq').all(runId),
          audits: db.prepare('SELECT * FROM runtime_audit_log WHERE run_id = ? ORDER BY id').all(runId),
          operations: db.prepare('SELECT * FROM runtime_operations WHERE run_id = ? ORDER BY id').all(runId),
          terminals: db.prepare('SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?').all(runId),
          verifications: db
            .prepare(
              'SELECT v.* FROM runtime_lifecycle_verifications v JOIN runtime_lifecycle_dispatches d ON d.dispatch_id = v.dispatch_id WHERE d.run_id = ? ORDER BY v.attempt_id'
            )
            .all(runId),
        })
      } finally {
        db.close()
      }
    }
    const before = snapshot()
    const ctx: TrustedResourceRequest = {
      scope: { subjectId: 'actor_a', domainId: 'domain_a' } as never,
      authorizationRef: 'lifecycle-host' as never,
      isCurrent: () => true,
    }
    const read = await reopened.lifecycle.readCommitTurnReceipt(ctx, originalInput)
    expect(read.kind).toBe('ok')
    if (read.kind === 'ok') {
      expect(read.value.events).toEqual([])
      expect(read.value.progress).toEqual(storedResult.progress)
      expect(read.value.continuation).toBe('continue')
      expect(read.value.receipt).toMatchObject({
        id: receiptRow.receipt_id,
        commandId: receiptRow.command_id,
        target: { runId },
        requestDigest: receiptRow.digest,
        committedAt: receiptRow.committed_at,
        scope: { subjectId: 'actor_a', domainId: 'domain_a' },
      })
    }
    const receiptTarget = `/runs/${encodeURIComponent(runId)}/batches/${encodeURIComponent(batch.batch_id)}/receipts/${encodeURIComponent(receiptRow.command_id)}`
    const receiptRequests = authorityRequests.filter((request) => request.action === 'turn.commit.receipt')
    expect(receiptRequests).toHaveLength(1)
    expect(receiptRequests[0]).toEqual({
      action: 'turn.commit.receipt',
      purpose: 'read',
      target: receiptTarget,
      fieldScope: expectedReceiptFields,
    })
    expect(fixture.calls).toContainEqual({
      action: 'turn.commit.receipt',
      purpose: 'read',
      target: receiptTarget,
    })
    expect(snapshot()).toBe(before)
    expect(modelCalls).toBe(2)
    expect(executes).toBe(1)
    const denied = await reopened.lifecycle.readCommitTurnReceipt({ ...ctx, isCurrent: () => false }, originalInput)
    expect(denied).toEqual({ kind: 'not-found' })
    expect(authorityRequests.filter((request) => request.action === 'turn.commit.receipt')).toHaveLength(1)
    allowReceiptRead = false
    const authorityDenied = await reopened.lifecycle.readCommitTurnReceipt(ctx, originalInput)
    expect(authorityDenied).toEqual({ kind: 'not-found' })
    const deniedRequests = authorityRequests.filter((request) => request.action === 'turn.commit.receipt')
    expect(deniedRequests).toHaveLength(2)
    expect(deniedRequests[1]).toEqual({
      action: 'turn.commit.receipt',
      purpose: 'read',
      target: receiptTarget,
      fieldScope: expectedReceiptFields,
    })
    expect(snapshot()).toBe(before)
    allowReceiptRead = true
    const restored = await reopened.lifecycle.readCommitTurnReceipt(ctx, originalInput)
    expect(restored.kind).toBe('ok')
    if (restored.kind === 'ok') expect(restored.value.receipt).toEqual(read.kind === 'ok' ? read.value.receipt : undefined)
    expect(snapshot()).toBe(before)
    const wrongReference = await reopened.lifecycle.readCommitTurnReceipt(ctx, {
      ...originalInput,
      expectedCheckpointRevision: (expectedCheckpointRevision + 1) as never,
      expectedProgress: { ...originalInput.expectedProgress, checkpointRevision: (expectedCheckpointRevision + 1) as never },
    })
    expect(wrongReference).toEqual({ kind: 'conflict', code: 'turn_commit_receipt_conflict' })
    const missingBatch = await reopened.lifecycle.readCommitTurnReceipt(ctx, {
      ...originalInput,
      batchId: 'batch_missing' as never,
    })
    expect(missingBatch).toEqual({ kind: 'conflict', code: 'turn_commit_receipt_conflict' })
    expect(authorityRequests.filter((request) => request.action === 'turn.commit.receipt').every((request) => request.target === receiptTarget)).toBe(true)
    const wrongScope = await reopened.lifecycle.readCommitTurnReceipt({ ...ctx, scope: { subjectId: 'actor_b', domainId: 'domain_a' } as never }, originalInput)
    expect(wrongScope).toEqual({ kind: 'not-found' })
    expect(snapshot()).toBe(before)
    expect(modelCalls).toBe(2)
    expect(executes).toBe(1)
  })

  it('performs zero outbound when confirmed write port is missing, authority is revoked, or assembly closes', async () => {
    const path = prepare('a1-missing-port')
    const fixture = makeHost()
    let ordinary = 0
    let modelCalls = 0
    const writeDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        definitions: writeDefinitions,
        syntheticCapabilities: {
          async execute() {
            ordinary += 1
            return { kind: 'succeeded', text: 'must not run', isError: false, truncated: false }
          },
        },
        syntheticModel: {
          model,
          respond() {
            modelCalls += 1
            return message([{ type: 'toolCall', id: 'call_w', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'no port' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status}`)
    const runId = ((await created.json()) as { runId: string }).runId
    let waitId = ''
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { waits: Array<{ id: string; kind: string }> }
      const approval = body.waits.find((wait) => wait.kind === 'approval')
      if (approval === undefined) return false
      waitId = approval.id
      return true
    })
    const decided = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve' }),
    })
    if (decided.status !== 200 && decided.status !== 201) throw new Error(`decision failed ${decided.status}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(ordinary).toBe(0)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const dispatches = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get() as { count: number }).count
      const terminals = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get() as { count: number }).count
      expect(dispatches).toBe(0)
      expect(terminals).toBe(0)
    } finally {
      db.close()
    }
    await assembly.close()
    expect(modelCalls).toBe(1)
    expect(ordinary).toBe(0)
  })

  it('bounds shutdown while model, authority or execute hangs and releases the store lock without late effects', async () => {
    for (const mode of ['model-hang', 'authority-hang', 'execute-hang'] as const) {
      const path = prepare(`a11-${mode}`)
      const fixture = makeHost()
      let entered = 0
      let releaseHang: (() => void) | undefined
      const hang = <T>(result: T): Promise<T> =>
        new Promise<T>((resolve) => {
          releaseHang = () => resolve(result)
        })
      if (mode === 'authority-hang') {
        const original = fixture.host.authority.authorize.bind(fixture.host.authority)
        ;(fixture.host as { authority: { authorize: (request: unknown) => Promise<unknown> } }).authority = {
          async authorize(request: unknown) {
            if ((request as { action?: string }).action === 'model.request') {
              entered += 1
              return await hang({
                outcome: 'granted',
                scope: (request as { scope: unknown }).scope,
                validUntil: fixture.now + 60_000,
                proofRef: 'proof_released',
                fieldScope: (request as { fieldScope?: unknown }).fieldScope,
              })
            }
            return await original(request as never)
          },
        }
      }
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 20,
          syntheticCapabilities: {
            async execute() {
              if (mode === 'execute-hang') {
                entered += 1
                return await hang({ kind: 'succeeded', text: 'late', isError: false, truncated: false })
              }
              return { kind: 'succeeded', text: 'ok', isError: false, truncated: false }
            },
          },
          syntheticModel: {
            model,
            respond() {
              if (mode === 'model-hang') {
                entered += 1
                return hang(message([{ type: 'text', text: 'late stop' }], 'stop'))
              }
              return message([{ type: 'toolCall', id: 'call_r', name: 'orders.read', arguments: { id: '7' } }], 'toolUse')
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'hang' }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status}`)
      await waitFor(async () => entered >= 1, 4000)
      const started = Date.now()
      await Promise.race([assembly.close(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3000))])
      expect(Date.now() - started).toBeLessThan(2500)
      const afterClose = entered
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(entered).toBe(afterClose)
      expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
      releaseHang?.()
      await waitFor(async () => {
        try {
          const probe = openLifecycleGovernedSqliteStore(path)
          probe.close()
          return true
        } catch {
          return false
        }
      }, 5000)
    }
  }, 20_000)

  it('8a stops new HTTP admission once close is requested and refuses new connections', async () => {
    const path = prepare('8a-http-stop')
    const fixture = makeHost()
    let modelCalls = 0
    let admitEntered = 0
    let releaseAdmit: (() => void) | undefined
    fixture.setAuthorityGate({
      action: 'run.accept',
      entered: () => {
        admitEntered += 1
      },
      release: new Promise<void>((resolve) => {
        releaseAdmit = resolve
      }),
    })
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        authorityTimeoutMs: 800,
        recoveryIntervalMs: 20,
        syntheticModel: {
          model,
          respond() {
            modelCalls += 1
            return message([{ type: 'text', text: 'must not run' }], 'stop')
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const gatedRequest = fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'stop admission' }) })
      .then(async (response) => ({ status: response.status, text: await response.text() }))
      .catch((error: unknown) => ({ error: String(error) }))
    await waitFor(async () => admitEntered >= 1, 4_000)
    const started = Date.now()
    const closing = assembly.close()
    await new Promise((resolve) => setTimeout(resolve, 40))
    let lateStatus: number | string | undefined
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 500)
    try {
      const late = await fetch(`${base}/runs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input: 'after close' }),
        signal: controller.signal,
      })
      lateStatus = late.status === 200 ? ((await late.json()) as { code?: string }).code : late.status
    } catch {
      lateStatus = undefined
    } finally {
      clearTimeout(timer)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    releaseAdmit?.()
    expect(lateStatus === undefined || lateStatus === 'not_found' || (typeof lateStatus === 'number' && lateStatus >= 400)).toBe(true)
    const firstResult = await Promise.race([
      gatedRequest,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('gated request did not finish')), 1_000)),
    ])
    if ('status' in firstResult) expect(firstResult.status).not.toBe(202)
    await Promise.race([closing, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3_000))])
    expect(Date.now() - started).toBeLessThan(2_500)
    const afterController = new AbortController()
    const afterTimer = setTimeout(() => afterController.abort(), 500)
    let afterStatus: number | string | undefined
    try {
      const after = await fetch(`${base}/runs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input: 'after close returned' }),
        signal: afterController.signal,
      })
      afterStatus = after.status === 200 ? ((await after.json()) as { code?: string }).code : after.status
    } catch {
      afterStatus = undefined
    } finally {
      clearTimeout(afterTimer)
    }
    expect(afterStatus === undefined || afterStatus === 'not_found' || (typeof afterStatus === 'number' && afterStatus >= 400)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const probe = openLifecycleGovernedSqliteStore(path)
    probe.close()
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const runs = Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as { count: number }).count)
      const admissions = Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_governance_run_admissions').get() as { count: number }).count)
      expect(runs).toBe(0)
      expect(admissions).toBe(0)
      expect(modelCalls).toBe(0)
      expect(admitEntered).toBe(1)
    } finally {
      db.close()
    }
  }, 15_000)

  it('8a gates preparation resolver and ordinary execution before entry and while their Promise is in flight', async () => {
    const modes = ['resolver-pre-entry', 'resolver-entered', 'resolver-resolves-then-close', 'ordinary-entered'] as const
    for (const mode of modes) {
      const path = prepare(`8a-${mode}`)
      const fixture = makeHost()
      let modelCalls = 0
      let resolverCalls = 0
      let resolverEntered = 0
      let executorCalls = 0
      let executorEntered = 0
      let releaseResolver: (() => void) | undefined
      let releaseExecutor: (() => void) | undefined
      let closePromise: Promise<void> | undefined
      let closeStartedAt = 0
      const resolution = (request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string }) => ({
        outcome: 'resolved' as const,
        value: {
          capabilityRef: request.capabilityRef,
          revision: request.capabilityRevision,
          preparableFields: ['arguments'],
          confirmationRequired: false,
          requestMapping: { bindingRevision: 'binding-1', normalizedInputDigest: request.inputDigest },
          evidenceRule: { kind: 'operation-result' as const },
        },
      })
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          instanceId: `inst_8a_${mode.replaceAll('-', '_')}`,
          recoveryIntervalMs: 20,
          resolver: {
            resolve(request) {
              resolverCalls += 1
              if (mode === 'resolver-resolves-then-close') {
                closeStartedAt = Date.now()
                closePromise = assembly.close()
                return Promise.resolve(resolution(request)) as never
              }
              if (mode === 'resolver-entered' && resolverCalls === 1) {
                resolverEntered += 1
                return new Promise((resolve) => {
                  releaseResolver = () => resolve(resolution(request) as never)
                }) as never
              }
              return Promise.resolve(resolution(request)) as never
            },
          },
          syntheticCapabilities: {
            execute() {
              executorCalls += 1
              if (mode === 'ordinary-entered') {
                executorEntered += 1
                return new Promise((resolve) => {
                  releaseExecutor = () => resolve({ kind: 'succeeded', text: 'late', isError: false, truncated: false })
                })
              }
              return Promise.resolve({ kind: 'succeeded', text: 'ok', isError: false, truncated: false })
            },
          },
          syntheticModel: {
            model,
            respond() {
              modelCalls += 1
              if (mode === 'resolver-pre-entry') {
                closeStartedAt = Date.now()
                closePromise = assembly.close()
                return message([{ type: 'toolCall', id: 'call_pre', name: 'orders.read', arguments: { id: '1' } }], 'toolUse')
              }
              if (mode === 'resolver-entered') {
                return message(
                  [
                    { type: 'toolCall', id: 'call_one', name: 'orders.read', arguments: { id: '1' } },
                    { type: 'toolCall', id: 'call_two', name: 'orders.read', arguments: { id: '2' } },
                  ],
                  'toolUse'
                )
              }
              return message([{ type: 'toolCall', id: 'call_one', name: 'orders.read', arguments: { id: '1' } }], 'toolUse')
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: mode }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      const readSnapshot = () => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return JSON.stringify({
            runs: db.prepare('SELECT id, status FROM runtime_runs WHERE id = ?').get(runId),
            owner: db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId),
            batches: db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_batches WHERE run_id = ?').get(runId),
            calls: db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId),
            operations: db.prepare('SELECT status, outcome_kind FROM runtime_operations WHERE run_id = ? ORDER BY rowid').all(runId),
            events: db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId),
            eventTypes: db.prepare('SELECT type FROM runtime_events WHERE run_id = ? ORDER BY seq').all(runId),
            terminals: db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId),
          })
        } finally {
          db.close()
        }
      }
      const waitOpen = async () => {
        await waitFor(async () => {
          try {
            const probe = openLifecycleGovernedSqliteStore(path)
            probe.close()
            return true
          } catch {
            return false
          }
        }, 5_000)
      }
      if (mode === 'resolver-pre-entry') {
        await waitFor(async () => closePromise !== undefined, 4_000)
        await Promise.race([closePromise!, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3_000))])
        expect(Date.now() - closeStartedAt).toBeLessThan(2_500)
        await waitOpen()
        const after = JSON.parse(readSnapshot()) as {
          runs: { status: string }
          batches: { count: number }
          calls: unknown[]
          operations: unknown[]
          terminals: { count: number }
          owner: { owner_instance: string | null }
        }
        expect(modelCalls).toBe(1)
        expect(resolverCalls).toBe(0)
        expect(executorCalls).toBe(0)
        expect(after.runs).toEqual({ id: runId, status: 'queued' })
        expect(Number(after.batches.count)).toBe(0)
        expect(after.calls).toHaveLength(0)
        expect(after.operations).toHaveLength(0)
        expect(Number(after.terminals.count)).toBe(0)
        expect(after.owner.owner_instance).toBeNull()
        continue
      }
      if (mode === 'resolver-entered') {
        await waitFor(async () => resolverEntered >= 1, 4_000)
        const started = Date.now()
        const closing = assembly.close()
        await Promise.race([closing, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3_000))])
        expect(Date.now() - started).toBeLessThan(2_500)
        expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
        const during = JSON.parse(readSnapshot()) as {
          owner: { owner_instance: string | null; owner_epoch: number }
          batches: { count: number }
          calls: unknown[]
          operations: unknown[]
          terminals: { count: number }
        }
        expect(during.owner.owner_instance).toBe('inst_8a_resolver_entered')
        expect(Number(during.batches.count)).toBe(0)
        expect(during.calls).toHaveLength(0)
        expect(during.operations).toHaveLength(0)
        expect(Number(during.terminals.count)).toBe(0)
        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(resolverEntered).toBe(1)
        expect(resolverCalls).toBe(1)
        expect(executorCalls).toBe(0)
        releaseResolver?.()
        await waitOpen()
        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(resolverCalls).toBe(1)
        expect(executorCalls).toBe(0)
        const after = JSON.parse(readSnapshot()) as {
          runs: { status: string }
          batches: { count: number }
          calls: unknown[]
          operations: unknown[]
          terminals: { count: number }
          owner: { owner_instance: string | null }
        }
        expect(after.runs).toEqual({ id: runId, status: 'queued' })
        expect(Number(after.batches.count)).toBe(0)
        expect(after.calls).toHaveLength(0)
        expect(after.operations).toHaveLength(0)
        expect(Number(after.terminals.count)).toBe(0)
        expect(after.owner.owner_instance).toBeNull()
        continue
      }
      if (mode === 'resolver-resolves-then-close') {
        await waitFor(async () => closePromise !== undefined, 4_000)
        await Promise.race([closePromise!, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3_000))])
        expect(Date.now() - closeStartedAt).toBeLessThan(2_500)
        await waitOpen()
        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(resolverCalls).toBe(1)
        expect(executorCalls).toBe(0)
        const after = JSON.parse(readSnapshot()) as {
          runs: { status: string }
          batches: { count: number }
          calls: unknown[]
          operations: unknown[]
          terminals: { count: number }
          owner: { owner_instance: string | null }
        }
        expect(after.runs).toEqual({ id: runId, status: 'queued' })
        expect(Number(after.batches.count)).toBe(0)
        expect(after.calls).toHaveLength(0)
        expect(after.operations).toHaveLength(0)
        expect(Number(after.terminals.count)).toBe(0)
        expect(after.owner.owner_instance).toBeNull()
        continue
      }
      await waitFor(async () => executorEntered >= 1, 4_000)
      const started = Date.now()
      const closing = assembly.close()
      await Promise.race([closing, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3_000))])
      expect(Date.now() - started).toBeLessThan(2_500)
      expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
      const duringJson = readSnapshot()
      const during = JSON.parse(duringJson) as {
        owner: { owner_instance: string | null }
        batches: { count: number }
        calls: Array<{ conclusion: string | null }>
        operations: Array<{ status: string; outcome_kind: string | null }>
        terminals: { count: number }
      }
      expect(during.owner.owner_instance).toBe('inst_8a_ordinary_entered')
      expect(Number(during.batches.count)).toBe(1)
      expect(during.calls).toHaveLength(1)
      expect(during.calls[0]!.conclusion).toBeNull()
      expect(during.operations).toHaveLength(1)
      expect(during.operations[0]!.status).toBe('dispatching')
      expect(during.operations[0]!.outcome_kind).toBeNull()
      expect(Number(during.terminals.count)).toBe(0)
      const duringEvents = (JSON.parse(duringJson) as { eventTypes: Array<{ type: string }> }).eventTypes
      const duringFacts = (() => {
        const parsed = JSON.parse(duringJson) as {
          batches: unknown
          calls: unknown
          operations: unknown
          terminals: unknown
        }
        return { batches: parsed.batches, calls: parsed.calls, operations: parsed.operations, terminals: parsed.terminals }
      })()
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(executorCalls).toBe(1)
      releaseExecutor?.()
      await waitOpen()
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(executorCalls).toBe(1)
      const afterJson = readSnapshot()
      const afterEvents = (JSON.parse(afterJson) as { eventTypes: Array<{ type: string }> }).eventTypes
      expect(afterEvents.slice(0, duringEvents.length)).toEqual(duringEvents)
      expect(afterEvents.slice(duringEvents.length)).toEqual([{ type: 'run.status' }])
      const afterFacts = (() => {
        const parsed = JSON.parse(afterJson) as {
          batches: unknown
          calls: unknown
          operations: unknown
          terminals: unknown
        }
        return { batches: parsed.batches, calls: parsed.calls, operations: parsed.operations, terminals: parsed.terminals }
      })()
      expect(afterFacts).toEqual(duringFacts)
      const after = JSON.parse(afterJson) as { runs: { status: string }; owner: { owner_instance: string | null } }
      expect(after.runs).toEqual({ id: runId, status: 'queued' })
      expect(after.owner.owner_instance).toBeNull()
    }
  }, 40_000)

  it('8a gates dispatch resolver and confirmed write consumption before and while entered, preserving consumed writes without redispatch', async () => {
    const modes = ['dispatch-resolver-entered', 'confirmed-entered'] as const
    const approvalDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    for (const mode of modes) {
      const path = prepare(`8a-${mode}`)
      const fixture = makeHost()
      let modelCalls = 0
      let resolverDispatchCalls = 0
      let dispatchEntered = 0
      let confirmedCalls = 0
      let completedWrites = 0
      let releaseResolver: (() => void) | undefined
      let releaseConfirm: (() => void) | undefined
      const resolution = (request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string }) => ({
        outcome: 'resolved' as const,
        value: {
          capabilityRef: request.capabilityRef,
          revision: request.capabilityRevision,
          preparableFields: ['arguments'],
          confirmationRequired: false,
          requestMapping: { bindingRevision: 'verify-1', normalizedInputDigest: request.inputDigest },
          evidenceRule: { kind: 'operation-result' as const },
        },
      })
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          instanceId: `inst_8a_${mode.replaceAll('-', '_')}`,
          definitions: approvalDefinitions,
          recoveryIntervalMs: 20,
          resolver: {
            resolve(request) {
              if (request.mode !== 'dispatch') return Promise.resolve(resolution(request)) as never
              resolverDispatchCalls += 1
              if (mode === 'dispatch-resolver-entered') {
                dispatchEntered += 1
                return new Promise((resolve) => {
                  releaseResolver = () => resolve(resolution(request) as never)
                }) as never
              }
              return Promise.resolve(resolution(request)) as never
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                confirmedCalls += 1
                if (mode !== 'confirmed-entered') throw new Error('confirmed write must not run')
                dispatchEntered += 1
                return new Promise((resolve) => {
                  releaseConfirm = () => {
                    completedWrites += 1
                    resolve({
                      requestDigest: request.payloadDigest,
                      attemptId: request.permission.attemptId,
                      receivedAt: fixture.now,
                      responseDigest: 'e'.repeat(64),
                      evidenceRef: 'ev-8a-write',
                    })
                  }
                })
              },
            },
            boundRead: {
              async readBound() {
                throw new Error('bound read not expected')
              },
            },
          },
          syntheticModel: {
            model,
            respond(input) {
              const hasToolResult = input.messages.some((raw) => {
                if (typeof raw !== 'object' || raw === null) return false
                const role = (raw as { role?: unknown }).role
                return role === 'toolResult' || role === 'tool'
              })
              if (!hasToolResult) {
                modelCalls += 1
                return message([{ type: 'toolCall', id: 'call_w', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
              }
              return message([{ type: 'text', text: 'done' }], 'stop')
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: mode }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      let waitId: string | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        const body = (await response.json()) as { waits: Array<{ id: string }> }
        waitId = body.waits[0]?.id
        return waitId !== undefined
      })
      const decisionPromise = fetch(`${base}/runs/${runId}/waits/${waitId!}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
        .then(async (response) => ({ status: response.status, text: await response.text() }))
        .catch((error: unknown) => ({ error: String(error) }))
      await waitFor(async () => dispatchEntered >= 1, 4_000)
      const readSnapshot = () => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return JSON.stringify({
            runs: db.prepare('SELECT id, status FROM runtime_runs WHERE id = ?').get(runId),
            owner: db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId),
            calls: db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId),
            operations: db.prepare('SELECT status, outcome_kind FROM runtime_operations WHERE run_id = ? ORDER BY rowid').all(runId),
            dispatches: db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId),
            events: db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId),
            eventTypes: db.prepare('SELECT type FROM runtime_events WHERE run_id = ? ORDER BY seq').all(runId),
            terminals: db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId),
          })
        } finally {
          db.close()
        }
      }
      const waitOpen = async () => {
        await waitFor(async () => {
          try {
            const probe = openLifecycleGovernedSqliteStore(path)
            probe.close()
            return true
          } catch {
            return false
          }
        }, 5_000)
      }
      const started = Date.now()
      const closing = assembly.close()
      await Promise.race([closing, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3_000))])
      expect(Date.now() - started).toBeLessThan(2_500)
      expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
      const duringJson = readSnapshot()
      const during = JSON.parse(duringJson) as {
        owner: { owner_instance: string | null }
        calls: Array<{ conclusion: string | null }>
        operations: Array<{ status: string; outcome_kind: string | null }>
        dispatches: { count: number }
        eventTypes: Array<{ type: string }>
        terminals: { count: number }
      }
      const expectedOwner = `inst_8a_${mode.replaceAll('-', '_')}`
      expect(during.owner.owner_instance).toBe(expectedOwner)
      expect(during.calls).toHaveLength(1)
      expect(during.calls[0]!.conclusion).toBeNull()
      expect(Number(during.terminals.count)).toBe(0)
      const duringFacts = (() => {
        const parsed = JSON.parse(duringJson) as {
          calls: unknown
          operations: unknown
          dispatches: unknown
          terminals: unknown
        }
        return { calls: parsed.calls, operations: parsed.operations, dispatches: parsed.dispatches, terminals: parsed.terminals }
      })()
      if (mode === 'dispatch-resolver-entered') {
        expect(Number(during.dispatches.count)).toBe(0)
        expect(confirmedCalls).toBe(0)
        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(resolverDispatchCalls).toBe(1)
        expect(confirmedCalls).toBe(0)
        releaseResolver?.()
        await waitOpen()
        await new Promise((resolve) => setTimeout(resolve, 100))
        await Promise.race([decisionPromise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('decision request did not finish')), 1_500))])
        expect(resolverDispatchCalls).toBe(1)
        expect(confirmedCalls).toBe(0)
        const afterJson = readSnapshot()
        const after = JSON.parse(afterJson) as {
          calls: unknown
          operations: unknown
          dispatches: unknown
          terminals: unknown
          eventTypes: Array<{ type: string }>
          owner: { owner_instance: string | null }
        }
        expect({ calls: after.calls, operations: after.operations, dispatches: after.dispatches, terminals: after.terminals }).toEqual(duringFacts)
        expect(after.eventTypes.slice(0, during.eventTypes.length)).toEqual(during.eventTypes)
        expect(after.eventTypes.slice(during.eventTypes.length)).toEqual([{ type: 'run.status' }])
        expect(after.owner.owner_instance).toBeNull()
      } else {
        expect(Number(during.dispatches.count)).toBe(1)
        expect(confirmedCalls).toBe(1)
        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(confirmedCalls).toBe(1)
        expect(completedWrites).toBe(0)
        releaseConfirm?.()
        await waitOpen()
        await new Promise((resolve) => setTimeout(resolve, 120))
        await Promise.race([decisionPromise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('decision request did not finish')), 1_500))])
        expect(confirmedCalls).toBe(1)
        expect(completedWrites).toBe(1)
        const afterJson = readSnapshot()
        const after = JSON.parse(afterJson) as {
          calls: unknown
          operations: unknown
          dispatches: unknown
          terminals: unknown
          eventTypes: Array<{ type: string }>
          owner: { owner_instance: string | null }
          runs: { status: string }
        }
        expect({ calls: after.calls, operations: after.operations, dispatches: after.dispatches, terminals: after.terminals }).toEqual(duringFacts)
        expect(after.eventTypes.slice(0, during.eventTypes.length)).toEqual(during.eventTypes)
        expect(after.eventTypes.slice(during.eventTypes.length)).toEqual([{ type: 'run.status' }])
        expect(after.owner.owner_instance).toBeNull()
        expect(after.runs.status).toBe('queued')
        let reopenDispatchCalls = 0
        const reopened = await createLifecycleGovernanceAssembly(
          options(path, fixture, {
            instanceId: `inst_8a_${mode.replaceAll('-', '_')}_reopen`,
            definitions: approvalDefinitions,
            recoveryIntervalMs: 15,
            resolver: {
              resolve(request) {
                return Promise.resolve(resolution(request)) as never
              },
            },
            syntheticOutbound: {
              confirmedWrite: {
                async dispatch() {
                  reopenDispatchCalls += 1
                  throw new Error('consumed write must not redispatch')
                },
              },
              boundRead: {
                async readBound() {
                  throw new Error('bound read not expected on reopen')
                },
              },
            },
            syntheticModel: {
              model,
              respond() {
                return message([{ type: 'text', text: 'recovery must not model' }], 'stop')
              },
            },
          })
        )
        assemblies.push(reopened)
        await listen(reopened)
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(reopenDispatchCalls).toBe(0)
        expect(confirmedCalls).toBe(1)
        expect(completedWrites).toBe(1)
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          const dispatches = Number(
            (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId) as { count: number }).count
          )
          expect(dispatches).toBe(1)
        } finally {
          db.close()
        }
        await reopened.close()
      }
      expect(modelCalls).toBe(1)
    }
  }, 40_000)

  it('8a gates bound-read verification before entry and while entered during recovery close competition', async () => {
    const modes = ['boundread-pre-entry', 'boundread-entered'] as const
    for (const mode of modes) {
      const path = prepare(`8a-${mode}`)
      const seeded = await seedCancelledUnknown(path, `8a_${mode.replaceAll('-', '_')}`)
      const fixture = makeHost()
      let boundCalls = 0
      let boundEntered = 0
      let gateEntered = 0
      let releaseBound: (() => void) | undefined
      let releaseGate: (() => void) | undefined
      if (mode === 'boundread-pre-entry') {
        fixture.setAuthorityGate({
          action: 'operation.verify',
          entered: () => {
            gateEntered += 1
          },
          release: new Promise<void>((resolve) => {
            releaseGate = resolve
          }),
        })
      }
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          instanceId: `inst_8a_${mode.replaceAll('-', '_')}`,
          recoveryIntervalMs: 10,
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch() {
                throw new Error('seeded write must not redispatch')
              },
            },
            boundRead: {
              readBound(request: {
                readonly payloadDigest: string
                readonly originalOperationId: string
                readonly permission: { readonly attemptId: string; readonly dispatchId: string; readonly target: string }
              }) {
                boundCalls += 1
                if (mode !== 'boundread-entered') {
                  return Promise.resolve({
                    requestDigest: request.payloadDigest,
                    attemptId: request.permission.attemptId,
                    receivedAt: fixture.now,
                  })
                }
                boundEntered += 1
                return new Promise((resolve) => {
                  releaseBound = () =>
                    resolve({
                      requestDigest: request.payloadDigest,
                      attemptId: request.permission.attemptId,
                      receivedAt: fixture.now,
                      responseDigest: 'c'.repeat(64),
                      evidenceRef: 'ev-8a-bound',
                      attribution: {
                        operationId: request.originalOperationId,
                        dispatchId: request.permission.dispatchId,
                        target: request.permission.target,
                        requestDigest: request.payloadDigest,
                        serialNumber: 'sn-8a-after',
                        priorSerialNumber: 'sn-8a-before',
                      },
                    })
                })
              },
            },
          },
          syntheticModel: {
            model,
            respond() {
              return message([{ type: 'text', text: 'must not model' }], 'stop')
            },
          },
        })
      )
      assemblies.push(assembly)
      await listen(assembly)
      const readSnapshot = () => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return JSON.stringify({
            run: db.prepare('SELECT id, status FROM runtime_runs WHERE id = ?').get(seeded.runId),
            owner: db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(seeded.runId),
            dispatches: db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(seeded.runId),
            verifications: db
              .prepare('SELECT attempt_id, attempt_number, conclusion FROM runtime_lifecycle_verifications WHERE dispatch_id = ? ORDER BY attempt_number')
              .all(seeded.dispatchId),
            calls: db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(seeded.runId),
            operations: db.prepare('SELECT status, outcome_kind FROM runtime_operations WHERE run_id = ? ORDER BY rowid').all(seeded.runId),
            events: db.prepare('SELECT type FROM runtime_events WHERE run_id = ? ORDER BY seq').all(seeded.runId),
            terminals: db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(seeded.runId),
          })
        } finally {
          db.close()
        }
      }
      const waitOpen = async () => {
        await waitFor(async () => {
          try {
            const probe = openLifecycleGovernedSqliteStore(path)
            probe.close()
            return true
          } catch {
            return false
          }
        }, 5_000)
      }
      if (mode === 'boundread-pre-entry') {
        await waitFor(async () => gateEntered >= 1, 5_000)
        const before = readSnapshot()
        const started = Date.now()
        const closing = assembly.close()
        await Promise.race([closing, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3_000))])
        expect(Date.now() - started).toBeLessThan(2_500)
        expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(boundCalls).toBe(0)
        releaseGate?.()
        await waitOpen()
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(boundCalls).toBe(0)
        expect(readSnapshot()).toBe(before)
      } else {
        await waitFor(async () => boundEntered >= 1, 5_000)
        const started = Date.now()
        const closing = assembly.close()
        await Promise.race([closing, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3_000))])
        expect(Date.now() - started).toBeLessThan(2_500)
        expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
        const during = readSnapshot()
        await new Promise((resolve) => setTimeout(resolve, 80))
        expect(boundCalls).toBe(1)
        expect(boundEntered).toBe(1)
        releaseBound?.()
        await waitOpen()
        await new Promise((resolve) => setTimeout(resolve, 120))
        expect(boundCalls).toBe(1)
        expect(boundEntered).toBe(1)
        expect(readSnapshot()).toBe(during)
      }
    }
  }, 30_000)

  it('8a returns explicit close within bound while an active HTTP request is open and keeps owner and lock until request and managed work settle', async () => {
    const path = prepare('8a-close-active-http')
    const fixture = makeHost()
    let modelCalls = 0
    let modelEnteredResolve!: () => void
    const modelEntered = new Promise<void>((resolve) => {
      modelEnteredResolve = resolve
    })
    let releaseModelResolve!: () => void
    const releaseModel = new Promise<void>((resolve) => {
      releaseModelResolve = resolve
    })
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        instanceId: 'inst_8a_http_bound',
        recoveryIntervalMs: 20,
        syntheticModel: {
          model,
          async respond() {
            modelCalls += 1
            modelEnteredResolve()
            await releaseModel
            return message([{ type: 'text', text: 'late stop after close' }], 'stop')
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: '8a active http close' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    await modelEntered
    const readState = () => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return {
          owner: db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId) as {
            owner_instance: string | null
            owner_epoch: number
          },
          run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId) as {
            status: string
            checkpoint_revision: number
          },
          runs: Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_runs').get() as { count: number }).count),
          admissions: Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_governance_run_admissions').get() as { count: number }).count),
        }
      } finally {
        db.close()
      }
    }
    const before = readState()
    expect(before.owner.owner_instance).toBe('inst_8a_http_bound')
    expect(before.run.status).toBe('running')
    const body = JSON.stringify({ input: 'delayed body after close' })
    const bodyBytes = Buffer.byteLength(body, 'utf8')
    const firstChunk = body.slice(0, 10)
    let rawResponse = ''
    let rawEnded = false
    const port = Number(new URL(base).port)
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(
        `POST /runs HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
          'x-test-subject: actor_a\r\nx-test-domain: domain_a\r\ncontent-type: application/json\r\n' +
          `content-length: ${bodyBytes}\r\nconnection: close\r\n\r\n${firstChunk}`
      )
    })
    socket.on('data', (chunk) => {
      rawResponse += chunk.toString('utf8')
    })
    socket.on('close', () => {
      rawEnded = true
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(rawEnded).toBe(false)
    expect(rawResponse).toBe('')
    const started = Date.now()
    const overlap = Promise.allSettled([assembly.close(), assembly.close(), assembly.close()])
    const settled = await Promise.race([
      overlap,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('explicit close did not return within bound')), 3_000)),
    ])
    expect(Date.now() - started).toBeLessThan(2_500)
    expect(settled.every((item) => item.status === 'fulfilled')).toBe(true)
    expect(rawEnded).toBe(false)
    expect(rawResponse).toBe('')
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
    expect(readState()).toEqual(before)
    expect(modelCalls).toBe(1)
    let nativeResolved = false
    void assembly.app.close().then(() => {
      nativeResolved = true
    })
    const lateController = new AbortController()
    const lateTimer = setTimeout(() => lateController.abort(), 400)
    let lateStatus: number | undefined
    try {
      const late = await fetch(`${base}/runs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input: 'must not be admitted after close return' }),
        signal: lateController.signal,
      })
      lateStatus = late.status
    } catch {
      lateStatus = undefined
    } finally {
      clearTimeout(lateTimer)
    }
    expect(lateStatus === undefined || lateStatus >= 400).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(modelCalls).toBe(1)
    expect(nativeResolved).toBe(false)
    expect(rawEnded).toBe(false)
    socket.write(body.slice(10))
    await waitFor(async () => rawEnded, 4_000)
    expect(rawResponse).toMatch(/^HTTP\/1\.1 200/)
    expect(rawResponse).toContain('{"error":11404,"code":"not_found"}')
    await waitFor(async () => nativeResolved, 4_000)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(readState()).toEqual(before)
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
    expect(modelCalls).toBe(1)
    releaseModelResolve()
    await waitFor(async () => {
      try {
        const probe = openLifecycleGovernedSqliteStore(path)
        probe.close()
        return true
      } catch {
        return false
      }
    }, 5_000)
    const after = readState()
    expect(after.owner).toEqual({ owner_instance: null, owner_epoch: before.owner.owner_epoch })
    expect(after.run.status).toBe('queued')
    expect(after.runs).toBe(before.runs)
    expect(after.admissions).toBe(before.admissions)
    expect(modelCalls).toBe(1)
    const closedSnapshot = JSON.stringify(after)
    await assembly.close()
    expect(JSON.stringify(readState())).toBe(closedSnapshot)
  }, 20_000)

  it('8a closes idle keep-alive connections within bounded close and releases the store for reopen', async () => {
    const path = prepare('8a-close-idle-keepalive')
    const fixture = makeHost()
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        syntheticModel: {
          model,
          respond() {
            return message([{ type: 'text', text: 'idle close' }], 'stop')
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    try {
      const result = await new Promise<{ status: number | undefined; body: string } | undefined>((resolve) => {
        const request = httpRequest(`${base}/runs/missing-run/snapshot`, { method: 'GET', headers, agent }, (response) => {
          response.setEncoding('utf8')
          let body = ''
          response.on('data', (chunk: string) => {
            body += chunk
          })
          response.on('end', () => resolve({ status: response.statusCode, body }))
        })
        request.on('error', () => resolve(undefined))
        request.end()
      })
      expect(result).toEqual({ status: 200, body: JSON.stringify({ error: 11435, code: 'run_not_found' }) })
      await waitFor(async () => Object.keys(agent.freeSockets).length > 0, 2_000)
      expect(Object.keys(agent.freeSockets).length).toBe(1)
      const started = Date.now()
      await Promise.race([assembly.close(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('idle close timed out')), 3_000))])
      expect(Date.now() - started).toBeLessThan(2_500)
      await waitFor(async () => Object.keys(agent.freeSockets).length === 0, 1_000)
      const probe = openLifecycleGovernedSqliteStore(path)
      probe.close()
    } finally {
      agent.destroy()
    }
  }, 15_000)

  it('8a bounds repeated explicit close retry after real SQLite release failure and shares one hanging release', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const path = prepare('8a-close-retry-bounded')
    const fixture = makeHost()
    let entered = 0
    let releaseModel: (() => void) | undefined
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        instanceId: 'inst_8a_retry',
        recoveryIntervalMs: 20,
        syntheticModel: {
          model,
          respond() {
            entered += 1
            return new Promise((resolve) => {
              releaseModel = () => resolve(message([{ type: 'text', text: 'late stop after release failure' }], 'stop'))
            })
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: '8a retry bounded' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    await waitFor(async () => entered >= 1, 4_000)
    const readOwner = () => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId) as {
          owner_instance: string | null
          owner_epoch: number
        }
      } finally {
        db.close()
      }
    }
    const before = readOwner()
    expect(before.owner_instance).toBe('inst_8a_retry')

    const originalRelease = assembly.lifecycle.releaseOwners!.bind(assembly.lifecycle)
    let releaseCalls = 0
    let releaseSettled = 0
    let hangMode = false
    let hangEnteredResolve: (() => void) | undefined
    let hangGateResolve: (() => void) | undefined
    const hangGate: { promise?: Promise<void> } = {}
    assembly.lifecycle.releaseOwners = async () => {
      releaseCalls += 1
      if (hangMode) {
        hangEnteredResolve?.()
        await hangGate.promise
      }
      await originalRelease()
      releaseSettled += 1
    }

    const trigger = new DatabaseSync(path)
    try {
      trigger.exec(
        "CREATE TRIGGER block_8a_retry BEFORE UPDATE ON runtime_lifecycle_runs WHEN NEW.owner_instance IS NULL BEGIN SELECT RAISE(ABORT, 'blocked release'); END"
      )
    } finally {
      trigger.close()
    }

    const firstStarted = Date.now()
    await Promise.race([assembly.close(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('first explicit close timed out')), 3_000))])
    expect(Date.now() - firstStarted).toBeLessThan(2_500)
    expect(readOwner()).toEqual(before)
    expect(assembly.lifecycle.hasActiveOwners?.()).toBe(true)
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
    releaseModel?.()
    await waitFor(async () => releaseCalls >= 1 && releaseSettled >= 1, 4_000)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(releaseCalls).toBe(1)
    expect(readOwner()).toEqual(before)
    expect(assembly.lifecycle.hasActiveOwners?.()).toBe(true)
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()

    hangMode = true
    hangGate.promise = new Promise<void>((resolve) => {
      hangGateResolve = resolve
    })
    const hangEntered = new Promise<void>((resolve) => {
      hangEnteredResolve = resolve
    })
    const secondStarted = Date.now()
    const overlap = Promise.allSettled([assembly.close(), assembly.close(), assembly.close()])
    const settled = await Promise.race([
      overlap,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('retry close did not return within bound')), 3_000)),
    ])
    expect(Date.now() - secondStarted).toBeLessThan(2_500)
    expect(settled.every((item) => item.status === 'fulfilled')).toBe(true)
    await hangEntered
    expect(releaseCalls).toBe(2)
    expect(readOwner()).toEqual(before)
    expect(assembly.lifecycle.hasActiveOwners?.()).toBe(true)
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()

    hangGateResolve?.()
    await waitFor(async () => releaseSettled >= 2, 2_000)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(releaseCalls).toBe(2)
    expect(readOwner()).toEqual(before)
    expect(assembly.lifecycle.hasActiveOwners?.()).toBe(true)
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()

    hangMode = false
    const drop = new DatabaseSync(path)
    try {
      drop.exec('DROP TRIGGER block_8a_retry')
    } finally {
      drop.close()
    }
    const thirdStarted = Date.now()
    await Promise.race([assembly.close(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('third explicit close timed out')), 3_000))])
    expect(Date.now() - thirdStarted).toBeLessThan(2_500)
    await waitFor(async () => {
      try {
        const probe = openLifecycleGovernedSqliteStore(path)
        probe.close()
        return true
      } catch {
        return false
      }
    }, 5_000)
    expect(releaseCalls).toBe(3)
    expect(readOwner()).toEqual({ owner_instance: null, owner_epoch: before.owner_epoch })
    expect(assembly.lifecycle.hasActiveOwners?.()).toBe(false)
    await assembly.close()
    expect(releaseCalls).toBe(3)
  }, 20_000)

  it('8b shares one close finish across two explicit closes and HTTP onClose, retaining owner and lock until settled', async () => {
    const path = prepare('8b-overlap-close')
    const fixture = makeHost()
    let entered = 0
    let releaseHang: (() => void) | undefined
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        instanceId: 'inst_8b_close',
        recoveryIntervalMs: 20,
        syntheticModel: {
          model,
          respond() {
            entered += 1
            return new Promise((resolve) => {
              releaseHang = () => resolve(message([{ type: 'text', text: 'late stop' }], 'stop'))
            })
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: '8b overlap' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    await waitFor(async () => entered >= 1, 4_000)
    const readState = () => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return {
          owner: db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId) as {
            owner_instance: string | null
            owner_epoch: number
          },
          run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId) as {
            status: string
            checkpoint_revision: number
          },
          terminals: Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count),
        }
      } finally {
        db.close()
      }
    }
    const before = readState()
    expect(before.owner.owner_instance).toBe('inst_8b_close')
    expect(before.run.status).toBe('running')
    const started = Date.now()
    const overlap = Promise.allSettled([assembly.close(), assembly.close(), assembly.app.close()])
    const settled = await Promise.race([overlap, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3_000))])
    expect(Date.now() - started).toBeLessThan(2_500)
    expect(settled.every((item) => item.status === 'fulfilled')).toBe(true)
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
    expect(readState()).toEqual(before)
    expect(entered).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(entered).toBe(1)
    releaseHang?.()
    await waitFor(async () => {
      try {
        const probe = openLifecycleGovernedSqliteStore(path)
        probe.close()
        return true
      } catch {
        return false
      }
    }, 5_000)
    const after = readState()
    expect(after.owner).toEqual({ owner_instance: null, owner_epoch: before.owner.owner_epoch })
    expect(after.run.status).toBe('queued')
    expect(after.terminals).toBe(0)
    const closedSnapshot = JSON.stringify({
      owner: readState(),
      events: (() => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId)
        } finally {
          db.close()
        }
      })(),
    })
    await assembly.close()
    const repeatSnapshot = JSON.stringify({
      owner: readState(),
      events: (() => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId)
        } finally {
          db.close()
        }
      })(),
    })
    expect(repeatSnapshot).toBe(closedSnapshot)
  }, 20_000)

  it('8b keeps retryable owner tracking when release fails and never clears a replaced owner', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const startHangingRun = async (prefix: string, instanceId: string) => {
      const path = prepare(prefix)
      const fixture = makeHost()
      let entered = 0
      let releaseHang: (() => void) | undefined
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          instanceId,
          recoveryIntervalMs: 20,
          syntheticModel: {
            model,
            respond() {
              entered += 1
              return new Promise((resolve) => {
                releaseHang = () => resolve(message([{ type: 'text', text: 'late stop' }], 'stop'))
              })
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: prefix }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      await waitFor(async () => entered >= 1, 4_000)
      const readOwner = () => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId) as {
            owner_instance: string | null
            owner_epoch: number
          }
        } finally {
          db.close()
        }
      }
      return {
        path,
        runId,
        assembly,
        readOwner,
        release: () => releaseHang?.(),
      }
    }

    {
      const scenario = await startHangingRun('8b-release-failure', 'inst_8b_release_fail')
      const before = scenario.readOwner()
      expect(before.owner_instance).toBe('inst_8b_release_fail')
      const trigger = new DatabaseSync(scenario.path)
      try {
        trigger.exec(
          "CREATE TRIGGER block_8b_release BEFORE UPDATE ON runtime_lifecycle_runs WHEN NEW.owner_instance IS NULL BEGIN SELECT RAISE(ABORT, 'blocked release'); END"
        )
      } finally {
        trigger.close()
      }
      await scenario.assembly.lifecycle.releaseOwners?.()
      expect(scenario.readOwner()).toEqual(before)
      expect(scenario.assembly.lifecycle.hasActiveOwners?.()).toBe(true)
      const started = Date.now()
      await scenario.assembly.close()
      expect(Date.now() - started).toBeLessThan(2_500)
      scenario.release()
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(() => openLifecycleGovernedSqliteStore(scenario.path)).toThrow()
      expect(scenario.readOwner()).toEqual(before)
      expect(scenario.assembly.lifecycle.hasActiveOwners?.()).toBe(true)
      const drop = new DatabaseSync(scenario.path)
      try {
        drop.exec('DROP TRIGGER block_8b_release')
      } finally {
        drop.close()
      }
      await scenario.assembly.close()
      await waitFor(async () => {
        try {
          const probe = openLifecycleGovernedSqliteStore(scenario.path)
          probe.close()
          return true
        } catch {
          return false
        }
      }, 5_000)
      expect(scenario.readOwner()).toEqual({ owner_instance: null, owner_epoch: before.owner_epoch })
      expect(scenario.assembly.lifecycle.hasActiveOwners?.()).toBe(false)
    }

    {
      const scenario = await startHangingRun('8b-owner-changed', 'inst_8b_owner_old')
      const before = scenario.readOwner()
      expect(before.owner_instance).toBe('inst_8b_owner_old')
      const change = new DatabaseSync(scenario.path)
      try {
        change
          .prepare('UPDATE runtime_lifecycle_runs SET owner_instance = ?, owner_epoch = ? WHERE run_id = ?')
          .run('inst_8b_owner_new', before.owner_epoch + 1, scenario.runId)
      } finally {
        change.close()
      }
      const replaced = scenario.readOwner()
      expect(replaced).toEqual({ owner_instance: 'inst_8b_owner_new', owner_epoch: before.owner_epoch + 1 })
      const snapshot = () => {
        const db = new DatabaseSync(scenario.path, { readOnly: true })
        try {
          return JSON.stringify({
            owner: db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(scenario.runId),
            run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(scenario.runId),
            events: db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(scenario.runId),
          })
        } finally {
          db.close()
        }
      }
      const beforeRelease = snapshot()
      await scenario.assembly.lifecycle.releaseOwners?.()
      expect(scenario.readOwner()).toEqual(replaced)
      expect(scenario.assembly.lifecycle.hasActiveOwners?.()).toBe(false)
      expect(snapshot()).toBe(beforeRelease)
      await scenario.assembly.lifecycle.releaseOwners?.()
      expect(scenario.readOwner()).toEqual(replaced)
      expect(snapshot()).toBe(beforeRelease)
      scenario.release()
      await scenario.assembly.close()
      await waitFor(async () => {
        try {
          const probe = openLifecycleGovernedSqliteStore(scenario.path)
          probe.close()
          return true
        } catch {
          return false
        }
      }, 5_000)
      expect(scenario.readOwner()).toEqual(replaced)
      expect(snapshot()).toBe(beforeRelease)
    }
  }, 20_000)

  it('8b lets HTTP onClose lead the shared close without self-wait and keeps the owner and lock until the hang settles', async () => {
    const path = prepare('8b-onclose-first')
    const fixture = makeHost()
    let entered = 0
    let releaseHang: (() => void) | undefined
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        instanceId: 'inst_8b_onclose',
        recoveryIntervalMs: 20,
        syntheticModel: {
          model,
          respond() {
            entered += 1
            return new Promise((resolve) => {
              releaseHang = () => resolve(message([{ type: 'text', text: 'late stop' }], 'stop'))
            })
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: '8b onclose first' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    await waitFor(async () => entered >= 1, 4_000)
    const ownerBefore = (() => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId) as {
          owner_instance: string | null
          owner_epoch: number
        }
      } finally {
        db.close()
      }
    })()
    expect(ownerBefore.owner_instance).toBe('inst_8b_onclose')
    const started = Date.now()
    const httpClosing = assembly.app.close()
    const explicitA = assembly.close()
    const explicitB = assembly.close()
    const settled = await Promise.race([
      Promise.allSettled([httpClosing, explicitA, explicitB]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timed out')), 3_000)),
    ])
    expect(Date.now() - started).toBeLessThan(2_500)
    expect(settled.every((item) => item.status === 'fulfilled')).toBe(true)
    expect(() => openLifecycleGovernedSqliteStore(path)).toThrow()
    const during = (() => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId) as {
          owner_instance: string | null
          owner_epoch: number
        }
      } finally {
        db.close()
      }
    })()
    expect(during).toEqual(ownerBefore)
    releaseHang?.()
    await waitFor(async () => {
      try {
        const probe = openLifecycleGovernedSqliteStore(path)
        probe.close()
        return true
      } catch {
        return false
      }
    }, 5_000)
    const after = (() => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId) as {
          owner_instance: string | null
          owner_epoch: number
        }
      } finally {
        db.close()
      }
    })()
    expect(after).toEqual({ owner_instance: null, owner_epoch: ownerBefore.owner_epoch })
  }, 20_000)

  it('runs independent runs concurrently and keeps per-run proof and single-flight isolation', async () => {
    const path = prepare('a4-concurrent-runs')
    const fixture = makeHost()
    let modelCalls = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        definitions,
        syntheticModel: {
          model,
          async respond(input) {
            modelCalls += 1
            await new Promise((resolve) => setTimeout(resolve, 60))
            return scripted(input)
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const create = (key: string) =>
      fetch(`${base}/runs`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': key },
        body: JSON.stringify({ input: `run ${key}` }),
      })
    const [first, second] = await Promise.all([create('idem-conc-a'), create('idem-conc-b')])
    if (first.status !== 202 || second.status !== 202) throw new Error(`create failed ${first.status}/${second.status}`)
    const firstBody = (await first.json()) as { runId: string }
    const secondBody = (await second.json()) as { runId: string }
    await waitFor(async () => {
      for (const runId of [firstBody.runId, secondBody.runId]) {
        const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        const snapshot = (await response.json()) as { run: { status: string } }
        if (snapshot.run.status !== 'completed') return false
      }
      return true
    })
    expect(firstBody.runId).not.toBe(secondBody.runId)
    expect(modelCalls).toBe(4)
    const contextIndex = fixture.calls.findIndex((call) => call.action === 'context.read-content')
    const modelIndex = fixture.calls.findIndex((call) => call.action === 'model.request')
    expect(contextIndex).toBeGreaterThanOrEqual(0)
    expect(modelIndex).toBeGreaterThan(contextIndex)
  })

  it('cancels an in-flight model run over HTTP with zero new outbound and one cancelled terminal', async () => {
    const path = prepare('cancel-inflight')
    const fixture = makeHost()
    let modelEntered = 0
    let releaseModel: (() => void) | undefined
    let modelCalls = 0
    let writes = 0
    let tails = 0
    let reads = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        definitions: [
          {
            toolName: 'orders.write',
            toolKind: 'business.command',
            riskLevel: 'R2',
            capabilityRef: 'cap.orders.write',
            capabilityRevision: '1' as never,
            bindingRevision: 'binding-write',
            parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
            confirmation: true,
          },
        ],
        syntheticOutbound: {
          confirmedWrite: {
            async dispatch() {
              writes += 1
              return { requestDigest: 'c'.repeat(64), attemptId: 'attempt_cancel' as never, receivedAt: fixture.now }
            },
          },
          boundRead: {
            async readBound() {
              reads += 1
              return { requestDigest: 'c'.repeat(64), attemptId: 'attempt_cancel' as never, receivedAt: fixture.now }
            },
          },
        } as never,
        syntheticCapabilities: {
          async execute() {
            tails += 1
            return { kind: 'succeeded', text: 'must not run', isError: false, truncated: false }
          },
        },
        syntheticModel: {
          model,
          async respond() {
            modelCalls += 1
            modelEntered += 1
            await new Promise<void>((resolve) => {
              releaseModel = resolve
            })
            return message([{ type: 'toolCall', id: 'call_w', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'cancel inflight', routes: [{ path: '/orders' }] }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const runId = ((await created.json()) as { runId: string }).runId
    await waitFor(async () => modelEntered >= 1, 5000)
    const cancelled = await fetch(`${base}/runs/${runId}/cancel`, { method: 'POST', headers, body: JSON.stringify({}) })
    if (cancelled.status !== 202) throw new Error(`cancel failed ${cancelled.status} ${await cancelled.text()}`)
    const replay = await fetch(`${base}/runs/${runId}/cancel`, { method: 'POST', headers, body: JSON.stringify({}) })
    expect([cancelled.status, replay.status].every((status) => status === 202)).toBe(true)
    releaseModel?.()
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(modelCalls).toBe(1)
    expect(writes).toBe(0)
    expect(tails).toBe(0)
    expect(reads).toBe(0)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const run = db.prepare('SELECT status, answer FROM runtime_runs WHERE id = ?').get(runId) as { status: string; answer: string | null }
      expect(run).toEqual({ status: 'cancelled', answer: null })
      const terminals = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count
      expect(terminals).toBe(1)
      const dispatches = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId) as { count: number }).count
      expect(dispatches).toBe(0)
      const finished = (db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId) as { count: number })
        .count
      expect(finished).toBe(1)
    } finally {
      db.close()
    }
  })

  it('cancels a blocked run over HTTP and finalizes it once', async () => {
    const path = prepare('cancel')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    const assembly = await createLifecycleGovernanceAssembly(options(path, fixture))
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'cancel me' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const createdBody = (await created.json()) as { runId: string }
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${createdBody.runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { run: { status: string } }
      return body.run.status === 'waiting'
    })
    const cancelled = await fetch(`${base}/runs/${createdBody.runId}/cancel`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    })
    if (cancelled.status !== 202) throw new Error(`cancel failed ${cancelled.status} ${await cancelled.text()}`)
    let status = ''
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${createdBody.runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { run: { status: string } }
      status = body.run.status
      return status === 'cancelled'
    })
    expect(status).toBe('cancelled')
  })

  it('S1 enforces identity first on all 14 routes, 404 visibility, concurrent idempotency and consistent history', async () => {
    const path = prepare('s1')
    const fixture = makeHost()
    const assembly = await createLifecycleGovernanceAssembly(options(path, fixture))
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const otherDomain = { ...headers, 'x-test-domain': 'domain_b' }
    const routeCases: Array<{ readonly method: string; readonly path: string; readonly body?: string }> = [
      { method: 'GET', path: '/conversations' },
      { method: 'POST', path: '/conversations', body: JSON.stringify({ title: 't' }) },
      { method: 'GET', path: '/conversations/c1' },
      { method: 'PATCH', path: '/conversations/c1', body: JSON.stringify({ title: 't2' }) },
      { method: 'GET', path: '/conversations/c1/entries' },
      { method: 'GET', path: '/capabilities' },
      { method: 'POST', path: '/runs', body: JSON.stringify({ input: 'x' }) },
      { method: 'GET', path: '/runs/r1' },
      { method: 'GET', path: '/runs/r1/snapshot' },
      { method: 'GET', path: '/runs/r1/waits' },
      { method: 'GET', path: '/runs/r1/events' },
      { method: 'POST', path: '/runs/r1/cancel', body: JSON.stringify({}) },
      { method: 'POST', path: '/runs/r1/waits/w1/input', body: JSON.stringify({ inputVersion: 1, values: {} }) },
      { method: 'POST', path: '/runs/r1/waits/w1/decision', body: JSON.stringify({ decision: 'approve' }) },
    ]
    expect(routeCases).toHaveLength(14)
    for (const route of routeCases) {
      const response = await fetch(`${base}${route.path}`, {
        method: route.method,
        headers: { 'content-type': 'application/json' },
        ...(route.body === undefined ? {} : { body: route.body }),
      })
      expect(response.status, `${route.method} ${route.path}`).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({ error: 11432, code: 'missing_identity' })
    }
    const keyHeader = { ...headers, 'idempotency-key': 'idem-s1-000001' }
    const requestBody = { input: 'hello s1', routes: [{ path: '/orders' }] }
    const [first, second] = await Promise.all([
      fetch(`${base}/runs`, { method: 'POST', headers: keyHeader, body: JSON.stringify(requestBody) }),
      fetch(`${base}/runs`, { method: 'POST', headers: keyHeader, body: JSON.stringify(requestBody) }),
    ])
    expect(first.status).toBe(202)
    expect(second.status).toBe(202)
    const firstBody = (await first.json()) as { runId: string; conversationId: string; replayed?: boolean }
    const secondBody = (await second.json()) as { runId: string; conversationId: string; replayed?: boolean }
    expect(secondBody.runId).toBe(firstBody.runId)
    expect(secondBody.conversationId).toBe(firstBody.conversationId)
    expect([firstBody.replayed, secondBody.replayed].filter((value) => value === true)).toHaveLength(1)
    {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_governance_run_admissions').get()).toEqual({ count: 1 })
      } finally {
        db.close()
      }
    }
    const conflict = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: keyHeader,
      body: JSON.stringify({ input: 'different body', routes: [{ path: '/orders' }] }),
    })
    expect(conflict.status).toBe(200)
    expect(await conflict.json()).toEqual({ error: 11409, code: 'idempotency_key_conflict' })
    let snapshot: Record<string, unknown> = {}
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${firstBody.runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      snapshot = (await response.json()) as Record<string, unknown>
      return (snapshot.run as { status?: string }).status === 'completed'
    })
    const runView = await fetch(`${base}/runs/${firstBody.runId}`, { headers })
    expect(runView.status).toBe(200)
    const runViewBody = (await runView.json()) as Record<string, unknown>
    const waits = await fetch(`${base}/runs/${firstBody.runId}/waits`, { headers })
    expect(waits.status).toBe(200)
    const waitsBody = (await waits.json()) as { lastEventSeq?: number; waits: unknown[] }
    expect(waitsBody.waits).toEqual([])
    const events = await fetch(`${base}/runs/${firstBody.runId}/events`, { headers })
    expect(events.status).toBe(200)
    expect(events.headers.get('content-type') ?? '').toContain('text/event-stream')
    const eventsText = await events.text()
    expect(eventsText).toContain('event: run-event')
    expect(eventsText).toContain('run.finished')
    const conversation = await fetch(`${base}/conversations/${firstBody.conversationId}`, { headers })
    expect(conversation.status).toBe(200)
    const conversationBody = (await conversation.json()) as Record<string, unknown>
    const entries = await fetch(`${base}/conversations/${firstBody.conversationId}/entries`, { headers })
    expect(entries.status).toBe(200)
    const entriesBody = (await entries.json()) as { entries: Array<{ text?: string; kind?: string }> }
    expect(entriesBody.entries.some((entry) => entry.kind === 'user-input' || entry.text?.includes('hello s1'))).toBe(true)
    expect(runViewBody.id ?? runViewBody.runId).toBe(firstBody.runId)
    expect(JSON.stringify(conversationBody)).toContain(firstBody.conversationId)
    const capabilities = await fetch(`${base}/capabilities`, { headers })
    expect(capabilities.status).toBe(200)
    for (const pathSuffix of [
      `/runs/${firstBody.runId}`,
      `/runs/${firstBody.runId}/snapshot`,
      `/runs/${firstBody.runId}/waits`,
      `/runs/${firstBody.runId}/events`,
      `/conversations/${firstBody.conversationId}`,
      `/conversations/${firstBody.conversationId}/entries`,
    ]) {
      const hidden = await fetch(`${base}${pathSuffix}`, { headers: otherDomain })
      expect(hidden.status, pathSuffix).toBe(200)
      expect(await hidden.json()).toEqual(
        pathSuffix.startsWith('/runs/') ? { error: 11435, code: 'run_not_found' } : { error: 11436, code: 'conversation_not_found' }
      )
    }
    const hiddenCancel = await fetch(`${base}/runs/${firstBody.runId}/cancel`, { method: 'POST', headers: otherDomain, body: '{}' })
    expect(hiddenCancel.status).toBe(200)
    const unknown = await fetch(`${base}/runs/missing-run/snapshot`, { headers })
    expect(unknown.status).toBe(200)
  })

  it('S1 replays identical route hints, rejects different hints, and maps 20-style rejections without writes', async () => {
    const path = prepare('s1-rejections')
    const fixture = makeHost()
    const assembly = await createLifecycleGovernanceAssembly(options(path, fixture))
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const otherDomain = { ...headers, 'x-test-domain': 'domain_b' }
    const routes = [{ path: '/orders', title: 'Orders', query: ['q', 'z'] }]
    const routeHeader = { ...headers, 'idempotency-key': 'idem-routes-000001' }
    const first = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: routeHeader,
      body: JSON.stringify({ input: 'route hints', routes }),
    })
    expect(first.status).toBe(202)
    const firstBody = (await first.json()) as { runId: string; conversationId: string; replayed?: boolean }
    expect(firstBody.replayed).not.toBe(true)
    const replay = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: routeHeader,
      body: JSON.stringify({ input: 'route hints', routes }),
    })
    expect(replay.status).toBe(202)
    const replayBody = (await replay.json()) as { runId: string; conversationId: string; replayed?: boolean }
    expect(replayBody.replayed).toBe(true)
    expect(replayBody.runId).toBe(firstBody.runId)
    expect(replayBody.conversationId).toBe(firstBody.conversationId)
    const conflict = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: routeHeader,
      body: JSON.stringify({ input: 'route hints', routes: [{ path: '/other', title: 'Other', query: [] }] }),
    })
    expect(conflict.status).toBe(200)
    expect(await conflict.json()).toEqual({ error: 11409, code: 'idempotency_key_conflict' })
    const newKey = await fetch(`${base}/runs`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'idem-routes-000002' },
      body: JSON.stringify({ input: 'route hints', routes }),
    })
    expect(newKey.status).toBe(202)
    const newBody = (await newKey.json()) as { runId: string; conversationId: string; replayed?: boolean }
    expect(newBody.runId).not.toBe(firstBody.runId)
    expect(newBody.conversationId).not.toBe(firstBody.conversationId)
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${firstBody.runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status?: string } }).run.status === 'completed'
    })
    const countWrites = () => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return {
          admissions: Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_governance_run_admissions').get() as { count: number }).count),
          conversations: Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_conversations').get() as { count: number }).count),
          entries: Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries').get() as { count: number }).count),
          audits: Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_audit_log').get() as { count: number }).count),
        }
      } finally {
        db.close()
      }
    }
    const before = countWrites()
    const cases: Array<{
      readonly name: string
      readonly request: () => Promise<Response>
      readonly status: number
      readonly body: Record<string, unknown>
    }> = [
      {
        name: 'unknown conversation',
        request: () => fetch(`${base}/conversations/conv_missing`, { headers }),
        status: 200,
        body: { error: 11436, code: 'conversation_not_found' },
      },
      {
        name: 'cross-domain conversation',
        request: () => fetch(`${base}/conversations/${firstBody.conversationId}`, { headers: otherDomain }),
        status: 200,
        body: { error: 11436, code: 'conversation_not_found' },
      },
      {
        name: 'unknown run',
        request: () => fetch(`${base}/runs/run_missing`, { headers }),
        status: 200,
        body: { error: 11435, code: 'run_not_found' },
      },
      {
        name: 'cross-domain run',
        request: () => fetch(`${base}/runs/${firstBody.runId}`, { headers: otherDomain }),
        status: 200,
        body: { error: 11435, code: 'run_not_found' },
      },
      {
        name: 'cross-domain cancel',
        request: () => fetch(`${base}/runs/${firstBody.runId}/cancel`, { method: 'POST', headers: otherDomain, body: '{}' }),
        status: 200,
        body: { error: 11435, code: 'run_not_found' },
      },
      {
        name: 'malformed json with identity',
        request: () =>
          fetch(`${base}/runs`, {
            method: 'POST',
            headers: { ...headers, 'idempotency-key': 'idem-malformed-000001' },
            body: '{',
          }),
        status: 200,
        body: { error: 11400, code: 'invalid_input' },
      },
      {
        name: 'invalid wait decision is visibility-first on hidden wait',
        request: () =>
          fetch(`${base}/runs/${firstBody.runId}/waits/wait_missing/decision`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ decision: 'maybe' }),
          }),
        status: 200,
        body: { error: 11437, code: 'wait_not_found' },
      },
    ]
    for (const entry of cases) {
      const response = await entry.request()
      expect(response.status, entry.name).toBe(entry.status)
      expect(await response.json(), entry.name).toEqual(entry.body)
    }
    expect(countWrites()).toEqual(before)
    const otherCapabilities = await fetch(`${base}/capabilities`, { headers: otherDomain })
    expect(otherCapabilities.status).toBe(200)
    expect(await otherCapabilities.json()).toEqual({ tools: [] })
  })

  it('S2 resumes from a real TCP run, replays with zero second effects, validates domain/deadline and hides round internals', async () => {
    const path = prepare('s2-resume')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    let modelCalls = 0
    let outbound = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        syntheticModel: {
          model,
          respond(input) {
            modelCalls += 1
            return scripted(input)
          },
        },
        syntheticCapabilities: {
          async execute(input: { readonly toolName: string }) {
            outbound += 1
            return { kind: 'succeeded', text: `result:${input.toolName}`, isError: false, truncated: false }
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const keyHeader = { ...headers, 'idempotency-key': 'idem-s2-000001' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers: keyHeader, body: JSON.stringify({ input: 'hello s2' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const createdBody = (await created.json()) as { runId: string }
    let status = ''
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${createdBody.runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      status = ((await response.json()) as { run: { status: string } }).run.status
      return status === 'waiting'
    })
    const readRound = () => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db
          .prepare('SELECT round_id, revision, deadline, status FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1')
          .get(createdBody.runId) as { round_id: string; revision: number; deadline: number; status: string }
      } finally {
        db.close()
      }
    }
    const round = readRound()
    expect(round.status).toBe('open')
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    const contextRef = assembly.mintResumeContext({
      scope,
      runId: createdBody.runId as never,
      roundId: round.round_id,
      requestRevision: round.revision,
      validUntil: round.deadline,
    })
    expect(contextRef).toBeTruthy()
    const wrongDomain = await assembly.resumeAuthorization(
      { scope: { subjectId: 'actor_a' as never, domainId: 'domain_b' as never }, authorizationRef: 'private_b' as never, isCurrent: () => true },
      { runId: createdBody.runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-wrong-domain' as never }
    )
    expect(wrongDomain.kind).not.toBe('ok')
    expect(modelCalls).toBe(0)
    const originalNow = fixture.now
    fixture.now = round.deadline
    const atDeadline = await assembly.resumeAuthorization(
      { scope, authorizationRef: 'private_deadline' as never, isCurrent: () => true },
      { runId: createdBody.runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-deadline' as never }
    )
    expect(atDeadline.kind).not.toBe('ok')
    expect(modelCalls).toBe(0)
    fixture.now = originalNow
    fixture.setModelAllowed(true)
    const resumed = await assembly.resumeAuthorization(
      { scope, authorizationRef: 'private_ok' as never, isCurrent: () => true },
      { runId: createdBody.runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-ok' as never }
    )
    expect(resumed.kind).toBe('ok')
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${createdBody.runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      status = ((await response.json()) as { run: { status: string } }).run.status
      return status === 'completed'
    })
    const callsAtCompletion = modelCalls
    expect(outbound).toBe(1)
    expect(callsAtCompletion).toBeGreaterThan(0)
    const replay = await fetch(`${base}/runs`, { method: 'POST', headers: keyHeader, body: JSON.stringify({ input: 'hello s2' }) })
    expect(replay.status).toBe(202)
    const replayBody = (await replay.json()) as { runId: string; replayed?: boolean }
    expect(replayBody.runId).toBe(createdBody.runId)
    expect(replayBody.replayed).toBe(true)
    expect(modelCalls).toBe(callsAtCompletion)
    expect(outbound).toBe(1)
    {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_governance_run_admissions').get()).toEqual({ count: 1 })
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ?').get(createdBody.runId)).toEqual({ count: 1 })
      } finally {
        db.close()
      }
    }
    const publicBodies: string[] = []
    for (const suffix of ['snapshot', 'waits', 'events']) {
      const response = await fetch(`${base}/runs/${createdBody.runId}/${suffix}`, { headers })
      expect(response.status).toBe(200)
      publicBodies.push(await response.text())
    }
    const runDetail = await fetch(`${base}/runs/${createdBody.runId}`, { headers })
    publicBodies.push(await runDetail.text())
    for (const body of publicBodies) {
      expect(body).not.toContain(round.round_id)
      expect(body).not.toContain('acceptedRevision')
      expect(body).not.toContain('contextRef')
      expect(body).not.toContain('proof_')
    }
  })

  it('S2 keeps the same round and deadline across restart while a lost ledger cannot resume, and recovery stops after close', async () => {
    const path = prepare('s2-restart')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    let modelCalls = 0
    const makeAssembly = (overrides: Partial<LifecycleGovernanceAssemblyOptions> = {}) =>
      createLifecycleGovernanceAssembly(
        options(path, fixture, {
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          ...overrides,
        })
      )
    const first = await makeAssembly()
    assemblies.push(first)
    let firstBase = await listen(first)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${firstBase}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'restart me' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    await waitFor(async () => {
      const response = await fetch(`${firstBase}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'waiting'
    })
    const readRound = () => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db
          .prepare('SELECT round_id, revision, deadline, status FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1')
          .get(runId) as { round_id: string; revision: number; deadline: number; status: string }
      } finally {
        db.close()
      }
    }
    const before = readRound()
    await first.close()
    const second = await makeAssembly({ recoveryIntervalMs: 20 })
    assemblies.push(second)
    firstBase = await listen(second)
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    const staleResume = await second.resumeAuthorization(
      { scope, authorizationRef: 'stale' as never, isCurrent: () => true },
      { runId: runId as never, roundId: before.round_id, requestRevision: before.revision, commandId: 'stale-resume' as never }
    )
    expect(staleResume.kind).not.toBe('ok')
    expect(modelCalls).toBe(0)
    const after = readRound()
    expect(after).toEqual(before)
    second.mintResumeContext({
      scope,
      runId: runId as never,
      roundId: before.round_id,
      requestRevision: before.revision,
      validUntil: before.deadline,
    })
    fixture.setModelAllowed(true)
    const resumed = await second.resumeAuthorization(
      { scope, authorizationRef: 'fresh' as never, isCurrent: () => true },
      { runId: runId as never, roundId: before.round_id, requestRevision: before.revision, commandId: 'fresh-resume' as never }
    )
    expect(resumed.kind).toBe('ok')
    await waitFor(async () => {
      const response = await fetch(`${firstBase}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
    })
    await second.close()
    const callsAtClose = modelCalls
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(modelCalls).toBe(callsAtClose)
  })

  it('S2 closes a live SSE stream on invalidation without a late frame and recovery enforces a closed deadline', async () => {
    const path = prepare('s2-sse')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    let modelCalls = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        recoveryIntervalMs: 20,
        syntheticModel: {
          model,
          respond(input) {
            modelCalls += 1
            return scripted(input)
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'sse me' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'waiting'
    })
    const sse = await fetch(`${base}/runs/${runId}/events`, { headers })
    expect(sse.status).toBe(200)
    expect(sse.headers.get('content-type') ?? '').toContain('text/event-stream')
    const reader = sse.body!.getReader()
    fixture.revoke()
    const closed = await Promise.race([
      (async () => {
        for (let index = 0; index < 40; index += 1) {
          try {
            const next = await reader.read()
            if (next.done) return true
          } catch {
            return true
          }
        }
        return false
      })(),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
    ])
    expect(closed).toBe(true)
    const deadline = (() => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const round = db
          .prepare('SELECT round_id, deadline FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1')
          .get(runId) as { round_id: string; deadline: number }
        return round.deadline
      } finally {
        db.close()
      }
    })()
    expect(modelCalls).toBe(0)
    fixture.now = deadline + 1
    await waitFor(async () => {
      const check = new DatabaseSync(path, { readOnly: true })
      try {
        const row = check.prepare('SELECT status FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1').get(runId) as {
          status: string
        }
        return row.status === 'closed'
      } finally {
        check.close()
      }
    }, 3000)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(modelCalls).toBe(0)
    const terminal = new DatabaseSync(path, { readOnly: true })
    try {
      expect(terminal.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ count: 1 })
      expect(terminal.prepare('SELECT status, failure_code, failure_retryable FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
        status: 'failed',
        failure_code: 'AUTHORIZATION_TIMEOUT',
        failure_retryable: 0,
      })
    } finally {
      terminal.close()
    }
  })

  it('S3 maps all four stopped reasons to stable terminal codes with zero outbound and replay-zero events', async () => {
    const path = prepare('s3-stops')
    const fixture = makeHost()
    let mode: 'model-length' | 'model-error' | 'aborted' | 'invalid-proposal' = 'model-length'
    let outbound = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        syntheticModel: {
          model,
          respond(input) {
            if (mode === 'model-length') return message([{ type: 'text', text: 'partial' }], 'length')
            if (mode === 'model-error') return Promise.reject(new Error('synthetic failure'))
            if (mode === 'aborted') return message([{ type: 'text', text: 'aborted' }], 'aborted')
            if (input.messages.length > 0) return message([{ type: 'toolCall', id: 'bad', name: 'unknown.tool', arguments: {} }], 'toolUse')
            return message([{ type: 'toolCall', id: 'bad', name: 'unknown.tool', arguments: {} }], 'toolUse')
          },
        },
        syntheticCapabilities: {
          async execute() {
            outbound += 1
            return { kind: 'succeeded', text: 'unexpected', isError: false, truncated: false }
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const expected = {
      'model-length': ['CONTEXT_OVERFLOW', 'Model output exceeded the limit.'],
      'model-error': ['INTERNAL', 'Model execution failed.'],
      aborted: ['INTERNAL', 'Model execution was aborted.'],
      'invalid-proposal': ['INTERNAL', 'Invalid model tool proposal.'],
    } as const
    for (const reason of Object.keys(expected) as Array<keyof typeof expected>) {
      mode = reason
      const key = { ...headers, 'idempotency-key': `idem-s3-${reason}` }
      const created = await fetch(`${base}/runs`, { method: 'POST', headers: key, body: JSON.stringify({ input: `stop ${reason}` }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        const body = (await response.json()) as { run: { status: string } }
        return body.run.status === 'failed'
      })
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const row = db.prepare('SELECT failure_code, failure_message, failure_retryable FROM runtime_runs WHERE id = ?').get(runId) as {
          failure_code: string
          failure_message: string
          failure_retryable: number
        }
        expect([row.failure_code, row.failure_message]).toEqual(expected[reason])
        expect(row.failure_retryable).toBe(0)
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ count: 1 })
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
        const eventsBefore = (db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId) as { count: number }).count
        const replay = await fetch(`${base}/runs`, { method: 'POST', headers: key, body: JSON.stringify({ input: `stop ${reason}` }) })
        expect(replay.status).toBe(202)
        expect(((await replay.json()) as { replayed?: boolean }).replayed).toBe(true)
        expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId) as { count: number }).count).toBe(eventsBefore)
      } finally {
        db.close()
      }
    }
    expect(outbound).toBe(0)
  })

  it('S3 commits a failed tool result without a second model request and projects only committed history after reopen', async () => {
    const path = prepare('s3-failed-proof')
    const fixture = makeHost()
    let modelCalls = 0
    let outbound = 0
    const makeAssembly = () =>
      createLifecycleGovernanceAssembly(
        options(path, fixture, {
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'failed', text: 'operation denied', isError: true, truncated: false }
            },
          },
        })
      )
    const assembly = await makeAssembly()
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'fail tool' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'failed'
    })
    expect(modelCalls).toBe(1)
    expect(outbound).toBe(1)
    {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ count: 1 })
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ?').get(runId)).toEqual({ count: 1 })
        expect((db.prepare('SELECT failure_message FROM runtime_runs WHERE id = ?').get(runId) as { failure_message: string }).failure_message).toBe(
          'Operation execution failed.'
        )
      } finally {
        db.close()
      }
    }
    await assembly.close()
    const reopened = await makeAssembly()
    assemblies.push(reopened)
    const reopenedBase = await listen(reopened)
    const snapshot = await fetch(`${reopenedBase}/runs/${runId}/snapshot`, { headers })
    expect(snapshot.status).toBe(200)
    expect(await snapshot.text()).toContain('failed')
    expect(outbound).toBe(1)
    expect(modelCalls).toBe(1)
  })

  it('S3 self-contained private v2 Node artifact opens, serves TCP, closes, reopens v2 and releases the lock', async () => {
    const path = tempDbPath('s3-child')
    const dir = dirname(path)
    const serverRoot = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../..')
    const persistenceEntry = resolve(serverRoot, 'node_modules/@eosway/lodestar-persistence/dist/index.js')
    expect(existsSync(persistenceEntry), `missing built persistence at ${persistenceEntry}`).toBe(true)
    const privateOut = mkdtempSync(join(serverRoot, '.tmp-private-v2-'))
    const tempOutParent = dirname(privateOut)
    tempDirs.push(privateOut)
    const governanceEntry = join(privateOut, 'lifecycle-governance-assembly.js')
    const tsdownEntry = resolve(serverRoot, 'node_modules/tsdown/dist/run.mjs')
    const buildCode = await new Promise<number>((resolveExit, rejectExit) => {
      const build = spawn(
        process.execPath,
        [tsdownEntry, 'test/support/integration/lifecycle-governance-assembly.ts', '--out-dir', privateOut, '--format', 'esm', '--no-dts', '--clean'],
        {
          cwd: serverRoot,
          stdio: 'ignore',
        }
      )
      build.on('error', rejectExit)
      build.on('exit', (code) => resolveExit(code ?? 1))
    })
    expect(buildCode).toBe(0)
    expect(existsSync(governanceEntry), `missing private governance module at ${governanceEntry}`).toBe(true)
    void tempOutParent
    const scriptPath = join(dir, 'private-v2-child.mjs')
    const resultPath = join(dir, 'private-v2-result.json')
    const lines = [
      "import { writeFileSync } from 'node:fs'",
      'const [persistenceUrl, governanceUrl, dbPath, resultPath] = process.argv.slice(2)',
      'const persistence = await import(persistenceUrl)',
      'const { createLifecycleGovernanceAssembly } = await import(governanceUrl)',
      'const base = persistence.openSqliteStore(dbPath)',
      'base.close()',
      'persistence.enableLifecycleGovernance(dbPath)',
      'let now = 1700000000000',
      'const host = {',
      '  authority: { async authorize(request) { return { outcome: "granted", scope: request.scope, validUntil: now + 60000, proofRef: "proof_child_" + request.action, fieldScope: request.fieldScope } } },',
      '  clock: { now: () => now },',
      '  async resolveTrustedRequest(request) {',
      '    const subject = request.headers["x-test-subject"]',
      '    const domain = request.headers["x-test-domain"]',
      '    if (typeof subject !== "string" || typeof domain !== "string") return { kind: "identity-error", code: "missing_identity" }',
      '    return { kind: "trusted", context: { scope: { subjectId: subject, domainId: domain }, authorizationRef: "child_ref", isCurrent: () => true } }',
      '  },',
      '  observeInvalidation() { return () => {} },',
      '}',
      'const definitions = [{ toolName: "orders.read", toolKind: "business.query", riskLevel: "R1", capabilityRef: "cap.orders.read", capabilityRevision: "1", bindingRevision: "binding-1", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } }]',
      'const model = { id: "synthetic-model", name: "Synthetic", provider: "synthetic", api: "openai-completions", baseUrl: "http://127.0.0.1:0", contextWindow: 128000, maxTokens: 1024 }',
      'const message = (text) => ({ role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "synthetic", model: "synthetic-model", stopReason: "stop", timestamp: Date.now(), usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })',
      'const assembly = await createLifecycleGovernanceAssembly({ dbPath, host, definitions, syntheticModel: { model, respond: () => message("child done") } })',
      'const address = (await assembly.app.listen({ host: "127.0.0.1", port: 0 })).replace(/\\/$/, "")',
      'const headers = { "x-test-subject": "actor_a", "x-test-domain": "domain_a", "content-type": "application/json" }',
      'const created = await fetch(address + "/runs", { method: "POST", headers, body: JSON.stringify({ input: "child hello" }) })',
      'if (created.status !== 202) throw new Error("child create failed " + created.status + " " + await created.text())',
      'const { runId } = await created.json()',
      'let status = ""',
      'for (let attempt = 0; attempt < 200; attempt += 1) {',
      '  const response = await fetch(address + "/runs/" + runId + "/snapshot", { headers })',
      '  if (response.status === 200) { status = (await response.json()).run.status; if (status === "completed") break }',
      '  await new Promise((resolve) => setTimeout(resolve, 20))',
      '}',
      'if (status !== "completed") throw new Error("child run did not complete: " + status)',
      'await assembly.close()',
      'const reopened = persistence.openLifecycleGovernedSqliteStore(dbPath)',
      'reopened.close()',
      'writeFileSync(resultPath, JSON.stringify({ runId, status, lockReleased: true }))',
    ]
    writeFileSync(scriptPath, lines.join('\n'), 'utf8')
    const childLog = join(dir, 'private-v2-child.log')
    const childFd = openSync(childLog, 'w')
    const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
      const child = spawn(process.execPath, [scriptPath, pathToFileURL(persistenceEntry).href, pathToFileURL(governanceEntry).href, path, resultPath], {
        cwd: serverRoot,
        stdio: ['ignore', childFd, childFd],
      })
      child.on('error', rejectExit)
      child.on('exit', (code) => resolveExit(code ?? 1))
    })
    closeSync(childFd)
    expect(exitCode, readFileSync(childLog, 'utf8')).toBe(0)
    const result = JSON.parse(readFileSync(resultPath, 'utf8')) as { runId: string; status: string; lockReleased: boolean }
    expect(result.status).toBe('completed')
    expect(result.lockReleased).toBe(true)
    const reopened = openLifecycleGovernedSqliteStore(path)
    reopened.close()
  })

  it('S2 takes over after a real child process dies holding the lock and keeps old unadmitted rows untouched', async () => {
    const path = prepare('s2-dead')
    const dir = dirname(path)
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    const store0 = openLifecycleGovernedSqliteStore(path)
    let runId = ''
    try {
      const accepted = await store0.admission.acceptRun({
        scope,
        commandId: 'cmd_dead_admit' as never,
        target: { kind: 'new-conversation', title: 'Dead owner' },
        text: 'resume after dead owner',
        request: { requestDigest: 'a'.repeat(64) },
        now: 1_000,
        routes: [{ path: '/orders' }],
      })
      if (!accepted.ok || accepted.value.kind !== 'committed') throw new Error('dead admit failed')
      runId = accepted.value.value.run.id as string
      const claimed = await store0.lifecycle!.claimRun({
        scope,
        commandId: 'cmd_dead_claim' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'inst_dead', epoch: 1 },
        now: 2_000,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
    } finally {
      store0.close()
    }
    const serverRoot = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../..')
    const persistenceEntry = resolve(serverRoot, 'node_modules/@eosway/lodestar-persistence/dist/index.js')
    expect(existsSync(persistenceEntry), `missing built persistence at ${persistenceEntry}`).toBe(true)
    const marker = join(dir, 'child-locked.marker')
    const scriptPath = join(dir, 'dead-lock-child.mjs')
    writeFileSync(
      scriptPath,
      [
        "import { writeFileSync } from 'node:fs'",
        'const [persistenceUrl, dbPath, markerPath] = process.argv.slice(2)',
        'const persistence = await import(persistenceUrl)',
        'const store = persistence.openLifecycleGovernedSqliteStore(dbPath)',
        "writeFileSync(markerPath, 'locked')",
        'setInterval(() => {}, 1000)',
        'void store',
      ].join('\n'),
      'utf8'
    )
    const child = spawn(process.execPath, [scriptPath, pathToFileURL(persistenceEntry).href, path, marker], {
      cwd: serverRoot,
      stdio: 'ignore',
    })
    const childExit = new Promise<number>((resolveExit, rejectExit) => {
      child.on('error', rejectExit)
      child.on('exit', (code) => resolveExit(code ?? 1))
    })
    await waitFor(async () => existsSync(marker), 3000)
    child.kill('SIGKILL')
    await childExit
    const fixture = makeHost()
    let modelCalls = 0
    let outbound = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        instanceId: 'inst_new',
        recoveryIntervalMs: 20,
        executionInstances: {
          async isActive(instanceId: string) {
            return instanceId !== 'inst_dead'
          },
        },
        syntheticModel: {
          model,
          respond(input) {
            modelCalls += 1
            return scripted(input)
          },
        },
        syntheticCapabilities: {
          async execute() {
            outbound += 1
            return { kind: 'succeeded', text: 'resumed after dead owner', isError: false, truncated: false }
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status?: string } }).run.status === 'completed'
    }, 5000)
    expect(modelCalls).toBe(2)
    expect(outbound).toBe(1)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const owner = db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId) as {
        owner_instance: string
        owner_epoch: number
      }
      expect(owner).toEqual({ owner_instance: null, owner_epoch: 2 })
    } finally {
      db.close()
    }

    const oldPath = prepare('s2-old-rows')
    const oldDb = new DatabaseSync(oldPath)
    try {
      oldDb.exec('PRAGMA foreign_keys = ON')
      oldDb.exec(
        `INSERT INTO runtime_conversations (id, actor_id, created_at, title, origin)
         VALUES ('old_conv', 'actor_a', '2026-12-24T00:00:00.000Z', 'Old', 'product')`
      )
      oldDb.exec(
        `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, created_at, updated_at)
         VALUES ('old_run_null', NULL, 'actor_a', 'queued', 0, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`
      )
      oldDb.exec(
        `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, created_at, updated_at)
         VALUES ('old_run_bound', 'old_conv', 'actor_a', 'waiting', 0, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`
      )
      oldDb.exec(
        `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, created_at, updated_at)
         VALUES ('old_op', 'old_run_bound', 'actor_a', 'old.tool', 'business.query', 'R1', 'awaiting_input', 1, '{}', '2026-12-24T00:00:01.000Z', '2026-12-24T00:00:01.000Z')`
      )
      oldDb.exec(
        `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, form_json)
         VALUES ('old_wait', 'old_run_bound', 'old_op', 'actor_a', 'input', 'open', 1, 'old.tool', 'business.query', 'R1', '2026-12-24T00:00:01.000Z', '2026-12-25T00:00:01.000Z', '{"missing":["x"],"fields":[]}')`
      )
      oldDb.exec(
        `INSERT INTO runtime_session_entries (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text)
         VALUES ('old_entry', 'old_conv', 'actor_a', 1, 'user_input', '2026-12-24T00:00:02.000Z', 'old_run_bound', 'old input')`
      )
    } finally {
      oldDb.close()
    }
    const snapshotOld = () => {
      const read = new DatabaseSync(oldPath, { readOnly: true })
      try {
        return JSON.stringify({
          conversations: read.prepare("SELECT * FROM runtime_conversations WHERE id = 'old_conv'").all(),
          runs: read.prepare("SELECT * FROM runtime_runs WHERE id IN ('old_run_null','old_run_bound') ORDER BY id").all(),
          operations: read.prepare("SELECT * FROM runtime_operations WHERE id = 'old_op'").all(),
          waits: read.prepare("SELECT * FROM runtime_waits WHERE id = 'old_wait'").all(),
          entries: read.prepare("SELECT * FROM runtime_session_entries WHERE id = 'old_entry'").all(),
        })
      } finally {
        read.close()
      }
    }
    const beforeOld = snapshotOld()
    const oldFixture = makeHost()
    let oldModelCalls = 0
    let oldOutbound = 0
    const oldAssembly = await createLifecycleGovernanceAssembly(
      options(oldPath, oldFixture, {
        recoveryIntervalMs: 20,
        syntheticModel: {
          model,
          respond(input) {
            oldModelCalls += 1
            return scripted(input)
          },
        },
        syntheticCapabilities: {
          async execute() {
            oldOutbound += 1
            return { kind: 'succeeded', text: 'unexpected', isError: false, truncated: false }
          },
        },
      })
    )
    assemblies.push(oldAssembly)
    await listen(oldAssembly)
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 120))
    expect(snapshotOld()).toBe(beforeOld)
    expect(oldModelCalls).toBe(0)
    expect(oldOutbound).toBe(0)
  })

  it('9a determines owner liveness from exact drained nonce or same-host dead PID under the exclusive lock and refuses all other evidence', async () => {
    type LifecycleRow = {
      readonly owner_instance: string | null
      readonly owner_epoch: number
      readonly checkpoint_revision: number
    }
    const readLifecycleRow = (dbPath: string, runId: string): LifecycleRow => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return db
          .prepare(
            'SELECT lr.owner_instance, lr.owner_epoch, rr.checkpoint_revision FROM runtime_lifecycle_runs lr JOIN runtime_runs rr ON rr.id = lr.run_id WHERE lr.run_id = ?'
          )
          .get(runId) as LifecycleRow
      } finally {
        db.close()
      }
    }
    const terminalCount = (dbPath: string, runId: string): number => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count)
      } finally {
        db.close()
      }
    }
    const seedClaimedForOwner = async (dbPath: string, ownerInstance: string, prefix: string): Promise<string> => {
      const store = openLifecycleGovernedSqliteStore(dbPath)
      try {
        const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
        const accepted = await store.admission.acceptRun({
          scope,
          commandId: `${prefix}_accept` as never,
          target: { kind: 'new-conversation', title: 'Liveness seed' },
          text: 'liveness seed',
          request: { requestDigest: 'a'.repeat(64) },
          now: 1_000,
          routes: [{ path: '/orders' }],
        })
        if (!accepted.ok || accepted.value.kind !== 'committed') throw new Error('liveness seed admission failed')
        const runId = accepted.value.value.run.id as string
        const claimed = await store.lifecycle!.claimRun({
          scope,
          commandId: `${prefix}_claim` as never,
          runId: runId as never,
          expectedCheckpointRevision: 1,
          owner: { instanceId: ownerInstance, epoch: 1 },
          now: 2_000,
        })
        if (!claimed.ok) throw new Error(claimed.failure.message)
        return runId
      } finally {
        store.close()
      }
    }
    const tuple = (host: string, pid: number, nonce: string = randomUUID()): string => JSON.stringify([host, pid, nonce])
    const runNoTakeover = async (
      prefix: string,
      ownerInstance: string,
      probe: 'original' | 'eperm' | 'exception' | 'timeout' | 'none',
      expectedKills: number
    ): Promise<void> => {
      const path = prepare(prefix)
      const runId = await seedClaimedForOwner(path, ownerInstance, prefix)
      const before = readLifecycleRow(path, runId)
      let modelCalls = 0
      let outbound = 0
      let killCalls = 0
      const originalKill = process.kill.bind(process)
      const spy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
        killCalls += 1
        if (probe === 'eperm') {
          const error = new Error('operation not permitted') as NodeJS.ErrnoException
          error.code = 'EPERM'
          throw error
        }
        if (probe === 'exception') throw new Error('owner probe failed')
        if (probe === 'timeout') return new Promise<boolean>(() => {}) as unknown as boolean
        return originalKill(pid, signal)
      }) as typeof process.kill)
      let assembly: LifecycleGovernanceAssembly | undefined
      try {
        assembly = await createLifecycleGovernanceAssembly(
          options(path, makeHost(), {
            syntheticModel: {
              model,
              respond(input) {
                modelCalls += 1
                return scripted(input)
              },
            },
            syntheticCapabilities: {
              async execute() {
                outbound += 1
                return { kind: 'succeeded' as const, text: 'must not run', isError: false, truncated: false }
              },
            },
          })
        )
        assemblies.push(assembly)
        await new Promise((resolveSleep) => setTimeout(resolveSleep, probe === 'timeout' ? 180 : 120))
        expect(killCalls, prefix).toBe(expectedKills)
        expect(modelCalls, prefix).toBe(0)
        expect(outbound, prefix).toBe(0)
        expect(readLifecycleRow(path, runId), prefix).toEqual(before)
        expect(terminalCount(path, runId), prefix).toBe(0)
      } finally {
        spy.mockRestore()
        if (assembly !== undefined) await assembly.close()
      }
    }

    await runNoTakeover('9a-same-pid', tuple(osHostname(), process.pid), 'original', 1)
    await runNoTakeover('9a-other-host', tuple('other-host.invalid', 0x7ffffffe), 'none', 0)
    await runNoTakeover('9a-probe-exception', tuple(osHostname(), 0x7ffffffe), 'exception', 1)
    await runNoTakeover('9a-probe-timeout', tuple(osHostname(), 0x7ffffffe), 'timeout', 1)
    await runNoTakeover('9a-probe-eperm', tuple(osHostname(), 0x7ffffffe), 'eperm', 1)
    await runNoTakeover('9a-unknown-state', JSON.stringify([osHostname(), 'invalid-pid', randomUUID()]), 'none', 0)
    await runNoTakeover('9a-unknown-owner', 'opaque-owner-without-tuple', 'none', 0)

    {
      const path = prepare('9a-same-process-drained')
      const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
      let modelEnteredResolve!: () => void
      const modelEntered = new Promise<void>((resolveEntered) => {
        modelEnteredResolve = resolveEntered
      })
      let releaseModel: (() => void) | undefined
      const assemblyA = await createLifecycleGovernanceAssembly(
        options(path, makeHost(), {
          syntheticModel: {
            model,
            async respond() {
              modelEnteredResolve()
              await new Promise<void>((resolveResponse) => {
                releaseModel = resolveResponse
              })
              return message([{ type: 'text', text: 'drained instance done' }], 'stop')
            },
          },
        })
      )
      assemblies.push(assemblyA)
      const base = await listen(assemblyA)
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'same process drained' }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      await modelEntered
      const ownerRow = readLifecycleRow(path, runId)
      if (ownerRow.owner_instance === null) throw new Error('missing generated owner instance')
      expect(JSON.parse(ownerRow.owner_instance)).toEqual([osHostname(), process.pid, expect.any(String)])
      releaseModel?.()
      await waitFor(async () => terminalCount(path, runId) === 1, 5_000)
      await assemblyA.close()
      await waitFor(async () => !existsSync(`${path}.lock`), 3_000)
      const oldOwner = ownerRow.owner_instance
      const seededRun = await seedClaimedForOwner(path, oldOwner, '9a_same_drained')
      const before = readLifecycleRow(path, seededRun)
      let killCalls = 0
      let modelCalls = 0
      let outbound = 0
      const originalKill = process.kill.bind(process)
      const spy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
        killCalls += 1
        return originalKill(pid, signal)
      }) as typeof process.kill)
      try {
        const assemblyB = await createLifecycleGovernanceAssembly(
          options(path, makeHost(), {
            recoveryIntervalMs: 20,
            syntheticModel: {
              model,
              respond(input) {
                modelCalls += 1
                return scripted(input)
              },
            },
            syntheticCapabilities: {
              async execute() {
                outbound += 1
                return { kind: 'succeeded' as const, text: 'taken after drained nonce', isError: false, truncated: false }
              },
            },
          })
        )
        assemblies.push(assemblyB)
        await waitFor(async () => terminalCount(path, seededRun) === 1, 5_000)
        expect(killCalls).toBe(0)
        expect(modelCalls).toBe(2)
        expect(outbound).toBe(1)
        const after = readLifecycleRow(path, seededRun)
        expect(after.owner_instance).toBeNull()
        expect(after.owner_epoch).toBe(before.owner_epoch + 1)
        expect(after.checkpoint_revision).toBeGreaterThan(before.checkpoint_revision)
      } finally {
        spy.mockRestore()
      }
    }

    {
      const serverRoot = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../..')
      const persistenceEntry = resolve(serverRoot, 'node_modules/@eosway/lodestar-persistence/dist/index.js')
      expect(existsSync(persistenceEntry), `missing built persistence at ${persistenceEntry}`).toBe(true)
      const privateOut = mkdtempSync(join(serverRoot, '.tmp-private-9a-'))
      tempDirs.push(privateOut)
      const governanceEntry = join(privateOut, 'lifecycle-governance-assembly.js')
      const tsdownEntry = resolve(serverRoot, 'node_modules/tsdown/dist/run.mjs')
      const buildCode = await new Promise<number>((resolveExit, rejectExit) => {
        const build = spawn(
          process.execPath,
          [tsdownEntry, 'test/support/integration/lifecycle-governance-assembly.ts', '--out-dir', privateOut, '--format', 'esm', '--no-dts', '--clean'],
          {
            cwd: serverRoot,
            stdio: 'ignore',
          }
        )
        build.on('error', rejectExit)
        build.on('exit', (code) => resolveExit(code ?? 1))
      })
      expect(buildCode).toBe(0)
      expect(existsSync(governanceEntry), `missing private governance at ${governanceEntry}`).toBe(true)
      const path = prepare('9a-real-dead-owner')
      const scriptDir = mkdtempSync(join(tmpdir(), 'lodestar-p02-30-server-9a-child-'))
      tempDirs.push(scriptDir)
      const scriptPath = join(scriptDir, '9a-child.mjs')
      const markerPath = join(scriptDir, 'marker.json')
      writeFileSync(
        scriptPath,
        [
          "import { writeFileSync } from 'node:fs'",
          "import { DatabaseSync } from 'node:sqlite'",
          'const [persistenceUrl, governanceUrl, dbPath, markerPath] = process.argv.slice(2)',
          'const persistence = await import(persistenceUrl)',
          'const { createLifecycleGovernanceAssembly } = await import(governanceUrl)',
          'const now = 1700000000000',
          'let proofSeq = 0',
          'const host = {',
          '  authority: { async authorize(request) { proofSeq += 1; return { outcome: "granted", scope: request.scope, validUntil: now + 60000, proofRef: "proof_9a_" + proofSeq, fieldScope: request.fieldScope } } },',
          '  clock: { now: () => now },',
          '  async resolveTrustedRequest(request) {',
          '    const subject = request.headers["x-test-subject"]',
          '    const domain = request.headers["x-test-domain"]',
          '    if (typeof subject !== "string" || typeof domain !== "string") return { kind: "identity-error", code: "missing_identity" }',
          '    return { kind: "trusted", context: { scope: { subjectId: subject, domainId: domain }, authorizationRef: "child_9a_ref", isCurrent: () => true } }',
          '  },',
          '  observeInvalidation() { return () => {} },',
          '}',
          'const model = { id: "synthetic-model", name: "Synthetic", provider: "synthetic", api: "openai-completions", baseUrl: "http://127.0.0.1:0", contextWindow: 128000, maxTokens: 1024 }',
          'const assembly = await createLifecycleGovernanceAssembly({',
          '  dbPath,',
          '  host,',
          '  definitions: [{ toolName: "orders.read", toolKind: "business.query", riskLevel: "R1", capabilityRef: "cap.orders.read", capabilityRevision: "1", bindingRevision: "binding-1", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false } }],',
          '  syntheticModel: { model, respond() { return new Promise(() => {}) } },',
          '})',
          'const address = (await assembly.app.listen({ host: "127.0.0.1", port: 0 })).replace(/\\/$/, "")',
          'const headers = { "x-test-subject": "actor_a", "x-test-domain": "domain_a", "content-type": "application/json" }',
          'const created = await fetch(address + "/runs", { method: "POST", headers, body: JSON.stringify({ input: "child alive owner", routes: [{ path: "/orders" }] }) })',
          'if (created.status !== 202) throw new Error("child create failed " + created.status + " " + await created.text())',
          'const { runId } = await created.json()',
          'let ownerInstance = ""',
          'for (let attempt = 0; attempt < 400; attempt += 1) {',
          '  const probe = new DatabaseSync(dbPath, { readOnly: true })',
          '  try {',
          '    const row = probe.prepare("SELECT owner_instance FROM runtime_lifecycle_runs WHERE run_id = ?").get(runId)',
          '    if (row !== undefined && typeof row.owner_instance === "string" && row.owner_instance.length > 0) { ownerInstance = row.owner_instance; break }',
          '  } finally { probe.close() }',
          '  await new Promise((resolve) => setTimeout(resolve, 10))',
          '}',
          'if (ownerInstance === "") throw new Error("child owner instance missing")',
          'writeFileSync(markerPath, JSON.stringify({ pid: process.pid, runId, ownerInstance }))',
          'setInterval(() => {}, 1000)',
        ].join('\n'),
        'utf8'
      )
      const child = spawn(process.execPath, [scriptPath, pathToFileURL(persistenceEntry).href, pathToFileURL(governanceEntry).href, path, markerPath], {
        cwd: serverRoot,
        stdio: 'ignore',
      })
      const childExit = new Promise<number>((resolveExit, rejectExit) => {
        child.on('error', rejectExit)
        child.on('exit', (code) => resolveExit(code ?? 1))
      })
      let childKilled = false
      try {
        await waitFor(async () => existsSync(markerPath), 10_000)
        const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { pid: number; runId: string; ownerInstance: string }
        expect(child.pid).toBe(marker.pid)
        expect(JSON.parse(marker.ownerInstance)).toEqual([osHostname(), child.pid, expect.any(String)])
        const before = readLifecycleRow(path, marker.runId)
        expect(before.owner_instance).toBe(marker.ownerInstance)
        expect(before.owner_epoch).toBe(1)
        let lockedCode: string | undefined
        let lockedModelCalls = 0
        let lockedOutbound = 0
        try {
          await createLifecycleGovernanceAssembly(
            options(path, makeHost(), {
              syntheticModel: {
                model,
                respond(input) {
                  lockedModelCalls += 1
                  return scripted(input)
                },
              },
              syntheticCapabilities: {
                async execute() {
                  lockedOutbound += 1
                  return { kind: 'succeeded' as const, text: 'must not run', isError: false, truncated: false }
                },
              },
            })
          )
        } catch (error) {
          lockedCode = (error as { readonly code?: string }).code
        }
        expect(lockedCode).toBe('DATABASE_LOCKED')
        expect(lockedModelCalls).toBe(0)
        expect(lockedOutbound).toBe(0)
        expect(readLifecycleRow(path, marker.runId)).toEqual(before)

        child.kill('SIGKILL')
        await childExit
        childKilled = true
        let killCalls = 0
        let modelCalls = 0
        let outbound = 0
        const originalKill = process.kill.bind(process)
        const spy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
          killCalls += 1
          return originalKill(pid, signal)
        }) as typeof process.kill)
        try {
          const assembly = await createLifecycleGovernanceAssembly(
            options(path, makeHost(), {
              recoveryIntervalMs: 20,
              syntheticModel: {
                model,
                respond(input) {
                  modelCalls += 1
                  return scripted(input)
                },
              },
              syntheticCapabilities: {
                async execute() {
                  outbound += 1
                  return { kind: 'succeeded' as const, text: 'recovered after real child exit', isError: false, truncated: false }
                },
              },
            })
          )
          assemblies.push(assembly)
          await waitFor(async () => terminalCount(path, marker.runId) === 1, 8_000)
          expect(modelCalls).toBe(2)
          expect(outbound).toBe(1)
          expect(killCalls).toBe(2)
          const after = readLifecycleRow(path, marker.runId)
          expect(after.owner_instance).toBeNull()
          expect(after.owner_epoch).toBe(before.owner_epoch + 1)
          expect(after.checkpoint_revision).toBeGreaterThan(before.checkpoint_revision)
        } finally {
          spy.mockRestore()
        }
      } finally {
        if (!childKilled) {
          child.kill('SIGKILL')
          await childExit.catch(() => undefined)
        }
      }
    }
  }, 30_000)

  it('9b default restart scan takes over exactly one session-head claimed authorization row via a real dead PID and refuses every other gate', async () => {
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    const baseTime = 1_700_000_000_000
    const fullDump = (dbPath: string): string => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
        const out: Record<string, unknown> = {}
        for (const { name } of tables) out[name] = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()
        return JSON.stringify(out)
      } finally {
        db.close()
      }
    }
    const readRun = (dbPath: string, runId: string) => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return db
          .prepare(
            `SELECT lr.owner_instance, lr.owner_epoch, rr.status, rr.checkpoint_revision
             FROM runtime_lifecycle_runs lr JOIN runtime_runs rr ON rr.id = lr.run_id WHERE lr.run_id = ?`
          )
          .get(runId) as { owner_instance: string | null; owner_epoch: number; status: string; checkpoint_revision: number }
      } finally {
        db.close()
      }
    }
    const readRound = (dbPath: string, runId: string) => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return db
          .prepare(
            `SELECT status, revision, accepted_revision, claimed_epoch, close_reason
             FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1`
          )
          .get(runId)
      } finally {
        db.close()
      }
    }
    const terminalCount = (dbPath: string, runId: string): number => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count)
      } finally {
        db.close()
      }
    }
    const insertCanary = (dbPath: string, id: string): void => {
      const db = new DatabaseSync(dbPath)
      try {
        db.exec('PRAGMA foreign_keys = ON')
        db.prepare(
          `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, created_at, updated_at)
           VALUES (?, NULL, 'actor_a', 'queued', 0, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`
        ).run(id)
      } finally {
        db.close()
      }
    }
    const readCanary = (dbPath: string, id: string) => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(id)
      } finally {
        db.close()
      }
    }
    const ownerTuple = (pid: number): string => JSON.stringify([osHostname(), pid, randomUUID()])
    const seedClaimedRound = async (
      prefix: string,
      ownerInstance: string,
      settings: {
        readonly deadline: number
        readonly contextValidUntil: number
        readonly claimNow: number
        readonly blockedOnly?: boolean
      }
    ): Promise<{ readonly path: string; readonly runId: string; readonly roundId: string; readonly oldOwnerInstance: string }> => {
      const dbPath = prepare(prefix)
      const store = openLifecycleGovernedSqliteStore(dbPath)
      try {
        const admitted = await store.admission.acceptRun({
          scope,
          commandId: `${prefix}_accept` as never,
          target: { kind: 'new-conversation', title: '9b claimed round' },
          text: '9b claimed round',
          request: { requestDigest: 'a'.repeat(64) },
          now: baseTime - 5_000,
          routes: [{ path: '/orders' }],
        })
        if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error(`${prefix} admission failed`)
        const runId = admitted.value.value.run.id as string
        const lifecycle = store.lifecycle!
        const seedOwner = { instanceId: 'inst_seed_9b', epoch: 1 }
        const seedClaim = await lifecycle.claimRun({
          scope,
          commandId: `${prefix}_seed_claim` as never,
          runId: runId as never,
          expectedCheckpointRevision: 1,
          owner: seedOwner,
          now: baseTime - 4_000,
        })
        if (!seedClaim.ok) throw new Error(`${prefix} seed claim failed: ${seedClaim.failure.message}`)
        const blocked = await lifecycle.recordAuthorizationBlock({
          scope,
          commandId: `${prefix}_block` as never,
          runId: runId as never,
          expectedRound: null,
          expectedProgress: { checkpointRevision: 1, pendingStep: 'model.request' },
          blockedAt: baseTime - 3_000,
          deadline: settings.deadline,
          reason: 'authority-unavailable',
          audit: {
            action: 'authorization.block',
            actorId: scope.subjectId,
            at: baseTime - 3_000,
            source: 'system',
            reason: 'authority-unavailable',
            kind: 'authorization.blocked',
            roundId: 'placeholder',
            roundRevision: 1,
          },
        })
        if (!blocked.ok) throw new Error(`${prefix} block failed: ${blocked.failure.message}`)
        if (settings.blockedOnly === true) {
          return { path: dbPath, runId, roundId: blocked.value.id, oldOwnerInstance: seedOwner.instanceId }
        }
        const released = await lifecycle.releaseRun({
          scope,
          commandId: `${prefix}_release` as never,
          runId: runId as never,
          expectedCheckpointRevision: 1,
          owner: seedOwner,
          now: baseTime - 3_500,
        })
        if (!released.ok) throw new Error(`${prefix} release failed: ${released.failure.message}`)
        const resumed = await lifecycle.resumeAuthorization({
          scope,
          commandId: `${prefix}_resume` as never,
          runId: runId as never,
          round: { roundId: blocked.value.id, revision: 1, deadline: settings.deadline },
          acceptedRevision: 2,
          grant: { proofRef: `proof_${prefix}`, validUntil: settings.deadline },
          contextRef: `ctx_${prefix}`,
          contextValidUntil: settings.contextValidUntil,
          now: baseTime - 2_000,
          audit: {
            action: 'authorization.resume',
            actorId: scope.subjectId,
            at: baseTime - 2_000,
            source: 'system',
            reason: 'resumed',
            kind: 'authorization.resumed',
            roundId: blocked.value.id,
            roundRevision: 2,
          },
        })
        if (!resumed.ok) throw new Error(`${prefix} resume failed: ${resumed.failure.message}`)
        const oldOwner = { instanceId: ownerInstance, epoch: 2 }
        const claimed = await lifecycle.claimRun({
          scope,
          commandId: `${prefix}_old_claim` as never,
          runId: runId as never,
          expectedCheckpointRevision: 1,
          owner: oldOwner,
          authorizationGate: { roundId: blocked.value.id, revision: 2, deadline: settings.deadline },
          now: settings.claimNow,
        })
        if (!claimed.ok) throw new Error(`${prefix} old claim failed: ${claimed.failure.message}`)
        return { path: dbPath, runId, roundId: blocked.value.id, oldOwnerInstance: ownerInstance }
      } finally {
        store.close()
      }
    }
    const wait = (ms: number): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, ms))

    const hold = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const holdExit = new Promise<number>((resolveExit, rejectExit) => {
      hold.on('error', rejectExit)
      hold.on('exit', (code) => resolveExit(code ?? 1))
    })
    const deadPid = hold.pid
    if (deadPid === undefined) throw new Error('missing hold child pid')
    let holdKilled = false
    try {
      const deadOwnerInstance = ownerTuple(deadPid)
      const positive = await seedClaimedRound('9b-positive', deadOwnerInstance, {
        deadline: baseTime + 60_000,
        contextValidUntil: baseTime + 30_000,
        claimNow: baseTime - 1_000,
      })
      insertCanary(positive.path, '9b_canary_positive')
      const canaryBefore = readCanary(positive.path, '9b_canary_positive')
      hold.kill('SIGKILL')
      await holdExit
      holdKilled = true
      const fixture = makeHost()
      fixture.now = baseTime
      let enteredResolve!: () => void
      const entered = new Promise<void>((resolveEntered) => {
        enteredResolve = resolveEntered
      })
      let releaseResolve!: () => void
      const release = new Promise<void>((resolveRelease) => {
        releaseResolve = resolveRelease
      })
      fixture.setAuthorityGate({ action: 'model.request', entered: () => enteredResolve(), release })
      let modelCalls = 0
      let outbound = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(positive.path, fixture, {
          recoveryIntervalMs: 20,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded' as const, text: '9b claimed round continued', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      await entered
      const during = readRun(positive.path, positive.runId)
      expect(during.owner_epoch, 'takeover increments the persisted epoch exactly once').toBe(3)
      expect(during.owner_instance).not.toBe(deadOwnerInstance)
      expect(JSON.parse(during.owner_instance as string)).toEqual([osHostname(), process.pid, expect.any(String)])
      expect(during.checkpoint_revision).toBe(1)
      expect(readRound(positive.path, positive.runId)).toMatchObject({
        status: 'claimed',
        revision: 2,
        accepted_revision: 2,
        claimed_epoch: 3,
        close_reason: null,
      })
      expect(modelCalls).toBe(0)
      expect(outbound).toBe(0)
      await wait(60)
      expect(readRun(positive.path, positive.runId).owner_epoch).toBe(3)
      releaseResolve()
      await waitFor(async () => terminalCount(positive.path, positive.runId) === 1, 8_000)
      expect(modelCalls).toBe(2)
      expect(outbound).toBe(1)
      const finished = readRun(positive.path, positive.runId)
      expect(finished).toMatchObject({ owner_instance: null, owner_epoch: 3, status: 'completed' })
      expect(finished.checkpoint_revision).toBeGreaterThan(1)
      expect(readRound(positive.path, positive.runId)).toMatchObject({ status: 'closed', close_reason: 'determinate-result' })
      expect(readCanary(positive.path, '9b_canary_positive')).toEqual(canaryBefore)
      await wait(60)
      expect(modelCalls).toBe(2)

      const runNegative = async (
        prefix: string,
        ownerInstance: string,
        settings: { readonly deadline: number; readonly contextValidUntil: number; readonly claimNow: number; readonly blockedOnly?: boolean },
        mutate?: (dbPath: string) => void
      ): Promise<void> => {
        const seeded = await seedClaimedRound(prefix, ownerInstance, settings)
        insertCanary(seeded.path, `9b_canary_${prefix}`)
        mutate?.(seeded.path)
        const before = fullDump(seeded.path)
        const canary = readCanary(seeded.path, `9b_canary_${prefix}`)
        const negativeFixture = makeHost()
        negativeFixture.now = baseTime
        let negativeModelCalls = 0
        let negativeOutbound = 0
        const negativeAssembly = await createLifecycleGovernanceAssembly(
          options(seeded.path, negativeFixture, {
            recoveryIntervalMs: 15,
            syntheticModel: {
              model,
              respond(input) {
                negativeModelCalls += 1
                return scripted(input)
              },
            },
            syntheticCapabilities: {
              async execute() {
                negativeOutbound += 1
                return { kind: 'succeeded' as const, text: 'must not run', isError: false, truncated: false }
              },
            },
          })
        )
        assemblies.push(negativeAssembly)
        await wait(150)
        expect(negativeModelCalls, prefix).toBe(0)
        expect(negativeOutbound, prefix).toBe(0)
        expect(terminalCount(seeded.path, seeded.runId), prefix).toBe(0)
        expect(fullDump(seeded.path), prefix).toBe(before)
        expect(readCanary(seeded.path, `9b_canary_${prefix}`), prefix).toEqual(canary)
      }

      await runNegative('9b-live-owner', ownerTuple(process.pid), {
        deadline: baseTime + 60_000,
        contextValidUntil: baseTime + 30_000,
        claimNow: baseTime - 1_000,
      })
      await runNegative('9b-opaque-owner', 'opaque_9b_owner', {
        deadline: baseTime + 60_000,
        contextValidUntil: baseTime + 30_000,
        claimNow: baseTime - 1_000,
      })
      await runNegative('9b-expired-context', ownerTuple(deadPid), {
        deadline: baseTime + 60_000,
        contextValidUntil: baseTime,
        claimNow: baseTime - 500,
      })
      await runNegative('9b-deadline', ownerTuple(deadPid), {
        deadline: baseTime,
        contextValidUntil: baseTime + 30_000,
        claimNow: baseTime - 500,
      })
      await runNegative('9b-open-blocked', 'inst_not_used', {
        deadline: baseTime + 60_000,
        contextValidUntil: baseTime + 30_000,
        claimNow: baseTime - 1_000,
        blockedOnly: true,
      })

      const resumedPath = prepare('9b-resumed-no-ledger')
      let resumedRunId = ''
      const resumedStore = openLifecycleGovernedSqliteStore(resumedPath)
      try {
        const admitted = await resumedStore.admission.acceptRun({
          scope,
          commandId: '9b_resumed_accept' as never,
          target: { kind: 'new-conversation', title: '9b resumed' },
          text: 'resumed without local ledger',
          request: { requestDigest: 'a'.repeat(64) },
          now: baseTime - 5_000,
          routes: [{ path: '/orders' }],
        })
        if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error('resumed admission failed')
        const runId = admitted.value.value.run.id as string
        resumedRunId = runId
        const lifecycle = resumedStore.lifecycle!
        const seedOwner = { instanceId: 'inst_seed_resumed', epoch: 1 }
        const claimed = await lifecycle.claimRun({
          scope,
          commandId: '9b_resumed_claim' as never,
          runId: runId as never,
          expectedCheckpointRevision: 1,
          owner: seedOwner,
          now: baseTime - 4_000,
        })
        if (!claimed.ok) throw new Error(claimed.failure.message)
        const released = await lifecycle.releaseRun({
          scope,
          commandId: '9b_resumed_release' as never,
          runId: runId as never,
          expectedCheckpointRevision: 1,
          owner: seedOwner,
          now: baseTime - 3_800,
        })
        if (!released.ok) throw new Error(released.failure.message)
        const blocked = await lifecycle.recordAuthorizationBlock({
          scope,
          commandId: '9b_resumed_block' as never,
          runId: runId as never,
          expectedRound: null,
          expectedProgress: { checkpointRevision: 1, pendingStep: 'model.request' },
          blockedAt: baseTime - 3_000,
          deadline: baseTime + 60_000,
          reason: 'authority-unavailable',
          audit: {
            action: 'authorization.block',
            actorId: scope.subjectId,
            at: baseTime - 3_000,
            source: 'system',
            reason: 'authority-unavailable',
            kind: 'authorization.blocked',
            roundId: 'placeholder',
            roundRevision: 1,
          },
        })
        if (!blocked.ok) throw new Error(blocked.failure.message)
        const resumed = await lifecycle.resumeAuthorization({
          scope,
          commandId: '9b_resumed_resume' as never,
          runId: runId as never,
          round: { roundId: blocked.value.id, revision: 1, deadline: baseTime + 60_000 },
          acceptedRevision: 2,
          grant: { proofRef: 'proof_9b_resumed', validUntil: baseTime + 60_000 },
          contextRef: 'ctx_9b_resumed',
          contextValidUntil: baseTime + 30_000,
          now: baseTime - 2_000,
          audit: {
            action: 'authorization.resume',
            actorId: scope.subjectId,
            at: baseTime - 2_000,
            source: 'system',
            reason: 'resumed',
            kind: 'authorization.resumed',
            roundId: blocked.value.id,
            roundRevision: 2,
          },
        })
        if (!resumed.ok) throw new Error(resumed.failure.message)
      } finally {
        resumedStore.close()
      }
      insertCanary(resumedPath, '9b_canary_resumed')
      const resumedBefore = fullDump(resumedPath)
      const resumedFixture = makeHost()
      resumedFixture.now = baseTime
      let resumedModelCalls = 0
      let resumedOutbound = 0
      const resumedAssembly = await createLifecycleGovernanceAssembly(
        options(resumedPath, resumedFixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              resumedModelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              resumedOutbound += 1
              return { kind: 'succeeded' as const, text: 'must not run resumed', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(resumedAssembly)
      await wait(150)
      expect(resumedModelCalls).toBe(0)
      expect(resumedOutbound).toBe(0)
      expect(fullDump(resumedPath)).toBe(resumedBefore)
      expect(readRun(resumedPath, resumedRunId)).toMatchObject({ owner_instance: null, checkpoint_revision: 1 })
      expect(readRound(resumedPath, resumedRunId)).toMatchObject({
        status: 'resumed',
        revision: 2,
        accepted_revision: 2,
        claimed_epoch: null,
      })

      const laterPath = prepare('9b-later-same-ms')
      let conversationId = ''
      let laterRunId = ''
      const laterStore = openLifecycleGovernedSqliteStore(laterPath)
      try {
        const first = await laterStore.admission.acceptRun({
          scope,
          commandId: '9b_later_first' as never,
          target: { kind: 'new-conversation', title: '9b later' },
          text: 'head stays live',
          request: { requestDigest: 'a'.repeat(64) },
          now: baseTime - 5_000,
          routes: [{ path: '/orders' }],
        })
        if (!first.ok || first.value.kind !== 'committed') throw new Error('later first admission failed')
        const firstRunId = first.value.value.run.id as string
        conversationId = first.value.value.run.conversationId
        const second = await laterStore.admission.acceptRun({
          scope,
          commandId: '9b_later_second' as never,
          target: { kind: 'existing-conversation', conversationId },
          text: 'later same millisecond',
          request: { requestDigest: 'b'.repeat(64) },
          now: baseTime - 5_000,
          routes: [{ path: '/orders' }],
        })
        if (!second.ok || second.value.kind !== 'committed') throw new Error('later second admission failed')
        laterRunId = second.value.value.run.id as string
        const headClaim = await laterStore.lifecycle!.claimRun({
          scope,
          commandId: '9b_later_head_claim' as never,
          runId: firstRunId as never,
          expectedCheckpointRevision: 1,
          owner: { instanceId: ownerTuple(process.pid), epoch: 1 },
          now: baseTime - 4_000,
        })
        if (!headClaim.ok) throw new Error(headClaim.failure.message)
      } finally {
        laterStore.close()
      }
      insertCanary(laterPath, '9b_canary_later')
      const laterBefore = fullDump(laterPath)
      const laterHeadBefore = readRun(laterPath, laterRunId)
      const laterFixture = makeHost()
      laterFixture.now = baseTime
      let laterModelCalls = 0
      let laterOutbound = 0
      const laterAssembly = await createLifecycleGovernanceAssembly(
        options(laterPath, laterFixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              laterModelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              laterOutbound += 1
              return { kind: 'succeeded' as const, text: 'must not run later', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(laterAssembly)
      await wait(150)
      expect(conversationId).not.toBe('')
      expect(laterModelCalls).toBe(0)
      expect(laterOutbound).toBe(0)
      expect(fullDump(laterPath)).toBe(laterBefore)
      expect(readRun(laterPath, laterRunId)).toEqual(laterHeadBefore)
    } finally {
      if (!holdKilled) {
        hold.kill('SIGKILL')
        await holdExit.catch(() => undefined)
      }
    }
  }, 30_000)

  it('9b orders real two-process old and successor callbacks on a shared latch for ordinary and confirmed writes', async () => {
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    const baseTime = 1_700_000_000_000
    const serverRoot = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../../..')
    const persistenceEntry = resolve(serverRoot, 'node_modules/@eosway/lodestar-persistence/dist/index.js')
    expect(existsSync(persistenceEntry), `missing built persistence at ${persistenceEntry}`).toBe(true)
    const scriptDir = mkdtempSync(join(tmpdir(), 'lodestar-p02-30-server-9b-callback-'))
    tempDirs.push(scriptDir)
    const scriptPath = join(scriptDir, '9b-callback-child.mjs')
    writeFileSync(
      scriptPath,
      [
        "import { readFileSync, writeFileSync } from 'node:fs'",
        'const [persistenceUrl, dbPath, latchPath, markerPath, token, role, mode, runId, operationId, batchId, dispatchId, oldOwnerInstance, oldEpochText, oldCheckpointText, bindingRevision, nowText, oldOutcome] = process.argv.slice(2)',
        'const oldEpoch = Number(oldEpochText)',
        'const oldCheckpoint = Number(oldCheckpointText)',
        'const now = Number(nowText)',
        'for (let attempt = 0; attempt < 1000; attempt += 1) {',
        '  try { if (readFileSync(latchPath, "utf8") === token) break } catch {}',
        '  await new Promise((resolve) => setTimeout(resolve, 5))',
        '}',
        'if (readFileSync(latchPath, "utf8") !== token) throw new Error("latch token not delivered: " + token)',
        'const persistence = await import(persistenceUrl)',
        'const scope = { subjectId: "actor_a", domainId: "domain_a" }',
        'let store',
        'let result = { ok: false }',
        'try {',
        '  store = persistence.openLifecycleGovernedSqliteStore(dbPath)',
        '  const lifecycle = store.lifecycle',
        '  if (role === "old" && mode === "ordinary") {',
        '    const recorded = await lifecycle.recordOrdinaryResult({ scope, commandId: "cmd_old_ordinary_latch", runId, owner: { instanceId: oldOwnerInstance, epoch: oldEpoch }, expectedCheckpointRevision: oldCheckpoint, operationId, attemptId: "attempt_old_latch", batchId, batchAutoAllowed: true, resultDigest: "d".repeat(64), conclusion: "succeeded", resultText: "old ordinary latch", isError: false, truncated: false, inputRevision: 1, capabilityRevision: "1", bindingRevision, nextProgress: { checkpointRevision: oldCheckpoint + 1, eventSequence: 0 }, now })',
        '    result = { ok: recorded.ok, failure: recorded.ok ? null : recorded.failure.message }',
        '  } else if (role === "old" && mode === "confirmed") {',
        '    const succeeded = oldOutcome !== "unknown"',
        '    const recorded = await lifecycle.recordWriteOutcome({ scope, commandId: "cmd_old_confirmed_latch_" + oldOutcome, dispatchId, outcome: succeeded ? { status: "succeeded", conclusion: "succeeded", recordedAt: now } : { status: "unknown", conclusion: "unknown", recordedAt: now }, expectedCheckpointRevision: oldCheckpoint, nextProgress: { checkpointRevision: succeeded ? oldCheckpoint + 1 : oldCheckpoint, eventSequence: 0 }, now, inputRevision: 1, capabilityRevision: "1", bindingRevision })',
        '    result = { ok: recorded.ok, failure: recorded.ok ? null : recorded.failure.message, checkpoint: recorded.ok ? recorded.value.progress.checkpointRevision : null }',
        '  } else if (role === "new") {',
        '    const read = await lifecycle.readLifecycleRunState({ scope, runId })',
        '    if (!read.ok) throw new Error(read.failure.message)',
        '    const current = read.value',
        '    if (current.owner === undefined) throw new Error("missing old owner")',
        '    const owner = { instanceId: "inst_successor_" + mode, epoch: current.owner.epoch + 1 }',
        '    const claimed = await lifecycle.claimRun({ scope, commandId: "cmd_new_claim_" + mode, runId, expectedCheckpointRevision: current.checkpointRevision, owner, expectedOwner: { instanceId: oldOwnerInstance, epoch: oldEpoch }, previousOwnerInactive: true, now })',
        '    result = { ok: claimed.ok, failure: claimed.ok ? null : claimed.failure.message, checkpoint: current.checkpointRevision, owner: claimed.ok ? claimed.value.run.owner : null }',
        '  } else {',
        '    throw new Error("unknown role/mode " + role + "/" + mode)',
        '  }',
        '} catch (error) {',
        '  result = { ok: false, thrown: String(error) }',
        '}',
        'try { store?.close() } catch (error) { result = { ...result, closeError: String(error) } }',
        'writeFileSync(markerPath, JSON.stringify(result))',
      ].join('\n'),
      'utf8'
    )
    const fullDump = (dbPath: string): string => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
        const out: Record<string, unknown> = {}
        for (const { name } of tables) out[name] = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()
        return JSON.stringify(out)
      } finally {
        db.close()
      }
    }
    const readRun = (dbPath: string, runId: string) => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return db
          .prepare(
            `SELECT lr.owner_instance, lr.owner_epoch, rr.status, rr.checkpoint_revision
             FROM runtime_lifecycle_runs lr JOIN runtime_runs rr ON rr.id = lr.run_id WHERE lr.run_id = ?`
          )
          .get(runId) as { owner_instance: string | null; owner_epoch: number; status: string; checkpoint_revision: number }
      } finally {
        db.close()
      }
    }
    const readCall = (dbPath: string, runId: string, operationId: string) => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? AND operation_id = ?').get(runId, operationId)
      } finally {
        db.close()
      }
    }
    const insertCanary = (dbPath: string, id: string): void => {
      const db = new DatabaseSync(dbPath)
      try {
        db.exec('PRAGMA foreign_keys = ON')
        db.prepare(
          `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, created_at, updated_at)
           VALUES (?, NULL, 'actor_a', 'queued', 0, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`
        ).run(id)
      } finally {
        db.close()
      }
    }
    const readCanary = (dbPath: string, id: string) => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return db.prepare('SELECT * FROM runtime_runs WHERE id = ?').get(id)
      } finally {
        db.close()
      }
    }
    const insertUnadmitted = (dbPath: string, prefix: string): void => {
      const db = new DatabaseSync(dbPath)
      try {
        db.exec('PRAGMA foreign_keys = ON')
        db.prepare(
          `INSERT INTO runtime_conversations (id, actor_id, created_at, title, origin)
           VALUES (?, 'actor_a', '2026-12-24T00:00:00.000Z', 'Old', 'product')`
        ).run(`${prefix}_conv`)
        db.prepare(
          `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, created_at, updated_at)
           VALUES (?, NULL, 'actor_a', 'queued', 0, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`
        ).run(`${prefix}_run_null`)
        db.prepare(
          `INSERT INTO runtime_runs (id, conversation_id, actor_id, status, last_event_seq, created_at, updated_at)
           VALUES (?, ?, 'actor_a', 'waiting', 0, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`
        ).run(`${prefix}_run_bound`, `${prefix}_conv`)
        db.prepare(
          `INSERT INTO runtime_operations (id, run_id, actor_id, tool_name, tool_kind, risk_level, status, input_version, execution_args, created_at, updated_at)
           VALUES (?, ?, 'actor_a', 'old.tool', 'business.query', 'R1', 'awaiting_input', 1, '{}', '2026-12-24T00:00:01.000Z', '2026-12-24T00:00:01.000Z')`
        ).run(`${prefix}_op`, `${prefix}_run_bound`)
        db.prepare(
          `INSERT INTO runtime_waits (id, run_id, operation_id, actor_id, kind, status, input_version, tool_name, tool_kind, risk_level, created_at, expires_at, form_json)
           VALUES (?, ?, ?, 'actor_a', 'input', 'open', 1, 'old.tool', 'business.query', 'R1', '2026-12-24T00:00:01.000Z', '2026-12-25T00:00:01.000Z', '{"missing":["x"],"fields":[]}')`
        ).run(`${prefix}_wait`, `${prefix}_run_bound`, `${prefix}_op`)
        db.prepare(
          `INSERT INTO runtime_session_entries (id, conversation_id, actor_id, seq, kind, created_at, run_id, user_text)
           VALUES (?, ?, 'actor_a', 1, 'user_input', '2026-12-24T00:00:02.000Z', ?, 'old input')`
        ).run(`${prefix}_entry`, `${prefix}_conv`, `${prefix}_run_bound`)
      } finally {
        db.close()
      }
    }
    const readUnadmitted = (dbPath: string, prefix: string): string => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return JSON.stringify({
          conversations: db.prepare('SELECT * FROM runtime_conversations WHERE id = ?').all(`${prefix}_conv`),
          runs: db.prepare('SELECT * FROM runtime_runs WHERE id IN (?, ?) ORDER BY id').all(`${prefix}_run_null`, `${prefix}_run_bound`),
          operations: db.prepare('SELECT * FROM runtime_operations WHERE id = ?').all(`${prefix}_op`),
          waits: db.prepare('SELECT * FROM runtime_waits WHERE id = ?').all(`${prefix}_wait`),
          entries: db.prepare('SELECT * FROM runtime_session_entries WHERE id = ?').all(`${prefix}_entry`),
        })
      } finally {
        db.close()
      }
    }
    const ordinarySeed = async (prefix: string) => {
      const dbPath = prepare(prefix)
      const store = openLifecycleGovernedSqliteStore(dbPath)
      try {
        const admitted = await store.admission.acceptRun({
          scope,
          commandId: `${prefix}_accept` as never,
          target: { kind: 'new-conversation', title: '9b latch ordinary' },
          text: '9b latch ordinary',
          request: { requestDigest: 'a'.repeat(64) },
          now: baseTime - 5_000,
          routes: [{ path: '/orders' }],
        })
        if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error(`${prefix} admission failed`)
        const runId = admitted.value.value.run.id as string
        const oldOwner = { instanceId: `inst_old_${prefix}`, epoch: 1 }
        const lifecycle = store.lifecycle!
        const claimed = await lifecycle.claimRun({
          scope,
          commandId: `${prefix}_claim` as never,
          runId: runId as never,
          expectedCheckpointRevision: 1,
          owner: oldOwner,
          now: baseTime - 4_000,
        })
        if (!claimed.ok) throw new Error(claimed.failure.message)
        const operationId = `op_${prefix}`
        const batchId = `batch_${prefix}`
        const planned = await lifecycle.recordBatchPlan({
          scope,
          commandId: `${prefix}_plan` as never,
          runId: runId as never,
          owner: oldOwner,
          expectedCheckpointRevision: 1,
          now: baseTime - 3_900,
          batchId,
          assistantEntryId: `entry_${prefix}`,
          assistantText: 'latch ordinary',
          capsetRef: 'lifecycle',
          plannedAt: baseTime - 3_900,
          calls: [
            {
              toolCallId: `call_${prefix}`,
              operationId: operationId as never,
              toolName: 'orders.read',
              toolKind: 'business.query',
              riskLevel: 'R1',
              inputRevision: 1,
              argsSummary: '{"tool":"orders.read"}',
              argsDigest: 'b'.repeat(64),
              executionArgs: '{"id":"7"}',
              capabilityRef: 'cap.orders.read',
              capabilityRevision: '1' as never,
              bindingRevision: 'binding-1',
              evidenceRule: { kind: 'operation-result' },
              actualAction: 'read',
              actualTarget: 'orders/7',
              wait: null,
            },
          ],
          initialWait: null,
        })
        if (!planned.ok) throw new Error(planned.failure.message)
        return { path: dbPath, runId, operationId, batchId, oldOwner, checkpoint: 2 }
      } finally {
        store.close()
      }
    }
    const confirmedSeed = async (prefix: string) => {
      const dbPath = prepare(prefix)
      const store = openLifecycleGovernedSqliteStore(dbPath)
      try {
        const admitted = await store.admission.acceptRun({
          scope,
          commandId: `${prefix}_accept` as never,
          target: { kind: 'new-conversation', title: '9b latch confirmed' },
          text: '9b latch confirmed',
          request: { requestDigest: 'a'.repeat(64) },
          now: baseTime - 5_000,
          routes: [{ path: '/orders' }],
        })
        if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error(`${prefix} admission failed`)
        const runId = admitted.value.value.run.id as string
        const oldOwner = { instanceId: `inst_old_${prefix}`, epoch: 1 }
        const lifecycle = store.lifecycle!
        const claimed = await lifecycle.claimRun({
          scope,
          commandId: `${prefix}_claim` as never,
          runId: runId as never,
          expectedCheckpointRevision: 1,
          owner: oldOwner,
          now: baseTime - 4_000,
        })
        if (!claimed.ok) throw new Error(claimed.failure.message)
        const operationId = `op_${prefix}`
        const batchId = `batch_${prefix}`
        const waitId = `wait_${prefix}`
        const dispatchId = `dispatch_${prefix}`
        const planned = await lifecycle.recordBatchPlan({
          scope,
          commandId: `${prefix}_plan` as never,
          runId: runId as never,
          owner: oldOwner,
          expectedCheckpointRevision: 1,
          now: baseTime - 3_900,
          batchId,
          assistantEntryId: `entry_${prefix}`,
          assistantText: 'latch confirmed',
          capsetRef: 'lifecycle',
          plannedAt: baseTime - 3_900,
          calls: [
            {
              toolCallId: `call_${prefix}`,
              operationId: operationId as never,
              toolName: 'orders.write',
              toolKind: 'business.command',
              riskLevel: 'R2',
              inputRevision: 1,
              argsSummary: '{"tool":"orders.write"}',
              argsDigest: 'b'.repeat(64),
              executionArgs: '{"id":"7"}',
              capabilityRef: 'cap.orders.write',
              capabilityRevision: '1' as never,
              bindingRevision: 'binding-write',
              evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' },
              actualAction: 'write',
              actualTarget: 'orders/7',
              wait: {
                waitId: waitId as never,
                operationId: operationId as never,
                kind: 'confirmation',
                inputRevision: 1,
                deadline: baseTime + 60_000,
              },
            },
          ],
          initialWait: null,
        })
        if (!planned.ok) throw new Error(planned.failure.message)
        const approved = await lifecycle.resolveWait({
          scope,
          commandId: `${prefix}_approve` as never,
          runId: runId as never,
          waitId: waitId as never,
          expectedInputRevision: 1,
          decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
          now: baseTime - 3_700,
        })
        if (!approved.ok || approved.value.approval === undefined) throw new Error(`${prefix} approval failed`)
        const consumed = await lifecycle.consumeWriteDispatch({
          scope,
          commandId: `${prefix}_consume` as never,
          runId: runId as never,
          owner: oldOwner,
          operationId: operationId as never,
          expectedCheckpointRevision: 3,
          expectedInputRevision: 1,
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
          approval: approved.value.approval,
          permissionRef: `perm_${prefix}` as never,
          permissionValidUntil: baseTime + 50_000,
          actualAction: 'write',
          actualTarget: 'orders/7',
          requestDigest: 'b'.repeat(64) as never,
          dispatchId: dispatchId as never,
          now: baseTime - 3_600,
          batchId: batchId as never,
          waitId: waitId as never,
          verifyPlan: {
            readCapabilityRef: 'cap.orders.read' as never,
            verificationRevision: 'binding-write',
            boundReadTarget: 'orders/7',
            maxAttempts: 2,
            verificationDeadline: baseTime + 40_000,
          },
        })
        if (!consumed.ok) throw new Error(`${prefix} consume failed: ${consumed.failure.message}`)
        return { path: dbPath, runId, operationId, batchId, dispatchId, oldOwner, checkpoint: 4 }
      } finally {
        store.close()
      }
    }
    type CallbackMarker = {
      readonly ok: boolean
      readonly failure?: string | null
      readonly thrown?: string
      readonly checkpoint?: number
      readonly owner?: { readonly instanceId: string; readonly epoch: number } | null
    }
    const runPair = async (input: {
      readonly dbPath: string
      readonly runId: string
      readonly mode: 'ordinary' | 'confirmed'
      readonly operationId: string
      readonly batchId: string
      readonly dispatchId: string
      readonly oldOwner: { readonly instanceId: string; readonly epoch: number }
      readonly checkpoint: number
      readonly order: readonly ['old' | 'new', 'old' | 'new']
      readonly oldOutcome?: 'succeeded' | 'unknown'
    }): Promise<{
      readonly markers: { readonly old: CallbackMarker; readonly new: CallbackMarker }
      readonly snapshots: { readonly old: string; readonly new: string }
    }> => {
      const pairDir = mkdtempSync(join(tmpdir(), 'lodestar-p02-30-server-9b-latch-'))
      tempDirs.push(pairDir)
      const latchPath = join(pairDir, 'latch.txt')
      const markerPath = (role: 'old' | 'new') => join(pairDir, `${role}.json`)
      const token = (role: 'old' | 'new') => `${input.mode}:${role}`
      const bindingRevision = input.mode === 'ordinary' ? 'binding-1' : 'binding-write'
      writeFileSync(latchPath, '')
      const spawnChild = (role: 'old' | 'new') =>
        spawn(
          process.execPath,
          [
            scriptPath,
            pathToFileURL(persistenceEntry).href,
            input.dbPath,
            latchPath,
            markerPath(role),
            token(role),
            role,
            input.mode,
            input.runId,
            input.operationId,
            input.batchId,
            input.dispatchId,
            input.oldOwner.instanceId,
            String(input.oldOwner.epoch),
            String(input.checkpoint),
            bindingRevision,
            String(baseTime + 1_000),
            input.oldOutcome ?? 'succeeded',
          ],
          { cwd: serverRoot, stdio: 'ignore' }
        )
      const children = { old: spawnChild('old'), new: spawnChild('new') }
      const exits = {
        old: new Promise<number>((resolveExit, rejectExit) => {
          children.old.on('error', rejectExit)
          children.old.on('exit', (code) => resolveExit(code ?? 1))
        }),
        new: new Promise<number>((resolveExit, rejectExit) => {
          children.new.on('error', rejectExit)
          children.new.on('exit', (code) => resolveExit(code ?? 1))
        }),
      }
      const markers: Partial<Record<'old' | 'new', CallbackMarker>> = {}
      const snapshots: Partial<Record<'old' | 'new', string>> = {}
      for (const role of input.order) {
        writeFileSync(latchPath, token(role))
        await waitFor(async () => existsSync(markerPath(role)), 5_000)
        const exitCode = await exits[role]
        expect(exitCode, `${input.mode}:${role}`).toBe(0)
        markers[role] = JSON.parse(readFileSync(markerPath(role), 'utf8')) as CallbackMarker
        snapshots[role] = fullDump(input.dbPath)
      }
      return {
        markers: { old: markers.old as CallbackMarker, new: markers.new as CallbackMarker },
        snapshots: { old: snapshots.old as string, new: snapshots.new as string },
      }
    }
    const wait = (ms: number): Promise<void> => new Promise((resolveWait) => setTimeout(resolveWait, ms))

    {
      const seeded = await ordinarySeed('9b-latch-ordinary')
      insertCanary(seeded.path, '9b_canary_latch_ordinary')
      insertUnadmitted(seeded.path, '9b_old_ordinary')
      const canary = readCanary(seeded.path, '9b_canary_latch_ordinary')
      const unadmitted = readUnadmitted(seeded.path, '9b_old_ordinary')
      const oldFirst = await runPair({
        dbPath: seeded.path,
        runId: seeded.runId,
        mode: 'ordinary',
        operationId: seeded.operationId,
        batchId: seeded.batchId,
        dispatchId: '',
        oldOwner: seeded.oldOwner,
        checkpoint: seeded.checkpoint,
        order: ['old', 'new'],
      })
      expect(oldFirst.markers.old.ok).toBe(true)
      expect(oldFirst.markers.new.ok).toBe(true)
      const afterOldFirst = readRun(seeded.path, seeded.runId)
      expect(afterOldFirst.owner_epoch).toBe(2)
      expect(afterOldFirst.owner_instance).toBe('inst_successor_ordinary')
      expect(afterOldFirst.checkpoint_revision).toBe(3)
      expect(readCall(seeded.path, seeded.runId, seeded.operationId)?.conclusion).toBe('succeeded')
      expect(readCanary(seeded.path, '9b_canary_latch_ordinary')).toEqual(canary)
      expect(readUnadmitted(seeded.path, '9b_old_ordinary')).toBe(unadmitted)

      const newFirstSeed = await ordinarySeed('9b-latch-ordinary-reverse')
      insertCanary(newFirstSeed.path, '9b_canary_latch_ordinary_reverse')
      insertUnadmitted(newFirstSeed.path, '9b_old_ordinary_reverse')
      const newFirstCanary = readCanary(newFirstSeed.path, '9b_canary_latch_ordinary_reverse')
      const newFirstUnadmitted = readUnadmitted(newFirstSeed.path, '9b_old_ordinary_reverse')
      const newFirst = await runPair({
        dbPath: newFirstSeed.path,
        runId: newFirstSeed.runId,
        mode: 'ordinary',
        operationId: newFirstSeed.operationId,
        batchId: newFirstSeed.batchId,
        dispatchId: '',
        oldOwner: newFirstSeed.oldOwner,
        checkpoint: newFirstSeed.checkpoint,
        order: ['new', 'old'],
      })
      expect(newFirst.markers.new.ok).toBe(true)
      expect(newFirst.markers.old.ok).toBe(false)
      expect(newFirst.snapshots.old).toBe(newFirst.snapshots.new)
      const afterNewFirst = readRun(newFirstSeed.path, newFirstSeed.runId)
      expect(afterNewFirst).toMatchObject({ owner_instance: 'inst_successor_ordinary', owner_epoch: 2, checkpoint_revision: 2 })
      expect(readCall(newFirstSeed.path, newFirstSeed.runId, newFirstSeed.operationId)?.conclusion).toBeNull()
      expect(readCanary(newFirstSeed.path, '9b_canary_latch_ordinary_reverse')).toEqual(newFirstCanary)
      expect(readUnadmitted(newFirstSeed.path, '9b_old_ordinary_reverse')).toBe(newFirstUnadmitted)
    }

    {
      const seeded = await ordinarySeed('9b-latch-successor-race')
      const pairDir = mkdtempSync(join(tmpdir(), 'lodestar-p02-30-server-9b-race-'))
      tempDirs.push(pairDir)
      const latchPath = join(pairDir, 'latch.txt')
      writeFileSync(latchPath, '')
      const spawnSuccessor = (label: string, token: string) =>
        spawn(
          process.execPath,
          [
            scriptPath,
            pathToFileURL(persistenceEntry).href,
            seeded.path,
            latchPath,
            join(pairDir, `${label}.json`),
            token,
            'new',
            'ordinary',
            seeded.runId,
            seeded.operationId,
            seeded.batchId,
            '',
            seeded.oldOwner.instanceId,
            String(seeded.oldOwner.epoch),
            String(seeded.checkpoint),
            'binding-1',
            String(baseTime + 1_000),
            'succeeded',
          ],
          { cwd: serverRoot, stdio: 'ignore' }
        )
      const first = spawnSuccessor('first', 'race:first')
      const second = spawnSuccessor('second', 'race:second')
      const firstExit = new Promise<number>((resolveExit, rejectExit) => {
        first.on('error', rejectExit)
        first.on('exit', (code) => resolveExit(code ?? 1))
      })
      const secondExit = new Promise<number>((resolveExit, rejectExit) => {
        second.on('error', rejectExit)
        second.on('exit', (code) => resolveExit(code ?? 1))
      })
      writeFileSync(latchPath, 'race:first')
      await waitFor(async () => existsSync(join(pairDir, 'first.json')), 5_000)
      expect(await firstExit).toBe(0)
      const firstMarker = JSON.parse(readFileSync(join(pairDir, 'first.json'), 'utf8')) as CallbackMarker
      expect(firstMarker.ok).toBe(true)
      const afterFirst = fullDump(seeded.path)
      writeFileSync(latchPath, 'race:second')
      await waitFor(async () => existsSync(join(pairDir, 'second.json')), 5_000)
      expect(await secondExit).toBe(0)
      const secondMarker = JSON.parse(readFileSync(join(pairDir, 'second.json'), 'utf8')) as CallbackMarker
      expect(secondMarker.ok).toBe(false)
      expect(fullDump(seeded.path)).toBe(afterFirst)
      expect(readRun(seeded.path, seeded.runId)).toMatchObject({
        owner_instance: 'inst_successor_ordinary',
        owner_epoch: 2,
        checkpoint_revision: 2,
      })
    }

    {
      const seeded = await confirmedSeed('9b-latch-confirmed')
      insertCanary(seeded.path, '9b_canary_latch_confirmed')
      insertUnadmitted(seeded.path, '9b_old_confirmed')
      const canary = readCanary(seeded.path, '9b_canary_latch_confirmed')
      const unadmitted = readUnadmitted(seeded.path, '9b_old_confirmed')
      const oldFirst = await runPair({
        dbPath: seeded.path,
        runId: seeded.runId,
        mode: 'confirmed',
        operationId: seeded.operationId,
        batchId: seeded.batchId,
        dispatchId: seeded.dispatchId,
        oldOwner: seeded.oldOwner,
        checkpoint: seeded.checkpoint,
        order: ['old', 'new'],
      })
      expect(oldFirst.markers.old.ok).toBe(true)
      expect(oldFirst.markers.new.ok).toBe(true)
      const afterOldFirst = readRun(seeded.path, seeded.runId)
      expect(afterOldFirst.owner_epoch).toBe(2)
      expect(afterOldFirst.owner_instance).toBe('inst_successor_confirmed')
      expect(afterOldFirst.checkpoint_revision).toBe(5)
      expect(readCall(seeded.path, seeded.runId, seeded.operationId)?.conclusion).toBe('succeeded')
      const dbOld = new DatabaseSync(seeded.path, { readOnly: true })
      try {
        expect(dbOld.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get()).toEqual({ count: 1 })
        expect(dbOld.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get()).toEqual({ count: 0 })
      } finally {
        dbOld.close()
      }
      expect(readCanary(seeded.path, '9b_canary_latch_confirmed')).toEqual(canary)
      expect(readUnadmitted(seeded.path, '9b_old_confirmed')).toBe(unadmitted)

      const newFirstSeed = await confirmedSeed('9b-latch-confirmed-reverse')
      insertCanary(newFirstSeed.path, '9b_canary_latch_confirmed_reverse')
      insertUnadmitted(newFirstSeed.path, '9b_old_confirmed_reverse')
      const newFirstCanary = readCanary(newFirstSeed.path, '9b_canary_latch_confirmed_reverse')
      const newFirstUnadmitted = readUnadmitted(newFirstSeed.path, '9b_old_confirmed_reverse')
      const dbBefore = new DatabaseSync(newFirstSeed.path, { readOnly: true })
      let dispatchBefore: unknown
      try {
        dispatchBefore = dbBefore.prepare('SELECT * FROM runtime_lifecycle_dispatches').all()
      } finally {
        dbBefore.close()
      }
      const newFirst = await runPair({
        dbPath: newFirstSeed.path,
        runId: newFirstSeed.runId,
        mode: 'confirmed',
        operationId: newFirstSeed.operationId,
        batchId: newFirstSeed.batchId,
        dispatchId: newFirstSeed.dispatchId,
        oldOwner: newFirstSeed.oldOwner,
        checkpoint: newFirstSeed.checkpoint,
        order: ['new', 'old'],
      })
      expect(newFirst.markers.new.ok).toBe(true)
      expect(newFirst.markers.old.ok).toBe(false)
      expect(newFirst.snapshots.old).toBe(newFirst.snapshots.new)
      const afterNewFirst = readRun(newFirstSeed.path, newFirstSeed.runId)
      expect(afterNewFirst).toMatchObject({ owner_instance: 'inst_successor_confirmed', owner_epoch: 2, checkpoint_revision: 4 })
      expect(readCall(newFirstSeed.path, newFirstSeed.runId, newFirstSeed.operationId)?.conclusion).toBeNull()
      const dbAfter = new DatabaseSync(newFirstSeed.path, { readOnly: true })
      try {
        expect(dbAfter.prepare('SELECT * FROM runtime_lifecycle_dispatches').all()).toEqual(dispatchBefore)
        expect(dbAfter.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get()).toEqual({ count: 1 })
      } finally {
        dbAfter.close()
      }
      expect(readCanary(newFirstSeed.path, '9b_canary_latch_confirmed_reverse')).toEqual(newFirstCanary)
      expect(readUnadmitted(newFirstSeed.path, '9b_old_confirmed_reverse')).toBe(newFirstUnadmitted)

      const oldUnknownSeed = await confirmedSeed('9b-latch-confirmed-unknown')
      insertCanary(oldUnknownSeed.path, '9b_canary_latch_confirmed_unknown')
      insertUnadmitted(oldUnknownSeed.path, '9b_old_confirmed_unknown')
      const oldUnknownCanary = readCanary(oldUnknownSeed.path, '9b_canary_latch_confirmed_unknown')
      const oldUnknownUnadmitted = readUnadmitted(oldUnknownSeed.path, '9b_old_confirmed_unknown')
      const dbUnknownBefore = new DatabaseSync(oldUnknownSeed.path, { readOnly: true })
      let oldUnknownDispatchBefore: unknown
      try {
        oldUnknownDispatchBefore = dbUnknownBefore.prepare('SELECT * FROM runtime_lifecycle_dispatches').all()
      } finally {
        dbUnknownBefore.close()
      }
      const oldUnknown = await runPair({
        dbPath: oldUnknownSeed.path,
        runId: oldUnknownSeed.runId,
        mode: 'confirmed',
        operationId: oldUnknownSeed.operationId,
        batchId: oldUnknownSeed.batchId,
        dispatchId: oldUnknownSeed.dispatchId,
        oldOwner: oldUnknownSeed.oldOwner,
        checkpoint: oldUnknownSeed.checkpoint,
        order: ['new', 'old'],
        oldOutcome: 'unknown',
      })
      expect(oldUnknown.markers.new.ok).toBe(true)
      expect(oldUnknown.markers.old.ok).toBe(true)
      expect(oldUnknown.markers.old.checkpoint).toBe(4)
      expect(oldUnknown.snapshots.old).not.toBe(oldUnknown.snapshots.new)
      const afterUnknown = readRun(oldUnknownSeed.path, oldUnknownSeed.runId)
      expect(afterUnknown).toMatchObject({ owner_instance: 'inst_successor_confirmed', owner_epoch: 2, checkpoint_revision: 4 })
      expect(readCall(oldUnknownSeed.path, oldUnknownSeed.runId, oldUnknownSeed.operationId)?.conclusion).toBe('unknown')
      const dbUnknown = new DatabaseSync(oldUnknownSeed.path, { readOnly: true })
      try {
        expect(dbUnknown.prepare('SELECT * FROM runtime_lifecycle_dispatches').all()).toEqual(oldUnknownDispatchBefore)
        expect(dbUnknown.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches').get()).toEqual({ count: 1 })
        expect(dbUnknown.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals').get()).toEqual({ count: 0 })
      } finally {
        dbUnknown.close()
      }
      expect(readCanary(oldUnknownSeed.path, '9b_canary_latch_confirmed_unknown')).toEqual(oldUnknownCanary)
      expect(readUnadmitted(oldUnknownSeed.path, '9b_old_confirmed_unknown')).toBe(oldUnknownUnadmitted)
    }
    await wait(10)
  }, 30_000)

  it('S2 overlaps startup/periodic/resume without duplicate effects and keeps SSE/snapshot frames consistent', async () => {
    const path = prepare('s2-overlap')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    let modelCalls = 0
    let outbound = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        recoveryIntervalMs: 20,
        syntheticModel: {
          model,
          respond(input) {
            modelCalls += 1
            return scripted(input)
          },
        },
        syntheticCapabilities: {
          async execute() {
            outbound += 1
            return { kind: 'succeeded', text: 'overlap ok', isError: false, truncated: false }
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'overlap' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    let round: { round_id: string; revision: number; deadline: number } | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      if (((await response.json()) as { run: { status?: string } }).run.status !== 'waiting') return false
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        round = db
          .prepare('SELECT round_id, revision, deadline FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1')
          .get(runId) as { round_id: string; revision: number; deadline: number }
      } finally {
        db.close()
      }
      return round !== undefined
    })
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    assembly.mintResumeContext({
      scope,
      runId: runId as never,
      roundId: round!.round_id,
      requestRevision: round!.revision,
      validUntil: round!.deadline,
    })
    fixture.setModelAllowed(true)
    const sseResponse = await fetch(`${base}/runs/${runId}/events`, { headers })
    expect(sseResponse.status).toBe(200)
    const eventsPromise = sseResponse.text()
    const [firstResume, secondResume] = await Promise.all([
      assembly.resumeAuthorization(
        { scope, authorizationRef: 'overlap-1' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round!.round_id, requestRevision: round!.revision, commandId: 'overlap-resume-1' as never }
      ),
      assembly.resumeAuthorization(
        { scope, authorizationRef: 'overlap-2' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round!.round_id, requestRevision: round!.revision, commandId: 'overlap-resume-2' as never }
      ),
    ])
    expect([firstResume.kind, secondResume.kind].filter((kind) => kind === 'ok').length).toBeLessThanOrEqual(1)
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status?: string } }).run.status === 'completed'
    }, 5000)
    const eventsText = await Promise.race([eventsPromise, new Promise<string>((resolveText) => setTimeout(() => resolveText(''), 1500))])
    const finalSnapshot = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
    expect(finalSnapshot.status).toBe(200)
    const finalBody = (await finalSnapshot.json()) as { run: { status: string } }
    expect(finalBody.run.status).toBe('completed')
    expect(modelCalls).toBe(2)
    expect(outbound).toBe(1)
    if (eventsText.length > 0) {
      expect((eventsText.match(/run\.finished/g) ?? []).length).toBe(1)
    }
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ count: 1 })
    } finally {
      db.close()
    }
  })

  it('S3 rolls back a real commitTurn SQLite trigger fault with zero second model request', async () => {
    const path = prepare('s3-commit-fault')
    const fixture = makeHost()
    let modelCalls = 0
    let outbound = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        syntheticModel: {
          model,
          respond(input) {
            modelCalls += 1
            return scripted(input)
          },
        },
        syntheticCapabilities: {
          async execute() {
            outbound += 1
            return { kind: 'succeeded', text: 'should roll back', isError: false, truncated: false }
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const db = new DatabaseSync(path)
    try {
      db.exec(
        "CREATE TRIGGER fault_turn_commit BEFORE INSERT ON runtime_lifecycle_receipts WHEN NEW.kind = 'turn.commit' BEGIN SELECT RAISE(ABORT, 'injected commit fault'); END"
      )
    } finally {
      db.close()
    }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'commit fault' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status?: string } }).run.status === 'running'
    })
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 250))
    expect(modelCalls).toBe(1)
    expect(outbound).toBe(1)
    const inspectDb = new DatabaseSync(path, { readOnly: true })
    try {
      expect(inspectDb.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE kind = 'turn.commit'").get()).toEqual({
        count: 0,
      })
      expect(inspectDb.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({
        count: 0,
      })
      expect(inspectDb.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = ?').get(runId, 'tool_result')).toEqual({
        count: 0,
      })
    } finally {
      inspectDb.close()
    }
  })

  it('7c closes real resumed rounds at model, ordinary-result and confirmed-write commit points over TCP', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    const readClosure = (dbPath: string, runId: string) => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const count = (sql: string, ...args: Array<string | number>): number =>
          Number((db.prepare(sql).get(...args) as { count: number } | undefined)?.count ?? 0)
        return {
          round: db
            .prepare(
              `SELECT round_id, revision, accepted_revision, context_ref, context_valid_until, claimed_epoch,
                      status, close_reason, closed_at, pending_step, checkpoint_revision, deadline
               FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1`
            )
            .get(runId) as Record<string, unknown>,
          calls: db.prepare('SELECT ordinal, conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId) as Array<{
            ordinal: number
            conclusion: string
            result_ref: string
          }>,
          operation: db
            .prepare('SELECT id, status, outcome_kind, outcome_outbound, outcome_audit_id FROM runtime_operations WHERE run_id = ? ORDER BY rowid LIMIT 1')
            .get(runId) as Record<string, unknown>,
          run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId) as {
            status: string
            checkpoint_revision: number
          },
          determinate: db
            .prepare(
              "SELECT kind, reason, round_revision FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'authorization.determinate' ORDER BY rowid"
            )
            .all(runId) as Array<{ kind: string; reason: string; round_revision: number }>,
          dispatches: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?', runId),
          turnCommits: count("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'", runId),
        }
      } finally {
        db.close()
      }
    }
    const waitRound = async (dbPath: string, runId: string, pendingStep: string) => {
      let found: Record<string, unknown> | undefined
      await waitFor(async () => {
        const db = new DatabaseSync(dbPath, { readOnly: true })
        try {
          const row = db
            .prepare(
              'SELECT round_id, revision, deadline, status, pending_step, checkpoint_revision FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1'
            )
            .get(runId) as Record<string, unknown> | undefined
          if (row?.status !== 'open' || row.pending_step !== pendingStep) return false
          found = row
          return true
        } finally {
          db.close()
        }
      }, 10_000)
      return found as { round_id: string; revision: number; deadline: number; status: string; pending_step: string; checkpoint_revision: number }
    }
    const createWaitingRun = async (base: string, input: string): Promise<{ runId: string }> => {
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const body = (await created.json()) as { runId: string }
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${body.runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        return ((await response.json()) as { run: { status: string } }).run.status === 'waiting'
      }, 10_000)
      return body
    }
    const waitCompleted = async (base: string, runId: string) => {
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
      }, 10_000)
    }

    {
      const path = prepare('7c-model-closure')
      const fixture = makeHost()
      fixture.setModelAllowed(false)
      let modelCalls = 0
      let outbound = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded', text: 'model read', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const { runId } = await createWaitingRun(base, 'model closure')
      const round = await waitRound(path, runId, 'model.request')
      expect(round).toMatchObject({ status: 'open', revision: 1, pending_step: 'model.request', checkpoint_revision: 1 })
      const contextRef = assembly.mintResumeContext({
        scope,
        runId: runId as never,
        roundId: round.round_id,
        requestRevision: round.revision,
        validUntil: round.deadline,
      })
      expect(contextRef).toBeTruthy()
      fixture.setModelAllowed(true)
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_model' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-model-closure' as never }
      )
      expect(resumed.kind).toBe('ok')
      await waitCompleted(base, runId)
      await new Promise((resolve) => setTimeout(resolve, 60))
      const facts = readClosure(path, runId)
      expect(facts.round).toMatchObject({
        round_id: round.round_id,
        revision: 2,
        accepted_revision: 2,
        context_ref: null,
        context_valid_until: null,
        claimed_epoch: null,
        status: 'closed',
        close_reason: 'determinate-result',
        closed_at: fixture.now,
        pending_step: 'model.request',
        checkpoint_revision: 1,
        deadline: round.deadline,
      })
      expect(facts.calls).toEqual([{ ordinal: 1, conclusion: 'succeeded', result_ref: facts.operation.outcome_audit_id }])
      expect(facts.operation).toMatchObject({ status: 'succeeded', outcome_kind: 'succeeded', outcome_outbound: 1 })
      expect(facts.run).toEqual({ status: 'completed', checkpoint_revision: 5 })
      expect(facts.determinate).toEqual([{ kind: 'authorization.determinate', reason: 'determinate-result', round_revision: 2 }])
      expect(facts.turnCommits).toBe(1)
      expect(modelCalls).toBe(2)
      expect(outbound).toBe(1)
      const afterClose = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_model_late' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-model-closure-late' as never }
      )
      expect(afterClose.kind).not.toBe('ok')
      expect(modelCalls).toBe(2)
      expect(outbound).toBe(1)
    }

    {
      const path = prepare('7c-ordinary-closure')
      const fixture = makeHost()
      fixture.setAuthorityPolicy((request) => (request.action === 'operation.execute' ? 'denied' : undefined))
      let modelCalls = 0
      let outbound = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded', text: 'ordinary closure', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const { runId } = await createWaitingRun(base, 'ordinary closure')
      const round = await waitRound(path, runId, 'operation.execute')
      expect(round).toMatchObject({ status: 'open', revision: 1, pending_step: 'operation.execute', checkpoint_revision: 2 })
      const contextRef = assembly.mintResumeContext({
        scope,
        runId: runId as never,
        roundId: round.round_id,
        requestRevision: round.revision,
        validUntil: round.deadline,
      })
      expect(contextRef).toBeTruthy()
      fixture.setAuthorityPolicy(undefined)
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_ordinary' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-ordinary-closure' as never }
      )
      expect(resumed.kind).toBe('ok')
      await waitCompleted(base, runId)
      await new Promise((resolve) => setTimeout(resolve, 60))
      const facts = readClosure(path, runId)
      expect(facts.round).toMatchObject({
        round_id: round.round_id,
        revision: 2,
        accepted_revision: 2,
        context_ref: null,
        context_valid_until: null,
        claimed_epoch: null,
        status: 'closed',
        close_reason: 'determinate-result',
        closed_at: fixture.now,
        pending_step: 'operation.execute',
        checkpoint_revision: 2,
        deadline: round.deadline,
      })
      expect(facts.calls).toEqual([{ ordinal: 1, conclusion: 'succeeded', result_ref: facts.operation.outcome_audit_id }])
      expect(facts.operation).toMatchObject({ status: 'succeeded', outcome_kind: 'succeeded', outcome_outbound: 1 })
      expect(facts.run).toEqual({ status: 'completed', checkpoint_revision: 5 })
      expect(facts.determinate).toEqual([{ kind: 'authorization.determinate', reason: 'determinate-result', round_revision: 2 }])
      expect(facts.turnCommits).toBe(1)
      expect(modelCalls).toBe(2)
      expect(outbound).toBe(1)
    }

    {
      const path = prepare('7c-multi-call-closure')
      const fixture = makeHost()
      fixture.setAuthorityPolicy((request) => (request.action === 'operation.execute' ? 'denied' : undefined))
      let modelCalls = 0
      let outbound = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              const hasToolResult = input.messages.some((raw) => {
                if (typeof raw !== 'object' || raw === null) return false
                const role = (raw as { role?: unknown }).role
                return role === 'toolResult' || role === 'tool'
              })
              if (!hasToolResult) {
                return message(
                  [
                    { type: 'toolCall', id: 'call_multi_1', name: 'orders.read', arguments: { id: '11' } },
                    { type: 'toolCall', id: 'call_multi_2', name: 'orders.read', arguments: { id: '12' } },
                  ],
                  'toolUse'
                )
              }
              return message([{ type: 'text', text: 'multi done' }], 'stop')
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded', text: 'multi read', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const { runId } = await createWaitingRun(base, 'multi call closure')
      const round = await waitRound(path, runId, 'operation.execute')
      expect(round).toMatchObject({ status: 'open', revision: 1, pending_step: 'operation.execute', checkpoint_revision: 2 })
      assembly.mintResumeContext({
        scope,
        runId: runId as never,
        roundId: round.round_id,
        requestRevision: round.revision,
        validUntil: round.deadline,
      })
      fixture.setAuthorityPolicy(undefined)
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_multi' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-multi-closure' as never }
      )
      expect(resumed.kind).toBe('ok')
      await waitCompleted(base, runId)
      await new Promise((resolve) => setTimeout(resolve, 60))
      const facts = readClosure(path, runId)
      expect(facts.round).toMatchObject({
        round_id: round.round_id,
        revision: 2,
        accepted_revision: 2,
        context_ref: null,
        claimed_epoch: null,
        status: 'closed',
        close_reason: 'determinate-result',
        closed_at: fixture.now,
        pending_step: 'operation.execute',
        checkpoint_revision: 2,
        deadline: round.deadline,
      })
      expect(facts.calls).toHaveLength(2)
      expect(facts.calls.map((call) => call.conclusion)).toEqual(['succeeded', 'succeeded'])
      expect(facts.calls[0]!.result_ref).not.toBe(facts.calls[1]!.result_ref)
      expect(facts.run).toEqual({ status: 'completed', checkpoint_revision: 6 })
      expect(facts.determinate).toEqual([{ kind: 'authorization.determinate', reason: 'determinate-result', round_revision: 2 }])
      expect(facts.turnCommits).toBe(1)
      expect(modelCalls).toBe(2)
      expect(outbound).toBe(2)
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const outcomeAudits = db.prepare('SELECT outcome_audit_id FROM runtime_operations WHERE run_id = ? ORDER BY rowid').all(runId) as Array<{
          outcome_audit_id: string
        }>
        expect(outcomeAudits.map((row) => row.outcome_audit_id)).toEqual(facts.calls.map((call) => call.result_ref))
      } finally {
        db.close()
      }
    }

    {
      const path = prepare('7c-write-closure')
      const fixture = makeHost()
      fixture.setAuthorityPolicy((request) => (request.action === 'operation.execute' ? 'denied' : undefined))
      let modelCalls = 0
      let outbound = 0
      const writeDefinitions: readonly LifecycleToolDefinition[] = [
        {
          toolName: 'orders.write',
          toolKind: 'business.command',
          riskLevel: 'R2',
          capabilityRef: 'cap.orders.write',
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
          confirmation: true,
        },
      ]
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: writeDefinitions,
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              const hasToolResult = input.messages.some((raw) => {
                if (typeof raw !== 'object' || raw === null) return false
                const role = (raw as { role?: unknown }).role
                return role === 'toolResult' || role === 'tool'
              })
              if (!hasToolResult) return message([{ type: 'toolCall', id: 'call_write_closure', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
              return message([{ type: 'text', text: 'write closure done' }], 'stop')
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                outbound += 1
                return {
                  requestDigest: request.payloadDigest,
                  attemptId: request.permission.attemptId,
                  receivedAt: fixture.now,
                  evidenceRef: 'ev-write-closure',
                }
              },
            },
          },
          syntheticCapabilities: {
            async execute() {
              throw new Error('confirmed write must not fall back to ordinary executor')
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const { runId } = await createWaitingRun(base, 'write closure')
      let waitId = ''
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        const body = (await response.json()) as { waits: Array<{ id: string; kind: string }> }
        const approval = body.waits.find((wait) => wait.kind === 'approval')
        if (approval === undefined) return false
        waitId = approval.id
        return true
      }, 10_000)
      const decided = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decided.status)
      const round = await waitRound(path, runId, 'operation.execute')
      expect(round).toMatchObject({ status: 'open', revision: 1, pending_step: 'operation.execute', checkpoint_revision: 3 })
      const contextRef = assembly.mintResumeContext({
        scope,
        runId: runId as never,
        roundId: round.round_id,
        requestRevision: round.revision,
        validUntil: round.deadline,
      })
      expect(contextRef).toBeTruthy()
      fixture.setAuthorityPolicy(undefined)
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_write' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-write-closure' as never }
      )
      expect(resumed.kind).toBe('ok')
      await waitCompleted(base, runId)
      await new Promise((resolve) => setTimeout(resolve, 60))
      const facts = readClosure(path, runId)
      expect(facts.round).toMatchObject({
        round_id: round.round_id,
        revision: 2,
        accepted_revision: 2,
        context_ref: null,
        context_valid_until: null,
        claimed_epoch: null,
        status: 'closed',
        close_reason: 'determinate-result',
        closed_at: fixture.now,
        pending_step: 'operation.execute',
        checkpoint_revision: 3,
        deadline: round.deadline,
      })
      expect(facts.calls).toEqual([{ ordinal: 1, conclusion: 'succeeded', result_ref: facts.operation.outcome_audit_id }])
      expect(facts.operation).toMatchObject({ status: 'succeeded', outcome_kind: 'succeeded', outcome_outbound: 1 })
      expect(facts.run).toEqual({ status: 'completed', checkpoint_revision: 7 })
      expect(facts.determinate).toEqual([{ kind: 'authorization.determinate', reason: 'determinate-result', round_revision: 2 }])
      expect(facts.dispatches).toBe(1)
      expect(facts.turnCommits).toBe(1)
      expect(modelCalls).toBe(2)
      expect(outbound).toBe(1)
    }
  }, 60_000)

  it('7c checks authority await expiry against real pre-transaction time and keeps replay at zero second start or credential writes', async () => {
    const path = prepare('7c-await-expiry')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    let modelCalls = 0
    let outbound = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        recoveryIntervalMs: 15,
        syntheticModel: {
          model,
          respond(input) {
            modelCalls += 1
            return scripted(input)
          },
        },
        syntheticCapabilities: {
          async execute() {
            outbound += 1
            return { kind: 'succeeded', text: 'await read', isError: false, truncated: false }
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'await expiry' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'waiting'
    }, 10_000)
    const readRound = () => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db
          .prepare(
            'SELECT round_id, revision, deadline, status, pending_step, checkpoint_revision FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1'
          )
          .get(runId) as { round_id: string; revision: number; deadline: number; status: string; pending_step: string; checkpoint_revision: number }
      } finally {
        db.close()
      }
    }
    const round = readRound()
    expect(round).toMatchObject({ status: 'open', revision: 1, pending_step: 'model.request' })
    const contextRef = assembly.mintResumeContext({
      scope,
      runId: runId as never,
      roundId: round.round_id,
      requestRevision: round.revision,
      validUntil: round.deadline,
    })
    expect(contextRef).toBeTruthy()
    const snapshot = (): string => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return JSON.stringify({
          run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId),
          round: db
            .prepare(
              `SELECT round_id, revision, accepted_revision, accepted_receipt_id, context_ref, context_valid_until,
                      claimed_epoch, status, close_reason, closed_at, pending_step, checkpoint_revision, deadline
               FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?`
            )
            .get(runId),
          receipts: db
            .prepare('SELECT kind, command_id, target_id, receipt_id, committed_at FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY rowid')
            .all(runId),
          audits: db.prepare('SELECT kind, reason, round_revision FROM runtime_lifecycle_run_audit WHERE run_id = ? ORDER BY rowid').all(runId),
          admissions: db.prepare('SELECT COUNT(*) AS count FROM runtime_governance_run_admissions').get(),
        })
      } finally {
        db.close()
      }
    }
    const gate = (action: string) => {
      let enteredResolve!: () => void
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve
      })
      let releaseResolve!: () => void
      const release = new Promise<void>((resolve) => {
        releaseResolve = resolve
      })
      fixture.setAuthorityGate({ action, entered: () => enteredResolve(), release })
      return { entered, release: () => releaseResolve() }
    }
    const trusted = { scope, authorizationRef: 'private_await' as never, isCurrent: () => true }
    const command = (commandId: string) => ({
      runId: runId as never,
      roundId: round.round_id,
      requestRevision: round.revision,
      commandId: commandId as never,
    })
    const originalNow = fixture.now
    const before = snapshot()

    fixture.setAuthorityGrantTtl(100)
    const grantGate = gate('authorization.resume')
    const grantPending = assembly.resumeAuthorization(trusted, command('resume-await-grant-expired'))
    await grantGate.entered
    fixture.now = originalNow + 200
    grantGate.release()
    const grantExpired = await grantPending
    expect(grantExpired.kind).not.toBe('ok')
    expect(snapshot()).toBe(before)
    expect(modelCalls).toBe(0)
    expect(outbound).toBe(0)
    fixture.setAuthorityGate(undefined)
    fixture.setAuthorityGrantTtl(undefined)
    fixture.now = originalNow

    const deadlineGate = gate('authorization.resume')
    const deadlinePending = assembly.resumeAuthorization(trusted, command('resume-await-deadline-expired'))
    await deadlineGate.entered
    fixture.now = round.deadline
    deadlineGate.release()
    const deadlineExpired = await deadlinePending
    expect(deadlineExpired.kind).not.toBe('ok')
    expect(snapshot()).toBe(before)
    expect(modelCalls).toBe(0)
    expect(outbound).toBe(0)
    fixture.setAuthorityGate(undefined)
    fixture.now = originalNow

    fixture.setModelAllowed(true)
    const modelGate = gate('model.request')
    const resumed = await assembly.resumeAuthorization(trusted, command('resume-await-ok'))
    expect(resumed.kind).toBe('ok')
    if (resumed.kind !== 'ok') throw new Error(resumed.kind)
    await modelGate.entered
    const inFlight = snapshot()
    const parsedInFlight = JSON.parse(inFlight) as {
      round: { revision: number; accepted_revision: number; context_ref: string | null; claimed_epoch: number | null; status: string }
      receipts: Array<{ kind: string; command_id: string; receipt_id: string }>
    }
    expect(parsedInFlight.round).toMatchObject({
      revision: 2,
      accepted_revision: 2,
      context_ref: expect.any(String),
      claimed_epoch: expect.any(Number),
      status: 'claimed',
    })
    expect(parsedInFlight.receipts.filter((receipt) => receipt.kind === 'authorization.resume')).toHaveLength(1)
    const replay = await assembly.resumeAuthorization(trusted, command('resume-await-ok'))
    expect(replay.kind).toBe('ok')
    if (replay.kind === 'ok') {
      expect(replay.value.wakeScheduler).toBe(false)
      expect(replay.value.id).toBe(resumed.value.id)
      expect(replay.value.acceptedRevision).toBe(2)
    }
    expect(snapshot()).toBe(inFlight)
    expect(modelCalls).toBe(0)
    expect(outbound).toBe(0)
    fixture.setAuthorityGate(undefined)
    modelGate.release()
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
    }, 10_000)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const final = JSON.parse(snapshot()) as {
      round: Record<string, unknown>
      receipts: Array<{ kind: string; command_id: string }>
      audits: Array<{ kind: string; round_revision: number }>
      admissions: { count: number }
    }
    expect(final.round).toMatchObject({
      round_id: round.round_id,
      revision: 2,
      accepted_revision: 2,
      context_ref: null,
      claimed_epoch: null,
      status: 'closed',
      close_reason: 'determinate-result',
      deadline: round.deadline,
    })
    expect(final.receipts.filter((receipt) => receipt.kind === 'authorization.resume')).toEqual([
      expect.objectContaining({ kind: 'authorization.resume', command_id: 'resume-await-ok' }),
    ])
    expect(final.audits.filter((audit) => audit.kind === 'authorization.determinate')).toHaveLength(1)
    expect(final.admissions.count).toBe(1)
    expect(modelCalls).toBe(2)
    expect(outbound).toBe(1)
  }, 60_000)

  it('7c preserves re-block, restart, deadline-expired, run-ended and unknown semantics without a second start', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    const createWaiting = async (base: string, input: string): Promise<string> => {
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        return ((await response.json()) as { run: { status: string } }).run.status === 'waiting'
      }, 10_000)
      return runId
    }
    const readRound = (dbPath: string, runId: string) => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return db
          .prepare(
            `SELECT round_id, revision, accepted_revision, accepted_receipt_id, context_ref, context_valid_until,
                    claimed_epoch, status, close_reason, closed_at, pending_step, checkpoint_revision, deadline
             FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1`
          )
          .get(runId) as Record<string, unknown>
      } finally {
        db.close()
      }
    }
    const countRounds = (dbPath: string, runId: string): number => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return Number(
          (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId) as { count: number }).count
        )
      } finally {
        db.close()
      }
    }
    const snapshot = (dbPath: string, runId: string): string => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        return JSON.stringify({
          run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId),
          rounds: db.prepare('SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid').all(runId),
          calls: db.prepare('SELECT ordinal, conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId),
          receipts: db
            .prepare('SELECT kind, command_id, target_id, receipt_id, committed_at FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY rowid')
            .all(runId),
          audits: db.prepare('SELECT kind, reason, round_revision FROM runtime_lifecycle_run_audit WHERE run_id = ? ORDER BY rowid').all(runId),
          admissions: db.prepare('SELECT COUNT(*) AS count FROM runtime_governance_run_admissions').get(),
        })
      } finally {
        db.close()
      }
    }

    {
      const path = prepare('7c-reblock-restart')
      const fixture = makeHost()
      fixture.setModelAllowed(false)
      let modelCalls = 0
      let outbound = 0
      const makeAssembly = () =>
        createLifecycleGovernanceAssembly(
          options(path, fixture, {
            recoveryIntervalMs: 15,
            syntheticModel: {
              model,
              respond(input) {
                modelCalls += 1
                return scripted(input)
              },
            },
            syntheticCapabilities: {
              async execute() {
                outbound += 1
                return { kind: 'succeeded', text: 'reblock read', isError: false, truncated: false }
              },
            },
          })
        )
      const first = await makeAssembly()
      assemblies.push(first)
      const firstBase = await listen(first)
      const runId = await createWaiting(firstBase, 'reblock restart')
      const round = readRound(path, runId)
      expect(round).toMatchObject({ status: 'open', revision: 1, accepted_revision: null, context_ref: null, claimed_epoch: null })
      const roundId = round.round_id as string
      const deadline = round.deadline as number
      first.mintResumeContext({
        scope,
        runId: runId as never,
        roundId,
        requestRevision: 1,
        validUntil: deadline,
      })
      let enteredResolve!: () => void
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve
      })
      let releaseResolve!: () => void
      const release = new Promise<void>((resolve) => {
        releaseResolve = resolve
      })
      fixture.setAuthorityGate({ action: 'model.request', entered: () => enteredResolve(), release })
      fixture.setModelAllowed(true)
      const resumed = await first.resumeAuthorization(
        { scope, authorizationRef: 'private_reblock_1' as never, isCurrent: () => true },
        { runId: runId as never, roundId, requestRevision: 1, commandId: 'resume-reblock' as never }
      )
      expect(resumed.kind).toBe('ok')
      await entered
      fixture.setModelAllowed(false)
      fixture.setAuthorityGate(undefined)
      releaseResolve()
      await waitFor(async () => {
        const current = readRound(path, runId)
        return current.status === 'open' && current.revision === 3
      }, 10_000)
      const reblocked = readRound(path, runId)
      expect(reblocked).toMatchObject({
        round_id: roundId,
        revision: 3,
        accepted_revision: null,
        context_ref: null,
        context_valid_until: null,
        claimed_epoch: null,
        status: 'open',
        close_reason: null,
        pending_step: 'model.request',
        checkpoint_revision: 1,
        deadline,
      })
      expect(modelCalls).toBe(0)
      expect(outbound).toBe(0)
      expect(countRounds(path, runId)).toBe(1)
      await first.close()
      const snapshotAfterReblock = snapshot(path, runId)
      const second = await makeAssembly()
      assemblies.push(second)
      const secondBase = await listen(second)
      void secondBase
      const stale = await second.resumeAuthorization(
        { scope, authorizationRef: 'private_stale_after_restart' as never, isCurrent: () => true },
        { runId: runId as never, roundId, requestRevision: 3, commandId: 'resume-stale-reblock' as never }
      )
      expect(stale.kind).not.toBe('ok')
      expect(snapshot(path, runId)).toBe(snapshotAfterReblock)
      expect(modelCalls).toBe(0)
      expect(outbound).toBe(0)
      second.mintResumeContext({
        scope,
        runId: runId as never,
        roundId,
        requestRevision: 3,
        validUntil: deadline,
      })
      fixture.setModelAllowed(true)
      const fresh = await second.resumeAuthorization(
        { scope, authorizationRef: 'private_fresh_after_restart' as never, isCurrent: () => true },
        { runId: runId as never, roundId, requestRevision: 3, commandId: 'resume-fresh-reblock' as never }
      )
      expect(fresh.kind).toBe('ok')
      await waitFor(async () => {
        const response = await fetch(`${secondBase}/runs/${runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
      }, 10_000)
      await new Promise((resolve) => setTimeout(resolve, 60))
      const after = readRound(path, runId)
      expect(after).toMatchObject({
        round_id: roundId,
        revision: 4,
        accepted_revision: 4,
        context_ref: null,
        claimed_epoch: null,
        status: 'closed',
        close_reason: 'determinate-result',
        closed_at: fixture.now,
        pending_step: 'model.request',
        checkpoint_revision: 1,
        deadline,
      })
      expect(countRounds(path, runId)).toBe(1)
      expect(modelCalls).toBe(2)
      expect(outbound).toBe(1)
      const facts = snapshot(path, runId)
      expect(JSON.parse(facts).audits.filter((audit: { kind: string }) => audit.kind === 'authorization.determinate')).toEqual([
        { kind: 'authorization.determinate', reason: 'determinate-result', round_revision: 4 },
      ])
    }

    {
      const path = prepare('7c-deadline-expired')
      const fixture = makeHost()
      fixture.setModelAllowed(false)
      let modelCalls = 0
      let outbound = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded', text: 'must not run', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const runId = await createWaiting(base, 'deadline expired')
      const round = readRound(path, runId)
      expect(round).toMatchObject({ status: 'open', revision: 1, pending_step: 'model.request' })
      const roundId = round.round_id as string
      const deadline = round.deadline as number
      assembly.mintResumeContext({ scope, runId: runId as never, roundId, requestRevision: 1, validUntil: deadline })
      fixture.now = deadline
      await waitFor(async () => {
        const current = readRound(path, runId)
        return current.status === 'closed' && current.close_reason === 'deadline-expired'
      }, 10_000)
      const closed = readRound(path, runId)
      expect(closed).toMatchObject({
        round_id: roundId,
        revision: 1,
        accepted_revision: null,
        context_ref: null,
        context_valid_until: null,
        claimed_epoch: null,
        status: 'closed',
        close_reason: 'deadline-expired',
        closed_at: deadline,
        pending_step: 'model.request',
        checkpoint_revision: 1,
        deadline,
      })
      const beforeLate = snapshot(path, runId)
      const late = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_late_deadline' as never, isCurrent: () => true },
        { runId: runId as never, roundId, requestRevision: 1, commandId: 'resume-after-deadline' as never }
      )
      expect(late.kind).not.toBe('ok')
      expect(snapshot(path, runId)).toBe(beforeLate)
      expect(modelCalls).toBe(0)
      expect(outbound).toBe(0)
      const snapBody = (await (await fetch(`${base}/runs/${runId}/snapshot`, { headers })).json()) as {
        run: { status: string; failure?: { code: string; retryable: boolean } }
      }
      expect(snapBody.run.status).toBe('failed')
      expect(snapBody.run.failure).toMatchObject({ code: 'AUTHORIZATION_TIMEOUT', retryable: false })
      const auditKinds = JSON.parse(snapshot(path, runId)).audits.map((audit: { kind: string }) => audit.kind)
      expect(auditKinds).toContain('authorization.deadline-expired')
      expect(auditKinds).toContain('run.finalized')
      expect(auditKinds.filter((kind: string) => kind === 'authorization.determinate')).toEqual([])
    }

    {
      const path = prepare('7c-run-ended')
      const fixture = makeHost()
      fixture.setModelAllowed(false)
      let modelCalls = 0
      let outbound = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond() {
              modelCalls += 1
              return message([{ type: 'text', text: 'final without tools' }], 'stop')
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded', text: 'must not run', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const runId = await createWaiting(base, 'run ended final')
      const round = readRound(path, runId)
      const roundId = round.round_id as string
      const deadline = round.deadline as number
      assembly.mintResumeContext({ scope, runId: runId as never, roundId, requestRevision: 1, validUntil: deadline })
      fixture.setModelAllowed(true)
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_run_ended' as never, isCurrent: () => true },
        { runId: runId as never, roundId, requestRevision: 1, commandId: 'resume-run-ended' as never }
      )
      expect(resumed.kind).toBe('ok')
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
      }, 10_000)
      await new Promise((resolve) => setTimeout(resolve, 60))
      const ended = readRound(path, runId)
      expect(ended).toMatchObject({
        round_id: roundId,
        revision: 2,
        accepted_revision: 2,
        context_ref: null,
        claimed_epoch: null,
        status: 'closed',
        close_reason: 'run-ended',
        closed_at: fixture.now,
        pending_step: 'model.request',
        checkpoint_revision: 1,
        deadline,
      })
      const facts = JSON.parse(snapshot(path, runId)) as {
        run: { status: string; checkpoint_revision: number }
        audits: Array<{ kind: string }>
      }
      expect(facts.run).toEqual({ status: 'completed', checkpoint_revision: 2 })
      expect(facts.audits.filter((audit) => audit.kind === 'authorization.determinate')).toEqual([])
      expect(modelCalls).toBe(1)
      expect(outbound).toBe(0)
    }

    {
      const path = prepare('7c-unknown-no-close')
      const fixture = makeHost()
      fixture.setModelAllowed(false)
      let modelCalls = 0
      let outbound = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'unknown', text: 'unknown outcome', isError: true, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const runId = await createWaiting(base, 'unknown no close')
      const round = readRound(path, runId)
      const roundId = round.round_id as string
      const deadline = round.deadline as number
      assembly.mintResumeContext({ scope, runId: runId as never, roundId, requestRevision: 1, validUntil: deadline })
      fixture.setModelAllowed(true)
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_unknown' as never, isCurrent: () => true },
        { runId: runId as never, roundId, requestRevision: 1, commandId: 'resume-unknown' as never }
      )
      expect(resumed.kind).toBe('ok')
      await waitFor(async () => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return (
            Number(
              (
                db.prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE run_id = ? AND conclusion = 'unknown'").get(runId) as {
                  count: number
                }
              ).count
            ) === 1
          )
        } finally {
          db.close()
        }
      }, 10_000)
      await new Promise((resolve) => setTimeout(resolve, 100))
      const unknownRound = readRound(path, runId)
      expect(unknownRound).toMatchObject({
        round_id: roundId,
        revision: 2,
        accepted_revision: 2,
        status: 'claimed',
        close_reason: null,
        pending_step: 'model.request',
        deadline,
      })
      const facts = JSON.parse(snapshot(path, runId)) as {
        run: { status: string }
        calls: Array<{ conclusion: string }>
        audits: Array<{ kind: string }>
      }
      expect(facts.run.status).not.toBe('completed')
      expect(facts.calls).toEqual([{ conclusion: 'unknown', result_ref: expect.any(String), ordinal: 1 }])
      expect(facts.audits.filter((audit) => audit.kind === 'authorization.determinate')).toEqual([])
      expect(modelCalls).toBe(1)
      expect(outbound).toBe(1)
    }
  }, 60_000)

  it('7a keeps claimed rounds across deadline with controllable before/equal/after clocks and no new advancement or tail', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    const waitRound = async (dbPath: string, runId: string, pendingStep: string) => {
      let found: { round_id: string; revision: number; deadline: number; status: string; pending_step: string; checkpoint_revision: number } | undefined
      await waitFor(async () => {
        const db = new DatabaseSync(dbPath, { readOnly: true })
        try {
          const row = db
            .prepare(
              'SELECT round_id, revision, deadline, status, pending_step, checkpoint_revision FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid DESC LIMIT 1'
            )
            .get(runId) as typeof found
          if (row?.status !== 'open' || row.pending_step !== pendingStep) return false
          found = row
          return true
        } finally {
          db.close()
        }
      }, 10_000)
      return found!
    }
    const createWaitingRun = async (base: string, input: string): Promise<string> => {
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const body = (await created.json()) as { runId: string }
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${body.runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        return ((await response.json()) as { run: { status: string } }).run.status === 'waiting'
      }, 10_000)
      return body.runId
    }
    const snapshot = (dbPath: string, runId: string): string => {
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const count = (sql: string, ...args: Array<string | number>): number =>
          Number((db.prepare(sql).get(...args) as { count: number } | undefined)?.count ?? 0)
        return JSON.stringify({
          run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId),
          owner: db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId),
          rounds: db.prepare('SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY rowid').all(runId),
          calls: db.prepare('SELECT ordinal, conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId),
          operations: db
            .prepare('SELECT id, status, outcome_kind, outcome_outbound, outcome_audit_id FROM runtime_operations WHERE run_id = ? ORDER BY rowid')
            .all(runId),
          events: db.prepare('SELECT seq, type FROM runtime_events WHERE run_id = ? ORDER BY seq').all(runId),
          audits: db.prepare('SELECT kind, reason, round_revision FROM runtime_lifecycle_run_audit WHERE run_id = ? ORDER BY rowid').all(runId),
          resultAudits: count('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ?', runId),
          receipts: db.prepare('SELECT kind, command_id FROM runtime_lifecycle_receipts WHERE run_id = ? ORDER BY rowid').all(runId),
          dispatches: db.prepare('SELECT dispatch_id, operation_id FROM runtime_lifecycle_dispatches WHERE run_id = ? ORDER BY rowid').all(runId),
          turnCommits: count("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'", runId),
          determinate: count("SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'authorization.determinate'", runId),
          terminals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?', runId),
          entries: count('SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ?', runId),
        })
      } finally {
        db.close()
      }
    }
    const parsed = (
      value: string
    ): {
      run: { status: string; checkpoint_revision: number }
      owner: { owner_instance: string; owner_epoch: number } | undefined
      rounds: Array<Record<string, unknown>>
      calls: Array<{ conclusion: string; result_ref: string }>
      operations: Array<Record<string, unknown>>
      determinate: number
      turnCommits: number
      terminals: number
      dispatches: Array<Record<string, unknown>>
    } => JSON.parse(value) as never
    const authorityGate = () => {
      let enteredResolve!: () => void
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve
      })
      let releaseResolve!: () => void
      const release = new Promise<void>((resolve) => {
        releaseResolve = resolve
      })
      return { entered, release: () => releaseResolve(), enteredResolve, releasePromise: release }
    }

    {
      const path = prepare('7a-before-deadline')
      const fixture = makeHost()
      fixture.setModelAllowed(false)
      let modelCalls = 0
      let outbound = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded', text: 'before deadline', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const runId = await createWaitingRun(base, '7a before deadline')
      const round = await waitRound(path, runId, 'model.request')
      assembly.mintResumeContext({
        scope,
        runId: runId as never,
        roundId: round.round_id,
        requestRevision: round.revision,
        validUntil: round.deadline,
      })
      fixture.setModelAllowed(true)
      fixture.setAuthorityGrantTtl(round.deadline - fixture.now + 60_000)
      const gate = authorityGate()
      fixture.setAuthorityGate({ action: 'model.request', entered: gate.enteredResolve, release: gate.releasePromise })
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_7a_before' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-7a-before' as never }
      )
      expect(resumed.kind).toBe('ok')
      await gate.entered
      fixture.now = round.deadline - 1
      gate.release()
      fixture.setAuthorityGate(undefined)
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
      }, 10_000)
      await new Promise((resolve) => setTimeout(resolve, 60))
      const facts = parsed(snapshot(path, runId))
      expect(facts.run).toEqual({ status: 'completed', checkpoint_revision: 5 })
      expect(facts.rounds[0]).toMatchObject({ status: 'closed', close_reason: 'determinate-result', closed_at: round.deadline - 1 })
      expect(facts.determinate).toBe(1)
      expect(facts.turnCommits).toBe(1)
      expect(modelCalls).toBe(2)
      expect(outbound).toBe(1)
    }

    {
      const path = prepare('7a-equal-model-authority')
      const fixture = makeHost()
      fixture.setModelAllowed(false)
      let modelCalls = 0
      let outbound = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded', text: 'must not execute', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const runId = await createWaitingRun(base, '7a equal model authority')
      const round = await waitRound(path, runId, 'model.request')
      assembly.mintResumeContext({
        scope,
        runId: runId as never,
        roundId: round.round_id,
        requestRevision: round.revision,
        validUntil: round.deadline,
      })
      fixture.setModelAllowed(true)
      fixture.setAuthorityGrantTtl(round.deadline - fixture.now + 60_000)
      const gate = authorityGate()
      fixture.setAuthorityGate({ action: 'model.request', entered: gate.enteredResolve, release: gate.releasePromise })
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_7a_equal' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-7a-equal' as never }
      )
      expect(resumed.kind).toBe('ok')
      await gate.entered
      const during = snapshot(path, runId)
      fixture.now = round.deadline
      gate.release()
      fixture.setAuthorityGate(undefined)
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(snapshot(path, runId)).toBe(during)
      const facts = parsed(during)
      expect(facts.rounds[0]).toMatchObject({ status: 'claimed', revision: 2, accepted_revision: 2, deadline: round.deadline })
      expect(facts.owner).toBeDefined()
      expect(modelCalls).toBe(0)
      expect(outbound).toBe(0)
    }

    {
      const path = prepare('7a-after-model-await')
      const fixture = makeHost()
      fixture.setModelAllowed(false)
      let modelCalls = 0
      let outbound = 0
      let enteredResolve!: () => void
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve
      })
      let releaseResolve!: () => void
      const release = new Promise<void>((resolve) => {
        releaseResolve = resolve
      })
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              if (modelCalls === 1) {
                enteredResolve()
                return release.then(() => message([{ type: 'toolCall', id: 'call_late_model', name: 'orders.read', arguments: { id: '42' } }], 'toolUse'))
              }
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded', text: 'must not execute', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const runId = await createWaitingRun(base, '7a after model await')
      const round = await waitRound(path, runId, 'model.request')
      assembly.mintResumeContext({
        scope,
        runId: runId as never,
        roundId: round.round_id,
        requestRevision: round.revision,
        validUntil: round.deadline,
      })
      fixture.setModelAllowed(true)
      fixture.setAuthorityGrantTtl(round.deadline - fixture.now + 60_000)
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_7a_after_model' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-7a-after-model' as never }
      )
      expect(resumed.kind).toBe('ok')
      await entered
      const during = snapshot(path, runId)
      fixture.now = round.deadline + 1
      releaseResolve()
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(snapshot(path, runId)).toBe(during)
      const facts = parsed(during)
      expect(facts.rounds[0]).toMatchObject({ status: 'claimed', revision: 2, accepted_revision: 2, deadline: round.deadline })
      expect(facts.owner).toBeDefined()
      expect(modelCalls).toBe(1)
      expect(outbound).toBe(0)
    }

    {
      const path = prepare('7a-equal-ordinary-execute')
      const fixture = makeHost()
      fixture.setAuthorityPolicy((request) => (request.action === 'operation.execute' ? 'denied' : undefined))
      let modelCalls = 0
      let outbound = 0
      let enteredResolve!: () => void
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve
      })
      let releaseResolve!: () => void
      const release = new Promise<void>((resolve) => {
        releaseResolve = resolve
      })
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              enteredResolve()
              await release
              return { kind: 'succeeded', text: 'entered ordinary', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const runId = await createWaitingRun(base, '7a equal ordinary execute')
      const round = await waitRound(path, runId, 'operation.execute')
      assembly.mintResumeContext({
        scope,
        runId: runId as never,
        roundId: round.round_id,
        requestRevision: round.revision,
        validUntil: round.deadline,
      })
      fixture.setAuthorityPolicy(undefined)
      fixture.setAuthorityGrantTtl(round.deadline - fixture.now + 60_000)
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_7a_ordinary' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-7a-ordinary' as never }
      )
      expect(resumed.kind).toBe('ok')
      await entered
      const during = parsed(snapshot(path, runId))
      fixture.now = round.deadline
      releaseResolve()
      await waitFor(async () => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          const call = db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ?').get(runId) as { conclusion: string | null } | undefined
          return call?.conclusion === 'succeeded'
        } finally {
          db.close()
        }
      }, 10_000)
      await new Promise((resolve) => setTimeout(resolve, 120))
      const after = parsed(snapshot(path, runId))
      expect(outbound).toBe(1)
      expect(modelCalls).toBe(1)
      expect(after.calls).toEqual([expect.objectContaining({ conclusion: 'succeeded', result_ref: expect.any(String) })])
      expect(after.operations[0]).toMatchObject({ status: 'succeeded', outcome_kind: 'succeeded', outcome_outbound: 1 })
      expect(after.run).toEqual({ status: 'running', checkpoint_revision: during.run.checkpoint_revision + 1 })
      expect(after.rounds).toEqual(during.rounds)
      expect(after.owner).toEqual(during.owner)
      expect(after.rounds[0]).toMatchObject({ status: 'claimed', revision: 2, accepted_revision: 2, deadline: round.deadline })
      expect(after.determinate).toBe(0)
      expect(after.turnCommits).toBe(0)
      expect(after.terminals).toBe(0)
    }

    {
      const path = prepare('7a-after-confirmed-dispatch')
      const fixture = makeHost()
      fixture.setAuthorityPolicy((request) => (request.action === 'operation.execute' ? 'denied' : undefined))
      let modelCalls = 0
      let outbound = 0
      let enteredResolve!: () => void
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve
      })
      let releaseResolve!: () => void
      const release = new Promise<void>((resolve) => {
        releaseResolve = resolve
      })
      const writeDefinitions: readonly LifecycleToolDefinition[] = [
        {
          toolName: 'orders.write',
          toolKind: 'business.command',
          riskLevel: 'R2',
          capabilityRef: 'cap.orders.write',
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
          confirmation: true,
        },
      ]
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: writeDefinitions,
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              const hasToolResult = input.messages.some((raw) => {
                if (typeof raw !== 'object' || raw === null) return false
                const role = (raw as { role?: unknown }).role
                return role === 'toolResult' || role === 'tool'
              })
              if (!hasToolResult) return message([{ type: 'toolCall', id: 'call_late_write', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
              return message([{ type: 'text', text: 'late write done' }], 'stop')
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                outbound += 1
                enteredResolve()
                await release
                return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now, evidenceRef: 'ev-7a-late' }
              },
            },
          },
          syntheticCapabilities: {
            async execute() {
              throw new Error('confirmed write must not use ordinary executor')
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const runId = await createWaitingRun(base, '7a after confirmed dispatch')
      let waitId = ''
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        const body = (await response.json()) as { waits: Array<{ id: string; kind: string }> }
        const approval = body.waits.find((wait) => wait.kind === 'approval')
        if (approval === undefined) return false
        waitId = approval.id
        return true
      }, 10_000)
      const decided = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect([200, 201]).toContain(decided.status)
      const round = await waitRound(path, runId, 'operation.execute')
      assembly.mintResumeContext({
        scope,
        runId: runId as never,
        roundId: round.round_id,
        requestRevision: round.revision,
        validUntil: round.deadline,
      })
      fixture.setAuthorityPolicy(undefined)
      fixture.setAuthorityGrantTtl(round.deadline - fixture.now + 60_000)
      const resumed = await assembly.resumeAuthorization(
        { scope, authorizationRef: 'private_7a_write' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-7a-write' as never }
      )
      expect(resumed.kind).toBe('ok')
      await entered
      const during = parsed(snapshot(path, runId))
      expect(during.dispatches).toHaveLength(1)
      fixture.now = round.deadline + 1
      releaseResolve()
      await waitFor(async () => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          const call = db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ?').get(runId) as { conclusion: string | null } | undefined
          return call?.conclusion === 'succeeded'
        } finally {
          db.close()
        }
      }, 10_000)
      await new Promise((resolve) => setTimeout(resolve, 120))
      const after = parsed(snapshot(path, runId))
      expect(outbound).toBe(1)
      expect(modelCalls).toBe(1)
      expect(after.calls).toEqual([expect.objectContaining({ conclusion: 'succeeded', result_ref: expect.any(String) })])
      expect(after.operations[0]).toMatchObject({ status: 'succeeded', outcome_kind: 'succeeded', outcome_outbound: 1 })
      expect(after.run).toEqual(during.run)
      expect(after.rounds).toEqual(during.rounds)
      expect(after.owner).toEqual(during.owner)
      expect(after.rounds[0]).toMatchObject({ status: 'claimed', revision: 2, accepted_revision: 2, deadline: round.deadline })
      expect(after.dispatches).toHaveLength(1)
      expect(after.determinate).toBe(0)
      expect(after.turnCommits).toBe(0)
      expect(after.terminals).toBe(0)
    }
  }, 60_000)

  it('card2 settles failed ordinary result transactions and cancelled in-flight dispatching without dangling or late overwrite', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const dbFacts = (path: string, runId: string) => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const count = (sql: string, ...args: Array<string | number>): number =>
          Number((db.prepare(sql).get(...args) as { count: number } | undefined)?.count ?? 0)
        return {
          run: db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId) as {
            status: string
            checkpoint_revision: number
          },
          call: db.prepare('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal LIMIT 1').get(runId) as
            { conclusion: string | null; result_ref: string | null } | undefined,
          operation: db
            .prepare(
              `SELECT status, outcome_kind, outcome_outbound, outcome_code, outcome_reason, outcome_retryable, current_wait_id
               FROM runtime_operations WHERE run_id = ? ORDER BY rowid LIMIT 1`
            )
            .get(runId) as Record<string, unknown> | undefined,
          dispatches: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?', runId),
          verifications: count(
            `SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications v
             JOIN runtime_lifecycle_dispatches d ON d.dispatch_id = v.dispatch_id
             JOIN runtime_operations o ON o.id = d.operation_id WHERE o.run_id = ?`,
            runId
          ),
          terminals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?', runId),
          turnCommits: count("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'", runId),
          resultAudits: count('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ?', runId),
          unknownAudits: count(
            "SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ? AND reason = 'recovery_unconfirmed' AND outbound = 1 AND ok = 0",
            runId
          ),
          okOutboundAudits: count('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ? AND ok = 1 AND outbound = 1', runId),
          events: count('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?', runId),
        }
      } finally {
        db.close()
      }
    }

    {
      const path = prepare('card2-result-fault')
      const fixture = makeHost()
      let modelCalls = 0
      let outbound = 0
      let boundReads = 0
      let confirmedWrites = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 1_500,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded', text: 'ordinary result fault', isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch() {
                confirmedWrites += 1
                throw new Error('confirmed write must not run')
              },
            },
            boundRead: {
              async readBound() {
                boundReads += 1
                throw new Error('bound read must not run')
              },
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const fault = new DatabaseSync(path)
      try {
        fault.exec(
          "CREATE TRIGGER fault_ordinary_result BEFORE INSERT ON runtime_audit_log WHEN NEW.tool_name = 'orders.read' AND NEW.code IS NULL AND NEW.reason IS NULL AND NEW.outbound = 1 AND NEW.ok = 1 BEGIN SELECT RAISE(ABORT, 'injected ordinary result fault'); END"
        )
      } finally {
        fault.close()
      }
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'card2 result fault' }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const runId = ((await created.json()) as { runId: string }).runId
      await waitFor(async () => {
        const facts = dbFacts(path, runId)
        return facts.call?.conclusion === null && facts.operation?.status === 'dispatching' && facts.operation?.outcome_kind === null
      }, 1_200)
      const during = dbFacts(path, runId)
      expect(during.call).toEqual({ conclusion: null, result_ref: null })
      expect(during.operation).toMatchObject({
        status: 'dispatching',
        outcome_kind: null,
        current_wait_id: null,
      })
      expect(during.dispatches).toBe(0)
      expect(during.verifications).toBe(0)
      expect(during.resultAudits).toBe(0)
      await waitFor(async () => {
        const facts = dbFacts(path, runId)
        return facts.call?.conclusion === 'unknown' && facts.operation?.status === 'unknown' && facts.run.status === 'queued'
      }, 5_000)
      const after = dbFacts(path, runId)
      expect(after.run).toEqual({ status: 'queued', checkpoint_revision: during.run.checkpoint_revision + 2 })
      expect(after.call).toEqual({ conclusion: 'unknown', result_ref: expect.any(String) })
      expect(after.operation).toMatchObject({
        status: 'unknown',
        outcome_kind: 'unknown',
        outcome_outbound: 1,
        outcome_code: null,
        outcome_reason: 'recovery_unconfirmed',
        outcome_retryable: 0,
        current_wait_id: null,
      })
      expect(after.dispatches).toBe(0)
      expect(after.verifications).toBe(0)
      expect(after.terminals).toBe(0)
      expect(after.turnCommits).toBe(1)
      expect(after.resultAudits).toBe(1)
      expect(after.unknownAudits).toBe(1)
      expect(after.okOutboundAudits).toBe(0)
      expect(after.events).toBeGreaterThanOrEqual(during.events + 1)
      expect(modelCalls).toBe(1)
      expect(outbound).toBe(1)
      expect(boundReads).toBe(0)
      expect(confirmedWrites).toBe(0)
    }

    {
      const path = prepare('card2-cancel-inflight')
      const fixture = makeHost()
      let modelCalls = 0
      let outbound = 0
      let boundReads = 0
      let confirmedWrites = 0
      let enteredResolve!: () => void
      const entered = new Promise<void>((resolve) => {
        enteredResolve = resolve
      })
      let releaseResolve!: () => void
      const release = new Promise<void>((resolve) => {
        releaseResolve = resolve
      })
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: 5_000,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              enteredResolve()
              await release
              return { kind: 'succeeded', text: 'late ordinary after cancel', isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch() {
                confirmedWrites += 1
                throw new Error('confirmed write must not run')
              },
            },
            boundRead: {
              async readBound() {
                boundReads += 1
                throw new Error('bound read must not run')
              },
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'card2 cancel inflight' }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const runId = ((await created.json()) as { runId: string }).runId
      await entered
      const during = dbFacts(path, runId)
      expect(during.call).toEqual({ conclusion: null, result_ref: null })
      expect(during.operation).toMatchObject({ status: 'dispatching', outcome_kind: null })
      const cancelled = await fetch(`${base}/runs/${runId}/cancel`, { method: 'POST', headers, body: JSON.stringify({}) })
      if (cancelled.status !== 202) throw new Error(`cancel failed ${cancelled.status} ${await cancelled.text()}`)
      const postCancel = dbFacts(path, runId)
      expect(postCancel.run.status).toBe('cancelled')
      expect(postCancel.call).toEqual({ conclusion: 'unknown', result_ref: expect.any(String) })
      expect(postCancel.operation).toMatchObject({
        status: 'unknown',
        outcome_kind: 'unknown',
        outcome_outbound: 1,
        outcome_code: null,
        outcome_reason: 'recovery_unconfirmed',
        outcome_retryable: 0,
        current_wait_id: null,
      })
      expect(postCancel.dispatches).toBe(0)
      expect(postCancel.verifications).toBe(0)
      expect(postCancel.terminals).toBe(1)
      expect(postCancel.turnCommits).toBe(0)
      expect(postCancel.resultAudits).toBe(1)
      expect(postCancel.unknownAudits).toBe(1)
      expect(postCancel.okOutboundAudits).toBe(0)
      releaseResolve()
      await new Promise((resolve) => setTimeout(resolve, 200))
      const late = dbFacts(path, runId)
      expect(late).toEqual(postCancel)
      expect(modelCalls).toBe(1)
      expect(outbound).toBe(1)
      expect(boundReads).toBe(0)
      expect(confirmedWrites).toBe(0)
    }
  }, 60_000)

  it('10b default periodic expires real open input and confirmation waits only at exact deadline and not during host denial', async () => {
    const waitDefinition = (kind: 'confirmation' | 'input'): LifecycleToolDefinition => ({
      toolName: kind === 'confirmation' ? 'orders.write' : 'orders.read',
      toolKind: kind === 'confirmation' ? 'business.command' : 'business.query',
      riskLevel: kind === 'confirmation' ? 'R2' : 'R1',
      capabilityRef: kind === 'confirmation' ? 'cap.orders.write' : 'cap.orders.read',
      capabilityRevision: '1' as never,
      bindingRevision: kind === 'confirmation' ? 'binding-write' : 'binding-read',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, ...(kind === 'input' ? { name: { type: 'string' } } : {}) },
        required: ['id'],
        additionalProperties: false,
      },
      ...(kind === 'confirmation' ? { confirmation: true } : { inputFields: ['name'] }),
    })
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    for (const scenario of [
      { key: 'confirmation', kind: 'confirmation' as const, deny: false },
      { key: 'input', kind: 'input' as const, deny: false },
      { key: 'host-denied', kind: 'confirmation' as const, deny: true },
    ]) {
      const path = prepare(`10b-${scenario.key}`)
      const fixture = makeHost()
      fixture.now = 1_700_000_000_000
      fixture.setAuthorityGrantTtl(60 * 60 * 1000)
      const definition = waitDefinition(scenario.kind)
      let modelCalls = 0
      let outbound = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: [definition],
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              const hasToolResult = input.messages.some((raw) => {
                if (typeof raw !== 'object' || raw === null) return false
                const role = (raw as { role?: unknown }).role
                return role === 'toolResult' || role === 'tool'
              })
              if (!hasToolResult) {
                return message([{ type: 'toolCall', id: 'call_10b_wait', name: definition.toolName, arguments: { id: '7' } }], 'toolUse')
              }
              return message([{ type: 'text', text: 'expired handled' }], 'stop')
            },
          },
          syntheticCapabilities: {
            async execute() {
              outbound += 1
              return { kind: 'succeeded', text: 'unexpected business', isError: false, truncated: false }
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'wait for local expiry' }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const runId = ((await created.json()) as { runId: string }).runId
      const readOne = (sql: string, ...params: unknown[]): Record<string, unknown> => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return db.prepare(sql).get(...(params as never[])) as Record<string, unknown>
        } finally {
          db.close()
        }
      }
      const eventCounts = (targetRunId: string): string => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return JSON.stringify(db.prepare('SELECT type, COUNT(*) AS count FROM runtime_events WHERE run_id = ? GROUP BY type ORDER BY type').all(targetRunId))
        } finally {
          db.close()
        }
      }
      let waitId: string | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        const body = (await response.json()) as { waits: Array<{ id: string; kind: string }> }
        if (body.waits.length !== 1) return false
        waitId = body.waits[0]!.id
        return body.waits[0]!.kind === (scenario.kind === 'confirmation' ? 'approval' : 'input')
      }, 5000)
      const waitBefore = readOne('SELECT status, kind, input_version, expires_at, resolved_at, decision_id FROM runtime_waits WHERE id = ?', waitId!)
      expect(waitBefore).toMatchObject({
        status: 'open',
        kind: scenario.kind === 'confirmation' ? 'approval' : 'input',
        input_version: 1,
        resolved_at: null,
        decision_id: null,
      })
      const expiresAt = Date.parse(String(waitBefore.expires_at))
      expect(Number.isSafeInteger(expiresAt)).toBe(true)
      expect(modelCalls).toBe(1)
      expect(outbound).toBe(0)

      fixture.now = expiresAt - 1
      await new Promise((resolve) => setTimeout(resolve, 140))
      expect(readOne('SELECT status FROM runtime_waits WHERE id = ?', waitId!)).toEqual({ status: 'open' })
      expect(readOne('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ? AND code = ?', runId, 'WAIT_EXPIRED')).toEqual({
        count: 0,
      })
      expect(modelCalls).toBe(1)
      expect(outbound).toBe(0)

      if (scenario.deny) fixture.setAuthorityPolicy(() => 'denied')
      fixture.now = expiresAt
      await waitFor(async () => readOne('SELECT status FROM runtime_waits WHERE id = ?', waitId!).status === 'expired', 5000)
      expect(readOne('SELECT status, resolved_at, decision_id FROM runtime_waits WHERE id = ?', waitId!)).toEqual({
        status: 'expired',
        resolved_at: new Date(expiresAt).toISOString(),
        decision_id: null,
      })
      expect(
        readOne('SELECT status, outcome_kind, outcome_outbound, outcome_wait_id, decision_id, current_wait_id FROM runtime_operations WHERE run_id = ?', runId)
      ).toEqual({
        status: 'expired',
        outcome_kind: 'expired',
        outcome_outbound: 0,
        outcome_wait_id: waitId,
        decision_id: null,
        current_wait_id: null,
      })
      const callRow = readOne('SELECT conclusion, result_ref FROM runtime_lifecycle_calls WHERE run_id = ?', runId)
      expect(callRow.conclusion).toBe('not-executed')
      expect(readOne('SELECT code, reason, outbound, ok, decision_id FROM runtime_audit_log WHERE id = ?', callRow.result_ref)).toEqual({
        code: 'WAIT_EXPIRED',
        reason: 'expired',
        outbound: 0,
        ok: 0,
        decision_id: null,
      })
      expect(readOne('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ? AND code = ?', runId, 'WAIT_EXPIRED')).toEqual({
        count: 1,
      })
      expect(readOne('SELECT COUNT(*) AS count FROM runtime_decisions WHERE run_id = ?', runId)).toEqual({ count: 0 })
      expect(readOne('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?', runId)).toEqual({ count: 0 })
      expect(
        readOne('SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = ? AND target_id = ?', runId, 'wait.decision', waitId)
      ).toEqual({ count: 1 })
      expect(readOne('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = ?', runId, 'wait.closed')).toEqual({ count: 1 })
      expect(readOne('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = ?', runId, 'decision.recorded')).toEqual({
        count: 0,
      })

      const afterExpiryEvents = eventCounts(runId)
      await new Promise((resolve) => setTimeout(resolve, 160))
      expect(readOne('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?', runId)).toEqual({
        status: 'waiting',
        checkpoint_revision: 3,
      })
      expect(readOne('SELECT owner_instance FROM runtime_lifecycle_runs WHERE run_id = ?', runId)).toEqual({ owner_instance: null })
      expect(eventCounts(runId)).toBe(afterExpiryEvents)
      expect(modelCalls).toBe(1)
      expect(outbound).toBe(0)
      expect(readOne('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ? AND code = ?', runId, 'WAIT_EXPIRED')).toEqual({
        count: 1,
      })
      expect(readOne('SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = ?', runId, 'wait.decision')).toEqual({
        count: 1,
      })
      expect(readOne('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = ?', runId, 'wait.closed')).toEqual({ count: 1 })
    }
  }, 60_000)

  it('10b restart does not expire a persisted expired wait again or restart expired business', async () => {
    const baseTime = 1_700_000_000_000
    const path = prepare('10b-restart')
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const definition: LifecycleToolDefinition = {
      toolName: 'orders.write',
      toolKind: 'business.command',
      riskLevel: 'R2',
      capabilityRef: 'cap.orders.write',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-write',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      confirmation: true,
    }
    const readOne = (sql: string, ...params: unknown[]): Record<string, unknown> => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare(sql).get(...(params as never[])) as Record<string, unknown>
      } finally {
        db.close()
      }
    }
    const eventCounts = (targetRunId: string): string => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return JSON.stringify(db.prepare('SELECT type, COUNT(*) AS count FROM runtime_events WHERE run_id = ? GROUP BY type ORDER BY type').all(targetRunId))
      } finally {
        db.close()
      }
    }
    const hasToolResult = (input: { messages: readonly unknown[] }): boolean =>
      input.messages.some((raw) => {
        if (typeof raw !== 'object' || raw === null) return false
        const role = (raw as { role?: unknown }).role
        return role === 'toolResult' || role === 'tool'
      })

    const firstFixture = makeHost()
    firstFixture.now = baseTime
    firstFixture.setAuthorityGrantTtl(60 * 60 * 1000)
    let firstModelCalls = 0
    let firstOutbound = 0
    const firstAssembly = await createLifecycleGovernanceAssembly(
      options(path, firstFixture, {
        definitions: [definition],
        recoveryIntervalMs: 15,
        syntheticModel: {
          model,
          respond(input) {
            firstModelCalls += 1
            if (!hasToolResult(input)) {
              return message([{ type: 'toolCall', id: 'call_10b_restart', name: definition.toolName, arguments: { id: '7' } }], 'toolUse')
            }
            return message([{ type: 'text', text: 'expired restart handled' }], 'stop')
          },
        },
        syntheticCapabilities: {
          async execute() {
            firstOutbound += 1
            return { kind: 'succeeded', text: 'unexpected business', isError: false, truncated: false }
          },
        },
      })
    )
    assemblies.push(firstAssembly)
    const firstBase = await listen(firstAssembly)
    const created = await fetch(`${firstBase}/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input: 'wait then restart' }),
    })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const runId = ((await created.json()) as { runId: string }).runId
    let waitId: string | undefined
    await waitFor(async () => {
      const response = await fetch(`${firstBase}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { waits: Array<{ id: string; kind: string }> }
      if (body.waits.length !== 1) return false
      waitId = body.waits[0]!.id
      return body.waits[0]!.kind === 'approval'
    }, 5000)
    const waitBefore = readOne('SELECT status, kind, input_version, expires_at FROM runtime_waits WHERE id = ?', waitId!)
    expect(waitBefore).toMatchObject({ status: 'open', kind: 'approval', input_version: 1 })
    const expiresAt = Date.parse(String(waitBefore.expires_at))
    expect(Number.isSafeInteger(expiresAt)).toBe(true)
    expect(firstModelCalls).toBe(1)
    expect(firstOutbound).toBe(0)

    firstFixture.setAuthorityPolicy(() => 'denied')
    firstFixture.now = expiresAt
    await waitFor(async () => readOne('SELECT status FROM runtime_waits WHERE id = ?', waitId!).status === 'expired', 5000)
    await new Promise((resolve) => setTimeout(resolve, 120))
    const beforeRestartWait = readOne('SELECT status, resolved_at, decision_id FROM runtime_waits WHERE id = ?', waitId!)
    expect(beforeRestartWait).toEqual({
      status: 'expired',
      resolved_at: new Date(expiresAt).toISOString(),
      decision_id: null,
    })
    const operationId = String(readOne('SELECT operation_id FROM runtime_waits WHERE id = ?', waitId!).operation_id)
    expect(
      readOne('SELECT status, outcome_kind, outcome_outbound, outcome_wait_id, current_wait_id FROM runtime_operations WHERE id = ?', operationId)
    ).toEqual({
      status: 'expired',
      outcome_kind: 'expired',
      outcome_outbound: 0,
      outcome_wait_id: waitId,
      current_wait_id: null,
    })
    expect(readOne('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? AND operation_id = ?', runId, operationId)).toEqual({
      conclusion: 'not-executed',
    })
    expect(firstModelCalls).toBe(1)
    expect(firstOutbound).toBe(0)
    const beforeRestartRun = readOne('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?', runId)
    expect(beforeRestartRun).toEqual({ status: 'waiting', checkpoint_revision: 3 })
    const beforeRestartOwner = readOne('SELECT owner_instance FROM runtime_lifecycle_runs WHERE run_id = ?', runId)
    expect(beforeRestartOwner).toEqual({ owner_instance: null })
    const beforeRestartEvents = eventCounts(runId)

    await firstAssembly.close()
    const firstIndex = assemblies.indexOf(firstAssembly)
    if (firstIndex >= 0) assemblies.splice(firstIndex, 1)

    const secondFixture = makeHost()
    secondFixture.now = expiresAt + 60_000
    secondFixture.setAuthorityGrantTtl(60 * 60 * 1000)
    let secondModelCalls = 0
    let secondOutbound = 0
    const secondAssembly = await createLifecycleGovernanceAssembly(
      options(path, secondFixture, {
        definitions: [definition],
        recoveryIntervalMs: 15,
        syntheticModel: {
          model,
          respond(input) {
            secondModelCalls += 1
            if (!hasToolResult(input)) {
              return message([{ type: 'toolCall', id: 'call_10b_restart_2', name: definition.toolName, arguments: { id: '7' } }], 'toolUse')
            }
            return message([{ type: 'text', text: 'expired restart handled' }], 'stop')
          },
        },
        syntheticCapabilities: {
          async execute() {
            secondOutbound += 1
            return { kind: 'succeeded', text: 'unexpected business', isError: false, truncated: false }
          },
        },
      })
    )
    assemblies.push(secondAssembly)
    await listen(secondAssembly)
    await new Promise((resolve) => setTimeout(resolve, 180))
    expect(readOne('SELECT status, resolved_at, decision_id FROM runtime_waits WHERE id = ?', waitId!)).toEqual(beforeRestartWait)
    expect(readOne('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?', runId)).toEqual(beforeRestartRun)
    expect(readOne('SELECT owner_instance FROM runtime_lifecycle_runs WHERE run_id = ?', runId)).toEqual(beforeRestartOwner)
    expect(eventCounts(runId)).toBe(beforeRestartEvents)
    expect(readOne('SELECT COUNT(*) AS count FROM runtime_audit_log WHERE run_id = ? AND code = ?', runId, 'WAIT_EXPIRED')).toEqual({
      count: 1,
    })
    expect(readOne('SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = ?', runId, 'wait.decision')).toEqual({
      count: 1,
    })
    expect(readOne('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = ?', runId, 'wait.closed')).toEqual({ count: 1 })
    expect(readOne('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = ?', runId, 'decision.recorded')).toEqual({
      count: 0,
    })
    expect(readOne('SELECT COUNT(*) AS count FROM runtime_decisions WHERE run_id = ?', runId)).toEqual({ count: 0 })
    expect(readOne('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?', runId)).toEqual({ count: 0 })
    expect(
      readOne('SELECT status, outcome_kind, outcome_outbound, outcome_wait_id, current_wait_id FROM runtime_operations WHERE id = ?', operationId)
    ).toEqual({
      status: 'expired',
      outcome_kind: 'expired',
      outcome_outbound: 0,
      outcome_wait_id: waitId,
      current_wait_id: null,
    })
    expect(readOne('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? AND operation_id = ?', runId, operationId)).toEqual({
      conclusion: 'not-executed',
    })
    expect(secondModelCalls).toBe(0)
    expect(secondOutbound).toBe(0)
  }, 60_000)

  it('10c input replays a closed wait once at full authority and maps closed-wait conflicts without writes', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const inputDefinition: LifecycleToolDefinition = {
      toolName: 'orders.read',
      toolKind: 'business.query',
      riskLevel: 'R1',
      capabilityRef: 'cap.orders.read',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-read-10c',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, name: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      inputFields: ['name'],
    }
    const approvalDefinition: LifecycleToolDefinition = {
      toolName: 'orders.write',
      toolKind: 'business.command',
      riskLevel: 'R2',
      capabilityRef: 'cap.orders.write',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-write-10c',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      confirmation: true,
    }
    const hasToolResult = (input: { messages: readonly unknown[] }): boolean =>
      input.messages.some((raw) => {
        if (typeof raw !== 'object' || raw === null) return false
        const role = (raw as { role?: unknown }).role
        return role === 'toolResult' || role === 'tool'
      })
    const start = async (prefix: string, kind: 'input' | 'approval', recovery = false) => {
      const path = prepare(prefix)
      const fixture = makeHost()
      fixture.now = 1_700_000_000_000
      fixture.setAuthorityGrantTtl(60 * 60 * 1000)
      const ports = { model: 0, ordinary: 0, confirmed: 0, bound: 0 }
      const definition = kind === 'input' ? inputDefinition : approvalDefinition
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: [definition],
          ...(recovery ? { recoveryIntervalMs: 15 } : {}),
          syntheticModel: {
            model,
            respond(input) {
              ports.model += 1
              if (!hasToolResult(input)) {
                return message([{ type: 'toolCall', id: `call_10c_${kind}`, name: definition.toolName, arguments: { id: '7' } }], 'toolUse')
              }
              return message([{ type: 'text', text: '10c wait handled' }], 'stop')
            },
          },
          syntheticCapabilities: {
            async execute() {
              ports.ordinary += 1
              return { kind: 'succeeded', text: '10c input done', isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                ports.confirmed += 1
                return {
                  requestDigest: request.payloadDigest,
                  attemptId: request.permission.attemptId,
                  receivedAt: fixture.now,
                  evidenceRef: 'ev-10c-write',
                }
              },
            },
            boundRead: {
              async readBound() {
                ports.bound += 1
                throw new Error('bound read must not run for wait commands')
              },
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      return { path, fixture, ports, assembly, base }
    }
    const createWaitingRun = async (base: string, kind: 'input' | 'approval') => {
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: '10c input wait' }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const runId = ((await created.json()) as { runId: string }).runId
      let waitId = ''
      let wait: { id: string; kind: string; expiresAt: string; inputVersion: number } | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        const body = (await response.json()) as {
          waits: Array<{ id: string; kind: string; expiresAt: string; inputVersion: number }>
        }
        const found = body.waits.find((candidate) => candidate.kind === (kind === 'input' ? 'input' : 'approval'))
        if (found === undefined) return false
        waitId = found.id
        wait = found
        return true
      }, 5000)
      return { runId, waitId, wait: wait! }
    }
    const readOne = (path: string, sql: string, ...params: unknown[]): Record<string, unknown> => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare(sql).get(...(params as never[])) as Record<string, unknown>
      } finally {
        db.close()
      }
    }

    {
      const { path, fixture, ports, base } = await start('10c-input-replay', 'input')
      const { runId, waitId } = await createWaitingRun(base, 'input')
      const key = 'idem-10c-input-1'
      const first = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': key },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(first.status).toBe(201)
      const firstBody = (await first.json()) as Record<string, unknown>
      expect(firstBody).toMatchObject({
        id: `inp_${key}`,
        waitId,
        inputVersion: 2,
        operationStatus: 'ready',
        submittedBy: 'actor_a',
      })
      await waitFor(async () => readOne(path, 'SELECT status FROM runtime_runs WHERE id = ?', runId).status === 'completed', 5000)
      await new Promise((resolve) => setTimeout(resolve, 120))
      const before = waitFactSnapshot(path, runId)
      const portsBefore = { ...ports }
      expect(portsBefore.ordinary).toBe(1)
      expect(portsBefore.confirmed).toBe(0)
      expect(portsBefore.bound).toBe(0)
      const receiptRow = readOne(
        path,
        'SELECT digest, committed_at, result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = ? AND command_id = ?',
        runId,
        'wait.input',
        key
      )
      expect(String(receiptRow.digest)).toMatch(/^[0-9a-f]{64}$/)
      expect(new Date(Number(receiptRow.committed_at)).toISOString()).toBe(firstBody.submittedAt)

      fixture.now += 5000
      fixture.setAuthorityPolicy((request) => (request.action === 'wait.input' ? 'denied' : undefined))
      const denied = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': key },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(denied.status).toBe(200)
      expect(await denied.json()).toEqual({ error: 11437, code: 'wait_not_found' })
      expect(waitFactSnapshot(path, runId)).toBe(before)
      fixture.setAuthorityPolicy(undefined)

      const replay = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': key },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(replay.status).toBe(200)
      expect(await replay.json()).toEqual(firstBody)
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(waitFactSnapshot(path, runId)).toBe(before)
      expect(ports).toEqual(portsBefore)

      const differentBody = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': key },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Eve' } }),
      })
      expect(differentBody.status).toBe(200)
      expect(await differentBody.json()).toEqual({ error: 11409, code: 'idempotency_key_conflict' })
      expect(waitFactSnapshot(path, runId)).toBe(before)

      const otherKey = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'idem-10c-input-2' },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(otherKey.status).toBe(200)
      expect(await otherKey.json()).toEqual({ error: 11473, code: 'wait_already_submitted' })
      expect(waitFactSnapshot(path, runId)).toBe(before)

      const wrongVersion = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'idem-10c-input-3' },
        body: JSON.stringify({ inputVersion: 2, values: { name: 'Ada' } }),
      })
      expect(wrongVersion.status).toBe(200)
      expect(await wrongVersion.json()).toEqual({ error: 11477, code: 'wait_input_version_conflict' })
      expect(waitFactSnapshot(path, runId)).toBe(before)

      const otherSubject = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'x-test-subject': 'actor_b', 'idempotency-key': 'idem-10c-input-4' },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(otherSubject.status).toBe(200)
      expect(await otherSubject.json()).toEqual({ error: 11435, code: 'run_not_found' })
      const missingWait = await fetch(`${base}/runs/${runId}/waits/wait_10c_missing/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'idem-10c-input-5' },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(missingWait.status).toBe(200)
      expect(await missingWait.json()).toEqual({ error: 11437, code: 'wait_not_found' })
      const missingRun = await fetch(`${base}/runs/run_10c_missing/waits/wait_10c_missing/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'idem-10c-input-6' },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(missingRun.status).toBe(200)
      expect(await missingRun.json()).toEqual({ error: 11435, code: 'run_not_found' })
      expect(ports).toEqual(portsBefore)
    }

    {
      const { path, base } = await start('10c-input-open-version', 'input')
      const { runId, waitId } = await createWaitingRun(base, 'input')
      const before = waitFactSnapshot(path, runId)
      const wrongVersion = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'idem-10c-open-version-1' },
        body: JSON.stringify({ inputVersion: 2, values: { name: 'Ada' } }),
      })
      expect(wrongVersion.status).toBe(200)
      expect(await wrongVersion.json()).toEqual({ error: 11477, code: 'wait_input_version_conflict' })
      expect(waitFactSnapshot(path, runId)).toBe(before)
    }

    {
      const { path, fixture, base } = await start('10c-input-expired', 'input', true)
      const { runId, waitId, wait } = await createWaitingRun(base, 'input')
      fixture.now = Date.parse(wait.expiresAt)
      await waitFor(async () => readOne(path, 'SELECT status FROM runtime_waits WHERE id = ?', waitId).status === 'expired', 5000)
      await new Promise((resolve) => setTimeout(resolve, 80))
      const before = waitFactSnapshot(path, runId)
      const expired = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'idem-10c-expired-1' },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(expired.status).toBe(200)
      expect(await expired.json()).toEqual({ error: 11474, code: 'wait_expired' })
      expect(waitFactSnapshot(path, runId)).toBe(before)
    }

    {
      const { path, base } = await start('10c-input-cancelled', 'input')
      const { runId, waitId } = await createWaitingRun(base, 'input')
      const cancelled = await fetch(`${base}/runs/${runId}/cancel`, { method: 'POST', headers, body: JSON.stringify({}) })
      expect(cancelled.status).toBe(202)
      await waitFor(async () => readOne(path, 'SELECT status FROM runtime_waits WHERE id = ?', waitId).status === 'cancelled', 5000)
      await new Promise((resolve) => setTimeout(resolve, 80))
      const before = waitFactSnapshot(path, runId)
      const closed = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'idem-10c-cancel-1' },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(closed.status).toBe(200)
      expect(await closed.json()).toEqual({ error: 11475, code: 'wait_cancelled' })
      expect(waitFactSnapshot(path, runId)).toBe(before)
    }

    {
      const { path, base } = await start('10c-input-kind', 'approval')
      const { runId, waitId } = await createWaitingRun(base, 'approval')
      const before = waitFactSnapshot(path, runId)
      const wrongKind = await fetch(`${base}/runs/${runId}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'idem-10c-kind-1' },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(wrongKind.status).toBe(200)
      expect(await wrongKind.json()).toEqual({ error: 11476, code: 'wait_kind_mismatch' })
      expect(waitFactSnapshot(path, runId)).toBe(before)
    }
  }, 120_000)

  it('10c decision replays an existing decision by exact action and maps closed-wait conflicts without writes', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const inputDefinition: LifecycleToolDefinition = {
      toolName: 'orders.read',
      toolKind: 'business.query',
      riskLevel: 'R1',
      capabilityRef: 'cap.orders.read',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-read-10c',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, name: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      inputFields: ['name'],
    }
    const approvalDefinition: LifecycleToolDefinition = {
      toolName: 'orders.write',
      toolKind: 'business.command',
      riskLevel: 'R2',
      capabilityRef: 'cap.orders.write',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-write-10c',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      confirmation: true,
    }
    const hasToolResult = (input: { messages: readonly unknown[] }): boolean =>
      input.messages.some((raw) => {
        if (typeof raw !== 'object' || raw === null) return false
        const role = (raw as { role?: unknown }).role
        return role === 'toolResult' || role === 'tool'
      })
    const start = async (prefix: string, kind: 'input' | 'approval', recovery = false) => {
      const path = prepare(prefix)
      const fixture = makeHost()
      fixture.now = 1_700_000_000_000
      fixture.setAuthorityGrantTtl(60 * 60 * 1000)
      const ports = { model: 0, ordinary: 0, confirmed: 0, bound: 0 }
      const definition = kind === 'input' ? inputDefinition : approvalDefinition
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: [definition],
          ...(recovery ? { recoveryIntervalMs: 15 } : {}),
          syntheticModel: {
            model,
            respond(input) {
              ports.model += 1
              if (!hasToolResult(input)) {
                return message([{ type: 'toolCall', id: `call_10c_decision_${kind}`, name: definition.toolName, arguments: { id: '7' } }], 'toolUse')
              }
              return message([{ type: 'text', text: '10c decision handled' }], 'stop')
            },
          },
          syntheticCapabilities: {
            async execute() {
              ports.ordinary += 1
              return { kind: 'succeeded', text: '10c decision input done', isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                ports.confirmed += 1
                return {
                  requestDigest: request.payloadDigest,
                  attemptId: request.permission.attemptId,
                  receivedAt: fixture.now,
                  evidenceRef: 'ev-10c-decision-write',
                }
              },
            },
            boundRead: {
              async readBound() {
                ports.bound += 1
                throw new Error('bound read must not run for wait commands')
              },
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      return { path, fixture, ports, assembly, base }
    }
    const createWaitingRun = async (base: string, kind: 'input' | 'approval') => {
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: '10c decision wait' }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const runId = ((await created.json()) as { runId: string }).runId
      let waitId = ''
      let wait: { id: string; kind: string; expiresAt: string; inputVersion: number } | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        const body = (await response.json()) as {
          waits: Array<{ id: string; kind: string; expiresAt: string; inputVersion: number }>
        }
        const found = body.waits.find((candidate) => candidate.kind === (kind === 'input' ? 'input' : 'approval'))
        if (found === undefined) return false
        waitId = found.id
        wait = found
        return true
      }, 5000)
      return { runId, waitId, wait: wait! }
    }
    const readOne = (path: string, sql: string, ...params: unknown[]): Record<string, unknown> => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare(sql).get(...(params as never[])) as Record<string, unknown>
      } finally {
        db.close()
      }
    }

    for (const action of ['approve', 'reject'] as const) {
      const { path, fixture, ports, base } = await start(`10c-decision-${action}-replay`, 'approval')
      const { runId, waitId } = await createWaitingRun(base, 'approval')
      const first = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: action }),
      })
      expect(first.status).toBe(201)
      const firstBody = (await first.json()) as Record<string, unknown>
      expect(firstBody).toMatchObject({ waitId, action, actorId: 'actor_a', inputVersion: 1 })
      expect(String(firstBody.id)).toMatch(/^decision_/)
      if (action === 'approve') {
        await waitFor(async () => readOne(path, 'SELECT status FROM runtime_runs WHERE id = ?', runId).status === 'completed', 5000)
      }
      await new Promise((resolve) => setTimeout(resolve, 120))
      const before = waitFactSnapshot(path, runId)
      const portsBefore = { ...ports }
      const decisionRow = readOne(path, 'SELECT action, actor_id, decided_at FROM runtime_decisions WHERE wait_id = ?', waitId)
      expect(decisionRow).toMatchObject({ action, actor_id: 'actor_a' })
      const receiptRow = readOne(
        path,
        'SELECT digest, committed_at FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = ? AND target_id = ?',
        runId,
        'wait.decision',
        waitId
      )
      expect(String(receiptRow.digest)).toMatch(/^[0-9a-f]{64}$/)

      fixture.now += 5000
      fixture.setAuthorityPolicy((request) => (request.action === 'wait.decision' ? 'denied' : undefined))
      const denied = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: action }),
      })
      expect(denied.status).toBe(200)
      expect(await denied.json()).toEqual({ error: 11437, code: 'wait_not_found' })
      expect(waitFactSnapshot(path, runId)).toBe(before)
      fixture.setAuthorityPolicy(undefined)

      const replay = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: action }),
      })
      expect(replay.status).toBe(200)
      expect(await replay.json()).toEqual(firstBody)
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(waitFactSnapshot(path, runId)).toBe(before)
      expect(ports).toEqual(portsBefore)

      const otherAction = action === 'approve' ? 'reject' : 'approve'
      const conflict = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: otherAction }),
      })
      expect(conflict.status).toBe(200)
      expect(await conflict.json()).toEqual({ error: 11472, code: 'wait_already_decided' })
      expect(waitFactSnapshot(path, runId)).toBe(before)

      const otherSubject = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers: { ...headers, 'x-test-subject': 'actor_b' },
        body: JSON.stringify({ decision: action }),
      })
      expect(otherSubject.status).toBe(200)
      expect(await otherSubject.json()).toEqual({ error: 11435, code: 'run_not_found' })
      const missingWait = await fetch(`${base}/runs/${runId}/waits/wait_10c_missing/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: action }),
      })
      expect(missingWait.status).toBe(200)
      expect(await missingWait.json()).toEqual({ error: 11437, code: 'wait_not_found' })
      const missingRun = await fetch(`${base}/runs/run_10c_missing/waits/wait_10c_missing/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: action }),
      })
      expect(missingRun.status).toBe(200)
      expect(await missingRun.json()).toEqual({ error: 11435, code: 'run_not_found' })
      expect(ports).toEqual(portsBefore)
    }

    {
      const { path, fixture, base } = await start('10c-decision-expired', 'approval', true)
      const { runId, waitId, wait } = await createWaitingRun(base, 'approval')
      fixture.now = Date.parse(wait.expiresAt)
      await waitFor(async () => readOne(path, 'SELECT status FROM runtime_waits WHERE id = ?', waitId).status === 'expired', 5000)
      await new Promise((resolve) => setTimeout(resolve, 80))
      const before = waitFactSnapshot(path, runId)
      const expired = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(expired.status).toBe(200)
      expect(await expired.json()).toEqual({ error: 11474, code: 'wait_expired' })
      expect(waitFactSnapshot(path, runId)).toBe(before)
    }

    {
      const { path, base } = await start('10c-decision-cancelled', 'approval')
      const { runId, waitId } = await createWaitingRun(base, 'approval')
      const cancelled = await fetch(`${base}/runs/${runId}/cancel`, { method: 'POST', headers, body: JSON.stringify({}) })
      expect(cancelled.status).toBe(202)
      await waitFor(async () => readOne(path, 'SELECT status FROM runtime_waits WHERE id = ?', waitId).status === 'cancelled', 5000)
      await new Promise((resolve) => setTimeout(resolve, 80))
      const before = waitFactSnapshot(path, runId)
      const closed = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(closed.status).toBe(200)
      expect(await closed.json()).toEqual({ error: 11475, code: 'wait_cancelled' })
      expect(waitFactSnapshot(path, runId)).toBe(before)
    }

    {
      const { path, base } = await start('10c-decision-kind', 'input')
      const { runId, waitId } = await createWaitingRun(base, 'input')
      const before = waitFactSnapshot(path, runId)
      const wrongKind = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(wrongKind.status).toBe(200)
      expect(await wrongKind.json()).toEqual({ error: 11476, code: 'wait_kind_mismatch' })
      expect(waitFactSnapshot(path, runId)).toBe(before)
    }
  }, 120_000)

  it('11a persists a complete ordered multi-wait plan with only the first wait open and stops invalid or faulted second items once', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const inputDefinition: LifecycleToolDefinition = {
      toolName: 'orders.read',
      toolKind: 'business.query',
      riskLevel: 'R1',
      capabilityRef: 'cap.orders.read',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-read-11a',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, name: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
      inputFields: ['name'],
    }
    const approvalDefinition: LifecycleToolDefinition = {
      toolName: 'orders.write',
      toolKind: 'business.command',
      riskLevel: 'R2',
      capabilityRef: 'cap.orders.write',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-write-11a',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      confirmation: true,
    }
    const hasToolResult = (input: { messages: readonly unknown[] }): boolean =>
      input.messages.some((raw) => {
        if (typeof raw !== 'object' || raw === null) return false
        const role = (raw as { role?: unknown }).role
        return role === 'toolResult' || role === 'tool'
      })
    const start = async (
      prefix: string,
      toolDefinitions: readonly LifecycleToolDefinition[],
      respond: (input: { messages: readonly unknown[] }) => AssistantMessage,
      planFault = false
    ) => {
      const path = prepare(prefix)
      const fixture = makeHost()
      fixture.setAuthorityGrantTtl(60 * 60 * 1000)
      const ports = { model: 0, ordinary: 0, confirmed: 0, bound: 0 }
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: toolDefinitions,
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              ports.model += 1
              return respond(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              ports.ordinary += 1
              return { kind: 'succeeded', text: '11a ordinary', isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                ports.confirmed += 1
                return {
                  requestDigest: request.payloadDigest,
                  attemptId: request.permission.attemptId,
                  receivedAt: fixture.now,
                  evidenceRef: 'ev-11a-confirmed',
                }
              },
            },
            boundRead: {
              async readBound() {
                ports.bound += 1
                throw new Error('bound read must not run for 11a waiting calls')
              },
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      if (planFault) {
        const db = new DatabaseSync(path)
        try {
          db.exec("CREATE TRIGGER test_11a_plan_fault BEFORE INSERT ON runtime_lifecycle_batches BEGIN SELECT RAISE(ABORT, '11a plan fault'); END")
        } finally {
          db.close()
        }
      }
      return { path, fixture, ports, base }
    }
    const createRun = async (base: string): Promise<string> => {
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: '11a multi wait' }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      return ((await created.json()) as { runId: string }).runId
    }
    const verifyWaitingBatch = async (
      prefix: string,
      toolDefinitions: readonly LifecycleToolDefinition[],
      respond: (input: { messages: readonly unknown[] }) => AssistantMessage,
      expected: { readonly firstWaitKind: 'input' | 'approval'; readonly firstStatus: string; readonly secondStatus: string }
    ) => {
      const { path, ports, base } = await start(prefix, toolDefinitions, respond)
      const runId = await createRun(base)
      await waitFor(async () => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          const status = (db.prepare('SELECT status FROM runtime_runs WHERE id = ?').get(runId) as { status: string } | undefined)?.status
          const waits = Number((db.prepare('SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ?').get(runId) as { count: number }).count)
          return status === 'waiting' && waits === 1
        } finally {
          db.close()
        }
      }, 5000)
      await new Promise((resolve) => setTimeout(resolve, 150))
      const before = waitFactSnapshot(path, runId)
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(waitFactSnapshot(path, runId)).toBe(before)
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT ordinal, call_count FROM runtime_lifecycle_batches WHERE run_id = ?').all(runId)).toEqual([{ ordinal: 1, call_count: 2 }])
        const calls = db
          .prepare('SELECT ordinal, tool_call_id, operation_id, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal')
          .all(runId) as Array<{ ordinal: number; tool_call_id: string; operation_id: string; conclusion: string | null }>
        expect(calls.map((call) => [call.ordinal, call.conclusion])).toEqual([
          [1, null],
          [2, null],
        ])
        expect(calls.every((call) => call.tool_call_id.length > 0)).toBe(true)
        const waits = db.prepare('SELECT id, operation_id, kind, status FROM runtime_waits WHERE run_id = ? ORDER BY rowid').all(runId) as Array<{
          id: string
          operation_id: string
          kind: string
          status: string
        }>
        expect(waits).toHaveLength(1)
        expect(waits[0]).toMatchObject({ operation_id: calls[0]!.operation_id, kind: expected.firstWaitKind, status: 'open' })
        const operations = db.prepare('SELECT id, status, current_wait_id FROM runtime_operations WHERE run_id = ? ORDER BY id').all(runId) as Array<{
          id: string
          status: string
          current_wait_id: string | null
        }>
        const firstOperation = operations.find((operation) => operation.id === calls[0]!.operation_id)!
        const secondOperation = operations.find((operation) => operation.id === calls[1]!.operation_id)!
        expect(firstOperation.status).toBe(expected.firstStatus)
        expect(firstOperation.current_wait_id).toBe(waits[0]!.id)
        expect(secondOperation.status).toBe(expected.secondStatus)
        expect(secondOperation.current_wait_id).toBeNull()
        expect(db.prepare('SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
          status: 'waiting',
          checkpoint_revision: 2,
        })
        expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual({
          owner_instance: null,
          owner_epoch: 1,
        })
        expect(
          db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type IN ('wait.opened','wait.resolved','wait.expired')").get(runId)
        ).toEqual({ count: 1 })
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
        expect(db.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'").get(runId)).toEqual({
          count: 0,
        })
        expect(
          db
            .prepare(
              `SELECT COUNT(*) AS count FROM runtime_audit_log a
             JOIN runtime_operations o ON o.id = a.operation_id
             WHERE a.run_id = ? AND o.id IN (?, ?)`
            )
            .get(runId, calls[0]!.operation_id, calls[1]!.operation_id)
        ).toEqual({ count: 0 })
      } finally {
        db.close()
      }
    }
    const verifyStoppedBatch = async (
      prefix: string,
      toolDefinitions: readonly LifecycleToolDefinition[],
      respond: (input: { messages: readonly unknown[] }) => AssistantMessage,
      planFault = false
    ) => {
      const { path, ports, base } = await start(prefix, toolDefinitions, respond, planFault)
      const runId = await createRun(base)
      await waitFor(async () => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return (db.prepare('SELECT status FROM runtime_runs WHERE id = ?').get(runId) as { status: string } | undefined)?.status === 'failed'
        } finally {
          db.close()
        }
      }, 5000)
      await new Promise((resolve) => setTimeout(resolve, 150))
      const before = waitFactSnapshot(path, runId)
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(waitFactSnapshot(path, runId)).toBe(before)
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT failure_code, failure_message, failure_retryable FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
          failure_code: 'INTERNAL',
          failure_message: 'Invalid model tool proposal.',
          failure_retryable: 0,
        })
        expect(db.prepare('SELECT outcome FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ outcome: 'failed' })
        expect(db.prepare('SELECT owner_instance FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual({ owner_instance: null })
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_batches WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
        expect(db.prepare('SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ?').get(runId)).toEqual({ count: 0 })
        expect(db.prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'").get(runId)).toEqual({
          count: 0,
        })
      } finally {
        db.close()
      }
    }

    await verifyWaitingBatch(
      '11a_two_confirmations',
      [approvalDefinition],
      (input) =>
        hasToolResult(input)
          ? message([{ type: 'text', text: 'done' }], 'stop')
          : message(
              [
                { type: 'toolCall', id: '11a_two_confirmations_call_1', name: 'orders.write', arguments: { id: '1' } },
                { type: 'toolCall', id: '11a_two_confirmations_call_2', name: 'orders.write', arguments: { id: '2' } },
              ],
              'toolUse'
            ),
      { firstWaitKind: 'approval', firstStatus: 'awaiting_approval', secondStatus: 'awaiting_approval' }
    )
    await verifyWaitingBatch(
      '11a_input_confirmation',
      [inputDefinition, approvalDefinition],
      (input) =>
        hasToolResult(input)
          ? message([{ type: 'text', text: 'done' }], 'stop')
          : message(
              [
                { type: 'toolCall', id: '11a_input_confirmation_call_1', name: 'orders.read', arguments: { id: '3' } },
                { type: 'toolCall', id: '11a_input_confirmation_call_2', name: 'orders.write', arguments: { id: '4' } },
              ],
              'toolUse'
            ),
      { firstWaitKind: 'input', firstStatus: 'awaiting_input', secondStatus: 'awaiting_approval' }
    )
    await verifyStoppedBatch('11a_invalid_second', [approvalDefinition], (input) =>
      hasToolResult(input)
        ? message([{ type: 'text', text: 'done' }], 'stop')
        : message(
            [
              { type: 'toolCall', id: '11a_invalid_second_call_1', name: 'orders.write', arguments: { id: '5' } },
              { type: 'toolCall', id: '11a_invalid_second_call_2', name: 'orders.write', arguments: {} },
            ],
            'toolUse'
          )
    )
    await verifyStoppedBatch(
      '11a_plan_fault',
      [approvalDefinition],
      (input) =>
        hasToolResult(input)
          ? message([{ type: 'text', text: 'done' }], 'stop')
          : message(
              [
                { type: 'toolCall', id: '11a_plan_fault_call_1', name: 'orders.write', arguments: { id: '6' } },
                { type: 'toolCall', id: '11a_plan_fault_call_2', name: 'orders.write', arguments: { id: '7' } },
              ],
              'toolUse'
            ),
      true
    )
  }, 120_000)

  it('11b hands off multi-wait batches, resumes form-to-confirmation atomically, and rejects loss, expiry, restart and FIFO violations', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const readDefinition: LifecycleToolDefinition = {
      toolName: 'orders.read',
      toolKind: 'business.query',
      riskLevel: 'R1',
      capabilityRef: 'cap.orders.read',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-read-11b',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: true },
    }
    const formDefinition: LifecycleToolDefinition = {
      toolName: 'orders.form',
      toolKind: 'business.query',
      riskLevel: 'R1',
      capabilityRef: 'cap.orders.form',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-form-11b',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, name: { type: 'string' } },
        required: ['id'],
        additionalProperties: true,
      },
      inputFields: ['name'],
    }
    const writeDefinition: LifecycleToolDefinition = {
      toolName: 'orders.write',
      toolKind: 'business.command',
      riskLevel: 'R2',
      capabilityRef: 'cap.orders.write',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-write-11b',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: true },
      confirmation: true,
    }
    const dualDefinition: LifecycleToolDefinition = {
      toolName: 'orders.configure',
      toolKind: 'business.command',
      riskLevel: 'R2',
      capabilityRef: 'cap.orders.configure',
      capabilityRevision: '1' as never,
      bindingRevision: 'binding-dual-11b',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string' }, note: { type: 'string' } },
        required: ['id'],
        additionalProperties: true,
      },
      inputFields: ['note'],
      confirmation: true,
    }
    const start = async (
      prefix: string,
      toolDefinitions: readonly LifecycleToolDefinition[],
      respond: (input: { messages: readonly unknown[] }) => AssistantMessage
    ) => {
      const path = prepare(prefix)
      const fixture = makeHost()
      fixture.now = 1_700_000_000_000
      fixture.setAuthorityGrantTtl(60 * 60 * 1000)
      const ports = { model: 0, ordinary: 0, confirmed: 0, bound: 0 }
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: toolDefinitions,
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              ports.model += 1
              return respond(input)
            },
          },
          syntheticCapabilities: {
            async execute(input: { readonly toolName: string }) {
              ports.ordinary += 1
              return { kind: 'succeeded', text: `11b ordinary ${input.toolName}`, isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                ports.confirmed += 1
                return {
                  requestDigest: request.payloadDigest,
                  attemptId: request.permission.attemptId,
                  receivedAt: fixture.now,
                  evidenceRef: `ev-11b-confirmed-${ports.confirmed}`,
                }
              },
            },
            boundRead: {
              async readBound() {
                ports.bound += 1
                throw new Error('bound read must not run for 11b waits')
              },
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      return { path, fixture, ports, base, assembly }
    }
    const readOne = (path: string, sql: string, ...params: unknown[]): Record<string, unknown> => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare(sql).get(...(params as never[])) as Record<string, unknown>
      } finally {
        db.close()
      }
    }
    const readAll = (path: string, sql: string, ...params: unknown[]): Array<Record<string, unknown>> => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare(sql).all(...(params as never[])) as Array<Record<string, unknown>>
      } finally {
        db.close()
      }
    }
    const createRun = async (base: string, body: Record<string, unknown>, key?: string): Promise<{ runId: string; conversationId: string }> => {
      const created = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: key === undefined ? headers : { ...headers, 'idempotency-key': key },
        body: JSON.stringify(body),
      })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      return (await created.json()) as { runId: string; conversationId: string }
    }
    const openWaitRow = (path: string, runId: string): Record<string, unknown> | undefined =>
      readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? AND status = ? ORDER BY rowid', runId, 'open')[0]
    const waitForRunStatus = async (path: string, runId: string, status: string): Promise<void> => {
      await waitFor(async () => readOne(path, 'SELECT status FROM runtime_runs WHERE id = ?', runId).status === status, 5000)
    }
    const waitForOpenOperation = async (path: string, runId: string, operationId: string): Promise<Record<string, unknown>> => {
      let wait: Record<string, unknown> | undefined
      await waitFor(async () => {
        wait = openWaitRow(path, runId)
        return wait !== undefined && wait.operation_id === operationId
      }, 5000)
      return wait!
    }

    {
      let modelStep = 0
      const { path, fixture, ports, base } = await start('11b-same-op-restart', [dualDefinition, writeDefinition], () => {
        modelStep += 1
        return modelStep === 1
          ? message(
              [
                { type: 'toolCall', id: '11b_a_dual', name: 'orders.configure', arguments: { id: '1' } },
                { type: 'toolCall', id: '11b_a_write', name: 'orders.write', arguments: { id: '2' } },
              ],
              'toolUse'
            )
          : message([{ type: 'text', text: '11b completed' }], 'stop')
      })
      const created = await createRun(base, { input: '11b same op' })
      const runId = created.runId
      await waitForRunStatus(path, runId, 'waiting')
      let calls = readAll(path, 'SELECT ordinal, operation_id, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId)
      expect(calls.map((call) => call.ordinal)).toEqual([1, 2])
      const open1 = await waitForOpenOperation(path, runId, String(calls[0]!.operation_id))
      expect(open1).toMatchObject({ kind: 'input', status: 'open', input_version: 1 })
      const wait1Id = String(open1.id)
      expect(readAll(path, 'SELECT id, operation_id, kind, status FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId)).toEqual([
        { id: wait1Id, operation_id: calls[0]!.operation_id, kind: 'input', status: 'open' },
      ])
      const initialOps = readAll(path, 'SELECT id, status, input_version, current_wait_id FROM runtime_operations WHERE run_id = ?', runId)
      expect(initialOps.find((row) => row.id === calls[0]!.operation_id)).toMatchObject({
        status: 'awaiting_input',
        input_version: 1,
        current_wait_id: wait1Id,
      })
      expect(initialOps.find((row) => row.id === calls[1]!.operation_id)).toMatchObject({
        status: 'awaiting_approval',
        input_version: 1,
        current_wait_id: null,
      })
      expect(readOne(path, 'SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?', runId)).toEqual({
        status: 'waiting',
        checkpoint_revision: 2,
      })
      expect(readOne(path, 'SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?', runId)).toEqual({
        owner_instance: null,
        owner_epoch: 1,
      })
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })

      const submitKey = 'idem-11b-a-submit'
      const submitted = await fetch(`${base}/runs/${runId}/waits/${wait1Id}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': submitKey },
        body: JSON.stringify({ inputVersion: 1, values: { note: 'Ada' } }),
      })
      expect(submitted.status).toBe(201)
      const submittedBody = (await submitted.json()) as Record<string, unknown>
      expect(submittedBody).toMatchObject({ waitId: wait1Id, inputVersion: 2, operationStatus: 'awaiting_approval' })
      const open2 = await waitForOpenOperation(path, runId, String(calls[0]!.operation_id))
      expect(open2).toMatchObject({ kind: 'approval', status: 'open', input_version: 2 })
      const wait2Id = String(open2.id)
      expect(open2.id).not.toBe(wait1Id)
      expect(readAll(path, 'SELECT id, operation_id, kind, status, input_version FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId)).toEqual([
        { id: wait1Id, operation_id: calls[0]!.operation_id, kind: 'input', status: 'submitted', input_version: 1 },
        { id: wait2Id, operation_id: calls[0]!.operation_id, kind: 'approval', status: 'open', input_version: 2 },
      ])
      expect(readOne(path, 'SELECT status, input_version, current_wait_id FROM runtime_operations WHERE id = ?', calls[0]!.operation_id)).toEqual({
        status: 'awaiting_approval',
        input_version: 2,
        current_wait_id: wait2Id,
      })
      expect(readOne(path, 'SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?', runId)).toEqual({
        status: 'waiting',
        checkpoint_revision: 3,
      })
      expect(readOne(path, 'SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?', runId)).toEqual({
        owner_instance: null,
        owner_epoch: 1,
      })
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })
      const replay = await fetch(`${base}/runs/${runId}/waits/${wait1Id}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': submitKey },
        body: JSON.stringify({ inputVersion: 1, values: { note: 'Ada' } }),
      })
      expect(replay.status).toBe(200)
      expect(await replay.json()).toEqual(submittedBody)
      const afterSubmitDump = JSON.stringify({
        waits: readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId),
        ops: readAll(path, 'SELECT * FROM runtime_operations WHERE run_id = ? ORDER BY id', runId),
        calls: readAll(path, 'SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId),
        run: readOne(path, 'SELECT * FROM runtime_runs WHERE id = ?', runId),
        events: readAll(path, 'SELECT * FROM runtime_events WHERE run_id = ? ORDER BY seq', runId),
      })
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(
        JSON.stringify({
          waits: readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId),
          ops: readAll(path, 'SELECT * FROM runtime_operations WHERE run_id = ? ORDER BY id', runId),
          calls: readAll(path, 'SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId),
          run: readOne(path, 'SELECT * FROM runtime_runs WHERE id = ?', runId),
          events: readAll(path, 'SELECT * FROM runtime_events WHERE run_id = ? ORDER BY seq', runId),
        })
      ).toBe(afterSubmitDump)
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })

      const approve2 = await fetch(`${base}/runs/${runId}/waits/${wait2Id}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(approve2.status).toBe(201)
      const open3 = await waitForOpenOperation(path, runId, String(calls[1]!.operation_id))
      expect(open3).toMatchObject({ kind: 'approval', status: 'open', input_version: 1 })
      const wait3Id = String(open3.id)
      calls = readAll(path, 'SELECT ordinal, operation_id, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId)
      expect(calls.map((call) => [call.ordinal, call.conclusion])).toEqual([
        [1, 'succeeded'],
        [2, null],
      ])
      expect(readAll(path, 'SELECT id, operation_id, kind, status, input_version FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId)).toEqual([
        { id: wait1Id, operation_id: calls[0]!.operation_id, kind: 'input', status: 'submitted', input_version: 1 },
        { id: wait2Id, operation_id: calls[0]!.operation_id, kind: 'approval', status: 'approved', input_version: 2 },
        { id: wait3Id, operation_id: calls[1]!.operation_id, kind: 'approval', status: 'open', input_version: 1 },
      ])
      expect(readOne(path, 'SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?', runId)).toEqual({
        status: 'waiting',
        checkpoint_revision: 7,
      })
      expect(readOne(path, 'SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?', runId)).toEqual({
        owner_instance: null,
        owner_epoch: 2,
      })
      expect(readOne(path, 'SELECT wait_id, input_revision FROM runtime_lifecycle_approvals WHERE operation_id = ?', calls[0]!.operation_id)).toEqual({
        wait_id: wait2Id,
        input_revision: 2,
      })
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 1, bound: 0 })
      const approve3 = await fetch(`${base}/runs/${runId}/waits/${wait3Id}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(approve3.status).toBe(201)
      await waitForRunStatus(path, runId, 'completed')
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(ports).toEqual({ model: 2, ordinary: 0, confirmed: 2, bound: 0 })
      expect(readAll(path, 'SELECT ordinal, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId)).toEqual([
        { ordinal: 1, conclusion: 'succeeded' },
        { ordinal: 2, conclusion: 'succeeded' },
      ])
      expect(readAll(path, 'SELECT kind, status FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId)).toEqual([
        { kind: 'input', status: 'submitted' },
        { kind: 'approval', status: 'approved' },
        { kind: 'approval', status: 'approved' },
      ])
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?', runId)).toEqual({ count: 2 })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals WHERE run_id = ?', runId)).toEqual({ count: 2 })
      expect(readOne(path, 'SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?', runId).status).toBe('completed')
      expect(readOne(path, 'SELECT owner_instance FROM runtime_lifecycle_runs WHERE run_id = ?', runId)).toEqual({ owner_instance: null })
      expect(readOne(path, 'SELECT outcome FROM runtime_lifecycle_terminals WHERE run_id = ?', runId)).toEqual({ outcome: 'completed' })
      expect(readOne(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'", runId)).toEqual({
        count: 1,
      })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_governance_run_admissions WHERE run_id = ?', runId)).toEqual({ count: 1 })
      void fixture
    }

    {
      let modelStep = 0
      const { path, ports, base } = await start('11b-mixed', [readDefinition, formDefinition, writeDefinition], () => {
        modelStep += 1
        return modelStep === 1
          ? message(
              [
                { type: 'toolCall', id: '11b_b_read', name: 'orders.read', arguments: { id: '1' } },
                { type: 'toolCall', id: '11b_b_form', name: 'orders.form', arguments: { id: '2' } },
                { type: 'toolCall', id: '11b_b_write', name: 'orders.write', arguments: { id: '3' } },
              ],
              'toolUse'
            )
          : message([{ type: 'text', text: '11b mixed done' }], 'stop')
      })
      const created = await createRun(base, { input: '11b mixed batch' })
      const runId = created.runId
      await waitForRunStatus(path, runId, 'waiting')
      const calls = readAll(path, 'SELECT ordinal, operation_id, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId)
      expect(calls.map((call) => call.ordinal)).toEqual([1, 2, 3])
      const open1 = await waitForOpenOperation(path, runId, String(calls[1]!.operation_id))
      expect(open1).toMatchObject({ kind: 'input', status: 'open', input_version: 1 })
      const initialOps = readAll(path, 'SELECT id, status, current_wait_id FROM runtime_operations WHERE run_id = ?', runId)
      expect(initialOps.find((row) => row.id === calls[0]!.operation_id)).toMatchObject({ status: 'ready', current_wait_id: null })
      expect(initialOps.find((row) => row.id === calls[1]!.operation_id)).toMatchObject({
        status: 'awaiting_input',
        current_wait_id: open1.id,
      })
      expect(initialOps.find((row) => row.id === calls[2]!.operation_id)).toMatchObject({
        status: 'awaiting_approval',
        current_wait_id: null,
      })
      const wait1Id = String(open1.id)
      const submitKey = 'idem-11b-b-submit'
      const submitted = await fetch(`${base}/runs/${runId}/waits/${wait1Id}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': submitKey },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(submitted.status).toBe(201)
      const submittedBody = (await submitted.json()) as Record<string, unknown>
      const open2 = await waitForOpenOperation(path, runId, String(calls[2]!.operation_id))
      expect(open2).toMatchObject({ kind: 'approval', status: 'open', input_version: 1 })
      expect(readAll(path, 'SELECT ordinal, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId)).toEqual([
        { ordinal: 1, conclusion: 'succeeded' },
        { ordinal: 2, conclusion: 'succeeded' },
        { ordinal: 3, conclusion: null },
      ])
      expect(readAll(path, 'SELECT kind, status FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId)).toEqual([
        { kind: 'input', status: 'submitted' },
        { kind: 'approval', status: 'open' },
      ])
      expect(readOne(path, 'SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?', runId)).toEqual({
        status: 'waiting',
        checkpoint_revision: 6,
      })
      expect(readOne(path, 'SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?', runId)).toEqual({
        owner_instance: null,
        owner_epoch: 2,
      })
      expect(ports).toEqual({ model: 1, ordinary: 2, confirmed: 0, bound: 0 })
      const replay = await fetch(`${base}/runs/${runId}/waits/${wait1Id}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': submitKey },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
      expect(replay.status).toBe(200)
      expect(await replay.json()).toEqual(submittedBody)
      const beforeReplaySettled = JSON.stringify({
        waits: readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId),
        calls: readAll(path, 'SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId),
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(
        JSON.stringify({
          waits: readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId),
          calls: readAll(path, 'SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId),
        })
      ).toBe(beforeReplaySettled)
      expect(ports).toEqual({ model: 1, ordinary: 2, confirmed: 0, bound: 0 })
      const approve2 = await fetch(`${base}/runs/${runId}/waits/${String(open2.id)}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(approve2.status).toBe(201)
      await waitForRunStatus(path, runId, 'completed')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(ports).toEqual({ model: 2, ordinary: 2, confirmed: 1, bound: 0 })
      expect(readAll(path, 'SELECT ordinal, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId)).toEqual([
        { ordinal: 1, conclusion: 'succeeded' },
        { ordinal: 2, conclusion: 'succeeded' },
        { ordinal: 3, conclusion: 'succeeded' },
      ])
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals WHERE run_id = ?', runId)).toEqual({ count: 1 })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?', runId)).toEqual({ count: 1 })
      expect(readOne(path, 'SELECT owner_instance FROM runtime_lifecycle_runs WHERE run_id = ?', runId)).toEqual({ owner_instance: null })
    }

    {
      let modelStep = 0
      const { path, fixture, ports, base } = await start('11b-loss', [writeDefinition], () => {
        modelStep += 1
        return modelStep === 1
          ? message(
              [
                { type: 'toolCall', id: '11b_loss_call_1', name: 'orders.write', arguments: { id: '1' } },
                { type: 'toolCall', id: '11b_loss_call_2', name: 'orders.write', arguments: { id: '2' } },
              ],
              'toolUse'
            )
          : message([{ type: 'text', text: '11b loss done' }], 'stop')
      })
      const created = await createRun(base, { input: '11b loss authority' })
      const runId = created.runId
      await waitForRunStatus(path, runId, 'waiting')
      const calls = readAll(path, 'SELECT ordinal, operation_id, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId)
      const open1 = await waitForOpenOperation(path, runId, String(calls[0]!.operation_id))
      fixture.setAuthorityPolicy((request) => (request.action === 'operation.execute' ? 'denied' : undefined))
      const approved = await fetch(`${base}/runs/${runId}/waits/${String(open1.id)}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(approved.status).toBe(201)
      await waitFor(async () => {
        const round = readOne(
          path,
          'SELECT status, pending_step FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY revision DESC LIMIT 1',
          runId
        )
        return round.status === 'open' && round.pending_step === 'operation.execute'
      }, 5000)
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ?', runId)).toEqual({ count: 1 })
      expect(readOne(path, 'SELECT status, current_wait_id FROM runtime_operations WHERE id = ?', calls[0]!.operation_id)).toEqual({
        status: 'ready',
        current_wait_id: null,
      })
      expect(readOne(path, 'SELECT status, current_wait_id FROM runtime_operations WHERE id = ?', calls[1]!.operation_id)).toEqual({
        status: 'awaiting_approval',
        current_wait_id: null,
      })
      expect(readAll(path, 'SELECT ordinal, conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId)).toEqual([
        { ordinal: 1, conclusion: null },
        { ordinal: 2, conclusion: null },
      ])
      expect(readOne(path, 'SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?', runId)).toEqual({
        owner_instance: null,
        owner_epoch: 2,
      })
      const lossSnapshot = JSON.stringify({
        waits: readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId),
        calls: readAll(path, 'SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId),
        ops: readAll(path, 'SELECT * FROM runtime_operations WHERE run_id = ?', runId),
        run: readOne(path, 'SELECT * FROM runtime_runs WHERE id = ?', runId),
        rounds: readAll(path, 'SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY revision', runId),
      })
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(
        JSON.stringify({
          waits: readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId),
          calls: readAll(path, 'SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId),
          ops: readAll(path, 'SELECT * FROM runtime_operations WHERE run_id = ?', runId),
          run: readOne(path, 'SELECT * FROM runtime_runs WHERE id = ?', runId),
          rounds: readAll(path, 'SELECT * FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? ORDER BY revision', runId),
        })
      ).toBe(lossSnapshot)
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })
      const cancelled = await fetch(`${base}/runs/${runId}/cancel`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
      expect(cancelled.status).toBe(202)
      await waitForRunStatus(path, runId, 'cancelled')
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ?', runId)).toEqual({ count: 1 })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ? AND status = ?', runId, 'open')).toEqual({ count: 0 })
    }

    {
      let modelStep = 0
      const { path, fixture, ports, base } = await start('11b-expiry', [dualDefinition], () => {
        modelStep += 1
        return modelStep === 1
          ? message([{ type: 'toolCall', id: '11b_exp_call', name: 'orders.configure', arguments: { id: '1' } }], 'toolUse')
          : message([{ type: 'text', text: '11b expiry done' }], 'stop')
      })
      const created = await createRun(base, { input: '11b second wait expiry' })
      const runId = created.runId
      await waitForRunStatus(path, runId, 'waiting')
      const calls = readAll(path, 'SELECT operation_id FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId)
      const open1 = await waitForOpenOperation(path, runId, String(calls[0]!.operation_id))
      const submitted = await fetch(`${base}/runs/${runId}/waits/${String(open1.id)}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'idem-11b-exp-submit' },
        body: JSON.stringify({ inputVersion: 1, values: { note: 'Ada' } }),
      })
      expect(submitted.status).toBe(201)
      const open2 = await waitForOpenOperation(path, runId, String(calls[0]!.operation_id))
      expect(open2).toMatchObject({ kind: 'approval', status: 'open', input_version: 2 })
      expect(open2.expires_at).toBe(open1.expires_at)
      fixture.now = Date.parse(String(open2.expires_at))
      await waitFor(async () => readOne(path, 'SELECT status FROM runtime_waits WHERE id = ?', open2.id).status === 'expired', 5000)
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })
      expect(readAll(path, 'SELECT kind, status FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId)).toEqual([
        { kind: 'input', status: 'submitted' },
        { kind: 'approval', status: 'expired' },
      ])
      expect(readOne(path, 'SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? AND ordinal = 1', runId)).toEqual({
        conclusion: 'not-executed',
      })
      expect(readOne(path, 'SELECT status, current_wait_id FROM runtime_operations WHERE id = ?', calls[0]!.operation_id)).toEqual({
        status: 'expired',
        current_wait_id: null,
      })
      expect(readOne(path, 'SELECT status, checkpoint_revision FROM runtime_runs WHERE id = ?', runId)).toEqual({
        status: 'waiting',
        checkpoint_revision: 4,
      })
      expect(readOne(path, 'SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?', runId)).toEqual({
        owner_instance: null,
        owner_epoch: 1,
      })
      const expirySnapshot = JSON.stringify({
        waits: readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId),
        calls: readAll(path, 'SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId),
        ops: readAll(path, 'SELECT * FROM runtime_operations WHERE run_id = ?', runId),
        run: readOne(path, 'SELECT * FROM runtime_runs WHERE id = ?', runId),
      })
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(
        JSON.stringify({
          waits: readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId),
          calls: readAll(path, 'SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId),
          ops: readAll(path, 'SELECT * FROM runtime_operations WHERE run_id = ?', runId),
          run: readOne(path, 'SELECT * FROM runtime_runs WHERE id = ?', runId),
        })
      ).toBe(expirySnapshot)
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })
    }

    {
      let modelStep = 0
      const { path, ports, base } = await start('11b-fifo', [writeDefinition], () => {
        modelStep += 1
        return modelStep === 1
          ? message([{ type: 'toolCall', id: '11b_fifo_call', name: 'orders.write', arguments: { id: '1' } }], 'toolUse')
          : message([{ type: 'text', text: '11b fifo successor done' }], 'stop')
      })
      const first = await createRun(base, { input: '11b fifo head' })
      await waitForRunStatus(path, first.runId, 'waiting')
      const firstCalls = readAll(path, 'SELECT operation_id FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', first.runId)
      const open1 = await waitForOpenOperation(path, first.runId, String(firstCalls[0]!.operation_id))
      expect(open1.kind).toBe('approval')
      const second = await createRun(base, { input: '11b fifo same millisecond follower', conversationId: first.conversationId }, 'idem-11b-fifo-second')
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(readOne(path, 'SELECT status FROM runtime_runs WHERE id = ?', second.runId)).toEqual({ status: 'queued' })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE run_id = ?', second.runId)).toEqual({ count: 0 })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ?', second.runId)).toEqual({ count: 0 })
      expect(ports.model).toBe(1)
      const admissions = readAll(
        path,
        'SELECT run_id, admitted_at, admission_sequence FROM runtime_governance_run_admissions WHERE conversation_id = ? ORDER BY admission_sequence',
        first.conversationId
      )
      expect(admissions.map((row) => row.run_id)).toEqual([first.runId, second.runId])
      expect(admissions[0]!.admitted_at).toBe(admissions[1]!.admitted_at)
      const cancelled = await fetch(`${base}/runs/${first.runId}/cancel`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
      expect(cancelled.status).toBe(202)
      await waitForRunStatus(path, first.runId, 'cancelled')
      await waitForRunStatus(path, second.runId, 'completed')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(ports).toEqual({ model: 2, ordinary: 0, confirmed: 0, bound: 0 })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE run_id = ?', second.runId)).toEqual({ count: 0 })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ?', second.runId)).toEqual({ count: 0 })
      expect(readOne(path, 'SELECT status FROM runtime_runs WHERE id = ?', first.runId)).toEqual({ status: 'cancelled' })
    }

    {
      let modelStep = 0
      const path = prepare('11b-restart')
      const fixture = makeHost()
      fixture.now = 1_700_000_000_000
      fixture.setAuthorityGrantTtl(60 * 60 * 1000)
      const ports = { model: 0, ordinary: 0, confirmed: 0, bound: 0 }
      const makeAssembly = async () => {
        const assembly = await createLifecycleGovernanceAssembly(
          options(path, fixture, {
            definitions: [writeDefinition],
            recoveryIntervalMs: 15,
            syntheticModel: {
              model,
              respond() {
                ports.model += 1
                modelStep += 1
                return modelStep === 1
                  ? message([{ type: 'toolCall', id: '11b_restart_call', name: 'orders.write', arguments: { id: '1' } }], 'toolUse')
                  : message([{ type: 'text', text: '11b restart done' }], 'stop')
              },
            },
            syntheticOutbound: {
              confirmedWrite: {
                async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                  ports.confirmed += 1
                  return {
                    requestDigest: request.payloadDigest,
                    attemptId: request.permission.attemptId,
                    receivedAt: fixture.now,
                    evidenceRef: 'ev-11b-restart',
                  }
                },
              },
            },
          })
        )
        assemblies.push(assembly)
        const base = await listen(assembly)
        return { assembly, base }
      }
      const first = await makeAssembly()
      const created = await createRun(first.base, { input: '11b restart wait' })
      const runId = created.runId
      await waitForRunStatus(path, runId, 'waiting')
      const restartCalls = readAll(path, 'SELECT operation_id FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId)
      const open1 = await waitForOpenOperation(path, runId, String(restartCalls[0]!.operation_id))
      const beforeClose = JSON.stringify({
        waits: readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId),
        calls: readAll(path, 'SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId),
        run: readOne(path, 'SELECT * FROM runtime_runs WHERE id = ?', runId),
      })
      const firstIndex = assemblies.indexOf(first.assembly)
      if (firstIndex >= 0) assemblies.splice(firstIndex, 1)
      await first.assembly.close()
      fixture.now += 500
      const reopened = await makeAssembly()
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(ports).toEqual({ model: 1, ordinary: 0, confirmed: 0, bound: 0 })
      expect(
        JSON.stringify({
          waits: readAll(path, 'SELECT * FROM runtime_waits WHERE run_id = ? ORDER BY rowid', runId),
          calls: readAll(path, 'SELECT * FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal', runId),
          run: readOne(path, 'SELECT * FROM runtime_runs WHERE id = ?', runId),
        })
      ).toBe(beforeClose)
      const approved = await fetch(`${reopened.base}/runs/${runId}/waits/${String(open1.id)}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      })
      expect(approved.status).toBe(201)
      await waitForRunStatus(path, runId, 'completed')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(ports).toEqual({ model: 2, ordinary: 0, confirmed: 1, bound: 0 })
      expect(readOne(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?', runId)).toEqual({ count: 1 })
      expect(readOne(path, 'SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? AND ordinal = 1', runId)).toEqual({
        conclusion: 'succeeded',
      })
    }
  }, 120_000)
  it('14a stops the run with zero plan, zero consumption and zero outbound when the synthetic capability registry cannot prove the contract', async () => {
    const modes = ['explicit-operation-result', 'unregistered', 'revision-drift', 'malformed-confirmation', 'bound-read-without-capability'] as const
    for (const mode of modes) {
      const path = prepare(`14a-${mode}`)
      const fixture = makeHost()
      let modelCalls = 0
      let executeCalls = 0
      let confirmedWriteCalls = 0
      let boundReadCalls = 0
      const capabilityContracts =
        mode === 'explicit-operation-result'
          ? [
              {
                capabilityRef: 'cap.orders.read',
                capabilityRevision: '1',
                bindingRevision: 'binding-1',
                evidenceRule: { kind: 'operation-result' as const },
              },
            ]
          : mode === 'unregistered'
            ? []
            : mode === 'revision-drift'
              ? [
                  {
                    capabilityRef: 'cap.orders.read',
                    capabilityRevision: '2',
                    bindingRevision: 'binding-1',
                    evidenceRule: { kind: 'operation-result' as const },
                  },
                ]
              : mode === 'malformed-confirmation'
                ? [
                    {
                      capabilityRef: 'cap.orders.read',
                      capabilityRevision: '1',
                      bindingRevision: 'binding-1',
                      confirmationRequired: 'yes' as never,
                    },
                  ]
                : [
                    {
                      capabilityRef: 'cap.orders.read',
                      capabilityRevision: '1',
                      bindingRevision: 'binding-1',
                      evidenceRule: { kind: 'bound-read' } as never,
                    },
                  ]
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          capabilityContracts,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              return scripted(input)
            },
          },
          syntheticCapabilities: {
            async execute() {
              executeCalls += 1
              return { kind: 'succeeded', text: 'unexpected', isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch() {
                confirmedWriteCalls += 1
                throw new Error('unexpected confirmed write')
              },
            },
            boundRead: {
              async readBound() {
                boundReadCalls += 1
                throw new Error('unexpected bound read')
              },
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
      const created = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': `idem-14a-${mode}` },
        body: JSON.stringify({ input: `14a ${mode}`, routes: [{ path: '/orders' }] }),
      })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      const expectedStatus = mode === 'explicit-operation-result' ? 'completed' : 'failed'
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        return ((await response.json()) as { run: { status: string } }).run.status === expectedStatus
      }, 10_000)
      const snapshot = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      expect(snapshot.status).toBe(200)
      expect((await readJson<{ run: { status: string } }>(snapshot)).run.status).toBe(expectedStatus)
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const count = (sql: string): number => (db.prepare(sql).get(runId) as { count: number }).count
        const facts = {
          batches: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_batches WHERE run_id = ?'),
          calls: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE run_id = ?'),
          operations: count('SELECT COUNT(*) AS count FROM runtime_operations WHERE run_id = ?'),
          waits: count('SELECT COUNT(*) AS count FROM runtime_waits WHERE run_id = ?'),
          approvals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals WHERE run_id = ?'),
          dispatches: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?'),
          terminals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?'),
          turnCommits: count("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'turn.commit'"),
        }
        const failure = db.prepare('SELECT failure_code, failure_message FROM runtime_runs WHERE id = ?').get(runId) as {
          failure_code: string | null
          failure_message: string | null
        }
        if (mode === 'explicit-operation-result') {
          expect({ ...facts, modelCalls, executeCalls, confirmedWriteCalls, boundReadCalls }).toEqual({
            batches: 1,
            calls: 1,
            operations: 1,
            waits: 0,
            approvals: 0,
            dispatches: 0,
            terminals: 1,
            turnCommits: 1,
            modelCalls: 2,
            executeCalls: 1,
            confirmedWriteCalls: 0,
            boundReadCalls: 0,
          })
          expect(db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ?').get(runId)).toEqual({
            conclusion: 'succeeded',
          })
          expect(failure).toEqual({ failure_code: null, failure_message: null })
          continue
        }
        expect({ ...facts, modelCalls, executeCalls, confirmedWriteCalls, boundReadCalls }, mode).toEqual({
          batches: 0,
          calls: 0,
          operations: 0,
          waits: 0,
          approvals: 0,
          dispatches: 0,
          terminals: 1,
          turnCommits: 0,
          modelCalls: 1,
          executeCalls: 0,
          confirmedWriteCalls: 0,
          boundReadCalls: 0,
        })
        expect(failure, mode).toEqual({ failure_code: 'INTERNAL', failure_message: 'Invalid model tool proposal.' })
      } finally {
        db.close()
      }
    }
  }, 120_000)

  it('14b refuses confirmed dispatch consumption when the dispatch-stage resolution is unprovable, keeping explicit operation-result and bound-read plans', async () => {
    const modes = ['explicit-operation-result', 'bound-read', 'dispatch-resolver-throws', 'dispatch-binding-drift', 'dispatch-await-approval-expired'] as const
    const approvalDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    for (const mode of modes) {
      const path = prepare(`14b-${mode}`)
      const fixture = makeHost()
      let modelCalls = 0
      let confirmedWrites = 0
      let boundReads = 0
      let ordinaryExecutions = 0
      let dispatchResolverCalls = 0
      let dispatchEntered = 0
      let releaseDispatch: (() => void) | undefined
      const resolvedValue = (
        request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string },
        evidenceRule: unknown
      ) => ({
        capabilityRef: request.capabilityRef,
        revision: request.capabilityRevision,
        preparableFields: ['arguments'],
        confirmationRequired: false,
        requestMapping: { bindingRevision: 'verify-1', normalizedInputDigest: request.inputDigest },
        evidenceRule,
      })
      const resolver =
        mode === 'explicit-operation-result'
          ? undefined
          : {
              async resolve(request: {
                readonly capabilityRef: string
                readonly capabilityRevision: string
                readonly inputDigest: string
                readonly mode: string
              }) {
                const rule = mode === 'bound-read' ? { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' } : { kind: 'operation-result' }
                if (request.mode !== 'dispatch') return { outcome: 'resolved' as const, value: resolvedValue(request, rule) as never }
                dispatchResolverCalls += 1
                if (mode === 'dispatch-resolver-throws') throw new Error('dispatch resolver failed')
                if (mode === 'dispatch-binding-drift') {
                  return {
                    outcome: 'resolved' as const,
                    value: {
                      ...resolvedValue(request, { kind: 'operation-result' }),
                      requestMapping: { bindingRevision: 'binding-write', normalizedInputDigest: request.inputDigest },
                    } as never,
                  }
                }
                if (mode === 'dispatch-await-approval-expired') {
                  dispatchEntered += 1
                  return new Promise((resolvePromise) => {
                    releaseDispatch = () =>
                      resolvePromise({ outcome: 'resolved' as const, value: resolvedValue(request, { kind: 'operation-result' }) as never })
                  }) as never
                }
                return { outcome: 'resolved' as const, value: resolvedValue(request, rule) as never }
              },
            }
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: approvalDefinitions,
          ...(resolver === undefined ? {} : { resolver }),
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              const hasToolResult = input.messages.some((raw) => {
                if (typeof raw !== 'object' || raw === null) return false
                const role = (raw as { role?: unknown }).role
                return role === 'toolResult' || role === 'tool'
              })
              if (!hasToolResult) return message([{ type: 'toolCall', id: 'call_14b', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
              return message([{ type: 'text', text: '14b done' }], 'stop')
            },
          },
          syntheticCapabilities: {
            async execute() {
              ordinaryExecutions += 1
              return { kind: 'succeeded', text: 'ordinary', isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                confirmedWrites += 1
                return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now, evidenceRef: 'ev-14b' }
              },
            },
            boundRead: {
              async readBound(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                boundReads += 1
                return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now }
              },
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
      const created = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': `idem-14b-${mode}` },
        body: JSON.stringify({ input: `14b ${mode}`, routes: [{ path: '/orders' }] }),
      })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      let waitId: string | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        const body = (await response.json()) as { waits: Array<{ id: string; kind: string }> }
        waitId = body.waits.find((wait) => wait.kind === 'approval')?.id
        return waitId !== undefined
      }, 10_000)
      const approvePromise = fetch(`${base}/runs/${runId}/waits/${waitId!}/decision`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decision: 'approve' }),
      }).then(async (response) => ({ status: response.status, text: await response.text() }))
      const readDb = <T>(query: (db: DatabaseSync) => T): T => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return query(db)
        } finally {
          db.close()
        }
      }
      const positive = mode === 'explicit-operation-result' || mode === 'bound-read'
      const approvalDump = (): string =>
        JSON.stringify(
          readDb((db) => db.prepare('SELECT * FROM runtime_lifecycle_approvals WHERE run_id = ? ORDER BY rowid').all(runId)),
          (_key, value) => (typeof value === 'bigint' ? Number(value) : value)
        )
      if (mode === 'dispatch-await-approval-expired') {
        await waitFor(async () => dispatchEntered >= 1, 10_000)
        expect(dispatchResolverCalls).toBe(1)
        fixture.now += 1_900_000
        releaseDispatch?.()
      }
      const approve = await approvePromise
      if (approve.status !== 200 && approve.status !== 201) throw new Error(`approve failed ${approve.status} ${approve.text}`)
      const approvalBefore = approvalDump()
      if (positive) {
        await waitFor(async () => {
          const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
          if (response.status !== 200) return false
          return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
        }, 15_000)
      } else {
        await waitFor(
          async () =>
            readDb(
              (db) =>
                (
                  db
                    .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? AND pending_step = 'operation.execute'")
                    .get(runId) as { count: number }
                ).count >= 1
            ),
          15_000
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
      const facts = readDb((db) => {
        const count = (sql: string): number => (db.prepare(sql).get(runId) as { count: number }).count
        const dispatch = db
          .prepare(
            'SELECT read_capability_ref, verification_revision, bound_read_target, max_attempts, verification_deadline FROM runtime_lifecycle_dispatches WHERE run_id = ?'
          )
          .get(runId) as
          | {
              read_capability_ref: string | null
              verification_revision: string | null
              bound_read_target: string | null
              max_attempts: number
              verification_deadline: number | null
            }
          | undefined
        return {
          dispatches: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?'),
          approvals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals WHERE run_id = ?'),
          approvalStatus: db.prepare('SELECT status FROM runtime_waits WHERE id = ?').get(waitId!) as { status: string },
          calls: db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId),
          operations: db.prepare('SELECT status, outcome_kind FROM runtime_operations WHERE run_id = ? ORDER BY rowid').all(runId),
          terminals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?'),
          rounds: count("SELECT COUNT(*) AS count FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? AND pending_step = 'operation.execute'"),
          runStatus: (db.prepare('SELECT status FROM runtime_runs WHERE id = ?').get(runId) as { status: string }).status,
          dispatch,
        }
      })
      if (mode === 'explicit-operation-result' || mode === 'bound-read') {
        expect({ modelCalls, confirmedWrites, boundReads, ordinaryExecutions, dispatchResolverCalls }, mode).toEqual({
          modelCalls: 2,
          confirmedWrites: 1,
          boundReads: 0,
          ordinaryExecutions: 0,
          dispatchResolverCalls: mode === 'bound-read' ? 1 : 0,
        })
        expect(facts.dispatches, mode).toBe(1)
        expect(facts.approvals, mode).toBe(1)
        expect(facts.terminals, mode).toBe(1)
        expect(facts.runStatus, mode).toBe('completed')
        expect(facts.calls, mode).toEqual([{ conclusion: 'succeeded' }])
        if (mode === 'explicit-operation-result') {
          expect(facts.dispatch, mode).toEqual({
            read_capability_ref: null,
            verification_revision: null,
            bound_read_target: null,
            max_attempts: 0,
            verification_deadline: null,
          })
        } else {
          expect(facts.dispatch, mode).toMatchObject({
            read_capability_ref: 'cap.orders.read',
            verification_revision: 'verify-1',
            bound_read_target: 'cap.orders.write',
            max_attempts: 3,
          })
          expect((facts.dispatch!.verification_deadline as number) - fixture.now).toBeGreaterThan(0)
        }
        continue
      }
      expect({ modelCalls, confirmedWrites, boundReads, ordinaryExecutions }, mode).toEqual({
        modelCalls: 1,
        confirmedWrites: 0,
        boundReads: 0,
        ordinaryExecutions: 0,
      })
      expect(facts.dispatches, mode).toBe(0)
      expect(facts.approvals, mode).toBe(1)
      expect(facts.approvalStatus, mode).toEqual({ status: 'approved' })
      expect(facts.calls, mode).toEqual([{ conclusion: null }])
      expect(facts.operations, mode).toEqual([{ status: 'ready', outcome_kind: null }])
      expect(facts.terminals, mode).toBe(0)
      expect(facts.rounds, mode).toBeGreaterThanOrEqual(1)
      expect(approvalDump(), mode).toBe(approvalBefore)
    }
  }, 180_000)

  it('14b consumes an explicitly approved operation result exactly once', async () => {
    const path = prepare('14b-v1-or')
    const fixture = makeHost()
    let modelCalls = 0
    let confirmedWrites = 0
    let boundReads = 0
    let ordinaryExecutions = 0
    const approvalDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    const createAssembly = () =>
      createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: approvalDefinitions,
          recoveryIntervalMs: 20,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              const hasToolResult = input.messages.some((raw) => {
                if (typeof raw !== 'object' || raw === null) return false
                const role = (raw as { role?: unknown }).role
                return role === 'toolResult' || role === 'tool'
              })
              if (!hasToolResult) return message([{ type: 'toolCall', id: 'call_v1', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
              return message([{ type: 'text', text: 'v1 done' }], 'stop')
            },
          },
          syntheticCapabilities: {
            async execute() {
              ordinaryExecutions += 1
              return { kind: 'succeeded', text: 'ordinary', isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                confirmedWrites += 1
                return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now, evidenceRef: 'ev-v1' }
              },
            },
            boundRead: {
              async readBound() {
                boundReads += 1
                throw new Error('operation-result plan must not read')
              },
            },
          },
        })
      )
    const readDb = <T>(query: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return query(db)
      } finally {
        db.close()
      }
    }
    const assembly = await createAssembly()
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'v1', routes: [{ path: '/orders' }] }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    let waitId: string | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      waitId = ((await response.json()) as { waits: Array<{ id: string; kind: string }> }).waits.find((wait) => wait.kind === 'approval')?.id
      return waitId !== undefined
    }, 10_000)
    const approve = await fetch(`${base}/runs/${runId}/waits/${waitId!}/decision`, { method: 'POST', headers, body: JSON.stringify({ decision: 'approve' }) })
    if (approve.status !== 200 && approve.status !== 201) throw new Error(`approve failed ${approve.status} ${await approve.text()}`)
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
    }, 15_000)
    expect({ modelCalls, confirmedWrites, boundReads, ordinaryExecutions }).toEqual({ modelCalls: 2, confirmedWrites: 1, boundReads: 0, ordinaryExecutions: 0 })
    const facts = () =>
      readDb((db) => ({
        rules: db
          .prepare(
            'SELECT input_revision, input_digest, capability_ref, capability_revision, binding_revision, rule_kind, read_capability_ref FROM runtime_lifecycle_evidence_rules WHERE run_id = ? ORDER BY input_revision'
          )
          .all(runId) as Array<Record<string, unknown>>,
        operationDigest: (db.prepare('SELECT args_digest FROM runtime_operations WHERE run_id = ?').get(runId) as { args_digest: string }).args_digest,
        approvals: db.prepare('SELECT * FROM runtime_lifecycle_approvals WHERE run_id = ? ORDER BY rowid').all(runId) as Array<Record<string, unknown>>,
        dispatches: db
          .prepare(
            'SELECT request_digest, input_revision, capability_revision, binding_revision, read_capability_ref, verification_revision, bound_read_target, max_attempts, verification_deadline FROM runtime_lifecycle_dispatches WHERE run_id = ?'
          )
          .all(runId) as Array<Record<string, unknown>>,
        dispatchCount: (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId) as { count: number }).count,
        terminalCount: (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count,
      }))
    const first = facts()
    expect(first.rules).toHaveLength(1)
    expect(first.rules[0]).toMatchObject({
      input_revision: 1,
      capability_ref: 'cap.orders.write',
      capability_revision: '1',
      binding_revision: 'binding-write',
      rule_kind: 'operation-result',
      read_capability_ref: null,
    })
    expect(first.operationDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(first.rules[0]!.input_digest).toBe(first.operationDigest)
    expect(first.approvals).toHaveLength(1)
    expect(first.approvals[0]!.input_digest).toBe(first.operationDigest)
    expect(first.dispatchCount).toBe(1)
    expect(first.dispatches[0]).toMatchObject({
      request_digest: first.operationDigest,
      input_revision: 1,
      capability_revision: '1',
      binding_revision: 'binding-write',
      read_capability_ref: null,
      verification_revision: null,
      bound_read_target: null,
      max_attempts: 0,
      verification_deadline: null,
    })
    expect(first.terminalCount).toBe(1)
    await assembly.close()
    assemblies.splice(assemblies.indexOf(assembly), 1)
    const reopened = await createAssembly()
    assemblies.push(reopened)
    const base2 = await listen(reopened)
    const replay = await fetch(`${base2}/runs/${runId}/waits/${waitId!}/decision`, { method: 'POST', headers, body: JSON.stringify({ decision: 'approve' }) })
    expect(replay.status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect({ modelCalls, confirmedWrites, boundReads, ordinaryExecutions }).toEqual({ modelCalls: 2, confirmedWrites: 1, boundReads: 0, ordinaryExecutions: 0 })
    const after = facts()
    expect(after.approvals).toEqual(first.approvals)
    expect(after.dispatchCount).toBe(1)
    expect(after.dispatches).toEqual(first.dispatches)
    expect(after.rules).toEqual(first.rules)
  }, 60_000)

  it('14b consumes an unchanged bound-read rule exactly once', async () => {
    const scenarios = ['result-confirmed', 'response-lost'] as const
    for (const scenario of scenarios) {
      const path = prepare(`14b-v2-${scenario}`)
      const fixture = makeHost()
      const readDb = <T>(query: (db: DatabaseSync) => T): T => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return query(db)
        } finally {
          db.close()
        }
      }
      let modelCalls = 0
      let confirmedWrites = 0
      let boundReads = 0
      let ordinaryExecutions = 0
      let overlayToolCallId: string | undefined
      let overlayToolText: string | undefined
      let overlayToolIsError: boolean | undefined
      const approvalDefinitions: readonly LifecycleToolDefinition[] = [
        {
          toolName: 'orders.write',
          toolKind: 'business.command',
          riskLevel: 'R2',
          capabilityRef: 'cap.orders.write',
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
          confirmation: true,
        },
      ]
      const assemblyOptions = options(path, fixture, {
        definitions: approvalDefinitions,
        recoveryIntervalMs: 20,
        capabilityContracts: [
          {
            capabilityRef: 'cap.orders.write',
            capabilityRevision: '1',
            bindingRevision: 'binding-write',
            evidenceRule: { kind: 'bound-read', readCapabilityRef: 'cap.orders.read' as never },
          },
        ],
        syntheticModel: {
          model,
          respond(input) {
            modelCalls += 1
            const toolResult = input.messages.find((raw) => {
              if (typeof raw !== 'object' || raw === null) return false
              const role = (raw as { role?: unknown }).role
              return role === 'toolResult' || role === 'tool'
            }) as
              | { readonly toolCallId?: string; readonly isError?: boolean; readonly content?: readonly { readonly type?: string; readonly text?: string }[] }
              | undefined
            const hasToolResult = toolResult !== undefined
            if (!hasToolResult) return message([{ type: 'toolCall', id: 'call_v2', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
            overlayToolCallId = toolResult.toolCallId
            overlayToolIsError = toolResult.isError
            overlayToolText = toolResult.content?.find((item) => item.type === 'text')?.text
            return message([{ type: 'text', text: 'v2 done' }], 'stop')
          },
        },
        syntheticCapabilities: {
          async execute() {
            ordinaryExecutions += 1
            return { kind: 'succeeded', text: 'ordinary', isError: false, truncated: false }
          },
        },
        syntheticOutbound: {
          confirmedWrite: {
            async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
              confirmedWrites += 1
              if (scenario === 'response-lost') throw new Error('lost synthetic response')
              return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now, evidenceRef: 'ev-v2' }
            },
          },
          boundRead: {
            async readBound(request: {
              readonly payloadDigest: string
              readonly originalOperationId: string
              readonly readCapabilityRef: string
              readonly permission: { readonly attemptId: string; readonly dispatchId: string; readonly target: string }
            }) {
              boundReads += 1
              return {
                requestDigest: request.payloadDigest,
                attemptId: request.permission.attemptId,
                receivedAt: fixture.now,
                responseDigest: 'd'.repeat(64),
                evidenceRef: 'ev-bound-v2',
                attribution: {
                  operationId: request.originalOperationId,
                  dispatchId: request.permission.dispatchId,
                  target: request.permission.target,
                  requestDigest: request.payloadDigest,
                  serialNumber: 'sn-bound-after',
                  priorSerialNumber: 'sn-bound-before',
                },
              }
            },
          },
        },
      })
      const assembly = await createLifecycleGovernanceAssembly(assemblyOptions)
      assemblies.push(assembly)
      const base = await listen(assembly)
      const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: `v2 ${scenario}`, routes: [{ path: '/orders' }] }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      let waitId: string | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        waitId = ((await response.json()) as { waits: Array<{ id: string; kind: string }> }).waits.find((wait) => wait.kind === 'approval')?.id
        return waitId !== undefined
      }, 10_000)
      const approve = await fetch(`${base}/runs/${runId}/waits/${waitId!}/decision`, { method: 'POST', headers, body: JSON.stringify({ decision: 'approve' }) })
      if (approve.status !== 200 && approve.status !== 201) throw new Error(`approve failed ${approve.status} ${await approve.text()}`)
      await waitFor(
        async () =>
          readDb((db) => {
            const call = db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ?').get(runId) as { conclusion: string | null } | undefined
            if (call?.conclusion !== 'succeeded') return false
            if (scenario === 'result-confirmed') return true
            return (
              (
                db
                  .prepare(
                    'SELECT COUNT(*) AS count FROM runtime_lifecycle_verifications v JOIN runtime_lifecycle_dispatches d ON d.dispatch_id = v.dispatch_id WHERE d.run_id = ? AND v.conclusion IS NOT NULL'
                  )
                  .get(runId) as { count: number }
              ).count >= 1
            )
          }),
        25_000
      )
      const observeTerminalBounded = async (): Promise<void> => {
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline) {
          let settled: boolean
          try {
            settled = readDb(
              (db) => (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count >= 1
            )
          } catch {
            settled = false
          }
          if (settled) return
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }
      await observeTerminalBounded()
      expect(modelCalls, scenario).toBe(2)
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const dispatch = db
          .prepare(
            'SELECT consumed_at, verification_deadline, max_attempts, verification_revision, bound_read_target, read_capability_ref, request_digest, binding_revision FROM runtime_lifecycle_dispatches WHERE run_id = ?'
          )
          .get(runId) as {
          consumed_at: number
          verification_deadline: number
          max_attempts: number
          verification_revision: string
          bound_read_target: string
          read_capability_ref: string
          request_digest: string
          binding_revision: string
        }
        const rules = db
          .prepare('SELECT rule_kind, read_capability_ref, binding_revision, input_digest FROM runtime_lifecycle_evidence_rules WHERE run_id = ?')
          .all(runId) as Array<{
          rule_kind: string
          read_capability_ref: string
          binding_revision: string
          input_digest: string
        }>
        const approvals = db
          .prepare('SELECT target, input_digest, capability_revision, binding_revision FROM runtime_lifecycle_approvals WHERE run_id = ?')
          .all(runId) as Array<{
          target: string
          input_digest: string
          capability_revision: string
          binding_revision: string
        }>
        const verifications = db.prepare('SELECT conclusion FROM runtime_lifecycle_verifications').all() as Array<{ conclusion: string }>
        const dispatchCount = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId) as { count: number }).count
        const terminalCount = (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count
        expect(rules, scenario).toEqual([
          { rule_kind: 'bound-read', read_capability_ref: 'cap.orders.read', binding_revision: 'binding-write', input_digest: dispatch.request_digest },
        ])
        expect(approvals, scenario).toEqual([
          { target: dispatch.bound_read_target, input_digest: dispatch.request_digest, capability_revision: '1', binding_revision: 'binding-write' },
        ])
        expect(dispatchCount, scenario).toBe(1)
        expect(terminalCount, scenario).toBe(1)
        expect(dispatch, scenario).toMatchObject({
          max_attempts: 3,
          verification_revision: 'binding-write',
          bound_read_target: 'cap.orders.write',
          read_capability_ref: 'cap.orders.read',
          binding_revision: 'binding-write',
        })
        expect(dispatch.verification_deadline - dispatch.consumed_at, scenario).toBe(300_000)
        const ownerRow = db.prepare('SELECT owner_instance FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId) as {
          owner_instance: string | null
        }
        expect(ownerRow.owner_instance, scenario).toBeNull()
        const entries = db
          .prepare(
            'SELECT seq, kind, tool_operation_id, tool_code, tool_status, tool_text, tool_is_error, assistant_text, assistant_tool_calls FROM runtime_session_entries WHERE run_id = ? ORDER BY seq'
          )
          .all(runId) as Array<{
          seq: number
          kind: string
          tool_operation_id: string | null
          tool_code: string | null
          tool_status: string | null
          tool_text: string | null
          tool_is_error: number | null
          assistant_text: string | null
          assistant_tool_calls: string | null
        }>
        expect(
          entries.map((entry) => entry.kind),
          scenario
        ).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
        const assistantCalls = JSON.parse(entries[1]!.assistant_tool_calls ?? 'null') as Array<{ toolCallId: string; operationId: string }>
        expect(assistantCalls, scenario).toHaveLength(1)
        expect(entries[2], scenario).toMatchObject({
          tool_operation_id: assistantCalls[0]!.operationId,
          ...(scenario === 'result-confirmed'
            ? { tool_code: null, tool_status: 'succeeded', tool_text: '操作完成。', tool_is_error: 0 }
            : { tool_code: 'OPERATION_OUTCOME_UNKNOWN', tool_status: 'failed', tool_text: '操作结果不明。', tool_is_error: 1 }),
        })
        expect(overlayToolCallId, scenario).toBe(assistantCalls[0]!.toolCallId)
        expect(overlayToolText, scenario).toBe(scenario === 'result-confirmed' ? '操作完成。' : '原工具响应未能确认。后续绑定读核验确认操作成功。')
        expect(overlayToolIsError, scenario).toBe(false)
        expect(entries[3]!.assistant_text, scenario).toBe('v2 done')
        const eventCountBefore = (db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId) as { count: number }).count
        await new Promise((resolve) => setTimeout(resolve, 120))
        expect(modelCalls, scenario).toBe(2)
        expect((db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId) as { count: number }).count, scenario).toBe(
          eventCountBefore
        )
        if (scenario === 'result-confirmed') {
          expect({ confirmedWrites, boundReads, ordinaryExecutions }, scenario).toEqual({
            confirmedWrites: 1,
            boundReads: 0,
            ordinaryExecutions: 0,
          })
          expect(verifications, scenario).toEqual([])
        } else {
          expect(confirmedWrites, scenario).toBe(1)
          expect(boundReads, scenario).toBe(1)
          expect(ordinaryExecutions, scenario).toBe(0)
          expect(verifications, scenario).toEqual([{ conclusion: 'succeeded' }])
          const runRow = db.prepare('SELECT status, answer FROM runtime_runs WHERE id = ?').get(runId) as { status: string; answer: string | null }
          expect(runRow, scenario).toEqual({ status: 'completed', answer: 'v2 done' })
          const finishedCount = (
            db.prepare("SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId) as { count: number }
          ).count
          expect(finishedCount, scenario).toBe(1)
          const terminalRow = db.prepare('SELECT outcome FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { outcome: string }
          expect(terminalRow, scenario).toEqual({ outcome: 'completed' })
        }
      } finally {
        db.close()
      }
      const index = assemblies.indexOf(assembly)
      await assembly.close()
      if (index >= 0) assemblies.splice(index, 1)
      const eventsBeforeReopen = readDb(
        (db) => (db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId) as { count: number }).count
      )
      const reopened = await createLifecycleGovernanceAssembly(assemblyOptions)
      assemblies.push(reopened)
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(modelCalls, scenario).toBe(2)
      expect(
        readDb((db) => (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count),
        scenario
      ).toBe(1)
      expect(
        readDb((db) => (db.prepare('SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ?').get(runId) as { count: number }).count),
        scenario
      ).toBe(eventsBeforeReopen)
    }
  }, 120_000)

  it('14b denies same-key evidence-rule downgrade or read capability drift after approval and reopen', async () => {
    const variants = ['bound-read-to-operation-result', 'read-capability-drift', 'operation-result-to-bound-read'] as const
    for (const variant of variants) {
      const path = prepare(`14b-v3-${variant}`)
      const fixture = makeHost()
      let modelCalls = 0
      let confirmedWrites = 0
      let boundReads = 0
      let ordinaryExecutions = 0
      let dispatchResolverCalls = 0
      const originalRule =
        variant === 'operation-result-to-bound-read'
          ? ({ kind: 'operation-result' as const } as const)
          : ({ kind: 'bound-read' as const, readCapabilityRef: 'cap.orders.read' as const } as const)
      const driftRule =
        variant === 'bound-read-to-operation-result'
          ? ({ kind: 'operation-result' as const } as const)
          : variant === 'read-capability-drift'
            ? ({ kind: 'bound-read' as const, readCapabilityRef: 'cap.orders.read2' as const } as const)
            : ({ kind: 'bound-read' as const, readCapabilityRef: 'cap.orders.read' as const } as const)
      const approvalDefinitions: readonly LifecycleToolDefinition[] = [
        {
          toolName: 'orders.write',
          toolKind: 'business.command',
          riskLevel: 'R2',
          capabilityRef: 'cap.orders.write',
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-write',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
          confirmation: true,
        },
      ]
      const resolver = {
        async resolve(request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string; readonly mode: string }) {
          if (request.mode === 'dispatch') dispatchResolverCalls += 1
          const rule = request.mode === 'dispatch' ? driftRule : originalRule
          return {
            outcome: 'resolved' as const,
            value: {
              capabilityRef: request.capabilityRef,
              revision: request.capabilityRevision,
              preparableFields: ['arguments'],
              confirmationRequired: false,
              requestMapping: { bindingRevision: 'binding-write', normalizedInputDigest: request.inputDigest },
              evidenceRule: rule,
            } as never,
          }
        },
      }
      const createAssembly = () =>
        createLifecycleGovernanceAssembly(
          options(path, fixture, {
            definitions: approvalDefinitions,
            resolver: resolver as never,
            recoveryIntervalMs: 15,
            syntheticModel: {
              model,
              respond(input) {
                modelCalls += 1
                const hasToolResult = input.messages.some((raw) => {
                  if (typeof raw !== 'object' || raw === null) return false
                  const role = (raw as { role?: unknown }).role
                  return role === 'toolResult' || role === 'tool'
                })
                if (!hasToolResult) return message([{ type: 'toolCall', id: 'call_v3', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
                return message([{ type: 'text', text: 'v3 done' }], 'stop')
              },
            },
            syntheticCapabilities: {
              async execute() {
                ordinaryExecutions += 1
                return { kind: 'succeeded', text: 'ordinary', isError: false, truncated: false }
              },
            },
            syntheticOutbound: {
              confirmedWrite: {
                async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                  confirmedWrites += 1
                  return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now, evidenceRef: 'ev-v3' }
                },
              },
              boundRead: {
                async readBound() {
                  boundReads += 1
                  throw new Error('drift must not read')
                },
              },
            },
          })
        )
      const readDb = <T>(query: (db: DatabaseSync) => T): T => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return query(db)
        } finally {
          db.close()
        }
      }
      const approvalDump = (runId: string): string =>
        JSON.stringify(
          readDb((db) => db.prepare('SELECT * FROM runtime_lifecycle_approvals WHERE run_id = ? ORDER BY rowid').all(runId)),
          (_key, value) => (typeof value === 'bigint' ? Number(value) : value)
        )
      const assembly = await createAssembly()
      assemblies.push(assembly)
      const base = await listen(assembly)
      const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: `v3 ${variant}`, routes: [{ path: '/orders' }] }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      let waitId: string | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        waitId = ((await response.json()) as { waits: Array<{ id: string; kind: string }> }).waits.find((wait) => wait.kind === 'approval')?.id
        return waitId !== undefined
      }, 10_000)
      const approve = await fetch(`${base}/runs/${runId}/waits/${waitId!}/decision`, { method: 'POST', headers, body: JSON.stringify({ decision: 'approve' }) })
      if (approve.status !== 200 && approve.status !== 201) throw new Error(`approve failed ${approve.status} ${await approve.text()}`)
      await waitFor(
        async () =>
          readDb(
            (db) =>
              (
                db
                  .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? AND pending_step = 'operation.execute'")
                  .get(runId) as { count: number }
              ).count >= 1
          ),
        15_000
      )
      await new Promise((resolve) => setTimeout(resolve, 120))
      const approvalBefore = approvalDump(runId)
      const facts = (runId: string) =>
        readDb((db) => ({
          dispatches: (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId) as { count: number }).count,
          approvals: (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals WHERE run_id = ?').get(runId) as { count: number }).count,
          approvalStatus: (db.prepare('SELECT status FROM runtime_waits WHERE id = ?').get(waitId!) as { status: string }).status,
          calls: db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId),
          operations: db.prepare('SELECT status, outcome_kind FROM runtime_operations WHERE run_id = ? ORDER BY rowid').all(runId),
          terminals: (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count,
          rules: db
            .prepare('SELECT input_revision, rule_kind, read_capability_ref FROM runtime_lifecycle_evidence_rules WHERE run_id = ? ORDER BY input_revision')
            .all(runId),
          rounds: (
            db
              .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? AND pending_step = 'operation.execute'")
              .get(runId) as { count: number }
          ).count,
        }))
      expect({ modelCalls, confirmedWrites, boundReads, ordinaryExecutions, dispatchResolverCalls }, variant).toEqual({
        modelCalls: 1,
        confirmedWrites: 0,
        boundReads: 0,
        ordinaryExecutions: 0,
        dispatchResolverCalls: 1,
      })
      const beforeReopen = facts(runId)
      expect(beforeReopen.dispatches, variant).toBe(0)
      expect(beforeReopen.approvals, variant).toBe(1)
      expect(beforeReopen.approvalStatus, variant).toBe('approved')
      expect(beforeReopen.calls, variant).toEqual([{ conclusion: null }])
      expect(beforeReopen.operations, variant).toEqual([{ status: 'ready', outcome_kind: null }])
      expect(beforeReopen.terminals, variant).toBe(0)
      expect(beforeReopen.rules, variant).toEqual([
        {
          input_revision: 1,
          rule_kind: originalRule.kind,
          read_capability_ref: originalRule.kind === 'bound-read' ? originalRule.readCapabilityRef : null,
        },
      ])
      await assembly.close()
      assemblies.splice(assemblies.indexOf(assembly), 1)

      const reopened = await createAssembly()
      assemblies.push(reopened)
      const round = readDb(
        (db) =>
          db
            .prepare(
              "SELECT round_id, revision, deadline FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? AND status <> 'closed' ORDER BY revision DESC LIMIT 1"
            )
            .get(runId) as { round_id: string; revision: number; deadline: number }
      )
      expect(round.round_id, variant).toBeTruthy()
      const contextRef = reopened.mintResumeContext({
        scope: { subjectId: 'actor_a' as never, domainId: 'domain_a' as never },
        runId: runId as never,
        roundId: round.round_id,
        requestRevision: round.revision,
        validUntil: round.deadline,
      })
      expect(contextRef, variant).toBeTruthy()
      const resumed = await reopened.resumeAuthorization(
        { scope: { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }, authorizationRef: 'private_v3' as never, isCurrent: () => true },
        { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: `resume-v3-${variant}` as never }
      )
      expect(resumed.kind, variant).toBe('ok')
      await waitFor(async () => dispatchResolverCalls >= 2, 15_000)
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect({ confirmedWrites, boundReads, ordinaryExecutions }, variant).toEqual({ confirmedWrites: 0, boundReads: 0, ordinaryExecutions: 0 })
      const afterReopen = facts(runId)
      expect(afterReopen.dispatches, variant).toBe(0)
      expect(afterReopen.approvals, variant).toBe(1)
      expect(afterReopen.calls, variant).toEqual([{ conclusion: null }])
      expect(afterReopen.operations, variant).toEqual([{ status: 'ready', outcome_kind: null }])
      expect(afterReopen.terminals, variant).toBe(0)
      expect(afterReopen.rules, variant).toEqual(beforeReopen.rules)
      expect(approvalDump(runId), variant).toBe(approvalBefore)
    }
  }, 180_000)

  it('14b refuses malformed resolver outputs during normal approval and approved-state recovery', async () => {
    const path = prepare('14b-v4-malformed')
    const fixture = makeHost()
    let modelCalls = 0
    let confirmedWrites = 0
    let boundReads = 0
    let ordinaryExecutions = 0
    let dispatchResolverCalls = 0
    let dispatchOutput: unknown = { outcome: 'resolved', value: undefined }
    const approvalDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    const resolver = {
      async resolve(request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string; readonly mode: string }) {
        if (request.mode === 'dispatch') {
          dispatchResolverCalls += 1
          return dispatchOutput as never
        }
        return {
          outcome: 'resolved' as const,
          value: {
            capabilityRef: request.capabilityRef,
            revision: request.capabilityRevision,
            preparableFields: ['arguments'],
            confirmationRequired: false,
            requestMapping: { bindingRevision: 'binding-write', normalizedInputDigest: request.inputDigest },
            evidenceRule: { kind: 'operation-result' as const },
          },
        }
      },
    }
    const createAssembly = () =>
      createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: approvalDefinitions,
          resolver: resolver as never,
          recoveryIntervalMs: 15,
          syntheticModel: {
            model,
            respond(input) {
              modelCalls += 1
              const hasToolResult = input.messages.some((raw) => {
                if (typeof raw !== 'object' || raw === null) return false
                const role = (raw as { role?: unknown }).role
                return role === 'toolResult' || role === 'tool'
              })
              if (!hasToolResult) return message([{ type: 'toolCall', id: 'call_v4', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
              return message([{ type: 'text', text: 'v4 done' }], 'stop')
            },
          },
          syntheticCapabilities: {
            async execute() {
              ordinaryExecutions += 1
              return { kind: 'succeeded', text: 'ordinary', isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                confirmedWrites += 1
                return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now, evidenceRef: 'ev-v4' }
              },
            },
            boundRead: {
              async readBound() {
                boundReads += 1
                throw new Error('malformed dispatch must not read')
              },
            },
          },
        })
      )
    const readDb = <T>(query: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return query(db)
      } finally {
        db.close()
      }
    }
    const approvalDump = (runId: string): string =>
      JSON.stringify(
        readDb((db) => db.prepare('SELECT * FROM runtime_lifecycle_approvals WHERE run_id = ? ORDER BY rowid').all(runId)),
        (_key, value) => (typeof value === 'bigint' ? Number(value) : value)
      )
    const assembly = await createAssembly()
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'v4', routes: [{ path: '/orders' }] }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    let waitId: string | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      waitId = ((await response.json()) as { waits: Array<{ id: string; kind: string }> }).waits.find((wait) => wait.kind === 'approval')?.id
      return waitId !== undefined
    }, 10_000)
    const approve = await fetch(`${base}/runs/${runId}/waits/${waitId!}/decision`, { method: 'POST', headers, body: JSON.stringify({ decision: 'approve' }) })
    if (approve.status !== 200 && approve.status !== 201) throw new Error(`approve failed ${approve.status} ${await approve.text()}`)
    await waitFor(
      async () =>
        readDb(
          (db) =>
            (
              db
                .prepare("SELECT COUNT(*) AS count FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? AND pending_step = 'operation.execute'")
                .get(runId) as { count: number }
            ).count >= 1
        ),
      15_000
    )
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect({ modelCalls, confirmedWrites, boundReads, ordinaryExecutions, dispatchResolverCalls }).toEqual({
      modelCalls: 1,
      confirmedWrites: 0,
      boundReads: 0,
      ordinaryExecutions: 0,
      dispatchResolverCalls: 1,
    })
    const approvalBefore = approvalDump(runId)
    await assembly.close()
    assemblies.splice(assemblies.indexOf(assembly), 1)

    dispatchOutput = { outcome: 'resolved', value: { capabilityRef: 'cap.orders.write', evidenceRule: { kind: 'bound-read' } } }
    const reopened = await createAssembly()
    assemblies.push(reopened)
    const round = readDb(
      (db) =>
        db
          .prepare(
            "SELECT round_id, revision, deadline FROM runtime_lifecycle_authorization_rounds WHERE run_id = ? AND status <> 'closed' ORDER BY revision DESC LIMIT 1"
          )
          .get(runId) as { round_id: string; revision: number; deadline: number }
    )
    reopened.mintResumeContext({
      scope: { subjectId: 'actor_a' as never, domainId: 'domain_a' as never },
      runId: runId as never,
      roundId: round.round_id,
      requestRevision: round.revision,
      validUntil: round.deadline,
    })
    const resumed = await reopened.resumeAuthorization(
      { scope: { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }, authorizationRef: 'private_v4' as never, isCurrent: () => true },
      { runId: runId as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'resume-v4' as never }
    )
    expect(resumed.kind).toBe('ok')
    await waitFor(async () => dispatchResolverCalls >= 2, 15_000)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect({ modelCalls, confirmedWrites, boundReads, ordinaryExecutions }).toEqual({
      modelCalls: 1,
      confirmedWrites: 0,
      boundReads: 0,
      ordinaryExecutions: 0,
    })
    const afterReopen = readDb((db) => ({
      dispatches: (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_dispatches WHERE run_id = ?').get(runId) as { count: number }).count,
      approvals: (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_approvals WHERE run_id = ?').get(runId) as { count: number }).count,
      calls: db.prepare('SELECT conclusion FROM runtime_lifecycle_calls WHERE run_id = ? ORDER BY ordinal').all(runId),
      terminals: (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count,
    }))
    expect(afterReopen).toEqual({ dispatches: 0, approvals: 1, calls: [{ conclusion: null }], terminals: 0 })
    expect(approvalDump(runId)).toBe(approvalBefore)
  }, 90_000)

  it('14b requires both wait proofs and exact supplement bytes on the first real submission', async () => {
    const runScenario = async (mode: 'ok' | 'denied-wait' | 'expired-proof') => {
      const path = prepare(`14b-v6-${mode}`)
      const fixture = makeHost()
      let resolverPreparation = 0
      const resolver = {
        async resolve(request: { readonly capabilityRef: string; readonly capabilityRevision: string; readonly inputDigest: string; readonly mode: string }) {
          resolverPreparation += 1
          if (mode === 'expired-proof' && request.mode === 'preparation' && resolverPreparation >= 2) fixture.now += 120_000
          return {
            outcome: 'resolved' as const,
            value: {
              capabilityRef: request.capabilityRef,
              revision: request.capabilityRevision,
              preparableFields: ['arguments'],
              confirmationRequired: false,
              requestMapping: { bindingRevision: 'binding-form', normalizedInputDigest: request.inputDigest },
              evidenceRule: { kind: 'operation-result' as const },
            },
          }
        },
      }
      const formDefinitions: readonly LifecycleToolDefinition[] = [
        {
          toolName: 'orders.form',
          toolKind: 'business.query',
          riskLevel: 'R1',
          capabilityRef: 'cap.form',
          capabilityRevision: '1' as never,
          bindingRevision: 'binding-form',
          parameters: {
            type: 'object',
            properties: { id: { type: 'string' }, note: { type: 'string' }, reason: { type: 'string' } },
            required: ['id'],
            additionalProperties: true,
          },
          inputFields: ['note', 'reason'],
        },
      ]
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: formDefinitions,
          resolver: resolver as never,
          recoveryIntervalMs: 20,
          syntheticCapabilities: {
            async execute() {
              return { kind: 'succeeded', text: 'form input applied', isError: false, truncated: false }
            },
          },
          syntheticModel: {
            model,
            respond(input) {
              const hasToolResult = input.messages.some((raw) => {
                if (typeof raw !== 'object' || raw === null) return false
                const role = (raw as { role?: unknown }).role
                return role === 'toolResult' || role === 'tool'
              })
              if (!hasToolResult) return message([{ type: 'toolCall', id: 'call_form', name: 'orders.form', arguments: { id: '7', note: 'old' } }], 'toolUse')
              return message([{ type: 'text', text: 'v6 done' }], 'stop')
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: `v6 ${mode}`, routes: [{ path: '/orders' }] }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
      const { runId } = (await created.json()) as { runId: string }
      let waitId: string | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
        if (response.status !== 200) return false
        waitId = ((await response.json()) as { waits: Array<{ id: string; kind: string }> }).waits.find((wait) => wait.kind === 'input')?.id
        return waitId !== undefined
      }, 10_000)
      const reads = () => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          const count = (sql: string): number => (db.prepare(sql).get(runId) as { count: number }).count
          return {
            rules: db
              .prepare(
                'SELECT input_revision, input_digest, rule_kind, read_capability_ref FROM runtime_lifecycle_evidence_rules WHERE run_id = ? ORDER BY input_revision'
              )
              .all(runId) as Array<Record<string, unknown>>,
            submissions: count('SELECT COUNT(*) AS count FROM runtime_input_submissions WHERE run_id = ?'),
            operation: db.prepare('SELECT input_version, args_digest, execution_args FROM runtime_operations WHERE run_id = ?').get(runId) as {
              input_version: number
              args_digest: string
              execution_args: string
            },
            waitStatus: (db.prepare('SELECT status FROM runtime_waits WHERE id = ?').get(waitId!) as { status: string }).status,
            terminals: count('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?'),
          }
        } finally {
          db.close()
        }
      }
      const before = reads()
      const proofCallsBefore = fixture.calls.length
      if (mode === 'denied-wait') fixture.setAuthorityPolicy((request) => (request.action === 'wait.input' ? 'denied' : undefined))
      const submitted = await fetch(`${base}/runs/${runId}/waits/${waitId!}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': `v6-${mode}` },
        body: JSON.stringify({ inputVersion: 1, values: { note: '汉字', reason: 'A"B' } }),
      })
      const proofActions = fixture.calls.slice(proofCallsBefore).map((call) => call.action)
      if (mode === 'ok') {
        expect(submitted.status).toBe(201)
        const submitBody = (await submitted.json()) as { inputVersion: number; operationStatus: string }
        expect(submitBody.inputVersion).toBe(2)
        const mergedJson = '{"id":"7","note":"汉字","_action":"orders.form","_target":"cap.form","reason":"A\\"B"}'
        expect(proofActions).toEqual(expect.arrayContaining(['run.wait-target.inspect', 'wait.input']))
        expect(proofActions.indexOf('run.wait-target.inspect')).toBeLessThan(proofActions.indexOf('wait.input'))
        const after = reads()
        const mergedDigest = createHash('sha256').update(mergedJson, 'utf8').digest('hex')
        expect(after.operation).toEqual({ input_version: 2, args_digest: mergedDigest, execution_args: mergedJson })
        expect(after.rules).toEqual([
          { input_revision: 1, input_digest: before.operation.args_digest, rule_kind: 'operation-result', read_capability_ref: null },
          { input_revision: 2, input_digest: mergedDigest, rule_kind: 'operation-result', read_capability_ref: null },
        ])
        expect(after.submissions).toBe(1)
        expect(after.waitStatus).toBe('submitted')
        await waitFor(async () => reads().terminals === 1, 15_000)
        const beforeReplayCount = resolverPreparation
        const replay = await fetch(`${base}/runs/${runId}/waits/${waitId!}/input`, {
          method: 'POST',
          headers: { ...headers, 'idempotency-key': `v6-${mode}` },
          body: JSON.stringify({ inputVersion: 1, values: { note: '汉字', reason: 'A"B' } }),
        })
        expect(replay.status).toBe(200)
        expect(resolverPreparation).toBe(beforeReplayCount)
        expect(reads().rules).toEqual(after.rules)
        expect(reads().submissions).toBe(1)
      } else if (mode === 'denied-wait') {
        expect(submitted.status).toBe(200)
        const after = reads()
        expect(after.rules).toEqual(before.rules)
        expect(after.submissions).toBe(0)
        expect(after.operation).toEqual(before.operation)
        expect(after.waitStatus).toBe('open')
      } else {
        expect(submitted.status).toBe(200)
        const after = reads()
        expect(after.rules).toEqual(before.rules)
        expect(after.submissions).toBe(0)
        expect(after.operation).toEqual(before.operation)
        expect(after.waitStatus).toBe('open')
      }
      await assembly.close()
      assemblies.splice(assemblies.indexOf(assembly), 1)
    }
    await runScenario('ok')
    await runScenario('denied-wait')
    await runScenario('expired-proof')
  }, 120_000)

  it('14b reopens a second batch at revision one after the first operation was supplemented', async () => {
    const path = prepare('14b-v10a')
    const fixture = makeHost()
    let modelCalls = 0
    let confirmedWrites = 0
    let ordinaryExecutions = 0
    const planDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.form',
        toolKind: 'business.query',
        riskLevel: 'R1',
        capabilityRef: 'cap.orders.read',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-1',
        parameters: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } }, required: ['id'], additionalProperties: true },
        inputFields: ['name'],
      },
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    const respond = (input: { readonly messages: readonly unknown[] }) => {
      modelCalls += 1
      const toolResults = input.messages.filter((raw) => {
        if (typeof raw !== 'object' || raw === null) return false
        const role = (raw as { role?: unknown }).role
        return role === 'toolResult' || role === 'tool'
      }).length
      if (toolResults === 0) return message([{ type: 'toolCall', id: 'call_first', name: 'orders.form', arguments: { id: '1' } }], 'toolUse')
      if (toolResults === 1) return message([{ type: 'toolCall', id: 'call_second', name: 'orders.write', arguments: { id: '7' } }], 'toolUse')
      return message([{ type: 'text', text: 'v10a done' }], 'stop')
    }
    const createAssembly = () =>
      createLifecycleGovernanceAssembly(
        options(path, fixture, {
          definitions: planDefinitions,
          recoveryIntervalMs: 20,
          syntheticModel: { model, respond },
          syntheticCapabilities: {
            async execute() {
              ordinaryExecutions += 1
              return { kind: 'succeeded', text: 'supplemented read', isError: false, truncated: false }
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
                confirmedWrites += 1
                return { requestDigest: request.payloadDigest, attemptId: request.permission.attemptId, receivedAt: fixture.now, evidenceRef: 'ev-v10a' }
              },
            },
          },
        })
      )
    const readDb = <T>(query: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return query(db)
      } finally {
        db.close()
      }
    }
    const assembly = await createAssembly()
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'v10a', routes: [{ path: '/orders' }] }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId } = (await created.json()) as { runId: string }
    let inputWaitId: string | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      inputWaitId = ((await response.json()) as { waits: Array<{ id: string; kind: string }> }).waits.find((wait) => wait.kind === 'input')?.id
      return inputWaitId !== undefined
    }, 10_000)
    const submitted = await fetch(`${base}/runs/${runId}/waits/${inputWaitId!}/input`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'v10a-submit' },
      body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
    })
    expect(submitted.status).toBe(201)
    let approvalWaitId: string | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/waits`, { headers })
      if (response.status !== 200) return false
      approvalWaitId = ((await response.json()) as { waits: Array<{ id: string; kind: string }> }).waits.find((wait) => wait.kind === 'approval')?.id
      return approvalWaitId !== undefined
    }, 15_000)
    const firstFacts = readDb((db) => ({
      operations: db.prepare('SELECT id, input_version FROM runtime_operations WHERE run_id = ? ORDER BY rowid').all(runId) as Array<{
        id: string
        input_version: number
      }>,
      rules: db
        .prepare('SELECT operation_id, input_revision, rule_kind FROM runtime_lifecycle_evidence_rules WHERE run_id = ? ORDER BY operation_id, input_revision')
        .all(runId) as Array<{ operation_id: string; input_revision: number; rule_kind: string }>,
      submissions: (db.prepare('SELECT COUNT(*) AS count FROM runtime_input_submissions WHERE run_id = ?').get(runId) as { count: number }).count,
      waits: db.prepare('SELECT id, kind, input_version FROM runtime_waits WHERE run_id = ? ORDER BY created_at').all(runId) as Array<{
        id: string
        kind: string
        input_version: number
      }>,
    }))
    const firstOp = firstFacts.operations.find((operation) => operation.input_version === 2)
    expect(firstOp).toBeTruthy()
    const firstOpId = firstOp!.id
    const secondOp = firstFacts.operations.find((operation) => operation.id !== firstOpId)
    expect(secondOp).toBeTruthy()
    expect(secondOp!.input_version).toBe(1)
    expect(firstFacts.rules.filter((rule) => rule.operation_id === firstOpId)).toEqual([
      { operation_id: firstOpId, input_revision: 1, rule_kind: 'operation-result' },
      { operation_id: firstOpId, input_revision: 2, rule_kind: 'operation-result' },
    ])
    expect(firstFacts.rules.filter((rule) => rule.operation_id === secondOp!.id)).toEqual([
      { operation_id: secondOp!.id, input_revision: 1, rule_kind: 'operation-result' },
    ])
    expect(firstFacts.submissions).toBe(1)
    expect(firstFacts.waits.find((wait) => wait.id === approvalWaitId)).toMatchObject({ kind: 'approval', input_version: 1 })
    await assembly.close()
    assemblies.splice(assemblies.indexOf(assembly), 1)

    const reopened = await createAssembly()
    assemblies.push(reopened)
    const base2 = await listen(reopened)
    const approve = await fetch(`${base2}/runs/${runId}/waits/${approvalWaitId!}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve' }),
    })
    if (approve.status !== 200 && approve.status !== 201) throw new Error(`approve failed ${approve.status} ${await approve.text()}`)
    await waitFor(async () => {
      const response = await fetch(`${base2}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
    }, 20_000)
    expect({ confirmedWrites, ordinaryExecutions }).toEqual({ confirmedWrites: 1, ordinaryExecutions: 1 })
    const finalFacts = readDb((db) => ({
      dispatches: db.prepare('SELECT operation_id, input_revision FROM runtime_lifecycle_dispatches WHERE run_id = ?').all(runId),
      rules: db
        .prepare('SELECT operation_id, input_revision, rule_kind FROM runtime_lifecycle_evidence_rules WHERE run_id = ? ORDER BY operation_id, input_revision')
        .all(runId),
      submissions: (db.prepare('SELECT COUNT(*) AS count FROM runtime_input_submissions WHERE run_id = ?').get(runId) as { count: number }).count,
      terminals: (db.prepare('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId) as { count: number }).count,
    }))
    expect(finalFacts.dispatches).toEqual([{ operation_id: secondOp!.id, input_revision: 1 }])
    expect(finalFacts.rules).toEqual(firstFacts.rules)
    expect(finalFacts.submissions).toBe(1)
    expect(finalFacts.terminals).toBe(1)
  }, 120_000)
})

describe('P02-30 12c governed TCP and SSE preview isolation', () => {
  async function readStreamUntil(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (text: string) => boolean, timeoutMs = 5000): Promise<string> {
    const decoder = new TextDecoder()
    let text = ''
    const deadline = Date.now() + timeoutMs
    while (!predicate(text)) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`timed out waiting for stream; got ${text.slice(0, 500)}`)
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stream read timeout')), remaining)),
      ])
      if (chunk.done) break
      text += decoder.decode(chunk.value, { stream: true })
    }
    return text
  }
  const parseFrames = (text: string) => {
    const frames: Array<{ id?: number; event?: string; data?: Record<string, unknown> }> = []
    for (const block of text.split('\n\n')) {
      if (block.trim().length === 0 || block.startsWith(':')) continue
      const frame: { id?: number; event?: string; data?: Record<string, unknown> } = {}
      for (const line of block.split('\n')) {
        if (line.startsWith('id: ')) frame.id = Number(line.slice(4))
        else if (line.startsWith('event: ')) frame.event = line.slice(7)
        else if (line.startsWith('data: ')) {
          try {
            frame.data = JSON.parse(line.slice(6)) as Record<string, unknown>
          } catch {
            // ignored
          }
        }
      }
      frames.push(frame)
    }
    return frames
  }
  const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
  const runFacts = (path: string, runId: string) => {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const batch = db
        .prepare(
          'SELECT batch_id, assistant_entry_id, assistant_text, planned_assistant_json FROM runtime_lifecycle_batches WHERE run_id = ? ORDER BY ordinal LIMIT 1'
        )
        .get(runId) as { batch_id: string; assistant_entry_id: string; assistant_text: string; planned_assistant_json: string } | undefined
      const run = db.prepare('SELECT status, checkpoint_revision, last_event_seq FROM runtime_runs WHERE id = ?').get(runId) as {
        status: string
        checkpoint_revision: number
        last_event_seq: number
      }
      const assistantEntries = db
        .prepare("SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'")
        .get(runId) as { count: number }
      const events = db.prepare('SELECT seq, type, payload FROM runtime_events WHERE run_id = ? ORDER BY seq').all(runId) as Array<{
        seq: number
        type: string
        payload: string
      }>
      const entries = db
        .prepare('SELECT id, seq, kind, assistant_text, tool_text FROM runtime_session_entries WHERE run_id = ? ORDER BY seq')
        .all(runId) as Array<{
        id: string
        seq: number
        kind: string
        assistant_text: string | null
        tool_text: string | null
      }>
      return { batch, run, assistantEntries: Number(assistantEntries.count), events, entries }
    } finally {
      db.close()
    }
  }

  it('keeps a no-Wait planned assistant out of entries, snapshot, detail and SSE until commit, then serves afterSeq and Last-Event-ID replay', async () => {
    const path = prepare('12c-no-wait-preview')
    const fixture = makeHost()
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    let enterGate!: () => void
    const entered = new Promise<void>((resolve) => {
      enterGate = resolve
    })
    let executeCalls = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        definitions,
        syntheticCapabilities: {
          async execute() {
            executeCalls += 1
            enterGate()
            await gate
            return { kind: 'succeeded', text: 'PREVIEW_TOOL_SECRET', isError: false, truncated: false }
          },
        },
        syntheticModel: {
          model,
          respond(input) {
            const hasToolResult = input.messages.some((raw) => {
              if (typeof raw !== 'object' || raw === null) return false
              const role = (raw as { role?: unknown }).role
              return role === 'toolResult' || role === 'tool'
            })
            if (!hasToolResult) {
              return message(
                [
                  { type: 'text', text: 'PREVIEW_ASSISTANT_SECRET' },
                  { type: 'toolCall', id: 'call_preview', name: 'orders.read', arguments: { id: '42' } },
                ],
                'toolUse'
              )
            }
            return message([{ type: 'text', text: 'FINAL_PREVIEW_ANSWER' }], 'stop')
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'preview input' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId, conversationId } = (await created.json()) as { runId: string; conversationId: string }
    await entered
    const before = runFacts(path, runId)
    expect(before.batch).toBeDefined()
    expect(before.batch!.assistant_text).toContain('PREVIEW_ASSISTANT_SECRET')
    expect(before.batch!.planned_assistant_json).toContain('"calls"')
    expect(before.assistantEntries).toBe(0)
    expect(before.events.some((event) => event.type === 'message.completed')).toBe(false)
    expect(
      before.events.some((event) => {
        const payload = JSON.parse(event.payload) as { entryId?: string }
        return payload.entryId === before.batch!.assistant_entry_id
      })
    ).toBe(false)
    const snapshotBeforeReads = waitFactSnapshot(path, runId)
    const entriesBefore = await fetch(`${base}/conversations/${conversationId}/entries`, { headers })
    expect(entriesBefore.status).toBe(200)
    const entriesBeforeText = await entriesBefore.text()
    expect(entriesBeforeText).not.toContain('PREVIEW_ASSISTANT_SECRET')
    expect(entriesBeforeText).not.toContain('PREVIEW_TOOL_SECRET')
    const snapResponse = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
    expect(snapResponse.status).toBe(200)
    const snapText = await snapResponse.text()
    expect(snapText).toContain('"status":"running"')
    expect(snapText).not.toContain('PREVIEW_ASSISTANT_SECRET')
    expect(snapText).not.toContain('PREVIEW_TOOL_SECRET')
    for (const suffix of [`/runs/${runId}`, `/runs/${runId}/waits`]) {
      const response = await fetch(`${base}${suffix}`, { headers })
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).not.toContain('PREVIEW_ASSISTANT_SECRET')
      expect(text).not.toContain('PREVIEW_TOOL_SECRET')
    }
    const controller = new AbortController()
    const live = await fetch(`${base}/runs/${runId}/events?after=0`, { headers, signal: controller.signal })
    expect(live.status).toBe(200)
    expect(live.headers.get('content-type') ?? '').toContain('text/event-stream')
    const liveReader = live.body!.getReader()
    const liveText = await readStreamUntil(liveReader, (text) => text.includes('stream-ready'), 5000)
    expect(liveText).not.toContain('PREVIEW_ASSISTANT_SECRET')
    expect(liveText).not.toContain('PREVIEW_TOOL_SECRET')
    expect(liveText).not.toContain('message.completed')
    const liveFrames = parseFrames(liveText).filter((frame) => frame.id !== undefined)
    expect(liveFrames.length).toBeGreaterThan(0)
    const cursor = Math.max(...liveFrames.map((frame) => frame.id!))
    expect(liveFrames.map((frame) => frame.id)).toEqual(liveFrames.map((_frame, index) => (index === 0 ? 1 : liveFrames[index - 1]!.id! + 1)))
    controller.abort()
    await liveReader.cancel().catch(() => {})
    expect(waitFactSnapshot(path, runId)).toBe(snapshotBeforeReads)

    releaseGate()
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
    }, 10_000)
    expect(executeCalls).toBe(1)
    const after = runFacts(path, runId)
    expect(after.assistantEntries).toBe(2)
    const batchAssistant = after.entries.find((entry) => entry.id === after.batch!.assistant_entry_id)
    expect(batchAssistant).toMatchObject({ kind: 'assistant_message', assistant_text: 'PREVIEW_ASSISTANT_SECRET' })
    expect(after.entries.some((entry) => entry.kind === 'tool_result' && entry.tool_text === 'PREVIEW_TOOL_SECRET')).toBe(true)
    const commitEvents = after.events.filter((event) => {
      const payload = JSON.parse(event.payload) as { entryId?: string }
      return payload.entryId === after.batch!.assistant_entry_id || after.entries.some((entry) => entry.kind === 'tool_result' && entry.id === payload.entryId)
    })
    expect(commitEvents.map((event) => event.type)).toEqual(['entry.appended', 'entry.appended', 'message.completed'])
    expect(commitEvents.map((event) => event.seq)).toEqual([...commitEvents.map((event) => event.seq)].sort((a, b) => a - b))

    const page1 = await fetch(`${base}/conversations/${conversationId}/entries?afterSeq=1&limit=1`, { headers })
    expect(page1.status).toBe(200)
    const page1Body = (await page1.json()) as { entries: Array<{ seq?: number; kind?: string; text?: string }>; nextAfterSeq: number | null }
    expect(page1Body.entries).toHaveLength(1)
    expect(page1Body.entries[0]?.seq).toBe(2)
    expect(JSON.stringify(page1Body.entries[0])).toContain('PREVIEW_ASSISTANT_SECRET')
    expect(page1Body.nextAfterSeq).toBe(2)
    const page2 = await fetch(`${base}/conversations/${conversationId}/entries?afterSeq=${page1Body.nextAfterSeq}&limit=1`, { headers })
    expect(page2.status).toBe(200)
    const page2Body = (await page2.json()) as { entries: Array<{ seq?: number; kind?: string; text?: string }>; nextAfterSeq: number | null }
    expect(page2Body.entries).toHaveLength(1)
    expect(page2Body.entries[0]?.seq).toBe(3)
    expect(page2Body.nextAfterSeq).toBe(3)
    const page3 = await fetch(`${base}/conversations/${conversationId}/entries?afterSeq=${page2Body.nextAfterSeq}&limit=1`, { headers })
    expect(page3.status).toBe(200)
    const page3Body = (await page3.json()) as { entries: Array<{ seq?: number; kind?: string; text?: string }>; nextAfterSeq: number | null }
    expect(page3Body.entries).toHaveLength(1)
    expect(page3Body.entries[0]?.seq).toBe(4)
    expect(page3Body.nextAfterSeq).toBeNull()

    const reconnectController = new AbortController()
    const reconnect = await fetch(`${base}/runs/${runId}/events?after=0`, {
      headers: { ...headers, 'last-event-id': String(cursor) },
      signal: reconnectController.signal,
    })
    expect(reconnect.status).toBe(200)
    const reconnectReader = reconnect.body!.getReader()
    const reconnectText = await readStreamUntil(reconnectReader, (text) => text.includes('stream-ready') && text.includes('run.finished'), 5000)
    const reconnectFrames = parseFrames(reconnectText).filter((frame) => frame.id !== undefined)
    const reconnectIds = reconnectFrames.map((frame) => frame.id!)
    expect(reconnectIds[0]).toBe(cursor + 1)
    expect(reconnectIds).toEqual(reconnectIds.map((_id, index) => (index === 0 ? cursor + 1 : reconnectIds[index - 1]! + 1)))
    expect(new Set(reconnectIds).size).toBe(reconnectIds.length)
    expect(reconnectText).toContain('PREVIEW_ASSISTANT_SECRET')
    const reconnectKinds = reconnectFrames.filter((frame) => frame.event === 'run-event').map((frame) => String((frame.data as { type?: unknown })?.type ?? ''))
    expect(reconnectKinds).toContain('entry.appended')
    expect(reconnectKinds).toContain('message.completed')
    expect(reconnectKinds).toContain('run.finished')
    reconnectController.abort()
    await reconnectReader.cancel().catch(() => {})
  }, 30_000)

  it('keeps a Wait plan preview private over real TCP and Last-Event-ID replay after approval', async () => {
    const path = prepare('12c-wait-preview')
    const fixture = makeHost()
    let outbound = 0
    const approvalDefinitions: readonly LifecycleToolDefinition[] = [
      {
        toolName: 'orders.write',
        toolKind: 'business.command',
        riskLevel: 'R2',
        capabilityRef: 'cap.orders.write',
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        confirmation: true,
      },
    ]
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        definitions: approvalDefinitions,
        syntheticOutbound: {
          confirmedWrite: {
            async dispatch(request: { readonly payloadDigest: string; readonly permission: { readonly attemptId: string } }) {
              outbound += 1
              return {
                requestDigest: request.payloadDigest,
                attemptId: request.permission.attemptId,
                receivedAt: fixture.now,
                evidenceRef: 'ev-12c-wait',
              }
            },
          },
        },
        syntheticCapabilities: {
          async execute() {
            throw new Error('confirmed write must not fall back to ordinary executor')
          },
        },
        syntheticModel: {
          model,
          respond(input) {
            const hasToolResult = input.messages.some((raw) => {
              if (typeof raw !== 'object' || raw === null) return false
              const role = (raw as { role?: unknown }).role
              return role === 'toolResult' || role === 'tool'
            })
            if (!hasToolResult) {
              return message(
                [
                  { type: 'text', text: 'WAIT_ASSISTANT_SECRET' },
                  { type: 'toolCall', id: 'call_wait_preview', name: 'orders.write', arguments: { id: '7' } },
                ],
                'toolUse'
              )
            }
            return message([{ type: 'text', text: 'WAIT_FINAL_ANSWER' }], 'stop')
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'wait preview input' }) })
    if (created.status !== 202) throw new Error(`create failed ${created.status} ${await created.text()}`)
    const { runId, conversationId } = (await created.json()) as { runId: string; conversationId: string }
    let waitId: string | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      const body = (await response.json()) as { run: { status: string } }
      if (body.run.status !== 'waiting') return false
      const waits = await fetch(`${base}/runs/${runId}/waits`, { headers })
      if (waits.status !== 200) return false
      const waitsBody = (await waits.json()) as { waits: Array<{ id: string; kind: string }> }
      waitId = waitsBody.waits[0]?.id
      return waitId !== undefined
    })
    const before = runFacts(path, runId)
    expect(before.batch!.assistant_text).toContain('WAIT_ASSISTANT_SECRET')
    expect(before.batch!.planned_assistant_json).toContain('"calls"')
    expect(before.assistantEntries).toBe(0)
    expect(before.run.status).toBe('waiting')
    expect(before.events.some((event) => event.type === 'wait.opened')).toBe(true)
    expect(before.events.some((event) => event.type === 'message.completed')).toBe(false)
    const snapshotBeforeReads = waitFactSnapshot(path, runId)
    const entriesBefore = await fetch(`${base}/conversations/${conversationId}/entries`, { headers })
    expect(entriesBefore.status).toBe(200)
    const entriesBeforeText = await entriesBefore.text()
    expect(entriesBeforeText).not.toContain('WAIT_ASSISTANT_SECRET')
    const liveController = new AbortController()
    const live = await fetch(`${base}/runs/${runId}/events?after=0`, { headers, signal: liveController.signal })
    expect(live.status).toBe(200)
    const liveReader = live.body!.getReader()
    const liveText = await readStreamUntil(liveReader, (text) => text.includes('stream-ready'), 5000)
    expect(liveText).not.toContain('WAIT_ASSISTANT_SECRET')
    expect(liveText).toContain('wait.opened')
    expect(liveText).not.toContain('message.completed')
    const liveFrames = parseFrames(liveText).filter((frame) => frame.id !== undefined)
    const cursor = Math.max(...liveFrames.map((frame) => frame.id!))
    expect(liveFrames.map((frame) => frame.id)).toEqual(liveFrames.map((_frame, index) => (index === 0 ? 1 : liveFrames[index - 1]!.id! + 1)))
    liveController.abort()
    await liveReader.cancel().catch(() => {})
    expect(waitFactSnapshot(path, runId)).toBe(snapshotBeforeReads)
    const decision = await fetch(`${base}/runs/${runId}/waits/${waitId}/decision`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ decision: 'approve' }),
    })
    if (decision.status !== 200 && decision.status !== 201) throw new Error(`decision failed ${decision.status} ${await decision.text()}`)
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      return ((await response.json()) as { run: { status: string } }).run.status === 'completed'
    }, 10_000)
    expect(outbound).toBe(1)
    const after = runFacts(path, runId)
    expect(after.assistantEntries).toBe(2)
    expect(after.entries.some((entry) => entry.assistant_text === 'WAIT_ASSISTANT_SECRET')).toBe(true)
    const reconnectController = new AbortController()
    const reconnect = await fetch(`${base}/runs/${runId}/events?after=0`, {
      headers: { ...headers, 'last-event-id': String(cursor) },
      signal: reconnectController.signal,
    })
    expect(reconnect.status).toBe(200)
    const reconnectReader = reconnect.body!.getReader()
    const reconnectText = await readStreamUntil(reconnectReader, (text) => text.includes('stream-ready') && text.includes('run.finished'), 5000)
    const reconnectFrames = parseFrames(reconnectText).filter((frame) => frame.id !== undefined)
    const reconnectIds = reconnectFrames.map((frame) => frame.id!)
    expect(reconnectIds[0]).toBe(cursor + 1)
    expect(reconnectIds).toEqual(reconnectIds.map((_id, index) => (index === 0 ? cursor + 1 : reconnectIds[index - 1]! + 1)))
    expect(new Set(reconnectIds).size).toBe(reconnectIds.length)
    expect(reconnectText).toContain('WAIT_ASSISTANT_SECRET')
    reconnectController.abort()
    await reconnectReader.cancel().catch(() => {})
  }, 30_000)
  it('12b direct driver pre-send authority loss and private prepared identity keep zero outbound', async () => {
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    let modelCalls = 0
    const driver = createLifecycleModelExecution({
      definitions: [],
      syntheticModel: {
        model,
        respond() {
          modelCalls += 1
          return message([{ type: 'text', text: 'direct ok' }], 'stop')
        },
      },
    })
    const baseInput = () => ({
      scope,
      runId: 'run_12b_direct' as never,
      conversationId: 'conv_12b_direct' as never,
      owner: { instanceId: 'inst_12b_direct', epoch: 1 },
      committedProgress: { checkpointRevision: 1, eventSequence: 0 },
      attemptId: 'attempt_12b_direct',
      context: {
        runId: 'run_12b_direct',
        conversationId: 'conv_12b_direct',
        scope,
        throughSequence: 1,
        lastSequence: 1,
        entries: [
          {
            id: 'entry_12b_direct_1',
            seq: 1,
            kind: 'user_input',
            createdAt: '2026-12-26T00:00:00.000Z',
            userText: 'hello',
          },
        ],
      } as never,
    })
    const prepared1 = await driver.prepare(baseInput())
    if (prepared1.kind !== 'prepared') throw new Error('prepare failed')
    const values = {
      modelRef: prepared1.prepared.modelRef,
      contextDigest: prepared1.prepared.contextDigest,
      toolCatalogRevision: prepared1.prepared.toolCatalogRevision,
    }
    const denied = await driver.startOrResume({
      ...baseInput(),
      prepared: prepared1.prepared,
      beforeSend: async () => ({ ok: false as const, reason: 'authority-lost' as const }),
    })
    expect(denied).toEqual({ kind: 'pre-send', reason: 'authority-lost' })
    expect(modelCalls).toBe(0)
    const prepared2 = await driver.prepare(baseInput())
    if (prepared2.kind !== 'prepared') throw new Error('prepare failed')
    const gateFalse = await driver.startOrResume({
      ...baseInput(),
      prepared: prepared2.prepared,
      beforeSend: async () => ({ ok: true as const, finalGate: () => false }),
    })
    expect(gateFalse).toEqual({ kind: 'pre-send', reason: 'authority-lost' })
    expect(modelCalls).toBe(0)
    const prepared3 = await driver.prepare(baseInput())
    if (prepared3.kind !== 'prepared') throw new Error('prepare failed')
    const forged = await driver.startOrResume({
      ...baseInput(),
      prepared: { ...prepared3.prepared },
      beforeSend: async () => ({ ok: true as const, finalGate: () => true }),
    })
    expect(forged).toEqual({ kind: 'pre-send', reason: 'prepared-mismatch' })
    expect(modelCalls).toBe(0)
    const prepared4 = await driver.prepare(baseInput())
    if (prepared4.kind !== 'prepared') throw new Error('prepare failed')
    const sent = await driver.startOrResume({
      ...baseInput(),
      prepared: prepared4.prepared,
      beforeSend: async (actual) => {
        expect(actual).toEqual({
          modelRef: prepared4.prepared.modelRef,
          contextDigest: prepared4.prepared.contextDigest,
          toolCatalogRevision: prepared4.prepared.toolCatalogRevision,
        })
        expect(actual).toEqual(values)
        return { ok: true as const, finalGate: () => true }
      },
    })
    expect(sent.kind).toBe('proposal')
    expect(modelCalls).toBe(1)
    const reused = await driver.startOrResume({
      ...baseInput(),
      prepared: prepared4.prepared,
      beforeSend: async () => ({ ok: true as const, finalGate: () => true }),
    })
    expect(reused).toEqual({ kind: 'pre-send', reason: 'prepared-mismatch' })
    expect(modelCalls).toBe(1)
  })

  it('12b real TCP post-handoff authority loss: proposal and sent-stopped branches each model 1/plan/result/answer/terminal/finalization 0', async () => {
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const runBranch = async (branch: 'proposal' | 'sent-stopped') => {
      const path = prepare(`t4-${branch}`)
      const fixture = makeHost()
      fixture.setAuthorityGrantTtl(100)
      let modelCalls = 0
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          syntheticModel: {
            model,
            respond() {
              modelCalls += 1
              fixture.now += 1_000
              if (branch === 'proposal') return message([{ type: 'toolCall', id: 'call_t4', name: 'orders.read', arguments: { id: '42' } }], 'toolUse')
              return message([{ type: 'text', text: 'post-send error' }], 'error')
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: `T4 ${branch}` }) })
      if (created.status !== 202) throw new Error(`create failed ${created.status}`)
      const { runId } = (await created.json()) as { runId: string }
      await new Promise((resolve) => setTimeout(resolve, 180))
      expect(modelCalls, branch).toBe(1)
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const count = (sql: string): number => Number((db.prepare(sql).get(runId) as { count: number }).count)
        expect(count('SELECT COUNT(*) AS count FROM runtime_lifecycle_batches WHERE run_id = ?'), branch).toBe(0)
        expect(count('SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE run_id = ?'), branch).toBe(0)
        expect(count('SELECT COUNT(*) AS count FROM runtime_lifecycle_calls WHERE run_id = ? AND result_ref IS NOT NULL'), branch).toBe(0)
        expect(count('SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?'), branch).toBe(0)
        expect(count("SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'run.finalized'"), branch).toBe(0)
        expect(count("SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalized'"), branch).toBe(0)
        const run = db.prepare('SELECT answer, status FROM runtime_runs WHERE id = ?').get(runId) as { answer: string | null; status: string }
        expect(run.answer, branch).toBeNull()
        expect(run.status, branch).not.toBe('completed')
      } finally {
        db.close()
      }
      fixture.setAuthorityGrantTtl(undefined)
      const cancelled = await fetch(`${base}/runs/${runId}/cancel`, { method: 'POST', headers, body: '{}' })
      expect(cancelled.status, branch).toBe(202)
      await waitFor(async () => {
        const snapshot = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        if (snapshot.status !== 200) return false
        return ((await snapshot.json()) as { run: { status: string } }).run.status === 'cancelled'
      }, 10_000)
    }
    await runBranch('proposal')
    await runBranch('sent-stopped')
  }, 60_000)

  it('12b direct driver decision table covers prepare stops, actual-mismatch, beforeSend/finalGate failures and raw L28 rejection', async () => {
    const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
    const makeDriver = (modelArg: { id: string; name: string; provider: string; api: string }, onModelRequest?: () => void) => {
      let modelCalls = 0
      const driver = createLifecycleModelExecution({
        definitions: [],
        ...(onModelRequest === undefined ? {} : { onModelRequest }),
        syntheticModel: {
          model: modelArg as never,
          respond() {
            modelCalls += 1
            return message([{ type: 'text', text: 'direct table ok' }], 'stop')
          },
        },
      })
      return { driver, calls: () => modelCalls }
    }
    const baseInput = () => ({
      scope,
      runId: 'run_12b_table' as never,
      conversationId: 'conv_12b_table' as never,
      owner: { instanceId: 'inst_12b_table', epoch: 1 },
      committedProgress: { checkpointRevision: 1, eventSequence: 0 },
      attemptId: 'attempt_12b_table',
      context: {
        runId: 'run_12b_table',
        conversationId: 'conv_12b_table',
        scope,
        throughSequence: 1,
        lastSequence: 1,
        entries: [
          {
            id: 'entry_12b_table_1',
            seq: 1,
            kind: 'user_input',
            createdAt: '2026-12-26T00:00:00.000Z',
            userText: 'hello',
          },
        ],
      } as never,
    })
    const modelArg = { ...(model as { id: string; name: string; provider: string; api: string }) }
    {
      const { driver, calls } = makeDriver(modelArg)
      const wrongScope = await driver.prepare({ ...baseInput(), scope: { subjectId: 'other' as never, domainId: 'domain_a' as never } })
      expect(wrongScope).toEqual({ kind: 'stopped', reason: 'invalid-context' })
      const invalidModel = makeDriver({ ...modelArg, id: '' })
      expect(await invalidModel.driver.prepare(baseInput())).toEqual({ kind: 'stopped', reason: 'invalid-model' })
      const incompleteDriver = createLifecycleModelExecution({
        definitions: [],
        maxContextBytes: 1,
        syntheticModel: { model: modelArg as never, respond: () => message([{ type: 'text', text: 'no' }], 'stop') },
      })
      expect(await incompleteDriver.prepare(baseInput())).toEqual({ kind: 'stopped', reason: 'projection-incomplete' })
      expect(calls()).toBe(0)
    }
    for (const variant of ['non-object', 'throws', 'missing-finalGate', 'non-boolean-finalGate', 'finalGate-throws'] as const) {
      const { driver, calls } = makeDriver(modelArg)
      const prepared = await driver.prepare(baseInput())
      if (prepared.kind !== 'prepared') throw new Error('prepare failed')
      const handoff = await driver.startOrResume({
        ...baseInput(),
        prepared: prepared.prepared,
        beforeSend: async () => {
          if (variant === 'non-object') return undefined as never
          if (variant === 'throws') throw new Error('beforeSend failed')
          if (variant === 'missing-finalGate') return { ok: true } as never
          if (variant === 'non-boolean-finalGate') return { ok: true, finalGate: (() => Promise.resolve(true)) as never }
          return {
            ok: true,
            finalGate: () => {
              throw new Error('finalGate failed')
            },
          }
        },
      })
      expect(handoff, variant).toEqual({ kind: 'pre-send', reason: 'authority-lost' })
      expect(calls(), variant).toBe(0)
    }
    {
      const mutableModel = { ...(model as { id: string; name: string; provider: string; api: string }) }
      const { driver, calls } = makeDriver(mutableModel)
      const prepared = await driver.prepare(baseInput())
      if (prepared.kind !== 'prepared') throw new Error('prepare failed')
      const handoff = await driver.startOrResume({
        ...baseInput(),
        prepared: prepared.prepared,
        beforeSend: async () => {
          mutableModel.id = 'mutated-model'
          return { ok: true, finalGate: () => true }
        },
      })
      expect(handoff).toEqual({ kind: 'pre-send', reason: 'actual-mismatch' })
      expect(calls()).toBe(0)
    }
    {
      let observed = 0
      const { driver, calls } = makeDriver(modelArg, () => {
        observed += 1
        throw new Error('diagnostic observer failed')
      })
      const prepared = await driver.prepare(baseInput())
      if (prepared.kind !== 'prepared') throw new Error('prepare failed')
      const handoff = await driver.startOrResume({
        ...baseInput(),
        prepared: prepared.prepared,
        beforeSend: async () => ({ ok: true, finalGate: () => true }),
      })
      expect(observed).toBe(1)
      expect(handoff.kind).toBe('proposal')
      expect(calls()).toBe(1)
    }
    {
      const { driver, calls } = makeDriver(modelArg, () => Promise.reject(new Error('async diagnostic observer failed')))
      const prepared = await driver.prepare(baseInput())
      if (prepared.kind !== 'prepared') throw new Error('prepare failed')
      const handoff = await driver.startOrResume({
        ...baseInput(),
        prepared: prepared.prepared,
        beforeSend: async () => ({ ok: true, finalGate: () => true }),
      })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(handoff.kind).toBe('proposal')
      expect(calls()).toBe(1)
    }
    {
      const { driver, calls } = makeDriver(modelArg)
      const rawL28 = {
        runId: 'run_12b_table',
        conversationId: 'conv_12b_table',
        scope,
        throughSequence: 3,
        lastSequence: 3,
        entries: [
          { id: 'entry_1', seq: 1, kind: 'user_input', createdAt: '2026-12-26T00:00:00.000Z', userText: 'hello' },
          {
            id: 'entry_2',
            seq: 2,
            kind: 'assistant_message',
            createdAt: '2026-12-26T00:00:01.000Z',
            runId: 'run_12b_table',
            assistantText: '',
            assistantToolCalls: JSON.stringify([{ toolCallId: 'tc_1', operationId: 'op_1', toolName: 'orders.write', toolKind: 'business.command' }]),
          },
          {
            id: 'entry_3',
            seq: 3,
            kind: 'tool_result',
            createdAt: '2026-12-26T00:00:02.000Z',
            runId: 'run_12b_table',
            toolOperationId: 'op_1',
            toolStatus: 'failed',
            toolText: '操作结果不明。',
            toolTruncated: 0,
            toolIsError: 1,
            toolCode: 'OPERATION_OUTCOME_UNKNOWN',
          },
        ],
      }
      expect(await driver.prepare({ ...baseInput(), context: rawL28 as never })).toEqual({ kind: 'stopped', reason: 'projection-incomplete' })
      expect(calls()).toBe(0)
    }
  })
})

const recoveryProbeHooks = vi.hoisted(() => ({
  store: undefined as undefined | ((store: ReturnType<typeof openLifecycleGovernedSqliteStore>) => ReturnType<typeof openLifecycleGovernedSqliteStore>),
  control: undefined as
    | undefined
    | ((
        app: ReturnType<typeof import('@eosway/lodestar-control').createLifecycleApplication>
      ) => ReturnType<typeof import('@eosway/lodestar-control').createLifecycleApplication>),
}))

vi.mock('@eosway/lodestar-persistence/sqlite', async (importOriginal) => {
  const original = await importOriginal<typeof import('@eosway/lodestar-persistence/sqlite')>()
  return {
    ...original,
    openLifecycleGovernedSqliteStore(path: string) {
      const store = original.openLifecycleGovernedSqliteStore(path)
      return recoveryProbeHooks.store?.(store) ?? store
    },
  }
})

vi.mock('@eosway/lodestar-control', async (importOriginal) => {
  const original = await importOriginal<typeof import('@eosway/lodestar-control')>()
  return {
    ...original,
    createLifecycleApplication(...args: Parameters<typeof original.createLifecycleApplication>) {
      const app = original.createLifecycleApplication(...args)
      return recoveryProbeHooks.control?.(app) ?? app
    },
  }
})

it('16b physical page gate keeps recovery single-flight and revisits both persisted candidates on a real tick', async () => {
  const path = prepare('periodic-physical-pages')
  const scope = { subjectId: 'actor_a', domainId: 'domain_a' }
  const seed = openLifecycleGovernedSqliteStore(path)
  const seedOwner = { instanceId: 'periodic-probe-live-owner', epoch: 1 }
  let queuedId: string
  let claimedCheckpoint: number
  try {
    const accepted = await seed.admission.acceptRun({
      scope,
      commandId: 'periodic_probe_queue' as never,
      target: { kind: 'new-conversation', title: 'Periodic queue' },
      text: 'queued before scanner startup',
      request: { requestDigest: 'a'.repeat(64) },
      now: 1_000,
    })
    if (!accepted.ok || accepted.value.kind !== 'committed') throw new Error('seed admission failed')
    queuedId = accepted.value.value.run.id
    const claimed = await seed.lifecycle.claimRun({
      scope,
      commandId: 'periodic_probe_claim' as never,
      runId: queuedId as never,
      expectedCheckpointRevision: 1,
      owner: seedOwner,
      now: 2_000,
    })
    if (!claimed.ok) throw new Error(claimed.failure.message)
    claimedCheckpoint = claimed.value.progress.checkpointRevision
  } finally {
    seed.close()
  }
  const terminal = await seedCancelledUnknown(path, 'periodic_probe_bound')
  const queuedBefore = waitFactSnapshot(path, queuedId)
  const terminalBefore = waitFactSnapshot(path, terminal.runId)
  const fixture = makeHost()
  fixture.setAuthorityPolicy(() => 'denied')
  let modelCalls = 0
  let writes = 0
  const boundReads: string[] = []
  const intervalMs = 37
  let ticks = 0
  let intervalRegistrations = 0
  let scanStarts = 0
  let scanEnds = 0
  let activeScans = 0
  let peakScans = 0
  let reachedGate = false
  const trace: Array<Record<string, unknown>> = []
  let releaseGate!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  const realSetInterval = globalThis.setInterval
  const timer = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== intervalMs) return realSetInterval(callback, delay, ...args)
    intervalRegistrations += 1
    return realSetInterval(
      (...forwarded: unknown[]) => {
        ticks += 1
        trace.push({ step: 'tick', tick: ticks, activeScans })
        callback(...forwarded)
      },
      delay,
      ...args
    )
  }) as typeof setInterval)
  let assembledWriter: ReturnType<typeof openLifecycleGovernedSqliteStore>['lifecycle'] | undefined
  recoveryProbeHooks.store = (store) => {
    const lifecycle = store.lifecycle
    assembledWriter = lifecycle
    const observed: typeof lifecycle = {
      ...lifecycle,
      async listRecoveryScopes() {
        scanStarts += 1
        activeScans += 1
        peakScans = Math.max(peakScans, activeScans)
        trace.push({ step: 'start', scan: scanStarts, tick: ticks, activeScans })
        const result = await lifecycle.listRecoveryScopes!()
        trace.push({ step: 'scopes', scan: scanStarts, scopes: result.ok ? result.value : result.failure.kind })
        return result
      },
      async readRecoveryPage(input) {
        const scan = scanStarts
        const result = await lifecycle.readRecoveryPage(input)
        trace.push({
          step: 'run-page',
          scan,
          input,
          ids: result.ok ? result.value.runs.map((run) => run.runId) : [],
          next: result.ok ? result.value.nextAfterRunId : result.failure.kind,
        })
        if (!reachedGate) {
          reachedGate = true
          await gate
        }
        return result
      },
      async readPendingVerificationPage(input) {
        const scan = scanStarts
        const result = await lifecycle.readPendingVerificationPage(input)
        trace.push({
          step: 'pending-page',
          scan,
          input,
          ids: result.ok ? result.value.map((pending) => pending.dispatchId) : [],
          ok: result.ok,
        })
        return result
      },
    }
    Object.defineProperty(store, 'lifecycle', { value: observed })
    return store
  }
  recoveryProbeHooks.control = (app) => ({
    ...app,
    async driveFromRecovery(inputScope) {
      const scan = scanStarts
      try {
        return await app.driveFromRecovery(inputScope)
      } finally {
        activeScans -= 1
        scanEnds += 1
        trace.push({ step: 'end', scan, tick: ticks, activeScans, scope: inputScope })
      }
    },
  })
  let assembly: LifecycleGovernanceAssembly | undefined
  try {
    assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        recoveryIntervalMs: intervalMs,
        executionInstances: {
          async isActive(instanceId) {
            if (instanceId !== seedOwner.instanceId) throw new Error('unexpected owner probe')
            trace.push({ step: 'live-owner', scan: scanStarts })
            return true
          },
        },
        syntheticModel: {
          model,
          respond() {
            modelCalls += 1
            return message([{ type: 'text', text: 'recovered on a later tick' }], 'stop')
          },
        },
        syntheticOutbound: {
          confirmedWrite: {
            async dispatch() {
              writes += 1
              throw new Error('recovery unexpectedly dispatched a write')
            },
          },
          boundRead: {
            async readBound(request: {
              payloadDigest: string
              originalOperationId: string
              permission: { attemptId: string; dispatchId: string; target: string }
            }) {
              boundReads.push(request.originalOperationId)
              return {
                requestDigest: request.payloadDigest,
                attemptId: request.permission.attemptId,
                receivedAt: fixture.now,
                responseDigest: 'f'.repeat(64),
                evidenceRef: 'periodic-probe-matched-read',
                attribution: {
                  operationId: request.originalOperationId,
                  dispatchId: request.permission.dispatchId,
                  target: request.permission.target,
                  requestDigest: request.payloadDigest,
                  serialNumber: 'periodic-after',
                  priorSerialNumber: 'periodic-before',
                },
              }
            },
          },
        } as never,
      })
    )
    await waitFor(async () => reachedGate)
    expect(trace).toContainEqual({ step: 'start', scan: 1, tick: 0, activeScans: 1 })
    const gatedAtTick = ticks
    await waitFor(async () => ticks >= gatedAtTick + 3)
    expect(intervalRegistrations).toBe(1)
    expect(scanStarts).toBe(1)
    expect(scanEnds).toBe(0)
    expect(activeScans).toBe(1)
    expect(peakScans).toBe(1)
    trace.push({ step: 'release', tick: ticks })
    releaseGate()
    await waitFor(async () => scanEnds >= 1)
    expect(modelCalls).toBe(0)
    expect(boundReads).toEqual([])
    expect(waitFactSnapshot(path, queuedId)).toBe(queuedBefore)
    expect(waitFactSnapshot(path, terminal.runId)).toBe(terminalBefore)
    expect(trace).toContainEqual({ step: 'live-owner', scan: 1 })
    expect(trace).toContainEqual({ step: 'run-page', scan: 1, input: { scope, limit: 100 }, ids: [queuedId], next: null })
    expect(trace).toContainEqual({ step: 'pending-page', scan: 1, input: { scope, limit: 100 }, ids: [terminal.dispatchId], ok: true })

    if (assembledWriter === undefined) throw new Error('missing assembled SQLite writer')
    const released = await assembledWriter.releaseRun({
      scope,
      commandId: 'periodic_probe_release' as never,
      runId: queuedId as never,
      expectedCheckpointRevision: claimedCheckpoint,
      owner: seedOwner,
      now: fixture.now,
    })
    if (!released.ok) throw new Error(released.failure.message)
    trace.push({ step: 'owner-released', progress: released.value.progress })
    const startsBeforeGrant = scanStarts
    const grantAtTick = ticks
    trace.push({ step: 'restore-authority', tick: grantAtTick, startsBeforeGrant })
    fixture.setAuthorityPolicy(undefined)
    await waitFor(async () => modelCalls === 1 && boundReads.length === 1 && scanEnds > startsBeforeGrant)
    const revisitingScan = trace.find((entry) => entry.step === 'start' && Number(entry.scan) > startsBeforeGrant)
    expect(Number(revisitingScan?.tick)).toBeGreaterThan(grantAtTick)
    expect(trace).toContainEqual({ step: 'run-page', scan: revisitingScan?.scan, input: { scope, limit: 100 }, ids: [queuedId], next: null })
    expect(trace).toContainEqual({ step: 'pending-page', scan: revisitingScan?.scan, input: { scope, limit: 100 }, ids: [terminal.dispatchId], ok: true })

    const afterSettlementTick = ticks
    await waitFor(async () => ticks >= afterSettlementTick + 2 && activeScans === 0)
    expect(peakScans).toBe(1)
    expect(scanStarts).toBe(scanEnds)
    expect(modelCalls).toBe(1)
    expect(boundReads).toEqual([terminal.operationId])
    expect(writes).toBe(0)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const queue = db.prepare('SELECT status, answer, checkpoint_revision, last_event_seq FROM runtime_runs WHERE id = ?').get(queuedId)
      const owner = db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(queuedId)
      const finishes = db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(queuedId)
      const attempts = db.prepare('SELECT attempt_number, conclusion FROM runtime_lifecycle_verifications WHERE dispatch_id = ?').all(terminal.dispatchId)
      expect(queue).toMatchObject({ status: 'completed', answer: 'recovered on a later tick' })
      expect(owner).toMatchObject({ owner_instance: null, owner_epoch: 2 })
      expect(finishes).toEqual({ n: 1 })
      expect(attempts).toEqual([{ attempt_number: 1, conclusion: 'succeeded' }])
      trace.push({ step: 'settled', queue, owner, finishes, attempts })
    } finally {
      db.close()
    }
    await assembly.close()
    assembly = undefined
    const closedAt = { ticks, scanStarts }
    await new Promise((resolve) => setTimeout(resolve, intervalMs * 3))
    expect({ ticks, scanStarts }).toEqual(closedAt)
    const reopened = openLifecycleGovernedSqliteStore(path)
    reopened.close()
    trace.push({ step: 'closed', ...closedAt, lockReacquired: true })
  } finally {
    console.log(
      '16b physical trace',
      JSON.stringify({ intervalRegistrations, ticks, scanStarts, scanEnds, peakScans, modelCalls, boundReads: boundReads.length, writes, trace })
    )
    releaseGate()
    try {
      await assembly?.close()
    } finally {
      timer.mockRestore()
      recoveryProbeHooks.control = undefined
      recoveryProbeHooks.store = undefined
    }
  }
})

it.each(['explicit', 'onClose'] as const)(
  '16b close fences an in-flight scan and holds its lock (%s)',
  async (mode) => {
    const path = prepare(`periodic-close-live-page-${mode}`)
    const scope = { subjectId: 'actor_a', domainId: 'domain_a' }
    const writer = openLifecycleGovernedSqliteStore(path)
    let runId: string
    try {
      const admitted = await writer.admission.acceptRun({
        scope,
        commandId: 'close_probe_accept' as never,
        target: { kind: 'new-conversation', title: 'Close while there is work' },
        text: 'eligible before close',
        request: { requestDigest: 'b'.repeat(64) },
        now: 1_000,
      })
      if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error('close probe admission failed')
      runId = admitted.value.value.run.id
    } finally {
      writer.close()
    }
    const terminal = await seedCancelledUnknown(path, 'close_probe_pending')
    const baseline = [waitFactSnapshot(path, runId), waitFactSnapshot(path, terminal.runId)]
    const fixture = makeHost()
    const counts = {
      ticks: 0,
      starts: 0,
      ends: 0,
      runPages: 0,
      verificationPages: 0,
      claims: 0,
      attemptClaims: 0,
      models: 0,
      boundReads: 0,
      writes: 0,
      closes: 0,
    }
    const trace: Array<Record<string, unknown>> = []
    const interval = 37
    const started = performance.now()
    const mark = (step: string, details: Record<string, unknown> = {}) => {
      trace.push({ step, ms: Math.round(performance.now() - started), ...details })
    }
    let resumePage!: () => void
    const gate = new Promise<void>((resolve) => {
      resumePage = resolve
    })
    let runPageHit = false
    let pendingPageHit = false
    let pendingPageDrained = false
    let controlClosing = false
    const originalInterval = globalThis.setInterval
    const timer = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      if (delay !== interval) return originalInterval(callback, delay, ...args)
      return originalInterval(
        (...forwarded: unknown[]) => {
          counts.ticks += 1
          mark('tick', { tick: counts.ticks })
          callback(...forwarded)
        },
        delay,
        ...args
      )
    }) as typeof setInterval)
    recoveryProbeHooks.store = (store) => {
      const real = store.lifecycle
      const close = store.close.bind(store)
      const observed: typeof real = {
        ...real,
        async listRecoveryScopes() {
          counts.starts += 1
          mark('scan-start')
          return real.listRecoveryScopes!()
        },
        async readRecoveryPage(input) {
          counts.runPages += 1
          const result = await real.readRecoveryPage(input)
          const candidate = result.ok ? result.value.runs.find((run) => run.runId === runId) : undefined
          runPageHit = candidate?.status === 'queued' && candidate.owner === undefined && candidate.openWaitCount === 0
          mark('run-page', { candidate, input })
          return result
        },
        async readPendingVerificationPage(input) {
          counts.verificationPages += 1
          const result = await real.readPendingVerificationPage(input)
          const candidate = result.ok ? result.value.find((pending) => pending.dispatchId === terminal.dispatchId) : undefined
          if (candidate !== undefined && !pendingPageHit) {
            pendingPageHit = true
            mark('pending-page-held', { candidate, input })
            await gate
            pendingPageDrained = true
            mark('pending-page-drained')
          }
          return result
        },
        claimRun(input) {
          counts.claims += 1
          mark('claimRun')
          return real.claimRun(input)
        },
        claimVerificationAttempt(input) {
          counts.attemptClaims += 1
          mark('claimVerificationAttempt')
          return real.claimVerificationAttempt(input)
        },
      }
      Object.defineProperty(store, 'lifecycle', { value: observed })
      Object.defineProperty(store, 'close', {
        value() {
          counts.closes += 1
          mark('physical-close', { pendingPageDrained, scansEnded: counts.ends })
          close()
        },
      })
      return store
    }
    recoveryProbeHooks.control = (app) => ({
      ...app,
      close() {
        controlClosing = true
        mark('control-close')
        app.close()
      },
      async releaseOwners() {
        mark('owner-cleanup', { pendingPageDrained, scansEnded: counts.ends })
        await app.releaseOwners?.()
      },
      async driveFromRecovery(inputScope) {
        try {
          return await app.driveFromRecovery(inputScope)
        } finally {
          counts.ends += 1
          mark('scan-end')
        }
      },
    })
    let assembly: LifecycleGovernanceAssembly | undefined
    function checkReopen() {
      try {
        const reopened = openLifecycleGovernedSqliteStore(path)
        reopened.close()
        return 'reopened'
      } catch (error) {
        return error instanceof Error ? String((error as Error & { code?: string }).code ?? error.message) : String(error)
      }
    }
    try {
      assembly = await createLifecycleGovernanceAssembly(
        options(path, fixture, {
          recoveryIntervalMs: interval,
          syntheticModel: {
            model,
            respond() {
              counts.models += 1
              return message([{ type: 'text', text: 'should stay queued after close' }], 'stop')
            },
          },
          syntheticOutbound: {
            confirmedWrite: {
              async dispatch() {
                counts.writes += 1
                throw new Error('unexpected write during close')
              },
            },
            boundRead: {
              async readBound() {
                counts.boundReads += 1
                throw new Error('unexpected verification read during close')
              },
            },
          } as never,
        })
      )
      // The observed instance remains wrapped. Lock probes use the original opener.
      recoveryProbeHooks.store = undefined
      const address = await listen(assembly)
      await waitFor(async () => pendingPageHit && counts.ticks >= 2)
      expect(runPageHit).toBe(true)
      expect(checkReopen()).toBe('DATABASE_LOCKED')
      expect(counts.starts).toBe(1)
      const preClose = { ...counts }
      const closingStarted = performance.now()
      mark('close-called', { preClose })
      if (mode === 'onClose') {
        const nativeClose = assembly.app.close()
        await waitFor(async () => controlClosing)
        await Promise.all([nativeClose, assembly.close(), assembly.close()])
      } else {
        await Promise.all([assembly.close(), assembly.close()])
      }
      const apiElapsed = Math.round(performance.now() - closingStarted)
      mark('api-returned', { apiElapsed, pendingPageDrained, scansEnded: counts.ends, closes: counts.closes })
      const late = await fetch(`${address}/runs`, {
        method: 'POST',
        headers: { 'x-test-subject': scope.subjectId, 'x-test-domain': scope.domainId, 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'late command during a live scan close' }),
        signal: AbortSignal.timeout(500),
      }).then(
        async (response) => (response.status === 200 ? ((await response.json()) as { code?: string }).code : response.status),
        (error: { cause?: { code?: string }; name?: string }) => error.cause?.code ?? error.name
      )
      await new Promise((resolve) => setTimeout(resolve, interval * 3))
      const firstReopenWhileHeld = checkReopen()
      const retryStarted = performance.now()
      await assembly.close()
      const retryElapsed = Math.round(performance.now() - retryStarted)
      const reopenWhileHeld = checkReopen()
      const closesWhileHeld = counts.closes
      const endsWhileHeld = counts.ends
      const pageWasDrained = pendingPageDrained
      mark('gate-still-held', { firstReopenWhileHeld, reopenWhileHeld, retryElapsed, late, ...counts })
      resumePage()
      await waitFor(async () => counts.ends === 1 && counts.closes === 1)
      await assembly.close()
      const reopened = checkReopen()
      const postClose = { ...counts }
      const finished = [waitFactSnapshot(path, runId), waitFactSnapshot(path, terminal.runId)]
      mark('after-drain', { reopen: reopened, unchanged: JSON.stringify(finished) === JSON.stringify(baseline), ...postClose })

      expect(apiElapsed).toBeLessThan(2500)
      expect(retryElapsed).toBeLessThan(2500)
      expect(firstReopenWhileHeld).toBe('DATABASE_LOCKED')
      expect(reopenWhileHeld).toBe('DATABASE_LOCKED')
      const order = trace.map(({ step }) => step)
      expect(order.indexOf('scan-end')).toBeLessThan(order.indexOf('owner-cleanup'))
      expect(order.indexOf('owner-cleanup')).toBeLessThan(order.indexOf('physical-close'))
      expect(order.filter((step) => step === 'owner-cleanup')).toHaveLength(1)
      expect(endsWhileHeld).toBe(0)
      expect(pageWasDrained).toBe(false)
      expect(typeof late === 'number' ? late >= 400 : late === 'not_found' || late === 'ECONNREFUSED' || late === 'ECONNRESET').toBe(true)
      expect(postClose).toEqual({ ...preClose, ends: 1, closes: 1 })
      expect(finished).toEqual(baseline)
      expect(reopened).toBe('reopened')
      expect({ closesWhileHeld, reopenedEarly: reopenWhileHeld === 'reopened' }).toEqual({ closesWhileHeld: 0, reopenedEarly: false })
    } finally {
      console.log('16b live close trace', JSON.stringify({ mode, trace }))
      resumePage()
      try {
        await assembly?.close()
      } finally {
        timer.mockRestore()
        recoveryProbeHooks.control = undefined
        recoveryProbeHooks.store = undefined
      }
    }
  },
  8_000
)

it('16b overlaps a real recovery page with Wait and resume winners without waking on replay or GET', async () => {
  const path = prepare('periodic-command-overlap')
  const fixture = makeHost()
  const scope = { subjectId: 'actor_a' as never, domainId: 'domain_a' as never }
  const headers = { 'x-test-subject': scope.subjectId, 'x-test-domain': scope.domainId, 'content-type': 'application/json' }
  const interval = 37
  let ticks = 0
  let scanStarts = 0
  let stateReads = 0
  let directDrives = 0
  let ordinaryCalls = 0
  const models: string[] = []
  const claims: Array<{ runId: string; epoch?: number }> = []
  const resolutions: Array<{ replayed?: boolean; status: string }> = []
  const trace: Array<Record<string, unknown>> = []
  const makeGate = (label: string) => {
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    return { label, release, promise, armedTick: ticks, entered: false, ended: false, tick: -1, ids: [] as string[] }
  }
  let armed: ReturnType<typeof makeGate> | undefined
  const ordinaryGate = makeGate('wait-port')
  const modelGate = makeGate('resume-port')
  const realSetInterval = globalThis.setInterval
  const timer = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== interval) return realSetInterval(callback, delay, ...args)
    return realSetInterval(
      (...forwarded: unknown[]) => {
        ticks += 1
        callback(...forwarded)
      },
      delay,
      ...args
    )
  }) as typeof setInterval)
  recoveryProbeHooks.store = (store) => {
    const real = store.lifecycle
    const observer: typeof real = {
      ...real,
      listRecoveryScopes() {
        scanStarts += 1
        return real.listRecoveryScopes!()
      },
      async readRecoveryPage(input) {
        const result = await real.readRecoveryPage(input)
        const gate = armed
        if (gate !== undefined && !gate.entered) {
          gate.entered = true
          gate.tick = ticks
          gate.ids = result.ok ? result.value.runs.map((run) => run.runId) : []
          trace.push({ step: 'physical-page', label: gate.label, tick: gate.tick, result: result.ok ? gate.ids : result.failure.kind, input })
          await gate.promise
        }
        return result
      },
      readLifecycleRunState(input) {
        stateReads += 1
        return real.readLifecycleRunState(input)
      },
      async claimRun(input) {
        const result = await real.claimRun(input)
        claims.push({ runId: input.runId, epoch: result.ok ? result.value.run.owner?.epoch : undefined })
        return result
      },
      async resolveWait(input) {
        const result = await real.resolveWait(input)
        resolutions.push({
          replayed: result.ok ? result.value.replayed : undefined,
          status: result.ok ? 'ok' : result.failure.kind,
        })
        return result
      },
    }
    Object.defineProperty(store, 'lifecycle', { value: observer })
    return store
  }
  recoveryProbeHooks.control = (app) => ({
    ...app,
    drive(...args) {
      directDrives += 1
      return app.drive(...args)
    },
    async driveFromRecovery(input) {
      const gate = armed
      try {
        return await app.driveFromRecovery(input)
      } finally {
        if (gate?.entered === true && !gate.ended) {
          gate.ended = true
          trace.push({ step: 'scan-ended', label: gate.label, tick: ticks })
        }
      }
    },
  })
  let assembly: LifecycleGovernanceAssembly | undefined
  function one<T>(statement: string, runId: string): T | undefined {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return db.prepare(statement).get(runId) as T | undefined
    } finally {
      db.close()
    }
  }
  function count(statement: string, runId: string): number {
    return one<{ n: number }>(statement, runId)?.n ?? 0
  }
  const meter = () => ({
    ticks,
    scanStarts,
    stateReads,
    directDrives,
    claims: claims.length,
    ordinaryCalls,
    models: models.length,
    resolutions: resolutions.length,
  })
  try {
    assembly = await createLifecycleGovernanceAssembly(
      options(path, fixture, {
        recoveryIntervalMs: interval,
        definitions: [
          {
            ...definitions[0]!,
            parameters: {
              type: 'object',
              properties: { id: { type: 'string' }, name: { type: 'string' } },
              required: ['id'],
              additionalProperties: false,
            },
            inputFields: ['name'],
          },
        ],
        syntheticModel: {
          model,
          async respond(input) {
            const authorizationRun = JSON.stringify(input.messages).includes('16b authorization candidate')
            models.push(input.runId)
            if (authorizationRun) {
              modelGate.entered = true
              await modelGate.promise
              return message([{ type: 'text', text: 'authorized once' }], 'stop')
            }
            return scripted(input)
          },
        },
        syntheticCapabilities: {
          async execute() {
            ordinaryCalls += 1
            ordinaryGate.entered = true
            await ordinaryGate.promise
            return { kind: 'succeeded', text: 'wait resolved once', isError: false, truncated: false }
          },
        },
      })
    )
    const base = await listen(assembly)
    const create = async (input: string) => {
      const response = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input }) })
      if (response.status !== 202) throw new Error(`admit ${response.status} ${await response.text()}`)
      return ((await response.json()) as { runId: string }).runId
    }
    const waitRun = await create('16b wait candidate')
    let waitId: string | undefined
    await waitFor(async () => {
      waitId = one<{ id: string }>("SELECT id FROM runtime_waits WHERE run_id=? AND status='open'", waitRun)?.id
      return waitId !== undefined
    })
    fixture.setModelAllowed(false)
    const resumeRun = await create('16b authorization candidate')
    let round: { round_id: string; revision: number; deadline: number } | undefined
    await waitFor(async () => {
      round = one("SELECT round_id, revision, deadline FROM runtime_lifecycle_authorization_rounds WHERE run_id=? AND status='open'", resumeRun)
      return round !== undefined
    })
    if (round === undefined || waitId === undefined) throw new Error('missing persisted wait or authorization')
    const command = { runId: resumeRun as never, roundId: round.round_id, requestRevision: round.revision, commandId: 'periodic-overlap-resume' as never }
    const trusted = { scope, authorizationRef: 'periodic-probe-reference' as never, isCurrent: () => true }
    const minted = assembly.mintResumeContext({
      scope,
      runId: command.runId,
      roundId: round.round_id,
      requestRevision: round.revision,
      validUntil: round.deadline,
    })
    expect(minted).toBeTruthy()
    const firstGate = makeGate('overlap')
    armed = firstGate
    await waitFor(async () => firstGate.entered)
    expect(firstGate.tick).toBeGreaterThan(firstGate.armedTick)
    expect(firstGate.ids).toEqual(expect.arrayContaining([waitRun, resumeRun]))
    const beforeCommands = meter()
    const submit = () =>
      fetch(`${base}/runs/${waitRun}/waits/${waitId}/input`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'idem-16b-periodic-wait' },
        body: JSON.stringify({ inputVersion: 1, values: { name: 'Ada' } }),
      })
    fixture.setModelAllowed(true)
    const waitRequest = submit()
    const resumed = await assembly.resumeAuthorization(trusted, command)
    expect(resumed.kind).toBe('ok')
    if (resumed.kind !== 'ok') throw new Error('resume winner missing')
    expect(resumed.value.wakeScheduler).toBe(true)
    await waitFor(async () => ordinaryGate.entered && modelGate.entered && ticks >= firstGate.tick + 2)
    const inFlight = meter()
    expect(inFlight.scanStarts).toBe(beforeCommands.scanStarts)
    expect(claims.slice(beforeCommands.claims)).toEqual(
      expect.arrayContaining([
        { runId: waitRun, epoch: 2 },
        { runId: resumeRun, epoch: 2 },
      ])
    )
    expect(inFlight.claims - beforeCommands.claims).toBe(2)
    trace.push({ step: 'both-command-ports-in-flight', ...inFlight })
    firstGate.release()
    await waitFor(async () => firstGate.ended)
    const afterScan = meter()
    expect(afterScan.claims).toBe(inFlight.claims)
    expect(afterScan.ordinaryCalls).toBe(inFlight.ordinaryCalls)
    expect(afterScan.models).toBe(inFlight.models)
    ordinaryGate.release()
    modelGate.release()
    const accepted = await waitRequest
    const acceptedBody = await accepted.json()
    expect(accepted.status).toBe(201)
    await waitFor(async () =>
      [waitRun, resumeRun].every((runId) => one<{ status: string }>('SELECT status FROM runtime_runs WHERE id=?', runId)?.status === 'completed')
    )
    expect(ordinaryCalls).toBe(1)
    expect(models.filter((runId) => runId === waitRun)).toHaveLength(2)
    expect(models.filter((runId) => runId === resumeRun)).toHaveLength(1)
    for (const runId of [waitRun, resumeRun]) {
      expect(count("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=? AND type='run.finished'", runId)).toBe(1)
      expect(count('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id=?', runId)).toBe(1)
    }
    expect(count("SELECT COUNT(*) AS n FROM runtime_lifecycle_receipts WHERE run_id=? AND kind='wait.input'", waitRun)).toBe(1)
    expect(count("SELECT COUNT(*) AS n FROM runtime_lifecycle_receipts WHERE run_id=? AND kind='authorization.resume'", resumeRun)).toBe(1)
    const done = [waitFactSnapshot(path, waitRun), waitFactSnapshot(path, resumeRun)]
    const replayGate = makeGate('replay-and-get')
    armed = replayGate
    await waitFor(async () => replayGate.entered)
    expect(replayGate.tick).toBeGreaterThan(replayGate.armedTick)
    expect(replayGate.ids).toEqual([])
    const beforeReplay = meter()
    const replay = await submit()
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(acceptedBody)
    const afterReplay = meter()
    expect(afterReplay).toEqual({
      ...beforeReplay,
      ticks: afterReplay.ticks,
      stateReads: beforeReplay.stateReads + 2,
      resolutions: beforeReplay.resolutions + 1,
    })
    expect(resolutions.at(-1)).toEqual({ status: 'ok', replayed: true })
    const get = await fetch(`${base}/runs/${resumeRun}/snapshot`, { headers })
    expect(get.status).toBe(200)
    expect(((await get.json()) as { run: { status: string } }).run.status).toBe('completed')
    const afterGet = meter()
    expect(afterGet).toEqual({ ...afterReplay, ticks: afterGet.ticks })
    expect([waitFactSnapshot(path, waitRun), waitFactSnapshot(path, resumeRun)]).toEqual(done)
    trace.push({ step: 'replay-and-get', beforeReplay, afterReplay, afterGet })
    replayGate.release()
    await waitFor(async () => replayGate.ended)
  } finally {
    console.log('16b command overlap trace', JSON.stringify({ trace, claims, models, ordinaryCalls, resolutions, meter: meter() }))
    armed?.release()
    ordinaryGate.release()
    modelGate.release()
    try {
      await assembly?.close()
    } finally {
      timer.mockRestore()
      recoveryProbeHooks.control = undefined
      recoveryProbeHooks.store = undefined
    }
  }
}, 12_000)

describe('A04-4 public reauthorize contract over real TCP', () => {
  it('publishes blocks, revises on 202, replays without writes and separates execution authority from read rights', async () => {
    const path = prepare('a04-4-reauthorize')
    const fixture = makeHost()
    fixture.setModelAllowed(false)
    let executionCalls = 0
    const host = {
      ...fixture.host,
      async authorizeRunExecution(input: {
        readonly scope: { readonly subjectId: string; readonly domainId: string }
        readonly runId: string
        readonly roundId?: string
        readonly requestRevision?: number
        readonly pendingStep?: string
        readonly checkpointRevision: number
        readonly noRound?: 'queued' | 'returned'
        readonly now: number
      }) {
        if (input.noRound !== undefined) {
          return {
            outcome: 'granted' as const,
            scope: input.scope,
            runId: input.runId,
            checkpointRevision: input.checkpointRevision,
            proofRef: 'queued-grant',
            grantValidUntil: input.now + 60_000,
          }
        }
        executionCalls += 1
        return {
          outcome: 'granted' as const,
          scope: input.scope,
          runId: input.runId,
          roundId: input.roundId ?? '',
          requestRevision: input.requestRevision ?? 0,
          pendingStep: input.pendingStep ?? '',
          checkpointRevision: input.checkpointRevision,
          proofRef: `exec-proof-${executionCalls}`,
          grantValidUntil: input.now + 60_000,
        }
      },
    }
    const assembly = await createLifecycleGovernanceAssembly(options(path, { ...fixture, host } as HostFixture, { recoveryIntervalMs: 5_000 }))
    assemblies.push(assembly)
    const base = await listen(assembly)
    const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }
    const created = await fetch(`${base}/runs`, { method: 'POST', headers, body: JSON.stringify({ input: 'reauthorize me' }) })
    expect(created.status).toBe(202)
    const { runId } = (await created.json()) as { runId: string }
    let snapshot:
      | {
          run: {
            status: string
            authorization?: { state: string; blockId: string; requestRevision: number; deadline: string }
          }
          lastEventSeq: number
        }
      | undefined
    await waitFor(async () => {
      const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
      if (response.status !== 200) return false
      snapshot = (await response.json()) as typeof snapshot
      return snapshot?.run.status === 'waiting' && snapshot.run.authorization !== undefined
    })
    const required = snapshot!.run.authorization!
    expect(required.state).toBe('required')
    expect(required.blockId).toMatch(/^blk_[0-9a-f]{32}$/)
    expect(required.requestRevision).toBe(1)
    const eventsAbort = new AbortController()
    const events = await fetch(`${base}/runs/${runId}/events`, { headers, signal: eventsAbort.signal })
    expect(events.status).toBe(200)
    const eventsReader = events.body!.getReader()
    const decoder = new TextDecoder()
    let eventsText = ''
    for (let index = 0; index < 20 && !eventsText.includes('"stream-ready"'); index += 1) {
      const chunk = await eventsReader.read()
      if (chunk.done) break
      eventsText += decoder.decode(chunk.value, { stream: true })
    }
    eventsAbort.abort()
    await eventsReader.cancel().catch(() => {})
    expect(eventsText).toContain(`"blockId":"${required.blockId}"`)
    expect(eventsText).toContain('"authorization":{"state":"required"')

    const missingKey = await fetch(`${base}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ blockId: required.blockId, requestRevision: required.requestRevision }),
    })
    expect(missingKey.status).toBe(200)
    expect(await missingKey.json()).toEqual({ error: 11455, code: 'invalid_idempotency_key' })

    const stale = await fetch(`${base}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'reauth-stale-1' },
      body: JSON.stringify({ blockId: `blk_${'0'.repeat(32)}`, requestRevision: required.requestRevision }),
    })
    expect(stale.status).toBe(200)
    expect(await stale.json()).toEqual({ error: 11481, code: 'stale_authorization_revision' })
    expect(executionCalls).toBe(0)

    const gate = { entered: () => {}, release: Promise.resolve() }
    let releaseGate!: () => void
    const gateEntered = new Promise<void>((resolve) => {
      gate.entered = resolve
    })
    gate.release = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    fixture.setAuthorityGate({ action: 'model.request', entered: gate.entered, release: gate.release })
    const accepted = await fetch(`${base}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'reauth-ok-1' },
      body: JSON.stringify({ blockId: required.blockId, requestRevision: required.requestRevision }),
    })
    expect(accepted.status).toBe(202)
    const acceptedBody = (await accepted.json()) as {
      runId: string
      blockId: string
      requestRevision: number
      acceptedRevision: number
      deadline: string
    }
    expect(Object.keys(acceptedBody).sort()).toEqual(['acceptedRevision', 'blockId', 'deadline', 'requestRevision', 'runId'])
    expect(acceptedBody).toEqual({
      runId,
      blockId: required.blockId,
      requestRevision: 1,
      acceptedRevision: 2,
      deadline: required.deadline,
    })
    expect(executionCalls).toBe(1)
    const afterAccept = (await (await fetch(`${base}/runs/${runId}/snapshot`, { headers })).json()) as {
      run: { authorization?: { state: string; blockId: string; requestRevision: number; deadline: string } }
    }
    expect(afterAccept.run.authorization).toEqual({
      state: 'accepted',
      blockId: required.blockId,
      requestRevision: 2,
      deadline: required.deadline,
    })
    const auditCount = (): number => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return (db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_run_audit WHERE run_id = ?').get(runId) as { n: number }).n
      } finally {
        db.close()
      }
    }
    const beforeReplay = auditCount()
    const replay = await fetch(`${base}/runs/${runId}/reauthorize`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': 'reauth-ok-1' },
      body: JSON.stringify({ blockId: required.blockId, requestRevision: required.requestRevision }),
    })
    expect(replay.status).toBe(202)
    expect(await replay.json()).toEqual(acceptedBody)
    expect(auditCount()).toBe(beforeReplay)
    expect(executionCalls).toBe(2)
    await gateEntered
    releaseGate()
    await assembly.close()
  }, 12_000)
})

describe('A04-4 D4-1 no-round revocation over real TCP', () => {
  const scope = { subjectId: 'actor_a', domainId: 'domain_a' }
  const headers = { 'x-test-subject': 'actor_a', 'x-test-domain': 'domain_a', 'content-type': 'application/json' }

  const revokedEcho = (input: RunExecutionAuthorizationBinding & { readonly now: number }): RunExecutionAuthorizationDecision => ({
    outcome: 'revoked',
    scope: input.scope,
    runId: input.runId,
    reason: 'execution-revoked',
    noRound: input.noRound,
    checkpointRevision: input.checkpointRevision,
    eventSequence: input.eventSequence,
    admissionSequence: input.admissionSequence,
    queueHeadRunId: input.queueHeadRunId ?? null,
    ownerEpoch: input.ownerEpoch,
    ...(input.startedAt === undefined ? {} : { startedAt: input.startedAt }),
    ...(input.pendingStep === undefined ? {} : { pendingStep: input.pendingStep }),
    ...(input.openWaitCount === undefined ? {} : { openWaitCount: input.openWaitCount }),
    proofRef: `proof-${input.runId}-${input.noRound}`,
    validUntil: input.now + 60_000,
  })

  it('revokes a queued non-head run without touching an active head and without outbound', async () => {
    const path = prepare('d4-1-queued-nonhead')
    const fixture = makeHost()
    let releaseModel!: () => void
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve
    })
    let modelEntered = false
    fixture.setAuthorityGate({
      action: 'model.request',
      entered: () => {
        modelEntered = true
      },
      release: modelGate,
    })
    const executionInputs: Array<RunExecutionAuthorizationBinding & { readonly now: number }> = []
    const host = {
      ...fixture.host,
      async authorizeRunExecution(input: RunExecutionAuthorizationBinding & { readonly now: number }) {
        executionInputs.push(input)
        if (input.noRound === 'queued' && input.queueHeadRunId !== input.runId) return revokedEcho(input)
        return {
          outcome: 'granted' as const,
          scope: input.scope,
          runId: input.runId,
          checkpointRevision: input.checkpointRevision,
          proofRef: 'queued-head-grant',
          grantValidUntil: input.now + 60_000,
        }
      },
    }
    let modelCalls = 0
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, { ...fixture, host } as HostFixture, {
        recoveryIntervalMs: 5_000,
        syntheticModel: {
          model,
          respond: () => {
            modelCalls += 1
            return scripted({ messages: [] })
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    try {
      const first = await fetch(`${base}/runs`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ input: 'active head', routes: [{ path: '/orders' }] }),
      })
      expect(first.status).toBe(202)
      const head = (await first.json()) as { runId: string; conversationId: string }
      await waitFor(async () => modelEntered)
      const second = await fetch(`${base}/runs`, {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'd4-1-queued-nonhead-second' },
        body: JSON.stringify({ input: 'queued non-head', conversationId: head.conversationId, routes: [{ path: '/orders' }] }),
      })
      expect(second.status).toBe(202)
      const queued = (await second.json()) as { runId: string }
      let queuedSnapshot: { run: { status: string; failure?: { code: string; retryable: boolean } } } | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${queued.runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        queuedSnapshot = (await response.json()) as typeof queuedSnapshot
        return queuedSnapshot?.run.status === 'failed'
      })
      expect(queuedSnapshot?.run.failure).toEqual({ code: 'AUTHORIZATION_REVOKED', message: '执行授权已撤销。', retryable: false })
      const headSnapshot = await fetch(`${base}/runs/${head.runId}/snapshot`, { headers })
      expect(headSnapshot.status).toBe(200)
      const headBody = (await headSnapshot.json()) as {
        run: { status: string; failure?: unknown; authorization?: unknown }
      }
      expect(headBody.run.status).toBe('running')
      expect(headBody.run.failure).toBeUndefined()
      expect(headBody.run.authorization).toBeUndefined()

      const queueProof = executionInputs.find((input) => input.runId === queued.runId)
      expect(queueProof).toMatchObject({
        noRound: 'queued',
        queueHeadRunId: head.runId,
        ownerEpoch: 0,
        openWaitCount: 0,
      })
      expect(queueProof?.queueHeadRunId).not.toBe(queued.runId)
      expect(queueProof?.startedAt).toBeUndefined()
      expect(queueProof?.pendingStep).toBeUndefined()
      expect(modelCalls).toBe(0)

      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT status, failure_code, failure_retryable, answer, started_at FROM runtime_runs WHERE id = ?').get(queued.runId)).toEqual({
          status: 'failed',
          failure_code: 'AUTHORIZATION_REVOKED',
          failure_retryable: 0,
          answer: null,
          started_at: null,
        })
        expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(queued.runId)).toEqual({
          owner_instance: null,
          owner_epoch: 0,
        })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(queued.runId)).toEqual({ n: 1 })
        expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(queued.runId)).toEqual({ n: 1 })
        expect(
          db
            .prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.status' AND payload LIKE '%\"authorization\"%'")
            .get(queued.runId)
        ).toEqual({ n: 0 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(queued.runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_authorization_blocks WHERE run_id = ?').get(queued.runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_batches WHERE run_id = ?').get(queued.runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_calls WHERE run_id = ?').get(queued.runId)).toEqual({ n: 0 })
        const audits = db
          .prepare('SELECT audit_id, kind, source, actor_ref, reason, round_id, round_revision FROM runtime_lifecycle_run_audit WHERE run_id = ?')
          .all(queued.runId) as Array<Record<string, unknown>>
        expect(audits).toHaveLength(1)
        expect(audits[0]).toMatchObject({
          kind: 'run.finalized',
          source: 'system',
          actor_ref: 'control',
          reason: 'revoked',
          round_id: null,
          round_revision: null,
        })
        const receipt = db
          .prepare("SELECT command_id, result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'")
          .get(queued.runId) as { command_id: string; result_json: string }
        expect(receipt.command_id.startsWith('a04-4:authorization-finalize:v1:')).toBe(true)
        const result = JSON.parse(receipt.result_json) as { authorization: Record<string, unknown>; revocationAuditId?: string }
        expect(result.revocationAuditId).toBe(audits[0]!.audit_id)
        expect(result.authorization.round).toBeNull()
        expect('causeAuditId' in result.authorization).toBe(false)
      } finally {
        db.close()
      }
    } finally {
      releaseModel()
    }
  }, 15_000)

  it('revokes a never-claimed queued head with queueHeadRunId bound to itself and zero outbound', async () => {
    const path = prepare('d4-1-queued-head')
    const seed = openLifecycleGovernedSqliteStore(path)
    let runId = ''
    try {
      const admitted = await seed.admission.acceptRun({
        scope,
        commandId: 'd4_1_queued_head_admit' as never,
        target: { kind: 'new-conversation', title: 'Queued head' },
        text: 'queued head',
        request: { requestDigest: 'c'.repeat(64) },
        now: 1_000,
      })
      if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error('admission failed')
      runId = admitted.value.value.run.id
    } finally {
      seed.close()
    }
    const fixture = makeHost()
    const inputs: Array<RunExecutionAuthorizationBinding & { readonly now: number }> = []
    let modelCalls = 0
    const host = {
      ...fixture.host,
      async authorizeRunExecution(input: RunExecutionAuthorizationBinding & { readonly now: number }) {
        inputs.push(input)
        return revokedEcho(input)
      },
    }
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, { ...fixture, host } as HostFixture, {
        recoveryIntervalMs: 20,
        syntheticModel: {
          model,
          respond: () => {
            modelCalls += 1
            return scripted({ messages: [] })
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    try {
      let snapshot: { run: { status: string; failure?: { code: string; message: string; retryable: boolean } } } | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        snapshot = (await response.json()) as typeof snapshot
        return snapshot?.run.status === 'failed'
      })
      expect(snapshot?.run.failure).toEqual({ code: 'AUTHORIZATION_REVOKED', message: '执行授权已撤销。', retryable: false })
      expect(inputs).toHaveLength(1)
      expect(inputs[0]).toMatchObject({
        runId,
        noRound: 'queued',
        queueHeadRunId: runId,
        ownerEpoch: 0,
        openWaitCount: 0,
      })
      expect(inputs[0]?.startedAt).toBeUndefined()
      expect(inputs[0]?.pendingStep).toBeUndefined()
      expect(modelCalls).toBe(0)
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT status, failure_code FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
          status: 'failed',
          failure_code: 'AUTHORIZATION_REVOKED',
        })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
        expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId)).toEqual({ n: 1 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_authorization_blocks WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        const audits = db.prepare('SELECT audit_id, kind, reason, round_id FROM runtime_lifecycle_run_audit WHERE run_id = ?').all(runId) as Array<
          Record<string, unknown>
        >
        expect(audits).toHaveLength(1)
        expect(audits[0]).toMatchObject({ kind: 'run.finalized', reason: 'revoked', round_id: null })
        const receipt = db.prepare("SELECT result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'").get(runId) as {
          result_json: string
        }
        expect((JSON.parse(receipt.result_json) as { revocationAuditId?: string }).revocationAuditId).toBe(audits[0]!.audit_id)
      } finally {
        db.close()
      }
    } finally {
      await assembly.close()
    }
  }, 12_000)

  it('revokes a safely returned no-round run with bound P, epoch and pending step', async () => {
    const path = prepare('d4-1-returned')
    const seed = openLifecycleGovernedSqliteStore(path)
    let runId = ''
    try {
      const admitted = await seed.admission.acceptRun({
        scope,
        commandId: 'd4_1_returned_admit' as never,
        target: { kind: 'new-conversation', title: 'Returned' },
        text: 'returned run',
        request: { requestDigest: 'a'.repeat(64) },
        now: 1_000,
      })
      if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error('admission failed')
      runId = admitted.value.value.run.id
      const claimed = await seed.lifecycle!.claimRun({
        scope,
        commandId: 'd4_1_returned_claim' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'old-owner', epoch: 1 },
        now: 2_000,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const released = await seed.lifecycle!.releaseRun({
        scope,
        commandId: 'd4_1_returned_release' as never,
        runId: runId as never,
        expectedCheckpointRevision: claimed.value.progress.checkpointRevision,
        owner: { instanceId: 'old-owner', epoch: 1 },
        now: 3_000,
      })
      if (!released.ok) throw new Error(released.failure.message)
    } finally {
      seed.close()
    }
    const fixture = makeHost()
    const inputs: Array<RunExecutionAuthorizationBinding & { readonly now: number }> = []
    let modelCalls = 0
    const host = {
      ...fixture.host,
      async authorizeRunExecution(input: RunExecutionAuthorizationBinding & { readonly now: number }) {
        inputs.push(input)
        return revokedEcho(input)
      },
    }
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, { ...fixture, host } as HostFixture, {
        recoveryIntervalMs: 20,
        syntheticModel: {
          model,
          respond: () => {
            modelCalls += 1
            return scripted({ messages: [] })
          },
        },
      })
    )
    assemblies.push(assembly)
    const base = await listen(assembly)
    try {
      let snapshot: { run: { status: string; failure?: { code: string; retryable: boolean } } } | undefined
      await waitFor(async () => {
        const response = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        if (response.status !== 200) return false
        snapshot = (await response.json()) as typeof snapshot
        return snapshot?.run.status === 'failed'
      })
      expect(snapshot?.run.failure).toEqual({ code: 'AUTHORIZATION_REVOKED', message: '执行授权已撤销。', retryable: false })
      expect(inputs).toHaveLength(1)
      expect(inputs[0]).toMatchObject({
        runId,
        noRound: 'returned',
        ownerEpoch: 1,
        queueHeadRunId: runId,
        openWaitCount: 0,
      })
      expect(inputs[0]?.startedAt).toEqual(expect.any(String))
      expect(inputs[0]?.pendingStep).toBe('model.request')
      expect(modelCalls).toBe(0)
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT status, failure_code, failure_retryable FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
          status: 'failed',
          failure_code: 'AUTHORIZATION_REVOKED',
          failure_retryable: 0,
        })
        expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual({
          owner_instance: null,
          owner_epoch: 1,
        })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_authorization_blocks WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
        expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId)).toEqual({ n: 1 })
        const audits = db.prepare('SELECT audit_id, kind, source, actor_ref, reason FROM runtime_lifecycle_run_audit WHERE run_id = ?').all(runId) as Array<
          Record<string, unknown>
        >
        expect(audits).toHaveLength(1)
        expect(audits[0]).toMatchObject({ kind: 'run.finalized', source: 'system', actor_ref: 'control', reason: 'revoked' })
        const receipt = db.prepare("SELECT result_json FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'").get(runId) as {
          result_json: string
        }
        const result = JSON.parse(receipt.result_json) as { authorization: Record<string, unknown>; revocationAuditId?: string }
        expect(result.revocationAuditId).toBe(audits[0]!.audit_id)
        expect(result.authorization.round).toBeNull()
        expect(result.authorization.ownerEpoch).toBe(1)
        expect('causeAuditId' in result.authorization).toBe(false)
      } finally {
        db.close()
      }
    } finally {
      await assembly.close()
    }
  }, 15_000)

  it('keeps active owner, unavailable authority and expired proof fail-closed with zero terminal or outbound', async () => {
    const cases: Array<{
      name: string
      mode: 'active' | 'unavailable' | 'expired-proof'
      expectRevokedCall: boolean
    }> = [
      { name: 'active', mode: 'active', expectRevokedCall: false },
      { name: 'unavailable', mode: 'unavailable', expectRevokedCall: true },
      { name: 'expired-proof', mode: 'expired-proof', expectRevokedCall: true },
    ]
    for (const item of cases) {
      const path = prepare(`d4-1-${item.name}`)
      const seed = openLifecycleGovernedSqliteStore(path)
      let seededRunId: string | undefined
      try {
        const admitted = await seed.admission.acceptRun({
          scope,
          commandId: `d4_1_${item.name}_admit` as never,
          target: { kind: 'new-conversation', title: item.name },
          text: item.name,
          request: { requestDigest: 'b'.repeat(64) },
          now: 1_000,
        })
        if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error('admission failed')
        seededRunId = admitted.value.value.run.id
        if (item.mode === 'active') {
          const claimed = await seed.lifecycle!.claimRun({
            scope,
            commandId: `d4_1_${item.name}_claim` as never,
            runId: seededRunId as never,
            expectedCheckpointRevision: 1,
            owner: { instanceId: 'live-owner', epoch: 1 },
            now: 2_000,
          })
          if (!claimed.ok) throw new Error(claimed.failure.message)
        }
      } finally {
        seed.close()
      }
      if (seededRunId === undefined) throw new Error('missing seeded run id')
      const runId = seededRunId
      const fixture = makeHost()
      let authorityCalls = 0
      let modelCalls = 0
      const host = {
        ...fixture.host,
        async authorizeRunExecution(input: RunExecutionAuthorizationBinding & { readonly now: number }) {
          authorityCalls += 1
          if (item.mode === 'unavailable') {
            return { outcome: 'unavailable' as const, scope: input.scope, runId: input.runId, reason: 'authority-unavailable' }
          }
          const decision = revokedEcho(input)
          if (item.mode === 'expired-proof' && decision.outcome === 'revoked') {
            return { ...decision, validUntil: input.now - 1 }
          }
          return decision
        },
      }
      const assembly = await createLifecycleGovernanceAssembly(
        options(path, { ...fixture, host } as HostFixture, {
          recoveryIntervalMs: 15,
          executionInstances: { isActive: async (instanceId) => instanceId === 'live-owner' },
          syntheticModel: {
            model,
            respond: () => {
              modelCalls += 1
              return scripted({ messages: [] })
            },
          },
        })
      )
      assemblies.push(assembly)
      const base = await listen(assembly)
      try {
        await new Promise((resolve) => setTimeout(resolve, 120))
        const snapshotResponse = await fetch(`${base}/runs/${runId}/snapshot`, { headers })
        expect(snapshotResponse.status).toBe(200)
        const snapshot = (await snapshotResponse.json()) as {
          run: { status: string; failure?: unknown }
        }
        expect(snapshot.run.status).toBe(item.mode === 'active' ? 'running' : 'queued')
        expect(snapshot.run.failure).toBeUndefined()
        expect(authorityCalls > 0).toBe(item.expectRevokedCall)
        expect(modelCalls).toBe(0)
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          expect(db.prepare('SELECT status, failure_code FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
            status: item.mode === 'active' ? 'running' : 'queued',
            failure_code: null,
          })
          expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
          expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId)).toEqual({ n: 0 })
          expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_run_audit WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
          expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
          expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_authorization_blocks WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
          expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_receipts WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
          expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual(
            item.mode === 'active' ? { owner_instance: 'live-owner', owner_epoch: 1 } : { owner_instance: null, owner_epoch: 0 }
          )
        } finally {
          db.close()
        }
      } finally {
        await assembly.close()
      }
    }
  }, 20_000)

  it('relocates a stale queued proof after a competing claim/release transaction commits and leaves one winner', async () => {
    const path = prepare('d4-1-relocate')
    const seed = openLifecycleGovernedSqliteStore(path)
    let runId = ''
    try {
      const admitted = await seed.admission.acceptRun({
        scope,
        commandId: 'd4_1_relocate_admit' as never,
        target: { kind: 'new-conversation', title: 'Relocate' },
        text: 'relocate me',
        request: { requestDigest: 'f'.repeat(64) },
        now: 1_000,
      })
      if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error('admission failed')
      runId = admitted.value.value.run.id
    } finally {
      seed.close()
    }
    const fixture = makeHost()
    const baseNow = fixture.now
    const inputs: Array<RunExecutionAuthorizationBinding & { readonly now: number }> = []
    let modelCalls = 0
    let injected = false
    const host = {
      ...fixture.host,
      async authorizeRunExecution(input: RunExecutionAuthorizationBinding & { readonly now: number }) {
        inputs.push(input)
        return revokedEcho(input)
      },
    }
    recoveryProbeHooks.store = (store) => {
      const lifecycle = store.lifecycle!
      const wrapped = {
        ...lifecycle,
        async finalizeAuthorization(input: Parameters<NonNullable<typeof lifecycle.finalizeAuthorization>>[0]) {
          if (!injected && input.round === null && input.noRound?.disposition === 'queued') {
            injected = true
            const competingClaim = await lifecycle.claimRun({
              scope: input.scope,
              commandId: 'd4_1_relocate_competing_claim' as never,
              runId: input.runId,
              expectedCheckpointRevision: input.expectedProgress.checkpointRevision,
              owner: { instanceId: 'relay-owner', epoch: 1 },
              now: baseNow + 10,
            })
            if (!competingClaim.ok) throw new Error(competingClaim.failure.message)
            const competingRelease = await lifecycle.releaseRun({
              scope: input.scope,
              commandId: 'd4_1_relocate_competing_release' as never,
              runId: input.runId,
              expectedCheckpointRevision: competingClaim.value.progress.checkpointRevision,
              owner: { instanceId: 'relay-owner', epoch: 1 },
              now: baseNow + 20,
            })
            if (!competingRelease.ok) throw new Error(competingRelease.failure.message)
            fixture.now = baseNow + 100
          }
          return lifecycle.finalizeAuthorization!(input)
        },
      }
      Object.defineProperty(store, 'lifecycle', { value: wrapped })
      return store
    }
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, { ...fixture, host } as HostFixture, {
        recoveryIntervalMs: 600_000,
        syntheticModel: {
          model,
          respond: () => {
            modelCalls += 1
            return scripted({ messages: [] })
          },
        },
      })
    )
    assemblies.push(assembly)
    const statusOf = (): string | undefined => {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return (db.prepare('SELECT status FROM runtime_runs WHERE id = ?').get(runId) as { status?: string } | undefined)?.status
      } finally {
        db.close()
      }
    }
    try {
      await waitFor(async () => statusOf() === 'failed')
      expect(injected).toBe(true)
      expect(inputs.length).toBeGreaterThanOrEqual(2)
      expect(inputs[0]).toMatchObject({ runId, noRound: 'queued', ownerEpoch: 0 })
      const oldEventSequence = inputs[0]!.eventSequence!
      expect(inputs[1]).toMatchObject({ runId, noRound: 'returned', ownerEpoch: 1, pendingStep: 'model.request' })
      expect(inputs[1]!.eventSequence).toBeGreaterThan(oldEventSequence)
      expect(modelCalls).toBe(0)
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT status, failure_code FROM runtime_runs WHERE id = ?').get(runId)).toEqual({
          status: 'failed',
          failure_code: 'AUTHORIZATION_REVOKED',
        })
        expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual({
          owner_instance: null,
          owner_epoch: 1,
        })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
        expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId)).toEqual({ n: 1 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_run_audit WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
        expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'").get(runId)).toEqual({ n: 1 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_authorization_blocks WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        const audits = db.prepare('SELECT kind, reason, round_id FROM runtime_lifecycle_run_audit WHERE run_id = ?').all(runId) as Array<
          Record<string, unknown>
        >
        expect(audits).toHaveLength(1)
        expect(audits[0]).toMatchObject({ kind: 'run.finalized', reason: 'revoked', round_id: null })
      } finally {
        db.close()
      }
    } finally {
      recoveryProbeHooks.store = undefined
    }
  }, 20_000)

  it('revokes a returned no-round run from the invalidation entry point with the long timer disabled', async () => {
    const path = prepare('d4-1-invalidation')
    const fixture = makeHost()
    const inputs: Array<RunExecutionAuthorizationBinding & { readonly now: number }> = []
    let captured: (() => void) | undefined
    let liveStore: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    const host = {
      ...fixture.host,
      async authorizeRunExecution(input: RunExecutionAuthorizationBinding & { readonly now: number }) {
        inputs.push(input)
        return revokedEcho(input)
      },
      observeInvalidation(_input: { readonly scope: typeof scope; readonly proofRef: string; readonly runId?: string }, listener: () => void) {
        captured = listener
        return () => {
          if (captured === listener) captured = undefined
        }
      },
    }
    recoveryProbeHooks.store = (store) => {
      liveStore = store
      return store
    }
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, { ...fixture, host } as HostFixture, {
        recoveryIntervalMs: 600_000,
        syntheticModel: { model, respond: () => scripted({ messages: [] }) },
      })
    )
    assemblies.push(assembly)
    try {
      await new Promise((resolve) => setTimeout(resolve, 50))
      const seed = liveStore
      if (seed === undefined) throw new Error('missing live store')
      const admitted = await seed.admission.acceptRun({
        scope,
        commandId: 'd4_1_invalidation_admit' as never,
        target: { kind: 'new-conversation', title: 'Invalidation' },
        text: 'invalidation run',
        request: { requestDigest: 'e'.repeat(64) },
        now: 1_000,
      })
      if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error('admission failed')
      const runId = admitted.value.value.run.id
      const claimed = await seed.lifecycle!.claimRun({
        scope,
        commandId: 'd4_1_invalidation_claim' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'old-owner', epoch: 1 },
        now: fixture.now + 10,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const released = await seed.lifecycle!.releaseRun({
        scope,
        commandId: 'd4_1_invalidation_release' as never,
        runId: runId as never,
        expectedCheckpointRevision: claimed.value.progress.checkpointRevision,
        owner: { instanceId: 'old-owner', epoch: 1 },
        now: fixture.now + 20,
      })
      if (!released.ok) throw new Error(released.failure.message)
      const statusOf = (): string | undefined => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return (db.prepare('SELECT status FROM runtime_runs WHERE id = ?').get(runId) as { status?: string } | undefined)?.status
        } finally {
          db.close()
        }
      }
      const cleanup = assembly.delivery.observeInvalidation({ scope, proofRef: 'proof-invalidation' as never, runId: runId as never }, () => {})
      expect(captured).toBeDefined()
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(statusOf()).toBe('queued')
      expect(inputs).toHaveLength(0)
      captured!()
      await waitFor(async () => statusOf() === 'failed')
      cleanup()
      expect(inputs).toHaveLength(1)
      expect(inputs[0]).toMatchObject({ runId, noRound: 'returned', ownerEpoch: 1, pendingStep: 'model.request' })
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
        expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId)).toEqual({ n: 1 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_run_audit WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
        expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'").get(runId)).toEqual({
          n: 1,
        })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_authorization_blocks WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual({
          owner_instance: null,
          owner_epoch: 1,
        })
      } finally {
        db.close()
      }
    } finally {
      recoveryProbeHooks.store = undefined
    }
  }, 15_000)

  it('revokes a returned no-round run from the periodic recovery entry point', async () => {
    const path = prepare('d4-1-periodic')
    const fixture = makeHost()
    const inputs: Array<RunExecutionAuthorizationBinding & { readonly now: number }> = []
    let liveStore: ReturnType<typeof openLifecycleGovernedSqliteStore> | undefined
    const host = {
      ...fixture.host,
      async authorizeRunExecution(input: RunExecutionAuthorizationBinding & { readonly now: number }) {
        inputs.push(input)
        return revokedEcho(input)
      },
    }
    recoveryProbeHooks.store = (store) => {
      liveStore = store
      return store
    }
    const assembly = await createLifecycleGovernanceAssembly(
      options(path, { ...fixture, host } as HostFixture, {
        recoveryIntervalMs: 15,
        syntheticModel: { model, respond: () => scripted({ messages: [] }) },
      })
    )
    assemblies.push(assembly)
    try {
      await new Promise((resolve) => setTimeout(resolve, 50))
      const seed = liveStore
      if (seed === undefined) throw new Error('missing live store')
      const admitted = await seed.admission.acceptRun({
        scope,
        commandId: 'd4_1_periodic_admit' as never,
        target: { kind: 'new-conversation', title: 'Periodic' },
        text: 'periodic run',
        request: { requestDigest: 'd'.repeat(64) },
        now: 1_000,
      })
      if (!admitted.ok || admitted.value.kind !== 'committed') throw new Error('admission failed')
      const runId = admitted.value.value.run.id
      const claimed = await seed.lifecycle!.claimRun({
        scope,
        commandId: 'd4_1_periodic_claim' as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner: { instanceId: 'old-owner', epoch: 1 },
        now: fixture.now + 10,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const released = await seed.lifecycle!.releaseRun({
        scope,
        commandId: 'd4_1_periodic_release' as never,
        runId: runId as never,
        expectedCheckpointRevision: claimed.value.progress.checkpointRevision,
        owner: { instanceId: 'old-owner', epoch: 1 },
        now: fixture.now + 20,
      })
      if (!released.ok) throw new Error(released.failure.message)
      const statusOf = (): string | undefined => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          return (db.prepare('SELECT status FROM runtime_runs WHERE id = ?').get(runId) as { status?: string } | undefined)?.status
        } finally {
          db.close()
        }
      }
      await waitFor(async () => statusOf() === 'failed')
      expect(inputs).toHaveLength(1)
      expect(inputs[0]).toMatchObject({ runId, noRound: 'returned', ownerEpoch: 1, pendingStep: 'model.request' })
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_terminals WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
        expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id = ? AND type = 'run.finished'").get(runId)).toEqual({ n: 1 })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_run_audit WHERE run_id = ?').get(runId)).toEqual({ n: 1 })
        expect(db.prepare("SELECT COUNT(*) AS n FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'").get(runId)).toEqual({
          n: 1,
        })
        expect(db.prepare('SELECT COUNT(*) AS n FROM runtime_lifecycle_authorization_rounds WHERE run_id = ?').get(runId)).toEqual({ n: 0 })
        expect(db.prepare('SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?').get(runId)).toEqual({
          owner_instance: null,
          owner_epoch: 1,
        })
      } finally {
        db.close()
      }
    } finally {
      recoveryProbeHooks.store = undefined
    }
  }, 15_000)
})
