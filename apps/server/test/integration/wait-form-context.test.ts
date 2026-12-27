import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { ToolRegistry, type Binding, type InputValidator, type RegisteredTool, type ToolManifest } from '@eosway/lodestar-capset'
import type { Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { createDevIdentityResolver } from '../../src/identity.js'
import { createRunCoordinator } from '../../src/run/coordinator/index.js'
import { WaitService } from '../../src/run/waits/index.js'
import { createRuntimeHttpServer } from '../../src/http/runtime-routes.js'
import { openRuntimeStore } from '../../src/store/index.js'

const ACTOR = 'actor_v43b_ctx'
const CONV = 'conv_v43b_ctx'
const T0 = '2026-12-22T00:00:00.000Z'
const DEVICE_SENTINEL = 'WFC-RECEIPT-ONLY-7391'
const SECRET_CANARY = 'V43B-CTX-SECRET-CANARY-8f2a'
const RECEIPT_OPEN = '[lodestar-tool-execution-receipt:v1]'
const RECEIPT_CLOSE = '[/lodestar-tool-execution-receipt:v1]'

const MODEL: Model<Api> = {
  id: 'gpt-v43b-ctx',
  name: 'V43b Context Scripted Model',
  api: 'v43b-ctx-api',
  provider: 'v43b-ctx-provider',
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

const configureTool: RegisteredTool = {
  manifest: {
    name: 'device.configure',
    kind: 'device.command',
    title: '配置设备',
    description: '配置设备参数。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: {
      type: 'object',
      properties: { deviceId: { type: 'string', title: '设备编号' }, token: { type: 'string', title: '口令', secret: true } },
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
    request: { type: 'http', method: 'POST', path: '/api/device/configure', body: { deviceId: '$.deviceId', token: '$.token' } },
  } as unknown as Binding,
  validateInput: ((value: unknown) => {
    const args = value as Record<string, unknown>
    const missing: string[] = []
    if (typeof args.deviceId !== 'string' || args.deviceId.length === 0) missing.push('deviceId')
    if (typeof args.token !== 'string' || args.token.length === 0) missing.push('token')
    return missing.length > 0 ? { ok: false, errors: [], missing } : { ok: true }
  }) as InputValidator,
}

const queryTool: RegisteredTool = {
  manifest: {
    name: 'alarm.query',
    kind: 'business.query',
    title: '查询设备',
    description: '按标识查询设备。',
    permissions: ['alarm:read'],
    riskLevel: 'R0',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'alarm.query', request: { type: 'http', method: 'POST', path: '/api/alert/data/list', body: { q: '$.q' } } } as unknown as Binding,
}

interface CapturedContext {
  readonly messages: readonly unknown[]
}

interface TransportRequestLike {
  readonly method?: string
  readonly path?: string
  readonly body?: unknown
  readonly query?: unknown
}

function textParts(message: unknown): string {
  if (typeof message !== 'object' || message === null) return ''
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      const p = part as { readonly text?: unknown }
      return typeof p.text === 'string' ? p.text : ''
    })
    .join('\n')
}

interface ReceiptObservation {
  readonly toolCallId: string
  readonly fields: readonly { readonly path: string; readonly masked?: boolean; readonly value?: unknown }[]
  readonly result: { readonly status: string; readonly isError: boolean; readonly truncated: boolean }
  readonly raw: string
}

function parseReceipts(messages: readonly unknown[]): ReceiptObservation[] {
  const out: ReceiptObservation[] = []
  for (const message of messages) {
    if (typeof message !== 'object' || message === null) continue
    if ((message as { role?: unknown }).role !== 'toolResult') continue
    const raw = textParts(message)
    const lines = raw.split('\n')
    if (lines[0] !== RECEIPT_OPEN || lines[2] !== RECEIPT_CLOSE) continue
    const parsed = JSON.parse(lines[1] ?? '') as {
      toolCallId: string
      userSuppliedInputs: { fields: Array<{ path: string; masked?: boolean; value?: unknown }> }
      result: { status: string; isError: boolean; truncated: boolean }
    }
    out.push({ toolCallId: parsed.toolCallId, fields: parsed.userSuppliedInputs.fields, result: parsed.result, raw })
  }
  return out
}

function hasSecret(value: unknown): boolean {
  try {
    return JSON.stringify(value).includes(SECRET_CANARY)
  } catch {
    return false
  }
}

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

async function until<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = fn()
    if (value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('v43b tool_result receipt context regression (IT-R01)', () => {
  it('receipt in the same tool_result is the model-visible source, survives a second run, leaves no echo and never leaks the secret', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-v43b-ctx-'))
    tempDirs.push(dir)
    const store = openRuntimeStore(join(dir, 'runtime.db'), { lock: false })
    store.createConversation(ACTOR, { id: CONV, title: 'V43b Receipt Context', createdAt: T0 })
    const registry = new ToolRegistry().register(configureTool).register(queryTool)
    const transportCalls: TransportRequestLike[] = []
    const transport: Transport = {
      async request(request) {
        transportCalls.push(request as TransportRequestLike)
        return { status: 200, data: { error: 0, msg: 'ok' } }
      },
    }
    const observations: CapturedContext[] = []
    let callIndex = 0
    const streamFn: StreamFn = (model, context) => {
      callIndex += 1
      const snapshot = JSON.parse(JSON.stringify(context.messages)) as unknown[]
      observations.push({ messages: snapshot })
      const stream = createAssistantMessageEventStream()
      let content: AssistantMessage['content']
      let stopReason: AssistantMessage['stopReason']
      if (callIndex === 1) {
        content = [{ type: 'toolCall', id: 'call_configure_receipt', name: 'device.configure', arguments: {} as never }]
        stopReason = 'toolUse'
      } else {
        const receipts = parseReceipts(snapshot)
        const receipt = receipts.find((item) => item.fields.some((field) => field.path === 'deviceId'))
        const deviceField = receipt?.fields.find((field) => field.path === 'deviceId')
        const deviceValue = typeof deviceField?.value === 'string' ? deviceField.value : ''
        if (callIndex === 2) {
          content = [{ type: 'toolCall', id: 'call_query_receipt', name: 'alarm.query', arguments: { q: deviceValue } as never }]
          stopReason = 'toolUse'
        } else if (callIndex === 3) {
          content = [{ type: 'text', text: `CONFIRMED:${deviceValue}` }]
          stopReason = 'stop'
        } else {
          content = [{ type: 'text', text: `SECOND_RUN:${deviceValue}` }]
          stopReason = 'stop'
        }
      }
      const message = assistantMessage(model, content, stopReason)
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'done', reason: stopReason === 'toolUse' ? 'toolUse' : 'stop', message })
      return stream
    }
    const coordinator = createRunCoordinator({
      store,
      registry,
      createTransport: () => transport,
      model: MODEL,
      streamFn,
      systemPrompt: 'You are the V43b receipt context regression assistant.',
      maxContextBytes: 128_000,
      confirmationSecret: 'v43b-ctx-confirmation-secret-0123456789',
      now: () => new Date().toISOString(),
    })
    const waits = new WaitService({ store, registry, coordinator, now: () => new Date().toISOString() })
    const identity = createDevIdentityResolver({
      id: ACTOR,
      name: 'V43b Context Actor',
      permissions: ['alarm:read', 'alarm:write'],
      authorization: 'Bearer v43b',
    })
    const app = createRuntimeHttpServer({ identity, store, waits, pollMs: 10, heartbeatMs: 1000 })
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'v43b-ctx-first-run' },
        payload: { input: '请配置一台设备', conversationId: CONV },
      })
      expect(submitted.statusCode).toBe(202)
      const runId = submitted.json().runId as string
      const wait = await until(() => store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      if (wait.kind !== 'input') throw new Error('expected input wait')
      expect(wait.form.fields.map((field) => field.path)).toEqual(['deviceId', 'token'])
      const [op] = store.listOperations(ACTOR, runId)
      expect(op.status).toBe('awaiting_input')
      expect(callIndex).toBe(1)
      const inputResponse = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: wait.inputVersion, values: { deviceId: DEVICE_SENTINEL, token: SECRET_CANARY } },
      })
      expect(inputResponse.statusCode).toBe(201)
      expect(hasSecret(inputResponse.json())).toBe(false)
      const final = await Promise.race([
        coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 5000)),
      ])
      expect(final.status).toBe('completed')
      expect(final.answer).toBe(`CONFIRMED:${DEVICE_SENTINEL}`)
      expect(callIndex).toBe(3)
      expect(store.readOperationExecutionArgs(ACTOR, runId, op.id)).toEqual({ deviceId: DEVICE_SENTINEL, token: SECRET_CANARY })
      expect(transportCalls).toHaveLength(2)
      expect(JSON.stringify(transportCalls[1])).toContain(DEVICE_SENTINEL)
      // The configure execution request legitimately carries submitted args to the tool backend; the later query
      // call derived by the model must use only the ordinary receipt field and never the secret.
      expect(hasSecret(transportCalls[1])).toBe(false)

      const postSubmit = observations[1]
      if (postSubmit === undefined) throw new Error('missing post-submit model context')
      const receipt = parseReceipts(postSubmit.messages).find((item) => item.fields.some((field) => field.path === 'deviceId'))
      expect(receipt).toBeDefined()
      expect(receipt?.fields).toEqual([
        { path: 'deviceId', value: DEVICE_SENTINEL },
        { path: 'token', masked: true, value: '***' },
      ])
      expect(receipt?.result).toEqual({ status: 'succeeded', isError: false, truncated: false })
      expect(receipt?.raw.startsWith(`${RECEIPT_OPEN}\n`)).toBe(true)
      expect(receipt?.raw).toContain(`${RECEIPT_CLOSE}\n`)
      expect(receipt?.raw.indexOf('[lodestar-tool-execution-receipt:v1]')).toBe(0)
      expect(hasSecret(postSubmit.messages)).toBe(false)
      expect(hasSecret(observations)).toBe(false)
      expect(JSON.stringify(postSubmit.messages)).toContain(DEVICE_SENTINEL)
      // The original assistant tool_call.arguments must stay exactly as originally emitted (empty).
      const assistant = postSubmit.messages.find((message) => {
        return typeof message === 'object' && message !== null && (message as { role?: unknown }).role === 'assistant'
      })
      if (assistant === undefined) throw new Error('missing assistant message')
      const assistantContent = (assistant as { content?: unknown }).content
      const toolCallPart = Array.isArray(assistantContent)
        ? assistantContent.find(
            (part) =>
              typeof part === 'object' &&
              part !== null &&
              (part as { type?: unknown }).type === 'toolCall' &&
              (part as { name?: unknown }).name === 'device.configure'
          )
        : undefined
      expect(toolCallPart).toMatchObject({ name: 'device.configure', arguments: {} })
      const assistantCallId = (toolCallPart as { id?: unknown } | undefined)?.id
      expect(typeof assistantCallId).toBe('string')
      expect(receipt?.toolCallId).toBe(assistantCallId)
      const systemText = textParts(postSubmit.messages[0])
      expect(systemText).not.toContain(DEVICE_SENTINEL)
      expect(systemText).not.toContain(SECRET_CANARY)
      expect(systemText).not.toContain('[lodestar-wait-form-submission:v1]')
      expect(systemText).not.toContain('[lodestar-tool-execution-receipt:v1]')

      const entries = store.listConversationEntriesInternalForActor(ACTOR, CONV, { limit: 200 }).entries
      expect(entries.map((entry) => entry.kind)).toEqual([
        'user_input',
        'assistant_message',
        'tool_result',
        'assistant_message',
        'tool_result',
        'assistant_message',
      ])
      expect(entries.filter((entry) => entry.kind === 'user_input')).toHaveLength(1)
      const configureResult = entries.find((entry) => entry.kind === 'tool_result' && entry.operationId === op.id)
      if (configureResult?.kind !== 'tool_result') throw new Error('missing configure result')
      expect(configureResult.userSuppliedInputs).toMatchObject({
        via: 'lodestar_wait_form',
        inputVersion: store.getOperation(ACTOR, runId, op.id).inputVersion,
        truncated: false,
        fields: [
          { path: 'deviceId', value: DEVICE_SENTINEL },
          { path: 'token', masked: true, value: '***' },
        ],
      })
      const queryResult = entries.find((entry) => entry.kind === 'tool_result' && entry.operationId !== op.id)
      if (queryResult?.kind !== 'tool_result') throw new Error('missing query result')
      expect(queryResult.userSuppliedInputs).toBeUndefined()
      const publicEntries = store.listConversationEntriesForActor(ACTOR, CONV, 0, 200).entries
      const publicConfigure = publicEntries.find((entry) => entry.kind === 'tool_result' && entry.operationId === op.id)
      expect(publicConfigure).toMatchObject({ kind: 'tool_result', userSuppliedInputs: configureResult.userSuppliedInputs })
      expect(hasSecret(publicEntries)).toBe(false)
      const events = store.readRunEvents(ACTOR, runId, { limit: 1000 })
      expect(hasSecret(events)).toBe(false)
      expect(hasSecret(store.listAudits(ACTOR, runId))).toBe(false)

      const second = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'v43b-ctx-second-run' },
        payload: { input: '请确认刚才配置的设备', conversationId: CONV },
      })
      expect(second.statusCode).toBe(202)
      const secondRunId = second.json().runId as string
      const secondFinal = await Promise.race([
        coordinator.waitForRun(secondRunId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('second run timeout')), 5000)),
      ])
      expect(secondFinal.status).toBe('completed')
      expect(secondFinal.answer).toBe(`SECOND_RUN:${DEVICE_SENTINEL}`)
      const secondObservation = observations[3]
      if (secondObservation === undefined) throw new Error('missing second run model context')
      expect(parseReceipts(secondObservation.messages).some((item) => item.toolCallId === assistantCallId)).toBe(true)
      expect(hasSecret(secondObservation.messages)).toBe(false)
      const secondEntries = store.listConversationEntriesInternalForActor(ACTOR, CONV, { limit: 200 }).entries
      expect(secondEntries.filter((entry) => entry.kind === 'user_input' && entry.text.startsWith('[lodestar-wait-form-submission:v1]'))).toHaveLength(0)
    } finally {
      await app.close()
      store.close()
    }
  })
})
