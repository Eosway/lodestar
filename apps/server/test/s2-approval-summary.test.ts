import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AssistantMessage, Model, Api } from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it } from 'vitest'

import { compose, readSettings, type LoadedCapset } from '../src/assembly/index.js'
import type { EnvSource } from '../src/env/index.js'
import { createAgentRunner } from '../src/agent-runner.js'
import type { RequestIdentity } from '../src/identity.js'
import { createItemsRecorder, type ItemsRecorder, type ItemsRecorderOptions } from '../src/store/items-recorder.js'
import { MemoryRunStore } from '../src/store/index.js'
import { renderSummary } from '../src/run/summary-template.js'

/**
 * 待批条目带摘要与类别（方案 v3 / A 案 §3.3-C、§3.3-D）。
 *
 * 摘要的口径只有内核一处：`renderSummary` 是唯一渲染点，`items-recorder` 只负责把它写进
 * `function_call.payload`。S5 走真实 `compose()`——0.3.3 的 `elapsedMs` 事故就是「单测手接线、
 * 生产丢参数」，这一条是唯一能拦住同类的用例。
 */

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const DEVICE_SUMMARY = '将新增设备：sn={{sn}}，名称={{description}}，type={{type}}，state={{state}}'
const DEVICE_ARGS = '{"sn":"001","description":"一期4号泵","type":3,"state":1}'

const deviceManifest = {
  name: 'device.add',
  kind: 'device.command',
  title: '新增设备',
  description: '登记一台设备。',
  permissions: ['device:write'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  semantics: { effect: '新增一台设备' },
  confirmation: { required: true, ttlSeconds: 120, summaryTemplate: DEVICE_SUMMARY, card: 'create' },
  idempotency: { required: false },
  timeoutMs: 15000,
  retry: { maxAttempts: 0 },
  executionPlane: 'backend',
  granularity: 'C2',
  audit: { logInput: true, logOutput: true },
  riskLevel: 'R2',
} as unknown as ToolManifest

const deviceBinding = {
  tool: 'device.add',
  request: { type: 'http', method: 'POST', path: '/api/device/add' },
} as unknown as Binding

const actor = (id = 'u1'): RequestIdentity => ({ actor: { id, name: 'alice', permissions: ['device:write'] } }) as unknown as RequestIdentity
const alice = { authorization: 'Bearer alice-token', 'x-lodestar-user': 'v1;id=u1;u=alice', 'x-lodestar-permissions': 'device:write' }

/** 只记 warn：断言「渲染失败留痕」用它，且要能读回那条 warn。 */
function recorderLogger(): ItemsRecorderOptions['logger'] & { entries: Array<Record<string, unknown>> } {
  const entries: Array<Record<string, unknown>> = []
  return {
    entries,
    warn(payload: unknown, message: string): void {
      entries.push({ ...(payload as Record<string, unknown>), message })
    },
  }
}

/** 建一条会话与一个 run，然后给 recorder 用：条目只能挂在这两者上。 */
async function seed(store: MemoryRunStore, runId = 'run-1'): Promise<ItemsRecorder> {
  await store.createConversation({ id: 'conv-1', actorId: 'u1', title: 't', createdAt: '2026-12-01T00:00:00.000Z' })
  await store.create({ id: runId, actorId: 'u1', status: 'Running', createdAt: '2026-12-01T00:00:00.000Z', conversationId: 'conv-1' })
  return createItemsRecorder({ store })
}

async function waitFor<T>(read: () => Promise<T | undefined>, missing: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${missing}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('S1/S2: the template is rendered in one place, or not at all', () => {
  it('renders every placeholder from the arguments the model actually sent', () => {
    expect(renderSummary(DEVICE_SUMMARY, DEVICE_ARGS)).toBe('将新增设备：sn=001，名称=一期4号泵，type=3，state=1')
  })

  it('returns nothing when any placeholder has no value — a half-rendered template never ships', () => {
    // 缺 `description`/`type`/`state`：宁可没有摘要，也不能让 `{{description}}` 露给用户。
    expect(renderSummary(DEVICE_SUMMARY, '{"sn":"001"}')).toBeUndefined()
    // 参数不是 JSON 对象（模型可能给出半截），同样不渲染。
    expect(renderSummary(DEVICE_SUMMARY, '{"sn":')).toBeUndefined()
    expect(renderSummary(DEVICE_SUMMARY, '[]')).toBeUndefined()
    // 对象/数组/null 都不当标量渲染：`[object Object]` 贴进审批卡比没有摘要更糟。
    expect(renderSummary('设备 {{sn}}', '{"sn":{"id":1}}')).toBeUndefined()
    expect(renderSummary('设备 {{sn}}', '{"sn":null}')).toBeUndefined()
  })

  it('writes the summary onto the item, and omits the key when it could not be rendered', async () => {
    const store = new MemoryRunStore()
    const base = await seed(store)
    const logger = recorderLogger()
    const good = createItemsRecorder({
      store,
      logger,
      confirmationOf: (tool) => (tool === 'device.add' ? { summaryTemplate: DEVICE_SUMMARY, card: 'create' } : undefined),
    })
    good.toolCall('run-1').recordToolCall('call-1', 'device.add', DEVICE_ARGS)

    const item = await waitFor(async () => (await store.items('conv-1')).find((entry) => entry.type === 'function_call'), 'function_call 条目')
    expect(item.payload).toMatchObject({ summary: '将新增设备：sn=001，名称=一期4号泵，type=3，state=1', card: 'create' })

    // 第二条：参数缺键 → 不写摘要，且留一条 warn（不带参数原文）。
    const partial = createItemsRecorder({
      store,
      logger,
      confirmationOf: () => ({ summaryTemplate: DEVICE_SUMMARY, card: 'create' }),
    })
    partial.toolCall('run-1').recordToolCall('call-2', 'device.add', '{"sn":"002"}')
    const second = await waitFor(async () => (await store.items('conv-1')).find((entry) => entry.call_id === 'call-2'), '第二条 function_call')
    expect(Object.hasOwn(second.payload as Record<string, unknown>, 'summary')).toBe(false)
    const warned = logger.entries.find((entry) => entry.failure === 'summaryRender')
    expect(warned).toMatchObject({ tool: 'device.add', reason: 'template-unresolved' })
    // warn 里只报「谁、为什么」：参数原文（设备号、人名）不得进日志。
    expect(JSON.stringify(warned)).not.toContain('001')
    expect(base.toolCallIdOf('run-1', 1)).toBeUndefined()
  })
})

describe('S3/S4: tools without a policy carry no summary, and the card passes through', () => {
  it('keeps both keys off a read-only tool, and writes the declared card for a policy tool', async () => {
    const store = new MemoryRunStore()
    await seed(store)
    const recorder = createItemsRecorder({
      store,
      confirmationOf: (tool) => (tool === 'device.add' ? { summaryTemplate: '将删除设备：{{sn}}', card: 'delete' } : undefined),
    })
    recorder.toolCall('run-1').recordToolCall('call-read', 'alarm.query', '{"siteId":3}')
    recorder.toolCall('run-1').recordToolCall('call-delete', 'device.add', '{"sn":"001"}')

    const read = await waitFor(async () => (await store.items('conv-1')).find((entry) => entry.call_id === 'call-read'), '只读条目')
    expect(Object.hasOwn(read.payload as Record<string, unknown>, 'summary')).toBe(false)
    expect(Object.hasOwn(read.payload as Record<string, unknown>, 'card')).toBe(false)

    const write = await waitFor(async () => (await store.items('conv-1')).find((entry) => entry.call_id === 'call-delete'), '写条目')
    expect(write.payload).toMatchObject({ summary: '将删除设备：001', card: 'delete' })
  })
})

describe('S5: the assembled deployment actually hands the registry to the recorder', () => {
  it('a real compose() writes the summary onto the function_call item', async () => {
    const store = new MemoryRunStore()
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-summary-'))
    cleanups.push(() => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        // Windows 上偶发 EPERM：临时目录留着不影响结论。
      }
    })
    const capset = {
      kind: 'index',
      manifest: { name: 'demo', version: '1.0.0' },
      registry: new ToolRegistry().register({ manifest: deviceManifest, binding: deviceBinding }),
      diagnostics: [],
      members: [{ dir: 'device', manifest: { name: 'device', version: '1.0.0' }, toolCount: 1 }],
      dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
    } as unknown as LoadedCapset
    const env: EnvSource = {
      BACKEND_BASE_URL: 'http://backend.test',
      CAPSET_DIR: dir,
      MODEL_BASE_URL: 'http://model.test',
      MODEL_API_KEY: 'model-key',
      MODEL_ID: 'demo-model',
      LODESTAR_SCOPE_POLICY: 'off',
      LODESTAR_RECONCILE_INTERVAL_MS: '0',
      LODESTAR_WRITE_TOOLS: 'on',
    }
    const noop = (): void => {}
    const logger = { fatal: noop, error: noop, warn: noop, info: noop, debug: noop, trace: noop, child: () => logger }
    const composed = await compose({ settings: readSettings(env).settings, capset, store, logger: logger as never })
    cleanups.push(async () => {
      composed.reconcileLoop.stop()
      composed.approvalSweeper.stop()
      await composed.app.close()
    })

    await store.createConversation({ id: 'conv-1', actorId: 'u1', title: 't', createdAt: '2026-12-01T00:00:00.000Z' })
    await store.create({ id: 'run-1', actorId: 'u1', status: 'Running', createdAt: '2026-12-01T00:00:00.000Z', conversationId: 'conv-1' })

    // 装配产物里那一条接线：`toolCallRecorder` → `items.toolCall` → `confirmationOf` → registry。
    const factory = composed.runnerOptions.toolCallRecorder
    expect(factory).toBeTypeOf('function')
    factory!('run-1').recordToolCall('call-1', 'device.add', DEVICE_ARGS)

    const item = await waitFor(async () => (await store.items('conv-1')).find((entry) => entry.type === 'function_call'), 'function_call 条目')
    expect(item.payload).toMatchObject({ summary: '将新增设备：sn=001，名称=一期4号泵，type=3，state=1', card: 'create' })
  })
})

describe('S6: a suspended call is readable with its summary', () => {
  // 挂起那条路走的是 `requestApproval`（runtime 的 `tool-adapter.ts:64-74` 在 `approvalRequester`
  // 处就先 return，`:79` 的 `recordToolCall` 走不到），所以摘要必须由 requester 那条线补上。
  // **这一条必须走真实 `compose()`**：手接线只能证明 requester 自己会渲染，证明不了装配方把它接上了。
  it('shows payload.summary and payload.card on the one pending function_call', async () => {
    const store = new MemoryRunStore()
    const calls = { count: 0 }
    const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

    function assistant(): AssistantMessage {
      return {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'device.add', arguments: JSON.parse(DEVICE_ARGS) }],
        api: 'openai-completions',
        provider: 'fake',
        model: 'fake-model',
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: Date.now(),
      } as unknown as AssistantMessage
    }
    const streamFn = ((_model: unknown, _context: unknown) => {
      calls.count += 1
      const first = calls.count === 1
      const message = first
        ? assistant()
        : ({
            ...assistant(),
            content: [{ type: 'text', text: '请在面板上批准这次新增。' }],
            stopReason: 'stop',
          } as unknown as AssistantMessage)
      return {
        async *[Symbol.asyncIterator]() {
          // 不发流式事件：loop 直接取 `result()`。
        },
        result: async () => message,
      }
    }) as unknown as StreamFn

    const dir = mkdtempSync(join(tmpdir(), 'lodestar-summary-s6-'))
    const capset = {
      kind: 'index',
      manifest: { name: 'demo', version: '1.0.0' },
      registry: new ToolRegistry().register({ manifest: deviceManifest, binding: deviceBinding }),
      diagnostics: [],
      members: [{ dir: 'device', manifest: { name: 'device', version: '1.0.0' }, toolCount: 1 }],
      dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
    } as unknown as LoadedCapset
    const env: EnvSource = {
      BACKEND_BASE_URL: 'http://backend.test',
      CAPSET_DIR: dir,
      MODEL_BASE_URL: 'http://model.test',
      MODEL_API_KEY: 'model-key',
      MODEL_ID: 'demo-model',
      LODESTAR_SCOPE_POLICY: 'off',
      LODESTAR_RECONCILE_INTERVAL_MS: '0',
      LODESTAR_WRITE_TOOLS: 'on',
      CONFIRMATION_SECRET: 's2-approval-secret',
    }
    const noop = (): void => {}
    const logger = { fatal: noop, error: noop, warn: noop, info: noop, debug: noop, trace: noop, child: () => logger }
    const composed = await compose({ settings: readSettings(env).settings, capset, store, logger: logger as never })
    cleanups.push(async () => {
      composed.reconcileLoop.stop()
      composed.approvalSweeper.stop()
      await composed.hub.shutdown(3000)
      await composed.app.close()
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        // Windows 上偶发 EPERM：临时目录留着不影响结论。
      }
    })

    // 真实装配产物，只把「模型怎么答」换成桩：hub / 条目 / 挂起 / 摘要接线全是 `compose()` 给的。
    const runner = createAgentRunner({ ...composed.runnerOptions, streamFn, model: fakeModel })
    await store.createConversationWithSystem(
      { id: 'conv-1', actorId: 'u1', title: 't', createdAt: '2026-12-01T00:00:00.000Z' },
      {
        conversationId: 'conv-1',
        runId: null,
        type: 'system',
        payload: { content: '你是航标' },
      }
    )

    await composed.hub.start('run-1', '新增一台设备', { id: 'u1', name: 'alice' }, runner('run-1', actor(), { conversationId: 'conv-1' }), {
      conversationId: 'conv-1',
    })

    // 等那条待批的 `function_call` 落库（`requestApproval` 写，含摘要与卡类别）。
    const item = await waitFor(
      async () => (await store.items('conv-1')).find((entry) => entry.type === 'function_call' && entry.approval_status === 'pending'),
      '待批的 function_call 条目'
    )
    expect(item.payload).toMatchObject({ summary: '将新增设备：sn=001，名称=一期4号泵，type=3，state=1', card: 'create' })

    const response = await composed.app.inject({ method: 'GET', url: '/conversations/conv-1/items', headers: alice })
    const page = response.json() as { items: Array<{ type: string; call_id: string | null; payload: Record<string, unknown> }> }
    // 同一个 `call_id` 只能有一条 `function_call`：挂起路径的唯一写入者是 `requestApproval`，
    // 若有人为了「顺便让 recorder 也记一笔」再加一次 append，面板会把同一张卡渲染两遍。
    const pending = page.items.filter((entry) => entry.type === 'function_call' && entry.call_id === 'call-1')
    expect(pending).toHaveLength(1)
    expect(pending[0]?.payload.summary).toBe('将新增设备：sn=001，名称=一期4号泵，type=3，state=1')
    expect(pending[0]?.payload.card).toBe('create')
  })
})
