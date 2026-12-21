import { describe, expect, it } from 'vitest'

import { isLoopbackHost, readSettings, REQUIRED_ENV_VARS } from '../../../src/assembly/settings.js'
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

function expectEnvError(run: () => unknown, variable: string): EnvError {
  const error = envErrorOf(run)
  expect(error.fields).toMatchObject({ variable })
  return error
}

describe('readSettings: required vars, defaults and bounded values', () => {
  it('rejects every missing or empty required variable naming it', () => {
    for (const name of REQUIRED_ENV_VARS) {
      const error = expectEnvError(() => readSettings(env({ [name]: undefined })), name)
      expect(error.message).toContain(name)
      expect(error.fields).toEqual({ variable: name })
    }
    const error = expectEnvError(() => readSettings(env({ MODEL_API_KEY: '' })), 'MODEL_API_KEY')
    expect(error.fields).toEqual({ variable: 'MODEL_API_KEY' })
  })

  it('keeps the normal path defaults and absent values silent', () => {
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
    expect(parsed.settings.confirmationSecret).toBeUndefined()
    expect(parsed.settings.devIdentity).toEqual({ id: 'actor-test', name: undefined, permissions: ['alarm:read'], authorization: undefined })
    expect(parsed.settings.model).toEqual({
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'test-key',
      modelId: 'test-model',
      reasoning: false,
      contextWindow: undefined,
      maxTokens: undefined,
    })
    expect('thinking' in parsed.settings.model).toBe(false)
    expect('thinkingFormat' in parsed.settings.model).toBe(false)
  })

  it('accepts port boundaries and rejects non-digit or out-of-range port values', () => {
    expect(readSettings(env({ PORT: '1' })).settings.port).toBe(1)
    expect(readSettings(env({ PORT: '65535' })).settings.port).toBe(65_535)
    expect(readSettings(env({ PORT: ' 8080 ' })).settings.port).toBe(8080)

    for (const raw of ['abc', '1.5', '-1', '0', '65536', '1e3', '0x10', '1_000', '+80', '80x', '1 2', '99999999999999999999']) {
      const error = envErrorOf(() => readSettings(env({ PORT: raw })))
      expect(error.fields).toMatchObject({ variable: 'PORT', value: raw })
      expect(error.message).toContain('PORT')
    }
  })

  it('distinguishes blank bounded values (fallback + warning), absent values (silent fallback) and blank non-blank settings (EnvError)', () => {
    const parsed = readSettings(
      env({
        PORT: '   ',
        LODESTAR_RUN_TIMEOUT_MS: '\t',
        LODESTAR_MAX_TOOL_CALLS: '',
        LODESTAR_RECONCILE_INTERVAL_MS: '  ',
      })
    )
    expect(parsed.settings).toMatchObject({ port: 8080, runTimeoutMs: 60_000, maxToolCalls: 8, reconcileIntervalMs: 0 })
    expect(parsed.warnings).toHaveLength(4)
    for (const name of ['PORT', 'LODESTAR_RUN_TIMEOUT_MS', 'LODESTAR_MAX_TOOL_CALLS', 'LODESTAR_RECONCILE_INTERVAL_MS']) {
      expect(parsed.warnings.some((warning) => warning.includes(name))).toBe(true)
    }

    const optionalBlank = readSettings(env({ MODEL_CONTEXT_WINDOW: '  ', MODEL_MAX_TOKENS: '' }))
    expect(optionalBlank.warnings).toEqual([])
    expect(optionalBlank.settings.model.contextWindow).toBeUndefined()
    expect(optionalBlank.settings.model.maxTokens).toBeUndefined()

    for (const [overrides, variable] of [
      [{ HOST: '   ' }, 'HOST'],
      [{ LODESTAR_DB_PATH: ' ' }, 'LODESTAR_DB_PATH'],
      [{ ACTOR_ID: '\t' }, 'ACTOR_ID'],
    ] as const) {
      const error = envErrorOf(() => readSettings(env(overrides)))
      expect(error.fields).toMatchObject({ variable })
    }
  })

  it('gives enum blanks their fallback silently while enum invalid values fail', () => {
    const parsed = readSettings(
      env({
        LODESTAR_WRITE_TOOLS: '  ',
        LODESTAR_MODEL_THINKING: ' ',
        LODESTAR_MODEL_THINKING_FORMAT: '',
        LOG_LEVEL: ' ',
      })
    )
    expect(parsed.warnings).toEqual([])
    expect(parsed.settings).toMatchObject({ writeToolsMode: 'off', logLevel: 'info' })
    expect('thinking' in parsed.settings.model).toBe(false)
    expect('thinkingFormat' in parsed.settings.model).toBe(false)

    for (const [overrides, variable] of [
      [{ LODESTAR_WRITE_TOOLS: 'maybe' }, 'LODESTAR_WRITE_TOOLS'],
      [{ LODESTAR_SCOPE_POLICY: 'strict' }, 'LODESTAR_SCOPE_POLICY'],
      [{ LOG_LEVEL: 'verbose' }, 'LOG_LEVEL'],
    ] as const) {
      const error = envErrorOf(() => readSettings(env(overrides)))
      expect(error.fields).toMatchObject({ variable })
    }
  })

  it('enforces the timer upper bound and the other numeric ranges with inclusive boundaries', () => {
    expect(readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '0' })).settings.reconcileIntervalMs).toBe(0)
    expect(readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: '2147483647' })).settings.reconcileIntervalMs).toBe(2_147_483_647)
    for (const raw of ['2147483648', '-1', 'abc']) {
      const error = envErrorOf(() => readSettings(env({ LODESTAR_RECONCILE_INTERVAL_MS: raw })))
      expect(error.fields).toMatchObject({ variable: 'LODESTAR_RECONCILE_INTERVAL_MS', value: raw })
    }

    expect(readSettings(env({ LODESTAR_RUN_TIMEOUT_MS: '1' })).settings.runTimeoutMs).toBe(1)
    expect(readSettings(env({ LODESTAR_MAX_TOOL_CALLS: '1' })).settings.maxToolCalls).toBe(1)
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
        const error = envErrorOf(() => readSettings(env({ [name]: raw })))
        expect(error.fields).toMatchObject({ variable: name, value: raw })
      }
    }

    expect(readSettings(env({ MODEL_CONTEXT_WINDOW: '1', MODEL_MAX_TOKENS: '7' })).settings.model).toMatchObject({ contextWindow: 1, maxTokens: 7 })
    for (const overrides of [{ MODEL_CONTEXT_WINDOW: '0' }, { MODEL_MAX_TOKENS: '0' }, { MODEL_CONTEXT_WINDOW: '1e3' }]) {
      expect(envErrorOf(() => readSettings(env(overrides))).fields).toMatchObject({ variable: Object.keys(overrides)[0] })
    }
  })
})

describe('isLoopbackHost and public-bind guards for dev/header identity', () => {
  it('treats only real loopback literals and localhost as loopback, never prefix-spoofed names or public addresses', () => {
    for (const host of [
      '127.0.0.1',
      '127.255.255.254',
      ' 127.0.0.1 ',
      'localhost',
      'LOCALHOST',
      ' LocalHost ',
      '::1',
      '[::1]',
      '0:0:0:0:0:0:0:1',
      '[0:0:0:0:0:0:0:1]',
    ]) {
      expect(isLoopbackHost(host), host).toBe(true)
    }
    for (const host of [
      '0.0.0.0',
      '::',
      '[::]',
      '128.0.0.1',
      '192.168.1.10',
      '10.0.0.1',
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

  it('allows loopback binds for both header and dev identity without warnings', () => {
    for (const identityMode of ['header', 'dev'] as const) {
      for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
        const parsed = readSettings(env({ IDENTITY_MODE: identityMode, HOST: host }))
        expect(parsed.settings.host, `${identityMode} ${host}`).toBe(host)
        expect(parsed.settings.identityMode).toBe(identityMode)
        expect(parsed.warnings).toEqual([])
      }
    }
  })

  it('rejects public header binds unless TRUSTED_GATEWAY is exactly true, and dev opt-in does not bypass it', () => {
    for (const host of ['0.0.0.0', '192.168.1.20', '127.0.0.1.evil.com']) {
      const error = expectEnvError(() => readSettings(env({ IDENTITY_MODE: 'header', HOST: host })), 'HOST')
      expect(error.message).toContain('TRUSTED_GATEWAY')
    }
    const wrongTrusted = expectEnvError(() => readSettings(env({ IDENTITY_MODE: 'header', HOST: '0.0.0.0', TRUSTED_GATEWAY: '1' })), 'HOST')
    expect(wrongTrusted.message).toContain('TRUSTED_GATEWAY')
    const bypass = expectEnvError(() => readSettings(env({ IDENTITY_MODE: 'header', HOST: '0.0.0.0', LODESTAR_DEV_ALLOW_PUBLIC: '1' })), 'HOST')
    expect(bypass.message).toContain('TRUSTED_GATEWAY')
    const allowed = readSettings(env({ IDENTITY_MODE: 'header', HOST: '0.0.0.0', TRUSTED_GATEWAY: 'true' }))
    expect(allowed.settings.host).toBe('0.0.0.0')
    expect(allowed.warnings).toEqual([])
  })

  it('rejects public dev binds by default and with falsey opt-ins, naming the opt-in variable', () => {
    for (const host of ['0.0.0.0', '192.168.1.20', '::', '127.0.0.1.evil.com']) {
      const error = expectEnvError(() => readSettings(env({ IDENTITY_MODE: 'dev', HOST: host })), 'HOST')
      expect(error.fields).toMatchObject({ host, identityMode: 'dev', optIn: 'LODESTAR_DEV_ALLOW_PUBLIC' })
      expect(error.message).toContain('LODESTAR_DEV_ALLOW_PUBLIC')
    }
    for (const optIn of ['0', 'false', '', '   ']) {
      expectEnvError(() => readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', LODESTAR_DEV_ALLOW_PUBLIC: optIn })), 'HOST')
    }
  })

  it('allows public dev binds only with explicit 1/true opt-in, emits a warning, and rejects invalid opt-in tokens', () => {
    for (const optIn of ['1', 'true', ' TRUE ']) {
      const parsed = readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', LODESTAR_DEV_ALLOW_PUBLIC: optIn }))
      expect(parsed.settings.host).toBe('0.0.0.0')
      expect(parsed.settings.identityMode).toBe('dev')
      expect(parsed.warnings).toHaveLength(1)
      expect(parsed.warnings[0]).toContain('HOST=0.0.0.0')
      expect(parsed.warnings[0]).toContain('LODESTAR_DEV_ALLOW_PUBLIC=1')
    }
    const ipv6 = readSettings(env({ IDENTITY_MODE: 'dev', HOST: '::', LODESTAR_DEV_ALLOW_PUBLIC: '1' }))
    expect(ipv6.warnings).toHaveLength(1)
    expect(ipv6.warnings[0]).toContain('HOST=::')

    for (const optIn of ['yes', 'on', '2']) {
      const error = expectEnvError(
        () => readSettings(env({ IDENTITY_MODE: 'dev', HOST: '0.0.0.0', LODESTAR_DEV_ALLOW_PUBLIC: optIn })),
        'LODESTAR_DEV_ALLOW_PUBLIC'
      )
      expect(error.fields).toMatchObject({ variable: 'LODESTAR_DEV_ALLOW_PUBLIC', value: optIn })
    }
  })

  it('keeps production dev identity forbidden even on loopback and rejects invalid identity modes', () => {
    const prod = envErrorOf(() => readSettings(env({ IDENTITY_MODE: 'dev', NODE_ENV: 'production' })))
    expect(prod.fields).toMatchObject({ variable: 'IDENTITY_MODE', nodeEnv: 'production' })
    expect(readSettings(env({ IDENTITY_MODE: 'header', NODE_ENV: 'production' })).settings.identityMode).toBe('header')
    expectEnvError(() => readSettings(env({ IDENTITY_MODE: 'admin' })), 'IDENTITY_MODE')
  })
})

describe('LODESTAR_MODEL_THINKING settings combinations', () => {
  it('rejects non-off thinking when neither MODEL_REASONING=true nor the qwen format can send it', () => {
    for (const thinking of ['low', 'medium', 'high']) {
      const error = envErrorOf(() => readSettings(env({ LODESTAR_MODEL_THINKING: thinking })))
      expect(error.fields).toMatchObject({
        variable: 'LODESTAR_MODEL_THINKING',
        thinking,
        thinkingFormat: 'none',
        reasoning: false,
      })
    }
    expectEnvError(
      () => readSettings(env({ LODESTAR_MODEL_THINKING: 'medium', MODEL_REASONING: 'false', LODESTAR_MODEL_THINKING_FORMAT: 'none' })),
      'LODESTAR_MODEL_THINKING'
    )
  })

  it('allows non-off thinking with MODEL_REASONING=true', () => {
    for (const thinking of ['low', 'medium', 'high']) {
      const parsed = readSettings(env({ LODESTAR_MODEL_THINKING: thinking, MODEL_REASONING: 'true' }))
      expect(parsed.settings.model.reasoning).toBe(true)
      expect(parsed.settings.model.thinking).toBe(thinking)
      expect('thinkingFormat' in parsed.settings.model).toBe(false)
    }
  })

  it('allows non-off thinking with qwen-chat-template even when reasoning is off', () => {
    const parsed = readSettings(env({ LODESTAR_MODEL_THINKING: 'high', LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template' }))
    expect(parsed.settings.model.reasoning).toBe(false)
    expect(parsed.settings.model.thinking).toBe('high')
    expect(parsed.settings.model.thinkingFormat).toBe('qwen-chat-template')
    expect(parsed.warnings).toEqual([])

    const both = readSettings(env({ LODESTAR_MODEL_THINKING: 'high', MODEL_REASONING: 'true', LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template' }))
    expect(both.settings.model).toMatchObject({ reasoning: true, thinking: 'high', thinkingFormat: 'qwen-chat-template' })
  })

  it('allows off/default thinking with reasoning and/or qwen format, and normalizes case and whitespace', () => {
    const off = readSettings(env())
    expect(off.settings.model.reasoning).toBe(false)
    expect('thinking' in off.settings.model).toBe(false)
    expect('thinkingFormat' in off.settings.model).toBe(false)

    const explicitOff = readSettings(env({ LODESTAR_MODEL_THINKING: 'off', MODEL_REASONING: 'true' }))
    expect(explicitOff.settings.model.reasoning).toBe(true)
    expect('thinking' in explicitOff.settings.model).toBe(false)
    expect('thinkingFormat' in explicitOff.settings.model).toBe(false)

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

  it('rejects invalid thinking or format enum values even when reasoning is enabled', () => {
    for (const thinking of ['xhigh', 'max', 'minimal', 'on', 'none']) {
      const error = expectEnvError(
        () =>
          readSettings(
            env({
              LODESTAR_MODEL_THINKING: thinking,
              MODEL_REASONING: 'true',
              LODESTAR_MODEL_THINKING_FORMAT: 'qwen-chat-template',
            })
          ),
        'LODESTAR_MODEL_THINKING'
      )
      expect(error.fields).toMatchObject({ variable: 'LODESTAR_MODEL_THINKING', value: thinking })
    }
    for (const format of ['qwen', 'auto', 'template']) {
      const error = expectEnvError(() => readSettings(env({ LODESTAR_MODEL_THINKING_FORMAT: format })), 'LODESTAR_MODEL_THINKING_FORMAT')
      expect(error.fields).toMatchObject({ variable: 'LODESTAR_MODEL_THINKING_FORMAT', value: format })
    }
  })
})
