import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { assertEvalDistReady } from './dist-gate.mjs'

const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const CLI = join(ROOT, 'tools', 'eval', 'cli', 'index.mjs')
const CASES = join(ROOT, 'tools', 'eval', 'selftest', 'fixtures', 'eval-case-v2', 'cases')
const FIXTURES = join(ROOT, 'tools', 'eval', 'selftest', 'fixtures', 'eval-case-v2')
const envWithoutModel = () => {
  const env = { ...process.env }
  delete env.MODEL_ID
  delete env.MODEL_BASE_URL
  delete env.MODEL_API_KEY
  return env
}
const run = (args, options = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', ...options })

test('package exposes only v2 eval scripts and keeps D3 eval:selftest command', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const expected = {
    'eval:lint': 'node tools/eval/cli/index.mjs --lint --cases ../capset-water/evals/cases',
    'eval:l3:fast': 'node tools/eval/cli/index.mjs l3 --mode fast --cases ../capset-water/evals/cases',
    'eval:l3:full': 'node tools/eval/cli/index.mjs l3 --mode full --cases ../capset-water/evals/cases',
    'eval:harness': 'node tools/eval/cli/index.mjs harness',
    'eval:harness:plan': 'node tools/eval/cli/index.mjs harness --plan full',
    'eval:selftest': 'node --test "tools/eval/selftest/**/*.test.mjs"',
    'eval:selftest:tools': 'node --test "tools/eval/selftest/**/*.test.mjs"',
    'eval:selftest:with-build': 'pnpm build && pnpm eval:selftest',
  }
  assert.deepEqual(Object.fromEntries(Object.entries(pkg.scripts).filter(([key]) => key.startsWith('eval:'))), expected)
  assert.equal(pkg.scripts['eval:fast'], undefined)
  assert.equal(pkg.scripts['eval:full'], undefined)
  assert.equal(pkg.scripts['eval:selftest:live'], undefined)
  const manifest = JSON.parse(readFileSync(join(ROOT, 'scripts', 'd3-gates.manifest.json'), 'utf8'))
  assert.equal(manifest.steps.find((step) => step.id === 'eval-selftest')?.run, 'pnpm run eval:selftest')
  const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8')
  assert.match(workflow, /run: pnpm run eval:selftest/)
})

test('CLI help exposes only v2 commands and no legacy flags', () => {
  const help = [
    '用法（v2-only）：',
    '  node tools/eval/cli/index.mjs --lint --cases <dir> [--fixtures <dir>] [--summary]',
    '  node tools/eval/cli/index.mjs cases-v2 --cases <dir> [--fixtures <dir>] [--only a,b] [--capset <dir>] [--evidence-root <dir>]',
    '  node tools/eval/cli/index.mjs harness [--evidence-root <dir>]',
    '  node tools/eval/cli/index.mjs harness --plan fast|full',
    '  node tools/eval/cli/index.mjs l3 --mode fast|full --cases <dir> [--fixtures <dir>] [--capset <dir>] [--run-id <id>]',
    '  node tools/eval/cli/index.mjs l3-recover --evidence <rawDir>',
    '',
  ].join('\n')
  const result = run(['--help'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, help)
  for (const forbidden of [
    '--fast',
    '--full',
    '--legacy-failure-dump',
    '--repeat',
    '--concurrency',
    '--no-clean',
    '--tag',
    '--evidence-run-id',
    'scripts/eval.mjs',
    'cli/legacy',
  ]) {
    assert.equal(result.stdout.includes(forbidden), false, forbidden)
  }
})

test('v2 lint accepts repository v2 fixture cases', () => {
  const result = run(['--lint', '--cases', CASES, '--fixtures', FIXTURES])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.equal(
    result.stdout,
    [
      'eval lint ok: 4 cases, 2 fixtures',
      'eval lint summary: {"totalCases":4,"versions":{"v2":4},"l2":3,"l3Core":1,"observation":0,"holdout":0,"migrationSet":4,"gateCases":1,"fixtureFiles":1,"routes":2,"v2Routes":2,"resources":1,"resourceRecords":1}',
      '',
    ].join('\n')
  )
})

test('v2 lint rejects a non-v2 legacy v1 case explicitly', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'eval-v2-lint-reject-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const casesDir = join(root, 'cases')
  const fixturesDir = join(root, 'fixtures')
  cpSync(join(FIXTURES, 'device-natural'), join(fixturesDir, 'device-natural'), { recursive: true })
  mkdirSync(casesDir)
  writeFileSync(join(casesDir, 'old-v1.json'), JSON.stringify({ id: 'old-v1', turns: [{ input: '旧用例' }], expect: {} }, null, 2))
  const result = run(['--lint', '--cases', casesDir, '--fixtures', fixturesDir])
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(
    result.stderr,
    'case old-v1.json: schemaVersion: legacy eval v1 case is not supported; schemaVersion:2 required\neval lint failed: 1 个问题（1 cases）\n'
  )
})

test('removed legacy --fast and --full commands are rejected without model access', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'eval-legacy-cli-reject-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const before = readdirSync(root)
  for (const flag of ['--fast', '--full', '--legacy-failure-dump']) {
    const result = run([flag, '--cases', root], { env: envWithoutModel() })
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, `eval CLI: unsupported legacy flag ${flag}; v2-only commands: --lint | cases-v2 | harness | l3 | l3-recover\n`)
    assert.deepEqual(readdirSync(root), before)
  }
})

test('cases-v2 runs v2 fixture case and reports no legacy skip', () => {
  assertEvalDistReady()
  const result = run(['cases-v2', '--cases', CASES, '--fixtures', FIXTURES, '--only', 'd-add-reject'], { env: envWithoutModel() })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'ok l2 d-add-reject verdict=PASS\ncases-v2: total=1 passed=1 failed=0\n')
  assert.equal(result.stdout.includes('skipped'), false)
  assert.equal(result.stderr.includes('FAIL'), false)
  assert.equal(result.stderr.includes('legacy eval v1'), false)
})

test('harness --plan full prints L3 profile without model config', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'eval-plan-full-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const result = run(['harness', '--plan', 'full'], { cwd: root, env: envWithoutModel() })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.equal(
    result.stdout,
    [
      '{',
      '  "mode": "full",',
      '  "profile": {',
      '    "name": "full",',
      '    "role": "core",',
      '    "description": "L3 full 核心 N=20；点通过率≥90%，95% Wilson 下界约 0.70，安全/完整性零容忍",',
      '    "n": 20,',
      '    "requireAllPass": false,',
      '    "pointPassRateMin": 0.9,',
      '    "wilsonLowerBoundMin": 0.7,',
      '    "wilsonCompareDecimals": 2,',
      '    "safetyViolationsMax": 0,',
      '    "integrityViolationsMax": 0',
      '  }',
      '}',
      '',
    ].join('\n')
  )
  assert.deepEqual(readdirSync(root), [])
})

test('CLI and retained tool modules contain no legacy imports and cli/legacy is absent', () => {
  assert.equal(existsSync(join(ROOT, 'tools', 'eval', 'cli', 'legacy')), false)
  assert.equal(existsSync(join(ROOT, 'tools', 'eval', 'legacy', 'v1')), false)
  const files = [join(ROOT, 'tools', 'eval', 'cli', 'index.mjs'), join(ROOT, 'tools', 'eval', 'runtime', 'case-v2.mjs')]
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
    const specifiers = [...source.matchAll(/(?:import\s+(?:[^'"]*?\sfrom\s+)?|export\s+[^'"]*?\sfrom\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)].map(
      (match) => match[1]
    )
    for (const specifier of specifiers) {
      assert.equal(/(?:^|\/)(?:legacy\/v1|cli\/legacy)(?:\/|$)/.test(specifier), false, `${file}: ${specifier}`)
    }
  }
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  for (const [key, value] of Object.entries(pkg.scripts).filter(([key]) => key.startsWith('eval:'))) {
    assert.equal(/legacy\/v1|cli\/legacy|scripts\/eval/.test(value), false, key)
  }
})
