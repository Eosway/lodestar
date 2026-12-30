import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const MANIFEST_REL = 'scripts/d3-gates.manifest.json'
export const WORKFLOW_TEST_REL = '.github/workflows/test.yml'
export const WORKFLOW_RELEASE_REL = '.github/workflows/release.yml'
export const DOCS_CHECKLIST_REL = 'docs/quality-gates.md'
export const WRITE_TARGETS = Object.freeze([WORKFLOW_TEST_REL, WORKFLOW_RELEASE_REL, DOCS_CHECKLIST_REL])

export const DOC_MARKERS = Object.freeze({
  verifier: Object.freeze({ start: '<!-- d3-gates:verifier:start -->', end: '<!-- d3-gates:verifier:end -->' }),
  release: Object.freeze({ start: '<!-- d3-gates:release:start -->', end: '<!-- d3-gates:release:end -->' }),
})

const EXPECTED_LAYERS = [
  { key: 'unit', script: 'test:unit' },
  { key: 'contractSource', script: 'test:contract:source' },
  { key: 'contractArtifact', script: 'test:contract:dist' },
  { key: 'integration', script: 'test:integration' },
  { key: 'examples', script: 'test:examples' },
]
const EXPECTED_ROOT_SCRIPT_KEYS = ['typecheck', 'lint', 'format:check', 'build', 'test', 'test:contract', 'eval:selftest', 'check:wire-codes', 'test:tarball']
const EXPECTED_MATRIX = [
  { os: 'ubuntu-latest', node: 22 },
  { os: 'ubuntu-latest', node: 24 },
  { os: 'windows-latest', node: 24 },
  { os: 'macos-latest', node: 24 },
]
const EXPECTED_FORBIDDEN = ['test', 'test:contract']
const WIRE_COMMAND = 'node scripts/check-wire-codes.mjs'
const TOP_KEYS = ['schemaVersion', 'layers', 'packages', 'rootScripts', 'rootLayerOrder', 'forbiddenPackageScripts', 'steps', 'profiles', 'workflows', 'docs']
const PACKAGE_KEYS = ['dir', 'name', 'projects', 'notApplicable']
const PROJECT_KEYS = ['name', 'include', 'exclude', 'distDeps']
const STEP_KEYS = ['id', 'name', 'run', 'verifier']

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function keysEqual(object, expected) {
  if (!isPlainObject(object)) return false
  const actual = Object.keys(object).sort()
  const wanted = [...expected].sort()
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index])
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function isSafeRepoRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false
  if (isAbsolute(value) || value.startsWith('/') || value.includes('\\') || /^[A-Za-z]:/.test(value)) return false
  return value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function isSafePackageName(value) {
  return typeof value === 'string' && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value)
}

function singleLine(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim() && !value.includes('\n') && !value.includes('\r')
}

export function normalizeLf(text, label = 'text') {
  const normalized = text.replace(/\r\n/g, '\n')
  if (normalized.includes('\r')) throw new Error(`${label}: bare CR is not allowed; use LF line endings`)
  return normalized
}

export function loadManifest(root = ROOT) {
  const path = join(root, MANIFEST_REL)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`${MANIFEST_REL}: cannot read manifest: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  if (text.charCodeAt(0) === 0xfeff) throw new Error(`${MANIFEST_REL}: BOM is not allowed`)
  const normalized = normalizeLf(text, MANIFEST_REL)
  let parsed
  try {
    parsed = JSON.parse(normalized)
  } catch (error) {
    throw new Error(`${MANIFEST_REL}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  return parsed
}

export function validateManifest(manifest) {
  const problems = []
  const fail = (message) => problems.push(message)
  if (!isPlainObject(manifest)) return ['[manifest] root must be a JSON object']
  if (manifest.schemaVersion !== 1) fail(`[manifest] schemaVersion must be 1 (actual ${JSON.stringify(manifest.schemaVersion)})`)
  for (const key of Object.keys(manifest)) if (!TOP_KEYS.includes(key)) fail(`[manifest] unknown top-level key ${JSON.stringify(key)}`)

  let layerKeys = []
  let layerScripts = []
  if (!Array.isArray(manifest.layers)) {
    fail('[manifest] layers must be an array')
  } else {
    if (manifest.layers.length !== EXPECTED_LAYERS.length) fail(`[manifest] layers must contain exactly ${EXPECTED_LAYERS.length} entries`)
    manifest.layers.forEach((layer, index) => {
      if (!isPlainObject(layer) || !keysEqual(layer, ['key', 'script']) || !nonEmptyString(layer.key) || !nonEmptyString(layer.script)) {
        fail(`[manifest] layers[${index}] must be {key,script} non-empty strings`)
        return
      }
      layerKeys.push(layer.key)
      layerScripts.push(layer.script)
    })
    if (new Set(layerKeys).size !== layerKeys.length) fail('[manifest] layer keys must be unique')
    if (new Set(layerScripts).size !== layerScripts.length) fail('[manifest] layer scripts must be unique')
    if (JSON.stringify(manifest.layers) !== JSON.stringify(EXPECTED_LAYERS))
      fail('[manifest] layers must exactly match the approved five layer key/script entries')
  }
  if (layerKeys.length === 0) layerKeys = EXPECTED_LAYERS.map((layer) => layer.key)
  if (layerScripts.length === 0) layerScripts = EXPECTED_LAYERS.map((layer) => layer.script)

  const packageNames = []
  const packageDirs = []
  if (!Array.isArray(manifest.packages)) {
    fail('[manifest] packages must be an array')
  } else {
    if (manifest.packages.length !== 9) fail('[manifest] packages must contain exactly 9 entries')
    manifest.packages.forEach((pkg, index) => {
      if (!isPlainObject(pkg) || !keysEqual(pkg, PACKAGE_KEYS)) {
        fail(`[manifest] packages[${index}] must contain exactly dir,name,projects,notApplicable`)
        return
      }
      if (!isSafeRepoRelativePath(pkg.dir)) {
        fail(`[manifest] packages[${index}].dir must be a normalized repo-relative POSIX path without absolute/.. segments (actual ${JSON.stringify(pkg.dir)})`)
      }
      if (!isSafePackageName(pkg.name)) {
        fail(`[manifest] packages[${index}].name must be a valid non-empty package name (actual ${JSON.stringify(pkg.name)})`)
      }
      packageDirs.push(pkg.dir)
      packageNames.push(pkg.name)
      if (!isPlainObject(pkg.projects) || !isPlainObject(pkg.notApplicable)) {
        fail(`[manifest] packages[${index}] projects/notApplicable must be objects`)
        return
      }
      const projectNames = new Set()
      const knownLayers = new Set(layerKeys)
      for (const layer of layerKeys) {
        const inProjects = Object.hasOwn(pkg.projects, layer)
        const inNotApplicable = Object.hasOwn(pkg.notApplicable, layer)
        if (inProjects === inNotApplicable)
          fail(`[manifest] ${pkg.dir || `packages[${index}]`}: layer ${layer} must be in exactly one of projects/notApplicable`)
      }
      for (const layer of Object.keys(pkg.projects)) {
        if (!knownLayers.has(layer)) fail(`[manifest] ${pkg.dir}: unknown project layer ${JSON.stringify(layer)}`)
        const project = pkg.projects[layer]
        if (!isPlainObject(project)) {
          fail(`[manifest] ${pkg.dir}[${layer}]: project must be an object`)
          continue
        }
        for (const key of Object.keys(project))
          if (!PROJECT_KEYS.includes(key)) fail(`[manifest] ${pkg.dir}[${layer}]: unknown project key ${JSON.stringify(key)}`)
        if (!nonEmptyString(project.name)) fail(`[manifest] ${pkg.dir}[${layer}]: project name must be non-empty`)
        else if (projectNames.has(project.name)) fail(`[manifest] ${pkg.dir}: duplicate project name ${JSON.stringify(project.name)}`)
        else projectNames.add(project.name)
        for (const field of ['include', 'exclude']) {
          if (!Array.isArray(project[field]) || !project[field].every(nonEmptyString))
            fail(`[manifest] ${pkg.dir}[${layer}]: ${field} must be an array of non-empty strings`)
        }
        if (layer === 'contractArtifact') {
          if (!Array.isArray(project.distDeps) || project.distDeps.length === 0 || !project.distDeps.every(nonEmptyString)) {
            fail(`[manifest] ${pkg.dir}[${layer}]: contractArtifact requires non-empty distDeps`)
          }
        } else if (Object.hasOwn(project, 'distDeps')) {
          fail(`[manifest] ${pkg.dir}[${layer}]: distDeps is only valid on contractArtifact`)
        }
      }
      for (const layer of Object.keys(pkg.notApplicable)) {
        if (!knownLayers.has(layer)) fail(`[manifest] ${pkg.dir}: unknown notApplicable layer ${JSON.stringify(layer)}`)
        if (!nonEmptyString(pkg.notApplicable[layer])) fail(`[manifest] ${pkg.dir}[${layer}]: notApplicable reason must be non-empty`)
      }
    })
  }
  if (new Set(packageDirs).size !== packageDirs.length) fail('[manifest] package dir values must be unique')
  if (new Set(packageNames).size !== packageNames.length) fail('[manifest] package name values must be unique')

  let rootScriptKeys = []
  if (!Array.isArray(manifest.rootScripts)) {
    fail('[manifest] rootScripts must be an array')
  } else {
    if (manifest.rootScripts.length !== EXPECTED_ROOT_SCRIPT_KEYS.length)
      fail(`[manifest] rootScripts must contain exactly ${EXPECTED_ROOT_SCRIPT_KEYS.length} entries`)
    manifest.rootScripts.forEach((entry, index) => {
      if (!isPlainObject(entry) || !keysEqual(entry, ['key', 'value']) || !singleLine(entry.key) || !singleLine(entry.value)) {
        fail(`[manifest] rootScripts[${index}] must be {key,value} single-line strings`)
        return
      }
      rootScriptKeys.push(entry.key)
    })
    if (new Set(rootScriptKeys).size !== rootScriptKeys.length) fail('[manifest] rootScripts keys must be unique')
    const actualKeys = [...rootScriptKeys].sort()
    const wantedKeys = [...EXPECTED_ROOT_SCRIPT_KEYS].sort()
    if (JSON.stringify(actualKeys) !== JSON.stringify(wantedKeys)) fail('[manifest] rootScripts keys must be exactly the approved nine keys')
    for (const key of rootScriptKeys)
      if (layerScripts.includes(key)) fail(`[manifest] rootScripts key ${JSON.stringify(key)} conflicts with derived layer script`)
  }

  if (!isPlainObject(manifest.rootLayerOrder)) {
    fail('[manifest] rootLayerOrder must be an object')
  } else {
    for (const [layer, order] of Object.entries(manifest.rootLayerOrder)) {
      if (!layerKeys.includes(layer)) {
        fail(`[manifest] rootLayerOrder has unknown layer ${JSON.stringify(layer)}`)
        continue
      }
      const layerPackages = Array.isArray(manifest.packages)
        ? manifest.packages.filter((pkg) => isPlainObject(pkg) && isPlainObject(pkg.projects) && Object.hasOwn(pkg.projects, layer)).map((pkg) => pkg.name)
        : []
      if (!Array.isArray(order) || !order.every(nonEmptyString)) {
        fail(`[manifest] rootLayerOrder[${layer}] must be an array of package names`)
        continue
      }
      if (new Set(order).size !== order.length) fail(`[manifest] rootLayerOrder[${layer}] must not contain duplicate package names`)
      if (order.length !== layerPackages.length || !layerPackages.every((name) => order.includes(name))) {
        fail(`[manifest] rootLayerOrder[${layer}] must be an exact permutation of packages with that layer (expected ${JSON.stringify(layerPackages)})`)
      }
    }
  }

  if (!Array.isArray(manifest.forbiddenPackageScripts) || JSON.stringify(manifest.forbiddenPackageScripts) !== JSON.stringify(EXPECTED_FORBIDDEN)) {
    fail(`[manifest] forbiddenPackageScripts must be exactly ${JSON.stringify(EXPECTED_FORBIDDEN)}`)
  }

  const stepIds = []
  const stepMap = new Map()
  const effectiveRootKeys = new Set([...EXPECTED_ROOT_SCRIPT_KEYS, ...layerScripts])
  if (!Array.isArray(manifest.steps)) {
    fail('[manifest] steps must be an array')
  } else {
    manifest.steps.forEach((step, index) => {
      if (!isPlainObject(step) || !keysEqual(step, STEP_KEYS)) {
        fail(`[manifest] steps[${index}] must contain exactly id,name,run,verifier`)
        return
      }
      if (typeof step.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(step.id)) fail(`[manifest] steps[${index}].id must match ^[a-z][a-z0-9-]*$`)
      else if (stepMap.has(step.id)) fail(`[manifest] duplicate step id ${JSON.stringify(step.id)}`)
      if (!singleLine(step.name)) fail(`[manifest] steps[${index}].name must be a non-empty single-line string`)
      if (!singleLine(step.run)) fail(`[manifest] steps[${index}].run must be a non-empty single-line string`)
      if (!singleLine(step.verifier)) fail(`[manifest] steps[${index}].verifier must be a non-empty single-line string`)
      if (singleLine(step.run)) validateStepCommand(step.run, 'run', `steps[${index}].run`, effectiveRootKeys, fail)
      if (singleLine(step.verifier)) validateStepCommand(step.verifier, 'verifier', `steps[${index}].verifier`, effectiveRootKeys, fail)
      if (typeof step.id === 'string' && !stepMap.has(step.id)) {
        stepIds.push(step.id)
        stepMap.set(step.id, step)
      }
    })
  }

  if (!isPlainObject(manifest.profiles) || !keysEqual(manifest.profiles, ['verifier', 'ci', 'release'])) {
    fail('[manifest] profiles must contain exactly verifier, ci, release')
  } else {
    for (const name of ['verifier', 'ci', 'release']) {
      const profile = manifest.profiles[name]
      if (!Array.isArray(profile) || !profile.every(nonEmptyString)) {
        fail(`[manifest] profiles.${name} must be an array of step ids`)
        continue
      }
      if (profile.length !== 9) fail(`[manifest] profiles.${name} must contain exactly 9 steps (actual ${profile.length})`)
      if (new Set(profile).size !== profile.length) fail(`[manifest] profiles.${name} must not contain duplicate step ids`)
      for (const id of profile) if (!stepMap.has(id)) fail(`[manifest] profiles.${name} references unknown step id ${JSON.stringify(id)}`)
    }
    const verifier = Array.isArray(manifest.profiles.verifier) ? manifest.profiles.verifier : []
    const ci = Array.isArray(manifest.profiles.ci) ? manifest.profiles.ci : []
    const release = Array.isArray(manifest.profiles.release) ? manifest.profiles.release : []
    if (JSON.stringify(ci) !== JSON.stringify(verifier)) fail('[manifest] profiles.ci must equal profiles.verifier item by item')
    if (verifier[8] !== 'eval-selftest') fail('[manifest] profiles.verifier step 9 must be eval-selftest')
    if (release.length !== 9 || JSON.stringify(release.slice(0, 8)) !== JSON.stringify(verifier.slice(0, 8)) || release[8] !== 'test-tarball') {
      fail('[manifest] profiles.release must equal verifier/ci first 8 steps followed only by test-tarball')
    }
    if (verifier.includes('test-tarball') || ci.includes('test-tarball')) fail('[manifest] test-tarball is only allowed in profiles.release')
    if (release.includes('eval-selftest')) fail('[manifest] eval-selftest is not allowed in profiles.release')
    for (const id of release) {
      const step = stepMap.get(id)
      if (!step) continue
      const text = `${step.id} ${step.run} ${step.verifier}`
      if (/eval:|tools\/eval|\bl3\b/i.test(text))
        fail(`[manifest] release profile step ${JSON.stringify(id)} must not mention eval/L3 (${JSON.stringify(text)})`)
    }
  }

  if (!isPlainObject(manifest.workflows) || !keysEqual(manifest.workflows, ['test', 'release'])) {
    fail('[manifest] workflows must contain exactly test and release')
  } else {
    const test = manifest.workflows.test
    if (!isPlainObject(test) || !keysEqual(test, ['path', 'profile', 'matrix'])) {
      fail('[manifest] workflows.test must contain exactly path, profile, matrix')
    } else {
      if (test.path !== WORKFLOW_TEST_REL) fail(`[manifest] workflows.test.path must equal ${WORKFLOW_TEST_REL}`)
      if (test.profile !== 'ci') fail('[manifest] workflows.test.profile must be ci')
      if (!Array.isArray(test.matrix) || JSON.stringify(test.matrix) !== JSON.stringify(EXPECTED_MATRIX)) {
        fail(`[manifest] workflows.test.matrix must be exactly ${JSON.stringify(EXPECTED_MATRIX)}`)
      }
    }
    const release = manifest.workflows.release
    if (!isPlainObject(release) || !keysEqual(release, ['path', 'profile'])) {
      fail('[manifest] workflows.release must contain exactly path, profile (no matrix/exclude)')
    } else {
      if (release.path !== WORKFLOW_RELEASE_REL) fail(`[manifest] workflows.release.path must equal ${WORKFLOW_RELEASE_REL}`)
      if (release.profile !== 'release') fail('[manifest] workflows.release.profile must be release')
    }
  }

  if (!isPlainObject(manifest.docs) || !keysEqual(manifest.docs, ['checklist']) || manifest.docs.checklist !== DOCS_CHECKLIST_REL) {
    fail(`[manifest] docs must contain exactly checklist = ${DOCS_CHECKLIST_REL}`)
  }
  return problems
}

function validateStepCommand(command, kind, label, effectiveRootKeys, fail) {
  if (command === WIRE_COMMAND) return
  const match = kind === 'run' ? /^pnpm run ([a-z][a-z0-9:-]*)$/.exec(command) : /^pnpm(?: run)? ([a-z][a-z0-9:-]*)$/.exec(command)
  if (!match) {
    fail(
      `[manifest] ${label} must be ${kind === 'run' ? '"pnpm run <script>"' : '"pnpm <script>"/"pnpm run <script>"'} or "${WIRE_COMMAND}" (actual ${JSON.stringify(command)})`
    )
    return
  }
  if (!effectiveRootKeys.has(match[1])) fail(`[manifest] ${label} references unknown root script ${JSON.stringify(match[1])}`)
}

export function assertValidManifest(manifest) {
  const problems = validateManifest(manifest)
  if (problems.length > 0) throw new Error(problems.join('\n'))
}

export function getMatrix(manifest) {
  return {
    PACKAGES: manifest.packages,
    LAYER_ORDER: manifest.layers.map((layer) => layer.key),
    LAYER_SCRIPTS: Object.fromEntries(manifest.layers.map((layer) => [layer.key, layer.script])),
  }
}

export function expectedPackageScript(layer, project) {
  if (layer === 'contractArtifact') return `node ../../scripts/check-dist-fresh.mjs ${project.distDeps.join(' ')} && vitest run --project ${project.name}`
  return `vitest run --project ${project.name}`
}

export function deriveExpectedScripts(manifest) {
  const layerScriptByKey = Object.fromEntries(manifest.layers.map((layer) => [layer.key, layer.script]))
  const packageScriptsByDir = {}
  for (const pkg of manifest.packages) {
    const scripts = {}
    for (const [layer, project] of Object.entries(pkg.projects)) scripts[layerScriptByKey[layer]] = expectedPackageScript(layer, project)
    packageScriptsByDir[pkg.dir] = scripts
  }
  const rootLayerScripts = {}
  for (const layer of manifest.layers) {
    const withLayer = manifest.packages.filter((pkg) => Object.hasOwn(pkg.projects, layer.key))
    if (withLayer.length === 0) continue
    const byName = new Map(withLayer.map((pkg) => [pkg.name, pkg]))
    const order = manifest.rootLayerOrder[layer.key] ?? withLayer.map((pkg) => pkg.name)
    rootLayerScripts[layer.script] = order.map((name) => `pnpm --filter ${byName.get(name).name} run ${layer.script}`).join(' && ')
  }
  const rootScripts = Object.fromEntries(manifest.rootScripts.map((entry) => [entry.key, entry.value]))
  return { rootScripts, rootLayerScripts, packageScriptsByDir }
}

function show(value) {
  return value === undefined ? '<missing>' : JSON.stringify(value)
}

export function checkScriptsAgainstManifest(manifest, rootPackageJson, packageJsonByDir) {
  const problems = []
  const fail = (message) => problems.push(message)
  const expected = deriveExpectedScripts(manifest)
  const rootScripts = isPlainObject(rootPackageJson) && isPlainObject(rootPackageJson.scripts) ? rootPackageJson.scripts : null
  if (!rootScripts) {
    fail('[root] package.json must contain a scripts object')
  } else {
    for (const [key, expectedValue] of Object.entries(expected.rootScripts)) {
      if (rootScripts[key] !== expectedValue)
        fail(`[root] scripts.${key} mismatch: expected ${JSON.stringify(expectedValue)}, actual ${show(rootScripts[key])}`)
    }
    for (const [key, expectedValue] of Object.entries(expected.rootLayerScripts)) {
      if (rootScripts[key] !== expectedValue)
        fail(`[root] scripts.${key} mismatch: expected ${JSON.stringify(expectedValue)}, actual ${show(rootScripts[key])}`)
    }
    for (const [name, command] of Object.entries(rootScripts)) {
      if (typeof command === 'string' && command.includes('--passWithNoTests')) fail(`[root] scripts.${name} must not contain --passWithNoTests`)
    }
  }
  for (const pkg of manifest.packages) {
    const pkgJson = packageJsonByDir[pkg.dir]
    const scripts = isPlainObject(pkgJson) && isPlainObject(pkgJson.scripts) ? pkgJson.scripts : null
    if (!scripts) {
      fail(`[${pkg.dir}] package.json must contain a scripts object`)
      continue
    }
    for (const [name, command] of Object.entries(scripts)) {
      if (typeof command === 'string' && command.includes('--passWithNoTests')) fail(`[${pkg.dir}] scripts.${name} must not contain --passWithNoTests`)
      if (name.startsWith('test') && typeof command === 'string' && command.includes('--if-present'))
        fail(`[${pkg.dir}] scripts.${name} must not contain --if-present`)
    }
    for (const forbidden of manifest.forbiddenPackageScripts) {
      if (Object.hasOwn(scripts, forbidden)) fail(`[${pkg.dir}] forbidden package script ${JSON.stringify(forbidden)} must not exist`)
    }
    for (const [scriptName, expectedValue] of Object.entries(expected.packageScriptsByDir[pkg.dir])) {
      if (scripts[scriptName] !== expectedValue)
        fail(`[${pkg.dir}] scripts.${scriptName} mismatch: expected ${JSON.stringify(expectedValue)}, actual ${show(scripts[scriptName])}`)
    }
    const expectedPkg = expected.packageScriptsByDir[pkg.dir]
    for (const layer of manifest.layers) {
      if (Object.hasOwn(pkg.notApplicable, layer.key) && Object.hasOwn(scripts, layer.script)) {
        fail(`[${pkg.dir}] scripts.${layer.script} must be absent because ${layer.key} is notApplicable`)
      }
      if (Object.hasOwn(pkg.projects, layer.key) && !Object.hasOwn(expectedPkg, layer.script))
        fail(`[${pkg.dir}] missing expected script derivation for ${layer.key}`)
    }
  }
  return problems
}

export function checkTypecheckBootstrap(typecheck) {
  const problems = []
  if (typeof typecheck !== 'string' || typecheck.length === 0) return ['[root] typecheck must be a non-empty string']
  const requiredChain = [
    ['check-test-projects.mjs', 'node scripts/check-test-projects.mjs'],
    ['check-test-layers.mjs', 'node scripts/check-test-layers.mjs'],
    ['check-d3-gates.mjs', 'node scripts/check-d3-gates.mjs'],
    ['d3-gates selftest', 'node --test scripts/test/d3-gates.test.mjs'],
    ['tsc -b', 'tsc -b'],
  ]
  let previousIndex = -1
  let previousName = ''
  for (const [name, token] of requiredChain) {
    const index = typecheck.indexOf(token)
    if (index < 0) {
      problems.push(`[root] typecheck 缺少 ${token}（→ bootstrap 调用链必须保留 projects→layers→d3→d3-selftest→tsc）`)
      continue
    }
    if (index <= previousIndex) problems.push(`[root] typecheck 中 ${name} 必须在 ${previousName} 之后（→ 调整顺序）`)
    previousIndex = index
    previousName = name
  }
  if (typecheck.includes('check-wire-codes') || typecheck.includes('check:wire-codes')) {
    problems.push('[root] typecheck 不得包含 check-wire-codes（→ D3 第 8 条单独运行 node scripts/check-wire-codes.mjs，typecheck 只保留静态守卫与 tsc）')
  }
  return problems
}

function renderGateStepLines(manifest, profileName, idsOverride) {
  const byId = new Map(manifest.steps.map((step) => [step.id, step]))
  const ids = idsOverride ?? manifest.profiles[profileName]
  const lines = []
  ids.forEach((id, index) => {
    const step = byId.get(id)
    if (!step) throw new Error(`unknown step ${id}`)
    if (index > 0) lines.push('')
    lines.push(`      - id: ${step.id}`, `        name: ${step.name}`, `        run: ${step.run}`)
  })
  return lines
}

export function renderTestWorkflow(manifest) {
  const matrixLines = []
  for (const leg of manifest.workflows.test.matrix) matrixLines.push(`          - os: ${leg.os}`, `            node: ${leg.node}`)
  const lines = [
    'name: Test Packages',
    '',
    'on:',
    '  push:',
    "    branches: ['main']",
    '  pull_request:',
    "    branches: ['main']",
    '  workflow_dispatch:',
    '',
    'permissions:',
    '  contents: read',
    '',
    'concurrency:',
    '  group: ci-${{ github.ref }}',
    '  cancel-in-progress: true',
    '',
    'jobs:',
    '  ci-test:',
    '    runs-on: ${{ matrix.os }}',
    '    timeout-minutes: 15',
    '    strategy:',
    '      fail-fast: false',
    '      matrix:',
    '        include:',
    ...matrixLines,
    '',
    '    steps:',
    '      - name: Checkout',
    '        uses: actions/checkout@v6',
    '',
    '      - name: Setup pnpm',
    '        uses: pnpm/action-setup@v6',
    '',
    '      - name: Setup node',
    '        uses: actions/setup-node@v6',
    '        with:',
    '          node-version: ${{ matrix.node }}',
    '          registry-url: https://registry.npmjs.org/',
    "          cache: 'pnpm'",
    '',
    '      - name: Install dependencies',
    '        run: pnpm ci',
    '',
    ...renderGateStepLines(manifest, 'ci'),
  ]
  return `${lines.join('\n')}\n`
}

export function renderReleaseWorkflow(manifest) {
  const tarball = manifest.steps.find((step) => step.id === 'test-tarball')
  const lines = [
    'name: Release Package',
    '',
    'on:',
    '  push:',
    "    tags: ['*@*.*.*']",
    '',
    'permissions:',
    '  id-token: write',
    '  contents: write',
    '',
    'jobs:',
    '  release-package:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 20',
    '',
    '    steps:',
    '      - name: Checkout',
    '        uses: actions/checkout@v6',
    '',
    '      - name: Setup pnpm',
    '        uses: pnpm/action-setup@v6',
    '',
    '      - name: Setup node 24',
    '        uses: actions/setup-node@v6',
    '        with:',
    '          node-version: 24',
    '          registry-url: https://registry.npmjs.org/',
    "          cache: 'pnpm'",
    '',
    '      - name: Install dependencies',
    '        run: pnpm ci',
    '',
    '      - name: Resolve package from tag',
    '        id: package',
    '        shell: bash',
    '        run: |',
    '          tag="${GITHUB_REF_NAME}"',
    '          package_dir="${tag%@*}"',
    '          version="${tag##*@}"',
    '          package_json="packages/${package_dir}/package.json"',
    '',
    '          if [[ "${package_dir}" == "${tag}" || -z "${package_dir}" || -z "${version}" ]]; then',
    '            echo "::error::Tag must use the format <package-directory>@<version>, for example lodestar-spec@0.1.0."',
    '            exit 1',
    '          fi',
    '',
    '          if [[ ! "${version}" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+([-.][0-9A-Za-z.-]+)?$ ]]; then',
    '            echo "::error::Invalid version in tag \'${tag}\'."',
    '            exit 1',
    '          fi',
    '',
    '          if [[ ! -f "${package_json}" ]]; then',
    '            echo "::error::Package directory \'${package_dir}\' does not exist under packages/."',
    '            exit 1',
    '          fi',
    '',
    '          package_name="$(node -p "require(\'./${package_json}\').name")"',
    '          package_version="$(node -p "require(\'./${package_json}\').version")"',
    '',
    '          if [[ "${package_version}" != "${version}" ]]; then',
    "            echo \"::error::Tag version '${version}' does not match ${package_json} version '${package_version}'.\"",
    '            exit 1',
    '          fi',
    '',
    '          echo "dir=${package_dir}" >> "${GITHUB_OUTPUT}"',
    '          echo "name=${package_name}" >> "${GITHUB_OUTPUT}"',
    '          echo "version=${version}" >> "${GITHUB_OUTPUT}"',
    '',
    ...renderGateStepLines(manifest, 'release', manifest.profiles.release.slice(0, 8)),
    '',
    '      # 发布前必须证明「打出来的包自己能用」：仓库内测试全走源码别名，看不见 files/exports/',
    '      # workspace 协议这类只在安装后才爆的问题。脚本自己把六个包的版本改写成合成版本',
    '      # （0.0.0-smoke.<时间戳>）再打包，所以既不依赖 registry 上「没有同名新版本」，也不会被',
    '      # registry 上同名同版本的旧包顶替。',
    `      - id: ${tarball.id}`,
    `        name: ${tarball.name}`,
    `        run: ${tarball.run}`,
    '',
    '      - name: Pack release artifact',
    '        shell: bash',
    '        run: |',
    '          set -Eeuo pipefail',
    '          artifact_dir="${RUNNER_TEMP}/lodestar-release"',
    '          rm -rf "${artifact_dir}"',
    '          mkdir -p "${artifact_dir}"',
    '          pnpm --filter "./packages/${{ steps.package.outputs.dir }}" pack --pack-destination "${artifact_dir}"',
    '',
    '      - name: Validate release artifact',
    '        run: node scripts/validate-release.mjs --tag "${{ github.ref_name }}" --artifacts "${RUNNER_TEMP}/lodestar-release" --skip-registry',
    '',
    '      - name: Publish package',
    '        shell: bash',
    '        env:',
    '          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}',
    '        run: |',
    '          set -Eeuo pipefail',
    '          version="${{ steps.package.outputs.version }}"',
    '          # 构建元数据不参与 dist-tag 判定，例如 1.0.0-rc.1+build.5',
    '          base_version="${version%%+*}"',
    '          dist_tag="latest"',
    '          if [[ "${base_version}" == *-* ]]; then',
    '            # rc.1 -> rc，beta.2 -> beta，alpha -> alpha',
    '            dist_tag="${base_version#*-}"',
    '            dist_tag="${dist_tag%%.*}"',
    '            if [[ ! "${dist_tag}" =~ ^[a-z][a-z0-9-]*$ ]]; then',
    '              echo "::error::Cannot derive a dist-tag from version \'${version}\'."',
    '              exit 1',
    '            fi',
    '          fi',
    '          echo "publishing ${{ steps.package.outputs.name }}@${version} with dist-tag \'${dist_tag}\'"',
    '          pnpm --filter "./packages/${{ steps.package.outputs.dir }}" publish --access public --no-git-checks --tag "${dist_tag}"',
    '',
    '      - name: Create release for tag',
    '        uses: softprops/action-gh-release@v3',
    '        with:',
    '          name: ${{ steps.package.outputs.name }} v${{ steps.package.outputs.version }}',
    "          prerelease: ${{ contains(steps.package.outputs.version, '-') }}",
    '          body: |',
    '            Please refer to [CHANGELOG.md](https://github.com/${{ github.repository }}/blob/${{ github.ref_name }}/packages/${{ steps.package.outputs.dir }}/CHANGELOG.md) for details.',
  ]
  return `${lines.join('\n')}\n`
}

export function renderVerifierDocBlock(manifest) {
  const byId = new Map(manifest.steps.map((step) => [step.id, step]))
  return `\n${manifest.profiles.verifier.map((id, index) => `${index + 1}. \`${byId.get(id).verifier}\``).join('\n')}\n`
}

export function renderReleaseDocBlock(manifest) {
  const byId = new Map(manifest.steps.map((step) => [step.id, step]))
  return `\n${manifest.profiles.release.map((id, index) => `${index + 1}. \`${byId.get(id).run}\``).join('\n')}\n`
}

function parseDocBlocks(text) {
  const lines = text.split('\n')
  const positions = {}
  for (const key of ['verifier', 'release']) {
    const markers = DOC_MARKERS[key]
    const starts = []
    const ends = []
    lines.forEach((line, index) => {
      if (line === markers.start) starts.push(index)
      if (line === markers.end) ends.push(index)
    })
    if (starts.length !== 1) throw new Error(`${DOCS_CHECKLIST_REL}: expected exactly one line ${markers.start}, found ${starts.length}`)
    if (ends.length !== 1) throw new Error(`${DOCS_CHECKLIST_REL}: expected exactly one line ${markers.end}, found ${ends.length}`)
    if (starts[0] >= ends[0]) throw new Error(`${DOCS_CHECKLIST_REL}: marker ${markers.start} must come before ${markers.end}`)
    positions[key] = { start: starts[0], end: ends[0] }
  }
  if (positions.verifier.end >= positions.release.start) {
    throw new Error(`${DOCS_CHECKLIST_REL}: doc blocks must be ordered verifier then release without overlap`)
  }
  return {
    lines,
    positions,
    blocks: {
      verifier: lines.slice(positions.verifier.start + 1, positions.verifier.end).join('\n'),
      release: lines.slice(positions.release.start + 1, positions.release.end).join('\n'),
    },
  }
}

export function extractDocBlocks(text) {
  return parseDocBlocks(text).blocks
}

export function extractDocBlock(text, key) {
  if (!Object.hasOwn(DOC_MARKERS, key)) throw new Error(`unknown doc marker ${key}`)
  return parseDocBlocks(text).blocks[key]
}

export function replaceDocBlock(text, key, content) {
  if (!Object.hasOwn(DOC_MARKERS, key)) throw new Error(`unknown doc marker ${key}`)
  const { lines, positions } = parseDocBlocks(text)
  const { start, end } = positions[key]
  return [...lines.slice(0, start + 1), ...content.split('\n'), ...lines.slice(end)].join('\n')
}

function firstDiff(expected, actual) {
  const expectedLines = expected.split('\n')
  const actualLines = actual.split('\n')
  const count = Math.max(expectedLines.length, actualLines.length)
  for (let index = 0; index < count; index += 1) {
    if (expectedLines[index] !== actualLines[index]) {
      return { line: index + 1, expected: expectedLines[index] ?? '<EOF>', actual: actualLines[index] ?? '<EOF>' }
    }
  }
  return null
}

function readRequiredText(root, rel) {
  const text = readFileSync(join(root, rel), 'utf8')
  if (text.charCodeAt(0) === 0xfeff) throw new Error(`${rel}: BOM is not allowed`)
  return normalizeLf(text, rel)
}

export function checkD3Gates(root = ROOT) {
  const problems = []
  let manifest
  try {
    manifest = loadManifest(root)
  } catch (error) {
    return { ok: false, problems: [error instanceof Error ? error.message : String(error)], checked: [MANIFEST_REL] }
  }
  const manifestProblems = validateManifest(manifest)
  if (manifestProblems.length > 0) return { ok: false, problems: manifestProblems, checked: [MANIFEST_REL] }

  const checked = [MANIFEST_REL, 'package.json', WORKFLOW_TEST_REL, WORKFLOW_RELEASE_REL, DOCS_CHECKLIST_REL]
  let rootPackage = null
  try {
    rootPackage = JSON.parse(readRequiredText(root, 'package.json'))
  } catch (error) {
    problems.push(`[package.json] ${error instanceof Error ? error.message : String(error)}`)
  }
  const packageJsonByDir = {}
  for (const pkg of manifest.packages) {
    const rel = `${pkg.dir}/package.json`
    checked.push(rel)
    try {
      packageJsonByDir[pkg.dir] = JSON.parse(readRequiredText(root, rel))
    } catch (error) {
      problems.push(`[${rel}] ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (rootPackage) problems.push(...checkScriptsAgainstManifest(manifest, rootPackage, packageJsonByDir))

  const artifacts = [
    { rel: WORKFLOW_TEST_REL, expected: renderTestWorkflow(manifest), kind: 'workflow' },
    { rel: WORKFLOW_RELEASE_REL, expected: renderReleaseWorkflow(manifest), kind: 'workflow' },
  ]
  for (const artifact of artifacts) {
    try {
      const actual = readRequiredText(root, artifact.rel)
      if (actual !== artifact.expected) {
        const diff = firstDiff(artifact.expected, actual)
        problems.push(
          `[${artifact.rel}] whole-file mismatch at line ${diff?.line}: expected ${JSON.stringify(diff?.expected)}, actual ${JSON.stringify(diff?.actual)} (run node scripts/check-d3-gates.mjs --write only after reviewing manifest/template)`
        )
      }
    } catch (error) {
      problems.push(`[${artifact.rel}] ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    const docs = readRequiredText(root, DOCS_CHECKLIST_REL)
    let blocks
    try {
      blocks = extractDocBlocks(docs)
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
      blocks = null
    }
    if (blocks) {
      for (const key of ['verifier', 'release']) {
        const expectedBlock = key === 'verifier' ? renderVerifierDocBlock(manifest) : renderReleaseDocBlock(manifest)
        const actualBlock = blocks[key]
        if (actualBlock !== expectedBlock) {
          const diff = firstDiff(expectedBlock, actualBlock)
          problems.push(
            `[${DOCS_CHECKLIST_REL}] ${key} block mismatch at block line ${diff?.line}: expected ${JSON.stringify(diff?.expected)}, actual ${JSON.stringify(diff?.actual)}`
          )
        }
      }
    }
  } catch (error) {
    problems.push(`[${DOCS_CHECKLIST_REL}] ${error instanceof Error ? error.message : String(error)}`)
  }
  return { ok: problems.length === 0, problems, checked }
}

function assertSafeTarget(realRoot, rel) {
  if (typeof rel !== 'string' || rel.length === 0 || isAbsolute(rel) || rel.includes('\\') || /^[A-Za-z]:/.test(rel))
    throw new Error(`${rel}: target must be a normalized repo-relative POSIX path`)
  const segments = rel.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) throw new Error(`${rel}: target must not contain empty/./.. segments`)
  let current = realRoot
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index])
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      throw new Error(`${rel}: target or parent does not exist (refusing to create targets in --write)`)
    }
    if (stat.isSymbolicLink()) throw new Error(`${rel}: symlink/junction is not allowed at ${segments.slice(0, index + 1).join('/')}`)
    if (index < segments.length - 1 && !stat.isDirectory()) throw new Error(`${rel}: parent is not a directory at ${segments.slice(0, index + 1).join('/')}`)
    if (index === segments.length - 1 && !stat.isFile()) throw new Error(`${rel}: target must be a regular file`)
  }
  const real = realpathSync(join(realRoot, rel))
  const relToRoot = relative(realRoot, real)
  if (relToRoot === '' || relToRoot.startsWith('..') || isAbsolute(relToRoot) || relToRoot.split(sep).join('/') !== rel)
    throw new Error(`${rel}: resolved path escapes or does not equal repo target`)
  return real
}

export function writeD3Gates(root = ROOT, hooks = {}) {
  const realRoot = realpathSync(root)
  const manifest = loadManifest(realRoot)
  assertValidManifest(manifest)
  if ('test' in hooks || 'release' in hooks || 'docs' in hooks) throw new Error('writeD3Gates accepts only renameSync/writeFileSync/unlinkSync hooks')
  const writeFile = hooks.writeFileSync ?? writeFileSync
  const rename = hooks.renameSync ?? renameSync
  const unlink = hooks.unlinkSync ?? unlinkSync
  const allowed =
    manifest.workflows.test.path === WORKFLOW_TEST_REL &&
    manifest.workflows.release.path === WORKFLOW_RELEASE_REL &&
    manifest.docs.checklist === DOCS_CHECKLIST_REL
  if (!allowed) throw new Error('manifest target paths do not equal the fixed tracked allowlist')
  const prepared = []
  const planned = [
    { rel: WORKFLOW_TEST_REL, content: renderTestWorkflow(manifest) },
    { rel: WORKFLOW_RELEASE_REL, content: renderReleaseWorkflow(manifest) },
  ]
  for (const item of planned) {
    const abs = join(realRoot, item.rel)
    assertSafeTarget(realRoot, item.rel)
    prepared.push({ rel: item.rel, abs, original: readFileSync(abs), next: normalizeLf(item.content, item.rel) })
  }
  const docsRel = DOCS_CHECKLIST_REL
  const docsAbs = assertSafeTarget(realRoot, docsRel)
  const docsOriginal = readFileSync(docsAbs, 'utf8')
  if (docsOriginal.charCodeAt(0) === 0xfeff) throw new Error(`${docsRel}: BOM is not allowed`)
  let docsNext = normalizeLf(docsOriginal, docsRel)
  // 写前完整预检（唯一/成对/顺序/不重叠），任何坏 marker 都在临时写之前失败。
  extractDocBlocks(docsNext)
  docsNext = replaceDocBlock(docsNext, 'verifier', renderVerifierDocBlock(manifest))
  docsNext = replaceDocBlock(docsNext, 'release', renderReleaseDocBlock(manifest))
  if (!docsNext.endsWith('\n')) docsNext += '\n'
  prepared.push({ rel: docsRel, abs: docsAbs, original: readFileSync(docsAbs), next: docsNext })

  const temps = []
  const committed = []
  try {
    prepared.forEach((item, index) => {
      const temp = `${item.abs}.d3-gates-tmp-${process.pid}-${index}`
      writeFile(temp, item.next, { encoding: 'utf8', flag: 'wx' })
      temps.push({ temp, item })
    })
    for (const { temp, item } of temps) {
      rename(temp, item.abs)
      committed.push(item)
    }
  } catch (error) {
    const rollbackErrors = []
    for (const item of committed.reverse()) {
      const rollbackTemp = `${item.abs}.d3-gates-rollback-${process.pid}-${prepared.indexOf(item)}`
      try {
        writeFile(rollbackTemp, item.original, { flag: 'wx' })
        rename(rollbackTemp, item.abs)
      } catch (rollbackError) {
        rollbackErrors.push(`${item.rel}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
      }
    }
    for (const { temp } of temps) {
      try {
        if (existsSync(temp)) unlink(temp)
      } catch {
        // 清理临时文件失败不掩盖主错误
      }
    }
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`--write failed without partial commit: ${reason}${rollbackErrors.length > 0 ? `; rollback errors: ${rollbackErrors.join('; ')}` : ''}`, {
      cause: error,
    })
  }
  return { written: [...WRITE_TARGETS] }
}
