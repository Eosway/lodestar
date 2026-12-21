/**
 * Legacy v1 failure dump 专用脱敏扩展（security-review 100 R6）。
 *
 * 本模块只归属 legacy/v1；不修改也不替代 v2 evidence 的 sanitizer。raw 对象必须先经
 * allowlist 投影，再经这里兜底；所有遍历只读 own data property，不调用 getter/toJSON。
 */
export const FAILURE_REDACTED = '[REDACTED]'
export const FAILURE_TRUNCATED = '…[TRUNCATED]'
export const FAILURE_CIRCULAR = '[CIRCULAR]'
export const FAILURE_ACCESSOR_OMITTED = '[ACCESSOR_OMITTED]'
export const FAILURE_UNSUPPORTED = '[UNSUPPORTED]'
export const FAILURE_BIGINT = '[BIGINT]'
export const FAILURE_NODES_EXHAUSTED = '[TRUNCATED_NODES]'
export const FAILURE_DEPTH_EXHAUSTED = '[MAX_DEPTH]'
export const FAILURE_ARRAY_EXHAUSTED = '[TRUNCATED_ARRAY]'
export const FAILURE_OBJECT_EXHAUSTED = '[TRUNCATED_OBJECT]'

export const DEFAULT_FAILURE_SANITIZER_LIMITS = Object.freeze({
  maxDepth: 8,
  maxNodes: 2000,
  maxArrayItems: 100,
  maxObjectKeys: 100,
  maxStringLength: 2048,
  maxKeyLength: 128,
})

const HIDDEN_BLOCK_TYPES = new Set([
  'thinking',
  'redacted_thinking',
  'reasoning',
  'reasoning_summary',
  'reasoning_content',
  'summary_text',
  'encrypted_content',
  'hidden_reasoning',
  'chain_of_thought',
])

// 键名先归一化为小写字母数字（保留中文），因此 api_key/apiKey/api-key 等归为同一项。
const FORBIDDEN_NORMALIZED_KEYS = new Set([
  'headers',
  'header',
  'proxyauthorization',
  'authorization',
  'cookie',
  'cookies',
  'setcookie',
  'xapikey',
  'apikey',
  'token',
  'tokens',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'password',
  'passwd',
  'passcode',
  'pwd',
  'pin',
  'pincode',
  'otp',
  'secret',
  'secrets',
  'confirmationsecret',
  'clientsecret',
  'secretkey',
  'webhooksecret',
  'apisecret',
  'sharedsecret',
  'passphrase',
  'authtoken',
  'sessiontoken',
  'bearertoken',
  'signingkey',
  'encryptionkey',
  'credential',
  'credentials',
  'privatekey',
  'signature',
  'thinkingsignature',
  'reasoning',
  'reasoningcontent',
  'reasoningsummary',
  'thinking',
  'redactedthinking',
  'encryptedcontent',
  'hiddenreasoning',
  'chainofthought',
  'privatestate',
  'attempt',
  'attempts',
  'bodyhead',
  'idempotencykey',
  'raw',
  'rawbody',
  'rawrequest',
  'rawresponse',
  'env',
])

const FORBIDDEN_KEY_SUFFIXES = [
  'authorization',
  'apikey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'password',
  'passwd',
  'passcode',
  'pincode',
  'confirmationsecret',
  'secretkey',
  'secret',
  'passphrase',
  'token',
  'signingkey',
  'encryptionkey',
  'privatekey',
  'signature',
  'credential',
  'credentials',
  'cookie',
]
const FORBIDDEN_CHINESE_KEY_WORDS = ['密码', '口令', '令牌', '密钥', '秘钥', '私钥', '凭据', '凭证']
const SENSITIVE_ASSIGNMENT_KEYS =
  'proxy-authorization|authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|bearer[_-]?token|confirmation[_-]?secret|client[_-]?secret|webhook[_-]?secret|shared[_-]?secret|secret[_-]?key|api[_-]?secret|signing[_-]?key|encryption[_-]?key|private[_-]?key|thinking[_-]?signature|encrypted[_-]?content|passphrase|secret|token|password|passwd|passcode|pwd|pin[_-]?code|pincode|pin|otp|signature'
const QUOTED_ASSIGNMENT = new RegExp(`(["'])(${SENSITIVE_ASSIGNMENT_KEYS})\\1\\s*[:=：＝]\\s*("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^,}\\]\\s]+)`, 'gi')
const BARE_ASSIGNMENT = new RegExp(`\\b(${SENSITIVE_ASSIGNMENT_KEYS})\\b\\s*[:=：＝]\\s*("[^"]*"|'[^']*'|[^\\s,;，；"'}{&#]+)`, 'gi')
const URL_SENSITIVE_PARAM = new RegExp(`([?&#](?:${SENSITIVE_ASSIGNMENT_KEYS})=)([^&#\\s]+)`, 'gi')
const HEADER_LINE = /\b(proxy-authorization|authorization|cookie|set-cookie)\s*:\s*[^\r\n]*/gi
const BEARER_BASIC = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi
const CHINESE_ASSIGNMENT = /(密码|口令|令牌|密钥|秘钥|私钥|凭据|凭证)\s*(?:[:=：＝]|是|为)\s*(?:"[^"]*"|'[^']*'|[^\s，,。；;]+)/g
const SK_TOKEN = /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}\b/g
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g
const URL_USERINFO = /((?:https?:)?\/\/)[^/\s:@]+:[^/\s@]+@/gi
const PHONE_NUMBER = /\b1[3-9]\d{9}\b/g
const ID_NUMBER = /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g
const HIGH_ENTROPY_TOKEN = /[A-Za-z0-9+/=_-]{32,}/g
const ACCESSOR_SENTINEL = Symbol('accessor')

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function normalizeLimits(options = {}) {
  return {
    maxDepth: positiveInteger(options.maxDepth, DEFAULT_FAILURE_SANITIZER_LIMITS.maxDepth),
    maxNodes: positiveInteger(options.maxNodes, DEFAULT_FAILURE_SANITIZER_LIMITS.maxNodes),
    maxArrayItems: positiveInteger(options.maxArrayItems, DEFAULT_FAILURE_SANITIZER_LIMITS.maxArrayItems),
    maxObjectKeys: positiveInteger(options.maxObjectKeys, DEFAULT_FAILURE_SANITIZER_LIMITS.maxObjectKeys),
    maxStringLength: positiveInteger(options.maxStringLength, DEFAULT_FAILURE_SANITIZER_LIMITS.maxStringLength),
    maxKeyLength: positiveInteger(options.maxKeyLength, DEFAULT_FAILURE_SANITIZER_LIMITS.maxKeyLength),
  }
}

function normalizeSecretList(secrets) {
  if (!Array.isArray(secrets)) return []
  return [...new Set(secrets.filter((item) => typeof item === 'string' && item.length >= 4))].sort((left, right) => right.length - left.length)
}

function entropy(text) {
  const counts = new Map()
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1)
  let value = 0
  for (const count of counts.values()) {
    const probability = count / text.length
    value -= probability * Math.log2(probability)
  }
  return value
}

function truncateChars(text, maxLength, state) {
  if (text.length <= maxLength) return text
  const chars = Array.from(text)
  if (chars.length <= maxLength) return text
  state.truncated = true
  if (maxLength <= FAILURE_TRUNCATED.length) return chars.slice(0, maxLength).join('')
  return `${chars.slice(0, maxLength - FAILURE_TRUNCATED.length).join('')}${FAILURE_TRUNCATED}`
}

function sanitizeTextWithState(input, secrets, limits, state) {
  let text = String(input)
  for (const secret of secrets) {
    if (text.includes(secret)) {
      text = text.split(secret).join(FAILURE_REDACTED)
      state.redactedText += 1
    }
  }
  const redact = (pattern, replacement) => {
    const next = text.replace(pattern, replacement)
    if (next !== text) {
      text = next
      state.redactedText += 1
    }
  }
  redact(HEADER_LINE, (_match, name) => `${name}: ${FAILURE_REDACTED}`)
  redact(BEARER_BASIC, (_match, scheme) => `${scheme} ${FAILURE_REDACTED}`)
  redact(QUOTED_ASSIGNMENT, (_match, quote, key) => `${quote}${key}${quote}: "${FAILURE_REDACTED}"`)
  redact(BARE_ASSIGNMENT, (_match, key) => `${key}=${FAILURE_REDACTED}`)
  redact(CHINESE_ASSIGNMENT, (_match, key) => `${key}=${FAILURE_REDACTED}`)
  redact(SK_TOKEN, FAILURE_REDACTED)
  redact(JWT_TOKEN, '[REDACTED_JWT]')
  redact(URL_USERINFO, `$1${FAILURE_REDACTED}@`)
  redact(URL_SENSITIVE_PARAM, `$1${FAILURE_REDACTED}`)
  redact(PHONE_NUMBER, '[REDACTED_PHONE]')
  redact(ID_NUMBER, '[REDACTED_ID]')
  const entropyMasked = text.replace(HIGH_ENTROPY_TOKEN, (token) => {
    if (token.length >= 32 && /[A-Za-z]/.test(token) && /\d/.test(token) && entropy(token) >= 4.2) {
      state.redactedText += 1
      return FAILURE_REDACTED
    }
    return token
  })
  text = entropyMasked
  return truncateChars(text, limits.maxStringLength, state)
}

/** 对任意文本应用 failure 专用强脱敏（显式 secrets 原值 → 文本模式 → 高熵 → 长度预算）。 */
export function sanitizeFailureText(input, options = {}) {
  const state = { redactedText: 0, truncated: false }
  const limits = normalizeLimits(options)
  return sanitizeTextWithState(input, normalizeSecretList(options.secrets), limits, state)
}

/** 归一化敏感键：大小写/下划线/连字符/点/空白统一。 */
export function normalizeFailureKey(key) {
  return String(key)
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff]+/g, '')
}

export function isForbiddenFailureKey(key) {
  if (typeof key !== 'string') return false
  const normalized = normalizeFailureKey(key)
  if (normalized.length === 0) return false
  if (normalized.startsWith('xlodestar')) return true
  if (FORBIDDEN_NORMALIZED_KEYS.has(normalized)) return true
  if (FORBIDDEN_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))) return true
  return FORBIDDEN_CHINESE_KEY_WORDS.some((word) => normalized.includes(word))
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  let prototype
  try {
    prototype = Object.getPrototypeOf(value)
  } catch {
    return false
  }
  return prototype === Object.prototype || prototype === null
}

export function readOwnData(object, key) {
  if (object === null || typeof object !== 'object') return undefined
  let descriptor
  try {
    descriptor = Object.getOwnPropertyDescriptor(object, key)
  } catch {
    return undefined
  }
  return descriptor !== undefined && Object.prototype.hasOwnProperty.call(descriptor, 'value') ? descriptor.value : undefined
}

function ownDataEntries(object) {
  let keys
  try {
    keys = Object.keys(object)
  } catch {
    return []
  }
  const entries = []
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(object, key)
    if (descriptor === undefined) continue
    entries.push([key, Object.prototype.hasOwnProperty.call(descriptor, 'value') ? descriptor.value : ACCESSOR_SENTINEL])
  }
  return entries
}

function hiddenBlockType(value) {
  if (!isPlainRecord(value)) return null
  const type = readOwnData(value, 'type')
  if (typeof type !== 'string') return null
  const normalized = type.toLowerCase().replaceAll('-', '_')
  return HIDDEN_BLOCK_TYPES.has(normalized) ? normalized : null
}

function sanitizeValueInternal(input, options, state) {
  const limits = normalizeLimits(options)
  const secrets = normalizeSecretList(options.secrets)
  const ancestors = new WeakSet()

  function visit(value, depth) {
    state.nodes += 1
    if (state.nodes > limits.maxNodes) {
      state.truncated = true
      state.budgetHit = true
      return FAILURE_NODES_EXHAUSTED
    }
    if (depth > limits.maxDepth) {
      state.truncated = true
      state.depthHit = true
      return FAILURE_DEPTH_EXHAUSTED
    }
    if (value === null) return null
    if (typeof value === 'string') return sanitizeTextWithState(value, secrets, limits, state)
    if (typeof value === 'boolean') return value
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value === 'bigint') return FAILURE_BIGINT
    if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return FAILURE_UNSUPPORTED
    if (typeof value !== 'object') return FAILURE_UNSUPPORTED
    if (ancestors.has(value)) return FAILURE_CIRCULAR
    if (Array.isArray(value)) {
      if (value.length === 0) return []
      ancestors.add(value)
      const output = []
      const limit = Math.min(value.length, limits.maxArrayItems)
      if (value.length > limit) state.truncated = true
      for (let index = 0; index < limit; index += 1) {
        let descriptor
        try {
          descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        } catch {
          descriptor = undefined
        }
        if (descriptor === undefined) {
          output.push(null)
          continue
        }
        if (!Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
          output.push(FAILURE_ACCESSOR_OMITTED)
          state.omitted += 1
          continue
        }
        if (hiddenBlockType(descriptor.value) !== null) {
          state.omitted += 1
          continue
        }
        output.push(visit(descriptor.value, depth + 1))
      }
      if (value.length > limit) output.push(FAILURE_ARRAY_EXHAUSTED)
      ancestors.delete(value)
      return output
    }
    if (!isPlainRecord(value)) return FAILURE_UNSUPPORTED
    ancestors.add(value)
    const entries = ownDataEntries(value)
    const output = {}
    const limit = Math.min(entries.length, limits.maxObjectKeys)
    if (entries.length > limit) {
      state.truncated = true
      state.objectBudgetHit = true
    }
    for (let index = 0; index < limit; index += 1) {
      const [key, child] = entries[index]
      if (isForbiddenFailureKey(key)) {
        defineData(output, key, FAILURE_REDACTED)
        state.redactedKeys += 1
        continue
      }
      if (child === ACCESSOR_SENTINEL) {
        defineData(output, key, FAILURE_ACCESSOR_OMITTED)
        state.omitted += 1
        continue
      }
      if (hiddenBlockType(child) !== null) {
        state.omitted += 1
        continue
      }
      const safeKey = truncateChars(sanitizeTextWithState(key, secrets, { ...limits, maxStringLength: limits.maxKeyLength }, state), limits.maxKeyLength, state)
      const safeChild = visit(child, depth + 1)
      defineData(output, safeKey.length > 0 ? safeKey : 'key', safeChild)
    }
    if (entries.length > limit) defineData(output, '[TRUNCATED]', FAILURE_OBJECT_EXHAUSTED)
    ancestors.delete(value)
    return output
  }

  return visit(input, 0)
}

function defineData(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
}

/** 返回脱敏后的值 + 计数元数据；绝不抛（结构遍历异常也收敛为固定占位）。 */
export function sanitizeFailureValueWithMeta(input, options = {}) {
  const state = {
    nodes: 0,
    redactedKeys: 0,
    redactedText: 0,
    omitted: 0,
    truncated: false,
    budgetHit: false,
    depthHit: false,
    objectBudgetHit: false,
  }
  try {
    if (hiddenBlockType(input) !== null) {
      return { value: null, stats: { ...state, omitted: state.omitted + 1 } }
    }
    const value = sanitizeValueInternal(input, options, state)
    return { value: value === undefined ? null : value, stats: state }
  } catch {
    return { value: FAILURE_UNSUPPORTED, stats: { ...state, truncated: true } }
  }
}

export function sanitizeFailureValue(input, options = {}) {
  return sanitizeFailureValueWithMeta(input, options).value
}
