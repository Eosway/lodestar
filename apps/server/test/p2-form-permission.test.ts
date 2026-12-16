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
import { SqliteRunStore } from '../src/store/index.js'

/**
 * p2：表单提交端点补授权预检（`POST /conversations/:cid/forms`）。
 *
 * 今天端点只查「会话归属 → body → 幂等键 → 工具存在 → 入参」，**不查 actor 有没有这个工具声明的权限**：
 * 没有 `device:write` 的人也能提交出一张待批 `function_call`。本文件钉三件事：
 *   1. 缺权限 → 403 `{error:'PERMISSION_DENIED', missing:[…]}`（用 spec 已有领域码，不新增 wire 码），**零条目**（连 `form_submission` 也不写）；
 *   2. 授权排在入参校验之前（无权限 + 缺参 = 403 而非 400；未知工具仍 404）；
 *   3. 响应体喂给 client 的 `errorForStatus(403, …)` → `PERMISSION_DENIED` 且 `details.missing` 可读。
 *
 * 用 sqlite 真库 + 直查 `items` 表：零条目要量的是**库里的行**，不是端点自己说的话。
 */

const CONVERSATION_ID = 'conv-form-perm'
const OWNER_ID = 'u1'

/** 有 `device:audit` 与 `alarm:read`，**唯独没有 `device:write`**（其余权限齐全）。 */
const noWrite = {
  authorization: 'Bearer alice-token',
  'x-lodestar-user': 'v1;id=u1;u=alice',
  'x-lodestar-permissions': 'device:audit,alarm:read',
}

/** 同一个 actor（会话主人），权限齐全。 */
const canWrite = {
  ...noWrite,
  'x-lodestar-permissions': 'device:write,device:audit,alarm:read',
}

const CARD = { title: '新增设备', fields: [{ name: 'deviceId', label: '设备编号' }] }

/** `device.add` 声明两个权限，其中第一个（`device:write`）是 alice 缺的那个。 */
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
  permissions: ['device:write', 'device:audit'],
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

/** 声明顺序故意不是字母序：`missing` 按**工具声明的权限顺序**回（filter 保序），不排序。 */
const purgeManifest = {
  ...addManifest,
  name: 'device.purge',
  title: '删除设备',
  description: '删除一台设备。',
  permissions: ['device:purge', 'device:write'],
  confirmation: {
    required: true,
    ttlSeconds: 120,
    summaryTemplate: '删除设备 {{deviceId}}',
    card: { title: '删除设备', fields: [{ name: 'deviceId', label: '设备编号' }] },
  },
} as unknown as ToolManifest

const purgeBinding: Binding = {
  tool: 'device.purge',
  request: { type: 'http', method: 'POST', path: '/api/device/purge' },
}

/** 资产的校验器在这里就是「必须有 deviceId」：真 Ajv 校验器由 S5a 的资产用例覆盖。 */
const validateInput = (value: unknown) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, errors: ['values 必须是对象'] } as const
  }
  const record = value as Record<string, unknown>
  return typeof record.deviceId === 'string' && record.deviceId.length > 0
    ? ({ ok: true } as const)
    : ({ ok: false, errors: ['deviceId is required'], missing: ['deviceId'] } as const)
}

const VALID = { deviceId: 'D-001' }

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Loop {
  readonly hub: RunHub
  readonly app: FastifyInstance
  readonly dbPath: string
  submit(
    body: Record<string, unknown>,
    headers?: Record<string, string>,
    conversationId?: string
  ): Promise<{ statusCode: number; body: Record<string, unknown> }>
  /** 直查 `items` 表：每种 type 的行数（有序）。 */
  itemTypes(): Array<{ type: string; n: number }>
}

async function createLoop(): Promise<Loop> {
  const dir = mkdtempSync(join(tmpdir(), 'lodestar-form-perm-'))
  cleanups.push(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // Windows 上偶发 EPERM：临时目录留着不影响结论。
    }
  })
  const dbPath = join(dir, 'runs.db')
  const store = new SqliteRunStore(dbPath)
  await store.createConversationWithSystem(
    { id: CONVERSATION_ID, actorId: OWNER_ID, createdAt: '2026-12-01T00:00:00.000Z' },
    { conversationId: CONVERSATION_ID, runId: null, type: 'system', payload: { content: '你是航标' } }
  )

  const hub = new RunHub({ store })
  const registry = new ToolRegistry()
    .register({ manifest: addManifest, binding: addBinding, validateInput })
    .register({ manifest: purgeManifest, binding: purgeBinding, validateInput })

  // 本卡只测「提交这一步」：批准后那一轮跑什么不属于这里。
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
    store.close()
  })

  return {
    hub,
    app,
    dbPath,
    submit: async (body, headers = noWrite, conversationId = CONVERSATION_ID) => {
      const response = await app.inject({
        method: 'POST',
        url: `/conversations/${conversationId}/forms`,
        headers,
        payload: body,
      })
      return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> }
    },
    itemTypes: () => {
      const db = new DatabaseSync(dbPath)
      try {
        const rows = db
          .prepare('SELECT type, COUNT(*) AS n FROM items WHERE conversation_id = ? GROUP BY type ORDER BY type')
          .all(CONVERSATION_ID) as unknown as Array<{
          type: string
          n: number
        }>
        return rows.map((row) => ({ type: row.type, n: Number(row.n) }))
      } finally {
        db.close()
      }
    },
  }
}

describe('K5a: a caller without device:write gets 403 and writes nothing', () => {
  it('answers PERMISSION_DENIED with the missing permission, leaves the item table untouched, and keeps answering 403 on the same Idempotency-Key', async () => {
    const loop = await createLoop()
    const before = loop.itemTypes()
    expect(before).toEqual([{ type: 'system', n: 1 }])

    const headers = { ...noWrite, 'idempotency-key': 'form-key-denied' }
    const first = await loop.submit({ tool: 'device.add', values: VALID }, headers)
    expect(first.statusCode).toBe(403)
    expect(first.body).toEqual({ error: 'PERMISSION_DENIED', missing: ['device:write'] })
    // 零条目：提交前后库里每种 type 的行数一一相等，没有任何 form_submission / function_call。
    expect(loop.itemTypes()).toEqual(before)
    expect(await loop.hub.store.pendingApprovalCount(CONVERSATION_ID)).toBe(0)

    // 同一把 Idempotency-Key 再提一次：仍 403，且不会因为「幂等回放」漏出任何条目。
    const second = await loop.submit({ tool: 'device.add', values: VALID }, headers)
    expect(second.statusCode).toBe(403)
    expect(second.body).toEqual({ error: 'PERMISSION_DENIED', missing: ['device:write'] })
    expect(loop.itemTypes()).toEqual(before)
    expect(await loop.hub.store.pendingApprovalCount(CONVERSATION_ID)).toBe(0)
  })

  it('reports every missing permission in the tool declaration order (not sorted)', async () => {
    const loop = await createLoop()
    const denied = await loop.submit({ tool: 'device.purge', values: VALID }, noWrite)
    expect(denied.statusCode).toBe(403)
    // 工具声明 ['device:purge', 'device:write']；actor 两个都没有 → 按声明顺序回，不是字母序。
    expect(denied.body).toEqual({ error: 'PERMISSION_DENIED', missing: ['device:purge', 'device:write'] })
    expect(loop.itemTypes()).toEqual([{ type: 'system', n: 1 }])
  })
})

describe('K5b: authorization runs before input validation', () => {
  it('no permission + missing argument → 403, not 400 invalid_arguments (schema is not probeable)', async () => {
    const loop = await createLoop()
    const denied = await loop.submit({ tool: 'device.add', values: {} }, noWrite)
    expect(denied.statusCode).toBe(403)
    expect(denied.body).toEqual({ error: 'PERMISSION_DENIED', missing: ['device:write'] })
    expect(loop.itemTypes()).toEqual([{ type: 'system', n: 1 }])
  })

  it('with permission + missing argument → 400 invalid_arguments with details.missing (unchanged)', async () => {
    const loop = await createLoop()
    const invalid = await loop.submit({ tool: 'device.add', values: {} }, canWrite)
    expect(invalid.statusCode).toBe(400)
    expect(invalid.body.error).toBe('invalid_arguments')
    const details = invalid.body.details as { errors?: readonly string[]; missing?: readonly string[] }
    expect(details.missing).toEqual(['deviceId'])
    expect(loop.itemTypes()).toEqual([{ type: 'system', n: 1 }])
  })

  it('no permission + unknown tool → still 404 tool_not_found (tool existence comes first)', async () => {
    const loop = await createLoop()
    const missingTool = await loop.submit({ tool: 'device.nope', values: VALID }, noWrite)
    expect(missingTool.statusCode).toBe(404)
    expect(missingTool.body).toEqual({ error: 'tool_not_found' })
  })
})

describe('K5c: an authorized caller is unaffected', () => {
  it('with device:write a valid submission still lands both items with 201', async () => {
    const loop = await createLoop()
    const headers = { ...canWrite, 'idempotency-key': 'form-key-allowed' }
    const accepted = await loop.submit({ tool: 'device.add', values: VALID }, headers)
    expect(accepted.statusCode).toBe(201)
    expect(typeof accepted.body.formItemId).toBe('string')
    expect(typeof accepted.body.itemId).toBe('string')
    expect(typeof accepted.body.seq).toBe('number')
    expect(loop.itemTypes()).toEqual([
      { type: 'form_submission', n: 1 },
      { type: 'function_call', n: 1 },
      { type: 'system', n: 1 },
    ])
    expect(await loop.hub.store.pendingApprovalCount(CONVERSATION_ID)).toBe(1)
  })
})

describe('K5d: the client maps the 403 body to PERMISSION_DENIED and keeps details.missing', () => {
  it('feeds the response body to the client errorForStatus(403, …) and gets PERMISSION_DENIED with missing readable', async () => {
    const loop = await createLoop()
    const denied = await loop.submit({ tool: 'device.add', values: VALID }, noWrite)
    expect(denied.statusCode).toBe(403)

    // `@eosway/lodestar-client` 不是 apps/server 的依赖（tsc 不认这个裸包名），但 vitest 的
    // 工作区别名把它解析到 client 源码；用变量说明符动态加载，跑的是 client 真正的 `errorForStatus`。
    const clientSpecifier = '@eosway/lodestar-client'
    const client = (await import(clientSpecifier)) as {
      errorForStatus(status: number, message: string, details?: unknown): { code: string; status?: number; details?: { missing?: readonly string[] } }
    }
    const error = client.errorForStatus(403, 'permission denied', denied.body)
    expect(error.code).toBe('PERMISSION_DENIED')
    expect(error.details?.missing).toEqual(['device:write'])
  })
})
