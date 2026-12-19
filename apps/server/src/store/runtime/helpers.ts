import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

import {
  REDACT_MAX_BYTES,
  TOOL_ARGUMENTS_MAX_BYTES,
  TOOL_RESULT_TEXT_MAX_BYTES,
  redact,
  redactArguments,
  sanitizeToolChart,
  sanitizeToolResultText,
  type RedactionMaskOptions,
} from '@eosway/lodestar-runtime'
import {
  INPUT_SCHEMA_ENUM_LABEL_MAX_CHARS,
  INPUT_SCHEMA_MAX_BYTES,
  projectInputSchema,
  type ToolChartPayload,
  type WaitFormFieldView,
  type WaitFormView,
} from '@eosway/lodestar-spec'

import { RuntimeStoreError } from './errors.js'
import type { WaitFormInput } from './types.js'

/** 硬禁止进入任何列/事件/审计/日志/DTO 的键名（proof / confirmationSecret / Authorization 类）。 */
export const HARD_FORBIDDEN_KEYS = [
  'proofToken',
  'proof',
  'OperationProofBinding',
  'operationProofBinding',
  'confirmationSecret',
  'authorization',
  'Authorization',
  'secretFormValues',
  'credentials',
  '__proto__',
  'constructor',
  'prototype',
] as const

/** 审计 details 允许的键白名单：全部是短标量元数据，禁止响应体、带凭据 URL、请求头。 */
export const AUDIT_DETAILS_ALLOWED_KEYS = [
  'phase',
  'action',
  'attempt',
  'waitId',
  'decisionId',
  'operationId',
  'runId',
  'entryId',
  'seq',
  'inputVersion',
  'operationStatus',
  'targetStatus',
  'retryable',
  'outbound',
  'bytes',
  'keys',
  'keysTruncated',
  'truncated',
  'elapsedMs',
  'waitMs',
  'toolName',
  'toolKind',
  'riskLevel',
  'httpStatus',
  'providerCallId',
  'capset',
  'capsetVersion',
  'route',
  'code',
] as const

export const AUDIT_DETAILS_MAX_VALUE_CHARS = 512

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RuntimeStoreError('invalid_input', `${field} must be a non-empty string`)
  }
  return value
}

export function requirePositiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RuntimeStoreError('invalid_input', `${field} must be a positive integer`)
  }
  return value
}

export function requireNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RuntimeStoreError('invalid_input', `${field} must be a non-negative integer`)
  }
  return value
}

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

const TRUNCATED_SUFFIX = '…（截断）'

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** 与包内 clampTextUtf8 同语义：按码点裁剪到 UTF-8 字节上限，并追加截断后缀。 */
function clampTextToBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (utf8ByteLength(text) <= maxBytes) return { text, truncated: false }
  const budget = maxBytes - utf8ByteLength(TRUNCATED_SUFFIX)
  if (budget <= 0) return { text: TRUNCATED_SUFFIX, truncated: true }
  let used = 0
  let end = 0
  for (const ch of text) {
    const bytes = utf8ByteLength(ch)
    if (used + bytes > budget) break
    used += bytes
    end += ch.length
  }
  return { text: `${text.slice(0, end)}${TRUNCATED_SUFFIX}`, truncated: true }
}

/**
 * 递归对通用数据/参数映射的全部字符串叶子应用字面量掩码（长 secret 全串、短 secret 边界安全）；
 * 键名与数字/布尔/时间等非字符串叶子不触碰，结构字段保护只放在字段定向的 helper 中。
 * WeakSet 防循环引用与共享引用重复展开。
 */
export function maskStructuredLiterals<T>(value: T, secretValues?: readonly string[]): T {
  if (secretValues === undefined || secretValues.length === 0) return value
  const seen = new WeakSet<object>()
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') return maskSecretLiterals(node, secretValues)
    if (Array.isArray(node)) {
      if (seen.has(node)) return '[循环引用]'
      seen.add(node)
      return node.map((item) => visit(item))
    }
    if (node !== null && typeof node === 'object') {
      if (node instanceof Date) return node
      if (seen.has(node)) return '[循环引用]'
      seen.add(node)
      const out: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
        out[key] = visit(item)
      }
      return out
    }
    return node
  }
  return visit(value) as T
}

function redactUnlimitedKeyOnly(value: unknown, options?: RedactionMaskOptions): unknown {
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

/** 重新脱敏任意 JSON 值（不截断为字符串时保留对象形状）：掩码 → key 级/手机号/Bearer 掩码 → 再掩码。 */
export function redactValue(value: unknown, options?: RedactionMaskOptions): unknown {
  const secretValues = options?.secretValues
  const pre = maskStructuredLiterals(value, secretValues)
  const redacted = redactUnlimitedKeyOnly(pre, options)
  return maskStructuredLiterals(redacted, secretValues)
}

/**
 * 先掩码再以最终序列化结果判定/裁剪；超限时按审计 capture 外层（含 output 的 mode 字段）的最终 JSON 字节
 * 反推 string 前缀预算，保证 value 与整个 capture JSON 的 UTF-8 字节数都不超过 maxBytes，并重新计算 truncated。
 */
export function redactFull(value: unknown, options?: RedactionMaskOptions, maxBytes?: number): { value: unknown; truncated: boolean } {
  const limit = maxBytes ?? REDACT_MAX_BYTES
  const secretValues = options?.secretValues
  const pre = maskStructuredLiterals(value, secretValues)
  const redacted = redactUnlimitedKeyOnly(pre, options)
  const post = maskStructuredLiterals(redacted, secretValues)
  const serialized = JSON.stringify(post)
  const text = serialized === undefined ? 'null' : serialized
  if (utf8ByteLength(text) <= limit) return { value: post, truncated: false }
  return { value: fitCaptureWrapper(text, limit), truncated: true }
}

/**
 * 审计 capture 外层可能是 {value, truncated:true}，也可能是 {mode:'full', value, truncated:true}；
 * 按较宽的完整输出 capture JSON 的 UTF-8 字节预算裁剪序列化文本前缀（含截断后缀），两种列都 ≤ limit。
 */
function fitCaptureWrapper(serialized: string, limit: number): string {
  const points = Array.from(serialized)
  const measure = (count: number): number =>
    utf8ByteLength(JSON.stringify({ mode: 'full', value: `${points.slice(0, count).join('')}${TRUNCATED_SUFFIX}`, truncated: true }))
  let low = 0
  let high = points.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (measure(mid) <= limit) low = mid
    else high = mid - 1
  }
  return `${points.slice(0, low).join('')}${TRUNCATED_SUFFIX}`
}

/** 把序列化文本裁到使 JSON.stringify({truncated:true, preview}) 的 UTF-8 字节数 ≤ limit 的最大前缀（含截断后缀）。 */
function fitPreviewWrapper(serialized: string, limit: number): string {
  const points = Array.from(serialized)
  const measure = (count: number): number =>
    utf8ByteLength(JSON.stringify({ truncated: true, preview: `${points.slice(0, count).join('')}${TRUNCATED_SUFFIX}` }))
  let low = 0
  let high = points.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (measure(mid) <= limit) low = mid
    else high = mid - 1
  }
  return `${points.slice(0, low).join('')}${TRUNCATED_SUFFIX}`
}

/**
 * 工具参数记录脱敏：先边界安全掩码 + key 级掩码，再按最终序列化字节判定。
 * 未超限返回结构对象（JSON 字节 ≤ TOOL_ARGUMENTS_MAX_BYTES）；超限返回 {truncated:true,preview} 且整个对象 JSON 字节 ≤ 上限。
 */
export function redactArgumentsSafe(args: Readonly<Record<string, unknown>>, options?: RedactionMaskOptions): Record<string, unknown> {
  if (!isPlainObject(args)) {
    // 保持包内 redactArguments 对非 plain 入参的错误语义。
    return redactArguments(args, keyOnlyRedaction(options))
  }
  const secretValues = options?.secretValues
  const pre = maskStructuredLiterals(args, secretValues)
  const redacted = redactUnlimitedKeyOnly(pre, options)
  const post = maskStructuredLiterals(redacted, secretValues) as Record<string, unknown>
  const serialized = JSON.stringify(post)
  const text = serialized === undefined ? 'null' : serialized
  if (utf8ByteLength(text) <= TOOL_ARGUMENTS_MAX_BYTES) return post
  return { truncated: true, preview: fitPreviewWrapper(text, TOOL_ARGUMENTS_MAX_BYTES) }
}

/** 工具结果摘要脱敏：先掩码 → 包内 key 级/手机号掩码并 8KiB 截断 → 再掩码 → 最终字节重新 clamp 并重算 truncated。 */
export function sanitizeMaskedSummary(text: string, options?: RedactionMaskOptions): { readonly text: string; readonly truncated: boolean } {
  const secretValues = options?.secretValues
  const pre = maskSecretLiterals(text, secretValues)
  const sanitized = sanitizeToolResultText(pre, keyOnlyRedaction(options))
  const post = maskSecretLiterals(sanitized.text, secretValues)
  if (post === sanitized.text) return { text: sanitized.text, truncated: sanitized.truncated }
  const final = clampTextToBytes(post, TOOL_RESULT_TEXT_MAX_BYTES)
  return { text: final.text, truncated: sanitized.truncated || final.truncated }
}

/** 图表展示字段的字面量掩码：只改 title/xLabel/yLabel、x 字符串项、series[].name；kind/y/truncated 等结构字段保持原值。 */
export function maskChartDisplayFields<T>(chart: T, secretValues?: readonly string[]): T {
  if (secretValues === undefined || secretValues.length === 0) return chart
  if (!isPlainObject(chart)) return chart
  let changed = false
  const out: Record<string, unknown> = { ...chart }
  for (const key of ['title', 'xLabel', 'yLabel'] as const) {
    const value = out[key]
    if (typeof value !== 'string') continue
    const masked = maskSecretLiterals(value, secretValues)
    if (masked !== value) {
      out[key] = masked
      changed = true
    }
  }
  if (Array.isArray(out.x)) {
    let xChanged = false
    const x = out.x.map((item) => {
      if (typeof item !== 'string') return item
      const masked = maskSecretLiterals(item, secretValues)
      if (masked !== item) xChanged = true
      return masked
    })
    if (xChanged) {
      out.x = x
      changed = true
    }
  }
  if (Array.isArray(out.series)) {
    let seriesChanged = false
    const series = out.series.map((item) => {
      if (!isPlainObject(item) || typeof item.name !== 'string') return item
      const masked = maskSecretLiterals(item.name, secretValues)
      if (masked === item.name) return item
      seriesChanged = true
      return { ...item, name: masked }
    })
    if (seriesChanged) {
      out.series = series
      changed = true
    }
  }
  return changed ? (out as T) : chart
}

/**
 * 图表脱敏：先对展示字段做边界安全掩码，再由包内 sanitizeToolChart 校验/裁剪到 32KiB（置 truncated），
 * 复查 key 级掩码可能产生的残余 secret 后再次 clamp；结构字段 kind 永不改写。
 */
export function sanitizeMaskedChart(chart: ToolChartPayload, options?: RedactionMaskOptions): ToolChartPayload | undefined {
  const secretValues = options?.secretValues
  const pre = maskChartDisplayFields(chart, secretValues)
  const first = sanitizeToolChart(pre, keyOnlyRedaction(options))
  if (first === undefined) return undefined
  const post = maskChartDisplayFields(first, secretValues)
  if (post === first) return first
  return sanitizeToolChart(post, keyOnlyRedaction(options))
}

/**
 * 助手消息 toolCalls 的参数区定向掩码：只处理 arguments/argsSummary/argsRedacted 中的自由文本/参数值，
 * operationId/toolCallId/toolName/toolKind 等配对与结构字段保持原值。
 */
export function maskAssistantToolCalls<T extends { readonly arguments?: unknown; readonly argsSummary?: unknown; readonly argsRedacted?: unknown }>(
  toolCalls: readonly T[],
  secretValues?: readonly string[]
): T[] {
  if (secretValues === undefined || secretValues.length === 0) return [...toolCalls]
  return toolCalls.map((call) => {
    if (!isPlainObject(call)) return call
    let changed = false
    const out: Record<string, unknown> = { ...call }
    for (const key of ['arguments', 'argsSummary', 'argsRedacted'] as const) {
      const value = out[key]
      if (!isPlainObject(value)) continue
      const masked = maskStructuredLiterals(value, secretValues)
      if (masked !== value) {
        out[key] = masked
        changed = true
      }
    }
    return changed ? (out as T) : call
  })
}

/** 仓储层额外按凭据掩码的键名（不依赖 packages 的默认词表）：pin/otp 类字段即使未在 secretFieldPaths 声明也掩码。 */
const DEFAULT_SECRET_KEY_HINTS = ['pin', 'pinField', 'otp', 'oneTimePassword', 'passcode', 'verificationCode', 'smsCode', 'totp', 'mfaCode'] as const

/** 规范化 secretFieldPaths：去重、去首尾空白，点分路径每段非空（顶层名与点分路径都支持）。 */
export function normalizeSecretPaths(paths: unknown): string[] {
  if (paths === undefined) return []
  if (!Array.isArray(paths)) throw new RuntimeStoreError('invalid_input', 'secretFieldPaths must be an array of non-empty strings')
  const out: string[] = []
  for (const raw of paths) {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new RuntimeStoreError('invalid_input', 'secretFieldPaths must be an array of non-empty strings')
    }
    const path = raw.trim()
    if (path.split('.').some((segment) => segment.length === 0)) {
      throw new RuntimeStoreError('invalid_input', 'secretFieldPaths entries must be dot-separated non-empty segments')
    }
    if (!out.includes(path)) out.push(path)
  }
  return out
}

/** 解析库内 secret_fields 列（规范化路径清单；损坏值按空清单处理，绝不把清单当值输出）。 */
export function parseSecretFields(text: string | null | undefined): string[] {
  if (text === null || text === undefined) return []
  try {
    return normalizeSecretPaths(JSON.parse(text) as unknown)
  } catch {
    return []
  }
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

/** 规范化（键按字典序）JSON 序列化：用于幂等请求体摘要，键顺序不同视为同一请求体。 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'bigint') return JSON.stringify(value.toString())
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return 'null'
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined && typeof record[key] !== 'function' && typeof record[key] !== 'symbol')
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function requestBodyDigest(inputVersion: number, values: Record<string, unknown>): string {
  return sha256Hex(canonicalJson({ inputVersion, values }))
}

/** 递归拒绝硬禁止键（proof / confirmationSecret / authorization 类）；键名大小写不敏感。 */
export function assertNoForbiddenKeys(value: unknown, path = '$'): void {
  const lowered = new Set(HARD_FORBIDDEN_KEYS.map((key) => key.toLowerCase()))
  const visit = (node: unknown, at: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${at}[${index}]`))
      return
    }
    if (typeof node !== 'object' || node === null) return
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (lowered.has(key.toLowerCase())) {
        throw new RuntimeStoreError('invalid_input', `forbidden field is not storable: ${at}.${key}`)
      }
      visit(child, `${at}.${key}`)
    }
  }
  visit(value, path)
}

// ---------------------------------------------------------------------------
// 等待表单：schema 结构子集白名单（C5）
// ---------------------------------------------------------------------------

// 与 spec InputSchemaFieldView 同一顺序，保证 wait.form 与 N14 的规范化 JSON 一致。
const FIELD_SCHEMA_KEYS = ['type', 'title', 'description', 'enum', 'enumLabels', 'default', 'items', 'properties', 'required', 'additionalProperties'] as const

const FORM_SCHEMA_MAX_BYTES = 6 * 1024
const FORM_TITLE_MAX_CHARS = 8
const FORM_DESCRIPTION_MAX_CHARS = 120

const ROOT_SCHEMA_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties'])
const FIELD_SCHEMA_KEY_SET = new Set<string>(FIELD_SCHEMA_KEYS)
const FORBIDDEN_ENUM_LABEL_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** B-12：标签禁止控制/换行/双向/零宽/软连字符/变体选择符/标签区码点。 */
function isForbiddenEnumLabelCodePoint(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xad ||
    code === 0x61c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xe0000 && code <= 0xe007f)
  )
}

function isValidEnumLabelText(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.trim().length === 0) return false
  const points = Array.from(value)
  if (points.length > INPUT_SCHEMA_ENUM_LABEL_MAX_CHARS) return false
  for (const point of points) {
    if (isForbiddenEnumLabelCodePoint(point.codePointAt(0) ?? 0)) return false
  }
  return true
}

/**
 * B-12 单源清洗：键只取 enum 内的有限标量规范字符串；值必须是合法文本，先校验原文再脱敏；
 * 结果用无原型对象冻结保存，非法键值逐项丢弃且绝不抛错。
 */
function buildSafeEnumLabels(
  rawLabels: unknown,
  enumValues: readonly unknown[] | undefined,
  redactLabel: ((label: string) => string) | undefined
): Readonly<Record<string, string>> | undefined {
  if (enumValues === undefined || typeof rawLabels !== 'object' || rawLabels === null || Array.isArray(rawLabels)) {
    return undefined
  }
  const labels: Record<string, string> = Object.create(null) as Record<string, string>
  const seen = new Set<string>()
  let count = 0
  for (const value of enumValues) {
    const kind = typeof value
    if (kind !== 'string' && kind !== 'number' && kind !== 'boolean') continue
    if (kind === 'number' && !Number.isFinite(value)) continue
    const canonical = String(value)
    if (seen.has(canonical)) continue
    seen.add(canonical)
    if (FORBIDDEN_ENUM_LABEL_KEYS.has(canonical)) continue
    const descriptor = Object.getOwnPropertyDescriptor(rawLabels as object, canonical)
    if (descriptor === undefined || !('value' in descriptor)) continue
    const rawLabel = descriptor.value
    if (!isValidEnumLabelText(rawLabel)) continue
    let label = rawLabel
    if (redactLabel !== undefined) {
      label = redactLabel(rawLabel)
      if (!isValidEnumLabelText(label)) continue
    }
    Object.defineProperty(labels, canonical, { value: label, enumerable: true, writable: false, configurable: false })
    count += 1
  }
  if (count === 0) return undefined
  return Object.freeze(labels)
}

/** 安全投影结果内部类型：只用于清洗/预算阶段，字段保持可写以便整块丢弃 enumLabels。 */
type MutableSchemaField = Record<string, unknown>

function collectSchemaNodes(root: unknown, out: MutableSchemaField[] = []): MutableSchemaField[] {
  if (!isPlainObject(root)) return out
  out.push(root)
  collectSchemaNodes(root.items, out)
  if (isPlainObject(root.properties)) {
    for (const child of Object.values(root.properties)) collectSchemaNodes(child, out)
  }
  return out
}

function collectMutableSchemaFields(view: Record<string, unknown>): MutableSchemaField[] {
  const fields: MutableSchemaField[] = []
  if (isPlainObject(view.properties)) {
    for (const child of Object.values(view.properties)) collectSchemaNodes(child, fields)
  }
  return fields
}

/**
 * B-12 公开输入 schema 投影：N14 与 wait.form 共用。
 * 先走 spec projectInputSchema（白名单/裁剪/6KiB），再在 server 侧复核标签（空/全空白标签等）与字段白名单；
 * 若复核后仍超预算，逆序整块丢弃 enumLabels，绝不截断 enum/required。非法键值逐项丢弃不抛错。
 */
export function projectPublicInputSchema(raw: unknown): {
  readonly schema: Record<string, unknown>
  readonly bytes: number
  readonly truncated: boolean
} {
  let view: Record<string, unknown>
  let truncated: boolean
  try {
    const projection = projectInputSchema(isPlainObject(raw) ? raw : {})
    view = projection.view as unknown as Record<string, unknown>
    truncated = projection.truncated
  } catch {
    view = {}
    truncated = true
  }
  let changed = false
  for (const key of Object.keys(view)) {
    if (!ROOT_SCHEMA_KEYS.has(key)) {
      delete view[key]
      changed = true
    }
  }
  for (const field of collectMutableSchemaFields(view)) {
    for (const key of Object.keys(field)) {
      if (!FIELD_SCHEMA_KEY_SET.has(key)) {
        delete field[key]
        changed = true
      }
    }
    if (Object.prototype.hasOwnProperty.call(field, 'enumLabels')) {
      const labels = buildSafeEnumLabels(field.enumLabels, Array.isArray(field.enum) ? field.enum : undefined, undefined)
      if (labels === undefined) {
        delete field.enumLabels
        changed = true
      } else {
        field.enumLabels = labels
      }
    }
  }
  let bytes = utf8ByteLength(JSON.stringify(view))
  if (bytes > INPUT_SCHEMA_MAX_BYTES) {
    for (const field of collectMutableSchemaFields(view).reverse()) {
      if (!Object.prototype.hasOwnProperty.call(field, 'enumLabels')) continue
      delete field.enumLabels
      changed = true
      bytes = utf8ByteLength(JSON.stringify(view))
      if (bytes <= INPUT_SCHEMA_MAX_BYTES) break
    }
  }
  return { schema: view, bytes, truncated: truncated || changed || bytes > INPUT_SCHEMA_MAX_BYTES }
}

function clipCodePoints(text: string, max: number): string {
  const points = Array.from(text)
  return points.length <= max ? text : points.slice(0, max).join('')
}

function sanitizeFieldSchemaValue(raw: unknown, options: RedactionMaskOptions | undefined, depth: number): Record<string, unknown> {
  if (!isPlainObject(raw)) throw new RuntimeStoreError('invalid_input', 'wait form field schema must be a plain object')
  if (depth > 6) throw new RuntimeStoreError('invalid_input', 'wait form field schema is too deep')
  const out: Record<string, unknown> = {}
  for (const key of FIELD_SCHEMA_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue
    const value = raw[key]
    if (value === undefined) continue
    switch (key) {
      case 'type': {
        // schema 类型是结构枚举，不做字面量掩码（避免 secret 恰为 'string' 时改写为 '***'）。
        if (typeof value === 'string') out.type = value
        break
      }
      case 'title': {
        // 先对完整自由文本脱敏再裁剪，避免长 secret 跨裁剪边界时泄漏前缀。
        if (typeof value === 'string') out.title = clipCodePoints(redactText(value, options), FORM_TITLE_MAX_CHARS)
        break
      }
      case 'description': {
        if (typeof value === 'string') out.description = clipCodePoints(redactText(value, options), FORM_DESCRIPTION_MAX_CHARS)
        break
      }
      case 'enum': {
        if (Array.isArray(value)) {
          out.enum = value
            .filter((item) => item === null || typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
            .map((item) => (typeof item === 'string' ? redactText(item, options) : item))
        }
        break
      }
      case 'enumLabels': {
        const labels = buildSafeEnumLabels(
          value,
          Array.isArray(out.enum) ? out.enum : undefined,
          options === undefined ? undefined : (label) => redactText(label, options)
        )
        if (labels !== undefined) out.enumLabels = labels
        break
      }
      case 'default': {
        if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          out.default = typeof value === 'string' ? redactText(value, options) : value
        }
        break
      }
      case 'items': {
        out.items = sanitizeFieldSchemaValue(value, options, depth + 1)
        break
      }
      case 'properties': {
        if (isPlainObject(value)) {
          // M1：属性名由资产决定，必须按自有属性安全定义，不能经 `obj[name] = ...` 触发 __proto__ 污染。
          const properties: Record<string, Record<string, unknown>> = Object.create(null) as Record<string, Record<string, unknown>>
          for (const [name, child] of Object.entries(value)) {
            // 属性名是字段结构标识，不改写；其下的自由文本值仍按字段定义脱敏。
            Object.defineProperty(properties, name, {
              value: sanitizeFieldSchemaValue(child, options, depth + 1),
              enumerable: true,
              writable: true,
              configurable: true,
            })
          }
          out.properties = properties
        }
        break
      }
      case 'required': {
        if (Array.isArray(value)) {
          out.required = value.filter((item): item is string => typeof item === 'string')
        }
        break
      }
      case 'additionalProperties': {
        if (typeof value === 'boolean') out.additionalProperties = value
        break
      }
    }
  }
  return out
}

/** 表单结构子集白名单裁剪 + redact + 6KiB 上限（超限先逆序整块丢 enumLabels，仍超限显式失败）。 */
export function sanitizeWaitForm(form: WaitFormInput, options?: RedactionMaskOptions): WaitFormView {
  if (!isPlainObject(form)) throw new RuntimeStoreError('invalid_input', 'wait.form must be an object')
  if (!Array.isArray(form.missing) || !Array.isArray(form.fields)) {
    throw new RuntimeStoreError('invalid_input', 'wait.form.missing and wait.form.fields must be arrays')
  }
  const missing = form.missing.map((item) => redactText(requireNonEmptyString(item, 'wait.form.missing[]'), options))
  const seenPaths = new Set<string>()
  const fields: WaitFormFieldView[] = form.fields.map((field) => {
    if (!isPlainObject(field)) throw new RuntimeStoreError('invalid_input', 'wait.form.fields[] must be objects')
    const path = requireNonEmptyString(field.path, 'wait.form.fields[].path')
    if (seenPaths.has(path)) throw new RuntimeStoreError('invalid_input', `duplicate wait form field path: ${path}`)
    seenPaths.add(path)
    const schema = sanitizeFieldSchemaValue(field.schema, options, 0)
    if (field.label !== undefined && typeof field.label !== 'string') {
      throw new RuntimeStoreError('invalid_input', 'wait.form.fields[].label must be a string')
    }
    return {
      // 字段路径是表单结构标识（与 missing/submit 键对齐），不改写。
      path,
      ...(field.label === undefined ? {} : { label: clipCodePoints(redactText(field.label, options), FORM_LABEL_MAX_CHARS) }),
      required: true as const,
      schema,
      ...(field.secret === true ? { secret: true as const } : {}),
    }
  })
  const view: WaitFormView = { missing, fields }
  let bytes = Buffer.byteLength(JSON.stringify(view), 'utf8')
  if (bytes > FORM_SCHEMA_MAX_BYTES) {
    const nodes: MutableSchemaField[] = []
    for (const field of fields) collectSchemaNodes(field.schema, nodes)
    for (const schema of nodes.reverse()) {
      if (!Object.prototype.hasOwnProperty.call(schema, 'enumLabels')) continue
      delete schema.enumLabels
      bytes = Buffer.byteLength(JSON.stringify(view), 'utf8')
      if (bytes <= FORM_SCHEMA_MAX_BYTES) break
    }
  }
  if (bytes > FORM_SCHEMA_MAX_BYTES) {
    throw new RuntimeStoreError('invalid_input', `wait form exceeds ${FORM_SCHEMA_MAX_BYTES} bytes`)
  }
  return view
}

export const FORM_LABEL_MAX_CHARS = 120

const SENSITIVE_SCHEMA_KEY_HINTS = [
  'password',
  'passwd',
  'pin',
  'pinfeld',
  'otp',
  'passcode',
  'secret',
  'token',
  'credential',
  'apikey',
  'verificationcode',
  'smscode',
  'totp',
  'privatekey',
  'accesstoken',
  'refreshtoken',
] as const

function isSensitiveSchemaName(name: string): boolean {
  const lower = name.toLowerCase()
  return SENSITIVE_SCHEMA_KEY_HINTS.some((hint) => lower === hint || lower.includes(hint))
}

function schemaPropertySecret(name: string, schema: Record<string, unknown>): boolean {
  return isSensitiveSchemaName(name) || schema.secret === true || schema.writeOnly === true || schema.format === 'password' || schema['x-secret'] === true
}

/** 从工具 inputSchema 递归推导 secret 字段路径（secret/writeOnly/format=password 或敏感字段名）。 */
export function deriveSecretFieldPaths(inputSchema: unknown, prefix = ''): string[] {
  const out: string[] = []
  if (!isPlainObject(inputSchema)) return out
  const properties = inputSchema.properties
  if (!isPlainObject(properties)) return out
  for (const [name, rawChild] of Object.entries(properties)) {
    if (!isPlainObject(rawChild)) continue
    const path = prefix.length === 0 ? name : `${prefix}.${name}`
    if (schemaPropertySecret(name, rawChild)) out.push(path)
    if (isPlainObject(rawChild.properties)) out.push(...deriveSecretFieldPaths(rawChild, path))
    if (isPlainObject(rawChild.items)) out.push(...deriveSecretFieldPaths({ properties: rawChild.items.properties }, path))
  }
  return [...new Set(out)]
}

function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

function cloneJsonValue(value: unknown): unknown {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value)) as unknown
}

function setDottedValue(target: Record<string, unknown>, dotted: string, value: unknown): void {
  const segments = dotted.split('.')
  let cursor = target
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index] as string
    const existing = Object.prototype.hasOwnProperty.call(cursor, segment) ? cursor[segment] : undefined
    if (!isPlainObject(existing)) {
      const child: Record<string, unknown> = {}
      defineOwn(cursor, segment, child)
      cursor = child
    } else {
      cursor = existing
    }
  }
  defineOwn(cursor, segments[segments.length - 1] as string, value)
}

/**
 * B3：把补参 values 合并进持久执行参数（返回新对象，不修改入参）。
 * 键必须在调用方完成白名单校验；点分键按嵌套路径写入，且在顶层已有同名键时覆盖该顶层键。
 */
export function mergeOperationArgs(base: Readonly<Record<string, unknown>>, values: Readonly<Record<string, unknown>>): Record<string, unknown> {
  assertNoForbiddenKeys(values, 'values')
  const baseCopy = cloneJsonValue(base)
  const merged: Record<string, unknown> = isPlainObject(baseCopy) ? (baseCopy as Record<string, unknown>) : {}
  for (const [key, rawValue] of Object.entries(values)) {
    const value = cloneJsonValue(rawValue)
    if (key.includes('.') && !Object.prototype.hasOwnProperty.call(merged, key)) setDottedValue(merged, key, value)
    else defineOwn(merged, key, value)
  }
  return merged
}

// ---------------------------------------------------------------------------
// 审计 details 键白名单
// ---------------------------------------------------------------------------

/** details 只接受白名单键的短标量值（字符串经同一 redact 出口并截到 512 字符）。 */
export function sanitizeAuditDetails(details: unknown, options?: RedactionMaskOptions): Record<string, unknown> | undefined {
  if (details === undefined) return undefined
  if (!isPlainObject(details)) throw new RuntimeStoreError('invalid_audit_details', 'audit details must be a plain object')
  const allowed = new Set<string>(AUDIT_DETAILS_ALLOWED_KEYS)
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(details)) {
    if (!allowed.has(key)) throw new RuntimeStoreError('invalid_audit_details', `audit details key is not allowed: ${key}`)
    if (value === undefined) continue
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      out[key] = value
    } else if (typeof value === 'string') {
      out[key] = clipCodePoints(redactText(value, options), AUDIT_DETAILS_MAX_VALUE_CHARS)
    } else if (
      Array.isArray(value) &&
      value.length <= 32 &&
      value.every((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
    ) {
      out[key] = value.map((item) => (typeof item === 'string' ? clipCodePoints(redactText(item, options), AUDIT_DETAILS_MAX_VALUE_CHARS) : item))
    } else {
      throw new RuntimeStoreError('invalid_audit_details', `audit details.${key} must be a short scalar or string list`)
    }
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/** 展示用 argsSummary 派生：先拒硬禁止键，再无截断脱敏（≤8KiB，超限包装 truncated）。 */
export function deriveArgsSummary(args: Readonly<Record<string, unknown>>, options?: RedactionMaskOptions): Record<string, unknown> {
  assertNoForbiddenKeys(args, 'args')
  return redactArgumentsSafe(args, options)
}

export function parseJsonColumn<T>(text: string | null | undefined): T | undefined {
  if (text === null || text === undefined) return undefined
  return JSON.parse(text) as T
}
