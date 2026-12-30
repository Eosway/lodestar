import { redact, type RedactionMaskOptions } from '@eosway/lodestar-runtime'

import { isPlainObject } from './json.js'

/** 仓储层额外按凭据掩码的键名（不依赖 packages 的默认词表）：pin/otp 类字段即使未在 secretFieldPaths 声明也掩码。 */
const DEFAULT_SECRET_KEY_HINTS = ['pin', 'pinField', 'otp', 'oneTimePassword', 'passcode', 'verificationCode', 'smsCode', 'totp', 'mfaCode'] as const

/**
 * 事件载荷/协议字段只允许 key 级掩码：绝不下传 secretValues 做整段字面量替换，
 * 否则 pin:'1' 这类短值会把 operation.id/runId/时间戳/状态等结构化字段一起改写。
 */
export function keyOnlyRedaction(options?: RedactionMaskOptions): RedactionMaskOptions {
  return options?.secretKeys === undefined ? {} : { secretKeys: options.secretKeys }
}

/** 短 secret（PIN/OTP/年份等）只在自由文本的独立 token 边界替换；ID/时间戳/枚举等字符邻接形态保护。 */
const SHORT_SECRET_MAX_LENGTH = 5
const SHORT_SECRET_GUARD_CLASS = 'A-Za-z0-9_:.\\/-'
const SHORT_SECRET_PATTERNS: Record<string, RegExp> = {}

function escapeRegExpLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function shortSecretPattern(secret: string): RegExp {
  const cached = SHORT_SECRET_PATTERNS[secret]
  if (cached !== undefined) return cached
  const escaped = escapeRegExpLiteral(secret)
  const pattern = new RegExp(`(?<![${SHORT_SECRET_GUARD_CLASS}])${escaped}(?![${SHORT_SECRET_GUARD_CLASS}])`, 'g')
  SHORT_SECRET_PATTERNS[secret] = pattern
  return pattern
}

/** 在已完成 key 级掩码的文本上叠加字面量掩码：长 secret 全串替换，短 secret 仅边界安全替换。 */
export function maskSecretLiterals(text: string, secretValues?: readonly string[]): string {
  if (text === '***') return text
  const secrets = (secretValues ?? []).filter((item) => typeof item === 'string' && item.length > 0)
  if (secrets.length === 0) return text
  const unique = [...new Set(secrets)].sort((left, right) => right.length - left.length)
  let out = text
  for (const secret of unique) {
    if (secret.length > SHORT_SECRET_MAX_LENGTH) {
      out = out.split(secret).join('***')
      continue
    }
    out = out.replace(shortSecretPattern(secret), '***')
  }
  return out
}

export function redactUnlimitedKeyOnly(value: unknown, options?: RedactionMaskOptions): unknown {
  return redact(value, { ...keyOnlyRedaction(options), maxBytes: Number.MAX_SAFE_INTEGER }).value
}

/** 自由文本脱敏：先做边界安全字面量掩码，再 key 级/手机号/Bearer 掩码，最后补一次字面量掩码覆盖掩码产生的残余秘密；无长度限制由调用点决定出口上限。 */
export function redactText(text: string, options?: RedactionMaskOptions): string {
  const secretValues = options?.secretValues
  const pre = maskSecretLiterals(text, secretValues)
  const redacted = redactUnlimitedKeyOnly(pre, options)
  const base = typeof redacted === 'string' ? redacted : String(redacted)
  return maskSecretLiterals(maskSensitiveAssignments(base), secretValues)
}

/**
 * 自由文本里的敏感键值形态（`密码：Abc12345` / `password=...`）：包的 maskText 只按调用方传入的
 * secretKeys 做正则，默认词表仅作用于对象键；这里补一层与持久文本/delta 共用的文本边界。
 */
const SENSITIVE_CHINESE_ASSIGNMENT = /((?:密码|口令|密钥|秘钥|私钥|凭据|凭证|令牌)\s*[:=：]\s*)(["']?)([^\s"'，,;；}&]+)\2/g
const SENSITIVE_ASCII_ASSIGNMENT =
  /((?<![A-Za-z0-9_])(?:password|passwd|passcode|secret|token|api[_-]?key|authorization|pin|otp)\s*[:=：]\s*)(["']?)([^\s"'，,;；}&]+)\2/gi

function maskSensitiveAssignments(text: string): string {
  return text.replace(SENSITIVE_CHINESE_ASSIGNMENT, '$1$2***$2').replace(SENSITIVE_ASCII_ASSIGNMENT, (match, prefix: string, quote: string, value: string) => {
    // 英文键的校验提示（如 `password: required`）不是键值；只掩更像凭据的值。
    const looksLikeCredential = value.length >= 12 || /[0-9A-Z_+/=~-]/.test(value)
    return looksLikeCredential ? `${prefix}${quote}***${quote}` : match
  })
}

function collectSecretLeaf(value: unknown, out: string[], seen: WeakSet<object> = new WeakSet()): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value)
    return
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) out.push(String(value))
    return
  }
  if (typeof value === 'boolean' || typeof value === 'bigint') {
    out.push(String(value))
    return
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    if (seen.has(value)) return
    seen.add(value)
    for (const item of Array.isArray(value) ? value : Object.values(value)) collectSecretLeaf(item, out, seen)
  }
}

/** 按路径（含扁平点分键与嵌套对象/字符串数组叶子）提取需要按字面值掩码的 secret 值。 */
function traverseSecretPath(node: unknown, segments: readonly string[], out: string[]): void {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return
  const record = node as Record<string, unknown>
  const rest = segments.join('.')
  if (Object.prototype.hasOwnProperty.call(record, rest)) {
    collectSecretLeaf(record[rest], out)
    return
  }
  if (segments.length === 1) return
  const key = segments[0]
  if (Object.prototype.hasOwnProperty.call(record, key)) traverseSecretPath(record[key], segments.slice(1), out)
}

export function collectSecretValues(sources: readonly unknown[], secretPaths: readonly string[]): string[] {
  const out: string[] = []
  for (const source of sources) {
    if (!isPlainObject(source)) continue
    for (const path of secretPaths) traverseSecretPath(source, path.split('.'), out)
  }
  return out
}

/**
 * 组合脱敏选项：默认 pin/otp 键提示 + 调用方附加选项 + 操作 secret 路径（完整路径与各段键名）+
 * 从入参/执行参数/已提交输入中按路径提取出的字面 secret 值。
 */
export function composeRedaction(base?: RedactionMaskOptions, secretPaths: readonly string[] = [], sources: readonly unknown[] = []): RedactionMaskOptions {
  // 显式 secretFieldPaths 与默认 pin/otp 提示键都按路径提取字面值，供自由文本出口（reason/summary/日志等）掩码。
  const extractPaths = [...secretPaths, ...DEFAULT_SECRET_KEY_HINTS]
  const secretValues = [...(base?.secretValues ?? []), ...collectSecretValues(sources, extractPaths)]
  const secretKeys: string[] = [...DEFAULT_SECRET_KEY_HINTS, ...(base?.secretKeys ?? [])]
  for (const path of secretPaths) {
    secretKeys.push(path)
    // 只登记完整路径与叶子段：登记父级段（如 profile）会把整个嵌套对象整值抹成 '***'，丢失非秘密兄弟字段。
    const segments = path.split('.')
    secretKeys.push(segments[segments.length - 1])
  }
  return { secretValues, secretKeys }
}
