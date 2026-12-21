import assert from 'node:assert/strict'
import test from 'node:test'

import {
  LEGACY_FAILURE_DUMP_ENV,
  LEGACY_FAILURE_DUMP_FLAG,
  hasLegacyFailureDumpFlag,
  isCiEnvironment,
  isLegacyFailureDumpEnabled,
} from '../legacy/v1/failure-dump-gate.mjs'

test('R1 legacy failure dump gate defaults disabled for missing and non-exact env values', () => {
  const invalidValues = [undefined, '', '0', 'false', 'FALSE', 'true', 'TRUE', 'yes', 'on', ' 1', '1 ', '01', '2', 'random']
  for (const value of invalidValues) {
    const env = value === undefined ? {} : { [LEGACY_FAILURE_DUMP_ENV]: value }
    for (const argvFlag of [undefined, false, 0, 1, 'true', LEGACY_FAILURE_DUMP_FLAG, {}]) {
      const result = isLegacyFailureDumpEnabled({ env, argvFlag })
      assert.deepEqual(result, { enabled: false, reason: 'default_disabled' }, `env=${String(value)} argvFlag=${String(argvFlag)}`)
    }
  }
  assert.equal(isLegacyFailureDumpEnabled().enabled, false)
  assert.equal(isLegacyFailureDumpEnabled({ env: null, argvFlag: null }).reason, 'default_disabled')
  assert.equal(isLegacyFailureDumpEnabled({ env: { [LEGACY_FAILURE_DUMP_ENV]: 1 } }).enabled, false)
})

test('R1 exact env=1 or boolean flag explicitly enables only in local mode', () => {
  assert.deepEqual(isLegacyFailureDumpEnabled({ env: { [LEGACY_FAILURE_DUMP_ENV]: '1' } }), { enabled: true, reason: 'local_explicit' })
  assert.deepEqual(isLegacyFailureDumpEnabled({ argvFlag: true }), { enabled: true, reason: 'local_explicit' })
  assert.deepEqual(isLegacyFailureDumpEnabled({ env: { [LEGACY_FAILURE_DUMP_ENV]: '1' }, argvFlag: true, isCI: false }), {
    enabled: true,
    reason: 'local_explicit',
  })
  assert.deepEqual(isLegacyFailureDumpEnabled({ env: { CI: 'true', [LEGACY_FAILURE_DUMP_ENV]: '1' }, argvFlag: false, isCI: false }), {
    enabled: false,
    reason: 'disabled_ci',
  })
})

test('R1 CI and vendor variables hard-disable even with exact env=1 and boolean flag', () => {
  const ciNames = [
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
  ]
  for (const name of ciNames) {
    for (const value of ['true', '1', 'yes', 'https://jenkins.example']) {
      const env = { [name]: value, [LEGACY_FAILURE_DUMP_ENV]: '1' }
      assert.equal(isCiEnvironment(env), true, `${name}=${value}`)
      assert.deepEqual(isLegacyFailureDumpEnabled({ env, argvFlag: true }), { enabled: false, reason: 'disabled_ci' }, `${name}=${value}`)
      assert.deepEqual(isLegacyFailureDumpEnabled({ env, argvFlag: true, isCI: true }), { enabled: false, reason: 'disabled_ci' })
    }
  }
  for (const name of ciNames) {
    for (const value of ['', '0', 'false']) {
      assert.equal(isCiEnvironment({ [name]: value }), false, `${name}=${JSON.stringify(value)}`)
    }
  }
  assert.deepEqual(isLegacyFailureDumpEnabled({ env: { [LEGACY_FAILURE_DUMP_ENV]: '1' }, argvFlag: true, isCI: true }), {
    enabled: false,
    reason: 'disabled_ci',
  })
})

test('R1 CLI flag is exact boolean token only, no arbitrary root or value syntax', () => {
  assert.equal(hasLegacyFailureDumpFlag([LEGACY_FAILURE_DUMP_FLAG]), true)
  assert.equal(hasLegacyFailureDumpFlag(['eval', '--fast', LEGACY_FAILURE_DUMP_FLAG, '--cases', 'x']), true)
  for (const argv of [
    [],
    ['--fast'],
    [`${LEGACY_FAILURE_DUMP_FLAG}=1`],
    [`${LEGACY_FAILURE_DUMP_FLAG}=false`],
    ['--failure-root', '/tmp'],
    ['--output', 'x'],
  ]) {
    assert.equal(hasLegacyFailureDumpFlag(argv), false, JSON.stringify(argv))
  }
  assert.equal(hasLegacyFailureDumpFlag(LEGACY_FAILURE_DUMP_FLAG), false)
})
