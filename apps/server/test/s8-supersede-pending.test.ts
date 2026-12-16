import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import { ToolRegistry } from '@eosway/lodestar-runtime'

import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { RunHub, type RunTask } from '../src/run/index.js'
import { EXPIRED_APPROVAL_OUTPUT, MemoryRunStore, SqliteRunStore, SUPERSEDED_APPROVAL_OUTPUT, type RunStore } from '../src/store/index.js'

/**
 * s8：表单提交生效时，同一事务里作废该会话旧的待批条目。
 *
 * 缺口：用户点「重新填写」改参数提交后，旧的 pending `function_call` 不动、到期才过期——
 * 同会话并存两条 pending，面板按 seq 取第一条拿到旧卡，更糟的是旧条目在过期前仍可被批准、按旧值执行。
 *
 * 机制：新建表单调用的事务里，把该会话其余 pending 的 `function_call` 置 `expired` +
 * `approval_decided_by='system'` + 一条 `CONFIRMATION_SUPERSEDED` 的 output；幂等命中（200）不作废任何东西。
 * 真 sqlite 库 + 直查 `items` 表；内存实现同语义各跑 S1/S2/S3/S5/S6。
 */

const CONVERSATION_ID = 'conv-s8'
const OTHER_CONVERSATION_ID = 'conv-s8-other'
const OWNER_ID = 'u1'

const alice = {
  authorization: 'Bearer alice-token',
  'x-lodestar-user': 'v1;id=u1;u=alice',
  'x-lodestar-permissions': 'device:write',
}

const CARD = { title: '新增设备', fields: [{ name: 'deviceId', label: '设备编号' }] }

const addManifest = {
  name: 'device.add',
  version: '1.0.0',
  title: '新增设备',
  description: '登记一台设备。',
  domain: 'device',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  executionPlane: 'backend',
  reversibility: 'compensatable',
  permissions: ['device:write'],
  inputSchema: { type: 'object', required: ['deviceId'], properties: { deviceId: { type: 'string' } } },
  outputSchema: { type: 'object' },
  semantics: { effect: '新增设备' },
  confirmation: { required: true, ttlSeconds: 120, summaryTemplate: '新增设备 {{deviceId}}', card: CARD },
  idempotency: { required: true },
  timeoutMs: 15000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

const addBinding: Binding = {
  tool: 'device.add',
  request: { type: 'http', method: 'POST', path: '/api/device/add' },
}

const validateInput = (value: unknown) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: false, errors: ['values 必须是对象'] } as const
  const record = value as Record<string, unknown>
  return typeof record.deviceId === 'string' && record.deviceId.length > 0
    ? ({ ok: true } as const)
    : ({ ok: false, errors: ['deviceId is required'], missing: ['deviceId'] } as const)
}

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** 两个实现归一后的条目行：sqlite 直查表、内存读 `store.items`，字段一一对应。 */
interface Row {
  readonly id: string
  readonly seq: number
  readonly type: string
  readonly call_id: string | null
  readonly run_id: string | null
  readonly approval_status: string | null
  readonly approval_decided_at: number | null
  readonly approval_decided_by: string | null
  readonly payload: unknown
}

interface Loop {
  readonly store: RunStore
  readonly hub: RunHub
  readonly app: FastifyInstance
  submit(body: Record<string, unknown>, key: string, conversationId?: string): Promise<{ statusCode: number; body: Record<string, unknown> }>
  approve(itemId: string, conversationId?: string): Promise<{ statusCode: number; body: Record<string, unknown> }>
  /** 仅 sqlite 实现提供：直查 `items` 表。 */
  readonly readSqliteRows?: (conversationId?: string) => Row[]
}

async function createLoop(kind: 'sqlite' | 'memory'): Promise<Loop> {
  let store: RunStore
  let dbPath: string | undefined
  if (kind === 'sqlite') {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-s8-'))
    cleanups.push(() => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        // Windows 上偶发 EPERM：临时目录留着不影响结论。
      }
    })
    dbPath = join(dir, 'runs.db')
    store = new SqliteRunStore(dbPath)
  } else {
    store = new MemoryRunStore()
  }

  for (const [id, actorId] of [
    [CONVERSATION_ID, OWNER_ID],
    [OTHER_CONVERSATION_ID, OWNER_ID],
  ] as const) {
    await store.createConversationWithSystem(
      { id, actorId, createdAt: '2026-12-01T00:00:00.000Z' },
      { conversationId: id, runId: null, type: 'system', payload: { content: '你是航标' } }
    )
  }

  const hub = new RunHub({ store })
  const registry = new ToolRegistry().register({ manifest: addManifest, binding: addBinding, validateInput })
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
    logger: false,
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
    if (kind === 'sqlite') (store as SqliteRunStore).close()
  })

  const readSqliteRows = (conversationId = CONVERSATION_ID): Row[] => {
    if (dbPath === undefined) throw new Error('readSqliteRows: 仅 sqlite 实现可用')
    const db = new DatabaseSync(dbPath)
    try {
      const raw = db
        .prepare(
          'SELECT id, seq, type, call_id, run_id, approval_status, approval_decided_at, approval_decided_by, payload FROM items WHERE conversation_id = ? ORDER BY seq'
        )
        .all(conversationId) as unknown as Array<Record<string, unknown>>
      return raw.map((row) => ({
        id: String(row.id),
        seq: Number(row.seq),
        type: String(row.type),
        call_id: row.call_id === null ? null : String(row.call_id),
        run_id: row.run_id === null ? null : String(row.run_id),
        approval_status: row.approval_status === null ? null : String(row.approval_status),
        approval_decided_at: row.approval_decided_at === null || row.approval_decided_at === undefined ? null : Number(row.approval_decided_at),
        approval_decided_by: row.approval_decided_by === null ? null : String(row.approval_decided_by),
        payload: JSON.parse(String(row.payload)) as unknown,
      }))
    } finally {
      db.close()
    }
  }

  return {
    store,
    hub,
    app,
    submit: async (body, key, conversationId = CONVERSATION_ID) => {
      const response = await app.inject({
        method: 'POST',
        url: `/conversations/${conversationId}/forms`,
        headers: { ...alice, 'idempotency-key': key },
        payload: body,
      })
      return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
    },
    approve: async (itemId, conversationId = CONVERSATION_ID) => {
      const response = await app.inject({
        method: 'POST',
        url: `/conversations/${conversationId}/items/${itemId}/approval`,
        headers: alice,
        payload: { decision: 'approve' },
      })
      return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
    },
    ...(dbPath === undefined ? {} : { readSqliteRows }),
  }
}

/** 归一读条目：sqlite 直查 `items` 表，内存店走 `store.items`（异步）。 */
async function rowsAsync(loop: Loop, kind: 'sqlite' | 'memory', conversationId = CONVERSATION_ID): Promise<readonly Row[]> {
  if (kind === 'sqlite') return loop.readSqliteRows!(conversationId)
  const items = await loop.store.items(conversationId)
  return items.map((item) => ({
    id: item.id,
    seq: item.seq,
    type: item.type,
    call_id: item.call_id,
    run_id: item.run_id,
    approval_status: item.approval_status,
    approval_decided_at: item.approval_decided_at,
    approval_decided_by: item.approval_decided_by,
    payload: item.payload,
  }))
}

/** 先种一张「模型发起的待批调用」（旧参数 OLD-1），返回它的条目与过期时刻。 */
async function seedOldPending(loop: Loop, callId: string, conversationId = CONVERSATION_ID, expiresAt = Date.now() + 60_000) {
  return loop.store.requestApproval({
    conversationId,
    runId: 'run-model',
    callId,
    payload: { name: 'device.add', arguments: JSON.stringify({ deviceId: 'OLD-1', note: '旧参数' }), summary: '新增设备 OLD-1' },
    expiresAt,
  })
}

const NEW_VALUES = { deviceId: 'NEW-1', note: '改过的参数' }

describe.each(['sqlite', 'memory'] as const)('s8 (%s): a new form submission supersedes every older pending call', (kind) => {
  it('S1: the old pending call turns expired+system with one CONFIRMATION_SUPERSEDED output, and exactly one pending remains', async () => {
    const loop = await createLoop(kind)
    const old = await seedOldPending(loop, 'call-old')
    // 另一个会话里的 pending 不该被波及（隔离）。
    const other = await seedOldPending(loop, 'call-other', OTHER_CONVERSATION_ID)

    const before = await rowsAsync(loop, kind)
    expect(before.filter((row) => row.type === 'function_call' && row.approval_status === 'pending').map((row) => row.id)).toEqual([old.id])

    const accepted = await loop.submit({ tool: 'device.add', values: NEW_VALUES }, 'key-s1')
    expect(accepted.statusCode).toBe(201)

    const rows = await rowsAsync(loop, kind)
    const oldRow = rows.find((row) => row.id === old.id)
    expect(oldRow).toBeDefined()
    expect(oldRow?.approval_status).toBe('expired')
    expect(oldRow?.approval_decided_by).toBe('system')
    expect(typeof oldRow?.approval_decided_at).toBe('number')

    const oldOutputs = rows.filter((row) => row.type === 'function_call_output' && row.call_id === old.call_id)
    expect(oldOutputs).toHaveLength(1)
    expect(oldOutputs[0]?.payload).toEqual({ output: SUPERSEDED_APPROVAL_OUTPUT, is_error: true, code: 'CONFIRMATION_SUPERSEDED' })
    expect(oldOutputs[0]?.run_id).toBe('run-model')

    const pending = rows.filter((row) => row.type === 'function_call' && row.approval_status === 'pending')
    expect(pending).toHaveLength(1)
    expect(pending[0]?.id).not.toBe(old.id)
    expect(pending[0]?.id).toBe(accepted.body.itemId)
    expect(await loop.store.pendingApprovalCount(CONVERSATION_ID)).toBe(1)

    // 新提交的两行照旧：form 在前、call 在后，seq 连续。
    const form = rows.find((row) => row.id === accepted.body.formItemId)
    expect(form?.type).toBe('form_submission')
    expect(Number(pending[0]?.seq)).toBe(Number(form?.seq) + 1)

    // 另一会话不受影响。
    const otherRows = await rowsAsync(loop, kind, OTHER_CONVERSATION_ID)
    expect(otherRows.find((row) => row.id === other.id)?.approval_status).toBe('pending')
    expect(otherRows.some((row) => row.type === 'function_call_output')).toBe(false)
  })

  it('S2: the superseded call can no longer be approved — 409 approval_already_decided, no run, no extra output', async () => {
    const loop = await createLoop(kind)
    const old = await seedOldPending(loop, 'call-old')
    const accepted = await loop.submit({ tool: 'device.add', values: NEW_VALUES }, 'key-s2')
    expect(accepted.statusCode).toBe(201)

    const runsBefore = (await loop.store.list({})).length
    const rowsBefore = await rowsAsync(loop, kind)

    const denied = await loop.approve(old.id)
    expect(denied.statusCode).toBe(409)
    expect(denied.body).toEqual({ error: 'approval_already_decided' })

    const rowsAfter = await rowsAsync(loop, kind)
    expect(rowsAfter.find((row) => row.id === old.id)?.approval_status).toBe('expired')
    expect((await loop.store.list({})).length).toBe(runsBefore)
    expect(rowsAfter.filter((row) => row.type === 'function_call_output' && row.call_id === old.call_id)).toHaveLength(1)
    expect(rowsAfter).toHaveLength(rowsBefore.length)
    // 被拒的是旧条目，新的那条仍可被批准（工单没被误伤）。
    expect(rowsAfter.find((row) => row.id === accepted.body.itemId)?.approval_status).toBe('pending')
  })

  it('S2b: an already-decided call is left untouched by a later submission (only pending calls are swept)', async () => {
    const loop = await createLoop(kind)
    const decided = await seedOldPending(loop, 'call-decided')
    const outcome = await loop.store.decideApprovalAndCreateRun({
      conversationId: CONVERSATION_ID,
      itemId: decided.id,
      decision: 'reject',
      actorId: OWNER_ID,
      runId: 'run-decided',
      now: new Date().toISOString(),
    })
    expect(outcome.outcome).toBe('created')

    const accepted = await loop.submit({ tool: 'device.add', values: NEW_VALUES }, 'key-s2b')
    expect(accepted.statusCode).toBe(201)

    const rows = await rowsAsync(loop, kind)
    const row = rows.find((entry) => entry.id === decided.id)
    expect(row?.approval_status).toBe('rejected')
    expect(row?.approval_decided_by).toBe(OWNER_ID)
    expect(rows.some((entry) => entry.type === 'function_call_output' && entry.call_id === decided.call_id)).toBe(false)
    expect(rows.filter((entry) => entry.type === 'function_call' && entry.approval_status === 'pending')).toHaveLength(1)
  })

  it('S3: an idempotent replay (same Idempotency-Key → 200) supersedes nothing — the new pending stays pending', async () => {
    const loop = await createLoop(kind)
    const old = await seedOldPending(loop, 'call-old')
    const first = await loop.submit({ tool: 'device.add', values: NEW_VALUES }, 'key-s3')
    expect(first.statusCode).toBe(201)
    const afterFirst = await rowsAsync(loop, kind)
    const newId = first.body.itemId
    expect(afterFirst.find((row) => row.id === newId)?.approval_status).toBe('pending')

    const second = await loop.submit({ tool: 'device.add', values: NEW_VALUES }, 'key-s3')
    expect(second.statusCode).toBe(200)
    expect(second.body.itemId).toBe(newId)
    expect(second.body.formItemId).toBe(first.body.formItemId)

    const afterSecond = await rowsAsync(loop, kind)
    expect(afterSecond).toHaveLength(afterFirst.length)
    expect(afterSecond.find((row) => row.id === newId)?.approval_status).toBe('pending')
    expect(afterSecond.find((row) => row.id === old.id)?.approval_status).toBe('expired')
    expect(afterSecond.filter((row) => row.type === 'function_call' && row.approval_status === 'pending')).toHaveLength(1)
    expect(afterSecond.filter((row) => row.type === 'function_call_output' && row.call_id === old.call_id)).toHaveLength(1)
    expect(afterSecond.some((row) => row.type === 'function_call_output' && row.call_id === newId)).toBe(false)
  })

  it('S5: with no older pending call the submission behaves exactly as before (201, two new items, nothing expired)', async () => {
    const loop = await createLoop(kind)
    const accepted = await loop.submit({ tool: 'device.add', values: NEW_VALUES }, 'key-s5')
    expect(accepted.statusCode).toBe(201)
    const rows = await rowsAsync(loop, kind)
    expect(rows.map((row) => row.type)).toEqual(['system', 'form_submission', 'function_call'])
    expect(rows.map((row) => row.seq)).toEqual([0, 1, 2])
    expect(rows[1]?.id).toBe(accepted.body.formItemId)
    expect(rows[2]?.id).toBe(accepted.body.itemId)
    expect(rows[2]?.approval_status).toBe('pending')
    expect(rows.some((row) => row.type === 'function_call_output')).toBe(false)
    expect(rows.some((row) => row.approval_status === 'expired')).toBe(false)
  })

  it('S6: after superseding, every function_call has an output or is pending (pairing invariant)', async () => {
    const loop = await createLoop(kind)
    await seedOldPending(loop, 'call-old-1')
    // 两张旧的 pending（模型发起的同会话并存是缺口现场允许的脏状态）：两张都要被作废并各自补 output。
    await loop.store.requestApproval({
      conversationId: CONVERSATION_ID,
      runId: 'run-model',
      callId: 'call-old-2',
      payload: { name: 'device.add', arguments: JSON.stringify({ deviceId: 'OLD-2' }) },
      expiresAt: Date.now() + 60_000,
    })
    const accepted = await loop.submit({ tool: 'device.add', values: NEW_VALUES }, 'key-s6')
    expect(accepted.statusCode).toBe(201)

    const rows = await rowsAsync(loop, kind)
    const answered = new Set(rows.filter((row) => row.type === 'function_call_output').map((row) => row.call_id))
    const calls = rows.filter((row) => row.type === 'function_call')
    expect(calls).toHaveLength(3)
    for (const call of calls) {
      expect(answered.has(call.call_id) || call.approval_status === 'pending').toBe(true)
    }
    expect(calls.filter((call) => call.approval_status === 'pending')).toHaveLength(1)
    expect(calls.filter((call) => call.approval_status === 'expired')).toHaveLength(2)
    expect(answered.size).toBe(2)
  })
})

describe('s8 (sqlite): the expiry sweeper does not re-settle superseded calls', () => {
  it('S4: expireDueApprovals past the old TTL returns 0 and the old call keeps only its CONFIRMATION_SUPERSEDED output', async () => {
    const loop = await createLoop('sqlite')
    const oldExpiresAt = Date.now() + 5_000
    const old = await seedOldPending(loop, 'call-old', CONVERSATION_ID, oldExpiresAt)
    const accepted = await loop.submit({ tool: 'device.add', values: NEW_VALUES }, 'key-s4')
    expect(accepted.statusCode).toBe(201)

    // 远离旧条目的过期时刻（oldExpiresAt + 1s ≈ now+6s），但仍在新的 pending 的 TTL（ttlSeconds=120 → now+120s）之内。
    const expired = await loop.store.expireDueApprovals(oldExpiresAt + 1_000)
    expect(expired).toBe(0)

    const rows = await rowsAsync(loop, 'sqlite')
    const outputs = rows.filter((row) => row.type === 'function_call_output' && row.call_id === old.call_id)
    expect(outputs).toHaveLength(1)
    expect((outputs[0]?.payload as { output: string }).output).toBe(SUPERSEDED_APPROVAL_OUTPUT)
    expect((outputs[0]?.payload as { output: string }).output).not.toBe(EXPIRED_APPROVAL_OUTPUT)
    expect(rows.find((row) => row.id === old.id)?.approval_status).toBe('expired')
    expect(rows.find((row) => row.id === accepted.body.itemId)?.approval_status).toBe('pending')
  })
})

/**
 * s9a：被取代 / 到期的 `function_call_output` 要在 **payload 顶层** 带 `code`，面板 `projectItems` 才投影得出来
 * （它只认顶层 `code`；`output` JSON 字符串里那份是给模型看的，逐字节不动）。
 */
describe.each(['sqlite', 'memory'] as const)('s9a (%s): automatic outputs carry a top-level code, the output string is untouched', (kind) => {
  it("E1: a superseded call's output has top-level code CONFIRMATION_SUPERSEDED + is_error true + byte-identical output; the new pending is untouched", async () => {
    const loop = await createLoop(kind)
    // 同会话两次 POST /forms（幂等键不同 → 第二次是新提交，作废第一次留下的 pending）。
    const first = await loop.submit({ tool: 'device.add', values: NEW_VALUES }, 'key-e1-a')
    expect(first.statusCode).toBe(201)
    const firstPendingId = first.body.itemId as string
    const second = await loop.submit({ tool: 'device.add', values: { deviceId: 'NEW-2' } }, 'key-e1-b')
    expect(second.statusCode).toBe(201)

    const rows = await rowsAsync(loop, kind)
    const oldCall = rows.find((row) => row.id === firstPendingId)
    expect(oldCall?.approval_status).toBe('expired')
    const outputs = rows.filter((row) => row.type === 'function_call_output' && row.call_id === oldCall?.call_id)
    expect(outputs).toHaveLength(1)
    const payload = outputs[0]?.payload as { output?: unknown; is_error?: unknown; code?: unknown }
    expect(payload.code).toBe('CONFIRMATION_SUPERSEDED')
    expect(payload.is_error).toBe(true)
    expect(payload.output).toBe(SUPERSEDED_APPROVAL_OUTPUT)
    expect(Object.keys(payload).sort()).toEqual(['code', 'is_error', 'output'])

    // 新 pending 不受影响：仍 pending、无 output；会话 pending 恰 1 条。
    const newPending = rows.find((row) => row.id === second.body.itemId)
    expect(newPending?.approval_status).toBe('pending')
    expect(rows.some((row) => row.type === 'function_call_output' && row.call_id === newPending?.call_id)).toBe(false)
    expect(await loop.store.pendingApprovalCount(CONVERSATION_ID)).toBe(1)
  })

  it("E2: an expired call's output has top-level code CONFIRMATION_EXPIRED and the byte-identical output string", async () => {
    const loop = await createLoop(kind)
    const expiring = await loop.store.requestApproval({
      conversationId: CONVERSATION_ID,
      runId: 'run-model',
      callId: 'call-expiring',
      payload: { name: 'device.add', arguments: JSON.stringify({ deviceId: 'OLD-1' }) },
      expiresAt: Date.now() + 5,
    })
    const expiredCount = await loop.store.expireDueApprovals(Date.now() + 60_000)
    expect(expiredCount).toBe(1)

    const rows = await rowsAsync(loop, kind)
    expect(rows.find((row) => row.id === expiring.id)?.approval_status).toBe('expired')
    const outputs = rows.filter((row) => row.type === 'function_call_output' && row.call_id === 'call-expiring')
    expect(outputs).toHaveLength(1)
    const payload = outputs[0]?.payload as { output?: unknown; is_error?: unknown; code?: unknown }
    expect(payload.code).toBe('CONFIRMATION_EXPIRED')
    expect(payload.is_error).toBe(true)
    expect(payload.output).toBe(EXPIRED_APPROVAL_OUTPUT)
    expect(Object.keys(payload).sort()).toEqual(['code', 'is_error', 'output'])
  })

  it('E4: a good output still carries no top-level code key, and the USER_REJECTED path is unchanged', async () => {
    const loop = await createLoop(kind)
    const okCall = await seedOldPending(loop, 'call-ok')
    const wroteOk = await loop.store.recordApprovalOutput({
      conversationId: CONVERSATION_ID,
      runId: 'run-model',
      itemId: okCall.id,
      callId: 'call-ok',
      output: '{"ok":true,"data":{"id":"a-1"}}',
      isError: false,
      completedAt: new Date().toISOString(),
    })
    expect(wroteOk).toBe(true)

    const rejectedCall = await seedOldPending(loop, 'call-rejected')
    const wroteRejected = await loop.store.recordApprovalOutput({
      conversationId: CONVERSATION_ID,
      runId: 'run-model',
      itemId: rejectedCall.id,
      callId: 'call-rejected',
      output: '{"ok":false,"code":"USER_REJECTED"}',
      isError: true,
      code: 'USER_REJECTED',
      completedAt: new Date().toISOString(),
    })
    expect(wroteRejected).toBe(true)

    const rows = await rowsAsync(loop, kind)
    const okPayload = rows.find((row) => row.type === 'function_call_output' && row.call_id === 'call-ok')?.payload as Record<string, unknown>
    expect(Object.hasOwn(okPayload, 'code')).toBe(false)
    expect(okPayload).toEqual({ output: '{"ok":true,"data":{"id":"a-1"}}', is_error: false })

    const rejectedPayload = rows.find((row) => row.type === 'function_call_output' && row.call_id === 'call-rejected')?.payload as Record<string, unknown>
    expect(Object.hasOwn(rejectedPayload, 'code')).toBe(true)
    expect(rejectedPayload.code).toBe('USER_REJECTED')
    expect(rejectedPayload.is_error).toBe(true)
    expect(rejectedPayload.output).toBe('{"ok":false,"code":"USER_REJECTED"}')
  })
})
