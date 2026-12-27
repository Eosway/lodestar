import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { ToolRegistry, type Binding, type InputValidator, type RegisteredTool, type ToolManifest } from '@eosway/lodestar-capset'
import { createFetchTransport, type Transport } from '@eosway/lodestar-runtime'

import { createDevIdentityResolver, type RequestIdentity } from '../../../src/identity.js'
import { createRunCoordinator, type RunCoordinator } from '../../../src/run/coordinator/index.js'
import type { RuntimeFaultPoint, RuntimeFaultHooks } from '../../../src/run/fault-hooks.js'
import { WaitService } from '../../../src/run/waits/index.js'
import { createRuntimeHttpServer } from '../../../src/http/runtime-routes.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'
import { RuntimeStoreError } from '../../../src/store/runtime/errors.js'
import { findSafeLoopbackPort } from './safe-loopback.js'

const ACTOR = 'actor_w4'
const SYSTEM_PROMPT = 'You are the W4 crash-test scripted assistant.'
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

export interface CrashScenario {
  readonly kind: 'tool_crash' | 'decision_crash' | 'outbox_crash' | 'queued_keyed_crash'
  readonly dbPath: string
  readonly baseUrl?: string
  readonly crashPoint: RuntimeFaultPoint
  readonly runId?: string
  readonly conversationId?: string
  readonly toolName?: 'alarm.query' | 'device.add'
}

function makeFaultHooks(crashPoint: RuntimeFaultPoint): RuntimeFaultHooks {
  return {
    onPoint(point) {
      if (point === crashPoint) process.kill(process.pid, 'SIGKILL')
    },
  }
}

/** Explicit conversations must belong to the actor and be unarchived product conversations; the crash child seeds one idempotently before submitting. */
function ensureProductConversation(store: RuntimeStore, conversationId: string, createdAt: string): void {
  try {
    store.getConversationDetail(ACTOR, conversationId)
    return
  } catch (error) {
    if (!(error instanceof RuntimeStoreError) || (error.code !== 'not_found' && error.code !== 'not_owned')) throw error
  }
  store.createConversation(ACTOR, { id: conversationId, title: `W4 ${conversationId}`, createdAt })
}

function waitForOpenWait(store: RuntimeStore, runId: string): Promise<{ readonly id: string }> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      const wait = store.listWaits(ACTOR, runId).find((item) => item.status === 'open')
      if (wait !== undefined) {
        clearInterval(timer)
        resolve(wait)
        return
      }
      if (Date.now() - started > 8000) {
        clearInterval(timer)
        reject(new Error('open wait not observed'))
      }
    }, 10)
  })
}

export async function runCrashScenario(scenario: CrashScenario): Promise<void> {
  const store = openRuntimeStore(scenario.dbPath)
  const registry = new ToolRegistry().register(readTool).register(writeTool)
  const hooks = makeFaultHooks(scenario.crashPoint)
  const transport: Transport = createFetchTransport({
    baseUrl: scenario.baseUrl ?? 'http://127.0.0.1:1',
    authorization: () => IDENTITY.authorization,
  })
  let coordinator: RunCoordinator
  let waits: WaitService
  const now = (): string => new Date().toISOString()
  const generateId = (prefix: string): string => `${prefix}_${randomUUID().slice(0, 8)}`

  if (scenario.kind === 'outbox_crash') {
    coordinator = createRunCoordinator({
      store,
      registry,
      createTransport: () => transport,
      model: MODEL,
      streamFn: scriptedStream([{ text: 'Outbox answer.' }]),
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 128_000,
      confirmationSecret: SECRET,
      now,
      generateId,
      faultHooks: hooks,
    })
    waits = new WaitService({ store, registry, coordinator, now, generateId, faultHooks: hooks })
    const app = createRuntimeHttpServer({
      identity: createDevIdentityResolver({ id: ACTOR, name: 'W4 Actor', permissions: ['alarm:read', 'alarm:write'], authorization: 'Bearer w4' }),
      store,
      waits,
      pollMs: 10,
      heartbeatMs: 1000,
      faultHooks: hooks,
    })
    await app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
    const port = (app.server.address() as AddressInfo).port
    const outboxConversation = scenario.conversationId ?? 'conv_outbox'
    ensureProductConversation(store, outboxConversation, now())
    const submitted = waits.submitRun(IDENTITY, { input: 'outbox replay', conversationId: outboxConversation }, 'key_outbox')
    process.stdout.write(`PORT:${port}\nRUN:${submitted.body.runId}\n`)
    setTimeout(() => {
      process.stderr.write('DID_NOT_CRASH\n')
      process.exit(2)
    }, 15_000)
    return
  }

  if (scenario.kind === 'queued_keyed_crash') {
    coordinator = createRunCoordinator({
      store,
      registry,
      createTransport: () => transport,
      model: MODEL,
      // 永不结束的首个模型流，让首个 run 保持执行位；排队 run 的幂等受理后由外部强杀进程。
      streamFn: () => createAssistantMessageEventStream(),
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 128_000,
      confirmationSecret: SECRET,
      now,
      generateId,
    })
    waits = new WaitService({ store, registry, coordinator, now, generateId })
    const conversationId = scenario.conversationId ?? 'conv_queued_keyed'
    ensureProductConversation(store, conversationId, now())
    const first = waits.submitRun(IDENTITY, { input: 'first queued run', conversationId }, 'key_queued_e11_first')
    const started = Date.now()
    for (;;) {
      let status: string | undefined
      try {
        status = store.getRun(ACTOR, first.body.runId).status
      } catch {
        status = undefined
      }
      if (status === 'running') break
      if (Date.now() - started > 8000) throw new Error(`active run did not start: ${String(status)}`)
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    const second = waits.submitRun(IDENTITY, { input: 'second queued run', conversationId }, 'key_queued_e11')
    await new Promise<void>((resolve) => process.stdout.write(`FIRST:${first.body.runId}\nRUN:${second.body.runId}\n`, () => resolve()))
    process.kill(process.pid, 'SIGKILL')
    return
  }

  if (scenario.kind === 'decision_crash') {
    coordinator = createRunCoordinator({
      store,
      registry,
      createTransport: () => transport,
      model: MODEL,
      streamFn: scriptedStream([{ toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } }, { text: 'never' }]),
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 128_000,
      confirmationSecret: SECRET,
      approvalTtlMs: 300_000,
      now,
      generateId,
      faultHooks: hooks,
    })
    waits = new WaitService({ store, registry, coordinator, now, generateId, faultHooks: hooks })
    const runId = scenario.runId ?? `run_dec_${randomUUID().slice(0, 8)}`
    const decisionConversation = scenario.conversationId ?? `conv_${runId}`
    ensureProductConversation(store, decisionConversation, now())
    const submitted = coordinator.submit({
      identity: IDENTITY,
      text: 'approve device add',
      conversationId: decisionConversation,
      runId,
      idempotencyKey: `key_${runId}`,
    })
    submitted.created.catch(() => undefined)
    submitted.completed.catch(() => undefined)
    process.stdout.write(`RUN:${runId}\n`)
    const wait = await waitForOpenWait(store, runId)
    process.stdout.write(`WAIT:${wait.id}\n`)
    await waits.decide(IDENTITY, runId, wait.id, { decision: 'approve' })
    process.stderr.write('DECIDE_RETURNED_WITHOUT_CRASH\n')
    process.exit(2)
  }

  const toolName = scenario.toolName ?? 'alarm.query'
  const args = toolName === 'device.add' ? { deviceId: 'd1' } : { q: 'crash' }
  coordinator = createRunCoordinator({
    store,
    registry,
    createTransport: () => transport,
    model: MODEL,
    streamFn: scriptedStream([{ toolCall: { id: 'call_1', name: toolName, arguments: args } }, { text: 'never' }]),
    systemPrompt: SYSTEM_PROMPT,
    maxContextBytes: 128_000,
    confirmationSecret: SECRET,
    now,
    generateId,
    faultHooks: hooks,
  })
  const runId = scenario.runId ?? `run_tool_${randomUUID().slice(0, 8)}`
  const toolConversation = scenario.conversationId ?? `conv_${runId}`
  ensureProductConversation(store, toolConversation, now())
  const submitted = coordinator.submit({
    identity: IDENTITY,
    text: 'crash tool scenario',
    conversationId: toolConversation,
    runId,
    idempotencyKey: `key_${runId}`,
  })
  submitted.created.catch(() => undefined)
  submitted.completed.catch(() => undefined)
  process.stdout.write(`RUN:${runId}\n`)
  await new Promise<void>(() => undefined)
}
