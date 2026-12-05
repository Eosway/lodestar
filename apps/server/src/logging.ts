import type { Writable } from 'node:stream'

import type { FastifyBaseLogger } from 'fastify'
import { pino } from 'pino'

/**
 * 领域需要的日志能力只依赖 `error(context, message)` / `warn(context, message)` 形状
 * （pino 的 logger 直接满足），便于单测注入。
 *
 * 定义放在基础设施侧而不是领域侧：领域可以向日志要求「一个能 error/warn 的东西」，
 * 反过来让 logging 认识 RunHub 就是把依赖方向接反了。
 */
export interface RunHubLogger {
  error(context: Record<string, unknown>, message: string): void
  warn(context: Record<string, unknown>, message: string): void
}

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
export const SENSITIVE_LOG_KEYS = ['authorization', 'token', 'accessToken', 'password', 'secret', 'cookie', 'apiKey'] as const

/** 键名自身带连字符、又不是「词 + 后缀」形态的头部：只能按完整键名精确覆盖。 */
export const EXACT_LOG_KEYS = ['x-api-key'] as const

/** 同样带连字符的响应头；`set-cookie` 的根层也要覆盖（有服务端会把会话写进顶层字段）。 */
export const BRACKET_LOG_KEYS = ['set-cookie'] as const

/**
 * 覆盖深度：根键算第 1 层。
 *
 * 实测事实（别把假设写成事实）：本仓锁定的 pi 只抛 `ModelsError{code,cause?}` 与
 * `PiMessagesResponseError{code?,diagnosticDetails}`，而后者的 `diagnosticDetails` 是
 * `{version,provider,model,url,status,statusText,error?,body?,timestampMs}` —— **没有 headers**，
 * `url`/`body` 都是**字符串**（`?api-key=...` 会整串落盘，paths 打不进字符串内部）。
 * 所以第 4 层的存在理由不是「pi 常挂 request.headers」（那是上一版的错误说法），而是
 * **留给宿主自行传入的形状**（例如 `{ err: { request: { headers } } }`），并且对
 * `diagnosticDetails.url/body` 走另一条「整串盖」的路径（见 `STRING_LOG_PATHS`）。
 */
export const REDACT_MAX_DEPTH = 4

/** 字符串型敏感字段：paths 打不进字符串内部，只能整串盖。 */
const STRING_LOG_FIELDS = ['diagnosticDetails.url', 'diagnosticDetails.body'] as const

/**
 * 关键名的形态族：**先拆词，再拼分隔符，最后做大小写**。
 *
 * 只有大小写一维时，`accessToken` 的变体全是无分隔符的，于是 `access_token`（OAuth 常规写名）、
 * `api_key`（配置常规写名）、`Set-Cookie` / `X-Api-Key`（HTTP 头的规范逐词写法）全部裸奔——
 * 而审计侧 `redact()` 会小写化、去分隔符后把它们盖掉，又是「一份数据两个答案」。
 *
 * 拆词不写死映射：`accessToken` 从驼峰边界拆、`x-api-key` 从连字符拆，
 * 新增一个键只要给出键名，形态自动派生（写死 `access`+`token` 那种人工映射会让新键退回手写）。
 *
 * 覆盖的形态：
 * - 无分隔符：`accessToken` / `AccessToken` / `ACCESSTOKEN`
 * - 下划线：`access_token` / `ACCESS_TOKEN` / `Access_Token`
 * - 连字符：`access-token` / `ACCESS-TOKEN` / `Access-Token`
 * - 原样：键本身就是其中之一时（`x-api-key`）单独保留
 *
 * 刻意**不**覆盖混合大小写（`aUTHORIZATION`、`AuthoriZation`）：那是刻意构造，
 * 而分隔符是真实命名习惯——两件事分开记，别再并成一句「只能子串匹配」。
 */
export function splitKeyWords(key: string): readonly string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((word) => word.toLowerCase())
    .filter((word) => word.length > 0)
}

function capitalize(word: string): string {
  return `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`
}

/** 形态族：同一逻辑键的所有等值写法，全部走 fast-redact 的等值匹配（不用子串、不用不敏感）。 */
export function keyCaseForms(key: string): readonly string[] {
  const words = splitKeyWords(key)
  if (words.length === 0) return [key]

  const camel = words.map((word, index) => (index === 0 ? word : capitalize(word))).join('')
  const pascal = words.map(capitalize).join('')
  const upper = words.join('').toUpperCase()
  const snake = words.join('_').toLowerCase()
  const snakeUpper = words.join('_').toUpperCase()
  const snakeTitle = words.map(capitalize).join('_')
  const kebab = words.join('-').toLowerCase()
  const kebabUpper = words.join('-').toUpperCase()
  const kebabTitle = words.map(capitalize).join('-')

  return [...new Set([key, camel, pascal, upper, snake, snakeUpper, snakeTitle, kebab, kebabUpper, kebabTitle])]
}

function dottedPath(key: string, depth: number): string {
  const prefix = Array.from({ length: depth - 1 }, () => '*').join('.')
  return prefix === '' ? key : `${prefix}.${key}`
}

function bracketedPath(key: string, depth: number): string {
  const prefix = Array.from({ length: depth - 1 }, () => '*').join('.')
  // 根层的括号路径（`["set-cookie"]`）fast-redact 支持，实测有效；不要因为「罕见」就漏掉。
  return prefix === '' ? `["${key}"]` : `${prefix}["${key}"]`
}

/**
 * 日志打码面：`敏感键名 × 形态族（拆词 × 分隔符 × 大小写）× 深度` 的梯子，不是手写清单。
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
  ...Array.from({ length: REDACT_MAX_DEPTH }, (_, index) => index + 1).flatMap((depth) =>
    SENSITIVE_LOG_KEYS.flatMap((key) => keyCaseForms(key).map((form) => dottedPath(form, depth)))
  ),
  ...Array.from({ length: REDACT_MAX_DEPTH }, (_, index) => index + 1).flatMap((depth) =>
    EXACT_LOG_KEYS.flatMap((key) => keyCaseForms(key).map((form) => bracketedPath(form, depth)))
  ),
  ...Array.from({ length: REDACT_MAX_DEPTH }, (_, index) => index + 1).flatMap((depth) =>
    BRACKET_LOG_KEYS.flatMap((key) => keyCaseForms(key).map((form) => bracketedPath(form, depth)))
  ),
  // 字符串字段：整串盖掉。`url` 的 query 可能带 `?api-key=`，`body` 可能回显请求；
  // 排障需要的 `status`/`statusText`/`error`/`timestampMs` 是同级字段，**不**受影响。
  ...Array.from({ length: REDACT_MAX_DEPTH }, (_, index) => index + 1).flatMap((depth) => STRING_LOG_FIELDS.map((field) => dottedPath(field, depth))),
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
