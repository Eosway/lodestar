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
