import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage } from 'node:http'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { ToolRegistry, runTool, type RuntimeContext, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { compose, readSettings, bootstrap, type LoadedCapset, type ServerLogger } from '../src/compose.js'
import { EnvError, type EnvSource } from '../src/env.js'
import { IdentityError } from '../src/identity.js'
import { MemoryRunStore } from '../src/store/index.js'

/**
 * 假日志：`compose()` 把「工具数」「写侧开关」都写在启动日志里，这些都是可断言的装配产物。
 * 只实现 `compose` 会用到的那几个方法，其余接口方法给空实现（pino 的窄子集）。
 */
class FakeLogger {
  level = 'info'
  readonly entries: Array<{ readonly level: string; readonly fields: Record<string, unknown> | undefined; readonly message: string }> = []

  private record(level: string, first: unknown, second: unknown): void {
    const fields = typeof first === 'object' && first !== null ? (first as Record<string, unknown>) : undefined
    const message = typeof first === 'string' ? first : typeof second === 'string' ? second : ''
    this.entries.push({ level, fields, message })
  }

  trace(first: unknown, second?: unknown): void {
    this.record('trace', first, second)
  }

  debug(first: unknown, second?: unknown): void {
    this.record('debug', first, second)
  }

  info(first: unknown, second?: unknown): void {
    this.record('info', first, second)
  }

  warn(first: unknown, second?: unknown): void {
    this.record('warn', first, second)
  }

  error(first: unknown, second?: unknown): void {
    this.record('error', first, second)
  }

  fatal(first: unknown, second?: unknown): void {
    this.record('fatal', first, second)
  }

  silent(): void {}

  child(): FakeLogger {
    return new FakeLogger()
  }

  /** 找某条消息对应的日志项。 */
  find(message: string): { readonly level: string; readonly fields: Record<string, unknown> | undefined } | undefined {
    return this.entries.find((entry) => entry.message === message)
  }
}

function asLogger(logger: FakeLogger): ServerLogger {
  return logger as unknown as ServerLogger
}

const readTool = {
  manifest: {
    name: 'alarm.query',
    kind: 'business.query',
    title: '查询报警',
    description: '按条件查询报警列表。',
    permissions: ['alarm:read'],
    inputSchema: { type: 'object' },
    executionPlane: 'backend',
    granularity: 'C2',
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    audit: { logInput: false },
  } as unknown as ToolManifest,
  binding: { tool: 'alarm.query', request: { type: 'http', method: 'POST', path: '/api/alert/data/list' } } as unknown as Binding,
}

const writeTool = {
  manifest: {
    name: 'device.add',
    kind: 'device.command',
    title: '新增设备',
    description: '登记一台设备。',
    permissions: ['alarm:write'],
    inputSchema: { type: 'object' },
    timeoutMs: 1000,
    retry: { maxAttempts: 0 },
    executionPlane: 'backend',
    granularity: 'C2',
    audit: { logInput: true, logOutput: true },
    riskLevel: 'R2',
  } as unknown as ToolManifest,
  binding: { tool: 'device.add', request: { type: 'http', method: 'POST', path: '/api/device/add' } } as unknown as Binding,
}

/**
 * 最小 capset 夹具：注册表、诊断、数据范围盘点都要真实，
 * 否则「开关扣下写工具」「degraded 进能力面」这两类断言就是在自欺。
 */
function fakeCapset(options: { readonly degraded?: boolean } = {}): LoadedCapset {
  const registry = new ToolRegistry().register(readTool).register(writeTool)
  return {
    kind: 'index',
    manifest: { name: 'demo', version: '1.0.0' },
    registry,
    diagnostics: options.degraded === true ? [{ kind: 'degraded', tool: 'alarm.query', reason: '上游只回 50 条' }] : [],
    members: [{ dir: 'alarm', manifest: { name: 'alarm', version: '1.0.0' }, toolCount: 2 }],
    dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
  } as unknown as LoadedCapset
}

const baseEnv: EnvSource = {
  BACKEND_BASE_URL: 'http://backend.test',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://model.test',
  MODEL_API_KEY: 'model-key',
  MODEL_ID: 'demo-model',
  LODESTAR_SCOPE_POLICY: 'off',
}

function env(overrides: EnvSource = {}): EnvSource {
  return { ...baseEnv, ...overrides }
}

function emptyRequest(headers: Record<string, string> = {}): IncomingMessage {
  return { headers } as unknown as IncomingMessage
}

function fakeTransport(calls: unknown[]): Transport {
  return {
    async request(request) {
      calls.push(request)
      return { status: 200, data: { code: 0 } }
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('compose：配置解析（非法配置必须死在开库之前）', () => {
  it('默认值：写侧关闭、数据范围 off、身份按请求头', () => {
    const settings = readSettings(env())
    expect(settings.writeToolsMode).toBe('off')
    expect(settings.scopePolicy).toBe('off')
    expect(settings.identityMode).toBe('header')
  })

  it('显式配置覆盖默认值：墙钟与步数上限都必须从 env 生效', () => {
    const settings = readSettings(env({ LODESTAR_RUN_TIMEOUT_MS: '1234', LODESTAR_MAX_TOOL_CALLS: '3' }))
    expect(settings.runTimeoutMs).toBe(1234)
    expect(settings.maxToolCalls).toBe(3)
  })

  it.each([
    ['LODESTAR_WRITE_TOOLS 非法', { LODESTAR_WRITE_TOOLS: 'yes' }, 'LODESTAR_WRITE_TOOLS'],
    ['LODESTAR_SCOPE_POLICY 非法', { LODESTAR_SCOPE_POLICY: 'enforce' }, 'LODESTAR_SCOPE_POLICY'],
    ['IDENTITY_MODE 非法', { IDENTITY_MODE: 'oidc' }, 'IDENTITY_MODE'],
    ['生产环境禁用 dev 身份', { IDENTITY_MODE: 'dev', NODE_ENV: 'production' }, '生产环境禁止'],
    ['header 身份绑定非回环地址', { HOST: '0.0.0.0' }, 'TRUSTED_GATEWAY'],
  ])('%s 时抛 EnvError', (_label, overrides, expected) => {
    expect(() => readSettings(env(overrides as EnvSource))).toThrow(expected)
    expect(() => readSettings(env(overrides as EnvSource))).toThrow(EnvError)
  })

  it('非法配置的时间点在建库之前：bootstrap 失败且不留下已建表的空库', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lodestar-compose-'))
    try {
      const logger = new FakeLogger()
      await expect(
        bootstrap(env({ LODESTAR_WRITE_TOOLS: 'yes', LODESTAR_DB_PATH: join(dir, 'runs.db') }), {
          logger: asLogger(logger),
          signals: false,
        })
      ).rejects.toThrow('LODESTAR_WRITE_TOOLS')
      // 关键：`new SqliteRunStore(path)` 一构造就建库建表，所以这里必须一个文件都没有。
      expect(readdirSync(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('compose：身份解析器选择（A）', () => {
  it('header 模式：没有身份头就 401，有头才解析出 actor', async () => {
    const composed = await compose({ env: env(), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })

    expect(() => composed.identity.resolve(emptyRequest())).toThrow(IdentityError)
    const identity = composed.identity.resolve(
      emptyRequest({
        'x-lodestar-user': 'v1;id=u1;u=alice',
        'x-lodestar-permissions': 'alarm:read',
        authorization: 'Bearer alice',
      })
    )
    expect(identity.actor.id).toBe('u1')
    expect(identity.authorization).toBe('Bearer alice')
  })

  it('header 模式不认自报的 x-actor-id：那正是 dev 解析器的行为，混用等于任意身份', async () => {
    const composed = await compose({ env: env(), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(() => composed.identity.resolve(emptyRequest({ 'x-actor-id': 'someone' }))).toThrow(IdentityError)
  })

  it('dev 模式：不带头也解析成配置里的 actor，请求头伪造无效', async () => {
    const composed = await compose({
      env: env({ IDENTITY_MODE: 'dev', ACTOR_ID: 'dev-act', ACTOR_PERMISSIONS: 'alarm:read' }),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })
    expect(composed.identity.resolve(emptyRequest({ 'x-actor-id': 'someone' })).actor.id).toBe('dev-act')
    expect(composed.identity.resolve(emptyRequest()).actor.id).toBe('dev-act')
  })

  it('dev + 生产环境：装载期就拒绝，不静默降级成 dev 身份', async () => {
    await expect(
      compose({
        env: env({ IDENTITY_MODE: 'dev', NODE_ENV: 'production' }),
        capset: fakeCapset(),
        store: new MemoryRunStore(),
        logger: asLogger(new FakeLogger()),
      })
    ).rejects.toThrow('生产环境禁止使用 IDENTITY_MODE=dev')
  })
})

describe('compose：出站凭据来源（B）', () => {
  it('两个身份各建一个 transport，Authorization 分别等于各自的值；没有就为空', async () => {
    const sent: Array<Record<string, string>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        sent.push(Object.fromEntries(new Headers(init.headers).entries()))
        return new Response('{"code":0}', { status: 200, headers: { 'content-type': 'application/json' } })
      })
    )

    const composed = await compose({ env: env(), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })

    const alice = composed.createTransport({ actor: { id: 'u1', name: 'alice', permissions: [] }, authorization: 'Bearer alice' })
    const bob = composed.createTransport({ actor: { id: 'u2', name: 'bob', permissions: [] }, authorization: 'Bearer bob' })
    const anon = composed.createTransport({ actor: { id: 'u3', name: 'carol', permissions: [] } })

    for (const transport of [alice, bob, anon]) {
      await transport.request({ method: 'POST', path: '/api/alert/data/list', body: { page: 1 } })
    }

    expect(sent[0]?.authorization).toBe('Bearer alice')
    expect(sent[1]?.authorization).toBe('Bearer bob')
    // 没有凭据时不带这个头：空字符串会被后端当成一把「匿名钥匙」。
    expect(sent[2]?.authorization).toBeUndefined()
  })
})

describe('compose：审计 sink 不可关闭（C）', () => {
  it('runner 拿到的 sink 就是写进注入 store 的那个：跑一次调用后库里有行', async () => {
    const store = new MemoryRunStore()
    await store.create({ id: 'run-1', taskId: 'run-1', ownerId: 'u1', status: 'Running', input: '查询报警', createdAt: '2026-06-01T00:00:00.000Z' })
    const composed = await compose({ env: env(), capset: fakeCapset(), store, logger: asLogger(new FakeLogger()) })

    expect(composed.runnerOptions.audit).toBe(composed.audit)

    const calls: unknown[] = []
    const ctx: RuntimeContext = {
      registry: composed.registry,
      transport: fakeTransport(calls),
      audit: composed.runnerOptions.audit,
      actor: { id: 'u1', name: 'alice', permissions: ['alarm:read'] },
      task: { id: 'run-1', status: 'Running', granularity: 'C2' },
      signal: new AbortController().signal,
    }
    const result = await runTool(ctx, { tool: 'alarm.query', args: { page: 1 } })
    expect(result.ok).toBe(true)

    const rows = await store.toolInvocations('run-1')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.tool).toBe('alarm.query')
  })
})

describe('compose：启动即收口（D）', () => {
  it('上一个进程留下的非终态 run 在 compose 返回时就已收口，不等到第一次请求', async () => {
    const store = new MemoryRunStore()
    await store.create({
      id: 'stuck',
      taskId: 'stuck',
      ownerId: 'u1',
      status: 'Running',
      input: '上一个进程留下的',
      createdAt: '2026-01-01T00:00:00.000Z',
      startedAt: '2026-01-01T00:00:00.000Z',
    })

    const composed = await compose({ env: env(), capset: fakeCapset(), store, logger: asLogger(new FakeLogger()) })

    const settled = await composed.store.get('stuck')
    expect(settled?.status).toBe('Failed')
    expect(settled?.errorCode).toBe('INTERNAL')
  })
})

describe('compose：确认装配只算一次（E）', () => {
  it('没有密钥时 hub 与 runner 同时没有确认装配', async () => {
    const composed = await compose({ env: env(), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(composed.confirmationSecret).toBeUndefined()
    expect(composed.confirmations).toBeUndefined()
    expect(composed.runnerOptions.confirmations).toBeUndefined()
    expect(composed.runnerOptions.confirmationSecret).toBeUndefined()
  })

  it('有密钥时铸牌装配是同一个实例，hub 与 runner 都拿着它', async () => {
    const composed = await compose({
      env: env({ LODESTAR_CONFIRMATION_SECRET: 'x'.repeat(32) }),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })
    expect(composed.confirmations).toBeDefined()
    expect(composed.runnerOptions.confirmations).toBe(composed.hub)
    expect(composed.runnerOptions.confirmationSecret).toBe(composed.confirmationSecret)
    expect(typeof composed.confirmations?.mint).toBe('function')
  })

  it('密钥为空白串时按未配置处理：空密钥等于公开密钥', async () => {
    const composed = await compose({
      env: env({ LODESTAR_CONFIRMATION_SECRET: '   ' }),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })
    expect(composed.confirmations).toBeUndefined()
  })
})

describe('compose：日志口径与能力面（F / L3）', () => {
  it('写侧关闭时，启动日志里的工具数取自过滤后的注册表，不是装载结果', async () => {
    const logger = new FakeLogger()
    const capset = fakeCapset({ degraded: true })
    const composed = await compose({ env: env({ LODESTAR_WRITE_TOOLS: 'off' }), capset, store: new MemoryRunStore(), logger: asLogger(logger) })

    // 装载结果里有 2 个工具（1 读 1 写），交给模型与日志的只有 1 个。
    expect(capset.registry.names()).toHaveLength(2)
    expect(composed.registry.names()).toEqual(['alarm.query'])
    expect(logger.find('capset composed')?.fields?.tools).toBe(1)
  })

  it('能力面同时交出去被扣下的工具与降级诊断：两者不能混，也不能只报缺失', async () => {
    const composed = await compose({ env: env(), capset: fakeCapset({ degraded: true }), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(composed.capabilities.tools).toEqual(['alarm.query'])
    expect(composed.capabilities.withheld.map((entry) => entry.tool)).toEqual(['device.add'])
    expect(composed.capabilities.diagnostics).toEqual([{ kind: 'degraded', tool: 'alarm.query', reason: '上游只回 50 条' }])
  })
})

describe('compose：兜底上限（G / H）', () => {
  it('没配墙钟上限时是 60 秒，不是「不限制」', async () => {
    const composed = await compose({ env: env(), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(composed.runTimeoutMs).toBe(60000)
    expect(composed.settings.runTimeoutMs).toBe(60000)
  })

  it('没配步数上限时是 8，不是「不限制」', async () => {
    const composed = await compose({ env: env(), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(composed.maxToolCalls).toBe(8)
    expect(composed.runnerOptions.maxToolCalls).toBe(8)
  })

  it('env 给了值就按 env 走，默认值不覆盖显式配置', async () => {
    const composed = await compose({
      env: env({ LODESTAR_RUN_TIMEOUT_MS: '9000', LODESTAR_MAX_TOOL_CALLS: '2' }),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })
    expect(composed.runTimeoutMs).toBe(9000)
    expect(composed.maxToolCalls).toBe(2)
    expect(composed.runnerOptions.maxToolCalls).toBe(2)
  })
})
