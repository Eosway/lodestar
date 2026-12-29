import { Buffer } from 'node:buffer'

import {
  MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS,
  TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES,
  serializeToolUserSuppliedInputs,
  type ToolUserSuppliedInputField,
  type ToolUserSuppliedInputs,
} from '@eosway/lodestar-runtime'

import { composeRedaction, isPlainObject, redactText } from './helpers.js'

/** Server-side bounded formatter for host execution receipts (single tool_result, no post-result user echo). */
export const TOOL_RECEIPT_PREVIEW_MARKER = '…[truncated]'

const MAX_FIELD_DEPTH = 32
const MAX_SCAN_NODES = 4096
const PREVIEW_MARKER = TOOL_RECEIPT_PREVIEW_MARKER
const STATIC_REDACTION = composeRedaction()

/**
 * Key-word rules synchronized with packages/lodestar-runtime/src/redact.ts `isSensitiveKey`.
 * Runtime owns the canonical redaction; this server formatter must not drift into a separate weaker list.
 * Keep the splitter/word/pair/quantifier/Chinese-part rules identical (copy is intentional: runtime is outside
 * the v43 server write boundary; tests compare formatter behavior against runtime `redactValue` on the key matrix).
 */
const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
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

const SENSITIVE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['api', 'key'],
  ['private', 'key'],
]

const SENSITIVE_CHINESE_PARTS = ['密码', '口令', '密钥', '秘钥', '私钥', '凭据', '凭证', '令牌']

/** Quantifier veto has whole-key priority (same as runtime): `tokenCount`/`maxTokens` are not credentials. */
const QUANTIFIER_WORDS: ReadonlySet<string> = new Set(['max', 'min', 'count', 'total', 'length', 'size', 'limit', 'usage', 'num', 'number'])

/** Extra default key names used by composeRedaction's pin/otp hints + proof/bearer/accessKey hints (normalized exact). */
const DEFAULT_EXACT_SENSITIVE_KEYS: ReadonlySet<string> = new Set([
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

export interface ToolReceiptInputSubmission {
  readonly inputVersion: number
  readonly valuesRedacted: unknown
}

export interface ToolReceiptInputOperation {
  readonly operationId: string
  readonly inputVersion: number
  readonly secretFieldPaths: readonly string[]
  readonly submissions: readonly ToolReceiptInputSubmission[]
}

interface ToolReceiptFieldWork {
  readonly path: string
  readonly value: unknown
  masked: boolean
  forcePreview: boolean
  complete?: boolean
  segmentLength?: number
  display?: string
}

class BoundExceeded extends Error {}

function invalidInput(): Error {
  return new Error('wait-form receipt input is invalid')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && isPlainObject(value)
}

function normalizeKeySegment(segment: string): string {
  return segment.toLowerCase().replace(/[_\-\s]/g, '')
}

/** Same split rules as runtime redact.ts splitKey: separators, then camelCase boundaries, lowercase. */
function splitEchoKey(key: string): string[] {
  return key
    .split(/[_\-.\s]+/)
    .flatMap((segment) => segment.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase())
}

/**
 * Static key sensitivity used for wait-form echo field paths/object keys. It follows runtime isSensitiveKey's
 * word/pair split + quantifier veto, plus the default exact key hints used by composeRedaction (pin/otp/proof/etc).
 * `secret_fields` metadata paths remain the primary/explicit defense and are checked before this static rule.
 */
export function isSensitiveToolReceiptKey(key: string): boolean {
  const words = splitEchoKey(key)
  if (words.some((word) => QUANTIFIER_WORDS.has(word))) return false
  if (DEFAULT_EXACT_SENSITIVE_KEYS.has(normalizeKeySegment(key))) return true
  if (SENSITIVE_CHINESE_PARTS.some((part) => key.includes(part))) return true
  if (words.some((word) => SENSITIVE_WORDS.has(word))) return true
  return words.some((word, index) => {
    const pair = SENSITIVE_PAIRS.find(([first]) => first === word)
    return pair !== undefined && words[index + 1] === pair[1]
  })
}

function normalizePath(path: string): string {
  const segments = path.split('.')
  if (segments.length === 0 || segments.some((segment) => segment.length === 0)) throw invalidInput()
  return segments.map(normalizeKeySegment).join('.')
}

function isSensitivePath(path: string, normalizedSecretPaths: readonly string[]): boolean {
  const normalized = normalizePath(path)
  if (normalizedSecretPaths.some((secretPath) => normalized === secretPath || normalized.startsWith(`${secretPath}.`))) return true
  return path.split('.').some((segment) => isSensitiveToolReceiptKey(segment))
}

function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

function bumpScanNode(state: { nodes: number }, depth: number): void {
  state.nodes += 1
  if (state.nodes > MAX_SCAN_NODES || depth > MAX_FIELD_DEPTH) throw new BoundExceeded()
}

function isOwnEnumerable(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key) && Object.prototype.propertyIsEnumerable.call(record, key)
}

function cloneBoundedJson(value: unknown, state: { nodes: number }, depth = 0): unknown {
  // Count every value type (including primitive/null/empty containers) before cloning/reading it.
  bumpScanNode(state, depth)
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (Array.isArray(value)) {
    const out: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      // Count each array slot before reading it and bound the loop; never materialize/iterate a full huge array.
      bumpScanNode(state, depth + 1)
      const item = value[index]
      out.push(cloneBoundedJson(item, state, depth + 1))
    }
    return out
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    // Use lazy for-in (no Object.keys full key array) and count each own enumerable key before accessing its value.
    for (const key in value) {
      if (!isOwnEnumerable(value, key)) continue
      bumpScanNode(state, depth + 1)
      defineOwn(out, key, cloneBoundedJson(value[key], state, depth + 1))
    }
    return out
  }
  throw invalidInput()
}

function setDottedValue(target: Record<string, unknown>, dotted: string, value: unknown): void {
  const segments = dotted.split('.')
  if (segments.some((segment) => segment.length === 0)) throw invalidInput()
  let cursor = target
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index] as string
    const existing = Object.prototype.hasOwnProperty.call(cursor, segment) ? cursor[segment] : undefined
    if (!isRecord(existing)) {
      const child: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      defineOwn(cursor, segment, child)
      cursor = child
    } else {
      cursor = existing
    }
  }
  defineOwn(cursor, segments[segments.length - 1] as string, value)
}

/** Mirror mergeOperationArgs for redacted user-only values: own keys in insertion order, dotted writes unless own exact key exists. */
function mergeRedactedValues(values: unknown, merged: Record<string, unknown>, state: { nodes: number }): void {
  if (!isRecord(values)) throw invalidInput()
  for (const key in values) {
    if (!isOwnEnumerable(values, key)) continue
    bumpScanNode(state, 0)
    const cloned = cloneBoundedJson(values[key], state)
    if (key.includes('.') && !Object.prototype.hasOwnProperty.call(merged, key)) setDottedValue(merged, key, cloned)
    else defineOwn(merged, key, cloned)
  }
}

function flattenMerged(
  node: Record<string, unknown>,
  prefix: string,
  depth: number,
  state: { nodes: number; fields: Map<string, ToolReceiptFieldWork> }
): void {
  for (const key in node) {
    if (!isOwnEnumerable(node, key)) continue
    const path = prefix.length === 0 ? key : `${prefix}.${key}`
    if (path.split('.').some((segment) => segment.length === 0)) throw invalidInput()
    state.nodes += 1
    if (state.nodes > MAX_SCAN_NODES || depth + 1 > MAX_FIELD_DEPTH) throw new BoundExceeded()
    const value = node[key]
    if (isRecord(value) && hasOwnEnumerableKey(value)) {
      flattenMerged(value, path, depth + 1, state)
      continue
    }
    if (!state.fields.has(path)) {
      if (state.fields.size >= MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS) throw new BoundExceeded()
      state.fields.set(path, { path, value, masked: false, forcePreview: false })
    } else {
      state.fields.set(path, { path, value, masked: false, forcePreview: false })
    }
  }
}

function hasOwnEnumerableKey(record: Record<string, unknown>): boolean {
  for (const key in record) {
    if (isOwnEnumerable(record, key)) return true
  }
  return false
}

function staticRedactionScan(value: unknown, state: { nodes: number; depth: number }): { changed: boolean; limitExceeded: boolean } {
  state.nodes += 1
  if (state.nodes > MAX_SCAN_NODES || state.depth > MAX_FIELD_DEPTH) return { changed: false, limitExceeded: true }
  if (typeof value === 'string') {
    // Values longer than the whole echo budget can only be previewed; avoid unbounded static-regex work on them.
    if (value.length > TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES) return { changed: false, limitExceeded: true }
    return { changed: redactText(value, STATIC_REDACTION) !== value, limitExceeded: false }
  }
  if (typeof value !== 'object' || value === null) return { changed: false, limitExceeded: false }
  if (Array.isArray(value)) {
    state.depth += 1
    try {
      for (let index = 0; index < value.length; index += 1) {
        state.nodes += 1
        if (state.nodes > MAX_SCAN_NODES || state.depth > MAX_FIELD_DEPTH) return { changed: false, limitExceeded: true }
        const nested = staticRedactionScan(value[index], state)
        if (nested.changed || nested.limitExceeded) return nested
      }
      return { changed: false, limitExceeded: false }
    } finally {
      state.depth -= 1
    }
  }
  if (isRecord(value)) {
    state.depth += 1
    try {
      for (const key in value) {
        if (!isOwnEnumerable(value, key)) continue
        state.nodes += 1
        if (state.nodes > MAX_SCAN_NODES || state.depth > MAX_FIELD_DEPTH) return { changed: false, limitExceeded: true }
        if (isSensitiveToolReceiptKey(key)) return { changed: true, limitExceeded: false }
        const nested = staticRedactionScan(value[key], state)
        if (nested.changed || nested.limitExceeded) return nested
      }
      return { changed: false, limitExceeded: false }
    } finally {
      state.depth -= 1
    }
  }
  return { changed: false, limitExceeded: false }
}

function escapeReservedJsonCharacters(json: string): string {
  let out = ''
  for (const char of json) {
    const codePoint = char.codePointAt(0) as number
    const isEscaped =
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      codePoint === 0xad ||
      (codePoint >= 0x200b && codePoint <= 0x200f) ||
      (codePoint >= 0x2028 && codePoint <= 0x202e) ||
      (codePoint >= 0x2060 && codePoint <= 0x206f) ||
      codePoint === 0xfeff
    out += isEscaped ? `\\u${codePoint.toString(16).toUpperCase().padStart(4, '0')}` : char
  }
  return out
}

function takeCodePoints(text: string, maxCodePoints: number): string[] {
  const out: string[] = []
  if (maxCodePoints <= 0) return out
  for (const char of text) {
    out.push(char)
    if (out.length >= maxCodePoints) break
  }
  return out
}

function escapeSegmentLength(value: unknown): number {
  return escapeReservedJsonCharacters(JSON.stringify(value)).length
}

function encodeJsonStringBounded(text: string, maxChars: number): { readonly text: string; readonly complete: boolean } {
  let out = '"'
  if (maxChars < 2) return { text: '', complete: text.length === 0 && maxChars >= 2 }
  for (const char of text) {
    const encoded = JSON.stringify(char)
    const inner = encoded.slice(1, -1)
    if (out.length + inner.length + 1 > maxChars) return { text: out, complete: false }
    out += inner
  }
  if (out.length + 1 > maxChars) return { text: out, complete: false }
  return { text: `${out}"`, complete: true }
}

function serializeBounded(value: unknown, maxChars: number): { readonly text: string; readonly complete: boolean } {
  const state = { nodes: 0, output: '', incomplete: false }

  const remaining = (): number => maxChars - state.output.length

  const appendEncodedString = (text: string): void => {
    const encoded = encodeJsonStringBounded(text, remaining())
    state.output += encoded.text
    if (!encoded.complete) state.incomplete = true
  }

  const walk = (node: unknown, depth: number): void => {
    if (state.incomplete) return
    state.nodes += 1
    if (state.nodes > MAX_SCAN_NODES || depth > MAX_FIELD_DEPTH) {
      state.incomplete = true
      return
    }
    if (typeof node === 'string') {
      appendEncodedString(node)
      return
    }
    if (node === null || typeof node === 'number' || typeof node === 'boolean') {
      const token = JSON.stringify(node)
      if (token === undefined || state.output.length + token.length > maxChars) {
        state.incomplete = true
        return
      }
      state.output += token
      return
    }
    if (Array.isArray(node)) {
      if (state.output.length + 1 > maxChars) {
        state.incomplete = true
        return
      }
      state.output += '['
      for (let index = 0; index < node.length; index += 1) {
        if (index > 0) {
          if (state.output.length + 1 > maxChars) {
            state.incomplete = true
            return
          }
          state.output += ','
        }
        walk(node[index], depth + 1)
        if (state.incomplete) return
      }
      if (state.output.length + 1 > maxChars) {
        state.incomplete = true
        return
      }
      state.output += ']'
      return
    }
    if (isRecord(node)) {
      if (state.output.length + 1 > maxChars) {
        state.incomplete = true
        return
      }
      state.output += '{'
      const keys = Object.keys(node)
      for (let index = 0; index < keys.length; index += 1) {
        if (index > 0) {
          if (state.output.length + 1 > maxChars) {
            state.incomplete = true
            return
          }
          state.output += ','
        }
        const key = keys[index] as string
        const keyEncoded = encodeJsonStringBounded(key, remaining())
        if (state.output.length + keyEncoded.text.length + 1 > maxChars) {
          state.incomplete = true
          return
        }
        state.output += keyEncoded.text
        if (!keyEncoded.complete) {
          state.incomplete = true
          return
        }
        state.output += ':'
        walk(node[key], depth + 1)
        if (state.incomplete) return
      }
      if (state.output.length + 1 > maxChars) {
        state.incomplete = true
        return
      }
      state.output += '}'
      return
    }
    throw invalidInput()
  }

  walk(value, 0)
  return { text: state.output, complete: !state.incomplete }
}

function prepareValueInfo(field: ToolReceiptFieldWork): void {
  if (field.masked) return
  if (field.forcePreview) {
    if (typeof field.value === 'string') {
      field.complete = false
      field.display = field.value
    } else if (typeof field.value === 'object' && field.value !== null) {
      field.complete = false
      field.display = serializeBounded(field.value, TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES).text
    } else {
      field.complete = false
      field.display = JSON.stringify(field.value) ?? ''
    }
    return
  }
  if (typeof field.value === 'string') {
    if (field.value.length > TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES) {
      field.complete = false
      field.display = field.value
      return
    }
    field.complete = true
    field.display = field.value
    field.segmentLength = escapeSegmentLength(field.value)
    return
  }
  if (field.value === null || typeof field.value === 'number' || typeof field.value === 'boolean') {
    field.complete = true
    field.display = JSON.stringify(field.value)
    field.segmentLength = field.display === undefined ? 4 : escapeSegmentLength(field.value)
    return
  }
  if (Array.isArray(field.value) || isRecord(field.value)) {
    const serialized = serializeBounded(field.value, TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES)
    field.display = serialized.text
    if (serialized.complete) {
      field.complete = true
      field.segmentLength = escapeReservedJsonCharacters(serialized.text).length
    } else {
      field.complete = false
    }
    return
  }
  throw invalidInput()
}

function previewValue(field: ToolReceiptFieldWork, cap: number): { readonly value: string; readonly masked: boolean; readonly previewed: boolean } {
  if (cap < 0) return { value: '', masked: false, previewed: true }
  const display = field.display ?? ''
  const points = takeCodePoints(display, cap)
  const markerSegmentLength = escapeSegmentLength(PREVIEW_MARKER)
  if (cap < markerSegmentLength) {
    const value = ''
    return { value, masked: false, previewed: !(typeof field.value === 'string' && field.value === value) }
  }
  let low = 0
  let high = points.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const candidate = `${points.slice(0, mid).join('')}${PREVIEW_MARKER}`
    if (escapeSegmentLength(candidate) <= cap) low = mid
    else high = mid - 1
  }
  const preview = `${points.slice(0, low).join('')}${PREVIEW_MARKER}`
  const redactedPreview = redactText(preview, STATIC_REDACTION)
  if (redactedPreview !== preview) return { value: '***', masked: true, previewed: true }
  if (typeof field.value === 'string' && field.value === preview) return { value: preview, masked: false, previewed: false }
  return { value: preview, masked: false, previewed: true }
}

function skeletonReceipt(inputVersion: number, omittedFieldCount: number): ToolUserSuppliedInputs {
  const bounded = Number.isInteger(omittedFieldCount) ? Math.min(Math.max(omittedFieldCount, 1), MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS) : 1
  return {
    via: 'lodestar_wait_form',
    inputVersion,
    fields: [],
    truncated: true,
    fieldsComplete: false,
    fieldPathsTruncated: true,
    omittedFieldCount: bounded,
  } as ToolUserSuppliedInputs
}

function buildReceipt(inputVersion: number, fields: readonly ToolUserSuppliedInputField[], truncated: boolean): ToolUserSuppliedInputs {
  return { via: 'lodestar_wait_form', inputVersion, fields, truncated } as ToolUserSuppliedInputs
}

function canonicalMetadataBytes(receipt: ToolUserSuppliedInputs): number {
  try {
    return Buffer.byteLength(serializeToolUserSuppliedInputs(receipt), 'utf8')
  } catch {
    // Runtime's public serializer now validates/normalizes and throws on malformed or >4096 candidates. During
    // preview/skeleton search an over-budget candidate is expected; treat any rejection as over-budget so the
    // formatter can degrade deterministically, while final outputs still pass the same runtime validation.
    return TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES + 1
  }
}

function renderFields(
  fields: readonly ToolReceiptFieldWork[],
  cap: number | undefined
): { readonly fields: ToolUserSuppliedInputField[]; readonly truncated: boolean } {
  const rendered: ToolUserSuppliedInputField[] = []
  let truncated = false
  for (const field of fields) {
    if (field.masked) {
      rendered.push({ path: field.path, masked: true, value: '***' })
      continue
    }
    if (cap === undefined) {
      rendered.push({ path: field.path, value: field.value })
      continue
    }
    if (field.complete === true && field.segmentLength !== undefined && field.segmentLength <= cap) {
      rendered.push({ path: field.path, value: field.value })
      continue
    }
    const preview = previewValue(field, cap)
    if (preview.masked) rendered.push({ path: field.path, masked: true, value: '***' })
    else rendered.push({ path: field.path, value: preview.value })
    if (preview.previewed) truncated = true
  }
  return { fields: rendered, truncated }
}

function isWrapperLike(values: Record<string, unknown>): boolean {
  // Design 102 C1: any top-level truncated===true with an own preview (any type, any extra keys)
  // is ambiguous with legitimate user field names and is conservatively degraded, never rolled back.
  return values.truncated === true && isOwnEnumerable(values, 'preview')
}

function prepareOperation(
  operation: ToolReceiptInputOperation
): { readonly skeleton: true; readonly omittedFieldCount: number } | { readonly skeleton: false; readonly fields: readonly ToolReceiptFieldWork[] } {
  if (!Array.isArray(operation.submissions)) throw invalidInput()
  const normalizedSecretPaths: string[] = []
  for (const rawPath of operation.secretFieldPaths) {
    if (typeof rawPath !== 'string') throw invalidInput()
    const normalized = normalizePath(rawPath)
    if (!normalizedSecretPaths.includes(normalized)) normalizedSecretPaths.push(normalized)
  }
  const ordered = operation.submissions
    .map((submission) => {
      if (typeof submission !== 'object' || submission === null) throw invalidInput()
      if (typeof submission.inputVersion !== 'number' || !Number.isInteger(submission.inputVersion) || submission.inputVersion < 1) throw invalidInput()
      if (!isRecord(submission.valuesRedacted)) throw invalidInput()
      return submission
    })
    .slice()
    .sort((a, b) => a.inputVersion - b.inputVersion)
  for (let i = 1; i < ordered.length; i += 1) {
    if (ordered[i - 1]?.inputVersion === ordered[i]?.inputVersion) throw invalidInput()
  }
  const latestVersion = ordered[ordered.length - 1]?.inputVersion
  if (latestVersion !== operation.inputVersion) throw invalidInput()
  for (const submission of ordered) {
    if (isWrapperLike(submission.valuesRedacted as Record<string, unknown>)) return { skeleton: true, omittedFieldCount: 1 }
  }
  const merged: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  const cloneState = { nodes: 0 }
  for (const submission of ordered) mergeRedactedValues(submission.valuesRedacted, merged, cloneState)
  const fieldsState = { nodes: cloneState.nodes, fields: new Map<string, ToolReceiptFieldWork>() }
  flattenMerged(merged, '', 0, fieldsState)
  if (fieldsState.fields.size === 0) return { skeleton: false, fields: [] }
  const fields = [...fieldsState.fields.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const field of fields) {
    if (isSensitivePath(field.path, normalizedSecretPaths)) {
      field.masked = true
      field.forcePreview = false
      continue
    }
    if (typeof field.value === 'string' && field.value === '***') {
      field.masked = true
      field.forcePreview = false
      continue
    }
    const staticScan = staticRedactionScan(field.value, { nodes: 0, depth: 0 })
    if (staticScan.changed) {
      field.masked = true
      field.forcePreview = false
    } else if (staticScan.limitExceeded) {
      field.forcePreview = true
    }
    prepareValueInfo(field)
  }
  return { skeleton: false, fields }
}

/**
 * Pure bounded formatter for one tool_result's own userSuppliedInputs metadata.
 * Source data is only already-redacted submissions + operation metadata; it never reads raw DB columns.
 * Returns undefined only when there is no real input submission. Malformed invariants throw static errors;
 * legitimate oversized/ambiguous shapes are bounded to preview or the fixed extreme skeleton.
 */
export function formatToolUserSuppliedInputs(operation: ToolReceiptInputOperation): ToolUserSuppliedInputs | undefined {
  if (!isRecord(operation)) throw invalidInput()
  if (typeof operation.operationId !== 'string' || operation.operationId.length === 0) throw invalidInput()
  if (typeof operation.inputVersion !== 'number' || !Number.isInteger(operation.inputVersion) || operation.inputVersion < 1) throw invalidInput()
  if (!Array.isArray(operation.submissions)) throw invalidInput()
  if (operation.submissions.length === 0) return undefined
  let prepared: ReturnType<typeof prepareOperation>
  try {
    prepared = prepareOperation(operation)
  } catch (error) {
    if (error instanceof BoundExceeded) return skeletonReceipt(operation.inputVersion, MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS)
    throw error
  }
  if (prepared.skeleton) return skeletonReceipt(operation.inputVersion, prepared.omittedFieldCount)
  const fields = prepared.fields
  if (fields.length === 0) {
    return skeletonReceipt(operation.inputVersion, 1)
  }
  try {
    const full = buildReceipt(operation.inputVersion, renderFields(fields, undefined).fields, false)
    if (fields.every((field) => field.masked || field.complete === true) && canonicalMetadataBytes(full) <= TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES) {
      return full
    }
    const emptyPreview = buildReceipt(operation.inputVersion, renderFields(fields, 0).fields, true)
    if (canonicalMetadataBytes(emptyPreview) > TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES) {
      return skeletonReceipt(operation.inputVersion, Math.min(fields.length, MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS))
    }
    let low = 0
    let high = TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES
    let best: ToolUserSuppliedInputs | undefined
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const rendered = renderFields(fields, mid)
      const candidate = buildReceipt(operation.inputVersion, rendered.fields, true)
      if (canonicalMetadataBytes(candidate) <= TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES) {
        best = candidate
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return best ?? skeletonReceipt(operation.inputVersion, Math.min(fields.length, MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS))
  } catch (error) {
    if (error instanceof BoundExceeded) {
      return skeletonReceipt(operation.inputVersion, Math.max(1, Math.min(fields.length, MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS)))
    }
    throw error
  }
}

function isJsonSafeValue(value: unknown, state: { nodes: number }, depth: number): boolean {
  state.nodes += 1
  if (state.nodes > MAX_SCAN_NODES || depth > MAX_FIELD_DEPTH) return false
  if (typeof value === 'string' || typeof value === 'boolean' || value === null) return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      state.nodes += 1
      if (state.nodes > MAX_SCAN_NODES || depth + 1 > MAX_FIELD_DEPTH) return false
      if (!isJsonSafeValue(value[index], state, depth + 1)) return false
    }
    return true
  }
  if (isRecord(value)) {
    for (const key in value) {
      if (!isOwnEnumerable(value, key)) continue
      state.nodes += 1
      if (state.nodes > MAX_SCAN_NODES || depth + 1 > MAX_FIELD_DEPTH) return false
      if (!isJsonSafeValue(value[key], state, depth + 1)) return false
    }
    return true
  }
  return false
}

function validateField(field: unknown, seenPaths: Set<string>): field is ToolUserSuppliedInputField {
  if (!isRecord(field)) return false
  const keys = Object.keys(field)
  if (!(
    (keys.length === 2 && keys[0] === 'path' && keys[1] === 'value') ||
    (keys.length === 3 && keys[0] === 'path' && keys[1] === 'masked' && keys[2] === 'value')
  ))
    return false
  if (typeof field.path !== 'string' || field.path.length === 0 || seenPaths.has(field.path)) return false
  seenPaths.add(field.path)
  if (keys.length === 3) return field.masked === true && field.value === '***'
  if (field.value === '***') return false
  return isJsonSafeValue(field.value, { nodes: 0 }, 0)
}

/** Server-side strict validator for the canonical ToolUserSuppliedInputs shape. Pure; never touches DB/raw data. */
export function validateToolUserSuppliedInputs(value: unknown): value is ToolUserSuppliedInputs {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  const full = keys.length === 4 && keys[0] === 'via' && keys[1] === 'inputVersion' && keys[2] === 'fields' && keys[3] === 'truncated'
  const skeleton =
    keys.length === 7 &&
    keys[0] === 'via' &&
    keys[1] === 'inputVersion' &&
    keys[2] === 'fields' &&
    keys[3] === 'truncated' &&
    keys[4] === 'fieldsComplete' &&
    keys[5] === 'fieldPathsTruncated' &&
    keys[6] === 'omittedFieldCount'
  if (!full && !skeleton) return false
  if (value.via !== 'lodestar_wait_form') return false
  if (typeof value.inputVersion !== 'number' || !Number.isSafeInteger(value.inputVersion) || value.inputVersion < 1) return false
  if (!Array.isArray(value.fields)) return false
  if (typeof value.truncated !== 'boolean') return false
  if (skeleton) {
    if (
      value.fields.length !== 0 ||
      value.truncated !== true ||
      value.fieldsComplete !== false ||
      value.fieldPathsTruncated !== true ||
      typeof value.omittedFieldCount !== 'number' ||
      !Number.isSafeInteger(value.omittedFieldCount) ||
      value.omittedFieldCount < 1 ||
      value.omittedFieldCount > MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS
    ) {
      return false
    }
  } else {
    if (value.fields.length === 0) return false
    const seen = new Set<string>()
    for (const field of value.fields) {
      if (!validateField(field, seen)) return false
    }
  }
  try {
    return canonicalMetadataBytes(value as unknown as ToolUserSuppliedInputs) <= TOOL_USER_SUPPLIED_INPUTS_MAX_BYTES
  } catch {
    return false
  }
}

const ORDINARY_RECEIPT_INPUT_VERSION = 1 as const
const ORDINARY_RECEIPT_INPUT_MAX_BYTES = 16 * 1024

export interface GovernedOrdinaryReceiptCaptureInput {
  readonly operationId: string
  readonly waitId: string
  readonly inputRevision: number
  readonly fields: readonly unknown[]
  readonly secretFieldPaths: readonly string[]
  readonly values: Readonly<Record<string, unknown>>
}

export interface GovernedOrdinaryReceiptFormatInput {
  readonly operationId: string
  readonly inputVersion: number
  readonly secretFieldPaths: readonly string[]
  readonly submissions: readonly { readonly inputVersion: number; readonly valuesRedacted: unknown }[]
}

export interface GovernedOrdinaryReceiptCodec {
  captureSubmission(input: GovernedOrdinaryReceiptCaptureInput): { readonly v: 1; readonly valuesRedacted: Readonly<Record<string, unknown>> } | undefined
  formatMetadata(input: GovernedOrdinaryReceiptFormatInput): string | undefined
}

function boundedOrdinaryWrapper(): { readonly v: 1; readonly valuesRedacted: Readonly<Record<string, unknown>> } {
  return { v: ORDINARY_RECEIPT_INPUT_VERSION, valuesRedacted: { truncated: true, preview: '' } }
}

function normalizeOrdinarySecretPaths(secretFieldPaths: readonly string[]): string[] {
  if (!Array.isArray(secretFieldPaths)) throw invalidInput()
  const normalized: string[] = []
  for (const rawPath of secretFieldPaths) {
    if (typeof rawPath !== 'string' || rawPath.length === 0) throw invalidInput()
    const path = normalizePath(rawPath)
    if (!normalized.includes(path)) normalized.push(path)
  }
  return normalized
}

/**
 * Server-internal ordinary receipt codec. It only accepts already-validated top-level projected
 * ordinary values, masks trusted sensitive paths without reading/copying their original values,
 * and delegates final canonical formatting to the unchanged formatter above.
 */
export function createGovernedOrdinaryReceiptCodec(): GovernedOrdinaryReceiptCodec {
  return {
    captureSubmission(input) {
      if (!isRecord(input)) throw invalidInput()
      if (typeof input.operationId !== 'string' || input.operationId.length === 0) throw invalidInput()
      if (typeof input.waitId !== 'string' || input.waitId.length === 0) throw invalidInput()
      if (typeof input.inputRevision !== 'number' || !Number.isInteger(input.inputRevision) || input.inputRevision < 2) throw invalidInput()
      if (!Array.isArray(input.fields)) throw invalidInput()
      if (input.fields.length === 0) return undefined
      if (input.fields.length > MAX_TOOL_USER_SUPPLIED_INPUTS_FIELDS) throw invalidInput()
      const projected = new Map<string, { readonly secret: boolean }>()
      for (const rawField of input.fields) {
        if (!isRecord(rawField)) throw invalidInput()
        const path = rawField.path
        if (typeof path !== 'string' || path.length === 0 || path.includes('.') || path.startsWith('_')) throw invalidInput()
        if (projected.has(path)) throw invalidInput()
        if (rawField.secret !== undefined && typeof rawField.secret !== 'boolean') throw invalidInput()
        const schema = rawField.schema
        const schemaSecret =
          isRecord(schema) && (schema.secret === true || schema.writeOnly === true || schema.format === 'password' || schema['x-secret'] === true)
        projected.set(path, { secret: rawField.secret === true || schemaSecret })
      }
      if (!isRecord(input.values)) throw invalidInput()
      const normalizedSecretPaths = normalizeOrdinarySecretPaths(input.secretFieldPaths)
      const valuesRedacted: Record<string, unknown> = {}
      const cloneState = { nodes: 0 }
      for (const key in input.values) {
        if (!isOwnEnumerable(input.values as Record<string, unknown>, key)) continue
        if (typeof key !== 'string' || key.length === 0) throw invalidInput()
        const projectedField = projected.get(key)
        const trustedSecretPath = projectedField?.secret === true || isSensitivePath(key, normalizedSecretPaths)
        if (projectedField === undefined) {
          if (!trustedSecretPath || input.values[key] !== '***') throw invalidInput()
          defineOwn(valuesRedacted, key, '***')
          continue
        }
        if (trustedSecretPath) {
          defineOwn(valuesRedacted, key, '***')
          continue
        }
        const value = input.values[key]
        if (value === '***') {
          defineOwn(valuesRedacted, key, '***')
          continue
        }
        let cloned: unknown
        try {
          cloned = cloneBoundedJson(value, cloneState, 0)
        } catch (error) {
          if (error instanceof BoundExceeded) return boundedOrdinaryWrapper()
          throw invalidInput()
        }
        const staticScan = staticRedactionScan(cloned, { nodes: 0, depth: 0 })
        if (staticScan.changed) {
          defineOwn(valuesRedacted, key, '***')
          continue
        }
        defineOwn(valuesRedacted, key, cloned)
      }
      const fragment = { v: ORDINARY_RECEIPT_INPUT_VERSION, valuesRedacted }
      if (Buffer.byteLength(JSON.stringify(fragment), 'utf8') > ORDINARY_RECEIPT_INPUT_MAX_BYTES) {
        return boundedOrdinaryWrapper()
      }
      return fragment
    },
    formatMetadata(input) {
      if (!isRecord(input) || !Array.isArray(input.submissions)) throw invalidInput()
      const receipt = formatToolUserSuppliedInputs({
        operationId: input.operationId as string,
        inputVersion: input.inputVersion as number,
        secretFieldPaths: normalizeOrdinarySecretPaths(input.secretFieldPaths as readonly string[]),
        submissions: input.submissions as readonly ToolReceiptInputSubmission[],
      })
      if (receipt === undefined) return undefined
      if (!validateToolUserSuppliedInputs(receipt)) throw invalidInput()
      return serializeToolUserSuppliedInputs(receipt)
    },
  }
}
