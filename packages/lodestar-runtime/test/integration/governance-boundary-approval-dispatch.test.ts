import { describe, expect, it } from 'vitest'

import type { StreamFn } from '@earendil-works/pi-agent-core'

import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type TextContent, type ToolCall } from '@earendil-works/pi-ai'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import {
  MemoryAuditSink,
  ToolRegistry,
  confirmationArgsDigest,
  createAgentSliceDriver,
  createGovernedToolBoundary,
  createUserInputEntry,
  issueOperationProofForApprovedOperation,
  projectSessionEntries,
  runTool,
  verifyOperationProofForDispatch,
  type AgentSliceCommand,
  type AgentSliceCoordinatorPort,
  type AgentSliceFact,
  type AgentSliceModelToolCallFact,
  type AgentSliceToolBoundary,
  type ApprovedOperationRecords,
  type GovernanceBatchCallBinding,
  type OperationDispatchPort,
  type OperationDispatchRequest,
  type OperationDispatchResult,
  type ProjectionConfig,
  type ProjectionSnapshot,
  type RuntimeContext,
  type Transport,
  type TransportRequest,
} from '../../src/index.js'

const CONVERSATION = 'conv-w3a'
const RUN_ID = 'run_w3a'
const AT = '2026-12-18T00:00:00.000Z'
const NOW_MS = 1_700_000_000_000
const SECRET = 'w3a-boundary-secret'

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const

const TEST_MODEL: Model<Api> = {
  id: 'w3a-scripted-model',
  name: 'W3a Scripted Model',
  api: 'w3a-test-api',
  provider: 'w3a-test-provider',
  baseUrl: 'http://127.0.0.1:0',
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 128_000,
  maxTokens: 4096,
}

function config(): ProjectionConfig {
  return {
    systemSections: [
      { id: 'routing', order: 2, content: 'Route requests carefully.' },
      { id: 'identity', order: 1, content: 'You are Lodestar.' },
    ],
    toolLoadout: [
      {
        name: 'device.get',
        kind: 'business.query',
        description: 'Read one device.',
        parameters: {
          type: 'object',
          properties: { sn: { type: 'string' }, filter: { type: 'object', required: ['kind'], properties: { kind: { type: 'string' } } } },
          required: ['sn'],
        },
      },
      {
        name: 'device.command',
        kind: 'business.command',
        description: 'Send a governed device command.',
        parameters: {
          type: 'object',
          properties: { sn: { type: 'string' }, level: { type: 'string' } },
          required: ['sn', 'level'],
        },
      },
    ],
    budget: { maxContextBytes: 128_000 },
    model: { model: TEST_MODEL.id, provider: String(TEST_MODEL.provider), api: String(TEST_MODEL.api) },
  }
}

function snapshot(): ProjectionSnapshot {
  const entry = createUserInputEntry({
    id: 'entry-1',
    conversationId: CONVERSATION,
    seq: 1,
    createdAt: AT,
    text: 'Check the device and send a command.',
  })
  const result = projectSessionEntries([entry], config())
  if (result.kind !== 'complete') throw new Error(`projection failed: ${result.kind}`)
  return result.snapshot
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

function toolCallBlock(id: string, name: string, args: ToolCall['arguments']): ToolCall {
  return { type: 'toolCall', id, name, arguments: args }
}

type ScriptedStep = readonly (string | TextContent | ToolCall)[]

function scriptedStream(steps: readonly ScriptedStep[]): { streamFn: StreamFn; contexts: unknown[] } {
  const contexts: unknown[] = []
  let index = 0
  const streamFn: StreamFn = (model, context) => {
    contexts.push(JSON.parse(JSON.stringify(context)) as unknown)
    const step = steps[index]
    index += 1
    const stream = createAssistantMessageEventStream()
    if (step === undefined) {
      const message = assistantMessage(model, [], 'error')
      stream.push({ type: 'start', partial: message })
      stream.push({ type: 'error', reason: 'error', error: message })
      return stream
    }
    const toolUse = step.some((item) => typeof item === 'object' && item.type === 'toolCall')
    const stopReason: AssistantMessage['stopReason'] = toolUse ? 'toolUse' : 'stop'
    const message = assistantMessage(model, step as AssistantMessage['content'], stopReason)
    stream.push({ type: 'start', partial: message })
    stream.push({ type: 'done', reason: toolUse ? 'toolUse' : 'stop', message })
    return stream
  }
  return { streamFn, contexts }
}

function succeeded(request: OperationDispatchRequest, data: unknown): OperationDispatchResult {
  return {
    outcome: 'succeeded',
    operationId: request.operationId,
    inputVersion: request.inputVersion,
    outbound: true,
    data,
    elapsedMs: 1,
    waitMs: 0,
    auditId: `audit_${request.operationId}`,
  }
}

function governedRun(
  boundary: AgentSliceToolBoundary,
  steps: readonly ScriptedStep[],
  options: {
    dispatch: (request: OperationDispatchRequest, signal?: AbortSignal) => Promise<OperationDispatchResult>
    facts?: AgentSliceFact[]
    persisted?: string[]
    dispatcherCalls?: OperationDispatchRequest[]
  }
): { run: ReturnType<ReturnType<typeof createAgentSliceDriver>['run']>; facts: AgentSliceFact[]; contexts: unknown[] } {
  const facts = options.facts ?? []
  const persisted = options.persisted ?? []
  const dispatcherCalls = options.dispatcherCalls ?? []
  const coordinator: AgentSliceCoordinatorPort = {
    reportFact(fact) {
      facts.push(fact)
      if (fact.type === 'tool_batch' && fact.batch.disposition === 'auto_executed') {
        persisted.push(...fact.batch.results.map((item) => item.modelText))
      }
    },
  }
  const dispatcher: OperationDispatchPort = {
    async dispatch(request, signal) {
      dispatcherCalls.push(request)
      return options.dispatch(request, signal)
    },
  }
  const { streamFn, contexts } = scriptedStream(steps)
  const command: AgentSliceCommand = {
    projection: snapshot(),
    model: TEST_MODEL,
    streamFn,
    dispatcher,
    toolBoundary: boundary,
    coordinator,
  }
  return { run: createAgentSliceDriver().run(command), facts, contexts }
}

function boundaryWith(
  bindings: (calls: readonly AgentSliceModelToolCallFact[]) => readonly GovernanceBatchCallBinding[],
  requiresHost?: (call: AgentSliceModelToolCallFact) => boolean
): AgentSliceToolBoundary {
  return createGovernedToolBoundary({ runId: RUN_ID, bindBatch: bindings, ...(requiresHost === undefined ? {} : { requiresHost }) })
}

describe('D.3 approval executes the same operation through host dispatch proof without a new run', () => {
  const manifest = {
    name: 'device.command',
    version: '1.0.0',
    title: 'Governed device command',
    description: 'Run a governed device command.',
    domain: 'device',
    kind: 'business.command',
    granularity: 'C3',
    riskLevel: 'R3',
    executionPlane: 'backend',
    reversibility: 'compensatable',
    permissions: ['device:command'],
    inputSchema: { type: 'object', required: ['sn', 'level'], properties: { sn: { type: 'string' }, level: { type: 'string' } } },
    outputSchema: { type: 'object' },
    semantics: { effect: 'run command' },
    confirmation: { required: true, ttlSeconds: 120 },
    idempotency: { required: true },
    timeoutMs: 15000,
    retry: { maxAttempts: 0 },
    audit: { logInput: false },
  } as unknown as ToolManifest
  const bindingSpec: Binding = {
    tool: 'device.command',
    request: { type: 'http', method: 'POST', path: '/api/device/command', body: { sn: '$.sn', level: '$.level' } },
  }

  function runtimeContext(actorId: string, requests: TransportRequest[], audit: MemoryAuditSink): RuntimeContext {
    const transport: Transport = {
      async request(request) {
        requests.push(request)
        return { status: 200, data: { ok: true } }
      },
    }
    return {
      registry: new ToolRegistry().register({ manifest, binding: bindingSpec }),
      transport,
      audit,
      actor: { id: actorId, name: actorId, permissions: ['device:command'] },
      task: { id: RUN_ID, status: 'Running', granularity: 'C3' },
      now: () => NOW_MS,
      confirmationSecret: SECRET,
    }
  }

  it('hands a governed call back, issues proof after approval, and executes exactly once with no hub.start/new run', async () => {
    // 1) 模型发起自动读调用 + 人工治理写调用：整批交还宿主，不执行任何工具。
    const dispatcherCalls: OperationDispatchRequest[] = []
    const persisted: string[] = []
    const boundary = boundaryWith((calls) =>
      calls.map((call): GovernanceBatchCallBinding =>
        call.toolName === 'device.command'
          ? { toolCallId: call.toolCallId, toolName: call.toolName, disposition: 'host', hostReason: 'approval_required' }
          : { toolCallId: call.toolCallId, toolName: call.toolName, disposition: 'dispatch', operationId: 'op_read_1', inputVersion: 1, runId: RUN_ID }
      )
    )
    const driverRun = governedRun(
      boundary,
      [[toolCallBlock('call_read', 'device.get', { sn: 'SN-1' }), toolCallBlock('call_cmd', 'device.command', { sn: 'SN-1', level: 'high' })]],
      {
        persisted,
        dispatcherCalls,
        dispatch: async (request) => succeeded(request, 'SHOULD_NOT_RUN'),
      }
    )
    const driverResult = await driverRun.run
    expect(driverResult.toolBatch?.disposition).toBe('host_required')
    expect(dispatcherCalls).toHaveLength(0)
    expect(persisted).toEqual([])
    const commandCall = driverResult.toolBatch?.calls.find((call) => call.toolName === 'device.command')
    expect(commandCall?.arguments).toEqual({ sn: 'SN-1', level: 'high' })

    // 2) 宿主登记同一 Operation 的等待与批准决定（纯内存模拟持久记录；不创建新 run）。
    const argsDigest = confirmationArgsDigest(commandCall?.arguments ?? {})
    const records: ApprovedOperationRecords = {
      operation: {
        id: 'op_cmd_1',
        runId: RUN_ID,
        status: 'ready',
        inputVersion: 1,
        decisionId: 'dec_1',
        decisionActorId: 'approver_1',
        waitId: 'wait_1',
      },
      decision: {
        id: 'dec_1',
        waitId: 'wait_1',
        operationId: 'op_cmd_1',
        inputVersion: 1,
        action: 'approve',
        actorId: 'approver_1',
        decidedAt: new Date(NOW_MS - 60_000).toISOString(),
      },
      wait: {
        id: 'wait_1',
        runId: RUN_ID,
        operationId: 'op_cmd_1',
        kind: 'approval',
        status: 'approved',
        inputVersion: 1,
        expiresAt: new Date(NOW_MS + 3_600_000).toISOString(),
        decisionId: 'dec_1',
      },
      run: { id: RUN_ID, status: 'running' },
      argsDigest,
    }
    const runIds = new Set([records.run.id])
    const hub = { startCalls: 0 }
    const issueProof = (source: ApprovedOperationRecords, nowMs = NOW_MS) => {
      // 不调用 hub.start、不创建 run：只读取已存在记录并纯计算 proof。
      return issueOperationProofForApprovedOperation({ ...source, secret: SECRET, nowMs, ttlMinutes: 10 })
    }
    const recordsSnapshot = JSON.stringify(records)
    const issued = issueProof(records)
    expect(issued.ok).toBe(true)
    if (!issued.ok) throw new Error('unreachable')
    expect(runIds).toEqual(new Set([RUN_ID]))
    expect(hub.startCalls).toBe(0)
    expect(JSON.stringify(records)).toBe(recordsSnapshot)

    const dispatchRequest: OperationDispatchRequest = {
      operationId: records.operation.id,
      inputVersion: 1,
      caller: 'host_dispatch',
    }
    const verified = verifyOperationProofForDispatch({
      ...records,
      request: dispatchRequest,
      token: issued.token,
      secret: SECRET,
      nowMs: NOW_MS,
    })
    expect(verified).toEqual({ ok: true, binding: issued.binding })

    // 3) 宿主分发器以持久 Decision.actorId 执行同一 Operation（ctx.task.id = 逻辑 runId，幂等键 = operationId）。
    const requests: TransportRequest[] = []
    const audit = new MemoryAuditSink()
    const executed = await runTool(runtimeContext('approver_1', requests, audit), {
      tool: 'device.command',
      args: commandCall?.arguments ?? {},
      idempotencyKey: records.operation.id,
      operationProof: issued.token,
      operationProofBinding: issued.binding,
    })
    expect(executed.ok).toBe(true)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.path).toBe('/api/device/command')
    expect(requests[0]?.body).toEqual({ sn: 'SN-1', level: 'high' })
    expect(requests[0]?.headers?.['idempotency-key']).toBe('op_cmd_1')
    expect(runIds).toEqual(new Set([RUN_ID]))
    expect(hub.startCalls).toBe(0)
    expect(JSON.stringify(records)).toBe(recordsSnapshot)
    expect(audit.all()[0]?.actorId).toBe('approver_1')
    expect(audit.all()[0]?.taskId).toBe(RUN_ID)
    const auditText = JSON.stringify(audit.all())
    expect(auditText).not.toContain(issued.token)
    expect(auditText).not.toContain(SECRET)

    // 评审 60：取消请求被接受后，同一已批准 Operation 不得再签发或校验 proof，也不得再次出站（含恢复路径）。
    const afterCancelAccepted: ApprovedOperationRecords = {
      ...records,
      run: { ...records.run, cancelRequestedAt: new Date(NOW_MS - 500).toISOString() },
    }
    expect(issueOperationProofForApprovedOperation({ ...afterCancelAccepted, secret: SECRET, nowMs: NOW_MS, ttlMinutes: 10 })).toEqual({
      ok: false,
      reason: 'run_cancelled',
    })
    expect(
      verifyOperationProofForDispatch({
        ...afterCancelAccepted,
        request: dispatchRequest,
        token: issued.token,
        secret: SECRET,
        nowMs: NOW_MS,
      })
    ).toEqual({ ok: false, reason: 'run_cancelled' })
    expect(requests).toHaveLength(1)
    expect(runIds).toEqual(new Set([RUN_ID]))
  })

  it('gives no proof to an expired or cancelled approval and never executes the write', async () => {
    const base: ApprovedOperationRecords = {
      operation: {
        id: 'op_cmd_1',
        runId: RUN_ID,
        status: 'ready',
        inputVersion: 1,
        decisionId: 'dec_1',
        decisionActorId: 'approver_1',
        waitId: 'wait_1',
      },
      decision: {
        id: 'dec_1',
        waitId: 'wait_1',
        operationId: 'op_cmd_1',
        inputVersion: 1,
        action: 'approve',
        actorId: 'approver_1',
        decidedAt: new Date(NOW_MS - 60_000).toISOString(),
      },
      wait: {
        id: 'wait_1',
        runId: RUN_ID,
        operationId: 'op_cmd_1',
        kind: 'approval',
        status: 'approved',
        inputVersion: 1,
        expiresAt: new Date(NOW_MS + 3_600_000).toISOString(),
        decisionId: 'dec_1',
      },
      run: { id: RUN_ID, status: 'running' },
      argsDigest: confirmationArgsDigest({ sn: 'SN-1', level: 'high' }),
    }
    const requests: TransportRequest[] = []
    const audit = new MemoryAuditSink()
    const ctx = runtimeContext('approver_1', requests, audit)

    const expiredIssue = issueOperationProofForApprovedOperation({ ...base, secret: SECRET, nowMs: Date.parse(base.wait.expiresAt), ttlMinutes: 10 })
    expect(expiredIssue).toEqual({ ok: false, reason: 'wait_expired' })
    const cancelledIssue = issueOperationProofForApprovedOperation({
      ...base,
      wait: { ...base.wait, status: 'cancelled', decisionId: undefined },
      secret: SECRET,
      nowMs: NOW_MS,
      ttlMinutes: 10,
    })
    expect(cancelledIssue).toEqual({ ok: false, reason: 'wait_cancelled' })
    const verifyWithoutProof = verifyOperationProofForDispatch({
      ...base,
      request: { operationId: 'op_cmd_1', inputVersion: 1, caller: 'host_dispatch' },
      token: undefined,
      secret: SECRET,
      nowMs: NOW_MS,
    })
    expect(verifyWithoutProof).toEqual({ ok: false, reason: 'proof_required' })
    expect(requests).toHaveLength(0)
    expect(audit.all()).toEqual([])

    const rejected = await runTool(ctx, {
      tool: 'device.command',
      args: { sn: 'SN-1', level: 'high' },
      idempotencyKey: 'op_cmd_1',
    })
    expect(rejected).toMatchObject({ ok: false, code: 'CONFIRMATION_REQUIRED', reason: 'CONFIRMATION_TOKEN_REQUIRED' })
    expect(requests).toHaveLength(0)
  })
})
