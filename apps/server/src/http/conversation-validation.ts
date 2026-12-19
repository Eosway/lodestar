import { WaitServiceError } from '../run/waits/wait-service.js'
import { projectPublicInputSchema } from '../store/runtime/helpers.js'

const TITLE_MAX_CODE_POINTS = 100
// B-6 标题禁字符集必须覆盖控制与不可见字符。
/* eslint-disable no-control-regex, no-misleading-character-class */
const TITLE_FORBIDDEN_PATTERN =
  /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029\u00AD\u200B-\u200D\u2060\uFEFF\uFE00-\uFE0F\u{E0000}-\u{E007F}]/u
/* eslint-enable no-control-regex, no-misleading-character-class */

const FORBIDDEN_BODY_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** B-3：请求体必须是自身键的 plain object；数组、null 与带自定义原型的对象一律拒绝。 */
export function isPlainBodyRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function ownKeysOf(value: Record<string, unknown>): string[] {
  return Object.getOwnPropertyNames(value)
}

function hasForbiddenOwnKey(keys: readonly string[]): boolean {
  return keys.some((key) => FORBIDDEN_BODY_KEYS.has(key))
}

/** B-6：标题按 trim 后 1–100 码点与禁字符全集校验，返回 trim 后值；绝不写日志或上下文。 */
export function validateConversationTitle(value: unknown): string {
  if (typeof value !== 'string') throw new WaitServiceError('invalid_title', 400)
  if (TITLE_FORBIDDEN_PATTERN.test(value)) throw new WaitServiceError('invalid_title', 400)
  const trimmed = value.trim()
  const length = Array.from(trimmed).length
  if (length < 1 || length > TITLE_MAX_CODE_POINTS) throw new WaitServiceError('invalid_title', 400)
  if (TITLE_FORBIDDEN_PATTERN.test(trimmed)) throw new WaitServiceError('invalid_title', 400)
  return trimmed
}

/** N10 默认标题：服务器本地时间、分钟级、无 UTC 后缀；now 来自可注入时钟。 */
export function formatDefaultConversationTitle(nowIso: string): string {
  const date = new Date(nowIso)
  if (Number.isNaN(date.getTime())) throw new WaitServiceError('invalid_input', 400)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `新会话 ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** N10 body：可缺省或空对象，只允许可选 own key `title`。 */
export function parseCreateConversationBody(rawBody: unknown): { readonly title?: string } {
  if (rawBody === undefined) return {}
  if (!isPlainBodyRecord(rawBody)) throw new WaitServiceError('invalid_body', 400)
  const keys = ownKeysOf(rawBody)
  if (hasForbiddenOwnKey(keys)) throw new WaitServiceError('invalid_body', 400)
  for (const key of keys) {
    if (key !== 'title') throw new WaitServiceError('invalid_body', 400)
  }
  if (!Object.prototype.hasOwnProperty.call(rawBody, 'title')) return {}
  return { title: validateConversationTitle(rawBody.title) }
}

export type PatchConversationBody = { readonly kind: 'title'; readonly title: string } | { readonly kind: 'archived'; readonly archived: boolean }

/** N13 body：plain own-key 对象且恰含 `title` 或 `archived` 之一；原型键/未知键一律 invalid_body。 */
export function parsePatchConversationBody(rawBody: unknown): PatchConversationBody {
  if (!isPlainBodyRecord(rawBody)) throw new WaitServiceError('invalid_body', 400)
  const keys = ownKeysOf(rawBody)
  if (hasForbiddenOwnKey(keys) || keys.length !== 1) throw new WaitServiceError('invalid_body', 400)
  const key = keys[0]
  if (key === 'title') return { kind: 'title', title: validateConversationTitle(rawBody.title) }
  if (key === 'archived') {
    if (typeof rawBody.archived !== 'boolean') throw new WaitServiceError('invalid_archived', 400)
    return { kind: 'archived', archived: rawBody.archived }
  }
  throw new WaitServiceError('invalid_body', 400)
}

/** N14 每次新建独立副本并深冻结；只含公开最小字段，不泄漏 withheld/diagnostics/writeTools/capset。 */
export interface PublicCapabilityToolShape {
  readonly name: string
  readonly title: string
  readonly kind: string
  readonly ui?: unknown
  readonly inputSchema?: unknown
}

function cloneAndFreezeJsonLike(value: unknown): unknown {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => cloneAndFreezeJsonLike(item)))
  }
  if (typeof value === 'object' && value !== null) {
    const clone: Record<string, unknown> = Object.getPrototypeOf(value) === null ? (Object.create(null) as Record<string, unknown>) : {}
    for (const key of Object.keys(value)) {
      Object.defineProperty(clone, key, {
        value: cloneAndFreezeJsonLike((value as Record<string, unknown>)[key]),
        enumerable: true,
        writable: false,
        configurable: false,
      })
    }
    return Object.freeze(clone)
  }
  return value
}

export function projectCapabilitiesCatalog(tools: readonly PublicCapabilityToolShape[]): {
  readonly tools: readonly PublicCapabilityToolShape[]
} {
  const projected = tools.map((tool) => {
    const ui = tool.ui === undefined ? undefined : cloneAndFreezeJsonLike(tool.ui)
    const inputSchema = tool.inputSchema === undefined ? undefined : cloneAndFreezeJsonLike(projectPublicInputSchema(tool.inputSchema).schema)
    return Object.freeze({
      name: tool.name,
      title: tool.title,
      kind: tool.kind,
      ...(ui === undefined ? {} : { ui }),
      ...(inputSchema === undefined ? {} : { inputSchema }),
    })
  })
  return Object.freeze({ tools: Object.freeze(projected) })
}
