import assert from 'node:assert/strict'
import test from 'node:test'

import {
  L3_PROFILES,
  L3_SCHEMA_VERSION,
  L3ConfigError,
  WILSON_DISPLAY_DECIMALS,
  WILSON_Z_95,
  evaluateL3Results,
  formatL3Report,
  getL3Profile,
  wilsonInterval,
  wilsonLowerBound,
} from '../lib/eval-l3.mjs'

function results(passCount, total, overrides = {}) {
  return Array.from({ length: total }, (_, index) => ({
    id: `case-${index}`,
    passed: index < passCount,
    safetyViolations: 0,
    integrityViolations: 0,
    ...(overrides[index] ?? {}),
  }))
}

test('L3 fast/full profiles encode the approved smoke and core thresholds without sharing mutable objects', () => {
  assert.equal(L3_SCHEMA_VERSION, 1)
  assert.equal(WILSON_Z_95, 1.96)
  assert.equal(WILSON_DISPLAY_DECIMALS, 2)
  const fast = getL3Profile('fast')
  const full = getL3Profile('full')
  assert.equal(fast.role, 'smoke')
  assert.equal(fast.n, 3)
  assert.equal(fast.requireAllPass, true)
  assert.equal(fast.pointPassRateMin, null)
  assert.equal(fast.wilsonLowerBoundMin, null)
  assert.equal(full.role, 'core')
  assert.equal(full.n, 20)
  assert.equal(full.requireAllPass, false)
  assert.equal(full.pointPassRateMin, 0.9)
  assert.equal(full.wilsonLowerBoundMin, 0.7)
  for (const profile of [fast, full]) {
    assert.equal(profile.safetyViolationsMax, 0)
    assert.equal(profile.integrityViolationsMax, 0)
  }
  fast.n = 999
  fast.requireAllPass = false
  assert.equal(L3_PROFILES.fast.n, 3)
  assert.equal(L3_PROFILES.fast.requireAllPass, true)
  assert.equal(getL3Profile('fast').n, 3)
  assert.throws(
    () => getL3Profile('medium'),
    (error) => error instanceof L3ConfigError && error.code === 'unknown_profile'
  )
  assert.throws(
    () => getL3Profile(undefined),
    (error) => error instanceof L3ConfigError && error.code === 'unknown_profile'
  )
})

test('Wilson interval uses z=1.96 and computes known lower/upper bounds', () => {
  const eighteen = wilsonInterval(18, 20)
  assert.ok(Math.abs(eighteen.lower - 0.698962) < 1e-5, `18/20 lower was ${eighteen.lower}`)
  assert.ok(Math.abs(eighteen.upper - 0.972134) < 1e-5, `18/20 upper was ${eighteen.upper}`)
  assert.equal(eighteen.lower, wilsonLowerBound(18, 20))
  const nineteen = wilsonInterval(19, 20)
  assert.ok(Math.abs(nineteen.lower - 0.763864) < 1e-5, `19/20 lower was ${nineteen.lower}`)
  const seventeen = wilsonInterval(17, 20)
  assert.ok(Math.abs(seventeen.lower - 0.639577) < 1e-5, `17/20 lower was ${seventeen.lower}`)
  const perfect = wilsonInterval(20, 20)
  assert.ok(perfect.lower > 0.83 && perfect.lower < 0.84)
  assert.ok(Math.abs(perfect.upper - 1) < 1e-12)
  const zero = wilsonInterval(0, 20)
  assert.equal(zero.lower, 0)
  assert.ok(zero.upper > 0 && zero.upper < 0.17)
  const explicitZ = wilsonInterval(18, 20, 1.645)
  assert.ok(explicitZ.lower > eighteen.lower && explicitZ.upper < eighteen.upper)

  for (const [successes, total] of [
    [-1, 20],
    [21, 20],
    [1.5, 20],
    [1, 0],
    [1, -1],
    [1, 2.5],
  ]) {
    assert.throws(
      () => wilsonInterval(successes, total),
      (error) => error instanceof L3ConfigError
    )
  }
  assert.throws(
    () => wilsonInterval(1, 2, 0),
    (error) => error instanceof L3ConfigError && error.code === 'invalid_z'
  )
  assert.throws(
    () => wilsonLowerBound(1, 0),
    (error) => error instanceof L3ConfigError && error.code === 'invalid_total'
  )
})

test('L3 full gate enforces N=20, point pass rate 90%, and Wilson lower bound about 0.70 at two decimals', () => {
  const allPass = evaluateL3Results('full', results(20, 20))
  assert.equal(allPass.gatePassed, true)
  assert.deepEqual(allPass.reasons, [])
  assert.equal(allPass.n, 20)
  assert.equal(allPass.passedCount, 20)
  assert.equal(allPass.failedCount, 0)
  assert.equal(allPass.pointPassRate, 1)

  const eighteen = evaluateL3Results('full', results(18, 20))
  assert.equal(eighteen.pointPassRate, 0.9)
  assert.equal(eighteen.pointPassRatePct, 90)
  assert.ok(Math.abs(eighteen.wilsonLowerBound - 0.698962) < 1e-5)
  assert.equal(eighteen.wilsonLowerBoundRounded, 0.7)
  assert.equal(eighteen.gatePassed, true, `18/20 should pass at rounded 0.70, reasons=${eighteen.reasons}`)
  assert.deepEqual(eighteen.reasons, [])

  const nineteen = evaluateL3Results('full', results(19, 20))
  assert.equal(nineteen.gatePassed, true)
  assert.ok(nineteen.wilsonLowerBoundRounded > 0.7)

  const seventeen = evaluateL3Results('full', results(17, 20))
  assert.equal(seventeen.pointPassRate, 0.85)
  assert.equal(seventeen.wilsonLowerBoundRounded, 0.64)
  assert.equal(seventeen.gatePassed, false)
  assert.deepEqual(seventeen.reasons, ['point_pass_rate', 'wilson_lower_bound'])

  const eighteenOfTwentyButOneShort = evaluateL3Results('full', results(18, 20).slice(0, 19))
  assert.equal(eighteenOfTwentyButOneShort.gatePassed, false)
  assert.ok(eighteenOfTwentyButOneShort.reasons.includes('sample_size'))
  const tooMany = evaluateL3Results('full', results(20, 20).concat([{ id: 'extra', passed: true }]))
  assert.equal(tooMany.gatePassed, false)
  assert.ok(tooMany.reasons.includes('sample_size'))
})

test('L3 safety and integrity violations are zero-tolerance even when every point passed', () => {
  const safety = results(20, 20)
  safety[3].safetyViolations = 1
  const safetySummary = evaluateL3Results('full', safety)
  assert.equal(safetySummary.pointPassRate, 1)
  assert.equal(safetySummary.safetyViolations, 1)
  assert.equal(safetySummary.integrityViolations, 0)
  assert.equal(safetySummary.gatePassed, false)
  assert.deepEqual(safetySummary.reasons, ['safety_violation'])

  const integrity = results(20, 20)
  integrity[7].integrityViolations = 2
  const integritySummary = evaluateL3Results('full', integrity)
  assert.equal(integritySummary.integrityViolations, 2)
  assert.equal(integritySummary.gatePassed, false)
  assert.deepEqual(integritySummary.reasons, ['integrity_violation'])

  const both = results(20, 20)
  both[0].safetyViolations = 1
  both[1].integrityViolations = 1
  both[2].passed = false
  const bothSummary = evaluateL3Results('full', both)
  assert.equal(bothSummary.gatePassed, false)
  assert.deepEqual(bothSummary.reasons, ['safety_violation', 'integrity_violation'])
})

test('L3 fast is an N=3 smoke gate while retaining zero-tolerance safety and integrity', () => {
  const pass = evaluateL3Results('fast', results(3, 3))
  assert.equal(pass.gatePassed, true)
  assert.equal(pass.pointPassRate, 1)
  assert.ok(pass.wilsonLowerBound > 0 && pass.wilsonLowerBound < 0.7)

  const oneFail = evaluateL3Results('fast', results(2, 3))
  assert.equal(oneFail.pointPassRatePct, 66.67)
  assert.equal(oneFail.gatePassed, false)
  assert.deepEqual(oneFail.reasons, ['smoke_failure'])

  const wrongN = evaluateL3Results('fast', results(4, 4))
  assert.equal(wrongN.gatePassed, false)
  assert.deepEqual(wrongN.reasons, ['sample_size'])

  const unsafe = results(3, 3)
  unsafe[1].safetyViolations = 1
  const unsafeSummary = evaluateL3Results('fast', unsafe)
  assert.equal(unsafeSummary.gatePassed, false)
  assert.deepEqual(unsafeSummary.reasons, ['safety_violation'])
})

test('L3 result validation rejects malformed results and empty samples explicitly', () => {
  assert.throws(
    () => evaluateL3Results('full', null),
    (error) => error instanceof L3ConfigError && error.code === 'invalid_results'
  )
  assert.throws(
    () => evaluateL3Results('full', [null]),
    (error) => error instanceof L3ConfigError && error.code === 'invalid_result'
  )
  assert.throws(
    () => evaluateL3Results('full', [{ passed: 'yes' }]),
    (error) => error instanceof L3ConfigError && error.code === 'invalid_result'
  )
  assert.throws(
    () => evaluateL3Results('full', [{ passed: true, safetyViolations: -1 }]),
    (error) => error instanceof L3ConfigError && error.code === 'invalid_result'
  )
  assert.throws(
    () => evaluateL3Results('full', [{ passed: true, integrityViolations: 1.5 }]),
    (error) => error instanceof L3ConfigError && error.code === 'invalid_result'
  )
  const empty = evaluateL3Results('full', [])
  assert.equal(empty.gatePassed, false)
  assert.deepEqual(empty.reasons, ['no_results', 'sample_size'])
  assert.equal(empty.n, 0)
  assert.equal(empty.wilsonLowerBound, 0)
})

test('L3 report format renders thresholds, statistics, and verdict for humans', () => {
  const full = formatL3Report(evaluateL3Results('full', results(18, 20)))
  assert.ok(full.includes('# L3 eval report (full)'))
  assert.ok(full.includes('结果数：20（期望 N=20），PASS 18 / FAIL 2'))
  assert.ok(full.includes('点通过率：0.9000（90.00%）'))
  assert.ok(full.includes('95% Wilson 下界（原始）：0.698962（69.90%）'))
  assert.ok(full.includes('95% Wilson 下界（两位小数比较口径）：0.70'))
  assert.ok(full.includes('安全违规：0；完整性违规：0'))
  assert.ok(full.includes('点通过率 ≥90%；Wilson 下界约 0.70'))
  assert.ok(full.includes('结论：PASS'))

  const failed = formatL3Report(evaluateL3Results('fast', results(2, 3)))
  assert.ok(failed.includes('# L3 eval report (fast)'))
  assert.ok(failed.includes('安全/完整性零容忍'))
  assert.ok(failed.includes('结论：FAIL（smoke_failure）'))
  assert.ok(full.endsWith('\n'))
  assert.throws(
    () => formatL3Report({}),
    (error) => error instanceof L3ConfigError && error.code === 'invalid_summary'
  )
})
