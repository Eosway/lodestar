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
} from '../src/assembly/index.js'
import { databaseBanner, databaseLocation, EnvError, type EnvSource } from '../src/env/index.js'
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

describe('compose: settings parsing, where an illegal setting must die before the store opens', () => {
  it('defaults: write tools off, data scope off, identity from request headers', () => {
    const settings = readSettings(env()).settings
    expect(settings.writeToolsMode).toBe('off')
    expect(settings.scopePolicy).toBe('off')
    expect(settings.identityMode).toBe('header')
    // 历史注入与它三个上限：缺省必须与说明书一致。开关**默认开**（多轮是面板的常态，
    // 真机 A/B 对照见 `.local/inbox/e2e-multiturn-rc1.md`），要单轮得显式写 `off`。
    expect(settings.historyInjection).toBe('on')
    expect(settings.historyMaxTurns).toBe(5)
    expect(settings.historyMaxMessages).toBe(20)
    expect(settings.historyMaxBytes).toBe(8192)
  })

  it('an explicit LODESTAR_HISTORY_INJECTION=off is the only way back to single-turn semantics', () => {
    // 缺省是 `on`（见上一条）；`off` 得由运维明写，写错立刻在解析期炸掉，不靠「猜他要什么」。
    expect(readSettings(env({ LODESTAR_HISTORY_INJECTION: 'off' })).settings.historyInjection).toBe('off')
  })

  it('an illegal LODESTAR_HISTORY_INJECTION dies at parse time instead of silently becoming the default', () => {
    // 这张卡叫它「回落」，但历史注入走的是 `requireEnum`：非法值抛 `EnvError`，
    // 既不会静默变成 `on` 也不会变成 `off`。静默回落会让「我明明写了 off」变成一句无人知晓的注入。
    expect(() => readSettings(env({ LODESTAR_HISTORY_INJECTION: 'maybe' })).settings).toThrow(EnvError)
    expect(() => readSettings(env({ LODESTAR_HISTORY_INJECTION: 'maybe' })).settings).toThrow('LODESTAR_HISTORY_INJECTION')
  })

  it('explicit settings override the defaults: the wall clock and step limit must both come from env', () => {
    const settings = readSettings(env({ LODESTAR_RUN_TIMEOUT_MS: '1234', LODESTAR_MAX_TOOL_CALLS: '3' })).settings
    expect(settings.runTimeoutMs).toBe(1234)
    expect(settings.maxToolCalls).toBe(3)
  })

  it('判据 1: the thinking switch defaults to "nothing configured" — no key on the model config at all', () => {
    const { model } = readSettings(env()).settings
    // 两个键都不该存在：`thinkingFormat: 'none'` 或 `thinking: 'off'` 都是「写了但等于没配」，
    // 而下游（`createModelService`/`createAgent`）靠「有没有这个键」决定要不要改请求。
    expect(Object.hasOwn(model, 'thinkingFormat')).toBe(false)
    expect(Object.hasOwn(model, 'thinking')).toBe(false)
  })

  it('判据 4/5: qwen-chat-template reaches the model config, and the level only appears when it is not off', () => {
    const { model } = readSettings(env({ LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template' })).settings
    expect(model.thinkingFormat).toBe('qwen-chat-template')
    expect(Object.hasOwn(model, 'thinking')).toBe(false)

    const thinking = readSettings(env({ LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template', LODESTAR_MODEL_THINKING: 'high' })).settings.model
    expect(thinking.thinking).toBe('high')
  })

  it('判据 3: a thinking level is refused only when neither route can carry it, and the message names both routes', () => {
    // 「以为开了其实没开」的典型误配：档位写了，但推理没开、写法也没选，档位会被一路丢掉。
    expect(() => readSettings(env({ LODESTAR_MODEL_THINKING: 'high' })).settings).toThrow(EnvError)
    expect(() => readSettings(env({ LODESTAR_MODEL_THINKING: 'high' })).settings).toThrow('MODEL_REASONING=true')
    expect(() => readSettings(env({ LODESTAR_MODEL_THINKING: 'high' })).settings).toThrow('LODESTAR_MODEL_THINKING_FORMAT')
    // 显式写 none 与不写同义，同样拒绝。
    expect(() => readSettings(env({ LODESTAR_MODEL_THINKING: 'low', LODESTAR_MODEL_THINKING_FORMAT: 'none' })).settings).toThrow(EnvError)
  })

  it('判据 1: MODEL_REASONING=true carries the level on the Responses channel, so no format is needed', () => {
    // 主线走的就是这条路：pi 的 responses adapter 把档位译成 `reasoning:{effort}`。
    const { model } = readSettings(env({ MODEL_REASONING: 'true', LODESTAR_MODEL_THINKING: 'high' })).settings
    expect(model.reasoning).toBe(true)
    expect(model.thinking).toBe('high')
    expect(Object.hasOwn(model, 'thinkingFormat')).toBe(false)
  })

  it('装配把模型可见正文的出口交给 runner：按 runId 造 recorder', async () => {
    const composed = await compose({
      settings: settingsFrom(env({})),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })

    // 恒注入（没有开关）：回放的正文来自这条通道，部署方不该有「关掉它」的旋钮。
    expect(typeof composed.runnerOptions.toolResultRecorder).toBe('function')

    // 顺着这条通道真的写一次库：证明它落到的是装配用的那个 store，而不是别处的影子。
    const store = new MemoryRunStore()
    const composedWithStore = await compose({
      settings: settingsFrom(env({})),
      capset: fakeCapset(),
      store,
      logger: asLogger(new FakeLogger()),
    })
    await store.create({ id: 'run-x', taskId: 'run-x', ownerId: 'u1', status: 'Running', input: '查报警', createdAt: '2026-12-10T00:00:00.000Z' })
    await store.appendToolInvocation({
      id: 'inv-1',
      runId: 'run-x',
      stepIndex: 1,
      tool: 'alarm.query',
      argsHash: 'sha256:0',
      ok: true,
      elapsedMs: 1,
      createdAt: '2026-12-10T00:00:00.000Z',
      providerCallId: 'call-x',
    })
    const recorder = composedWithStore.runnerOptions.toolResultRecorder?.('run-x')
    expect(typeof recorder?.recordModelVisibleText).toBe('function')
    // 回调签名照 runtime 的契约：不返回值、不抛错。
    expect(() => recorder?.recordModelVisibleText('call-x', '正文', 6, false)).not.toThrow()
    // 落库是旁路的，给自己一个宏任务再读（recorder 不等待写入）。
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await store.toolInvocations('run-x'))[0]?.modelVisibleText).toBe('正文')
  })

  it('the level reaches the runner as thinkingLevel on that same combination — it is not silently dropped', async () => {
    // 判据 1 的另一半：配置合法不等于档位真的到了 `createAgent`，所以断言装配产出的 runnerOptions。
    const composed = await compose({
      settings: settingsFrom(env({ MODEL_REASONING: 'true', LODESTAR_MODEL_THINKING: 'high' })),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })

    expect(composed.runnerOptions.thinkingLevel).toBe('high')
    // `model.reasoning` 仍由 `MODEL_REASONING` 决定，没有被顺手改成无条件 true。
    expect(composed.settings.model.reasoning).toBe(true)
    expect(readSettings(env({})).settings.model.reasoning).toBe(false)
  })

  it.each([
    ['LODESTAR_WRITE_TOOLS 非法', { LODESTAR_WRITE_TOOLS: 'yes' }, 'LODESTAR_WRITE_TOOLS'],
    ['LODESTAR_HISTORY_INJECTION 非法', { LODESTAR_HISTORY_INJECTION: 'true' }, 'LODESTAR_HISTORY_INJECTION'],
    ['LODESTAR_HISTORY_MAX_TURNS 非法', { LODESTAR_HISTORY_MAX_TURNS: '0' }, 'LODESTAR_HISTORY_MAX_TURNS'],
    // 一轮恒为两条消息：上限 1 等于每轮都装不下，注入会一条不剩地空转——这种配置不该合法。
    ['LODESTAR_HISTORY_MAX_MESSAGES 小于一轮', { LODESTAR_HISTORY_MAX_MESSAGES: '1' }, 'LODESTAR_HISTORY_MAX_MESSAGES'],
    ['LODESTAR_SCOPE_POLICY 非法', { LODESTAR_SCOPE_POLICY: 'enforce' }, 'LODESTAR_SCOPE_POLICY'],
    ['IDENTITY_MODE 非法', { IDENTITY_MODE: 'oidc' }, 'IDENTITY_MODE'],
    ['生产环境禁用 dev 身份', { IDENTITY_MODE: 'dev', NODE_ENV: 'production' }, '生产环境禁止'],
    ['header 身份绑定非回环地址', { HOST: '0.0.0.0' }, 'TRUSTED_GATEWAY'],
  ])('%s 时抛 EnvError', (_label, overrides, expected) => {
    expect(() => readSettings(env(overrides as EnvSource)).settings).toThrow(expected)
    expect(() => readSettings(env(overrides as EnvSource)).settings).toThrow(EnvError)
  })

  it('the illegal value the operator typed reaches the structured fields, not just the message', () => {
    // 结构化日志找不到原值时，运维只能去猜「他到底填了什么」。`fields` 由解析器自己拼，
    // 调用点没有「只传变量名、不传原值」这个选项。
    try {
      void readSettings(env({ LODESTAR_SCOPE_POLICY: 'enforce' } as EnvSource))
      expect.unreachable('非法取值必须抛错')
    } catch (error) {
      expect((error as EnvError).fields).toMatchObject({ variable: 'LODESTAR_SCOPE_POLICY', policy: 'enforce' })
    }
  })

  it('an illegal setting fails before the store is created: bootstrap fails and leaves no database with tables', async () => {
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

describe('compose: a missing required variable dies at parse time, table-driven so a new required variable cannot be forgotten', () => {
  /**
   * 测试表故意与实现里的常量分开写：两处必须同集合。
   * 若只改 `REQUIRED_ENV_VARS` 不改这里，下面第一条断言就会红——那正是要的提醒。
   */
  const EXPECTED_REQUIRED: readonly string[] = ['BACKEND_BASE_URL', 'CAPSET_DIR', 'MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_ID']

  it('the test table and the exported required list hold the same set', () => {
    expect([...REQUIRED_ENV_VARS].sort()).toEqual([...EXPECTED_REQUIRED].sort())
  })

  it('the assembly never calls readRequired directly, bypassing the list', () => {
    // 单点定义的价值在于「新加一个必填变量只改一处」：一旦有人写死 `readRequired(env, 'X')`，
    // 那个 X 也不会进清单，这条断言负责把这种绕道挡住。
    // 扫整个 `assembly/` 目录而不是某一个文件：拆文件之后「没人守的新文件」就是这道闸的漏洞。
    const dir = new URL('../src/assembly/', import.meta.url)
    const sources = readdirSync(dir)
      .filter((name) => name.endsWith('.ts'))
      .map((name) => readFileSync(new URL(name, dir), 'utf8'))
    expect(sources.length).toBeGreaterThan(1)
    const literals = sources.flatMap((source) => [...source.matchAll(/readRequired\(env,\s*'([A-Z_]+)'\)/g)].map((match) => match[1]))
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

describe('compose: the confirmation secret length is enforced at startup, sharing one boundary with the library', () => {
  it('the boundary is the same constant the library uses: 64', () => {
    expect(CONFIRMATION_SECRET_MAX_BYTES).toBe(64)
    expect(settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: 'x'.repeat(CONFIRMATION_SECRET_MAX_BYTES) })).confirmationSecretState).toBe('configured')
  })

  it('one byte over the limit throws EnvError naming the limit and the variable', () => {
    const tooLong = 'x'.repeat(CONFIRMATION_SECRET_MAX_BYTES + 1)
    expect(() => settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: tooLong }))).toThrow(EnvError)
    expect(() => settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: tooLong }))).toThrow('LODESTAR_CONFIRMATION_SECRET')
    expect(() => settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: tooLong }))).toThrow(String(CONFIRMATION_SECRET_MAX_BYTES))
  })

  it('counts bytes rather than characters: 32 CJK characters are 96 bytes', () => {
    expect(() => settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: '密'.repeat(32) }))).toThrow(EnvError)
    expect(() => settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: '密'.repeat(32) }))).toThrow('96 字节')
  })
})

describe('compose: the startup log no longer lies about the secret state, writing only one of three classes', () => {
  function confirmationLog(logger: FakeLogger): { readonly level: string; readonly fields: Record<string, unknown> | undefined } | undefined {
    return logger.entries.find((entry) => entry.message.includes('确认令牌验签已就绪') || entry.message.includes('确认令牌验签未被使用'))
  }

  it('a configured secret logs configured and never the secret itself', async () => {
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

  it('an unset secret logs missing-or-invalid rather than configured', async () => {
    const logger = new FakeLogger()
    await compose({
      settings: settingsFrom(env({ LODESTAR_WRITE_TOOLS: 'on' })),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(logger),
    })

    expect(confirmationLog(logger)?.fields?.secret).toBe('missing-or-invalid')
  })

  it('an over-long secret injected past parsing logs only the class, never the length', async () => {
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

describe('compose: identity resolver selection (A)', () => {
  it('header mode: no identity header means 401, and the header yields the actor', async () => {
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

  it('header mode ignores a self-reported x-actor-id, which is dev resolver behavior and would allow any identity', async () => {
    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(() => composed.identity.resolve(emptyRequest({ 'x-actor-id': 'someone' }))).toThrow(IdentityError)
  })

  it('dev mode: no header still yields the configured actor, so forging headers has no effect', async () => {
    const composed = await compose({
      settings: settingsFrom(env({ IDENTITY_MODE: 'dev', ACTOR_ID: 'dev-act', ACTOR_PERMISSIONS: 'alarm:read' })),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })
    expect(composed.identity.resolve(emptyRequest({ 'x-actor-id': 'someone' })).actor.id).toBe('dev-act')
    expect(composed.identity.resolve(emptyRequest()).actor.id).toBe('dev-act')
  })

  it('dev with a production environment is refused at parse time instead of silently degrading to the dev identity', () => {
    // 拒绝发生在 `readSettings`（解析边界）而不是 `compose`：`compose` 现在只吃已解析的 settings，
    // 它连「生产环境」这个概念都看不到——这正是「装配不该读 env」的意思。
    expect(() => settingsFrom(env({ IDENTITY_MODE: 'dev', NODE_ENV: 'production' }))).toThrow('生产环境禁止使用 IDENTITY_MODE=dev')
  })
})

describe('compose: where outbound credentials come from (B)', () => {
  it('each identity gets its own transport with its own Authorization, empty when absent', async () => {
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

describe('compose: the audit sink cannot be switched off (C)', () => {
  it('the runner receives the sink that writes into the injected store, so one call leaves a row', async () => {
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

describe('compose: settle at startup (D)', () => {
  it('a non-terminal run left by the previous process is settled before compose returns, without waiting for a request', async () => {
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

describe('compose: confirmation wiring is computed once (E)', () => {
  it('without a secret neither the hub nor the runner has confirmation wiring', async () => {
    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(composed.confirmationSecret).toBeUndefined()
    expect(composed.confirmations).toBeUndefined()
    expect(composed.runnerOptions.confirmations).toBeUndefined()
    expect(composed.runnerOptions.confirmationSecret).toBeUndefined()
  })

  it('with a secret the minting wiring is one instance shared by the hub and the runner', async () => {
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

  it('a blank secret counts as unset: an empty secret is a public secret', async () => {
    const composed = await compose({
      settings: settingsFrom(env({ LODESTAR_CONFIRMATION_SECRET: '   ' })),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })
    expect(composed.confirmations).toBeUndefined()
  })
})

describe('compose: log wording and the capability view (F / L3)', () => {
  it('with write tools off, the startup tool count comes from the filtered registry rather than the loaded one', async () => {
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

  it('the capability view carries both withheld tools and degradation diagnostics, never mixed and never reduced to missing only', async () => {
    const composed = await compose({
      settings: settingsFrom(env()),
      capset: fakeCapset({ degraded: true }),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
    })
    expect(composed.capabilities.tools).toEqual([{ name: 'alarm.query', title: '查询报警', kind: 'business.query' }])
    expect(composed.capabilities.withheld.map((entry) => entry.tool)).toEqual(['device.add'])
    expect(composed.capabilities.diagnostics).toEqual([{ kind: 'degraded', tool: 'alarm.query', reason: '上游只回 50 条' }])
  })
})

describe('compose: fallback limits (G / H)', () => {
  it('without a configured wall clock the limit is 60 seconds, not unlimited', async () => {
    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(composed.runTimeoutMs).toBe(60000)
    expect(composed.settings.runTimeoutMs).toBe(60000)
  })

  it('without a configured step limit the cap is 8, not unlimited', async () => {
    const composed = await compose({ settings: settingsFrom(env()), capset: fakeCapset(), store: new MemoryRunStore(), logger: asLogger(new FakeLogger()) })
    expect(composed.maxToolCalls).toBe(8)
    expect(composed.runnerOptions.maxToolCalls).toBe(8)
  })

  it('an env value wins and the default never overrides it', async () => {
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

describe('compose: numeric setting boundaries, where blank is not absent and illegality comes before the store opens', () => {
  it('a blank PORT falls back to 8080 with one warning: falling back is safe, silence is not', () => {
    const parsed = readSettings(env({ PORT: '' }))
    expect(parsed.settings.port).toBe(8080)
    expect(parsed.warnings).toHaveLength(1)
    expect(parsed.warnings[0]).toContain('PORT')
    expect(parsed.warnings[0]).toContain('8080')
  })

  it('pure whitespace equals an empty string, and each of the three numeric variables leaves one warning', () => {
    const parsed = readSettings(env({ PORT: '   ', LODESTAR_RUN_TIMEOUT_MS: ' ', LODESTAR_MAX_TOOL_CALLS: '\t' }))
    expect(parsed.settings.port).toBe(8080)
    expect(parsed.settings.runTimeoutMs).toBe(60000)
    expect(parsed.settings.maxToolCalls).toBe(8)
    expect(parsed.warnings).toHaveLength(3)
  })

  it('an unset variable leaves no warning: being absent is allowed by design', () => {
    const parsed = readSettings(env())
    expect(parsed.warnings).toEqual([])
    expect(parsed.settings.port).toBe(8080)
    expect(parsed.settings.runTimeoutMs).toBe(60000)
    expect(parsed.settings.maxToolCalls).toBe(8)
  })

  it('a blank LOG_LEVEL falls back to info while a legal value is kept as given', () => {
    expect(readSettings(env({ LOG_LEVEL: '  ' })).settings.logLevel).toBe('info')
    expect(readSettings(env({ LOG_LEVEL: ' DEBUG ' })).settings.logLevel).toBe('debug')
  })

  /**
   * 启动日志是 `logger.error(error.fields ?? {}, error.message)`：`fields` 空了，
   * 运维写错值时日志里就只剩一句「只能是 require 或 off」，看不出他写的是什么。
   * 三个枚举的键名沿旧实现：策略用 `policy`，另两个用 `value`。
   */
  describe('an illegal enum value reaches the startup log with the offending raw value', () => {
    const fieldsOf = (overrides: EnvSource): Record<string, unknown> | undefined => {
      try {
        readSettings(env(overrides))
      } catch (error) {
        return (error as EnvError).fields
      }
      throw new Error('预期 readSettings 抛 EnvError')
    }

    it('keeps the offending scope policy under policy', () => {
      expect(fieldsOf({ LODESTAR_SCOPE_POLICY: 'enforce' })).toEqual({ variable: 'LODESTAR_SCOPE_POLICY', policy: 'enforce' })
    })

    it('keeps the offending write switch under value', () => {
      expect(fieldsOf({ LODESTAR_WRITE_TOOLS: 'yes' })).toEqual({ variable: 'LODESTAR_WRITE_TOOLS', value: 'yes' })
    })

    it('keeps the offending log level under value', () => {
      expect(fieldsOf({ LOG_LEVEL: 'nonsense' })).toEqual({ variable: 'LOG_LEVEL', value: 'nonsense' })
    })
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

describe('compose: blank is not absent, since DB_PATH and HOST have no temporary value to fall back to', () => {
  it('an unset LODESTAR_DB_PATH uses the default path', () => {
    expect(readSettings(env()).settings.databasePath).toBe('.data/lodestar.db')
  })

  it('a relative LODESTAR_DB_PATH is kept as given, since making it absolute is outside this boundary', () => {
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

  it('a legal HOST is trimmed, so a padded 127.0.0.1 equals the bare one', () => {
    expect(readSettings(env({ HOST: ' 127.0.0.1 ' })).settings.host).toBe('127.0.0.1')
  })
})

describe('compose: model numeric settings parsed like PORT', () => {
  it('a blank value means unset with no warning: these two have no default, and undefined is their absent form', () => {
    const parsed = readSettings(env({ MODEL_CONTEXT_WINDOW: ' ', MODEL_MAX_TOKENS: '' }))
    expect(parsed.settings.model.contextWindow).toBeUndefined()
    expect(parsed.settings.model.maxTokens).toBeUndefined()
    expect(parsed.warnings).toEqual([])
  })

  it('a legal positive integer reaches settings unchanged', () => {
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

describe('compose: dev identity permission normalization, a behavior change from keeping the empty string', () => {
  it('an empty ACTOR_PERMISSIONS yields an empty array rather than one empty string, which would disguise an unset list as a bogus permission', () => {
    const parsed = readSettings(env({ IDENTITY_MODE: 'dev', ACTOR_PERMISSIONS: '' }))
    expect(parsed.settings.devIdentity.permissions).toEqual([])
  })

  it('empty entries and surrounding whitespace are dropped, so a padded list becomes just its real permissions', () => {
    const parsed = readSettings(env({ IDENTITY_MODE: 'dev', ACTOR_PERMISSIONS: 'a, ,b, ' }))
    expect(parsed.settings.devIdentity.permissions).toEqual(['a', 'b'])
  })

  it('an unset value has default permissions so the dev identity can run read tools', () => {
    expect(readSettings(env({ IDENTITY_MODE: 'dev' })).settings.devIdentity.permissions).toEqual(['alarm:read'])
  })
})
describe('startup boundary: an illegal value creates no store, a blank fallback leaves a trace, failures go to stderr, and partial work is released', () => {
  function tempDir(): string {
    return mkdtempSync(join(tmpdir(), 'lodestar-bootstrap-'))
  }

  it('PORT=abc fails before the store exists, leaving the directory empty', async () => {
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

  it('a blank PORT still starts: the port falls back to 8080 and both the warning and the listening line go through the injected logger', async () => {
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

  it('the startup line names the identity mode, so a deployment can tell from its own logs which resolver is live', async () => {
    const dir = tempDir()
    try {
      const logger = new FakeLogger()
      const started = await bootstrap(env({ IDENTITY_MODE: 'dev', CAPSET_DIR: dir, LODESTAR_DB_PATH: join(dir, 'runs.db') }), {
        logger: asLogger(logger),
        signals: false,
        loadCapset: async () => fakeCapset(),
        listen: async () => 'http://127.0.0.1:8080',
      })

      const listening = logger.find('lodestar-server listening')
      // 判别力前提：这条配置与默认值不同，否则「字段名改坏」也会因为值巧合而看不出来。
      expect(started.composed.settings.identityMode).toBe('dev')
      expect(listening?.fields).toHaveProperty('identityMode')
      expect(listening?.fields?.identityMode).toBe(started.composed.settings.identityMode)

      await started.close()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('the startup line gives the absolute database path, the configured value, and the cwd, since a relative path alone says nothing', async () => {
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

  it('the three-part database description comes from one resolver and shows both the absolute path and the configured value', () => {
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

  it('after a failed listen the store is closed: the file can be deleted and reopened without EBUSY', async () => {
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

  it('when app.close throws during shutdown the hub and store still close while the error is rethrown, since otherwise the flags stay set and the handles never release', async () => {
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

  it('a failing release must not mask the original error: a load failure stays a load failure', async () => {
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

  it('a startup failure goes to stderr by default so deployments that collect only stderr still see it', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    class ExitSignal extends Error {}
    // stub 必须接住 code：断言对象是进程真正会拿到的退出码，而不是我们自己塞进字符串里的那个数字。
    let exitCode: number | undefined
    try {
      expect(() =>
        reportStartupFailure(new EnvError('环境变量 PORT 必须是 1..65535 的整数：abc', { variable: 'PORT' }), {
          exit: (code: number) => {
            exitCode = code
            throw new ExitSignal(`exit ${code}`)
          },
        })
      ).toThrow('exit 1')

      expect(exitCode).toBe(1)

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

describe('a dev identity on a non-loopback address requires an explicit opt-in', () => {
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

  it('dev on a loopback address needs no opt-in and raises no warning', () => {
    const parsed = readSettings(env({ IDENTITY_MODE: 'dev', HOST: '127.0.0.1', ACTOR_ID: 'dev-act' }))

    expect(parsed.settings.host).toBe('127.0.0.1')
    expect(parsed.warnings.filter((warning) => warning.includes('dev 身份对网络公开'))).toEqual([])
  })

  it('dev on 0.0.0.0 without an opt-in fails before startup, naming the variable and the consequence', () => {
    const run = (): unknown => readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', ACTOR_ID: 'dev-act' }))

    expect(run).toThrow(EnvError)
    expect(run).toThrow(/LODESTAR_DEV_ALLOW_PUBLIC/)
    expect(run).toThrow(/任何能连上来的客户端/)
  })

  it('dev on the IPv6 wildcard address requires an opt-in too', () => {
    expect(() => readSettings(env({ IDENTITY_MODE: 'dev', HOST: '::', ACTOR_ID: 'dev-act' }))).toThrow(/LODESTAR_DEV_ALLOW_PUBLIC/)
  })

  it('dev on 0.0.0.0 with an opt-in passes and records the network exposure in a warning', () => {
    const parsed = readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', ACTOR_ID: 'dev-act', LODESTAR_DEV_ALLOW_PUBLIC: ' TRUE ' }))

    expect(parsed.settings.host).toBe('0.0.0.0')
    const warning = parsed.warnings.find((entry) => entry.includes('dev 身份对网络公开'))
    expect(warning).toBeDefined()
    expect(warning).toContain('0.0.0.0')
  })

  it('an illegal opt-in value fails instead of counting as on or off', () => {
    const run = (): unknown => readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', ACTOR_ID: 'dev-act', LODESTAR_DEV_ALLOW_PUBLIC: 'nonsense' }))

    expect(run).toThrow(EnvError)
    expect(run).toThrow(/LODESTAR_DEV_ALLOW_PUBLIC 只能是 1 或 true/)
  })

  it('header mode with another address in the loopback range passes, which the earlier three-string check missed', () => {
    // 行为变化点：`127.0.0.2` 属 `127.0.0.0/8`，对外不可达，按回环处理。
    // 原实现用 `LOOPBACK_HOSTS.includes(host)` 只认 `127.0.0.1`/`localhost`/`::1`，
    // 于是这类地址被当成非回环、要求 TRUSTED_GATEWAY——判错方向（把本机地址当公网）。
    const parsed = readSettings(env({ HOST: '127.0.0.2' }))

    expect(parsed.settings.host).toBe('127.0.0.2')
  })

  it('header mode with a real external address still requires TRUSTED_GATEWAY', () => {
    expect(() => readSettings(env({ HOST: '10.0.0.5' }))).toThrow(/TRUSTED_GATEWAY=true/)
  })

  it('header mode with 0.0.0.0 still follows the existing TRUSTED_GATEWAY rule and is not caught by the new guard', () => {
    const run = (): unknown => readSettings(env({ HOST: '0.0.0.0' }))

    expect(run).toThrow(/TRUSTED_GATEWAY=true/)
    // 显式信任网关后放行：新守卫不参与 header 分支。
    expect(readSettings(env({ HOST: '0.0.0.0', TRUSTED_GATEWAY: 'true' })).settings.host).toBe('0.0.0.0')
  })

  it('the startup log really emits the dev exposure at warn level rather than parking it in a warnings array', async () => {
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

describe('compose: periodic reconcile, where orphan runs really accumulate', () => {
  const tempDir = (): string => mkdtempSync(join(tmpdir(), 'lodestar-reconcile-loop-'))

  it('off by default (0): only the startup reconcile, matching the behavior before the timer', () => {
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

  it('an interval above the Node timer limit fails at parse time instead of being clamped to 1ms', () => {
    // `setInterval` 收到超过 2^31-1 的延迟会静默钳成 1ms（只在 stderr 一条 TimeoutOverflowWarning）：
    // 运维想写「一小时」写成 `3600000000`，得到的是「每毫秒对账一次」。误用要在解析期被拒绝。
    const tooLong = (): unknown => readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '2147483648' }))

    expect(tooLong).toThrow(EnvError)
    expect(tooLong).toThrow(/LODESTAR_RECONCILE_INTERVAL_MS/)
    // 上限本身仍然可用：拒绝的是「超出」，不是「很大」。
    expect(settingsFrom(env({ LODESTAR_RECONCILE_INTERVAL_MS: '2147483647' })).reconcileIntervalMs).toBe(2_147_483_647)
  })

  it('a tick settles the orphan left by an aborted creation and logs how many it settled', async () => {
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

    // 两个定时器：对账（50）与审批到期扫描（缺省 60000）。顺序即装配顺序。
    expect(scheduler.intervals).toEqual([50, 60_000])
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

  it('a failure mid-wiring happens before the timer exists, so no unreferenced reconcile loop is left behind', async () => {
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

  it('intervalMs=0 schedules no timer, so compose only settles once at startup', async () => {
    const scheduler = new FakeScheduler()
    const composed = await compose({
      settings: settingsFrom(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })),
      capset: fakeCapset(),
      store: new MemoryRunStore(),
      logger: asLogger(new FakeLogger()),
      scheduler,
    })

    // 对账不排定时器（`0` = 只跑启动那一次）；审批到期扫描与它无关，照常排上。
    expect(scheduler.intervals).toEqual([60_000])
    expect(composed.reconcileLoop.running).toBe(false)
  })

  it('close() stops the reconcile loop first, so no tick touches a closed handle', async () => {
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

      expect(scheduler.intervals).toEqual([50, 60_000])
      await started.close()
      // 两个定时器各停一次：对账与审批到期扫描都在关库之前停。
      expect(scheduler.cleared).toHaveLength(2)

      // 停掉之后即使定时器还握着旧的 handler，也不该再跑一轮、更不该打「完成」。
      scheduler.fire()
      await flush()
      expect(logger.entries.filter((entry) => entry.message === '周期对账完成')).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})
