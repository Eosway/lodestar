import type { Writable } from 'node:stream'

import type { FastifyBaseLogger } from 'fastify'
import { pino } from 'pino'

import type { RunHubLogger } from './run-hub.js'

/** 装配需要的日志能力：pino 的实例天然满足；测试塞一个实现同接口的假对象即可。 */
export type ServerLogger = FastifyBaseLogger & RunHubLogger

/** 打码后的占位符。与 `redact()`（审计载荷）用 `***` 不同：日志里要能一眼看出是「配置打码」。 */
export const REDACT_CENSOR = '[redacted]'

/** 未设置 `LOG_LEVEL` 时的取值。改它等于改默认日志量，不要把告警降级成日志。 */
export const DEFAULT_LOG_LEVEL = 'info'

/** pino 认可的级别名。写错一个字母在旧实现里会在模块作用域抛整段堆栈，运维看不出是配置错。 */
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const

/**
 * 解析 `LOG_LEVEL`：未设置/空白 → 默认；合法值 → 原值（小写）；其余 → `undefined` 由调用方报错。
 *
 * 单独抽出来是因为它在两个时机被用：启动最早的 logger 需要「尽力」的级别（不能抛），
 * 而 `readSettings` 要「严格」校验（非法即 `EnvError`）。
 */
export function parseLogLevel(raw: string | undefined): string | undefined {
  const value = raw?.trim().toLowerCase() ?? ''
  if (value === '') return DEFAULT_LOG_LEVEL
  return (LOG_LEVELS as readonly string[]).includes(value) ? value : undefined
}

/** 非法级别的报错文案：带上允许值，运维不用翻文档。 */
export function logLevelErrorMessage(raw: string | undefined): string {
  return `环境变量 LOG_LEVEL 只能是 ${LOG_LEVELS.join(' / ')}：${String(raw)}`
}

/** 会携带凭据的键名。按名等值匹配，不做子串猜测（`designId` 这类不该被误伤）。 */
export const SENSITIVE_LOG_KEYS = ['authorization', 'token', 'accessToken', 'password', 'secret', 'cookie'] as const

/** 键名自身带连字符的头部，fast-redact 里必须用括号表示法。 */
const BRACKET_LOG_KEYS = ['set-cookie'] as const

/**
 * 覆盖深度：根键算第 1 层。4 层正好到 `err.request.headers.authorization`
 * （pi 抛出的错误对象常挂 `request.headers`，这是本仓最真实的泄漏面）。
 */
export const REDACT_MAX_DEPTH = 4

function dottedPath(key: string, depth: number): string {
  const prefix = Array.from({ length: depth - 1 }, () => '*').join('.')
  return prefix === '' ? key : `${prefix}.${key}`
}

function bracketedPath(key: string, depth: number): string {
  // 根层一般不会是裸的 `set-cookie`，最少要一层容器（`response`/`headers`）。
  const prefix = Array.from({ length: depth - 1 }, () => '*').join('.')
  return prefix === '' ? `["${key}"]` : `${prefix}["${key}"]`
}

/**
 * 日志打码面：`敏感键名 × 深度` 的梯子，不是手写清单。
 *
 * 为什么不逐条手写：fast-redact 的 `*` 匹配**一整段**，于是
 * `*.*.authorization` 已经把 `args.headers.authorization`、`err.headers.authorization`
 * 这类「第 3 段是 headers」的形状一并兜住；手写 `*.headers.authorization` 看着更像
 * 文档，实际是死的——删掉它没有任何用例会红（实测：删掉后 5 条用例全绿）。
 * 现在每一层都对应用例：删掉某一层，那一层的用例立刻红。
 *
 * 深度封顶 4：更深的嵌套只能靠代码评审，配置兜不住；继续加层会把 fast-redact
 * 的编译成本变成「每加一个日志调用都要复核一次」，收益极低。
 *
 * 刻意**不**写 `req.headers.authorization`：Fastify 的 `req` 序列化器
 * （`fastify/lib/logger-pino.js`）只输出 method/url/version/host/remoteAddress/remotePort，
 * 不含 headers，那条路径在本进程里永远不命中；「有人手塞 raw request」这种情形
 * 已由第 2～3 层的 `*` 覆盖。
 */
export const REDACT_PATHS: readonly string[] = [
  ...Array.from({ length: REDACT_MAX_DEPTH }, (_, index) => index + 1).flatMap((depth) => SENSITIVE_LOG_KEYS.map((key) => dottedPath(key, depth))),
  ...Array.from({ length: REDACT_MAX_DEPTH - 1 }, (_, index) => index + 2).flatMap((depth) => BRACKET_LOG_KEYS.map((key) => bracketedPath(key, depth))),
]

export interface LoggerOptions {
  /** 缺省 `DEFAULT_LOG_LEVEL`；生产由 `LOG_LEVEL` 传入。 */
  readonly level?: string
  /** 输出目标；缺省 stdout。测试传一个收集用的 `Writable`。 */
  readonly destination?: Writable
}

/**
 * 全进程唯一的日志构造点：`main.ts`、`compose.ts` 与测试都从这里取。
 *
 * 注意 path 的打码只作用于**日志载荷**，不改变审计载荷（那是 `redact()` 的职责）；
 * 也**不要**把它做成 `formatters.log` 里的全局 walk——`redact()` 的 walk 只保留可枚举属性，
 * 会把 `Error.message`/`stack` 一起吃掉，变成「凭据盖住了、错误原因没了」。
 */
export function createLogger(options: LoggerOptions = {}): ServerLogger {
  const configuration = {
    level: options.level !== undefined && options.level !== '' ? options.level : DEFAULT_LOG_LEVEL,
    redact: { paths: [...REDACT_PATHS], censor: REDACT_CENSOR },
  }

  return options.destination === undefined ? pino(configuration) : pino(configuration, options.destination)
}
