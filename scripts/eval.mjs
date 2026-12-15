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

import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** `group` 是对照组的维度：A 基础、B 上下文、C 写操作、D 异常、E 留出集。 */
export const CASE_GROUPS = ['A', 'B', 'C', 'D', 'E']

/** `expect` 只认这六个别名——拼错了必须报，这是本卡的主要价值。 */
export const EXPECT_KEYS = ['toolsMustCall', 'toolsMustNotCall', 'replyMustContain', 'replyMustNotContain', 'status', 'runsInTurn']

export const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled']

/** `actions[].on` 目前只有一种触发点。 */
export const ACTION_TRIGGERS = ['pendingApproval']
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
        }
        if (!ACTION_DECISIONS.includes(action.decision)) {
          add(`actions[${index}].decision`, `必须是 ${ACTION_DECISIONS.join('/')} 之一，实际 ${JSON.stringify(action.decision)}`)
        }
      })
    }
  }

  return errors
}

/** 夹具目录：`routes.json` 的形状与每条路由的硬约束。 */
function checkFixtures(fixturesDir) {
  const errors = []
  const add = (key, reason) => errors.push({ file: 'fixtures', key, reason })

  if (!existsSync(fixturesDir) || !statSync(fixturesDir).isDirectory()) {
    add('fixtures', `目录不存在：${fixturesDir}`)
    return { errors, routeCount: 0 }
  }

  const routesPath = join(fixturesDir, 'routes.json')
  if (!existsSync(routesPath)) {
    add('fixtures', `缺少 routes.json：${routesPath}`)
    return { errors, routeCount: 0 }
  }

  let parsed
  try {
    parsed = JSON.parse(readFileSync(routesPath, 'utf8'))
  } catch (error) {
    add('fixtures', `routes.json 不是合法 JSON（${describe(error)}）`)
    return { errors, routeCount: 0 }
  }

  const routes = Array.isArray(parsed) ? parsed : parsed?.routes
  if (!Array.isArray(routes)) {
    add('fixtures', 'routes.json 顶层必须是数组或 { routes: [...] }')
    return { errors, routeCount: 0 }
  }

  routes.forEach((route, index) => {
    if (!isPlainObject(route)) {
      add(`routes[${index}]`, '必须是对象')
      return
    }
    if (typeof route.path !== 'string' || !route.path.startsWith('/')) {
      add(`routes[${index}].path`, `必须以 / 开头，实际 ${JSON.stringify(route.path)}`)
    }
    if (!isPositiveInteger(route.times)) {
      add(`routes[${index}].times`, `必须是正整数，实际 ${JSON.stringify(route.times)}`)
    }
    if (typeof route.method !== 'string' || route.method.trim().length === 0) {
      add(`routes[${index}].method`, '必须是非空字符串')
    }
    const status = route.response?.status
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      add(`routes[${index}].response.status`, `必须是 100–599 的整数，实际 ${JSON.stringify(status)}`)
    }
  })

  return { errors, routeCount: routes.length }
}

/**
 * 校验一个 case 目录 + 夹具目录。
 *
 * 纯函数（只读盘）：测试可以直接断言 `errors`，不必起子进程去读 exit code。
 *
 * @param {{casesDir: string, fixturesDir?: string}} options
 *   `fixturesDir` 缺省为 `<casesDir>/../fixtures`。
 * @returns {{errors: Array<{file: string, key: string, reason: string}>, caseCount: number, fixtureCount: number}}
 */
export function lintCases({ casesDir, fixturesDir }) {
  const errors = []
  const resolvedCases = resolve(casesDir)
  const resolvedFixtures = resolve(fixturesDir ?? join(dirname(resolvedCases), 'fixtures'))

  if (!existsSync(resolvedCases) || !statSync(resolvedCases).isDirectory()) {
    errors.push({ file: 'cases', key: 'dir', reason: `目录不存在：${resolvedCases}` })
    return { errors, caseCount: 0, fixtureCount: 0 }
  }

  const files = readdirSync(resolvedCases)
    .filter((name) => name.endsWith('.json'))
    .sort()
  if (files.length === 0) {
    errors.push({ file: 'cases', key: 'dir', reason: `目录里没有 *.json：${resolvedCases}` })
  }

  const seenIds = new Map()
  for (const fileName of files) {
    const raw = readFileSync(join(resolvedCases, fileName), 'utf8')
    errors.push(...checkCase(fileName, raw, seenIds))
  }

  const fixtureResult = checkFixtures(resolvedFixtures)
  errors.push(...fixtureResult.errors)

  return { errors, caseCount: files.length, fixtureCount: fixtureResult.routeCount }
}

const USAGE = [
  '用法：node scripts/eval.mjs --lint --cases <dir> [--fixtures <dir>]',
  '  --lint       只做静态校验，不连网、不读 capset',
  '  --fixtures   夹具目录，缺省 <cases>/../fixtures',
].join('\n')

function readFlag(argv, name) {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  const value = argv[index + 1]
  return value === undefined || value.startsWith('--') ? undefined : value
}

export function main(argv = process.argv.slice(2)) {
  const casesDir = readFlag(argv, '--cases')
  const fixturesDir = readFlag(argv, '--fixtures')
  const lint = argv.includes('--lint')

  if (!lint || casesDir === undefined) {
    console.error(USAGE)
    return 2
  }

  const { errors, caseCount, fixtureCount } = lintCases({ casesDir, fixturesDir })
  if (errors.length > 0) {
    for (const error of errors) console.error(`case ${error.file}: ${error.key}: ${error.reason}`)
    console.error(`eval lint failed: ${errors.length} 个问题（${caseCount} cases）`)
    return 1
  }

  console.log(`eval lint ok: ${caseCount} cases, ${fixtureCount} fixtures`)
  return 0
}

// 只在被直接执行时跑主流程：被 import 时（测试里）不要读 argv。
const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  process.exitCode = main()
}
