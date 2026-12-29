import { Agent, createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import type { FastifyRequest } from 'fastify'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-capset/node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  enableLifecycleGovernance,
  openLifecycleGovernedSqliteStore,
  openSqliteStore,
  type LifecycleGovernedSqliteStore,
} from '@eosway/lodestar-persistence/sqlite'
import type { AuthorityPort, LifecyclePersistence, ModelContextBody, TrustedScope } from '@eosway/lodestar-control'

import { bootstrap, type GovernedBootstrapDeps } from '../../support/integration/legacy-assembly/bootstrap.js'
import { createGovernedLifecycleRuntime, createModelGrantController } from '../../../src/assembly/governance.js'
import { createBoundModelStream } from '../../../src/assembly/lifecycle-driver.js'
import { createLifecycleModelExecution } from '../../support/integration/lifecycle-model-execution.js'
import type { EnvSource } from '../../../src/env/index.js'
import type { GovernanceHost } from '../../../src/identity.js'
import type { ServerLogger } from '../../../src/logging.js'
import { createModelService } from '../../../src/model.js'
import { loadSchemas } from '../../../src/schemas.js'
import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

const lifecycleOpenState = vi.hoisted(() => ({
  calls: 0,
  interceptors: [] as Array<(store: LifecycleGovernedSqliteStore) => void>,
}))
interface LocalModuleMock {
  readonly path: string
  readonly factory: () => Promise<Partial<unknown>> | Partial<unknown>
}
type LocalBootstrap = {
  readonly bootstrap: typeof import('../../support/integration/legacy-assembly/bootstrap.js').bootstrap
  readonly restore: () => Promise<void>
}
async function loadBootstrapWithLocalMocks(mocks: readonly LocalModuleMock[]): Promise<LocalBootstrap> {
  vi.resetModules()
  const restore = async (): Promise<void> => {
    for (const mock of mocks) vi.doUnmock(mock.path)
    vi.resetModules()
  }
  try {
    for (const mock of mocks) vi.doMock(mock.path, mock.factory)
    const loaded = await import('../../support/integration/legacy-assembly/bootstrap.js')
    return { bootstrap: loaded.bootstrap, restore }
  } catch (error) {
    await restore()
    throw error
  }
}
interface LegacyBoundaryCounts {
  coordinatorConstructs: number
  coordinatorRecoverCalls: number
  waitServiceConstructs: number
}
function legacyModuleMocks(counts: LegacyBoundaryCounts): readonly LocalModuleMock[] {
  return [
    {
      path: '../../../src/run/coordinator/index.js',
      factory: async () => {
        const actual = await vi.importActual<typeof import('../../../src/run/coordinator/index.js')>('../../../src/run/coordinator/index.js')
        return {
          ...actual,
          createRunCoordinator(options: Parameters<typeof actual.createRunCoordinator>[0]) {
            counts.coordinatorConstructs += 1
            const coordinator = actual.createRunCoordinator(options)
            return new Proxy(coordinator, {
              get(target, property) {
                const value = Reflect.get(target, property, target)
                if (property === 'recover' && typeof value === 'function') {
                  return (...args: unknown[]) => {
                    counts.coordinatorRecoverCalls += 1
                    return (value as (...innerArgs: unknown[]) => unknown).apply(target, args)
                  }
                }
                return typeof value === 'function' ? value.bind(target) : value
              },
            })
          },
        }
      },
    },
    {
      path: '../../../src/run/waits/index.js',
      factory: async () => {
        const actual = await vi.importActual<typeof import('../../../src/run/waits/index.js')>('../../../src/run/waits/index.js')
        class CountingWaitService extends actual.WaitService {
          constructor(options: ConstructorParameters<typeof actual.WaitService>[0]) {
            super(options)
            counts.waitServiceConstructs += 1
          }
        }
        return { ...actual, WaitService: CountingWaitService }
      },
    },
  ]
}

vi.mock('@eosway/lodestar-persistence/sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eosway/lodestar-persistence/sqlite')>()
  return {
    ...actual,
    openLifecycleGovernedSqliteStore(path: string) {
      lifecycleOpenState.calls += 1
      const store = actual.openLifecycleGovernedSqliteStore(path)
      for (const intercept of lifecycleOpenState.interceptors) intercept(store)
      return store
    },
  }
})

const MODEL_ID = 'p01-loopback-model'
const USER_SENTINEL = 'P01_USER_SENTINEL_6f8d'
const ANSWER_TEXT = 'P01 governed no-tool answer'
const GRANT_SENTINEL = 'P01_PERMISSION_SENTINEL_9c1e'

const tempDirs: string[] = []
function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-p01-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

function prepareLifecycle(prefix: string): string {
  const path = tempDbPath(prefix)
  const base = openSqliteStore(path)
  base.close()
  enableLifecycleGovernance(path)
  return path
}

let minimalCapsetPromise: Promise<Awaited<ReturnType<typeof loadCapsetFromDisk>>> | undefined
function minimalCapset(): Promise<Awaited<ReturnType<typeof loadCapsetFromDisk>>> {
  if (minimalCapsetPromise === undefined) {
    minimalCapsetPromise = (async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lodestar-p01-capset-'))
      try {
        writeFileSync(
          join(dir, 'capset.json'),
          JSON.stringify({ name: 'p01-minimal', version: '0.1.0', requiresKernel: '>=0.0.0', capabilities: { supported: [] } }),
          'utf8'
        )
        return await loadCapsetFromDisk({ dir, schemas: loadSchemas(), dataScopePolicy: 'off' })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })()
  }
  return minimalCapsetPromise
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function baseEnv(modelUrl: string, databasePath: string, overrides: EnvSource = {}): EnvSource {
  return {
    BACKEND_BASE_URL: 'http://127.0.0.1:1',
    CAPSET_DIR: '/tmp/capset',
    MODEL_BASE_URL: modelUrl,
    MODEL_API_KEY: 'p01-model-key',
    MODEL_ID,
    LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
    LODESTAR_SCOPE_POLICY: 'off',
    IDENTITY_MODE: 'dev',
    ACTOR_ID: 'actor-test',
    LODESTAR_DB_PATH: databasePath,
    LODESTAR_APPROVAL_SWEEP_MS: '1000',
    LODESTAR_RUNTIME_MODE: 'governed',
    ...overrides,
  }
}

class TestLogger {
  level = 'info'
  readonly warns: Array<{ readonly fields: unknown; readonly message: string }> = []
  trace(): void {}
  debug(): void {}
  info(): void {}
  warn(fields: unknown, message?: string): void {
    this.warns.push({ fields, message: message ?? '' })
  }
  error(): void {}
  fatal(): void {}
  silent(): void {}
  child(): TestLogger {
    return this
  }
}

interface ModelRequestRecord {
  readonly method: string
  readonly url: string
  readonly headers: Record<string, string | string[] | undefined>
  readonly rawBody: string
  readonly body: unknown
}

interface ModelServerFixture {
  readonly baseUrl: string
  readonly requests: ModelRequestRecord[]
  readonly finished: number
  readonly server: Server
  setText(text: string): void
  setHold(hold: (() => Promise<void>) | undefined): void
  close(): Promise<void>
}

async function startModelServer(input: { readonly text?: string; readonly hold?: () => Promise<void> } = {}): Promise<ModelServerFixture> {
  let text = input.text ?? ANSWER_TEXT
  let hold = input.hold
  let finished = 0
  const requests: ModelRequestRecord[] = []
  const port = await findSafeLoopbackPort()
  const server = createHttpServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let body: unknown
    try {
      body = JSON.parse(rawBody) as unknown
    } catch {
      body = rawBody
    }
    requests.push({
      method: request.method ?? '',
      url: request.url ?? '',
      headers: { ...request.headers },
      rawBody,
      body,
    })
    try {
      if (hold !== undefined) await hold()
    } catch {
      response.destroy()
      return
    }
    if (response.destroyed) return
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const id = `chatcmpl-p01-${requests.length}`
    const send = (delta: Record<string, unknown>, finishReason: string | null = null): void => {
      response.write(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created: 1_700_000_000,
          model: MODEL_ID,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`
      )
    }
    send({ role: 'assistant', content: text })
    send({}, 'stop')
    response.write('data: [DONE]\n\n')
    response.end()
    finished += 1
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    get finished() {
      return finished
    },
    server,
    setText(next) {
      text = next
    },
    setHold(next) {
      hold = next
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

interface HostFixture {
  readonly host: GovernanceHost
  readonly calls: Array<{ readonly action: string; readonly purpose: string; readonly target: string; readonly fieldScope?: readonly string[] }>
  readonly now: () => number
  setNow(value: number): void
  setModelAllowed(allowed: boolean): void
  setGrantTtl(ttl: number | undefined): void
  setAuthorityGate(gate: { readonly action?: string; readonly entered: () => void; readonly release: Promise<void> } | undefined): void
  readonly revoke: () => void
}

function makeHost(): HostFixture {
  let now = 1_700_000_000_000
  let revoked = false
  let modelAllowed = true
  let grantTtl: number | undefined
  let authorityGate: { readonly action?: string; readonly entered: () => void; readonly release: Promise<void> } | undefined
  const listeners = new Set<() => void>()
  const calls: HostFixture['calls'] = []
  const fixture: HostFixture = {
    calls,
    now: () => now,
    setNow(value) {
      now = value
    },
    setModelAllowed(allowed) {
      modelAllowed = allowed
    },
    setGrantTtl(ttl) {
      grantTtl = ttl
    },
    setAuthorityGate(gate) {
      authorityGate = gate
    },
    revoke() {
      revoked = true
      for (const listener of [...listeners]) listener()
    },
    host: {
      authority: {
        async authorize(request) {
          calls.push({
            action: request.action,
            purpose: request.purpose,
            target: request.target,
            ...(request.fieldScope === undefined ? {} : { fieldScope: request.fieldScope }),
          })
          if (authorityGate !== undefined && (authorityGate.action === undefined || authorityGate.action === request.action)) {
            authorityGate.entered()
            await authorityGate.release
          }
          if (request.purpose === 'model' && !modelAllowed) {
            return { outcome: 'denied', reason: 'host-denied' }
          }
          return {
            outcome: 'granted',
            scope: request.scope,
            validUntil: now + (grantTtl ?? 60_000),
            proofRef: `${GRANT_SENTINEL}_${request.purpose}_${calls.length}`,
            fieldScope: request.fieldScope,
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
          context: {
            scope: { subjectId: subject, domainId: domain },
            authorizationRef: `ref-${subject}`,
            isCurrent: () => !revoked,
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
    },
  }
  return fixture
}

function query<T>(path: string, sql: string, ...params: Array<string | number | null>): T[] {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare(sql).all(...params) as T[]
  } finally {
    db.close()
  }
}

function queryOne<T>(path: string, sql: string, ...params: Array<string | number | null>): T | undefined {
  return query<T>(path, sql, ...params)[0]
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() >= deadline) throw new Error('condition timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function waitTerminal(path: string, runId: string): Promise<Record<string, unknown>> {
  return waitFor(() => queryOne<Record<string, unknown>>(path, 'SELECT * FROM runtime_lifecycle_terminals WHERE run_id = ?', runId))
}

async function agentRequest(
  agent: Agent,
  port: number,
  method: string,
  path: string,
  body?: string
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        agent,
        headers: {
          ...headers(),
          ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }),
        },
      },
      (response) => {
        let data = ''
        response.on('data', (chunk: Buffer) => {
          data += chunk.toString('utf8')
        })
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: data }))
      }
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}
function headers(): Record<string, string> {
  return {
    'x-test-subject': 'actor_p01',
    'x-test-domain': 'domain_p01',
    'content-type': 'application/json',
    authorization: 'Bearer p01',
  }
}

function governedDeps(host: GovernanceHost, logger: TestLogger, listen?: GovernedBootstrapDeps['listen']): GovernedBootstrapDeps {
  return {
    governed: { governanceHost: host },
    logger: logger as unknown as ServerLogger,
    signals: false,
    loadCapset: () => minimalCapset(),
    ...(listen === undefined ? {} : { listen }),
  }
}

async function listenOnSafePort(app: Parameters<NonNullable<GovernedBootstrapDeps['listen']>>[0]): Promise<string> {
  return app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
}

function installOpenInterceptor(intercept: (store: LifecycleGovernedSqliteStore) => void): () => void {
  lifecycleOpenState.interceptors.push(intercept)
  return () => {
    const index = lifecycleOpenState.interceptors.indexOf(intercept)
    if (index >= 0) lifecycleOpenState.interceptors.splice(index, 1)
  }
}

function patchLifecycleMethod(
  store: LifecycleGovernedSqliteStore,
  name: keyof LifecyclePersistence,
  make: (original: (...args: never[]) => Promise<unknown>) => (...args: never[]) => Promise<unknown>
): () => void {
  const raw = store.lifecycle as unknown as Record<string, unknown>
  const original = raw[name as string] as (...args: never[]) => Promise<unknown>
  raw[name as string] = make(original)
  return () => {
    raw[name as string] = original
  }
}

async function seedQueuedRun(path: string, prefix: string): Promise<{ readonly runId: string; readonly conversationId: string }> {
  const store = openLifecycleGovernedSqliteStore(path)
  try {
    const accepted = await store.admission.acceptRun({
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      commandId: `${prefix}_accept` as never,
      target: { kind: 'new-conversation', title: `P01 ${prefix}` },
      text: `${prefix} input`,
      request: { requestDigest: 'a'.repeat(64) },
      now: 1_000,
    })
    if (!accepted.ok || accepted.value.kind !== 'committed') throw new Error('seed admission failed')
    return { runId: accepted.value.value.run.id, conversationId: accepted.value.value.run.conversationId }
  } finally {
    store.close()
  }
}

function installFinalizeTrigger(path: string, runId: string): void {
  const quotedRunId = runId.replace(/'/g, "''")
  const db = new DatabaseSync(path)
  try {
    db.exec(
      `CREATE TRIGGER p01_finalize_abort BEFORE INSERT ON runtime_lifecycle_terminals ` +
        `WHEN NEW.run_id = '${quotedRunId}' BEGIN SELECT RAISE(ABORT, 'p01 injected finalize fault'); END`
    )
  } finally {
    db.close()
  }
}

function dropFinalizeTrigger(path: string): void {
  const db = new DatabaseSync(path)
  try {
    db.exec('DROP TRIGGER IF EXISTS p01_finalize_abort')
  } finally {
    db.close()
  }
}

function hasFinalizeTrigger(path: string): boolean {
  return queryOne<{ name: string }>(path, "SELECT name FROM main.sqlite_master WHERE type = 'trigger' AND name = 'p01_finalize_abort'") !== undefined
}
function reopenAndClose(path: string): void {
  const reopened = openLifecycleGovernedSqliteStore(path)
  reopened.close()
}

interface ScenarioFailure {
  readonly error: unknown
}

async function runCleanupSteps(steps: readonly (() => unknown)[]): Promise<unknown[]> {
  const failures: unknown[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      failures.push(error)
    }
  }
  return failures
}

function combinedScenarioFailure(primary: ScenarioFailure | undefined, cleanupFailures: readonly unknown[]): ScenarioFailure | undefined {
  if (primary !== undefined) {
    return {
      error: cleanupFailures.length > 0 ? new AggregateError([primary.error, ...cleanupFailures], 'test failure and cleanup failure(s)') : primary.error,
    }
  }
  if (cleanupFailures.length === 0) return undefined
  return {
    error: cleanupFailures.length === 1 ? cleanupFailures[0] : new AggregateError(cleanupFailures, 'multiple cleanup failures'),
  }
}

async function seedQueuedRuns(path: string, prefix: string, count: number): Promise<string[]> {
  const store = openLifecycleGovernedSqliteStore(path)
  const runIds: string[] = []
  try {
    for (let index = 0; index < count; index += 1) {
      const accepted = await store.admission.acceptRun({
        scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
        commandId: `${prefix}_${index}_accept` as never,
        target: { kind: 'new-conversation', title: `P01 ${prefix} ${index}` },
        text: `${prefix} input ${index}`,
        request: { requestDigest: 'a'.repeat(64) },
        now: 1_000 + index,
      })
      if (!accepted.ok || accepted.value.kind !== 'committed') throw new Error('seed admission failed')
      runIds.push(accepted.value.value.run.id)
    }
    return runIds
  } finally {
    store.close()
  }
}

async function seedPendingVerificationRuns(path: string, prefix: string, count: number): Promise<string[]> {
  const scope = { subjectId: 'actor_p01', domainId: 'domain_p01' }
  const store = openLifecycleGovernedSqliteStore(path)
  const runIds: string[] = []
  try {
    const lifecycle = store.lifecycle!
    for (let index = 0; index < count; index += 1) {
      const tag = `${prefix}_${String(index).padStart(3, '0')}`
      const accepted = await store.admission.acceptRun({
        scope,
        commandId: `${tag}_accept` as never,
        target: { kind: 'new-conversation', title: `P01 verify ${index}` },
        text: `${tag} seed write`,
        request: { requestDigest: 'a'.repeat(64) },
        now: 1_000,
        routes: [{ path: '/orders' }],
      })
      if (!accepted.ok || accepted.value.kind !== 'committed') throw new Error('seed admission failed')
      const runId = accepted.value.value.run.id
      runIds.push(runId)
      const operationId = `op_${tag}`
      const dispatchId = `dispatch_${tag}`
      const batchId = `batch_${tag}`
      const waitId = `wait_${tag}`
      const seedOwner = { instanceId: `inst_${tag}`, epoch: 1 }
      const claimed = await lifecycle.claimRun({
        scope,
        commandId: `${tag}_claim` as never,
        runId: runId as never,
        expectedCheckpointRevision: 1,
        owner: seedOwner,
        now: 2_000,
      })
      if (!claimed.ok) throw new Error(claimed.failure.message)
      const planned = await lifecycle.recordBatchPlan({
        scope,
        commandId: `${tag}_plan` as never,
        runId: runId as never,
        owner: seedOwner,
        expectedCheckpointRevision: 1,
        now: 2_001,
        batchId: batchId as never,
        assistantEntryId: `entry_${tag}`,
        assistantText: 'confirming write',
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
        commandId: `${tag}_approve` as never,
        runId: runId as never,
        waitId: waitId as never,
        expectedInputRevision: 1,
        decision: { kind: 'approve', submissionId: '', approvedBy: scope.subjectId },
        now: 2_002,
      })
      if (!approved.ok || approved.value.approval === undefined) throw new Error('seed approval missing')
      const consumed = await lifecycle.consumeWriteDispatch({
        scope,
        commandId: `${tag}_consume` as never,
        runId: runId as never,
        owner: seedOwner,
        operationId: operationId as never,
        expectedCheckpointRevision: 3,
        expectedInputRevision: 1,
        capabilityRevision: '1' as never,
        bindingRevision: 'binding-write',
        approval: approved.value.approval,
        permissionRef: `perm_${tag}` as never,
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
        commandId: `${tag}_unknown` as never,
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
        commandId: `${tag}_final` as never,
        runId: runId as never,
        expectedCheckpointRevision: afterUnknown.value.checkpointRevision,
        expectedOwner: seedOwner,
        outcome: 'cancelled',
        cancelRequested: true,
        now: 2_030,
      })
      if (!finalized.ok) throw new Error(finalized.failure.message)
    }
    return runIds
  } finally {
    store.close()
  }
}

function writeGovernedChildScript(path: string): void {
  const lines = [
    "import { createRequire } from 'node:module'",
    "import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'",
    "import { resolve } from 'node:path'",
    "import { pathToFileURL } from 'node:url'",
    'const serverDir = process.argv[2]',
    'const scenario = JSON.parse(process.argv[3])',
    "const require = createRequire(resolve(serverDir, 'package.json'))",
    "const viteEntry = require.resolve('vite')",
    'const { createServer } = await import(pathToFileURL(viteEntry).href)',
    "const repoRoot = resolve(serverDir, '../..')",
    "const packages = resolve(repoRoot, 'packages')",
    'const alias = {',
    "  '@eosway/lodestar-runtime': resolve(packages, 'lodestar-runtime/src/index.ts'),",
    "  '@eosway/lodestar-spec': resolve(packages, 'lodestar-spec/src/index.ts'),",
    "  '@eosway/lodestar-core': resolve(packages, 'lodestar-core/src/index.ts'),",
    "  '@eosway/lodestar-capset/node': resolve(packages, 'lodestar-capset/src/node/index.ts'),",
    "  '@eosway/lodestar-capset': resolve(packages, 'lodestar-capset/src/index.ts'),",
    "  '@eosway/lodestar-client': resolve(packages, 'lodestar-client/src/index.ts'),",
    '}',
    "  const sqliteActual = resolve(packages, 'lodestar-persistence/src/sqlite/index.ts').replace(/\\\\/g, '/')",
    "  const wrapperId = String.fromCharCode(0) + 'p01-sqlite-finalize-observer'",
    '  const markerLiteral = JSON.stringify(scenario.finalizeFailureFile ?? null)',
    "  const vite = await createServer({ configFile: false, root: repoRoot, logLevel: 'silent', appType: 'custom', server: { middlewareMode: true, hmr: false }, resolve: { alias }, optimizeDeps: { noDiscovery: true }, plugins: [{ name: 'p01-sqlite-finalize-observer', enforce: 'pre', resolveId(id) { if (id === '@eosway/lodestar-persistence/sqlite') return wrapperId }, load(id) { if (id !== wrapperId) return null; const actualLiteral = JSON.stringify(sqliteActual); const marker = markerLiteral; return `import * as actual from ${actualLiteral}; import { writeFileSync as writeMarker } from 'node:fs'; export * from ${actualLiteral}; export function openLifecycleGovernedSqliteStore(path) { const store = actual.openLifecycleGovernedSqliteStore(path); const raw = store.lifecycle; const original = raw.finalizeRun; raw.finalizeRun = async (...args) => { const result = await original(...args); if (result && result.ok === false && ${marker}) writeMarker(${marker}, JSON.stringify({ pid: process.pid })); return result }; return store }` } }] })",
    'try {',
    "  const { bootstrap } = await vite.ssrLoadModule(resolve(serverDir, 'test/support/integration/legacy-assembly/bootstrap.ts').replace(/\\\\/g, '/'))",
    '  let now = 1700000000000',
    '  let seq = 0',
    '  const host = {',
    '    authority: {',
    '      async authorize(request) {',
    '        seq += 1',
    "        const proofRef = 'proof_' + process.pid + '_' + seq",
    "        appendFileSync(scenario.authorityLog, JSON.stringify({ pid: process.pid, action: request.action, purpose: request.purpose, target: request.target, proofRef }) + '\\n')",
    "        return { outcome: 'granted', scope: request.scope, validUntil: now + 60000, proofRef, fieldScope: request.fieldScope }",
    '      },',
    '    },',
    '    clock: { now: () => now },',
    '    async resolveTrustedRequest(request) {',
    "      const subject = request.headers['x-test-subject']",
    "      const domain = request.headers['x-test-domain']",
    "      if (typeof subject !== 'string' || typeof domain !== 'string') return { kind: 'identity-error', code: 'missing_identity' }",
    "      return { kind: 'trusted', context: { scope: { subjectId: subject, domainId: domain }, authorizationRef: 'child_ref', isCurrent: () => true } }",
    '    },',
    '    observeInvalidation() { return () => {} },',
    '  }',
    "  const logger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, silent() {}, child() { return this } }",
    "  const capsetDir = resolve(scenario.dbPath, '..', 'p01-child-capset')",
    '  mkdirSync(capsetDir, { recursive: true })',
    "  writeFileSync(resolve(capsetDir, 'capset.json'), JSON.stringify({ name: 'p01-child-min', version: '0.1.0', requiresKernel: '>=0.0.0', capabilities: { supported: [] } }))",
    '  const env = {',
    "    BACKEND_BASE_URL: 'http://127.0.0.1:1', CAPSET_DIR: capsetDir, MODEL_BASE_URL: scenario.modelBaseUrl,",
    "    MODEL_API_KEY: 'p01-model-key', MODEL_ID: 'p01-loopback-model', LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',",
    "    LODESTAR_SCOPE_POLICY: 'off', IDENTITY_MODE: 'dev', ACTOR_ID: 'actor-test',",
    "    LODESTAR_DB_PATH: scenario.dbPath, LODESTAR_APPROVAL_SWEEP_MS: scenario.approvalSweepMs, LODESTAR_RUNTIME_MODE: 'governed',",
    '  }',
    "  const deps = { governed: { governanceHost: host }, logger, signals: false, listen: async (app) => app.listen({ port: scenario.port, host: '127.0.0.1' }) }",
    '  const waitStop = async () => {',
    '    const deadline = Date.now() + 20000',
    '    while (Date.now() < deadline) {',
    '      if (existsSync(scenario.stopFile)) return',
    '      await new Promise((resolveWait) => setTimeout(resolveWait, 10))',
    '    }',
    "    throw new Error('child stop timeout')",
    '  }',
    '  const writeReady = (value) => writeFileSync(scenario.readyFile, JSON.stringify(value))',
    "  writeReady({ pid: process.pid, phase: 'starting' })",
    '  const booted = await bootstrap(env, deps)',
    "  const address = booted.address.replace(/\\/$/, '')",
    "  if (scenario.mode === 'initial') {",
    "    const headers = { 'x-test-subject': 'actor_p01', 'x-test-domain': 'domain_p01', 'content-type': 'application/json', authorization: 'Bearer child' }",
    "    const response = await fetch(address + '/runs', { method: 'POST', headers: { ...headers, 'idempotency-key': scenario.idempotencyKey }, body: JSON.stringify({ input: scenario.userSentinel }) })",
    "    if (response.status !== 202) throw new Error('child create failed ' + response.status + ' ' + await response.text())",
    '    const body = await response.json()',
    "    writeReady({ pid: process.pid, phase: 'submitted', runId: body.runId, address, port: scenario.port })",
    '    await waitStop()',
    '    await booted.close()',
    "    writeFileSync(scenario.doneFile, JSON.stringify({ pid: process.pid, phase: 'closed' }))",
    '  } else {',
    "    writeReady({ pid: process.pid, phase: 'recovered', address, port: scenario.port })",
    '    await waitStop()',
    '    await booted.close()',
    "    writeFileSync(scenario.doneFile, JSON.stringify({ pid: process.pid, phase: 'closed' }))",
    '  }',
    '} catch (error) {',
    '  try { writeFileSync(scenario.errorFile, String(error && error.stack ? error.stack : error)) } catch {}',
    '  process.exitCode = 3',
    '} finally {',
    '  await vite.close()',
    '}',
  ]
  writeFileSync(path, lines.join('\n'), 'utf8')
}

function readJsonFile<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return undefined
  }
}

function readAuthorityLog(
  path: string
): Array<{ readonly pid: number; readonly action: string; readonly purpose: string; readonly target: string; readonly proofRef?: string }> {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map(
      (line) =>
        JSON.parse(line) as { readonly pid: number; readonly action: string; readonly purpose: string; readonly target: string; readonly proofRef?: string }
    )
}

function attemptOfTarget(target: string): string | undefined {
  const match = /\/model\/attempts\/([^/]+)$/.exec(target)
  return match?.[1]
}

function spawnGovernedChild(scriptPath: string, serverDir: string, scenario: Record<string, unknown>) {
  const child = spawn(process.execPath, [scriptPath, serverDir, JSON.stringify(scenario)], {
    cwd: serverDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8')
  })
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  const exit = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
  })
  return { child, exit, output: () => ({ stdout, stderr }) }
}
const CHILD_EXIT_TIMEOUT_MS = 5_000
interface ChildExitRecord {
  confirmed: boolean
  killRequested: boolean
  result?: { readonly code: number | null; readonly signal: NodeJS.Signals | null }
}
async function waitChildExitWithin(
  exit: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>,
  timeoutMs: number
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined> {
  return new Promise((resolveWait) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolveWait(undefined)
    }, timeoutMs)
    void exit.then((result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveWait(result)
    })
  })
}
async function awaitChildExitBounded(
  child: ReturnType<typeof spawnGovernedChild>,
  label: string,
  record: ChildExitRecord,
  timeoutMs = CHILD_EXIT_TIMEOUT_MS
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  const first = await waitChildExitWithin(child.exit, timeoutMs)
  if (first !== undefined) {
    record.confirmed = true
    record.result = first
    return first
  }
  record.killRequested = true
  child.child.kill()
  const afterKill = await waitChildExitWithin(child.exit, timeoutMs)
  if (afterKill === undefined) throw new Error(`${label} did not exit after kill`)
  record.confirmed = true
  record.result = afterKill
  throw new Error(`${label} timed out waiting for stop and was killed`)
}
function modelServiceFor(server: ModelServerFixture) {
  return createModelService({
    baseUrl: server.baseUrl,
    apiKey: 'p01-model-key',
    modelId: MODEL_ID,
    thinkingFormat: 'qwen-chat-template',
  })
}

function directContext(
  runId: string,
  text: string,
  scope: { readonly subjectId: string; readonly domainId: string } = { subjectId: 'actor_p01', domainId: 'domain_p01' }
): ModelContextBody {
  return {
    runId,
    conversationId: 'conv_direct',
    scope,
    throughSequence: 1,
    entries: [
      {
        id: 'entry_direct_1',
        seq: 1,
        kind: 'user_input',
        createdAt: '2026-12-26T00:00:00.000Z',
        runId,
        userText: text,
      },
    ],
    lastSequence: 1,
  }
}

function directPrepareInput(
  runId: string,
  attemptId: string,
  text = USER_SENTINEL,
  scope: { readonly subjectId: string; readonly domainId: string } = { subjectId: 'actor_p01', domainId: 'domain_p01' }
) {
  return {
    scope,
    runId,
    conversationId: 'conv_direct',
    owner: { instanceId: 'inst_direct', epoch: 1 },
    committedProgress: { checkpointRevision: 1, eventSequence: 1 },
    context: directContext(runId, text, scope),
    attemptId,
  }
}

function registerDirectGrant(
  controller: ReturnType<typeof createModelGrantController>,
  input: { readonly scope: TrustedScope; readonly runId: string; readonly attemptId: string; readonly proofRef: string; readonly validUntil: number }
): AuthorityPort {
  const base: AuthorityPort = {
    async authorize(request) {
      return {
        outcome: 'granted',
        scope: request.scope,
        validUntil: input.validUntil,
        proofRef: input.proofRef,
        fieldScope: request.fieldScope,
      }
    },
  }
  return controller.authority(base)
}
describe('P01 normal startup governed dialogue', () => {
  it('rejects an invalid LODESTAR_RUNTIME_MODE before opening SQLite, acquiring the lock or listening', async () => {
    const path = prepareLifecycle('invalid-mode')
    const before = readFileSync(path)
    const logger = new TestLogger()
    let listenCalls = 0
    let caught: unknown
    try {
      await bootstrap(baseEnv('http://127.0.0.1:1', path, { LODESTAR_RUNTIME_MODE: 'GOVERNED' }), {
        governed: { governanceHost: makeHost().host },
        logger: logger as unknown as ServerLogger,
        signals: false,
        listen: async () => {
          listenCalls += 1
          return 'http://127.0.0.1:1'
        },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ name: 'EnvError', fields: { variable: 'LODESTAR_RUNTIME_MODE', value: 'GOVERNED' } })
    expect(listenCalls).toBe(0)
    expect(existsSync(`${path}.lock`)).toBe(false)
    expect(readFileSync(path)).toEqual(before)
  })

  it('parses LODESTAR_RUNTIME_MODE before normal bootstrap opens the governed store or starts listening', async () => {
    const path = prepareLifecycle('parse-before-open')
    const logger = new TestLogger()
    let listenCalls = 0
    await expect(
      bootstrap(baseEnv('http://127.0.0.1:1', path, { LODESTAR_RUNTIME_MODE: ' ordinary ' }), {
        governed: { governanceHost: makeHost().host },
        logger: logger as unknown as ServerLogger,
        signals: false,
        listen: async () => {
          listenCalls += 1
          return 'http://127.0.0.1:1'
        },
      })
    ).rejects.toMatchObject({ name: 'EnvError', fields: { variable: 'LODESTAR_RUNTIME_MODE', value: ' ordinary ' } })
    expect(listenCalls).toBe(0)
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('selects ordinary without opening a governed store or starting governance recovery when LODESTAR_RUNTIME_MODE is unset', async () => {
    const path = prepareLifecycle('default-ordinary')
    const logger = new TestLogger()
    let loadCalls = 0
    let listenCalls = 0
    const env = baseEnv('http://127.0.0.1:1', path)
    delete (env as Record<string, unknown>).LODESTAR_RUNTIME_MODE
    await expect(
      bootstrap(env, {
        logger: logger as unknown as ServerLogger,
        signals: false,
        loadCapset: async () => {
          loadCalls += 1
          return {} as never
        },
        listen: async () => {
          listenCalls += 1
          return 'http://127.0.0.1:1'
        },
      })
    ).rejects.toMatchObject({ name: 'PersistenceError' })
    expect(loadCalls).toBe(0)
    expect(listenCalls).toBe(0)
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('fails closed when governed mode lacks a trusted GovernanceHost', async () => {
    const path = prepareLifecycle('missing-host')
    const before = readFileSync(path)
    const logger = new TestLogger()
    let listenCalls = 0
    let caught: unknown
    try {
      await bootstrap(baseEnv('http://127.0.0.1:1', path), {
        logger: logger as unknown as ServerLogger,
        signals: false,
        listen: async () => {
          listenCalls += 1
          return 'http://127.0.0.1:1'
        },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ name: 'EnvError', fields: { variable: 'LODESTAR_RUNTIME_MODE' } })
    expect(listenCalls).toBe(0)
    expect(existsSync(`${path}.lock`)).toBe(false)
    expect(readFileSync(path)).toEqual(before)
  })

  it('does not fall back to ordinary startup when the governed host is missing', async () => {
    const path = prepareLifecycle('no-fallback')
    const logger = new TestLogger()
    let ordinaryOpenCalls = 0
    let listenCalls = 0
    const deps = {
      logger: logger as unknown as ServerLogger,
      signals: false,
      listen: async () => {
        listenCalls += 1
        return 'http://127.0.0.1:1'
      },
      openStore: () => {
        ordinaryOpenCalls += 1
        throw new Error('ordinary opener must not be called')
      },
    } as unknown as GovernedBootstrapDeps
    await expect(bootstrap(baseEnv('http://127.0.0.1:1', path), deps)).rejects.toMatchObject({
      name: 'EnvError',
      fields: { variable: 'LODESTAR_RUNTIME_MODE' },
    })
    expect(ordinaryOpenCalls).toBe(0)
    expect(listenCalls).toBe(0)
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it.each([undefined, 'ordinary', 'governed'])('built dist main requires a GovernanceHost with runtime mode %s', async (runtimeMode) => {
    const path = tempDbPath('dist-main-no-host')
    const dir = dirname(path)
    const markerPath = join(dir, 'b1-preload-installed.json')
    const attemptsPath = join(dir, 'b1-listen-attempts.jsonl')
    const preloadPath = join(dir, 'b1-listen-observer.mjs')
    const port = await findSafeLoopbackPort()
    const serverDir = resolve(import.meta.dirname, '../../..')
    const mainPath = resolve(serverDir, 'dist/main.js')
    writeFileSync(
      preloadPath,
      [
        "import { appendFileSync, writeFileSync } from 'node:fs'",
        "import { Server } from 'node:net'",
        'const markerPath = process.env.P01_B1_PRELOAD_MARKER',
        'const attemptsPath = process.env.P01_B1_LISTEN_ATTEMPTS',
        'const originalListen = Server.prototype.listen',
        'Server.prototype.listen = function (...args) {',
        "  if (typeof attemptsPath === 'string' && attemptsPath.length > 0) {",
        "    appendFileSync(attemptsPath, JSON.stringify({ pid: process.pid, argc: args.length }) + '\\n')",
        '  }',
        '  return originalListen.apply(this, args)',
        '}',
        "if (typeof markerPath === 'string' && markerPath.length > 0) {",
        "  writeFileSync(markerPath, JSON.stringify({ pid: process.pid, installed: true, wrapped: Server.prototype.listen !== originalListen }) + '\\n')",
        '}',
      ].join('\n'),
      'utf8'
    )
    const child = spawn(process.execPath, ['--import', pathToFileURL(preloadPath).href, mainPath], {
      cwd: serverDir,
      env: {
        ...process.env,
        ...baseEnv('http://127.0.0.1:1', path),
        PORT: String(port),
        LODESTAR_RUNTIME_MODE: runtimeMode,
        P01_B1_PRELOAD_MARKER: markerPath,
        P01_B1_LISTEN_ATTEMPTS: attemptsPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        child.kill()
        rejectExit(new Error('dist/main.js did not exit'))
      }, 10_000)
      child.once('exit', (code) => {
        clearTimeout(timer)
        resolveExit(code)
      })
    })
    expect(exitCode).toBe(1)
    expect(existsSync(mainPath)).toBe(true)
    expect(stdout).toBe('')
    expect(stderr.trim()).toBe('governance_host_required: Start with @eosway/lodestar-server/governed and supply a GovernanceHost.')
    expect(stderr).not.toContain('    at ')
    expect(stderr).not.toContain('lodestar-server listening')
    const preloadMarker = readJsonFile<{ readonly pid?: number; readonly installed?: boolean; readonly wrapped?: boolean }>(markerPath)
    expect(preloadMarker).toMatchObject({ pid: child.pid, installed: true, wrapped: true })
    expect(existsSync(attemptsPath) ? readFileSync(attemptsPath, 'utf8') : '').toBe('')
    expect(existsSync(path)).toBe(false)
    expect(existsSync(`${path}.lock`)).toBe(false)
    const probe = createNetServer()
    await new Promise<void>((resolveProbe, rejectProbe) => {
      probe.once('error', rejectProbe)
      probe.listen(port, '127.0.0.1', () => resolveProbe())
    })
    await new Promise<void>((resolveProbe) => probe.close(() => resolveProbe()))
  })

  it('normal startup completes a real governed no-tool dialogue with one model grant and terminal facts', async () => {
    const counts: LegacyBoundaryCounts = {
      coordinatorConstructs: 0,
      coordinatorRecoverCalls: 0,
      waitServiceConstructs: 0,
    }
    const path = prepareLifecycle('happy')
    let local: LocalBootstrap | undefined
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let modelServer: ModelServerFixture | undefined
    let primary: ScenarioFailure | undefined
    try {
      const server = await startModelServer()
      modelServer = server
      const hostFixture = makeHost()
      const logger = new TestLogger()
      const loaded = await loadBootstrapWithLocalMocks(legacyModuleMocks(counts))
      local = loaded
      const runtime = await loaded.bootstrap(baseEnv(server.baseUrl, path), governedDeps(hostFixture.host, logger, listenOnSafePort))
      booted = runtime
      expect(runtime.mode).toBe('governed')
      expect(runtime.activePaths).toEqual(['lifecycle'])
      expect('composed' in runtime).toBe(false)
      expect(existsSync(`${path}.lock`)).toBe(true)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals')?.count).toBe(0)

      const first = await fetch(`${runtime.address}/runs`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': 'p01-happy-key' },
        body: JSON.stringify({ input: USER_SENTINEL }),
      })
      expect(first.status).toBe(202)
      const firstBody = (await first.json()) as { readonly runId: string; readonly conversationId: string; readonly replayed?: boolean }
      expect(firstBody.replayed).toBeUndefined()

      const second = await fetch(`${runtime.address}/runs`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': 'p01-happy-key' },
        body: JSON.stringify({ input: USER_SENTINEL }),
      })
      expect(second.status).toBe(202)
      const secondBody = (await second.json()) as { readonly runId: string; readonly conversationId: string; readonly replayed?: boolean }
      expect(secondBody.replayed).toBe(true)
      expect(secondBody.runId).toBe(firstBody.runId)
      expect(secondBody.conversationId).toBe(firstBody.conversationId)

      const terminal = await waitTerminal(path, firstBody.runId)
      expect(terminal).toMatchObject({ run_id: firstBody.runId, outcome: 'completed' })
      expect(typeof terminal.answer_entry_id).toBe('string')
      expect(Number(terminal.event_seq)).toBeGreaterThanOrEqual(1)

      const run = queryOne<Record<string, unknown>>(path, 'SELECT * FROM runtime_runs WHERE id = ?', firstBody.runId)
      expect(run).toMatchObject({ status: 'completed', answer: ANSWER_TEXT })

      const entries = query<Record<string, unknown>>(
        path,
        'SELECT kind, user_text, assistant_text FROM runtime_session_entries WHERE conversation_id = ? ORDER BY seq',
        firstBody.conversationId
      )
      expect(entries).toEqual([
        { kind: 'user_input', user_text: USER_SENTINEL, assistant_text: null },
        { kind: 'assistant_message', user_text: null, assistant_text: ANSWER_TEXT },
      ])

      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_governance_run_admissions')?.count).toBe(1)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_operations')?.count).toBe(0)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_waits')?.count).toBe(0)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_batches')?.count).toBe(0)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_calls')?.count).toBe(0)
      expect(queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE kind = 'run.finalize'")?.count).toBe(1)
      const events = query<Record<string, unknown>>(path, 'SELECT seq, type FROM runtime_events WHERE run_id = ? ORDER BY seq', firstBody.runId)
      expect(events.length).toBeGreaterThanOrEqual(2)
      expect(events[events.length - 1]?.type).toBe('run.finished')

      expect(server.requests).toHaveLength(1)
      const request = server.requests[0]!
      expect(request.method).toBe('POST')
      expect(request.url).toContain('/chat/completions')
      expect(request.rawBody).toContain(USER_SENTINEL)
      expect(request.rawBody).not.toContain(GRANT_SENTINEL)
      expect(JSON.stringify(request.headers)).not.toContain(GRANT_SENTINEL)
      const body = request.body as { readonly tools?: unknown; readonly messages?: unknown }
      expect(body.tools === undefined || (Array.isArray(body.tools) && body.tools.length === 0)).toBe(true)
      expect(JSON.stringify(body)).not.toContain(GRANT_SENTINEL)
      const modelProof = hostFixture.calls.find((call) => call.action === 'model.request')
      expect(modelProof).toBeDefined()
      expect(modelProof?.purpose).toBe('model')
      expect(modelProof?.target).toMatch(new RegExp(`^/runs/${firstBody.runId}/model/attempts/attempt_`))

      // Duplicate key must not create a second model request.
      expect(server.requests).toHaveLength(1)
      expect(counts).toMatchObject({
        coordinatorConstructs: 0,
        coordinatorRecoverCalls: 0,
        waitServiceConstructs: 0,
      })
    } catch (error) {
      primary = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => (booted === undefined ? undefined : booted.close()),
      () => (modelServer === undefined ? undefined : modelServer.close()),
      () => (local === undefined ? undefined : local.restore()),
    ])
    const combined = combinedScenarioFailure(primary, cleanupFailures)
    if (combined !== undefined) throw combined.error
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('listenFailureRecordsOneAttemptZeroSuccessAndNoLiveListener', async () => {
    const path = prepareLifecycle('listen-fail')
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let listenAttempts = 0
    let listenSuccesses = 0
    const heldPort = await findSafeLoopbackPort()
    const blocker = createHttpServer(() => {})
    await new Promise<void>((resolve) => blocker.listen(heldPort, '127.0.0.1', () => resolve()))
    try {
      let caught: unknown
      try {
        await bootstrap(baseEnv(modelServer.baseUrl, path), {
          ...governedDeps(hostFixture.host, logger),
          listen: async (app) => {
            listenAttempts += 1
            const address = await app.listen({ port: heldPort, host: '127.0.0.1' })
            listenSuccesses += 1
            return address
          },
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(listenAttempts).toBe(1)
      expect(listenSuccesses).toBe(0)
      expect(existsSync(`${path}.lock`)).toBe(false)
    } finally {
      blocker.closeAllConnections?.()
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
      await modelServer.close()
    }
    // No governed listener remained alive on the port after the failed start.
    const probe = createNetServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(heldPort, '127.0.0.1', () => resolve())
    })
    await new Promise<void>((resolve) => probe.close(() => resolve()))
  })

  it('rejects initial recovery on scope enumeration failure', async () => {
    const path = prepareLifecycle('recovery-scope-fail')
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let listenCalls = 0
    let realCalls = 0
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'listRecoveryScopes', (original) => async () => {
        await original()
        realCalls += 1
        return { ok: false, failure: { kind: 'storage-failure', message: 'injected scope failure' } }
      })
    })
    let unexpectedBooted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let primaryFailure: ScenarioFailure | undefined
    try {
      await expect(
        bootstrap(
          baseEnv(modelServer.baseUrl, path),
          governedDeps(hostFixture.host, logger, async () => {
            listenCalls += 1
            return 'http://127.0.0.1:1'
          })
        ).then((booted) => {
          unexpectedBooted = booted
          return undefined
        })
      ).rejects.toThrow(/initial recovery listRecoveryScopes failed/)
      expect(realCalls).toBe(1)
      expect(listenCalls).toBe(0)
      expect(existsSync(`${path}.lock`)).toBe(false)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals')?.count).toBe(0)
    } catch (error) {
      primaryFailure = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => restore(),
      () => (unexpectedBooted === undefined ? undefined : unexpectedBooted.close()),
      () => reopenAndClose(path),
      () => modelServer.close(),
    ])
    const failure = combinedScenarioFailure(primaryFailure, cleanupFailures)
    if (failure !== undefined) throw failure.error
  })

  it('rejects initial recovery on expired wait scan failure', async () => {
    const path = prepareLifecycle('recovery-wait-fail')
    await seedQueuedRun(path, 'wait_fail')
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let listenCalls = 0
    let realCalls = 0
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'readExpiredWaits', (original) => async (...args) => {
        await original(...args)
        realCalls += 1
        return { ok: false, failure: { kind: 'storage-failure', message: 'injected wait failure' } }
      })
    })
    let unexpectedBooted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let primaryFailure: ScenarioFailure | undefined
    try {
      await expect(
        bootstrap(
          baseEnv(modelServer.baseUrl, path),
          governedDeps(hostFixture.host, logger, async () => {
            listenCalls += 1
            return 'http://127.0.0.1:1'
          })
        ).then((booted) => {
          unexpectedBooted = booted
          return undefined
        })
      ).rejects.toThrow(/initial recovery readExpiredWaits failed/)
      expect(realCalls).toBeGreaterThanOrEqual(1)
      expect(listenCalls).toBe(0)
      expect(existsSync(`${path}.lock`)).toBe(false)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals')?.count).toBe(0)
    } catch (error) {
      primaryFailure = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => restore(),
      () => (unexpectedBooted === undefined ? undefined : unexpectedBooted.close()),
      () => reopenAndClose(path),
      () => modelServer.close(),
    ])
    const failure = combinedScenarioFailure(primaryFailure, cleanupFailures)
    if (failure !== undefined) throw failure.error
  })

  it('rejects initial recovery on a driven run state storage failure', async () => {
    const path = prepareLifecycle('recovery-state-storage')
    const seeded = await seedQueuedRun(path, 'state_storage')
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let listenCalls = 0
    let realCalls = 0
    const seenInputs: unknown[] = []
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'readLifecycleRunState', (original) => async (...args) => {
        const result = await original(...args)
        realCalls += 1
        seenInputs.push(args[0])
        if (realCalls === 1) return { ok: false, failure: { kind: 'storage-failure', message: 'injected state failure' } }
        return result
      })
    })
    let unexpectedBooted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let primaryFailure: ScenarioFailure | undefined
    try {
      await expect(
        bootstrap(
          baseEnv(modelServer.baseUrl, path),
          governedDeps(hostFixture.host, logger, async () => {
            listenCalls += 1
            return 'http://127.0.0.1:1'
          })
        ).then((booted) => {
          unexpectedBooted = booted
          return undefined
        })
      ).rejects.toThrow(/initial recovery readLifecycleRunState failed/)
      expect(realCalls).toBeGreaterThanOrEqual(1)
      expect(seenInputs[0]).toMatchObject({ runId: seeded.runId })
      expect(listenCalls).toBe(0)
      expect(existsSync(`${path}.lock`)).toBe(false)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals')?.count).toBe(0)
      expect(modelServer.requests).toHaveLength(0)
    } catch (error) {
      primaryFailure = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => restore(),
      () => (unexpectedBooted === undefined ? undefined : unexpectedBooted.close()),
      () => reopenAndClose(path),
      () => modelServer.close(),
    ])
    const failure = combinedScenarioFailure(primaryFailure, cleanupFailures)
    if (failure !== undefined) throw failure.error
  })

  it('preserves a driven run state not-found as a normal initial recovery stop', async () => {
    const path = prepareLifecycle('recovery-state-notfound')
    const seeded = await seedQueuedRun(path, 'state_notfound')
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let realCalls = 0
    let listenCalls = 0
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'readLifecycleRunState', (original) => async (...args) => {
        const result = await original(...args)
        realCalls += 1
        if (realCalls === 1) return { ok: false, failure: { kind: 'not-found', message: 'injected not-found' } }
        return result
      })
    })
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    try {
      booted = await bootstrap(
        baseEnv(modelServer.baseUrl, path),
        governedDeps(hostFixture.host, logger, async (app) => {
          listenCalls += 1
          return listenOnSafePort(app)
        })
      )
      expect(booted.mode).toBe('governed')
      expect(realCalls).toBeGreaterThanOrEqual(1)
      expect(listenCalls).toBe(1)
      expect(modelServer.requests).toHaveLength(0)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals')?.count).toBe(0)
      expect(queryOne<{ status: string }>(path, 'SELECT status FROM runtime_runs WHERE id = ?', seeded.runId)?.status).toBe('queued')
    } finally {
      restore()
      if (booted !== undefined && 'close' in booted) await booted.close()
      await modelServer.close()
    }
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('does not start listening while initial recovery is blocked', async () => {
    const path = prepareLifecycle('recovery-blocked')
    await seedQueuedRun(path, 'blocked')
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let listenCalls = 0
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'readRecoveryPage', (original) => async (...args) => {
        entered()
        await gate
        return original(...args)
      })
    })
    let bootstrapSettled:
      { readonly kind: 'resolved'; readonly booted: Awaited<ReturnType<typeof bootstrap>> } | { readonly kind: 'rejected'; readonly error: unknown } | undefined
    const bootstrapPromise = bootstrap(
      baseEnv(modelServer.baseUrl, path),
      governedDeps(hostFixture.host, logger, async (app) => {
        listenCalls += 1
        return listenOnSafePort(app)
      })
    ).then(
      (booted) => {
        bootstrapSettled = { kind: 'resolved', booted }
        return booted
      },
      (error: unknown) => {
        bootstrapSettled = { kind: 'rejected', error }
        throw error
      }
    )
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let primaryFailure: ScenarioFailure | undefined
    try {
      await enteredPromise
      expect(listenCalls).toBe(0)
      release()
      booted = await bootstrapPromise
      expect(booted.mode).toBe('governed')
      expect(listenCalls).toBe(1)
    } catch (error) {
      primaryFailure = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => restore(),
      () => {
        release()
      },
      async () => {
        if (booted !== undefined) {
          await booted.close()
          return
        }
        if (bootstrapSettled?.kind === 'resolved') {
          await bootstrapSettled.booted.close()
          return
        }
        if (bootstrapSettled?.kind === 'rejected') return
        const settledBooted = await bootstrapPromise
        await settledBooted.close()
      },
      () => modelServer.close(),
    ])
    const failure = combinedScenarioFailure(primaryFailure, cleanupFailures)
    if (failure !== undefined) throw failure.error
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('governedInitialRecoveryCompletesBeforeListenAndStorageFailureNeverListens', async () => {
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    const barrierPath = prepareLifecycle('recovery-order-barrier')
    await seedQueuedRun(barrierPath, 'order_barrier')
    let barrierListenCalls = 0
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const restoreBarrier = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'readRecoveryPage', (original) => async (...args) => {
        entered()
        await gate
        return original(...args)
      })
    })
    let barrierSettled:
      { readonly kind: 'resolved'; readonly booted: Awaited<ReturnType<typeof bootstrap>> } | { readonly kind: 'rejected'; readonly error: unknown } | undefined
    let barrierBootstrapPromise: ReturnType<typeof bootstrap> | undefined
    let barrierBooted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let barrierPrimaryFailure: ScenarioFailure | undefined
    try {
      const bootstrapPromise = bootstrap(
        baseEnv(modelServer.baseUrl, barrierPath),
        governedDeps(hostFixture.host, logger, async (app) => {
          barrierListenCalls += 1
          return listenOnSafePort(app)
        })
      )
      barrierBootstrapPromise = bootstrapPromise.then(
        (booted) => {
          barrierSettled = { kind: 'resolved', booted }
          return booted
        },
        (error: unknown) => {
          barrierSettled = { kind: 'rejected', error }
          throw error
        }
      )
      await enteredPromise
      expect(barrierListenCalls).toBe(0)
      release()
      barrierBooted = await barrierBootstrapPromise
      expect(barrierBooted.mode).toBe('governed')
      expect(barrierListenCalls).toBe(1)
    } catch (error) {
      barrierPrimaryFailure = { error }
    }
    const barrierCleanupFailures = await runCleanupSteps([
      () => restoreBarrier(),
      () => {
        release()
      },
      async () => {
        if (barrierBooted !== undefined) {
          await barrierBooted.close()
          return
        }
        if (barrierSettled?.kind === 'resolved') {
          await barrierSettled.booted.close()
          return
        }
        if (barrierSettled?.kind === 'rejected') return
        if (barrierBootstrapPromise === undefined) return
        const settledBooted = await barrierBootstrapPromise
        await settledBooted.close()
      },
    ])
    let barrierFailure = combinedScenarioFailure(barrierPrimaryFailure, barrierCleanupFailures)
    if (barrierFailure !== undefined) {
      const serverCleanupFailures = await runCleanupSteps([() => modelServer.close()])
      barrierFailure = combinedScenarioFailure(barrierFailure, serverCleanupFailures)
    }
    if (barrierFailure !== undefined) throw barrierFailure.error
    expect(existsSync(`${barrierPath}.lock`)).toBe(false)

    const failurePath = prepareLifecycle('recovery-order-failure')
    await seedQueuedRun(failurePath, 'order_failure')
    const modelRequestsBeforeFailure = modelServer.requests.length
    let failureListenCalls = 0
    const restoreFailure = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'readLifecycleRunState', (original) => async (...args) => {
        const result = (await original(...args)) as { readonly ok: boolean }
        if (result.ok) return { ok: false, failure: { kind: 'storage-failure', message: 'injected order failure' } }
        return result
      })
    })
    let unexpectedBooted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let primaryFailure: ScenarioFailure | undefined
    try {
      await expect(
        bootstrap(
          baseEnv(modelServer.baseUrl, failurePath),
          governedDeps(hostFixture.host, logger, async () => {
            failureListenCalls += 1
            return 'http://127.0.0.1:1'
          })
        ).then((booted) => {
          unexpectedBooted = booted
          return undefined
        })
      ).rejects.toThrow(/initial recovery readLifecycleRunState failed/)
      expect(failureListenCalls).toBe(0)
      expect(existsSync(`${failurePath}.lock`)).toBe(false)
      expect(queryOne<{ count: number }>(failurePath, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals')?.count).toBe(0)
      expect(modelServer.requests).toHaveLength(modelRequestsBeforeFailure)
    } catch (error) {
      primaryFailure = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => restoreFailure(),
      () => (unexpectedBooted === undefined ? undefined : unexpectedBooted.close()),
      () => modelServer.close(),
    ])
    const failure = combinedScenarioFailure(primaryFailure, cleanupFailures)
    if (failure !== undefined) throw failure.error
  })

  it('leaves periodic recovery outside the initial read scope', async () => {
    const path = prepareLifecycle('periodic-scope')
    await seedQueuedRun(path, 'periodic')
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let phase: 'ok' | 'fail' = 'fail'
    let readCalls = 0
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'readRecoveryPage', (original) => async (...args) => {
        const result = await original(...args)
        readCalls += 1
        if (phase === 'fail') return { ok: false, failure: { kind: 'storage-failure', message: 'injected periodic failure' } }
        return result
      })
    })
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    try {
      phase = 'ok'
      booted = await bootstrap(
        baseEnv(modelServer.baseUrl, path, { LODESTAR_APPROVAL_SWEEP_MS: '1000' }),
        governedDeps(hostFixture.host, logger, async (app) => listenOnSafePort(app))
      )
      expect(booted.mode).toBe('governed')
      const afterInitial = readCalls
      expect(afterInitial).toBeGreaterThanOrEqual(1)
      phase = 'fail'
      const failedCall = await waitFor(() => (readCalls > afterInitial ? readCalls : undefined), 5_000)
      expect(failedCall).toBeGreaterThan(afterInitial)
      expect(logger.warns.filter((entry) => entry.message.includes('周期恢复扫描失败'))).toHaveLength(0)
      const alive = await fetch(`${booted.address}/capabilities`, { headers: headers() })
      expect(alive.status).toBe(200)
      const terminalBefore = queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals')?.count
      phase = 'ok'
      const okCall = await waitFor(() => (readCalls > failedCall ? readCalls : undefined), 5_000)
      expect(okCall).toBeGreaterThan(failedCall)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals')?.count).toBe(terminalBefore)
      await booted.close()
    } finally {
      restore()
      if (booted !== undefined) await booted.close()
      await modelServer.close()
    }
    // Reopen after failed startup does not retain an initial-recovery token.
    const reopened = await bootstrap(baseEnv(modelServer.baseUrl, path, { LODESTAR_RUNTIME_MODE: 'ordinary' }), {
      logger: logger as unknown as ServerLogger,
      signals: false,
      listen: async () => {
        throw new Error('ordinary listen not needed')
      },
    }).catch((error: unknown) => error)
    expect(reopened).toBeInstanceOf(Error)
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('rejects initial recovery when the second real run page fails', async () => {
    const path = prepareLifecycle('recovery-run-page2')
    const runIds = await seedQueuedRuns(path, 'page2_run', 101)
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let listenCalls = 0
    const seen: Array<{ readonly afterRunId?: string; readonly runs?: number; readonly nextAfterRunId?: string | null }> = []
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'readRecoveryPage', (original) => async (...args) => {
        const result = await original(...args)
        const input = args[0] as { readonly afterRunId?: string }
        const page = result as { readonly ok: boolean; readonly value?: { readonly runs: unknown[]; readonly nextAfterRunId: string | null } }
        seen.push({
          ...(input.afterRunId === undefined ? {} : { afterRunId: input.afterRunId }),
          ...(page.ok && page.value !== undefined ? { runs: page.value.runs.length, nextAfterRunId: page.value.nextAfterRunId } : {}),
        })
        if (input.afterRunId !== undefined) {
          return { ok: false, failure: { kind: 'storage-failure', message: 'injected second run page failure' } }
        }
        return result
      })
    })
    let unexpectedBooted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let primaryFailure: ScenarioFailure | undefined
    try {
      await expect(
        bootstrap(
          baseEnv(modelServer.baseUrl, path),
          governedDeps(hostFixture.host, logger, async () => {
            listenCalls += 1
            return 'http://127.0.0.1:1'
          })
        ).then((booted) => {
          unexpectedBooted = booted
          return undefined
        })
      ).rejects.toThrow(/initial recovery readRecoveryPage failed/)
      expect(seen.length).toBe(2)
      expect(seen[0]).toMatchObject({ runs: 100 })
      expect(typeof seen[0]?.nextAfterRunId).toBe('string')
      expect(seen[1]?.afterRunId).toBe(seen[0]?.nextAfterRunId)
      expect(seen[1]?.afterRunId).toBe(runIds[99])
      expect(listenCalls).toBe(0)
      expect(existsSync(`${path}.lock`)).toBe(false)
      expect(modelServer.requests).toHaveLength(0)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals')?.count).toBe(0)
    } catch (error) {
      primaryFailure = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => restore(),
      () => (unexpectedBooted === undefined ? undefined : unexpectedBooted.close()),
      () => reopenAndClose(path),
      () => modelServer.close(),
    ])
    const failure = combinedScenarioFailure(primaryFailure, cleanupFailures)
    if (failure !== undefined) throw failure.error
  })

  it('rejects initial recovery when the second real verification page fails', async () => {
    const path = prepareLifecycle('recovery-verify-page2')
    await seedPendingVerificationRuns(path, 'page2_verify', 101)
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let listenCalls = 0
    const seen: Array<{ readonly afterDispatchId?: string; readonly count?: number; readonly lastDispatchId?: string }> = []
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'readPendingVerificationPage', (original) => async (...args) => {
        const result = await original(...args)
        const input = args[0] as { readonly afterDispatchId?: string }
        const rows = result as { readonly ok: boolean; readonly value?: readonly { readonly dispatchId: string }[] }
        seen.push({
          ...(input.afterDispatchId === undefined ? {} : { afterDispatchId: input.afterDispatchId }),
          ...(rows.ok && rows.value !== undefined ? { count: rows.value.length, lastDispatchId: rows.value[rows.value.length - 1]?.dispatchId } : {}),
        })
        if (input.afterDispatchId !== undefined) {
          return { ok: false, failure: { kind: 'storage-failure', message: 'injected second verification page failure' } }
        }
        return result
      })
    })
    let unexpectedBooted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let primaryFailure: ScenarioFailure | undefined
    try {
      await expect(
        bootstrap(
          baseEnv(modelServer.baseUrl, path),
          governedDeps(hostFixture.host, logger, async () => {
            listenCalls += 1
            return 'http://127.0.0.1:1'
          })
        ).then((booted) => {
          unexpectedBooted = booted
          return undefined
        })
      ).rejects.toThrow(/initial recovery readPendingVerificationPage failed/)
      expect(seen.length).toBeGreaterThanOrEqual(2)
      expect(seen[0]).toMatchObject({ count: 100 })
      expect(typeof seen[0]?.lastDispatchId).toBe('string')
      expect(seen[1]?.afterDispatchId).toBe(seen[0]?.lastDispatchId)
      expect(listenCalls).toBe(0)
      expect(existsSync(`${path}.lock`)).toBe(false)
      expect(modelServer.requests).toHaveLength(0)
    } catch (error) {
      primaryFailure = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => restore(),
      () => (unexpectedBooted === undefined ? undefined : unexpectedBooted.close()),
      () => reopenAndClose(path),
      () => modelServer.close(),
    ])
    const failure = combinedScenarioFailure(primaryFailure, cleanupFailures)
    if (failure !== undefined) throw failure.error
  })
  it('opens exactly one governed store for normal startup', async () => {
    const path = prepareLifecycle('one-store')
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    lifecycleOpenState.calls = 0
    const booted = await bootstrap(baseEnv(modelServer.baseUrl, path), governedDeps(hostFixture.host, logger, listenOnSafePort))
    try {
      expect(booted.mode).toBe('governed')
      expect(lifecycleOpenState.calls).toBe(1)
      expect(existsSync(`${path}.lock`)).toBe(true)
    } finally {
      await booted.close()
      await modelServer.close()
    }
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('installs one periodic governed recovery task', async () => {
    const path = prepareLifecycle('one-timer')
    const store = openLifecycleGovernedSqliteStore(path)
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    const runtime = createGovernedLifecycleRuntime({
      store,
      host: hostFixture.host,
      databasePath: path,
      modelService: modelServiceFor(modelServer),
      capset: await minimalCapset(),
      outbound: { backendBaseUrl: 'http://127.0.0.1:1', modelBaseUrl: modelServer.baseUrl, authorization: () => 'Bearer p01', writeToolsMode: 'off' },
      businessAttemptBindings: b1ReadyBindings(),
      logger: logger as unknown as ServerLogger,
      recoveryIntervalMs: 20,
    })
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    try {
      await runtime.recoverInitial()
      setIntervalSpy.mockClear()
      runtime.startRecoveryLoop()
      expect(setIntervalSpy).toHaveBeenCalledTimes(1)
      const callback = setIntervalSpy.mock.calls[0]?.[0]
      expect(typeof callback).toBe('function')
      expect(setIntervalSpy.mock.calls[0]?.[1]).toBe(20)
      await runtime.close()
    } finally {
      setIntervalSpy.mockRestore()
      await runtime.close()
      store.close()
      await modelServer.close()
    }
  })

  it('keeps one periodic recovery scan in flight even across ticks', async () => {
    const path = prepareLifecycle('single-flight')
    await seedQueuedRun(path, 'single_flight')
    const store = openLifecycleGovernedSqliteStore(path)
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let phase: 'initial' | 'block' = 'initial'
    let active = 0
    let maxActive = 0
    let enteredCount = 0
    let entered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const raw = store.lifecycle as unknown as {
      readRecoveryPage: (...args: never[]) => Promise<unknown>
    }
    const original = raw.readRecoveryPage
    raw.readRecoveryPage = (async (...args: never[]) => {
      if (phase === 'block') {
        active += 1
        maxActive = Math.max(maxActive, active)
        enteredCount += 1
        entered()
        await gate
        active -= 1
      }
      return original(...args)
    }) as typeof raw.readRecoveryPage
    const runtime = createGovernedLifecycleRuntime({
      store,
      host: hostFixture.host,
      databasePath: path,
      modelService: modelServiceFor(modelServer),
      capset: await minimalCapset(),
      outbound: { backendBaseUrl: 'http://127.0.0.1:1', modelBaseUrl: modelServer.baseUrl, authorization: () => 'Bearer p01', writeToolsMode: 'off' },
      businessAttemptBindings: b1ReadyBindings(),
      logger: logger as unknown as ServerLogger,
      recoveryIntervalMs: 20,
    })
    try {
      await runtime.recoverInitial()
      phase = 'block'
      runtime.startRecoveryLoop()
      await enteredPromise
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(maxActive).toBe(1)
      expect(enteredCount).toBe(1)
      release()
      await waitFor(() => (active === 0 ? true : undefined), 5_000)
      await runtime.close()
    } finally {
      raw.readRecoveryPage = original
      release()
      await runtime.close()
      store.close()
      await modelServer.close()
    }
  })

  it('governedBootstrapHasOneStoreOwnerAndOneRecoveryFlight', async () => {
    const path = prepareLifecycle('one-flight')
    await seedQueuedRun(path, 'one_flight')
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    lifecycleOpenState.calls = 0
    let active = 0
    let maxActive = 0
    let pages = 0
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'readRecoveryPage', (original) => async (...args) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        pages += 1
        try {
          return await original(...args)
        } finally {
          active -= 1
        }
      })
    })
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    try {
      booted = await bootstrap(baseEnv(modelServer.baseUrl, path), governedDeps(hostFixture.host, logger, listenOnSafePort))
      expect(booted.mode).toBe('governed')
      expect(lifecycleOpenState.calls).toBe(1)
      expect(maxActive).toBe(1)
      expect(pages).toBeGreaterThanOrEqual(1)
      await waitTerminal(path, (await queryOne<{ id: string }>(path, 'SELECT id FROM runtime_runs ORDER BY created_at, id LIMIT 1'))!.id)
      await booted.close()
    } finally {
      restore()
      if (booted !== undefined) await booted.close()
      await modelServer.close()
    }
  })

  it('governedModeUsesLifecycleRoutesWithoutCoordinatorOrWaitService', async () => {
    const counts: LegacyBoundaryCounts = {
      coordinatorConstructs: 0,
      coordinatorRecoverCalls: 0,
      waitServiceConstructs: 0,
    }
    const path = tempDbPath('mode-v1')
    const base = openSqliteStore(path)
    base.close()
    let local: LocalBootstrap | undefined
    let unexpectedBooted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let primary: ScenarioFailure | undefined
    try {
      const hostFixture = makeHost()
      const logger = new TestLogger()
      let loadCalls = 0
      let listenCalls = 0
      const loaded = await loadBootstrapWithLocalMocks(legacyModuleMocks(counts))
      local = loaded
      const capsetModule = await import('@eosway/lodestar-capset')
      const minimalCapset = {
        manifest: { name: 'p01-minimal', version: '0.0.0' },
        registry: new capsetModule.ToolRegistry(),
        diagnostics: [],
      } as never
      const deps = {
        ...governedDeps(hostFixture.host, logger),
        loadCapset: async () => {
          loadCalls += 1
          return minimalCapset
        },
        listen: async () => {
          listenCalls += 1
          return 'http://127.0.0.1:1'
        },
      } as unknown as GovernedBootstrapDeps
      const pending = loaded.bootstrap(baseEnv('http://127.0.0.1:1', path), deps).then(
        (booted) => {
          unexpectedBooted = booted
          const observed = {
            loadCalls,
            listenCalls,
            coordinatorConstructs: counts.coordinatorConstructs,
            coordinatorRecoverCalls: counts.coordinatorRecoverCalls,
            waitServiceConstructs: counts.waitServiceConstructs,
          }
          return Promise.reject(new Error(`P01 unexpected ordinary bootstrap: ${JSON.stringify(observed)}`))
        },
        (error: unknown) => Promise.reject(error)
      )
      await expect(pending).rejects.toMatchObject({ name: 'PersistenceError' })
      expect(loadCalls).toBe(0)
      expect(listenCalls).toBe(0)
      expect(counts).toMatchObject({
        coordinatorConstructs: 0,
        coordinatorRecoverCalls: 0,
        waitServiceConstructs: 0,
      })
      expect(existsSync(`${path}.lock`)).toBe(false)
    } catch (error) {
      primary = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => (unexpectedBooted === undefined ? undefined : unexpectedBooted.close()),
      () => (local === undefined ? undefined : local.restore()),
    ])
    const combined = combinedScenarioFailure(primary, cleanupFailures)
    if (combined !== undefined) throw combined.error
  })

  it('oneModelGrantBindsControlAttemptToPiAndHttpWithoutProofLeak', async () => {
    const modelServer = await startModelServer()
    const clock = {
      value: 1_700_000_000_000,
      now() {
        return this.value
      },
    }
    const controller = createModelGrantController(clock)
    const runId = 'run_direct_1'
    const attemptId = 'attempt_direct_1'
    const proofRef = `${GRANT_SENTINEL}_proof_1`
    const authority = registerDirectGrant(controller, {
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      runId,
      attemptId,
      proofRef,
      validUntil: clock.value + 60_000,
    })
    const authorityCalls: Array<{ readonly purpose: string; readonly target: string }> = []
    const wrapped: AuthorityPort = {
      async authorize(request) {
        authorityCalls.push({ purpose: request.purpose, target: request.target })
        return authority.authorize(request)
      },
    }
    await wrapped.authorize({
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      purpose: 'model',
      action: 'model.request',
      target: `/runs/${runId}/model/attempts/${attemptId}`,
      fieldScope: ['request.modelRef', 'request.contextDigest', 'request.toolCatalogRevision'],
      now: clock.value,
    })
    const observed: Array<Record<string, unknown>> = []
    const modelService = modelServiceFor(modelServer)
    const execution = createLifecycleModelExecution({
      definitions: [],
      modelService,
      claimModelGrant: controller.claimModelGrant,
      onModelRequest: (input) => observed.push({ ...input }),
    })
    try {
      const prepared = await execution.prepare(directPrepareInput(runId, attemptId))
      if (prepared.kind !== 'prepared') throw new Error(`prepare failed: ${prepared.kind}`)
      let beforeSendCalls = 0
      const handoff = await execution.startOrResume({
        ...directPrepareInput(runId, attemptId),
        prepared: prepared.prepared,
        beforeSend: async (values) => {
          beforeSendCalls += 1
          expect(values).toEqual({
            modelRef: prepared.prepared.modelRef,
            contextDigest: prepared.prepared.contextDigest,
            toolCatalogRevision: prepared.prepared.toolCatalogRevision,
          })
          return { ok: true as const, finalGate: () => true }
        },
      })
      expect(handoff.kind).toBe('proposal')
      expect(modelServer.requests).toHaveLength(1)
      expect(authorityCalls).toHaveLength(1)
      expect(beforeSendCalls).toBe(1)
      expect(authorityCalls[0]?.target).toBe(`/runs/${runId}/model/attempts/${attemptId}`)
      expect(observed.length).toBeGreaterThanOrEqual(1)
      expect(observed[0]).toMatchObject({ runId, attemptId })
      const authorityAttempt = /\/model\/attempts\/([^/]+)$/.exec(authorityCalls[0]?.target ?? '')?.[1]
      const matchesGrant = observed.every((entry) => entry.runId === runId && entry.attemptId === authorityAttempt)
      expect(matchesGrant).toBe(true)
      expect(JSON.stringify(observed)).not.toContain(GRANT_SENTINEL)
      expect(modelServer.requests[0]?.rawBody).not.toContain(GRANT_SENTINEL)
      expect(JSON.stringify(modelServer.requests[0]?.headers)).not.toContain(GRANT_SENTINEL)
    } finally {
      await modelServer.close()
    }
  })

  it('rejects reuse of a claimed model grant at startOrResume', async () => {
    const modelServer = await startModelServer()
    const clock = {
      value: 1_700_000_000_000,
      now() {
        return this.value
      },
    }
    const controller = createModelGrantController(clock)
    const runId = 'run_reuse'
    const attemptId = 'attempt_reuse'
    const proofRef = `${GRANT_SENTINEL}_reuse`
    const authority = registerDirectGrant(controller, {
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      runId,
      attemptId,
      proofRef,
      validUntil: clock.value + 60_000,
    })
    await authority.authorize({
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      purpose: 'model',
      action: 'model.request',
      target: `/runs/${runId}/model/attempts/${attemptId}`,
      fieldScope: ['request.modelRef', 'request.contextDigest', 'request.toolCatalogRevision'],
      now: clock.value,
    })
    const execution = createLifecycleModelExecution({
      definitions: [],
      modelService: modelServiceFor(modelServer),
      claimModelGrant: controller.claimModelGrant,
    })
    try {
      const firstPrepared = await execution.prepare(directPrepareInput(runId, attemptId))
      if (firstPrepared.kind !== 'prepared') throw new Error(`prepare failed: ${firstPrepared.kind}`)
      const first = await execution.startOrResume({
        ...directPrepareInput(runId, attemptId),
        prepared: firstPrepared.prepared,
        beforeSend: async () => ({ ok: true as const, finalGate: () => true }),
      })
      const secondPrepared = await execution.prepare(directPrepareInput(runId, attemptId))
      if (secondPrepared.kind !== 'prepared') throw new Error(`prepare failed: ${secondPrepared.kind}`)
      const second = await execution.startOrResume({
        ...directPrepareInput(runId, attemptId),
        prepared: secondPrepared.prepared,
        beforeSend: async () => ({ ok: true as const, finalGate: () => true }),
      })
      expect(first.kind).toBe('proposal')
      expect(second).toEqual({ kind: 'pre-send', reason: 'authority-lost' })
      expect(modelServer.requests).toHaveLength(1)
    } finally {
      await modelServer.close()
    }
  })

  it('rejects a second Pi stream entry for the same invocation', async () => {
    const modelServer = await startModelServer()
    const clock = {
      value: 1_700_000_000_000,
      now() {
        return this.value
      },
    }
    const controller = createModelGrantController(clock)
    const runId = 'run_stream'
    const attemptId = 'attempt_stream'
    const proofRef = `${GRANT_SENTINEL}_stream`
    const authority = registerDirectGrant(controller, {
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      runId,
      attemptId,
      proofRef,
      validUntil: clock.value + 60_000,
    })
    await authority.authorize({
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      purpose: 'model',
      action: 'model.request',
      target: `/runs/${runId}/model/attempts/${attemptId}`,
      fieldScope: ['request.modelRef', 'request.contextDigest', 'request.toolCatalogRevision'],
      now: clock.value,
    })
    const modelService = modelServiceFor(modelServer)
    const permit = controller.claimModelGrant({ scope: { subjectId: 'actor_p01', domainId: 'domain_p01' }, runId, attemptId })
    expect(permit).toBeDefined()
    const rejected = () => {
      const stream = createAssistantMessageEventStream()
      const failed = {
        role: 'assistant',
        content: [],
        api: modelService.model.api,
        provider: modelService.model.provider,
        model: modelService.model.id,
        stopReason: 'error',
        errorMessage: 'grant rejected',
        timestamp: Date.now(),
        usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      }
      stream.push({ type: 'start', partial: failed as never })
      stream.push({ type: 'error', reason: 'error', error: failed as never })
      return stream
    }
    try {
      let sent = 0
      const streamFn = createBoundModelStream(
        modelService,
        permit!,
        () => {
          sent += 1
        },
        rejected
      )
      const context = { messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: Date.now() }], tools: [] }
      const first = streamFn(modelService.model, context as never, undefined)
      for await (const _event of first as AsyncIterable<unknown>) {
        void _event
      }
      const second = streamFn(modelService.model, context as never, undefined)
      for await (const _event of second as AsyncIterable<unknown>) {
        void _event
      }
      expect(sent).toBe(1)
      expect(modelServer.requests).toHaveLength(1)
    } finally {
      await modelServer.close()
    }
  })

  it('rejects the correct attempt with a different permission reference', async () => {
    const modelServer = await startModelServer()
    const clock = {
      value: 1_700_000_000_000,
      now() {
        return this.value
      },
    }
    const controller = createModelGrantController(clock)
    const runId = 'run_ref'
    const attemptId = 'attempt_ref'
    const proofRef = `${GRANT_SENTINEL}_ref`
    const authority = registerDirectGrant(controller, {
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      runId,
      attemptId: 'attempt_other',
      proofRef,
      validUntil: clock.value + 60_000,
    })
    await authority.authorize({
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      purpose: 'model',
      action: 'model.request',
      target: `/runs/${runId}/model/attempts/attempt_other`,
      fieldScope: ['request.modelRef', 'request.contextDigest', 'request.toolCatalogRevision'],
      now: clock.value,
    })
    const execution = createLifecycleModelExecution({
      definitions: [],
      modelService: modelServiceFor(modelServer),
      claimModelGrant: controller.claimModelGrant,
    })
    try {
      const prepared = await execution.prepare(directPrepareInput(runId, attemptId))
      if (prepared.kind !== 'prepared') throw new Error(`prepare failed: ${prepared.kind}`)
      const handoff = await execution.startOrResume({
        ...directPrepareInput(runId, attemptId),
        prepared: prepared.prepared,
        beforeSend: async () => ({ ok: true as const, finalGate: () => true }),
      })
      expect(handoff).toEqual({ kind: 'pre-send', reason: 'authority-lost' })
      expect(modelServer.requests).toHaveLength(0)
    } finally {
      await modelServer.close()
    }
  })

  it('rejects a grant expiring after claim and before the Pi stream enters', async () => {
    const modelServer = await startModelServer()
    const clock = {
      value: 1_700_000_000_000,
      now() {
        return this.value
      },
    }
    const controller = createModelGrantController(clock)
    const runId = 'run_expire'
    const attemptId = 'attempt_expire'
    const proofRef = `${GRANT_SENTINEL}_expire`
    const validUntil = clock.value + 100
    const authority = registerDirectGrant(controller, { scope: { subjectId: 'actor_p01', domainId: 'domain_p01' }, runId, attemptId, proofRef, validUntil })
    await authority.authorize({
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      purpose: 'model',
      action: 'model.request',
      target: `/runs/${runId}/model/attempts/${attemptId}`,
      fieldScope: ['request.modelRef', 'request.contextDigest', 'request.toolCatalogRevision'],
      now: clock.value,
    })
    const execution = createLifecycleModelExecution({
      definitions: [],
      modelService: modelServiceFor(modelServer),
      claimModelGrant: controller.claimModelGrant,
      onModelRequest: () => {
        clock.value = validUntil
      },
    })
    try {
      const prepared = await execution.prepare(directPrepareInput(runId, attemptId))
      if (prepared.kind !== 'prepared') throw new Error(`prepare failed: ${prepared.kind}`)
      const handoff = await execution.startOrResume({
        ...directPrepareInput(runId, attemptId),
        prepared: prepared.prepared,
        beforeSend: async () => ({ ok: true as const, finalGate: () => true }),
      })
      expect(handoff).toEqual({ kind: 'pre-send', reason: 'authority-lost' })
      expect(modelServer.requests).toHaveLength(0)
    } finally {
      await modelServer.close()
    }
  })

  it('rejects a valid model grant reused for a different run', async () => {
    const modelServer = await startModelServer()
    const clock = {
      value: 1_700_000_000_000,
      now() {
        return this.value
      },
    }
    const controller = createModelGrantController(clock)
    const attemptId = 'attempt_diff_run'
    const proofRef = `${GRANT_SENTINEL}_run`
    const authority = registerDirectGrant(controller, {
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      runId: 'run_original',
      attemptId,
      proofRef,
      validUntil: clock.value + 60_000,
    })
    await authority.authorize({
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      purpose: 'model',
      action: 'model.request',
      target: `/runs/run_original/model/attempts/${attemptId}`,
      fieldScope: ['request.modelRef', 'request.contextDigest', 'request.toolCatalogRevision'],
      now: clock.value,
    })
    const execution = createLifecycleModelExecution({
      definitions: [],
      modelService: modelServiceFor(modelServer),
      claimModelGrant: controller.claimModelGrant,
    })
    try {
      const prepared = await execution.prepare(directPrepareInput('run_other', attemptId))
      if (prepared.kind !== 'prepared') throw new Error(`prepare failed: ${prepared.kind}`)
      const handoff = await execution.startOrResume({
        ...directPrepareInput('run_other', attemptId),
        prepared: prepared.prepared,
        beforeSend: async () => ({ ok: true as const, finalGate: () => true }),
      })
      expect(handoff).toEqual({ kind: 'pre-send', reason: 'authority-lost' })
      expect(modelServer.requests).toHaveLength(0)
    } finally {
      await modelServer.close()
    }
  })

  it('rejects a valid model grant reused in a different scope', async () => {
    const modelServer = await startModelServer()
    const clock = {
      value: 1_700_000_000_000,
      now() {
        return this.value
      },
    }
    const controller = createModelGrantController(clock)
    const runId = 'run_scope'
    const attemptId = 'attempt_scope'
    const proofRef = `${GRANT_SENTINEL}_scope`
    const authority = registerDirectGrant(controller, {
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      runId,
      attemptId,
      proofRef,
      validUntil: clock.value + 60_000,
    })
    await authority.authorize({
      scope: { subjectId: 'actor_p01', domainId: 'domain_p01' },
      purpose: 'model',
      action: 'model.request',
      target: `/runs/${runId}/model/attempts/${attemptId}`,
      fieldScope: ['request.modelRef', 'request.contextDigest', 'request.toolCatalogRevision'],
      now: clock.value,
    })
    const execution = createLifecycleModelExecution({
      definitions: [],
      modelService: modelServiceFor(modelServer),
      claimModelGrant: controller.claimModelGrant,
    })
    const otherScope = { subjectId: 'actor_other', domainId: 'domain_p01' }
    try {
      const prepared = await execution.prepare(directPrepareInput(runId, attemptId, USER_SENTINEL, otherScope))
      if (prepared.kind !== 'prepared') throw new Error(`prepare failed: ${prepared.kind}`)
      const handoff = await execution.startOrResume({
        ...directPrepareInput(runId, attemptId, USER_SENTINEL, otherScope),
        prepared: prepared.prepared,
        beforeSend: async () => ({ ok: true as const, finalGate: () => true }),
      })
      expect(handoff).toEqual({ kind: 'pre-send', reason: 'authority-lost' })
      expect(modelServer.requests).toHaveLength(0)
    } finally {
      await modelServer.close()
    }
  })

  it('closeStopsAdmissionThenDrainsHttpSseAndOwnersBeforeOneStoreClose', async () => {
    const path = prepareLifecycle('close-order')
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const modelServer = await startModelServer({ hold: () => hold })
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let storeCloseCalls = 0
    const restore = installOpenInterceptor((store) => {
      const mutable = store as unknown as { close: () => void }
      const original = mutable.close.bind(store)
      mutable.close = () => {
        storeCloseCalls += 1
        original()
      }
    })
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let sseTask: Promise<unknown> | undefined
    let closing: Promise<void> | undefined
    let settled = false
    let closeFailure: ScenarioFailure | undefined
    let closeFailureRecorded = false
    let primary: ScenarioFailure | undefined
    const sseAbort = new AbortController()
    const startClose = (): Promise<void> => {
      closing = booted!.close().then(
        () => {
          settled = true
        },
        (error) => {
          settled = true
          closeFailure = { error }
        }
      )
      return closing
    }
    try {
      booted = await bootstrap(baseEnv(modelServer.baseUrl, path), governedDeps(hostFixture.host, logger, listenOnSafePort))
      const created = await fetch(`${booted.address}/runs`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ input: USER_SENTINEL }),
      })
      expect(created.status).toBe(202)
      const { runId } = (await created.json()) as { readonly runId: string }
      await waitFor(() => (modelServer.requests.length === 1 ? true : undefined), 5_000)

      sseTask = fetch(`${booted.address}/runs/${runId}/events`, { headers: headers(), signal: sseAbort.signal })
        .then(async (response) => {
          const reader = response.body?.getReader()
          if (reader === undefined) return
          try {
            for (;;) {
              const next = await reader.read()
              if (next.done) break
            }
          } catch {
            // expected when close ends the stream
          }
        })
        .catch(() => undefined)

      startClose()
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(storeCloseCalls).toBe(0)
      expect(settled).toBe(false)
      expect(existsSync(`${path}.lock`)).toBe(true)
      release()
      await closing
      if (closeFailure !== undefined) {
        closeFailureRecorded = true
        throw closeFailure.error
      }
      expect(settled).toBe(true)
      expect(storeCloseCalls).toBe(1)
      expect(existsSync(`${path}.lock`)).toBe(false)
      await sseTask
    } catch (error) {
      primary = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => release(),
      () => sseAbort.abort(),
      () => closing ?? (booted === undefined ? undefined : startClose()),
      () => {
        if (closeFailure !== undefined && !closeFailureRecorded) {
          closeFailureRecorded = true
          throw closeFailure.error
        }
      },
      () => sseTask,
      () => restore(),
      () => modelServer.close(),
    ])
    const combined = combinedScenarioFailure(primary, cleanupFailures)
    if (combined !== undefined) throw combined.error
  })

  it('keeps close pending until real in-flight work settles', async () => {
    const path = prepareLifecycle('close-pending')
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const modelServer = await startModelServer({ hold: () => hold })
    const hostFixture = makeHost()
    const logger = new TestLogger()
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    try {
      booted = await bootstrap(baseEnv(modelServer.baseUrl, path), governedDeps(hostFixture.host, logger, listenOnSafePort))
      const created = await fetch(`${booted.address}/runs`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ input: USER_SENTINEL }),
      })
      expect(created.status).toBe(202)
      await waitFor(() => (modelServer.requests.length === 1 ? true : undefined), 5_000)
      let settled = false
      const closing = booted.close().then(() => {
        settled = true
      })
      await new Promise((resolve) => setTimeout(resolve, 1_200))
      expect(settled).toBe(false)
      release()
      await closing
      expect(settled).toBe(true)
      expect(existsSync(`${path}.lock`)).toBe(false)
    } finally {
      release()
      if (booted !== undefined) await booted.close()
      await modelServer.close()
    }
  })

  it('rejects a late command on an existing connection while draining', async () => {
    const path = prepareLifecycle('close-late-command')
    const store = openLifecycleGovernedSqliteStore(path)
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    const runtime = createGovernedLifecycleRuntime({
      store,
      host: hostFixture.host,
      databasePath: path,
      modelService: modelServiceFor(modelServer),
      capset: await minimalCapset(),
      outbound: { backendBaseUrl: 'http://127.0.0.1:1', modelBaseUrl: modelServer.baseUrl, authorization: () => 'Bearer p01', writeToolsMode: 'off' },
      businessAttemptBindings: b1ReadyBindings(),
      logger: logger as unknown as ServerLogger,
      recoveryIntervalMs: 0,
    })
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    let releaseClose!: () => void
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve
    })
    let closeEntered!: () => void
    const closeEnteredPromise = new Promise<void>((resolve) => {
      closeEntered = resolve
    })
    let actualCloseCalls = 0
    try {
      await runtime.recoverInitial()
      const port = await findSafeLoopbackPort()
      await runtime.app.listen({ port, host: '127.0.0.1' })
      const first = await agentRequest(agent, port, 'GET', '/capabilities')
      expect(first.status).toBe(200)
      const mutableApp = runtime.app as unknown as { close: () => Promise<unknown> }
      const originalClose = mutableApp.close.bind(runtime.app)
      mutableApp.close = async () => {
        closeEntered()
        await closeGate
        actualCloseCalls += 1
        return originalClose()
      }
      const admissionsBefore = queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_governance_run_admissions')?.count
      const closing = runtime.close()
      await closeEnteredPromise
      const lateRequests: Array<readonly [string, string, string | undefined]> = [
        ['POST', '/runs', JSON.stringify({ input: USER_SENTINEL })],
        ['POST', '/conversations', JSON.stringify({ title: 'late' })],
        ['PATCH', '/conversations/conv_late', JSON.stringify({ title: 'late' })],
        ['POST', '/runs/run_late/cancel', JSON.stringify({})],
        ['POST', '/runs/run_late/waits/wait_late/input', JSON.stringify({ values: {} })],
        ['POST', '/runs/run_late/waits/wait_late/decision', JSON.stringify({ decision: 'approve' })],
      ]
      for (const [method, pathName, body] of lateRequests) {
        const response = await agentRequest(agent, port, method, pathName, body)
        expect(response.status, `${method} ${pathName}`).toBe(503)
      }
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_governance_run_admissions')?.count).toBe(admissionsBefore)
      releaseClose()
      await closing
      expect(actualCloseCalls).toBe(1)
    } finally {
      releaseClose()
      await runtime.close()
      agent.destroy()
      store.close()
      await modelServer.close()
    }
    expect(existsSync(`${path}.lock`)).toBe(false)
  })

  it('closes a real listener acquired before an injected startup rejection', async () => {
    const path = prepareLifecycle('post-bind-failure')
    const modelServer = await startModelServer()
    const hostFixture = makeHost()
    const logger = new TestLogger()
    const port = await findSafeLoopbackPort()
    let acquired: string | undefined
    let attempts = 0
    let successes = 0
    try {
      await expect(
        bootstrap(baseEnv(modelServer.baseUrl, path), {
          ...governedDeps(hostFixture.host, logger),
          listen: async (app) => {
            attempts += 1
            const address = await app.listen({ port, host: '127.0.0.1' })
            successes += 1
            acquired = address
            throw new Error('injected post-bind startup rejection')
          },
        })
      ).rejects.toThrow(/post-bind startup rejection/)
      expect(attempts).toBe(1)
      expect(successes).toBe(1)
      expect(acquired).toBeDefined()
      expect(existsSync(`${path}.lock`)).toBe(false)
    } finally {
      await modelServer.close()
    }
    const probe = createNetServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', () => resolve())
    })
    await new Promise<void>((resolve) => probe.close(() => resolve()))
  })

  it('runFinalizeFailureRollsBackAnswerEventsTerminalReceiptAndAudit', async () => {
    const path = prepareLifecycle('finalize-rollback')
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const modelServer = await startModelServer({ hold: () => hold })
    const hostFixture = makeHost()
    const logger = new TestLogger()
    const finalizes: Array<{ readonly result: { readonly ok: boolean; readonly failure?: unknown } }> = []
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'finalizeRun', (original) => async (...args) => {
        const result = await original(...args)
        finalizes.push({ result: result as { readonly ok: boolean; readonly failure?: unknown } })
        return result
      })
    })
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let triggerInstalled = false
    const sseAbort = new AbortController()
    let sseTask: Promise<void> | undefined
    let sseBody = ''
    let primary: ScenarioFailure | undefined
    try {
      booted = await bootstrap(
        baseEnv(modelServer.baseUrl, path, { LODESTAR_APPROVAL_SWEEP_MS: '60000' }),
        governedDeps(hostFixture.host, logger, listenOnSafePort)
      )
      const created = await fetch(`${booted.address}/runs`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': 'p01-finalize-fault-key' },
        body: JSON.stringify({ input: USER_SENTINEL }),
      })
      expect(created.status).toBe(202)
      const { runId } = (await created.json()) as { readonly runId: string }
      await waitFor(
        () =>
          queryOne<{ id: string }>(path, "SELECT id FROM runtime_session_entries WHERE run_id = ? AND kind = 'user_input' LIMIT 1", runId) !== undefined
            ? true
            : undefined,
        5_000
      )
      await waitFor(() => (modelServer.requests.length === 1 ? true : undefined), 5_000)
      let markSseOpen!: () => void
      const sseOpen = new Promise<void>((resolve) => {
        markSseOpen = resolve
      })
      sseTask = (async () => {
        try {
          const response = await fetch(`${booted.address}/runs/${runId}/events`, {
            headers: headers(),
            signal: sseAbort.signal,
          })
          markSseOpen()
          const reader = response.body?.getReader()
          if (reader === undefined) return
          const decoder = new TextDecoder()
          try {
            for (;;) {
              const next = await reader.read()
              if (next.done) break
              sseBody += decoder.decode(next.value, { stream: true })
            }
          } catch {
            // expected when the stream closes with the test server
          }
        } catch {
          // expected when the stream closes with the test server
        }
      })()
      await sseOpen
      installFinalizeTrigger(path, runId)
      triggerInstalled = true
      release()
      const failedFinalize = await waitFor(() => {
        const entry = finalizes.find((item) => item.result.ok === false)
        return entry === undefined ? undefined : entry
      }, 5_000)
      expect(failedFinalize.result.ok).toBe(false)

      const replayed = await fetch(`${booted.address}/runs`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': 'p01-finalize-fault-key' },
        body: JSON.stringify({ input: USER_SENTINEL }),
      })
      expect(replayed.status).toBe(202)
      expect((await replayed.json()) as Record<string, unknown>).toMatchObject({ runId, replayed: true })

      // Read the pre-close run state here; assert it after the original post-close assistant_message assertion.
      const runBeforeClose = queryOne<Record<string, unknown>>(path, 'SELECT status, answer FROM runtime_runs WHERE id = ?', runId)

      // Primary evidence: trigger stays installed through real close/drain; assertions run after close returns.
      await booted.close()
      await sseTask
      expect(hasFinalizeTrigger(path)).toBe(true)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'", runId)?.count
      ).toBe(0)
      expect(
        queryOne<{ count: number }>(
          path,
          "SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type IN ('message.completed','run.finished')",
          runId
        )?.count
      ).toBe(0)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?', runId)?.count).toBe(0)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'", runId)?.count
      ).toBe(0)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'run.finalized'", runId)?.count
      ).toBe(0)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_operations')?.count).toBe(0)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_calls')?.count).toBe(0)
      expect(runBeforeClose).toMatchObject({ status: 'running', answer: null })
      const run = queryOne<Record<string, unknown>>(path, 'SELECT status, answer FROM runtime_runs WHERE id = ?', runId)
      expect(run).toMatchObject({ status: 'queued', answer: null })
      expect(modelServer.requests).toHaveLength(1)
      expect(hostFixture.calls.filter((call) => call.action === 'model.request')).toHaveLength(1)
      expect(sseBody).not.toContain('message.completed')
      expect(sseBody).not.toContain('run.finished')
      expect(sseBody).not.toContain(ANSWER_TEXT)
      dropFinalizeTrigger(path)
      triggerInstalled = false
      expect(hasFinalizeTrigger(path)).toBe(false)
      expect(existsSync(`${path}.lock`)).toBe(false)
    } catch (error) {
      primary = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => release(),
      () => sseAbort.abort(),
      () => (booted === undefined ? undefined : booted.close()),
      () => sseTask,
      () => (triggerInstalled ? dropFinalizeTrigger(path) : undefined),
      () => restore(),
      () => modelServer.close(),
    ])
    const combined = combinedScenarioFailure(primary, cleanupFailures)
    if (combined !== undefined) throw combined.error
  })

  it('does not retry a model after failed run.finalize in the same process', async () => {
    const path = prepareLifecycle('finalize-no-retry')
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const modelServer = await startModelServer({ hold: () => hold })
    const hostFixture = makeHost()
    const logger = new TestLogger()
    const finalizes: Array<{ readonly result: { readonly ok: boolean } }> = []
    const restore = installOpenInterceptor((store) => {
      patchLifecycleMethod(store, 'finalizeRun', (original) => async (...args) => {
        const result = await original(...args)
        finalizes.push({ result: result as { readonly ok: boolean } })
        return result
      })
    })
    let resolveDriveSettled!: () => void
    const driveSettled = new Promise<void>((resolve) => {
      resolveDriveSettled = resolve
    })
    const observedDrives: Promise<void>[] = []
    let local: LocalBootstrap | undefined
    let booted: Awaited<ReturnType<typeof bootstrap>> | undefined
    let triggerInstalled = false
    let primary: ScenarioFailure | undefined
    try {
      const loaded = await loadBootstrapWithLocalMocks([
        {
          path: '@eosway/lodestar-control',
          factory: async () => {
            const actual = await vi.importActual<typeof import('@eosway/lodestar-control')>('@eosway/lodestar-control')
            return {
              ...actual,
              createLifecycleApplication(deps: Parameters<typeof actual.createLifecycleApplication>[0]) {
                const app = actual.createLifecycleApplication(deps)
                return new Proxy(app, {
                  get(target, property) {
                    if (property === 'drive') {
                      return (...args: Parameters<typeof target.drive>) => {
                        const result = target.drive(...args)
                        observedDrives.push(result)
                        void result.then(
                          () => resolveDriveSettled(),
                          () => resolveDriveSettled()
                        )
                        return result
                      }
                    }
                    const value = Reflect.get(target, property, target)
                    return typeof value === 'function' ? value.bind(target) : value
                  },
                })
              },
            }
          },
        },
      ])
      local = loaded
      const runtime = await loaded.bootstrap(
        baseEnv(modelServer.baseUrl, path, { LODESTAR_APPROVAL_SWEEP_MS: '60000' }),
        governedDeps(hostFixture.host, logger, listenOnSafePort)
      )
      booted = runtime
      const created = await fetch(`${runtime.address}/runs`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': 'p01-no-retry-key' },
        body: JSON.stringify({ input: USER_SENTINEL }),
      })
      expect(created.status).toBe(202)
      const { runId } = (await created.json()) as { readonly runId: string }
      await waitFor(() => (modelServer.requests.length === 1 ? true : undefined), 5_000)
      installFinalizeTrigger(path, runId)
      triggerInstalled = true
      release()
      await waitFor(() => (finalizes.some((item) => !item.result.ok) ? true : undefined), 5_000)
      expect(observedDrives.length).toBeGreaterThanOrEqual(1)
      await driveSettled

      // Primary evidence: real drive settled first; trigger stays installed through close/drain.
      await runtime.close()
      expect(hasFinalizeTrigger(path)).toBe(true)
      expect(modelServer.requests).toHaveLength(1)
      expect(hostFixture.calls.filter((call) => call.action === 'model.request')).toHaveLength(1)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?', runId)?.count).toBe(0)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'", runId)?.count
      ).toBe(0)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'", runId)?.count
      ).toBe(0)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'run.finalized'", runId)?.count
      ).toBe(0)
      dropFinalizeTrigger(path)
      triggerInstalled = false
      expect(hasFinalizeTrigger(path)).toBe(false)
      expect(existsSync(`${path}.lock`)).toBe(false)
    } catch (error) {
      primary = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => release(),
      () => (booted === undefined ? undefined : booted.close()),
      () => (triggerInstalled ? dropFinalizeTrigger(path) : undefined),
      () => restore(),
      () => modelServer.close(),
      () => (local === undefined ? undefined : local.restore()),
    ])
    const combined = combinedScenarioFailure(primary, cleanupFailures)
    if (combined !== undefined) throw combined.error
  })

  it('newProcessRecoveryRequiresOwnerEpochAdvanceAndNewModelGrant', async () => {
    const path = prepareLifecycle('new-process')
    const dir = dirname(path)
    const scriptPath = join(dir, 'p01-child.mjs')
    writeGovernedChildScript(scriptPath)
    const serverDir = resolve(import.meta.dirname, '../../..')
    const idempotencyKey = 'p01-new-process-key'
    let releaseGate1!: () => void
    let releaseGate2!: () => void
    const gate1 = new Promise<void>((resolveGate) => {
      releaseGate1 = resolveGate
    })
    const gate2 = new Promise<void>((resolveGate) => {
      releaseGate2 = resolveGate
    })
    let modelCallIndex = 0
    const modelServer = await startModelServer({
      hold: async () => {
        modelCallIndex += 1
        if (modelCallIndex === 1) await gate1
        else if (modelCallIndex === 2) await gate2
      },
    })
    const ready1 = join(dir, 'ready1.json')
    const stop1 = join(dir, 'stop1.txt')
    const done1 = join(dir, 'done1.json')
    const finalizeFailure1 = join(dir, 'finalize-failure1.txt')
    const auth1 = join(dir, 'authority1.jsonl')
    const error1 = join(dir, 'error1.txt')
    const ready2 = join(dir, 'ready2.json')
    const stop2 = join(dir, 'stop2.txt')
    const done2 = join(dir, 'done2.json')
    const auth2 = join(dir, 'authority2.jsonl')
    const error2 = join(dir, 'error2.txt')
    const port1 = await findSafeLoopbackPort()
    const port2 = await findSafeLoopbackPort()
    const child1 = spawnGovernedChild(scriptPath, serverDir, {
      mode: 'initial',
      dbPath: path,
      modelBaseUrl: modelServer.baseUrl,
      port: port1,
      readyFile: ready1,
      stopFile: stop1,
      doneFile: done1,
      finalizeFailureFile: finalizeFailure1,
      authorityLog: auth1,
      errorFile: error1,
      approvalSweepMs: '60000',
      idempotencyKey,
      userSentinel: USER_SENTINEL,
    })
    let child2: ReturnType<typeof spawnGovernedChild> | undefined
    const child1Exit: ChildExitRecord = { confirmed: false, killRequested: false }
    const child2Exit: ChildExitRecord = { confirmed: false, killRequested: false }
    let triggerInstalled = false
    let primary: ScenarioFailure | undefined
    try {
      const submitted = await waitFor(() => {
        const ready = readJsonFile<{ readonly phase?: string; readonly runId?: string; readonly address?: string; readonly pid?: number }>(ready1)
        return ready?.phase === 'submitted' ? ready : undefined
      }, 15_000)
      expect(submitted.runId).toBeDefined()
      expect(submitted.address).toBeDefined()
      const runId = submitted.runId!
      await waitFor(
        () =>
          queryOne<{ id: string }>(path, "SELECT id FROM runtime_session_entries WHERE run_id = ? AND kind = 'user_input' LIMIT 1", runId) !== undefined
            ? true
            : undefined,
        5_000
      )
      await waitFor(() => (modelServer.requests.length === 1 ? true : undefined), 5_000)
      const oldOwner = queryOne<{ readonly owner_instance: string; readonly owner_epoch: number }>(
        path,
        'SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?',
        runId
      )
      expect(oldOwner?.owner_instance).toBeTruthy()
      const oldEpoch = Number(oldOwner?.owner_epoch)
      const oldLog = readAuthorityLog(auth1)
      const oldModelCall = oldLog.find((entry) => entry.action === 'model.request')
      expect(oldModelCall).toBeDefined()
      const oldAttempt = attemptOfTarget(oldModelCall!.target)
      expect(oldAttempt).toBeDefined()
      const oldProof = oldModelCall!.proofRef
      expect(oldProof).toBeDefined()

      installFinalizeTrigger(path, runId)
      triggerInstalled = true
      releaseGate1()
      await waitFor(() => (modelServer.finished >= 1 ? true : undefined), 5_000)
      const failureMarker = await waitFor(() => readJsonFile<{ readonly pid?: number }>(finalizeFailure1), 5_000)
      expect(failureMarker.pid).toBe(child1.child.pid)

      const duplicateBeforeClose = await fetch(`${submitted.address}/runs`, {
        method: 'POST',
        headers: { ...headers(), 'idempotency-key': idempotencyKey },
        body: JSON.stringify({ input: USER_SENTINEL }),
      })
      expect(duplicateBeforeClose.status).toBe(202)
      expect((await duplicateBeforeClose.json()) as Record<string, unknown>).toMatchObject({ runId, replayed: true })
      expect(modelServer.requests).toHaveLength(1)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?', runId)?.count).toBe(0)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'", runId)?.count
      ).toBe(0)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'", runId)?.count
      ).toBe(0)

      writeFileSync(stop1, '1')
      const exit1 = await awaitChildExitBounded(child1, 'child1', child1Exit)
      expect(exit1.code, child1.output().stderr).toBe(0)
      expect(hasFinalizeTrigger(path)).toBe(true)
      expect(existsSync(`${path}.lock`)).toBe(false)
      expect(modelServer.requests).toHaveLength(1)
      expect(readAuthorityLog(auth1).filter((entry) => entry.action === 'model.request')).toHaveLength(1)
      expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?', runId)?.count).toBe(0)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = 'assistant_message'", runId)?.count
      ).toBe(0)
      expect(
        queryOne<{ count: number }>(
          path,
          "SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type IN ('message.completed','run.finished')",
          runId
        )?.count
      ).toBe(0)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'", runId)?.count
      ).toBe(0)
      expect(
        queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'run.finalized'", runId)?.count
      ).toBe(0)

      dropFinalizeTrigger(path)
      triggerInstalled = false
      expect(hasFinalizeTrigger(path)).toBe(false)

      child2 = spawnGovernedChild(scriptPath, serverDir, {
        mode: 'recovery',
        dbPath: path,
        modelBaseUrl: modelServer.baseUrl,
        port: port2,
        readyFile: ready2,
        stopFile: stop2,
        doneFile: done2,
        authorityLog: auth2,
        errorFile: error2,
        approvalSweepMs: '60000',
        idempotencyKey,
        userSentinel: USER_SENTINEL,
      })
      const stage2 = await waitFor(() => {
        const ready = readJsonFile<{ readonly phase?: string; readonly address?: string; readonly pid?: number }>(ready2)
        if (ready?.phase === 'recovered') return { kind: 'ready' as const, ready }
        if (modelServer.requests.length >= 2) return { kind: 'model' as const }
        return undefined
      }, 15_000)
      // Observe the persisted owner immediately after the existing stage2 observation and before the branch.
      const stage2Owner = queryOne<{ readonly owner_instance: string; readonly owner_epoch: number }>(
        path,
        'SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?',
        runId
      )
      expect(stage2Owner?.owner_instance).not.toBe(oldOwner?.owner_instance)
      expect(Number(stage2Owner?.owner_epoch)).toBeGreaterThanOrEqual(oldEpoch + 1)
      expect(Number(stage2Owner?.owner_epoch)).toBeGreaterThan(oldEpoch)
      const parsedStage2Owner = JSON.parse(stage2Owner!.owner_instance) as [string, number, string]
      expect(parsedStage2Owner[1]).toBe(child2.child.pid)
      if (stage2.kind === 'model') {
        await waitFor(() => (modelServer.requests.length >= 2 ? true : undefined), 5_000)
        const newOwner = queryOne<{ readonly owner_instance: string; readonly owner_epoch: number }>(
          path,
          'SELECT owner_instance, owner_epoch FROM runtime_lifecycle_runs WHERE run_id = ?',
          runId
        )
        expect(newOwner?.owner_instance).not.toBe(oldOwner?.owner_instance)
        expect(Number(newOwner?.owner_epoch)).toBeGreaterThanOrEqual(oldEpoch + 1)
        expect(Number(newOwner?.owner_epoch)).toBeGreaterThan(oldEpoch)
        const parsedOwner = JSON.parse(newOwner!.owner_instance) as [string, number, string]
        expect(parsedOwner[1]).toBe(child2.child.pid)
        const newLog = readAuthorityLog(auth2)
        const newModelCall = newLog.find((entry) => entry.action === 'model.request')
        expect(newModelCall).toBeDefined()
        const newAttempt = attemptOfTarget(newModelCall!.target)
        expect(newAttempt).toBeDefined()
        expect(newAttempt).not.toBe(oldAttempt)
        expect(newModelCall!.proofRef).not.toBe(oldProof)
        expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?', runId)?.count).toBe(0)
        expect(modelServer.requests[1]?.rawBody).toContain(USER_SENTINEL)

        releaseGate2()
        const recovered = await waitFor(() => {
          const ready = readJsonFile<{ readonly phase?: string; readonly address?: string; readonly pid?: number }>(ready2)
          return ready?.phase === 'recovered' ? ready : undefined
        }, 10_000)
        expect(recovered.address).toBeDefined()
        const terminal = await waitTerminal(path, runId)
        expect(terminal).toMatchObject({ run_id: runId, outcome: 'completed' })
        const run = queryOne<Record<string, unknown>>(path, 'SELECT status, answer FROM runtime_runs WHERE id = ?', runId)
        expect(run).toMatchObject({ status: 'completed', answer: ANSWER_TEXT })
        expect(
          queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = ?', runId, 'user_input')?.count
        ).toBe(1)
        expect(
          queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ? AND kind = ?', runId, 'assistant_message')
            ?.count
        ).toBe(1)
        expect(
          queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_receipts WHERE run_id = ? AND kind = 'run.finalize'", runId)?.count
        ).toBe(1)
        expect(
          queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_lifecycle_run_audit WHERE run_id = ? AND kind = 'run.finalized'", runId)
            ?.count
        ).toBe(1)
        expect(queryOne<{ count: number }>(path, "SELECT COUNT(*) AS count FROM runtime_events WHERE run_id = ? AND type = 'run.finished'", runId)?.count).toBe(
          1
        )
        expect(modelServer.requests).toHaveLength(2)
        expect(modelServer.finished).toBeGreaterThanOrEqual(2)

        const duplicateAfterRecovery = await fetch(`${recovered.address}/runs`, {
          method: 'POST',
          headers: { ...headers(), 'idempotency-key': idempotencyKey },
          body: JSON.stringify({ input: USER_SENTINEL }),
        })
        expect(duplicateAfterRecovery.status).toBe(202)
        expect((await duplicateAfterRecovery.json()) as Record<string, unknown>).toMatchObject({ runId, replayed: true })
        expect(modelServer.requests).toHaveLength(2)
        expect(queryOne<{ count: number }>(path, 'SELECT COUNT(*) AS count FROM runtime_lifecycle_terminals WHERE run_id = ?', runId)?.count).toBe(1)
        writeFileSync(stop2, '1')
        const exit2 = await awaitChildExitBounded(child2, 'child2', child2Exit)
        expect(exit2.code, child2.output().stderr).toBe(0)
      } else {
        expect(modelServer.requests).toHaveLength(2)
        writeFileSync(stop2, '1')
        await awaitChildExitBounded(child2, 'child2', child2Exit)
      }
      expect(existsSync(`${path}.lock`)).toBe(false)
      expect(hasFinalizeTrigger(path)).toBe(false)
    } catch (error) {
      primary = { error }
    }
    const cleanupFailures = await runCleanupSteps([
      () => releaseGate1(),
      () => releaseGate2(),
      () => writeFileSync(stop1, '1'),
      () => {
        if (child2 !== undefined) writeFileSync(stop2, '1')
      },
      () => awaitChildExitBounded(child1, 'child1', child1Exit),
      () => (child2 === undefined ? undefined : awaitChildExitBounded(child2, 'child2', child2Exit)),
      () => {
        const allStartedChildrenExited = child1Exit.confirmed && (child2 === undefined || child2Exit.confirmed)
        if (!allStartedChildrenExited) {
          const dirIndex = tempDirs.indexOf(dir)
          if (dirIndex >= 0) tempDirs.splice(dirIndex, 1)
          const child2Diagnostic = child2 === undefined ? 'not-started' : JSON.stringify({ pid: child2.child.pid, ...child2Exit })
          throw new Error(
            `P01 retained isolated database ${path}; triggerInstalled=${triggerInstalled}; hasTrigger=${hasFinalizeTrigger(path)}; child1=${JSON.stringify({ pid: child1.child.pid, ...child1Exit })}; child2=${child2Diagnostic}`
          )
        }
        if (triggerInstalled) {
          dropFinalizeTrigger(path)
          triggerInstalled = false
        }
      },
      () => {
        if (existsSync(`${path}.lock`)) throw new Error('P01 child left database lock')
        if (hasFinalizeTrigger(path)) throw new Error('P01 finalize trigger remained installed')
      },
      () => modelServer.close(),
    ])
    const combined = combinedScenarioFailure(primary, cleanupFailures)
    if (combined !== undefined) throw combined.error
  })
})

function b1ReadyBindings(): import('@eosway/lodestar-control').BusinessAttemptBindingPort {
  return {
    async acquire() {
      return { kind: 'ready', handle: 'p01-ready' as never, release() {} }
    },
    release() {},
  }
}
