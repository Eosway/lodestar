import { builtinModules } from 'node:module'
import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { LEGACY_FAILURE_DUMP_ENV, LEGACY_FAILURE_DUMP_FLAG } from '../legacy/v1/failure-dump-gate.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const EVAL_ROOT = resolve(HERE, '..')
export const DEFAULT_REPO_ROOT = resolve(EVAL_ROOT, '..', '..')
export const EVAL_PACKAGE_NAME = '@eosway/lodestar-eval'
export const EVAL_PACKAGE_REL = 'tools/eval'

export const FORBIDDEN_RECURSIVE_SCRIPTS = Object.freeze(['test', 'build', 'test:unit', 'test:contract', 'sweep'])
export const FORBIDDEN_LIFECYCLE_SCRIPTS = Object.freeze([
  'preinstall',
  'install',
  'postinstall',
  'prepare',
  'prepack',
  'prepublish',
  'prepublishOnly',
  'publish',
  'postpublish',
  'release',
])

const DOMAIN_ALLOWED_BUILTINS = new Set(['util', 'crypto'])
const PUBLIC_PRODUCT_ROOTS = [
  '@eosway/lodestar-runtime',
  '@eosway/lodestar-spec',
  '@eosway/lodestar-core',
  '@eosway/lodestar-capset',
  '@eosway/lodestar-client',
  '@eosway/lodestar-vue',
  '@eosway/lodestar-cli',
]
const SERVER_PUBLIC_TESTING = '@eosway/lodestar-server/testing'
// O-1：legacy/v1 只可向下依赖已审定的共享纯模块，不能经 runtime/harness 间接触达 adapters/product。
const LEGACY_SHARED_TARGETS = new Set([
  'domain/fixture-v2.mjs',
  'domain/domains.mjs',
  'runtime/loopback.mjs',
  'runtime/stub-v2.mjs',
  'runtime/recording-gateway.mjs',
  'runtime/shared.mjs',
  'evidence/shared.mjs',
])
const BUILTIN_SET = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`), 'node:test'])
const REGEX_PREFIX_KEYWORDS = new Set(['return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof', 'in', 'of', 'new', 'yield', 'await', 'else', 'do'])
const REGEX_PREFIX_PUNCT = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '?', '&', '|', '+', '-', '*', '%', '^', '~', '<', '>'])
export const EXECUTABLE_EXTENSIONS = Object.freeze(['.mjs', '.js', '.cjs', '.mts', '.cts', '.ts', '.jsx', '.tsx'])
const CODE_EXTENSIONS = EXECUTABLE_EXTENSIONS
const REQUIRE_NAME = ['requ', 'ire'].join('')
const CREATE_REQUIRE_NAME = ['create', 'Require'].join('')
const GET_BUILTIN_NAME = ['getBuiltin', 'Module'].join('')
const CONSTRUCTOR_NAME = ['con', 'structor'].join('')
const DYNAMIC_CODE_NAMES = new Set([
  ['ev', 'al'].join(''),
  ['Fun', 'ction'].join(''),
  ['Async', 'Function'].join(''),
  ['Generator', 'Function'].join(''),
  ['AsyncGenerator', 'Function'].join(''),
])
const SUSPICIOUS_GLOBAL_STRINGS = new Set([...DYNAMIC_CODE_NAMES, REQUIRE_NAME, CREATE_REQUIRE_NAME, GET_BUILTIN_NAME, CONSTRUCTOR_NAME])

function isIdentStart(char) {
  return (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || char === '_' || char === '$'
}

function isIdentPart(char) {
  return isIdentStart(char) || (char >= '0' && char <= '9')
}

function regexCanStart(previous) {
  if (previous === undefined) return true
  if (previous.type === 'id') return REGEX_PREFIX_KEYWORDS.has(previous.value)
  if (previous.type !== 'punct') return false
  return REGEX_PREFIX_PUNCT.has(previous.value)
}

/**
 * 轻量 JS/TS 词法器：跳过注释/字符串/正则，并把模板 `${...}` 插值递归切回代码 token，
 * 使插值内的动态 import/require/createRequire/eval 等可执行表达式同样进入引用提取。
 * 不追求完整语法；任何无法静态确认的模块/代码加载入口由提取器 fail-closed。
 */
export function tokenizeSource(source) {
  function scanTemplate(start) {
    const tokens = []
    let index = start
    let literal = ''
    let interpolated = false
    while (index < source.length) {
      const current = source[index]
      if (current === '\\') {
        literal += source.slice(index, index + 2)
        index += 2
        continue
      }
      if (current === '`') {
        tokens.push({ type: 'template', value: literal, interpolated })
        return { tokens, index: index + 1 }
      }
      if (current === '$' && source[index + 1] === '{') {
        interpolated = true
        tokens.push({ type: 'template', value: literal, interpolated: true })
        literal = ''
        const inner = scanCode(index + 2, true)
        tokens.push(...inner.tokens)
        index = inner.index
        continue
      }
      literal += current
      index += 1
    }
    tokens.push({ type: 'template', value: literal, interpolated })
    return { tokens, index }
  }

  function scanCode(start, stopOnBrace) {
    const tokens = []
    let index = start
    let braceDepth = 0
    while (index < source.length) {
      const char = source[index]
      const next = source[index + 1]
      if (stopOnBrace && char === '}' && braceDepth === 0) {
        return { tokens, index: index + 1, closed: true }
      }
      if (/\s/.test(char)) {
        index += 1
        continue
      }
      if (char === '/' && next === '/') {
        index += 2
        while (index < source.length && source[index] !== '\n' && source[index] !== '\r') index += 1
        continue
      }
      if (char === '/' && next === '*') {
        index += 2
        while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1
        index += 2
        continue
      }
      if (char === "'" || char === '"') {
        const quote = char
        let value = ''
        index += 1
        while (index < source.length && source[index] !== quote) {
          if (source[index] === '\\') {
            value += source[index + 1] ?? ''
            index += 2
            continue
          }
          value += source[index]
          index += 1
        }
        index += 1
        tokens.push({ type: 'string', value })
        continue
      }
      if (char === '`') {
        const template = scanTemplate(index + 1)
        tokens.push(...template.tokens)
        index = template.index
        continue
      }
      if (char === '/' && next !== '=' && regexCanStart(tokens[tokens.length - 1])) {
        let inClass = false
        index += 1
        while (index < source.length) {
          const current = source[index]
          if (current === '\\') {
            index += 2
            continue
          }
          if (current === '[') inClass = true
          else if (current === ']') inClass = false
          else if (current === '/' && !inClass) {
            index += 1
            break
          } else if (current === '\n' || current === '\r') break
          index += 1
        }
        while (index < source.length && isIdentPart(source[index])) index += 1
        tokens.push({ type: 'regex', value: '<regex>' })
        continue
      }
      if (isIdentStart(char)) {
        let value = ''
        while (index < source.length && isIdentPart(source[index])) {
          value += source[index]
          index += 1
        }
        tokens.push({ type: 'id', value })
        continue
      }
      if (char >= '0' && char <= '9') {
        let value = ''
        while (index < source.length && /[0-9a-fA-F_xXobOBn.]/.test(source[index])) {
          value += source[index]
          index += 1
        }
        tokens.push({ type: 'number', value })
        continue
      }
      if (stopOnBrace && char === '{') braceDepth += 1
      if (stopOnBrace && char === '}') braceDepth -= 1
      tokens.push({ type: 'punct', value: char })
      index += 1
    }
    return { tokens, index, closed: !stopOnBrace }
  }

  return scanCode(0, false).tokens
}

function isToken(token, value) {
  return token !== undefined && token.value === value
}

function literalArgument(token) {
  if (token === undefined) return { literal: false, specifier: null }
  if (token.type === 'string') return { literal: true, specifier: token.value }
  if (token.type === 'template' && token.interpolated === false) return { literal: true, specifier: token.value }
  return { literal: false, specifier: null }
}

function suspiciousTokenReference(token, tokens, index) {
  const previous = tokens[index - 1]
  const next = tokens[index + 1]
  const propertyAccess = isToken(previous, '.') || (isToken(previous, '[') && isToken(next, ']'))
  const reflectiveGet =
    isToken(previous, ',') &&
    isToken(next, ')') &&
    tokens
      .slice(Math.max(0, index - 7), index)
      .some((item, offset, slice) => item.value === 'Reflect' && slice[offset + 1]?.value === '.' && slice[offset + 2]?.value === 'get')
  if (token.type === 'id') {
    if (DYNAMIC_CODE_NAMES.has(token.value)) return { kind: 'dynamic-code-execution', literal: false, specifier: null }
    if (token.value === CREATE_REQUIRE_NAME) return { kind: 'require-escape', literal: false, specifier: null }
    if (token.value === GET_BUILTIN_NAME) return { kind: 'builtin-escape', literal: false, specifier: null }
    if (token.value === CONSTRUCTOR_NAME && isToken(previous, '.')) return { kind: 'constructor-escape', literal: false, specifier: null }
    if (token.value === REQUIRE_NAME) {
      if (isToken(previous, '.')) return { kind: 'require-escape', literal: false, specifier: null }
      if (isToken(next, '(')) return { kind: 'require-call', ...literalArgument(tokens[index + 2]) }
      return { kind: 'require-escape', literal: false, specifier: null }
    }
    return null
  }
  if (token.type === 'string' || (token.type === 'template' && token.interpolated === false)) {
    if (DYNAMIC_CODE_NAMES.has(token.value) && (propertyAccess || reflectiveGet)) {
      return { kind: 'dynamic-code-execution', literal: false, specifier: null }
    }
    if (token.value === CREATE_REQUIRE_NAME) return { kind: 'require-escape', literal: false, specifier: null }
    if (token.value === GET_BUILTIN_NAME) return { kind: 'builtin-escape', literal: false, specifier: null }
    if (SUSPICIOUS_GLOBAL_STRINGS.has(token.value)) {
      if (token.value === CONSTRUCTOR_NAME) return { kind: 'constructor-escape', literal: false, specifier: null }
      if (token.value === REQUIRE_NAME) return { kind: 'require-escape', literal: false, specifier: null }
    }
    if (propertyAccess && token.value === CONSTRUCTOR_NAME) return { kind: 'constructor-escape', literal: false, specifier: null }
  }
  return null
}

/** 提取静态 import/export-from、动态 import/require 与可疑成员/间接代码加载引用。 */
export function extractModuleReferences(source) {
  const tokens = tokenizeSource(source)
  const references = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    const suspicious = suspiciousTokenReference(token, tokens, index)
    if (suspicious !== null) {
      references.push(suspicious)
      continue
    }
    if (token.type !== 'id') continue
    const previous = tokens[index - 1]
    const next = tokens[index + 1]
    if (token.value === 'import' && !isToken(previous, '.') && !isToken(next, ':')) {
      if (isToken(next, '.')) continue
      if (isToken(next, '(')) {
        const argument = literalArgument(tokens[index + 2])
        references.push({ kind: 'dynamic-import', ...argument })
        continue
      }
      if (next?.type === 'string') {
        references.push({ kind: 'import', literal: true, specifier: next.value })
        continue
      }
      let cursor = index + 2
      while (cursor < tokens.length) {
        if (isToken(tokens[cursor], 'from') && tokens[cursor + 1]?.type === 'string') {
          references.push({ kind: 'import', literal: true, specifier: tokens[cursor + 1].value })
          break
        }
        if (isToken(tokens[cursor], ';') || isToken(tokens[cursor], 'import') || isToken(tokens[cursor], 'export')) break
        cursor += 1
      }
      continue
    }
    if (token.value === 'export' && !isToken(previous, '.')) {
      let cursor = index + 1
      if (isToken(tokens[cursor], 'type')) cursor += 1
      if (isToken(tokens[cursor], '*')) {
        cursor += 1
        if (isToken(tokens[cursor], 'as')) cursor += 2
      } else if (isToken(tokens[cursor], '{')) {
        cursor += 1
        while (cursor < tokens.length && !isToken(tokens[cursor], '}')) cursor += 1
        cursor += 1
      } else {
        continue
      }
      if (isToken(tokens[cursor], 'from') && tokens[cursor + 1]?.type === 'string') {
        references.push({ kind: 'export-from', literal: true, specifier: tokens[cursor + 1].value })
      }
      continue
    }
  }
  return references
}

function layerOf(evalRelative) {
  if (evalRelative.startsWith('legacy/v1/')) return 'legacy/v1'
  const top = evalRelative.split('/')[0]
  if (['cli', 'domain', 'runtime', 'adapters', 'evidence', 'selftest'].includes(top)) return top
  return 'unknown'
}

function stripNodePrefix(name) {
  return name.startsWith('node:') ? name.slice('node:'.length) : name
}

function isBuiltinSpecifier(specifier) {
  return BUILTIN_SET.has(specifier)
}

function isPublicProductSpecifier(specifier) {
  if (specifier === SERVER_PUBLIC_TESTING) return true
  for (const root of PUBLIC_PRODUCT_ROOTS) {
    if (specifier === root) return true
    if (!specifier.startsWith(`${root}/`)) continue
    const subpath = specifier.slice(root.length + 1)
    const segments = subpath.split('/')
    if (segments.includes('src') || segments.includes('dist')) return false
    return true
  }
  return false
}

function violation(code, fromFile, specifier, message) {
  return { code, file: fromFile, specifier, message }
}

/** 校验单条模块引用；供真实扫描与反例单测共用。 */
export function validateModuleReference(fromFile, reference) {
  const fromLayer = layerOf(fromFile.slice('tools/eval/'.length))
  if (fromLayer === 'unknown') {
    return [violation('unknown_source_layer', fromFile, reference.specifier ?? null, 'source file is outside a recognized tools/eval layer')]
  }
  if (!reference.literal) {
    const nonLiteralCodes = {
      'dynamic-code-execution': 'dynamic_code_execution_forbidden',
      'require-escape': 'require_escape_forbidden',
      'builtin-escape': 'process_builtin_escape_forbidden',
      'constructor-escape': 'constructor_escape_forbidden',
    }
    const code = nonLiteralCodes[reference.kind] ?? 'dynamic_specifier_not_literal'
    return [violation(code, fromFile, null, `${reference.kind} must use a statically checkable literal specifier`)]
  }
  const specifier = reference.specifier
  if (specifier.length === 0) return [violation('empty_specifier', fromFile, specifier, 'empty module specifier')]
  if (specifier === EVAL_PACKAGE_NAME || specifier.startsWith(`${EVAL_PACKAGE_NAME}/`)) {
    return [violation('self_package_import', fromFile, specifier, 'internal package files must use relative imports')]
  }
  if (specifier.startsWith('file:') || specifier.startsWith('/') || /^[A-Za-z]:[\\/]/.test(specifier)) {
    return [violation('absolute_or_url_specifier', fromFile, specifier, 'absolute/file URL module specifiers are forbidden')]
  }
  if (specifier.startsWith('@eosway/')) {
    if (fromLayer !== 'adapters') {
      return [violation('product_import_outside_adapters', fromFile, specifier, 'only adapters may import product packages')]
    }
    if (!isPublicProductSpecifier(specifier)) {
      return [violation('forbidden_product_entry', fromFile, specifier, 'adapters may only import documented public entries and lodestar-server/testing')]
    }
    return []
  }
  if (isBuiltinSpecifier(specifier) || specifier.startsWith('node:')) {
    const normalized = stripNodePrefix(specifier)
    if (fromLayer === 'domain' && !DOMAIN_ALLOWED_BUILTINS.has(normalized)) {
      return [violation('domain_imports_forbidden_builtin', fromFile, specifier, `domain is pure in-memory; builtin ${specifier} is forbidden`)]
    }
    return []
  }
  if (!specifier.startsWith('.') && !specifier.startsWith('..')) {
    return [violation('unknown_bare_specifier', fromFile, specifier, 'bare dependencies are not allowed in the P1a boundary')]
  }
  const normalizedSpecifier = specifier.replaceAll('\\', '/')
  const resolved = posix.normalize(posix.join(posix.dirname(fromFile), normalizedSpecifier))
  if (!resolved.startsWith('tools/eval/')) {
    const productPath = resolved === 'apps' || resolved.startsWith('apps/') || resolved.startsWith('packages/')
    return [
      violation(
        productPath ? 'forbidden_product_path' : 'import_outside_tools_eval',
        fromFile,
        specifier,
        `relative import resolves outside tools/eval: ${resolved}`
      ),
    ]
  }
  const targetLayer = layerOf(resolved.slice('tools/eval/'.length))
  const fromEvalRelative = fromFile.slice('tools/eval/'.length)
  if (targetLayer === 'unknown') {
    return [violation('unknown_target_layer', fromFile, specifier, `unclassified target layer for ${resolved}`)]
  }
  if (targetLayer === 'selftest' && fromLayer !== 'selftest') {
    return [violation('production_imports_selftest', fromFile, specifier, 'production layers must not import selftest')]
  }
  if (fromLayer === 'domain' && targetLayer !== 'domain') {
    return [violation('domain_imports_outside_domain', fromFile, specifier, 'domain may only import domain-internal modules')]
  }
  if (fromLayer === 'evidence') {
    if (targetLayer === 'legacy/v1') return [violation('evidence_imports_legacy', fromFile, specifier, 'evidence must never import legacy')]
    if (targetLayer === 'adapters') return [violation('evidence_imports_adapters', fromFile, specifier, 'evidence must not import adapters')]
    if (!['evidence', 'domain'].includes(targetLayer)) {
      return [violation('evidence_imports_outside_layer', fromFile, specifier, 'evidence may only import evidence/domain')]
    }
  }
  if (fromLayer === 'runtime') {
    if (targetLayer === 'legacy/v1') return [violation('v2_imports_legacy', fromFile, specifier, 'runtime/v2 must not import legacy/v1')]
    if (!['runtime', 'domain', 'evidence', 'adapters'].includes(targetLayer)) {
      return [violation('runtime_imports_outside_layer', fromFile, specifier, 'runtime may only import runtime/domain/evidence/adapters')]
    }
  }
  if (fromLayer === 'adapters' && targetLayer !== 'adapters') {
    return [violation('adapter_imports_eval_layer', fromFile, specifier, 'adapters may only import adapters-relative modules')]
  }
  if (fromLayer === 'legacy/v1' && targetLayer !== 'legacy/v1') {
    const evalTarget = resolved.slice('tools/eval/'.length)
    if (!LEGACY_SHARED_TARGETS.has(evalTarget)) {
      return [
        violation(
          'legacy_imports_outside_v1',
          fromFile,
          specifier,
          'legacy/v1 may only depend on frozen legacy or the reviewed shared allowlist (no harness/adapters/product reachability)'
        ),
      ]
    }
  }
  if (fromLayer === 'cli') {
    if (targetLayer === 'legacy/v1') {
      if (!fromEvalRelative.startsWith('cli/legacy/')) {
        return [violation('legacy_only_from_legacy_cli', fromFile, specifier, 'legacy/v1 is only importable from cli/legacy/**')]
      }
    } else if (!['cli', 'domain', 'runtime', 'adapters', 'evidence'].includes(targetLayer)) {
      return [violation('cli_imports_forbidden_layer', fromFile, specifier, `cli may not import ${targetLayer}`)]
    }
  }
  return []
}

/** 分析一段内存源码：纯函数，反例测试不需要落盘。 */
export function analyzeModuleSource(fromFile, source) {
  const references = extractModuleReferences(source)
  const violations = references.flatMap((reference) => validateModuleReference(fromFile, reference))
  return { references, violations }
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function walkFiles(root, extensions) {
  const found = []
  async function walk(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))) found.push(full)
    }
  }
  await walk(root)
  return found
}

function toPosix(path) {
  return path.split(sep).join('/')
}

/** 静态扫描 tools/eval 下全部可执行 JS/TS 扩展（跳过 node_modules）。 */
export async function scanEvalSources(repoRoot = DEFAULT_REPO_ROOT) {
  const evalRoot = join(repoRoot, 'tools', 'eval')
  const files = await walkFiles(evalRoot, EXECUTABLE_EXTENSIONS)
  const violations = []
  let referenceCount = 0
  const scanned = []
  for (const full of files) {
    const relative = toPosix(resolve(full)).slice(toPosix(resolve(repoRoot)).length + 1)
    const source = await readFile(full, 'utf8')
    const result = analyzeModuleSource(relative, source)
    scanned.push({ file: relative, references: result.references.length })
    referenceCount += result.references.length
    violations.push(...result.violations.map((item) => ({ area: 'source', ...item })))
  }
  return { files: scanned, referenceCount, violations }
}

export function auditManifestObject(pkg) {
  const problems = []
  if (pkg?.name !== EVAL_PACKAGE_NAME) problems.push({ code: 'package_name_invalid', message: `expected ${EVAL_PACKAGE_NAME}` })
  if (pkg?.private !== true) problems.push({ code: 'package_not_private', message: 'tools/eval package must be private:true' })
  if (pkg?.type !== 'module') problems.push({ code: 'package_not_esm', message: 'tools/eval package must be type:module' })
  const scripts = pkg?.scripts
  if (scripts !== undefined) {
    if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) {
      problems.push({ code: 'package_scripts_invalid', message: 'scripts must be an object when present' })
    } else {
      for (const key of Object.keys(scripts)) {
        if (FORBIDDEN_RECURSIVE_SCRIPTS.includes(key)) {
          problems.push({ code: 'recursive_script_forbidden', message: `script ${key} would be picked up by root pnpm -r` })
        } else if (FORBIDDEN_LIFECYCLE_SCRIPTS.includes(key)) {
          problems.push({ code: 'lifecycle_script_forbidden', message: `script ${key} would run on install/publish lifecycle` })
        }
      }
    }
  }
  return problems
}

export async function auditEvalManifest(repoRoot = DEFAULT_REPO_ROOT) {
  const evalRoot = join(repoRoot, 'tools', 'eval')
  const violations = []
  let pkg = null
  try {
    pkg = JSON.parse(await readFile(join(evalRoot, 'package.json'), 'utf8'))
  } catch (error) {
    violations.push({ area: 'manifest', code: 'package_json_unreadable', message: String(error?.message ?? error) })
  }
  if (pkg !== null) violations.push(...auditManifestObject(pkg).map((item) => ({ area: 'manifest', ...item })))
  if (existsSync(join(evalRoot, 'tsconfig.test.json'))) {
    violations.push({ area: 'manifest', code: 'tsconfig_test_present', message: 'JS-only tools/eval must not create tsconfig.test.json' })
  }
  if (await exists(join(evalRoot, 'test'))) {
    violations.push({ area: 'manifest', code: 'test_dir_present', message: 'selftests belong in selftest/, not test/' })
  }
  return { pkg, violations }
}

/** 从 tarball-smoke.mjs 的 PACKAGES 常量提取六包目录名。 */
export function parseTarballPackages(source) {
  const marker = 'const PACKAGES ='
  const start = source.indexOf(marker)
  if (start === -1) return null
  const open = source.indexOf('[', start)
  const close = source.indexOf(']', open + 1)
  if (open === -1 || close === -1) return null
  const names = []
  for (const part of source.slice(open + 1, close).split(',')) {
    const trimmed = part.trim()
    if (trimmed.length === 0) continue
    const quote = trimmed[0]
    if ((quote !== "'" && quote !== '"') || trimmed[trimmed.length - 1] !== quote) return null
    names.push(trimmed.slice(1, -1))
  }
  return names
}

export function auditReleaseSources({ packageDir = 'tools/eval', packageName = EVAL_PACKAGE_NAME, tarballPackages, releaseYmlText = '' }) {
  const problems = []
  if (!Array.isArray(tarballPackages)) {
    problems.push({ code: 'tarball_packages_unreadable', message: 'unable to parse PACKAGES from scripts/tarball-smoke.mjs' })
  } else {
    if (tarballPackages.length !== 6)
      problems.push({ code: 'tarball_package_count_unexpected', message: `expected six tarball packages, observed ${tarballPackages.length}` })
    if (tarballPackages.includes('eval') || tarballPackages.includes(packageDir)) {
      problems.push({ code: 'eval_in_tarball_packages', message: 'internal eval package must not enter the tarball six-package list' })
    }
    if (tarballPackages.some((name) => packageName === `@eosway/lodestar-${name}`)) {
      problems.push({ code: 'eval_package_in_tarball_scope', message: 'eval package name must not match tarball packages' })
    }
  }
  if (releaseYmlText.includes(packageName) || releaseYmlText.includes('tools/eval')) {
    problems.push({ code: 'eval_in_release_workflow', message: 'release workflow must not reference tools/eval or the eval package' })
  }
  if (releaseYmlText.length > 0 && !releaseYmlText.includes('packages/${package_dir}/package.json')) {
    problems.push({ code: 'release_scope_unverified', message: 'release workflow package scope marker changed; update the boundary review' })
  }
  if (packageDir !== 'tools/eval') problems.push({ code: 'unexpected_package_dir', message: 'eval package must live under tools/eval, never packages/' })
  return problems
}

export async function auditReleaseBoundary(repoRoot = DEFAULT_REPO_ROOT) {
  const violations = []
  let tarballSource = ''
  let releaseYmlText = ''
  try {
    tarballSource = await readFile(join(repoRoot, 'scripts', 'tarball-smoke.mjs'), 'utf8')
  } catch (error) {
    violations.push({ area: 'release', code: 'tarball_script_unreadable', message: String(error?.message ?? error) })
  }
  try {
    releaseYmlText = await readFile(join(repoRoot, '.github', 'workflows', 'release.yml'), 'utf8')
  } catch (error) {
    violations.push({ area: 'release', code: 'release_workflow_unreadable', message: String(error?.message ?? error) })
  }
  const tarballPackages = tarballSource.length > 0 ? parseTarballPackages(tarballSource) : null
  violations.push(...auditReleaseSources({ tarballPackages, releaseYmlText }).map((item) => ({ area: 'release', ...item })))
  if (await exists(join(repoRoot, 'packages', 'lodestar-eval'))) {
    violations.push({ area: 'release', code: 'eval_under_packages', message: 'eval package must not live under publishable packages/**' })
  }
  return { tarballPackages, violations }
}

function relativeRepoToPackage(fromRepoRelative, specifier) {
  if (!specifier.startsWith('.')) return null
  return posix.normalize(posix.join(posix.dirname(fromRepoRelative), specifier.replaceAll('\\', '/')))
}

/** 产品代码反向依赖 eval 的单条引用判定；纯函数供反例单测。 */
export function validateProductReference(fromRepoRelative, specifier) {
  const from = fromRepoRelative.replaceAll('\\', '/')
  if (!from.startsWith('apps/') && !from.startsWith('packages/')) return null
  if (specifier === EVAL_PACKAGE_NAME || specifier.startsWith(`${EVAL_PACKAGE_NAME}/`)) {
    return { code: 'product_depends_on_eval', file: fromRepoRelative, specifier, message: 'product packages must not import eval' }
  }
  const relative = relativeRepoToPackage(fromRepoRelative, specifier)
  if (relative !== null && (relative === 'tools/eval' || relative.startsWith('tools/eval/'))) {
    return { code: 'product_depends_on_eval', file: fromRepoRelative, specifier, message: 'product packages must not depend on tools/eval' }
  }
  if (specifier === 'tools/eval' || specifier.startsWith('tools/eval/')) {
    return { code: 'product_depends_on_eval', file: fromRepoRelative, specifier, message: 'product packages must not depend on tools/eval' }
  }
  return null
}

async function listProductPackages(repoRoot) {
  const result = []
  for (const group of ['apps', 'packages']) {
    let entries
    try {
      entries = await readdir(join(repoRoot, group), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory()) continue
      const dir = join(repoRoot, group, entry.name)
      if (await exists(join(dir, 'package.json'))) result.push(dir)
    }
  }
  return result
}

/** 产品包清单/源码不得引用 @eosway/lodestar-eval 或 tools/eval。 */
export async function auditProductBoundary(repoRoot = DEFAULT_REPO_ROOT) {
  const violations = []
  let filesChecked = 0
  let importsChecked = 0
  for (const dir of await listProductPackages(repoRoot)) {
    const manifestText = await readFile(join(dir, 'package.json'), 'utf8')
    const manifestRel = toPosix(resolve(join(dir, 'package.json'))).slice(toPosix(resolve(repoRoot)).length + 1)
    if (manifestText.includes(EVAL_PACKAGE_NAME) || manifestText.includes('tools/eval')) {
      violations.push({
        area: 'product',
        code: 'product_manifest_depends_on_eval',
        file: manifestRel,
        specifier: null,
        message: 'product package manifest must not depend on eval',
      })
    }
    for (const subdir of ['src', 'test', 'fixtures']) {
      const sourceRoot = join(dir, subdir)
      if (!(await exists(sourceRoot))) continue
      for (const full of await walkFiles(sourceRoot, CODE_EXTENSIONS)) {
        const relative = toPosix(resolve(full)).slice(toPosix(resolve(repoRoot)).length + 1)
        const source = await readFile(full, 'utf8')
        const references = extractModuleReferences(source)
        filesChecked += 1
        importsChecked += references.length
        for (const reference of references) {
          if (!reference.literal) continue
          const hit = validateProductReference(relative, reference.specifier)
          if (hit !== null) violations.push({ area: 'product', ...hit })
        }
      }
    }
  }
  return { filesChecked, importsChecked, violations }
}

/** R2/R9.8：legacy failure dump env/flag 不得泄漏到 v2 生产层、根脚本/CI；入口仅在 legacy。 */
export async function auditFailureDumpIsolation(repoRoot = DEFAULT_REPO_ROOT) {
  const violations = []
  const evalRoot = join(repoRoot, 'tools', 'eval')
  let checkedEvalFiles = 0
  for (const full of await walkFiles(evalRoot, EXECUTABLE_EXTENSIONS)) {
    const relative = toPosix(resolve(full)).slice(toPosix(resolve(repoRoot)).length + 1)
    const evalRelative = relative.slice('tools/eval/'.length)
    if (evalRelative.startsWith('legacy/v1/') || evalRelative.startsWith('cli/legacy/')) continue
    const source = await readFile(full, 'utf8')
    checkedEvalFiles += 1
    if (source.includes(LEGACY_FAILURE_DUMP_ENV)) {
      violations.push({
        area: 'isolation',
        code: 'failure_dump_env_leaked',
        file: relative,
        message: 'legacy failure dump env name is only allowed in legacy/v1 and its dedicated selftests',
      })
    }
    if (source.includes(LEGACY_FAILURE_DUMP_FLAG)) {
      violations.push({
        area: 'isolation',
        code: 'failure_dump_flag_leaked',
        file: relative,
        message: 'legacy failure dump flag is only allowed in cli/legacy and legacy/v1',
      })
    }
  }
  const rootFiles = [join(repoRoot, 'package.json')]
  for (const directory of ['scripts', '.github']) {
    const full = join(repoRoot, directory)
    if (await exists(full)) rootFiles.push(...(await walkFiles(full, ['.json', '.yml', '.yaml', ...EXECUTABLE_EXTENSIONS])))
  }
  let checkedConfigFiles = 0
  for (const full of rootFiles) {
    const relative = toPosix(resolve(full)).slice(toPosix(resolve(repoRoot)).length + 1)
    const source = await readFile(full, 'utf8')
    checkedConfigFiles += 1
    if (source.includes(LEGACY_FAILURE_DUMP_ENV) || source.includes(LEGACY_FAILURE_DUMP_FLAG)) {
      violations.push({
        area: 'isolation',
        code: 'failure_dump_switch_in_root_or_scripts',
        file: relative,
        message: 'root scripts/selftest/CI must not set or mention the legacy failure dump switch',
      })
    }
  }
  return { checkedEvalFiles, checkedConfigFiles, violations }
}

/** 汇总全部 P1a 边界守卫。 */
export async function auditRepository(repoRoot = DEFAULT_REPO_ROOT) {
  const source = await scanEvalSources(repoRoot)
  const manifest = await auditEvalManifest(repoRoot)
  const release = await auditReleaseBoundary(repoRoot)
  const product = await auditProductBoundary(repoRoot)
  const isolation = await auditFailureDumpIsolation(repoRoot)
  const violations = [...source.violations, ...manifest.violations, ...release.violations, ...product.violations, ...isolation.violations]
  return {
    ok: violations.length === 0,
    violations,
    files: source.files,
    referenceCount: source.referenceCount,
    productFilesChecked: product.filesChecked,
    productImportsChecked: product.importsChecked,
    isolationCheckedEvalFiles: isolation.checkedEvalFiles,
    isolationCheckedConfigFiles: isolation.checkedConfigFiles,
    tarballPackages: release.tarballPackages,
  }
}
