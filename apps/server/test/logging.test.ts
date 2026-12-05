import { Writable } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { createLogger, DEFAULT_LOG_LEVEL, REDACT_CENSOR, SENSITIVE_LOG_KEYS, type ServerLogger } from '../src/logging.js'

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
const EXPECTED_KEYS = ['authorization', 'token', 'accessToken', 'password', 'secret', 'cookie'] as const
const EXPECTED_DEPTHS = [1, 2, 3, 4] as const

function capture(level = 'info'): { readonly logger: ServerLogger; lines: () => string[] } {
  const chunks: string[] = []
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk))
      callback()
    },
  })
  const logger = createLogger({ level, destination })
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

describe('日志脱敏：按「敏感键名 × 深度」逐层覆盖', () => {
  it('词表与测试里的期望一致（新增键必须同时补用例）', () => {
    expect([...SENSITIVE_LOG_KEYS]).toStrictEqual([...EXPECTED_KEYS])
  })

  // 这条矩阵是 paths 梯子的唯一证据：删掉任何一层，对应组合立刻红。
  const cases = EXPECTED_DEPTHS.flatMap((depth) => EXPECTED_KEYS.map((key) => [key, depth] as const))

  it.each(cases)('%s 出现在第 %i 层时被打码', (key, depth) => {
    const { logger, lines } = capture()
    logger.info(nest(key, depth, PLAINTEXT), '矩阵')
    const line = last(lines())
    expect(line).not.toContain(PLAINTEXT)
    expect(line).toContain(REDACT_CENSOR)
  })

  it.each([2, 3, 4] as const)('set-cookie 出现在第 %i 层时被打码（括号表示法）', (depth) => {
    const { logger, lines } = capture()
    logger.info(nest('set-cookie', depth, PLAINTEXT), '矩阵')
    const line = last(lines())
    expect(line).not.toContain(PLAINTEXT)
    expect(line).toContain(REDACT_CENSOR)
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

  it('连 pi 的深层形状也覆盖：err.request.headers.authorization / err.response.headers.authorization', () => {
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

  it('默认级别是 info，且 level 可注入（不改默认值本身）', () => {
    const { logger, lines } = capture('debug')
    logger.debug({ token: 'debug-token' }, 'debug 级')
    expect(lines()).toHaveLength(1)
    expect(DEFAULT_LOG_LEVEL).toBe('info')
    expect(logger.level).toBe('debug')
  })
})
