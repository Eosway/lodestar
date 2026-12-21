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
import { createRunCoordinator, type RunCoordinator } from '../../../src/run/coordinator/index.js'
import { WaitService } from '../../../src/run/waits/index.js'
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

const IDENTITY = { actor: { id: ACTOR, name: 'W3B Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false }, authorization: 'Bearer w3b' }

describe('W3b waits: approval, input, cancellation and expiry', () => {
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
      const publicExpired = expired as { code?: unknown; status?: unknown; message?: unknown; details?: unknown }
      expect(
        JSON.stringify({
          code: publicExpired.code,
          status: publicExpired.status,
          message: publicExpired.message,
          details: publicExpired.details,
        })
      ).not.toContain('S3cretTokenValue')
      const reader = new DatabaseSync(h.dbPath)
      try {
        const rows = reader.prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs ORDER BY operation_id, input_version').all()
        expect(rows.length).toBeGreaterThan(0)
        expect(JSON.stringify(rows)).not.toContain('S3cretTokenValue')
      } finally {
        reader.close()
      }
      const internal = h.store.listConversationEntriesInternalForActor(ACTOR, 'conv_w3b_m08', { limit: 100 }).entries
      expect(internal.length).toBeGreaterThan(0)
      expect(JSON.stringify(internal)).not.toContain('S3cretTokenValue')
      expect(JSON.stringify(h.store.listAudits(ACTOR, runId))).not.toContain('S3cretTokenValue')
    } finally {
      h.store.close()
    }
  })
})
