import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { ToolRegistry, type Binding, type RegisteredTool, type ToolManifest } from '@eosway/lodestar-capset'
import type { Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import type { RequestIdentity } from '../../src/identity.js'
import { createRunCoordinator, type CoordinatorBudgets, type RunCoordinator } from '../../src/run/coordinator/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'

const ACTOR = 'actor_a04_fifo'
const SYSTEM_PROMPT = 'You are the A04 FIFO scripted assistant.'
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
const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'A04 FIFO Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer a04',
}
const BUDGETS: CoordinatorBudgets = { transportRetries: 0, maxModelStepRetries: 0, maxCompressionAttempts: 0 }
const T0 = '2026-12-23T05:00:00.000Z'

const approvalTool: RegisteredTool = {
  manifest: {
    name: 'device.add',
    kind: 'device.command',
    title: '新增设备',
    description: '登记一台设备。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string' } }, required: ['deviceId'], additionalProperties: true },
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
  return new ToolRegistry().register(approvalTool)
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

function lastUserText(context: unknown): string {
  const messages = ((context as { messages?: readonly { role?: string; content?: unknown }[] }).messages ?? []).slice()
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role !== 'user') continue
    if (typeof message.content === 'string') return message.content
    if (Array.isArray(message.content)) {
      const texts = message.content
        .filter(
          (block): block is { type: string; text?: string } => typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text'
        )
        .map((block) => block.text ?? '')
      if (texts.length > 0) return texts.join('')
    }
  }
  return ''
}

function hasNonUserMessage(context: unknown): boolean {
  const messages = (context as { messages?: readonly { role?: string }[] }).messages ?? []
  return messages.some((message) => message.role !== 'user' && message.role !== 'system')
}

interface StreamRecord {
  readonly calls: string[]
  readonly hangOn?: string
}
function dynamicStream(record: StreamRecord): StreamFn {
  return (model, context) => {
    const tag = lastUserText(context).split(' ')[0] ?? ''
    record.calls.push(tag)
    const stream = createAssistantMessageEventStream()
    if (record.hangOn === tag) {
      // 模拟进程内挂起（用于重启后继续推进）：只发 start，不发 done/error。
      const started = assistantMessage(model, [{ type: 'text', text: `${tag}-hanging` }], 'stop')
      stream.push({ type: 'start', partial: started })
      return stream
    }
    if (tag === 'A' && !hasNonUserMessage(context)) {
      const message = assistantMessage(model, [{ type: 'toolCall', id: 'call_a', name: 'device.add', arguments: { deviceId: 'dev-a' } as never }], 'toolUse')
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: 'toolUse', message })
      return stream
    }
    const message = assistantMessage(model, [{ type: 'text', text: `${tag}-final` }], 'stop')
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: 'stop', message })
    return stream
  }
}

const tempDirs: string[] = []
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-a04-fifo-'))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function makeCoordinator(store: RuntimeStore, stream: StreamFn): RunCoordinator {
  return createRunCoordinator({
    store,
    registry: registry(),
    createTransport: (): Transport => ({
      async request() {
        throw new Error('unexpected outbound in FIFO queue scenario')
      },
    }),
    model: MODEL,
    streamFn: stream,
    systemPrompt: SYSTEM_PROMPT,
    maxContextBytes: 128_000,
    budgets: BUDGETS,
    confirmationSecret: 'a04-fifo-confirmation-secret-0123456789',
    now: () => new Date().toISOString(),
    resolveRecoveryIdentity: (actorId) => (actorId === ACTOR ? IDENTITY : undefined),
  })
}

function accept(store: RuntimeStore, runId: string, conversationId: string | undefined, text: string, createdAt: string): void {
  store.acceptRunSubmission({
    actorId: ACTOR,
    idempotencyKey: `key_${runId}`,
    bodyDigest: `digest_${runId}`,
    runId,
    ...(conversationId === undefined ? {} : { conversationId }),
    text,
    entryId: `entry_${runId}`,
    createdAt,
  })
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('A04-2 persistent FIFO ordering from acceptance order (created_at, rowid)', () => {
  it('F1: same-ms reverse-id A/B/C stay A->B->C->D across online accept and a mid-queue restart; replay adds no queue item', async () => {
    const dbPath = tempDbPath()
    const seed = openRuntimeStore(dbPath)
    seed.createConversation(ACTOR, { id: 'conv-a', title: 'conv-a', createdAt: T0 })
    seed.createConversation(ACTOR, { id: 'conv-e', title: 'conv-e', createdAt: T0 })
    // 同一毫秒受理 A、B、C；runId 字典序与受理顺序相反（z > m > a）。
    accept(seed, 'run_z_a', 'conv-a', 'A run', T0)
    accept(seed, 'run_m_b', 'conv-a', 'B run', T0)
    accept(seed, 'run_a_c', 'conv-a', 'C run', T0)
    // 另一会话的 E 在 A 等待期间应独立推进。
    accept(seed, 'run_e', 'conv-e', 'E run', T0)
    seed.close()

    const store1 = openRuntimeStore(dbPath)
    const rec1: StreamRecord = { calls: [], hangOn: 'C' }
    const c1 = makeCoordinator(store1, dynamicStream(rec1))
    try {
      await c1.recover()
      // A 进入审批等待并占执行位；E 在另一会话完成；B/C 不入执行。
      await waitFor(() => store1.listWaits(ACTOR, 'run_z_a').some((wait) => wait.status === 'open'))
      await c1.waitForRun('run_e')
      expect(store1.getRun(ACTOR, 'run_z_a').status).toBe('waiting')
      expect(store1.getRun(ACTOR, 'run_m_b').status).toBe('queued')
      expect(store1.getRun(ACTOR, 'run_a_c').status).toBe('queued')
      const queuedRows = store1.listCheckpointRuns().filter((row) => ['run_m_b', 'run_a_c'].includes(row.runId))
      expect(queuedRows).toHaveLength(2)
      expect(queuedRows.every((row) => row.effectiveConversationId === 'conv-a')).toBe(true)
      expect(rec1.calls).toContain('A')
      expect(rec1.calls).toContain('E')
      expect(rec1.calls).not.toContain('B')
      expect(rec1.calls).not.toContain('C')

      // 在线受理 D（更小的 runId 但更晚受理）：不得插队。
      const subD = c1.submit({ identity: IDENTITY, text: 'D run', conversationId: 'conv-a', runId: 'run_0_d', idempotencyKey: 'key_D' })
      subD.created.catch(() => undefined)
      subD.completed.catch(() => undefined)
      await subD.created
      const runsBeforeReplay = store1.listActiveRuns().length
      const entriesBeforeReplay = store1.listConversationEntriesForActor(ACTOR, 'conv-a', 0, 100).entries.length
      // 同键重放：不新建队列项/用户条目
      const replay = c1.submit({ identity: IDENTITY, text: 'D run', conversationId: 'conv-a', idempotencyKey: 'key_D' })
      expect(replay.runId).toBe('run_0_d')
      replay.created.catch(() => undefined)
      replay.completed.catch(() => undefined)
      await replay.created
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(store1.listActiveRuns().length).toBe(runsBeforeReplay)
      expect(store1.listConversationEntriesForActor(ACTOR, 'conv-a', 0, 100).entries.length).toBe(entriesBeforeReplay)
      expect(rec1.calls).not.toContain('D')
      expect(store1.getRun(ACTOR, 'run_0_d').status).toBe('queued')

      // 解决 A：拒绝决定已持久但不唤醒，扫描也必须唤醒原等待块并按序推进。
      const waitA = store1.listWaits(ACTOR, 'run_z_a').find((wait) => wait.status === 'open')!
      store1.decideWait(ACTOR, 'run_z_a', waitA.id, { decisionId: 'dec_a', decidedAt: new Date().toISOString(), action: 'reject' })
      await c1.recover()
      await c1.waitForRun('run_z_a')
      expect(store1.getRun(ACTOR, 'run_z_a')).toMatchObject({ status: 'completed', answer: 'A-final' })
      // B 完成；C 挂起（模拟 B 之后再次重启前的在途状态）。
      await c1.waitForRun('run_m_b')
      expect(store1.getRun(ACTOR, 'run_m_b')).toMatchObject({ status: 'completed', answer: 'B-final' })
      await waitFor(() => rec1.calls.includes('C'))
      expect(store1.getRun(ACTOR, 'run_a_c').status).toBe('running')
      expect(store1.getRun(ACTOR, 'run_0_d').status).toBe('queued')
      expect(rec1.calls.indexOf('B')).toBeLessThan(rec1.calls.indexOf('C'))
      expect(rec1.calls).not.toContain('D')
    } finally {
      await c1.close().catch(() => undefined)
      store1.close()
    }

    // 模拟进程在 C 执行中重启：新协调器从检查点/持久队列恢复 C -> D。
    const store2 = openRuntimeStore(dbPath)
    const rec2: StreamRecord = { calls: [] }
    const c2 = makeCoordinator(store2, dynamicStream(rec2))
    try {
      await c2.recover()
      const finalC = await c2.waitForRun('run_a_c')
      const finalD = await c2.waitForRun('run_0_d')
      expect(finalC).toMatchObject({ status: 'completed', answer: 'C-final' })
      expect(finalD).toMatchObject({ status: 'completed', answer: 'D-final' })
      expect(rec2.calls).toEqual(['C', 'D'])
      for (const [runId, expected] of [
        ['run_z_a', 'A-final'],
        ['run_m_b', 'B-final'],
        ['run_a_c', 'C-final'],
        ['run_0_d', 'D-final'],
        ['run_e', 'E-final'],
      ] as const) {
        const run = store2.getRun(ACTOR, runId)
        expect(run).toMatchObject({ status: 'completed', answer: expected })
        expect(store2.readRunEvents(ACTOR, runId, { limit: 200 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
      }
      // 重放未新建队列项/用户条目：5 个 run、5 个 user_input 条目
      const allRuns = ['run_z_a', 'run_m_b', 'run_a_c', 'run_0_d', 'run_e']
      expect(store2.listActiveRuns()).toHaveLength(0)
      let userEntries = 0
      for (const conv of ['conv-a', 'conv-e']) {
        userEntries += store2.listConversationEntriesForActor(ACTOR, conv, 0, 200).entries.filter((entry) => entry.kind === 'user_input').length
      }
      expect(userEntries).toBe(allRuns.length)
    } finally {
      await c2.close()
      store2.close()
    }
  }, 30_000)

  it('F2: single-turn runs without an effective conversation are isolated per Run', async () => {
    const dbPath = tempDbPath()
    const store = openRuntimeStore(dbPath)
    const rec: StreamRecord = { calls: [] }
    const coordinator = makeCoordinator(store, dynamicStream(rec))
    try {
      const s1 = coordinator.submit({ identity: IDENTITY, text: 'X run', runId: 'run_single_x' })
      const s2 = coordinator.submit({ identity: IDENTITY, text: 'Y run', runId: 'run_single_y' })
      s1.created.catch(() => undefined)
      s2.created.catch(() => undefined)
      const [r1, r2] = await Promise.all([s1.completed, s2.completed])
      expect(r1).toMatchObject({ status: 'completed', answer: 'X-final' })
      expect(r2).toMatchObject({ status: 'completed', answer: 'Y-final' })
      expect(store.listActiveRuns()).toHaveLength(0)
      expect(store.readRunEvents(ACTOR, 'run_single_x', { limit: 100 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
      expect(store.readRunEvents(ACTOR, 'run_single_y', { limit: 100 }).events.filter((event) => event.type === 'run.finished')).toHaveLength(1)
      expect(store.getCheckpoint(ACTOR, 'run_single_x').phase).toBe('terminal')
      expect(store.getCheckpoint(ACTOR, 'run_single_y').phase).toBe('terminal')
    } finally {
      await coordinator.close()
      store.close()
    }
  })
})
