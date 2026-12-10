import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import { ToolRegistry, runTool, type RuntimeContext, type Transport, type TransportRequest } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import { RunHub } from '../src/run/index.js'
import { createItemsRecorder, MemoryRunStore, SqliteRunStore, type RunStore } from '../src/store/index.js'
import { RunStoreAuditSink } from '../src/store-audit.js'

const owner = { id: 'u1', name: 'alice' }

const manifest = {
  name: 'alarm.audited',
  version: '1.0.0',
  title: '查一条告警',
  description: '查一条告警。',
  domain: 'alarm',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['alarm:read'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  timeoutMs: 10_000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false, logOutput: false },
} as unknown as ToolManifest

const binding: Binding = { tool: 'alarm.audited', request: { type: 'http', method: 'GET', path: '/api/alarm' } }

/** 第一次出站成功、第二次 404：制造「一条成功 + 一条失败」，两条都该落 id。 */
function transportOf(): Transport {
  let calls = 0
  return {
    async request(_request: TransportRequest) {
      calls += 1
      return calls === 1 ? { status: 200, data: { code: 0 } } : { status: 404, data: { code: 404 } }
    },
  }
}

/**
 * 跑一次带两次工具调用的 run。顺序与 pi 那条通道一致：`tool.start` 先带着 provider 的 id 发出去，
 * 随后 `runTool` 用**同一个 id** 执行。
 */
async function runTwoCalls(store: RunStore, ids: readonly string[]): Promise<void> {
  const runId = 'run-1'
  const hub = new RunHub({ store })
  const registry = new ToolRegistry().register({ manifest, binding })
  // 审计行按步号回查 id——源头是 `ToolCallRecorder` 在调用执行前记下的那一个，
  // 这正是 compose 的接线方式（不再去事件流里数第 N 条 `tool.start`）。
  const items = createItemsRecorder({ store })
  for (const toolCallId of ids) items.toolCall(runId).recordToolCall(toolCallId, 'alarm.audited', '{"device":"dev-1"}')
  const sink = new RunStoreAuditSink(store, { toolCallIdOf: (runId, stepIndex) => items.toolCallIdOf(runId, stepIndex) })

  let counter = 0
  const context: RuntimeContext = {
    registry,
    transport: transportOf(),
    audit: sink,
    actor: { id: 'u1', name: 'alice', permissions: ['alarm:read'] },
    task: { id: 'run-1', status: 'Running', granularity: 'C1' },
    now: () => 1000,
    steps: { next: () => (counter += 1) },
  }

  let seq = 0
  const task = async (_input: string, emit: (envelope: SseEnvelope) => void): Promise<void> => {
    for (const toolCallId of ids) {
      const send = (type: SseEnvelope['type'], payload: Record<string, unknown>): void => {
        seq += 1
        emit({ v: 1, runId: 'run-1', seq, type, at: new Date().toISOString(), payload } as SseEnvelope)
      }

      send('tool.start', { toolCallId, toolName: 'alarm.audited' })
      const result = await runTool(context, { tool: 'alarm.audited', args: { device: 'dev-1' }, toolCallId })
      send('tool.end', { toolCallId, toolName: 'alarm.audited', ok: result.ok })
    }
  }

  await hub.start('run-1', '查报警', owner, task as never)
  // hub 的 task 是即发即忘：`start()` 只保证已受理，收口要等库里的状态落定。
  await waitForSettled(store, 'run-1')
}

/** 库里这条 run 的事件流中所有 `tool.start` 的 `toolCallId`，按出现次序。 */
async function startIds(store: RunStore, runId = 'run-1'): Promise<string[]> {
  const events = await store.events(runId)
  return events.filter((record) => record.type === 'tool.start').map((record) => (record.payload as { toolCallId?: string }).toolCallId ?? '')
}

/** 等到这份 run 落进任意终态（最多 2 秒）。 */
async function waitForSettled(store: RunStore, runId: string): Promise<void> {
  const terminal = ['Completed', 'Failed', 'Cancelled', 'Expired']
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const run = await store.get(runId)
    if (run !== undefined && terminal.includes(run.status)) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`run ${runId} 没有在 2 秒内收口`)
}

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('provider call id lands in tool_invocations', () => {
  it('判据 1/2: every row carries the id the SSE emitted, and the failed call carries it too', async () => {
    const store = new MemoryRunStore()
    await runTwoCalls(store, ['call-alpha', 'call-beta'])

    const emitted = await startIds(store)
    expect(emitted).toEqual(['call-alpha', 'call-beta'])

    const rows = await store.toolInvocations('run-1')
    expect(rows).toHaveLength(2)

    // 库按 (created_at, id) 排序，同一毫秒内 id 是字典序——不是调用次序，所以按 stepIndex 排回来。
    const byStep = [...rows].sort((left, right) => left.stepIndex - right.stepIndex)
    // 逐字对照：行里的 id 必须**就是**同一 run 事件流里那一次 `tool.start` 的 id，不是另造的。
    expect(byStep.map((row) => row.providerCallId)).toEqual(emitted)

    expect(byStep[0]?.ok).toBe(true)
    expect(byStep[1]?.ok).toBe(false)
    // 失败那次同样带 id：回放里失败的调用也要能配对。
    expect(byStep[1]?.providerCallId).toBe('call-beta')
  })

  it('判据 4: the memory store and the sqlite store give the same record shape', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b39-'))
    tempDirs.push(dir)

    const sqlite = new SqliteRunStore(join(dir, 'runs.db'))
    try {
      await runTwoCalls(sqlite, ['call-1', 'call-2'])
      const fromSqlite = await sqlite.toolInvocations('run-1')

      expect(
        fromSqlite
          .map((row) => ({ step: row.stepIndex, tool: row.tool, ok: row.ok, providerCallId: row.providerCallId }))
          .sort((left, right) => left.step - right.step)
      ).toEqual([
        { step: 1, tool: 'alarm.audited', ok: true, providerCallId: 'call-1' },
        { step: 2, tool: 'alarm.audited', ok: false, providerCallId: 'call-2' },
      ])
    } finally {
      sqlite.close()
    }
  })

  it('判据 3: an old database gets the column added, and its old rows read back as undefined', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b39-old-'))
    tempDirs.push(dir)
    const path = join(dir, 'old.db')

    // 先用当前代码建一个正常的库，再把新列 DROP 掉——这就是「上线前的那个库」。
    const fresh = new SqliteRunStore(path)
    try {
      await fresh.create({ id: 'run-old', actorId: 'u1', status: 'Completed', createdAt: '2026-01-01T00:00:00.000Z' })
      await fresh.appendToolInvocation({
        id: 'audit-old',
        runId: 'run-old',
        stepIndex: 1,
        tool: 'alarm.audited',
        argsHash: 'abcd1234',
        ok: true,
        elapsedMs: 5,
        createdAt: '2026-01-01T00:00:01.000Z',
      })
    } finally {
      fresh.close()
    }
    const raw = new DatabaseSync(path)
    raw.exec('ALTER TABLE tool_invocations DROP COLUMN provider_call_id')
    raw.close()

    // 重新打开：迁移补列，旧行不回填、不伪造。
    const store = new SqliteRunStore(path)
    try {
      const rows = await store.toolInvocations('run-old')
      expect(rows).toHaveLength(1)
      expect(rows[0]?.providerCallId).toBeUndefined()
      expect(rows[0]?.tool).toBe('alarm.audited')
      // `/runs/:id` 读的就是这两条：run 本体与调用分页，两边都不该因为补列而抛错。
      expect((await store.get('run-old'))?.status).toBe('Completed')
      expect((await store.invocationsPage('run-old')).total).toBe(1)
    } finally {
      store.close()
    }

    const reopen = new DatabaseSync(path)
    const columns = (reopen.prepare('PRAGMA table_info(tool_invocations)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
    reopen.close()
    expect(columns).toContain('provider_call_id')
  })

  it('判据 5: storing the id adds nothing to the tool events', async () => {
    const store = new MemoryRunStore()
    await runTwoCalls(store, ['call-alpha', 'call-beta'])

    const events = await store.events('run-1')
    const start = events.find((record) => record.type === 'tool.start')
    expect(Object.keys((start?.payload ?? {}) as Record<string, unknown>).sort()).toEqual(['toolCallId', 'toolName'])

    // `tool.end` 同理：正文走的是另一条通道（`tool_invocations.model_visible_*`），**不许**借这个载荷搭车。
    // 若有人给 `ToolEndPayload` 加 `resultText`，这行断言先红——这就是 M4 的咬合点。
    const ends = events.filter((record) => record.type === 'tool.end')
    expect(ends).toHaveLength(2)
    for (const end of ends) {
      expect(Object.keys((end.payload ?? {}) as Record<string, unknown>).sort()).toEqual(['ok', 'toolCallId', 'toolName'])
    }
  })
})
