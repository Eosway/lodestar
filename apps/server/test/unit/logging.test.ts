import { Writable } from 'node:stream'

import { describe, expect, it } from 'vitest'

import { DEFAULT_LOG_LEVEL } from '../../src/env/index.js'

import {
  BRACKET_LOG_KEYS,
  createLogger,
  EXACT_LOG_KEYS,
  keyCaseForms,
  REDACT_CENSOR,
  REDACT_MAX_DEPTH,
  SENSITIVE_LOG_KEYS,
  type ServerLogger,
} from '../../src/logging.js'

/**
 * 每个逻辑键的**词**：形态由测试自己按词拼出来（camel / pascal / snake / kebab / upper），
 * 不从被测源码 import 形态生成器。这样矩阵不会随实现的生成器「一起缩水」——
 * 实现少生成一种形态，测试仍然会按词要出那种形态并打红。
 */
interface Family {
  readonly key: string
  readonly words: readonly string[]
}

const FAMILIES: readonly Family[] = [
  { key: 'authorization', words: ['authorization'] },
  { key: 'token', words: ['token'] },
  { key: 'accessToken', words: ['access', 'token'] },
  { key: 'password', words: ['password'] },
  { key: 'secret', words: ['secret'] },
  { key: 'cookie', words: ['cookie'] },
  { key: 'apiKey', words: ['api', 'key'] },
]

const BRACKET_FAMILIES: readonly Family[] = [
  { key: 'x-api-key', words: ['x', 'api', 'key'] },
  { key: 'set-cookie', words: ['set', 'cookie'] },
]

/** 形态族：分隔符三种（无 / `_` / `-`）× 大小写三种（原文 / 首字母大写 / 全大写）。 */
type FormName = 'literal' | 'camel' | 'pascal' | 'upper' | 'snake' | 'snakeUpper' | 'snakeTitle' | 'kebab' | 'kebabUpper' | 'kebabTitle'
const EXPECTED_FORMS: readonly FormName[] = ['literal', 'camel', 'pascal', 'upper', 'snake', 'snakeUpper', 'snakeTitle', 'kebab', 'kebabUpper', 'kebabTitle']

const EXPECTED_DEPTHS = [1, 2, 3, 4] as const

function title(word: string): string {
  return `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`
}

/** 测试侧的独立实现：只靠「词 + 形态名」算出该形态的字面量。 */
function formOf(form: FormName, key: string, words: readonly string[]): string {
  switch (form) {
    case 'literal':
      return key
    case 'camel':
      return words.map((word, index) => (index === 0 ? word : title(word))).join('')
    case 'pascal':
      return words.map(title).join('')
    case 'upper':
      return words.join('').toUpperCase()
    case 'snake':
      return words.join('_')
    case 'snakeUpper':
      return words.join('_').toUpperCase()
    case 'snakeTitle':
      return words.map(title).join('_')
    case 'kebab':
      return words.join('-')
    case 'kebabUpper':
      return words.join('-').toUpperCase()
    case 'kebabTitle':
      return words.map(title).join('-')
  }
}

interface FormCase {
  readonly key: string
  readonly form: FormName
  readonly actual: string
}

/** 同一个键的不同形态可能是同一个字面量（`authorization` 的 snake 与 literal），去重后再断言。 */
function formsOf(family: Family): readonly FormCase[] {
  const seen = new Set<string>()
  const out: FormCase[] = []
  for (const form of EXPECTED_FORMS) {
    const actual = formOf(form, family.key, family.words)
    if (seen.has(actual)) continue
    seen.add(actual)
    out.push({ key: family.key, form, actual })
  }
  return out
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

describe('log redaction: sensitive keys × form family (word splitting × separators × case) × depth', () => {
  it('the word list matches the test expectations, so a new key must extend both the cases and the form matrix', () => {
    expect([...SENSITIVE_LOG_KEYS]).toStrictEqual(FAMILIES.map((family) => family.key))
    expect([...EXACT_LOG_KEYS]).toStrictEqual(['x-api-key'])
    expect([...BRACKET_LOG_KEYS]).toStrictEqual(['set-cookie'])
    expect(REDACT_MAX_DEPTH).toBe(4)
  })

  it.each(FAMILIES)('$key 的形态族包含词的多分隔符写法（实现少一种就红）', (family) => {
    const produced = new Set(keyCaseForms(family.key))
    for (const { form, actual } of formsOf(family)) {
      expect(produced.has(actual), `缺 ${form} 形态：${actual}`).toBe(true)
    }
  })

  it.each(BRACKET_FAMILIES)('$key 的形态族同样按词派生（连字符键也要有下划线与逐词大写）', (family) => {
    const produced = new Set(keyCaseForms(family.key))
    for (const { form, actual } of formsOf(family)) {
      expect(produced.has(actual), `缺 ${form} 形态：${actual}`).toBe(true)
    }
  })

  it('the separator spellings named in the report are in the ladder: access_token / ACCESS_TOKEN / access-token / api_key / Set-Cookie / X-Api-Key', () => {
    const produced = new Set([...FAMILIES.flatMap((family) => keyCaseForms(family.key)), ...BRACKET_FAMILIES.flatMap((family) => keyCaseForms(family.key))])
    for (const form of ['access_token', 'ACCESS_TOKEN', 'access-token', 'api_key', 'API_KEY', 'x_api_key', 'Set-Cookie', 'X-Api-Key', 'set_cookie']) {
      expect(produced.has(form), `缺 ${form}`).toBe(true)
    }
  })

  // 这条矩阵是 paths 梯子的唯一证据：删掉任何一层/任何一维，对应组合立刻红。
  // 期望值由「词 + 形态」在测试里算出（不从被测源码 import），避免「测试跟着实现缩水」。
  const cases = EXPECTED_DEPTHS.flatMap((depth) =>
    FAMILIES.flatMap((family) => formsOf(family).map(({ form, actual }) => [family.key, form, actual, depth] as const))
  )

  it.each(cases)('%s 的 %s 形态（%s）出现在第 %i 层时被打码', (_key, _form, actualKey, depth) => {
    const { logger, lines } = capture()
    logger.info(nest(actualKey, depth, PLAINTEXT), '矩阵')
    const line = last(lines())
    expect(line).not.toContain(PLAINTEXT)
    expect(line).toContain(REDACT_CENSOR)
  })

  const bracketedCases = EXPECTED_DEPTHS.flatMap((depth) =>
    BRACKET_FAMILIES.flatMap((family) => formsOf(family).map(({ form, actual }) => [family.key, form, actual, depth] as const))
  )

  it.each(bracketedCases)('%s 的 %s 形态（%s）出现在第 %i 层时被打码（括号表示法）', (_key, _form, actualKey, depth) => {
    const { logger, lines } = capture()
    logger.info(nest(actualKey, depth, PLAINTEXT), '矩阵')
    const line = last(lines())
    expect(line).not.toContain(PLAINTEXT)
    expect(line).toContain(REDACT_CENSOR)
  })

  it('a top-level set-cookie is covered too, not dropped for being rare', () => {
    const { logger, lines } = capture()
    logger.info({ 'set-cookie': PLAINTEXT }, '根层')
    const line = last(lines())
    expect(line).not.toContain(PLAINTEXT)
    expect(line).toContain(REDACT_CENSOR)
  })
})

describe('log redaction: the diagnosticDetails string fields are masked whole at any depth', () => {
  /** 第 depth 层命中 `diagnosticDetails.url`：depth 1 → `{ diagnosticDetails }`，depth 2 → `{ lv1: { diagnosticDetails } }`。 */
  function detailsAt(depth: number): Record<string, unknown> {
    const details = {
      url: 'https://api.test/v1/chat?api-key=sk-live-query',
      status: 401,
      statusText: 'Unauthorized',
      body: '{"message":"bad key sk-live-body"}',
      timestampMs: 1_700_000_000_000,
    }
    let node: Record<string, unknown> = { diagnosticDetails: details }
    for (let level = depth - 1; level > 0; level -= 1) node = { [`lv${level}`]: node }
    return node
  }

  it.each([1, 2, 3, 4])('第 %i 层的 url 与 body 都不落盘，而同级排障字段仍在', (depth) => {
    const { logger, lines } = capture()
    logger.error(detailsAt(depth), '模型调用失败')

    const line = last(lines())
    expect(line).not.toContain('sk-live-query')
    expect(line).not.toContain('sk-live-body')
    expect(line).toContain(REDACT_CENSOR)
    expect(line).toContain('"status":401')
    expect(line).toContain('"statusText":"Unauthorized"')
    expect(line).toContain('"timestampMs":1700000000000')
  })

  it('the reachable root shape is covered when diagnosticDetails sits outside err', () => {
    const { logger, lines } = capture()
    logger.error({ err: new Error('upstream 401'), ...detailsAt(1) }, '模型调用失败')

    const line = last(lines())
    expect(line).not.toContain('sk-live-query')
    expect(line).not.toContain('sk-live-body')
    expect(line).toContain('upstream 401')
  })
})

describe('log redaction: credentials stay out while the error reason stays in', () => {
  it('credentials in custom Error properties are masked while message and stack survive, so nothing is traded away', () => {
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

  it('masking args.headers.authorization keeps the other args keys and the other headers', () => {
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

  it('host-supplied deep shapes are covered too: err.request.headers.authorization and err.response.headers.authorization, since pi itself carries no headers', () => {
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

  it('the default level is asserted by behavior: without level, debug stays out and info appears', () => {
    const { logger, lines } = capture()

    logger.debug({ token: 'debug-token' }, 'debug 级')
    expect(lines()).toHaveLength(0)

    logger.info({ token: 'info-token' }, 'info 级')
    expect(lines()).toHaveLength(1)
    expect(last(lines())).toContain('"msg":"info 级"')
    expect(last(lines())).toContain(REDACT_CENSOR)

    expect(DEFAULT_LOG_LEVEL).toBe('info')
  })

  it('level can be injected: an explicit debug makes debug lines appear', () => {
    const { logger, lines } = capture('debug')
    logger.debug({ token: 'debug-token' }, 'debug 级')
    expect(lines()).toHaveLength(1)
    expect(logger.level).toBe('debug')
  })

  it('the raw shapes named in the report are all masked: headers.Authorization / apiKey / api_key / x-api-key / Set-Cookie', () => {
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
