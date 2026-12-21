import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type InputValidator, type RegisteredTool, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createDevIdentityResolver, IdentityError, type IdentityResolver } from '../../src/identity.js'
import { createRunCoordinator, createRuntimeOperationDispatcher, createStepBudget, type RunCoordinator } from '../../src/run/coordinator/index.js'
import { WaitService } from '../../src/run/waits/index.js'
import { createRuntimeHttpServer } from '../../src/http/runtime-routes.js'
import { openRuntimeStore, type RuntimeStore, type WaitInputReplayStore } from '../../src/store/index.js'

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

const confirmInputTool: RegisteredTool = {
  manifest: {
    name: 'device.confirm',
    kind: 'device.command',
    title: '确认配置设备',
    description: '先补参再确认的设备配置工具。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: {
      type: 'object',
      properties: { deviceId: { type: 'string', title: '设备编号' } },
      required: ['deviceId'],
      additionalProperties: false,
    },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    idempotency: { required: true },
    confirmation: { required: true, ttlSeconds: 300, card: 'create' },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'device.confirm',
    request: { type: 'http', method: 'POST', path: '/api/device/confirm' },
  } as unknown as Binding,
  validateInput: ((value: unknown) => {
    const args = value as Record<string, unknown>
    if (typeof args.deviceId !== 'string' || args.deviceId.length === 0) return { ok: false, errors: [], missing: ['deviceId'] }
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
  readonly store: RuntimeStore & WaitInputReplayStore
  readonly registry: ToolRegistry
  readonly coordinator: RunCoordinator
  readonly waits: WaitService
  readonly transportCalls: unknown[]
}

function harness(steps: readonly Step[], transportImpl: Transport['request'] = async () => ({ status: 200, data: { ok: true } })): Harness {
  const dbPath = tempDbPath()
  const store = openRuntimeStore(dbPath, { lock: false })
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
  return { dbPath, store, registry, coordinator, waits, transportCalls }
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

const selectiveIdentity: IdentityResolver = {
  resolve(request) {
    const authorization = request.headers.authorization
    if (authorization === 'Bearer other') return OTHER_IDENTITY
    if (authorization === 'Bearer missing-user') throw new IdentityError('missing_identity', '缺少身份')
    return IDENTITY
  },
}

describe('W3b waits: approval, input, cancellation and expiry', () => {
  it('pauses an approval-required tool behind one wait and resumes exactly once after approval over HTTP', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } }, { text: 'Device added.' }])
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3a-approve' },
        payload: { input: 'add device d1', conversationId: 'conv_w3b_a' },
      })
      expect(submitted.statusCode).toBe(202)
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      expect(wait.kind).toBe('approval')
      expect(h.transportCalls).toHaveLength(0)
      const before = h.store.getRun(ACTOR, runId)
      expect(before.status).toBe('waiting')
      expect(h.store.listOperations(ACTOR, runId)).toMatchObject([{ status: 'awaiting_approval', riskLevel: 'R2' }])

      const listed = await app.inject({ method: 'GET', url: `/runs/${runId}/waits` })
      expect(listed.statusCode).toBe(200)
      expect(listed.json().waits).toHaveLength(1)
      const decided = await app.inject({ method: 'POST', url: `/runs/${runId}/waits/${wait.id}/decision`, payload: { decision: 'approve' } })
      expect(decided.statusCode).toBe(201)
      const decision = decided.json()
      expect(decision).toMatchObject({ waitId: wait.id, action: 'approve', actorId: ACTOR })
      expect(decision).not.toHaveProperty('runId')
      const replay = await app.inject({ method: 'POST', url: `/runs/${runId}/waits/${wait.id}/decision`, payload: { decision: 'approve' } })
      expect(replay.statusCode).toBe(200)
      expect(replay.json().id).toBe(decision.id)
      const conflict = await app.inject({ method: 'POST', url: `/runs/${runId}/waits/${wait.id}/decision`, payload: { decision: 'reject' } })
      expect(conflict.statusCode).toBe(409)
      expect(conflict.json().error).toBe('wait_already_decided')

      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Device added.')
      expect(h.transportCalls).toHaveLength(1)
      const [op] = h.store.listOperations(ACTOR, runId)
      expect(op).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('reject closes the approval wait and feeds a rejected tool_result back to the model without executing the tool', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } }, { text: 'Cancelled by user.' }])
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-reject' },
        payload: { input: 'add device d1', conversationId: 'conv_w3b_r' },
      })
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      const decided = await app.inject({ method: 'POST', url: `/runs/${runId}/waits/${wait.id}/decision`, payload: { decision: 'reject' } })
      expect(decided.statusCode).toBe(201)
      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Cancelled by user.')
      expect(h.transportCalls).toHaveLength(0)
      const [op] = h.store.listOperations(ACTOR, runId)
      expect(op.status).toBe('rejected')
      expect(op.outcome).toMatchObject({ kind: 'rejected', outbound: false, decisionId: decided.json().id })
      const entries = h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_w3b_r', { limit: 100 }).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      const result = entries[2]
      if (result?.kind !== 'tool_result') throw new Error('expected tool_result')
      expect(result).toMatchObject({ operationId: op.id, status: 'rejected', isError: true })
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('opens an input wait for missing args, validates and merges submission values, masks secrets, and replays idempotently', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.configure', arguments: {} } }, { text: 'Configured.' }])
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-input' },
        payload: { input: 'configure device', conversationId: 'conv_w3b_i' },
      })
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      expect(wait.kind).toBe('input')
      if (wait.kind !== 'input') throw new Error('expected input wait')
      expect(wait.form.missing).toEqual(['deviceId', 'token'])
      expect(wait.form.fields.map((field) => field.path)).toEqual(['deviceId', 'token'])
      expect(wait.form.fields.find((field) => field.path === 'token')?.secret).toBe(true)
      const [op] = h.store.listOperations(ACTOR, runId)
      expect(op.status).toBe('awaiting_input')
      expect(JSON.stringify(wait)).not.toContain('S3cretTokenValue')
      expect(JSON.stringify(op)).not.toContain('S3cretTokenValue')

      const wrongKey = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': 'op_wrong' },
        payload: { inputVersion: wait.inputVersion, values: { deviceId: 'd1', token: 'S3cretTokenValue' } },
      })
      expect(wrongKey.statusCode).toBe(400)
      expect(wrongKey.json().error).toBe('invalid_idempotency_key')

      const unknownField = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: wait.inputVersion, values: { deviceId: 'd1', token: 'S3cretTokenValue', hacked: true } },
      })
      expect(unknownField.statusCode).toBe(400)
      expect(unknownField.json().error).toBe('invalid_wait_input')

      const stale = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: wait.inputVersion + 1, values: { deviceId: 'd1', token: 'S3cretTokenValue' } },
      })
      expect(stale.statusCode).toBe(409)
      expect(stale.json().error).toBe('wait_input_version_conflict')

      const payload = { inputVersion: wait.inputVersion, values: { deviceId: 'd1', token: 'S3cretTokenValue' } }
      const submittedInput = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload,
      })
      expect(submittedInput.statusCode).toBe(201)
      const view = submittedInput.json()
      expect(view).toMatchObject({ waitId: wait.id, operationId: op.id, operationStatus: 'ready' })
      expect(view).not.toHaveProperty('runId')
      expect(JSON.stringify(view)).not.toContain('S3cretTokenValue')

      const replay = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload,
      })
      expect(replay.statusCode).toBe(200)
      expect(replay.json().id).toBe(view.id)
      const conflict = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: wait.inputVersion, values: { deviceId: 'd1', token: 'OtherToken' } },
      })
      expect(conflict.statusCode).toBe(409)
      expect(conflict.json().error).toBe('idempotency_key_conflict')

      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Configured.')
      expect(h.transportCalls).toHaveLength(1)
      expect(h.store.readOperationExecutionArgs(ACTOR, runId, op.id)).toEqual({ deviceId: 'd1', token: 'S3cretTokenValue' })
      const [settled] = h.store.listOperations(ACTOR, runId)
      expect(settled.status).toBe('succeeded')
      expect(JSON.stringify(settled)).not.toContain('S3cretTokenValue')
      const audits = h.store.listAudits(ACTOR, runId)
      expect(JSON.stringify(audits)).not.toContain('S3cretTokenValue')
      const entries = h.store.listConversationEntriesForActor(ACTOR, 'conv_w3b_i', 0, 100).entries
      expect(JSON.stringify(entries)).not.toContain('S3cretTokenValue')
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('routes a model call with missing arguments to one input wait before confirmation, with no transport or approval wait', async () => {
    const h = harness([{ toolCall: { id: 'call_natural_missing', name: 'device.confirm', arguments: {} } }, { text: 'Never reached.' }])
    h.registry.register(confirmInputTool)
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'natural-missing-args' },
        payload: { input: '帮我把这个设备确认配置好。', conversationId: 'conv_w3b_i' },
      })
      expect(submitted.statusCode).toBe(202)
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      expect(wait.kind).toBe('input')
      if (wait.kind !== 'input') throw new Error('expected input wait')
      expect(wait.form.missing).toEqual(['deviceId'])
      expect(wait.form.fields.map((field) => field.path)).toEqual(['deviceId'])
      const waits = h.store.listWaits(ACTOR, runId)
      expect(waits).toHaveLength(1)
      expect(waits.some((item) => item.kind === 'approval')).toBe(false)
      const operations = h.store.listOperations(ACTOR, runId)
      expect(operations).toHaveLength(1)
      expect(operations[0]?.status).toBe('awaiting_input')
      expect(h.store.getRun(ACTOR, runId).status).toBe('waiting')
      expect(h.transportCalls).toHaveLength(0)
      expect(h.store.listActiveRuns().filter((run) => run.actorId === ACTOR && run.id === runId)).toHaveLength(1)
      const entries = h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_w3b_i').entries
      const assistant = entries.find((entry) => entry.kind === 'assistant_message')
      expect(assistant?.kind).toBe('assistant_message')
      if (assistant?.kind === 'assistant_message') {
        expect(assistant.toolCalls).toHaveLength(1)
        expect(assistant.toolCalls[0]).toMatchObject({ toolName: 'device.confirm' })
      }
    } finally {
      await app.close()
      await h.coordinator.close()
      h.store.close()
    }
  })

  it('cancels a waiting run atomically, closes its open wait and blocks late decisions', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } }])
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-cancel' },
        payload: { input: 'add device d1', conversationId: 'conv_w3b_c' },
      })
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      const first = await app.inject({ method: 'POST', url: `/runs/${runId}/cancel`, payload: {} })
      expect(first.statusCode).toBe(202)
      expect(first.json()).toEqual({ runId, accepted: true, cancelRequestedAt: first.json().cancelRequestedAt })
      const again = await app.inject({ method: 'POST', url: `/runs/${runId}/cancel`, payload: {} })
      // 第一次取消已被协调器收口为终态时，后续取消按 N8 返回 run_finished；若仍在非终态则幂等同时间戳。
      if (again.statusCode === 202) expect(again.json().cancelRequestedAt).toBe(first.json().cancelRequestedAt)
      else {
        expect(again.statusCode).toBe(409)
        expect(again.json().error).toBe('run_finished')
      }
      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('cancelled')
      expect(final.endedAt).toBeDefined()
      expect(h.store.listWaits(ACTOR, runId)).toMatchObject([{ id: wait.id, status: 'cancelled' }])
      const [op] = h.store.listOperations(ACTOR, runId)
      expect(op).toMatchObject({ status: 'cancelled', outcome: { kind: 'cancelled', outbound: false } })
      const entries = h.store.listConversationEntriesForActor(ACTOR, 'conv_w3b_c', 0, 100).entries
      expect(entries.map((entry) => entry.seq)).toEqual(entries.map((_, index) => index + 1))
      const toolResult = entries.find((entry) => entry.kind === 'tool_result')
      expect(toolResult).toMatchObject({
        kind: 'tool_result',
        operationId: op.id,
        status: 'cancelled',
        isError: true,
        code: 'RUN_CANCELLED',
        text: '已取消，未执行',
      })
      const late = await app.inject({ method: 'POST', url: `/runs/${runId}/waits/${wait.id}/decision`, payload: { decision: 'approve' } })
      expect(late.statusCode).toBe(409)
      expect(late.json().error).toBe('run_finished')
      expect(h.transportCalls).toHaveLength(0)
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('expires an open approval wait at its deadline, settles the operation expired and resumes the run', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } }, { text: 'Approval expired.' }])
    try {
      const submitted = h.waits.submitRun(IDENTITY, { input: 'add device d1', conversationId: 'conv_w3b_e' }, 'w3b-expire')
      const runId = submitted.body.runId
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      const early = await h.waits.sweepExpired(new Date(Date.parse(wait.expiresAt) - 1000).toISOString())
      expect(early).toBe(0)
      const expired = await h.waits.sweepExpired(new Date(Date.parse(wait.expiresAt) + 1000).toISOString())
      expect(expired).toBe(1)
      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Approval expired.')
      const [op] = h.store.listOperations(ACTOR, runId)
      expect(op).toMatchObject({ status: 'expired', outcome: { kind: 'expired', outbound: false, waitId: wait.id } })
      const late = await h.waits.decide(IDENTITY, runId, wait.id, { decision: 'approve' }).catch((error: unknown) => error)
      expect(late).toMatchObject({ code: 'run_finished' })
    } finally {
      h.store.close()
    }
  })

  it('keeps the input operation waiting across a partial submission, opens a fresh wait version and merges values', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.configure', arguments: {} } }, { text: 'Configured in two steps.' }])
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-partial' },
        payload: { input: 'configure device', conversationId: 'conv_w3b_p' },
      })
      const runId = submitted.json().runId as string
      const firstWait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      const [op] = h.store.listOperations(ACTOR, runId)
      const partial = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${firstWait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: firstWait.inputVersion, values: { deviceId: 'd1' } },
      })
      expect(partial.statusCode).toBe(201)
      expect(partial.json()).toMatchObject({ operationStatus: 'awaiting_input', missing: ['token'] })
      expect(JSON.stringify(partial.json())).not.toContain('S3cretTokenValue')

      const secondWait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      expect(secondWait.id).not.toBe(firstWait.id)
      expect(secondWait.inputVersion).toBe(firstWait.inputVersion + 1)
      if (secondWait.kind !== 'input') throw new Error('expected input wait')
      expect(secondWait.form.missing).toEqual(['token'])
      expect(secondWait.form.fields.map((field) => field.path)).toEqual(['token'])
      const [op2] = h.store.listOperations(ACTOR, runId)
      expect(op2).toMatchObject({ status: 'awaiting_input', inputVersion: secondWait.inputVersion })

      const oldVersion = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${secondWait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: firstWait.inputVersion, values: { token: 'S3cretTokenValue' } },
      })
      expect(oldVersion.statusCode).toBe(409)
      expect(oldVersion.json().error).toBe('wait_input_version_conflict')

      const completedInput = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${secondWait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: secondWait.inputVersion, values: { token: 'S3cretTokenValue' } },
      })
      expect(completedInput.statusCode).toBe(201)
      expect(completedInput.json().operationStatus).toBe('ready')
      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.answer).toBe('Configured in two steps.')
      expect(h.transportCalls).toHaveLength(1)
      expect(h.store.readOperationExecutionArgs(ACTOR, runId, op.id)).toEqual({ deviceId: 'd1', token: 'S3cretTokenValue' })
      expect(JSON.stringify(h.store.listOperations(ACTOR, runId))).not.toContain('S3cretTokenValue')
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('serves N7 idempotent submissions, N9 paged entries and N6 SSE replay from persisted events', async () => {
    const h = harness([{ text: 'Plain answer.' }])
    const app = httpFor(h)
    try {
      const body = { input: 'Hello idempotent', conversationId: 'conv_w3b_n' }
      const first = await app.inject({ method: 'POST', url: '/runs', headers: { 'idempotency-key': 'submit-key-1' }, payload: body })
      expect(first.statusCode).toBe(202)
      const runId = first.json().runId as string
      const replay = await app.inject({ method: 'POST', url: '/runs', headers: { 'idempotency-key': 'submit-key-1' }, payload: body })
      expect(replay.statusCode).toBe(202)
      expect(replay.json()).toMatchObject({ runId, replayed: true })
      const conflict = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'submit-key-1' },
        payload: { ...body, input: 'Different input' },
      })
      expect(conflict.statusCode).toBe(409)
      expect(conflict.json().error).toBe('idempotency_key_conflict')

      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('completed')
      const page1 = await app.inject({ method: 'GET', url: '/conversations/conv_w3b_n/entries?afterSeq=0&limit=1' })
      expect(page1.statusCode).toBe(200)
      expect(page1.json().entries).toHaveLength(1)
      expect(page1.json().nextAfterSeq).toBe(1)
      const page2 = await app.inject({ method: 'GET', url: `/conversations/conv_w3b_n/entries?afterSeq=${page1.json().nextAfterSeq}&limit=10` })
      expect(page2.statusCode).toBe(200)
      expect(page2.json().entries.map((entry: { kind: string }) => entry.kind)).toEqual(['assistant_message'])
      expect(page2.json().entries[0].text).toBe('Plain answer.')
      const badLimit = await app.inject({ method: 'GET', url: '/conversations/conv_w3b_n/entries?limit=0' })
      expect(badLimit.statusCode).toBe(400)
      expect(badLimit.json().error).toBe('invalid_limit')
      const missingConv = await app.inject({ method: 'GET', url: '/conversations/conv_missing/entries' })
      expect(missingConv.statusCode).toBe(404)
      expect(missingConv.json().error).toBe('conversation_not_found')
      const badAfter = await app.inject({ method: 'GET', url: `/runs/${runId}/events?after=abc` })
      expect(badAfter.statusCode).toBe(400)
      expect(badAfter.json().error).toBe('invalid_after')

      await app.listen({ port: 0, host: '127.0.0.1' })
      const address = app.server.address()
      if (address === null || typeof address === 'string') throw new Error('expected tcp address')
      const sse = await fetch(`http://127.0.0.1:${address.port}/runs/${runId}/events?after=999`, {
        headers: { 'last-event-id': '0' },
      })
      expect(sse.status).toBe(200)
      expect(sse.headers.get('content-type')).toContain('text/event-stream')
      const text = await sse.text()
      const frames = text.split('\n\n').filter((frame) => frame.startsWith('id: '))
      expect(frames.length).toBeGreaterThanOrEqual(2)
      const ids = frames.map((frame) => Number(frame.split('\n')[0]!.slice(4)))
      expect(ids).toEqual([...ids].sort((a, b) => a - b))
      expect(new Set(ids).size).toBe(ids.length)
      expect(frames.at(-1)).toContain('event: run-event')
      expect(frames.at(-1)).toContain('"status":"completed"')
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('holds a mixed ready+approval batch until approval and then commits both tool results in call order', async () => {
    const store = openRuntimeStore(tempDbPath(), { lock: false })
    store.createConversation(ACTOR, { id: 'conv_w3b_m', title: 'W3b mixed batch', createdAt: '2026-12-18T00:00:00.000Z' })
    const registry = new ToolRegistry().register(writeTool).register(writeLike).register(readTool).register(declaredFailureTool)
    const transportCalls: unknown[] = []
    const transport: Transport = {
      async request(request) {
        transportCalls.push(request)
        return { status: 200, data: { ok: true } }
      },
    }
    const streamFn: StreamFn = (() => {
      let index = 0
      return (model: Model<Api>) => {
        const stream = createAssistantMessageEventStream()
        if (index === 0) {
          const content = [
            { type: 'toolCall', id: 'call_read', name: 'alarm.query', arguments: { q: 'mixed' } },
            { type: 'toolCall', id: 'call_write', name: 'device.add', arguments: { deviceId: 'd-mix' } },
          ] as unknown as AssistantMessage['content']
          const message = assistantMessage(model, content, 'toolUse')
          stream.push({ type: 'start', partial: message })
          stream.push({ type: 'done', reason: 'toolUse', message })
        } else {
          const message = assistantMessage(model, [{ type: 'text', text: 'Mixed batch finished.' }], 'stop')
          stream.push({ type: 'start', partial: message })
          stream.push({ type: 'done', reason: 'stop', message })
        }
        index += 1
        return stream
      }
    })() as StreamFn
    const coordinator = createRunCoordinator({
      store,
      registry,
      createTransport: () => transport,
      model: MODEL,
      streamFn,
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 128_000,
      confirmationSecret: SECRET,
      now: () => new Date().toISOString(),
    })
    const waits = new WaitService({ store, registry, coordinator, now: () => new Date().toISOString() })
    const identity = createDevIdentityResolver({ id: ACTOR, name: 'W3B Actor', permissions: ['alarm:read', 'alarm:write'], authorization: 'Bearer w3b' })
    const app = createRuntimeHttpServer({ identity, store, waits, pollMs: 10, heartbeatMs: 1000 })
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-mixed' },
        payload: { input: 'run mixed batch', conversationId: 'conv_w3b_m' },
      })
      const runId = submitted.json().runId as string
      const wait = await until(() => store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      expect(wait.kind).toBe('approval')
      const beforeOps = store.listOperations(ACTOR, runId)
      expect(beforeOps.find((op) => op.toolName === 'alarm.query')?.status).toBe('ready')
      expect(beforeOps.find((op) => op.toolName === 'device.add')?.status).toBe('awaiting_approval')
      expect(transportCalls).toHaveLength(0)
      const decided = await app.inject({ method: 'POST', url: `/runs/${runId}/waits/${wait.id}/decision`, payload: { decision: 'approve' } })
      expect(decided.statusCode).toBe(201)
      const final = await Promise.race([
        coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Mixed batch finished.')
      expect(transportCalls).toHaveLength(2)
      const ops = store.listOperations(ACTOR, runId)
      expect(ops.map((op) => op.status)).toEqual(['succeeded', 'succeeded'])
      const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_w3b_m', { limit: 100 }).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'tool_result', 'assistant_message'])
      const assistant = entries[1]
      if (assistant?.kind !== 'assistant_message') throw new Error('expected assistant entry')
      const orderedIds = assistant.toolCalls.map((call) => call.operationId)
      const opById = new Map(ops.map((op) => [op.id, op]))
      expect(opById.get(orderedIds[0]!)?.toolName).toBe('alarm.query')
      expect(opById.get(orderedIds[1]!)?.toolName).toBe('device.add')
      expect(entries[2]).toMatchObject({ kind: 'tool_result', operationId: orderedIds[0], status: 'succeeded' })
      expect(entries[3]).toMatchObject({ kind: 'tool_result', operationId: orderedIds[1], status: 'succeeded' })
    } finally {
      await app.close()
      store.close()
    }
  })

  it('classifies an approved write with a declared business failure status as failed(outbound:true) and completes the run', async () => {
    const h = harness(
      [{ toolCall: { id: 'call_biz', name: 'device.bizfail', arguments: { deviceId: 'd-biz' } } }, { text: 'Business failure handled.' }],
      async () => ({ status: 400, data: { message: 'device rejected' } })
    )
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-bizfail' },
        payload: { input: 'biz fail', conversationId: 'conv_w3b_b' },
      })
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      const decided = await app.inject({ method: 'POST', url: `/runs/${runId}/waits/${wait.id}/decision`, payload: { decision: 'approve' } })
      expect(decided.statusCode).toBe(201)
      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Business failure handled.')
      expect(h.transportCalls).toHaveLength(1)
      const [op] = h.store.listOperations(ACTOR, runId)
      expect(op.status).toBe('failed')
      expect(op.outcome).toMatchObject({ kind: 'failed', outbound: true })
      const entries = h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_w3b_b', { limit: 100 }).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      expect(entries[2]).toMatchObject({ kind: 'tool_result', operationId: op.id, status: 'failed', isError: true })
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('maps only running+ready operations into runTool and never dispatches awaiting_approval, dispatching or non-running states', async () => {
    const store = openRuntimeStore(tempDbPath(), { lock: false })
    const t0 = '2026-12-18T00:00:00.000Z'
    store.createConversation(ACTOR, { id: 'conv_e4', title: 'W3b E4', createdAt: t0 })
    store.createConversation(ACTOR, { id: 'conv_e4_q', title: 'W3b E4 queued', createdAt: t0 })
    const registry = new ToolRegistry().register(writeTool).register(writeLike).register(readTool).register(declaredFailureTool)
    const transportCalls: unknown[] = []
    const transport: Transport = {
      async request(request) {
        transportCalls.push(request)
        return { status: 200, data: { ok: true } }
      },
    }
    let contextSeen: Record<string, unknown> = {}
    try {
      store.createRun(ACTOR, { id: 'run_e4', conversationId: 'conv_e4', createdAt: t0 })
      store.updateRunStatus(ACTOR, 'run_e4', { status: 'running', at: t0 })
      store.createOperation(ACTOR, {
        id: 'op_await',
        runId: 'run_e4',
        toolName: 'device.add',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'd1' },
        createdAt: t0,
      })
      store.createOperation(ACTOR, {
        id: 'op_live',
        runId: 'run_e4',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'x' },
        createdAt: t0,
      })
      store.claimOperation(ACTOR, 'run_e4', 'op_live', t0)
      const dispatcher = createRuntimeOperationDispatcher({
        store,
        actorId: ACTOR,
        identity: IDENTITY,
        runId: 'run_e4',
        registry,
        transport,
        steps: createStepBudget(),
        newId: (prefix) => `${prefix}_e4`,
        clock: () => t0,
        onContext: (observation) => {
          contextSeen = { ...observation }
        },
      })
      const awaiting = await dispatcher.dispatch({ operationId: 'op_await', inputVersion: 1, caller: 'agent_slice' })
      expect(awaiting).toMatchObject({ outcome: 'not_dispatched', outbound: false, reason: 'NOT_ELIGIBLE' })
      const dispatching = await dispatcher.dispatch({ operationId: 'op_live', inputVersion: 1, caller: 'agent_slice' })
      expect(dispatching).toMatchObject({ outcome: 'not_dispatched', outbound: false, reason: 'NOT_ELIGIBLE' })
      expect(transportCalls).toHaveLength(0)
      expect(store.listOperations(ACTOR, 'run_e4').map((op) => op.status)).toEqual(['awaiting_approval', 'dispatching'])
      expect(contextSeen).toEqual({})

      // 切到 running+ready 后才会进入 runTool，且 Running 适配态只作入参，不回写 run.status。
      store.createOperation(ACTOR, {
        id: 'op_ok',
        runId: 'run_e4',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'ok' },
        createdAt: t0,
      })
      const ok = await dispatcher.dispatch({ operationId: 'op_ok', inputVersion: 1, caller: 'host_dispatch' })
      expect(ok.outcome).toBe('succeeded')
      expect(transportCalls).toHaveLength(1)
      expect(contextSeen).toEqual({
        runId: 'run_e4',
        operationId: 'op_ok',
        toolName: 'alarm.query',
        actorId: ACTOR,
      })
      expect(contextSeen).not.toHaveProperty('task')
      expect(contextSeen).not.toHaveProperty('statusProvider')
      expect(store.getRun(ACTOR, 'run_e4').status).toBe('running')

      // queued run 不可 dispatch。
      store.createRun(ACTOR, { id: 'run_q', conversationId: 'conv_e4_q', createdAt: t0 })
      store.createOperation(ACTOR, {
        id: 'op_q',
        runId: 'run_q',
        toolName: 'alarm.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'ready',
        argsRaw: { q: 'q' },
        createdAt: t0,
      })
      const queuedDispatcher = createRuntimeOperationDispatcher({
        store,
        actorId: ACTOR,
        identity: IDENTITY,
        runId: 'run_q',
        registry,
        transport,
        steps: createStepBudget(),
        newId: (prefix) => `${prefix}_q`,
        clock: () => t0,
      })
      const queued = await queuedDispatcher.dispatch({ operationId: 'op_q', inputVersion: 1, caller: 'agent_slice' })
      expect(queued).toMatchObject({ outcome: 'not_dispatched', outbound: false, reason: 'NOT_ELIGIBLE' })
      expect(transportCalls).toHaveLength(1)
    } finally {
      store.close()
    }
  })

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

  it('replays an awaiting-approval submission by rebuilding the missing approval wait with redacted args and executes once', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.confirm', arguments: {} } }, { text: 'Confirmed after replay.' }])
    h.registry.register(confirmInputTool)
    try {
      const submitted = h.waits.submitRun(IDENTITY, { input: 'confirm device', conversationId: 'conv_w3b_m07' }, 'w3b-m07')
      const runId = submitted.body.runId
      const inputWait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.kind === 'input' && item.status === 'open'))
      const [op] = h.store.listOperations(ACTOR, runId)
      if (op === undefined) throw new Error('expected operation')
      const inputBody = { inputVersion: inputWait.inputVersion, values: { deviceId: 'd1' } }
      const first = await h.waits.submitInput(IDENTITY, runId, inputWait.id, inputBody, op.id)
      expect(first.status).toBe(201)
      expect(first.submission.operationStatus).toBe('awaiting_approval')
      const existingApproval = h.store.listWaits(ACTOR, runId).find((item) => item.kind === 'approval' && item.status === 'open')
      if (existingApproval === undefined) throw new Error('expected approval wait')

      // 模拟旧版本半提交留下的状态：op awaiting_approval、旧 input wait 已 submitted、open approval wait 缺失、run running。
      const db = new DatabaseSync(h.dbPath)
      try {
        db.prepare('DELETE FROM runtime_waits WHERE id = ?').run(existingApproval.id)
        db.prepare(`UPDATE runtime_runs SET status = 'running', updated_at = ? WHERE id = ?`).run(new Date().toISOString(), runId)
      } finally {
        db.close()
      }
      const currentOperation = h.store.listOperations(ACTOR, runId)[0]
      if (currentOperation === undefined) throw new Error('expected operation after seeding')
      expect(currentOperation.status).toBe('awaiting_approval')
      expect(h.store.listWaits(ACTOR, runId).some((item) => item.status === 'open')).toBe(false)
      expect(h.store.getRun(ACTOR, runId).status).toBe('running')

      const replay = await h.waits.submitInput(IDENTITY, runId, inputWait.id, inputBody, op.id)
      expect(replay.status).toBe(200)
      expect(replay.submission.id).toBe(first.submission.id)
      const rebuilt = h.store.listWaits(ACTOR, runId).find((item) => item.kind === 'approval' && item.status === 'open')
      if (rebuilt === undefined) throw new Error('expected rebuilt approval wait')
      expect(rebuilt.id).not.toBe(existingApproval.id)
      expect(rebuilt.kind).toBe('approval')
      if (rebuilt.kind !== 'approval') throw new Error('expected approval wait kind')
      expect(rebuilt.argsRedacted).toEqual(currentOperation.argsSummary ?? {})
      expect(rebuilt.argsRedacted).toEqual({ deviceId: 'd1' })

      const decided = await h.waits.decide(IDENTITY, runId, rebuilt.id, { decision: 'approve' })
      expect(decided.status).toBe(201)
      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Confirmed after replay.')
      expect(h.transportCalls).toHaveLength(1)
      const [settled] = h.store.listOperations(ACTOR, runId)
      expect(settled).toMatchObject({ status: 'succeeded', outcome: { kind: 'succeeded', outbound: true } })
    } finally {
      h.store.close()
    }
  })

  it('serves idempotent replays and late-submission state errors before registry validation', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.configure', arguments: {} } }, { text: 'Configured after replay.' }])
    try {
      const submitted = h.waits.submitRun(IDENTITY, { input: 'configure device', conversationId: 'conv_w3b_m08' }, 'w3b-m08')
      const runId = submitted.body.runId
      const firstWait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.kind === 'input' && item.status === 'open'))
      const [op] = h.store.listOperations(ACTOR, runId)
      if (op === undefined) throw new Error('expected operation')
      const body = { inputVersion: firstWait.inputVersion, values: { deviceId: 'd1' } }
      const first = await h.waits.submitInput(IDENTITY, runId, firstWait.id, body, op.id)
      expect(first.status).toBe(201)
      expect(first.submission.operationStatus).toBe('awaiting_input')
      const [opAfterFirst] = h.store.listOperations(ACTOR, runId)
      if (opAfterFirst === undefined) throw new Error('expected operation after first submission')
      const waitsBefore = h.store.listWaits(ACTOR, runId).map((item) => [item.id, item.status, item.inputVersion])

      // M-08：同 store/coordinator，但新 WaitService 的 registry 为空——同 key/body 重放仍返回原 200 回执。
      const emptyWaits = new WaitService({ store: h.store, registry: new ToolRegistry(), coordinator: h.coordinator, now: () => new Date().toISOString() })
      const replay = await emptyWaits.submitInput(IDENTITY, runId, firstWait.id, body, op.id)
      expect(replay.status).toBe(200)
      expect(replay.submission.id).toBe(first.submission.id)
      expect(h.store.listOperations(ACTOR, runId)[0]?.inputVersion).toBe(opAfterFirst.inputVersion)
      expect(h.store.listWaits(ACTOR, runId).map((item) => [item.id, item.status, item.inputVersion])).toEqual(waitsBefore)

      const conflict = await emptyWaits
        .submitInput(IDENTITY, runId, firstWait.id, { inputVersion: firstWait.inputVersion, values: { deviceId: 'd2' } }, op.id)
        .catch((error: unknown) => error)
      expect(conflict).toMatchObject({ code: 'idempotency_key_conflict', status: 409 })
      const wrongKey = await emptyWaits.submitInput(IDENTITY, runId, firstWait.id, body, 'op_wrong').catch((error: unknown) => error)
      expect(wrongKey).toMatchObject({ code: 'invalid_idempotency_key', status: 400 })

      const throwingRegistry = new ToolRegistry().register({
        ...writeLike,
        validateInput: (() => {
          throw new Error('validator exploded')
        }) as InputValidator,
      })
      const throwingWaits = new WaitService({
        store: h.store,
        registry: throwingRegistry,
        coordinator: h.coordinator,
        now: () => new Date().toISOString(),
      })
      const closed = await throwingWaits.submitInput(IDENTITY, runId, firstWait.id, body).catch((error: unknown) => error)
      expect(closed).toMatchObject({ code: 'wait_already_submitted', status: 409 })

      const openSecond = h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open')
      if (openSecond === undefined) throw new Error('expected second open input wait')
      const db = new DatabaseSync(h.dbPath)
      try {
        db.prepare('UPDATE runtime_waits SET expires_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', openSecond.id)
      } finally {
        db.close()
      }
      const expiredWaits = new WaitService({
        store: h.store,
        registry: throwingRegistry,
        coordinator: h.coordinator,
        now: () => '2099-01-01T00:00:00.000Z',
      })
      const expired = await expiredWaits
        .submitInput(IDENTITY, runId, openSecond.id, { inputVersion: openSecond.inputVersion, values: { token: 'S3cretTokenValue' } })
        .catch((error: unknown) => error)
      expect(expired).toMatchObject({ code: 'wait_expired', status: 409 })
    } finally {
      h.store.close()
    }
  })
})

const schemaInputTool: RegisteredTool = {
  manifest: {
    name: 'device.schema',
    kind: 'device.command',
    title: '结构校验设备',
    description: '用于验证结构化 input details 的设备配置工具。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: {
      type: 'object',
      properties: { deviceId: { type: 'string' }, token: { type: 'string' } },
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
    tool: 'device.schema',
    request: { type: 'http', method: 'POST', path: '/api/device/schema' },
  } as unknown as Binding,
  validateInput: ((value: unknown) => {
    const args = value as Record<string, unknown>
    const missing: string[] = []
    const errors: Array<{ path: string; message: string; keyword?: string }> = []
    if (typeof args.deviceId !== 'string' || args.deviceId.length === 0) missing.push('deviceId')
    else if (args.deviceId === 'BAD') errors.push({ path: '/deviceId', message: 'canary-validator-message', keyword: 'pattern' })
    else if (args.deviceId === 'complex') {
      errors.push(
        { path: '/deviceId', message: 'canary-validator-message', keyword: 'maxLength' },
        { path: '/token/a~1b', message: 'canary-validator-message', keyword: 'minLength' },
        { path: '/token', message: 'canary-validator-message', keyword: 'customUnknownKeyword' },
        { path: `/${'a'.repeat(300)}`, message: 'canary-validator-message', keyword: 'type' }
      )
      for (let index = errors.length; index < 105; index += 1) {
        errors.push({ path: `/extra/${index}`, message: 'canary-validator-message', keyword: 'enum' })
      }
    }
    if (typeof args.token !== 'string' || args.token.length === 0) missing.push('token')
    if (missing.length > 0 || errors.length > 0) return { ok: false, missing, errors }
    return { ok: true }
  }) as InputValidator,
}

type ScriptedToolBatch = { readonly text: string } | readonly { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> }[]

function batchStream(steps: readonly ScriptedToolBatch[]): StreamFn {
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
    if (Array.isArray(step)) {
      for (const call of step) content.push({ type: 'toolCall', id: call.id, name: call.name, arguments: call.arguments as never })
    } else {
      content.push({ type: 'text', text: (step as { readonly text: string }).text })
    }
    const message = assistantMessage(model, content, Array.isArray(step) ? 'toolUse' : 'stop')
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: Array.isArray(step) ? 'toolUse' : 'stop', message })
    return stream
  }
}

describe('v41 wait input hardening', () => {
  it('enforces N3 shape/key/replay order and returns pure errors without details', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.configure', arguments: {} } }, { text: 'configured' }])
    h.registry.register(schemaInputTool)
    const app = createRuntimeHttpServer({ identity: selectiveIdentity, store: h.store, waits: h.waits, pollMs: 10, heartbeatMs: 1000 })
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-replay-repair' },
        payload: { input: 'configure', conversationId: 'conv_w3b_i' },
      })
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      const [op] = h.store.listOperations(ACTOR, runId)
      if (op === undefined) throw new Error('expected operation')

      const noIdentity = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { authorization: 'Bearer missing-user', 'idempotency-key': 'op_wrong' },
        payload: { bad: true },
      })
      expect(noIdentity.statusCode).toBe(401)
      expect(Object.keys(noIdentity.json())).toEqual(['error'])

      const otherActor = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { authorization: 'Bearer other', 'idempotency-key': 'op_wrong' },
        payload: { bad: true },
      })
      expect(otherActor.statusCode).toBe(404)
      expect(otherActor.json()).toEqual({ error: 'run_not_found' })

      const shapeBeforeKey = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': 'op_wrong' },
        payload: { bad: true },
      })
      expect(shapeBeforeKey.statusCode).toBe(400)
      expect(shapeBeforeKey.json()).toEqual({ error: 'invalid_wait_input' })

      for (const badKey of ['op_wrong', '', 'x'.repeat(129), '   ']) {
        const wrongKey = await app.inject({
          method: 'POST',
          url: `/runs/${runId}/waits/${wait.id}/input`,
          headers: { 'idempotency-key': badKey },
          payload: { inputVersion: wait.inputVersion, values: { deviceId: 'd1', token: 'tok' } },
        })
        expect(wrongKey.statusCode).toBe(400)
        expect(wrongKey.json()).toEqual({ error: 'invalid_idempotency_key' })
      }
      expect(h.store.getOperation(ACTOR, runId, op.id)).toMatchObject({ status: 'awaiting_input', inputVersion: 1 })
      expect(h.store.listWaits(ACTOR, runId)).toMatchObject([{ id: wait.id, status: 'open', inputVersion: 1 }])

      const body = { inputVersion: wait.inputVersion, values: { deviceId: 'd1', token: 'tok' } }
      const first = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: body,
      })
      expect(first.statusCode).toBe(201)
      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('completed')
      const replayAfterTerminal = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: body,
      })
      expect(replayAfterTerminal.statusCode).toBe(200)
      expect(replayAfterTerminal.json().id).toBe(first.json().id)
      const conflictAfterTerminal = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: wait.inputVersion, values: { deviceId: 'd1', token: 'different' } },
      })
      expect(conflictAfterTerminal.statusCode).toBe(409)
      expect(conflictAfterTerminal.json()).toEqual({ error: 'idempotency_key_conflict' })
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('returns structured invalid_wait_input details, rejects atomically, keeps keyword order and hides validator text', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.schema', arguments: {} } }, { text: 'schema configured' }])
    h.registry.register(schemaInputTool)
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'w3b-schema' },
        payload: { input: 'configure schema', conversationId: 'conv_w3b_p' },
      })
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      const [op] = h.store.listOperations(ACTOR, runId)
      if (op === undefined) throw new Error('expected operation')
      const beforeEvents = h.store.readRunEvents(ACTOR, runId, { limit: 100 }).lastEventSeq
      const beforeEntries = h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_w3b_p', { limit: 100 }).entries.length
      const beforeWaitIds = h.store.listWaits(ACTOR, runId).map((item) => item.id)
      const db = new DatabaseSync(h.dbPath)
      try {
        const inputsBefore = (db.prepare('SELECT COUNT(*) AS count FROM runtime_operation_inputs').get() as unknown as { count: number }).count
        const first = await app.inject({
          method: 'POST',
          url: `/runs/${runId}/waits/${wait.id}/input`,
          headers: { 'idempotency-key': op.id },
          payload: { inputVersion: wait.inputVersion, values: { deviceId: 'BAD' } },
        })
        expect(first.statusCode).toBe(400)
        const firstBody = first.json()
        expect(firstBody).toEqual({
          error: 'invalid_wait_input',
          details: {
            missing: ['token'],
            errors: [{ path: '/deviceId', message: '格式不符合约束', keyword: 'pattern' }],
          },
        })
        const complex = await app.inject({
          method: 'POST',
          url: `/runs/${runId}/waits/${wait.id}/input`,
          headers: { 'idempotency-key': op.id },
          payload: { inputVersion: wait.inputVersion, values: { deviceId: 'complex', token: 'good' } },
        })
        expect(complex.statusCode).toBe(400)
        const complexBody = complex.json()
        expect(Object.keys(complexBody)).toEqual(['error', 'details'])
        expect(Object.keys(complexBody.details)).toEqual(['missing', 'errors'])
        expect(complexBody.details.missing).toEqual([])
        expect(complexBody.details.errors).toHaveLength(100)
        expect(complexBody.details.errors[0]).toEqual({ path: '/deviceId', message: '长度超过允许上限', keyword: 'maxLength' })
        expect(complexBody.details.errors[1]).toEqual({ path: '/token/a~1b', message: '长度低于允许下限', keyword: 'minLength' })
        expect(complexBody.details.errors[2]).toEqual({ path: '/token', message: '字段校验失败' })
        expect(complexBody.details.errors[3].path).toHaveLength(256)
        expect(complexBody.details.errors[3].message).toBe('类型不符合字段约束')
        expect(complexBody.details.errors[99]).toEqual({ path: '/extra/99', message: '取值不在允许范围内', keyword: 'enum' })
        expect(JSON.stringify(complexBody)).not.toContain('canary-validator-message')
        for (const item of complexBody.details.errors) {
          expect(Object.keys(item).every((key) => key === 'path' || key === 'message' || key === 'keyword')).toBe(true)
          expect(Array.from(item.path).length).toBeLessThanOrEqual(256)
          expect(Array.from(item.message).length).toBeLessThanOrEqual(500)
        }
        const afterInputs = (db.prepare('SELECT COUNT(*) AS count FROM runtime_operation_inputs').get() as unknown as { count: number }).count
        expect(afterInputs).toBe(inputsBefore)
      } finally {
        db.close()
      }
      expect(h.store.getOperation(ACTOR, runId, op.id)).toMatchObject({ status: 'awaiting_input', inputVersion: 1 })
      expect(h.store.getWait(ACTOR, runId, wait.id)).toMatchObject({ status: 'open', inputVersion: 1 })
      expect(h.store.listWaits(ACTOR, runId).map((item) => item.id)).toEqual(beforeWaitIds)
      expect(h.store.readRunEvents(ACTOR, runId, { limit: 100 }).lastEventSeq).toBe(beforeEvents)
      expect(h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_w3b_p', { limit: 100 }).entries).toHaveLength(beforeEntries)
      expect(h.transportCalls).toHaveLength(0)

      for (const payload of [
        {},
        { inputVersion: wait.inputVersion, values: [] },
        { inputVersion: '1', values: {} },
        { inputVersion: 1, values: { hacked: true } },
      ]) {
        const shape = await app.inject({
          method: 'POST',
          url: `/runs/${runId}/waits/${wait.id}/input`,
          headers: { 'idempotency-key': op.id },
          payload,
        })
        expect(shape.statusCode).toBe(400)
        expect(shape.json()).toEqual({ error: 'invalid_wait_input' })
      }

      const partial = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: wait.inputVersion, values: { deviceId: 'd1' } },
      })
      expect(partial.statusCode).toBe(201)
      expect(partial.json()).toMatchObject({ operationStatus: 'awaiting_input', missing: ['token'] })
      expect(partial.json()).not.toHaveProperty('validationErrors')
      const secondWait = h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open')
      expect(secondWait).toBeDefined()
      if (secondWait === undefined) throw new Error('expected new input wait')
      expect(secondWait.inputVersion).toBe(2)

      const completed = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${secondWait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: secondWait.inputVersion, values: { token: 'good' } },
      })
      expect(completed.statusCode).toBe(201)
      expect(completed.json().operationStatus).toBe('ready')
      expect(completed.json()).not.toHaveProperty('validationErrors')
      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.answer).toBe('schema configured')
      expect(h.transportCalls).toHaveLength(1)
    } finally {
      await app.close()
      h.store.close()
    }
  })

  it('lets the model self-correct an invalid argument batch without executing any sibling or creating operations/waits', async () => {
    const h = harness([{ text: 'unused' }])
    h.registry.register(schemaInputTool)
    const coordinator = createRunCoordinator({
      store: h.store,
      registry: h.registry,
      createTransport: () => ({
        async request(request) {
          h.transportCalls.push(request)
          return { status: 200, data: { ok: true } }
        },
      }),
      model: MODEL,
      streamFn: batchStream([
        [
          { id: 'call_bad', name: 'device.schema', arguments: { deviceId: 'BAD', token: 'canary-secret-value' } },
          { id: 'call_sibling', name: 'alarm.query', arguments: { q: 'must-not-run' } },
        ],
        [{ id: 'call_good', name: 'device.schema', arguments: { deviceId: 'd1', token: 'good' } }],
        { text: 'Corrected with valid arguments.' },
      ]),
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 128_000,
      confirmationSecret: SECRET,
      now: () => new Date().toISOString(),
    })
    const submitted = coordinator.submitIdempotent({
      identity: IDENTITY,
      conversationId: 'conv_w3b_m',
      text: 'configure schema',
      idempotencyKey: 'w3b-self-correct',
      bodyDigest: 'digest-w3b-self-correct',
    })
    try {
      const final = await Promise.race([
        coordinator.waitForRun(submitted.body.runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('Corrected with valid arguments.')
      expect(h.transportCalls).toHaveLength(1)
      const operations = h.store.listOperations(ACTOR, submitted.body.runId)
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({ status: 'succeeded', toolName: 'device.schema' })
      expect(h.store.listWaits(ACTOR, submitted.body.runId)).toHaveLength(0)
      const entries = h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_w3b_m', { limit: 100 }).entries
      expect(entries.map((entry) => entry.kind)).toEqual([
        'user_input',
        'assistant_message',
        'tool_result',
        'tool_result',
        'assistant_message',
        'tool_result',
        'assistant_message',
      ])
      const firstAssistant = entries[1]
      const firstResult = entries[2]
      const siblingResult = entries[3]
      const secondAssistant = entries[4]
      if (firstAssistant?.kind !== 'assistant_message' || firstResult?.kind !== 'tool_result' || secondAssistant?.kind !== 'assistant_message') {
        throw new Error('expected assistant/tool entries')
      }
      expect(firstAssistant.toolCalls).toHaveLength(2)
      expect(firstAssistant.toolCalls[0]?.operationId.startsWith('invalid_')).toBe(true)
      for (const call of firstAssistant.toolCalls) {
        expect(call.toolCallId).toMatch(/^tc_[A-Za-z0-9_-]+$/)
        expect(call.toolCallId).not.toBe('call_bad')
        expect(call.toolCallId).not.toBe('call_sibling')
      }
      expect(firstAssistant.toolCalls[0]?.toolCallId).not.toBe(firstAssistant.toolCalls[1]?.toolCallId)
      expect(firstResult.operationId).toBe(firstAssistant.toolCalls[0]?.operationId)
      expect(firstResult).toMatchObject({ status: 'failed', isError: true, code: 'INVALID_ARGUMENT' })
      expect(firstResult.text).toContain('入参不合法')
      expect(firstResult.text).not.toContain('canary-validator-message')
      expect(siblingResult).toMatchObject({ kind: 'tool_result', status: 'failed', isError: true, code: 'PRECONDITION_FAILED' })
      if (siblingResult?.kind === 'tool_result') expect(siblingResult.text).toContain('整批未执行')
      expect(operations[0]?.id).toBe(secondAssistant.toolCalls[0]?.operationId)
      expect(operations[0]?.toolCallId).toMatch(/^tc_[A-Za-z0-9_-]+$/)
      expect(secondAssistant.toolCalls[0]?.toolCallId).toBe(operations[0]?.toolCallId)
      expect(firstResult.operationId).not.toBe(operations[0]?.id)
      expect(secondAssistant.toolCalls).toHaveLength(1)
      const allJson = JSON.stringify(entries)
      expect(allJson).not.toContain('canary-validator-message')
    } finally {
      await coordinator.close()
      h.store.close()
    }
  })

  it('keeps a throwing model input validator as an internal failure without operations or outbound calls', async () => {
    const h = harness([{ text: 'unused' }])
    h.registry.register({
      ...schemaInputTool,
      validateInput: (() => {
        throw new Error('validator canary secret S3cretCanary')
      }) as InputValidator,
    })
    const coordinator = createRunCoordinator({
      store: h.store,
      registry: h.registry,
      createTransport: () => ({
        async request(request) {
          h.transportCalls.push(request)
          return { status: 200, data: { ok: true } }
        },
      }),
      model: MODEL,
      streamFn: batchStream([[{ id: 'call_throw', name: 'device.schema', arguments: { deviceId: 'd1', token: 'tok' } }], { text: 'never' }]),
      systemPrompt: SYSTEM_PROMPT,
      maxContextBytes: 128_000,
      confirmationSecret: SECRET,
      now: () => new Date().toISOString(),
    })
    const submitted = coordinator.submitIdempotent({
      identity: IDENTITY,
      conversationId: 'conv_w3b_m',
      text: 'configure schema',
      idempotencyKey: 'w3b-validator-throws',
      bodyDigest: 'digest-w3b-validator-throws',
    })
    try {
      const final = await Promise.race([
        coordinator.waitForRun(submitted.body.runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final.status).toBe('failed')
      expect(final.failure).toMatchObject({ code: 'INTERNAL', retryable: false })
      expect(final.failure?.message).not.toContain('S3cretCanary')
      expect(h.transportCalls).toHaveLength(0)
      expect(h.store.listOperations(ACTOR, submitted.body.runId)).toHaveLength(0)
      expect(h.store.listWaits(ACTOR, submitted.body.runId)).toHaveLength(0)
      expect(h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_w3b_m', { limit: 100 }).entries.map((entry) => entry.kind)).toEqual(['user_input'])
    } finally {
      await coordinator.close()
      h.store.close()
    }
  })
})
