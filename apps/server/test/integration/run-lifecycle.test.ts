import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type RegisteredTool, type SessionEntry, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import type { RequestIdentity } from '../../src/identity.js'
import { createRunCoordinator, type CoordinatorBudgets, type RunCoordinator } from '../../src/run/coordinator/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../src/store/index.js'

const ACTOR = 'actor_a'
const T0 = '2026-12-18T00:00:00.000Z'
const SYSTEM_PROMPT = 'You are the scripted assistant.'
const MAX_CONTEXT_BYTES = 128_000
const CONVERSATION = 'conv_main'
const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'Test Actor', permissions: ['alarm:read'], allowR4: false },
  authorization: 'Bearer test',
}
const WRITE_IDENTITY: RequestIdentity = {
  actor: { ...IDENTITY.actor, permissions: ['alarm:read', 'alarm:write'] },
  authorization: IDENTITY.authorization,
}
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const
const TEST_MODEL: Model<Api> = {
  id: 'scripted-model',
  name: 'Scripted Model',
  api: 'test-api',
  provider: 'test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: MAX_CONTEXT_BYTES,
  maxTokens: 4096,
}
const READ_TOOL: RegisteredTool = {
  manifest: {
    name: 'alarm.query',
    kind: 'business.query',
    title: '查询报警',
    description: '按条件查询报警列表。',
    permissions: ['alarm:read'],
    riskLevel: 'R0',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: true },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'alarm.query', request: { type: 'http', method: 'POST', path: '/api/alert/data/list' } } as unknown as Binding,
}
const WRITE_TOOL: RegisteredTool = {
  manifest: {
    name: 'device.add',
    kind: 'device.command',
    title: '新增设备',
    description: '登记一台设备。',
    permissions: ['alarm:write'],
    riskLevel: 'R2',
    inputSchema: { type: 'object' },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true, logOutput: true },
  } as unknown as ToolManifest,
  binding: { tool: 'device.add', request: { type: 'http', method: 'POST', path: '/api/device/add' } } as unknown as Binding,
}

function registryWithRead(): ToolRegistry {
  return new ToolRegistry().register(READ_TOOL)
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

function tickingClock(startMs = Date.parse(T0)): () => string {
  let tick = 0
  return () => new Date(startMs + tick++ * 1000).toISOString()
}
function sequentialIds(): (prefix: string) => string {
  let counter = 0
  return (prefix) => `${prefix}_${counter++}`
}

interface TransportHarness {
  readonly transport: Transport
  readonly calls: unknown[]
}
function fakeTransport(data: unknown): TransportHarness {
  const calls: unknown[] = []
  return {
    calls,
    transport: {
      async request(request) {
        calls.push(request)
        return { status: 200, data }
      },
    },
  }
}

interface ScriptedStep {
  readonly kind: 'message'
  readonly content: readonly unknown[]
  readonly stopReason?: AssistantMessage['stopReason']
  readonly gate?: Promise<void>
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

function scriptedStream(steps: readonly ScriptedStep[]): { readonly streamFn: StreamFn; readonly contexts: Array<Record<string, unknown>> } {
  const contexts: Array<Record<string, unknown>> = []
  let index = 0
  const streamFn: StreamFn = (model, context) => {
    const callIndex = index
    index += 1
    contexts.push(JSON.parse(JSON.stringify(context)) as Record<string, unknown>)
    const step = steps[callIndex]
    const stream = createAssistantMessageEventStream()
    const emit = (): void => {
      if (step === undefined) {
        const message = assistantMessage(model, [], 'error')
        stream.push({ type: 'start', partial: message })
        stream.push({ type: 'error', reason: 'error', error: message })
        return
      }
      const stopReason = step.stopReason ?? 'stop'
      const message = assistantMessage(model, step.content as AssistantMessage['content'], stopReason)
      stream.push({ type: 'start', partial: message })
      if (stopReason === 'error' || stopReason === 'aborted') {
        stream.push({ type: 'error', reason: stopReason, error: message })
        return
      }
      stream.push({
        type: 'done',
        reason: stopReason === 'length' ? 'length' : stopReason === 'toolUse' ? 'toolUse' : 'stop',
        message,
      })
    }
    if (step?.gate !== undefined) void step.gate.then(emit)
    else emit()
    return stream
  }
  return { streamFn, contexts }
}

function recordingStore(store: RuntimeStore, written: SessionEntry[], batches: (readonly SessionEntry[])[]): RuntimeStore {
  return new Proxy(store, {
    get(target, prop) {
      if (prop === 'appendSessionEntry') {
        return (...args: Parameters<RuntimeStore['appendSessionEntry']>) => {
          const result = target.appendSessionEntry(...args)
          written.push(result.entry)
          return result
        }
      }
      if (prop === 'applyToolBatch') {
        return (...args: Parameters<RuntimeStore['applyToolBatch']>) => {
          const result = target.applyToolBatch(...args)
          batches.push(result.entries)
          for (const entry of result.entries) if (!written.some((candidate) => candidate.id === entry.id)) written.push(entry)
          return result
        }
      }
      if (prop === 'acceptRunSubmission') {
        return (...args: Parameters<RuntimeStore['acceptRunSubmission']>) => {
          const result = target.acceptRunSubmission(...args)
          if (!result.replayed) {
            const actorId = args[0].actorId
            const conversationId = result.submission.conversationId ?? `conv_local_${result.run.id}`
            const entry = target
              .listConversationEntriesInternalForActor(actorId, conversationId)
              .entries.find((candidate) => candidate.kind === 'user_input' && candidate.runId === result.run.id)
            if (entry !== undefined && !written.some((candidate) => candidate.id === entry.id)) written.push(entry)
          }
          return result
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}

interface HarnessOptions {
  readonly registry?: ToolRegistry
  readonly transport?: TransportHarness
  readonly budgets?: CoordinatorBudgets
}
function createHarness(prefix: string, script: ReturnType<typeof scriptedStream>, options: HarnessOptions = {}) {
  const raw = openRuntimeStore(tempDbPath(prefix))
  raw.createConversation(ACTOR, { id: CONVERSATION, title: 'Test conversation', createdAt: T0 })
  const written: SessionEntry[] = []
  const batches: (readonly SessionEntry[])[] = []
  const store = recordingStore(raw, written, batches)
  const registry = options.registry ?? registryWithRead()
  const transport = options.transport ?? fakeTransport({ code: 0, data: { items: [{ id: 'a1' }] } })
  const coordinator: RunCoordinator = createRunCoordinator({
    store,
    registry,
    createTransport: () => transport.transport,
    model: TEST_MODEL,
    streamFn: script.streamFn,
    systemPrompt: SYSTEM_PROMPT,
    maxContextBytes: MAX_CONTEXT_BYTES,
    now: tickingClock(),
    generateId: sequentialIds(),
    ...(options.budgets === undefined ? {} : { budgets: options.budgets }),
  })
  return { raw, store, written, coordinator, transportCalls: transport.calls, batches }
}

describe('run lifecycle', () => {
  it('commits one completed run for a plain question and round-trips every written entry', async () => {
    const script = scriptedStream([{ kind: 'message', content: [{ type: 'text', text: 'Hello from the scripted model.' }], stopReason: 'stop' }])
    const harness = createHarness('qa', script)
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'coord-1',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Hello?',
        runId: 'run_qa',
      })
      expect((await submitted.created).status).toBe('queued')
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal).toMatchObject({ status: 'completed', answer: 'Hello from the scripted model.' })
      const internal = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION)
      expect(internal.entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message'])
      expect(harness.written).toHaveLength(2)
      expect(internal.entries).toEqual(harness.written)
      expect(harness.raw.listOperations(ACTOR, 'run_qa')).toHaveLength(0)
      expect(harness.raw.listAudits(ACTOR, 'run_qa')).toHaveLength(0)
      const events = harness.raw.readRunEvents(ACTOR, 'run_qa').events
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
      expect(events[0]?.type).toBe('run.status')
      expect(events.at(-1)).toMatchObject({ type: 'run.finished', payload: { status: 'completed', answer: 'Hello from the scripted model.' } })
      expect(harness.raw.getRunSnapshot(ACTOR, 'run_qa').lastEventSeq).toBe(events.length)
    } finally {
      harness.raw.close()
    }
  })

  it('runs multiple tool rounds in one run, dispatches once and keeps hidden reasoning out of later model requests', async () => {
    const script = scriptedStream([
      {
        kind: 'message',
        content: [
          { type: 'thinking', thinking: 'hidden-chain-should-not-reach-model-request' },
          { type: 'text', text: 'Let me check the alarms.' },
          { type: 'toolCall', id: 'call_1', name: 'alarm.query', arguments: { q: 'smoke' } },
        ],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'Final answer from tool.' }], stopReason: 'stop' },
    ])
    const harness = createHarness('tools', script)
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'coord-2',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Check the smoke alarm.',
        runId: 'run_multi',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal).toMatchObject({ status: 'completed', answer: 'Final answer from tool.' })
      expect(harness.transportCalls).toHaveLength(1)
      const operations = harness.raw.listOperations(ACTOR, 'run_multi')
      expect(operations).toHaveLength(1)
      const operation = operations[0]!
      expect(operation).toMatchObject({ toolName: 'alarm.query', toolKind: 'business.query', riskLevel: 'R0', status: 'succeeded' })
      const canonicalToolCallId = operation.toolCallId
      expect(canonicalToolCallId).toMatch(/^tc_[A-Za-z0-9_-]+$/)
      if (operation.outcome?.kind === 'succeeded') {
        expect(operation.outcome).toMatchObject({ outbound: true })
        expect(operation.outcome.auditId).toBeDefined()
        expect(operation.outcome.result?.summary).toContain('a1')
      }
      const audits = harness.raw.listAudits(ACTOR, 'run_multi')
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({
        runId: 'run_multi',
        operationId: operation.id,
        inputVersion: 1,
        actorId: ACTOR,
        tool: 'alarm.query',
        outbound: true,
        ok: true,
        providerCallId: canonicalToolCallId,
      })
      const events = harness.raw.readRunEvents(ACTOR, 'run_multi').events
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
      expect(events.filter((event) => event.type === 'run.finished')).toMatchObject([{ payload: { status: 'completed', answer: 'Final answer from tool.' } }])
      const internal = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(internal.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      expect(harness.written).toEqual(internal)
      const publicPage = harness.raw.listConversationEntriesForActor(ACTOR, CONVERSATION, 0, 100)
      const publicJson = JSON.stringify(publicPage)
      for (const hidden of ['hidden-chain-should-not-reach-model-request', 'privateState', 'thinkingSignature', 'encrypted_content']) {
        expect(publicJson).not.toContain(hidden)
      }
      const publicAssistant = publicPage.entries.find((entry) => entry.kind === 'assistant_message')
      expect(publicAssistant).toBeDefined()
      expect(publicAssistant).not.toHaveProperty('privateState')
      expect(publicAssistant).not.toHaveProperty('attempt')
      const assistantCallEntry = internal[1]!
      if (assistantCallEntry.kind === 'assistant_message') {
        expect(assistantCallEntry.privateState?.reasoning).toBe('hidden-chain-should-not-reach-model-request')
        expect(assistantCallEntry.toolCalls[0]).toMatchObject({
          operationId: operation.id,
          toolCallId: canonicalToolCallId,
          toolName: 'alarm.query',
          toolKind: 'business.query',
          arguments: { q: 'smoke' },
        })
      }
      expect(internal[2]).toMatchObject({ kind: 'tool_result', operationId: operation.id, status: 'succeeded', isError: false })
      expect(JSON.stringify(internal[2])).toContain('a1')
      expect(script.contexts).toHaveLength(2)
      expect(JSON.stringify(script.contexts[1])).not.toContain('hidden-chain-should-not-reach-model-request')
    } finally {
      harness.raw.close()
    }
  })

  it('cancels an automatic batch racing dispatch, settles the operation as cancelled and never calls the transport', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_auto_cancel', name: 'alarm.query', arguments: { q: 'cancel-me' } }],
        stopReason: 'toolUse',
        gate,
      },
      { kind: 'message', content: [{ type: 'text', text: 'must not be requested' }], stopReason: 'stop' },
    ])
    const harness = createHarness('cancel-race', script)
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'coord-cancel-race',
        identity: IDENTITY,
        conversationId: CONVERSATION,
        text: 'Query then cancel.',
        runId: 'run_cancel_race',
      })
      for (let attempt = 0; attempt < 200 && script.contexts.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5))
      expect(script.contexts).toHaveLength(1)
      expect(harness.raw.requestCancel(ACTOR, 'run_cancel_race', T0).accepted).toBe(true)
      release()
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('cancelled')
      expect(script.contexts).toHaveLength(1)
      expect(harness.transportCalls).toHaveLength(0)
      const operations = harness.raw.listOperations(ACTOR, 'run_cancel_race')
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({ status: 'cancelled', outcome: { kind: 'cancelled', outbound: false } })
      const entries = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result'])
      const assistant = entries[1]!
      const toolResult = entries[2]!
      expect(harness.batches.some((batch) => batch.some((entry) => entry.id === assistant.id) && batch.some((entry) => entry.id === toolResult.id))).toBe(true)
      expect(toolResult).toMatchObject({ operationId: operations[0]!.id, status: 'cancelled', isError: true, code: 'RUN_CANCELLED', text: '已取消，未执行' })
      const events = harness.raw.readRunEvents(ACTOR, 'run_cancel_race').events
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1))
      expect(events.at(-1)).toMatchObject({ type: 'run.finished', payload: { status: 'cancelled' } })
    } finally {
      await harness.coordinator.close()
      harness.raw.close()
    }
  })

  it('rejects an invalid model batch without operations and redacts secret sibling arguments everywhere it is observed', async () => {
    const CANARY = 'VALIDATION_SECRET_CANARY_9f7e'
    const secretTool: RegisteredTool = {
      manifest: {
        name: 'device.enroll',
        kind: 'device.command',
        title: '登记设备',
        description: '登记设备并写入凭证。',
        permissions: ['alarm:write'],
        riskLevel: 'R2',
        inputSchema: {
          type: 'object',
          properties: { sn: { type: 'string' }, unlockCode: { type: 'string', secret: true }, note: { type: 'string' } },
          required: ['sn', 'unlockCode'],
          additionalProperties: false,
        },
        executionPlane: 'backend',
        granularity: 'C2',
        timeoutMs: 1000,
        retry: { maxAttempts: 0 },
        audit: { logInput: true, logOutput: true },
      } as unknown as ToolManifest,
      binding: { tool: 'device.enroll', request: { type: 'http', method: 'POST', path: '/api/device/enroll' } } as unknown as Binding,
      validateInput: (value) => {
        const args = (value ?? {}) as Record<string, unknown>
        if (typeof args.sn !== 'string') return { ok: false, errors: [{ path: 'sn', message: 'sn must be a string', keyword: 'type' }], missing: [] }
        return { ok: true }
      },
    }
    const script = scriptedStream([
      {
        kind: 'message',
        content: [
          { type: 'text', text: '登记并修好参数。' },
          { type: 'toolCall', id: 'call_invalid_secret', name: 'device.enroll', arguments: { sn: 123, unlockCode: CANARY, note: 'keep sibling' } },
        ],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: '已自纠。' }], stopReason: 'stop' },
    ])
    const harness = createHarness('invalid-secret', script, { registry: new ToolRegistry().register(secretTool) })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'coord-invalid-secret',
        identity: WRITE_IDENTITY,
        conversationId: CONVERSATION,
        text: '登记设备。',
        runId: 'run_invalid_secret',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal).toMatchObject({ status: 'completed', answer: '已自纠。' })
      expect(harness.raw.listOperations(ACTOR, 'run_invalid_secret')).toHaveLength(0)
      expect(harness.transportCalls).toHaveLength(0)
      const entries = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input', 'assistant_message', 'tool_result', 'assistant_message'])
      const assistant = entries[1] as Extract<SessionEntry, { kind: 'assistant_message' }>
      expect(assistant.toolCalls[0]?.arguments).toMatchObject({ unlockCode: '***', note: 'keep sibling' })
      expect(entries[2]).toMatchObject({ status: 'failed', isError: true, code: 'INVALID_ARGUMENT' })
      expect(JSON.stringify(entries)).not.toContain(CANARY)
      expect(JSON.stringify(harness.written)).not.toContain(CANARY)
      expect(JSON.stringify(harness.raw.readRunEvents(ACTOR, 'run_invalid_secret').events)).not.toContain(CANARY)
      expect(JSON.stringify(script.contexts)).not.toContain(CANARY)
      expect(JSON.stringify(script.contexts[1])).toContain('keep sibling')
    } finally {
      await harness.coordinator.close()
      harness.raw.close()
    }
  })

  it('fails an auto write with OPERATION_OUTCOME_UNKNOWN without partial entries and keeps the conversation usable', async () => {
    const calls: unknown[] = []
    const failingTransport: TransportHarness = {
      calls,
      transport: {
        async request(request) {
          calls.push(request)
          throw new Error('socket hang up')
        },
      },
    }
    const script = scriptedStream([
      {
        kind: 'message',
        content: [{ type: 'toolCall', id: 'call_unknown_write', name: 'device.add', arguments: { sn: 'SN-UNKNOWN' } }],
        stopReason: 'toolUse',
      },
      { kind: 'message', content: [{ type: 'text', text: 'Second run after unknown outcome.' }], stopReason: 'stop' },
    ])
    const harness = createHarness('auto-unknown', script, { registry: new ToolRegistry().register(WRITE_TOOL), transport: failingTransport })
    try {
      const submitted = harness.coordinator.submit({
        idempotencyKey: 'coord-unknown',
        identity: WRITE_IDENTITY,
        conversationId: CONVERSATION,
        text: 'Write once with a broken connection.',
        runId: 'run_unknown',
      })
      const terminal = await submitted.completed
      await harness.coordinator.drain()
      expect(terminal.status).toBe('failed')
      expect(terminal.failure).toEqual({
        code: 'OPERATION_OUTCOME_UNKNOWN',
        message: 'unresolved unknown operation outcome blocks completion',
        retryable: false,
      })
      expect(calls).toHaveLength(1)
      const operations = harness.raw.listOperations(ACTOR, 'run_unknown')
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({ status: 'unknown', outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })
      expect(harness.raw.listAudits(ACTOR, 'run_unknown')[0]).toMatchObject({ outbound: true, ok: false })
      const entries = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(entries.map((entry) => entry.kind)).toEqual(['user_input'])
      expect(entries).toEqual(harness.written)
      const next = harness.coordinator.submit({
        idempotencyKey: 'coord-after-unknown',
        identity: WRITE_IDENTITY,
        conversationId: CONVERSATION,
        text: 'Continue after unknown outcome.',
        runId: 'run_after_unknown',
      })
      const nextTerminal = await next.completed
      await harness.coordinator.drain()
      expect(nextTerminal).toMatchObject({ status: 'completed', answer: 'Second run after unknown outcome.' })
      const after = harness.raw.listConversationEntriesInternalForActor(ACTOR, CONVERSATION).entries
      expect(after.map((entry) => entry.kind)).toEqual(['user_input', 'user_input', 'assistant_message'])
      expect(after).toEqual(harness.written)
      expect(calls).toHaveLength(1)
    } finally {
      await harness.coordinator.close()
      harness.raw.close()
    }
  })
})
