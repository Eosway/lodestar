// 由 runtime-coordinator.test.ts 按 coordinator 场景拆分（Phase 2C：仅移动代码块与路径；断言/it 标题/测试逻辑/清理时序未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, type RegisteredTool, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'
import type { RequestIdentity } from '../../../src/identity.js'
import { createStepBudget, RuntimeOperationDispatcher, type OperationDispatchObservation } from '../../../src/run/coordinator/index.js'
import { openRuntimeStore, type RuntimeStore } from '../../../src/store/index.js'

const ACTOR = 'actor_w2b'

const T0 = '2026-12-18T00:00:00.000Z'

const IDENTITY: RequestIdentity = {
  actor: { id: ACTOR, name: 'W2B Actor', permissions: ['alarm:read'], allowR4: false },
  authorization: 'Bearer w2b-test',
}

const READ_TOOL: RegisteredTool = {
  manifest: {
    name: 'alarm.query',
    kind: 'business.query',
    title: '查询报警',
    description: '按条件查询报警列表。',
    permissions: ['alarm:read'],
    riskLevel: 'R0',
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string' } },
      additionalProperties: true,
    },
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

interface TransportHarness {
  readonly transport: Transport
  readonly calls: unknown[]
}

function fakeTransport(data: unknown): TransportHarness {
  const calls: unknown[] = []
  const transport: Transport = {
    async request(request) {
      calls.push(request)
      return { status: 200, data }
    },
  }
  return { transport, calls }
}

describe('W2b dispatcher: E4 strategy mapping and ordinary classification', () => {
  function makeOperation(store: RuntimeStore, runId: string, opId: string): void {
    store.createRun(ACTOR, { id: runId, createdAt: T0 })
    store.createOperation(ACTOR, {
      id: opId,
      runId,
      toolName: 'alarm.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'ready',
      argsRaw: { q: 'smoke' },
      createdAt: T0,
    })
  }

  it('maps only a running run to the Running adapter status and never calls runTool for a non-running run', async () => {
    const path = tempDbPath('w2b-e4')
    const store = openRuntimeStore(path)
    try {
      makeOperation(store, 'run_e4_queued', 'op_e4_queued')
      const transport = fakeTransport({ code: 0, data: { items: [{ id: 'a1' }] } })
      const observed: OperationDispatchObservation[] = []
      const makeDispatcher = (runId: string): RuntimeOperationDispatcher =>
        new RuntimeOperationDispatcher({
          store,
          actorId: ACTOR,
          identity: IDENTITY,
          runId,
          registry: registryWithRead(),
          transport: transport.transport,
          steps: createStepBudget(),
          newId: (prefix) => `${prefix}_e4`,
          clock: tickingClock(),
          onContext: (context) => observed.push(context),
        })

      const queuedResult = await makeDispatcher('run_e4_queued').dispatch({
        operationId: 'op_e4_queued',
        inputVersion: 1,
        caller: 'host_dispatch',
        toolCallId: 'call_e4_queued',
      })
      expect(queuedResult.outcome).toBe('not_dispatched')
      if (queuedResult.outcome === 'not_dispatched') {
        expect(queuedResult.outbound).toBe(false)
        expect(queuedResult.reason).toBe('NOT_ELIGIBLE')
      }
      expect(transport.calls).toHaveLength(0)
      expect(observed).toHaveLength(0)
      expect(store.getOperation(ACTOR, 'run_e4_queued', 'op_e4_queued').status).toBe('ready')

      // 终态 run 同样不得进入 runTool。
      makeOperation(store, 'run_e4_done', 'op_e4_done')
      store.updateRunStatus(ACTOR, 'run_e4_done', { status: 'cancelled', at: T0 })
      const doneResult = await makeDispatcher('run_e4_done').dispatch({
        operationId: 'op_e4_done',
        inputVersion: 1,
        caller: 'host_dispatch',
      })
      expect(doneResult.outcome).toBe('not_dispatched')
      expect(transport.calls).toHaveLength(0)
      expect(observed).toHaveLength(0)
      expect(store.getOperation(ACTOR, 'run_e4_done', 'op_e4_done').status).toBe('ready')

      // 只有 running → Running：任务适配入参是 Running，且不回写 run.status。
      makeOperation(store, 'run_e4_running', 'op_e4_running')
      store.updateRunStatus(ACTOR, 'run_e4_running', { status: 'running', at: T0 })
      const runningResult = await makeDispatcher('run_e4_running').dispatch({
        operationId: 'op_e4_running',
        inputVersion: 1,
        caller: 'host_dispatch',
        toolCallId: 'call_e4_running',
      })
      expect(runningResult.outcome).toBe('succeeded')
      expect(transport.calls).toHaveLength(1)
      expect(observed).toHaveLength(1)
      expect(observed[0]).toEqual({
        runId: 'run_e4_running',
        operationId: 'op_e4_running',
        toolName: 'alarm.query',
        actorId: ACTOR,
      })
      expect(observed[0]).not.toHaveProperty('confirmationSecret')
      expect(observed[0]).not.toHaveProperty('actor')
      expect(observed[0]).not.toHaveProperty('task')
      expect(store.getRun(ACTOR, 'run_e4_running').status).toBe('running')
      expect(store.getOperation(ACTOR, 'run_e4_running', 'op_e4_running').status).toBe('succeeded')
    } finally {
      store.close()
    }
  })

  it('does not dispatch a stale inputVersion or an already claimed operation', async () => {
    const path = tempDbPath('w2b-e4-cas')
    const store = openRuntimeStore(path)
    try {
      makeOperation(store, 'run_e4_cas', 'op_e4_cas')
      store.updateRunStatus(ACTOR, 'run_e4_cas', { status: 'running', at: T0 })
      const transport = fakeTransport({ code: 0, data: {} })
      const dispatcher = new RuntimeOperationDispatcher({
        store,
        actorId: ACTOR,
        identity: IDENTITY,
        runId: 'run_e4_cas',
        registry: registryWithRead(),
        transport: transport.transport,
        steps: createStepBudget(),
        newId: (prefix) => `${prefix}_cas`,
        clock: tickingClock(),
      })
      const stale = await dispatcher.dispatch({ operationId: 'op_e4_cas', inputVersion: 2, caller: 'host_dispatch' })
      expect(stale.outcome).toBe('not_dispatched')
      if (stale.outcome === 'not_dispatched') expect(stale.reason).toBe('INPUT_VERSION_MISMATCH')
      expect(transport.calls).toHaveLength(0)
      expect(store.getOperation(ACTOR, 'run_e4_cas', 'op_e4_cas').status).toBe('ready')

      store.claimOperation(ACTOR, 'run_e4_cas', 'op_e4_cas', T0)
      const claimed = await dispatcher.dispatch({ operationId: 'op_e4_cas', inputVersion: 1, caller: 'host_dispatch' })
      expect(claimed.outcome).toBe('not_dispatched')
      if (claimed.outcome === 'not_dispatched') expect(claimed.reason).toBe('NOT_ELIGIBLE')
      expect(transport.calls).toHaveLength(0)
    } finally {
      store.close()
    }
  })
})
