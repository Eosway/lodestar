import { readFileSync } from 'node:fs'

import type { AssistantMessage, Api, Model } from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { compileCapset, type CapsetFiles, type SchemaSet, type Transport } from '@eosway/lodestar-runtime'
import { TERMINAL_STATUSES } from '@eosway/lodestar-spec'
import { afterEach, describe, expect, it } from 'vitest'

import { compose, readSettings, type LoadedCapset } from '../src/assembly/index.js'
import type { EnvSource } from '../src/env/index.js'
import { createAgentRunner } from '../src/agent-runner.js'
import { type RequestIdentity } from '../src/identity.js'
import { BASE_SYSTEM_PROMPT } from '../src/prompt.js'
import { createItemsRecorder } from '../src/store/items-recorder.js'
import { MemoryRunStore, type RunStore } from '../src/store/index.js'

/**
 * s9c：`missing` 落进 `function_call_output.payload`。
 *
 * s9b 已经把第 8 个形参加进 runtime 的 `ToolResultRecorder`；但 `compose.ts` 的复合 recorder
 * 是**手写委托**——TS 允许实现方少声明形参，漏掉第 8 参不会编译报错，只会在这一层把实参
 * 静默丢掉（0.3.3 的 `timing`/`chart` 就是这么丢的）。所以判据 S1 必须走真实 `compose()`：
 * 手接线的 recorder 版本全绿也证明不了生产线路没丢参。
 */

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const actor = (permissions: readonly string[] = ['alarm:read'], id = 'u1'): RequestIdentity =>
  ({ actor: { id, name: 'alice', permissions } }) as unknown as RequestIdentity
const owner = (id = 'u1'): { id: string; name: string } => ({ id, name: 'alice' })

/** compose 要把 logger 交给 Fastify：它要求的形状比 `ServerLogger` 更宽（`fatal`/`trace`/`child`）。 */
function silentLogger(): never {
  const noop = (): void => {}
  const logger = { fatal: noop, error: noop, warn: noop, info: noop, debug: noop, trace: noop, child: () => logger }
  return logger as never
}

/**
 * 一个必填 `siteId` 的只读工具：缺参、类型错都由 compileCapset 编译出的 `validateInput`（ajv）真的判。
 * 手工 `register` 的项没有 `validateInput`，那样缺参根本不会被内核拒绝。
 */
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

const schemas: SchemaSet = {
  capset: JSON.parse(readFileSync(new URL('../../../packages/lodestar-spec/src/schemas/capset.schema.json', import.meta.url), 'utf8')) as object,
  tool: JSON.parse(readFileSync(new URL('../../../packages/lodestar-spec/src/schemas/tool.schema.json', import.meta.url), 'utf8')) as object,
  binding: JSON.parse(readFileSync(new URL('../../../packages/lodestar-spec/src/schemas/binding.schema.json', import.meta.url), 'utf8')) as object,
}

const capsetFiles = (): CapsetFiles => ({
  manifest: { name: 'water-alarm', version: '1.0.0', requiresKernel: '^1.0.0', capabilities: { supported: ['alarm.query'] } },
  tools: { 'alarm.query.json': queryManifest },
  bindings: { 'alarm.query.json': queryBinding },
})

const compiled = compileCapset(capsetFiles(), schemas)

/** 真 compose 只吃 `LoadedCapset` 的形状：注册表用 `compileCapset` 的（带校验器），其余对应填上。 */
function loadedCapset(): LoadedCapset {
  return {
    kind: 'index',
    manifest: { name: 'water-alarm', version: '1.0.0' },
    registry: compiled.registry,
    diagnostics: [],
    members: [{ dir: 'alarm', manifest: { name: 'alarm', version: '1.0.0' }, toolCount: 1 }],
    dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
  } as unknown as LoadedCapset
}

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

/** 按脚本回放模型：`calls` 的每一项是一次工具调用的参数；跑完这些之后回一句正文。参数原样交给 pi（再交给内核校验）。 */
function scriptedStream(calls: readonly Record<string, unknown>[]): StreamFn {
  let index = 0
  return ((_model: unknown, _context: unknown) => {
    const args = calls[index]
    index += 1
    const message =
      args === undefined
        ? assistant([{ type: 'text', text: '这一轮到此为止。' }], 'stop')
        : assistant([{ type: 'toolCall', id: `call-${index}`, name: 'alarm.query', arguments: args as never }])
    return {
      async *[Symbol.asyncIterator]() {
        // 不发流式事件：loop 直接取 `result()`。
      },
      result: async () => message,
    }
  }) as unknown as StreamFn
}

const baseEnv: EnvSource = {
  BACKEND_BASE_URL: 'http://backend.test',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://model.test',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: 'demo-model',
  LODESTAR_SCOPE_POLICY: 'off',
  LODESTAR_RECONCILE_INTERVAL_MS: '0',
}

interface ToolEndView {
  readonly type: string
  readonly payload: Record<string, unknown>
}

interface RunResult {
  readonly status: string | undefined
  readonly ends: readonly ToolEndView[]
  readonly outputs: readonly { readonly callId: string | null; readonly payload: Record<string, unknown> }[]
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

let sequence = 0

/** 走真实 `compose()` 的装配（只把模型流与后端运输换成桩），带一个会话跑一轮，取回 tool.end 与 output 条目。 */
async function runConversation(calls: readonly Record<string, unknown>[], permissions: readonly string[] = ['alarm:read']): Promise<RunResult> {
  sequence += 1
  const conversationId = `conv-${sequence}`
  const runId = `run-${sequence}`
  const store = new MemoryRunStore()
  const composed = await compose({ settings: readSettings(baseEnv).settings, capset: loadedCapset(), store, logger: silentLogger() })
  cleanups.push(async () => {
    composed.reconcileLoop.stop()
    composed.approvalSweeper.stop()
    await composed.app.close()
  })
  await store.createConversationWithSystem(
    { id: conversationId, actorId: 'u1', title: 's9c', createdAt: '2026-12-01T00:00:00.000Z' },
    { conversationId, runId: null, type: 'system', payload: { content: BASE_SYSTEM_PROMPT } }
  )
  const transport: Transport = {
    async request() {
      return { status: 200, data: TOOL_DATA }
    },
  }
  const runner = createAgentRunner({ ...composed.runnerOptions, streamFn: scriptedStream(calls), model: fakeModel, createTransport: () => transport })
  await composed.hub.start(runId, '查一下一期 3 号泵的报警', owner(), runner(runId, actor(permissions), { conversationId }), { conversationId })
  await waitTerminal(store, runId)

  const events = await store.events(runId)
  const ends = events.filter((event) => event.type === 'tool.end').map((event) => ({ type: event.type, payload: event.payload as Record<string, unknown> }))
  const outputs = (await store.items(conversationId))
    .filter((item) => item.type === 'function_call_output')
    .map((item) => ({ callId: item.call_id, payload: item.payload as unknown as Record<string, unknown> }))
  return { status: (await store.get(runId))?.status, ends, outputs }
}

describe('S1: a missing-argument call lands its missing list in the function_call_output payload', () => {
  it('the payload keeps the same missing list, in the same order, and is marked INVALID_ARGUMENT', async () => {
    const result = await runConversation([{}])

    // 这一轮只有缺参这一个失败：终态是「等用户补字段」的 completed。
    expect(result.status).toBe('Completed')
    const end = result.ends[0]
    expect(end?.payload).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT' })
    expect(end?.payload.missing).toEqual(['siteId'])

    expect(result.outputs).toHaveLength(1)
    const output = result.outputs[0]
    expect(Object.hasOwn(output?.payload ?? {}, 'missing')).toBe(true)
    expect(output?.payload.missing).toEqual(end?.payload.missing)
    expect(output?.payload).toMatchObject({ is_error: true, code: 'INVALID_ARGUMENT' })
  })
})

describe('S2: a successful call carries no missing key', () => {
  it('does not grow a missing key (nor an empty list) when the call succeeds', async () => {
    const result = await runConversation([{ siteId: 3 }])

    expect(result.status).toBe('Completed')
    expect(result.ends[0]?.payload).toMatchObject({ ok: true })
    expect(result.outputs).toHaveLength(1)
    const payload = result.outputs[0]?.payload ?? {}
    expect(Object.hasOwn(payload, 'missing')).toBe(false)
    expect(payload).toMatchObject({ is_error: false })
  })
})

describe('S3: other failures never carry a missing key', () => {
  it('a type error stays a plain failure and carries no missing key', async () => {
    const result = await runConversation([{ siteId: 'three' }])

    expect(result.status).toBe('Failed')
    const end = result.ends[0]?.payload ?? {}
    // pi 自己按 JSON Schema 先拦住类型错（`siteId` 应为 number、给的是 string）：失败臂连
    // `tool.end` 都不带 `code`，更不带 `missing`——「填错类型」本来就不是「没填」。
    expect(end.ok).toBe(false)
    expect(Object.hasOwn(end, 'missing')).toBe(false)
    // pi 在 `prepareToolCall` 里就用同一份 schema 拦下了类型错：内核的 `execute` 没被调用，
    // 所以连 `function_call_output` 条目都不会写——「没有 missing 键」在这里是「没有这一条」。
    expect(result.outputs).toHaveLength(0)
    for (const output of result.outputs) {
      expect(Object.hasOwn(output.payload, 'missing')).toBe(false)
      expect(output.payload.is_error).toBe(true)
    }
  })

  it('a permission refusal is a failure with PERMISSION_DENIED and no missing key on its output', async () => {
    const result = await runConversation([{ siteId: 3 }], [])

    expect(result.status).toBe('Failed')
    const end = result.ends[0]?.payload ?? {}
    expect(end).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' })
    expect(Object.hasOwn(end, 'missing')).toBe(false)
    expect(result.outputs).toHaveLength(1)
    const payload = result.outputs[0]?.payload ?? {}
    expect(payload).toMatchObject({ is_error: true, code: 'PERMISSION_DENIED' })
    expect(Object.hasOwn(payload, 'missing')).toBe(false)
  })
})

describe('S4: an old embedder that never passes the 8th argument still writes a payload without the key', () => {
  it('a direct recorder call with only the original arguments produces no missing key', async () => {
    const store = new MemoryRunStore()
    const conversationId = 'conv-direct'
    const runId = 'run-direct'
    await store.createConversationWithSystem(
      { id: conversationId, actorId: 'u1', title: 's9c', createdAt: '2026-12-01T00:00:00.000Z' },
      { conversationId, runId: null, type: 'system', payload: { content: BASE_SYSTEM_PROMPT } }
    )
    await store.create({ id: runId, actorId: 'u1', status: 'Running', createdAt: '2026-12-01T00:00:01.000Z', conversationId })

    const items = createItemsRecorder({ store })
    // 只给最初的四个实参：第 5–8 个（投影、计时、图、缺参）都不传，模拟老嵌入方。
    items.toolResult(runId).recordModelVisibleText('call-legacy', '{"ok":true}', 11, false)

    const deadline = Date.now() + 3000
    for (;;) {
      const output = (await store.items(conversationId)).find((item) => item.type === 'function_call_output')
      if (output !== undefined) {
        const payload = output.payload as unknown as Record<string, unknown>
        expect(Object.hasOwn(payload, 'missing')).toBe(false)
        expect(Object.hasOwn(payload, 'code')).toBe(false)
        // 计时恒写、与 missing 无关：确认这条确实走的是「没有第 8 参」的正常路径。
        expect(payload).toMatchObject({ output: '{"ok":true}', elapsedMs: 0 })
        return
      }
      if (Date.now() > deadline) throw new Error('等待超时：function_call_output 未写入')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  })
})
