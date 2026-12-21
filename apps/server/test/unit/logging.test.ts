import { Writable } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { DEFAULT_LOG_LEVEL } from '../../src/env/index.js'
import { createLogger, REDACT_CENSOR, type ServerLogger } from '../../src/logging.js'

function capture(level?: string): { readonly logger: ServerLogger; lines: () => string[] } {
  const chunks: string[] = []
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk))
      callback()
    },
  })
  const logger = createLogger(level === undefined ? { destination } : { level, destination })
  return {
    logger,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0),
  }
}

function last(lines: string[]): string {
  const line = lines.at(-1)
  if (line === undefined) throw new Error('no log line emitted')
  return line
}

function nest(key: string, depth: number, value: string): Record<string, unknown> {
  let node: Record<string, unknown> = { [key]: value }
  for (let level = depth - 1; level > 0; level -= 1) node = { [`lv${level}`]: node }
  return node
}

describe('logger level behavior', () => {
  it('defaults to info: debug is suppressed, info is emitted and sensitive tokens are redacted', () => {
    const { logger, lines } = capture()
    logger.debug({ token: 'debug-token' }, 'debug 级')
    expect(lines()).toHaveLength(0)
    logger.info({ token: 'info-token' }, 'info 级')
    expect(lines()).toHaveLength(1)
    expect(last(lines())).toContain('"msg":"info 级"')
    expect(last(lines())).toContain(REDACT_CENSOR)
    expect(DEFAULT_LOG_LEVEL).toBe('info')
  })

  it('an explicit debug level enables debug lines', () => {
    const { logger, lines } = capture('debug')
    logger.debug({ token: 'debug-token' }, 'debug 级')
    expect(lines()).toHaveLength(1)
    expect(logger.level).toBe('debug')
  })
})

describe('logger redaction of sensitive keys and shapes', () => {
  it('masks sensitive logical keys in plain, camelCase, snake_case and kebab shapes at top level and nested depths', () => {
    const { logger, lines } = capture()
    logger.info(
      {
        authorization: 'Bearer top-secret',
        access_token: 'oauth-token',
        'X-Api-Key': 'bracket-key',
        headers: { Authorization: 'Bearer header-secret', 'x-api-key': 'nested-bracket-key', 'Set-Cookie': 'sid=cookie-secret' },
        lv1: { lv2: { lv3: { password: 'deep-secret' } } },
      },
      'shape coverage'
    )
    const line = last(lines())
    for (const plain of ['Bearer top-secret', 'oauth-token', 'bracket-key', 'Bearer header-secret', 'nested-bracket-key', 'sid=cookie-secret', 'deep-secret']) {
      expect(line).not.toContain(plain)
    }
    expect(line).toContain(REDACT_CENSOR)
  })

  it('masks the separator variants named by the redaction contract', () => {
    const { logger, lines } = capture()
    logger.info(
      {
        accessToken: 'camel-access',
        ACCESS_TOKEN: 'upper-access',
        'access-token': 'kebab-access',
        api_key: 'snake-key',
        API_KEY: 'upper-key',
        x_api_key: 'underscore-bracket',
        set_cookie: 'underscore-cookie',
      },
      'variants'
    )
    const line = last(lines())
    for (const plain of ['camel-access', 'upper-access', 'kebab-access', 'snake-key', 'upper-key', 'underscore-bracket', 'underscore-cookie']) {
      expect(line).not.toContain(plain)
    }
    expect(line).toContain(REDACT_CENSOR)
  })

  it('masks sensitive keys at each covered nesting depth without losing sibling fields', () => {
    for (const depth of [1, 2, 3, 4]) {
      const { logger, lines } = capture()
      logger.info(nest('password', depth, 'nested-plain-credential'), 'depth')
      const line = last(lines())
      expect(line).not.toContain('nested-plain-credential')
      expect(line).toContain(REDACT_CENSOR)
    }
    const { logger, lines } = capture()
    logger.info({ tool: 'alarm.query', args: { page: 1, headers: { authorization: 'Bearer abc', 'content-type': 'application/json' } } }, 'args')
    const line = last(lines())
    expect(line).not.toContain('Bearer abc')
    expect(line).toContain('"page":1')
    expect(line).toContain('"content-type":"application/json"')
  })

  it('masks raw report shapes: headers.Authorization, apiKey, api_key, x-api-key and Set-Cookie', () => {
    const { logger, lines } = capture()
    logger.info(
      {
        headers: { Authorization: 'Bearer abc', authorization: 'Bearer def', 'Set-Cookie': 'sid=secret-cookie' },
        apiKey: 'sk-live-camel',
        api_key: 'sk-live-snake',
        'x-api-key': 'sk-live-bracket',
        access_token: 'sk-live-oauth',
      },
      '多种形状'
    )
    const line = last(lines())
    for (const plain of ['Bearer abc', 'Bearer def', 'sid=secret-cookie', 'sk-live-camel', 'sk-live-snake', 'sk-live-bracket', 'sk-live-oauth']) {
      expect(line).not.toContain(plain)
    }
    expect(line).toContain(REDACT_CENSOR)
  })
})

describe('logger redaction of error objects and diagnostic details', () => {
  it('masks credentials in custom Error properties while preserving message, type, stack and sibling fields', () => {
    const { logger, lines } = capture()
    const error = Object.assign(new Error('boom 401'), {
      url: 'http://backend.test/api/alert/data/list',
      headers: { authorization: 'Bearer abc', 'x-trace-id': 't-1' },
    })
    logger.warn({ runId: 'run-1', err: error }, '上游调用失败')
    const line = last(lines())
    expect(line).not.toContain('Bearer abc')
    expect(line).toContain(REDACT_CENSOR)
    expect(line).toContain('boom 401')
    expect(line).toContain('"type":"Error"')
    expect(line).toContain('"stack"')
    expect(line).toContain('"x-trace-id":"t-1"')
    expect(line).toContain('"runId":"run-1"')
  })

  it('masks host-supplied deep request/response authorization headers on errors', () => {
    const { logger, lines } = capture()
    const error = Object.assign(new Error('upstream says 502'), {
      request: { headers: { authorization: 'Bearer abc' } },
      response: { headers: { authorization: 'Bearer abc' } },
    })
    logger.error({ err: error }, '上游失败')
    const line = last(lines())
    expect(line).not.toContain('Bearer abc')
    expect(line).toContain('upstream says 502')
  })

  it('masks diagnosticDetails url and body whole at nested depths while keeping status, statusText and timestamp', () => {
    for (const depth of [1, 2, 3, 4]) {
      const { logger, lines } = capture()
      const details = {
        url: 'https://api.test/v1/chat?api-key=sk-live-query',
        status: 401,
        statusText: 'Unauthorized',
        body: '{"message":"bad key sk-live-body"}',
        timestampMs: 1_700_000_000_000,
      }
      let node: Record<string, unknown> = { diagnosticDetails: details }
      for (let level = depth - 1; level > 0; level -= 1) node = { [`lv${level}`]: node }
      logger.error(node, '模型调用失败')
      const line = last(lines())
      expect(line).not.toContain('sk-live-query')
      expect(line).not.toContain('sk-live-body')
      expect(line).toContain(REDACT_CENSOR)
      expect(line).toContain('"status":401')
      expect(line).toContain('"statusText":"Unauthorized"')
      expect(line).toContain('"timestampMs":1700000000000')
    }
  })
})
