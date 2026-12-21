/**
 * Legacy v1 失败留证 gate（security-review 100 R1）。
 *
 * 默认关闭：只认精确 env === '1' 或显式 CLI boolean flag；CI/常见厂商 CI 环境即使传了
 * env/flag 也一律硬禁，且不接触文件系统。flag 只影响 legacy 失败 dump，不改变判分/退出码。
 */
export const LEGACY_FAILURE_DUMP_ENV = 'LODESTAR_EVAL_LEGACY_FAILURE_DUMP'
export const LEGACY_FAILURE_DUMP_FLAG = '--legacy-failure-dump'

const CI_VENDOR_ENV_NAMES = Object.freeze([
  'CI',
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'TF_BUILD',
  'BUILDKITE',
  'JENKINS_URL',
  'TEAMCITY_VERSION',
  'CIRCLECI',
  'TRAVIS',
  'APPVEYOR',
  'BITBUCKET_BUILD_NUMBER',
  'CODEBUILD_BUILD_ID',
  'DRONE',
])

function isTruthyCiValue(value) {
  if (value === undefined || value === null || value === false) return false
  const text = typeof value === 'string' ? value : String(value)
  return text.length > 0 && text !== '0' && text !== 'false'
}

/** 只用于 gate 的 CI 检测；不读取文件/网络。 */
export function isCiEnvironment(env = {}) {
  if (env === null || typeof env !== 'object') return false
  for (const name of CI_VENDOR_ENV_NAMES) {
    let value
    try {
      value = env[name]
    } catch {
      return true
    }
    if (isTruthyCiValue(value)) return true
  }
  return false
}

/** CLI 只接受独立、精确的 `--legacy-failure-dump`；不支持 `=1` 或任何根/输出目录参数。 */
export function hasLegacyFailureDumpFlag(argv = []) {
  return Array.isArray(argv) && argv.some((item) => item === LEGACY_FAILURE_DUMP_FLAG)
}

/**
 * 唯一 gate。env 只认 `=== '1'`；argvFlag 只认 boolean true；CI 优先且硬禁。
 * 始终检查 env 中的 CI/厂商变量；isCI:true 只能额外收紧，isCI:false 不能覆盖真实 CI。
 * 测试通过注入 env 对象模拟 CI，不提供关闭 CI 检测的生产开关。
 */
export function isLegacyFailureDumpEnabled({ env = {}, argvFlag = false, isCI } = {}) {
  const ci = isCI === true || isCiEnvironment(env)
  if (ci) return Object.freeze({ enabled: false, reason: 'disabled_ci' })
  let envEnabled
  try {
    envEnabled = env !== null && typeof env === 'object' && env[LEGACY_FAILURE_DUMP_ENV] === '1'
  } catch {
    envEnabled = false
  }
  if (envEnabled || argvFlag === true) return Object.freeze({ enabled: true, reason: 'local_explicit' })
  return Object.freeze({ enabled: false, reason: 'default_disabled' })
}
