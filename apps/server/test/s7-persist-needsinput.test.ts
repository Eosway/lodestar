import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { AssistantMessage, Model, Api } from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { compileCapset, type CapsetFiles, type SchemaSet, type Transport } from '@eosway/lodestar-runtime'
import { TERMINAL_STATUSES } from '@eosway/lodestar-spec'
import { afterEach, describe, expect, it } from 'vitest'

import { createAgentRunner } from '../src/agent-runner.js'
import { createHeaderIdentityResolver, type RequestIdentity } from '../src/identity.js'
import { createHttpServer } from '../src/http/index.js'
import { BASE_SYSTEM_PROMPT } from '../src/prompt.js'
import { createToolResultRecorder } from '../src/store/tool-result-recorder.js'
import { createItemsRecorder } from '../src/store/items-recorder.js'
import { SqliteRunStore, type RunStore } from '../src/store/index.js'
import { RunStoreAuditSink } from '../src/store-audit.js'
import { RunHub } from '../src/run/index.js'

/**
 * s7：`needsInput` 落进运行记录（`runs.needs_input`）。
 *
 * 「缺参收口」在事件流里带 `run.end.needsInput`，但那是即时视图——刷新/重开面板之后就没了。
 * 这一组用例用 **sqlite 真库**量三件事：写进列了吗（T1/T2/T4）、换一个 store 实例重开同一个库
 * 还读得到吗（T3，证明是落库不是内存）、不适用的情况是不是**省略键**而不是 `false`/`null`。
 */

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const actor = (id = 'u1'): RequestIdentity => ({ actor: { id, name: 'alice', permissions: ['alarm:read'] } }) as unknown as RequestIdentity
const owner = (id = 'u1'): { id: string; name: string } => ({ id, name: 'alice' })
const alice = { authorization: 'Bearer alice-token', 'x-lodestar-user': 'v1;id=u1;u=alice', 'x-lodestar-permissions': 'alarm:read' }

/** 必填 `siteId` 的只读工具：缺参与类型错都由内核 ajv 真的判出来（与生产同一条路）。 */
const queryManifest = {
  name: 'alarm.query',
  version: '1.0.0',
  kind: 'business.query',
  title: '查询报警',
  description: '按站点查报警。',
  domain: 'alarm',
  permissions: ['alarm:read'],
  inputSchema: {
    type: 'object',
    properties: { siteId: { type: 'number', title: '站点' } },
    required: ['siteId'],
  },
  outputSchema: { type: 'object' },
  timeoutMs: 1000,
  retry: { maxAttempts: 0 },
  executionPlane: 'backend',
  reversibility: 'reversible',
  granularity: 'C1',
  audit: { logInput: true, logOutput: true },
  riskLevel: 'R1',
}

const queryBinding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

/**
 * N4 用的只读工具：要 `pump:read`，而测试里的 actor 只有 `alarm:read`。
 *
 * 没有必填字段——这样调用一定能走到内核的授权闸门，「唯一失败」只会是缺权限，
 * 而不是在入参校验那一层就被拦下。
 */
const pumpManifest = {
  name: 'pump.history',
  version: '1.0.0',
  kind: 'business.query',
  title: '查询泵站历史',
  description: '按时间查泵站历史。',
  domain: 'pump',
  permissions: ['pump:read'],
  inputSchema: { type: 'object', properties: {} },
  outputSchema: { type: 'object' },
  timeoutMs: 1000,
  retry: { maxAttempts: 0 },
  executionPlane: 'backend',
  reversibility: 'reversible',
  granularity: 'C1',
  audit: { logInput: true, logOutput: true },
  riskLevel: 'R1',
}

const pumpBinding = { tool: 'pump.history', request: { type: 'http', method: 'GET', path: '/api/pump/history' } }

const schemas: SchemaSet = {
  capset: JSON.parse(readFileSync(new URL('../../../packages/lodestar-spec/src/schemas/capset.schema.json', import.meta.url), 'utf8')) as object,
  tool: JSON.parse(readFileSync(new URL('../../../packages/lodestar-spec/src/schemas/tool.schema.json', import.meta.url), 'utf8')) as object,
  binding: JSON.parse(readFileSync(new URL('../../../packages/lodestar-spec/src/schemas/binding.schema.json', import.meta.url), 'utf8')) as object,
}

const capsetFiles = (): CapsetFiles => ({
  manifest: { name: 'water-alarm', version: '1.0.0', requiresKernel: '^1.0.0', capabilities: { supported: ['alarm.query', 'pump.history'] } },
  tools: { 'alarm.query.json': queryManifest, 'pump.history.json': pumpManifest },
  bindings: { 'alarm.query.json': queryBinding, 'pump.history.json': pumpBinding },
})

const capset = compileCapset(capsetFiles(), schemas)

const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

const TOOL_DATA = { code: 0, data: { total: 1 } }

function assistant(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'toolUse'): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'fake',
    model: 'fake-model',
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  } as unknown as AssistantMessage
}

/** 按脚本回放模型：`calls` 每项是一次工具调用的参数；之后回一句正文。 */
function scriptedStream(calls: readonly Record<string, unknown>[], toolName = 'alarm.query'): StreamFn {
  let index = 0
  return ((_model: unknown, _context: unknown) => {
    const args = calls[index]
    index += 1
    const message =
      args === undefined
        ? assistant([{ type: 'text', text: '缺的参数已经列好了，请补齐后我再查。' }], 'stop')
        : assistant([{ type: 'toolCall', id: `call-${index}`, name: toolName, arguments: args as never }])
    return {
      async *[Symbol.asyncIterator]() {
        // 不发流式事件：loop 直接取 `result()`。
      },
      result: async () => message,
    }
  }) as unknown as StreamFn
}

/** 新建一个临时 sqlite 库文件（调用方负责在 afterEach 里清理）。 */
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-needsinput-'))
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // Windows 上偶发 EPERM：临时目录留着不影响结论。
    }
  })
  return join(dir, 'runs.db')
}

/** 直接读表，不经 `mapRun`：证明列本身被写了（M2 打「mapRun 恒 false」时这里不受影响）。 */
function rawNeedsInput(dbPath: string, runId: string): number | null {
  const db = new DatabaseSync(dbPath)
  try {
    const row = db.prepare('SELECT needs_input FROM runs WHERE id = ?').get(runId) as { needs_input?: number | null } | undefined
    return row?.needs_input ?? null
  } finally {
    db.close()
  }
}

interface Loop {
  readonly store: RunStore
  readonly hub: RunHub
  readonly app: ReturnType<typeof createHttpServer>
  readonly run: (runId: string) => Promise<void>
  readonly done: () => Promise<void>
}

interface LoopOptions {
  readonly dbPath?: string
  readonly store?: RunStore
  readonly calls: readonly Record<string, unknown>[]
  /** 脚本里让模型去调哪个工具；缺省 `alarm.query`。 */
  readonly tool?: string
}

async function createLoop(options: LoopOptions): Promise<Loop> {
  const ownsStore = options.store === undefined
  const store = options.store ?? new SqliteRunStore(options.dbPath as string)
  const hub = new RunHub({ store })
  const registry = capset.registry
  const items = createItemsRecorder({ store, onAppended: (item) => hub.itemAppended(item) })
  const audit = new RunStoreAuditSink(store, { toolCallIdOf: (runId, stepIndex) => items.toolCallIdOf(runId, stepIndex) }, (runId, toolCallId, ok, code) =>
    items.noteOutcome(runId, toolCallId, ok, code)
  )
  const transport: Transport = {
    async request() {
      return { status: 200, data: TOOL_DATA }
    },
  }

  const runner = createAgentRunner({
    registry,
    createTransport: () => transport,
    audit,
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn: scriptedStream(options.calls, options.tool ?? 'alarm.query'),
    systemPrompt: BASE_SYSTEM_PROMPT,
    toolCallRecorder: (runId) => items.toolCall(runId),
    toolResultRecorder: (runId) => {
      const invocations = createToolResultRecorder(store, runId)
      const outputs = items.toolResult(runId)
      return {
        recordModelVisibleText(toolCallId, text, bytes, truncated, projection, timing, chart): void {
          invocations.recordModelVisibleText(toolCallId, text, bytes, truncated, projection, timing, chart)
          outputs.recordModelVisibleText(toolCallId, text, bytes, truncated, projection, timing, chart)
        },
      }
    },
  })

  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: false,
    createTask: (runId, view, taskOptions) => runner(runId, view, taskOptions),
  })

  let closed = false
  const done = async (): Promise<void> => {
    if (closed) return
    closed = true
    await hub.shutdown(3000)
    await app.close()
    // 只关自己开的连接：外部传进来的 store 由调用方在 cleanups 里关（T3 的「第二个实例」要用它）。
    if (ownsStore) (store as SqliteRunStore).close()
  }
  cleanups.push(done)

  return {
    store,
    hub,
    app,
    run: async (runId: string) => {
      await hub.start(runId, '查一下一期 3 号泵的报警', owner(), runner(runId, actor()), {})
    },
    done,
  }
}

async function waitTerminal(store: RunStore, runId: string): Promise<void> {
  const deadline = Date.now() + 3000
  for (;;) {
    const run = await store.get(runId)
    if (run !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(run.status)) return
    if (Date.now() > deadline) throw new Error(`等待超时：run 收口：${runId}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('T1: the needs-input round lands in the column, the store record, and both HTTP surfaces', () => {
  it('writes needs_input = 1 and serves run.needsInput === true with status Completed', async () => {
    const dbPath = tempDbPath()
    const loop = await createLoop({ dbPath, calls: [{}] })
    await loop.run('run-1')
    await waitTerminal(loop.store, 'run-1')

    const record = await loop.store.get('run-1')
    expect(record?.status).toBe('Completed')
    expect(record?.needsInput).toBe(true)

    const detail = await loop.app.inject({ method: 'GET', url: '/runs/run-1', headers: alice })
    expect(detail.statusCode).toBe(200)
    const body = detail.json() as { run: Record<string, unknown> }
    expect(body.run.needsInput).toBe(true)
    expect(body.run.status).toBe('Completed')

    const listed = await loop.app.inject({ method: 'GET', url: '/runs', headers: alice })
    expect(listed.statusCode).toBe(200)
    const rows = (listed.json() as { items: Array<Record<string, unknown>> }).items
    expect(rows.find((row) => row.id === 'run-1')?.needsInput).toBe(true)

    // 收口写完之后再直接读表：列本身是 1，不是只活在内存的 record 上（换连接也能看见）。
    expect(rawNeedsInput(dbPath, 'run-1')).toBe(1)
    await loop.done()
  })
})

describe('T3: a brand-new store instance on the same file still reads needsInput (it is in the database)', () => {
  it('reads needsInput === true from a reopened SqliteRunStore, its list, and a reopened HTTP server', async () => {
    const dbPath = tempDbPath()
    const first = await createLoop({ dbPath, calls: [{}] })
    await first.run('run-1')
    await waitTerminal(first.store, 'run-1')
    expect((await first.store.get('run-1'))?.needsInput).toBe(true)
    // 关掉第一个实例（连接也关）：之后读到的一切只能来自库文件。
    await first.done()

    const reopened = new SqliteRunStore(dbPath)
    cleanups.push(() => reopened.close())
    expect((await reopened.get('run-1'))?.needsInput).toBe(true)
    expect((await reopened.get('run-1'))?.status).toBe('Completed')
    expect((await reopened.list({ actorId: 'u1' })).find((row) => row.id === 'run-1')?.needsInput).toBe(true)

    const second = await createLoop({ store: reopened, calls: [] })
    const detail = await second.app.inject({ method: 'GET', url: '/runs/run-1', headers: alice })
    expect(detail.statusCode).toBe(200)
    const body = detail.json() as { run: Record<string, unknown> }
    expect(body.run.needsInput).toBe(true)
    expect(body.run.status).toBe('Completed')
    await second.done()
  })
})

describe('T2: a plain success and a missing-then-succeeded round leave the column NULL and omit the key', () => {
  it('leaves needs_input IS NULL and Object.hasOwn(run, needsInput) === false for a round with no tool call', async () => {
    const dbPath = tempDbPath()
    const loop = await createLoop({ dbPath, calls: [] })
    await loop.run('run-plain')
    await waitTerminal(loop.store, 'run-plain')

    const record = await loop.store.get('run-plain')
    expect(record?.status).toBe('Completed')
    expect(Object.hasOwn(record as object, 'needsInput')).toBe(false)
    expect(rawNeedsInput(dbPath, 'run-plain')).toBeNull()

    const detail = await loop.app.inject({ method: 'GET', url: '/runs/run-plain', headers: alice })
    const body = detail.json() as { run: Record<string, unknown> }
    expect(body.run.status).toBe('Completed')
    expect(Object.hasOwn(body.run, 'needsInput')).toBe(false)

    const listed = await loop.app.inject({ method: 'GET', url: '/runs', headers: alice })
    const rows = (listed.json() as { items: Array<Record<string, unknown>> }).items
    const row = rows.find((item) => item.id === 'run-plain')
    expect(row !== undefined).toBe(true)
    expect(Object.hasOwn(row as object, 'needsInput')).toBe(false)
    await loop.done()
  })

  it('leaves needs_input IS NULL and omits the key when a later call succeeds after a missing-argument failure', async () => {
    const dbPath = tempDbPath()
    const loop = await createLoop({ dbPath, calls: [{}, { siteId: 3 }] })
    await loop.run('run-mixed')
    await waitTerminal(loop.store, 'run-mixed')

    const record = await loop.store.get('run-mixed')
    expect(record?.status).toBe('Completed')
    expect(Object.hasOwn(record as object, 'needsInput')).toBe(false)
    expect(rawNeedsInput(dbPath, 'run-mixed')).toBeNull()

    const detail = await loop.app.inject({ method: 'GET', url: '/runs/run-mixed', headers: alice })
    const body = detail.json() as { run: Record<string, unknown> }
    expect(body.run.status).toBe('Completed')
    expect(Object.hasOwn(body.run, 'needsInput')).toBe(false)
    await loop.done()
  })
})

describe('T4: a round that failed on a type error carries no needsInput key', () => {
  it('stays Failed with needs_input IS NULL and no key in the detail response', async () => {
    const dbPath = tempDbPath()
    const loop = await createLoop({ dbPath, calls: [{ siteId: 'three' }] })
    await loop.run('run-bad')
    await waitTerminal(loop.store, 'run-bad')

    const record = await loop.store.get('run-bad')
    expect(record?.status).toBe('Failed')
    expect(Object.hasOwn(record as object, 'needsInput')).toBe(false)
    expect(rawNeedsInput(dbPath, 'run-bad')).toBeNull()

    const detail = await loop.app.inject({ method: 'GET', url: '/runs/run-bad', headers: alice })
    const body = detail.json() as { run: Record<string, unknown> }
    expect(body.run.status).toBe('Failed')
    expect(Object.hasOwn(body.run, 'needsInput')).toBe(false)
    await loop.done()
  })
})

describe('N4: a permission refusal is not a missing argument', () => {
  it('a round whose only failure is MISSING_PERMISSION stays Failed, needs_input IS NULL, and run.end carries no needsInput', async () => {
    // 授权闸门在入参校验之前（`run.ts:129` → `:142`），`details.missing` 里装的是**权限名**
    // （`pump:read`），不是缺的入参字段。只有 `reason === 'INPUT_SCHEMA_VIOLATION'` 的缺参才算
    // 「等用户补字段」；别的失败哪怕恰好也带着一个叫 `missing` 的数组，都不是。
    const dbPath = tempDbPath()
    const loop = await createLoop({ dbPath, calls: [{}], tool: 'pump.history' })
    await loop.run('run-denied')
    await waitTerminal(loop.store, 'run-denied')

    const events = await loop.store.events('run-denied')
    const end = events.find((event) => event.type === 'run.end')
    expect(end !== undefined).toBe(true)
    const endPayload = (end as { payload: Record<string, unknown> }).payload
    expect(endPayload.status).toBe('failed')
    expect(Object.hasOwn(endPayload, 'needsInput')).toBe(false)

    const toolEnd = events.find((event) => event.type === 'tool.end')
    expect(toolEnd?.payload).toMatchObject({ ok: false, code: 'PERMISSION_DENIED', reason: 'MISSING_PERMISSION' })

    const record = await loop.store.get('run-denied')
    expect(record?.status).toBe('Failed')
    expect(Object.hasOwn(record as object, 'needsInput')).toBe(false)
    expect(rawNeedsInput(dbPath, 'run-denied')).toBeNull()

    const detail = await loop.app.inject({ method: 'GET', url: '/runs/run-denied', headers: alice })
    const body = detail.json() as { run: Record<string, unknown> }
    expect(body.run.status).toBe('Failed')
    expect(Object.hasOwn(body.run, 'needsInput')).toBe(false)
    await loop.done()
  })
})
