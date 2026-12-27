import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import { compileCapset, type CapsetFiles } from '@eosway/lodestar-capset'
import { MemoryAuditSink, runTool, type RuntimeContext, type Transport, type TransportRequest } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import { createDevIdentityResolver } from '../../src/identity.js'
import { createRunCoordinator } from '../../src/run/coordinator/index.js'
import { WaitService } from '../../src/run/waits/index.js'
import { createRuntimeHttpServer } from '../../src/http/runtime-routes.js'
import { loadSchemas } from '../../src/schemas.js'
import { openRuntimeStore } from '../../src/store/index.js'

const ACTOR = 'actor_d02_defaults'
const CONV = 'conv_d02_defaults'
const T0 = '2026-12-23T00:00:00.000Z'
const TOOL = 'pump.efficiencyCurve'

const MODEL: Model<Api> = {
  id: 'gpt-d02-defaults',
  name: 'D02 Defaults Scripted Model',
  api: 'd02-defaults-api',
  provider: 'd02-defaults-provider',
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

function toolAndBinding(): { tool: Record<string, unknown>; binding: Record<string, unknown> } {
  const tool: Record<string, unknown> = {
    name: TOOL,
    version: '0.1.0',
    title: '查询机组能效曲线',
    description: '查询指定机组在给定时间窗内的能效评价数据。',
    kind: 'business.query',
    granularity: 'C1',
    domain: 'pump',
    riskLevel: 'R0',
    executionPlane: 'backend',
    reversibility: 'reversible',
    permissions: ['pump:read'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['deviceId', 'startTime', 'endTime'],
      properties: {
        deviceId: { type: 'integer', enum: [1, 2, 3, 4] },
        startTime: { type: 'string' },
        endTime: { type: 'string' },
        pageIndex: { type: 'integer', minimum: 1, default: 1 },
        pageSize: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      },
    },
    outputSchema: { type: 'object' },
    timeoutMs: 20000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: false },
  }
  const binding: Record<string, unknown> = {
    tool: TOOL,
    request: {
      type: 'http',
      method: 'GET',
      path: '/pumpIntelligentAnalysis/getDeviceEffCurve',
      query: {
        deviceId: '$.deviceId',
        startTime: '$.startTime',
        endTime: '$.endTime',
        pageIndex: '$.pageIndex',
        pageSize: '$.pageSize',
      },
      queryDefaults: { pageIndex: 1, pageSize: 100 },
      successWhen: { path: '$.error', equals: 0 },
    },
  }
  return { tool, binding }
}

function compiledRegistry() {
  const { tool, binding } = toolAndBinding()
  const files: CapsetFiles = {
    manifest: {
      name: 'water-pump',
      version: '0.2.0',
      requiresKernel: '>=0.0.0',
      capabilities: { supported: [TOOL] },
    },
    tools: { [`${TOOL}.json`]: tool },
    bindings: { [`${TOOL}.json`]: binding },
  }
  return compileCapset(files, loadSchemas()).registry
}

function directContext(registry: ReturnType<typeof compiledRegistry>, transportCalls: TransportRequest[]): { ctx: RuntimeContext; audit: MemoryAuditSink } {
  const audit = new MemoryAuditSink()
  const transport: Transport = {
    async request(request) {
      transportCalls.push(request)
      return { status: 200, data: { error: 0, errMsg: '', result: { standardArc: [[1, 2]] } } }
    },
  }
  const ctx: RuntimeContext = {
    registry,
    transport,
    audit,
    actor: { id: ACTOR, permissions: ['pump:read'] },
    task: { id: 'task-d02', status: 'Running', granularity: 'C1' },
  }
  return { ctx, audit }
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

describe('D02 efficiencyCurve queryDefaults integration', () => {
  it('fills efficiencyCurve paging defaults on omitted args and leaves audit args unchanged', async () => {
    const transportCalls: TransportRequest[] = []
    const registry = compiledRegistry()
    const { ctx, audit } = directContext(registry, transportCalls)
    const args = { deviceId: 3, startTime: '2026-12-22 16:00:00', endTime: '2026-12-22 17:30:00' }
    const result = await runTool(ctx, { tool: TOOL, args })
    expect(result.ok).toBe(true)
    expect(transportCalls).toHaveLength(1)
    expect(transportCalls[0]?.query).toEqual({ ...args, pageIndex: 1, pageSize: 100 })
    expect(args).toEqual({ deviceId: 3, startTime: '2026-12-22 16:00:00', endTime: '2026-12-22 17:30:00' })
    const events = audit.all()
    expect(events).toHaveLength(1)
    expect(events[0]?.input?.value).toEqual(args)
    expect(JSON.stringify(events[0]?.input?.value)).not.toContain('pageIndex')
    expect(JSON.stringify(events[0]?.input?.value)).not.toContain('pageSize')
  })

  it('preserves explicit paging values in outbound query', async () => {
    const transportCalls: TransportRequest[] = []
    const registry = compiledRegistry()
    const { ctx } = directContext(registry, transportCalls)
    const args = { deviceId: 3, startTime: '2026-12-22 16:00:00', endTime: '2026-12-22 17:30:00', pageIndex: 2, pageSize: 50 }
    const result = await runTool(ctx, { tool: TOOL, args })
    expect(result.ok).toBe(true)
    expect(transportCalls[0]?.query).toEqual(args)
  })

  it('rejects invalid paging args before outbound and records no transport call', async () => {
    const transportCalls: TransportRequest[] = []
    const registry = compiledRegistry()
    const { ctx, audit } = directContext(registry, transportCalls)
    const result = await runTool(ctx, {
      tool: TOOL,
      args: { deviceId: 3, startTime: '2026-12-22 16:00:00', endTime: '2026-12-22 17:30:00', pageIndex: 0 },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('INVALID_ARGUMENT')
      expect(result.reason).toBe('INPUT_SCHEMA_VIOLATION')
      expect(result.details).toMatchObject({
        errors: [expect.objectContaining({ path: '/pageIndex' })],
        missingArgs: [],
      })
    }
    expect(transportCalls).toHaveLength(0)
    expect(audit.all()).toEqual([
      expect.objectContaining({
        tool: TOOL,
        ok: false,
        code: 'INVALID_ARGUMENT',
        reason: 'INPUT_SCHEMA_VIOLATION',
      }),
    ])

    const outOfRange = await runTool(ctx, {
      tool: TOOL,
      args: { deviceId: 3, startTime: '2026-12-22 16:00:00', endTime: '2026-12-22 17:30:00', pageSize: 501 },
    })
    expect(outOfRange.ok).toBe(false)
    if (!outOfRange.ok) expect(outOfRange.details).toMatchObject({ errors: [expect.objectContaining({ path: '/pageSize' })] })
    expect(transportCalls).toHaveLength(0)
  })

  it('keeps wait.form missing-only and submits only missing fields with paging defaults applied outbound', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-d02-defaults-'))
    tempDirs.push(dir)
    const store = openRuntimeStore(join(dir, 'runtime.db'), { lock: false })
    store.createConversation(ACTOR, { id: CONV, title: 'D02 Defaults', createdAt: T0 })
    const registry = compiledRegistry()
    const transportCalls: TransportRequest[] = []
    const transport: Transport = {
      async request(request) {
        transportCalls.push(request)
        return { status: 200, data: { error: 0, errMsg: '', result: { standardArc: [[1, 2]] } } }
      },
    }
    let callIndex = 0
    const streamFn: StreamFn = (model) => {
      callIndex += 1
      const stream = createAssistantMessageEventStream()
      let content: AssistantMessage['content']
      let stopReason: AssistantMessage['stopReason']
      if (callIndex === 1) {
        content = [
          {
            type: 'toolCall',
            id: 'call_eff_1',
            name: TOOL,
            arguments: { deviceId: 3, startTime: '2026-12-22 16:00:00' } as never,
          },
        ]
        stopReason = 'toolUse'
      } else {
        content = [{ type: 'text', text: 'DONE' }]
        stopReason = 'stop'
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
      systemPrompt: 'You are the D02 defaults regression assistant.',
      maxContextBytes: 128_000,
      confirmationSecret: 'd02-defaults-confirmation-secret-0123456789',
      now: () => new Date().toISOString(),
    })
    const waits = new WaitService({ store, registry, coordinator, now: () => new Date().toISOString() })
    const identity = createDevIdentityResolver({
      id: ACTOR,
      name: 'D02 Defaults Actor',
      permissions: ['pump:read'],
      authorization: 'Bearer d02',
    })
    const app = createRuntimeHttpServer({ identity, store, waits, pollMs: 10, heartbeatMs: 1000 })
    try {
      const submitted = await app.inject({
        method: 'POST',
        url: '/runs',
        headers: { 'idempotency-key': 'd02-defaults-first-run' },
        payload: { input: '请查询3号机组能效曲线，结束时间待补', conversationId: CONV },
      })
      expect(submitted.statusCode).toBe(202)
      const runId = submitted.json().runId as string
      const wait = await until(() => store.listWaits(ACTOR, runId).find((item) => item.status === 'open'))
      if (wait.kind !== 'input') throw new Error('expected input wait')
      expect(wait.form.fields.map((field) => field.path)).toEqual(['endTime'])
      expect(JSON.stringify(wait.form)).not.toContain('pageIndex')
      expect(JSON.stringify(wait.form)).not.toContain('pageSize')
      const [op] = store.listOperations(ACTOR, runId)
      expect(op.status).toBe('awaiting_input')

      const inputResponse = await app.inject({
        method: 'POST',
        url: `/runs/${runId}/waits/${wait.id}/input`,
        headers: { 'idempotency-key': op.id },
        payload: { inputVersion: wait.inputVersion, values: { endTime: '2026-12-22 17:30:00' } },
      })
      expect(inputResponse.statusCode).toBe(201)
      const final = await Promise.race([
        coordinator.waitForRun(runId),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('run timeout')), 5000)),
      ])
      expect(final.status).toBe('completed')
      expect(final.answer).toBe('DONE')

      const mergedArgs = { deviceId: 3, startTime: '2026-12-22 16:00:00', endTime: '2026-12-22 17:30:00' }
      expect(transportCalls).toHaveLength(1)
      expect(transportCalls[0]?.query).toEqual({ ...mergedArgs, pageIndex: 1, pageSize: 100 })
      expect(store.readOperationExecutionArgs(ACTOR, runId, op.id)).toEqual(mergedArgs)
      const auditEvents = store.listAudits(ACTOR, runId)
      const toolAudit = auditEvents.find((event) => event.tool === TOOL)
      expect(toolAudit).toBeDefined()
      expect(toolAudit?.input?.value).toEqual(mergedArgs)
      expect(JSON.stringify(toolAudit?.input?.value)).not.toContain('pageIndex')

      const entries = store.listConversationEntriesInternalForActor(ACTOR, CONV, { limit: 200 }).entries
      const toolResult = entries.find((entry) => entry.kind === 'tool_result' && entry.operationId === op.id)
      if (toolResult?.kind !== 'tool_result') throw new Error('missing tool result')
      expect(toolResult.userSuppliedInputs).toMatchObject({
        via: 'lodestar_wait_form',
        truncated: false,
        fields: [{ path: 'endTime', value: '2026-12-22 17:30:00' }],
      })
      expect(JSON.stringify(toolResult.userSuppliedInputs)).not.toContain('pageIndex')
      expect(JSON.stringify(toolResult.userSuppliedInputs)).not.toContain('pageSize')
    } finally {
      await app.close()
      store.close()
    }
  })
})
