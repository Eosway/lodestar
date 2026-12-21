// 由 runtime-recovery.test.ts 按恢复场景拆分（Phase 2B：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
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
import { type RequestIdentity } from '../../../src/identity.js'
import { createRunCoordinator, type RunCoordinator } from '../../../src/run/coordinator/index.js'
import { WaitService } from '../../../src/run/waits/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { RuntimeStoreError } from '../../../src/store/runtime/errors.js'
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

const T0 = '2026-12-18T05:00:00.000Z'

/** W6c：显式会话必须是本人未归档 product 会话；为既有恢复夹具幂等预置。 */
function ensureProductConversation(store: RuntimeStore, conversationId: string, actorId: string = ACTOR, createdAt: string = T0): void {
  try {
    store.getConversationDetail(actorId, conversationId)
    return
  } catch (error) {
    if (!(error instanceof RuntimeStoreError) || (error.code !== 'not_found' && error.code !== 'not_owned')) throw error
  }
  store.createConversation(actorId, { id: conversationId, title: `W4 ${conversationId}`, createdAt })
}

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

describe('W3W4 fix-1: evidence contract, atomic wait recovery, structured model errors and durable N7 queue', () => {
  it('persists a second keyed submission in the same conversation as a queued run and recovers both in order after reopen', async () => {
    const dbPath = tempDbPath()
    let releaseRequested: (() => void) | undefined
    const firstRequested = new Promise<void>((resolve) => {
      releaseRequested = resolve
    })
    let gatedCalls = 0
    const gatedStream: StreamFn = (model) => {
      gatedCalls += 1
      if (gatedCalls === 1) {
        releaseRequested?.()
        // 第一次模型请求永不返回，模拟进程在首个 run 中断时的持久状态。
        return createAssistantMessageEventStream()
      }
      const stream = createAssistantMessageEventStream()
      const message = assistantMessage(model, [{ type: 'text', text: 'unexpected' }], 'stop')
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: 'stop', message })
      return stream
    }
    const first = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [], registry(), gatedStream)
    let runId1: string
    let runId2: string
    try {
      ensureProductConversation(first.store, 'conv_durable_q')
      const one = first.waits.submitRun(IDENTITY, { input: 'first queued input', conversationId: 'conv_durable_q' }, 'key_durable_q1')
      expect(one.status).toBe(202)
      runId1 = one.body.runId
      await firstRequested
      const two = first.waits.submitRun(IDENTITY, { input: 'second queued input', conversationId: 'conv_durable_q' }, 'key_durable_q2')
      expect(two.status).toBe(202)
      runId2 = two.body.runId
      expect(runId2).not.toBe(runId1)
      const secondView = first.store.getRun(ACTOR, runId2)
      expect(secondView).toMatchObject({ status: 'queued', conversationId: 'conv_durable_q' })
      expect(first.store.findRunSubmission(ACTOR, 'key_durable_q2')).toMatchObject({ runId: runId2, conversationId: 'conv_durable_q' })
      // 同步返回 202 之前，run 行、user_input 与 submission 已经同事务落库。
      expect(first.store.listActiveRuns().find((run) => run.id === runId2)?.conversationId).toBe('conv_durable_q')
    } finally {
      // 关闭首个 store 模拟硬崩溃后的重启；未决模型流不会再访问已关闭的 store。
      first.close()
    }
    const raw = new DatabaseSync(dbPath)
    try {
      const row = raw.prepare('SELECT conversation_id, status FROM runtime_runs WHERE id = ?').get(runId2) as unknown as {
        conversation_id: string | null
        status: string
      }
      expect(row).toEqual({ conversation_id: null, status: 'queued' })
      const entry = raw.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ?').get(runId2) as unknown as { count: number }
      expect(Number(entry.count)).toBe(0)
      const submission = raw
        .prepare('SELECT run_id, conversation_id, input_text, entry_id FROM runtime_run_submissions WHERE actor_id = ? AND idempotency_key = ?')
        .get(ACTOR, 'key_durable_q2') as unknown as { run_id: string; conversation_id: string; input_text: string; entry_id: string }
      expect(submission).toMatchObject({ run_id: runId2, conversation_id: 'conv_durable_q', input_text: 'second queued input' })
      expect(typeof submission.entry_id === 'string' && submission.entry_id.length > 0).toBe(true)
    } finally {
      raw.close()
    }

    const rec = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [{ text: 'First recovered.' }, { text: 'Second recovered.' }])
    try {
      await rec.coordinator.recover()
      const finalOne = await waitForRun(rec.coordinator, runId1)
      const finalTwo = await waitForRun(rec.coordinator, runId2)
      expect(finalOne.status).toBe('completed')
      expect(finalOne.answer).toBe('First recovered.')
      expect(finalTwo.status).toBe('completed')
      expect(finalTwo.answer).toBe('Second recovered.')
      expect(finalTwo.conversationId).toBe('conv_durable_q')
      expect(finalTwo.startedAt !== undefined && finalOne.endedAt !== undefined && finalTwo.startedAt >= finalOne.endedAt).toBe(true)
      const binds = new DatabaseSync(dbPath)
      try {
        const row = binds.prepare('SELECT conversation_id, status FROM runtime_runs WHERE id = ?').get(runId2) as unknown as {
          conversation_id: string
          status: string
        }
        expect(row).toEqual({ conversation_id: 'conv_durable_q', status: 'completed' })
      } finally {
        binds.close()
      }
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_durable_q', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'user_input', 'assistant_message'])
      const replay = rec.waits.submitRun(IDENTITY, { input: 'second queued input', conversationId: 'conv_durable_q' }, 'key_durable_q2')
      expect(replay).toEqual({ status: 202, body: { runId: runId2, conversationId: 'conv_durable_q', replayed: true } })
      expect(() => rec.waits.submitRun(IDENTITY, { input: 'different', conversationId: 'conv_durable_q' }, 'key_durable_q2')).toThrowError(
        expect.objectContaining({ code: 'idempotency_key_conflict', status: 409 })
      )
    } finally {
      rec.close()
    }
  })

  it('binds and activates two keyed runs behind a waiting first run without treating queued submissions as conflicts', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    let markR2Started: (() => void) | undefined
    const r2Started = new Promise<void>((resolveStarted) => {
      markR2Started = resolveStarted
    })
    let markR3Started: (() => void) | undefined
    const r3Started = new Promise<void>((resolveStarted) => {
      markR3Started = resolveStarted
    })
    let releaseR2: (() => void) | undefined
    const r2Gate = new Promise<void>((resolveGate) => {
      releaseR2 = resolveGate
    })
    let releaseR3: (() => void) | undefined
    const r3Gate = new Promise<void>((resolveGate) => {
      releaseR3 = resolveGate
    })
    let callIndex = 0
    const heldStream: StreamFn = (model) => {
      callIndex += 1
      const call = callIndex
      const stream = createAssistantMessageEventStream()
      if (call === 1) {
        const message = assistantMessage(model, [{ type: 'toolCall', id: 'call_h01_r1', name: 'device.add', arguments: { deviceId: 'd1' } }], 'toolUse')
        stream.push({ type: 'start', partial: message })
        stream.push({ type: 'done', reason: 'toolUse', message })
        return stream
      }
      if (call === 2) {
        const message = assistantMessage(model, [{ type: 'text', text: 'R1 done.' }], 'stop')
        stream.push({ type: 'start', partial: message })
        stream.push({ type: 'done', reason: 'stop', message })
        return stream
      }
      if (call === 3) {
        const message = assistantMessage(model, [{ type: 'text', text: 'R2 done.' }], 'stop')
        stream.push({ type: 'start', partial: message })
        markR2Started?.()
        void r2Gate.then(() => stream.push({ type: 'done', reason: 'stop', message }))
        return stream
      }
      if (call === 4) {
        const message = assistantMessage(model, [{ type: 'text', text: 'R3 done.' }], 'stop')
        stream.push({ type: 'start', partial: message })
        markR3Started?.()
        void r3Gate.then(() => stream.push({ type: 'done', reason: 'stop', message }))
        return stream
      }
      const errorMessage = assistantMessage(model, [], 'error')
      stream.push({ type: 'start', partial: errorMessage })
      stream.push({ type: 'error', reason: 'error', error: errorMessage })
      return stream
    }
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [], registry(), heldStream)
    try {
      ensureProductConversation(rec.store, 'conv_h01_three')
      const first = rec.waits.submitRun(IDENTITY, { input: 'R1 input', conversationId: 'conv_h01_three' }, 'key_h01_r1')
      expect(first.status).toBe(202)
      const run1 = first.body.runId
      const wait = await until(() => rec.store.listWaits(ACTOR, run1).find((item) => item.status === 'open'))
      expect(wait.kind).toBe('approval')
      expect(rec.store.getConversationDetail(ACTOR, 'conv_h01_three').conversation.activeRunId).toBe(run1)
      const second = rec.waits.submitRun(IDENTITY, { input: 'R2 input', conversationId: 'conv_h01_three' }, 'key_h01_r2')
      const third = rec.waits.submitRun(IDENTITY, { input: 'R3 input', conversationId: 'conv_h01_three' }, 'key_h01_r3')
      expect(second.status).toBe(202)
      expect(third.status).toBe(202)
      const run2 = second.body.runId
      const run3 = third.body.runId
      expect(new Set([run1, run2, run3]).size).toBe(3)
      expect(rec.store.getConversationDetail(ACTOR, 'conv_h01_three').conversation.activeRunId).toBe(run1)
      const raw = new DatabaseSync(dbPath)
      try {
        const rows = raw.prepare('SELECT id, conversation_id, status FROM runtime_runs WHERE id IN (?, ?, ?)').all(run1, run2, run3) as unknown as Array<{
          id: string
          conversation_id: string | null
          status: string
        }>
        expect(rows.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
          [
            { id: run1, conversation_id: 'conv_h01_three', status: 'waiting' },
            { id: run2, conversation_id: null, status: 'queued' },
            { id: run3, conversation_id: null, status: 'queued' },
          ].sort((a, b) => a.id.localeCompare(b.id))
        )
      } finally {
        raw.close()
      }

      const decided = await rec.waits.decide(IDENTITY, run1, wait.id, { decision: 'approve' })
      expect(decided.status).toBe(201)
      const final1 = await waitForRun(rec.coordinator, run1)
      expect(final1).toMatchObject({ status: 'completed', answer: 'R1 done.' })
      await r2Started
      expect(rec.store.getConversationDetail(ACTOR, 'conv_h01_three').conversation.activeRunId).toBe(run2)
      releaseR2?.()
      const final2 = await waitForRun(rec.coordinator, run2)
      expect(final2).toMatchObject({ status: 'completed', answer: 'R2 done.', conversationId: 'conv_h01_three' })
      await r3Started
      expect(rec.store.getConversationDetail(ACTOR, 'conv_h01_three').conversation.activeRunId).toBe(run3)
      releaseR3?.()
      const final3 = await waitForRun(rec.coordinator, run3)
      expect(final3).toMatchObject({ status: 'completed', answer: 'R3 done.', conversationId: 'conv_h01_three' })
      expect(rec.store.getConversationDetail(ACTOR, 'conv_h01_three').conversation).not.toHaveProperty('activeRunId')

      for (const [runId, expected] of [
        [run1, final1],
        [run2, final2],
        [run3, final3],
      ] as const) {
        expect(rec.store.getRun(ACTOR, runId)).toEqual(expected)
        expect(rec.store.getRun(ACTOR, runId).status).not.toBe('failed')
        expect(rec.store.getRun(ACTOR, runId).failure).toBeUndefined()
      }
      expect(rec.store.findRunSubmission(ACTOR, 'key_h01_r1')).toMatchObject({ runId: run1, conversationId: 'conv_h01_three' })
      expect(rec.store.findRunSubmission(ACTOR, 'key_h01_r2')).toMatchObject({ runId: run2, conversationId: 'conv_h01_three' })
      expect(rec.store.findRunSubmission(ACTOR, 'key_h01_r3')).toMatchObject({ runId: run3, conversationId: 'conv_h01_three' })
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_h01_three', 0, 100).entries
      expect(entries.filter((entry) => entry.kind === 'user_input').map((entry) => entry.text)).toEqual(['R1 input', 'R2 input', 'R3 input'])
      const assistantTexts = entries
        .filter((entry): entry is Extract<(typeof entries)[number], { kind: 'assistant_message' }> => entry.kind === 'assistant_message')
        .map((entry) => entry.text)
        .filter((text) => text.length > 0)
      expect(assistantTexts).toEqual(['R1 done.', 'R2 done.', 'R3 done.'])
      const rawAfter = new DatabaseSync(dbPath)
      try {
        const rows = rawAfter.prepare('SELECT id, conversation_id, status FROM runtime_runs WHERE id IN (?, ?, ?)').all(run1, run2, run3) as unknown as Array<{
          id: string
          conversation_id: string | null
          status: string
        }>
        expect(rows).toHaveLength(3)
        for (const row of rows) expect(row).toMatchObject({ conversation_id: 'conv_h01_three', status: 'completed' })
      } finally {
        rawAfter.close()
      }
      expect(backend.count()).toBe(1)
    } finally {
      releaseR2?.()
      releaseR3?.()
      rec.close()
      await backend.close()
    }
  })

  it('recovers a queued keyed run after process death and replays the original run id', async () => {
    const dbPath = tempDbPath()
    const conversationId = 'conv_e11_process'
    const crash = await spawnCrash({
      kind: 'queued_keyed_crash',
      dbPath,
      crashPoint: 'before_outbound',
      conversationId,
    })
    expect(crash.code).not.toBe(0)
    const firstRunId = /FIRST:(run_[^\s]+)/.exec(crash.stdout)?.[1]
    const secondRunId = /RUN:(run_[^\s]+)/.exec(crash.stdout)?.[1]
    expect(firstRunId).toBeDefined()
    expect(secondRunId).toBeDefined()
    if (firstRunId === undefined || secondRunId === undefined) return

    // 进程被强杀后：排队 run 行存在但 conversation_id 临时为 NULL；user_input 尚未落账；幂等记录已持久。
    const raw = new DatabaseSync(dbPath)
    try {
      const runRow = raw.prepare('SELECT conversation_id, status FROM runtime_runs WHERE id = ?').get(secondRunId) as
        { readonly conversation_id: string | null; readonly status: string } | undefined
      expect(runRow).toEqual({ conversation_id: null, status: 'queued' })
      const submissionRow = raw
        .prepare('SELECT run_id, conversation_id, input_text FROM runtime_run_submissions WHERE actor_id = ? AND idempotency_key = ?')
        .get(ACTOR, 'key_queued_e11') as { readonly run_id: string; readonly conversation_id: string | null; readonly input_text: string | null } | undefined
      expect(submissionRow).toEqual({ run_id: secondRunId, conversation_id: conversationId, input_text: 'second queued run' })
      const queuedEntryCount = raw.prepare('SELECT COUNT(*) AS count FROM runtime_session_entries WHERE run_id = ?').get(secondRunId) as {
        readonly count: number
      }
      expect(Number(queuedEntryCount.count)).toBe(0)
    } finally {
      raw.close()
    }

    const rec = recoveryCoordinator(dbPath, 'http://127.0.0.1:1', [{ text: 'First recovered.' }, { text: 'Second recovered.' }])
    try {
      await rec.coordinator.recover()
      const [firstFinal, secondFinal] = await Promise.all([waitForRun(rec.coordinator, firstRunId), waitForRun(rec.coordinator, secondRunId)])
      expect(firstFinal.status).toBe('completed')
      expect(firstFinal.answer).toBe('First recovered.')
      expect(secondFinal.status).toBe('completed')
      expect(secondFinal.answer).toBe('Second recovered.')

      const verify = new DatabaseSync(dbPath)
      try {
        const bound = verify.prepare('SELECT conversation_id FROM runtime_runs WHERE id = ?').get(secondRunId) as
          { readonly conversation_id: string | null } | undefined
        expect(bound?.conversation_id).toBe(conversationId)
      } finally {
        verify.close()
      }
      const entries = rec.store.listConversationEntriesInternalForActor(ACTOR, conversationId, { afterSeq: 0, limit: 50 }).entries
      expect(entries.map((entry) => `${entry.kind}:${entry.runId ?? ''}`)).toEqual([
        `user_input:${firstRunId}`,
        `assistant_message:${firstRunId}`,
        `user_input:${secondRunId}`,
        `assistant_message:${secondRunId}`,
      ])

      const replay = rec.waits.submitRun(IDENTITY, { input: 'second queued run', conversationId }, 'key_queued_e11')
      expect(replay.status).toBe(202)
      expect(replay.body).toMatchObject({ runId: secondRunId, conversationId, replayed: true })
      const afterReplay = rec.store.listConversationEntriesInternalForActor(ACTOR, conversationId, { afterSeq: 0, limit: 50 }).entries
      expect(afterReplay.length).toBe(4)
    } finally {
      rec.close()
    }
  }, 30_000)
})
