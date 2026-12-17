/** 脱敏后的占位符：命中敏感键时整值替换，不看原值类型。 */
const MASK = '***'

/** 序列化后的体积上限（字节）；超过即截断并标记。 */
export const REDACT_MAX_BYTES = 8192

/**
 * `logOutput: 'summary'` 最多落多少个键名。
 *
 * 与 `REDACT_MAX_BYTES` 是同一类防御（控制单行体积），但作用对象不同：那个管「值有多大」，
 * 这个管「键有多少」。32 个键足够回答「这条返回了什么形状」，又不会把宽表后端变成键名清单。
 */
export const SUMMARY_MAX_KEYS = 32

/**
 * 敏感词表：键名**切词后逐词等值**比对（不做裸子串匹配）。
 *
 * 为什么不再用子串：`sign` 会命中 `designId`、`assignee`、`signalName`，把真实业务字段
 * 打成 `***`——那是静默丢审计信息，比漏盖更糟。
 *
 * 命中本表仍不是终点：整键若带量词会被 `QUANTIFIER_WORDS` 否决（见下）。
 */
const SENSITIVE_WORDS = new Set([
  'token',
  'tokens',
  'password',
  'passwd',
  'pwd',
  'pass',
  'passphrase',
  'secret',
  'secrets',
  'authorization',
  'auth',
  'cookie',
  'session',
  'apikey',
  'credential',
  'credentials',
  'privatekey',
  'ticket',
  'sign',
  'signature',
])

/**
 * 相邻词组合：`x-api-key` 切成 `x`+`api`+`key`、`privateKey` 切成 `private`+`key`，
 * 单看任一词都不在词表里，必须按「相邻两词」命中。
 */
const SENSITIVE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['api', 'key'],
  ['private', 'key'],
]

/**
 * 中文敏感词：中文没有 camelCase 与分隔符可切，直接按**子串**比对。
 *
 * 不会误伤英文：这些词全是汉字，`secretary`、`designId` 里不可能出现。
 * 副作用是 `notoken` 这类「中文键里嵌了英文词」的键不走这条（英文侧按词等值判定，见下）。
 */
const SENSITIVE_CHINESE_PARTS = ['密码', '口令', '密钥', '秘钥', '私钥', '凭据', '凭证', '令牌']

/** 手机号：保留前 3 后 4。 */
const PHONE_PATTERN = /(?<!\d)1[3-9]\d{9}(?!\d)/g

/** 身份证：18 位，保留前 6 后 2。 */
const ID_CARD_PATTERN = /(?<!\d)\d{17}[\dXx](?![\dXx])/g

/**
 * `Bearer <token>` / `Basic <base64>`：整段换成 `<scheme> ***`。
 *
 * 只有**看着像凭据**的段才打码，因为两个方向的错误都算记录失真：漏打是泄漏，
 * 打错是把业务字段打残（`basic settings` → `basic ***` 之后没人能还原原值）。
 * 判据两条，任一成立即打码：
 *
 * - 段里出现数字、大写、`_ + / = -` 之一——散文词是纯小写字母，凭据几乎都有这些；
 * - 紧邻的前文出现 `authorization` / `proxy-authorization` / `header`——那时它就是在说凭据，
 *   哪怕短到 `Basic YQ==`。
 *
 * 都不成立就原样保留：`a basic plan`、`bearer of good news`、`Basic authentication`。
 *
 * 两处下限是有意留的，不是漏洞：
 * - **长度 ≥ 16 的纯小写串仍打码**（十六进制/base32 密钥就是这个形状），代价是
 *   `Bearer supercalifragilistic` 这类超长英文词也会被盖——宁可多盖，不泄漏。
 * - **凭据段至少 2 字符**才匹配：单字符不可能是凭据，放宽只会把冠词打掉。
 */
const CREDENTIAL_PATTERN = /(Bearer|Basic)\s+([A-Za-z0-9\-._~+/]{2,}=*)/gi
const CREDENTIAL_CONTEXT = /(?:(?:proxy-)?authorization["']?\s*[:=]\s*["']?|headers?\s*[:=]\s*["']?)$/i
const CREDENTIAL_SHAPE = /[0-9A-Z_+/=-]/

/**
 * 「像请求头的」authorization：必须带分隔符，才算是语境。
 *
 * 三个反例说明为什么两处限定都必要：
 * - `\b` 词边界：否则 `reauthorization`、`authorizations` 里的子串也算——那是散文。
 * - 必须有 `:`/`=`：否则 `'the authorization model allows Bearer of good news'` 被当成语境，
 *   把 `Bearer of good news` 打成 `***`。
 *
 * 窗口 64 字符够覆盖 `Authorization: Basic abc Bearer def` 这种一行多凭据，又不跨句子。
 */
const AUTH_KEYWORD = /\b(?:proxy-)?authorization\b["']?\s*[:=]/gi
const AUTH_KEYWORD_WINDOW = 64

/** 该位置之前 `AUTH_KEYWORD_WINDOW` 字符内是否出现过 authorization 关键字（取最近一次）。 */
function followsAuthKeyword(whole: string, offset: number): boolean {
  AUTH_KEYWORD.lastIndex = 0
  let last = -1
  for (let match = AUTH_KEYWORD.exec(whole); match !== null; match = AUTH_KEYWORD.exec(whole)) {
    if (match.index >= offset) break
    last = match.index
  }
  return last !== -1 && offset - last <= AUTH_KEYWORD_WINDOW
}

function maskCredential(match: string, scheme: string, credential: string, offset: number, whole: string): string {
  const before = whole.slice(Math.max(0, offset - 64), offset)
  // 长串即使纯小写也算凭据：十六进制 / base32 密钥就是这种形状。
  const long = credential.length >= 16
  // 紧邻的 `authorization:` 与「之前 64 字符内提过 authorization」都算语境：
  // 后者的典型是同一行里第二个凭据，离关键字很远，靠「紧邻」判不出来。
  const contextual = CREDENTIAL_CONTEXT.test(before) || followsAuthKeyword(whole, offset)
  return contextual || long || CREDENTIAL_SHAPE.test(credential) ? `${scheme} ***` : match
}

const TRUNCATED_SUFFIX = '…（截断）'

export interface RedactResult {
  /** 脱敏后的值；触发截断时是一个以 `…（截断）` 结尾的 JSON 字符串。 */
  readonly value: unknown
  readonly truncated: boolean
}

/** 只做掩码、不改变体积口径的附加脱敏选项。 */
export interface RedactionMaskOptions {
  /** 额外按字面值掩码的 secret（如 secret:true 表单值）；空串忽略。 */
  readonly secretValues?: readonly string[]
  /** 额外整键掩码的字段名（如 secret:true 表单字段名）。 */
  readonly secretKeys?: readonly string[]
}

/** `redact()` 的可选参数；全部缺省时与旧行为逐字节一致。 */
export interface RedactionOptions extends RedactionMaskOptions {
  /** 序列化后 UTF-8 字节上限；默认 `REDACT_MAX_BYTES`。 */
  readonly maxBytes?: number
}

interface MaskContext {
  readonly secretValues: readonly string[]
  readonly secretKeys: ReadonlySet<string>
}

function maskContextOf(options: RedactionMaskOptions): MaskContext {
  const secretValues = [...new Set((options.secretValues ?? []).filter((value) => value.length > 0))].sort(
    (left, right) => right.length - left.length || (left < right ? -1 : left > right ? 1 : 0)
  )
  const secretKeys = new Set((options.secretKeys ?? []).filter((key) => key.length > 0).map((key) => key.toLowerCase()))
  return { secretValues, secretKeys }
}

/**
 * 键名切词：先按 `_`/`-`/`.`/空白切段，再按 camelCase 边界切词，最后统一小写。
 *
 * `designId` → `design` + `id`；`x-api-key` → `x` + `api` + `key`；`APIKey` → `api` + `key`。
 */
function splitKey(key: string): string[] {
  return key
    .split(/[_\-.\s]+/)
    .flatMap((segment) => segment.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase())
}

/**
 * 量词：键里出现即说明它在描述**数量或配置**，不是在描述凭据本身。
 *
 * 否决是**整键**的，不是只否掉命中的那个词：`maxTokens` 里 `tokens` 仍然命中 `SENSITIVE_WORDS`，
 * 但整键返回不敏感——一个「令牌上限」不是令牌，排障时连配置值都读不到才是灾难。
 *
 * 按词**等值**比较，不做子串：`accountToken` 切出 `['account', 'token']`，`account` 不等于 `count`，
 * 所以它照旧打码。
 *
 * 已知代价：`token_limit`、`totalTokens`、`tokenUsage`、`maxTokenCount` 会一并解盖。这些都是量或配置；
 * 宁可在「值本身就是凭据、却偏偏取名叫 limit/count」这种不存在的命名上漏，也不新盖 `*Key`——
 * `idempotencyKey`、`partitionKey` 正是排障要看的字段，把它们打成 `***` 是拿一个缺陷换另一个。
 */
const QUANTIFIER_WORDS = new Set(['max', 'min', 'count', 'total', 'length', 'size', 'limit', 'usage', 'num', 'number'])

function isSensitiveKey(key: string): boolean {
  const words = splitKey(key)

  // 量词否决优先级最高，且整键生效。
  if (words.some((word) => QUANTIFIER_WORDS.has(word))) return false

  if (SENSITIVE_CHINESE_PARTS.some((part) => key.includes(part))) return true

  if (words.some((word) => SENSITIVE_WORDS.has(word))) return true

  return words.some((word, index) => {
    const pair = SENSITIVE_PAIRS.find(([first]) => first === word)
    return pair !== undefined && words[index + 1] === pair[1]
  })
}

/**
 * 值级打码：手机号、身份证、`Bearer <token>`、`Basic <base64>`。
 *
 * **故意不盖**邮箱、银行卡、16–19 位长数字：设备编号/资产编码这类纯数字长 ID 会被一刀切打掉，
 * 丢的信息比盖住的多。要盖这些得靠字段级标注，不是靠通用正则猜。
 */
function maskText(text: string, context: MaskContext): string {
  let masked = text
  for (const secret of context.secretValues) masked = masked.split(secret).join(MASK)
  for (const key of context.secretKeys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // JSON/引号键值形态：`"secretField":"value"` → `"secretField":"***"`。
    masked = masked.replace(new RegExp(`(["']${escaped}["']\\s*[:=]\\s*)(["'])(?:(?!\\2).)*?\\2`, 'gi'), `$1$2${MASK}$2`)
    // 纯文本/表单渲染形态：`secretField=value` / `secretField: value`。
    masked = masked.replace(new RegExp(`(\\b${escaped}\\b\\s*[:=]\\s*)(["']?)([^"'\\s,;&}]+)\\2`, 'gi'), `$1$2${MASK}$2`)
  }
  return masked
    .replace(PHONE_PATTERN, (match) => `${match.slice(0, 3)}****${match.slice(7)}`)
    .replace(ID_CARD_PATTERN, (match) => `${match.slice(0, 6)}********${match.slice(16)}`)
    .replace(CREDENTIAL_PATTERN, maskCredential)
}

/**
 * 递归脱敏：敏感键整值替换、字符串里的手机号/身份证打码。
 *
 * 只处理 JSON 能表达的结构；`Date`、函数、`undefined` 等原样保留（交给序列化定夺）。
 * 环引用打印成 `[循环引用]`，避免无限递归。
 */
function walk(value: unknown, seen: WeakSet<object>, context: MaskContext): unknown {
  if (typeof value === 'string') return maskText(value, context)
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Date) return value

  if (seen.has(value)) return '[循环引用]'
  seen.add(value)

  if (Array.isArray(value)) return value.map((item) => walk(item, seen, context))

  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    result[key] = isSensitiveKey(key) || context.secretKeys.has(key.toLowerCase()) ? MASK : walk(item, seen, context)
  }
  return result
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 按字节截断：逐字符累加，保证不把多字节字符切一半。
 *
 * 预算里预留 `…（截断）` 的长度，截断后的字符串整体不超过 `REDACT_MAX_BYTES`。
 */
function truncateToBytes(text: string, maxBytes: number): string {
  const budget = maxBytes - byteLength(TRUNCATED_SUFFIX)
  if (budget <= 0) return TRUNCATED_SUFFIX

  let bytes = 0
  let end = 0
  for (const char of text) {
    const size = byteLength(char)
    if (bytes + size > budget) break
    bytes += size
    end += char.length
  }
  return text.slice(0, end) + TRUNCATED_SUFFIX
}

/**
 * 审计载荷脱敏。
 *
 * 纯函数、无 I/O；正常输入不抛错。唯一会抛的路径是 `JSON.stringify`——若入参里带着会抛异常的
 * `toJSON`（或 `BigInt`），序列化本身就会失败。**调用方必须自己 try/catch**：审计不能因为
 * 脱敏失败而缺失（见 `execute.ts` 的 `redact_failed` 退化）。
 */
export function redact(value: unknown, options: RedactionOptions = {}): RedactResult {
  const context = maskContextOf(options)
  const redacted = walk(value, new WeakSet(), context)
  const maxBytes = options.maxBytes ?? REDACT_MAX_BYTES

  const text = JSON.stringify(redacted)
  const serialized = text === undefined ? 'null' : text
  if (byteLength(serialized) <= maxBytes) return { value: redacted, truncated: false }

  return { value: truncateToBytes(serialized, maxBytes), truncated: true }
}

/**
 * `logOutput: 'summary'` 的载荷：只给顶层键名与字节数，不保留任何值。
 *
 * 数组与非对象给空键列表——`Object.keys([])` 会是 `['0','1',…]`，那是下标不是业务字段。
 *
 * `keys` 有硬上限（`SUMMARY_MAX_KEYS`）：宽表后端（review 19 实测 300 键 → 3081 字节）会让
 * 「摘要」退化成键名清单，行体积失控。截断时 `keysTruncated` 为 `true`——**不靠 `keys.length === 上限`
 * 猜**：正好 32 个键与「超过 32 个」在只看长度时无法区分。
 */
export function summarizeOutput(value: unknown): { keys: string[]; bytes: number; keysTruncated: boolean } {
  const text = JSON.stringify(value)
  const bytes = text === undefined ? 0 : byteLength(text)
  const all =
    value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) ? Object.keys(value as Record<string, unknown>) : []

  return { keys: all.slice(0, SUMMARY_MAX_KEYS), bytes, keysTruncated: all.length > SUMMARY_MAX_KEYS }
}
