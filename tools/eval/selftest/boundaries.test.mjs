import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_REPO_ROOT,
  EVAL_PACKAGE_NAME,
  EVAL_ROOT,
  FORBIDDEN_RECURSIVE_SCRIPTS,
  analyzeModuleSource,
  auditManifestObject,
  auditReleaseSources,
  auditRepository,
  extractModuleReferences,
  parseTarballPackages,
  scanEvalSources,
  validateProductReference,
} from './boundary-guard.mjs'

function violationCodes(fromFile, source) {
  return analyzeModuleSource(fromFile, source).violations.map((item) => item.code)
}

function expectViolation(fromFile, source, code) {
  assert.ok(violationCodes(fromFile, source).includes(code), `expected ${code} for ${fromFile}: ${source}`)
}

test('repository eval skeleton satisfies all P1a boundary guards', async () => {
  const report = await auditRepository(DEFAULT_REPO_ROOT)
  assert.deepEqual(report.violations, [])
  assert.equal(report.ok, true)
  assert.ok(report.files.some((item) => item.file === 'tools/eval/legacy/v1/failure-writer.mjs'))
  assert.ok(report.files.some((item) => item.file === 'tools/eval/selftest/boundary-guard.mjs'))
  assert.ok(report.files.some((item) => item.file === 'tools/eval/selftest/boundaries.test.mjs'))
  assert.ok(report.referenceCount > 0)
  assert.ok(report.productFilesChecked > 0)
  assert.ok(report.productImportsChecked > 0)
  assert.ok(report.isolationCheckedEvalFiles > 0)
  assert.ok(report.isolationCheckedConfigFiles > 0)
})

test('eval package is private ESM with only P1b workspace dependencies and no recursive scripts, tsconfig or test directory', () => {
  const pkg = JSON.parse(readFileSync(join(EVAL_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, EVAL_PACKAGE_NAME)
  assert.equal(pkg.private, true)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.scripts, undefined)
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}).sort(), ['@eosway/lodestar-runtime', '@eosway/lodestar-server', '@eosway/lodestar-spec'])
  for (const specifier of Object.values(pkg.dependencies ?? {})) assert.equal(specifier, 'workspace:*')
  for (const field of ['devDependencies', 'peerDependencies', 'optionalDependencies']) {
    assert.equal(pkg[field], undefined, `${field} must stay empty`)
  }
  assert.equal(existsSync(join(EVAL_ROOT, 'tsconfig.test.json')), false)
  assert.equal(existsSync(join(EVAL_ROOT, 'test')), false)
  assert.equal(existsSync(join(DEFAULT_REPO_ROOT, 'packages', 'lodestar-eval')), false)
})

test('eval package stays outside tarball six-package list and release workflow scope', async () => {
  const report = await auditRepository(DEFAULT_REPO_ROOT)
  assert.deepEqual(report.tarballPackages, ['spec', 'core', 'capset', 'client', 'vue', 'runtime'])
  const tarballSource = readFileSync(join(DEFAULT_REPO_ROOT, 'scripts', 'tarball-smoke.mjs'), 'utf8')
  const releaseYml = readFileSync(join(DEFAULT_REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8')
  assert.deepEqual(parseTarballPackages(tarballSource), report.tarballPackages)
  assert.equal(tarballSource.includes(EVAL_PACKAGE_NAME), false)
  assert.equal(releaseYml.includes(EVAL_PACKAGE_NAME), false)
  assert.equal(releaseYml.includes('tools/eval'), false)
  const injected = auditReleaseSources({ tarballPackages: [...report.tarballPackages, 'eval'], releaseYmlText: releaseYml })
  assert.ok(injected.some((item) => item.code === 'eval_in_tarball_packages'))
  assert.ok(injected.some((item) => item.code === 'tarball_package_count_unexpected'))
  const leakyWorkflow = auditReleaseSources({ tarballPackages: report.tarballPackages, releaseYmlText: `${releaseYml}\n# ${EVAL_PACKAGE_NAME}` })
  assert.ok(leakyWorkflow.some((item) => item.code === 'eval_in_release_workflow'))
})

test('guard rejects relative product src/dist imports from runtime, adapter and evidence layers', () => {
  for (const layer of ['runtime', 'adapters', 'evidence', 'domain', 'cli']) {
    expectViolation(`tools/eval/${layer}/leak.mjs`, "import { compose } from '../../../apps/server/dist/index.js'\n", 'forbidden_product_path')
    expectViolation(`tools/eval/${layer}/leak.mjs`, "export * from '../../../apps/server/src/index.ts'\n", 'forbidden_product_path')
    expectViolation(`tools/eval/${layer}/leak.mjs`, "import x from '../../../packages/lodestar-runtime/src/index.ts'\n", 'forbidden_product_path')
  }
  expectViolation('tools/eval/runtime/leak.mjs', "import x from '../../../../scripts/eval.mjs'\n", 'import_outside_tools_eval')
  expectViolation('tools/eval/runtime/leak.mjs', "import x from '/tmp/evil.mjs'\n", 'absolute_or_url_specifier')
  expectViolation('tools/eval/runtime/leak.mjs', "import x from 'file:///tmp/evil.mjs'\n", 'absolute_or_url_specifier')
})

test('guard checks literal and non-literal dynamic import, require and createRequire escapes', () => {
  expectViolation('tools/eval/runtime/leak.mjs', "export const load = () => import('../../../apps/server/src/secret.ts')\n", 'forbidden_product_path')
  const dynamic = violationCodes('tools/eval/runtime/leak.mjs', 'export async function load(target) { return import(target) }\n')
  assert.ok(dynamic.includes('dynamic_specifier_not_literal'))
  const computed = 'export async function load(target) { return import(`./${target}.mjs`) }\n'
  assert.ok(violationCodes('tools/eval/runtime/leak.mjs', computed).includes('dynamic_specifier_not_literal'))
  const requireNonLiteral = violationCodes('tools/eval/runtime/leak.mjs', 'export function load(target) { return require(target) }\n')
  assert.ok(requireNonLiteral.includes('dynamic_specifier_not_literal'))
  expectViolation('tools/eval/runtime/leak.mjs', 'export const load = createRequire(import.meta.url)\n', 'require_escape_forbidden')
  expectViolation('tools/eval/domain/leak.mjs', "export const data = require('node:fs')\n", 'domain_imports_forbidden_builtin')
})

test('comments and plain string/template text are not mistaken for module imports', () => {
  const source = [
    "// import x from '../../../apps/server/src/comment-only.ts'",
    "/* export * from '../../../apps/server/dist/index.js' */",
    'const text = "import y from \'../../../apps/server/src/string-only.ts\'"',
    "const plain = `require('../../../apps/server/src/template-only.ts')`",
    'export const ok = true',
  ].join('\n')
  assert.deepEqual(extractModuleReferences(source), [])
  assert.deepEqual(analyzeModuleSource('tools/eval/runtime/comment.mjs', source).violations, [])
})

test('layer dependency matrix allows only the documented directions', () => {
  const allowed = [
    ['tools/eval/domain/a.mjs', "import { isDeepStrictEqual } from 'node:util'\n"],
    ['tools/eval/domain/a.mjs', "import { createHash } from 'node:crypto'\n"],
    ['tools/eval/domain/a.mjs', "import { other } from './b.mjs'\n"],
    ['tools/eval/runtime/a.mjs', "import { judge } from '../domain/judge.mjs'\n"],
    ['tools/eval/runtime/a.mjs', "import { writer } from '../evidence/writer.mjs'\n"],
    ['tools/eval/runtime/a.mjs', "import { runtime } from '../adapters/product-runtime.mjs'\n"],
    ['tools/eval/evidence/a.mjs', "import { helper } from '../domain/helper.mjs'\n"],
    ['tools/eval/evidence/a.mjs', "import { writeFile } from 'node:fs/promises'\n"],
    ['tools/eval/adapters/a.mjs', "export { startInProcessRuntime } from '@eosway/lodestar-server/testing'\n"],
    ['tools/eval/adapters/a.mjs', "import { loadCapset } from '@eosway/lodestar-runtime/node'\n"],
    ['tools/eval/adapters/a.mjs', "import { schema } from '@eosway/lodestar-spec/schemas/capset.schema.json'\n"],
    ['tools/eval/adapters/a.mjs', "import { run } from './product-runtime.mjs'\n"],
    ['tools/eval/legacy/v1/a.mjs', "import { writeFile } from 'node:fs/promises'\n"],
    ['tools/eval/legacy/v1/a.mjs', "import { other } from './other.mjs'\n"],
    ['tools/eval/legacy/v1/a.mjs', "import { domains } from '../../domain/domains.mjs'\n"],
    ['tools/eval/legacy/v1/a.mjs', "import { loopback } from '../../runtime/loopback.mjs'\n"],
    ['tools/eval/legacy/v1/a.mjs', "import { shared } from '../../evidence/shared.mjs'\n"],
    ['tools/eval/cli/a.mjs', "import { parse } from './parser.mjs'\n"],
    ['tools/eval/cli/a.mjs', "import { judge } from '../domain/judge.mjs'\n"],
    ['tools/eval/cli/a.mjs', "import { writer } from '../evidence/writer.mjs'\n"],
    ['tools/eval/cli/legacy/run.mjs', "import { legacy } from '../../legacy/v1/failure-writer.mjs'\n"],
    ['tools/eval/selftest/a.test.mjs', "import { test } from 'node:test'\n"],
    ['tools/eval/selftest/a.test.mjs', "import { writer } from '../legacy/v1/failure-writer.mjs'\n"],
  ]
  for (const [file, source] of allowed) assert.deepEqual(violationCodes(file, source), [], `${file}: ${source}`)

  const denied = [
    ['tools/eval/domain/a.mjs', "import fs from 'node:fs'\n", 'domain_imports_forbidden_builtin'],
    ['tools/eval/domain/a.mjs', "import { x } from '../runtime/x.mjs'\n", 'domain_imports_outside_domain'],
    ['tools/eval/domain/a.mjs', "import { x } from '../legacy/v1/failure-writer.mjs'\n", 'domain_imports_outside_domain'],
    ['tools/eval/evidence/a.mjs', "import { w } from '../legacy/v1/failure-writer.mjs'\n", 'evidence_imports_legacy'],
    ['tools/eval/evidence/a.mjs', "import { p } from '../adapters/product.mjs'\n", 'evidence_imports_adapters'],
    ['tools/eval/evidence/a.mjs', "import { r } from '../runtime/harness.mjs'\n", 'evidence_imports_outside_layer'],
    ['tools/eval/runtime/a.mjs', "import { w } from '../legacy/v1/failure-writer.mjs'\n", 'v2_imports_legacy'],
    ['tools/eval/runtime/a.mjs', "import { loadCapset } from '@eosway/lodestar-runtime'\n", 'product_import_outside_adapters'],
    ['tools/eval/runtime/a.mjs', "import { cli } from '../cli/index.mjs'\n", 'runtime_imports_outside_layer'],
    ['tools/eval/adapters/a.mjs', "import { compose } from '@eosway/lodestar-server'\n", 'forbidden_product_entry'],
    ['tools/eval/adapters/a.mjs', "import { x } from '@eosway/lodestar-server/src/testing.ts'\n", 'forbidden_product_entry'],
    ['tools/eval/adapters/a.mjs', "import { x } from '@eosway/lodestar-runtime/dist/index.js'\n", 'forbidden_product_entry'],
    ['tools/eval/adapters/a.mjs', "import { x } from '@eosway/lodestar-eval'\n", 'self_package_import'],
    ['tools/eval/adapters/a.mjs', "import { x } from '../domain/x.mjs'\n", 'adapter_imports_eval_layer'],
    ['tools/eval/legacy/v1/a.mjs', "import { x } from '../../adapters/x.mjs'\n", 'legacy_imports_outside_v1'],
    ['tools/eval/legacy/v1/a.mjs', "import { harness } from '../../runtime/harness.mjs'\n", 'legacy_imports_outside_v1'],
    ['tools/eval/legacy/v1/a.mjs', "import { judge } from '../../domain/judge.mjs'\n", 'legacy_imports_outside_v1'],
    ['tools/eval/cli/ordinary.mjs', "import { w } from '../legacy/v1/failure-writer.mjs'\n", 'legacy_only_from_legacy_cli'],
    ['tools/eval/cli/a.mjs', "import { s } from '../selftest/a.test.mjs'\n", 'production_imports_selftest'],
    ['tools/eval/selftest/a.test.mjs', "import { runtime } from '@eosway/lodestar-runtime'\n", 'product_import_outside_adapters'],
    ['tools/eval/runtime/a.mjs', "import { x } from 'chalk'\n", 'unknown_bare_specifier'],
    ['tools/eval/runtime/a.mjs', "import { x } from '../misc/x.mjs'\n", 'unknown_target_layer'],
    ['tools/eval/misc/a.mjs', "import { x } from './x.mjs'\n", 'unknown_source_layer'],
  ]
  for (const [file, source, code] of denied) expectViolation(file, source, code)
})

test('manifest audit rejects non-private/non-module manifests and recursive or lifecycle scripts', () => {
  const valid = { name: EVAL_PACKAGE_NAME, private: true, type: 'module', scripts: { selftest: 'node --test tools/eval/selftest/*.test.mjs' } }
  assert.deepEqual(auditManifestObject(valid), [])
  assert.ok(auditManifestObject({ ...valid, private: false }).some((item) => item.code === 'package_not_private'))
  assert.ok(auditManifestObject({ ...valid, type: 'commonjs' }).some((item) => item.code === 'package_not_esm'))
  assert.ok(auditManifestObject({ ...valid, name: '@eosway/lodestar-runtime' }).some((item) => item.code === 'package_name_invalid'))
  for (const script of FORBIDDEN_RECURSIVE_SCRIPTS) {
    const hit = auditManifestObject({ ...valid, scripts: { ...valid.scripts, [script]: 'echo should-not-run' } })
    assert.ok(
      hit.some((item) => item.code === 'recursive_script_forbidden' && item.message.includes(script)),
      script
    )
  }
  for (const script of ['prepare', 'preinstall', 'postinstall', 'prepack', 'publish']) {
    const hit = auditManifestObject({ ...valid, scripts: { [script]: 'echo lifecycle' } })
    assert.ok(
      hit.some((item) => item.code === 'lifecycle_script_forbidden'),
      script
    )
  }
})

test('product packages must not depend on eval directly or through relative paths', () => {
  assert.equal(validateProductReference('apps/server/src/a.ts', '@eosway/lodestar-runtime'), null)
  assert.equal(validateProductReference('apps/server/src/a.ts', 'node:fs'), null)
  assert.equal(validateProductReference('apps/server/src/a.ts', '@eosway/lodestar-eval').code, 'product_depends_on_eval')
  assert.equal(validateProductReference('apps/server/src/a.ts', '@eosway/lodestar-eval/domain/judge').code, 'product_depends_on_eval')
  assert.equal(validateProductReference('apps/server/src/a.ts', '../../../tools/eval/cli/index.mjs').code, 'product_depends_on_eval')
  assert.equal(validateProductReference('packages/lodestar-core/src/a.ts', '../../../tools/eval').code, 'product_depends_on_eval')
  assert.equal(validateProductReference('tools/eval/domain/a.mjs', '@eosway/lodestar-eval'), null)
  const sample = "import { x } from '@eosway/lodestar-eval'\n"
  assert.ok(
    extractModuleReferences(sample).some((item) => validateProductReference('apps/server/src/a.ts', item.specifier)?.code === 'product_depends_on_eval')
  )
  const typeOnly = "export type { EvalThing } from '@eosway/lodestar-eval'\n"
  assert.ok(
    extractModuleReferences(typeOnly).some((item) => validateProductReference('apps/server/src/a.ts', item.specifier)?.code === 'product_depends_on_eval')
  )
})

test('H1 template interpolation recursively scans executable import/require/createRequire/eval expressions', () => {
  const probe = (source) => analyzeModuleSource('tools/eval/runtime/probe.mjs', source)
  const templateImport = probe("export const probe = `loaded ${await import('../../../apps/server/dist/index.js')}`\n")
  assert.ok(templateImport.violations.some((item) => item.code === 'forbidden_product_path'))
  assert.ok(templateImport.references.some((item) => item.kind === 'dynamic-import' && item.specifier === '../../../apps/server/dist/index.js'))

  const templateRequire = probe("export const probe = `loaded ${require('../../../apps/server/dist/index.js')}`\n")
  assert.ok(templateRequire.violations.some((item) => item.code === 'forbidden_product_path'))

  const templateCreateRequire = probe('export const probe = `loaded ${createRequire(import.meta.url)}`\n')
  assert.ok(templateCreateRequire.violations.some((item) => item.code === 'require_escape_forbidden'))

  const nestedTemplate = probe("export const probe = `outer ${`inner ${await import('../../../apps/server/src/private.ts')}`}`\n")
  assert.ok(nestedTemplate.violations.some((item) => item.code === 'forbidden_product_path'))

  const nonLiteral = probe('export const probe = `loaded ${await import(target)}`\n')
  assert.ok(nonLiteral.violations.some((item) => item.code === 'dynamic_specifier_not_literal'))

  const templateEval = probe("export const probe = `loaded ${eval('1 + 1')}`\n")
  assert.ok(templateEval.violations.some((item) => item.code === 'dynamic_code_execution_forbidden'))
})

test('H1 member access and indirect dynamic-loading constructs fail closed', () => {
  const probe = (source, file = 'tools/eval/runtime/probe.mjs') => analyzeModuleSource(file, source)
  const cases = [
    [
      "const m = await import('node:module'); const req = m.createRequire(import.meta.url); req('../../../apps/server/dist/index.js')\n",
      'require_escape_forbidden',
    ],
    ["const m = await import('node:module'); m.require('../../../apps/server/dist/index.js')\n", 'require_escape_forbidden'],
    ["const m = await import('node:module'); const r = m.require; r('../../../apps/server/dist/index.js')\n", 'require_escape_forbidden'],
    ["process.getBuiltinModule('module').createRequire(import.meta.url)\n", 'process_builtin_escape_forbidden'],
    ["const { getBuiltinModule } = process; getBuiltinModule('module')\n", 'process_builtin_escape_forbidden'],
    ["globalThis['require']('../../../apps/server/dist/index.js')\n", 'require_escape_forbidden'],
    ["globalThis['eval']('1 + 1')\n", 'dynamic_code_execution_forbidden'],
    ["const e = eval; e('1 + 1')\n", 'dynamic_code_execution_forbidden'],
    ["(0, eval)('1 + 1')\n", 'dynamic_code_execution_forbidden'],
    ["const f = Function('return 1')\n", 'dynamic_code_execution_forbidden'],
    ["const f = (() => {}).constructor('return 1')\n", 'constructor_escape_forbidden'],
    ["const f = []['constructor']['constructor']('return 1')\n", 'constructor_escape_forbidden'],
    ["const f = Reflect.get(globalThis, 'eval')('1 + 1')\n", 'dynamic_code_execution_forbidden'],
  ]
  for (const [source, code] of cases) {
    assert.ok(
      probe(source).violations.some((item) => item.code === code),
      `expected ${code}: ${source}`
    )
  }
  const benignModule = probe("const m = await import('node:module'); const x = m.other\n")
  assert.deepEqual(benignModule.references, [{ kind: 'dynamic-import', literal: true, specifier: 'node:module' }])
  assert.deepEqual(benignModule.violations, [])
  assert.deepEqual(probe('const msg = `status ${"ok"} / ${count + 1}`\n').violations, [])
  assert.deepEqual(probe("const load = () => import('./domain/helper.mjs')\n").violations, [])
})

test('H1 scanEvalSources covers all executable JS/TS extensions and skips node_modules', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-eval-extension-guard-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const runtimeDir = join(root, 'tools', 'eval', 'runtime')
  const nodeModulesDir = join(runtimeDir, 'node_modules', 'ignored')
  mkdirSync(runtimeDir, { recursive: true })
  mkdirSync(nodeModulesDir, { recursive: true })
  const extensions = ['.mjs', '.js', '.cjs', '.mts', '.cts', '.ts', '.jsx', '.tsx']
  for (const extension of extensions) {
    writeFileSync(join(runtimeDir, `leak${extension}`), "export const probe = `loaded ${await import('../../../apps/server/dist/index.js')}`\n", 'utf8')
  }
  writeFileSync(join(runtimeDir, 'note.md'), "import x from '../../../apps/server/src/private.ts'\n", 'utf8')
  writeFileSync(join(nodeModulesDir, 'ignored.js'), "export const probe = `loaded ${await import('../../../apps/server/dist/index.js')}`\n", 'utf8')
  const result = await scanEvalSources(root)
  const scanned = new Set(result.files.map((item) => item.file))
  for (const extension of extensions) {
    const expected = `tools/eval/runtime/leak${extension}`
    assert.ok(scanned.has(expected), expected)
    assert.ok(
      result.violations.some((item) => item.file === expected && item.code === 'forbidden_product_path'),
      expected
    )
  }
  assert.equal(scanned.size, extensions.length)
  assert.equal(
    result.violations.some((item) => item.file.includes('node_modules') || item.file.endsWith('.md')),
    false
  )
})
