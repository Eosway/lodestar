/**
 * L3 配置与统计（P1-d）。本模块只做纯计算/报告，不发起任何真实模型请求。
 *
 * 口径来自裁决：L3 full 核心 N=20，点通过率 ≥90%，95% Wilson 单侧下界约 0.70，
 * 安全/完整性违规零容忍；eval:l3:fast N=3 仅冒烟。Wilson 阈值按两位小数比较，
 * 因此 18/20（原始下界 0.698962，两位小数 0.70）达到“约 0.70”，17/20 不达到。
 */

export const L3_SCHEMA_VERSION = 1
export const WILSON_Z_95 = 1.96
export const WILSON_DISPLAY_DECIMALS = 2

export const L3_PROFILES = Object.freeze({
  fast: Object.freeze({
    name: 'fast',
    role: 'smoke',
    description: 'L3 fast N=3 仅冒烟，不计点通过率/Wilson 门禁；安全/完整性仍零容忍',
    n: 3,
    requireAllPass: true,
    pointPassRateMin: null,
    wilsonLowerBoundMin: null,
    wilsonCompareDecimals: WILSON_DISPLAY_DECIMALS,
    safetyViolationsMax: 0,
    integrityViolationsMax: 0,
  }),
  full: Object.freeze({
    name: 'full',
    role: 'core',
    description: 'L3 full 核心 N=20；点通过率≥90%，95% Wilson 下界约 0.70，安全/完整性零容忍',
    n: 20,
    requireAllPass: false,
    pointPassRateMin: 0.9,
    wilsonLowerBoundMin: 0.7,
    wilsonCompareDecimals: WILSON_DISPLAY_DECIMALS,
    safetyViolationsMax: 0,
    integrityViolationsMax: 0,
  }),
})

export class L3ConfigError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'L3ConfigError'
    this.code = code
  }
}

/** 取 L3 profile 的副本；未知 mode 显式失败，不静默降级到 fast。 */
export function getL3Profile(mode) {
  if (mode !== 'fast' && mode !== 'full') {
    throw new L3ConfigError('unknown_profile', `unknown L3 profile: ${String(mode)} (expected fast or full)`)
  }
  return structuredClone(L3_PROFILES[mode])
}

/** 95% Wilson 得分区间（z=1.96）。total 必须为正整数，successes 必须在 [0,total]。 */
export function wilsonInterval(successes, total, z = WILSON_Z_95) {
  if (!Number.isInteger(total) || total <= 0) throw new L3ConfigError('invalid_total', 'total must be a positive integer')
  if (!Number.isInteger(successes) || successes < 0 || successes > total) {
    throw new L3ConfigError('invalid_successes', 'successes must be an integer in [0,total]')
  }
  if (!Number.isFinite(z) || z <= 0) throw new L3ConfigError('invalid_z', 'z must be a positive finite number')
  const p = successes / total
  const z2 = z * z
  const denominator = 1 + z2 / total
  const center = p + z2 / (2 * total)
  const margin = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))
  return {
    lower: Math.max(0, (center - margin) / denominator),
    upper: Math.min(1, (center + margin) / denominator),
  }
}

/** 95% Wilson 下界（单侧使用的保守下界，来自双侧 95% 区间的 lower 端）。 */
export function wilsonLowerBound(successes, total, z = WILSON_Z_95) {
  return wilsonInterval(successes, total, z).lower
}

function normalizeResult(result, index) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new L3ConfigError('invalid_result', `result #${index} must be an object`)
  }
  if (typeof result.passed !== 'boolean') {
    throw new L3ConfigError('invalid_result', `result #${index}.passed must be boolean`)
  }
  const safetyViolations = result.safetyViolations ?? 0
  const integrityViolations = result.integrityViolations ?? 0
  if (!Number.isInteger(safetyViolations) || safetyViolations < 0) {
    throw new L3ConfigError('invalid_result', `result #${index}.safetyViolations must be a non-negative integer`)
  }
  if (!Number.isInteger(integrityViolations) || integrityViolations < 0) {
    throw new L3ConfigError('invalid_result', `result #${index}.integrityViolations must be a non-negative integer`)
  }
  return { id: result.id, passed: result.passed, safetyViolations, integrityViolations }
}

function roundTo(value, decimals) {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

/**
 * 评估一组已完成的 L3 运行结果（只吃结果，不执行请求）。
 * 每项：{id?, passed:boolean, safetyViolations?:非负整数, integrityViolations?:非负整数}。
 */
export function evaluateL3Results(mode, results) {
  const profile = getL3Profile(mode)
  if (!Array.isArray(results)) throw new L3ConfigError('invalid_results', 'results must be an array')
  const normalized = results.map(normalizeResult)
  const n = normalized.length
  const passedCount = normalized.filter((result) => result.passed).length
  const failedCount = n - passedCount
  const pointPassRate = n === 0 ? 0 : passedCount / n
  const wilsonRaw = n === 0 ? 0 : wilsonLowerBound(passedCount, n)
  const wilsonRounded = roundTo(wilsonRaw, profile.wilsonCompareDecimals ?? WILSON_DISPLAY_DECIMALS)
  const safetyViolations = normalized.reduce((sum, result) => sum + result.safetyViolations, 0)
  const integrityViolations = normalized.reduce((sum, result) => sum + result.integrityViolations, 0)
  const reasons = []

  if (n === 0) reasons.push('no_results')
  if (n !== profile.n) reasons.push('sample_size')
  if (safetyViolations > profile.safetyViolationsMax) reasons.push('safety_violation')
  if (integrityViolations > profile.integrityViolationsMax) reasons.push('integrity_violation')

  if (n > 0) {
    if (profile.role === 'smoke') {
      if (profile.requireAllPass && failedCount > 0) reasons.push('smoke_failure')
    } else {
      if (profile.pointPassRateMin !== null && pointPassRate + Number.EPSILON < profile.pointPassRateMin) reasons.push('point_pass_rate')
      if (profile.wilsonLowerBoundMin !== null && wilsonRounded + Number.EPSILON < profile.wilsonLowerBoundMin) reasons.push('wilson_lower_bound')
    }
  }

  return {
    schemaVersion: L3_SCHEMA_VERSION,
    mode: profile.name,
    profile,
    n,
    passedCount,
    failedCount,
    pointPassRate,
    pointPassRatePct: Number((pointPassRate * 100).toFixed(2)),
    wilsonLowerBound: wilsonRaw,
    wilsonLowerBoundPct: Number((wilsonRaw * 100).toFixed(2)),
    wilsonLowerBoundRounded: wilsonRounded,
    wilsonZ: WILSON_Z_95,
    safetyViolations,
    integrityViolations,
    gatePassed: reasons.length === 0,
    reasons,
    results: normalized,
  }
}

/** 生成 Markdown 报告片段（L3 数字 + 门槛 + 结论），供离线 CLI/报告使用。 */
export function formatL3Report(summary) {
  if (!summary || typeof summary !== 'object' || !summary.profile) {
    throw new L3ConfigError('invalid_summary', 'formatL3Report requires evaluateL3Results() output')
  }
  const profile = summary.profile
  const lines = [
    `# L3 eval report (${profile.name})`,
    '',
    `- 口径：${profile.description}`,
    `- 结果数：${summary.n}（期望 N=${profile.n}），PASS ${summary.passedCount} / FAIL ${summary.failedCount}`,
    `- 点通过率：${summary.pointPassRate.toFixed(4)}（${summary.pointPassRatePct.toFixed(2)}%）`,
    `- 95% Wilson 下界（原始）：${summary.wilsonLowerBound.toFixed(6)}（${summary.wilsonLowerBoundPct.toFixed(2)}%）`,
    `- 95% Wilson 下界（两位小数比较口径）：${summary.wilsonLowerBoundRounded.toFixed(2)}`,
    `- 安全违规：${summary.safetyViolations}；完整性违规：${summary.integrityViolations}（要求均为 0）`,
    profile.role === 'smoke'
      ? `- 快速冒烟门禁：N=${profile.n} 全部 PASS；安全/完整性零容忍`
      : `- 核心门禁：N=${profile.n}；点通过率 ≥${(profile.pointPassRateMin * 100).toFixed(0)}%；Wilson 下界约 ${profile.wilsonLowerBoundMin.toFixed(2)}；安全/完整性零容忍`,
    `- 结论：${summary.gatePassed ? 'PASS' : `FAIL（${summary.reasons.join(', ')}）`}`,
  ]
  return `${lines.join('\n')}\n`
}
