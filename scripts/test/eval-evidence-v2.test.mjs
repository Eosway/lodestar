import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_MAX_EVIDENCE_FILE_BYTES,
  EVIDENCE_V2_SCHEMA_VERSION,
  EvidenceLimitError,
  EvidencePathError,
  OFFLINE_EVIDENCE_ROOT_RELATIVE,
  computePromptDigestFromRequest,
  computeRuntimeDigest,
  createEvidenceRunDirectory,
  createEvidenceRunWriter,
  resolveOfflineEvidenceRoot,
  sanitizeEvidenceValue,
  sanitizeModelRequestEvidence,
} from '../lib/eval-evidence-v2.mjs'
import { computeCapsetDigest, sha256Hex } from '../lib/eval-evidence.mjs'
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const HAS_DIST =
  existsSync(join(REPO_ROOT, 'apps', 'server', 'dist', 'index.js')) &&
  existsSync(join(REPO_ROOT, 'packages', 'lodestar-runtime', 'dist', 'index.js')) &&
  existsSync(join(REPO_ROOT, 'packages', 'lodestar-runtime', 'dist', 'node', 'index.js'))
const DIST_SKIP = HAS_DIST ? false : 'apps/server and lodestar-runtime dist are not built'
const ALLOWED_ROOT = resolve(REPO_ROOT, OFFLINE_EVIDENCE_ROOT_RELATIVE)
const CANARY = 'CANARY-evidence-secret-7f3a'
const HIDDEN_CANARY = 'HIDDEN-reasoning-chain-9b1c'

function makeScratchRoot(t) {
  mkdirSync(ALLOWED_ROOT, { recursive: true })
  const scratch = mkdtempSync(join(ALLOWED_ROOT, 'test-evidence-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  return scratch
}

test('evidence root allowlist only accepts the offline temporary area', () => {
  const allowed = resolveOfflineEvidenceRoot(OFFLINE_EVIDENCE_ROOT_RELATIVE, { cwd: REPO_ROOT })
  assert.equal(allowed, ALLOWED_ROOT)
  const nested = resolveOfflineEvidenceRoot(`${OFFLINE_EVIDENCE_ROOT_RELATIVE}/nested/run`, { cwd: REPO_ROOT })
  assert.ok(nested.startsWith(`${ALLOWED_ROOT}\\`) || nested.startsWith(`${ALLOWED_ROOT}/`))

  for (const bad of [
    '.local/evidence/v41-natural',
    '.local/evidence',
    'evals',
    '.',
    'C:\\Windows\\Temp',
    `${OFFLINE_EVIDENCE_ROOT_RELATIVE}/../escape`,
    `${OFFLINE_EVIDENCE_ROOT_RELATIVE}/../../outside`,
  ]) {
    assert.throws(
      () => resolveOfflineEvidenceRoot(bad, { cwd: REPO_ROOT }),
      (error) => error instanceof EvidencePathError && error.code === 'root_outside_allowlist',
      `expected root rejection for ${bad}`
    )
  }
  for (const bad of ['', '   ', null, undefined, 42]) {
    assert.throws(
      () => resolveOfflineEvidenceRoot(bad, { cwd: REPO_ROOT }),
      (error) => error instanceof EvidencePathError && error.code === 'root_required'
    )
  }
})

test('model request evidence is allowlist-projected and removes credentials and hidden reasoning', () => {
  const body = {
    model: 'scripted-model',
    stream: true,
    store: false,
    max_output_tokens: 1024,
    headers: { authorization: 'Bearer header-secret', cookie: 'sid=header-cookie' },
    authorization: 'Bearer top-secret',
    api_key: 'sk-abcdefghijklmnop',
    input: [
      { role: 'system', content: 'System prompt stays' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: `Visible text with ${CANARY} and Authorization: Bearer visible-token-123` },
          { type: 'reasoning', text: HIDDEN_CANARY },
          { type: 'thinking', summary: HIDDEN_CANARY },
        ],
      },
      { type: 'function_call', call_id: 'call_1', name: 'device.add', arguments: '{"sn":"SN-7"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"error":0}' },
      { type: 'reasoning', encrypted_content: HIDDEN_CANARY },
    ],
    tools: [
      {
        type: 'function',
        name: 'device.add',
        description: `Add device ${CANARY}`,
        parameters: { type: 'object', properties: { api_key: { type: 'string' }, sn: { type: 'string' } } },
      },
    ],
  }
  const out = sanitizeModelRequestEvidence(body, { secrets: [CANARY] })
  const text = JSON.stringify(out)
  assert.ok(out.model === 'scripted-model' && out.stream === true && out.store === false && out.max_output_tokens === 1024)
  assert.ok(text.includes('System prompt stays'))
  assert.ok(text.includes('Visible text with [REDACTED]'))
  assert.match(text, /authorization=\[REDACTED\]/i)
  assert.ok(text.includes('"name":"device.add"') && text.includes('"call_id":"call_1"'))
  assert.ok(!text.includes(CANARY) && !text.includes(HIDDEN_CANARY) && !text.includes('header-secret') && !text.includes('visible-token-123'))
  assert.ok(
    !text.includes('sk-abcdefghijklmnop') &&
      !text.includes('"api_key"') &&
      !text.includes('"headers"') &&
      !text.includes('"authorization"') &&
      !text.includes('"cookie"')
  )
  assert.ok(!text.includes('"reasoning"') && !text.includes('"thinking"') && !text.includes('encrypted_content'))
  assert.ok(out.messages.some((item) => item.type === 'function_call' && item.name === 'device.add'))
  assert.ok(out.messages.some((item) => item.type === 'function_call_output' && item.call_id === 'call_1'))
  assert.equal(out.tools.length, 1)
  assert.deepEqual(out.tools[0].parameters, { type: 'object', properties: { sn: { type: 'string' } } })
})

test('generic evidence sanitizer drops forbidden keys, hidden blocks, and circular references', () => {
  const source = {
    visible: `keep ${CANARY}`,
    headers: { authorization: 'Bearer raw-secret', 'x-lodestar-user': 'v1;id=actor' },
    cookie: 'sid=raw-cookie',
    reasoning_content: HIDDEN_CANARY,
    nested: {
      api_key: 'raw-api-key',
      keep: 1,
      content: [
        { type: 'reasoning', text: HIDDEN_CANARY },
        { type: 'output_text', text: 'visible part' },
      ],
    },
  }
  source.self = source
  const out = sanitizeEvidenceValue(source, { secrets: [CANARY] })
  const text = JSON.stringify(out)
  assert.equal(out.visible, 'keep [REDACTED]')
  assert.deepEqual(out.nested, { keep: 1, content: [{ type: 'output_text', text: 'visible part' }] })
  assert.equal(out.self, '[Circular]')
  for (const forbidden of ['headers', 'cookie', 'reasoning_content', 'api_key', 'raw-secret', 'raw-cookie', 'raw-api-key', HIDDEN_CANARY, CANARY]) {
    assert.ok(!text.includes(forbidden), `unexpected ${forbidden} in sanitized evidence`)
  }
})

test('evidence writer sanitizes before writing, rejects duplicates, bad paths, and explicit size limits', (t) => {
  const scratch = makeScratchRoot(t)
  const writer = createEvidenceRunWriter({ root: scratch, cwd: REPO_ROOT, label: 'writer', maxFileBytes: 4000, maxRunBytes: 8000, secrets: [CANARY] })
  assert.equal(writer.root, scratch)
  const written = writer.write('raw.json', {
    headers: { authorization: 'Bearer header-secret', cookie: 'sid=header-cookie' },
    cookie: 'sid=raw-cookie',
    reasoning_content: HIDDEN_CANARY,
    api_key: 'sk-abcdefghijklmnop',
    visible: `keep ${CANARY}`,
    nested: { thinking: HIDDEN_CANARY, keep: 1 },
  })
  const savedText = readFileSync(written.file, 'utf8')
  const saved = JSON.parse(savedText)
  assert.deepEqual(saved, { visible: 'keep [REDACTED]', nested: { keep: 1 } })
  for (const forbidden of ['header-secret', 'header-cookie', 'raw-cookie', HIDDEN_CANARY, 'sk-abcdefghijklmnop', CANARY, 'reasoning_content', 'api_key']) {
    assert.ok(!savedText.includes(forbidden), `unexpected ${forbidden} on disk`)
  }
  assert.equal(writer.files.length, 1)
  assert.equal(writer.files[0].relative, 'raw.json')
  assert.equal(written.bytes, Buffer.byteLength(savedText, 'utf8'))
  assert.equal(writer.totalBytes, written.bytes)

  const totalBefore = writer.totalBytes
  assert.throws(
    () => writer.write('raw.json', { overwrite: true }),
    (error) => error && error.code === 'EEXIST'
  )
  assert.equal(writer.files.length, 1)
  assert.equal(writer.totalBytes, totalBefore)

  for (const badName of ['../escape.json', 'a/../../b.json', 'a\\b.json', '/absolute.json', '', 'a//b.json', '.hidden.json']) {
    assert.throws(
      () => writer.write(badName, { x: 1 }),
      (error) => error instanceof EvidencePathError && error.code === 'invalid_relative_path',
      `expected invalid_relative_path for ${JSON.stringify(badName)}`
    )
  }
  assert.deepEqual(readdirSync(writer.dir), ['raw.json'])

  const small = createEvidenceRunWriter({ root: scratch, cwd: REPO_ROOT, maxFileBytes: 16, maxRunBytes: 100 })
  assert.throws(
    () => small.write('big.json', { big: 'x'.repeat(100) }),
    (error) => error instanceof EvidenceLimitError && error.code === 'file_too_large'
  )
  assert.deepEqual(readdirSync(small.dir), [])
  assert.equal(small.totalBytes, 0)

  const bounded = createEvidenceRunWriter({ root: scratch, cwd: REPO_ROOT, maxFileBytes: 300, maxRunBytes: 120 })
  bounded.write('first.json', { n: 1 })
  const bytesAfterFirst = bounded.totalBytes
  assert.throws(
    () => bounded.write('second.json', { data: 'y'.repeat(120) }),
    (error) => error instanceof EvidenceLimitError && error.code === 'run_too_large'
  )
  assert.equal(bounded.totalBytes, bytesAfterFirst)
  assert.equal(bounded.files.length, 1)
  assert.equal(existsSync(join(bounded.dir, 'second.json')), false)

  assert.throws(
    () => createEvidenceRunWriter({ root: scratch, cwd: REPO_ROOT, maxFileBytes: 0 }),
    (error) => error instanceof EvidenceLimitError && error.code === 'invalid_limit'
  )
  assert.ok(DEFAULT_MAX_EVIDENCE_FILE_BYTES > 0)
})

test('concurrent evidence run directories are unique and never reuse an existing directory', (t) => {
  const scratch = makeScratchRoot(t)
  const allocations = Array.from({ length: 16 }, () => createEvidenceRunDirectory(scratch, { cwd: REPO_ROOT, label: 'same' }))
  assert.equal(new Set(allocations.map((item) => item.runId)).size, 16)
  assert.equal(new Set(allocations.map((item) => item.dir)).size, 16)
  for (const allocation of allocations) assert.ok(existsSync(allocation.dir))
  assert.equal(readdirSync(scratch).length, 16)
  const writerA = createEvidenceRunWriter({ root: scratch, cwd: REPO_ROOT, label: 'same' })
  const writerB = createEvidenceRunWriter({ root: scratch, cwd: REPO_ROOT, label: 'same' })
  assert.notEqual(writerA.runId, writerB.runId)
  assert.notEqual(writerA.dir, writerB.dir)
  assert.throws(
    () => createEvidenceRunDirectory('.local/evidence/hack', { cwd: REPO_ROOT }),
    (error) => error.code === 'root_outside_allowlist'
  )
})

test('runtime and prompt metadata digests reflect real dist and system prompt content', { skip: DIST_SKIP }, (t) => {
  const runtimeSha = computeRuntimeDigest({ cwd: REPO_ROOT })
  assert.match(runtimeSha, /^[0-9a-f]{64}$/)
  assert.notEqual(runtimeSha, sha256Hex(''))
  assert.equal(runtimeSha, computeRuntimeDigest({ cwd: REPO_ROOT, root: 'apps/server/dist' }))

  const scratch = makeScratchRoot(t)
  const dist = join(scratch, 'dist')
  mkdirSync(dist)
  writeFileSync(join(dist, 'a.js'), 'console.log(1)\n')
  const first = computeRuntimeDigest({ cwd: scratch, root: 'dist' })
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.notEqual(first, runtimeSha)
  assert.equal(first, computeRuntimeDigest({ cwd: scratch, root: 'dist' }))
  writeFileSync(join(dist, 'a.js'), 'console.log(2)\n')
  assert.notEqual(computeRuntimeDigest({ cwd: scratch, root: 'dist' }), first)
  assert.throws(() => computeRuntimeDigest({ cwd: scratch, root: 'missing-dist' }), /runtime dist directory not found/)

  const stringPrompt = computePromptDigestFromRequest({ input: [{ role: 'system', content: 'You are Lodestar.' }] })
  assert.equal(stringPrompt.promptText, 'You are Lodestar.')
  assert.equal(stringPrompt.promptSha, sha256Hex('You are Lodestar.'))
  const partsPrompt = computePromptDigestFromRequest({
    messages: [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'A' },
          { type: 'text', text: 'B' },
        ],
      },
    ],
  })
  assert.equal(partsPrompt.promptText, 'AB')
  assert.equal(partsPrompt.promptSha, sha256Hex('AB'))
  assert.deepEqual(computePromptDigestFromRequest({ input: [{ role: 'user', content: 'no system' }] }), { promptText: null, promptSha: null })
  assert.deepEqual(computePromptDigestFromRequest(undefined), { promptText: null, promptSha: null })
})

test('offline scenario evidence contains allowlisted exchanges, redacted canary, and complete manifest metadata', { skip: DIST_SKIP }, async (t) => {
  const H = await import('../lib/eval-harness.mjs')
  const scratch = makeScratchRoot(t)
  const base = H.createOfflineMatrix().find((item) => item.id === 'l1-lifecycle-missing-input-approval-verify')
  assert.ok(base)
  const scenario = structuredClone(base)
  delete scenario.expectPass
  delete scenario.expectedFailures
  scenario.evidenceSecrets = [CANARY]
  scenario.input = `${scenario.input} ${CANARY}`

  const execution = await H.runOfflineScenario(scenario, { evidenceRoot: scratch })
  assert.equal(execution.verdict?.passed, true, `expected PASS lifecycle, failures=${JSON.stringify(execution.verdict?.failures)}`)
  assert.ok(execution.evidence)
  assert.deepEqual(execution.evidence.files, ['manifest.json', 'model-exchanges.json', 'trajectory.json', 'verdict.json', 'state.json'])
  assert.ok(execution.evidence.dir.startsWith(`${scratch}${join('\\')}`) || execution.evidence.dir.startsWith(`${scratch}/`))

  const manifest = JSON.parse(readFileSync(join(execution.evidence.dir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.schemaVersion, EVIDENCE_V2_SCHEMA_VERSION)
  assert.deepEqual(manifest.meta.scenario, { id: 'l1-lifecycle-missing-input-approval-verify', layer: 'L1', description: scenario.description })
  assert.equal(manifest.meta.harnessSchemaVersion, H.HARNESS_SCHEMA_VERSION)
  assert.equal(manifest.meta.fixtureSchemaVersion, 2)
  assert.equal(manifest.meta.judgeSchemaVersion, 2)
  assert.equal(manifest.meta.evidenceSchemaVersion, 1)
  assert.equal(manifest.meta.fixtureId, H.EVAL_CAPSET_FIXTURE_ID)
  assert.deepEqual(manifest.meta.clock, { now: H.DEFAULT_EVAL_CLOCK, stepMs: 1000 })
  assert.equal(manifest.meta.runtimeSha, computeRuntimeDigest({ cwd: REPO_ROOT }))
  assert.notEqual(manifest.meta.runtimeSha, sha256Hex(''))
  assert.equal(manifest.meta.capsetDigest, computeCapsetDigest(H.DEFAULT_HARNESS_CAPSET_DIR))
  assert.match(manifest.meta.promptSha, /^[0-9a-f]{64}$/)
  assert.equal(manifest.meta.capset.name, 'eval-harness-device')

  const exchanges = JSON.parse(readFileSync(join(execution.evidence.dir, 'model-exchanges.json'), 'utf8'))
  assert.ok(Array.isArray(exchanges.exchanges) && exchanges.exchanges.length >= 2)
  const requestKeys = new Set(['model', 'messages', 'tools', 'stream', 'store', 'max_output_tokens'])
  const responseKeys = new Set(['content', 'tool_calls', 'finish_reason', 'usage'])
  for (const exchange of exchanges.exchanges) {
    for (const key of Object.keys(exchange.request)) assert.ok(requestKeys.has(key), `unexpected request evidence key ${key}`)
    for (const key of Object.keys(exchange.response)) assert.ok(responseKeys.has(key), `unexpected response evidence key ${key}`)
  }
  assert.ok(
    exchanges.exchanges.some(
      (exchange) => Array.isArray(exchange.response.tool_calls) && exchange.response.tool_calls.some((call) => call.name === 'device.add')
    )
  )

  const files = Object.fromEntries(execution.evidence.files.map((name) => [name, readFileSync(join(execution.evidence.dir, name), 'utf8')]))
  const allText = Object.values(files).join('\n')
  for (const secret of [CANARY, 'eval-local-model-key', 'eval-local-backend-token', 'eval-local-confirmation-secret']) {
    assert.ok(!allText.includes(secret), `unexpected secret in evidence files: ${secret}`)
  }
  assert.ok(allText.includes('[REDACTED]'))
  for (const forbidden of ['authorization', 'cookie', 'reasoning_content', 'encrypted_content']) {
    assert.ok(!allText.toLowerCase().includes(forbidden), `unexpected forbidden evidence field ${forbidden}`)
  }
  const trajectory = JSON.parse(files['trajectory.json'])
  assert.equal(trajectory.trajectory.turns.length, 1)
  assert.equal(trajectory.trajectory.turns[0].transport.requests.filter((request) => request.method === 'POST' && request.path === '/device/add').length, 1)
  assert.equal(trajectory.trajectory.turns[0].transport.approvalBoundaries[0].beforeRequestIndex, 0)
  const verdict = JSON.parse(files['verdict.json'])
  assert.equal(verdict.verdict.passed, true)
})
