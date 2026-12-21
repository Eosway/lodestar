// 由 runtime-waits.test.ts 按 waits 场景拆分（Phase 2E：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序/超时未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type InputValidator, type RegisteredTool, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import { createRuntimeOperationDispatcher, createStepBudget } from '../../../src/run/coordinator/index.js'
import { openRuntimeStore } from '../../../src/store/index.js'

const ACTOR = 'actor_w3b'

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

const IDENTITY = { actor: { id: ACTOR, name: 'W3B Actor', permissions: ['alarm:read', 'alarm:write'], allowR4: false }, authorization: 'Bearer w3b' }

describe('W3b waits: approval, input, cancellation and expiry', () => {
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
})
