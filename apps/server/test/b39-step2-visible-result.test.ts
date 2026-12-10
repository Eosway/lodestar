import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createHash } from 'node:crypto'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import { ToolRegistry, toAgentTool, type RuntimeContext, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import { RunHub } from '../src/run/index.js'
import { createItemsRecorder, createToolResultRecorder } from '../src/store/index.js'
import { MemoryRunStore, SqliteRunStore, type RunStore, type ToolInvocationRecord } from '../src/store/index.js'
import { RunStoreAuditSink } from '../src/store-audit.js'

const base: ToolInvocationRecord = {
  id: 'audit-1',
  runId: 'run-1',
  stepIndex: 1,
  tool: 'alarm.audited',
  argsHash: 'abcd1234',
  ok: true,
  elapsedMs: 7,
  createdAt: '2026-12-10T00:00:01.000Z',
  providerCallId: 'call-alpha',
}

/** 造一条已存在的审计行：正文回填是按 (runId, providerCallId) UPDATE 上去的。 */
async function seed(store: RunStore, record: Partial<ToolInvocationRecord> = {}): Promise<void> {
  await store.create({ id: 'run-1', actorId: 'u1', status: 'Running', createdAt: '2026-12-10T00:00:00.000Z' })
  await store.appendToolInvocation({ ...base, ...record })
}

/** recorder 的回调是 fire-and-forget（runtime 侧签名就是 void），断言前让出一拍。 */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('the model-visible text is stored beside the invocation', () => {
  it('判据 3: a failed call stores the text the model saw, keyed by the provider call id', async () => {
    const store = new MemoryRunStore()
    await seed(store, { ok: false, code: 'NOT_FOUND', providerCallId: 'call-fail' })

    const failure = '工具失败：NOT_FOUND（设备 dev-9 不存在）'
    createToolResultRecorder(store, 'run-1').recordModelVisibleText('call-fail', failure, Buffer.byteLength(failure, 'utf8'), false)
    await tick()

    const [row] = await store.toolInvocations('run-1')
    expect(row?.modelVisibleText).toBe(failure)
    expect(row?.modelVisibleBytes).toBe(Buffer.byteLength(failure, 'utf8'))
    expect(row?.modelVisibleTruncated).toBe(false)
    // 失败行照样能定位到——正文回填与 ok/code 无关。
    expect(row?.ok).toBe(false)
  })

  it('一段多字节正文按 UTF-8 字节数落库，不被二次截断', async () => {
    const store = new MemoryRunStore()
    await seed(store)

    // clamp 按字符切：20000 个汉字远超 8192 字符上限，字节数远大于 8192。
    const text = '中'.repeat(20_000)
    const bytes = Buffer.byteLength(text, 'utf8')
    createToolResultRecorder(store, 'run-1').recordModelVisibleText('call-alpha', text, bytes, true)
    await tick()

    const [row] = await store.toolInvocations('run-1')
    expect(row?.modelVisibleText).toBe(text)
    expect(row?.modelVisibleBytes).toBe(bytes)
    expect(row?.modelVisibleBytes).toBeGreaterThan(8192)
    expect(row?.modelVisibleTruncated).toBe(true)
  })

  it('同一 providerCallId 重复回调以后到者覆盖', async () => {
    const store = new MemoryRunStore()
    await seed(store)

    const recorder = createToolResultRecorder(store, 'run-1')
    recorder.recordModelVisibleText('call-alpha', '第一份', 9, false)
    recorder.recordModelVisibleText('call-alpha', '第二份', 9, true)
    await tick()

    const [row] = await store.toolInvocations('run-1')
    expect(row?.modelVisibleText).toBe('第二份')
    expect(row?.modelVisibleTruncated).toBe(true)
  })

  it('对不上的 providerCallId 不会凭空造行，也不改别的行', async () => {
    const store = new MemoryRunStore()
    await seed(store)

    createToolResultRecorder(store, 'run-1').recordModelVisibleText('call-nobody', '不该落地', 15, false)
    await tick()

    const rows = await store.toolInvocations('run-1')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.modelVisibleText).toBeUndefined()
  })

  it('判据 4: with no recorder nothing is written — the three columns stay empty', async () => {
    const store = new MemoryRunStore()
    await seed(store)

    // 不调用 recorder，等于装配里没有注入（compose.ts 的 TODO）。
    const [row] = await store.toolInvocations('run-1')
    expect(row?.modelVisibleText).toBeUndefined()
    expect(row?.modelVisibleBytes).toBeUndefined()
    expect(row?.modelVisibleTruncated).toBeUndefined()
    // 整行里不该多出这三列的任何影子：没注入就是没有，不是「写了 undefined」。
    expect(Object.keys(row ?? {}).filter((key) => key.startsWith('modelVisible'))).toEqual([])
    // 步 1 的字段照旧在，说明这次没顺手改坏别的列。
    expect(row?.providerCallId).toBe('call-alpha')
    expect(row?.tool).toBe('alarm.audited')
  })
})

describe('the sqlite store keeps the same semantics', () => {
  it('rolls the three columns back out, and an old database gets them added without backfilling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b39s2-'))
    tempDirs.push(dir)
    const path = join(dir, 'runs.db')

    const store = new SqliteRunStore(path)
    try {
      await seed(store)
      const text = '{"items":[{"id":"a-1"}]}'
      createToolResultRecorder(store, 'run-1').recordModelVisibleText('call-alpha', text, Buffer.byteLength(text, 'utf8'), false)
      await tick()

      const [row] = await store.toolInvocations('run-1')
      expect(row?.modelVisibleText).toBe(text)
      expect(row?.modelVisibleBytes).toBe(Buffer.byteLength(text, 'utf8'))
      expect(row?.modelVisibleTruncated).toBe(false)
    } finally {
      store.close()
    }

    // 退回「步 1 之后的那个库」：三列还不存在。
    const raw = new DatabaseSync(path)
    for (const column of ['model_visible_text', 'model_visible_bytes', 'model_visible_truncated']) {
      raw.exec(`ALTER TABLE tool_invocations DROP COLUMN ${column}`)
    }
    raw.close()

    // 判据 5：重开补列，旧行读回 undefined，详情端点用到的两条读路径都不抛错。
    const reopened = new SqliteRunStore(path)
    try {
      const [row] = await reopened.toolInvocations('run-1')
      expect(row?.modelVisibleText).toBeUndefined()
      expect(row?.modelVisibleBytes).toBeUndefined()
      expect(row?.modelVisibleTruncated).toBeUndefined()
      expect((await reopened.get('run-1'))?.id).toBe('run-1')
      expect((await reopened.invocationsPage('run-1')).total).toBe(1)
    } finally {
      reopened.close()
    }

    const inspect = new DatabaseSync(path)
    const columns = (inspect.prepare('PRAGMA table_info(tool_invocations)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
    inspect.close()
    for (const column of ['model_visible_text', 'model_visible_bytes', 'model_visible_truncated']) {
      expect(columns).toContain(column)
    }
  })
})

const liveManifest = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
  description: '按条件查询报警。',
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
  audit: { logInput: false },
} as unknown as ToolManifest

const liveBinding: Binding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

const textTransport = (data: unknown): Transport => ({ request: async () => ({ status: 200, data }) })

/** pi 侧回读：适配器 `execute` 的返回值就是交给 pi 的那份结果对象。 */
function textOf(result: { content?: readonly { type: string; text?: string }[] }): string {
  return result.content?.[0]?.text ?? ''
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

describe('判据 1: the stored text is the one the model received (read back from the pi side)', () => {
  it('stores byte-for-byte what the tool handed pi, and its real UTF-8 byte count', async () => {
    const store = new MemoryRunStore()
    // run 由 hub 自己建（`start` 里就是 `store.create`），这里不再预建。
    const hub = new RunHub({ store })
    const items = createItemsRecorder({ store })
    const sink = new RunStoreAuditSink(store, { toolCallIdOf: (runId, stepIndex) => items.toolCallIdOf(runId, stepIndex) })

    const registry = new ToolRegistry().register({ manifest: liveManifest, binding: liveBinding })
    // 步号由装配提供（agent-runner 里就是 `steps.next()`），缺了它 stepIndex 恒为 0、`provider_call_id` 就查不到。
    let step = 0
    const ctx: RuntimeContext = {
      registry,
      transport: textTransport({ code: 0, data: { rows: [{ id: 'a-1', level: '高' }] } }),
      audit: sink,
      steps: { next: () => (step += 1) },
      actor: { id: 'u1', permissions: ['alarm:read'] },
      task: { id: 'run-1', status: 'Running', granularity: 'C1' },
      toolResultRecorder: createToolResultRecorder(store, 'run-1'),
      // `provider_call_id` 的唯一来源：`ToolCallRecorder`（S11b 起不再从事件流反推）。
      toolCallRecorder: items.toolCall('run-1'),
    }

    // 工具调用发生在 run 里面（与真实链路一致）：审计行的 `provider_call_id` 从此刻的事件流里查。
    const agentTool = toAgentTool(registry.values()[0], ctx)
    let received = ''
    let seq = 0
    const task = async (_input: string, emit: (envelope: SseEnvelope) => void): Promise<void> => {
      const send = (type: SseEnvelope['type'], payload: Record<string, unknown>): void => {
        seq += 1
        emit({ v: 1, runId: 'run-1', seq, type, at: '2026-12-10T00:00:00.000Z', payload } as SseEnvelope)
      }

      send('tool.start', { toolCallId: 'call-live', toolName: 'alarm.query' })
      const result = (await agentTool.execute('call-live', {})) as { content?: readonly { type: string; text?: string }[] }
      // pi 侧回读：模型收到的就是 `content[0].text`——不比两次序列化。
      received = textOf(result)
      send('tool.end', { toolCallId: 'call-live', toolName: 'alarm.query', ok: true })
    }
    await hub.start('run-1', '查报警', { id: 'u1', name: 'alice' }, task as never)
    for (let i = 0; i < 200; i += 1) {
      const status = hub.status('run-1')
      if (status !== undefined && ['Completed', 'Failed', 'Cancelled', 'Expired'].includes(status)) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(received.length).toBeGreaterThan(0)

    await tick()
    const [row] = await store.toolInvocations('run-1')
    expect(row?.providerCallId).toBe('call-live')
    // 逐字节相同：哈希相同、长度相同、且直接比字符串（不是比对两次序列化）。
    expect(row?.modelVisibleText).toBe(received)
    expect(sha256(row?.modelVisibleText ?? '')).toBe(sha256(received))
    expect(row?.modelVisibleBytes).toBe(Buffer.byteLength(received, 'utf8'))
    expect(row?.modelVisibleTruncated).toBe(false)
  })
})

describe('判据 3: a recorder that explodes must not take the run down', () => {
  it('swallows both a synchronous throw and a rejected write: the tool call still succeeds', async () => {
    const store = new MemoryRunStore()
    await store.create({ id: 'run-1', actorId: 'u1', status: 'Running', createdAt: '2026-12-10T00:00:00.000Z' })

    const broken: RunStore = Object.assign(Object.create(store) as RunStore, {
      recordToolResult: (): Promise<void> => {
        throw new Error('store 写不进去')
      },
    })
    const asyncBroken: RunStore = Object.assign(Object.create(store) as RunStore, {
      recordToolResult: (): Promise<void> => Promise.reject(new Error('store 异步写不进去')),
    })

    for (const target of [broken, asyncBroken]) {
      const recorder = createToolResultRecorder(target, 'run-1')
      // 同步抛与异步拒绝都不许逃出这一次调用。
      expect(() => {
        recorder.recordModelVisibleText('call-x', '正文', 6, false)
      }).not.toThrow()

      const registry = new ToolRegistry().register({ manifest: liveManifest, binding: liveBinding })
      const ctx: RuntimeContext = {
        registry,
        transport: textTransport({ code: 0, data: { ok: true } }),
        audit: new RunStoreAuditSink(store),
        actor: { id: 'u1', permissions: ['alarm:read'] },
        task: { id: 'run-1', status: 'Running', granularity: 'C1' },
        toolResultRecorder: recorder,
      }
      const result = (await toAgentTool(registry.values()[0], ctx).execute('call-y', {})) as { content?: readonly unknown[] }
      // tool.end 照发、调用结果不变：工具没有因为落库失败而变成失败。
      expect(result.content?.length).toBeGreaterThan(0)
    }

    // 让挂起的拒绝跑完，确认没有变成 unhandled rejection（vitest 会直接让用例失败）。
    await tick()
  })
})

describe('判据 3: 落库失败时这一轮照跑，run.end 与不失败时逐键相同', () => {
  interface RoundResult {
    /** 库里按 seq 存的事件（含 hub 自己发的 `run.end`）。 */
    readonly events: readonly { type: string; payload: unknown }[]
    readonly status: string | undefined
  }

  async function runRound(store: MemoryRunStore): Promise<RoundResult> {
    const hub = new RunHub({ store })
    const items = createItemsRecorder({ store })
    const sink = new RunStoreAuditSink(store, { toolCallIdOf: (runId, stepIndex) => items.toolCallIdOf(runId, stepIndex) })
    const registry = new ToolRegistry().register({ manifest: liveManifest, binding: liveBinding })
    let step = 0
    let seq = 0
    const ctx: RuntimeContext = {
      registry,
      transport: textTransport({ code: 0, data: { ok: true } }),
      audit: sink,
      steps: { next: () => (step += 1) },
      actor: { id: 'u1', permissions: ['alarm:read'] },
      task: { id: 'run-1', status: 'Running', granularity: 'C1' },
      toolResultRecorder: createToolResultRecorder(store, 'run-1'),
      // `provider_call_id` 的唯一来源：`ToolCallRecorder`（S11b 起不再从事件流反推）。
      toolCallRecorder: items.toolCall('run-1'),
    }
    const agentTool = toAgentTool(registry.values()[0], ctx)
    const task = async (_input: string, emit: (envelope: SseEnvelope) => void): Promise<void> => {
      const send = (type: SseEnvelope['type'], payload: Record<string, unknown>): void => {
        seq += 1
        emit({ v: 1, runId: 'run-1', seq, type, at: '2026-12-10T00:00:00.000Z', payload } as SseEnvelope)
      }

      send('tool.start', { toolCallId: 'call-live', toolName: 'alarm.query' })
      await agentTool.execute('call-live', {})
      send('tool.end', { toolCallId: 'call-live', toolName: 'alarm.query', ok: true })
      // 生产形状：`run.end` 由任务（translator）发，hub 不会替它发。
      send('run.end', { status: 'completed' })
    }

    await hub.start('run-1', '查报警', { id: 'u1', name: 'alice' }, task as never)
    // 收口后 `hub.status` 查不到，按库里的行判终态。
    for (let i = 0; i < 400; i += 1) {
      const row = await store.get('run-1')
      if (row !== undefined && ['Completed', 'Failed', 'Cancelled', 'Expired'].includes(row.status)) break
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await tick()
    return {
      events: (await store.events('run-1')).map((event) => ({ type: event.type, payload: event.payload })),
      status: (await store.get('run-1'))?.status,
    }
  }

  it('a throwing recordToolResult changes nothing the caller can see', async () => {
    const baseline = await runRound(new MemoryRunStore())

    const store = new MemoryRunStore()
    // 只让落库这一步炸，别的读写照旧：证明「吞异常」的范围恰好是这一条旁路。
    Object.defineProperty(store, 'recordToolResult', {
      value: (): Promise<void> => Promise.reject(new Error('sqlite 写锁冲突')),
    })
    const broken = await runRound(store)

    const types = (round: RoundResult): string[] => round.events.map((event) => event.type)
    // 事件序列逐条相同（含 tool.end 与 run.end）。
    expect(types(broken)).toStrictEqual(types(baseline))
    expect(types(broken)).toContain('tool.end')
    expect(types(broken)).toContain('run.end')
    // run.end 载荷逐键相同。
    const endOf = (round: RoundResult): unknown => round.events.find((event) => event.type === 'run.end')?.payload
    expect(endOf(broken)).toStrictEqual(endOf(baseline))
    expect(broken.status).toBe(baseline.status)
    // 库里那一行照旧（三列留空，但没有半截数据、也没有多出行）。
    const [row] = await store.toolInvocations('run-1')
    expect(row?.providerCallId).toBe('call-live')
    expect(row?.modelVisibleText).toBeUndefined()
    expect(row?.modelVisibleBytes).toBeUndefined()
  })
})
