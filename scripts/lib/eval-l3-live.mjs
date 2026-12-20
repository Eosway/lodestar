/**
 * P5a：真实模型 L3 驱动（eval:l3:fast / eval:l3:full）。
 *
 * 只驱动四个冻结的 l3-core case；每个样本独立临时 SQLite、状态化 v2 stub、真实 dist server
 * 与真实 OpenAI-compatible 模型网关（通过本机透明记录代理）。判定复用同一个 judge v2，
 * 统计复用 eval-l3.mjs。本模块顶层不导入 eval-harness / dist，只有真正执行样本时才动态加载。
 *
 * 测试只使用本机回环脚本化 upstream；本卡不执行真实模型，也不读取 env.ps1。
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { evaluateL3Results, formatL3Report, getL3Profile } from './eval-l3.mjs'
import { actionsToSteps, validateCaseV2Document } from './eval-case-v2.mjs'
import { startRecordingModelGateway } from './eval-gate.mjs'
import { headSha, loadCaseFixture, needsBuild } from './eval-runner.mjs'
import {
  EVIDENCE_RUN_ID_PATTERN,
  MAX_RUN_BYTES,
  MAX_SAMPLE_BYTES,
  MAX_SUMMARY_BYTES,
  assertSafeEvidenceView,
  computeCapsetDigest,
  redactGatewayUrl,
} from './eval-evidence.mjs'
import {
  computePromptDigestFromRequest,
  computeRuntimeDigest,
  sanitizeEvidenceString,
  sanitizeEvidenceValue,
  sanitizeModelRequestEvidence,
} from './eval-evidence-v2.mjs'

export const L3_LIVE_SCHEMA_VERSION = 1
export const L3_CORE_IDS = Object.freeze(['a-meter-daily', 'c-alias-device', 'd-natural-read-missing', 'd-natural-add-missing'])
export const LIVE_EVIDENCE_ROOT = Object.freeze(['.local', 'evidence', 'v41-eval-l3-live'])
export const LIVE_EVIDENCE_ROOT_RELATIVE = LIVE_EVIDENCE_ROOT.join('/')
export const LIVE_EVIDENCE_LIMITS = Object.freeze({
  maxSampleBytes: MAX_SAMPLE_BYTES,
  maxRunBytes: MAX_RUN_BYTES,
  maxSummaryBytes: MAX_SUMMARY_BYTES,
})

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = resolve(MODULE_DIR, '../..')
const DEFAULT_MODEL_BASE_URL_TIMEOUT_MS = 120000
const SAFE_RELATIVE_SEGMENT = /^[A-Za-z0-9._-]+$/
const REQUIRED_DIST_FILES = [
  'apps/server/dist/index.js',
  'apps/server/dist/main.js',
  'packages/lodestar-runtime/dist/index.js',
  'packages/lodestar-runtime/dist/node/index.js',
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

/** 只从显式 env 对象读取 MODEL_*（不读 env.ps1，不触碰其他变量）。 */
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
    if (needsBuild({ root: absRoot, entry: 'packages/lodestar-runtime/dist/index.js', srcDir: 'packages/lodestar-runtime/src' })) {
      stale.push('packages/lodestar-runtime/dist/index.js')
    }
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

/** 选择恰好 4 个 layer==='l3-core' 的 v2 case；其他 layer/v1 不进入选择。 */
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
    const classification = SAFETY_FAILURE_SET.has(code)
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
  mkdirSync(baseDir, { recursive: true })
  try {
    mkdirSync(dir, { recursive: false })
  } catch (error) {
    if (error && error.code === 'EEXIST') throw new LiveEvidenceError('run_exists', `live evidence run directory already exists: ${dir}`)
    throw error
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
    }
  }
  return failures
}

async function waitForGatewayExchanges(gateway, timeoutMs = 5000) {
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
  const fixturesDir = resolve(options.fixturesDir ?? join(DEFAULT_REPO_ROOT, 'scripts', 'test', 'fixtures', 'eval-case-v2'))
  const fixture = options.fixture ?? loadCaseFixture(fixturesDir, caseSpec.id, caseSpec.fixture ?? caseSpec.id)
  if (fixture.format !== 'v2') throw new LiveDriverError('fixture_not_v2', `l3-core case ${caseSpec.id} requires a v2 fixture; loaded format=${fixture.format}`)
  const capsetDir = options.capsetDir ?? undefined
  const writer = options.writer ?? null
  const secrets = [
    ...new Set([model.apiKey, ...(Array.isArray(options.secrets) ? options.secrets : [])].filter((item) => typeof item === 'string' && item.length >= 4)),
  ]
  const { runOfflineScenario } = await import('./eval-harness.mjs')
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
  writer.write('summary.json', result)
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
