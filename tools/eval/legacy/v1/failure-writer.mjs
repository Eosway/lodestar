/**
 * Legacy v1 失败留证 writer（security-review 100 R1/R3–R8）。
 *
 * 仅 legacy/v1 独占。默认不写、不探测路径；必须由 gate 显式放行。所有投影/脱敏/限额
 * 在内存完成，之后才在固定安全根内独占创建新目录并以 wx + 0600 写固定 allowlist 文件。
 * capture 永不抛、不改主结果，失败只清理本次创建且 realpath 仍在安全根内的对象。
 */
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { projectLegacyFailureFacts } from './failure-projection.mjs'
import { FAILURE_TRUNCATED, readOwnData, sanitizeFailureText, sanitizeFailureValueWithMeta } from './failure-sanitizer.mjs'

export const FAILURE_DUMP_SCHEMA_VERSION = 1
export const FAILURE_DUMP_FILES = Object.freeze(['meta.json', 'entries.json', 'turns.json', 'stats.json', 'approvals.json', 'inputs.json', 'server.log'])
export const MAX_FAILURE_DUMP_FILES = FAILURE_DUMP_FILES.length
export const FAILURE_DUMP_SEGMENTS = Object.freeze(['.local', 'task', 'evals', 'failures'])

export const DEFAULT_FAILURE_DUMP_LIMITS = Object.freeze({
  maxJsonFileBytes: 128 * 1024,
  maxServerLogBytes: 64 * 1024,
  maxCaseBytes: 512 * 1024,
  maxRunBytes: 4 * 1024 * 1024,
  maxFilesPerCase: MAX_FAILURE_DUMP_FILES,
  maxDumpsPerRun: 200,
  maxEntries: 200,
  maxTurns: 50,
  maxApprovals: 100,
  maxInputs: 100,
  maxStubHits: 100,
  maxToolCalls: 20,
  maxTools: 50,
  maxPathChars: 256,
  maxStringChars: 2048,
  maxSanitizerDepth: 8,
  maxSanitizerNodes: 2000,
  maxSanitizerArrayItems: 100,
  maxSanitizerObjectKeys: 100,
})

const SAFE_SHA = /^[0-9a-f]{7,64}$/
const SAFE_CASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const SERVER_LOG_TRUNCATED_MARKER = '[TRUNCATED]'

const OMITTED_FIELDS = Object.freeze({
  'meta.json': ['caseSpec.turns.input', 'caseSpec.turns.actions.values', 'caseSpec.expect'],
  'entries.json': ['entries.text', 'entries.arguments', 'entries.result', 'entries.privateState'],
  'turns.json': ['turns.input', 'turns.reply', 'turns.values', 'turns.error.message'],
  'stats.json': ['stub.rawBody', 'stub.headers'],
  'approvals.json': ['approvals.bodyHead', 'approvals.error'],
  'inputs.json': ['inputs.values', 'inputs.bodyHead', 'inputs.idempotencyKey', 'inputs.error'],
})

class FixedWriterError extends Error {
  constructor(code) {
    super(code)
    this.name = 'FixedWriterError'
    this.writerCode = code
  }
}

function fixedError(code) {
  return new FixedWriterError(code)
}

function positiveLimit(value, fallback) {
  if (!Number.isSafeInteger(value) || value <= 0) return fallback
  return Math.min(value, fallback)
}

function normalizeLimits(input) {
  const raw = input !== null && typeof input === 'object' ? input : {}
  const pick = (names, fallback) => {
    for (const name of names) {
      const value = raw[name]
      if (Number.isSafeInteger(value) && value > 0) return positiveLimit(value, fallback)
    }
    return fallback
  }
  return {
    maxJsonFileBytes: pick(['maxJsonFileBytes', 'maxFileBytes', 'jsonFileBytes'], DEFAULT_FAILURE_DUMP_LIMITS.maxJsonFileBytes),
    maxServerLogBytes: pick(['maxServerLogBytes', 'maxLogBytes'], DEFAULT_FAILURE_DUMP_LIMITS.maxServerLogBytes),
    maxCaseBytes: pick(['maxCaseBytes'], DEFAULT_FAILURE_DUMP_LIMITS.maxCaseBytes),
    maxRunBytes: pick(['maxRunBytes', 'maxTotalBytes'], DEFAULT_FAILURE_DUMP_LIMITS.maxRunBytes),
    maxFilesPerCase: pick(['maxFilesPerCase'], MAX_FAILURE_DUMP_FILES),
    maxDumpsPerRun: pick(['maxDumpsPerRun', 'maxDumps'], DEFAULT_FAILURE_DUMP_LIMITS.maxDumpsPerRun),
    maxEntries: pick(['maxEntries'], DEFAULT_FAILURE_DUMP_LIMITS.maxEntries),
    maxTurns: pick(['maxTurns'], DEFAULT_FAILURE_DUMP_LIMITS.maxTurns),
    maxApprovals: pick(['maxApprovals'], DEFAULT_FAILURE_DUMP_LIMITS.maxApprovals),
    maxInputs: pick(['maxInputs'], DEFAULT_FAILURE_DUMP_LIMITS.maxInputs),
    maxStubHits: pick(['maxStubHits'], DEFAULT_FAILURE_DUMP_LIMITS.maxStubHits),
    maxToolCalls: pick(['maxToolCalls'], DEFAULT_FAILURE_DUMP_LIMITS.maxToolCalls),
    maxTools: pick(['maxTools'], DEFAULT_FAILURE_DUMP_LIMITS.maxTools),
    maxPathChars: pick(['maxPathChars'], DEFAULT_FAILURE_DUMP_LIMITS.maxPathChars),
    maxStringChars: pick(['maxStringChars'], DEFAULT_FAILURE_DUMP_LIMITS.maxStringChars),
    maxSanitizerDepth: pick(['maxSanitizerDepth', 'maxDepth'], DEFAULT_FAILURE_DUMP_LIMITS.maxSanitizerDepth),
    maxSanitizerNodes: pick(['maxSanitizerNodes', 'maxNodes'], DEFAULT_FAILURE_DUMP_LIMITS.maxSanitizerNodes),
    maxSanitizerArrayItems: pick(['maxSanitizerArrayItems', 'maxArrayItems'], DEFAULT_FAILURE_DUMP_LIMITS.maxSanitizerArrayItems),
    maxSanitizerObjectKeys: pick(['maxSanitizerObjectKeys', 'maxObjectKeys'], DEFAULT_FAILURE_DUMP_LIMITS.maxSanitizerObjectKeys),
  }
}

function defaultFsImpl() {
  return {
    lstat(path) {
      return lstatSync(path)
    },
    realpath(path) {
      return typeof realpathSync.native === 'function' ? realpathSync.native(path) : realpathSync(path)
    },
    mkdir(path, mode) {
      mkdirSync(path, { mode })
    },
    writeFileExclusive(path, text, mode) {
      writeFileSync(path, text, { encoding: 'utf8', flag: 'wx', mode })
    },
    unlink(path) {
      unlinkSync(path)
    },
    rmdir(path) {
      rmdirSync(path)
    },
  }
}

function mergeFs(fsImpl) {
  const base = defaultFsImpl()
  if (fsImpl === undefined || fsImpl === null) return base
  if (typeof fsImpl !== 'object') return base
  for (const name of Object.keys(base)) {
    if (typeof fsImpl[name] === 'function') base[name] = fsImpl[name]
  }
  return base
}

function isLinkStat(info) {
  if (info === null || info === undefined) return false
  if (typeof info.isSymbolicLink === 'function' && info.isSymbolicLink()) return true
  if (typeof info.isReparsePoint === 'function' && info.isReparsePoint()) return true
  return false
}

function isDirectoryStat(info) {
  return info !== null && info !== undefined && typeof info.isDirectory === 'function' && info.isDirectory() === true
}

function isRegularFileStat(info) {
  return info !== null && info !== undefined && typeof info.isFile === 'function' && info.isFile() === true
}

function lstatOrNull(fs, path) {
  try {
    return fs.lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

function realPathOf(fs, path) {
  return fs.realpath(path)
}

function isStrictlyWithin(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function validateBaseRoot(fs, rootPath) {
  if (typeof rootPath !== 'string' || rootPath.length === 0 || rootPath.includes('\0') || !isAbsolute(rootPath)) {
    throw fixedError('invalid_root')
  }
  let info
  try {
    info = fs.lstat(rootPath)
  } catch {
    throw fixedError('invalid_root')
  }
  if (isLinkStat(info)) throw fixedError('root_symlink_rejected')
  if (!isDirectoryStat(info)) throw fixedError('invalid_root')
  let real
  try {
    real = realPathOf(fs, rootPath)
  } catch {
    throw fixedError('invalid_root')
  }
  if (typeof real !== 'string' || real.length === 0 || !isAbsolute(real)) throw fixedError('invalid_root')
  return real
}

function ensureControlledChain(fs, baseReal, segments, state) {
  let parentReal = baseReal
  for (const segment of segments) {
    if (typeof segment !== 'string' || segment.length === 0 || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\')) {
      throw fixedError('containment_failed')
    }
    const current = join(parentReal, segment)
    let info = lstatOrNull(fs, current)
    if (info === null) {
      try {
        fs.mkdir(current, 0o700)
        state.createdDirs.push(current)
      } catch (error) {
        if (error?.code !== 'EEXIST') throw fixedError('mkdir_failed')
      }
      info = lstatOrNull(fs, current)
      if (info === null) throw fixedError('mkdir_failed')
    }
    if (isLinkStat(info)) throw fixedError('symlink_rejected')
    if (!isDirectoryStat(info)) throw fixedError('not_directory')
    let real
    try {
      real = realPathOf(fs, current)
    } catch {
      throw fixedError('containment_failed')
    }
    if (!isStrictlyWithin(parentReal, real)) throw fixedError('containment_failed')
    parentReal = real
  }
  return parentReal
}

function validateSha(sha) {
  if (typeof sha !== 'string' || !SAFE_SHA.test(sha)) throw fixedError('invalid_sha')
}

function validateCaseId(caseId) {
  if (typeof caseId !== 'string' || caseId.length === 0 || caseId.length > 64) throw fixedError('invalid_case_id')
  if (caseId === '.' || caseId === '..' || caseId.endsWith('.') || caseId.endsWith(' ')) throw fixedError('invalid_case_id')
  if (WINDOWS_RESERVED.test(caseId)) throw fixedError('invalid_case_id')
  if (!SAFE_CASE_ID.test(caseId)) throw fixedError('invalid_case_id')
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8')
}

function takeUtf8Tail(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return { text, truncated: false }
  let start = bytes.length - maxBytes
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1
  return { text: bytes.subarray(start).toString('utf8'), truncated: true }
}

function trustedSecretStrings(secrets) {
  if (!Array.isArray(secrets)) return []
  return [...new Set(secrets.filter((item) => typeof item === 'string' && item.length >= 4))].sort((left, right) => right.length - left.length)
}

/** 有界读取日志尾部：字符串只 slice 尾部窗口；数组从尾按行收集，不 join/复制全量日志。 */
function serverLogTailWindow(facts, maxChars) {
  const raw = readOwnData(facts, 'serverLog')
  if (typeof raw === 'string') {
    if (raw.length <= maxChars) return { text: raw, truncated: false }
    let start = raw.length - maxChars
    const code = raw.charCodeAt(start)
    if (code >= 0xdc00 && code <= 0xdfff) start += 1
    return { text: raw.slice(start), truncated: true }
  }
  if (!Array.isArray(raw)) return { text: '', truncated: false }
  let length = 0
  try {
    const descriptor = Object.getOwnPropertyDescriptor(raw, 'length')
    if (descriptor !== undefined && Number.isSafeInteger(descriptor.value) && descriptor.value >= 0) length = Math.min(descriptor.value, 100000)
  } catch {
    return { text: '', truncated: false }
  }
  const parts = []
  let remaining = maxChars
  let truncated = false
  for (let index = length - 1; index >= 0; index -= 1) {
    const value = readOwnData(raw, String(index))
    const line = typeof value === 'string' ? value : ''
    if (line.length > remaining) {
      let start = line.length - remaining
      const code = line.charCodeAt(start)
      if (code >= 0xdc00 && code <= 0xdfff) start += 1
      parts.push(line.slice(start))
      truncated = true
      break
    }
    parts.push(line)
    remaining -= line.length
    if (index > 0) {
      if (remaining <= 0) {
        truncated = true
        break
      }
      parts.push('\n')
      remaining -= 1
    }
  }
  parts.reverse()
  return { text: parts.join(''), truncated }
}

function buildServerLog(facts, limits, secrets) {
  const trustedSecrets = trustedSecretStrings(secrets)
  const longestSecretChars = trustedSecrets.reduce((longest, secret) => Math.max(longest, secret.length), 0)
  const overlapChars = Math.max(4096, longestSecretChars + 512)
  const window = serverLogTailWindow(facts, limits.maxServerLogBytes + overlapChars)
  const sanitized = sanitizeFailureText(window.text, { secrets: trustedSecrets, maxStringLength: Number.MAX_SAFE_INTEGER })
  let text = sanitized
  let truncated = window.truncated || sanitized.includes(FAILURE_TRUNCATED)
  if (truncated) {
    const marker = `${SERVER_LOG_TRUNCATED_MARKER}\n`
    if (limits.maxServerLogBytes <= byteLength(marker)) {
      text = takeUtf8Tail(`${sanitized}\n${marker}`, limits.maxServerLogBytes).text
    } else {
      const suffix = `\n${marker}`
      const prefix = takeUtf8Tail(sanitized, limits.maxServerLogBytes - byteLength(suffix)).text
      text = `${prefix}${suffix}`
    }
  } else if (byteLength(sanitized) > limits.maxServerLogBytes) {
    truncated = true
    text = takeUtf8Tail(`${sanitized}\n${SERVER_LOG_TRUNCATED_MARKER}\n`, limits.maxServerLogBytes).text
  }
  return { text, bytes: byteLength(text), truncated }
}

function wrapper(fileName, payload, truncated) {
  const omitted = [...OMITTED_FIELDS[fileName]]
  if (truncated) omitted.push(`${fileName}.tail`)
  return {
    schemaVersion: FAILURE_DUMP_SCHEMA_VERSION,
    kind: 'legacy-failure-dump',
    file: fileName.replace(/\.(json|log)$/, ''),
    redacted: true,
    truncated: truncated === true,
    omitted,
    ...payload,
  }
}

function serializeJson(value) {
  try {
    return `${JSON.stringify(value, null, 2)}\n`
  } catch {
    return null
  }
}

function fitJsonFile(fileName, value, collectionKey, limits) {
  const baseOmitted = [...(Array.isArray(value.omitted) ? value.omitted : [])]
  const initialText = serializeJson(value)
  if (initialText === null) return null
  if (byteLength(initialText) <= limits.maxJsonFileBytes) {
    return { fileName, text: initialText, bytes: byteLength(initialText), object: value }
  }
  const collection = collectionKey === null ? null : value[collectionKey]
  if (!Array.isArray(collection) || collection.length === 0) return null
  const omitted = [...new Set([...baseOmitted, `${fileName}.tail`])]
  const makeCandidate = (count) => ({ ...value, truncated: true, omitted, [collectionKey]: collection.slice(0, count) })
  let low = 0
  let high = collection.length
  let best = null
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const candidate = makeCandidate(middle)
    const text = serializeJson(candidate)
    if (text !== null && byteLength(text) <= limits.maxJsonFileBytes) {
      best = { fileName, text, bytes: byteLength(text), object: candidate }
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return best
}

function sanitizeWrapper(value, limits, secrets) {
  const result = sanitizeFailureValueWithMeta(value, {
    secrets,
    maxDepth: limits.maxSanitizerDepth,
    maxNodes: limits.maxSanitizerNodes,
    maxArrayItems: limits.maxSanitizerArrayItems,
    maxObjectKeys: limits.maxSanitizerObjectKeys,
    maxStringLength: limits.maxStringChars,
    maxKeyLength: 128,
  })
  const sanitized = result.value
  if (result.stats.truncated || result.stats.budgetHit || result.stats.depthHit || result.stats.objectBudgetHit) {
    if (sanitized !== null && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
      sanitized.truncated = true
      const omitted = Array.isArray(sanitized.omitted) ? [...sanitized.omitted] : []
      if (!omitted.includes('sanitizer_budget')) omitted.push('sanitizer_budget')
      sanitized.omitted = omitted
    }
  }
  return sanitized
}

function trimSanitizedCodePoints(value, maxChars) {
  if (typeof value !== 'string' || value.length <= maxChars) return { value, changed: false }
  const chars = Array.from(value)
  if (chars.length <= maxChars) return { value, changed: false }
  return { value: chars.slice(0, maxChars).join(''), changed: true }
}

/** 仅在 sanitize 之后裁剪已脱敏的 stub path/key；绝不对 raw path 先裁剪。 */
function trimSanitizedStubPaths(wrapperValue, maxChars) {
  let changed = false
  const stub = wrapperValue?.stub
  if (stub === null || typeof stub !== 'object') return
  const trimField = (object, key) => {
    if (object === null || typeof object !== 'object' || typeof object[key] !== 'string') return
    const trimmed = trimSanitizedCodePoints(object[key], maxChars)
    if (trimmed.changed) {
      object[key] = trimmed.value
      changed = true
    }
  }
  for (const item of Array.isArray(stub.counters?.hits) ? stub.counters.hits : []) trimField(item, 'key')
  for (const item of Array.isArray(stub.hits) ? stub.hits : []) trimField(item, 'path')
  for (const item of Array.isArray(stub.misses) ? stub.misses : []) trimField(item, 'path')
  if (changed) {
    wrapperValue.truncated = true
    const omitted = Array.isArray(wrapperValue.omitted) ? [...wrapperValue.omitted] : []
    if (!omitted.includes('stats.json.path_tail')) omitted.push('stats.json.path_tail')
    wrapperValue.omitted = omitted
  }
}

function cleanupCreated(fs, state) {
  let complete = true
  for (const file of [...state.attemptedFiles].reverse()) {
    try {
      const info = lstatOrNull(fs, file)
      if (info === null) continue
      if (isLinkStat(info) || !isRegularFileStat(info)) {
        complete = false
        continue
      }
      const real = realPathOf(fs, file)
      if (!isStrictlyWithin(state.anchorReal, real)) {
        complete = false
        continue
      }
      fs.unlink(file)
    } catch {
      complete = false
    }
  }
  for (const dir of [...state.createdDirs].reverse()) {
    try {
      const info = lstatOrNull(fs, dir)
      if (info === null) continue
      if (isLinkStat(info) || !isDirectoryStat(info)) {
        complete = false
        continue
      }
      const real = realPathOf(fs, dir)
      if (!isStrictlyWithin(state.anchorReal, real)) {
        complete = false
        continue
      }
      fs.rmdir(dir)
    } catch {
      complete = false
    }
  }
  return complete
}

function planCaseFiles({ caseId, facts, normalizedLimits, secrets }) {
  const projection = projectLegacyFailureFacts({ caseId, facts, limits: normalizedLimits })
  const specs = [
    ['meta.json', wrapper('meta.json', projection.meta, Object.values(projection.truncated).some(Boolean)), null],
    ['entries.json', wrapper('entries.json', { entries: projection.entries }, projection.truncated.entries), 'entries'],
    ['turns.json', wrapper('turns.json', { turns: projection.turns }, projection.truncated.turns), 'turns'],
    ['stats.json', wrapper('stats.json', { stub: projection.stats }, projection.truncated.stats), null],
    ['approvals.json', wrapper('approvals.json', { approvals: projection.approvals }, projection.truncated.approvals), 'approvals'],
    ['inputs.json', wrapper('inputs.json', { inputs: projection.inputs }, projection.truncated.inputs), 'inputs'],
  ]
  const objects = new Map()
  for (const [fileName, rawWrapper, collectionKey] of specs) {
    const sanitized = sanitizeWrapper(rawWrapper, normalizedLimits, secrets)
    if (sanitized === null || typeof sanitized !== 'object' || Array.isArray(sanitized)) throw fixedError('sanitize_failed')
    if (fileName === 'stats.json') trimSanitizedStubPaths(sanitized, normalizedLimits.maxPathChars)
    objects.set(fileName, { object: sanitized, collectionKey })
  }
  const fitted = new Map()
  for (const [fileName, { object, collectionKey }] of objects) {
    const result = fitJsonFile(fileName, object, collectionKey, normalizedLimits)
    if (result === null) throw fixedError('limit_exceeded')
    fitted.set(fileName, result)
  }
  let log = buildServerLog(facts, normalizedLimits, secrets)
  const totalBytes = () => [...fitted.values()].reduce((sum, item) => sum + item.bytes, 0) + log.bytes
  if (totalBytes() > normalizedLimits.maxCaseBytes) {
    const optionalOrder = ['stats.json', 'approvals.json', 'inputs.json', 'entries.json', 'turns.json']
    const dropped = []
    let total = totalBytes()
    while (total > normalizedLimits.maxCaseBytes && optionalOrder.length > 0) {
      const next = optionalOrder.shift()
      const item = fitted.get(next)
      if (item === undefined) continue
      fitted.delete(next)
      dropped.push(next)
      if (dropped.length > 0) {
        const metaItem = fitted.get('meta.json')
        const meta = {
          ...metaItem.object,
          truncated: true,
          omitted: [...new Set([...(metaItem.object.omitted ?? []), ...dropped.map((name) => `${name}.omitted`)])],
        }
        const text = serializeJson(meta)
        if (text === null || byteLength(text) > normalizedLimits.maxJsonFileBytes) throw fixedError('limit_exceeded')
        fitted.set('meta.json', { fileName: 'meta.json', text, bytes: byteLength(text), object: meta })
      }
      total = totalBytes()
    }
    if (total > normalizedLimits.maxCaseBytes) {
      const availableForLog = normalizedLimits.maxCaseBytes - [...fitted.values()].reduce((sum, item) => sum + item.bytes, 0)
      if (availableForLog < 0) throw fixedError('limit_exceeded')
      const currentLogBytes = log.bytes
      if (currentLogBytes > availableForLog) {
        if (availableForLog === 0) log = { text: '', bytes: 0, truncated: true }
        else {
          const adjustedLimits = { ...normalizedLimits, maxServerLogBytes: availableForLog }
          log = buildServerLog(facts, adjustedLimits, secrets)
        }
      }
      if (totalBytes() > normalizedLimits.maxCaseBytes) throw fixedError('limit_exceeded')
    }
  }
  const files = []
  for (const fileName of FAILURE_DUMP_FILES) {
    if (fileName === 'server.log') {
      files.push({ fileName, text: log.text, bytes: log.bytes, truncated: log.truncated })
    } else {
      const item = fitted.get(fileName)
      if (item === undefined) continue
      files.push({ fileName, text: item.text, bytes: item.bytes, truncated: item.object.truncated === true })
    }
  }
  if (files.length > MAX_FAILURE_DUMP_FILES || files.length > normalizedLimits.maxFilesPerCase) throw fixedError('limit_exceeded')
  const bytes = files.reduce((sum, item) => sum + item.bytes, 0)
  if (bytes > normalizedLimits.maxCaseBytes) throw fixedError('limit_exceeded')
  return { files, bytes }
}

function resolveGate(options) {
  return options.gate
}

function buildWriter(options, mode) {
  const normalizedLimits = normalizeLimits(options.limits)
  const fs = mergeFs(options.fsImpl)
  const gate = resolveGate(options)
  const secrets = Array.isArray(options.secrets) ? options.secrets : []
  const randomHex = mode === 'test' && typeof options.randomHex === 'function' ? options.randomHex : () => randomBytes(8).toString('hex')
  const trustedRoot = mode === 'test' ? options.sandboxRoot : options.repoRoot
  let runBytes = 0
  let dumpCount = 0

  function capture({ sha, caseId, facts } = {}) {
    if (gate?.enabled !== true) {
      return { written: false, code: gate?.reason === 'disabled_ci' ? 'disabled_ci' : 'default_disabled' }
    }
    const state = { createdDirs: [], attemptedFiles: [], anchorReal: null }
    let baseCode
    try {
      if (dumpCount >= normalizedLimits.maxDumpsPerRun) return { written: false, code: 'skipped_dump_limit' }
      validateSha(sha)
      validateCaseId(caseId)
      const baseReal = validateBaseRoot(fs, trustedRoot)
      state.anchorReal = baseReal
      const plan = planCaseFiles({ caseId, facts, normalizedLimits, secrets })
      if (runBytes + plan.bytes > normalizedLimits.maxRunBytes) return { written: false, code: 'skipped_total_limit' }
      if (plan.files.length > MAX_FAILURE_DUMP_FILES) return { written: false, code: 'limit_exceeded' }

      const rootReal = ensureControlledChain(fs, baseReal, FAILURE_DUMP_SEGMENTS, state)
      if (!isStrictlyWithin(baseReal, rootReal)) throw fixedError('containment_failed')
      const shaReal = ensureControlledChain(fs, rootReal, [sha], state)
      if (!isStrictlyWithin(rootReal, shaReal)) throw fixedError('containment_failed')

      let caseDirName = null
      let caseReal = null
      for (let attempt = 0; attempt < 16 && caseDirName === null; attempt += 1) {
        const suffix = randomHex()
        if (typeof suffix !== 'string' || !/^[0-9a-f]{8,32}$/.test(suffix)) throw fixedError('mkdir_failed')
        const candidateName = `${caseId}-${suffix}`
        const candidate = join(shaReal, candidateName)
        if (!isStrictlyWithin(shaReal, candidate)) throw fixedError('containment_failed')
        try {
          fs.mkdir(candidate, 0o700)
          state.createdDirs.push(candidate)
          caseDirName = candidateName
        } catch (error) {
          if (error?.code === 'EEXIST') continue
          throw fixedError('mkdir_failed')
        }
        const info = lstatOrNull(fs, candidate)
        if (info === null) throw fixedError('mkdir_failed')
        if (isLinkStat(info)) throw fixedError('symlink_rejected')
        if (!isDirectoryStat(info)) throw fixedError('not_directory')
        caseReal = realPathOf(fs, candidate)
        if (!isStrictlyWithin(shaReal, caseReal) || !isStrictlyWithin(rootReal, caseReal)) throw fixedError('containment_failed')
      }
      if (caseDirName === null || caseReal === null) throw fixedError('mkdir_failed')

      for (const file of plan.files) {
        if (!FAILURE_DUMP_FILES.includes(file.fileName)) throw fixedError('invalid_file_name')
        const target = resolve(caseReal, file.fileName)
        const rel = relative(caseReal, target)
        if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw fixedError('containment_failed')
        const existing = lstatOrNull(fs, target)
        if (existing !== null) {
          if (isLinkStat(existing)) throw fixedError('symlink_rejected')
          throw fixedError('file_exists')
        }
        state.attemptedFiles.push(target)
        try {
          fs.writeFileExclusive(target, file.text, 0o600)
        } catch (error) {
          if (error?.code === 'EEXIST') {
            state.attemptedFiles.pop()
            throw fixedError('file_exists')
          }
          throw fixedError('write_failed')
        }
        const writtenInfo = lstatOrNull(fs, target)
        if (writtenInfo === null || isLinkStat(writtenInfo) || !isRegularFileStat(writtenInfo)) throw fixedError('write_failed')
        const writtenReal = realPathOf(fs, target)
        if (!isStrictlyWithin(caseReal, writtenReal) || !isStrictlyWithin(rootReal, writtenReal)) throw fixedError('containment_failed')
      }
      runBytes += plan.bytes
      dumpCount += 1
      return {
        written: true,
        relativeDir: `${sha}/${caseDirName}`,
        files: plan.files.map((file) => file.fileName),
        bytes: plan.bytes,
      }
    } catch (error) {
      baseCode = error instanceof FixedWriterError ? error.writerCode : 'write_failed'
      const cleaned = state.anchorReal === null ? true : cleanupCreated(fs, state)
      return { written: false, code: cleaned ? baseCode : `${baseCode}_cleanup_incomplete` }
    }
  }

  return Object.freeze({ capture })
}

/** 生产入口：只接受可信 repoRoot；固定根 `<repoRoot>/.local/task/evals/failures`。 */
export function createLegacyFailureWriter(options = {}) {
  return buildWriter(options, 'production')
}

/** 仅 selftest 使用的 sandbox 工厂；production CLI/runner 不暴露该选项。 */
export function createLegacyFailureWriterForTest(options = {}) {
  return buildWriter(options, 'test')
}
