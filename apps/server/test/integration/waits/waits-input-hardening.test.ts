// 由 runtime-waits.test.ts 按 waits 场景拆分（Phase 2E：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type InputValidator, type RegisteredTool, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { createDevIdentityResolver, IdentityError, type IdentityResolver } from '../../../src/identity.js'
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

const selectiveIdentity: IdentityResolver = {
  resolve(request) {
    const authorization = request.headers.authorization
    if (authorization === 'Bearer other') return OTHER_IDENTITY
    if (authorization === 'Bearer missing-user') throw new IdentityError('missing_identity', '缺少身份')
    return IDENTITY
  },
}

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
      expect(firstAssistant.toolCalls[0]?.arguments.token).toBe('***')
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
      expect(firstResult.text).not.toContain('canary-secret-value')
      expect(siblingResult).toMatchObject({ kind: 'tool_result', status: 'failed', isError: true, code: 'PRECONDITION_FAILED' })
      if (siblingResult?.kind === 'tool_result') expect(siblingResult.text).toContain('整批未执行')
      expect(operations[0]?.id).toBe(secondAssistant.toolCalls[0]?.operationId)
      expect(operations[0]?.toolCallId).toMatch(/^tc_[A-Za-z0-9_-]+$/)
      expect(secondAssistant.toolCalls[0]?.toolCallId).toBe(operations[0]?.toolCallId)
      expect(firstResult.operationId).not.toBe(operations[0]?.id)
      expect(secondAssistant.toolCalls).toHaveLength(1)
      const allJson = JSON.stringify(entries)
      expect(allJson).not.toContain('canary-validator-message')
      expect(allJson).not.toContain('canary-secret-value')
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
