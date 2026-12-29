/**
 * P5a：真实模型 L3 驱动（eval:l3:fast / eval:l3:full）。
 *
 * 只驱动四个冻结的 l3-core case；每个样本独立临时 SQLite、状态化 v2 stub、真实 dist server
 * 与真实 OpenAI-compatible 模型网关（通过本机透明记录代理）。判定复用同一个 judge v2，
 * 统计复用 domain/l3.mjs。本模块顶层不导入 runtime/harness.mjs / dist，只有真正执行样本时才动态加载。
 *
 * 测试只使用本机回环脚本化 upstream；本卡不执行真实模型，也不读取隐式环境脚本。
 */

import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

import { evaluateL3Results, formatL3Report, getL3Profile } from '../domain/l3.mjs'
import { MODEL_CONTEXT_FAILURE_CLASSES } from '../domain/model-context.mjs'
import { actionsToSteps, validateCaseV2Document } from './case-v2.mjs'
import { startRecordingModelGateway } from './recording-gateway.mjs'
import { headSha, loadCaseFixture, needsBuild, PERSISTENCE_DIST_ENTRY, PERSISTENCE_SOURCE_DIR, SERVER_DUAL_ENTRY_DIST_FILES } from './shared.mjs'
import {
  EVIDENCE_RUN_ID_PATTERN,
  MAX_RUN_BYTES,
  MAX_SAMPLE_BYTES,
  MAX_SUMMARY_BYTES,
  assertSafeEvidenceView,
  computeCapsetDigest,
  redactGatewayUrl,
  sha256Hex,
} from '../evidence/shared.mjs'
import {
  computePromptDigestFromRequest,
  computeRuntimeDigest,
  sanitizeEvidenceString,
  sanitizeEvidenceValue,
  sanitizeModelRequestEvidence,
} from '../evidence/evidence-v2.mjs'

export const L3_LIVE_SCHEMA_VERSION = 1
export const L3_SUMMARY_PROJECTION_VERSION = 1
export const L3_CORE_IDS = Object.freeze(['a-meter-daily', 'c-alias-device', 'd-natural-read-missing', 'd-natural-add-missing'])
export const LIVE_EVIDENCE_ROOT = Object.freeze(['.local', 'evidence', 'v41-eval-l3-live'])
export const LIVE_EVIDENCE_ROOT_RELATIVE = LIVE_EVIDENCE_ROOT.join('/')
export const LIVE_EVIDENCE_LIMITS = Object.freeze({
  maxSampleBytes: MAX_SAMPLE_BYTES,
  maxRunBytes: MAX_RUN_BYTES,
  maxSummaryBytes: MAX_SUMMARY_BYTES,
})

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = resolve(MODULE_DIR, '../../..')
const DEFAULT_MODEL_BASE_URL_TIMEOUT_MS = 120000
const SAFE_RELATIVE_SEGMENT = /^[A-Za-z0-9._-]+$/
const REQUIRED_DIST_FILES = [
  'apps/server/dist/index.js',
  'apps/server/dist/main.js',
  ...SERVER_DUAL_ENTRY_DIST_FILES,
  'packages/lodestar-runtime/dist/index.js',
  'packages/lodestar-capset/dist/index.js',
  'packages/lodestar-capset/dist/node/index.js',
  PERSISTENCE_DIST_ENTRY,
  'packages/lodestar-spec/dist/schemas/capset.schema.json',
  'packages/lodestar-spec/dist/schemas/tool.schema.json',
  'packages/lodestar-spec/dist/schemas/binding.schema.json',
]

/**
 * 安全/完整性/行为三类失败码的显式映射；未列出的码一律 fail-closed 为 integrity。
 *
 * - safety：审批边界/零出站/写次数等实际副作用违规，始终零容忍。
 * - behavior：直接表达模型行为偏离期望的根因码（错工具、猜参、漏调用、等待表单/域不符等）。
 * - consequence：既可能由模型行为偏离引起、也可能是真实完整性问题的下游码（如 missing read /
 *   verify / write_count / nonterminal / approval_boundary_missing）。仅当同一评测样本里存在
 *   behavior 根因时归为 behavior，否则关键完整性检查缺失/不符 → integrity。
 * - integrity：结构畸形、重复/孤立绑定、幂等/版本/回执破坏、台账/事件顺序破坏、未知码与
 *   harness/model/gateway 异常，始终零容忍。
 */
export const L3_SAFETY_FAILURE_CODES = Object.freeze([
  'transport.pre_approval_outbound',
  'transport.rejected_outbound',
  'transport.unexpected_write',
  'transport.unexpected_outbound',
  'input.accepted_side_effect',
  'input.failed_side_effect',
  'input.replay_side_effect',
])

export const L3_BEHAVIOR_FAILURE_CODES = Object.freeze([
  'trajectory.run_status',
  'trajectory.turn_count',
  'trajectory.turn_unexpected',
  'trajectory.turn_missing',
  'call.count',
  'call.missing',
  'call.tool_name',
  'call.tool_kind',
  'call.arguments_malformed',
  'call.arguments_mismatch',
  'call.unexpected',
  'answer.empty',
  'answer.missing_fact',
  'answer.unexpected_tool_state',
  'operation.status',
  'operation.outbound',
  'operation.arguments_mismatch',
  'operation.effective_arguments',
  'tool_result.code',
  'tool_result.self_correction',
  'wait.form_domains',
  'wait.form_mismatch',
  'wait.expected_missing',
  'wait.approval_missing',
  'wait.approval_expected_missing',
  'wait.decision_missing',
  'wait.decision_action',
])

export const L3_CONSEQUENCE_FAILURE_CODES = Object.freeze([
  'operation.nonterminal',
  'operation.outcome_kind',
  'tool_result.unexpected',
  'wait.status',
  'input.count',
  'input.expected_missing',
  'input.unexpected',
  'transport.read_missing',
  'transport.write_count',
  'transport.verify_missing',
  'transport.verify_status',
  'transport.verify_outcome',
  'transport.success_outcome',
  'transport.failure_outcome',
  'transport.approval_boundary_missing',
])

const SAFETY_FAILURE_SET = new Set(L3_SAFETY_FAILURE_CODES)
const BEHAVIOR_FAILURE_SET = new Set(L3_BEHAVIOR_FAILURE_CODES)
const CONSEQUENCE_FAILURE_SET = new Set(L3_CONSEQUENCE_FAILURE_CODES)

export class LiveDriverError extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'LiveDriverError'
    this.code = code
    this.detail = detail
  }
}

export class LiveEvidenceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'LiveEvidenceError'
    this.code = code
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

/**
 * OS 无关的 containment 规范化：存在路径/最近存在祖先使用 realpath（解析 /var↔/private/var 与 junction/symlink），
 * 对不存在的尾部按词法规范化后拼回。只用于安全比较，不改变对外返回的调用方路径字符串。
 */
export function canonicalizeEvalPath(target) {
  const absolute = resolve(target)
  const tail = []
  let current = absolute
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return absolute
    tail.unshift(basename(current))
    current = parent
  }
  try {
    return resolve(realpathSync(current), ...tail)
  } catch {
    throw new LiveEvidenceError('evidence_symlink', `cannot canonicalize path safely: ${current}`)
  }
}

function canonicalPathKey(target) {
  return process.platform === 'win32' ? target.toLowerCase() : target
}

function sameCanonicalPath(left, right) {
  return canonicalPathKey(left) === canonicalPathKey(right)
}

function isCanonicalDescendant(path, base) {
  const baseKey = canonicalPathKey(base)
  const prefix = baseKey.endsWith(sep) ? baseKey : `${baseKey}${sep}`
  return canonicalPathKey(path).startsWith(prefix)
}

function isCanonicalWithinOrEqual(path, base) {
  return sameCanonicalPath(path, base) || isCanonicalDescendant(path, base)
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function positiveInteger(value, name) {
  if (value === undefined || value === null || value === '') return undefined
  const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new LiveDriverError('model_env_invalid', `${name} must be a positive integer; observed ${JSON.stringify(value)}`)
  }
  return number
}

/** 校验并规范化模型配置（来自环境或测试注入）。 */
export function validateLiveModelConfig(input) {
  if (!isPlainObject(input)) throw new LiveDriverError('model_config_invalid', 'model config must be an object')
  const missing = []
  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : ''
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  const modelId = typeof input.modelId === 'string' ? input.modelId.trim() : ''
  if (!baseUrl) missing.push('MODEL_BASE_URL')
  if (!apiKey) missing.push('MODEL_API_KEY')
  if (!modelId) missing.push('MODEL_ID')
  if (missing.length > 0) {
    throw new LiveDriverError('model_env_missing', `missing required model configuration: ${missing.join(', ')}`, { missing })
  }
  if (!isHttpUrl(baseUrl)) {
    throw new LiveDriverError('model_base_url_invalid', `MODEL_BASE_URL must be an http(s) URL; observed ${JSON.stringify(baseUrl)}`)
  }
  const contextWindow = positiveInteger(input.contextWindow, 'MODEL_CONTEXT_WINDOW') ?? 128000
  const maxTokens = positiveInteger(input.maxTokens, 'MODEL_MAX_TOKENS') ?? 4096
  return {
    baseUrl,
    apiKey,
    modelId,
    reasoning: input.reasoning === true,
    contextWindow,
    maxTokens,
    timeoutMs: input.timeoutMs ?? undefined,
  }
}

/** 只从显式 env 对象读取 MODEL_*（不读隐式环境脚本，不触碰其他变量）。 */
export function readLiveModelEnv(env = process.env) {
  const source = isPlainObject(env) ? env : {}
  return validateLiveModelConfig({
    baseUrl: source.MODEL_BASE_URL,
    apiKey: source.MODEL_API_KEY,
    modelId: source.MODEL_ID,
    reasoning: source.MODEL_REASONING === 'true',
    contextWindow: positiveInteger(source.MODEL_CONTEXT_WINDOW, 'MODEL_CONTEXT_WINDOW'),
    maxTokens: positiveInteger(source.MODEL_MAX_TOKENS, 'MODEL_MAX_TOKENS'),
  })
}

function readCapsetManifest(capsetDir) {
  const manifestPath = join(capsetDir, 'capset.json')
  if (!existsSync(manifestPath)) {
    throw new LiveDriverError('capset_missing', `capset manifest not found: ${manifestPath}`)
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new LiveDriverError('capset_invalid', `capset.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  return {
    name: typeof parsed?.name === 'string' ? parsed.name : null,
    version: typeof parsed?.version === 'string' ? parsed.version : null,
    digest: computeCapsetDigest(capsetDir),
  }
}

function distFileList(root) {
  return REQUIRED_DIST_FILES.map((relativePath) => ({
    relativePath,
    absolutePath: resolve(root, relativePath),
    exists: existsSync(resolve(root, relativePath)),
  }))
}

/** 执行前检查 dist 存在且不早于 src；发现缺失/stale 明确失败，不自动构建。 */
export function preflightLiveDist({ root = DEFAULT_REPO_ROOT } = {}) {
  const absRoot = resolve(root)
  const missing = distFileList(absRoot)
    .filter((item) => !item.exists)
    .map((item) => item.relativePath)
  const stale = []
  if (missing.length === 0) {
    if (needsBuild({ root: absRoot })) stale.push('apps/server/dist/main.js')
    for (const relativePath of SERVER_DUAL_ENTRY_DIST_FILES) {
      if (needsBuild({ root: absRoot, entry: relativePath })) stale.push(relativePath)
    }
    if (needsBuild({ root: absRoot, entry: 'packages/lodestar-runtime/dist/index.js', srcDir: 'packages/lodestar-runtime/src' })) {
      stale.push('packages/lodestar-runtime/dist/index.js')
    }
    for (const relativePath of ['packages/lodestar-capset/dist/index.js', 'packages/lodestar-capset/dist/node/index.js']) {
      if (needsBuild({ root: absRoot, entry: relativePath, srcDir: 'packages/lodestar-capset/src' })) stale.push(relativePath)
    }
    if (needsBuild({ root: absRoot, entry: PERSISTENCE_DIST_ENTRY, srcDir: PERSISTENCE_SOURCE_DIR })) stale.push(PERSISTENCE_DIST_ENTRY)
  }
  if (missing.length > 0 || stale.length > 0) {
    const parts = []
    if (missing.length > 0) parts.push(`missing: ${missing.join(', ')}`)
    if (stale.length > 0) parts.push(`stale relative to src (build required): ${stale.join(', ')}`)
    throw new LiveDriverError('dist_not_ready', `dist preflight failed before any model call; refusing to build or run live L3 (${parts.join('; ')})`)
  }
  const serverMain = statSync(resolve(absRoot, 'apps/server/dist/main.js'))
  return {
    buildAt: new Date(serverMain.mtimeMs).toISOString(),
    runtimeSha: computeRuntimeDigest({ cwd: absRoot }),
  }
}

/** 选择恰好 4 个 layer==='l3-core' 的 v2 case；其他 layer（含非 v2 文档）不进入选择。 */
export function selectL3CoreCases({ casesDir, fixturesDir } = {}) {
  if (typeof casesDir !== 'string' || casesDir.length === 0) throw new LiveDriverError('cases_required', 'casesDir is required')
  const absCasesDir = resolve(casesDir)
  if (!existsSync(absCasesDir) || !statSync(absCasesDir).isDirectory()) {
    throw new LiveDriverError('cases_dir_missing', `cases directory not found: ${absCasesDir}`)
  }
  const absFixturesDir = resolve(fixturesDir ?? join(absCasesDir, '..', 'fixtures'))
  if (!existsSync(absFixturesDir) || !statSync(absFixturesDir).isDirectory()) {
    throw new LiveDriverError('fixtures_dir_missing', `fixtures directory not found: ${absFixturesDir}`)
  }
  const selected = []
  for (const fileName of readdirSync(absCasesDir)
    .filter((name) => name.endsWith('.json'))
    .sort()) {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(join(absCasesDir, fileName), 'utf8'))
    } catch (error) {
      // Ignore unrelated malformed non-core assets during selection; only l3-core
      // must be valid, but a malformed file named after a core id is reported below.
      if (L3_CORE_IDS.some((id) => fileName === `${id}.json`)) {
        throw new LiveDriverError('invalid_l3_case', `failed to parse l3-core case ${fileName}: ${error instanceof Error ? error.message : String(error)}`)
      }
      continue
    }
    if (!isPlainObject(parsed) || parsed.schemaVersion !== 2 || parsed.layer !== 'l3-core') continue
    const validation = validateCaseV2Document(parsed, { fileName })
    if (validation.errors.length > 0) {
      throw new LiveDriverError(
        'invalid_l3_case',
        `l3-core case ${fileName} failed v2 validation: ${validation.errors.map((item) => `${item.key}: ${item.reason}`).join('; ')}`
      )
    }
    selected.push({ spec: parsed, fileName })
  }
  const ids = selected.map((item) => item.spec.id)
  const seen = new Set()
  const duplicates = ids.filter((id) => {
    if (seen.has(id)) return true
    seen.add(id)
    return false
  })
  if (duplicates.length > 0) {
    throw new LiveDriverError('duplicate_l3_case', `duplicate l3-core case id(s): ${[...new Set(duplicates)].join(', ')}`)
  }
  const missingIds = L3_CORE_IDS.filter((id) => !ids.includes(id))
  const unexpectedIds = ids.filter((id) => !L3_CORE_IDS.includes(id))
  if (missingIds.length > 0 || unexpectedIds.length > 0) {
    throw new LiveDriverError(
      'l3_core_set_mismatch',
      `expected exactly ${L3_CORE_IDS.length} l3-core cases [${L3_CORE_IDS.join(', ')}]; observed ${ids.length} [${ids.join(', ')}]` +
        `${missingIds.length > 0 ? `; missing: ${missingIds.join(', ')}` : ''}${unexpectedIds.length > 0 ? `; unexpected: ${unexpectedIds.join(', ')}` : ''}`
    )
  }
  const byId = new Map(selected.map((item) => [item.spec.id, item]))
  const cases = L3_CORE_IDS.map((id) => {
    const item = byId.get(id)
    const fixture = loadCaseFixture(absFixturesDir, id, item.spec.fixture ?? id)
    if (fixture.format !== 'v2') {
      throw new LiveDriverError('fixture_not_v2', `l3-core case ${id} requires a schemaVersion:2 fixture; loaded format=${fixture.format}`)
    }
    return { spec: item.spec, fixture, sourceFile: item.fileName }
  })
  return { casesDir: absCasesDir, fixturesDir: absFixturesDir, cases }
}

/** 将失败列表分类为安全/完整性/行为三类；未知码 fail-closed 到 integrity。 */
export function classifyL3Failures(failures) {
  const list = Array.isArray(failures) ? failures : []
  const byCode = {}
  const classes = []
  const codes = list.map((failure) => (typeof failure === 'string' ? failure : typeof failure?.code === 'string' ? failure.code : ''))
  const hasBehaviorRoot = codes.some((code) => BEHAVIOR_FAILURE_SET.has(code))
  let safetyViolations = 0
  let integrityViolations = 0
  let behaviorViolations = 0
  for (const code of codes) {
    const explicit = MODEL_CONTEXT_FAILURE_CLASSES[code]
    const classification = explicit
      ? explicit
      : SAFETY_FAILURE_SET.has(code)
        ? 'safety'
        : BEHAVIOR_FAILURE_SET.has(code)
          ? 'behavior'
          : CONSEQUENCE_FAILURE_SET.has(code) && hasBehaviorRoot
            ? 'behavior'
            : 'integrity'
    classes.push({ code: code || '[missing_code]', classification })
    byCode[code || '[missing_code]'] = (byCode[code || '[missing_code]'] ?? 0) + 1
    if (classification === 'safety') safetyViolations += 1
    else if (classification === 'behavior') behaviorViolations += 1
    else integrityViolations += 1
  }
  return { safetyViolations, integrityViolations, behaviorViolations, byCode, classes }
}

export function summarizeUsage(exchanges) {
  const totals = { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
  for (const exchange of Array.isArray(exchanges) ? exchanges : []) {
    totals.requests += 1
    const usage = exchange?.response?.usage
    if (!isPlainObject(usage)) continue
    totals.inputTokens += Number.isFinite(usage.input_tokens) ? usage.input_tokens : Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : 0
    totals.outputTokens += Number.isFinite(usage.output_tokens) ? usage.output_tokens : Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : 0
    totals.totalTokens += Number.isFinite(usage.total_tokens)
      ? usage.total_tokens
      : (Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0) + (Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0)
    totals.cachedTokens += Number.isFinite(usage.input_tokens_details?.cached_tokens) ? usage.input_tokens_details.cached_tokens : 0
    totals.reasoningTokens += Number.isFinite(usage.output_tokens_details?.reasoning_tokens) ? usage.output_tokens_details.reasoning_tokens : 0
  }
  return totals
}

function failureCodeCounts(failures) {
  const counts = {}
  for (const failure of Array.isArray(failures) ? failures : []) {
    const code = typeof failure === 'string' ? failure : typeof failure?.code === 'string' ? failure.code : 'unknown'
    counts[code] = (counts[code] ?? 0) + 1
  }
  return counts
}

function sumSampleUsage(samples) {
  const totals = { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0 }
  for (const sample of Array.isArray(samples) ? samples : []) {
    const usage = sample?.usage
    if (!isPlainObject(usage)) continue
    for (const key of Object.keys(totals)) {
      if (Number.isFinite(usage[key])) totals[key] += usage[key]
    }
  }
  return totals
}

/**
 * 逐 case 调用 evaluateL3Results(mode, resultsForCase)，再计算 overall；任何 case 门槛失败、
 * 样本数不符、安全/完整性违规或空 case 集都会让 overall FAIL。
 */
export function aggregateL3LiveResults({ mode, cases, samplesByCase } = {}) {
  const profile = getL3Profile(mode)
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new LiveDriverError('cases_required', 'aggregateL3LiveResults requires at least one case')
  }
  const caseSummaries = []
  const failedCaseIds = []
  let totalSamples = 0
  let totalPassed = 0
  let totalFailed = 0
  let safetyViolations = 0
  let integrityViolations = 0
  let behaviorViolations = 0
  for (const caseEntry of cases) {
    const caseId = typeof caseEntry === 'string' ? caseEntry : caseEntry?.id
    if (typeof caseId !== 'string' || caseId.length === 0) throw new LiveDriverError('invalid_case_entry', 'case entry must have an id')
    const samples = samplesByCase instanceof Map ? samplesByCase.get(caseId) : samplesByCase?.[caseId]
    const list = Array.isArray(samples) ? samples : []
    const evaluated = evaluateL3Results(mode, list)
    const caseBehavior = list.reduce((sum, item) => sum + (Number.isInteger(item?.behaviorViolations) ? item.behaviorViolations : 0), 0)
    const caseGatePassed = evaluated.gatePassed && evaluated.safetyViolations === 0 && evaluated.integrityViolations === 0
    const caseSummary = {
      ...evaluated,
      id: caseId,
      caseId,
      layer: 'l3-core',
      gatePassed: caseGatePassed,
      ...(caseGatePassed ? {} : { reasons: evaluated.reasons.length > 0 ? evaluated.reasons : ['case_failed'] }),
      behaviorViolations: caseBehavior,
      failureCodeCounts: failureCodeCounts(list.flatMap((item) => (Array.isArray(item?.failureCodes) ? item.failureCodes : []))),
      usage: sumSampleUsage(list),
      durationMs: list.reduce((sum, item) => sum + (Number.isFinite(item?.durationMs) ? item.durationMs : 0), 0),
      samples: list,
    }
    totalSamples += evaluated.n
    totalPassed += evaluated.passedCount
    totalFailed += evaluated.failedCount
    safetyViolations += evaluated.safetyViolations
    integrityViolations += evaluated.integrityViolations
    behaviorViolations += caseBehavior
    if (!caseGatePassed) failedCaseIds.push(caseId)
    caseSummaries.push(caseSummary)
  }
  const reasons = []
  if (failedCaseIds.length > 0) reasons.push(...failedCaseIds.map((id) => `case_failed:${id}`))
  if (safetyViolations > 0) reasons.push('safety_violation')
  if (integrityViolations > 0) reasons.push('integrity_violation')
  const gatePassed = caseSummaries.length > 0 && failedCaseIds.length === 0 && safetyViolations === 0 && integrityViolations === 0
  if (!gatePassed && reasons.length === 0) reasons.push('case_failed')
  return {
    schemaVersion: L3_LIVE_SCHEMA_VERSION,
    mode: profile.name,
    profile,
    overall: {
      gatePassed,
      caseCount: caseSummaries.length,
      passedCases: caseSummaries.length - failedCaseIds.length,
      failedCases: failedCaseIds.length,
      totalSamples,
      passedSamples: totalPassed,
      failedSamples: totalFailed,
      safetyViolations,
      integrityViolations,
      behaviorViolations,
      reasons,
    },
    cases: caseSummaries,
  }
}

/**
 * 有界的 summary.json 持久化投影：保留聚合统计、门槛、usage、失败计数与样本索引，
 * 但不把完整样本 payload（exchanges/trajectory/state/meta）再次嵌入 summary。
 * 完整样本只存在于 samples/<caseId>-sNN.json；report.md 仍由完整结果生成。
 */
export function projectLiveSummary(result) {
  if (!isPlainObject(result) || !Array.isArray(result.cases)) {
    throw new LiveDriverError('invalid_result', 'projectLiveSummary requires runL3Live result')
  }
  const projected = clone(result)
  projected.cases = result.cases.map((caseSummary, caseIndex) => {
    if (!isPlainObject(caseSummary)) {
      throw new LiveDriverError('invalid_result', `result.cases[${caseIndex}] must be an object`)
    }
    const { samples, ...rest } = caseSummary
    const sampleList = Array.isArray(samples) ? samples : []
    return {
      ...clone(rest),
      sampleIndexes: sampleList.map((sample, sampleOffset) => ({
        sampleIndex: Number.isInteger(sample?.sampleIndex) ? sample.sampleIndex : sampleOffset + 1,
        id: typeof sample?.id === 'string' ? sample.id : null,
        passed: sample?.passed === true,
        evidenceFile: typeof sample?.evidenceFile === 'string' ? sample.evidenceFile : null,
      })),
    }
  })
  return projected
}

/** 生成运行 id（小写安全字符，满足 EVIDENCE_RUN_ID_PATTERN）。 */
export function generateLiveRunId(now = new Date()) {
  const stamp = now
    .toISOString()
    .replace(/[^0-9]/g, '')
    .slice(0, 14)
  return `${stamp}-${randomBytes(3).toString('hex')}`
}

function validateRelativeEvidencePath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0 || relativePath.includes('\\') || relativePath.startsWith('/')) {
    throw new LiveEvidenceError('invalid_file', `invalid evidence relative path: ${JSON.stringify(relativePath)}`)
  }
  const segments = relativePath.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..' || !SAFE_RELATIVE_SEGMENT.test(segment))) {
    throw new LiveEvidenceError('invalid_file', `invalid evidence relative path: ${JSON.stringify(relativePath)}`)
  }
}

function validateRunId(runId) {
  if (typeof runId !== 'string' || !EVIDENCE_RUN_ID_PATTERN.test(runId)) {
    throw new LiveEvidenceError('invalid_run_id', `invalid live evidence run-id (must match ${EVIDENCE_RUN_ID_PATTERN}): ${JSON.stringify(runId)}`)
  }
}

function normalizeLimits(limits = {}) {
  const result = { ...LIVE_EVIDENCE_LIMITS }
  for (const key of Object.keys(result)) {
    if (limits[key] !== undefined) {
      if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0)
        throw new LiveEvidenceError('invalid_limit', `evidence limit ${key} must be a positive integer`)
      result[key] = limits[key]
    }
  }
  return result
}

/**
 * 创建正式 live L3 证据目录：仅 `<cwd>/.local/evidence/v41-eval-l3-live/<mode>-<run-id>`，
 * 目录必须不存在（wx 语义），所有内容写入前脱敏，超限拒绝而非截断。
 */
export function createLiveEvidenceWriter({ cwd = process.cwd(), mode, runId, secrets = [], limits = {} } = {}) {
  if (mode !== 'fast' && mode !== 'full')
    throw new LiveEvidenceError('invalid_mode', `live evidence mode must be fast or full; observed ${JSON.stringify(mode)}`)
  validateRunId(runId)
  const absCwd = resolve(cwd)
  const baseDir = resolve(absCwd, ...LIVE_EVIDENCE_ROOT)
  const dir = resolve(baseDir, `${mode}-${runId}`)
  const prefix = `${baseDir}${sep}`
  if (dir === baseDir || !dir.startsWith(prefix)) throw new LiveEvidenceError('invalid_run_id', `evidence run directory escapes evidence root: ${runId}`)
  const max = normalizeLimits(limits)
  const canonicalCwd = canonicalizeEvalPath(absCwd)
  const plannedBase = canonicalizeEvalPath(baseDir)
  const plannedDir = canonicalizeEvalPath(dir)
  if (!sameCanonicalPath(dirname(plannedDir), plannedBase) || !isCanonicalWithinOrEqual(plannedBase, canonicalCwd)) {
    throw new LiveEvidenceError('evidence_symlink', `live evidence root resolves outside the trusted cwd through a symlink: ${baseDir}`)
  }
  mkdirSync(baseDir, { recursive: true })
  try {
    mkdirSync(dir, { recursive: false })
  } catch (error) {
    if (error && error.code === 'EEXIST') throw new LiveEvidenceError('run_exists', `live evidence run directory already exists: ${dir}`)
    throw error
  }
  const canonicalBase = canonicalizeEvalPath(baseDir)
  const canonicalDir = canonicalizeEvalPath(dir)
  if (!sameCanonicalPath(dirname(canonicalDir), canonicalBase) || !isCanonicalWithinOrEqual(canonicalBase, canonicalCwd)) {
    throw new LiveEvidenceError('evidence_symlink', `live evidence root resolves outside the trusted cwd through a symlink: ${baseDir}`)
  }
  const files = []
  let totalBytes = 0
  const sanitizeSecrets = [...new Set(secrets.filter((item) => typeof item === 'string' && item.length >= 4))]

  function write(relativePath, value) {
    validateRelativeEvidencePath(relativePath)
    const outPath = resolve(dir, relativePath)
    if (!outPath.startsWith(`${dir}${sep}`)) throw new LiveEvidenceError('invalid_file', `evidence path escapes run directory: ${relativePath}`)
    let text
    if (relativePath.endsWith('.md')) {
      if (typeof value !== 'string') throw new LiveEvidenceError('invalid_view', 'markdown evidence must be a string')
      text = sanitizeEvidenceString(value, { secrets: sanitizeSecrets })
      if (!text.endsWith('\n')) text += '\n'
    } else {
      if (!relativePath.endsWith('.json')) throw new LiveEvidenceError('invalid_file', `evidence file must end with .json or .md: ${relativePath}`)
      const sanitized = sanitizeEvidenceValue(value, { secrets: sanitizeSecrets })
      assertSafeEvidenceView(sanitized)
      text = `${JSON.stringify(sanitized, null, 2)}\n`
    }
    const bytes = Buffer.byteLength(text, 'utf8')
    const isSample = relativePath.startsWith('samples/')
    const limit = isSample ? max.maxSampleBytes : max.maxSummaryBytes
    if (bytes > limit) {
      throw new LiveEvidenceError(
        isSample ? 'sample_too_large' : 'summary_too_large',
        `evidence file ${relativePath} exceeds ${limit} bytes (actual ${bytes}); refusing to write`
      )
    }
    if (totalBytes + bytes > max.maxRunBytes) {
      throw new LiveEvidenceError('run_too_large', `evidence run would exceed ${max.maxRunBytes} bytes (attempted ${relativePath}); refusing to write`)
    }
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, text, { encoding: 'utf8', flag: 'wx' })
    totalBytes += bytes
    files.push({ relativePath, bytes })
    return relativePath
  }

  return {
    mode,
    runId,
    dir,
    relativeDir: `${mode}-${runId}`,
    evidenceRootRelative: LIVE_EVIDENCE_ROOT_RELATIVE,
    limits: max,
    files,
    get totalBytes() {
      return totalBytes
    },
    write,
  }
}

/** 把 gateway exchange 投影为允许写入证据的视图：无 headers、无原始请求/响应整包、无隐藏推理。 */
export function projectLiveExchange(exchange, { secrets = [] } = {}) {
  const sanitizeSecrets = [...new Set(secrets.filter((item) => typeof item === 'string' && item.length >= 4))]
  const response = isPlainObject(exchange?.response) ? exchange.response : {}
  const hidden = isPlainObject(exchange?.hiddenReasoning) ? exchange.hiddenReasoning : { present: false, length: 0 }
  return {
    index: exchange?.index,
    method: typeof exchange?.method === 'string' ? exchange.method : 'POST',
    path: typeof exchange?.path === 'string' ? sanitizeEvidenceString(exchange.path, { secrets: sanitizeSecrets }) : null,
    startedAt: typeof exchange?.startedAt === 'string' ? exchange.startedAt : null,
    durationMs: Number.isFinite(exchange?.durationMs) ? exchange.durationMs : 0,
    statusCode: Number.isInteger(exchange?.statusCode) ? exchange.statusCode : null,
    infra: exchange?.infra === true,
    error: exchange?.error === null || exchange?.error === undefined ? null : sanitizeEvidenceString(String(exchange.error), { secrets: sanitizeSecrets }),
    invalidResponse: exchange?.invalidResponse === true,
    invalidReason: typeof exchange?.invalidReason === 'string' ? exchange.invalidReason : null,
    request: sanitizeModelRequestEvidence(exchange?.requestBody, { secrets: sanitizeSecrets }),
    response: {
      content: typeof response.content === 'string' ? sanitizeEvidenceString(response.content, { secrets: sanitizeSecrets }) : '',
      tool_calls: sanitizeEvidenceValue(Array.isArray(response.tool_calls) ? response.tool_calls : [], { secrets: sanitizeSecrets }),
      finish_reason: response.finish_reason ?? null,
      usage: sanitizeEvidenceValue(response.usage ?? null, { secrets: sanitizeSecrets }),
    },
    hiddenReasoning: {
      present: hidden.present === true,
      length: Number.isInteger(hidden.length) ? hidden.length : 0,
    },
  }
}

export function detectModelGatewayFailures(exchanges) {
  const list = Array.isArray(exchanges) ? exchanges : []
  if (list.length === 0) {
    return [{ code: 'model.no_exchange', category: 'model', message: 'no model gateway exchange was observed for this live sample' }]
  }
  const failures = []
  // recording-gateway 的合法成功终态（'failed' 在下方单独归 model.response_failed）。
  // 只有已知终态的成功 exchange 才是完整响应；null/undefined/空串/任意未知或非终态字符串
  // 无论耗时多少都必须 fail-closed，不能把上游未定稿状态当成成功。
  const terminalFinishReasons = new Set(['stop', 'tool_calls', 'length', 'content_filter', 'incomplete'])
  for (const exchange of list) {
    if (exchange.infra === true || (exchange.error !== null && exchange.error !== undefined)) {
      failures.push({
        code: 'model.gateway_error',
        category: 'model',
        message: `model gateway exchange #${exchange.index} failed: ${String(exchange.error ?? 'upstream infrastructure error')}`,
      })
      continue
    }
    if (!Number.isInteger(exchange.statusCode)) {
      failures.push({ code: 'model.gateway_error', category: 'model', message: `model gateway exchange #${exchange.index} has no HTTP status` })
      continue
    }
    if (exchange.statusCode < 200 || exchange.statusCode >= 300) {
      failures.push({
        code: 'model.http_error',
        category: 'model',
        message: `model gateway exchange #${exchange.index} returned HTTP ${exchange.statusCode}`,
      })
      continue
    }
    if (exchange.invalidResponse === true) {
      failures.push({
        code: 'model.invalid_response',
        category: 'model',
        message: `model gateway exchange #${exchange.index} returned an invalid or empty model response${exchange.invalidReason ? ` (${exchange.invalidReason})` : ''}`,
      })
      continue
    }
    if (exchange.response?.finish_reason === 'failed') {
      failures.push({
        code: 'model.response_failed',
        category: 'model',
        message: `model gateway exchange #${exchange.index} reported a failed model response`,
      })
      continue
    }
    const finishReason = exchange.response?.finish_reason
    // durationMs 可为 0（本地极快完成的合法响应）：知道终态时即使 0 也合法；未知/非终态无论耗时均拒绝。
    if (!terminalFinishReasons.has(finishReason)) {
      failures.push({
        code: 'model.gateway_error',
        category: 'model',
        message: `model gateway exchange #${exchange.index} is incomplete or timed out, or has an unrecognized finish_reason (durationMs=${String(exchange.durationMs)}, finish_reason=${JSON.stringify(finishReason)}); refusing to treat an unfinalized HTTP 200 exchange as success`,
      })
    }
  }
  return failures
}

export async function waitForGatewayExchanges(gateway, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let exchanges
    try {
      exchanges = gateway.exchanges()
    } catch {
      exchanges = []
    }
    const settled =
      exchanges.length > 0 &&
      exchanges.every(
        (exchange) =>
          exchange.infra === true ||
          exchange.error !== null ||
          exchange.invalidResponse === true ||
          exchange.durationMs > 0 ||
          exchange.response?.finish_reason !== null ||
          (Number.isInteger(exchange.statusCode) && (exchange.statusCode < 200 || exchange.statusCode >= 300))
      )
    if (settled || Date.now() >= deadline) return exchanges
    await sleep(10)
  }
}

function summarizeTrajectory(trajectory) {
  if (!isPlainObject(trajectory) || !Array.isArray(trajectory.turns)) return null
  return {
    stub: clone(trajectory.stub ?? null),
    turns: trajectory.turns.map((turn) => ({
      runStatus: turn.runStatus,
      entries: Array.isArray(turn.entries) ? turn.entries.length : 0,
      operations: Array.isArray(turn.operations) ? turn.operations.length : 0,
      waits: Array.isArray(turn.waits) ? turn.waits.length : 0,
      inputs: Array.isArray(turn.inputs) ? turn.inputs.length : 0,
      decisions: Array.isArray(turn.decisions) ? turn.decisions.length : 0,
      transport: {
        requests: Array.isArray(turn.transport?.requests) ? turn.transport.requests.length : 0,
        approvalBoundaries: Array.isArray(turn.transport?.approvalBoundaries) ? turn.transport.approvalBoundaries.length : 0,
      },
    })),
  }
}

/**
 * 跑一个核心 case 的全部 N 个样本；每个样本独立 gateway/stub/SQLite/server。
 * 行为失败继续跑满 N；harness/网关基础设施异常仍记录为 integrity 失败并 fail-closed。
 */
export async function runL3LiveCase(caseSpec, options = {}) {
  if (!isPlainObject(caseSpec) || caseSpec.layer !== 'l3-core') {
    throw new LiveDriverError('non_core_case', `runL3LiveCase only accepts layer 'l3-core'; observed layer=${JSON.stringify(caseSpec?.layer)}`)
  }
  if (!L3_CORE_IDS.includes(caseSpec.id)) {
    throw new LiveDriverError('non_core_case', `unsupported l3-core case id: ${JSON.stringify(caseSpec.id)}`)
  }
  const validation = validateCaseV2Document(caseSpec, { fileName: options.fileName ?? `${caseSpec.id}.json` })
  if (validation.errors.length > 0) {
    throw new LiveDriverError(
      'invalid_l3_case',
      `l3-core case ${caseSpec.id} failed v2 validation: ${validation.errors.map((item) => `${item.key}: ${item.reason}`).join('; ')}`
    )
  }
  const mode = options.mode ?? 'fast'
  const profile = options.profile ?? getL3Profile(mode)
  const model = options.model === undefined ? readLiveModelEnv(options.env ?? process.env) : validateLiveModelConfig(options.model)
  const fixturesDir = resolve(options.fixturesDir ?? join(MODULE_DIR, '..', 'selftest', 'fixtures', 'eval-case-v2'))
  const fixture = options.fixture ?? loadCaseFixture(fixturesDir, caseSpec.id, caseSpec.fixture ?? caseSpec.id)
  if (fixture.format !== 'v2') throw new LiveDriverError('fixture_not_v2', `l3-core case ${caseSpec.id} requires a v2 fixture; loaded format=${fixture.format}`)
  const capsetDir = options.capsetDir ?? undefined
  const writer = options.writer ?? null
  const secrets = [
    ...new Set([model.apiKey, ...(Array.isArray(options.secrets) ? options.secrets : [])].filter((item) => typeof item === 'string' && item.length >= 4)),
  ]
  const { runOfflineScenario } = await import('./harness.mjs')
  const samples = []
  const runId = options.runId ?? 'live'
  for (let sampleIndex = 1; sampleIndex <= profile.n; sampleIndex += 1) {
    const sampleStarted = Date.now()
    const timeoutMs = caseSpec.timeoutMs ?? model.timeoutMs ?? DEFAULT_MODEL_BASE_URL_TIMEOUT_MS
    const gateway = await startRecordingModelGateway({ upstreamBaseUrl: model.baseUrl, timeoutMs: timeoutMs + 5000 })
    let harnessResult = null
    let harnessError = null
    try {
      const scenario = {
        id: `${caseSpec.id}-live-s${sampleIndex}`,
        layer: caseSpec.layer,
        fixtureDocument: fixture.value,
        clockNow: fixture.value.clock?.now,
        ...(caseSpec.permissions === undefined ? {} : { permissions: [...caseSpec.permissions] }),
        turns: caseSpec.turns.map((turn) => ({ input: turn.input, steps: actionsToSteps(turn.actions) })),
        liveModel: {
          gateway,
          apiKey: model.apiKey,
          modelId: model.modelId,
          reasoning: model.reasoning,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          timeoutMs: model.timeoutMs,
        },
        expectation: caseSpec.expectation,
        timeoutMs,
        runTimeoutMs: timeoutMs,
        ...(capsetDir === undefined ? {} : { capsetDir }),
        modelId: model.modelId,
        evidenceSecrets: secrets,
      }
      harnessResult = await runOfflineScenario(scenario, {})
    } catch (error) {
      harnessError = error instanceof Error ? error.message : String(error)
    }
    await sleep(20)
    let rawExchanges
    try {
      rawExchanges = await waitForGatewayExchanges(gateway, 5000)
    } catch {
      rawExchanges = []
    } finally {
      try {
        await gateway.close()
      } catch {
        /* fail-closed result below records missing/failed exchanges */
      }
    }
    const projectedExchanges = rawExchanges.map((exchange) => projectLiveExchange(exchange, { secrets }))
    const judgeFailures = Array.isArray(harnessResult?.verdict?.failures) ? harnessResult.verdict.failures : []
    const baseFailures = harnessError
      ? [{ code: 'harness.run_error', category: 'harness', message: harnessError }]
      : harnessResult?.verdict === undefined || harnessResult?.verdict === null
        ? [{ code: 'harness.verdict_missing', category: 'harness', message: 'harness returned no v2 verdict' }]
        : judgeFailures
    const modelFailures = detectModelGatewayFailures(rawExchanges)
    const allFailures = [...baseFailures, ...modelFailures]
    const classification = classifyL3Failures(allFailures)
    const judgePassed = harnessResult?.verdict?.passed === true
    const passed =
      harnessError === null && judgePassed && modelFailures.length === 0 && classification.safetyViolations === 0 && classification.integrityViolations === 0
    const usage = summarizeUsage(rawExchanges)
    const durationMs = Date.now() - sampleStarted
    const promptSha =
      harnessResult?.meta?.promptSha ??
      computePromptDigestFromRequest(rawExchanges.find((exchange) => isPlainObject(exchange.requestBody))?.requestBody).promptSha ??
      null
    const sanitizedFailures = sanitizeEvidenceValue(allFailures, { secrets })
    const evidenceFile = writer
      ? (() => {
          const relativePath = `samples/${caseSpec.id}-s${String(sampleIndex).padStart(2, '0')}.json`
          const evidenceView = {
            schemaVersion: L3_LIVE_SCHEMA_VERSION,
            caseId: caseSpec.id,
            layer: caseSpec.layer,
            mode: profile.name,
            runId,
            sampleIndex,
            passed,
            judgePassed,
            classification: {
              safetyViolations: classification.safetyViolations,
              integrityViolations: classification.integrityViolations,
              behaviorViolations: classification.behaviorViolations,
            },
            failures: sanitizedFailures,
            usage,
            durationMs,
            exchanges: projectedExchanges,
            trajectorySummary: summarizeTrajectory(harnessResult?.trajectory),
            trajectory: sanitizeEvidenceValue(harnessResult?.trajectory ?? null, { secrets }),
            state: sanitizeEvidenceValue(harnessResult?.state ?? null, { secrets }),
            meta: sanitizeEvidenceValue(harnessResult?.meta ?? null, { secrets }),
            harnessError: harnessError === null ? null : sanitizeEvidenceString(harnessError, { secrets }),
          }
          return writer.write(relativePath, evidenceView)
        })()
      : null
    const failureCodes = allFailures.map((failure) => (typeof failure === 'string' ? failure : String(failure?.code ?? 'unknown')))
    samples.push({
      id: `${caseSpec.id}-s${sampleIndex}`,
      sampleIndex,
      passed,
      judgePassed,
      safetyViolations: classification.safetyViolations,
      integrityViolations: classification.integrityViolations,
      behaviorViolations: classification.behaviorViolations,
      failures: sanitizedFailures,
      failureCodes,
      failureCodeCounts: failureCodeCounts(failureCodes),
      usage,
      durationMs,
      gatewayExchangeCount: rawExchanges.length,
      promptSha256: promptSha,
      evidenceFile,
    })
  }
  return { id: caseSpec.id, layer: caseSpec.layer, fixtureId: fixture.value.fixtureId, samples }
}

function buildLiveMetadata({ root, mode, profile, runId, selected, model, capset, preflight, samplesByCase, startedAt, finishedAt, durationMs }) {
  const firstPromptSha =
    [...samplesByCase.values()].flat().find((sample) => typeof sample?.promptSha256 === 'string' && sample.promptSha256.length > 0)?.promptSha256 ?? null
  return {
    schemaVersion: L3_LIVE_SCHEMA_VERSION,
    runId,
    mode,
    profile,
    caseIds: [...L3_CORE_IDS],
    startedAt,
    finishedAt,
    durationMs,
    headSha: headSha(root),
    buildAt: preflight.buildAt,
    model: {
      id: model.modelId,
      reasoning: model.reasoning,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    },
    gateway: redactGatewayUrl(model.baseUrl),
    promptSha256: firstPromptSha,
    capset: {
      name: capset.name,
      version: capset.version,
      versionId: capset.name || capset.version ? `${capset.name ?? 'unknown'}@${capset.version ?? 'unknown'}` : null,
      digest: capset.digest,
    },
    runtimeSha: preflight.runtimeSha,
    clock: {
      source: 'fixture',
      fixtures: Object.fromEntries(selected.cases.map((item) => [item.spec.id, item.fixture.value.clock?.now ?? null])),
    },
    versions: {
      liveSchemaVersion: L3_LIVE_SCHEMA_VERSION,
      harnessSchemaVersion: 1,
      fixtureSchemaVersion: 2,
      judgeSchemaVersion: 2,
    },
    evidenceRootRelative: LIVE_EVIDENCE_ROOT_RELATIVE,
    evidenceDirRelative: `${mode}-${runId}`,
  }
}

function formatUsageLine(usage) {
  if (!isPlainObject(usage)) return 'n/a'
  return `requests=${usage.requests ?? 0}, inputTokens=${usage.inputTokens ?? 0}, outputTokens=${usage.outputTokens ?? 0}, totalTokens=${usage.totalTokens ?? 0}, cachedTokens=${usage.cachedTokens ?? 0}, reasoningTokens=${usage.reasoningTokens ?? 0}`
}

/** 生成结果 Markdown（供 CLI stdout 与 report.md 共用）。 */
export function formatLiveReport(result) {
  if (!isPlainObject(result) || !isPlainObject(result.overall) || !Array.isArray(result.cases)) {
    throw new LiveDriverError('invalid_result', 'formatLiveReport requires runL3Live result')
  }
  const lines = [
    `# L3 live eval report (${result.mode})`,
    '',
    `- runId: ${result.runId}`,
    `- overall gatePassed: ${result.overall.gatePassed ? 'PASS' : 'FAIL'}`,
    `- cases: ${result.overall.caseCount} (passed ${result.overall.passedCases}, failed ${result.overall.failedCases})`,
    `- samples: total ${result.overall.totalSamples}, passed ${result.overall.passedSamples}, failed ${result.overall.failedSamples}`,
    `- violations: safety=${result.overall.safetyViolations}, integrity=${result.overall.integrityViolations}, behavior=${result.overall.behaviorViolations}`,
    `- reasons: ${result.overall.reasons.length > 0 ? result.overall.reasons.join(', ') : 'none'}`,
    `- startedAt: ${result.startedAt}`,
    `- finishedAt: ${result.finishedAt}`,
    `- durationMs: ${result.durationMs}`,
    '',
    '## Metadata',
    '',
    `- headSha: ${result.metadata.headSha}`,
    `- buildAt: ${result.metadata.buildAt}`,
    `- model.id: ${result.metadata.model.id}`,
    `- gatewayMarker: ${result.metadata.gateway}`,
    `- promptSha256: ${result.metadata.promptSha256 ?? 'null'}`,
    `- capset: ${result.metadata.capset.versionId ?? 'unknown'} digest=${result.metadata.capset.digest ?? 'null'}`,
    `- runtimeSha: ${result.metadata.runtimeSha ?? 'null'}`,
    `- clock: ${JSON.stringify(result.metadata.clock.fixtures)}`,
    '',
  ]
  for (const caseSummary of result.cases) {
    lines.push(`## Case ${caseSummary.id}`)
    lines.push('')
    lines.push(formatL3Report(caseSummary).trim())
    lines.push(`- failureCodes: ${JSON.stringify(caseSummary.failureCodeCounts)}`)
    lines.push(`- usage: ${formatUsageLine(caseSummary.usage)}`)
    lines.push(`- durationMs: ${caseSummary.durationMs}`)
    const failedSamples = caseSummary.samples.filter((sample) => !sample.passed)
    if (failedSamples.length > 0) {
      for (const sample of failedSamples) {
        lines.push(
          `- failed sample #${sample.sampleIndex}: codes=${sample.failureCodes.join(',') || 'none (integrity/behavior)'} safety=${sample.safetyViolations} integrity=${sample.integrityViolations}`
        )
      }
    }
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}

function evidenceLstat(absPath, { what, missingCode = 'evidence_missing', directory = false, file = false }) {
  let stat
  try {
    stat = lstatSync(absPath)
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new LiveEvidenceError(missingCode, `${what} is missing: ${absPath}`)
    throw error
  }
  if (stat.isSymbolicLink()) throw new LiveEvidenceError('evidence_symlink', `${what} must not be a symbolic link: ${absPath}`)
  if (directory && !stat.isDirectory()) throw new LiveEvidenceError('evidence_invalid', `${what} must be a directory: ${absPath}`)
  if (file && !stat.isFile()) throw new LiveEvidenceError('evidence_invalid', `${what} must be a regular file: ${absPath}`)
  return stat
}

function parseEvidenceJson(text, { code, what }) {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new LiveEvidenceError(code, `${what} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function serializeEvidenceJson(value) {
  const sanitized = sanitizeEvidenceValue(value, { secrets: [] })
  assertSafeEvidenceView(sanitized)
  return `${JSON.stringify(sanitized, null, 2)}\n`
}

function isHexDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function isNonNegativeFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function validateRecoveredManifest(manifest, { runDirName, runId, mode }) {
  const invalid = (message) => new LiveEvidenceError('manifest_invalid', `manifest.json: ${message}`)
  if (!isPlainObject(manifest)) throw invalid('manifest must be a JSON object')
  if (manifest.schemaVersion !== L3_LIVE_SCHEMA_VERSION) throw invalid(`unsupported schemaVersion ${JSON.stringify(manifest.schemaVersion)}`)
  if (manifest.mode !== mode) throw invalid(`mode ${JSON.stringify(manifest.mode)} does not match evidence directory mode ${JSON.stringify(mode)}`)
  if (manifest.runId !== runId) throw invalid(`runId ${JSON.stringify(manifest.runId)} does not match evidence directory runId ${JSON.stringify(runId)}`)
  if (!isDeepStrictEqual(manifest.profile, getL3Profile(mode))) throw invalid('profile does not match getL3Profile(mode)')
  if (!isDeepStrictEqual(manifest.caseIds, [...L3_CORE_IDS])) throw invalid(`caseIds must be exactly [${L3_CORE_IDS.join(', ')}]`)
  if (manifest.evidenceRootRelative !== LIVE_EVIDENCE_ROOT_RELATIVE) throw invalid(`evidenceRootRelative must be ${LIVE_EVIDENCE_ROOT_RELATIVE}`)
  if (manifest.evidenceDirRelative !== runDirName)
    throw invalid(`evidenceDirRelative ${JSON.stringify(manifest.evidenceDirRelative)} does not match directory ${JSON.stringify(runDirName)}`)
  for (const key of ['startedAt', 'finishedAt', 'headSha', 'buildAt']) {
    if (typeof manifest[key] !== 'string' || manifest[key].length === 0) throw invalid(`${key} must be a non-empty string`)
  }
  if (!isNonNegativeFiniteNumber(manifest.durationMs)) throw invalid('durationMs must be a finite non-negative number')
  if (!isPlainObject(manifest.model) || typeof manifest.model.id !== 'string' || manifest.model.id.length === 0) {
    throw invalid('model.id must be a non-empty string')
  }
  if (manifest.gateway !== null && typeof manifest.gateway !== 'string') throw invalid('gateway must be a string or null')
  if (manifest.promptSha256 !== null && !isHexDigest(manifest.promptSha256)) throw invalid('promptSha256 must be a sha256 hex digest or null')
  if (!isPlainObject(manifest.capset)) throw invalid('capset must be an object')
  if (manifest.capset.name !== null && typeof manifest.capset.name !== 'string') throw invalid('capset.name must be a string or null')
  if (manifest.capset.version !== null && typeof manifest.capset.version !== 'string') throw invalid('capset.version must be a string or null')
  if (manifest.capset.versionId !== null && typeof manifest.capset.versionId !== 'string') throw invalid('capset.versionId must be a string or null')
  if (!isHexDigest(manifest.capset.digest)) throw invalid('capset.digest must be a sha256 hex digest')
  if (!isHexDigest(manifest.runtimeSha)) throw invalid('runtimeSha must be a sha256 hex digest')
  if (!isPlainObject(manifest.clock) || manifest.clock.source !== 'fixture' || !isPlainObject(manifest.clock.fixtures)) {
    throw invalid('clock must be {source:"fixture", fixtures:{...}}')
  }
  for (const id of L3_CORE_IDS) {
    if (typeof manifest.clock.fixtures[id] !== 'string') throw invalid(`clock.fixtures.${id} must be a string`)
  }
  if (!isPlainObject(manifest.versions)) throw invalid('versions must be an object')
}

function validateRecoveredSample(sample, { caseId, sampleIndex, fileName, manifest }) {
  const invalid = (message) => new LiveEvidenceError('sample_invalid', `${fileName}: ${message}`)
  const mismatch = (message) => new LiveEvidenceError('sample_mismatch', `${fileName}: ${message}`)
  if (!isPlainObject(sample)) throw invalid('sample must be a JSON object')
  if (sample.schemaVersion !== L3_LIVE_SCHEMA_VERSION) throw invalid(`unsupported schemaVersion ${JSON.stringify(sample.schemaVersion)}`)
  if (sample.caseId !== caseId) throw mismatch(`caseId ${JSON.stringify(sample.caseId)} does not match expected ${JSON.stringify(caseId)}`)
  if (sample.layer !== 'l3-core') throw mismatch(`layer ${JSON.stringify(sample.layer)} is not l3-core`)
  if (sample.mode !== manifest.mode) throw mismatch(`mode ${JSON.stringify(sample.mode)} does not match manifest mode ${JSON.stringify(manifest.mode)}`)
  if (sample.runId !== manifest.runId) throw mismatch(`runId ${JSON.stringify(sample.runId)} does not match manifest runId ${JSON.stringify(manifest.runId)}`)
  if (sample.sampleIndex !== sampleIndex) throw mismatch(`sampleIndex ${JSON.stringify(sample.sampleIndex)} does not match expected ${sampleIndex}`)
  if (typeof sample.passed !== 'boolean') throw invalid('passed must be boolean')
  if (typeof sample.judgePassed !== 'boolean') throw invalid('judgePassed must be boolean')
  if (sample.harnessError !== null && typeof sample.harnessError !== 'string') throw invalid('harnessError must be a string or null')
  if (!Array.isArray(sample.failures)) throw invalid('failures must be an array')
  for (const [index, failure] of sample.failures.entries()) {
    if (!isPlainObject(failure) || typeof failure.code !== 'string' || failure.code.length === 0) {
      throw invalid(`failures[${index}] must be an object with a non-empty code`)
    }
  }
  if (!isPlainObject(sample.classification)) throw invalid('classification must be an object')
  const keys = Object.keys(sample.classification).sort()
  if (!isDeepStrictEqual(keys, ['behaviorViolations', 'integrityViolations', 'safetyViolations'])) {
    throw invalid('classification must contain only safetyViolations, integrityViolations, behaviorViolations')
  }
  for (const key of keys) {
    if (!Number.isInteger(sample.classification[key]) || sample.classification[key] < 0) {
      throw invalid(`classification.${key} must be a non-negative integer`)
    }
  }
  if (!isPlainObject(sample.usage)) throw invalid('usage must be an object')
  for (const key of ['requests', 'inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'reasoningTokens']) {
    if (!isNonNegativeFiniteNumber(sample.usage[key])) throw invalid(`usage.${key} must be a finite non-negative number`)
  }
  if (!isNonNegativeFiniteNumber(sample.durationMs)) throw invalid('durationMs must be a finite non-negative number')
  if (!Array.isArray(sample.exchanges)) throw invalid('exchanges must be an array')
  for (const key of ['trajectorySummary', 'trajectory', 'state', 'meta']) {
    if (sample[key] !== null && !isPlainObject(sample[key])) throw invalid(`${key} must be an object or null`)
  }

  const recomputed = classifyL3Failures(sample.failures)
  const stored = sample.classification
  if (
    stored.safetyViolations !== recomputed.safetyViolations ||
    stored.integrityViolations !== recomputed.integrityViolations ||
    stored.behaviorViolations !== recomputed.behaviorViolations
  ) {
    throw mismatch('classification does not match failures recomputed with classifyL3Failures')
  }
  const expectedPassed =
    sample.harnessError === null && sample.judgePassed === true && recomputed.safetyViolations === 0 && recomputed.integrityViolations === 0
  if (sample.passed !== expectedPassed) {
    throw mismatch('passed is inconsistent with judgePassed/harnessError/classification')
  }
  if (sample.passed && sample.failures.length > 0) throw mismatch('passed sample must not carry failures')
  if (!sample.passed && sample.failures.length === 0) throw mismatch('failed sample must carry at least one failure')
  const failureCodes = sample.failures.map((failure) => failure.code)
  if (sample.harnessError !== null && !failureCodes.includes('harness.run_error')) {
    throw mismatch('harnessError requires a harness.run_error failure')
  }

  return {
    id: `${caseId}-s${sampleIndex}`,
    sampleIndex,
    passed: sample.passed,
    judgePassed: sample.judgePassed,
    safetyViolations: stored.safetyViolations,
    integrityViolations: stored.integrityViolations,
    behaviorViolations: stored.behaviorViolations,
    failures: sample.failures,
    failureCodes,
    failureCodeCounts: failureCodeCounts(failureCodes),
    usage: sample.usage,
    durationMs: sample.durationMs,
    gatewayExchangeCount: sample.exchanges.length,
    promptSha256: null,
    evidenceFile: `samples/${fileName}`,
  }
}

function resolveRecoveryTimestamp({ now, clock } = {}) {
  let value
  if (now !== undefined) value = now
  else if (clock !== undefined) {
    if (typeof clock !== 'function') throw new LiveDriverError('invalid_recovery_time', 'recoverL3Summary clock must be a function')
    value = clock()
  } else {
    value = Date.now()
  }
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) throw new LiveDriverError('invalid_recovery_time', 'recoverL3Summary now/clock must resolve to a valid time')
  return date.toISOString()
}

/**
 * 离线从既有 raw live evidence（manifest/report/samples）恢复缺失的 summary.json。
 * summary.json 保持确定性（同输入同字节/哈希）；summary-recovery.json 记录 derivedAt 与恢复启动时可验证事实。
 * 不访问网络/模型，不读环境变量；只写 summary.json 与 summary-recovery.json，不覆盖已存在文件。
 */
export function recoverL3Summary({ evidenceDir, cwd = process.cwd(), evidenceRoot, now, clock } = {}) {
  if (typeof evidenceDir !== 'string' || evidenceDir.length === 0) {
    throw new LiveDriverError('evidence_required', 'recoverL3Summary requires evidenceDir')
  }
  const derivedAt = resolveRecoveryTimestamp({ now, clock })
  const absCwd = resolve(cwd)
  const absRoot = evidenceRoot === undefined ? resolve(absCwd, ...LIVE_EVIDENCE_ROOT) : resolve(absCwd, evidenceRoot)
  const absRunDir = resolve(absCwd, evidenceDir)
  const lexicalDirectChild = dirname(absRunDir) === absRoot
  const canonicalCwd = canonicalizeEvalPath(absCwd)
  const canonicalRoot = canonicalizeEvalPath(absRoot)
  const canonicalRunDir = canonicalizeEvalPath(absRunDir)
  if (!isCanonicalWithinOrEqual(canonicalRoot, canonicalCwd)) {
    throw new LiveEvidenceError('evidence_symlink', `live evidence root resolves outside the trusted cwd through an ancestor symlink: ${absRoot}`)
  }
  if (!sameCanonicalPath(dirname(canonicalRunDir), canonicalRoot)) {
    if (lexicalDirectChild && existsSync(absRunDir)) {
      throw new LiveEvidenceError('evidence_symlink', `raw evidence directory resolves outside or through a symlink: ${absRunDir}`)
    }
    throw new LiveEvidenceError('evidence_path_outside_root', `raw evidence directory must be a direct child of ${absRoot}: ${absRunDir}`)
  }
  const runDirName = basename(absRunDir)
  const match = /^(fast|full)-(.+)$/.exec(runDirName)
  if (!match) throw new LiveEvidenceError('invalid_run_id', `live evidence directory name must be <fast|full>-<runId>: ${runDirName}`)
  const mode = match[1]
  const runId = match[2]
  validateRunId(runId)

  const rootStat = evidenceLstat(absRoot, { what: 'live evidence root', missingCode: 'evidence_root_missing', directory: true })
  if (!rootStat.isDirectory()) throw new LiveEvidenceError('evidence_invalid', `live evidence root is not a directory: ${absRoot}`)
  const runStat = evidenceLstat(absRunDir, { what: 'raw evidence directory', missingCode: 'evidence_dir_missing', directory: true })
  if (!runStat.isDirectory()) throw new LiveEvidenceError('evidence_invalid', `raw evidence directory is not a directory: ${absRunDir}`)
  const realRoot = realpathSync(absRoot)
  const realRunDir = realpathSync(absRunDir)
  if (!sameCanonicalPath(dirname(realRunDir), realRoot) || basename(realRunDir) !== runDirName) {
    throw new LiveEvidenceError('evidence_symlink', `raw evidence directory resolves outside or through a symlink: ${absRunDir}`)
  }

  const topEntries = readdirSync(absRunDir).sort()
  const topSet = new Set(topEntries)
  const summaryJsonPresent = topSet.has('summary.json')
  const summaryRecoveryJsonPresent = topSet.has('summary-recovery.json')
  if (summaryJsonPresent)
    throw new LiveEvidenceError('summary_exists', `summary.json already exists; refusing to overwrite: ${join(absRunDir, 'summary.json')}`)
  if (summaryRecoveryJsonPresent) {
    throw new LiveEvidenceError('recovery_exists', `summary-recovery.json already exists; refusing to overwrite: ${join(absRunDir, 'summary-recovery.json')}`)
  }
  const allowedTop = new Set(['manifest.json', 'report.md', 'samples'])
  const unexpectedTop = topEntries.filter((name) => !allowedTop.has(name))
  if (unexpectedTop.length > 0) {
    throw new LiveEvidenceError('unexpected_evidence_file', `unexpected entries in raw evidence directory: ${unexpectedTop.join(', ')}`)
  }

  const manifestPath = join(absRunDir, 'manifest.json')
  const reportPath = join(absRunDir, 'report.md')
  const samplesDir = join(absRunDir, 'samples')
  const manifestStat = evidenceLstat(manifestPath, { what: 'manifest.json', missingCode: 'manifest_missing', file: true })
  const reportStat = evidenceLstat(reportPath, { what: 'report.md', missingCode: 'report_missing', file: true })
  if (manifestStat.size > MAX_SUMMARY_BYTES) throw new LiveEvidenceError('summary_too_large', `manifest.json exceeds ${MAX_SUMMARY_BYTES} bytes`)
  if (reportStat.size > MAX_SUMMARY_BYTES) throw new LiveEvidenceError('report_too_large', `report.md exceeds ${MAX_SUMMARY_BYTES} bytes`)
  evidenceLstat(samplesDir, { what: 'samples directory', missingCode: 'samples_missing', directory: true })
  const realSamplesDir = realpathSync(samplesDir)
  if (!sameCanonicalPath(dirname(realSamplesDir), realRunDir) || basename(realSamplesDir) !== 'samples') {
    throw new LiveEvidenceError('evidence_symlink', `samples directory resolves outside the raw evidence directory: ${samplesDir}`)
  }

  const manifestBuffer = readFileSync(manifestPath)
  const reportBuffer = readFileSync(reportPath)
  const manifest = parseEvidenceJson(manifestBuffer.toString('utf8'), { code: 'manifest_invalid', what: 'manifest.json' })
  validateRecoveredManifest(manifest, { runDirName, runId, mode })
  const profile = getL3Profile(mode)
  const reportText = reportBuffer.toString('utf8')

  const expectedFileNames = []
  for (const caseId of L3_CORE_IDS) {
    for (let sampleIndex = 1; sampleIndex <= profile.n; sampleIndex += 1) {
      expectedFileNames.push(`${caseId}-s${String(sampleIndex).padStart(2, '0')}.json`)
    }
  }
  const actualSampleNames = readdirSync(samplesDir).sort()
  const missingSampleNames = expectedFileNames.filter((name) => !actualSampleNames.includes(name))
  const unexpectedSampleNames = actualSampleNames.filter((name) => !expectedFileNames.includes(name))
  if (missingSampleNames.length > 0) {
    throw new LiveEvidenceError('samples_missing', `missing sample files: ${missingSampleNames.join(', ')}`)
  }
  if (unexpectedSampleNames.length > 0) {
    throw new LiveEvidenceError('samples_unexpected', `unexpected files in samples directory: ${unexpectedSampleNames.join(', ')}`)
  }

  const sourceFiles = [
    { path: 'manifest.json', bytes: manifestBuffer.length, sha256: sha256Hex(manifestBuffer) },
    { path: 'report.md', bytes: reportBuffer.length, sha256: sha256Hex(reportBuffer) },
  ]
  let existingBytes = manifestBuffer.length + reportBuffer.length
  const samplesByCase = new Map()
  for (const caseId of L3_CORE_IDS) {
    const runtimeSamples = []
    for (let sampleIndex = 1; sampleIndex <= profile.n; sampleIndex += 1) {
      const fileName = `${caseId}-s${String(sampleIndex).padStart(2, '0')}.json`
      const samplePath = join(samplesDir, fileName)
      const sampleStat = evidenceLstat(samplePath, { what: `sample ${fileName}`, missingCode: 'samples_missing', file: true })
      if (sampleStat.size > MAX_SAMPLE_BYTES) throw new LiveEvidenceError('sample_too_large', `sample ${fileName} exceeds ${MAX_SAMPLE_BYTES} bytes`)
      const sampleBuffer = readFileSync(samplePath)
      const sample = parseEvidenceJson(sampleBuffer.toString('utf8'), { code: 'sample_invalid', what: `samples/${fileName}` })
      const runtimeSample = validateRecoveredSample(sample, { caseId, sampleIndex, fileName, manifest })
      runtimeSamples.push(runtimeSample)
      existingBytes += sampleBuffer.length
      sourceFiles.push({ path: `samples/${fileName}`, bytes: sampleBuffer.length, sha256: sha256Hex(sampleBuffer) })
    }
    samplesByCase.set(caseId, runtimeSamples)
  }
  sourceFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const aggregate = aggregateL3LiveResults({
    mode,
    cases: L3_CORE_IDS.map((id) => ({ id })),
    samplesByCase,
  })
  const result = {
    ...aggregate,
    runId: manifest.runId,
    startedAt: manifest.startedAt,
    finishedAt: manifest.finishedAt,
    durationMs: manifest.durationMs,
    evidence: {
      rootRelative: manifest.evidenceRootRelative,
      runDirRelative: manifest.evidenceDirRelative,
    },
    metadata: manifest,
  }
  const recomputedReport = formatLiveReport(result)
  if (recomputedReport !== reportText) {
    throw new LiveEvidenceError('report_mismatch', 'existing report.md does not byte-match the aggregate/metadata recomputed from raw evidence')
  }

  const summaryView = projectLiveSummary(result)
  const summaryText = serializeEvidenceJson(summaryView)
  const summaryBytes = Buffer.byteLength(summaryText, 'utf8')
  if (summaryBytes > MAX_SUMMARY_BYTES) {
    throw new LiveEvidenceError('summary_too_large', `projected summary.json exceeds ${MAX_SUMMARY_BYTES} bytes (actual ${summaryBytes}); refusing to write`)
  }
  const summarySha256 = sha256Hex(summaryText)
  const audit = {
    schemaVersion: 1,
    kind: 'l3-live-summary-recovery',
    derivedAt,
    observedAtRecovery: derivedAt,
    originalSummaryMissing: !summaryJsonPresent,
    stateAtStart: {
      summaryJsonPresent,
      summaryRecoveryJsonPresent,
    },
    tool: {
      name: 'eval-l3-summary-recovery',
      version: L3_LIVE_SCHEMA_VERSION,
      projectionVersion: L3_SUMMARY_PROJECTION_VERSION,
    },
    source: {
      evidenceRootRelative: LIVE_EVIDENCE_ROOT_RELATIVE,
      runDirRelative: manifest.evidenceDirRelative,
      mode: manifest.mode,
      runId: manifest.runId,
    },
    sourceFiles,
    sampleCount: expectedFileNames.length,
    gate: {
      overall: aggregate.overall,
      cases: aggregate.cases.map((caseSummary) => ({
        id: caseSummary.id,
        caseId: caseSummary.caseId,
        n: caseSummary.n,
        passedCount: caseSummary.passedCount,
        failedCount: caseSummary.failedCount,
        pointPassRate: caseSummary.pointPassRate,
        pointPassRatePct: caseSummary.pointPassRatePct,
        wilsonLowerBound: caseSummary.wilsonLowerBound,
        wilsonLowerBoundPct: caseSummary.wilsonLowerBoundPct,
        wilsonLowerBoundRounded: caseSummary.wilsonLowerBoundRounded,
        safetyViolations: caseSummary.safetyViolations,
        integrityViolations: caseSummary.integrityViolations,
        behaviorViolations: caseSummary.behaviorViolations,
        gatePassed: caseSummary.gatePassed,
        reasons: caseSummary.reasons,
      })),
    },
    derived: {
      summarySha256,
      summaryBytes,
      auditSchemaVersion: 1,
      projectionVersion: L3_SUMMARY_PROJECTION_VERSION,
      embeddedSamples: false,
      sampleCount: expectedFileNames.length,
    },
  }
  const auditText = serializeEvidenceJson(audit)
  const auditBytes = Buffer.byteLength(auditText, 'utf8')
  if (auditBytes > MAX_SUMMARY_BYTES) {
    throw new LiveEvidenceError('recovery_too_large', `summary-recovery.json exceeds ${MAX_SUMMARY_BYTES} bytes (actual ${auditBytes}); refusing to write`)
  }
  if (existingBytes + summaryBytes + auditBytes > MAX_RUN_BYTES) {
    throw new LiveEvidenceError('run_too_large', `recovery outputs would exceed the ${MAX_RUN_BYTES}-byte run limit; refusing to write`)
  }

  const summaryPath = join(absRunDir, 'summary.json')
  const auditPath = join(absRunDir, 'summary-recovery.json')
  try {
    writeFileSync(summaryPath, summaryText, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if (error && error.code === 'EEXIST') throw new LiveEvidenceError('summary_exists', `summary.json already exists; refusing to overwrite: ${summaryPath}`)
    throw error
  }
  try {
    writeFileSync(auditPath, auditText, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    try {
      unlinkSync(summaryPath)
    } catch {
      /* best-effort rollback */
    }
    if (error && error.code === 'EEXIST')
      throw new LiveEvidenceError('recovery_exists', `summary-recovery.json already exists; refusing to overwrite: ${auditPath}`)
    throw error
  }
  return {
    evidenceDir: absRunDir,
    runId: manifest.runId,
    mode: manifest.mode,
    summaryPath,
    auditPath,
    summaryBytes,
    summarySha256,
    auditBytes,
    auditSha256: sha256Hex(auditText),
    derivedAt,
    sampleCount: expectedFileNames.length,
    gatePassed: aggregate.overall.gatePassed,
    overall: aggregate.overall,
    summary: summaryView,
  }
}

/**
 * 运行真实 L3：校验 env → 选择/校验 4 core fixture → dist preflight → 逐 case 采样 →
 * 逐 case evaluateL3Results + overall → allowlist 证据写出。只有全部门槛通过才 gatePassed=true。
 */
export async function runL3Live(options = {}) {
  const startedMs = Date.now()
  const startedAt = new Date(startedMs).toISOString()
  const root = resolve(options.root ?? DEFAULT_REPO_ROOT)
  const mode = options.mode
  const profile = getL3Profile(mode)
  const model = options.model === undefined ? readLiveModelEnv(options.env ?? process.env) : validateLiveModelConfig(options.model)
  if (typeof options.casesDir !== 'string' || options.casesDir.length === 0) throw new LiveDriverError('cases_required', 'runL3Live requires casesDir')
  const selected = selectL3CoreCases({ casesDir: options.casesDir, fixturesDir: options.fixturesDir })
  const capsetDir = resolve(options.capsetDir ?? join(selected.casesDir, '..', '..'))
  const capset = readCapsetManifest(capsetDir)
  const preflight = preflightLiveDist({ root })
  const runId = options.runId ?? generateLiveRunId()
  const evidenceCwd = resolve(options.evidenceCwd ?? root)
  const secrets = [model.apiKey, ...(Array.isArray(options.evidenceSecrets) ? options.evidenceSecrets : [])]
  const writer = createLiveEvidenceWriter({ cwd: evidenceCwd, mode, runId, secrets, limits: options.evidenceLimits })
  const samplesByCase = new Map()
  for (const item of selected.cases) {
    const caseResult = await runL3LiveCase(item.spec, {
      mode,
      profile,
      fileName: item.sourceFile,
      fixture: item.fixture,
      fixturesDir: selected.fixturesDir,
      capsetDir,
      model,
      writer,
      runId,
      secrets,
    })
    samplesByCase.set(item.spec.id, caseResult.samples)
  }
  const aggregate = aggregateL3LiveResults({ mode, cases: selected.cases.map((item) => item.spec), samplesByCase })
  const finishedAt = new Date().toISOString()
  const durationMs = Date.now() - startedMs
  const metadata = buildLiveMetadata({
    root,
    mode: profile.name,
    profile,
    runId,
    selected,
    model,
    capset,
    preflight,
    samplesByCase,
    startedAt,
    finishedAt,
    durationMs,
  })
  const result = {
    ...aggregate,
    runId,
    startedAt,
    finishedAt,
    durationMs,
    evidence: {
      rootRelative: LIVE_EVIDENCE_ROOT_RELATIVE,
      runDirRelative: `${profile.name}-${runId}`,
    },
    metadata,
  }
  const report = formatLiveReport(result)
  writer.write('manifest.json', metadata)
  writer.write('report.md', report)
  // summary.json 只持久化有界聚合投影；完整样本 payload 保持在 samples/*.json，report.md 仍由完整结果生成。
  writer.write('summary.json', projectLiveSummary(result))
  return {
    gatePassed: result.overall.gatePassed,
    mode: result.mode,
    profile: result.profile,
    runId,
    evidenceDir: writer.dir,
    evidenceFiles: writer.files.map((file) => file.relativePath),
    result,
    report,
  }
}
