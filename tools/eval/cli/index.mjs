#!/usr/bin/env node
/** v2-only eval CLI entry. No legacy imports or shims. */
import { OFFLINE_EVIDENCE_ROOT_RELATIVE } from '../evidence/evidence-v2.mjs'
import { getL3Profile } from '../domain/l3.mjs'
import { lintCasesV2, runSuiteV2 } from '../runtime/case-v2.mjs'
import { readLiveModelEnv, recoverL3Summary, runL3Live } from '../runtime/l3-live.mjs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const HELP_TEXT = [
  '用法（v2-only）：',
  '  node tools/eval/cli/index.mjs --lint --cases <dir> [--fixtures <dir>] [--summary]',
  '  node tools/eval/cli/index.mjs cases-v2 --cases <dir> [--fixtures <dir>] [--only a,b] [--capset <dir>] [--evidence-root <dir>]',
  '  node tools/eval/cli/index.mjs harness [--evidence-root <dir>]',
  '  node tools/eval/cli/index.mjs harness --plan fast|full',
  '  node tools/eval/cli/index.mjs l3 --mode fast|full --cases <dir> [--fixtures <dir>] [--capset <dir>] [--run-id <id>]',
  '  node tools/eval/cli/index.mjs l3-recover --evidence <rawDir>',
].join('\n')

function readFlag(argv, name) {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  const value = argv[index + 1]
  return value === undefined || value.startsWith('--') ? undefined : value
}

function runLint(argv) {
  const casesDir = readFlag(argv, '--cases')
  if (casesDir === undefined) {
    console.error('--lint requires --cases <dir>')
    return 2
  }
  const { errors, caseCount, fixtureCount, summary } = lintCasesV2({ casesDir, fixturesDir: readFlag(argv, '--fixtures') })
  if (errors.length > 0) {
    for (const error of errors) console.error(`case ${error.file}: ${error.key}: ${error.reason}`)
    console.error(`eval lint failed: ${errors.length} 个问题（${caseCount} cases）`)
    return 1
  }
  console.log(`eval lint ok: ${caseCount} cases, ${fixtureCount} fixtures`)
  if (summary.versions.v2 > 0 || argv.includes('--summary')) console.log(`eval lint summary: ${JSON.stringify(summary)}`)
  return 0
}

async function runCasesV2(argv) {
  const casesDir = readFlag(argv, '--cases')
  if (casesDir === undefined) {
    console.error('cases-v2 requires --cases <dir>')
    return 2
  }
  try {
    const summary = await runSuiteV2({
      casesDir,
      fixturesDir: readFlag(argv, '--fixtures'),
      only: readFlag(argv, '--only'),
      capsetDir: readFlag(argv, '--capset'),
      evidenceRoot: readFlag(argv, '--evidence-root'),
    })
    for (const result of summary.results) {
      const detail =
        result.error != null ? `error=${result.error}` : result.failures.length > 0 ? `failures=${result.failures.map((item) => item.code).join(',')}` : ''
      console.log(`${result.passed ? 'ok' : 'FAIL'} ${result.layer} ${result.id} verdict=${result.summary} ${detail}`.trim())
    }
    console.log(`cases-v2: total=${summary.total} passed=${summary.passed} failed=${summary.failed}`)
    return summary.failed === 0 ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

async function runHarness(argv) {
  if (argv.includes('--plan')) {
    const planMode = readFlag(argv, '--plan')
    if (planMode === undefined) {
      console.error('--plan requires a mode: fast or full')
      return 2
    }
    try {
      console.log(JSON.stringify({ mode: planMode, profile: getL3Profile(planMode) }, null, 2))
      return 0
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 2
    }
  }
  const evidenceRoot = readFlag(argv, '--evidence-root') ?? OFFLINE_EVIDENCE_ROOT_RELATIVE
  try {
    const { runOfflineMatrix } = await import('../runtime/harness.mjs')
    const summary = await runOfflineMatrix({ evidenceRoot })
    for (const result of summary.results) {
      const detail = result.error ? `error=${result.error}` : result.failures.length > 0 ? `failures=${result.failures.join(',')}` : ''
      console.log(
        `${result.ok ? 'ok' : 'FAIL'} ${result.layer} ${result.id} expect=${result.expectPass ? 'PASS' : 'FAIL'} actual=${result.passed ? 'PASS' : 'FAIL'} ${detail}`.trim()
      )
    }
    console.log(
      `offline harness: total=${summary.total} matched=${summary.passed} mismatched=${summary.failed} (L1 ${summary.l1.passed}/${summary.l1.total}, L2 ${summary.l2.passed}/${summary.l2.total})`
    )
    console.log(`evidence root: ${evidenceRoot}`)
    return summary.failed === 0 ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

function runL3Recover(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法：node tools/eval/cli/index.mjs l3-recover --evidence <rawDir>')
    return 0
  }
  let evidence
  for (let index = 1; index < argv.length; index += 1) {
    const raw = argv[index]
    if (typeof raw !== 'string' || !raw.startsWith('--')) {
      console.error(`unknown l3-recover argument: ${String(raw)}`)
      return 2
    }
    const eq = raw.indexOf('=')
    const flag = eq === -1 ? raw : raw.slice(0, eq)
    if (flag !== '--evidence' || evidence !== undefined) {
      console.error(`unknown or duplicate l3-recover option: ${flag}`)
      return 2
    }
    const value = eq === -1 ? argv[index + 1] : raw.slice(eq + 1)
    if (eq === -1 && value !== undefined) index += 1
    if (value === undefined || value.length === 0 || (eq === -1 && value.startsWith('--'))) {
      console.error('--evidence requires a value')
      return 2
    }
    evidence = value
  }
  if (evidence === undefined) {
    console.error('l3-recover requires --evidence <rawDir>')
    return 2
  }
  try {
    const recovered = recoverL3Summary({ cwd: process.cwd(), evidenceDir: evidence })
    console.log(`summary recovered: ${recovered.summaryPath}`)
    console.log(`audit: ${recovered.auditPath}`)
    console.log(`mode=${recovered.mode} runId=${recovered.runId} samples=${recovered.sampleCount} gatePassed=${recovered.gatePassed ? 'PASS' : 'FAIL'}`)
    console.log(`summaryBytes=${recovered.summaryBytes} summarySha256=${recovered.summarySha256}`)
    return recovered.gatePassed ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return 1
  }
}

async function runL3(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('用法：node tools/eval/cli/index.mjs l3 --mode fast|full --cases <dir> [--fixtures <dir>] [--capset <dir>] [--run-id <id>]')
    return 0
  }
  const known = new Set(['--mode', '--cases', '--fixtures', '--capset', '--run-id'])
  const options = {}
  for (let index = 1; index < argv.length; index += 1) {
    const raw = argv[index]
    if (typeof raw !== 'string' || !raw.startsWith('--')) {
      console.error(`unknown l3 argument: ${String(raw)}`)
      return 2
    }
    const eq = raw.indexOf('=')
    const flag = eq === -1 ? raw : raw.slice(0, eq)
    if (!known.has(flag)) {
      console.error(`unknown l3 option: ${flag}`)
      return 2
    }
    if (options[flag] !== undefined) {
      console.error(`duplicate l3 option: ${flag}`)
      return 2
    }
    const value = eq !== -1 ? raw.slice(eq + 1) : argv[++index]
    if (value === undefined || value.length === 0 || value.startsWith('--')) {
      console.error(`${flag} requires a value`)
      return 2
    }
    options[flag] = value
  }
  if (options['--mode'] === undefined || options['--cases'] === undefined) {
    console.error('l3 requires --mode <fast|full> and --cases <dir>')
    return 2
  }
  if (options['--mode'] !== 'fast' && options['--mode'] !== 'full') {
    console.error(`invalid l3 mode: ${options['--mode']} (expected fast or full)`)
    return 2
  }
  try {
    const model = readLiveModelEnv(process.env)
    const result = await runL3Live({
      mode: options['--mode'],
      casesDir: options['--cases'],
      fixturesDir: options['--fixtures'],
      capsetDir: options['--capset'],
      runId: options['--run-id'],
      model,
    })
    console.log(result.report)
    console.log(`live L3 evidence: ${result.evidenceDir}`)
    return result.gatePassed ? 0 : 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return error && error.code === 'invalid_run_id' ? 2 : 1
  }
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP_TEXT)
    return 0
  }
  const legacyFlag = argv.find((arg) => arg === '--fast' || arg === '--full' || arg === '--legacy-failure-dump')
  if (legacyFlag !== undefined) {
    console.error(`eval CLI: unsupported legacy flag ${legacyFlag}; v2-only commands: --lint | cases-v2 | harness | l3 | l3-recover`)
    return 2
  }
  if (argv[0] === 'l3') return runL3(argv)
  if (argv[0] === 'l3-recover') return runL3Recover(argv)
  if (argv[0] === 'cases-v2') return runCasesV2(argv)
  if (argv[0] === 'harness') return runHarness(argv)
  if (argv.includes('--lint')) return runLint(argv)
  console.error('eval CLI: unknown command or missing --lint')
  return 2
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly)
  main().then((code) => {
    process.exitCode = code
  })
