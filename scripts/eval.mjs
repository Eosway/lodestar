#!/usr/bin/env node
/* eslint-disable no-console -- 命令行工具：stdout 是产物，stderr 是错误流 */
/**
 * eval 套件的入口。本卡只做 `--lint`：**不读 capset、不连网、不需要任何密钥**。
 *
 * 为什么单独要一个 lint：用例是 JSON，写错一个键名不会让任何东西挂掉——`replyMustContains`
 * 拼成 `replyMustContains` 之外的样子，运行时只是「这条断言不存在」，于是**用例永远绿**。
 * 这是最难查的一类假绿：测试没红、覆盖率没掉、报告上有数字。所以这里对 `expect` 做**白名单**，
 * 不认识就报错，宁可吵。
 *
 * 错误一次全报（不 fail-fast）：一个目录里十个 case 各错一处时，逐个修要跑十遍。
 * 出口格式固定 `case <file>: <key>: <reason>`，方便直接 grep 与粘贴。
 */

import { readdirSync, readFileSync, statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

import { buildEvalReportPath, describeEnvironment, headSha, needsBuild, readCapsetVersion, runSuite, summarize } from './lib/eval-runner.mjs'
import { NATURAL_MISSING_ARGS_GATE, checkNaturalGateEnvironment, createEvidenceRunId, validateNaturalMissingArgsSpec } from './lib/eval-gate.mjs'
import { looksLikeFixtureDocument, validateFixtureV2 } from './lib/eval-fixture.mjs'
import { OFFLINE_EVIDENCE_ROOT_RELATIVE } from './lib/eval-evidence-v2.mjs'
import { getL3Profile } from './lib/eval-l3.mjs'
import { runSuiteV2, summarizeCaseMetas, validateCaseV2Document } from './lib/eval-case-v2.mjs'
import { readLiveModelEnv, recoverL3Summary, runL3Live } from './lib/eval-l3-live.mjs'

/** `group` 是对照组的维度：A 基础、B 上下文、C 写操作、D 异常、E 留出集。 */
export const CASE_GROUPS = ['A', 'B', 'C', 'D', 'E']

/** `expect` 只认这六个别名——拼错了必须报，这是本卡的主要价值。 */
export const EXPECT_KEYS = ['toolsMustCall', 'toolsMustNotCall', 'replyMustContain', 'replyMustNotContain', 'status', 'runsInTurn', 'routeHits']

export const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled']

/**
 * 顶层与 turn 的白名单。为什么不放行未知键：`actions` 写在 case 顶层而不是 `turns[]` 里时，
 * 跑批器根本不读它——那一轮会挂到审计超时，看着像「模型卡住」，实则是用例写错位置。
 * 这类错在 JSON 里完全合法，只有白名单能在跑之前抓住它。
 */
export const CASE_KEYS = ['id', 'group', 'holdout', 'turns', 'expect', 'timeoutMs', 'approvalWaitMs', 'gate', 'naturalMissingArgs']
export const TURN_KEYS = ['input', 'actions']

/** `actions[].on` 触发点：批准/驳回待批，或给 input wait 补齐参数。 */
export const ACTION_TRIGGERS = ['pendingApproval', 'pendingInput']
export const ACTION_DECISIONS = ['approve', 'reject']

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 一个 case 的所有静态违规；返回数组，调用方负责拼成 `case <file>: <key>: <reason>`。 */
function checkCase(fileName, raw, seenIds) {
  const errors = []
  const add = (key, reason) => errors.push({ file: fileName, key, reason })

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    add('json', `不是合法 JSON（${describe(error)}）`)
    return errors
  }
  if (!isPlainObject(parsed)) {
    add('json', '顶层必须是对象')
    return errors
  }

  const expectedId = fileName.replace(/\.json$/, '')
  for (const key of Object.keys(parsed)) {
    if (CASE_KEYS.includes(key)) continue
    add(key, key === 'actions' ? '写在 case 顶层不会被读；审批动作属于 turns[] 里，请挪进对应的 turn' : `未知键（允许：${CASE_KEYS.join(', ')}）`)
  }

  if (typeof parsed.id !== 'string' || parsed.id.length === 0) {
    add('id', '必须是非空字符串')
  } else if (parsed.id !== expectedId) {
    add('id', `与文件名不一致：应为 ${JSON.stringify(expectedId)}，实际 ${JSON.stringify(parsed.id)}`)
  } else if (seenIds.has(parsed.id)) {
    add('id', `重复：${parsed.id} 已出现在 ${seenIds.get(parsed.id)}`)
  } else {
    seenIds.set(parsed.id, fileName)
  }

  if (!CASE_GROUPS.includes(parsed.group)) {
    add('group', `必须是 ${CASE_GROUPS.join('/')} 之一，实际 ${JSON.stringify(parsed.group)}`)
  }

  if (parsed.holdout !== undefined && typeof parsed.holdout !== 'boolean') {
    add('holdout', `必须是布尔，实际 ${JSON.stringify(parsed.holdout)}`)
  }

  if (parsed.gate !== undefined || parsed.naturalMissingArgs !== undefined) {
    for (const error of validateNaturalMissingArgsSpec(parsed)) add(error.key, error.reason)
  }

  if (!Array.isArray(parsed.turns) || parsed.turns.length === 0) {
    add('turns', '必须是非空数组')
  } else {
    parsed.turns.forEach((turn, index) => {
      if (!isPlainObject(turn)) {
        add(`turns[${index}]`, '必须是对象')
        return
      }
      if (typeof turn.input !== 'string' || turn.input.trim().length === 0) {
        add(`turns[${index}].input`, '必须是非空字符串')
      }
      for (const key of Object.keys(turn)) {
        if (!TURN_KEYS.includes(key)) add(`turns[${index}].${key}`, `未知键（允许：${TURN_KEYS.join(', ')}）`)
      }
      // 审批动作的形状校验：拼错一个键，跑批时那一轮会静默等到超时，
      // 表现成「模型太慢」而不是「用例写错了」——正是 lint 要挡的那类错。
      if (turn.actions !== undefined) {
        const path = `turns[${index}].actions`
        if (!Array.isArray(turn.actions)) {
          add(path, '必须是数组')
        } else if (turn.actions.length === 0) {
          add(path, '不能是空数组（要么不写，要么至少给一个待审批的裁决）')
        } else {
          turn.actions.forEach((action, actionIndex) => {
            const at = `${path}[${actionIndex}]`
            if (!isPlainObject(action)) {
              add(at, '必须是对象')
              return
            }
            if (!ACTION_TRIGGERS.includes(action.on)) {
              add(`${at}.on`, `必须是 ${ACTION_TRIGGERS.join('/')} 之一，实际 ${JSON.stringify(action.on)}`)
            } else if (action.on === 'pendingApproval') {
              for (const key of Object.keys(action)) {
                if (key !== 'on' && key !== 'decision') add(`${at}.${key}`, 'pendingApproval 只允许 on / decision')
              }
              if (!ACTION_DECISIONS.includes(action.decision)) {
                add(`${at}.decision`, `必须是 ${ACTION_DECISIONS.join('/')} 之一，实际 ${JSON.stringify(action.decision)}`)
              }
            } else {
              for (const key of Object.keys(action)) {
                if (key !== 'on' && key !== 'values') add(`${at}.${key}`, 'pendingInput 只允许 on / values')
              }
              if (!isPlainObject(action.values)) {
                add(`${at}.values`, '必须是对象（N3 补参的 values）')
              }
            }
          })
        }
      }
    })
  }

  if (!isPlainObject(parsed.expect)) {
    add('expect', '必须是对象')
  } else {
    for (const key of Object.keys(parsed.expect)) {
      if (!EXPECT_KEYS.includes(key)) {
        add(`expect.${key}`, `未知断言键（允许：${EXPECT_KEYS.join(', ')}）`)
      }
    }
    const expect = parsed.expect
    for (const key of ['toolsMustCall', 'toolsMustNotCall', 'replyMustContain', 'replyMustNotContain']) {
      if (expect[key] !== undefined && !isStringArray(expect[key])) {
        add(`expect.${key}`, '必须是字符串数组')
      }
    }
    if (expect.status !== undefined && !TERMINAL_STATUSES.includes(expect.status)) {
      add('expect.status', `必须是 ${TERMINAL_STATUSES.join('/')} 之一，实际 ${JSON.stringify(expect.status)}`)
    }
    if (expect.runsInTurn !== undefined && !isPositiveInteger(expect.runsInTurn)) {
      add('expect.runsInTurn', `必须是正整数，实际 ${JSON.stringify(expect.runsInTurn)}`)
    }
    // 夹具命中断言：`{mustHit: [{method, pathContains}], mustNotHit: [...]}`，判最后一轮的 stub 命中。
    if (expect.routeHits !== undefined) {
      const hits = expect.routeHits
      if (!isPlainObject(hits)) add('expect.routeHits', '必须是对象')
      else {
        for (const key of Object.keys(hits)) {
          if (key !== 'mustHit' && key !== 'mustNotHit') add(`expect.routeHits.${key}`, '只允许 mustHit / mustNotHit')
        }
        for (const key of ['mustHit', 'mustNotHit']) {
          if (hits[key] === undefined) continue
          if (!Array.isArray(hits[key])) {
            add(`expect.routeHits.${key}`, '必须是数组')
            continue
          }
          hits[key].forEach((item, index) => {
            const label = `expect.routeHits.${key}[${index}]`
            if (!isPlainObject(item)) {
              add(label, '必须是对象')
              return
            }
            if (typeof item.pathContains !== 'string' || item.pathContains.length === 0) add(`${label}.pathContains`, '必须是非空字符串')
            if (item.method !== undefined && typeof item.method !== 'string') add(`${label}.method`, '必须是字符串')
          })
        }
      }
    }
  }

  if (parsed.actions !== undefined) {
    if (!Array.isArray(parsed.actions)) {
      add('actions', '必须是数组')
    } else {
      parsed.actions.forEach((action, index) => {
        if (!isPlainObject(action)) {
          add(`actions[${index}]`, '必须是对象')
          return
        }
        if (!ACTION_TRIGGERS.includes(action.on)) {
          add(`actions[${index}].on`, `必须是 ${ACTION_TRIGGERS.join('/')} 之一，实际 ${JSON.stringify(action.on)}`)
        } else if (action.on === 'pendingApproval') {
          for (const key of Object.keys(action)) {
            if (key !== 'on' && key !== 'decision') add(`actions[${index}].${key}`, 'pendingApproval 只允许 on / decision')
          }
          if (!ACTION_DECISIONS.includes(action.decision)) {
            add(`actions[${index}].decision`, `必须是 ${ACTION_DECISIONS.join('/')} 之一，实际 ${JSON.stringify(action.decision)}`)
          }
        } else {
          for (const key of Object.keys(action)) {
            if (key !== 'on' && key !== 'values') add(`actions[${index}].${key}`, 'pendingInput 只允许 on / values')
          }
          if (!isPlainObject(action.values)) add(`actions[${index}].values`, '必须是对象（N3 补参的 values）')
        }
      })
    }
  }

  return errors
}

/** 校验一份 routes 文件；返回 `{ errors, routeCount }`。 */
function checkRoutesFile(routesPath, label, add) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(routesPath, 'utf8'))
  } catch (error) {
    add('fixtures', `routes.json 不是合法 JSON（${describe(error)}）：${routesPath}`)
    return { errors: [], routeCount: 0, v1Routes: 0, v2Routes: 0, resources: 0, resourceRecords: 0 }
  }

  if (looksLikeFixtureDocument(parsed)) {
    // 带 schemaVersion 的文档只按 v2 校验：v1 的 times/support/wildcard 在 v2 里都是硬错误，不能退回旧规则。
    const validated = validateFixtureV2(parsed)
    for (const issue of validated.issues) {
      const key = issue.path === '$' ? 'fixture' : issue.path.startsWith('$.') ? issue.path.slice(2) : issue.path
      add(`${label}${key}`, issue.message)
    }
    const routeCount = Array.isArray(parsed.routes) ? parsed.routes.length : 0
    const resources = isPlainObject(parsed.resources) ? Object.keys(parsed.resources).length : 0
    const resourceRecords = isPlainObject(parsed.resources)
      ? Object.values(parsed.resources).reduce((total, list) => total + (Array.isArray(list) ? list.length : 0), 0)
      : 0
    return { routeCount, v1Routes: 0, v2Routes: routeCount, resources, resourceRecords }
  }

  const routes = Array.isArray(parsed) ? parsed : parsed?.routes
  if (!Array.isArray(routes)) {
    add('fixtures', 'routes.json 顶层必须是数组或 { routes: [...] }')
    return { errors: [], routeCount: 0, v1Routes: 0, v2Routes: 0, resources: 0, resourceRecords: 0 }
  }

  routes.forEach((route, index) => {
    const key = `${label}routes[${index}]`
    if (!isPlainObject(route)) {
      add(key, '必须是对象')
      return
    }
    if (typeof route.path !== 'string' || !route.path.startsWith('/')) {
      add(`${key}.path`, `必须以 / 开头，实际 ${JSON.stringify(route.path)}`)
    }
    if (!isPositiveInteger(route.times)) {
      add(`${key}.times`, `必须是正整数，实际 ${JSON.stringify(route.times)}`)
    }
    if (typeof route.method !== 'string' || route.method.trim().length === 0) {
      add(`${key}.method`, '必须是非空字符串')
    }
    // `query` 只允许声明「参数 → 期望值」的字符串映射：子集匹配靠它，写成数组或嵌套对象就没法比。
    if (route.query !== undefined) {
      if (!isPlainObject(route.query)) add(`${key}.query`, '必须是对象')
      else {
        for (const [name, value] of Object.entries(route.query)) {
          if (typeof value !== 'string' && typeof value !== 'number') add(`${key}.query.${name}`, `值必须是字符串或数字，实际 ${JSON.stringify(value)}`)
        }
      }
    }
    // 「空 query 匹配一切」必须显式写成 `wildcard: true`：
    // 沉默的兜底是最坏的一种夹具写法——它会吃掉本该 miss 的请求，让用例看着全绿。
    // 例外：`path` 里自己带了 `?a=b` 的整串路由不需要 `wildcard`，本来就只有一个请求能命中它。
    // 只对 GET 提这个要求：POST/DELETE 的参数在 body 或路径里，没有 query 可言。
    const isQueryMethod = String(route.method ?? '').toUpperCase() === 'GET'
    const hasInlineQuery = typeof route.path === 'string' && route.path.includes('?')
    const queryIsEmpty =
      isQueryMethod && !hasInlineQuery && (route.query === undefined || (isPlainObject(route.query) && Object.keys(route.query).length === 0))
    if (route.wildcard !== undefined && typeof route.wildcard !== 'boolean') add(`${key}.wildcard`, `必须是布尔值，实际 ${JSON.stringify(route.wildcard)}`)
    if (queryIsEmpty && route.wildcard !== true) add(`${key}.wildcard`, '空 query 的路由必须显式写 "wildcard": true（否则读不出是精确匹配空串还是匹配一切）')
    if (!queryIsEmpty && route.wildcard === true) add(`${key}.wildcard`, '只有空 query 的路由才允许 wildcard；带了具体参数就该靠参数区分')
    if (route.support !== undefined && typeof route.support !== 'boolean') add(`${key}.support`, `必须是布尔值，实际 ${JSON.stringify(route.support)}`)
    if (route.support === true && route.wildcard !== true) add(`${key}.support`, '支撑路由必须同时写 "wildcard": true')
    const status = route.response?.status
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      add(`${key}.response.status`, `必须是 100–599 的整数，实际 ${JSON.stringify(status)}`)
    }
  })

  return { routeCount: routes.length, v1Routes: routes.length, v2Routes: 0, resources: 0, resourceRecords: 0 }
}

/**
 * 夹具目录：两种布局都认。
 *
 * - **单份**：`<fixtures>/routes.json`（S4 期的形状，一 case 一份）。
 * - **按 case 分目录**：`<fixtures>/<caseId>/routes.json`（资产仓的形状——十条用例放一个目录里，
 *   每条自己的响应必须隔开，否则改一条会牵连另一条）。
 *
 * 按 case 布局下缺哪条 case 的夹具就报哪条：缺夹具的 case 会以空夹具跑，得到一堆 `fixture_missing`，
 * 那是**跑起来以后**才发现的浪费，lint 阶段就该拦。
 */
function checkFixtures(fixturesDir, targets = []) {
  const errors = []
  const add = (key, reason) => errors.push({ file: 'fixtures', key, reason })
  const emptyStats = { routeCount: 0, v1Routes: 0, v2Routes: 0, resources: 0, resourceRecords: 0, fixtureFiles: 0 }

  if (!existsSync(fixturesDir) || !statSync(fixturesDir).isDirectory()) {
    add('fixtures', `目录不存在：${fixturesDir}`)
    return { errors, ...emptyStats }
  }

  const routesPath = join(fixturesDir, 'routes.json')
  if (existsSync(routesPath)) {
    // checkRoutesFile 通过 add 回调把错误写进同一个 errors 数组，只回报 routeCount。
    const single = checkRoutesFile(routesPath, '', add)
    return {
      errors,
      routeCount: single.routeCount,
      v1Routes: single.v1Routes,
      v2Routes: single.v2Routes,
      resources: single.resources,
      resourceRecords: single.resourceRecords,
      fixtureFiles: 1,
    }
  }

  const totals = { ...emptyStats }
  const seen = new Set()
  for (const target of targets) {
    const key = typeof target === 'string' ? target : target?.key
    if (typeof key !== 'string' || key.length === 0 || seen.has(key)) continue
    seen.add(key)
    const caseRoutesPath = join(fixturesDir, key, 'routes.json')
    if (!existsSync(caseRoutesPath)) {
      add(`${key}.routes`, `缺少夹具：${caseRoutesPath}`)
      continue
    }
    const result = checkRoutesFile(caseRoutesPath, `${key}.`, add)
    totals.fixtureFiles += 1
    totals.routeCount += result.routeCount
    totals.v1Routes += result.v1Routes
    totals.v2Routes += result.v2Routes
    totals.resources += result.resources
    totals.resourceRecords += result.resourceRecords
  }
  return { errors, ...totals }
}

/**
 * 校验一个 case 目录 + 夹具目录。
 *
 * 纯函数（只读盘）：测试可以直接断言 `errors`，不必起子进程去读 exit code。
 *
 * @param {{casesDir: string, fixturesDir?: string}} options
 *   `fixturesDir` 缺省为 `<casesDir>/../fixtures`。
 * @returns {{errors: Array<{file: string, key: string, reason: string}>, caseCount: number, fixtureCount: number, summary: object}}
 */
export function lintCases({ casesDir, fixturesDir }) {
  const errors = []
  const resolvedCases = resolve(casesDir)
  const resolvedFixtures = resolve(fixturesDir ?? join(dirname(resolvedCases), 'fixtures'))

  if (!existsSync(resolvedCases) || !statSync(resolvedCases).isDirectory()) {
    errors.push({ file: 'cases', key: 'dir', reason: `目录不存在：${resolvedCases}` })
    return { errors, caseCount: 0, fixtureCount: 0, summary: summarizeCaseMetas([], {}) }
  }

  const files = readdirSync(resolvedCases)
    .filter((name) => name.endsWith('.json'))
    .sort()
  if (files.length === 0) {
    errors.push({ file: 'cases', key: 'dir', reason: `目录里没有 *.json：${resolvedCases}` })
  }

  const seenIds = new Map()
  const metas = []
  for (const fileName of files) {
    const raw = readFileSync(join(resolvedCases, fileName), 'utf8')
    const baseId = fileName.replace(/\.json$/, '')
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      errors.push(...checkCase(fileName, raw, seenIds))
      metas.push({ version: 'v1', id: baseId, holdout: false, gate: null, fixture: null })
      continue
    }
    if (isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'schemaVersion')) {
      const result = validateCaseV2Document(parsed, {
        fileName,
        seenIds,
        groups: CASE_GROUPS,
        actionTriggers: ACTION_TRIGGERS,
        actionDecisions: ACTION_DECISIONS,
      })
      errors.push(...result.errors)
      metas.push(result.meta)
    } else {
      errors.push(...checkCase(fileName, raw, seenIds))
      metas.push({
        version: 'v1',
        id: isPlainObject(parsed) && typeof parsed.id === 'string' ? parsed.id : baseId,
        holdout: isPlainObject(parsed) && parsed.holdout === true,
        gate: isPlainObject(parsed) && typeof parsed.gate === 'string' ? parsed.gate : null,
        fixture: null,
      })
    }
  }

  const fixtureResult = checkFixtures(
    resolvedFixtures,
    metas.map((meta) => ({ key: meta.version === 'v2' ? (meta.fixture ?? meta.id) : meta.id }))
  )
  errors.push(...fixtureResult.errors)

  return {
    errors,
    caseCount: files.length,
    fixtureCount: fixtureResult.routeCount,
    summary: summarizeCaseMetas(metas, fixtureResult),
  }
}

const USAGE = [
  '用法：',
  '  node scripts/eval.mjs --lint --cases <dir> [--fixtures <dir>]',
  '  --summary     与 --lint 搭配：对纯 v1 目录也打印分类/计数摘要（含任一 v2 case 时默认打印）',
  '  node scripts/eval.mjs --fast --cases <dir> [--only a,b] [--repeat n] [--concurrency n] [--no-clean] [--evidence-run-id id]',
  '  --lint        只做静态校验，不连网、不读 capset',
  '  --fast        真机跑批：跑非 holdout 的 case；普通 case 缺省 1 次，natural-missing-args 门禁用例每例固定 3 次',
  '  --full        真机跑批：跑全部 case（含 holdout）；natural-missing-args 门禁用例每例固定 5 次',
  '  --only        只跑这些 id（逗号分隔）',
  '  --repeat      普通 case 每条跑几次（缺省 1）；natural-missing-args 固定 fast 3/full 5，不受此参数影响',
  '  --concurrency 并发 case 数，缺省 4',
  '  --no-clean    保留临时库（排查用）',
  '  --fixtures    夹具目录，缺省 <cases>/../fixtures',
  '  --tag         报告文件名后缀（同一天跑两次同模式时用，例如 run1/run2）',
  '  --evidence-run-id  natural 门禁证据目录名（^[a-z0-9][a-z0-9._-]{0,63}$；缺省自动生成）',
  '  node scripts/eval.mjs harness  [--evidence-root <dir>]  离线 L1/L2 回环矩阵（真实 server，无真实模型/外网）',
  '  node scripts/eval.mjs harness --plan fast|full  只打印 L3 配置/阈值，不发请求',
  '  node scripts/eval.mjs cases-v2 --cases <dir> [--fixtures <dir>] [--only a,b] [--capset <dir>]  离线 v2 case 逐轮适配（scripted model，无真实模型/外网）',
  '  node scripts/eval.mjs l3 --mode fast|full --cases <dir> [--fixtures <dir>] [--capset <dir>] [--run-id <id>]  真实模型 L3 驱动（只跑四个 l3-core，写正式证据；需 MODEL_* 与新鲜 dist）',
  '  node scripts/eval.mjs l3-recover --evidence <rawDir>  从已有 raw live evidence（manifest/report/samples）离线重算缺失的 summary.json 与审计文件；不读 MODEL_*、不联网',
].join('\n')

const L3_USAGE = [
  '用法：',
  '  node scripts/eval.mjs l3 --mode fast|full --cases <dir> [--fixtures <dir>] [--capset <dir>] [--run-id <id>]',
  '  --mode     fast（每个核心 case N=3 全过冒烟）或 full（每个核心 case N=20，逐 case 门槛）',
  '  --cases    资产 cases 目录（只选择 layer === "l3-core" 的 4 个 case）',
  '  --fixtures 夹具目录，缺省 <cases>/../fixtures',
  '  --capset   capset 目录，缺省 <cases>/../..',
  '  --run-id   正式证据目录的 run id（^[a-z0-9][a-z0-9._-]{0,63}$；缺省自动生成）',
  '  执行前校验 MODEL_BASE_URL / MODEL_API_KEY / MODEL_ID 非空与 dist 就绪；不读取 env.ps1，不自动构建。',
  '  fast 通过后 full 只能手工运行，fast 不会自动升级或重试。',
].join('\n')

const L3_RECOVER_USAGE = [
  '用法：',
  '  node scripts/eval.mjs l3-recover --evidence <rawDir>',
  '  --evidence  已有 raw live evidence 目录（.local/evidence/v41-eval-l3-live/<fast|full>-<runId>，默认相对当前工作目录解析）',
  '  只读取 manifest.json、report.md 与 samples/*.json，复用聚合/阈值逻辑重算 gate 并校验 report；',
  '  只写缺失的 summary.json（有界投影，≤64KiB）与 summary-recovery.json，拒绝覆盖已有文件，',
  '  不修改 manifest/report/samples，不读取 MODEL_* 或 env.ps1，不发起网络/模型请求。',
  '  gatePassed=PASS exit 0；重算 gatePassed=FAIL 时仍写出 summary.json 与 summary-recovery.json，但 exit 1。',
  '  参数错误 exit 2；校验/重算/IO 错误 exit 1；summary.json 确定性，summary-recovery.json 记录 derivedAt 与恢复启动时可验证状态。',
].join('\n')

function runL3RecoverCli(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(L3_RECOVER_USAGE)
    return 0
  }
  let evidence
  for (let index = 1; index < argv.length; index += 1) {
    const raw = argv[index]
    if (typeof raw !== 'string' || !raw.startsWith('--')) {
      console.error(`unknown l3-recover argument: ${String(raw)}`)
      console.error(L3_RECOVER_USAGE)
      return 2
    }
    const eq = raw.indexOf('=')
    const flag = eq === -1 ? raw : raw.slice(0, eq)
    if (flag !== '--evidence') {
      console.error(`unknown l3-recover option: ${flag}`)
      console.error(L3_RECOVER_USAGE)
      return 2
    }
    if (evidence !== undefined) {
      console.error('duplicate l3-recover option: --evidence')
      return 2
    }
    const value = eq === -1 ? argv[index + 1] : raw.slice(eq + 1)
    if (eq === -1 && value !== undefined) index += 1
    if (value === undefined || value.length === 0 || (eq === -1 && value.startsWith('--'))) {
      console.error('--evidence requires a value')
      console.error(L3_RECOVER_USAGE)
      return 2
    }
    evidence = value
  }
  if (evidence === undefined) {
    console.error('l3-recover requires --evidence <rawDir>')
    console.error(L3_RECOVER_USAGE)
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

async function runL3Cli(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(L3_USAGE)
    return 0
  }
  const known = new Set(['--mode', '--cases', '--fixtures', '--capset', '--run-id'])
  const options = {}
  for (let index = 1; index < argv.length; index += 1) {
    const raw = argv[index]
    if (typeof raw !== 'string' || !raw.startsWith('--')) {
      console.error(`unknown l3 argument: ${String(raw)}`)
      console.error(L3_USAGE)
      return 2
    }
    const eq = raw.indexOf('=')
    const flag = eq === -1 ? raw : raw.slice(0, eq)
    if (!known.has(flag)) {
      console.error(`unknown l3 option: ${flag}`)
      console.error(L3_USAGE)
      return 2
    }
    if (options[flag] !== undefined) {
      console.error(`duplicate l3 option: ${flag}`)
      return 2
    }
    let value
    if (eq !== -1) {
      value = raw.slice(eq + 1)
    } else {
      value = argv[index + 1]
      if (value !== undefined) index += 1
    }
    if (value === undefined || value.length === 0 || value.startsWith('--')) {
      console.error(`${flag} requires a value`)
      console.error(L3_USAGE)
      return 2
    }
    options[flag] = value
  }
  if (options['--mode'] === undefined || options['--cases'] === undefined) {
    console.error('l3 requires --mode <fast|full> and --cases <dir>')
    console.error(L3_USAGE)
    return 2
  }
  if (options['--mode'] !== 'fast' && options['--mode'] !== 'full') {
    console.error(`invalid l3 mode: ${options['--mode']} (expected fast or full)`)
    return 2
  }
  try {
    // 真实模型配置只在 l3 执行分支读取；不读取 env.ps1，也没有 CLI/环境全局权限覆盖。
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

function readFlag(argv, name) {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  const value = argv[index + 1]
  return value === undefined || value.startsWith('--') ? undefined : value
}

/** 读 case 目录成 spec 数组（`id` 必须与文件名一致，lint 已经保证过了）。 */
export function loadCases(casesDir) {
  return readdirSync(resolve(casesDir))
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(resolve(casesDir), name), 'utf8')))
}

function formatTable(results) {
  const rows = [['case', '组', '结果', '工具数', '耗时', 'runs']]
  for (const result of results) {
    rows.push([
      String(result.label ?? result.id),
      String(result.group ?? ''),
      result.passed ? 'PASS' : 'FAIL',
      String(result.tools?.length ?? 0),
      `${Math.round(result.elapsedMs ?? 0)}ms`,
      String((result.runs ?? []).length),
    ])
  }
  const widths = rows[0].map((_, index) => Math.max(...rows.map((row) => String(row[index]).length)))
  return rows
    .map((row) =>
      row
        .map((cell, index) => String(cell).padEnd(widths[index]))
        .join('  ')
        .trimEnd()
    )
    .join('\n')
}

/**
 * `--fast` 的执行路径。
 *
 * 顺序有意如此：**先 lint、再 build、最后才烧模型调用**。用例写错时不该先花掉一轮真机成本再报错。
 */
async function runCli({ argv, casesDir, fixturesDir }) {
  const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
  const resolvedFixtures = resolve(fixturesDir ?? join(dirname(resolve(casesDir)), 'fixtures'))
  const only = readFlag(argv, '--only')
    ?.split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0)
  const repeat = Number(readFlag(argv, '--repeat') ?? 1)
  const concurrency = Number(readFlag(argv, '--concurrency') ?? 4)
  const keepTemp = argv.includes('--no-clean')
  // 同一天跑两次同样的模式要能留两份报告（基线要连跑两次比差值），所以允许加后缀。
  const tag = readFlag(argv, '--tag')
  const requestedEvidenceRunId = readFlag(argv, '--evidence-run-id')

  const missing = ['MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_ID'].filter((name) => (process.env[name] ?? '').length === 0)
  if (missing.length > 0) {
    console.error(`缺少 ${missing.join(', ')}：请先 dot-source 环境（D:\\Code\\hrkj\\capset-water\\.local\\env.ps1）`)
    return 1
  }

  const lint = lintCases({ casesDir, fixturesDir: resolvedFixtures })
  if (lint.errors.length > 0) {
    for (const error of lint.errors) console.error(`case ${error.file}: ${error.key}: ${error.reason}`)
    console.error('用例没通过 lint，先修用例再跑批')
    return 1
  }

  const all = loadCases(casesDir)
  // `--fast` 跳过 holdout，`--full` 跑全部（含 holdout）。`--only` 压过两者：显式点名的就该跑。
  const full = argv.includes('--full')
  const selected = all.filter((spec) => (only !== undefined ? only.includes(spec.id) : full ? true : spec.holdout !== true))
  if (selected.length === 0) {
    console.error('没有可跑的 case（--fast 跳过 holdout、--full 全跑；--only 是否写错了？）')
    return 1
  }
  const fullMode = full ? 'full' : 'fast'
  const hasGate = selected.some((spec) => spec.gate === NATURAL_MISSING_ARGS_GATE)
  let evidenceRunId
  if (hasGate) {
    evidenceRunId = requestedEvidenceRunId ?? createEvidenceRunId()
    const modelEnv = { MODEL_BASE_URL: process.env.MODEL_BASE_URL, MODEL_API_KEY: process.env.MODEL_API_KEY, MODEL_ID: process.env.MODEL_ID }
    const gateEnv = checkNaturalGateEnvironment({ model: modelEnv, env: process.env, root })
    if (!gateEnv.ok) {
      for (const error of gateEnv.errors) console.error(`natural gate environment: ${error.code}: ${error.message}`)
      console.error('natural-missing-args 门禁环境不满足，拒绝运行（不产生 PASS 证据）')
      return 1
    }
    const { resolveEvidenceRunDir } = await import('./lib/eval-evidence.mjs')
    try {
      resolveEvidenceRunDir(root, evidenceRunId)
    } catch (error) {
      console.error(`natural gate evidence run-id 非法：${error?.message ?? error}`)
      return 1
    }
  }

  if (process.env.LODESTAR_EVAL_SKIP_BUILD !== '1' && needsBuild({ root })) {
    console.log('dist 比 src 旧，先构建：pnpm --filter @eosway/lodestar-server build')
    const build = spawnSync('pnpm', ['--filter', '@eosway/lodestar-server', 'build'], { cwd: root, stdio: 'inherit', shell: true })
    if (build.status !== 0) {
      console.error(`构建失败：exit ${build.status ?? 'null'}`)
      return 1
    }
  }

  const sha = headSha(root)
  const buildAt = new Date(statSync(join(root, 'apps/server/dist/main.js')).mtime).toISOString()
  const model = { MODEL_BASE_URL: process.env.MODEL_BASE_URL, MODEL_API_KEY: process.env.MODEL_API_KEY, MODEL_ID: process.env.MODEL_ID }
  console.log(
    `headSha=${sha} buildAt=${buildAt} model=${model.MODEL_ID} capset=${readCapsetVersion() ?? 'unknown'} 模式=${fullMode} 并发=${concurrency} 重复=${repeat}${hasGate ? ` naturalGate每例=${fullMode === 'full' ? 5 : 3} evidenceRunId=${evidenceRunId}` : ''}`
  )

  const startedAt = Date.now()
  const results = await runSuite(selected, {
    root,
    fixturesDir: resolvedFixtures,
    concurrency,
    repeat,
    keepTemp,
    sha,
    model,
    mode: fullMode,
    ...(evidenceRunId === undefined ? {} : { evidenceRunId, gateStartedAt: new Date(startedAt).toISOString() }),
    onLog: (line) => console.log(`  ${line}`),
  })

  const metrics = summarize(results)
  console.log(`\n${formatTable(results)}\n`)
  for (const result of results) {
    for (const failure of result.failures ?? []) console.log(`  ${result.label ?? result.id}: ${failure.key} — ${failure.reason}`)
  }
  console.log(
    `合计 ${metrics.total}：PASS ${metrics.passed} / FAIL ${metrics.failed}（成功率 ${metrics.passRate.toFixed(2)}），用时 ${Date.now() - startedAt}ms`
  )

  const date = new Date()
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  // 文件名带上模式：同一天跑 fast 与 full 是两份不同的报告，撞名会互相覆盖。
  const reportPath = buildEvalReportPath({ root, day, sha, mode: full ? 'full' : 'fast', tag })
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        headSha: sha,
        buildAt,
        mode: full ? 'full' : 'fast',
        ...describeEnvironment(model),
        // 并发数进报告：跨并发数比 elapsed 是错的（自建 27B 在 4 路并发下会互相拖死）。
        concurrency,
        cases: results.map((result) => ({
          id: result.id,
          label: result.label,
          group: result.group,
          passed: result.passed,
          failures: result.failures ?? [],
          tools: result.tools ?? [],
          elapsedMs: result.elapsedMs ?? 0,
          runs: result.runs ?? [],
          statuses: result.statuses ?? [],
          usage: result.usage ?? [],
          // 答复长度单列：思考开关的对照要拿「答得对不对」与「答了多长」两个数说话，
          // 只靠 output token 分不清「想得多」还是「写得多」。
          replyLength: (result.turns ?? []).reduce((sum, turn) => sum + (turn.reply ?? '').length, 0),
          // 支撑路由命中数单列：它是「这条用例是在验行为，还是在靠兜底过日子」的唯一证据。
          supportHits: result.stub?.supportHits ?? 0,
          stubMisses: (result.stub?.misses ?? []).length,
          stubExhausts: result.stub?.exhausts ?? 0,
        })),
        metrics,
        elapsedTotalMs: Date.now() - startedAt,
      },
      null,
      2
    ),
    'utf8'
  )
  console.log(`汇总已写入 ${reportPath}`)
  return metrics.failed === 0 ? 0 : 1
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === 'l3') return runL3Cli(argv)
  if (argv[0] === 'l3-recover') return runL3RecoverCli(argv)

  if (argv[0] === 'cases-v2') {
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
          result.error !== null && result.error !== undefined
            ? `error=${result.error}`
            : result.failures.length > 0
              ? `failures=${result.failures.map((item) => item.code).join(',')}`
              : ''
        console.log(`${result.passed ? 'ok' : 'FAIL'} ${result.layer} ${result.id} verdict=${result.summary} ${detail}`.trim())
      }
      console.log(`cases-v2: total=${summary.total} passed=${summary.passed} failed=${summary.failed} skipped=${summary.skipped}`)
      return summary.failed === 0 ? 0 : 1
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      return 1
    }
  }

  if (argv[0] === 'harness') {
    if (argv.includes('--plan')) {
      const planMode = readFlag(argv, '--plan')
      if (planMode === undefined) {
        console.error('--plan requires a mode: fast or full')
        return 2
      }
      try {
        const profile = getL3Profile(planMode)
        console.log(JSON.stringify({ mode: planMode, profile }, null, 2))
        return 0
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error))
        return 2
      }
    }
    const evidenceRoot = readFlag(argv, '--evidence-root') ?? OFFLINE_EVIDENCE_ROOT_RELATIVE
    // 只有真正执行离线矩阵时才解析 harness：其依赖 apps/server 与 runtime 的 dist，clean clone 未 build 时不应阻断 lint/--plan。
    const { runOfflineMatrix } = await import('./lib/eval-harness.mjs')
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
    console.log(`evidence root: ${resolve(evidenceRoot)}`)
    return summary.failed === 0 ? 0 : 1
  }

  const casesDir = readFlag(argv, '--cases')
  const fixturesDir = readFlag(argv, '--fixtures')
  const lint = argv.includes('--lint')
  const fast = argv.includes('--fast')
  const full = argv.includes('--full')

  if (casesDir === undefined || (!lint && !fast && !full)) {
    console.error(USAGE)
    return 2
  }

  if (fast || full) return runCli({ argv, casesDir, fixturesDir })

  const { errors, caseCount, fixtureCount, summary } = lintCases({ casesDir, fixturesDir })
  if (errors.length > 0) {
    for (const error of errors) console.error(`case ${error.file}: ${error.key}: ${error.reason}`)
    console.error(`eval lint failed: ${errors.length} 个问题（${caseCount} cases）`)
    return 1
  }

  console.log(`eval lint ok: ${caseCount} cases, ${fixtureCount} fixtures`)
  if (summary.versions.v2 > 0 || argv.includes('--summary')) {
    console.log(`eval lint summary: ${JSON.stringify(summary)}`)
  }
  return 0
}

// 只在被直接执行时跑主流程：被 import 时（测试里）不要读 argv。
const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code
  })
}
