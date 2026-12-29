import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { startEvalRuntime } from '../adapters/d2-runtime.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const CAPSET_DIR = join(REPO_ROOT, 'tools', 'eval', 'selftest', 'fixtures', 'eval-harness-capset')

function runtimeOptions(dbPath) {
  return {
    capsetDir: CAPSET_DIR,
    databasePath: dbPath,
    backendBaseUrl: 'http://127.0.0.1:9',
    model: { baseUrl: 'http://127.0.0.1:9', apiKey: 'eval-adapter-test-key', modelId: 'eval-adapter-test' },
    writeToolsMode: 'on',
    scopePolicy: 'off',
    host: '127.0.0.1',
    port: 0,
  }
}

test('D2 adapter starts real in-process runtime, exposes only narrow frozen readings and closes idempotently', async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'lodestar-eval-d2-adapter-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const runtime = await startEvalRuntime(runtimeOptions(join(sandbox, 'runtime.db')))
  try {
    assert.deepEqual(Object.keys(runtime).sort(), ['baseUrl', 'close', 'dispatchingOperations', 'port'])
    assert.equal(Object.isFrozen(runtime), true)
    assert.match(runtime.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(runtime.baseUrl, `http://127.0.0.1:${runtime.port}`)
    assert.ok(Number.isInteger(runtime.port) && runtime.port > 0)
    const reading = runtime.dispatchingOperations('eval-actor', 'run_not_found')
    assert.equal(Object.isFrozen(reading), true)
    assert.deepEqual(reading, [])
    assert.equal('store' in runtime || 'composed' in runtime || 'secret' in runtime || 'proof' in runtime, false)
    const firstClose = runtime.close()
    const secondClose = runtime.close()
    assert.equal(firstClose, secondClose, 'close must be idempotent')
    await firstClose
    assert.throws(() => runtime.dispatchingOperations('eval-actor', 'run_not_found'), /in-process runtime is closed/)
  } finally {
    await runtime.close().catch(() => undefined)
  }
})

test('D2 adapter prepares a real v3 lifecycle database and serves governed HTTP with identity headers only', async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'lodestar-eval-d2-governed-'))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const dbPath = join(sandbox, 'runtime.db')
  const runtime = await startEvalRuntime(runtimeOptions(dbPath))
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = db.prepare('PRAGMA user_version').get()
      assert.equal(row.user_version, 3)
    } finally {
      db.close()
    }
    const response = await fetch(`${runtime.baseUrl}/conversations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lodestar-user': 'v1;id=eval-actor;u=Eval%20Actor',
        authorization: 'Bearer eval-backend-token',
      },
      body: JSON.stringify({ title: 'd2 adapter governed smoke' }),
    })
    const body = await response.json()
    assert.ok(response.status >= 200 && response.status < 300, `HTTP ${response.status} ${JSON.stringify(body)}`)
    assert.equal(typeof body.conversationId, 'string')
  } finally {
    await runtime.close().catch(() => undefined)
  }
})

test('D2 adapter rejects invalid options without exposing internals', async () => {
  await assert.rejects(startEvalRuntime(null), /options are required/)
  await assert.rejects(startEvalRuntime({ ...runtimeOptions('unused.db'), capsetDir: '' }), /non-empty capsetDir/)
  await assert.rejects(startEvalRuntime({ ...runtimeOptions('unused.db'), host: '0.0.0.0' }), /loopback|127\.0\.0\.1|::1|localhost/)
})
