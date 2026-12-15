import { readFileSync } from 'node:fs'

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
import { MemoryRunStore, type RunStore } from '../src/store/index.js'
import { RunStoreAuditSink } from '../src/store-audit.js'
import { RunHub } from '../src/run/index.js'

/**
 * 缺参收口：终态 `completed` + `run.end.needsInput`，但**失败痕迹不许消失**。
 *
 * 这条线最容易做错的地方是把「终态改绿」当成「这次调用成功了」——条目里那条
 * `function_call_output` 仍要记着 `INVALID_ARGUMENT`，否则历史回放里那一轮会变成
 * 「模型什么都没做就答了」。
 */

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const actor = (id = 'u1'): RequestIdentity => ({ actor: { id, name: 'alice', permissions: ['alarm:read'] } }) as unknown as RequestIdentity
const owner = (id = 'u1'): { id: string; name: string } => ({ id, name: 'alice' })
const alice = { authorization: 'Bearer alice-token', 'x-lodestar-user': 'v1;id=u1;u=alice', 'x-lodestar-permissions': 'alarm:read' }

/**
 * 一个必填 `siteId` 的只读工具：**类型错与缺参都由 ajv 真的判出来**。
 *
 * 用 `compileCapset` 而不是手工 `register`：手工注册的项没有 `validateInput`
 * （`registry.ts` 的缺省是「没编译过就不校验」），那样「缺参」根本不会被内核拒绝，
 * 用例会变成在测一个不存在的拦截。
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

/**
 * 按脚本回放模型：`calls` 里的每一项是一次工具调用的参数；跑完这些之后回一句正文。
 *
 * 工具的参数原样交给 pi（它再交给 runtime 的校验器），所以「缺参」与「类型错」都是**真的**
 * 由 ajv 判出来的，不是测试自己造的字符串。
 */
function scriptedStream(calls: readonly Record<string, unknown>[]): StreamFn {
  let index = 0
  return ((_model: unknown, _context: unknown) => {
    const args = calls[index]
    index += 1
    const message =
      args === undefined
        ? assistant([{ type: 'text', text: '缺的参数已经列好了，请补齐后我再查。' }], 'stop')
        : assistant([{ type: 'toolCall', id: `call-${index}`, name: 'alarm.query', arguments: args as never }])
    return {
      async *[Symbol.asyncIterator]() {
        // 不发流式事件：loop 直接取 `result()`。
      },
      result: async () => message,
    }
  }) as unknown as StreamFn
}

interface Loop {
  readonly store: RunStore
  readonly hub: RunHub
  readonly app: ReturnType<typeof createHttpServer>
  readonly run: (runId: string, conversationId?: string) => Promise<void>
  readonly runEnd: (runId: string) => Promise<Record<string, unknown>>
}

async function createLoop(calls: readonly Record<string, unknown>[]): Promise<Loop> {
  const store = new MemoryRunStore()
  const hub = new RunHub({ store })
  // 编译产物自带 `validateInput`：缺参与类型错都由内核的 ajv 校验器判，与生产同一条路。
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
    streamFn: scriptedStream(calls),
    systemPrompt: BASE_SYSTEM_PROMPT,
    toolCallRecorder: (runId) => items.toolCall(runId),
    // 复合 recorder：与 `compose.ts` 同一形状（两条出口共用一次回调）。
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
  cleanups.push(async () => {
    await hub.shutdown(3000)
    await app.close()
  })

  let sequence = 0
  return {
    store,
    hub,
    app,
    run: async (runId: string, conversationId?: string) => {
      if (conversationId !== undefined) {
        await store.createConversationWithSystem(
          { id: conversationId, actorId: 'u1', title: 't', createdAt: '2026-12-01T00:00:00.000Z' },
          { conversationId, runId: null, type: 'system', payload: { content: BASE_SYSTEM_PROMPT } }
        )
      }
      sequence += 1
      await hub.start(runId, '查一下一期 3 号泵的报警', owner(), runner(runId, actor(), ...(conversationId === undefined ? [] : [{ conversationId }])), {
        ...(conversationId === undefined ? {} : { conversationId }),
      })
    },
    runEnd: async (runId: string) => {
      const deadline = Date.now() + 3000
      for (;;) {
        const events = await store.events(runId)
        const end = events.find((event) => event.type === 'run.end')
        if (end !== undefined) return end.payload as Record<string, unknown>
        if (Date.now() > deadline) throw new Error(`等待超时：run.end：${runId}`)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    },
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

describe('Y0: the kernel validator stays the enforcement point', () => {
  it('refuses a missing required field and reports it, while a type error carries no missing list', () => {
    const validate = capset.registry.get('alarm.query')?.validateInput
    expect(typeof validate).toBe('function')

    const missing = validate?.({}) as { ok: boolean; missing?: readonly string[] }
    expect(missing.ok).toBe(false)
    // 缺参清单来自 ajv 的结构化信息（`params.missingProperty`），不是从英文文案里抠出来的。
    expect(missing.missing).toStrictEqual(['siteId'])

    const typeError = validate?.({ siteId: 'three' }) as { ok: boolean; missing?: readonly string[] }
    expect(typeError.ok).toBe(false)
    // 「填了但类型不对」与「没填」是两件事：键根本不存在，不是空数组。
    expect(Object.hasOwn(typeError, 'missing')).toBe(false)
  })
})
describe('Y1: a round whose only failure is a missing argument ends as completed, and keeps the failure on record', () => {
  it('lands completed with needsInput, while the output entry still carries INVALID_ARGUMENT', async () => {
    const loop = await createLoop([{}])
    await loop.run('run-1', 'conv-1')
    await waitTerminal(loop.store, 'run-1')

    expect((await loop.store.get('run-1'))?.status).toBe('Completed')
    expect(await loop.runEnd('run-1')).toEqual({ status: 'completed', needsInput: true })

    // 失败痕迹不许消失：终态改绿不等于那次调用成功。
    const output = (await loop.store.items('conv-1')).find((item) => item.type === 'function_call_output')
    expect(output?.payload).toMatchObject({ is_error: true, code: 'INVALID_ARGUMENT' })
  })
})

describe('Y2: one success is enough to drop the needsInput flag', () => {
  it('ends completed without the key when a later call succeeds', async () => {
    // 第一轮缺参、第二轮参数齐全：`succeeded > 0` 之后这条收口不再是「等用户补参」。
    const loop = await createLoop([{}, { siteId: 3 }])
    await loop.run('run-2', 'conv-2')
    await waitTerminal(loop.store, 'run-2')

    expect((await loop.store.get('run-2'))?.status).toBe('Completed')
    const end = await loop.runEnd('run-2')
    expect(end.status).toBe('completed')
    expect(Object.hasOwn(end, 'needsInput')).toBe(false)
  })
})

describe('Y2b: a missing argument does not launder a real failure', () => {
  it('stays failed when one call is short of arguments and another is plain wrong', async () => {
    // 两次全失败，只有一次是缺参：这不是「等你补参数」，是模型把调用写错了两次。
    // 只要少一次就不算缺参收口——否则「缺参」会变成给一切失败开绿灯的通行证。
    const loop = await createLoop([{}, { siteId: 'three' }])
    await loop.run('run-2b', 'conv-2b')
    await waitTerminal(loop.store, 'run-2b')

    expect((await loop.store.get('run-2b'))?.status).toBe('Failed')
    const end = await loop.runEnd('run-2b')
    expect(end.status).toBe('failed')
    expect(Object.hasOwn(end, 'needsInput')).toBe(false)
  })
})

describe('Y3: a type error is not a missing argument', () => {
  it('ends failed when the only failure is a wrong type', async () => {
    // `siteId` 是 number：给字符串是**填了但类型不对**，与「没填」是两件事。
    const loop = await createLoop([{ siteId: 'three' }])
    await loop.run('run-3', 'conv-3')
    await waitTerminal(loop.store, 'run-3')

    expect((await loop.store.get('run-3'))?.status).toBe('Failed')
    const end = await loop.runEnd('run-3')
    expect(end.status).toBe('failed')
    expect(Object.hasOwn(end, 'needsInput')).toBe(false)
  })
})

describe('Y4: the prompt tells the model to stop and list the missing fields', () => {
  it('carries the sentence, and a new conversation stores it as its seq=0 system item', async () => {
    expect(BASE_SYSTEM_PROMPT).toContain('工具回报缺少参数时，把缺少的字段原样列给用户并停下，不要猜值重试。')

    const loop = await createLoop([])
    const response = await loop.app.inject({ method: 'POST', url: '/conversations', headers: alice, payload: { title: '新会话' } })
    expect(response.statusCode).toBe(201)
    const conversationId = (response.json() as { conversationId: string }).conversationId
    const system = (await loop.store.items(conversationId)).find((item) => item.type === 'system')
    // 这条文本是**用户可见的会话内容**：面板的会话详情里就显示这一段。
    expect((system?.payload as { content?: string }).content).toContain('工具回报缺少参数时，把缺少的字段原样列给用户并停下，不要猜值重试。')
  })
})
