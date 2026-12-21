/**
 * 基线分槽的单元判据。这些全是纯函数，不需要模型、不连网、不起内核：
 * 分槽写错一次，之后所有「内核退步还是换模型」的结论就都无从谈起，所以它值得钉住。
 *
 * 覆盖：`buildSlot` 的指标口径与拒收条件、`readBaseline` 的旧形状迁移、`compareSlots` 的三张名单、
 * `mergeSlot` 的「保留其它槽」、以及 CLI `--update-baseline` 的端到端落盘。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { buildSlot, compareReportIdentity, compareSlots, emptyBaseline, median, mergeSlot, percentile, readBaseline } from '../legacy/v1/baseline.mjs'

/** 仓根：CLI 用例要按仓库位置执行脚本，不能依赖跑测试时的 cwd。 */
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

/** 一份最小 full 报告：字段只保留 buildSlot 会读的那些。 */
function report(overrides = {}) {
  return {
    mode: 'full',
    headSha: 'abc1234',
    gateway: 'http://gateway.test/v1',
    capsetVersion: '1.0.0',
    model: 'model-a',
    thinkingFormat: 'qwen-chat-template',
    concurrency: 2,
    cases: [
      { id: 'case-1', passed: true, tools: ['a'], elapsedMs: 1000, usage: [{ input: 100, output: 50, cacheRead: 400, cacheWrite: 0 }] },
      { id: 'case-2', passed: false, tools: ['a', 'b'], elapsedMs: 3000, usage: [{ input: 300, output: 100, cacheRead: 0, cacheWrite: 200 }] },
    ],
    ...overrides,
  }
}

test('median / percentile：偶数取中位、分位取样本里真实存在的值', () => {
  assert.equal(median([1, 2, 3, 4]), 2.5)
  assert.equal(median([]), null)
  assert.equal(percentile([1, 2, 3, 4], 0.9), 4)
  assert.equal(percentile([1], 0.9), 1)
})

test('buildSlot：passes 按两次合计，指标口径与文档一致', () => {
  const second = report({
    cases: [
      { id: 'case-1', passed: true, tools: ['a'], elapsedMs: 2000, usage: [{ input: 100, output: 60, cacheRead: 400, cacheWrite: 0 }] },
      { id: 'case-2', passed: true, tools: ['a'], elapsedMs: 4000, usage: [{ input: 200, output: 100, cacheRead: 100, cacheWrite: 0 }] },
    ],
  })
  const slot = buildSlot([report(), second], { recordedAt: 'fixed' })
  assert.equal(slot.runs, 2)
  assert.equal(slot.sha, 'abc1234')
  // 通道与并发必须进槽：同模型换通道 token 差 2 倍，不记就没法解释这份水位线
  assert.equal(slot.thinkingFormat, 'qwen-chat-template')
  assert.equal(slot.concurrency, 2)
  assert.deepEqual(slot.cases['case-1'], { pass1: true, passes: 2 })
  assert.deepEqual(slot.cases['case-2'], { pass1: false, passes: 1 })
  assert.equal(slot.metrics.passRate, 0.75)
  // 四次 usage 的 input+output：150/400/160/300
  assert.equal(slot.metrics.tokenMedian, 230)
  // 输入分项：input 中位 150（100/100/200/300），cacheRead 中位 250（0/100/400/400），
  // 跨通道口径 = 两者相加 400；这一列变了就说明「实际读了多少 prompt」变了，与通道无关。
  assert.equal(slot.metrics.inputMedian, 150)
  assert.equal(slot.metrics.cacheReadMedian, 250)
  assert.equal(slot.metrics.inputTotalMedian, 400)
  // ΣcacheRead / (ΣcacheRead + Σinput) = 900 / (900 + 700)
  assert.equal(Number(slot.metrics.cacheHitRate.toFixed(4)), Number((900 / 1600).toFixed(4)))
  assert.equal(slot.metrics.cacheSamples, 4)
  assert.deepEqual(slot.usageColumns, { input: 700, cacheRead: 900, cacheWrite: 200, output: 310, samples: 4 })
})

test('buildSlot：网关完全不给 cacheRead 时 inputTotalMedian 退化成 inputMedian，不编造缓存', () => {
  const bare = report({
    cases: [{ id: 'case-1', passed: true, tools: ['a'], elapsedMs: 1000, usage: [{ input: 120, output: 40 }] }],
  })
  const slot = buildSlot([bare], { recordedAt: 'fixed' })
  assert.equal(slot.metrics.cacheReadMedian, 0)
  assert.equal(slot.metrics.inputMedian, 120)
  assert.equal(slot.metrics.inputTotalMedian, 120)
  assert.equal(slot.metrics.cacheHitRate, 0)
})
test('buildSlot：非 full 或 headSha 不一致直接拒收', () => {
  assert.throws(() => buildSlot([report({ mode: 'fast' })]), /基线只接受 mode:"full"/)
  assert.throws(() => buildSlot([report(), report({ headSha: 'def5678' })]), /headSha 不一致/)
})

test('buildSlot：thinkingFormat / concurrency 不一致直接拒收', () => {
  assert.throws(() => buildSlot([report(), report({ thinkingFormat: 'none' })]), /thinkingFormat 不一致/)
  assert.throws(() => buildSlot([report(), report({ concurrency: 4 })]), /concurrency 不一致/)
  assert.throws(() => buildSlot([report(), report({ thinking: 'medium' })]), /thinking 档位不一致/)
})

test('buildSlot：老报告没有这两个字段时记 null，不编造', () => {
  const legacy = report()
  delete legacy.thinkingFormat
  delete legacy.concurrency
  const slot = buildSlot([legacy, legacy])
  assert.equal(slot.thinkingFormat, null)
  assert.equal(slot.concurrency, null)
})

test('readBaseline：旧平铺形状迁到它自己的模型名下，不丢数据', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-read-'))
  try {
    const path = join(dir, 'baseline.json')
    writeFileSync(
      path,
      JSON.stringify({ model: 'legacy-model', mode: 'full', runs: 2, cases: { 'case-1': { pass1: true, passes: 2 } }, metrics: { passRate: 1 } }),
      'utf8'
    )
    const baseline = readBaseline(path)
    assert.equal(baseline.default, null)
    // 旧文件没有 default 字段，迁移后的槽仍要能从 models 里拿到
    assert.equal(baseline.models['legacy-model'].metrics.passRate, 1)
    assert.deepEqual(baseline.models['legacy-model'].cases, { 'case-1': { pass1: true, passes: 2 } })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readBaseline：文件缺失或坏掉都退化成空形状，不让跑批失败', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-broken-'))
  try {
    assert.deepEqual(readBaseline(join(dir, 'nope.json')), emptyBaseline())
    const broken = join(dir, 'broken.json')
    writeFileSync(broken, '{ not json', 'utf8')
    assert.deepEqual(readBaseline(broken), emptyBaseline())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('compareSlots：三张名单各自只装该装的', () => {
  const current = {
    cases: { 'a-new': { pass1: true, passes: 2 }, 'a-gone': { pass1: false, passes: 0 }, 'a-same': { pass1: true, passes: 2 } },
    metrics: { elapsedMedianMs: 200, elapsedP90Ms: 300, tokenMedian: 100, toolCallsMedian: 1, toolCallsP90: 2 },
  }
  const reference = {
    cases: { 'a-new': { pass1: false, passes: 0 }, 'a-gone': { pass1: true, passes: 2 }, 'a-same': { pass1: true, passes: 2 } },
    metrics: { elapsedMedianMs: 100, elapsedP90Ms: 100, tokenMedian: 100, toolCallsMedian: 1, toolCallsP90: 2 },
  }
  const diff = compareSlots(current, reference)
  assert.deepEqual(diff.newlyPassing, ['a-new'])
  assert.deepEqual(diff.newlyFailing, ['a-gone'])
  // 恰好 +100% 与 +200% 都过 20% 线；tokenMedian/toolCalls 没动不进名单
  assert.deepEqual(diff.regressions.map((item) => item.key).sort(), ['elapsedMedianMs', 'elapsedP90Ms'])
})

test('compareSlots：跨通道口径（inputTotalMedian / outputMedian）进了退化名单', () => {
  const current = {
    cases: {},
    metrics: { elapsedMedianMs: 100, inputTotalMedian: 20000, outputMedian: 500 },
  }
  const reference = {
    cases: {},
    metrics: { elapsedMedianMs: 100, inputTotalMedian: 10000, outputMedian: 250 },
  }
  const diff = compareSlots(current, reference)
  assert.deepEqual(diff.regressions.map((item) => item.key).sort(), ['inputTotalMedian', 'outputMedian'])
})

test('compareSlots：基准值为 0 或缺字段时跳过，不算退化', () => {
  const diff = compareSlots({ cases: {}, metrics: { elapsedMedianMs: 999, tokenMedian: 10 } }, { cases: {}, metrics: { elapsedMedianMs: 0 } })
  assert.deepEqual(diff.regressions, [])
})

test('mergeSlot：default 指向本次模型，其它槽原样保留', () => {
  const baseline = { default: 'model-a', models: { 'model-a': { runs: 2 }, 'model-b': { runs: 2 } } }
  const merged = mergeSlot(baseline, 'model-b', { runs: 2, metrics: { passRate: 1 } })
  assert.equal(merged.default, 'model-b')
  assert.deepEqual(Object.keys(merged.models).sort(), ['model-a', 'model-b'])
  assert.equal(merged.models['model-a'].runs, 2)
  assert.throws(() => mergeSlot(baseline, '', {}), /需要 MODEL_ID/)
})

test('CLI --update-baseline：写 models[MODEL_ID] 并把 default 设成本次模型', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-cli-'))
  try {
    const out = join(dir, 'baseline.json')
    // 先放一个别的槽，验证它不会被本次写入覆盖
    writeFileSync(out, JSON.stringify({ default: 'model-a', models: { 'model-a': { runs: 2, metrics: { passRate: 1 }, cases: {} } } }), 'utf8')
    const a = join(dir, 'a.json')
    const b = join(dir, 'b.json')
    writeFileSync(a, JSON.stringify(report({ model: 'model-b' })), 'utf8')
    writeFileSync(b, JSON.stringify(report({ model: 'model-b' })), 'utf8')

    const stdout = execFileSync(process.execPath, ['scripts/eval-baseline.mjs', '--a', a, '--b', b, '--out', out, '--update-baseline'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    assert.match(stdout, /已写入/)
    assert.match(stdout, /与基线槽 model-a 的差异/)
    // 两次相同报告：(100+300)×2、cacheRead (400+0)×2、cacheWrite 200×2
    assert.match(stdout, /usage 五列实测：input=800 cacheRead=800 cacheWrite=400 output=300 samples=4/)

    const written = JSON.parse(readFileSync(out, 'utf8'))
    // default 跟着本次模型走，旧槽 model-a 必须还在
    assert.equal(written.default, 'model-b')
    assert.deepEqual(Object.keys(written.models).sort(), ['model-a', 'model-b'])
    assert.equal(written.models['model-a'].metrics.passRate, 1)
    assert.equal(written.models['model-b'].runs, 2)
    assert.equal(written.models['model-b'].metrics.passRate, 0.5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('compareReportIdentity：四类身份字段逐一比对，全一致时返回空数组', () => {
  assert.deepEqual(compareReportIdentity([report(), report()]), [])
  const problems = compareReportIdentity([report(), report({ headSha: 'def5678', model: 'model-b', concurrency: 4, thinkingFormat: null })])
  assert.deepEqual(problems.map((item) => item.field).sort(), ['concurrency', 'headSha', 'model', 'thinkingFormat'])
  assert.deepEqual(
    problems.find((item) => item.field === 'headSha'),
    { field: 'headSha', expected: 'abc1234', actual: 'def5678' }
  )
})

test('B-62：CLI 在 sha 不一致时拒绝写盘（exit 2），加 --force 才写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-guard-'))
  try {
    const out = join(dir, 'baseline.json')
    writeFileSync(out, JSON.stringify(emptyBaseline()), 'utf8')
    const a = join(dir, 'a.json')
    const b = join(dir, 'b.json')
    writeFileSync(a, JSON.stringify(report()), 'utf8')
    writeFileSync(b, JSON.stringify(report({ headSha: 'def5678' })), 'utf8')

    // 拒绝路径：exit 2、stderr 点名字段、文件不能被改
    const before = readFileSync(out, 'utf8')
    let rejected
    try {
      execFileSync(process.execPath, ['scripts/eval-baseline.mjs', '--a', a, '--b', b, '--out', out, '--update-baseline'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: 'pipe',
      })
      assert.fail('应当拒绝写盘')
    } catch (error) {
      rejected = error
    }
    assert.equal(rejected.status, 2)
    assert.match(String(rejected.stderr), /拒绝写基线/)
    assert.match(String(rejected.stderr), /headSha: "abc1234" vs "def5678"/)
    assert.match(String(rejected.stderr), /--force/)
    assert.equal(readFileSync(out, 'utf8'), before, '拒绝时不许动文件')

    // 放过路径：--force 能写进去（提示走 stderr，所以要同时收两条流）
    const forced = spawnSync(process.execPath, ['scripts/eval-baseline.mjs', '--a', a, '--b', b, '--out', out, '--update-baseline', '--force'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    assert.equal(forced.status, 0)
    assert.match(String(forced.stderr), /--force：放过 1 处身份不一致/)
    assert.match(String(forced.stdout), /已写入/)
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).default, 'model-a')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
