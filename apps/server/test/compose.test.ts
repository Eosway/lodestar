import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { IncomingMessage } from 'node:http'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { CONFIRMATION_SECRET_MAX_BYTES, ToolRegistry, runTool, type RuntimeContext, type Transport } from '@eosway/lodestar-runtime'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  compose,
  readSettings,
  bootstrap,
  isLoopbackHost,
  reportStartupFailure,
  REQUIRED_ENV_VARS,
  type LoadedCapset,
  type ServerLogger,
  type ServerSettings,
} from '../src/compose.js'
import { databaseBanner, databaseLocation, EnvError, type EnvSource } from '../src/env.js'
import { IdentityError } from '../src/identity.js'
import type { ReconcileScheduler } from '../src/reconcile-loop.js'
import { MemoryRunStore, type SqliteRunStore } from '../src/store/index.js'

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

/** compose 只吃已解析的 settings：测试里统一从这里取，避免每处手写 .settings。 */
function settingsFrom(overrides: EnvSource = {}): ServerSettings {
  return readSettings(env(overrides)).settings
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
    const settings = readSettings(env()).settings
    expect(settings.writeToolsMode).toBe('off')
    expect(settings.scopePolicy).toBe('off')
    expect(settings.identityMode).toBe('header')
  })

  it('显式配置覆盖默认值：墙钟与步数上限都必须从 env 生效', () => {
    const settings = readSettings(env({ LODESTAR_RUN_TIMEOUT_MS: '1234', LODESTAR_MAX_TOOL_CALLS: '3' })).settings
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
    expect(() => readSettings(env(overrides as EnvSource)).settings).toThrow(expected)
    expect(() => readSettings(env(overrides as EnvSource)).settings).toThrow(EnvError)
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

describe('compose：必填变量缺失死在解析期（表驱动，防「新增必填项又漏一条」）', () => {
  /**
   * 测试表故意与实现里的常量分开写：两处必须同集合。
   * 若只改 `REQUIRED_ENV_VARS` 不改这里，下面第一条断言就会红——那正是要的提醒。
   */
  const EXPECTED_REQUIRED: readonly string[] = ['BACKEND_BASE_URL', 'CAPSET_DIR', 'MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_ID']

  it('测试表与导出的必填清单同集合', () => {
    expect([...REQUIRED_ENV_VARS].sort()).toEqual([...EXPECTED_REQUIRED].sort())
  })

  it('compose.ts 里没有绕过清单的 readRequired 直读', () => {
    // 单点定义的价值在于「新加一个必填变量只改一处」：一旦有人写死 `readRequired(env, 'X')`，
    // 那个 X 也不会进清单，这条断言负责把这种绕道挡住。
    const source = readFileSync(new URL('../src/compose.ts', import.meta.url), 'utf8')
    const literals = [...source.matchAll(/readRequired\(env,\s*'([A-Z_]+)'\)/g)].map((match) => match[1])
    expect(literals).toEqual([])
  })

  it.each(REQUIRED_ENV_VARS)('%s 缺失时抛 EnvError，文案点名变量', (name) => {
    const source: Record<string, string | undefined> = { ...env() }
    delete source[name]

    expect(() => readSettings(source)).toThrow(EnvError)
    // 运维只看这一行：文案里没有变量名，等于让人去猜。
    expect(() => readSettings(source)).toThrow(name)
  })

  it.each([
    ['HOST 空白', { HOST: '   ' }, 'HOST'],
    ['IDENTITY_MODE 空白', { IDENTITY_MODE: '' }, 'IDENTITY_MODE'],
    ['dev 模式 ACTOR_ID 空白', { IDENTITY_MODE: 'dev', ACTOR_ID: '   ' }, 'ACTOR_ID'],
  ])('%s 时抛 EnvError，文案点名变量', (_label, overrides, name) => {
    expect(() => readSettings(env(overrides as EnvSource))).toThrow(EnvError)
    expect(() => readSettings(env(overrides as EnvSource))).toThrow(name)
  })
})

describe('compose：确认密钥长度在启动层就受管（与库共用同一条边界）', () => {
  it('边界与库侧是同一个常量：64', () => {
    expect(CONFIRMATION_SECRET_MAX_BYTES).toBe(64)
    expect(settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: 'x'.repeat(CONFIRMATION_SECRET_MAX_BYTES) })).confirmationSecretState).toBe('configured')
  })

  it('超出上限一个字节就抛 EnvError，文案带上限与变量名', () => {
    const tooLong = 'x'.repeat(CONFIRMATION_SECRET_MAX_BYTES + 1)
    expect(() => settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: tooLong }))).toThrow(EnvError)
    expect(() => settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: tooLong }))).toThrow('LODESTAR_CONFIRMATION_SECRET')
    expect(() => settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: tooLong }))).toThrow(String(CONFIRMATION_SECRET_MAX_BYTES))
  })

  it('按字节算而不是按字符算：32 个中文字符是 96 字节', () => {
    expect(() => settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: '密'.repeat(32) }))).toThrow(EnvError)
    expect(() => settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: '密'.repeat(32) }))).toThrow('96 字节')
  })
})

describe('compose：启动日志不再对密钥状态说谎（三态，只写分类）', () => {
  function confirmationLog(logger: FakeLogger): { readonly level: string; readonly fields: Record<string, unknown> | undefined } | undefined {
    return logger.entries.find((entry) => entry.message.includes('确认令牌验签已就绪') || entry.message.includes('确认令牌验签未被使用'))
  }

  it('密钥已配置：日志报 configured，且不出现密钥本身', async () => {
    const logger = new FakeLogger()
    await compose({
      settings: settingsFrom(env({ LODESTAR_WRITE_TOOLS: 'on', LODESTAR_CONFIRMATION_SECRET: 'sk-confirmation-secret' })),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(logger),
    })

    const entry = confirmationLog(logger)
    expect(entry?.fields?.secret).toBe('configured')
    expect(JSON.stringify(entry)).not.toContain('sk-confirmation-secret')
  })

  it('密钥未配置：日志报 missing-or-invalid（不是 configured）', async () => {
    const logger = new FakeLogger()
    await compose({
      settings: settingsFrom(env({ LODESTAR_WRITE_TOOLS: 'on' })),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(logger),
    })

    expect(confirmationLog(logger)?.fields?.secret).toBe('missing-or-invalid')
  })

  it('密钥超长（注入 settings，绕过解析期）：日志只写分类，不写长度', async () => {
    const logger = new FakeLogger()
    const base = settingsFrom(env({ LODESTAR_WRITE_TOOLS: 'on' }))
    await compose({
      settings: { ...base, confirmationSecret: 'x'.repeat(CONFIRMATION_SECRET_MAX_BYTES + 1), confirmationSecretState: 'configured' },
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(logger),
    })

    const entry = confirmationLog(logger)
    expect(entry?.fields?.secret).toBe('configured')
    // 「只写分类」：长度也是密钥信息，不写。
    expect(JSON.stringify(entry)).not.toContain(String(CONFIRMATION_SECRET_MAX_BYTES + 1))
    expect(JSON.stringify(entry)).not.toContain('xxxx')
  })
})

describe('compose：身份解析器选择（A）', () => {
  it('header 模式：没有身份头就 401，有头才解析出 actor', async () => {
    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })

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
    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(() => composed.identity.resolve(emptyRequest({ 'x-actor-id': 'someone' }))).toThrow(IdentityError)
  })

  it('dev 模式：不带头也解析成配置里的 actor，请求头伪造无效', async () => {
    const composed = await compose({
      settings: settingsFrom(env({ IDENTITY_MODE: 'dev', ACTOR_ID: 'dev-act', ACTOR_PERMISSIONS: 'alarm:read' })),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })
    expect(composed.identity.resolve(emptyRequest({ 'x-actor-id': 'someone' })).actor.id).toBe('dev-act')
    expect(composed.identity.resolve(emptyRequest()).actor.id).toBe('dev-act')
  })

  it('dev + 生产环境：解析期就拒绝，不静默降级成 dev 身份', () => {
    // 拒绝发生在 `readSettings`（解析边界）而不是 `compose`：`compose` 现在只吃已解析的 settings，
    // 它连「生产环境」这个概念都看不到——这正是「装配不该读 env」的意思。
    expect(() => settingsFrom(env({ IDENTITY_MODE: 'dev', NODE_ENV: 'production' }))).toThrow('生产环境禁止使用 IDENTITY_MODE=dev')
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

    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })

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
    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store, logger: asLogger(new FakeLogger()) })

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

    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store, logger: asLogger(new FakeLogger()) })

    const settled = await composed.store.get('stuck')
    expect(settled?.status).toBe('Failed')
    expect(settled?.errorCode).toBe('INTERNAL')
  })
})

describe('compose：确认装配只算一次（E）', () => {
  it('没有密钥时 hub 与 runner 同时没有确认装配', async () => {
    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(composed.confirmationSecret).toBeUndefined()
    expect(composed.confirmations).toBeUndefined()
    expect(composed.runnerOptions.confirmations).toBeUndefined()
    expect(composed.runnerOptions.confirmationSecret).toBeUndefined()
  })

  it('有密钥时铸牌装配是同一个实例，hub 与 runner 都拿着它', async () => {
    const composed = await compose({
      settings: settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: 'x'.repeat(32) })),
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
      settings: settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: '   ' })),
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
    const composed = await compose({
      settings: settingsFrom(env({ LODESTAR_WRITE_TOOLS: 'off' })),
      capset,
      store: new MemoryRunStore(),
      logger: asLogger(logger),
    })

    // 装载结果里有 2 个工具（1 读 1 写），交给模型与日志的只有 1 个。
    expect(capset.registry.names()).toHaveLength(2)
    expect(composed.registry.names()).toEqual(['alarm.query'])
    expect(logger.find('capset composed')?.fields?.tools).toBe(1)
  })

  it('能力面同时交出去被扣下的工具与降级诊断：两者不能混，也不能只报缺失', async () => {
    const composed = await compose({
      settings: settingsFrom(env()),
      capset: fakeCapset({ degraded: true }),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })
    expect(composed.capabilities.tools).toEqual(['alarm.query'])
    expect(composed.capabilities.withheld.map((entry) => entry.tool)).toEqual(['device.add'])
    expect(composed.capabilities.diagnostics).toEqual([{ kind: 'degraded', tool: 'alarm.query', reason: '上游只回 50 条' }])
  })
})

describe('compose：兜底上限（G / H）', () => {
  it('没配墙钟上限时是 60 秒，不是「不限制」', async () => {
    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(composed.runTimeoutMs).toBe(60000)
    expect(composed.settings.runTimeoutMs).toBe(60000)
  })

  it('没配步数上限时是 8，不是「不限制」', async () => {
    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(composed.maxToolCalls).toBe(8)
    expect(composed.runnerOptions.maxToolCalls).toBe(8)
  })

  it('env 给了值就按 env 走，默认值不覆盖显式配置', async () => {
    const composed = await compose({
      settings: settingsFrom(env({ LODESTAR_RUN_TIMEOUT_MS: '9000', LODESTAR_MAX_TOOL_CALLS: '2' })),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })
    expect(composed.runTimeoutMs).toBe(9000)
    expect(composed.maxToolCalls).toBe(2)
    expect(composed.runnerOptions.maxToolCalls).toBe(2)
  })
})

describe('compose：数值配置的边界（空白≠缺省，非法早于开库）', () => {
  it('PORT 空白按未配置回退 8080，并留下一条 warn（回退不危险，静默才危险）', () => {
    const parsed = readSettings(env({ PORT: '' }))
    expect(parsed.settings.port).toBe(8080)
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain('PORT')
    expect(parsed.warnings[0]).toContain('8080')
  })

  it('纯空白与空串同义；三个数值变量各留一条 warn', () => {
    const parsed = readSettings(env({ PORT: '   ', LODESTAR_RUN_TIMEOUT_MS: ' ', LODESTAR_MAX_TOOL_CALLS: '\t' }))
    expect(parsed.settings.port).toBe(8080)
    expect(parsed.settings.runTimeoutMs).toBe(60000)
    expect(parsed.settings.maxToolCalls).toBe(8)
    expect(parsed.warnings).toHaveLength(3)
  })

  it('未设置时一条 warning 都没有：缺省是设计允许的，不该被当成问题报出来', () => {
    const parsed = readSettings(env())
    expect(parsed.warnings).toEqual([])
    expect(parsed.settings.port).toBe(8080)
    expect(parsed.settings.runTimeoutMs).toBe(60000)
    expect(parsed.settings.maxToolCalls).toBe(8)
  })

  it('LOG_LEVEL 空白按未配置回退 info；合法值原样保留', () => {
    expect(readSettings(env({ LOG_LEVEL: '  ' })).settings.logLevel).toBe('info')
    expect(readSettings(env({ LOG_LEVEL: ' DEBUG ' })).settings.logLevel).toBe('debug')
  })

  it.each([
    ['PORT 非数字', { PORT: 'abc' }, 'PORT'],
    ['PORT 为 0（Node 会分配随机端口）', { PORT: '0' }, 'PORT'],
    ['PORT 超范围', { PORT: '70000' }, 'PORT'],
    ['PORT 非整数', { PORT: '80.5' }, 'PORT'],
    ['PORT 十六进制', { PORT: '0x1f90' }, 'PORT'],
    ['PORT 科学计数', { PORT: '1e3' }, 'PORT'],
    ['PORT 二进制', { PORT: '0b101' }, 'PORT'],
    ['墙钟为负', { LODESTAR_RUN_TIMEOUT_MS: '-5' }, 'LODESTAR_RUN_TIMEOUT_MS'],
    ['墙钟为 0', { LODESTAR_RUN_TIMEOUT_MS: '0' }, 'LODESTAR_RUN_TIMEOUT_MS'],
    ['步数上限为 0', { LODESTAR_MAX_TOOL_CALLS: '0' }, 'LODESTAR_MAX_TOOL_CALLS'],
    ['步数上限为负', { LODESTAR_MAX_TOOL_CALLS: '-1' }, 'LODESTAR_MAX_TOOL_CALLS'],
    ['日志级别非法', { LOG_LEVEL: 'nonsense' }, 'LOG_LEVEL'],
  ])('%s 时抛 EnvError，文案点名变量', (_label, overrides, expected) => {
    expect(() => readSettings(env(overrides as EnvSource))).toThrow(expected)
    expect(() => readSettings(env(overrides as EnvSource))).toThrow(EnvError)
  })
})

describe('compose：空白不是缺省（DB_PATH / HOST 没有临时值可回退）', () => {
  it('LODESTAR_DB_PATH 未设置时用默认路径', () => {
    expect(readSettings(env()).settings.databasePath).toBe('.data/lodestar.db')
  })

  it('LODESTAR_DB_PATH 设置成相对路径时原样保留（不做绝对化，那是启动边界之外的事）', () => {
    expect(readSettings(env({ LODESTAR_DB_PATH: ' .data/custom.db ' })).settings.databasePath).toBe('.data/custom.db')
  })

  it.each([
    ['空串', ''],
    ['纯空白', '   '],
    ['制表符', '\t'],
  ])('LODESTAR_DB_PATH 为%s时抛 EnvError：空文件名是连接关闭即删的临时库，服务照跑、数据全丢', (_label, raw) => {
    const run = (): unknown => readSettings(env({ LODESTAR_DB_PATH: raw }))
    expect(run).toThrow(EnvError)
    expect(run).toThrow('LODESTAR_DB_PATH')
  })

  it.each([
    ['dev 模式', 'dev'],
    ['header 模式', 'header'],
  ])('HOST 空白在%s也抛 EnvError：不能等到 listen 才炸，那时库和 capset 都装好了', (_label, identityMode) => {
    const run = (): unknown => readSettings(env({ HOST: '  ', IDENTITY_MODE: identityMode }))
    expect(run).toThrow(EnvError)
    expect(run).toThrow('HOST')
  })

  it('HOST 合法值会被 trim：` 127.0.0.1 ` 与 `127.0.0.1` 同义', () => {
    expect(readSettings(env({ HOST: ' 127.0.0.1 ' })).settings.host).toBe('127.0.0.1')
  })
})

describe('compose：模型数值配置（与 PORT 同一套整数解析）', () => {
  it('空白按未配置处理，且不留 warning：这两个量没有默认值，undefined 就是它们的缺省形态', () => {
    const parsed = readSettings(env({ MODEL_CONTEXT_WINDOW: ' ', MODEL_MAX_TOKENS: '' }))
    expect(parsed.settings.model.contextWindow).toBeUndefined()
    expect(parsed.settings.model.maxTokens).toBeUndefined()
    expect(parsed.warnings).toEqual([])
  })

  it('合法正整数原样进 settings', () => {
    const model = readSettings(env({ MODEL_CONTEXT_WINDOW: '128000', MODEL_MAX_TOKENS: '4096' })).settings.model
    expect(model.contextWindow).toBe(128000)
    expect(model.maxTokens).toBe(4096)
  })

  it.each([
    ['上下文窗口为 0（pi 里 <=0 等于「不限制」，压缩永不触发）', { MODEL_CONTEXT_WINDOW: '0' }, 'MODEL_CONTEXT_WINDOW'],
    ['上下文窗口为负', { MODEL_CONTEXT_WINDOW: '-5' }, 'MODEL_CONTEXT_WINDOW'],
    ['上下文窗口科学计数', { MODEL_CONTEXT_WINDOW: '1e3' }, 'MODEL_CONTEXT_WINDOW'],
    ['上下文窗口十六进制', { MODEL_CONTEXT_WINDOW: '0x10' }, 'MODEL_CONTEXT_WINDOW'],
    ['上下文窗口二进制', { MODEL_CONTEXT_WINDOW: '0b101' }, 'MODEL_CONTEXT_WINDOW'],
    ['上下文窗口非数字', { MODEL_CONTEXT_WINDOW: 'abc' }, 'MODEL_CONTEXT_WINDOW'],
    ['maxTokens 为 0（会变成 max_tokens: 0）', { MODEL_MAX_TOKENS: '0' }, 'MODEL_MAX_TOKENS'],
    ['maxTokens 为负', { MODEL_MAX_TOKENS: '-1' }, 'MODEL_MAX_TOKENS'],
    ['maxTokens 非整数', { MODEL_MAX_TOKENS: '40.5' }, 'MODEL_MAX_TOKENS'],
  ])('%s 时抛 EnvError，文案点名变量', (_label, overrides, expected) => {
    const run = (): unknown => readSettings(env(overrides as EnvSource))
    expect(run).toThrow(EnvError)
    expect(run).toThrow(expected)
  })
})

describe('compose：dev 身份的权限归一化（行为变化：旧实现保留空串）', () => {
  it('ACTOR_PERMISSIONS 为空串时是空数组，不是 [""]：空串当权限会把「没配」伪装成「配了一个不存在的权限」', () => {
    const parsed = readSettings(env({ IDENTITY_MODE: 'dev', ACTOR_PERMISSIONS: '' }))
    expect(parsed.settings.devIdentity.permissions).toEqual([])
  })

  it('空项与首尾空白被丢弃：`a, ,b, ` → `["a","b"]`', () => {
    const parsed = readSettings(env({ IDENTITY_MODE: 'dev', ACTOR_PERMISSIONS: 'a, ,b, ' }))
    expect(parsed.settings.devIdentity.permissions).toEqual(['a', 'b'])
  })

  it('未设置时有默认权限：dev 身份不配也能跑通读类工具', () => {
    expect(readSettings(env({ IDENTITY_MODE: 'dev' })).settings.devIdentity.permissions).toEqual(['alarm:read'])
  })
})
describe('启动边界：非法值不建库、空白回退要留痕、失败走 stderr、半成品要回收', () => {
  function tempDir(): string {
    return mkdtempSync(join(tmpdir(), 'lodestar-bootstrap-'))
  }

  it('PORT=abc：早于建库失败，目录里一个文件都没有', async () => {
    const dir = tempDir()
    try {
      await expect(
        bootstrap(env({ PORT: 'abc', LODESTAR_DB_PATH: join(dir, 'runs.db') }), {
          logger: asLogger(new FakeLogger()),
          signals: false,
        })
      ).rejects.toThrow('PORT')
      expect(readdirSync(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('空白 PORT 启动成功：端口回退 8080，warning 与 listening 都从注入的 logger 出去', async () => {
    const dir = tempDir()
    try {
      const logger = new FakeLogger()
      const started = await bootstrap(env({ PORT: '   ', CAPSET_DIR: dir, LODESTAR_DB_PATH: join(dir, 'runs.db') }), {
        logger: asLogger(logger),
        signals: false,
        loadCapset: async () => fakeCapset(),
        listen: async () => 'http://127.0.0.1:8080',
      })

      expect(started.composed.settings.port).toBe(8080)
      const warning = logger.entries.find((entry) => entry.level === 'warn' && entry.message.includes('PORT'))
      expect(warning).toBeDefined()
      expect(warning?.message).toContain('8080')

      // listening 走注入 logger（而不是 app.log）：运维的采集口与测试看到的是同一条。
      const listening = logger.find('lodestar-server listening')
      expect(listening).toBeDefined()
      // 写侧默认 off：注册表里只剩读工具（1 个），写工具在 withheld 里。
      expect(listening?.fields?.tools).toBe(1)
      expect(listening?.fields?.address).toBe('http://127.0.0.1:8080')

      await started.close()
    } finally {
      // Windows 上库文件的删除依赖 close() 真的关掉句柄；断言先失败时也要尽量清理，
      // 否则 EPERM 会盖掉真正的断言错误（这条弯路本身踩过一次）。
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('启动行给数据库的绝对路径、原样配置值与 cwd：相对路径那条日志等于没说', async () => {
    // 配置值必须是真·相对路径。曾经用 `relative(process.cwd(), tempDir())` 制造相对性：
    // 仓库在 D: 而 `%TEMP%` 在 C:，跨盘符时 `path.relative` 直接返回绝对路径，
    // 于是 `absolute` 与 `configured` 相等，这条用例把 `databasePath` 改成 `configured` 也全绿。
    const name = `vis-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const configured = join('.data', name, 'runs.db')
    const absolute = resolve(process.cwd(), configured)
    const dir = resolve(process.cwd(), '.data', name)
    let started: Awaited<ReturnType<typeof bootstrap>> | undefined
    try {
      const logger = new FakeLogger()
      started = await bootstrap(env({ CAPSET_DIR: tempDir(), LODESTAR_DB_PATH: configured }), {
        logger: asLogger(logger),
        signals: false,
        loadCapset: async () => fakeCapset(),
        listen: async () => 'http://127.0.0.1:8080',
      })

      const listening = logger.find('lodestar-server listening')
      // 判别力前提：两个值真的不同，否则下面的断言改坏也不会红。
      expect(configured).not.toBe(absolute)
      // 绝对路径：人从这行就能知道文件到底在哪。
      expect(listening?.fields?.databasePath).toBe(absolute)
      // 原样配置值：人从这行就能知道自己是按哪个相对路径配的。
      expect(listening?.fields?.configuredDatabasePath).toBe(configured)
      // cwd：人从这行就能算出为什么两条命令两个库。
      expect(listening?.fields?.cwd).toBe(process.cwd())

      // 配置对象本身不被改写：可见化只发生在日志里（`ServerSettings` 仍是原样字符串）。
      expect(started.composed.settings.databasePath).toBe(configured)

      await started.close()
    } finally {
      // 断言先失败时句柄还没关，删除会失败并留下 sidecar：先关再删（这条踩过两次）。
      await started?.close()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('数据库位置的三段描述：解析用同一个函数，绝对路径与配置值都要出现', () => {
    // cwd 取绝对路径：`resolve()` 对相对 cwd 会再按当前目录展开，那样测的是两次解析而不是一次。
    const cwd = join(tmpdir(), 'app', 'server')
    const location = databaseLocation('.data/x.db', cwd)
    expect(location).toEqual({
      configured: '.data/x.db',
      absolute: join(cwd, '.data/x.db'),
      cwd,
    })
    // prune 脚本打印的就是这三行；把绝对路径换成配置值，这条断言与脚本都会失真。
    expect(databaseBanner(location)).toEqual([`数据库：${join(cwd, '.data/x.db')}`, '配置值：.data/x.db', `cwd：${cwd}`])
  })

  it('listen 失败后库已关闭：文件能删掉，重新打开也不会 EBUSY', async () => {
    const dir = tempDir()
    const databasePath = join(dir, 'runs.db')
    try {
      const failure = new Error('listen 失败：端口被占用')
      await expect(
        bootstrap(env({ CAPSET_DIR: dir, LODESTAR_DB_PATH: databasePath }), {
          logger: asLogger(new FakeLogger()),
          signals: false,
          loadCapset: async () => fakeCapset(),
          listen: async () => {
            throw failure
          },
        })
      ).rejects.toThrow('listen 失败')

      expect(readdirSync(dir)).toContain('runs.db')
      expect(() => rmSync(databasePath, { maxRetries: 0 })).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('关停时 app.close 抛错：hub 与库仍然关掉，错误照旧抛出（否则 shuttingDown 已置位，句柄永远不放）', async () => {
    const dir = tempDir()
    const databasePath = join(dir, 'runs.db')
    try {
      const started = await bootstrap(env({ CAPSET_DIR: dir, LODESTAR_DB_PATH: databasePath }), {
        logger: asLogger(new FakeLogger()),
        signals: false,
        loadCapset: async () => fakeCapset(),
        listen: async () => 'http://127.0.0.1:8080',
      })

      const hub = started.composed.hub
      const originalShutdown = hub.shutdown.bind(hub)
      let shutdownCalls = 0
      Object.assign(hub, {
        shutdown: async (): Promise<void> => {
          shutdownCalls += 1
          await originalShutdown()
        },
      })
      started.composed.app.close = (async () => {
        throw new Error('app close 失败')
      }) as unknown as typeof started.composed.app.close

      await expect(started.close()).rejects.toThrow('app close 失败')

      // 三件事都试过：app 抛错不能让 hub 与库被跳过。
      expect(shutdownCalls).toBe(1)
      // 句柄确实释放了：库文件能直接删掉（漏关 store 时 Windows 上是 EPERM）。
      expect(() => rmSync(databasePath, { maxRetries: 0 })).not.toThrow()
      // 已关过就别再关：第二次调用直接返回，不重复 shutdown。
      await expect(started.close()).resolves.toBeUndefined()
      expect(shutdownCalls).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('回收本身失败也不许盖掉原始错误：装载失败就是装载失败', async () => {
    const closed: string[] = []
    const brokenStore = {
      close(): void {
        closed.push('store')
        throw new Error('关闭失败：句柄已坏')
      },
    } as unknown as SqliteRunStore

    await expect(
      bootstrap(env({ CAPSET_DIR: '/tmp/none', LODESTAR_DB_PATH: '/tmp/none.db' }), {
        logger: asLogger(new FakeLogger()),
        signals: false,
        openStore: () => brokenStore,
        loadCapset: async () => {
          throw new Error('capset 装载失败')
        },
      })
    ).rejects.toThrow('capset 装载失败')

    expect(closed).toEqual(['store'])
  })

  it('启动失败默认走 stderr（不是 stdout）：只收 stderr 的部署也看得见', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    class ExitSignal extends Error {}
    try {
      expect(() =>
        reportStartupFailure(new EnvError('环境变量 PORT 必须是 1..65535 的整数：abc', { variable: 'PORT' }), {
          exit: () => {
            throw new ExitSignal('exit 1')
          },
        })
      ).toThrow('exit 1')

      const written = stderrSpy.mock.calls.map((call) => String(call[0])).join('')
      expect(written).toContain('PORT')
      expect(written).toContain('1..65535')
      expect(stdoutSpy).not.toHaveBeenCalled()
      // 一行：没有堆栈（配置错误没有堆栈可看）
      expect(written.trimEnd().split('\n')).toHaveLength(1)
    } finally {
      stderrSpy.mockRestore()
      stdoutSpy.mockRestore()
    }
  })
})

describe('dev 身份绑定非回环地址：必须显式 opt-in', () => {
  const tempDir = (): string => mkdtempSync(join(tmpdir(), 'lodestar-dev-loopback-'))
  it.each([
    ['127.0.0.1', true],
    ['127.255.0.9', true],
    ['localhost', true],
    ['LOCALHOST', true],
    ['::1', true],
    ['[::1]', true],
    // 不是回环：前缀匹配会把前两个判错
    ['127.0.0.1.evil.com', false],
    ['0.0.0.0', false],
    ['::', false],
    ['[::]', false],
    ['10.0.0.5', false],
    ['example.com', false],
    ['', false],
  ])('isLoopbackHost(%s) === %s', (host, expected) => {
    expect(isLoopbackHost(host)).toBe(expected)
  })

  it('dev + 回环地址：不需要 opt-in，也不该刷警告', () => {
    const parsed = readSettings(env({ IDENTITY_MODE: 'dev', HOST: '127.0.0.1', ACTOR_ID: 'dev-act' }))

    expect(parsed.settings.host).toBe('127.0.0.1')
    expect(parsed.warnings.filter((warning) => warning.includes('dev 身份对网络公开'))).toEqual([])
  })

  it('dev + 0.0.0.0 且没有 opt-in：启动前就失败，文案点明变量名与后果', () => {
    const run = (): unknown => readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', ACTOR_ID: 'dev-act' }))

    expect(run).toThrow(EnvError)
    expect(run).toThrow(/LODESTAR_DEV_ALLOW_PUBLIC/)
    expect(run).toThrow(/任何能连上来的客户端/)
  })

  it('dev + :: （IPv6 不限地址）同样要 opt-in', () => {
    expect(() => readSettings(env({ IDENTITY_MODE: 'dev', HOST: '::', ACTOR_ID: 'dev-act' }))).toThrow(/LODESTAR_DEV_ALLOW_PUBLIC/)
  })

  it('dev + 0.0.0.0 + opt-in：放行，并把「对网络公开」写进 warning', () => {
    const parsed = readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', ACTOR_ID: 'dev-act', LODESTAR_DEV_ALLOW_PUBLIC: ' TRUE ' }))

    expect(parsed.settings.host).toBe('0.0.0.0')
    const warning = parsed.warnings.find((entry) => entry.includes('dev 身份对网络公开'))
    expect(warning).toBeDefined()
    expect(warning).toContain('0.0.0.0')
  })

  it('opt-in 是非法值时失败，而不是被当成「开了」或「没开」', () => {
    const run = (): unknown => readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', ACTOR_ID: 'dev-act', LODESTAR_DEV_ALLOW_PUBLIC: 'nonsense' }))

    expect(run).toThrow(EnvError)
    expect(run).toThrow(/LODESTAR_DEV_ALLOW_PUBLIC 只能是 1 或 true/)
  })

  it('header + 回环段内的其它地址：同样放行（原实现只认三个字符串，是漏）', () => {
    // 行为变化点：`127.0.0.2` 属 `127.0.0.0/8`，对外不可达，按回环处理。
    // 原实现用 `LOOPBACK_HOSTS.includes(host)` 只认 `127.0.0.1`/`localhost`/`::1`，
    // 于是这类地址被当成非回环、要求 TRUSTED_GATEWAY——判错方向（把本机地址当公网）。
    const parsed = readSettings(env({ HOST: '127.0.0.2' }))

    expect(parsed.settings.host).toBe('127.0.0.2')
  })

  it('header + 真正的外部地址：仍然要求 TRUSTED_GATEWAY', () => {
    expect(() => readSettings(env({ HOST: '10.0.0.5' }))).toThrow(/TRUSTED_GATEWAY=true/)
  })

  it('header + 0.0.0.0：仍走 TRUSTED_GATEWAY 那条既有规则，没被新守卫误拦', () => {
    const run = (): unknown => readSettings(env({ HOST: '0.0.0.0' }))

    expect(run).toThrow(/TRUSTED_GATEWAY=true/)
    // 显式信任网关后放行：新守卫不参与 header 分支。
    expect(readSettings(env({ HOST: '0.0.0.0', TRUSTED_GATEWAY: 'true' })).settings.host).toBe('0.0.0.0')
  })

  it('启动日志把 dev 公开这件事真的打了出来（warn 级，不是 warning 数组里躺着）', async () => {
    const dir = tempDir()
    try {
      const logger = new FakeLogger()
      const started = await bootstrap(
        env({
          IDENTITY_MODE: 'dev',
          ACTOR_ID: 'dev-act',
          HOST: '0.0.0.0',
          LODESTAR_DEV_ALLOW_PUBLIC: '1',
          CAPSET_DIR: dir,
          LODESTAR_DB_PATH: join(dir, 'runs.db'),
        }),
        {
          logger: asLogger(logger),
          signals: false,
          loadCapset: async () => fakeCapset(),
          listen: async () => 'http://0.0.0.0:8080',
        }
      )

      const warned = logger.entries.find((entry) => entry.level === 'warn' && entry.message.includes('dev 身份对网络公开'))
      expect(warned).toBeDefined()
      expect(warned?.fields).toEqual({ dimension: 'settings' })

      await started.close()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})

/** 假定时器：周期对账的用例不等真实时钟。 */
class FakeScheduler implements ReconcileScheduler {
  readonly handlers: Array<() => void> = []
  readonly intervals: number[] = []
  readonly cleared: Array<ReturnType<typeof setInterval>> = []

  setInterval(handler: () => void, intervalMs: number): ReturnType<typeof setInterval> {
    this.handlers.push(handler)
    this.intervals.push(intervalMs)
    return this.handlers.length as unknown as ReturnType<typeof setInterval>
  }

  clearInterval(handle: ReturnType<typeof setInterval>): void {
    this.cleared.push(handle)
  }

  fire(index = 0): void {
    this.handlers[index]?.()
  }
}

/** 让一轮 `reconcile()` 的 Promise 链跑完（内部有多层 await）。 */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('compose：周期对账（孤儿 run 的真正口子在服务端）', () => {
  const tempDir = (): string => mkdtempSync(join(tmpdir(), 'lodestar-reconcile-loop-'))

  it('默认关（`0`）：只有启动那一次对账，与周期化之前的行为一致', () => {
    // 默认关的理由不是保守，是**进程之间识别不了彼此**：周期对账会把另一个实例正在执行的
    // run 收成 Failed。启动那次本来也有这个风险，但只发生一瞬间；周期化会变成每轮都可能。
    // 开启周期等于声明「这个库只有一个实例在写」。
    expect(settingsFrom(env()).reconcileIntervalMs).toBe(0)
    expect(settingsFrom(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })).reconcileIntervalMs).toBe(0)
    // 显式开启必须真的生效，否则「默认关」会掩盖「这个开关是坏的」。
    expect(settingsFrom(env({ LODESTAR_RECONCILE_INTERVAL_MS: '60000' })).reconcileIntervalMs).toBe(60_000)
  })

  it.each(['abc', '-1', '1e3'])('非法值 %s 死在解析期：文案点名变量，不是静默回退', (raw) => {
    const run = (): unknown => readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: raw }))

    expect(run).toThrow(EnvError)
    expect(run).toThrow(/LODESTAR_RECONCILE_INTERVAL_MS/)
  })

  it('超过 Node 定时器上限的间隔死在解析期：不靠 Node 把它钳成 1ms', () => {
    // `setInterval` 收到超过 2^31-1 的延迟会静默钳成 1ms（只在 stderr 一条 TimeoutOverflowWarning）：
    // 运维想写「一小时」写成 `3600000000`，得到的是「每毫秒对账一次」。误用要在解析期被拒绝。
    const tooLong = (): unknown => readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '2147483648' }))

    expect(tooLong).toThrow(EnvError)
    expect(tooLong).toThrow(/LODESTAR_RECONCILE_INTERVAL_MS/)
    // 上限本身仍然可用：拒绝的是「超出」，不是「很大」。
    expect(settingsFrom(env({ LODESTAR_RECONCILE_INTERVAL_MS: '2147483647' })).reconcileIntervalMs).toBe(2_147_483_647)
  })

  it('周期到点就把「创建阶段被中止」留下的孤儿 run 收口，日志写清收口几条', async () => {
    const store = new MemoryRunStore()
    const scheduler = new FakeScheduler()
    const logger = new FakeLogger()

    const composed = await compose({
      settings: settingsFrom(env({ LODESTAR_RECONCILE_INTERVAL_MS: '50' })),
      capset: fakeCapset(),
      store,
      logger: asLogger(logger),
      scheduler,
    })

    expect(scheduler.intervals).toEqual([50])
    // 启动那一次已经跑过：这里补一条「上一个进程/客户端中止后留下」的孤儿。
    await store.create({
      id: 'orphan',
      taskId: 'orphan',
      ownerId: 'u1',
      status: 'Running',
      input: '创建响应没回到客户端的那次提交',
      createdAt: '2026-01-01T00:00:00.000Z',
      startedAt: '2026-01-01T00:00:00.000Z',
    })

    scheduler.fire()
    await flush()

    expect((await store.get('orphan'))?.status).toBe('Failed')
    const done = logger.find('周期对账完成')
    expect(done?.fields).toMatchObject({ dimension: 'reconcile', trigger: 'interval', settled: 1, remainingAtLeast: 0 })

    composed.reconcileLoop.stop()
  })

  it('装配中途抛错时定时器还没排上：不会留下一个没人停的周期对账', async () => {
    const store = new MemoryRunStore()
    const scheduler = new FakeScheduler()
    const logger = new FakeLogger()
    const settings = settingsFrom(env({ LODESTAR_RECONCILE_INTERVAL_MS: '50' }))

    // `createModelService` 在 `baseUrl` 不是字符串时会抛（`.replace` 拿到 undefined）：
    // 用它当「装配后期失败」的确定性入口，比注入一个会抛的 store 更贴近真实故障。
    const broken = { ...settings, model: { ...settings.model, baseUrl: undefined as unknown as string } }

    await expect(compose({ settings: broken, capset: fakeCapset(), store, logger: asLogger(logger), scheduler })).rejects.toThrow(TypeError)

    // 定时器是在装配的最后一步才排的：中途失败意味着它根本没排上，
    // 所以 `bootstrap` 拿不到 `Composed` 也不会漏掉一个在跑的定时器。
    expect(scheduler.intervals).toEqual([])
    expect(scheduler.cleared).toEqual([])
  })

  it('intervalMs=0 不排定时器：compose 只做启动那一次收口', async () => {
    const scheduler = new FakeScheduler()
    const composed = await compose({
      settings: settingsFrom(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
      scheduler,
    })

    expect(scheduler.intervals).toEqual([])
    expect(composed.reconcileLoop.running).toBe(false)
  })

  it('close() 先停周期对账：关库之后再 tick 不会碰已关闭的句柄', async () => {
    const dir = tempDir()
    try {
      const scheduler = new FakeScheduler()
      const logger = new FakeLogger()
      const started = await bootstrap(env({ CAPSET_DIR: dir, LODESTAR_DB_PATH: join(dir, 'runs.db'), LODESTAR_RECONCILE_INTERVAL_MS: '50' }), {
        logger: asLogger(logger),
        signals: false,
        loadCapset: async () => fakeCapset(),
        listen: async () => 'http://127.0.0.1:8080',
        scheduler,
      })

      expect(scheduler.intervals).toEqual([50])
      await started.close()
      expect(scheduler.cleared).toHaveLength(1)

      // 停掉之后即使定时器还握着旧的 handler，也不该再跑一轮、更不该打「完成」。
      scheduler.fire()
      await flush()
      expect(logger.entries.filter((entry) => entry.message === '周期对账完成')).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})
