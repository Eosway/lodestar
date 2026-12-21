import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { isFetchBlockedPort } from '../runtime/loopback.mjs'
import { createStub } from '../legacy/v1/stub.mjs'
import { createStatefulStub } from '../runtime/stub-v2.mjs'
import { freePort } from '../legacy/v1/runner.mjs'

const EVAL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURE_V2 = fileURLToPath(new URL('./fixtures/eval-case-v2/device-natural/routes.json', import.meta.url))
const UNSAFE_ZERO_LISTEN = new RegExp('\\.listen\\s*\\(\\s*0\\b')

function auditTargets() {
  const targets = []
  const walk = (dir, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'fixtures') continue
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(dir, entry.name), relative)
      else if (entry.name.endsWith('.mjs')) targets.push(relative)
    }
  }
  walk(EVAL_ROOT)
  return targets
}

test('eval toolchain sources never bind a fetch-unsafe zero port directly', () => {
  const offenders = []
  for (const relative of auditTargets()) {
    const lines = readFileSync(join(EVAL_ROOT, relative), 'utf8').split(/\r?\n/)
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
