// 由 runtime-waits.test.ts 按 waits 场景拆分（Phase 2E：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type InputValidator, type RegisteredTool, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDevIdentityResolver, type IdentityResolver } from '../../../src/identity.js'
import { createRunCoordinator, type RunCoordinator } from '../../../src/run/coordinator/index.js'
import { WaitService } from '../../../src/run/waits/index.js'
import { createRuntimeHttpServer } from '../../../src/http/runtime-routes.js'
import { openRuntimeStore, type RuntimeStore, type WaitInputReplayStore } from '../../../src/store/index.js'

const ACTOR = 'actor_w3b'

const SYSTEM_PROMPT = 'You are the W3b scripted assistant.'

const MODEL: Model<Api> = {
  id: 'gpt-w3b-scripted',
  name: 'W3B Scripted Model',
  api: 'w3b-test-api',
  provider: 'w3b-test-provider',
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

const SECRET = 'w3b-confirmation-secret-0123456789abcdef'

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

const writeLike: RegisteredTool = {
  manifest: {
    name: 'device.configure',
    kind: 'device.command',
    title: '配置设备',
    description: '配置设备参数。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', title: '设备编号' },
        token: { type: 'string', title: '口令', secret: true },
      },
      required: ['deviceId', 'token'],
      additionalProperties: false,
    },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    idempotency: { required: true },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'device.configure',
    request: { type: 'http', method: 'POST', path: '/api/device/configure' },
  } as unknown as Binding,
  validateInput: ((value: unknown) => {
    const args = value as Record<string, unknown>
    const missing: string[] = []
    if (typeof args.deviceId !== 'string' || args.deviceId.length === 0) missing.push('deviceId')
    if (typeof args.token !== 'string' || args.token.length === 0) missing.push('token')
    if (missing.length > 0) return { ok: false, errors: [], missing }
    return { ok: true }
  }) as InputValidator,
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

const declaredFailureTool: RegisteredTool = {
  manifest: {
    name: 'device.bizfail',
    kind: 'device.command',
    title: '业务失败写工具',
    description: '声明 400 为确定性业务失败的写工具。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: { type: 'object', properties: { deviceId: { type: 'string' } }, additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    idempotency: { required: true },
    confirmation: { required: true, ttlSeconds: 300, card: 'other' },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'device.bizfail',
    request: {
      type: 'http',
      method: 'POST',
      path: '/api/device/bizfail',
      businessFailure: { httpStatuses: [400] },
    },
  } as unknown as Binding,
  validateInput: (() => ({ ok: true })) as InputValidator,
}

const tempDirs: string[] = []

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-w3b-'))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

async function until<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = fn()
    if (value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface Harness {
  readonly dbPath: string
  readonly loggerLines: string[]
  readonly store: RuntimeStore & WaitInputReplayStore
  readonly registry: ToolRegistry
  readonly coordinator: RunCoordinator
  readonly waits: WaitService
  readonly transportCalls: unknown[]
}

function harness(steps: readonly Step[], transportImpl: Transport['request'] = async () => ({ status: 200, data: { ok: true } })): Harness {
  const dbPath = tempDbPath()
  const loggerLines: string[] = []
  const store = openRuntimeStore(dbPath, {
    lock: false,
    logger: { warn: (fields, message) => loggerLines.push(JSON.stringify({ fields, message })) },
  })
  // W6c：N7 显式会话只接受本人未归档 product 会话；为既有场景预置产品会话（测试主体仍用原断言）。
  const seededConversations = [
    'conv_w3b_a',
    'conv_w3b_r',
    'conv_w3b_i',
    'conv_w3b_c',
    'conv_w3b_e',
    'conv_w3b_p',
    'conv_w3b_n',
    'conv_w3b_m',
    'conv_w3b_b',
    'conv_order',
    'conv_routes',
    'conv_cursor',
    'conv_validator',
    'conv_w3b_m07',
    'conv_w3b_m08',
    'conv_fault_findRunSubmission',
    'conv_fault_recordRunSubmission',
  ]
  for (const conversationId of seededConversations) {
    store.createConversation(ACTOR, { id: conversationId, title: `W3b ${conversationId}`, createdAt: '2026-12-18T00:00:00.000Z' })
  }
  const registry = new ToolRegistry().register(writeTool).register(writeLike).register(readTool).register(declaredFailureTool)
  const transportCalls: unknown[] = []
  const transport: Transport = {
    async request(request) {
      transportCalls.push(request)
      return transportImpl(request)
    },
  }
  const coordinator = createRunCoordinator({
    store,
    registry,
    createTransport: () => transport,
    model: MODEL,
    streamFn: scriptedStream(steps),
    systemPrompt: SYSTEM_PROMPT,
    maxContextBytes: 128_000,
    confirmationSecret: SECRET,
    now: () => new Date().toISOString(),
  })
  const waits = new WaitService({ store, registry, coordinator, now: () => new Date().toISOString() })
  return { dbPath, loggerLines, store, registry, coordinator, waits, transportCalls }
}

function httpFor(h: Harness) {
  const identity = createDevIdentityResolver({ id: ACTOR, name: 'W3B Actor', permissions: ['alarm:read', 'alarm:write'], authorization: 'Bearer w3b' })
  return createRuntimeHttpServer({ identity, store: h.store, waits: h.waits, pollMs: 10, heartbeatMs: 1000 })
}

const IDENTITY = { actor: { id: ACTOR, name: 'W3B Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false }, authorization: 'Bearer w3b' }

const OTHER_IDENTITY = {
  actor: { id: 'actor_w3b_other', name: 'W3B Other', permissions: ['alarm:read', 'alarm:write'], allowR4: false },
  authorization: 'Bearer other',
}

/** 测试用身份解析器：Bearer other 走另一 actor，其余走默认 actor。 */
const otherAwareIdentity: IdentityResolver = {
  resolve(request) {
    return request.headers.authorization === 'Bearer other' ? OTHER_IDENTITY : IDENTITY
  },
}

describe('W3b waits: approval, input, cancellation and expiry', () => {
  it('checks ownership before rejecting malformed decision, input, cancel and entries requests', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } }, { text: 'Approved.' }])
    const app = createRuntimeHttpServer({ identity: otherAwareIdentity, store: h.store, waits: h.waits, pollMs: 10, heartbeatMs: 1000 })
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-order' },
        payload: { input: 'add device', conversationId: 'conv_order' },
      })
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      const other = { authorization: 'Bearer other' }

      const otherDecision = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/decision`,
        headers: other,
        payload: { decision: 'nope' },
      })
      expect(otherDecision.statusCode).toBe(404)
      expect(otherDecision.json().error).toBe('run_not_found')
      const otherInput = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { ...other, 'idempotency-key': 'x'.repeat(200) },
        payload: { inputVersion: 'bad' },
      })
      expect(otherInput.statusCode).toBe(404)
      expect(otherInput.json().error).toBe('run_not_found')
      const otherCancel = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/cancel`,
        headers: other,
        payload: { unexpected: true },
      })
      expect(otherCancel.statusCode).toBe(404)
      expect(otherCancel.json().error).toBe('run_not_found')
      const otherEntries = await app.inject({ method: 'GET', url: '/conversations/conv_order/entries?afterSeq=abc', headers: other })
      expect(otherEntries.statusCode).toBe(404)
      expect(otherEntries.json().error).toBe('conversation_not_found')

      const missingDecision = await app.inject({
        method: 'POST',
        url: '/runs/run_missing/waits/wait_missing/decision',
        payload: { bad: true },
      })
      expect(missingDecision.statusCode).toBe(404)
      expect(missingDecision.json().error).toBe('run_not_found')
      const missingInput = await app.inject({
        method: 'POST',
        url: '/runs/run_missing/waits/wait_missing/input',
        headers: { 'idempotency-key': 'x'.repeat(200) },
        payload: { bad: true },
      })
      expect(missingInput.statusCode).toBe(404)
      expect(missingInput.json().error).toBe('run_not_found')
      const missingCancel = await app.inject({
        method: 'POST',
        url: '/runs/run_missing/cancel',
        payload: { unexpected: true },
      })
      expect(missingCancel.statusCode).toBe(404)
      expect(missingCancel.json().error).toBe('run_not_found')
      const missingEntries = await app.inject({ method: 'GET', url: '/conversations/conv_missing/entries?limit=0' })
      expect(missingEntries.statusCode).toBe(404)
      expect(missingEntries.json().error).toBe('conversation_not_found')

      const missingWaitDecision = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/wait_missing/decision`,
        payload: { bad: true },
      })
      expect(missingWaitDecision.statusCode).toBe(404)
      expect(missingWaitDecision.json().error).toBe('wait_not_found')
      const missingWaitInput = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/wait_missing/input`,
        headers: { 'idempotency-key': 'x'.repeat(200) },
        payload: { bad: true },
      })
      expect(missingWaitInput.statusCode).toBe(404)
      expect(missingWaitInput.json().error).toBe('wait_not_found')

      const badHeader = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': 'x'.repeat(200) },
        payload: { inputVersion: 1, values: {} },
      })
      expect(badHeader.statusCode).toBe(400)
      expect(badHeader.json().error).toBe('invalid_idempotency_key')
      const badDecision = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/decision`,
        payload: { decision: 'nope' },
      })
      expect(badDecision.statusCode).toBe(400)
      expect(badDecision.json().error).toBe('invalid_decision')
      const badCancel = await app.inject({ method: 'POST', url: `/runs/${runId}/cancel`, payload: { unexpected: true } })
      expect(badCancel.statusCode).toBe(400)
      expect(badCancel.json().error).toBe('invalid_input')

      const malformedMissing = await app.inject({
        method: 'POST',
        url: '/runs/run_missing/waits/wait_missing/decision',
        headers: { 'content-type': 'application/json' },
        payload: '{"decision":',
      })
      expect(malformedMissing.statusCode).toBe(404)
      expect(malformedMissing.json().error).toBe('run_not_found')
      const malformedOther = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/decision`,
        headers: { 'content-type': 'application/json', ...other },
        payload: '{"decision":',
      })
      expect(malformedOther.statusCode).toBe(404)
      expect(malformedOther.json().error).toBe('run_not_found')
      const malformedOwn = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/decision`,
        headers: { 'content-type': 'application/json' },
        payload: '{"decision":',
      })
      expect(malformedOwn.statusCode).toBe(400)
      expect(malformedOwn.json().error).toBe('invalid_decision')
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('validates N7 routes whitelist and accepts valid or empty declarations', async () => {
    const h = harness([{ text: 'Array route.' }, { text: 'empty object routes.' }, { text: 'empty array routes.' }])
    const app = httpFor(h)
    try {
      const objectRoutes = await app.inject({
        method: 'POST',
        url: '/runs',
        payload: { input: 'unsupported', conversationId: 'conv_routes', routes: { open: '/devices' } },
      })
      expect(objectRoutes.statusCode).toBe(400)
      expect(objectRoutes.json().error).toBe('invalid_routes')
      const malformedArray = await app.inject({
        method: 'POST',
        url: '/runs',
        payload: { input: 'unsupported', conversationId: 'conv_routes', routes: [{ path: '/devices', extra: true }] },
      })
      expect(malformedArray.statusCode).toBe(400)
      expect(malformedArray.json().error).toBe('invalid_routes')
      expect(h.store.listActiveRuns()).toHaveLength(0)

      const arrayRoutes = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-routes-array' },
        payload: { input: 'route run', conversationId: 'conv_routes', routes: [{ path: '/devices', title: '设备', query: ['id'] }] },
      })
      expect(arrayRoutes.statusCode).toBe(202)
      const routed = await Promise.race([
        h.coordinator.waitForRun(arrayRoutes.json().runId as string),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(routed.status).toBe('completed')
      expect(routed.answer).toBe('Array route.')
      expect(h.store.listActiveRuns()).toHaveLength(0)

      const emptyObject = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-routes-empty-object' },
        payload: { input: 'empty object routes', conversationId: 'conv_routes', routes: {} },
      })
      expect(emptyObject.statusCode).toBe(202)
      const first = await Promise.race([
        h.coordinator.waitForRun(emptyObject.json().runId as string),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(first.status).toBe('completed')
      const emptyArray = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-routes-empty-array' },
        payload: { input: 'empty array routes', conversationId: 'conv_routes', routes: [] },
      })
      expect(emptyArray.statusCode).toBe(202)
      const second = await Promise.race([
        h.coordinator.waitForRun(emptyArray.json().runId as string),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(second.status).toBe('completed')
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('validates both SSE cursor sources and rejects an invalid Last-Event-ID even when after is valid', async () => {
    const h = harness([{ text: 'Cursor answer.' }])
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-cursor' },
        payload: { input: 'cursor', conversationId: 'conv_cursor' },
      })
      const runId = submitted.json().runId as string
      await Promise.race([h.coordinator.waitForRun(runId), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000))])
      const badHeaderGoodAfter = await app.inject({
        method: 'GET',
        url: `/runs/${runId}/events?after=0`,
        headers: { 'last-event-id': 'abc' },
      })
      expect(badHeaderGoodAfter.statusCode).toBe(400)
      expect(badHeaderGoodAfter.json().error).toBe('invalid_after')
      const goodHeaderBadAfter = await app.inject({
        method: 'GET',
        url: `/runs/${runId}/events?after=abc`,
        headers: { 'last-event-id': '0' },
      })
      expect(goodHeaderBadAfter.statusCode).toBe(400)
      expect(goodHeaderBadAfter.json().error).toBe('invalid_after')
      const bothBad = await app.inject({
        method: 'GET',
        url: `/runs/${runId}/events?after=-1`,
        headers: { 'last-event-id': '' },
      })
      expect(bothBad.statusCode).toBe(400)
      expect(bothBad.json().error).toBe('invalid_after')
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('fails closed over HTTP when the input validator is unavailable or throws and leaves the wait untouched', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.configure', arguments: {} } }, { text: 'never' }])
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-validator' },
        payload: { input: 'configure', conversationId: 'conv_validator' },
      })
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      const [op] = h.store.listOperations(ACTOR, runId)
      if (op === undefined) throw new Error('expected operation')

      const missingTool = vi.spyOn(h.registry, 'get').mockReturnValueOnce(undefined)
      const unavailable = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: wait.inputVersion, values: { deviceId: 'd1' } },
      })
      expect(unavailable.statusCode).toBe(400)
      expect(unavailable.json().error).toBe('invalid_wait_input')
      missingTool.mockRestore()
      expect(h.store.getOperation(ACTOR, runId, op.id)).toMatchObject({ status: 'awaiting_input', inputVersion: 1 })
      expect(h.store.listWaits(ACTOR, runId)).toMatchObject([{ id: wait.id, status: 'open', inputVersion: 1 }])
      expect(h.transportCalls).toHaveLength(0)

      const throwingTool = vi.spyOn(h.registry, 'get').mockReturnValue({
        ...writeLike,
        validateInput: (() => {
          throw new Error('validator exploded')
        }) as InputValidator,
      })
      const failed = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: wait.inputVersion, values: { deviceId: 'd1', token: 'S3cretTokenValue' } },
      })
      expect(failed.statusCode).toBe(400)
      expect(failed.json().error).toBe('invalid_wait_input')
      throwingTool.mockRestore()
      expect(h.store.getOperation(ACTOR, runId, op.id)).toMatchObject({ status: 'awaiting_input', inputVersion: 1 })
      expect(h.store.listWaits(ACTOR, runId)).toMatchObject([{ id: wait.id, status: 'open', inputVersion: 1 }])
      expect(h.transportCalls).toHaveLength(0)
      const internal = h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_validator', { limit: 100 }).entries
      expect(internal.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
      expect(JSON.stringify(failed.json())).not.toContain('S3cretTokenValue')
      expect(JSON.stringify(internal)).not.toContain('S3cretTokenValue')
      expect(h.loggerLines.join('\n')).not.toContain('S3cretTokenValue')
      expect(JSON.stringify(h.store.listAudits(ACTOR, runId))).not.toContain('S3cretTokenValue')
      const reader = new DatabaseSync(h.dbPath)
      try {
        const inputs = reader.prepare('SELECT * FROM runtime_operation_inputs').all()
        expect(inputs).toEqual([])
        expect(JSON.stringify(inputs)).not.toContain('S3cretTokenValue')
      } finally {
        reader.close()
      }
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('returns 500 and persists nothing when durable N7 lookup or record fails mid-transaction', async () => {
    for (const method of ['findRunSubmission', 'recordRunSubmission'] as const) {
      const h = harness([{ text: 'Recovered after transient failure.' }])
      const app = httpFor(h)
      try {
        const failing = vi.spyOn(h.store, method).mockImplementation(() => {
          throw new Error('simulated database failure')
        })
        const failed = await app.inject({
          method: 'POST',
          url: '/runs',
          headers: { 'idempotency-key': `key_fault_${method}` },
          payload: { input: 'must not be accepted', conversationId: `conv_fault_${method}` },
        })
        expect(failed.statusCode).toBe(500)
        expect(failed.json()).toEqual({ code: 'INTERNAL', message: 'internal error' })
        failing.mockRestore()
        expect(h.store.listActiveRuns()).toHaveLength(0)
        const retried = await app.inject({
          method: 'POST',
          url: '/runs',
          headers: { 'idempotency-key': `key_fault_${method}` },
          payload: { input: 'must not be accepted', conversationId: `conv_fault_${method}` },
        })
        expect(retried.statusCode).toBe(202)
        expect(retried.json().replayed).toBeUndefined()
        const final = await Promise.race([
          h.coordinator.waitForRun(retried.json().runId as string),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
        ])
        expect(final.status).toBe('completed')
      } finally {
        await app.close()
        h.store.close()
      }
    }
  })
})
