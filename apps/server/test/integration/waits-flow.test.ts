// Real HTTP wait flows: approval, input, cancellation, expiry and persisted replay.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { ToolRegistry, type Binding, type InputValidator, type RegisteredTool, type ToolManifest } from '@eosway/lodestar-capset'
import type { Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { createDevIdentityResolver } from '../../src/identity.js'
import { createRunCoordinator, type RunCoordinator } from '../../src/run/coordinator/index.js'
import { WaitService } from '../../src/run/waits/index.js'
import { createRuntimeHttpServer } from '../../src/http/runtime-routes.js'
import { openRuntimeStore, type RuntimeStore, type WaitInputReplayStore } from '../../src/store/index.js'
import { findSafeLoopbackPort } from '../support/integration/safe-loopback.js'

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

const tempDirs: string[] = []

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-waits-'))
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
  // Explicit run submissions require the actor's own unarchived product conversation, so the fixture seeds one per test.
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
  const registry = new ToolRegistry().register(writeTool).register(writeLike).register(readTool)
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

describe('waits HTTP approval and input flow', () => {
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

  it('cancels a waiting run atomically, closes its open wait and rejects late decisions', async () => {
    const h = harness([{ toolCall: { id: 'call_1', name: 'device.add', arguments: { deviceId: 'd1' } } }])
    const app = httpFor(h)
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'waits-cancel' },
        payload: { input: 'add device d1', conversationId: 'conv_w3b_c' },
      })
      const runId = submitted.json().runId as string
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      const first = await app.inject({ method: 'POST', url: `/runs/${runId}/cancel`, payload: {} })
      expect(first.statusCode).toBe(202)
      expect(first.json()).toEqual({ runId, accepted: true, cancelRequestedAt: first.json().cancelRequestedAt })
      const again = await app.inject({ method: 'POST', url: `/runs/${runId}/cancel`, payload: {} })
      if (again.statusCode === 202) expect(again.json().cancelRequestedAt).toBe(first.json().cancelRequestedAt)
      else expect(again.json()).toMatchObject({ error: 'run_finished' })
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
      expect(entries.find((entry) => entry.kind === 'tool_result')).toMatchObject({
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
      const submitted = h.waits.submitRun(IDENTITY, { input: 'add device d1', conversationId: 'conv_w3b_e' }, 'waits-expire')
      const runId = submitted.body.runId
      const wait = await until(() => h.store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      expect(await h.waits.sweepExpired(new Date(Date.parse(wait.expiresAt) - 1000).toISOString())).toBe(0)
      expect(await h.waits.sweepExpired(new Date(Date.parse(wait.expiresAt) + 1000).toISOString())).toBe(1)
      const final = await Promise.race([
        h.coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 3000)),
      ])
      expect(final).toMatchObject({ status: 'completed', answer: 'Approval expired.' })
      const [op] = h.store.listOperations(ACTOR, runId)
      expect(op).toMatchObject({ status: 'expired', outcome: { kind: 'expired', outbound: false, waitId: wait.id } })
      const late = await h.waits.decide(IDENTITY, runId, wait.id, { decision: 'approve' }).catch((error: unknown) => error)
      expect(late).toMatchObject({ code: 'run_finished' })
    } finally {
      h.store.close()
    }
  })

  it('serves idempotent run submissions, paged conversation entries and SSE replay from persisted events', async () => {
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
      await app.listen({ port: await findSafeLoopbackPort(), host: '127.0.0.1' })
      const address = app.server.address()
      if (address === null || typeof address === 'string') throw new Error('expected tcp address')
      const sse = await fetch(`http://127.0.0.1:${address.port}/runs/${runId}/events?after=999`, { headers: { 'last-event-id': '0' } })
      expect(sse.status).toBe(200)
      expect(sse.headers.get('content-type')).toContain('text/event-stream')
      const frames = (await sse.text()).split('\n\n').filter((frame) => frame.startsWith('id: '))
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
