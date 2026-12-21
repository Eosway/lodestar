/**
 * B-11 自然缺参门禁证据：仅接受/写出已脱敏的 allowlist 视图。
 *
 * 原始 HTTP 请求/响应只驻留内存；写出函数不接收原始响应整包，也不做「先落盘再脱敏」。
 * 所有上限（单样本 1MiB / 单 run 50MiB / summary 64KiB）超限时拒绝写入并抛错，绝不截断。
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

export const NATURAL_EVIDENCE_ROOT = ['.local', 'evidence', 'v41-natural-missing-args']
export const EVIDENCE_RUN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const MAX_SAMPLE_BYTES = 1024 * 1024
export const MAX_RUN_BYTES = 50 * 1024 * 1024
export const MAX_SUMMARY_BYTES = 64 * 1024

export class EvidenceLimitError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'EvidenceLimitError'
    this.code = code
  }
}

const HIDDEN_KEYS = new Set(['reasoning', 'reasoning_content', 'thinking', 'redacted_thinking'])
const HIDDEN_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking', 'reasoning'])
const FORBIDDEN_TOP_LEVEL_KEYS = new Set([
  'headers',
  'authorization',
  'cookie',
  'cookies',
  'x-api-key',
  'x-lodestar-user',
  'x-lodestar-permissions',
  'env',
  'rawResponse',
  'rawBody',
  'rawRequest',
  'raw',
])
const SENSITIVE_KEY_PATTERN =
  /^(?:authorization|cookie|set-cookie|x-api-key|api[_-]?key|password|passwd|passcode|pin|pincode|pin_code|otp|secret|secrets|token|access[_-]?token|refresh[_-]?token|credential|credentials|private[_-]?key|client[_-]?secret)$/i

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function redactSecrets(text, secrets = []) {
  let output = String(text)
  for (const secret of [...secrets].filter((item) => typeof item === 'string' && item.length > 0).sort((a, b) => b.length - a.length)) {
    output = output.split(secret).join('***')
  }
  output = output.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
  output = output.replace(
    /\b(?:authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|token)\s*[:=]\s*[^\s,;]+/gi,
    (match) => {
      const separator = match.indexOf('=') >= 0 && match.indexOf(':') < 0 ? '=' : ':'
      const key = match.slice(0, match.search(/[:=]/)).trim()
      return `${key}${separator} ***`
    }
  )
  output = output.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***')
  return output
}

/** 只对文本做脱敏；不得用来处理 headers（headers 根本不接受）。 */
export function sanitizeEvidenceText(value, secrets = []) {
  return typeof value === 'string' ? redactSecrets(value, secrets) : value
}

/** 递归脱敏 allowlist 内的结构化值：丢弃隐藏推理键/块，脱敏敏感键值与已知 secret 字面量。 */
export function sanitizeEvidenceValue(value, secrets = [], seen = new WeakSet()) {
  if (typeof value === 'string') return redactSecrets(value, secrets)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map((item) => sanitizeEvidenceValue(item, secrets, seen))
  if (!isPlainObject(value)) return sanitizeEvidenceText(String(value), secrets)
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  const output = {}
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_TOP_LEVEL_KEYS.has(key.toLowerCase())) continue
    if (HIDDEN_KEYS.has(key.toLowerCase())) {
      // 仅可记录存在/长度/哈希；绝不保留原文。
      const serialized = JSON.stringify(child)
      output[`${key}Meta`] = { present: true, length: typeof child === 'string' ? child.length : 0, sha256: sha256Hex(serialized ?? '') }
      continue
    }
    if (HIDDEN_BLOCK_TYPES.has(String(child?.type ?? '').toLowerCase())) {
      const serialized = JSON.stringify(child)
      output[`${key}Meta`] = { present: true, length: serialized?.length ?? 0, sha256: sha256Hex(serialized ?? '') }
      continue
    }
    if (SENSITIVE_KEY_PATTERN.test(key) && (typeof child === 'string' || typeof child === 'number' || typeof child === 'boolean')) {
      output[key] = '***'
      continue
    }
    output[key] = sanitizeEvidenceValue(child, secrets, seen)
  }
  seen.delete(value)
  return output
}

/** 剥离 URL 的 userinfo/query/hash，并遮蔽疑似 key/token 的路径段。 */
export function redactGatewayUrl(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  try {
    const parsed = new URL(value)
    const safeSegments = parsed.pathname
      .split('/')
      .map((segment) => (!segment ? '' : /^(?:sk|key|token|secret|api[_-]?key)[-_]/i.test(segment) || segment.length >= 24 ? '[redacted]' : segment))
    return `${parsed.protocol}//${parsed.host}${safeSegments.join('/') || '/'}`
  } catch {
    return '[invalid-url]'
  }
}

/** 校验并解析 run-id；必须合法且解析后仍位于证据根内。 */
export function resolveEvidenceRunDir(root, runId) {
  if (typeof runId !== 'string' || !EVIDENCE_RUN_ID_PATTERN.test(runId)) {
    throw new EvidenceLimitError('invalid_run_id', `evidence run-id 非法（必须匹配 ${EVIDENCE_RUN_ID_PATTERN}）：${JSON.stringify(runId)}`)
  }
  const base = resolve(root, ...NATURAL_EVIDENCE_ROOT)
  const dir = resolve(base, runId)
  const prefix = `${base}${sep}`
  if (dir !== base && !dir.startsWith(prefix)) {
    throw new EvidenceLimitError('invalid_run_id', `evidence run-id 解析后越出证据根：${runId}`)
  }
  return { base, dir }
}

function containsForbiddenKey(value, path = '$') {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = containsForbiddenKey(value[index], `${path}[${index}]`)
      if (found !== null) return found
    }
    return null
  }
  if (!isPlainObject(value)) return null
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_TOP_LEVEL_KEYS.has(key) || HIDDEN_KEYS.has(key.toLowerCase())) return `${path}.${key}`
    const found = containsForbiddenKey(child, `${path}.${key}`)
    if (found !== null) return found
  }
  return null
}

/** 证据写出前的最后一道防线：只允许已脱敏视图，禁止 headers/隐藏推理/原始整包键。 */
export function assertSafeEvidenceView(view) {
  if (!isPlainObject(view)) throw new EvidenceLimitError('invalid_view', '证据视图必须是普通对象')
  const forbidden = containsForbiddenKey(view)
  if (forbidden !== null) throw new EvidenceLimitError('forbidden_key', `证据视图包含禁止字段：${forbidden}`)
  return view
}

/** 从 capset 目录计算稳定摘要（相对路径 + 原文，按路径排序）；用于证据元数据 capsetDigest。 */
export function computeCapsetDigest(capsetDir) {
  if (typeof capsetDir !== 'string' || !existsSync(capsetDir)) return null
  const files = []
  const stack = [capsetDir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      const info = statSync(path)
      if (info.isDirectory()) {
        if (name === 'node_modules' || name === '.git') continue
        stack.push(path)
      } else if (name.endsWith('.json')) {
        files.push(path)
      }
    }
  }
  files.sort()
  const hash = createHash('sha256')
  for (const path of files) {
    const relative = path.slice(resolve(capsetDir).length).replace(/\\/g, '/')
    hash.update(relative)
    hash.update('\0')
    hash.update(readFileSync(path))
    hash.update('\0')
  }
  return hash.digest('hex')
}
