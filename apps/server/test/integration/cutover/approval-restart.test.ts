// 由 runtime-cutover.test.ts 按 cutover 场景拆分（Phase 2D：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import { createRunCoordinator, type CoordinatorBudgets } from '../../../src/run/coordinator/index.js'
import { WaitService } from '../../../src/run/waits/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { RuntimeStoreError } from '../../../src/store/runtime/errors.js'

const ACTOR = 'actor_w5'

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const TEST_MODEL: Model<Api> = {
  id: 'gpt-w5-scripted',
  name: 'W5 Scripted Model',
  api: 'w5-test-api',
  provider: 'w5-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

const IDENTITY = {
  actor: { id: ACTOR, name: 'W5 Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer w5-test-token',
} as const

const T0 = '2026-12-18T00:00:00.000Z'

const SECRET = 'w5-confirmation-secret-0123456789abcdef'

const WRITE_TOOL = {
  manifest: {
    name: 'device.add',
    version: '1.0.0',
    title: '新增设备',
    description: '登记一台设备。',
    domain: 'device',
    kind: 'device.command',
    granularity: 'C2',
    riskLevel: 'R2',
    executionPlane: 'backend',
    reversibility: 'irreversible',
    permissions: ['alarm:write'],
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string' } }, required: ['deviceId'] },
    outputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
    confirmation: { required: true, ttlSeconds: 300, card: 'create' },
    idempotency: { required: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.add', request: { type: 'http', method: 'POST', path: '/api/device/add' } } as unknown as Binding,
}

const tempDirs: string[] = []

function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

/** W6c：显式会话必须是本人未归档 product 会话；为既有 W5 场景幂等预置。 */
function ensureProductConversation(store: RuntimeStore, conversationId: string): void {
  try {
    store.getConversationDetail(ACTOR, conversationId)
    return
  } catch (error) {
    if (!(error instanceof RuntimeStoreError) || (error.code !== 'not_found' && error.code !== 'not_owned')) throw error
  }
  store.createConversation(ACTOR, { id: conversationId, title: `W5 ${conversationId}`, createdAt: T0 })
}

function assistantMessage(model: Model<Api>, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage {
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

type Step = { kind: 'message'; content: readonly unknown[]; stopReason?: AssistantMessage['stopReason'] } | { kind: 'error'; errorMessage: string }

function scriptedStream(steps: readonly Step[]): { streamFn: StreamFn; calls: number } {
  let calls = 0
  const streamFn: StreamFn = (model) => {
    const step = steps[calls]
    calls += 1
    const stream = createAssistantMessageEventStream()
    if (step === undefined || step.kind === 'error') {
      const message = assistantMessage(model, [], 'error')
      const withError = { ...message, errorMessage: step?.kind === 'error' ? step.errorMessage : 'script out of steps' }
      stream.push({ type: 'start', partial: withError })
      stream.push({ type: 'error', reason: 'error', error: withError })
      return stream
    }
    const stopReason = step.stopReason ?? 'stop'
    const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason)
    stream.push({ type: 'start', partial: message })
    stream.push({
      type: 'done',
      reason: stopReason === 'length' ? 'length' : stopReason === 'toolUse' ? 'toolUse' : 'stop',
      message,
    })
    return stream
  }
  const wrapper: StreamFn = (model, context, options) => streamFn(model, context, options)
  return {
    streamFn: wrapper,
    get calls() {
      return calls
    },
  }
}

async function until<T>(fn: () => T | undefined, timeoutMs = 3000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = fn()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('W5c cutover: transient deltas, runtime routes and restart approval', () => {
  it('recovers a pending approval on a fresh coordinator and executes once with the current approver', async () => {
    const path = tempDbPath('w5c-restart-approval')
    const transportCalls: unknown[] = []
    const transport: Transport = {
      async request(request) {
        transportCalls.push(request)
        return { status: 200, data: { ok: true } }
      },
    }
    const budgets: CoordinatorBudgets = { transportRetries: 0, maxModelStepRetries: 0, maxCompressionAttempts: 0 }
    let sharedId = 0
    const generateId = (prefix: string): string => `${prefix}_w5_${sharedId++}`
    const makeCoordinator = (store: RuntimeStore, steps: readonly Step[]) => {
      const script = scriptedStream(steps)
      return createRunCoordinator({
        store,
        registry: new ToolRegistry().register(WRITE_TOOL),
        createTransport: () => transport,
        model: TEST_MODEL,
        streamFn: script.streamFn,
        systemPrompt: 'System.',
        maxContextBytes: 128_000,
        budgets,
        confirmationSecret: SECRET,
        approvalTtlMs: 60_000,
        now: () => T0,
        generateId,
      })
    }
    const runId = 'run_restart_approval'
    const firstStore = openRuntimeStore(path)
    ensureProductConversation(firstStore, 'conv_restart')
    const first = makeCoordinator(firstStore, [
      {
        kind: 'message',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'call_restart', name: 'device.add', arguments: { deviceId: 'd1' } }],
      },
      { kind: 'message', content: [{ type: 'text', text: 'Approved once.' }] },
    ])
    const submitted = first.submit({
      identity: IDENTITY,
      conversationId: 'conv_restart',
      text: 'Approve me.',
      runId,
      idempotencyKey: 'cutover-restart-approval',
    })
    await submitted.created
    const wait = await until(() => firstStore.listWaits(ACTOR, runId).find((item) => item.status === 'open'), 3000, 'approval wait')
    expect(wait.kind).toBe('approval')
    expect(transportCalls).toHaveLength(0)
    firstStore.close()

    const secondStore = openRuntimeStore(path)
    try {
      const second = makeCoordinator(secondStore, [{ kind: 'message', content: [{ type: 'text', text: 'Approved once.' }] }])
      const waits = new WaitService({
        store: secondStore,
        registry: new ToolRegistry().register(WRITE_TOOL),
        coordinator: second,
        now: () => T0,
        generateId: (() => {
          let n = 0
          return (prefix: string) => `${prefix}_restart_${n++}`
        })(),
        approvalTtlMs: 60_000,
      })
      const decided = await waits.decide(IDENTITY, runId, wait.id, { decision: 'approve' })
      expect(decided.status).toBe(201)
      const terminal = await until(
        () => {
          const run = secondStore.getRun(ACTOR, runId)
          return run.status === 'completed' || run.status === 'failed' ? run : undefined
        },
        4000,
        'restart approval completion'
      )
      expect(terminal.status, JSON.stringify(terminal.failure)).toBe('completed')
      expect(terminal.answer).toBe('Approved once.')
      expect(transportCalls).toHaveLength(1)
      expect(secondStore.getOperation(ACTOR, runId, wait.operationId).status).toBe('succeeded')
      expect(secondStore.listOperations(ACTOR, runId)).toHaveLength(1)
    } finally {
      secondStore.close()
    }
    // First coordinator's in-memory job never resolves after its store was closed; nothing else can execute it.
    void submitted.completed.catch(() => undefined)
  })
})
