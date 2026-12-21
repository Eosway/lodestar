import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

const SAFE_CASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SAFE_SHA = /^[0-9a-f]{7,64}$/
const SAFE_HEX_SUFFIX = /^[0-9a-f]{8,32}$/
const FAILURE_ROOT_RELATIVE = join('.local', 'task', 'evals', 'failures')

function canonicalKey(target) {
  return process.platform === 'win32' ? target.toLowerCase() : target
}

function reject(code) {
  return { removed: false, code }
}

function isStrictRelative(base, target) {
  const rel = relative(canonicalKey(base), canonicalKey(target))
  return rel !== '' && rel !== '.' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function validateShape({ root, evidenceDir, caseId }) {
  if (typeof root !== 'string' || root.length === 0 || typeof evidenceDir !== 'string' || evidenceDir.length === 0) {
    return reject('cleanup_invalid_target')
  }
  if (typeof caseId !== 'string' || !SAFE_CASE_ID.test(caseId)) return reject('cleanup_invalid_target')
  const rootPath = resolve(root)
  const failuresRoot = resolve(rootPath, FAILURE_ROOT_RELATIVE)
  const target = resolve(evidenceDir)
  const rel = relative(failuresRoot, target)
  if (rel === '' || rel === '.' || rel === '..' || /^(?:\.\.)(?:[\\/]|$)/.test(rel) || isAbsolute(rel) || rel.includes('\0')) {
    return reject('cleanup_invalid_target')
  }
  // writer 生成形状固定为 <sha>/<caseId>-<hex>：仅接受 failures 根下的两段、本次 caseId 的随机目录。
  const segments = rel.split(/[\\/]/)
  if (segments.length !== 2) return reject('cleanup_invalid_target')
  const [shaSegment, leafName] = segments
  if (!SAFE_SHA.test(shaSegment)) return reject('cleanup_invalid_target')
  const leafPattern = new RegExp(`^${escapeRegExp(caseId)}-([0-9a-f]{8,32})$`)
  const suffixMatch = leafPattern.exec(leafName)
  if (suffixMatch === null || !SAFE_HEX_SUFFIX.test(suffixMatch[1])) return reject('cleanup_invalid_target')
  return { ok: true, rootPath, failuresRoot, target, shaSegment, leafName }
}

/**
 * 仅清理本次 live R2 runCase 生成的安全失败留证目录（selftest-only，非产品 API）。
 * 固定相对形状 <repoRoot>/.local/task/evals/failures/<sha>/<caseId>-<hex>；
 * 逐段 lstat 拒绝任何链接/reparse，realpath 后再做严格 containment；
 * 任何校验失败/删除异常都不外抛且绝不调用删除。
 */
export function cleanupLiveFailureEvidence({ root, evidenceDir, caseId = 'r-miss', rm = rmSync, lstat = lstatSync, realpath } = {}) {
  try {
    const shape = validateShape({ root, evidenceDir, caseId })
    if (!shape.ok) return shape
    const realPath =
      typeof realpath === 'function'
        ? realpath
        : (target) => {
            return realpathSync.native(target)
          }
    const components = ['.local', 'task', 'evals', 'failures', shape.shaSegment, shape.leafName]
    const lexicalPaths = [shape.rootPath]
    let current = shape.rootPath
    for (const segment of components) {
      current = join(current, segment)
      lexicalPaths.push(current)
    }
    // 从注入/受信根到目标逐段 lstat；任何链接（Windows junction 亦为 link）先拒绝，绝不沿链接继续。
    for (const item of lexicalPaths) {
      let stats
      try {
        stats = lstat(item)
      } catch {
        return reject('cleanup_target_missing')
      }
      if (stats.isSymbolicLink()) return reject('cleanup_symlink_rejected')
      if (!stats.isDirectory()) return reject('cleanup_not_directory')
    }
    let canonicalPaths
    try {
      canonicalPaths = lexicalPaths.map((item) => realPath(item))
    } catch {
      return reject('cleanup_realpath_failed')
    }
    const rootReal = canonicalPaths[0]
    const failuresReal = canonicalPaths[4]
    const shaReal = canonicalPaths[5]
    const targetReal = canonicalPaths[6]
    if (typeof rootReal !== 'string' || typeof failuresReal !== 'string' || typeof shaReal !== 'string' || typeof targetReal !== 'string') {
      return reject('cleanup_containment_failed')
    }
    // canonical（realpath）后核对从 root 到 failures 的固定路径，以及 failures→sha→target 的严格直接子关系。
    if (canonicalKey(relative(canonicalKey(rootReal), canonicalKey(failuresReal))) !== canonicalKey(FAILURE_ROOT_RELATIVE)) {
      return reject('cleanup_containment_failed')
    }
    if (!isStrictRelative(rootReal, failuresReal) || !isStrictRelative(failuresReal, shaReal) || !isStrictRelative(failuresReal, targetReal)) {
      return reject('cleanup_containment_failed')
    }
    if (!isStrictRelative(shaReal, targetReal)) return reject('cleanup_containment_failed')
    if (canonicalKey(relative(canonicalKey(failuresReal), canonicalKey(shaReal))) !== canonicalKey(shape.shaSegment)) {
      return reject('cleanup_containment_failed')
    }
    if (canonicalKey(relative(canonicalKey(shaReal), canonicalKey(targetReal))) !== canonicalKey(shape.leafName)) {
      return reject('cleanup_containment_failed')
    }
    if (canonicalKey(relative(canonicalKey(failuresReal), canonicalKey(targetReal))) !== canonicalKey(join(shape.shaSegment, shape.leafName))) {
      return reject('cleanup_containment_failed')
    }
    try {
      rm(targetReal, { recursive: true, force: false })
    } catch {
      return reject('cleanup_failed')
    }
    return { removed: true, code: 'removed' }
  } catch {
    return reject('cleanup_failed')
  }
}
