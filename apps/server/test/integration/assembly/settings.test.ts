import { describe, expect, it } from 'vitest'

import { isLoopbackHost, readSettings, REQUIRED_ENV_VARS } from '../../../src/assembly/settings.js'
import { DEFAULT_RUNTIME_MODE } from '../../../src/env/enum.js'
import { EnvError } from '../../../src/env/errors.js'
import type { EnvSource } from '../../../src/env/readers.js'

const baseEnv: EnvSource = {
  BACKEND_BASE_URL: 'http://127.0.0.1:1',
  CAPSET_DIR: '/tmp/capset',
  MODEL_BASE_URL: 'http://127.0.0.1:1',
  MODEL_API_KEY: 'test-key',
  MODEL_ID: 'test-model',
  LODESTAR_SCOPE_POLICY: 'off',
  IDENTITY_MODE: 'dev',
  ACTOR_ID: 'actor-test',
}

function env(overrides: Record<string, string | undefined> = {}): EnvSource {
  return { ...baseEnv, ...overrides }
}

function envErrorOf(run: () => unknown): EnvError {
  try {
    run()
  } catch (error) {
    if (error instanceof EnvError) return error
    throw error
  }
  throw new Error('expected EnvError')
}

describe('readSettings', () => {
  it('rejects each missing or empty required variable and keeps the normal defaults intact', () => {
    for (const name of REQUIRED_ENV_VARS) {
      const error = envErrorOf(() => readSettings(env({ [name]: undefined })))
      expect(error.fields).toEqual({ variable: name })
      expect(error.message).toContain(name)
    }
    expect(envErrorOf(() => readSettings(env({ MODEL_API_KEY: '' }))).fields).toEqual({ variable: 'MODEL_API_KEY' })

    const parsed = readSettings(env())
    expect(parsed.warnings).toEqual([])
    expect(parsed.settings).toMatchObject({
      backendBaseUrl: 'http://127.0.0.1:1',
      capsetDir: '/tmp/capset',
      databasePath: '.data/lodestar.db',
      host: '127.0.0.1',
      port: 8080,
      identityMode: 'dev',
      scopePolicy: 'off',
      writeToolsMode: 'off',
      runTimeoutMs: 60_000,
      maxToolCalls: 8,
      reconcileIntervalMs: 0,
      approvalTtlMs: 600_000,
      approvalSweepMs: 60_000,
      contextMaxBytes: 262_144,
      logLevel: 'info',
    })
    expect(parsed.settings.model).toEqual({
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'test-key',
      modelId: 'test-model',
      reasoning: false,
      contextWindow: undefined,
      maxTokens: undefined,
    })
    expect(parsed.settings.confirmationSecret).toBeUndefined()
  })

  it('accepts port boundaries and rejects non-digit or out-of-range ports naming PORT', () => {
    expect(readSettings(env({ PORT: '1' })).settings.port).toBe(1)
    expect(readSettings(env({ PORT: '65535' })).settings.port).toBe(65_535)
    expect(readSettings(env({ PORT: ' 8080 ' })).settings.port).toBe(8080)
    for (const raw of ['abc', '1.5', '-1', '0', '65536', '1e3', '0x10', '1_000', '+80', '1 2', '99999999999999999999']) {
      const error = envErrorOf(() => readSettings(env({ PORT: raw })))
      expect(error.fields).toMatchObject({ variable: 'PORT', value: raw })
      expect(error.message).toContain('PORT')
    }
  })

  it('distinguishes blank numeric fallback with warning from silent optional blanks and absent defaults', () => {
    const parsed = readSettings(env({ PORT: '   ', LODESTAR_RUN_TIMEOUT_MS: '\t', LODESTAR_MAX_TOOL_CALLS: '', LODESTAR_RECONCILE_INTERVAL_MS: '  ' }))
    expect(parsed.settings).toMatchObject({ port: 8080, runTimeoutMs: 60_000, maxToolCalls: 8, reconcileIntervalMs: 0 })
    expect(parsed.warnings).toHaveLength(4)
    for (const name of ['PORT', 'LODESTAR_RUN_TIMEOUT_MS', 'LODESTAR_MAX_TOOL_CALLS', 'LODESTAR_RECONCILE_INTERVAL_MS']) {
      expect(parsed.warnings.some((warning) => warning.includes(name))).toBe(true)
    }
    const optionalBlank = readSettings(env({ MODEL_CONTEXT_WINDOW: '  ', MODEL_MAX_TOKENS: '' }))
    expect(optionalBlank.warnings).toEqual([])
    expect(optionalBlank.settings.model).toMatchObject({ contextWindow: undefined, maxTokens: undefined })
  })

  it('fails closed on blank non-blank settings and gives enum blanks their fallback while rejecting illegal enums', () => {
    for (const [overrides, variable] of [
      [{ HOST: '   ' }, 'HOST'],
      [{ LODESTAR_DB_PATH: ' ' }, 'LODESTAR_DB_PATH'],
      [{ ACTOR_ID: '\t' }, 'ACTOR_ID'],
    ] as const) {
      expect(envErrorOf(() => readSettings(env(overrides))).fields).toMatchObject({ variable })
    }
    const enumBlanks = readSettings(env({ LODESTAR_WRITE_TOOLS: '  ', LODESTAR_MODEL_THINKING: ' ', LODESTAR_MODEL_THINKING_FORMAT: '', LOG_LEVEL: ' ' }))
    expect(enumBlanks.warnings).toEqual([])
    expect(enumBlanks.settings).toMatchObject({ writeToolsMode: 'off', logLevel: 'info' })
    expect('thinking' in enumBlanks.settings.model).toBe(false)
    for (const [overrides, variable] of [
      [{ LODESTAR_WRITE_TOOLS: 'maybe' }, 'LODESTAR_WRITE_TOOLS'],
      [{ LODESTAR_SCOPE_POLICY: 'strict' }, 'LODESTAR_SCOPE_POLICY'],
      [{ LOG_LEVEL: 'verbose' }, 'LOG_LEVEL'],
    ] as const) {
      expect(envErrorOf(() => readSettings(env(overrides))).fields).toMatchObject({ variable })
    }
  })

  it('enforces timer upper bound and inclusive numeric range boundaries', () => {
    expect(readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })).settings.reconcileIntervalMs).toBe(0)
    expect(readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '2147483647' })).settings.reconcileIntervalMs).toBe(2_147_483_647)
    for (const raw of ['2147483648', '-1', 'abc']) {
      expect(envErrorOf(() => readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: raw }))).fields).toMatchObject({
        variable: 'LODESTAR_RECONCILE_INTERVAL_MS',
        value: raw,
      })
    }
    expect(readSettings(env({ LODESTAR_RUN_TIMEOUT_MS: '1', LODESTAR_MAX_TOOL_CALLS: '1' })).settings).toMatchObject({ runTimeoutMs: 1, maxToolCalls: 1 })
    for (const overrides of [{ LODESTAR_RUN_TIMEOUT_MS: '0' }, { LODESTAR_MAX_TOOL_CALLS: '0' }]) {
      expect(envErrorOf(() => readSettings(env(overrides))).fields).toMatchObject({ variable: Object.keys(overrides)[0] })
    }
    const ranges = [
      ['LODESTAR_APPROVAL_TTL_MS', 'approvalTtlMs', '1', '86400000'],
      ['LODESTAR_APPROVAL_SWEEP_MS', 'approvalSweepMs', '1000', '3600000'],
      ['LODESTAR_CONTEXT_MAX_BYTES', 'contextMaxBytes', '8192', '4194304'],
    ] as const
    for (const [name, field, min, max] of ranges) {
      expect(readSettings(env({ [name]: min })).settings[field]).toBe(Number(min))
      expect(readSettings(env({ [name]: max })).settings[field]).toBe(Number(max))
      for (const raw of [String(Number(min) - 1), String(Number(max) + 1)]) {
        expect(envErrorOf(() => readSettings(env({ [name]: raw }))).fields).toMatchObject({ variable: name, value: raw })
      }
    }
    expect(readSettings(env({ MODEL_CONTEXT_WINDOW: '1', MODEL_MAX_TOKENS: '7' })).settings.model).toMatchObject({ contextWindow: 1, maxTokens: 7 })
    for (const overrides of [{ MODEL_CONTEXT_WINDOW: '0' }, { MODEL_MAX_TOKENS: '0' }, { MODEL_CONTEXT_WINDOW: '1e3' }]) {
      expect(envErrorOf(() => readSettings(env(overrides))).fields).toMatchObject({ variable: Object.keys(overrides)[0] })
    }
  })
})

describe('public bind guards', () => {
  it('treats only real loopback literals and localhost as loopback', () => {
    for (const host of ['127.0.0.1', '127.255.255.254', ' 127.0.0.1 ', 'localhost', 'LOCALHOST', '::1', '[::1]', '0:0:0:0:0:0:0:1']) {
      expect(isLoopbackHost(host), host).toBe(true)
    }
    for (const host of [
      '0.0.0.0',
      '::',
      '[::]',
      '128.0.0.1',
      '192.168.1.10',
      '127.0.0.1.evil.com',
      'localhost.evil.com',
      '127.0.0.1:8080',
      '::ffff:127.0.0.1',
      '',
      '   ',
      'example.com',
    ]) {
      expect(isLoopbackHost(host), host).toBe(false)
    }
  })

  it('allows loopback for header/dev and rejects public header binds unless TRUSTED_GATEWAY is exactly true', () => {
    for (const identityMode of ['header', 'dev'] as const) {
      const loopback = readSettings(env({ IDENTITY_MODE: identityMode, HOST: '127.0.0.1' }))
      expect(loopback.settings).toMatchObject({ identityMode, host: '127.0.0.1' })
      expect(loopback.warnings).toEqual([])
    }
    for (const host of ['0.0.0.0', '192.168.1.20', '127.0.0.1.evil.com']) {
      const error = envErrorOf(() => readSettings(env({ IDENTITY_MODE: 'header', HOST: host })))
      expect(error.fields).toMatchObject({ variable: 'HOST' })
      expect(error.message).toContain('TRUSTED_GATEWAY')
    }
    expect(envErrorOf(() => readSettings(env({ IDENTITY_MODE: 'header', HOST: '0.0.0.0', TRUSTED_GATEWAY: '1' }))).fields).toMatchObject({ variable: 'HOST' })
    expect(envErrorOf(() => readSettings(env({ IDENTITY_MODE: 'header', HOST: '0.0.0.0', LODESTAR_DEV_ALLOW_PUBLIC: '1' }))).fields).toMatchObject({
      variable: 'HOST',
    })
    const headerOk = readSettings(env({ IDENTITY_MODE: 'header', HOST: '0.0.0.0', TRUSTED_GATEWAY: 'true' }))
    expect(headerOk.settings.host).toBe('0.0.0.0')
    expect(headerOk.warnings).toEqual([])
  })

  it('requires explicit public dev opt-in and rejects falsey or invalid opt-in tokens', () => {
    for (const host of ['0.0.0.0', '192.168.1.20', '::', '127.0.0.1.evil.com']) {
      expect(envErrorOf(() => readSettings(env({ IDENTITY_MODE: 'dev', HOST: host }))).fields).toMatchObject({
        variable: 'HOST',
        host,
        identityMode: 'dev',
        optIn: 'LODESTAR_DEV_ALLOW_PUBLIC',
      })
    }
    for (const optIn of ['0', 'false', '', '   ']) {
      expect(envErrorOf(() => readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', LODESTAR_DEV_ALLOW_PUBLIC: optIn }))).fields).toMatchObject({
        variable: 'HOST',
      })
    }
    for (const optIn of ['1', 'true', ' TRUE ']) {
      const parsed = readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', LODESTAR_DEV_ALLOW_PUBLIC: optIn }))
      expect(parsed.settings.host).toBe('0.0.0.0')
      expect(parsed.warnings).toHaveLength(1)
      expect(parsed.warnings[0]).toContain('HOST=0.0.0.0')
      expect(parsed.warnings[0]).toContain('LODESTAR_DEV_ALLOW_PUBLIC=1')
    }
    for (const optIn of ['yes', 'on', '2']) {
      expect(envErrorOf(() => readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', LODESTAR_DEV_ALLOW_PUBLIC: optIn }))).fields).toMatchObject({
        variable: 'LODESTAR_DEV_ALLOW_PUBLIC',
        value: optIn,
      })
    }
    expect(envErrorOf(() => readSettings(env({ IDENTITY_MODE: 'dev', NODE_ENV: 'production' }))).fields).toMatchObject({
      variable: 'IDENTITY_MODE',
      nodeEnv: 'production',
    })
    expect(envErrorOf(() => readSettings(env({ IDENTITY_MODE: 'admin' }))).fields).toMatchObject({ variable: 'IDENTITY_MODE' })
  })
})

describe('model thinking settings', () => {
  it('rejects non-off thinking without MODEL_REASONING=true or qwen-chat-template and rejects illegal enum values', () => {
    for (const thinking of ['low', 'medium', 'high']) {
      expect(envErrorOf(() => readSettings(env({ LODESTAR_MODEL_THINKING: thinking }))).fields).toMatchObject({
        variable: 'LODESTAR_MODEL_THINKING',
        thinking,
        thinkingFormat: 'none',
        reasoning: false,
      })
    }
    expect(
      envErrorOf(() => readSettings(env({ LODESTAR_MODEL_THINKING: 'medium', MODEL_REASONING: 'false', LODESTAR_MODEL_THINKING_FORMAT: 'none' }))).fields
    ).toMatchObject({ variable: 'LODESTAR_MODEL_THINKING' })
    for (const thinking of ['xhigh', 'max', 'minimal', 'on', 'none']) {
      expect(
        envErrorOf(() =>
          readSettings(env({ LODESTAR_MODEL_THINKING: thinking, MODEL_REASONING: 'true', LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template' }))
        ).fields
      ).toMatchObject({ variable: 'LODESTAR_MODEL_THINKING', value: thinking })
    }
    for (const format of ['qwen', 'auto', 'template']) {
      expect(envErrorOf(() => readSettings(env({ LODESTAR_MODEL_THINKING_FORMAT: format }))).fields).toMatchObject({
        variable: 'LODESTAR_MODEL_THINKING_FORMAT',
        value: format,
      })
    }
  })

  it('allows non-off thinking with reasoning and/or qwen format', () => {
    const reasoning = readSettings(env({ LODESTAR_MODEL_THINKING: 'low', MODEL_REASONING: 'true' }))
    expect(reasoning.settings.model).toMatchObject({ reasoning: true, thinking: 'low' })
    expect('thinkingFormat' in reasoning.settings.model).toBe(false)
    for (const thinking of ['low', 'medium', 'high']) {
      const parsed = readSettings(env({ LODESTAR_MODEL_THINKING: thinking, MODEL_REASONING: 'true' }))
      expect(parsed.settings.model).toMatchObject({ reasoning: true, thinking })
    }
    const qwen = readSettings(env({ LODESTAR_MODEL_THINKING: 'high', LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template' }))
    expect(qwen.settings.model).toMatchObject({ reasoning: false, thinking: 'high', thinkingFormat: 'qwen-chat-template' })
    expect(qwen.warnings).toEqual([])
    const both = readSettings(env({ LODESTAR_MODEL_THINKING: 'high', MODEL_REASONING: 'true', LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template' }))
    expect(both.settings.model).toMatchObject({ reasoning: true, thinking: 'high', thinkingFormat: 'qwen-chat-template' })
  })

  it('handles off/default combinations, normalization and blank thinking enums without emitting thinking keys', () => {
    const off = readSettings(env({ LODESTAR_MODEL_THINKING: 'off', MODEL_REASONING: 'true' }))
    expect(off.settings.model.reasoning).toBe(true)
    expect('thinking' in off.settings.model).toBe(false)
    expect('thinkingFormat' in off.settings.model).toBe(false)
    const qwenOnly = readSettings(env({ LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template' }))
    expect(qwenOnly.settings.model.thinkingFormat).toBe('qwen-chat-template')
    expect('thinking' in qwenOnly.settings.model).toBe(false)
    const normalized = readSettings(env({ LODESTAR_MODEL_THINKING: ' HIGH ', LODESTAR_MODEL_THINKING_FORMAT: ' QWEN-CHAT-TEMPLATE ' }))
    expect(normalized.settings.model).toMatchObject({ reasoning: false, thinking: 'high', thinkingFormat: 'qwen-chat-template' })
    const blanks = readSettings(env({ LODESTAR_MODEL_THINKING: '  ', LODESTAR_MODEL_THINKING_FORMAT: ' ' }))
    expect(blanks.warnings).toEqual([])
    expect('thinking' in blanks.settings.model).toBe(false)
    expect('thinkingFormat' in blanks.settings.model).toBe(false)
  })
})

describe('runtime mode settings', () => {
  it('defaults runtimeMode to DEFAULT_RUNTIME_MODE only when unset and accepts exact ordinary and governed', () => {
    const defaulted = readSettings(env())
    expect(defaulted.settings.runtimeMode).toBe(DEFAULT_RUNTIME_MODE)
    expect(readSettings(env({ LODESTAR_RUNTIME_MODE: undefined })).settings.runtimeMode).toBe(DEFAULT_RUNTIME_MODE)
    expect(DEFAULT_RUNTIME_MODE).toBe('ordinary')
    expect(defaulted.warnings).toEqual([])
    expect(readSettings(env({ LODESTAR_RUNTIME_MODE: 'ordinary' })).settings.runtimeMode).toBe('ordinary')
    expect(readSettings(env({ LODESTAR_RUNTIME_MODE: 'governed' })).settings.runtimeMode).toBe('governed')
  })

  it('rejects empty, whitespace, case-changed and unknown runtime mode values as EnvError without normalization', () => {
    for (const raw of ['', ' ', '\t', '\n', ' ordinary ', 'ordinary ', ' governed', 'GOVERNED', 'Ordinary', 'legacy', '1', 'off', 'strict']) {
      const error = envErrorOf(() => readSettings(env({ LODESTAR_RUNTIME_MODE: raw })))
      expect(error.fields).toMatchObject({ variable: 'LODESTAR_RUNTIME_MODE', value: raw })
      expect(error.message).toContain('LODESTAR_RUNTIME_MODE')
    }
  })
})
