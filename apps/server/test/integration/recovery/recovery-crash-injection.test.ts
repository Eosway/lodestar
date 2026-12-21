// 由 runtime-recovery.test.ts 按恢复场景拆分（Phase 2B：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, createFetchTransport, type InputValidator, type RegisteredTool } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { createDevIdentityResolver, type RequestIdentity } from '../../../src/identity.js'
import { createRunCoordinator, type RunCoordinator } from '../../../src/run/coordinator/index.js'
import { WaitService } from '../../../src/run/waits/index.js'
import { createRuntimeHttpServer } from '../../../src/http/runtime-routes.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { findSafeLoopbackPort } from '../../support/integration/safe-loopback.js'

const ACTOR = 'actor_w4'

const SYSTEM_PROMPT = 'You are the W4 recovery scripted assistant.'

const MODEL: Model<Api> = {
  id: 'gpt-w4-scripted',
  name: 'W4 Scripted Model',
  api: 'w4-test-api',
  provider: 'w4-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const SECRET = 'w4-confirmation-secret-0123456789abcdef'

const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'W4 Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer w4',
}

function assistantMessage(model: Model<Api>, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_USAGE,
    stopReason,
    timestamp: 1_700_000_000_000,
  }
}

type Step = { readonly toolCall?: { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }; readonly text?: string }

function scriptedStream(steps: readonly Step[]): StreamFn {
  let index = 0
  return (model) => {
    const step = steps[index]
    index += 1
    const stream = createAssistantMessageEventStream()
    if (step === undefined) {
      const message = assistantMessage(model, [], 'error')
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'error', reason: 'error', error: message })
      return stream
    }
    const content: AssistantMessage['content'] = []
    if (step.text !== undefined) content.push({ type: 'text', text: step.text })
    if (step.toolCall !== undefined) {
      content.push({ type: 'toolCall', id: step.toolCall.id, name: step.toolCall.name, arguments: step.toolCall.arguments as never })
    }
    const message = assistantMessage(model, content, step.toolCall === undefined ? 'stop' : 'toolUse')
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: step.toolCall === undefined ? 'stop' : 'toolUse', message })
    return stream
  }
}

const readTool: RegisteredTool = {
  manifest: {
    name: 'alarm.query',
    kind: 'business.query',
    title: '查询报警',
    description: '查询报警列表。',
    permissions: ['alarm:read'],
    riskLevel: 'R0',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'alarm.query',
    request: { type: 'http', method: 'POST', path: '/api/alert/data/list' },
  } as unknown as Binding,
}

const writeTool: RegisteredTool = {
  manifest: {
    name: 'device.add',
    kind: 'device.command',
    title: '新增设备',
    description: '登记一台设备。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string', title: '设备编号' } }, required: ['deviceId'], additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    idempotency: { required: true },
    confirmation: { required: true, ttlSeconds: 300, card: 'create' },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'device.add',
    request: { type: 'http', method: 'POST', path: '/api/device/add' },
  } as unknown as Binding,
  validateInput: (() => ({ ok: true })) as InputValidator,
}

function registry(): ToolRegistry {
  return new ToolRegistry().register(readTool).register(writeTool)
}

const tempDirs: string[] = []

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-w4-'))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

interface Backend {
  readonly baseUrl: string
  readonly count: () => number
  readonly close: () => Promise<void>
}

async function startBackend(responseDelayMs = 0): Promise<Backend> {
  let calls = 0
  const server: Server = createHttpServer((request, response) => {
    calls += 1
    request.resume()
    request.on('end', () => {
      const finish = (): void => {
        response.writeHead(200, { 'content-type': 'application/json' })
        if (request.url === '/api/device/add') response.end(JSON.stringify({ ok: true, id: 'd1' }))
        else response.end(JSON.stringify({ ok: true, devices: [{ id: 'dev-1' }] }))
      }
      if (responseDelayMs > 0) setTimeout(finish, responseDelayMs)
      else finish()
    })
  })
  const safePort = await findSafeLoopbackPort()
  await new Promise<void>((resolveListen) => server.listen(safePort, '127.0.0.1', resolveListen))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    count: () => calls,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.()
        server.close(() => resolveClose())
      }),
  }
}

interface CoordinatorFixture {
  readonly store: RuntimeStore
  readonly registry: ToolRegistry
  readonly coordinator: RunCoordinator
  readonly waits: WaitService
  readonly close: () => void
}

function recoveryCoordinator(
  dbPath: string,
  baseUrl: string,
  steps: readonly Step[] = [],
  tools: ToolRegistry = registry(),
  streamFn: StreamFn = scriptedStream(steps)
): CoordinatorFixture {
  const store = openRuntimeStore(dbPath)
  const now = (): string => new Date().toISOString()
  const coordinator = createRunCoordinator({
    store,
    registry: tools,
    createTransport: () =>
      createFetchTransport({
        baseUrl,
        authorization: () => IDENTITY.authorization,
      }),
    model: MODEL,
    streamFn,
    systemPrompt: SYSTEM_PROMPT,
    maxContextBytes: 128_000,
    confirmationSecret: SECRET,
    now,
    resolveRecoveryIdentity: (actorId) => (actorId === ACTOR ? IDENTITY : undefined),
  })
  const waits = new WaitService({ store, registry: tools, coordinator, now })
  return { store, registry: tools, coordinator, waits, close: () => store.close() }
}

async function until<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = fn()
    if (value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition timed out')
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
}

function waitForRun(coordinator: RunCoordinator, runId: string): Promise<import('@eosway/lodestar-spec').RunView> {
  return Promise.race([coordinator.waitForRun(runId), new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`run timeout: ${runId}`)), 8000))])
}

interface CrashResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

const CRASH_CHILD = resolve(import.meta.dirname, '../../support/integration/w4-crash-child.mjs')

const SERVER_DIR = resolve(import.meta.dirname, '../../..')

async function spawnCrash(scenario: Record<string, unknown>, timeoutMs = 30_000): Promise<CrashResult> {
  return new Promise((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, [CRASH_CHILD, JSON.stringify(scenario)], {
      cwd: SERVER_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectSpawn(new Error(`crash child timeout; stdout=${stdout}; stderr=${stderr}`))
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      rejectSpawn(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveSpawn({ code, stdout, stderr })
    })
  })
}

function parseFrames(text: string): number[] {
  const seqs: number[] = []
  for (const match of text.matchAll(/(?:^|\n)id: (\d+)\n/g)) seqs.push(Number(match[1]))
  return seqs
}

describe('W4 recovery: process-level D.4 crash injection', () => {
  it('before outbound: kills the child before runTool and recovers dispatching as unknown with zero backend calls', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'tool_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'before_outbound',
        runId: 'run_c1',
        conversationId: 'conv_c1',
        toolName: 'alarm.query',
      })
      expect(crash.stdout).toContain('RUN:run_c1')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(0)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'unused' }])
      try {
        await rec.coordinator.recover()
        const run = rec.store.getRun(ACTOR, 'run_c1')
        expect(run.status).toBe('failed')
        expect(run.failure).toMatchObject({ code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false })
        const [op] = rec.store.listOperations(ACTOR, 'run_c1')
        expect(op).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' } })
        expect(rec.store.listConversationEntriesForActor(ACTOR, 'conv_c1', 0, 100).entries.map((entry) => entry.kind)).toEqual(['user_input'])
        await rec.coordinator.recover()
        expect(backend.count()).toBe(0)
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  }, 30_000)

  it('after outbound before persist: counts one backend call and never resends the unknown operation', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'tool_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'after_outbound_before_persist',
        runId: 'run_c2',
        conversationId: 'conv_c2',
        toolName: 'alarm.query',
      })
      expect(crash.stdout).toContain('RUN:run_c2')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(1)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'unused' }])
      try {
        await rec.coordinator.recover()
        const run = rec.store.getRun(ACTOR, 'run_c2')
        expect(run.status).toBe('failed')
        expect(run.failure).toMatchObject({ code: 'OPERATION_OUTCOME_UNKNOWN', retryable: false })
        const [op] = rec.store.listOperations(ACTOR, 'run_c2')
        expect(op).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true, reason: 'recovery_unconfirmed' } })
        expect(rec.store.listAudits(ACTOR, 'run_c2')).toHaveLength(0)
        expect(backend.count()).toBe(1)
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  }, 30_000)

  it('after result persisted before transcript: resumes from the durable operation without calling the backend again', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'tool_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'after_result_before_transcript',
        runId: 'run_c3',
        conversationId: 'conv_c3',
        toolName: 'alarm.query',
      })
      expect(crash.stdout).toContain('RUN:run_c3')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(1)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Recovered transcript.' }])
      try {
        await rec.coordinator.recover()
        const final = await waitForRun(rec.coordinator, 'run_c3')
        expect(final.status).toBe('completed')
        expect(final.answer).toBe('Recovered transcript.')
        expect(backend.count()).toBe(1)
        const [op] = rec.store.listOperations(ACTOR, 'run_c3')
        expect(op).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
        const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_c3', 0, 100).entries
        expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
        const toolResult = entries[2]
        if (toolResult?.kind !== 'tool_result') throw new Error('expected tool_result')
        expect(toolResult).toMatchObject({ operationId: op.id, status: 'succeeded', isError: false })
        expect(rec.coordinator.getTrace('run_c3')?.modelRequests).toHaveLength(1)
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  }, 30_000)

  it('before decision persisted: keeps the open wait across restart and executes once after a fresh approval', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'decision_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'before_decision_persist',
        runId: 'run_d4',
        conversationId: 'conv_d4',
      })
      expect(crash.stdout).toContain('RUN:run_d4')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(0)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Approved after crash.' }])
      try {
        await rec.coordinator.recover()
        const openBefore = rec.store.listWaits(ACTOR, 'run_d4').find((wait) => wait.status === 'open')
        expect(openBefore).toBeDefined()
        expect(rec.store.getRun(ACTOR, 'run_d4').status).toBe('waiting')
        expect(backend.count()).toBe(0)
        const decided = await rec.waits.decide(IDENTITY, 'run_d4', openBefore!.id, { decision: 'approve' })
        expect(decided.status).toBe(201)
        const final = await waitForRun(rec.coordinator, 'run_d4')
        expect(final.status).toBe('completed')
        expect(final.answer).toBe('Approved after crash.')
        expect(backend.count()).toBe(1)
        const [op] = rec.store.listOperations(ACTOR, 'run_d4')
        expect(op).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  }, 30_000)

  it('after decision persisted: fails closed without the in-memory approver identity and never calls the backend', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const crash = await spawnCrash({
        kind: 'decision_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'after_decision_persist',
        runId: 'run_d5',
        conversationId: 'conv_d5',
      })
      expect(crash.stdout).toContain('RUN:run_d5')
      expect(crash.code).not.toBe(0)
      expect(backend.count()).toBe(0)
      const rec = recoveryCoordinator(dbPath, backend.baseUrl, [{ text: 'Fail-closed recovered.' }])
      try {
        await rec.coordinator.recover()
        const final = await waitForRun(rec.coordinator, 'run_d5')
        expect(final.status).toBe('completed')
        expect(final.answer).toBe('Fail-closed recovered.')
        expect(backend.count()).toBe(0)
        const [op] = rec.store.listOperations(ACTOR, 'run_d5')
        expect(op).toMatchObject({
          status: 'failed',
          outcome: { kind: 'failed', outbound: false, code: 'PERMISSION_DENIED', reason: 'APPROVAL_PERMISSION_UNAVAILABLE', retryable: false },
        })
        const audits = rec.store.listAudits(ACTOR, 'run_d5')
        expect(audits.some((audit) => audit.outbound === false && audit.reason === 'APPROVAL_PERMISSION_UNAVAILABLE')).toBe(true)
        expect(JSON.stringify(audits)).not.toContain(SECRET)
        const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_d5', 0, 100).entries
        expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
        const toolResult = entries[2]
        if (toolResult?.kind !== 'tool_result') throw new Error('expected tool_result')
        expect(toolResult).toMatchObject({ status: 'failed', isError: true, code: 'PERMISSION_DENIED' })
      } finally {
        rec.close()
      }
    } finally {
      await backend.close()
    }
  }, 30_000)

  it('mid outbox delivery: after a hard kill the persisted outbox replays remaining events contiguously', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    try {
      const pending = spawn(
        process.execPath,
        [CRASH_CHILD, JSON.stringify({ kind: 'outbox_crash', dbPath, crashPoint: 'outbox_mid_delivery', conversationId: 'conv_outbox' })],
        {
          cwd: SERVER_DIR,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      )
      const exited = new Promise<number | null>((resolveExit) => pending.on('close', resolveExit))
      let stdout = ''
      let stderr = ''
      let port: number | undefined
      let runId: string | undefined
      pending.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
        const portMatch = /PORT:(\d+)/.exec(stdout)
        const runMatch = /RUN:([A-Za-z0-9_-]+)/.exec(stdout)
        if (portMatch !== null) port = Number(portMatch[1])
        if (runMatch !== null) runId = runMatch[1]
      })
      pending.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8')
      })
      await until(() => (port !== undefined && runId !== undefined ? { port, runId } : undefined), 15_000)
      let received = ''
      try {
        const response = await fetch(`http://127.0.0.1:${port}/runs/${runId}/events?after=0`)
        received = await response.text()
      } catch {
        // 进程被 SIGKILL 时连接会中断；已收到的帧保留在 received 中。
      }
      const code = await exited
      expect(code).not.toBe(0)
      const receivedSeqs = parseFrames(received)
      expect(receivedSeqs).toEqual([...receivedSeqs].sort((a, b) => a - b))
      expect(backend.count()).toBe(0)

      const rec = recoveryCoordinator(dbPath, backend.baseUrl)
      try {
        const before = rec.store.getRun(ACTOR, runId!)
        expect(before.status).toBe('completed')
        expect(before.answer).toBe('Outbox answer.')
        const persisted = rec.store.readRunEvents(ACTOR, runId!, { afterSeq: 0, limit: 1000 })
        const persistedSeqs = persisted.events.map((event) => event.seq)
        expect(persistedSeqs).toEqual(Array.from({ length: before.lastEventSeq }, (_, index) => index + 1))
        expect(persisted.events[persisted.events.length - 1]?.type).toBe('run.finished')
        expect(receivedSeqs).toEqual(persistedSeqs.slice(0, receivedSeqs.length))
        const cursor = receivedSeqs.length === 0 ? 0 : receivedSeqs[receivedSeqs.length - 1]!

        // 重开恢复服务：SSE 只从持久发件箱按 Last-Event-ID 续传，不再触发任何执行。
        const server = createRuntimeHttpServer({
          identity: createDevIdentityResolver({ id: ACTOR, name: 'W4 Actor', permissions: ['alarm:read', 'alarm:write'], authorization: 'Bearer w4' }),
          store: rec.store,
          waits: rec.waits,
          pollMs: 10,
          heartbeatMs: 1000,
        })
        await server.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
        const restPort = (server.server.address() as AddressInfo).port
        try {
          const resumed = await fetch(`http://127.0.0.1:${restPort}/runs/${runId}/events`, { headers: { 'last-event-id': String(cursor) } })
          const resumedText = await resumed.text()
          const resumedSeqs = parseFrames(resumedText)
          expect(resumedSeqs).toEqual(persistedSeqs.filter((seq) => seq > cursor))
          expect(resumedText).toContain('"type":"run.finished"')
          const after = rec.store.getRun(ACTOR, runId!)
          expect(after.lastEventSeq).toBe(before.lastEventSeq)
          expect(after.endedAt).toBe(before.endedAt)
          expect(rec.store.readRunEvents(ACTOR, runId!, { afterSeq: 0, limit: 1000 }).events).toHaveLength(persistedSeqs.length)
        } finally {
          await server.close()
        }
      } finally {
        rec.close()
      }
      expect(stderr).not.toContain('CRASH_CHILD_ERROR')
    } finally {
      await backend.close()
    }
  }, 30_000)
})
