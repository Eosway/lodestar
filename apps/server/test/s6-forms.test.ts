import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { TERMINAL_STATUSES, type SseEnvelope } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import { ToolRegistry, type Transport } from '@eosway/lodestar-runtime'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'

import { createAgentRunner } from '../src/agent-runner.js'
import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { createApprovalRequester } from '../src/run/approval-requester.js'
import { RunStoreAuditSink } from '../src/store-audit.js'
import { RunHub, type RunTask } from '../src/run/index.js'
import { loadConversationItems } from '../src/run/items-source.js'
import { MemoryRunStore, SqliteRunStore, type ConversationRecord, type RunStore } from '../src/store/index.js'

/**
 * S6 人填表 → 待批调用：`POST /conversations/:id/forms`。
 *
 * 这个文件钉的是「一步交底」这条线上的六件事：
 *   1. 落两条条目（`form_submission` 在前、`function_call` 在后），`seq` 连续、审批列 pending；
 *   2. 调用条目带资产的 `arguments`，卡与摘要按资产渲染；
 *   3. 入参不合资产 → 400，且一条都不写；
 *   4. 越权（404）、未知工具（404）、多余键（400，不许客户端自带 `callId`）；
 *   5. 幂等：同一把 `Idempotency-Key` 只落一次——换一个 store 实例也一样（锚在库里）；
 *   6. 批准后建出的那一轮跑到终态，提交与调用两条都还在。
 *
 * 这里不起 runner 的工具执行链（S6b 已经把它钉住了）：本卡要证的是「提交这一步」与
 * 「批准能把这一轮接上」，跑模型与执行工具都不属于这两件事。
 */
const CONVERSATION_ID = 'conv-forms'
const OTHER_CONVERSATION_ID = 'conv-other'

const alice = {
  authorization: 'Bearer alice-token',
  'x-lodestar-user': 'v1;id=u1;u=alice',
  'x-lodestar-permissions': 'alarm:close',
}

const bob = {
  authorization: 'Bearer bob-token',
  'x-lodestar-user': 'v1;id=u2;u=bob',
  'x-lodestar-permissions': 'alarm:close',
}

const CARD = { title: '关闭报警', fields: [{ name: 'alarmId', label: '报警编号' }] }

const closeManifest = {
  name: 'alarm.close',
  version: '1.0.0',
  title: '关闭报警',
  description: '把指定报警置为已处置。',
  domain: 'alarm',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  executionPlane: 'backend',
  reversibility: 'compensatable',
  permissions: ['alarm:close'],
  inputSchema: { type: 'object', required: ['alarmId'], properties: { alarmId: { type: 'string' } } },
  outputSchema: { type: 'object' },
  semantics: { effect: '关闭报警' },
  confirmation: { required: true, ttlSeconds: 120, summaryTemplate: '关闭报警 {{alarmId}}', card: CARD },
  idempotency: { required: true },
  timeoutMs: 15000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

const closeBinding: Binding = {
  tool: 'alarm.close',
  request: { type: 'http', method: 'POST', path: '/api/alert/data/close' },
}

const VALUES = { alarmId: 'A001', note: '现场确认' }

/** 资产的校验器在这里就是「必须有 alarmId」：真 Ajv 校验器由 S5a 的资产用例覆盖。 */
const validateInput = (value: unknown) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, errors: ['values 必须是对象'] } as const
  }
  const record = value as Record<string, unknown>
  return typeof record.alarmId === 'string' && record.alarmId.length > 0
    ? ({ ok: true } as const)
    : ({ ok: false, errors: ['alarmId is required'], missing: ['alarmId'] } as const)
}

interface Loop {
  readonly hub: RunHub
  readonly app: FastifyInstance
  readonly store: RunStore
  submit(
    body: Record<string, unknown>,
    headers?: Record<string, string>,
    conversationId?: string
  ): Promise<{ statusCode: number; body: Record<string, unknown> }>
  approve(conversationId: string, itemId: string): Promise<{ statusCode: number; body: Record<string, unknown> }>
}

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function conversation(id: string, actorId: string): ConversationRecord {
  return { id, actorId, createdAt: '2026-12-01T00:00:00.000Z' }
}

async function createLoop(target: RunStore = new MemoryRunStore(), seed = true, logger: unknown = false): Promise<Loop> {
  const store = target
  // 判据 5 的第二个 store 实例要开在同一个库文件上，这时会话已经在库里了，不再建一遍。
  if (seed) {
    for (const [id, actorId] of [
      [CONVERSATION_ID, 'u1'],
      [OTHER_CONVERSATION_ID, 'u2'],
    ] as const) {
      await store.createConversationWithSystem(conversation(id, actorId), {
        conversationId: id,
        runId: null,
        type: 'system',
        payload: { content: '你是航标' },
      })
    }
  }

  const hub = new RunHub({ store })
  const registry = new ToolRegistry().register({ manifest: closeManifest, binding: closeBinding, validateInput })

  // 批准之后那一轮跑什么不属于本卡：收到 `run.start` 就立刻收口完成，只要「接上了」。
  const createTask =
    (runId: string): RunTask =>
    async (_input, emit) => {
      emit({ type: 'run.start', payload: { runId } } as SseEnvelope)
      emit({ type: 'run.end', payload: { status: 'completed' } } as SseEnvelope)
    }

  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: logger as never,
    createTask: (runId) => createTask(runId),
    tools: {
      get: (name: string) => {
        const tool = registry.get(name)
        if (tool === undefined) return undefined
        return { permissions: tool.manifest.permissions, validateInput: tool.validateInput, confirmation: tool.manifest.confirmation }
      },
    },
    approvalTtlMs: 600_000,
  })

  cleanups.push(async () => {
    await hub.shutdown(3000)
    await app.close()
  })

  return {
    hub,
    app,
    store,
    submit: async (body, headers = alice, conversationId = CONVERSATION_ID) => {
      const response = await app.inject({
        method: 'POST',
        url: `/conversations/${conversationId}/forms`,
        headers,
        payload: body,
      })
      return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
    },
    approve: async (conversationId, itemId) => {
      const response = await app.inject({
        method: 'POST',
        url: `/conversations/${conversationId}/items/${itemId}/approval`,
        headers: alice,
        payload: { decision: 'approve' },
      })
      return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
    },
  }
}

async function waitFor<T>(read: () => Promise<T | undefined> | T | undefined, missing: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${missing}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('submitting a form: the submission and the pending call land together', () => {
  it('judge 1: writes both items with consecutive seq and leaves the call pending', async () => {
    const loop = await createLoop()
    const accepted = await loop.submit({ tool: 'alarm.close', values: VALUES })
    expect(accepted.statusCode).toBe(201)

    const items = await loop.store.items(CONVERSATION_ID)
    const form = items.find((item) => item.type === 'form_submission')
    const call = items.find((item) => item.type === 'function_call')

    expect(form).toBeDefined()
    expect(call).toBeDefined()
    // 会话首条 system 占 seq 0，因此这两条恒为 1 与 2——写成字面量，免得「相邻」变成唯一的判据。
    expect(form!.seq).toBe(1)
    expect(call!.seq).toBe(2)
    expect(form!.seq + 1).toBe(call!.seq)
    expect(call!.call_id).toBeTruthy()
    expect(call!.approval_status).toBe('pending')
    expect(form!.id).toBe(accepted.body.formItemId)
    expect(call!.id).toBe(accepted.body.itemId)
    expect(call!.seq).toBe(accepted.body.seq)
    expect(await loop.store.pendingApprovalCount(CONVERSATION_ID)).toBe(1)
  })

  it('judge 2: the call carries the asset arguments, its card and the rendered summary', async () => {
    const loop = await createLoop()
    await loop.submit({ tool: 'alarm.close', values: VALUES })

    const call = (await loop.store.items(CONVERSATION_ID)).find((item) => item.type === 'function_call')!
    const payload = call.payload as Record<string, unknown>
    expect(payload.name).toBe('alarm.close')
    expect(JSON.parse(payload.arguments as string)).toEqual(VALUES)
    expect(payload.summary).toBe('关闭报警 A001')
    expect(payload.card).toEqual(CARD)

    const form = (await loop.store.items(CONVERSATION_ID)).find((item) => item.type === 'form_submission')!
    expect(form.payload).toEqual({ tool: 'alarm.close', values: VALUES })
    expect(form.run_id).toBeNull()
  })

  it('judge 3: values that miss the asset schema are refused and nothing is written', async () => {
    const loop = await createLoop()
    const rejected = await loop.submit({ tool: 'alarm.close', values: { note: '少了编号' } })

    expect(rejected.statusCode).toBe(400)
    expect(rejected.body.error).toBe('invalid_arguments')
    expect(rejected.body.details).toEqual({ errors: ['alarmId is required'], missing: ['alarmId'] })
    expect(await loop.store.items(CONVERSATION_ID)).toHaveLength(1)
    expect(await loop.store.pendingApprovalCount(CONVERSATION_ID)).toBe(0)
  })

  it('judge 5: a store that cannot write the call leaves no orphan submission', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { DatabaseSync } = await import('node:sqlite')
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-forms-atomic-'))
    const dbPath = join(dir, 'runs.db')

    try {
      // 先让 store 建出表，再挂一个只在「挂起那条调用」上炸的触发器：这样失败点在第二步，
      // 正好验证第一步（提交条目）会不会被留在库里。
      const boot = new SqliteRunStore(dbPath)
      boot.close()
      const raw = new DatabaseSync(dbPath)
      raw.exec(
        "CREATE TRIGGER boom BEFORE INSERT ON items WHEN NEW.type = 'function_call' AND NEW.approval_status = 'pending' " +
          "BEGIN SELECT RAISE(ABORT, 'boom'); END"
      )
      raw.close()

      const store = new SqliteRunStore(dbPath)
      const loop = await createLoop(store)
      try {
        const failed = await loop.submit({ tool: 'alarm.close', values: VALUES })
        expect(failed.statusCode).toBe(500)
        // 只剩建会话时写下的那条 system：提交条目跟着事务一起回滚了。
        const items = await store.items(CONVERSATION_ID)
        expect(items.map((item) => item.type)).toEqual(['system'])
        expect(await store.pendingApprovalCount(CONVERSATION_ID)).toBe(0)
      } finally {
        await loop.hub.shutdown(3000)
        await loop.app.close()
        store.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('judge I3: the log line names the tool but never the values, and a broken log cannot fail the write', async () => {
    const lines: string[] = []
    const pino = (await import('pino')).default
    const logger = pino({ level: 'warn' }, { write: (line: string) => lines.push(line) })

    const loop = await createLoop(new MemoryRunStore(), true, logger)
    const accepted = await loop.submit({ tool: 'alarm.close', values: VALUES })
    expect(accepted.statusCode).toBe(201)

    const joined = lines.join('\n')
    expect(joined).toContain('alarm.close')
    expect(joined).toContain(accepted.body.formItemId as string)
    // I3：值里有现场备注，日志里一个字都不许出现。
    expect(joined).not.toContain('A001')
    expect(joined).not.toContain('现场确认')

    // M3：日志写抛错时结果必须是 201（条目已经落库），不能因为旁路失败让客户端重发。
    // 用原型继承而不是展开：pino 的 child 不是可枚举自有属性，展开会让 Fastify 判它「不是 logger」。
    // 只让**我们那条**日志抛：Fastify 自己的请求日志也走 info，全抛会连请求都进不来。
    const broken: Record<string, unknown> = Object.create(logger) as Record<string, unknown>
    broken.warn = (payload: unknown, message?: string) => {
      if (message === '表单提交已落库') throw new Error('log sink down')
      return logger.warn(payload, message)
    }
    const other = await createLoop(new MemoryRunStore(), true, broken)
    const written = await other.submit({ tool: 'alarm.close', values: VALUES })
    expect(written.statusCode).toBe(201)
    expect(await other.store.items(CONVERSATION_ID)).toHaveLength(3)
  })

  it('judge 4: another actor, an unknown tool and a body that carries callId are all refused', async () => {
    const loop = await createLoop()
    const foreign = await loop.submit({ tool: 'alarm.close', values: VALUES }, bob)
    expect(foreign.statusCode).toBe(404)
    expect(foreign.body.error).toBe('conversation_not_found')

    const unknown = await loop.submit({ tool: 'alarm.nope', values: VALUES })
    expect(unknown.statusCode).toBe(404)
    expect(unknown.body.error).toBe('tool_not_found')

    // I1：客户端不许自带调用 id——多一个键就整体拒绝，不静默忽略。
    const smuggled = await loop.submit({ tool: 'alarm.close', values: VALUES, callId: 'call-client' })
    expect(smuggled.statusCode).toBe(400)
    expect(smuggled.body.error).toBe('invalid_body')

    // 同一个守卫的另一半：声称「已批准」也必须被拒——审批状态只能由裁决端点写。
    const preApproved = await loop.submit({ tool: 'alarm.close', values: VALUES, approval_status: 'approved' })
    expect(preApproved.statusCode).toBe(400)
    expect(preApproved.body.error).toBe('invalid_body')

    expect(await loop.store.items(CONVERSATION_ID)).toHaveLength(1)
  })

  it('judge 5a: the same Idempotency-Key lands once inside one instance', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-forms-'))
    const dbPath = join(dir, 'runs.db')
    const headers = { ...alice, 'idempotency-key': 'form-key-1' }

    let first: { statusCode: number; body: Record<string, unknown> }
    try {
      // 第一个实例：一次提交落两条，第二次同键重发只回既有两条。
      const storeA = new SqliteRunStore(dbPath)
      const loopA = await createLoop(storeA)
      try {
        first = await loopA.submit({ tool: 'alarm.close', values: VALUES }, headers)
        expect(first.statusCode).toBe(201)

        const again = await loopA.submit({ tool: 'alarm.close', values: VALUES }, headers)
        expect(again.statusCode).toBe(200)
        expect(again.body.itemId).toBe(first.body.itemId)
        expect(again.body.formItemId).toBe(first.body.formItemId)
        expect(await storeA.items(CONVERSATION_ID)).toHaveLength(3)
      } finally {
        await loopA.hub.shutdown(3000)
        await loopA.app.close()
        storeA.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('judge 5b: the anchor lives in the database, so a second store instance also lands once', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-forms-instance-'))
    const dbPath = join(dir, 'runs.db')
    const headers = { ...alice, 'idempotency-key': 'form-key-across' }

    let first: { statusCode: number; body: Record<string, unknown> }
    try {
      const storeA = new SqliteRunStore(dbPath)
      const loopA = await createLoop(storeA)
      try {
        first = await loopA.submit({ tool: 'alarm.close', values: VALUES }, headers)
        expect(first.statusCode).toBe(201)
      } finally {
        await loopA.hub.shutdown(3000)
        await loopA.app.close()
        storeA.close()
      }

      // 锚在库里，不在进程里：换了实例（也就是换了一个进程的内存）同键仍只回那两条。
      const storeB = new SqliteRunStore(dbPath)
      const loopB = await createLoop(storeB, false)
      try {
        const third = await loopB.submit({ tool: 'alarm.close', values: VALUES }, headers)
        expect(third.statusCode).toBe(200)
        expect(third.body.itemId).toBe(first!.body.itemId)
        expect(await storeB.items(CONVERSATION_ID)).toHaveLength(3)
      } finally {
        await loopB.hub.shutdown(3000)
        await loopB.app.close()
        storeB.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('judge 5c: two concurrent submissions with the same key still land once', async () => {
    const loop = await createLoop()
    const headers = { ...alice, 'idempotency-key': 'form-key-race' }

    // 真并发：两个请求同时进事件循环。sqlite 单连接 + BEGIN IMMEDIATE 把写串起来，
    // 内存实现则整段同步——所以这条测的是「行为」，不是「窗口」；
    // 唯一索引那道 backstop 另有专测（见 describe「幂等锚」）。
    const [left, right] = await Promise.all([
      loop.submit({ tool: 'alarm.close', values: VALUES }, headers),
      loop.submit({ tool: 'alarm.close', values: VALUES }, headers),
    ])

    const codes = [left.statusCode, right.statusCode].sort()
    expect(codes).toEqual([200, 201])
    expect(left.body.itemId).toBe(right.body.itemId)
    expect(await loop.store.items(CONVERSATION_ID)).toHaveLength(3)
  })
  it('judge 6: approving the submission starts a round that reaches a terminal status', async () => {
    const loop = await createLoop()
    const accepted = await loop.submit({ tool: 'alarm.close', values: VALUES })

    const decided = await loop.approve(CONVERSATION_ID, accepted.body.itemId as string)
    expect(decided.statusCode).toBe(202)

    const runId = decided.body.runId as string
    await waitFor(async () => {
      const run = await loop.store.get(runId)
      return run !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(run.status) ? true : undefined
    }, `run 收口：${runId}`)

    const call = await loop.store.itemById(CONVERSATION_ID, accepted.body.itemId as string)
    expect(call?.approval_status).toBe('approved')
    // 提交条目也还在：批准不吞掉「人填了什么」。
    expect(await loop.store.itemById(CONVERSATION_ID, accepted.body.formItemId as string)).toBeDefined()
  })
})

const SECRET = 's6-forms-secret'
const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

function assistant(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'toolUse'): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'fake',
    model: 'fake-model',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    stopReason,
    timestamp: Date.now(),
  } as unknown as AssistantMessage
}

/** 第一次请求要求调用被批准的工具；之后每一次都只回一句话。 */
function scriptedStream(contexts: unknown[]): StreamFn {
  return ((_model: unknown, context: unknown) => {
    contexts.push(context)
    const first = contexts.length === 1
    if (first) {
      return {
        async *[Symbol.asyncIterator]() {
          // 不产流式事件：loop 直接取 result()。
        },
        result: async () => assistant([{ type: 'toolCall', id: 'call-1', name: 'alarm.close', arguments: { alarmId: 'A001' } as never }]),
      }
    }
    const reply = '已按你的填表执行。'
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'start', partial: assistant([]) }
        yield { type: 'text_delta', partial: assistant([{ type: 'text', text: reply }]), delta: reply }
      },
      result: async () => assistant([{ type: 'text', text: reply }], 'stop'),
    }
  }) as unknown as StreamFn
}
/**
 * F6 端到端要一条真链路：提交 → 批准 → 新一轮真的执行那次调用。
 *
 * 与上面的 `createLoop` 分开写：那个 harness 只证「提交这一步」，这一条要模型与工具都动起来，
 * 混在一起会让「提交」的用例也被 runner 拖慢、被 runner 的失败连坐。
 */
async function createRealLoop(): Promise<
  Loop & { readonly invocations: (runId: string) => Promise<readonly unknown[]>; readonly requests: { count: number } }
> {
  const store = new MemoryRunStore()
  await store.createConversationWithSystem(conversation(CONVERSATION_ID, 'u1'), {
    conversationId: CONVERSATION_ID,
    runId: null,
    type: 'system',
    payload: { content: '你是航标' },
  })

  const hub = new RunHub({
    store,
    requiresApproval: (toolName: string) => toolName === closeManifest.name,
  })
  const contexts: unknown[] = []
  const requests = { count: 0 }
  const transport: Transport = {
    async request() {
      requests.count += 1
      return { status: 200, data: { code: 0, data: { closed: ['A001'] } } }
    },
  }

  const runner = createAgentRunner({
    registry: new ToolRegistry().register({ manifest: closeManifest, binding: closeBinding, validateInput }),
    createTransport: () => transport,
    // F6 要在库里看到调用账本：审计走 store，而不是内存 sink。
    audit: new RunStoreAuditSink(store),
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn: scriptedStream(contexts),
    systemPrompt: '你是航标',
    confirmationSecret: SECRET,
    approvalRequester: (runId: string) => createApprovalRequester({ store, suspender: hub, runId, approvalTtlMs: 600_000 }),
    items: { load: (conversationId: string) => loadConversationItems(store, conversationId) },
    approval: { store, secret: SECRET },
  })

  const registry = new ToolRegistry().register({ manifest: closeManifest, binding: closeBinding, validateInput })
  const app = createHttpServer({
    hub,
    identity: createHeaderIdentityResolver(),
    heartbeatMs: 60_000,
    logger: false,
    createTask: (runId, view, taskOptions) => runner(runId, view, taskOptions),
    tools: {
      get: (name: string) => {
        const tool = registry.get(name)
        if (tool === undefined) return undefined
        return { permissions: tool.manifest.permissions, validateInput: tool.validateInput, confirmation: tool.manifest.confirmation }
      },
    },
    approvalTtlMs: 600_000,
  })

  cleanups.push(async () => {
    await hub.shutdown(3000)
    await app.close()
  })

  return {
    hub,
    app,
    store,
    submit: async (body, headers = alice, conversationId = CONVERSATION_ID) => {
      const response = await app.inject({ method: 'POST', url: `/conversations/${conversationId}/forms`, headers, payload: body })
      return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
    },
    approve: async (conversationId, itemId) => {
      const response = await app.inject({
        method: 'POST',
        url: `/conversations/${conversationId}/items/${itemId}/approval`,
        headers: alice,
        payload: { decision: 'approve' },
      })
      return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
    },
    invocations: async (runId: string) => store.toolInvocations(runId),
    requests,
  }
}

describe('F6: a submitted form really runs once it is approved', () => {
  it('approving executes the tool and leaves a tool_invocations row; rejecting never executes it', async () => {
    const loop = await createRealLoop()

    const accepted = await loop.submit({ tool: 'alarm.close', values: { alarmId: 'A001' } })
    expect(accepted.statusCode).toBe(201)

    const decided = await loop.approve(CONVERSATION_ID, accepted.body.itemId as string)
    expect(decided.statusCode).toBe(202)
    const runId = decided.body.runId as string
    await waitFor(async () => {
      const run = await loop.store.get(runId)
      return run !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(run.status) ? true : undefined
    }, `run 收口：${runId}`)

    // 工具真的执行了一次：有调用账本、上游被打了一次。
    const invocations = await loop.invocations(runId)
    expect(invocations).toHaveLength(1)
    expect(loop.requests.count).toBe(1)
    const output = (await loop.store.items(CONVERSATION_ID)).find((item) => item.type === 'function_call_output')
    expect(output?.payload).toMatchObject({ is_error: false })

    // 驳回：条目落 rejected、有驳回结果，但工具一次都不再执行。
    const second = await loop.submit({ tool: 'alarm.close', values: { alarmId: 'A002' } })
    const rejected = await loop.app.inject({
      method: 'POST',
      url: `/conversations/${CONVERSATION_ID}/items/${second.body.itemId as string}/approval`,
      headers: alice,
      payload: { decision: 'reject' },
    })
    expect(rejected.statusCode).toBe(202)
    const rejectRunId = (rejected.json() as { runId: string }).runId
    await waitFor(async () => {
      const run = await loop.store.get(rejectRunId)
      return run !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(run.status) ? true : undefined
    }, `驳回那一轮收口：${rejectRunId}`)

    expect(loop.requests.count).toBe(1)
    expect(await loop.store.toolInvocations(rejectRunId)).toHaveLength(0)
    const declined = await loop.store.itemById(CONVERSATION_ID, second.body.itemId as string)
    expect(declined?.approval_status).toBe('rejected')
  })
})

describe('幂等锚：唯一索引是第二道防线，自己也有覆盖', () => {
  it('the unique index refuses a second call pointing at the same submission', async () => {
    // 应用层「先查既有行」挡掉的是**正常重发**；这条测的是它被绕开时（并发、或将来某条
    // 新写入路径忘了查）库还挡不挡得住——所以直接走 `appendItem`，故意跳过 `createFormCall`。
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'lodestar-forms-anchor-'))
    const store = new SqliteRunStore(join(dir, 'runs.db'))

    try {
      await store.createConversationWithSystem(conversation(CONVERSATION_ID, 'u1'), {
        conversationId: CONVERSATION_ID,
        runId: null,
        type: 'system',
        payload: { content: '你是航标' },
      })

      const first = await store.createFormCall({
        conversationId: CONVERSATION_ID,
        runId: null,
        tool: 'alarm.close',
        values: VALUES,
        callId: 'call-anchor-1',
        expiresAt: Date.now() + 60_000,
      })

      // 第二条调用声称同一个来源提交：`(conversation_id, source_item_id)` 唯一索引必须拒。
      const duplicate = await store.appendItem({
        ...first.callItem,
        id: 'fc_duplicate',
        seq: first.callItem.seq + 1,
        call_id: 'call-anchor-2',
      })
      expect(duplicate).toBe(false)
      expect((await store.items(CONVERSATION_ID)).filter((item) => item.type === 'function_call')).toHaveLength(1)
    } finally {
      store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
