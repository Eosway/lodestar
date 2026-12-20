/**
 * 离线 eval harness 的证据写出（P1-d）。
 *
 * 与旧 `eval-evidence.mjs` 的 B-11 正式目录完全隔离：本模块只接受
 * `.local/tmp/v41-eval-harness-offline/**` 内的根目录，绝不写正式 `.local/evidence/**`。
 * 所有数据先经 allowlist 投影/脱敏，再计算体积并一次性写入；超限显式抛错、不截断。
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { computeCapsetDigest, sha256Hex } from './eval-evidence.mjs'

export const EVIDENCE_V2_SCHEMA_VERSION = 1
export const OFFLINE_EVIDENCE_ROOT_RELATIVE = '.local/tmp/v41-eval-harness-offline'
export const DEFAULT_MAX_EVIDENCE_FILE_BYTES = 512 * 1024
export const DEFAULT_MAX_EVIDENCE_RUN_BYTES = 2 * 1024 * 1024

export class EvidencePathError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'EvidencePathError'
    this.code = code
  }
}

export class EvidenceLimitError extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'EvidenceLimitError'
    this.code = code
    this.detail = detail
  }
}

const FORBIDDEN_KEYS = new Set([
  'headers',
  'authorization',
  'cookie',
  'cookies',
  'set-cookie',
  'x-api-key',
  'x-lodestar-user',
  'x-lodestar-permissions',
  'api_key',
  'apikey',
  'api-key',
  'token',
  'access_token',
  'access-token',
  'refresh_token',
  'refresh-token',
  'password',
  'passwd',
  'secret',
  'confirmationsecret',
  'confirmation_secret',
  'confirmation-secret',
  'reasoning',
  'reasoning_content',
  'reasoningcontent',
  'reasoning_summary',
  'thinking',
  'thinking_signature',
  'redacted_thinking',
  'encrypted_content',
  'encryptedcontent',
  'hidden_reasoning',
  'chain_of_thought',
])

const HIDDEN_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking', 'reasoning', 'reasoning_summary', 'summary_text'])
const FORBIDDEN_TEXT_PATTERNS = [
  [/\b(authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+/gi, (_match, key) => `${key}=[REDACTED]`],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|token)\s*([:=])\s*[^\s,;"']+/gi, (_match, key, sep) => `${key}${sep}[REDACTED]`],
]

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 把任意字符串中的 bearer/cookie/key-like 值替换掉，并替换调用方明确的秘密原值。 */
export function sanitizeEvidenceString(value, options = {}) {
  let text = String(value)
  const secrets = Array.isArray(options.secrets) ? options.secrets : []
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[REDACTED]')
  }
  for (const [pattern, replacement] of FORBIDDEN_TEXT_PATTERNS) text = text.replace(pattern, replacement)
  return text
}

/**
 * 通用 allowlist 脱敏：丢弃 headers/凭据/隐藏推理键；过滤隐藏内容块；其余字符串做模式脱敏。
 * 这不是「原样落盘后再扫描」，调用方不得把返回值之外的原对象写入证据。
 */
export function sanitizeEvidenceValue(value, options = {}, seen = new WeakSet()) {
  if (typeof value === 'string') return sanitizeEvidenceString(value, options)
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeEvidenceValue(item, options, seen)).filter((item) => item !== undefined)
  }
  if (isPlainObject(value)) {
    if (typeof value.type === 'string' && HIDDEN_BLOCK_TYPES.has(value.type)) return undefined
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key.toLowerCase())) continue
      const sanitized = sanitizeEvidenceValue(item, options, seen)
      if (sanitized === undefined) continue
      out[key] = sanitized
    }
    return out
  }
  return String(value)
}

function visibleContent(content, options) {
  if (typeof content === 'string') return sanitizeEvidenceString(content, options)
  if (!Array.isArray(content)) return content === undefined ? undefined : sanitizeEvidenceValue(content, options)
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push({ type: 'text', text: sanitizeEvidenceString(part, options) })
      continue
    }
    if (!isPlainObject(part)) continue
    const type = typeof part.type === 'string' ? part.type : 'text'
    if (HIDDEN_BLOCK_TYPES.has(type)) continue
    if (typeof part.text === 'string') parts.push({ type, text: sanitizeEvidenceString(part.text, options) })
    else if (typeof part.content === 'string') parts.push({ type, text: sanitizeEvidenceString(part.content, options) })
  }
  return parts
}

/**
 * 模型请求证据：只投影 model/messages/tools/stream/store/max_output_tokens。
 * 兼容 Responses 的 `input` 与 Chat Completions 的 `messages`，但不负责发起请求。
 */
export function sanitizeModelRequestEvidence(body, options = {}) {
  const rawMessages = Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.input) ? body.input : []
  const messages = []
  for (const item of rawMessages) {
    if (typeof item === 'string') {
      messages.push({ role: 'user', content: sanitizeEvidenceString(item, options) })
      continue
    }
    if (!isPlainObject(item)) continue
    const type = typeof item.type === 'string' ? item.type : undefined
    if (type !== undefined && HIDDEN_BLOCK_TYPES.has(type)) continue
    if (typeof item.role === 'string') {
      messages.push({ role: item.role, content: visibleContent(item.content ?? item.text, options) })
      continue
    }
    if (type === 'function_call') {
      messages.push({
        type,
        call_id: typeof item.call_id === 'string' ? item.call_id : undefined,
        name: typeof item.name === 'string' ? item.name : undefined,
        arguments: sanitizeEvidenceValue(item.arguments, options),
      })
      continue
    }
    if (type === 'function_call_output') {
      messages.push({
        type,
        call_id: typeof item.call_id === 'string' ? item.call_id : undefined,
        output: sanitizeEvidenceValue(item.output, options),
      })
    }
  }
  const tools = []
  for (const tool of Array.isArray(body?.tools) ? body.tools : []) {
    if (!isPlainObject(tool) || typeof tool.name !== 'string') continue
    tools.push({
      type: typeof tool.type === 'string' ? tool.type : 'function',
      name: tool.name,
      description: typeof tool.description === 'string' ? sanitizeEvidenceString(tool.description, options) : undefined,
      parameters: sanitizeEvidenceValue(tool.parameters, options),
    })
  }
  const projected = {
    model: typeof body?.model === 'string' ? body.model : undefined,
    messages,
    tools,
    stream: typeof body?.stream === 'boolean' ? body.stream : undefined,
    store: typeof body?.store === 'boolean' ? body.store : undefined,
    max_output_tokens: Number.isInteger(body?.max_output_tokens) ? body.max_output_tokens : undefined,
  }
  return sanitizeEvidenceValue(projected, options)
}

/** 把离线证据根限制在角色允许的临时区；正式 `.local/evidence/**` 与其它路径一律拒绝。 */
export function resolveOfflineEvidenceRoot(root, { cwd = process.cwd() } = {}) {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw new EvidencePathError('root_required', 'offline evidence root is required')
  }
  const allowed = resolve(cwd, OFFLINE_EVIDENCE_ROOT_RELATIVE)
  const resolved = resolve(cwd, root)
  if (resolved !== allowed && !resolved.startsWith(`${allowed}${sep}`)) {
    throw new EvidencePathError('root_outside_allowlist', `offline evidence root must stay inside ${OFFLINE_EVIDENCE_ROOT_RELATIVE}`)
  }
  return resolved
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/

function validateRelativeFile(fileName) {
  if (typeof fileName !== 'string' || fileName.length === 0) {
    throw new EvidencePathError('invalid_relative_path', 'evidence file name is required')
  }
  if (fileName.includes('\\') || fileName.includes('\0') || fileName.startsWith('/')) {
    throw new EvidencePathError('invalid_relative_path', `evidence file name must be a normal relative path: ${fileName}`)
  }
  const segments = fileName.split('/')
  if (segments.some((segment) => !SAFE_SEGMENT.test(segment) || segment === '.' || segment === '..')) {
    throw new EvidencePathError('invalid_relative_path', `evidence file name has an unsafe segment: ${fileName}`)
  }
  return segments
}

/** 并发唯一目录：mkdir 不带 recursive 抢占，EEXIST 时换随机后缀重试，绝不覆盖。 */
export function createEvidenceRunDirectory(root, options = {}) {
  const resolvedRoot = resolveOfflineEvidenceRoot(root, options)
  const label = SAFE_SEGMENT.test(options.label ?? 'run') ? (options.label ?? 'run') : 'run'
  mkdirSync(resolvedRoot, { recursive: true })
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 64
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const suffix = randomBytes(6).toString('hex')
    const runId = `${label}-${suffix}`
    const dir = join(resolvedRoot, runId)
    try {
      mkdirSync(dir, { recursive: false })
    } catch (error) {
      if (error && error.code === 'EEXIST') continue
      throw error
    }
    return { runId, dir, root: resolvedRoot }
  }
  throw new EvidencePathError('unique_directory_exhausted', 'could not allocate a unique evidence run directory')
}

/**
 * 证据 writer：每份 JSON 先 stringify（对象必须已经过 allowlist）并检查单文件/整 run 上限，
 * 然后以 `wx` 写入，重复文件名直接抛错，避免后写覆盖前写。
 */
export function createEvidenceRunWriter(options = {}) {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_EVIDENCE_FILE_BYTES
  const maxRunBytes = options.maxRunBytes ?? DEFAULT_MAX_EVIDENCE_RUN_BYTES
  if (!Number.isInteger(maxFileBytes) || maxFileBytes <= 0) throw new EvidenceLimitError('invalid_limit', 'maxFileBytes must be a positive integer')
  if (!Number.isInteger(maxRunBytes) || maxRunBytes <= 0) throw new EvidenceLimitError('invalid_limit', 'maxRunBytes must be a positive integer')
  const allocation = createEvidenceRunDirectory(options.root, options)
  let totalBytes = 0
  const files = []
  return {
    runId: allocation.runId,
    dir: allocation.dir,
    root: allocation.root,
    get totalBytes() {
      return totalBytes
    },
    files,
    write(fileName, value) {
      const segments = validateRelativeFile(fileName)
      const target = resolve(allocation.dir, ...segments)
      if (!target.startsWith(`${allocation.dir}${sep}`)) {
        throw new EvidencePathError('path_escape', `evidence file escapes run directory: ${fileName}`)
      }
      // 即使调用方忘记先投影，writer 也按统一脱敏规则再落盘，禁止把 headers/凭据/隐藏推理原样写出。
      const safeValue = sanitizeEvidenceValue(value, { secrets: options.secrets })
      const payload = `${JSON.stringify(safeValue, null, 2)}\n`
      const bytes = Buffer.byteLength(payload, 'utf8')
      if (bytes > maxFileBytes) {
        throw new EvidenceLimitError('file_too_large', `evidence file ${fileName} is ${bytes} bytes, limit is ${maxFileBytes}`, {
          fileName,
          bytes,
          limit: maxFileBytes,
        })
      }
      if (totalBytes + bytes > maxRunBytes) {
        throw new EvidenceLimitError('run_too_large', `evidence run would be ${totalBytes + bytes} bytes, limit is ${maxRunBytes}`, {
          fileName,
          bytes,
          totalBytes,
          limit: maxRunBytes,
        })
      }
      mkdirSync(resolve(target, '..'), { recursive: true })
      writeFileSync(target, payload, { encoding: 'utf8', flag: 'wx' })
      totalBytes += bytes
      const rel = relative(allocation.dir, target).split(sep).join('/')
      files.push({ file: target, relative: rel, bytes })
      return { file: target, relative: rel, bytes }
    },
  }
}

/** 记录 runtime 标识：apps/server/dist 所有文件（不只 JSON）按相对路径排序后的稳定摘要。 */
export function computeRuntimeDigest({ cwd = process.cwd(), root = 'apps/server/dist' } = {}) {
  const base = resolve(cwd, root)
  if (!existsSync(base)) throw new Error(`runtime dist directory not found: ${base}`)
  const files = []
  const stack = [base]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name)
      const info = statSync(path)
      if (info.isDirectory()) {
        if (name === 'node_modules' || name === '.git') continue
        stack.push(path)
      } else {
        files.push(path)
      }
    }
  }
  files.sort()
  const hash = createHash('sha256')
  for (const path of files) {
    const relativePath = relative(base, path).split(sep).join('/')
    hash.update(relativePath)
    hash.update('\0')
    hash.update(readFileSync(path))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** 从一份 Responses 请求中取真实 system Prompt 文本并计算 sha256；缺失返回 null。 */
export function computePromptDigestFromRequest(body) {
  const items = Array.isArray(body?.input) ? body.input : Array.isArray(body?.messages) ? body.messages : []
  const system = items.find((item) => item && item.role === 'system')
  if (!system) return { promptText: null, promptSha: null }
  let promptText = ''
  if (typeof system.content === 'string') promptText = system.content
  else if (Array.isArray(system.content)) {
    promptText = system.content.map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : '')).join('')
  }
  return { promptText, promptSha: promptText.length > 0 ? sha256Hex(promptText) : null }
}

export { computeCapsetDigest, createHash, sha256Hex }
