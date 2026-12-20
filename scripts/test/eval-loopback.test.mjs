import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { isFetchBlockedPort } from '../lib/eval-loopback.mjs'
import { createStub } from '../lib/eval-stub.mjs'
import { createStatefulStub } from '../lib/eval-stub-v2.mjs'
import { freePort } from '../lib/eval-runner.mjs'

const SCRIPTS_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURE_V2 = fileURLToPath(new URL('./fixtures/eval-case-v2/device-natural/routes.json', import.meta.url))
const UNSAFE_ZERO_LISTEN = new RegExp('\\.listen\\s*\\(\\s*0\\b')

function auditTargets() {
  const targets = []
  for (const name of readdirSync(SCRIPTS_ROOT)) {
    if (name.startsWith('eval') && name.endsWith('.mjs')) targets.push(join(name))
  }
  for (const dir of ['lib', 'test']) {
    for (const name of readdirSync(join(SCRIPTS_ROOT, dir))) {
      if (!name.startsWith('eval-') || !name.endsWith('.mjs')) continue
      if (dir === 'test' && name === 'eval-loopback.test.mjs') continue
      targets.push(join(dir, name))
    }
  }
  return targets
}

test('eval toolchain sources never bind a fetch-unsafe zero port directly', () => {
  const offenders = []
  for (const relative of auditTargets()) {
    const lines = readFileSync(join(SCRIPTS_ROOT, relative), 'utf8').split(/\r?\n/)
    lines.forEach((line, index) => {
      if (UNSAFE_ZERO_LISTEN.test(line)) offenders.push(`${relative}:${index + 1}`)
    })
  }
  assert.deepEqual(offenders, [], `use eval-loopback safe listeners instead of direct zero-port listen: ${offenders.join(', ')}`)
})

test('freePort and both stub implementations bind only fetch-safe loopback ports', async (t) => {
  for (let index = 0; index < 5; index += 1) {
    const port = await freePort()
    assert.equal(isFetchBlockedPort(port), false)
  }

  const v1 = createStub([])
  t.after(async () => {
    await v1.close()
  })
  await v1.ready
  assert.equal(isFetchBlockedPort(Number(new URL(v1.url).port)), false)

  const document = JSON.parse(readFileSync(FIXTURE_V2, 'utf8'))
  const v2 = createStatefulStub(document)
  t.after(async () => {
    await v2.close()
  })
  await v2.ready
  assert.equal(isFetchBlockedPort(Number(new URL(v2.url).port)), false)
})
