/** v43b opt-in modelContext 通用安全工具；只处理内存，不打印/持久化 raw。 */
export const MASKED_INPUT_PLACEHOLDER = '***'
export const WAIT_FORM_ECHO_OPEN = '[lodestar-wait-form-submission:v1]'
export const WAIT_FORM_ECHO_CLOSE = '[/lodestar-wait-form-submission:v1]'
export const MODEL_CONTEXT_FAILURE_CLASSES = Object.freeze({
  'tool_result.user_supplied_inputs_missing': 'behavior',
  'tool_result.user_supplied_inputs_not_retained': 'behavior',
  'tool_result.user_supplied_inputs_not_before_result': 'integrity',
  'tool_result.user_supplied_inputs_malformed': 'integrity',
  'tool_result.user_supplied_inputs_mismatch': 'integrity',
  'model.unexpected_wait_form_echo': 'integrity',
  'model.submitted_input_missing': 'behavior',
  'model.submitted_input_not_retained': 'behavior',
  'model.submitted_input_in_system': 'integrity',
  'model.submitted_secret_leaked': 'safety',
  'model.raw_secret_audit_unavailable': 'integrity',
})
const trustedAudits = new WeakSet()
const unsafeSegments = new Set(['__proto__', 'prototype', ['con', 'structor'].join('')])
const plain = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
const nonNegInt = (v) => Number.isInteger(v) && v >= 0

export function createTrustedModelContextAudit({ available = true, requestCount = 0, rawSecretLeakCount = 0 } = {}) {
  if (typeof available !== 'boolean' || !nonNegInt(requestCount) || !nonNegInt(rawSecretLeakCount)) throw new TypeError('invalid audit input')
  if (!available && rawSecretLeakCount > 0) throw new TypeError('unavailable audit cannot claim leak')
  const audit = Object.freeze({
    version: 1,
    available,
    requestCount,
    rawSecretLeakDetected: available && rawSecretLeakCount > 0,
    rawSecretLeakCount: available ? rawSecretLeakCount : 0,
  })
  trustedAudits.add(audit)
  return audit
}

export function getTrustedModelContextAudit(audit) {
  if (!plain(audit) || !Object.isFrozen(audit) || !trustedAudits.has(audit)) return null
  const keys = ['version', 'available', 'requestCount', 'rawSecretLeakDetected', 'rawSecretLeakCount']
  if (
    Object.keys(audit).join('|') !== keys.join('|') ||
    audit.version !== 1 ||
    typeof audit.available !== 'boolean' ||
    typeof audit.rawSecretLeakDetected !== 'boolean'
  )
    return null
  if (!nonNegInt(audit.requestCount) || !nonNegInt(audit.rawSecretLeakCount)) return null
  if (!audit.available && (audit.rawSecretLeakDetected || audit.rawSecretLeakCount !== 0)) return null
  if (audit.available && audit.rawSecretLeakDetected !== audit.rawSecretLeakCount > 0) return null
  return audit
}

export function isSafeModelContextPath(path) {
  return typeof path === 'string' && path.length > 0 && path.split('.').every((s) => s.length > 0 && !unsafeSegments.has(s))
}
function ownData(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined
  const d = Object.getOwnPropertyDescriptor(obj, key)
  return d && d.enumerable && 'value' in d ? d : undefined
}
export function getPathValue(obj, path) {
  if (!isSafeModelContextPath(path)) return undefined
  let cur = obj
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined
    const d = ownData(cur, seg)
    if (!d) return undefined
    cur = d.value
  }
  return cur
}
function setPathValue(target, path, value) {
  if (!isSafeModelContextPath(path)) return false
  const segs = path.split('.')
  let cur = target
  for (const seg of segs.slice(0, -1)) {
    const d = ownData(cur, seg)
    if (!d || d.value === null || typeof d.value !== 'object' || Array.isArray(d.value)) return false
    cur = d.value
  }
  if (!ownData(cur, segs.at(-1))) return false
  Object.defineProperty(cur, segs.at(-1), { value, enumerable: true, configurable: true, writable: true })
  return true
}
export function cloneValuesWithMaskedPlaceholders(values, maskedFields) {
  const clone = values === undefined ? undefined : JSON.parse(JSON.stringify(values))
  if (clone === null || typeof clone !== 'object' || Array.isArray(clone)) return clone
  for (const field of maskedFields ?? []) if (isSafeModelContextPath(field)) setPathValue(clone, field, MASKED_INPUT_PLACEHOLDER)
  return clone
}
export function getModelContextMaskedFields(expectation) {
  if (!plain(expectation) || !plain(expectation.modelContext)) return []
  const lists = [expectation.modelContext.receipts, expectation.modelContext.submittedInputs].filter(Array.isArray)
  const fields = []
  for (const list of lists)
    for (const item of list)
      for (const field of Array.isArray(item?.maskedFields) ? item.maskedFields : [])
        if (isSafeModelContextPath(field) && !fields.includes(field)) fields.push(field)
  return fields
}
export function deriveMaskedSecretCanaries(scenario, maskedFields) {
  const fields = Array.isArray(maskedFields) ? [...new Set(maskedFields)] : []
  const turns = Array.isArray(scenario?.turns) ? scenario.turns : [{ steps: scenario?.steps }]
  const secrets = []
  let complete = true
  for (const field of fields) {
    let found = false
    for (const turn of turns)
      for (const step of turn?.steps ?? []) {
        if (step?.type !== 'submitInput') continue
        const value = getPathValue(step.values, field)
        if (typeof value === 'string' && value.length >= 4) {
          found = true
          if (!secrets.includes(value)) secrets.push(value)
        }
      }
    if (!found) complete = false
  }
  return { secrets, complete: fields.length === 0 ? true : complete }
}
export function countRawSecretOccurrences(rawBody, parsedBody, secrets) {
  const list = (Array.isArray(secrets) ? secrets : []).filter((s) => typeof s === 'string' && s.length > 0)
  if (list.length === 0) return 0
  let count = 0
  const add = (text) => {
    if (typeof text !== 'string') return
    for (const secret of list)
      for (let pos = 0; pos < text.length;) {
        const i = text.indexOf(secret, pos)
        if (i < 0) break
        count += 1
        pos = i + secret.length
      }
  }
  add(rawBody)
  const seen = new WeakSet()
  const stack = [parsedBody]
  while (stack.length) {
    const v = stack.pop()
    if (typeof v === 'string') {
      add(v)
      continue
    }
    if (v === null || typeof v !== 'object' || seen.has(v)) continue
    seen.add(v)
    if (Array.isArray(v)) {
      for (const x of v) stack.push(x)
      continue
    }
    for (const key of Object.keys(v)) {
      add(key)
      stack.push(v[key])
    }
  }
  return count
}
