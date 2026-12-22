import { Buffer } from 'node:buffer'
import { types as utilTypes } from 'node:util'

import { redact, type RedactionMaskOptions } from '../redact.js'
import { isSensitiveKey } from '../internal/redact-key.js'
import {
  MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS,
  SessionEntryError,
  TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES,
  type ToolUserSuppliedInputField,
  type ToolUserSuppliedInputs,
} from './types.js'

const MASK = '***'
const MAX_DEPTH = 32
const MAX_NODES = 4096
const NORMAL_KEYS = ['via', 'inputVersion', 'fields', 'truncated'] as const
const SKELETON_KEYS = ['via', 'inputVersion', 'fields', 'truncated', 'fieldsComplete', 'fieldPathsTruncated', 'omittedFieldCount'] as const
const RESERVED_JSON_CHAR = /[\u007F-\u009F\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g
const DEFAULT_EXACT_SENSITIVE_KEYS = new Set([
  'pin',
  'pinfield',
  'otp',
  'onetimepassword',
  'passcode',
  'verificationcode',
  'smscode',
  'totp',
  'mfacode',
  'bearer',
  'proof',
  'accesskey',
])

function normalizeKeySegment(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, '')
}

/** Receipt-specific key rule: shared redact words/pairs/veto plus the frozen exact default hints. */
function isSensitiveReceiptKey(key: string): boolean {
  return isSensitiveKey(key) || DEFAULT_EXACT_SENSITIVE_KEYS.has(normalizeKeySegment(key))
}

function isSensitiveReceiptPath(path: string): boolean {
  if (isSensitiveKey(path)) return true
  return path.split('.').some((segment) => segment.length > 0 && isSensitiveReceiptKey(segment))
}

function invalid(): SessionEntryError {
  return new SessionEntryError('invalid_entry', 'tool_result.userSuppliedInputs is invalid')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (utilTypes.isProxy(value)) return false
  let proto: object | null
  try {
    proto = Object.getPrototypeOf(value) as object | null
  } catch {
    throw invalid()
  }
  return proto === Object.prototype || proto === null
}

function defineData(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

function readDataEntries(value: unknown, maxKeys: number): Array<[string, unknown]> {
  if (utilTypes.isProxy(value)) throw invalid()
  if (!isPlainRecord(value)) throw invalid()
  const entries: Array<[string, unknown]> = []
  try {
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue
      // Count before reading the descriptor/value: wide objects are cut off before O(n) traversal continues.
      if (entries.length >= maxKeys) throw invalid()
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (
        descriptor === undefined ||
        descriptor.enumerable !== true ||
        !('value' in descriptor) ||
        descriptor.get !== undefined ||
        descriptor.set !== undefined
      ) {
        throw invalid()
      }
      entries.push([key, descriptor.value])
    }
  } catch (error) {
    if (error instanceof SessionEntryError) throw error
    throw invalid()
  }
  return entries
}

function readArrayValues(value: unknown, maxLength: number): unknown[] {
  if (utilTypes.isProxy(value)) throw invalid()
  if (!Array.isArray(value)) throw invalid()
  let length: number
  try {
    length = value.length
  } catch {
    throw invalid()
  }
  // length is O(1): reject oversized/dense arrays before touching any index descriptor.
  if (!Number.isSafeInteger(length) || length < 0 || length > maxLength) throw invalid()
  const out: unknown[] = []
  for (let index = 0; index < length; index += 1) {
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    } catch {
      throw invalid()
    }
    if (
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !('value' in descriptor) ||
      descriptor.get !== undefined ||
      descriptor.set !== undefined
    ) {
      throw invalid()
    }
    out.push(descriptor.value)
  }
  return out
}

interface JsonCloneState {
  nodes: number
  readonly seen: WeakSet<object>
}

function cloneJsonValue(value: unknown, state: JsonCloneState, depth: number): unknown {
  state.nodes += 1
  if (state.nodes > MAX_NODES || depth > MAX_DEPTH) throw invalid()
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') {
    if (!Number.isFinite(value)) throw invalid()
    return value
  }
  if (type !== 'object') throw invalid()
  const object = value as object
  if (utilTypes.isProxy(object)) throw invalid()
  if (state.seen.has(object)) throw invalid()
  state.seen.add(object)
  try {
    if (Array.isArray(object)) {
      const remaining = MAX_NODES - state.nodes
      if (remaining < 0) throw invalid()
      const values = readArrayValues(object, remaining)
      return values.map((item) => cloneJsonValue(item, state, depth + 1))
    }
    const remaining = MAX_NODES - state.nodes
    if (remaining < 0) throw invalid()
    const entries = readDataEntries(object, remaining)
    const out: Record<string, unknown> = {}
    for (const [key, child] of entries) defineData(out, key, cloneJsonValue(child, state, depth + 1))
    return out
  } finally {
    state.seen.delete(object)
  }
}

function redactString(text: string, options?: RedactionMaskOptions): string {
  const result = redact(text, { ...options, maxBytes: Number.MAX_SAFE_INTEGER })
  if (typeof result.value !== 'string') throw invalid()
  return result.value
}

function secretKeySet(options?: RedactionMaskOptions): Set<string> {
  return new Set((options?.secretKeys ?? []).filter((key) => key.length > 0).map((key) => key.toLowerCase()))
}

function isSensitivePath(path: string, secretKeys: ReadonlySet<string>): boolean {
  if (isSensitiveReceiptPath(path)) return true
  if (secretKeys.has(path.toLowerCase())) return true
  const segments = path
    .split(/[.[\]]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.toLowerCase())
  return segments.some((segment) => secretKeys.has(segment))
}

function redactJsonValue(value: unknown, options: RedactionMaskOptions | undefined, secretKeys: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return redactString(value, options)
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, options, secretKeys))
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveReceiptKey(key) || secretKeys.has(key.toLowerCase())) defineData(out, key, MASK)
    else defineData(out, key, redactJsonValue(child, options, secretKeys))
  }
  return out
}

/** 单行、无未转义控制/U+2028/U+2029/bidi/零宽字符的规范 JSON。 */
function canonicalJsonStringify(value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined) throw invalid()
  return text.replace(RESERVED_JSON_CHAR, (char) => `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`)
}

function maskedField(path: string): ToolUserSuppliedInputField {
  return { path, masked: true, value: MASK }
}

function serializableUserSuppliedInputs(input: ToolUserSuppliedInputs): Record<string, unknown> {
  const fields = input.fields.map((field) => {
    const shouldMask = ('masked' in field && field.masked === true) || field.value === MASK || isSensitiveReceiptPath(field.path)
    return shouldMask ? { path: field.path, masked: true as const, value: MASK } : { path: field.path, value: field.value }
  })
  const skeletonKeysPresent = input.fieldsComplete !== undefined || input.fieldPathsTruncated !== undefined || input.omittedFieldCount !== undefined
  if (!skeletonKeysPresent) {
    return { via: input.via, inputVersion: input.inputVersion, fields, truncated: input.truncated }
  }
  if (
    input.fieldsComplete !== false ||
    input.fieldPathsTruncated !== true ||
    typeof input.omittedFieldCount !== 'number' ||
    !Number.isSafeInteger(input.omittedFieldCount) ||
    input.omittedFieldCount < 1 ||
    input.omittedFieldCount > MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS
  ) {
    throw invalid()
  }
  return {
    via: input.via,
    inputVersion: input.inputVersion,
    fields,
    truncated: input.truncated,
    fieldsComplete: false,
    fieldPathsTruncated: true,
    omittedFieldCount: input.omittedFieldCount,
  }
}

/** 规范序列化 userSuppliedInputs（不含 receipt envelope）；用于 4096 UTF-8 字节预算与字节级对照。 */
function serializeNormalizedUserSuppliedInputs(input: ToolUserSuppliedInputs): string {
  return canonicalJsonStringify(serializableUserSuppliedInputs(input))
}

/** 公共 serializer 也必须先走同一 normalize/已验证脱敏防线，避免直接调用方保留 plain exact-sensitive 值。 */
export function serializeToolUserSuppliedInputs(input: ToolUserSuppliedInputs): string {
  return serializeNormalizedUserSuppliedInputs(normalizeToolUserSuppliedInputs(input))
}

/** 内含一次投影 receipt JSON 的固定顶层 key 顺序。 */
export function serializeToolExecutionReceipt(
  toolCallId: string,
  userSuppliedInputs: ToolUserSuppliedInputs,
  result: { readonly status: string; readonly isError: boolean; readonly truncated: boolean }
): string {
  return canonicalJsonStringify({
    toolCallId,
    userSuppliedInputs: serializableUserSuppliedInputs(userSuppliedInputs),
    result: { status: result.status, isError: result.isError, truncated: result.truncated },
  })
}

/**
 * 严格校验并归一化 userSuppliedInputs：
 * - 只接受固定 key 顺序的普通/预览（4 键）或极端 skeleton（7 键）；
 * - 字段仅普通 {path,value} 或敏感 {path,masked:true,value:"***"} 两态，普通 "***" 归一为 masked；
 * - JSON-safe、有界克隆/计数、危险 path 仅作字符串数据；敏感键/敏感 path/字符串模式递归脱敏；
 * - 最终序列化 ≤4096 UTF-8；任何非法均抛静态 SessionEntryError，不含 raw。
 */
export function normalizeToolUserSuppliedInputs(input: unknown, options?: RedactionMaskOptions): ToolUserSuppliedInputs {
  try {
    const entries = readDataEntries(input, SKELETON_KEYS.length)
    const keys = entries.map(([key]) => key)
    const isSkeleton = keys.length === SKELETON_KEYS.length && SKELETON_KEYS.every((key, index) => keys[index] === key)
    const isNormal = keys.length === NORMAL_KEYS.length && NORMAL_KEYS.every((key, index) => keys[index] === key)
    if (!isSkeleton && !isNormal) throw invalid()
    const values = new Map(entries)
    const via = values.get('via')
    const inputVersion = values.get('inputVersion')
    const fieldsRaw = values.get('fields')
    const truncated = values.get('truncated')
    if (via !== 'lodestar_wait_form') throw invalid()
    if (typeof inputVersion !== 'number' || !Number.isSafeInteger(inputVersion) || inputVersion < 1) throw invalid()
    if (typeof truncated !== 'boolean') throw invalid()

    let omittedFieldCount: number | undefined
    if (isSkeleton) {
      if (truncated !== true) throw invalid()
      if (values.get('fieldsComplete') !== false) throw invalid()
      if (values.get('fieldPathsTruncated') !== true) throw invalid()
      const omitted = values.get('omittedFieldCount')
      if (typeof omitted !== 'number' || !Number.isSafeInteger(omitted) || omitted < 1 || omitted > MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS) {
        throw invalid()
      }
      omittedFieldCount = omitted
    }

    const rawFields = readArrayValues(fieldsRaw, isSkeleton ? 0 : MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS)
    if (isSkeleton) {
      if (rawFields.length !== 0) throw invalid()
    } else if (rawFields.length === 0 || rawFields.length > MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS) {
      throw invalid()
    }

    const secretKeys = secretKeySet(options)
    const fields: ToolUserSuppliedInputField[] = []
    const seenPaths = new Set<string>()
    const state: JsonCloneState = { nodes: 0, seen: new WeakSet() }
    for (const rawField of rawFields) {
      const fieldEntries = readDataEntries(rawField, 3)
      const fieldKeys = fieldEntries.map(([key]) => key)
      const isMasked = fieldKeys.length === 3 && fieldKeys[0] === 'path' && fieldKeys[1] === 'masked' && fieldKeys[2] === 'value'
      const isPlain = fieldKeys.length === 2 && fieldKeys[0] === 'path' && fieldKeys[1] === 'value'
      if (!isMasked && !isPlain) throw invalid()
      const fieldValues = new Map(fieldEntries)
      const path = fieldValues.get('path')
      if (typeof path !== 'string' || path.length === 0) throw invalid()
      if (seenPaths.has(path)) throw invalid()
      seenPaths.add(path)
      if (isMasked) {
        if (fieldValues.get('masked') !== true || fieldValues.get('value') !== MASK) throw invalid()
        fields.push(maskedField(path))
        continue
      }
      const rawValue = fieldValues.get('value')
      const clonedValue = cloneJsonValue(rawValue, state, 0)
      const redactedValue = redactJsonValue(clonedValue, options, secretKeys)
      if (isSensitivePath(path, secretKeys) || redactedValue === MASK) {
        fields.push(maskedField(path))
      } else {
        fields.push({ path, value: redactedValue })
      }
    }

    const normalized: ToolUserSuppliedInputs = isSkeleton
      ? {
          via: 'lodestar_wait_form',
          inputVersion,
          fields: [],
          truncated: true,
          fieldsComplete: false,
          fieldPathsTruncated: true,
          omittedFieldCount: omittedFieldCount as number,
        }
      : {
          via: 'lodestar_wait_form',
          inputVersion,
          fields,
          truncated,
        }
    if (Buffer.byteLength(serializeNormalizedUserSuppliedInputs(normalized), 'utf8') > TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES) {
      throw invalid()
    }
    return normalized
  } catch (error) {
    if (error instanceof SessionEntryError) throw error
    throw invalid()
  }
}
