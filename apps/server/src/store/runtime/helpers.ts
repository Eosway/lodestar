import { Buffer } from 'node:buffer'

import {
  REDACT_MAX_BYTES,
  TOOL_ARGUMENTS_MAX_BYTES,
  TOOL_RESULT_TEXT_MAX_BYTES,
  redactArguments,
  sanitizeToolChart,
  sanitizeToolResultText,
  type RedactionMaskOptions,
} from '@eosway/lodestar-runtime'
import type { ToolChartPayload, WaitFormFieldView, WaitFormView } from '@eosway/lodestar-spec'

import { canonicalJson, isPlainObject, requestBodyDigest, sha256Hex, utf8ByteLength } from '../../protocol/json.js'
import {
  FIELD_SCHEMA_KEYS,
  FORM_DESCRIPTION_MAX_CHARS,
  FORM_SCHEMA_MAX_BYTES,
  FORM_TITLE_MAX_CHARS,
  buildSafeEnumLabels,
  collectSchemaNodes,
  projectPublicInputSchema,
  type MutableSchemaField,
} from '../../protocol/public-input-schema.js'
import { keyOnlyRedaction, maskSecretLiterals, redactText, redactUnlimitedKeyOnly } from '../../protocol/text-redaction.js'

import { RuntimeStoreError } from './errors.js'
import type { WaitFormInput } from './types.js'

export { canonicalJson, isPlainObject, requestBodyDigest, sha256Hex, projectPublicInputSchema }
export { collectSecretValues, composeRedaction, keyOnlyRedaction, maskSecretLiterals, redactText } from '../../protocol/text-redaction.js'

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

const TRUNCATED_SUFFIX = '…（截断）'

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

/** 工具结果摘要脱敏：先掩码 → 包内 key 级/手机号掩码并截断 → 再掩码 → 按正文上限重新截断并重算 truncated。 */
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

export { deriveSecretFieldPaths } from '../../protocol/public-input-schema.js'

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
