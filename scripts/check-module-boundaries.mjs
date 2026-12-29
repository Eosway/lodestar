#!/usr/bin/env node
/**
 * Source and declaration dependency guard for P02-10a.
 *
 * The guard enumerates the real pnpm workspace, scans workspace source and
 * package declarations, and checks every edge touching lodestar-control. It
 * runs before a build and validates control exports against source entries,
 * so no dist output is required.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CONTROL_DIR = 'packages/lodestar-control'
const CONTROL_NAME = '@eosway/lodestar-control'
const SERVER_NAME = '@eosway/lodestar-server'
const PERSISTENCE_DIR = 'packages/lodestar-persistence'
const PERSISTENCE_NAME = '@eosway/lodestar-persistence'
const EVAL_DIR = 'tools/eval'
const EVAL_D2_ADAPTER = `${EVAL_DIR}/adapters/d2-runtime.mjs`
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])
const SCAN_SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git', '.cache'])
const TOOL_SKIP_DIRS = new Set([...SCAN_SKIP_DIRS, 'test', 'tests', 'selftest', 'fixtures'])
const FORBIDDEN_GLOBALS = new Set([
  'process',
  'fetch',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'navigator',
  'globalThis',
  'require',
])
const NODE_BUILTINS = new Set(builtinModules.flatMap((name) => (name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`])))
const EXPECTED_CONTROL_EXPORTS = new Map([
  ['.', { types: './dist/index.d.ts', import: './dist/index.js', source: 'src/index.ts' }],
  ['./persistence', { types: './dist/persistence.d.ts', import: './dist/persistence.js', source: 'src/persistence.ts' }],
])
const EXPECTED_PERSISTENCE_EXPORTS = new Map([['./sqlite', { types: './dist/index.d.ts', import: './dist/index.js', source: 'src/sqlite/index.ts' }]])

function toPosix(path) {
  return path.split(sep).join('/')
}

function relPosix(root, abs) {
  return toPosix(relative(root, abs))
}

function isInside(parentAbs, childAbs) {
  const rel = relative(parentAbs, childAbs)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && rel !== '..')
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJson(path) {
  const text = readFileSync(path, 'utf8')
  if (text.charCodeAt(0) === 0xfeff) throw new Error(`${path}: BOM is not allowed`)
  return JSON.parse(text.replace(/\r\n/g, '\n'))
}

function expandWorkspacePattern(pattern) {
  const negated = pattern.startsWith('!')
  const value = (negated ? pattern.slice(1) : pattern).replace(/\/+$/, '')
  if (value.includes('*')) {
    const match = /^([^*]+)\/\*$/.exec(value)
    if (!match) throw new Error(`unsupported workspace pattern: ${pattern}`)
    return { kind: 'children', dir: match[1], negated }
  }
  return { kind: 'exact', dir: value, negated }
}

function readWorkspacePatterns(root, problems) {
  const workspacePath = join(root, 'pnpm-workspace.yaml')
  if (!existsSync(workspacePath)) {
    problems.push(`[module-boundaries] pnpm-workspace.yaml is missing at ${relPosix(root, workspacePath)}`)
    return []
  }
  const patterns = []
  for (const line of readFileSync(workspacePath, 'utf8').replace(/\r\n/g, '\n').split('\n')) {
    const match = /^\s+-\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    patterns.push(match[1].replace(/^'(.*)'$/, '$1'))
  }
  try {
    return patterns.map(expandWorkspacePattern)
  } catch (error) {
    problems.push(`[module-boundaries] pnpm-workspace.yaml: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

function listWorkspacePackages(root, problems) {
  const patterns = readWorkspacePatterns(root, problems)
  const excluded = new Set(patterns.filter((pattern) => pattern.negated).map((pattern) => pattern.dir))
  const packages = new Map()
  for (const pattern of patterns) {
    if (pattern.negated) continue
    const dirs =
      pattern.kind === 'exact'
        ? [pattern.dir]
        : existsSync(join(root, pattern.dir))
          ? readdirSync(join(root, pattern.dir), { withFileTypes: true })
              .filter((entry) => entry.isDirectory())
              .map((entry) => `${pattern.dir}/${entry.name}`)
          : []
    for (const dir of dirs) {
      if (excluded.has(dir)) continue
      const absDir = join(root, dir)
      const manifestPath = join(absDir, 'package.json')
      if (!existsSync(manifestPath)) continue
      let manifest
      try {
        manifest = readJson(manifestPath)
      } catch (error) {
        problems.push(`[module-boundaries] ${toPosix(join(dir, 'package.json'))}|unreadable-manifest|${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
        problems.push(`[module-boundaries] ${toPosix(join(dir, 'package.json'))}|missing-package-name|package name must be a non-empty string`)
        continue
      }
      packages.set(dir, {
        dir,
        absDir,
        manifestPath,
        manifest,
        name: manifest.name,
        tsPaths: readTsPaths(absDir, problems),
      })
    }
  }
  return [...packages.values()].sort((left, right) => left.dir.localeCompare(right.dir))
}

function readTsPaths(pkgAbsDir, problems) {
  const entries = []
  for (const configName of ['tsconfig.json', 'tsconfig.test.json']) {
    const configPath = join(pkgAbsDir, configName)
    if (!existsSync(configPath)) continue
    try {
      const parsed = ts.readConfigFile(configPath, ts.sys.readFile)
      if (parsed.error) continue
      const paths = parsed.config?.compilerOptions?.paths
      if (!isPlainObject(paths)) continue
      for (const [pattern, targets] of Object.entries(paths)) {
        if (!Array.isArray(targets)) continue
        for (const target of targets) {
          if (typeof target === 'string') entries.push({ pattern, target, baseDir: pkgAbsDir })
        }
      }
    } catch (error) {
      problems.push(
        `[module-boundaries] ${toPosix(join(relative(process.cwd(), pkgAbsDir), configName))}|unreadable-tsconfig|${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  return entries.sort((left, right) => right.pattern.length - left.pattern.length)
}

function matchTsPath(pattern, specifier) {
  const star = pattern.indexOf('*')
  if (star < 0) return specifier === pattern ? { wildcard: '' } : null
  const prefix = pattern.slice(0, star)
  const suffix = pattern.slice(star + 1)
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return null
  if (specifier.length < prefix.length + suffix.length) return null
  return { wildcard: specifier.slice(prefix.length, specifier.length - suffix.length) }
}

function resolveFileWithExtensions(absPath) {
  const candidates = [absPath]
  if (absPath.endsWith('.js'))
    candidates.push(`${absPath.slice(0, -3)}.ts`, `${absPath.slice(0, -3)}.tsx`, `${absPath.slice(0, -3)}.mts`, `${absPath.slice(0, -3)}.cts`)
  if (absPath.endsWith('.mjs')) candidates.push(`${absPath.slice(0, -4)}.mts`, `${absPath.slice(0, -4)}.ts`)
  if (absPath.endsWith('.cjs')) candidates.push(`${absPath.slice(0, -4)}.cts`, `${absPath.slice(0, -4)}.ts`)
  for (const extension of SOURCE_EXTENSIONS) candidates.push(`${absPath}${extension}`)
  for (const extension of SOURCE_EXTENSIONS) candidates.push(join(absPath, `index${extension}`))
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    } catch {
      // Keep checking other candidates.
    }
  }
  return null
}

function findPackageForAbs(packages, absPath) {
  return packages.filter((pkg) => isInside(pkg.absDir, absPath)).sort((left, right) => right.absDir.length - left.absDir.length)[0]
}

function packageSourceRoots(pkg) {
  if (pkg.dir.startsWith('tools/')) return [{ dir: pkg.absDir, skipDirs: TOOL_SKIP_DIRS }]
  const srcDir = join(pkg.absDir, 'src')
  return existsSync(srcDir) ? [{ dir: srcDir, skipDirs: SCAN_SKIP_DIRS }] : []
}

function collectSourceFiles(pkg) {
  const files = []
  const walk = (dir, skipDirs) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(join(dir, entry.name), skipDirs)
        continue
      }
      if (!entry.isFile()) continue
      const extension = extname(entry.name)
      if (!SOURCE_EXTENSIONS.has(extension)) continue
      if (pkg.dir.startsWith('tools/') && /\.(?:test|spec)\.[cm]?[jt]s$/u.test(entry.name)) continue
      files.push(join(dir, entry.name))
    }
  }
  for (const root of packageSourceRoots(pkg)) walk(root.dir, root.skipDirs)
  return files
}

function collectModuleReferences(sourceFile) {
  const references = []
  const dynamicFailures = []
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        const typeOnly = ts.isExportDeclaration(node) ? node.isTypeOnly : node.importClause?.isTypeOnly === true
        references.push({
          specifier: node.moduleSpecifier.text,
          kind: ts.isImportDeclaration(node) ? 'import' : 'export',
          typeOnly,
        })
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      references.push({ specifier: node.moduleReference.expression.text, kind: 'import-equals', typeOnly: false })
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument
      if (ts.isLiteralTypeNode(argument) && ts.isStringLiteral(argument.literal)) {
        references.push({ specifier: argument.literal.text, kind: 'import-type', typeOnly: true })
      } else {
        dynamicFailures.push('import type with non-literal specifier')
      }
    } else if (ts.isCallExpression(node)) {
      const expression = node.expression
      const isDynamicImport = expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(expression) && expression.text === 'require'
      if (isDynamicImport || isRequire) {
        const argument = node.arguments[0]
        if (argument && ts.isStringLiteralLike(argument)) {
          references.push({ specifier: argument.text, kind: isDynamicImport ? 'dynamic-import' : 'require', typeOnly: false })
        } else {
          dynamicFailures.push(isDynamicImport ? 'dynamic import with non-literal specifier' : 'require with non-literal specifier')
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return { references, dynamicFailures }
}

function collectForbiddenGlobals(sourceFile) {
  const hits = []
  const visit = (node) => {
    if (ts.isIdentifier(node) && FORBIDDEN_GLOBALS.has(node.text)) {
      const parent = node.parent
      const isPropertyName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isParameter(parent) && parent.name === node)
      if (!isPropertyName) hits.push(node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return [...new Set(hits)]
}

function validateControlExports(controlPkg, problems) {
  const add = (rule, detail) => {
    problems.push(`[module-boundaries] ${controlPkg.dir}/package.json -> ${CONTROL_NAME}: ${rule}${detail ? ` (${detail})` : ''}`)
  }
  if (!isPlainObject(controlPkg.manifest.exports)) {
    add('invalid-control-exports', 'exports must be an object')
    return
  }
  const actualKeys = Object.keys(controlPkg.manifest.exports)
  const expectedKeys = [...EXPECTED_CONTROL_EXPORTS.keys()]
  if (actualKeys.length !== expectedKeys.length || !expectedKeys.every((key) => actualKeys.includes(key))) {
    add('invalid-control-exports', `exports must contain exactly ${expectedKeys.join(', ')}`)
  }
  for (const [subpath, expected] of EXPECTED_CONTROL_EXPORTS.entries()) {
    const actual = controlPkg.manifest.exports[subpath]
    if (!isPlainObject(actual)) {
      add('invalid-control-exports', `${subpath} must be an object with exactly types/import`)
      continue
    }
    const keys = Object.keys(actual).sort()
    if (keys.length !== 2 || keys[0] !== 'import' || keys[1] !== 'types') {
      add('invalid-control-exports', `${subpath} must contain exactly types and import conditions`)
      continue
    }
    if (actual.types !== expected.types || actual.import !== expected.import) {
      add('invalid-control-exports', `${subpath} must map to types "${expected.types}" and import "${expected.import}"`)
    }
    if (!existsSync(join(controlPkg.absDir, expected.source))) {
      add('invalid-control-exports', `${subpath} source entry ${expected.source} is missing`)
    }
  }
  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const value = controlPkg.manifest[section]
    if (value !== undefined && !isPlainObject(value)) {
      add('forbidden-control-dependency', `${section} must be an object`)
      continue
    }
    for (const dependency of Object.keys(value ?? {})) {
      add('forbidden-control-dependency', `${section}.${dependency} is forbidden; control has no production dependencies`)
    }
  }
  if (controlPkg.manifest.private !== true) add('invalid-control-package', 'package must be private')
}

function evaluateControlImport(sourcePkg, sourceRel, specifier, targetPkg, targetRel, via, problems, edges, typeOnly = true) {
  const sourceName = sourcePkg.name
  const targetDesc = `${CONTROL_NAME}/${targetRel}`
  const add = (rule, detail = via) => {
    const suffix = detail ? `${detail}; via=${via}` : `via=${via}`
    problems.push(`[module-boundaries] ${sourceRel} -> ${targetDesc}: ${rule} (${suffix})`)
  }
  const isServer = sourceName === SERVER_NAME || sourcePkg.dir === 'apps/server'
  const isPersistence = sourcePkg.dir === PERSISTENCE_DIR
  let allowed = false
  if (sourcePkg.dir === CONTROL_DIR) {
    if (via === 'relative' && targetRel === 'src/index.ts') {
      add('internal-barrel-import', 'internal modules must not import the root barrel')
    } else if (targetRel === 'src/index.ts' || targetRel === 'src/persistence.ts' || targetRel.startsWith('src/')) {
      allowed = true
    } else {
      add('forbidden-cross-package-relative', 'target is outside the control source directory')
    }
  } else if (targetPkg.dir === CONTROL_DIR) {
    if (via === 'relative') {
      add('forbidden-cross-package-relative', 'relative paths must not cross the package boundary')
    } else if (targetRel === 'src/index.ts' && isServer && specifier === CONTROL_NAME) {
      allowed = true
    } else if (targetRel === 'src/persistence.ts' && isPersistence && specifier === `${CONTROL_NAME}/persistence`) {
      if (typeOnly) allowed = true
      else add('forbidden-value-import', 'persistence may import control /persistence only as import type')
    } else if (targetRel === 'src/index.ts' || targetRel === 'src/persistence.ts') {
      if (!isServer && !isPersistence) {
        add('forbidden-reverse-import', 'only server (root) and persistence (/persistence) may import control')
      } else if (isServer) {
        add('forbidden-deep-import', 'server may import only the control root entry')
      } else {
        add('forbidden-deep-import', 'persistence may import only the control /persistence entry')
      }
    } else {
      add('forbidden-deep-import', 'imports must use a declared control export entry')
    }
  }
  edges.add(`${sourcePkg.dir}->${targetPkg.dir}`)
  return allowed
}

function validatePersistencePackage(persistencePkg, problems) {
  const add = (rule, detail) => {
    problems.push(`[module-boundaries] ${persistencePkg.dir}/package.json -> ${PERSISTENCE_NAME}: ${rule}${detail ? ` (${detail})` : ''}`)
  }
  if (persistencePkg.manifest.private !== true) add('invalid-persistence-package', 'package must be private')
  if (persistencePkg.manifest.main !== undefined || persistencePkg.manifest.types !== undefined) {
    add('invalid-persistence-exports', 'main/types root entries are forbidden; only ./sqlite is exported')
  }
  const exportsValue = persistencePkg.manifest.exports
  if (!isPlainObject(exportsValue)) {
    add('invalid-persistence-exports', 'exports must be an object')
  } else {
    const actualKeys = Object.keys(exportsValue)
    const expectedKeys = [...EXPECTED_PERSISTENCE_EXPORTS.keys()]
    if (actualKeys.length !== expectedKeys.length || !expectedKeys.every((key) => actualKeys.includes(key))) {
      add('invalid-persistence-exports', `exports must contain exactly ${expectedKeys.join(', ')}`)
    }
    for (const [subpath, expected] of EXPECTED_PERSISTENCE_EXPORTS.entries()) {
      const actual = exportsValue[subpath]
      if (!isPlainObject(actual)) {
        add('invalid-persistence-exports', `${subpath} must be an object with exactly types/import`)
        continue
      }
      const keys = Object.keys(actual).sort()
      if (keys.length !== 2 || keys[0] !== 'import' || keys[1] !== 'types') {
        add('invalid-persistence-exports', `${subpath} must contain exactly types and import conditions`)
        continue
      }
      if (actual.types !== expected.types || actual.import !== expected.import) {
        add('invalid-persistence-exports', `${subpath} must map to types "${expected.types}" and import "${expected.import}"`)
      }
      if (!existsSync(join(persistencePkg.absDir, expected.source))) {
        add('invalid-persistence-exports', `${subpath} source entry ${expected.source} is missing`)
      }
    }
  }
  const production = persistencePkg.manifest.dependencies
  if (!isPlainObject(production)) {
    add('invalid-persistence-dependency', 'dependencies must declare only @eosway/lodestar-control')
  } else {
    const keys = Object.keys(production)
    if (keys.length !== 1 || keys[0] !== CONTROL_NAME || production[CONTROL_NAME] !== 'workspace:*') {
      add('invalid-persistence-dependency', `dependencies must be exactly { "${CONTROL_NAME}": "workspace:*" }`)
    }
  }
  for (const section of ['peerDependencies', 'optionalDependencies']) {
    const value = persistencePkg.manifest[section]
    if (value !== undefined && (!isPlainObject(value) || Object.keys(value).length > 0)) {
      add('invalid-persistence-dependency', `${section} must be empty or absent`)
    }
  }
  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
    const value = persistencePkg.manifest[section]
    if (!isPlainObject(value)) continue
    for (const dependency of Object.keys(value)) {
      if (
        [
          CONTROL_NAME,
          SERVER_NAME,
          '@eosway/lodestar-runtime',
          '@eosway/lodestar-spec',
          '@eosway/lodestar-capset',
          '@eosway/lodestar-client',
          '@eosway/lodestar-vue',
          PERSISTENCE_NAME,
        ].includes(dependency)
      ) {
        if (dependency === CONTROL_NAME && section === 'dependencies') continue
        add('invalid-persistence-dependency', `${section}.${dependency} is forbidden`)
      } else if (section !== 'devDependencies') {
        add('invalid-persistence-dependency', `${section}.${dependency} is forbidden; production dependency must be only control`)
      }
    }
  }
}

function evaluatePersistenceImport(sourcePkg, sourceRel, specifier, targetPkg, targetRel, via, typeOnly, problems, edges, graph) {
  const add = (rule, detail = via) => {
    problems.push(`[module-boundaries] ${sourceRel} -> ${PERSISTENCE_NAME}/${targetRel}: ${rule} (${detail})`)
  }
  const isServer = sourcePkg.dir === 'apps/server' || sourcePkg.name === SERVER_NAME
  if (sourcePkg.dir === PERSISTENCE_DIR) {
    if (targetPkg?.dir === CONTROL_DIR) {
      if (targetRel === 'src/persistence.ts' && specifier === `${CONTROL_NAME}/persistence`) {
        if (!typeOnly) add('forbidden-value-import', 'persistence may import control /persistence only as import type')
      } else {
        add('forbidden-deep-import', 'persistence may import only control /persistence')
      }
      edges.add(`${sourcePkg.dir}->${targetPkg.dir}`)
      graph.add(`${sourcePkg.dir}->${targetPkg.dir}`)
      return
    }
    if (targetPkg?.dir === PERSISTENCE_DIR) {
      if (via !== 'relative') add('forbidden-self-import', 'use package-local relative imports inside persistence')
      return
    }
    if (targetPkg !== undefined) {
      add('forbidden-persistence-dependency', `persistence must not depend on ${targetPkg.dir}`)
      edges.add(`${sourcePkg.dir}->${targetPkg.dir}`)
      graph.add(`${sourcePkg.dir}->${targetPkg.dir}`)
      return
    }
    if (NODE_BUILTINS.has(specifier) || specifier.startsWith('node:')) return
    add('forbidden-external-import', specifier)
    return
  }
  if (targetPkg?.dir === PERSISTENCE_DIR) {
    const isEvalAdapter = sourcePkg.dir === EVAL_DIR && sourceRel === EVAL_D2_ADAPTER
    if ((isServer || isEvalAdapter) && specifier === `${PERSISTENCE_NAME}/sqlite` && targetRel === 'src/sqlite/index.ts') {
      edges.add(`${sourcePkg.dir}->${targetPkg.dir}`)
      graph.add(`${sourcePkg.dir}->${targetPkg.dir}`)
      return
    }
    const rule = isServer ? 'forbidden-deep-import' : 'forbidden-reverse-import'
    add(rule, isServer ? 'server may import only @eosway/lodestar-persistence/sqlite' : 'only server and the D2 adapter may import persistence (/sqlite)')
    edges.add(`${sourcePkg.dir}->${targetPkg.dir}`)
    graph.add(`${sourcePkg.dir}->${targetPkg.dir}`)
    return
  }
}

function inspectControlPackage(packages, root, problems, edges, graph, sourceFiles) {
  const controlPkg = packages.find((pkg) => pkg.dir === CONTROL_DIR)
  if (!controlPkg) {
    problems.push(`[module-boundaries] ${CONTROL_DIR}/package.json -> ${CONTROL_NAME}: missing-control-package (workspace must include control)`)
    return []
  }
  validateControlExports(controlPkg, problems)
  const controlFileEdges = []
  for (const file of sourceFiles.filter((entry) => entry.pkg.dir === CONTROL_DIR)) {
    const sourceFile = ts.createSourceFile(file.abs, file.text, ts.ScriptTarget.Latest, true, scriptKindFor(file.abs))
    const { references, dynamicFailures } = collectModuleReferences(sourceFile)
    for (const failure of dynamicFailures) {
      problems.push(`[module-boundaries] ${file.rel} -> ${CONTROL_NAME}: non-literal-dynamic-import (${failure})`)
    }
    for (const hit of collectForbiddenGlobals(sourceFile)) {
      problems.push(`[module-boundaries] ${file.rel} -> ${CONTROL_NAME}: forbidden-global-or-io (${hit} is unavailable in control)`)
    }
    for (const reference of references) {
      const specifier = reference.specifier
      if (!specifier.startsWith('.')) {
        const rule = NODE_BUILTINS.has(specifier) || specifier.startsWith('node:') ? 'forbidden-node-builtin' : 'forbidden-external-import'
        problems.push(`[module-boundaries] ${file.rel} -> ${specifier}: ${rule} (control must use only package-local relative imports)`)
        continue
      }
      const unresolved = resolve(dirname(file.abs), specifier)
      const targetAbs = resolveFileWithExtensions(unresolved) ?? unresolved
      if (!isInside(controlPkg.absDir, targetAbs)) {
        problems.push(
          `[module-boundaries] ${file.rel} -> ${toPosix(relative(root, targetAbs))}: forbidden-cross-package-relative (relative import leaves control)`
        )
        continue
      }
      if (!resolveFileWithExtensions(unresolved)) {
        problems.push(`[module-boundaries] ${file.rel} -> ${specifier}: unresolved-import (target does not exist inside control)`)
        continue
      }
      const targetRel = relPosix(controlPkg.absDir, targetAbs)
      if (!evaluateControlImport(controlPkg, file.rel, specifier, controlPkg, targetRel, 'relative', problems, edges)) {
        // The problem was added by evaluateControlImport.
      }
      controlFileEdges.push([file.rel, relPosix(root, resolveFileWithExtensions(unresolved) ?? targetAbs)])
    }
  }
  // A package graph also records declared dependency edges and TS project references.
  for (const pkg of packages) {
    for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      const deps = pkg.manifest[section]
      if (!isPlainObject(deps)) continue
      for (const [dependency, version] of Object.entries(deps)) {
        if (dependency === CONTROL_NAME) {
          if (pkg.dir === CONTROL_DIR) {
            problems.push(`[module-boundaries] ${pkg.dir}/package.json -> ${dependency}: forbidden-self-dependency (${section}: ${String(version)})`)
            continue
          }
          const target = packages.find((candidate) => candidate.dir === CONTROL_DIR)
          const sourcePkgName = pkg.name
          const allowed = sourcePkgName === SERVER_NAME || pkg.dir === 'apps/server' || pkg.dir === PERSISTENCE_DIR
          if (!allowed) {
            problems.push(`[module-boundaries] ${pkg.dir}/package.json -> ${CONTROL_NAME}: forbidden-declared-dependency (${section} must not declare control)`)
          }
          if (target) graph.add(`${pkg.dir}->${CONTROL_DIR}`)
          edges.add(`${pkg.dir}->${CONTROL_DIR}`)
          continue
        }
        if (pkg.dir === CONTROL_DIR) {
          const workspaceTarget = packages.find((candidate) => candidate.name === dependency)
          if (section === 'devDependencies') {
            if (workspaceTarget) {
              problems.push(`[module-boundaries] ${pkg.dir}/package.json -> ${dependency}: forbidden-workspace-dependency (${section})`)
            }
            continue
          }
          problems.push(`[module-boundaries] ${pkg.dir}/package.json -> ${dependency}: forbidden-control-dependency (${section})`)
        }
      }
    }
    for (const configName of ['tsconfig.json', 'tsconfig.test.json']) {
      const configPath = join(pkg.absDir, configName)
      if (!existsSync(configPath)) continue
      try {
        const parsed = ts.readConfigFile(configPath, ts.sys.readFile)
        const references = Array.isArray(parsed.config?.references) ? parsed.config.references : []
        for (const reference of references) {
          if (!isPlainObject(reference) || typeof reference.path !== 'string') continue
          const targetAbs = resolve(dirname(configPath), reference.path)
          const targetPkg = findPackageForAbs(packages, targetAbs)
          if (!targetPkg) continue
          if (targetPkg.dir === CONTROL_DIR || pkg.dir === CONTROL_DIR) {
            graph.add(`${pkg.dir}->${targetPkg.dir}`)
            const allowed = targetPkg.dir === CONTROL_DIR && (pkg.dir === 'apps/server' || pkg.dir === PERSISTENCE_DIR)
            if (!allowed) {
              const rule = pkg.dir === CONTROL_DIR ? 'forbidden-control-reference' : 'forbidden-reverse-reference'
              problems.push(
                `[module-boundaries] ${pkg.dir}/${configName} -> ${targetPkg.dir}: ${rule} (TS project references must follow the allowed control edges)`
              )
            }
          }
        }
      } catch {
        continue
      }
    }
  }
  return controlFileEdges
}

function inspectPersistencePackage(packages, root, problems, edges, graph) {
  const persistencePkg = packages.find((pkg) => pkg.dir === PERSISTENCE_DIR)
  if (!persistencePkg) {
    problems.push(
      `[module-boundaries] ${PERSISTENCE_DIR}/package.json -> ${PERSISTENCE_NAME}: missing-persistence-package (workspace must include persistence)`
    )
    return
  }
  validatePersistencePackage(persistencePkg, problems)
  const serverPkg = packages.find((pkg) => pkg.dir === 'apps/server' || pkg.name === SERVER_NAME)
  const serverDeps = isPlainObject(serverPkg?.manifest.dependencies) ? serverPkg.manifest.dependencies : {}
  if (serverDeps[PERSISTENCE_NAME] !== 'workspace:*') {
    problems.push(`[module-boundaries] apps/server/package.json -> ${PERSISTENCE_NAME}: missing-persistence-dependency (dependencies must declare workspace:*)`)
  }
  const persistenceDeps = isPlainObject(persistencePkg.manifest.dependencies) ? persistencePkg.manifest.dependencies : {}
  if (persistenceDeps[CONTROL_NAME] !== 'workspace:*') {
    problems.push(`[module-boundaries] ${PERSISTENCE_DIR}/package.json -> ${CONTROL_NAME}: missing-control-dependency (dependencies must declare workspace:*)`)
  }
  for (const pkg of packages) {
    for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      const deps = pkg.manifest[section]
      if (!isPlainObject(deps)) continue
      for (const [dependency, version] of Object.entries(deps)) {
        if (dependency !== PERSISTENCE_NAME) continue
        if (pkg.dir === PERSISTENCE_DIR) {
          problems.push(`[module-boundaries] ${pkg.dir}/package.json -> ${PERSISTENCE_NAME}: forbidden-self-dependency (${section}: ${String(version)})`)
          continue
        }
        const allowed = (pkg.dir === 'apps/server' || pkg.dir === EVAL_DIR) && section === 'dependencies' && version === 'workspace:*'
        if (!allowed) {
          problems.push(
            `[module-boundaries] ${pkg.dir}/package.json -> ${PERSISTENCE_NAME}: forbidden-declared-dependency (${section} requires workspace:* in server or eval dependencies)`
          )
        }
        graph.add(`${pkg.dir}->${persistencePkg.dir}`)
        edges.add(`${pkg.dir}->${persistencePkg.dir}`)
      }
    }
    for (const configName of ['tsconfig.json', 'tsconfig.test.json']) {
      const configPath = join(pkg.absDir, configName)
      if (!existsSync(configPath)) continue
      try {
        const parsed = ts.readConfigFile(configPath, ts.sys.readFile)
        const references = Array.isArray(parsed.config?.references) ? parsed.config.references : []
        for (const reference of references) {
          if (!isPlainObject(reference) || typeof reference.path !== 'string') continue
          const targetAbs = resolve(dirname(configPath), reference.path)
          const targetPkg = findPackageForAbs(packages, targetAbs)
          if (!targetPkg) continue
          if (targetPkg.dir === PERSISTENCE_DIR) {
            const allowed = pkg.dir === 'apps/server'
            graph.add(`${pkg.dir}->${targetPkg.dir}`)
            edges.add(`${pkg.dir}->${targetPkg.dir}`)
            if (!allowed) {
              problems.push(
                `[module-boundaries] ${pkg.dir}/${configName} -> ${targetPkg.dir}: forbidden-reverse-reference (only server may reference persistence)`
              )
            }
          }
          if (pkg.dir === PERSISTENCE_DIR && targetPkg.dir !== CONTROL_DIR) {
            graph.add(`${pkg.dir}->${targetPkg.dir}`)
            edges.add(`${pkg.dir}->${targetPkg.dir}`)
            problems.push(
              `[module-boundaries] ${pkg.dir}/${configName} -> ${targetPkg.dir}: forbidden-persistence-reference (persistence may reference only control)`
            )
          }
        }
      } catch {
        continue
      }
    }
  }
  // Required project references.
  for (const [pkgDir, targetPkgDir, label] of [
    ['apps/server', PERSISTENCE_DIR, 'missing-persistence-reference'],
    [PERSISTENCE_DIR, CONTROL_DIR, 'missing-control-reference'],
  ]) {
    const pkg = packages.find((candidate) => candidate.dir === pkgDir)
    if (!pkg) continue
    const configPath = join(pkg.absDir, 'tsconfig.json')
    if (!existsSync(configPath)) continue
    try {
      const parsed = ts.readConfigFile(configPath, ts.sys.readFile)
      const references = Array.isArray(parsed.config?.references) ? parsed.config.references : []
      const matched = references.some((reference) => {
        if (!isPlainObject(reference) || typeof reference.path !== 'string') return false
        return findPackageForAbs(packages, resolve(dirname(configPath), reference.path))?.dir === targetPkgDir
      })
      if (!matched) problems.push(`[module-boundaries] ${pkgDir}/tsconfig.json -> ${targetPkgDir}: ${label} (required TS project reference is missing)`)
    } catch {
      // ignore malformed tsconfig; other checks report it
    }
  }
  const rootConfigPath = join(root, 'tsconfig.json')
  if (existsSync(rootConfigPath)) {
    try {
      const parsed = ts.readConfigFile(rootConfigPath, ts.sys.readFile)
      const references = Array.isArray(parsed.config?.references) ? parsed.config.references : []
      const matched = references.some((reference) => {
        if (!isPlainObject(reference) || typeof reference.path !== 'string') return false
        return findPackageForAbs(packages, resolve(root, reference.path))?.dir === PERSISTENCE_DIR
      })
      if (!matched)
        problems.push(`[module-boundaries] tsconfig.json -> ${PERSISTENCE_DIR}: missing-persistence-reference (root TS project reference is missing)`)
    } catch {
      // ignore malformed root tsconfig
    }
  }
}

function scriptKindFor(file) {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (file.endsWith('.ts') || file.endsWith('.mts') || file.endsWith('.cts')) return ts.ScriptKind.TS
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX
  return ts.ScriptKind.JS
}

function findCycleEdges(edges, requiredNode) {
  const adjacency = new Map()
  for (const edge of edges) {
    if (!edge.includes('->')) continue
    const [left, right] = edge.split('->')
    if (!adjacency.has(left)) adjacency.set(left, new Set())
    adjacency.get(left).add(right)
  }
  const path = []
  const visiting = new Set()
  const cycle = []
  const walk = (node) => {
    if (cycle.length > 0) return
    path.push(node)
    visiting.add(node)
    for (const next of adjacency.get(node) ?? []) {
      if (next === requiredNode && path.length > 0) {
        cycle.push(...path.slice(path.indexOf(next)))
        cycle.push(next)
        return
      }
      if (!visiting.has(next)) walk(next)
      if (cycle.length > 0) return
    }
    visiting.delete(node)
    path.pop()
  }
  walk(requiredNode)
  return cycle
}

function findFileCycle(edges) {
  const adjacency = new Map()
  for (const [left, right] of edges) {
    if (!adjacency.has(left)) adjacency.set(left, [])
    adjacency.get(left).push(right)
  }
  const state = new Map()
  const path = []
  let cycle = null
  const walk = (node) => {
    if (cycle) return
    state.set(node, 1)
    path.push(node)
    for (const next of adjacency.get(node) ?? []) {
      if (state.get(next) === 1) {
        cycle = [...path.slice(path.indexOf(next)), next]
        return
      }
      if (!state.has(next)) walk(next)
      if (cycle) return
    }
    path.pop()
    state.set(node, 2)
  }
  for (const node of adjacency.keys()) {
    if (!state.has(node)) walk(node)
    if (cycle) break
  }
  return cycle
}

function tsConfigPathTargets(specifier, pkg) {
  const matches = []
  for (const entry of pkg.tsPaths) {
    const match = matchTsPath(entry.pattern, specifier)
    if (!match) continue
    const target = entry.target.replace('*', match.wildcard)
    const absBase = resolve(entry.baseDir, target)
    const abs = resolveFileWithExtensions(absBase) ?? absBase
    matches.push({ entry, abs })
  }
  return matches
}

function workspacePackageForSpecifier(packages, specifier) {
  return packages.filter((pkg) => specifier === pkg.name || specifier.startsWith(`${pkg.name}/`)).sort((left, right) => right.name.length - left.name.length)[0]
}

function scanRepositorySource(root, packages, problems, edges, graph) {
  const controlPkg = packages.find((pkg) => pkg.dir === CONTROL_DIR)
  const sourceFiles = []
  for (const pkg of packages) {
    for (const abs of collectSourceFiles(pkg)) {
      if (pkg.dir === CONTROL_DIR && abs.endsWith('.d.ts')) continue
      sourceFiles.push({
        pkg,
        abs,
        rel: relPosix(root, abs),
        text: readFileSync(abs, 'utf8'),
      })
    }
  }
  const skippedFiles = new Set(sourceFiles.filter((file) => file.pkg.dir === CONTROL_DIR).map((file) => file.rel))
  const persistencePkg = packages.find((pkg) => pkg.dir === PERSISTENCE_DIR)
  for (const file of sourceFiles) {
    if (file.pkg.dir === CONTROL_DIR) continue
    const sourceFile = ts.createSourceFile(file.abs, file.text, ts.ScriptTarget.Latest, true, scriptKindFor(file.abs))
    const { references, dynamicFailures } = collectModuleReferences(sourceFile)
    for (const failure of dynamicFailures) {
      problems.push(
        `[module-boundaries] ${file.rel} -> ${CONTROL_NAME}: non-literal-dynamic-import (${failure}; managed imports must be statically analyzable)`
      )
    }
    for (const reference of references) {
      const specifier = reference.specifier
      const typeOnly = reference.typeOnly === true
      if (specifier.startsWith('.')) {
        const unprotectedAbs = resolve(dirname(file.abs), specifier)
        const targetAbs = resolveFileWithExtensions(unprotectedAbs) ?? unprotectedAbs
        if (controlPkg && isInside(controlPkg.absDir, targetAbs)) {
          const targetRel = relPosix(controlPkg.absDir, targetAbs)
          evaluateControlImport(file.pkg, file.rel, specifier, controlPkg, targetRel, 'relative', problems, edges, typeOnly)
        } else if (controlPkg && isInside(controlPkg.absDir, unprotectedAbs)) {
          const targetRel = relPosix(controlPkg.absDir, unprotectedAbs)
          evaluateControlImport(file.pkg, file.rel, specifier, controlPkg, targetRel, 'relative', problems, edges, typeOnly)
        } else if (persistencePkg && isInside(persistencePkg.absDir, targetAbs)) {
          evaluatePersistenceImport(
            file.pkg,
            file.rel,
            specifier,
            persistencePkg,
            relPosix(persistencePkg.absDir, targetAbs),
            'relative',
            typeOnly,
            problems,
            edges,
            graph
          )
        } else if (persistencePkg && isInside(persistencePkg.absDir, unprotectedAbs)) {
          evaluatePersistenceImport(
            file.pkg,
            file.rel,
            specifier,
            persistencePkg,
            relPosix(persistencePkg.absDir, unprotectedAbs),
            'relative',
            typeOnly,
            problems,
            edges,
            graph
          )
        } else if (file.pkg.dir === PERSISTENCE_DIR) {
          problems.push(
            `[module-boundaries] ${file.rel} -> ${specifier}: forbidden-cross-package-relative (persistence may use only package-local relative imports)`
          )
        }
        continue
      }
      const aliasMatches = tsConfigPathTargets(specifier, file.pkg)
      let handledByAlias = false
      for (const alias of aliasMatches) {
        if (controlPkg && isInside(controlPkg.absDir, alias.abs)) {
          handledByAlias = true
          const targetRel = relPosix(controlPkg.absDir, alias.abs)
          evaluateControlImport(file.pkg, file.rel, specifier, controlPkg, targetRel, `tsconfig path ${alias.entry.pattern}`, problems, edges, typeOnly)
        } else if (persistencePkg && isInside(persistencePkg.absDir, alias.abs)) {
          handledByAlias = true
          evaluatePersistenceImport(
            file.pkg,
            file.rel,
            specifier,
            persistencePkg,
            relPosix(persistencePkg.absDir, alias.abs),
            `tsconfig path ${alias.entry.pattern}`,
            typeOnly,
            problems,
            edges,
            graph
          )
        }
      }
      if (handledByAlias) continue
      const workspaceTarget = workspacePackageForSpecifier(packages, specifier)
      if (workspaceTarget && workspaceTarget.dir === CONTROL_DIR) {
        let subpath = '.'
        if (specifier !== CONTROL_NAME) subpath = `./${specifier.slice(CONTROL_NAME.length + 1)}`
        const expected = EXPECTED_CONTROL_EXPORTS.get(subpath)
        if (!expected) {
          problems.push(`[module-boundaries] ${file.rel} -> ${specifier}: forbidden-deep-import (subpath does not match a declared control export)`)
          edges.add(`${file.pkg.dir}->${workspaceTarget.dir}`)
          graph.add(`${file.pkg.dir}->${workspaceTarget.dir}`)
          continue
        }
        const targetSourceAbs = join(workspaceTarget.absDir, expected.source)
        evaluateControlImport(file.pkg, file.rel, specifier, workspaceTarget, expected.source, 'package export', problems, edges, typeOnly)
        graph.add(`${file.pkg.dir}->${workspaceTarget.dir}`)
        if (!existsSync(targetSourceAbs)) {
          problems.push(`[module-boundaries] ${file.rel} -> ${specifier}: unresolved-import (control source entry ${expected.source} is missing)`)
        }
        continue
      }
      if (workspaceTarget && workspaceTarget.dir === PERSISTENCE_DIR) {
        let expected
        if (specifier === PERSISTENCE_NAME) {
          problems.push(`[module-boundaries] ${file.rel} -> ${specifier}: forbidden-deep-import (persistence has no root export; use /sqlite)`)
          edges.add(`${file.pkg.dir}->${workspaceTarget.dir}`)
          graph.add(`${file.pkg.dir}->${workspaceTarget.dir}`)
          continue
        }
        const prefix = `${PERSISTENCE_NAME}/`
        const subpath = specifier.startsWith(prefix) ? `./${specifier.slice(prefix.length)}` : undefined
        expected = subpath === undefined ? undefined : EXPECTED_PERSISTENCE_EXPORTS.get(subpath)
        if (!expected) {
          problems.push(`[module-boundaries] ${file.rel} -> ${specifier}: forbidden-deep-import (subpath does not match a declared persistence export)`)
          edges.add(`${file.pkg.dir}->${workspaceTarget.dir}`)
          graph.add(`${file.pkg.dir}->${workspaceTarget.dir}`)
          continue
        }
        evaluatePersistenceImport(file.pkg, file.rel, specifier, workspaceTarget, expected.source, 'package export', typeOnly, problems, edges, graph)
        if (!existsSync(join(workspaceTarget.absDir, expected.source))) {
          problems.push(`[module-boundaries] ${file.rel} -> ${specifier}: unresolved-import (persistence source entry ${expected.source} is missing)`)
        }
        continue
      }
      if (workspaceTarget) {
        edges.add(`${file.pkg.dir}->${workspaceTarget.dir}`)
        graph.add(`${file.pkg.dir}->${workspaceTarget.dir}`)
        if (file.pkg.dir === PERSISTENCE_DIR) {
          problems.push(
            `[module-boundaries] ${file.rel} -> ${workspaceTarget.dir}: forbidden-persistence-dependency (persistence may import only control /persistence)`
          )
        }
        continue
      }
      // A bare import from a non-control package is unrelated unless a listed
      // workspace alias resolves to control. Dynamic imports are still checked
      // above for static analyzability.
      if (NODE_BUILTINS.has(specifier) || specifier.startsWith('node:')) continue
      if (file.pkg.dir === CONTROL_DIR) continue
      if (file.pkg.dir === PERSISTENCE_DIR) {
        problems.push(
          `[module-boundaries] ${file.rel} -> ${specifier}: forbidden-external-import (persistence may use only control /persistence and Node builtins)`
        )
      }
    }
  }
  // Official "type-only" checks are covered by the same AST references: an
  // import type, inline type specifier, export type, or import("...") is a
  // reference and cannot evade the edge decisions above.
  return { sourceFiles, skippedFiles }
}

export function checkModuleBoundaries(root = SCRIPT_ROOT) {
  const problems = []
  const packages = listWorkspacePackages(root, problems)
  const controlPkg = packages.find((pkg) => pkg.dir === CONTROL_DIR)
  const sourceFiles = []
  for (const pkg of packages) {
    for (const abs of collectSourceFiles(pkg)) {
      if (pkg.dir === CONTROL_DIR && abs.endsWith('.d.ts')) continue
      sourceFiles.push({ pkg, abs, rel: relPosix(root, abs), text: readFileSync(abs, 'utf8') })
    }
  }
  const graph = new Set()
  const edges = new Set()
  const controlFileEdges = inspectControlPackage(packages, root, problems, edges, graph, sourceFiles)
  inspectPersistencePackage(packages, root, problems, edges, graph)
  scanRepositorySource(root, packages, problems, edges, graph)
  if (controlPkg) {
    const packageCycle = findCycleEdges(graph, CONTROL_DIR)
    if (packageCycle.length > 0) {
      problems.push(`[module-boundaries] ${CONTROL_DIR} -> ${CONTROL_DIR}: package-cycle (${packageCycle.join(' -> ')})`)
    }
    const fileCycle = findFileCycle(controlFileEdges)
    if (fileCycle) {
      problems.push(`[module-boundaries] ${CONTROL_DIR} -> ${CONTROL_DIR}: internal-cycle (${fileCycle.join(' -> ')})`)
    }
  }
  const persistencePkg = packages.find((pkg) => pkg.dir === PERSISTENCE_DIR)
  if (persistencePkg) {
    const persistenceCycle = findCycleEdges(graph, PERSISTENCE_DIR)
    if (persistenceCycle.length > 0) {
      problems.push(`[module-boundaries] ${PERSISTENCE_DIR} -> ${PERSISTENCE_DIR}: package-cycle (${persistenceCycle.join(' -> ')})`)
    }
  }
  const uniqueProblems = [...new Set(problems)]
  return {
    ok: uniqueProblems.length === 0,
    problems: uniqueProblems,
    packages: packages.map((pkg) => pkg.dir),
    files: sourceFiles.map((file) => file.rel),
    edges: [...edges],
  }
}

function main() {
  const result = checkModuleBoundaries(SCRIPT_ROOT)
  if (!result.ok) {
    for (const problem of result.problems) console.error(problem)
    process.exitCode = 1
    return
  }
  console.log(`module boundaries ok: ${result.packages.length} packages, ${result.files.length} files, ${result.edges.length} edges checked`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
