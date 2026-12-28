import { INPUT_SCHEMA_ENUM_LABEL_MAX_CHARS, INPUT_SCHEMA_MAX_BYTES, projectInputSchema } from '@eosway/lodestar-spec'

import { isPlainObject, utf8ByteLength } from './json.js'

// ---------------------------------------------------------------------------
// 等待表单：schema 结构子集白名单（C5）
// ---------------------------------------------------------------------------

// 与 spec InputSchemaFieldView 同一顺序，保证 wait.form 与 N14 的规范化 JSON 一致。
const FIELD_SCHEMA_KEYS = ['type', 'title', 'description', 'enum', 'enumLabels', 'default', 'items', 'properties', 'required', 'additionalProperties'] as const
export { FIELD_SCHEMA_KEYS }

export const FORM_SCHEMA_MAX_BYTES = 6 * 1024
export const FORM_TITLE_MAX_CHARS = 8
export const FORM_DESCRIPTION_MAX_CHARS = 120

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
export function buildSafeEnumLabels(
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
export type MutableSchemaField = Record<string, unknown>

export function collectSchemaNodes(root: unknown, out: MutableSchemaField[] = []): MutableSchemaField[] {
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

/** P02-50 B2 新投影 Wait 敏感守卫：覆盖通用敏感键名、归一化键名与声明敏感标记。 */
const PROJECTED_SENSITIVE_KEY_HINTS = [...SENSITIVE_SCHEMA_KEY_HINTS, 'authorization', 'cookie', 'credential'] as const

/** 新投影 Wait 允许确认安全的最小 schema 关键字集合；其余（引用/组合/动态成员等）一律在新 Wait 分支失败关闭。 */
const PROJECTED_SAFE_SCHEMA_KEYS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'title',
  'description',
  'default',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'secret',
  'writeOnly',
  'x-secret',
  'enumLabels',
  'minItems',
  'maxItems',
  'uniqueItems',
  'deprecated',
  'examples',
])

const PROJECTED_SCALAR_TYPES = new Set(['string', 'integer', 'number', 'boolean'])

function normalizeProjectedKey(name: string): string {
  return name.replace(/[^a-z0-9]/gi, '').toLowerCase()
}

const PROJECTED_SHORT_KEY_HINTS = new Set(['pin', 'otp', 'totp'])

function projectedKeyTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .split(' ')
    .filter((token) => token.length > 0)
    .map((token) => token.toLowerCase())
}

/**
 * 新投影敏感键判定：命中完整归一化键名，或命中按分隔符/骆驼峰切出的独立词（长敏感词允许作为词内子串）。
 * 短词（pin/otp/totp）仅匹配独立词或附数字的词，避免 shipping/mapping 这类单词内含 `pin` 的误判。
 */
function isSensitiveProjectedKey(name: string): boolean {
  const normalized = normalizeProjectedKey(name)
  if (PROJECTED_SENSITIVE_KEY_HINTS.some((hint) => normalized === hint || (hint.length >= 5 && normalized.includes(hint)))) return true
  for (const token of projectedKeyTokens(name)) {
    for (const hint of PROJECTED_SENSITIVE_KEY_HINTS) {
      if (token === hint) return true
      if (hint.length >= 5 && token.includes(hint)) return true
      if (PROJECTED_SHORT_KEY_HINTS.has(hint) && token.replace(/[0-9]+/g, '') === hint) return true
    }
  }
  return false
}

function projectedPropertyMarkedSecret(name: string, schema: Record<string, unknown>): boolean {
  return isSensitiveProjectedKey(name) || schema.secret === true || schema.writeOnly === true || schema.format === 'password' || schema['x-secret'] === true
}

function credentialLikeValue(value: string): boolean {
  return /^(sk-|Bearer\s)/i.test(value) || /^[A-Za-z0-9+/=]{64,}$/.test(value)
}

function safeProjectedSchemaShape(schema: unknown): schema is Record<string, unknown> {
  if (!isPlainObject(schema)) return false
  for (const key of Object.keys(schema)) if (!PROJECTED_SAFE_SCHEMA_KEYS.has(key)) return false
  if (
    schema.type !== undefined &&
    (typeof schema.type !== 'string' || !['string', 'integer', 'number', 'boolean', 'object', 'array', 'null'].includes(schema.type))
  ) {
    return false
  }
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) return false
    for (const child of Object.values(schema.properties)) if (!safeProjectedSchemaShape(child)) return false
  }
  if (schema.items !== undefined) {
    if (!isPlainObject(schema.items)) return false
    if (!safeProjectedSchemaShape(schema.items)) return false
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') return false
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((entry) => typeof entry !== 'string'))) return false
  return true
}

function projectedArgsSafe(value: unknown, schema: Record<string, unknown> | undefined, depth: number): boolean {
  if (depth > 32) return false
  if (typeof value === 'string') return !credentialLikeValue(value)
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'boolean' || value === null) return true
  if (Array.isArray(value)) {
    const items = schema?.items
    if (!isPlainObject(items)) return false
    if (items.secret === true || items.writeOnly === true || items.format === 'password' || items['x-secret'] === true) return false
    return value.every((entry) => projectedArgsSafe(entry, items, depth + 1))
  }
  if (isPlainObject(value)) {
    if (schema === undefined) return false
    const properties = isPlainObject(schema.properties) ? (schema.properties as Record<string, unknown>) : undefined
    for (const [key, nested] of Object.entries(value)) {
      if (isSensitiveProjectedKey(key)) return false
      const child = properties !== undefined && Object.prototype.hasOwnProperty.call(properties, key) ? properties[key] : undefined
      if (!isPlainObject(child)) return false
      if (projectedPropertyMarkedSecret(key, child)) return false
      if (!projectedArgsSafe(nested, child, depth + 1)) return false
    }
    return true
  }
  return false
}

/**
 * P02-50 B2 新投影 wait 专用敏感守卫。`pending` 为待填顶层字段；`args` 为已提供业务参数（不含内部 _action/_target）。
 * 覆盖待填与已提供值的声明敏感路径、归一化敏感键、嵌套对象/数组及凭据样式值；
 * 仅当 schema 属于可确认安全的最小结构子集且现有参数均可证明安全时返回 true，否则失败关闭。
 * 不用于完整参数直接 proposal 或旧 fields:[] 分支。
 */
export function projectedWaitInputSafe(inputSchema: unknown, args: Readonly<Record<string, unknown>>, pending: readonly string[] = []): boolean {
  if (!isPlainObject(inputSchema)) return false
  if (!safeProjectedSchemaShape(inputSchema)) return false
  const properties = inputSchema.properties
  if (!isPlainObject(properties)) return false
  for (const name of pending) {
    if (typeof name !== 'string' || name.length === 0 || name.includes('.')) return false
    if (isSensitiveProjectedKey(name)) return false
    const child = properties[name]
    if (!isPlainObject(child)) return false
    if (projectedPropertyMarkedSecret(name, child)) return false
    if (typeof child.type !== 'string' || !PROJECTED_SCALAR_TYPES.has(child.type)) return false
  }
  if (!isPlainObject(args)) return false
  return projectedArgsSafe(args, inputSchema, 0)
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
