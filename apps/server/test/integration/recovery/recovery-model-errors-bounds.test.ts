// 由 runtime-recovery.test.ts 按恢复场景拆分（Phase 2B：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import {
  ToolRegistry,
  createFetchTransport,
  type AgentSliceDriver,
  type AgentSliceModelError,
  type InputValidator,
  type RegisteredTool,
} from '@eosway/lodestar-runtime'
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

describe('W3W4 fix-1: evidence contract, atomic wait recovery, structured model errors and durable N7 queue', () => {
  it('retries unavailable structured model errors even when their text mentions an api key and classifies structured auth without retry', async () => {
    const runWith = async (
      modelError: AgentSliceModelError,
      retries: number
    ): Promise<{ status: string; failureCode?: string; calls: number; trace?: unknown }> => {
      const store = openRuntimeStore(tempDbPath())
      let calls = 0
      const driver: AgentSliceDriver = {
        async run(command) {
          calls += 1
          if (calls === 1) {
            await command.coordinator.reportFact({
              type: 'model_stopped',
              stopReason: 'error',
              errorMessage: modelError.message,
              modelError,
            })
            return {
              status: 'model_error',
              requests: [],
              discardedPlaceholderToolResults: 0,
              agentEnded: true,
              errorMessage: modelError.message,
              modelError,
            }
          }
          return {
            status: 'turn',
            assistant: { text: 'Recovered after structured 503.', toolCalls: [], stopReason: 'stop' },
            requests: [],
            discardedPlaceholderToolResults: 0,
            agentEnded: true,
          }
        },
      }
      const coordinator = createRunCoordinator({
        store,
        registry: registry(),
        createTransport: () => createFetchTransport({ baseUrl: 'http://127.0.0.1:1' }),
        model: MODEL,
        streamFn: scriptedStream([{ text: 'unused' }]),
        systemPrompt: SYSTEM_PROMPT,
        maxContextBytes: 128_000,
        budgets: { maxModelStepRetries: retries },
        driver,
        now: () => new Date().toISOString(),
      })
      try {
        ensureProductConversation(store, `conv_struct_${modelError.kind}`, ACTOR, T0)
        const submitted = coordinator.submit({
          idempotencyKey: 'w41-recov-4',
          identity: IDENTITY,
          text: 'structured model error',
          conversationId: `conv_struct_${modelError.kind}`,
        })
        submitted.created.catch(() => undefined)
        submitted.completed.catch(() => undefined)
        const final = await waitForRun(coordinator, submitted.runId)
        return {
          status: final.status,
          ...(final.failure === undefined ? {} : { failureCode: final.failure.code }),
          calls,
          trace: coordinator.getTrace(submitted.runId)?.lastModelStop,
        }
      } finally {
        store.close()
      }
    }

    const unavailable = await runWith(
      {
        status: 503,
        code: 'server_error',
        errorType: 'upstream_error',
        retryable: true,
        kind: 'unavailable',
        message: '503 Service Unavailable: invalid api key pool',
      },
      1
    )
    expect(unavailable).toMatchObject({
      status: 'completed',
      calls: 2,
      trace: { stopReason: 'error', modelError: { kind: 'unavailable', status: 503 } },
    })

    const auth = await runWith(
      { status: 503, code: 'invalid_api_key', errorType: 'authentication_error', retryable: false, kind: 'auth', message: '503 upstream: invalid api key' },
      1
    )
    expect(auth).toMatchObject({ status: 'failed', failureCode: 'UPSTREAM_UNAUTHORIZED', calls: 1 })

    const rateLimited = await runWith(
      { status: 429, code: 'rate_limit_exceeded', errorType: 'rate_limit_error', retryable: true, kind: 'rate_limit', message: 'slow down' },
      1
    )
    expect(rateLimited).toMatchObject({ status: 'completed', calls: 2 })
  })

  it('bounds retained traces and terminals for finalized runs', async () => {
    const store = openRuntimeStore(tempDbPath())
    const driver: AgentSliceDriver = {
      async run() {
        return {
          status: 'turn',
          assistant: { text: 'ok', toolCalls: [], stopReason: 'stop' },
          requests: [],
          discardedPlaceholderToolResults: 0,
          agentEnded: true,
        }
      },
    }
    const coordinator = createRunCoordinator({
      store,
      registry: registry(),
      createTransport: () => createFetchTransport({ baseUrl: 'http://127.0.0.1:1' }),
      model: MODEL,
      streamFn: scriptedStream([]),
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 128_000,
      driver,
      now: () => new Date().toISOString(),
    })
    try {
      const runIds: string[] = []
      for (let index = 0; index < 258; index += 1) {
        const submitted = coordinator.submit({ identity: IDENTITY, text: `bounded ${index}` })
        submitted.created.catch(() => undefined)
        submitted.completed.catch(() => undefined)
        runIds.push(submitted.runId)
        await submitted.completed
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(coordinator.getTrace(runIds[0] as string)).toBeUndefined()
      expect(coordinator.getTrace(runIds[1] as string)).toBeUndefined()
      expect(coordinator.getTrace(runIds[257] as string)).toBeDefined()
      await expect(coordinator.waitForRun(runIds[0] as string)).rejects.toThrow(/unknown run/)
    } finally {
      store.close()
    }
  }, 30_000)

  it('lets exactly one of a truly concurrent approval and expiry attempt succeed using Promise.allSettled', async () => {
    const dbPath = tempDbPath()
    const backend = await startBackend()
    const rec = recoveryCoordinator(dbPath, backend.baseUrl, [
      { toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } },
      { text: 'Concurrent winner.' },
    ])
    try {
      ensureProductConversation(rec.store, 'conv_race_concurrent')
      const submitted = rec.coordinator.submit({
        idempotencyKey: 'w41-recov-5',
        identity: IDENTITY,
        text: 'concurrent race',
        conversationId: 'conv_race_concurrent',
      })
      submitted.created.catch(() => undefined)
      submitted.completed.catch(() => undefined)
      const wait = await until(() => rec.store.listWaits(ACTOR, submitted.runId).find((item) => item.status === 'open'))
      const afterExpiry = new Date(Date.parse(wait.expiresAt) + 1000).toISOString()
      const outcomes = await Promise.allSettled([
        rec.waits.decide(IDENTITY, submitted.runId, wait.id, { decision: 'approve' }),
        rec.waits.sweepExpired(afterExpiry),
      ])
      const [decidedOutcome, expiredOutcome] = outcomes
      const approvedWon = decidedOutcome?.status === 'fulfilled' && expiredOutcome?.status === 'fulfilled' && expiredOutcome.value === 0
      const expiredWon = decidedOutcome?.status === 'rejected' && expiredOutcome?.status === 'fulfilled' && expiredOutcome.value === 1
      expect(approvedWon || expiredWon).toBe(true)
      const final = await waitForRun(rec.coordinator, submitted.runId)
      expect(final.status).toBe('completed')
      const [op] = rec.store.listOperations(ACTOR, submitted.runId)
      expect(op?.status).toBe(approvedWon ? 'succeeded' : 'expired')
      expect(backend.count()).toBeLessThanOrEqual(1)
    } finally {
      rec.close()
      await backend.close()
    }
  })
})
