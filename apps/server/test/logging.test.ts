import { Writable } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { createLogger, DEFAULT_LOG_LEVEL, EXACT_LOG_KEYS, keyCaseForms, REDACT_CENSOR, SENSITIVE_LOG_KEYS, type ServerLogger } from '../src/logging.js'

/**
 * 日志脱敏的回归面。
 *
 * 断言的是**序列化后的字符串**，不是配置对象：一条 path 写错（例如 Fastify 下永不命中的
 * `req.headers.authorization`）在配置对象上看不出来，只有把真实载荷喂进去才会暴露。
 *
 * 注意下面两张表是**写死的期望**，不从被测源码里 import：用 `SENSITIVE_LOG_KEYS`
 * 生成用例的话，从词表里删掉一个键会连它的用例一起删掉，测试自己跟着缩水还全绿
 * （实测：删 `accessToken` 后用例数 31 → 27，仍然 27 passed）。
 */
const EXPECTED_KEYS = ['authorization', 'token', 'accessToken', 'password', 'secret', 'cookie', 'apiKey'] as const
const EXPECTED_EXACT_KEYS = ['x-api-key'] as const
const EXPECTED_BRACKET_KEYS = ['set-cookie'] as const
const EXPECTED_DEPTHS = [1, 2, 3, 4] as const
/** 三种大小写形态：fast-redact 等值匹配大小写敏感，只写小写时大写形态会裸奔。 */
const EXPECTED_FORMS = ['lower', 'capitalized', 'upper'] as const

function formOf(form: (typeof EXPECTED_FORMS)[number], key: string): string {
  if (form === 'lower') return key
  if (form === 'capitalized') return `${key.slice(0, 1).toUpperCase()}${key.slice(1)}`
  return key.toUpperCase()
}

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
  if (line === undefined) throw new Error('没有日志输出')
  return line
}

/** 把 `{ [key]: value }` 套进 `depth - 1` 层容器，得到「键在第 depth 层」的载荷。 */
function nest(key: string, depth: number, value: string): Record<string, unknown> {
  let node: Record<string, unknown> = { [key]: value }
  for (let level = depth - 1; level > 0; level -= 1) node = { [`lv${level}`]: node }
  return node
}

const PLAINTEXT = 'plain-credential-value'

describe('日志脱敏：按「敏感键名 × 大小写形态 × 深度」逐层覆盖', () => {
  it('词表与测试里的期望一致（新增键必须同时补用例与大小写矩阵）', () => {
    expect([...SENSITIVE_LOG_KEYS]).toStrictEqual([...EXPECTED_KEYS])
    expect([...EXACT_LOG_KEYS]).toStrictEqual([...EXPECTED_EXACT_KEYS])
  })

  it('生成器确实多出「大小写」这一维：三种形态都在（不是手写几条）', () => {
    expect([...keyCaseForms('apiKey')]).toStrictEqual(['apiKey', 'ApiKey', 'APIKEY'])
    expect([...keyCaseForms('authorization')]).toStrictEqual(['authorization', 'Authorization', 'AUTHORIZATION'])
  })

  // 这条矩阵是 paths 梯子的唯一证据：删掉任何一层/任何一维，对应组合立刻红。
  // 期望值写死（不从被测源码 import），避免「测试跟着实现缩水」。
  const cases = EXPECTED_DEPTHS.flatMap((depth) => EXPECTED_KEYS.flatMap((key) => EXPECTED_FORMS.map((form) => [key, form, formOf(form, key), depth] as const)))

  it.each(cases)('%s 的 %s 形态（%s）出现在第 %i 层时被打码', (_key, _form, actualKey, depth) => {
    const { logger, lines } = capture()
    logger.info(nest(actualKey, depth, PLAINTEXT), '矩阵')
    const line = last(lines())
    expect(line).not.toContain(PLAINTEXT)
    expect(line).toContain(REDACT_CENSOR)
  })

  const bracketed = [...EXPECTED_EXACT_KEYS, ...EXPECTED_BRACKET_KEYS]
  const bracketedCases = EXPECTED_DEPTHS.flatMap((depth) =>
    bracketed.flatMap((key) => EXPECTED_FORMS.map((form) => [key, form, formOf(form, key), depth] as const))
  )

  it.each(bracketedCases)('%s 的 %s 形态（%s）出现在第 %i 层时被打码（括号表示法）', (_key, _form, actualKey, depth) => {
    const { logger, lines } = capture()
    logger.info(nest(actualKey, depth, PLAINTEXT), '矩阵')
    const line = last(lines())
    expect(line).not.toContain(PLAINTEXT)
    expect(line).toContain(REDACT_CENSOR)
  })

  it('根层 set-cookie 也覆盖（不是「罕见所以漏掉」）', () => {
    const { logger, lines } = capture()
    logger.info({ 'set-cookie': PLAINTEXT }, '根层')
    const line = last(lines())
    expect(line).not.toContain(PLAINTEXT)
    expect(line).toContain(REDACT_CENSOR)
  })
})

describe('日志脱敏：pi 的 diagnosticDetails 是字符串，只能整串盖', () => {
  it('url 里的 api-key 与 body 原文都不落盘，而 status/statusText/error 仍在（排障信息不被连坐）', () => {
    const { logger, lines } = capture()

    const error = Object.assign(new Error('upstream 401'), {
      diagnosticDetails: {
        version: 'v1',
        provider: 'deepseek',
        model: 'demo',
        url: 'https://api.test/v1/chat?api-key=sk-live-query',
        status: 401,
        statusText: 'Unauthorized',
        error: 'invalid key',
        body: '{"message":"bad key sk-live-body"}',
        timestampMs: 1_700_000_000_000,
      },
    })
    logger.error({ err: error }, '模型调用失败')

    const line = last(lines())
    expect(line).not.toContain('sk-live-query')
    expect(line).not.toContain('sk-live-body')
    expect(line).toContain(REDACT_CENSOR)
    // 排障需要的结构化字段仍在
    expect(line).toContain('"status":401')
    expect(line).toContain('"statusText":"Unauthorized"')
    expect(line).toContain('"provider":"deepseek"')
    expect(line).toContain('"timestampMs":1700000000000')
  })
})
describe('日志脱敏：凭据不落盘，错误原因仍在', () => {
  it('Error 上的自定义属性里的凭据被打码，而 message 与 stack 仍在（不能用「全盖」换「不漏」）', () => {
    // 同一条用例钉两个方向：① 不许出现明文凭据；② 不许把错误本身吃掉。
    // 只测 ① 会鼓励「把所有字段都盖掉」，只测 ② 挡不住泄漏。
    const { logger, lines } = capture()

    const error = Object.assign(new Error('boom 401'), {
      url: 'http://backend.test/api/alert/data/list',
      headers: { authorization: 'Bearer abc', 'x-trace-id': 't-1' },
    })
    logger.warn({ runId: 'run-1', err: error }, '上游调用失败')

    const line = last(lines())
    // 不出现：明文凭据
    expect(line).not.toContain('Bearer abc')
    expect(line).toContain(REDACT_CENSOR)
    // 仍包含：错误原因（这就是 pino 的 err 序列化器存在的意义）
    expect(line).toContain('boom 401')
    expect(line).toContain('"type":"Error"')
    expect(line).toContain('"stack"')
    // 自定义属性不是「整块吞掉」：非敏感的同级键仍在
    expect(line).toContain('"x-trace-id":"t-1"')
    expect(line).toContain('"runId":"run-1"')
  })

  it('args.headers.authorization 打码后，args 的其它键与 headers 的其它头仍在', () => {
    const { logger, lines } = capture()

    logger.info(
      {
        tool: 'alarm.query',
        args: {
          tool: 'alarm.query',
          page: 1,
          headers: { authorization: 'Bearer abc', 'content-type': 'application/json' },
        },
      },
      '调用入参'
    )

    const line = last(lines())
    expect(line).not.toContain('Bearer abc')
    expect(line).toContain(REDACT_CENSOR)
    // args 不能被整块吞掉
    expect(line).toContain('"page":1')
    expect(line).toContain('"content-type":"application/json"')
    expect(line).toContain('"tool":"alarm.query"')
  })

  it('宿主自行传入的深层形状也覆盖：err.request.headers.authorization / err.response.headers.authorization（pi 本身不带 headers）', () => {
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

  it('默认级别是行为断言：不传 level 时 debug 不出现、info 出现（把默认改成 debug 会红）', () => {
    const { logger, lines } = capture()

    logger.debug({ token: 'debug-token' }, 'debug 级')
    expect(lines()).toHaveLength(0)

    logger.info({ token: 'info-token' }, 'info 级')
    expect(lines()).toHaveLength(1)
    expect(last(lines())).toContain('"msg":"info 级"')
    expect(last(lines())).toContain(REDACT_CENSOR)

    expect(DEFAULT_LOG_LEVEL).toBe('info')
  })

  it('level 可注入：显式 debug 时 debug 行确实出现', () => {
    const { logger, lines } = capture('debug')
    logger.debug({ token: 'debug-token' }, 'debug 级')
    expect(lines()).toHaveLength(1)
    expect(logger.level).toBe('debug')
  })

  it('报告点名的三种原始形状都被盖：headers.Authorization / apiKey / x-api-key（小写 authorization 同时仍在梯子里）', () => {
    const { logger, lines } = capture()

    logger.info(
      {
        headers: { Authorization: 'Bearer abc', authorization: 'Bearer def' },
        apiKey: 'sk-live-camel',
        'x-api-key': 'sk-live-bracket',
      },
      '三种形状'
    )

    const line = last(lines())
    expect(line).not.toContain('Bearer abc')
    expect(line).not.toContain('Bearer def')
    expect(line).not.toContain('sk-live-camel')
    expect(line).not.toContain('sk-live-bracket')
    expect(line).toContain(REDACT_CENSOR)
  })
})
