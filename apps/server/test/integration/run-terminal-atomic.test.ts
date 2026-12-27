import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { ToolRegistry, type Binding, type RegisteredTool, type ToolManifest } from '@eosway/lodestar-capset'
import { createFetchTransport, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import type { RequestIdentity } from '../../src/identity.js'
import { createRunCoordinator, type CoordinatorBudgets, type RunCoordinator } from '../../src/run/coordinator/index.js'
import { finalizeRunWithAnswer, type FinalizeRunWithAnswerInput } from '../../src/run/lifecycle/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'
import { RuntimeStoreError } from '../../src/store/runtime/errors.js'
import { findSafeLoopbackPort } from '../support/integration/safe-loopback.js'

const ACTOR = 'actor_w4'
const SYSTEM_PROMPT = 'You are the A04 terminal-commit scripted assistant.'
const MODEL: Model<Api> = {
  id: 'gpt-a04-scripted',
  name: 'A04 Scripted Model',
  api: 'a04-test-api',
  provider: 'a04-test-provider',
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
const T0 = '2026-12-23T05:00:00.000Z'
const T1 = '2026-12-23T05:00:01.000Z'
const T2 = '2026-12-23T05:00:02.000Z'
const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'W4 Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer w4',
}
const BUDGETS: CoordinatorBudgets = { transportRetries: 0, maxModelStepRetries: 0, maxCompressionAttempts: 0 }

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
  binding: { tool: 'alarm.query', request: { type: 'http', method: 'POST', path: '/api/alert/data/list' } } as unknown as Binding,
}
const approvalWriteTool: RegisteredTool = {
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
  binding: { tool: 'device.add', request: { type: 'http', method: 'POST', path: '/api/device/add' } } as unknown as Binding,
  validateInput: (() => ({ ok: true })) as never,
}

function registry(): ToolRegistry {
  return new ToolRegistry().register(readTool).register(approvalWriteTool)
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

const tempDirs: string[] = []
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-a04-terminal-'))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

const CRASH_CHILD = resolve(import.meta.dirname, '../support/integration/crash-child.mjs')
const SERVER_DIR = resolve(import.meta.dirname, '../..')

async function spawnCrash(scenario: Record<string, unknown>, timeoutMs = 30_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, [CRASH_CHILD, JSON.stringify(scenario)], { cwd: SERVER_DIR, stdio: ['ignore', 'pipe', 'pipe'] })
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

interface Backend {
  readonly baseUrl: string
  readonly count: () => number
  readonly close: () => Promise<void>
}
async function startBackend(): Promise<Backend> {
  let calls = 0
  const server: Server = createHttpServer((request, response) => {
    calls += 1
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true, devices: [{ id: 'dev-1' }] }))
    })
  })
  const port = await findSafeLoopbackPort()
  await new Promise<void>((resolveListen) => server.listen(port, '127.0.0.1', resolveListen))
  const actualPort = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${actualPort}`,
    count: () => calls,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.()
        server.close(() => resolveClose())
      }),
  }
}

interface CoordinatorOptions {
  readonly dbPath: string
  readonly baseUrl?: string
  readonly steps: readonly Step[]
}

function buildCoordinator(options: CoordinatorOptions): { readonly store: RuntimeStore; readonly coordinator: RunCoordinator; readonly close: () => void } {
  const store = openRuntimeStore(options.dbPath)
  const coordinator = createRunCoordinator({
    store,
    registry: registry(),
    createTransport: (): Transport =>
      createFetchTransport({
        baseUrl: options.baseUrl ?? 'http://127.0.0.1:1',
        authorization: () => IDENTITY.authorization,
      }),
    model: MODEL,
    streamFn: scriptedStream(options.steps),
    systemPrompt: SYSTEM_PROMPT,
    maxContextBytes: 128_000,
    budgets: BUDGETS,
    now: () => new Date().toISOString(),
    resolveRecoveryIdentity: (actorId) => (actorId === ACTOR ? IDENTITY : undefined),
  })
  return { store, coordinator, close: () => store.close() }
}

function waitForTerminal(coordinator: RunCoordinator, runId: string): Promise<import('@eosway/lodestar-spec').RunView> {
  return Promise.race([coordinator.waitForRun(runId), new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`run timeout: ${runId}`)), 10_000))])
}

function entryKinds(store: RuntimeStore, conversationId: string): string[] {
  return store.listConversationEntriesForActor(ACTOR, conversationId, 0, 100).entries.map((entry) => entry.kind)
}

function eventTypes(store: RuntimeStore, runId: string): string[] {
  return store.readRunEvents(ACTOR, runId, { limit: 200 }).events.map((event) => event.type)
}

function eventCount(store: RuntimeStore, runId: string, type: string): number {
  return eventTypes(store, runId).filter((item) => item === type).length
}

function seedActiveRun(store: RuntimeStore, runId: string, conversationId: string): void {
  store.createConversation(ACTOR, { id: conversationId, title: conversationId, createdAt: T0 })
  store.createRun(ACTOR, { id: runId, conversationId, createdAt: T0 })
  store.appendSessionEntry(ACTOR, { id: `entry_user_${runId}`, conversationId, createdAt: T0, runId, kind: 'user_input', text: `seed ${runId}` })
  store.updateRunStatus(ACTOR, runId, { status: 'running', at: T0 })
}

function finalizeInput(runId: string, conversationId: string, entryId: string, answer: string): FinalizeRunWithAnswerInput {
  return {
    actorId: ACTOR,
    runId,
    at: T2,
    answer,
    entry: { entryId, conversationId, createdAt: T2, text: answer },
    redaction: { secretValues: [], secretKeys: [] },
  }
}

function errorCodeOf(fn: () => unknown): string | undefined {
  try {
    fn()
    return undefined
  } catch (error) {
    return error instanceof RuntimeStoreError ? error.code : `unexpected:${String(error)}`
  }
}

describe('atomic run terminal commit', () => {
  it('commits no final answer when killed before terminal commit, then completes once and only once on recovery (pure answer)', async () => {
    const dbPath = tempDbPath()
    const conversationId = 'conv_a04_pure'
    const crash = await spawnCrash({ kind: 'outbox_crash', dbPath, crashPoint: 'before_terminal_commit', conversationId })
    expect(crash.code).not.toBe(0)
    expect(crash.stderr).not.toContain('DID_NOT_CRASH')
    const runMatch = /RUN:(\S+)/.exec(crash.stdout)
    expect(runMatch).not.toBeNull()
    const runId = runMatch![1] as string

    const inspect = openRuntimeStore(dbPath)
    try {
      const active = inspect.listActiveRuns()
      expect(active.map((run) => run.id)).toEqual([runId])
      expect(inspect.getRun(ACTOR, runId).status).toBe('running')
      expect(entryKinds(inspect, conversationId)).toEqual(['user_input'])
      expect(eventCount(inspect, runId, 'message.completed')).toBe(0)
      expect(eventCount(inspect, runId, 'run.finished')).toBe(0)
    } finally {
      inspect.close()
    }

    const rec = buildCoordinator({ dbPath, steps: [{ text: 'Recovered pure answer.' }] })
    try {
      await rec.coordinator.recover()
      const final = await waitForTerminal(rec.coordinator, runId)
      expect(final.id).toBe(runId)
      expect(final).toMatchObject({ status: 'completed', answer: 'Recovered pure answer.' })
      const entries = rec.store.listConversationEntriesForActor(ACTOR, conversationId, 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
      expect(entries[1]).toMatchObject({ text: 'Recovered pure answer.' })
      const events = rec.store.readRunEvents(ACTOR, runId, { limit: 200 })
      expect(events.events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
      expect(events.events.filter((event) => event.type === 'message.completed')).toHaveLength(1)
      expect(events.events.map((event) => event.seq)).toEqual(events.events.map((_, index) => index + 1))
      expect(events.events.at(-1)).toMatchObject({ type: 'run.finished', payload: { status: 'completed', answer: 'Recovered pure answer.' } })
      expect(events.lastEventSeq).toBe(events.events.length)
      expect(rec.store.getRunSnapshot(ACTOR, runId)).toMatchObject({ lastEventSeq: events.events.length, run: { id: runId, status: 'completed' } })

      // 终态后再次 recover 与进程重启后 recover 均不新增条目/事件
      await rec.coordinator.recover()
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 150))
      expect(rec.store.listConversationEntriesForActor(ACTOR, conversationId, 0, 100).entries).toHaveLength(2)
      expect(eventCount(rec.store, runId, 'run.finished')).toBe(1)
    } finally {
      await rec.coordinator.close()
      rec.close()
    }

    const reopened = buildCoordinator({ dbPath, steps: [{ text: 'must not run' }] })
    try {
      await reopened.coordinator.recover()
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 150))
      expect(reopened.store.getRun(ACTOR, runId)).toMatchObject({ status: 'completed', answer: 'Recovered pure answer.' })
      expect(reopened.store.listConversationEntriesForActor(ACTOR, conversationId, 0, 100).entries).toHaveLength(2)
      expect(eventCount(reopened.store, runId, 'run.finished')).toBe(1)
      expect(eventCount(reopened.store, runId, 'message.completed')).toBe(1)
    } finally {
      await reopened.coordinator.close()
      reopened.close()
    }
  }, 30_000)

  it('commits the persisted tool result plus exactly one final answer and terminal after a pre-commit crash without redispatching the tool', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const runId = 'run_a04_tool'
    const conversationId = 'conv_a04_tool'
    try {
      const crash = await spawnCrash({
        kind: 'tool_crash',
        dbPath,
        baseUrl: backend.baseUrl,
        crashPoint: 'before_terminal_commit',
        runId,
        conversationId,
        toolName: 'alarm.query',
      })
      expect(crash.code).not.toBe(0)
      expect(crash.stdout).toContain(`RUN:${runId}`)
      expect(backend.count()).toBe(1)

      const inspect = openRuntimeStore(dbPath)
      try {
        expect(inspect.getRun(ACTOR, runId).status).toBe('running')
        const entries = inspect.listConversationEntriesForActor(ACTOR, conversationId, 0, 100).entries
        expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result'])
        const assistant = entries[1]
        if (assistant?.kind !== 'assistant_message') throw new Error('expected assistant tool call entry')
        expect(assistant.toolCalls).toHaveLength(1)
        expect(inspect.listOperations(ACTOR, runId)).toMatchObject([
          { toolName: 'alarm.query', status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } },
        ])
        expect(eventCount(inspect, runId, 'message.completed')).toBe(1)
        expect(eventCount(inspect, runId, 'run.finished')).toBe(0)
      } finally {
        inspect.close()
      }

      const rec = buildCoordinator({ dbPath, baseUrl: backend.baseUrl, steps: [{ text: 'Final after tool.' }] })
      try {
        await rec.coordinator.recover()
        const final = await waitForTerminal(rec.coordinator, runId)
        expect(final).toMatchObject({ id: runId, status: 'completed', answer: 'Final after tool.' })
        const entries = rec.store.listConversationEntriesForActor(ACTOR, conversationId, 0, 100).entries
        expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
        expect(entries[3]).toMatchObject({ text: 'Final after tool.' })
        const finalAnswerEntries = entries.filter((entry) => entry.kind === 'assistant_message' && entry.toolCalls.length === 0)
        expect(finalAnswerEntries).toHaveLength(1)
        expect(eventCount(rec.store, runId, 'run.finished')).toBe(1)
        expect(eventCount(rec.store, runId, 'message.completed')).toBe(2)
        expect(rec.store.listOperations(ACTOR, runId)).toHaveLength(1)
        expect(backend.count()).toBe(1)
        await rec.coordinator.recover()
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 150))
        expect(backend.count()).toBe(1)
        expect(eventCount(rec.store, runId, 'run.finished')).toBe(1)
      } finally {
        await rec.coordinator.close()
        rec.close()
      }
    } finally {
      await backend.close()
    }
  }, 30_000)

  it('recovers a succeeded write already persisted in the transcript without any new outbound and finalizes once', async () => {
    const dbPath = tempDbPath()
    const store = openRuntimeStore(dbPath)
    const runId = 'run_a04_write'
    const conversationId = 'conv_a04_write'
    const operationId = `op_${runId}`
    try {
      seedActiveRun(store, runId, conversationId)
      store.applyToolBatch(ACTOR, runId, {
        operations: [
          {
            id: operationId,
            runId,
            toolCallId: 'call_seed',
            toolName: 'device.add',
            toolKind: 'device.command',
            riskLevel: 'R2',
            status: 'ready',
            argsRaw: { deviceId: 'dev-1' },
            argsSummary: { deviceId: 'dev-1' },
            createdAt: T0,
          },
        ],
        entries: [
          {
            draft: {
              id: `entry_asst_${runId}`,
              conversationId,
              createdAt: T0,
              runId,
              kind: 'assistant_message',
              text: '',
              toolCalls: [{ operationId, toolCallId: 'call_seed', toolName: 'device.add', toolKind: 'device.command', arguments: { deviceId: 'dev-1' } }],
            },
          },
        ],
      })
      store.claimOperation(ACTOR, runId, operationId, T1)
      store.settleOperation(ACTOR, runId, operationId, {
        at: T1,
        outcome: { kind: 'succeeded', outbound: true },
        result: { summary: '{"ok":true}' },
      })
      store.appendSessionEntry(ACTOR, {
        id: `entry_result_${runId}`,
        conversationId,
        createdAt: T1,
        runId,
        kind: 'tool_result',
        operationId,
        status: 'succeeded',
        text: '{"ok":true}',
        truncated: false,
        isError: false,
      })
    } finally {
      store.close()
    }

    const outbound: unknown[] = []
    const rec = openRuntimeStore(dbPath)
    const coordinator = createRunCoordinator({
      store: rec,
      registry: registry(),
      createTransport: (): Transport => ({
        async request(request) {
          outbound.push(request)
          throw new Error('unexpected outbound after persisted success')
        },
      }),
      model: MODEL,
      streamFn: scriptedStream([{ text: 'Final after persisted write.' }]),
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 128_000,
      budgets: BUDGETS,
      now: () => new Date().toISOString(),
      resolveRecoveryIdentity: (actorId) => (actorId === ACTOR ? IDENTITY : undefined),
    })
    try {
      await coordinator.recover()
      const final = await waitForTerminal(coordinator, runId)
      expect(final).toMatchObject({ id: runId, status: 'completed', answer: 'Final after persisted write.' })
      const entries = rec.listConversationEntriesForActor(ACTOR, conversationId, 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      expect(entries.filter((entry) => entry.kind === 'assistant_message' && entry.toolCalls.length === 0)).toHaveLength(1)
      expect(eventCount(rec, runId, 'run.finished')).toBe(1)
      expect(rec.listOperations(ACTOR, runId)).toMatchObject([{ id: operationId, status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } }])
      expect(outbound).toHaveLength(0)
    } finally {
      await coordinator.close()
      rec.close()
    }
  })

  it('rolls back the already-written entry and events when a later step in the transaction fails, leaving no residue', () => {
    const dbPath = tempDbPath()
    const store = openRuntimeStore(dbPath)
    const runId = 'run_a04_rollback'
    const conversationId = 'conv_a04_rollback'
    try {
      seedActiveRun(store, runId, conversationId)
      const before = store.readRunEvents(ACTOR, runId, { limit: 200 })
      const beforeRun = store.getRun(ACTOR, runId)

      // 条目构造校验失败（可见文本超长）在写入前拒绝：无条目/事件残留。
      const oversized = 'x'.repeat(100_000)
      expect(() => finalizeRunWithAnswer(store, finalizeInput(runId, conversationId, `entry_oversize_${runId}`, oversized))).toThrowError(
        /assistant visible text exceeds/
      )
      expect(entryKinds(store, conversationId)).toEqual(['user_input'])
      expect(store.getConversationDetail(ACTOR, conversationId)).toBeDefined()
      expect(store.getRun(ACTOR, runId)).toMatchObject({ status: 'running' })
      expect(store.getRun(ACTOR, runId).answer).toBeUndefined()
      expect(store.readRunEvents(ACTOR, runId, { limit: 200 }).events).toEqual(before.events)
      expect(store.getRun(ACTOR, runId).lastEventSeq).toBe(beforeRun.lastEventSeq)
      expect(eventCount(store, runId, 'run.finished')).toBe(0)
      expect(eventCount(store, runId, 'message.completed')).toBe(0)

      // 重试正常收口成功：各恰好一份
      const finalized = finalizeRunWithAnswer(store, finalizeInput(runId, conversationId, `entry_answer_${runId}`, 'Recovered after rollback.'))
      expect(finalized.run).toMatchObject({ id: runId, status: 'completed', answer: 'Recovered after rollback.' })
      expect(finalized.events.map((event) => event.type)).toEqual(['message.completed', 'entry.appended', 'run.finished'])
      expect(entryKinds(store, conversationId)).toEqual(['user_input', 'assistant_message'])
      expect(eventCount(store, runId, 'run.finished')).toBe(1)
      expect(eventCount(store, runId, 'message.completed')).toBe(1)
    } finally {
      store.close()
    }
  })

  it('rolls back the entry and its events when the terminal write itself fails after entry append (pending operation)', () => {
    const dbPath = tempDbPath()
    const store = openRuntimeStore(dbPath)
    const runId = 'run_a04_rollback_pending'
    const conversationId = 'conv_a04_rollback_pending'
    try {
      seedActiveRun(store, runId, conversationId)
      store.createOperation(ACTOR, {
        id: `op_${runId}`,
        runId,
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'pending' },
        argsSummary: { q: 'pending' },
        createdAt: T1,
      })
      const before = store.readRunEvents(ACTOR, runId, { limit: 200 })
      const beforeRun = store.getRun(ACTOR, runId)

      expect(errorCodeOf(() => finalizeRunWithAnswer(store, finalizeInput(runId, conversationId, `entry_pending_${runId}`, 'should rollback')))).toBe(
        'run_blocked_by_pending_operation'
      )
      // appendSessionEntry 与 message.completed/entry.appended 已执行，但 updateRunStatus 失败 → 整批回滚
      expect(entryKinds(store, conversationId)).toEqual(['user_input'])
      expect(store.getRun(ACTOR, runId)).toMatchObject({ status: 'running' })
      expect(store.readRunEvents(ACTOR, runId, { limit: 200 }).events).toEqual(before.events)
      expect(store.getRun(ACTOR, runId).lastEventSeq).toBe(beforeRun.lastEventSeq)
      expect(eventCount(store, runId, 'run.finished')).toBe(0)
      expect(eventCount(store, runId, 'message.completed')).toBe(0)
    } finally {
      store.close()
    }
  })

  it('rejects duplicate and concurrent terminal settlement, keeping exactly one final answer and one run.finished', async () => {
    const dbPath = tempDbPath()
    const store = openRuntimeStore(dbPath)
    try {
      seedActiveRun(store, 'run_a04_dup', 'conv_a04_dup')
      const first = finalizeRunWithAnswer(store, finalizeInput('run_a04_dup', 'conv_a04_dup', 'entry_dup_1', 'Only answer.'))
      expect(first.run.status).toBe('completed')
      const before = store.readRunEvents(ACTOR, 'run_a04_dup', { limit: 200 })
      expect(errorCodeOf(() => finalizeRunWithAnswer(store, finalizeInput('run_a04_dup', 'conv_a04_dup', 'entry_dup_2', 'Second answer.')))).toBe(
        'run_terminal'
      )
      expect(entryKinds(store, 'conv_a04_dup')).toEqual(['user_input', 'assistant_message'])
      expect(store.readRunEvents(ACTOR, 'run_a04_dup', { limit: 200 }).events).toEqual(before.events)
      expect(eventCount(store, 'run_a04_dup', 'run.finished')).toBe(1)
      expect(eventCount(store, 'run_a04_dup', 'message.completed')).toBe(1)

      seedActiveRun(store, 'run_a04_race', 'conv_a04_race')
      const settled = await Promise.allSettled([
        Promise.resolve().then(() => finalizeRunWithAnswer(store, finalizeInput('run_a04_race', 'conv_a04_race', 'entry_race_1', 'Race A.'))),
        Promise.resolve().then(() => finalizeRunWithAnswer(store, finalizeInput('run_a04_race', 'conv_a04_race', 'entry_race_2', 'Race B.'))),
      ])
      expect(settled.filter((item) => item.status === 'fulfilled')).toHaveLength(1)
      const rejected = settled.filter((item) => item.status === 'rejected')
      expect(rejected).toHaveLength(1)
      const reason = (rejected[0] as PromiseRejectedResult).reason
      expect(reason).toBeInstanceOf(RuntimeStoreError)
      expect((reason as RuntimeStoreError).code).toBe('run_terminal')
      expect(entryKinds(store, 'conv_a04_race')).toEqual(['user_input', 'assistant_message'])
      expect(eventCount(store, 'run_a04_race', 'run.finished')).toBe(1)
      expect(eventCount(store, 'run_a04_race', 'message.completed')).toBe(1)
      const raceRun = store.getRun(ACTOR, 'run_a04_race')
      expect(raceRun.status).toBe('completed')
      expect(['Race A.', 'Race B.']).toContain(raceRun.answer)
    } finally {
      store.close()
    }
  })

  it('keeps event order and snapshot consistency, and preserves legacy empty-answer semantics', async () => {
    const dbPath = tempDbPath()
    const store = openRuntimeStore(dbPath)
    try {
      seedActiveRun(store, 'run_a04_order', 'conv_a04_order')
      const finalized = finalizeRunWithAnswer(store, finalizeInput('run_a04_order', 'conv_a04_order', 'entry_order_1', 'Ordered answer.'))
      expect(finalized.events.map((event) => event.type)).toEqual(['message.completed', 'entry.appended', 'run.finished'])
      expect(finalized.terminalEvent.type).toBe('run.finished')
      expect(finalized.terminalEvent.seq).toBe(finalized.events[2]?.seq)
      const read = store.readRunEvents(ACTOR, 'run_a04_order', { limit: 200 })
      const types = read.events.map((event) => event.type)
      expect(types.slice(-3)).toEqual(['message.completed', 'entry.appended', 'run.finished'])
      expect(read.events.map((event) => event.seq)).toEqual(read.events.map((_, index) => index + 1))
      expect(read.lastEventSeq).toBe(read.events.length)
      const snapshot = store.getRunSnapshot(ACTOR, 'run_a04_order')
      expect(snapshot.lastEventSeq).toBe(read.events.length)
      expect(snapshot.run).toMatchObject({ id: 'run_a04_order', status: 'completed', answer: 'Ordered answer.' })
      const page = store.listConversationEntriesForActor(ACTOR, 'conv_a04_order', 0, 100)
      const answers = page.entries.filter((entry) => entry.kind === 'assistant_message')
      expect(answers).toHaveLength(1)
      expect(answers[0]).toMatchObject({ text: 'Ordered answer.' })
      expect(page.entries.at(-1)?.seq).toBe(page.entries.reduce((max, entry) => Math.max(max, entry.seq), 0))

      // 空答复：条目仍落库（空文本），Run 终态保持旧语义不写 answer 字段
      seedActiveRun(store, 'run_a04_empty', 'conv_a04_empty')
      const empty = finalizeRunWithAnswer(store, finalizeInput('run_a04_empty', 'conv_a04_empty', 'entry_empty_1', ''))
      expect(empty.run.status).toBe('completed')
      expect(empty.run.answer).toBeUndefined()
      expect(entryKinds(store, 'conv_a04_empty')).toEqual(['user_input', 'assistant_message'])
      expect(eventCount(store, 'run_a04_empty', 'run.finished')).toBe(1)
      expect(eventCount(store, 'run_a04_empty', 'message.completed')).toBe(1)
    } finally {
      store.close()
    }
  })

  it('keeps failure and cancel semantics without a final answer entry and with a single terminal event', async () => {
    const dbPath = tempDbPath()
    const seed = openRuntimeStore(dbPath)
    try {
      seedActiveRun(seed, 'run_a04_cancel', 'conv_a04_cancel')
      seed.applyToolBatch(ACTOR, 'run_a04_cancel', {
        operations: [
          {
            id: 'op_a04_cancel',
            runId: 'run_a04_cancel',
            toolCallId: 'call_cancel',
            toolName: 'device.add',
            toolKind: 'device.command',
            riskLevel: 'R2',
            status: 'awaiting_approval',
            argsRaw: { deviceId: 'd1' },
            argsSummary: { deviceId: 'd1' },
            createdAt: T0,
          },
        ],
        entries: [
          {
            draft: {
              id: 'entry_asst_cancel',
              conversationId: 'conv_a04_cancel',
              createdAt: T0,
              runId: 'run_a04_cancel',
              kind: 'assistant_message',
              text: '',
              toolCalls: [
                { operationId: 'op_a04_cancel', toolCallId: 'call_cancel', toolName: 'device.add', toolKind: 'device.command', arguments: { deviceId: 'd1' } },
              ],
            },
          },
        ],
        waits: [
          {
            id: 'wait_a04_cancel',
            runId: 'run_a04_cancel',
            operationId: 'op_a04_cancel',
            kind: 'approval',
            createdAt: T0,
            expiresAt: '2099-01-01T00:00:00.000Z',
            summary: '确认执行工具 新增设备',
            argsRedacted: { deviceId: 'd1' },
            card: 'create',
          },
        ],
      })
      seed.updateRunStatus(ACTOR, 'run_a04_cancel', { status: 'waiting', at: T1 })
      seed.requestCancel(ACTOR, 'run_a04_cancel', T1)
    } finally {
      seed.close()
    }

    const rec = buildCoordinator({ dbPath, steps: [] })
    try {
      await rec.coordinator.recover()
      const cancelled = rec.store.getRun(ACTOR, 'run_a04_cancel')
      expect(cancelled.status).toBe('cancelled')
      expect(eventCount(rec.store, 'run_a04_cancel', 'run.finished')).toBe(1)
      expect(eventCount(rec.store, 'run_a04_cancel', 'message.completed')).toBe(1)
      const cancelAnswers = rec.store
        .listConversationEntriesForActor(ACTOR, 'conv_a04_cancel', 0, 100)
        .entries.filter((entry) => entry.kind === 'assistant_message' && entry.toolCalls.length === 0)
      expect(cancelAnswers).toHaveLength(0)

      rec.store.createConversation(ACTOR, { id: 'conv_a04_fail', title: 'conv_a04_fail', createdAt: T0 })
      const submitted = rec.coordinator.submit({
        identity: IDENTITY,
        text: 'trigger model failure',
        conversationId: 'conv_a04_fail',
        runId: 'run_a04_fail',
        idempotencyKey: 'key_a04_fail',
      })
      submitted.created.catch(() => undefined)
      const failed = await submitted.completed
      expect(failed).toMatchObject({ id: 'run_a04_fail', status: 'failed' })
      expect(failed.failure).toBeDefined()
      const entries = rec.store.listConversationEntriesForActor(ACTOR, 'conv_a04_fail', 0, 100).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(eventCount(rec.store, 'run_a04_fail', 'run.finished')).toBe(1)
      expect(eventCount(rec.store, 'run_a04_fail', 'message.completed')).toBe(0)
      await rec.coordinator.recover()
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 150))
      expect(eventCount(rec.store, 'run_a04_fail', 'run.finished')).toBe(1)
    } finally {
      await rec.coordinator.close()
      rec.close()
    }
  })
})
