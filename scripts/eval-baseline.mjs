/**
 * 把两次 `--full` 报告压成基线槽位，并按模型分槽写进 `evals/baseline.json`。
 *
 * 为什么要按模型分槽：基线是「这一版内核在这套用例上的水位」。换了模型，水位就该另记一格——
 * 把 Qwen 的数覆盖到 deepseek 的格子里，等于把换模型前的对照数据删掉，之后再也说不清
 * 「是内核退步还是换了个更弱的模型」。
 *
 * 文件形状：
 * ```json
 * { "default": "<modelId>", "models": { "<modelId>": { sha, gateway, capsetVersion, thinkingFormat, concurrency, recordedAt, mode, runs, cases, metrics, usageColumns } } }
 * ```
 * - `default`：比较时默认拿它做基准；`--update-baseline` 会把本次跑出来的模型设为 default（其它槽保留）。
 * - `--baseline <modelId>`：临时指定比对目标，不改文件。
 *
 * 指标口径（写进报告，避免下次改代码时靠猜）：
 * - `pass1`：第一次跑是否通过；`passes`：两次里通过几次（0/1/2）。
 * - `passRate`：两次合计（passed / total）。
 * - `toolCalls*` / `elapsed*`：两次跑的全部 case 一起取分位（同一 case 跑两次算两个样本）。
 * - `tokenMedian`：每个 run 的 `usage.input + usage.output` 中位数（只算新算的 token，不含 cacheRead）。
 * - `inputTotalMedian`：`inputMedian + cacheReadMedian`。跨通道唯一能对齐的输入口径——
 *   `/responses` 只把未命中部分算进 `input`，命中部分单列 `cacheRead`；`chat/completions` 整段都算 `input`。
 * - `cacheReadMedian`：每个 run 的 `usage.cacheRead` 中位数（网关不回该字段时为 0）。
 * - `cacheHitRate`：`ΣcacheRead / (ΣcacheRead + Σinput)`；网关不回该字段时为 `null`。
 * - `cacheSamples`：带 usage 的 run 数。
 * - `usageColumns`：input / cacheRead / cacheWrite / output / samples 五个原始和。
 *   为什么要单列原始和：不同网关回不同的缓存字段（本仓实测 `qwen-chat-template` 通道 `cacheRead` 恒 0），
 *   只有 `output` 在同模型不同通道之间真可比，`tokenMedian` 会被缓存口径带偏。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 指标退化到「> 20%」才算回归：真机跑批的噪声本来就有这个量级，再严就是在数抖动。 */
const REGRESSION_RATIO = 0.2

export function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
}

/** 最近秩分位：样本少的时候比插值更诚实（不会给出样本里不存在的数）。 */
export function percentile(values, ratio) {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const rank = Math.ceil(ratio * sorted.length)
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]
}

function tokenSums(report) {
  const tokens = []
  const inputs = []
  const outputs = []
  const cacheReads = []
  let cacheRead = 0
  let input = 0
  let cacheWrite = 0
  let output = 0
  let samples = 0
  for (const testCase of report.cases ?? []) {
    for (const usage of testCase.usage ?? []) {
      samples += 1
      input += usage.input ?? 0
      cacheRead += usage.cacheRead ?? 0
      cacheWrite += usage.cacheWrite ?? 0
      output += usage.output ?? 0
      tokens.push((usage.input ?? 0) + (usage.output ?? 0))
      inputs.push(usage.input ?? 0)
      outputs.push(usage.output ?? 0)
      cacheReads.push(usage.cacheRead ?? 0)
    }
  }
  return { tokens, inputs, outputs, cacheReads, cacheRead, input, cacheWrite, output, samples }
}

/**
 * 两次报告的身份指纹对不上时，列出对不上的字段（空数组 = 对得上）。
 *
 * 为什么要单列成函数：`buildSlot` 里那几处 `throw` 是「口径校验」，它们报错的形式是异常；
 * 但写盘前需要一次「能不能写」的判断——要能给出可读的字段名，还要能被 `--force` 放过（债 B-62）。
 */
export function compareReportIdentity(reports) {
  const [first, ...rest] = reports
  const problems = []
  for (const field of ['headSha', 'model', 'concurrency', 'thinkingFormat']) {
    for (const report of rest) {
      const expected = first[field] ?? null
      const actual = report[field] ?? null
      if (actual !== expected) problems.push({ field, expected, actual })
    }
  }
  return problems
}

/** 两次报告 → 一个模型槽位。`allowMismatch` 只给 `--force` 用：放过身份指纹不一致，指标口径校验仍然要做。 */
export function buildSlot(reports, { recordedAt = new Date().toISOString(), comparability = null, allowMismatch = false } = {}) {
  const [first] = reports
  for (const report of reports) {
    if ((report.mode ?? '') !== 'full') throw new Error(`基线只接受 mode:"full" 的报告，实际 ${report.mode}`)
    if (!allowMismatch && (report.headSha ?? first.headSha) !== first.headSha) throw new Error('两次报告的 headSha 不一致，不是同一版代码')
    // 思考通道/并发数不同就不是同一条水位线：混着取指标，之后谁也说不清比较的是什么。
    if (!allowMismatch && (report.thinkingFormat ?? null) !== (first.thinkingFormat ?? null)) {
      throw new Error(`两次报告的 thinkingFormat 不一致（${first.thinkingFormat} vs ${report.thinkingFormat}），基线槽只能记一种通道`)
    }
    if (!allowMismatch && (report.concurrency ?? null) !== (first.concurrency ?? null)) {
      throw new Error(`两次报告的 concurrency 不一致（${first.concurrency} vs ${report.concurrency}），取分位前必须先对齐并发`)
    }
    if ((report.thinking ?? null) !== (first.thinking ?? null)) {
      throw new Error(`两次报告的 thinking 档位不一致（${first.thinking} vs ${report.thinking}），基线槽只能记一种档位`)
    }
  }

  const ids = [...new Set(reports.flatMap((report) => (report.cases ?? []).map((testCase) => testCase.id)))].sort()
  const cases = {}
  for (const id of ids) {
    const pass1 = (first.cases ?? []).find((testCase) => testCase.id === id)?.passed ?? false
    const passes = reports.filter((report) => (report.cases ?? []).find((testCase) => testCase.id === id)?.passed === true).length
    cases[id] = { pass1, passes }
  }

  const counts = reports.map((report) => {
    const total = (report.cases ?? []).length
    const passed = (report.cases ?? []).filter((testCase) => testCase.passed).length
    return { total, passed }
  })
  const total = counts.reduce((sum, item) => sum + item.total, 0)
  const passed = counts.reduce((sum, item) => sum + item.passed, 0)

  const toolCalls = reports.flatMap((report) => (report.cases ?? []).map((testCase) => (testCase.tools ?? []).length))
  const elapsed = reports.flatMap((report) => (report.cases ?? []).map((testCase) => testCase.elapsedMs ?? 0))
  const sums = reports.map(tokenSums)
  const tokens = sums.flatMap((item) => item.tokens)
  // input / output 分项中位：跨通道比 token 只能看 output；input 里含「未命中缓存的整段 prompt」，
  // 回 cacheRead 的通道 input 小、不回的那家 input 大，混在一起比就是拿两个口径的数比大小。
  const inputTokens = sums.flatMap((item) => item.inputs)
  const outputTokens = sums.flatMap((item) => item.outputs)
  const cacheReadTokens = sums.flatMap((item) => item.cacheReads)
  const cacheRead = sums.reduce((sum, item) => sum + item.cacheRead, 0)
  const inputSum = sums.reduce((sum, item) => sum + item.input, 0)
  const cacheSamples = sums.reduce((sum, item) => sum + item.samples, 0)
  const cacheWriteSum = sums.reduce((sum, item) => sum + item.cacheWrite, 0)
  const outputSum = sums.reduce((sum, item) => sum + item.output, 0)

  const inputMedian = median(inputTokens)
  const cacheReadMedian = median(cacheReadTokens)

  return {
    sha: first.headSha ?? null,
    gateway: first.gateway ?? null,
    capsetVersion: first.capsetVersion ?? null,
    thinkingFormat: first.thinkingFormat ?? null,
    // 档位与通道分开记：通道决定「能不能关」，档位决定「关还是开哪一档」，两者都能改变 output 量级。
    thinking: first.thinking ?? null,
    concurrency: first.concurrency ?? null,
    recordedAt,
    mode: 'full',
    runs: reports.length,
    cases,
    metrics: {
      passRate: total === 0 ? 0 : passed / total,
      toolCallsMedian: median(toolCalls),
      toolCallsP90: percentile(toolCalls, 0.9),
      elapsedMedianMs: median(elapsed),
      elapsedP90Ms: percentile(elapsed, 0.9),
      tokenMedian: median(tokens),
      inputMedian,
      outputMedian: median(outputTokens),
      cacheReadMedian,
      // 中位相加（不是逐样本求和后取中位）：两项同源同量级，相加即可读成「这一轮模型实际读了多少 prompt」。
      inputTotalMedian: inputMedian === null || cacheReadMedian === null ? null : inputMedian + cacheReadMedian,
      cacheHitRate: cacheRead + inputSum === 0 ? null : cacheRead / (cacheRead + inputSum),
      cacheSamples,
    },
    // output 单记：网关有的回 cacheRead、有的不回（本仓实测两种通道都见过），
    // 只有 output 这一列在同模型不同通道之间是真可比的。
    usageColumns: { input: inputSum, cacheRead, cacheWrite: cacheWriteSum, output: outputSum, samples: cacheSamples },
    // 一句话说清「这个槽的数字能和谁比」：缺了它，两个槽的 token 差 16 倍会被读成「模型变贵了」。
    comparability: comparability ?? null,
  }
}

/** 空文件形状；`default: null` 表示还没有任何槽。 */
export function emptyBaseline() {
  return { default: null, models: {} }
}

/** 读现有基线；文件不存在或读不动都返回空形状（不因为「没有基线」而让跑批失败）。 */
export function readBaseline(path) {
  if (!existsSync(path)) return emptyBaseline()
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return emptyBaseline()
    const models = typeof parsed.models === 'object' && parsed.models !== null ? parsed.models : {}
    // 兼容改造前的「单模型平铺」形状：平铺的那份数据迁到它自己的模型名下，绝不丢。
    if (models[parsed.default] === undefined && typeof parsed.metrics === 'object' && parsed.metrics !== null) {
      const legacyModel = parsed.model
      if (typeof legacyModel === 'string' && legacyModel.length > 0) {
        const { default: _default, models: _models, model: _model, ...rest } = parsed
        models[legacyModel] = rest
      }
    }
    return { default: parsed.default ?? null, models }
  } catch {
    return emptyBaseline()
  }
}

/**
 * 比对「本次结果」与某个槽位：三张名单——新通过、新失败、指标退化 >20%。
 *
 * 为什么要分三张而不是一个总分：总分只告诉你「变了」，这三张告诉你「哪条变了、往哪个方向变」。
 * 新通过同样要报——它可能说明用例变松了，比新失败更值得警惕。
 */
export function compareSlots(current, reference) {
  const ids = [...new Set([...Object.keys(current.cases ?? {}), ...Object.keys(reference.cases ?? {})])].sort()
  const newlyPassing = ids.filter((id) => current.cases?.[id]?.passes > 0 && (reference.cases?.[id]?.passes ?? 0) === 0)
  const newlyFailing = ids.filter((id) => (current.cases?.[id]?.passes ?? 0) === 0 && reference.cases?.[id]?.passes > 0)
  const regressions = []
  // inputTotalMedian / outputMedian 进对比名单：跨通道看这两个，tokenMedian 会被 cacheRead 口径带偏。
  for (const key of ['elapsedMedianMs', 'elapsedP90Ms', 'tokenMedian', 'inputTotalMedian', 'outputMedian', 'toolCallsMedian', 'toolCallsP90']) {
    const before = reference.metrics?.[key]
    const after = current.metrics?.[key]
    if (typeof before !== 'number' || typeof after !== 'number' || before === 0) continue
    const delta = (after - before) / before
    if (delta > REGRESSION_RATIO) regressions.push({ key, before, after, delta })
  }
  return { newlyPassing, newlyFailing, regressions }
}

/** `--update-baseline`：把本次槽位写进文件，并把 default 设为本次模型；其它槽原样保留。 */
export function mergeSlot(baseline, modelId, slot) {
  if (typeof modelId !== 'string' || modelId.length === 0) throw new Error('写入基线需要 MODEL_ID')
  return { ...baseline, default: modelId, models: { ...baseline.models, [modelId]: slot } }
}

function readFlag(argv, name) {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  const value = argv[index + 1]
  return value === undefined || value.startsWith('--') ? undefined : value
}

/**
 * 用法：
 * - `node scripts/eval-baseline.mjs --a <run1.json> --b <run2.json> [--baseline <modelId>] [--print]`
 *   只算不写，打印与基准槽的差异（`--print` 打印完整槽位 JSON）。
 * - `node scripts/eval-baseline.mjs --a <run1> --b <run2> --update-baseline [--out evals/baseline.json]`
 *   写进 `models[MODEL_ID]` 并把 default 设成本次模型。
 *   写盘前比对两份报告的 headSha / model / concurrency / thinkingFormat，不一致直接拒绝（exit 2）；
 *   `--force` 显式放过（债 B-62）。
 *
 * 模型 id 取报告里的 `model` 字段（`--model` 可覆盖），与 env 脱钩：报告才是「这次到底用了哪个模型」的证据。
 */
export function main(argv = process.argv.slice(2)) {
  const a = readFlag(argv, '--a')
  const b = readFlag(argv, '--b')
  const out = readFlag(argv, '--out') ?? 'evals/baseline.json'
  const compareWith = readFlag(argv, '--baseline')
  const modelOverride = readFlag(argv, '--model')
  const comparability = readFlag(argv, '--comparability')
  const update = argv.includes('--update-baseline')
  const print = argv.includes('--print')
  const force = argv.includes('--force')

  if (a === undefined || b === undefined) {
    console.error(
      '用法：node scripts/eval-baseline.mjs --a <run1.json> --b <run2.json> [--update-baseline] [--out evals/baseline.json] [--baseline <modelId>] [--model <modelId>] [--comparability <一句话>] [--print] [--force]'
    )
    return 2
  }

  const reports = [JSON.parse(readFileSync(a, 'utf8')), JSON.parse(readFileSync(b, 'utf8'))]
  const modelId = modelOverride ?? reports[0].model
  if (typeof modelId !== 'string' || modelId.length === 0) {
    console.error('报告里没有 model 字段，且没给 --model')
    return 2
  }

  // 写盘前先看两份报告是不是同一版代码/同一模型/同一口径（债 B-62）：
  // 混着写进去，之后再拿这份基线做回归判断，等于拿两根尺子做的测量结果互相比。
  const problems = compareReportIdentity(reports)
  if (problems.length > 0 && !force) {
    console.error('拒绝写基线：两份报告的身份不一致')
    for (const problem of problems) {
      console.error(`  ${problem.field}: ${JSON.stringify(problem.expected)} vs ${JSON.stringify(problem.actual)}`)
    }
    console.error('确实要混着写（例如手工拼接的报告），加 --force 显式放过。')
    return 2
  }
  if (problems.length > 0) {
    console.warn(`--force：放过 ${problems.length} 处身份不一致（${problems.map((item) => item.field).join(', ')}）`)
  }

  const slot = buildSlot(reports, { comparability, allowMismatch: force })
  const outPath = resolve(out)
  const baseline = readBaseline(outPath)
  const targetId = compareWith ?? baseline.default
  const reference = targetId === undefined || targetId === null ? undefined : baseline.models[targetId]

  const { metrics } = slot
  console.log(
    `模型 ${modelId}：passRate=${metrics.passRate.toFixed(2)} toolCallsMedian=${metrics.toolCallsMedian} P90=${metrics.toolCallsP90} elapsedMedian=${Math.round(metrics.elapsedMedianMs)}ms P90=${Math.round(metrics.elapsedP90Ms)}ms tokenMedian=${metrics.tokenMedian}（input=${metrics.inputMedian} + output=${metrics.outputMedian}）inputTotal=${metrics.inputTotalMedian}（+cacheRead ${metrics.cacheReadMedian}）cacheHitRate=${metrics.cacheHitRate === null ? 'null' : metrics.cacheHitRate.toFixed(3)} cacheSamples=${metrics.cacheSamples}`
  )
  console.log(
    `口径：thinkingFormat=${slot.thinkingFormat ?? 'null'} thinking=${slot.thinking ?? 'null'} concurrency=${slot.concurrency ?? 'null'} sha=${slot.sha ?? 'null'}`
  )
  if (slot.comparability !== null) console.log(`可比性：${slot.comparability}`)
  console.log(
    `usage 五列实测：input=${slot.usageColumns.input} cacheRead=${slot.usageColumns.cacheRead} cacheWrite=${slot.usageColumns.cacheWrite} output=${slot.usageColumns.output} samples=${slot.usageColumns.samples}`
  )

  if (reference !== undefined && targetId !== modelId) {
    const diff = compareSlots(slot, reference)
    console.log(`\n与基线槽 ${targetId} 的差异：`)
    console.log(`  新通过（${diff.newlyPassing.length}）：${diff.newlyPassing.length === 0 ? '无' : diff.newlyPassing.join(', ')}`)
    console.log(`  新失败（${diff.newlyFailing.length}）：${diff.newlyFailing.length === 0 ? '无' : diff.newlyFailing.join(', ')}`)
    console.log(
      `  指标退化 >20%（${diff.regressions.length}）：${
        diff.regressions.length === 0
          ? '无'
          : diff.regressions.map((item) => `${item.key} ${Math.round(item.before)}→${Math.round(item.after)}（+${Math.round(item.delta * 100)}%）`).join('；')
      }`
    )
  } else if (targetId === modelId) {
    console.log(`\n基线槽 ${targetId} 已被本次结果覆盖（同一模型重跑）。`)
  } else {
    console.log('\n当前文件里还没有基线槽，跳过对比。')
  }

  if (update) {
    const merged = mergeSlot(baseline, modelId, slot)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
    console.log(`\n已写入 ${outPath}：models["${modelId}"]，default=${merged.default}（现有槽：${Object.keys(merged.models).join(', ')}）`)
  }
  if (print) console.log(`\n${JSON.stringify(slot, null, 2)}`)
  return 0
}

// 只在被直接执行时跑主流程：被 import 时（测试里）不要读 argv。
const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  process.exitCode = main()
}
