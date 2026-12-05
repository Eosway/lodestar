#!/usr/bin/env node
/**
 * 清理脚本：默认只做 dry-run，打印「将归档多少 run、删多少事件、按状态分布」。
 *
 * 归档是逻辑删除——`runs` 行与 `tool_invocations` 都保留（详情与审计仍可读），只清 `run_events`。
 * 非终态 run 默认不碰；确实要一并归档时必须同时给 `--include-active` 与 `--confirm-active`。
 *
 * 注意 `--include-active` 的代价：仍在执行的 run 的事件也会被清掉，之后 hub 继续写会从新的
 * seq 累积，审计会出现断档。这是显式选择的结果，不做拦截。
 */
import process from 'node:process'

import { databaseBanner, databaseLocation, DEFAULT_DATABASE_PATH, SqliteRunStore } from '../dist/index.js'

function readArg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

// 与启动同一条解析：默认值取 DEFAULT_DATABASE_PATH，绝对路径由 databaseLocation 算（同一个函数）。
// 这里**必须**把绝对路径打出来：清理脚本静默按 cwd 找库时，清错库比跑错库严重。
const databasePath = readArg('--db') ?? process.env.LODESTAR_DB_PATH ?? DEFAULT_DATABASE_PATH
const days = Number(readArg('--days') ?? 30)
const apply = process.argv.includes('--yes')
const includeActive = process.argv.includes('--include-active')
const confirmActive = process.argv.includes('--confirm-active')

function write(line) {
  process.stdout.write(`${line}\n`)
}

async function main() {
  if (!Number.isInteger(days) || days < 1) {
    process.stderr.write('--days 必须是正整数\n')
    return 1
  }

  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  const location = databaseLocation(databasePath)
  for (const line of databaseBanner(location)) write(line)
  write(`截止时间：${cutoff}`)
  write(`范围：${includeActive ? '终态 + 非终态（--include-active）' : '仅终态 run（默认）'}`)

  const store = new SqliteRunStore(databasePath)
  try {
    const plan = await store.prunePlan(cutoff, { includeActive })

    // 两个数都要为 0 才算「无事可做」：归档谓词与删事件谓词不同源，`runs=0` 而 `events>0`
    // （上次中断留下的残事件）是正常可达的状态，早退会把它当成「无影响」直接放过。
    if (plan.runs === 0 && plan.events === 0) {
      write('没有符合条件的 run，也没有待清理的事件，未做任何修改。')
      return 0
    }

    if (plan.runs > 0) {
      write('将受影响的 run（按状态）：')
      for (const [status, count] of Object.entries(plan.byStatus).sort((left, right) => (left[0] < right[0] ? -1 : 1))) {
        write(`  ${status}: ${count}`)
      }
    }
    write(`将归档 run：${plan.runs} 个`)
    write(`将删除事件：${plan.events} 条（tool_invocations 与 run 详情保留）`)

    if (plan.activeRuns.length > 0) {
      write('其中仍在执行的 run（归档会丢掉它们的上下文）：')
      for (const run of plan.activeRuns) write(`  ${run.id}  ${run.status}`)
      write('注意：这些 run 的事件会被清掉，之后继续写入会从新的 seq 累积，审计将出现断档。')
      if (!confirmActive) {
        process.stderr.write('存在非终态 run：确认要一并归档，请追加 --confirm-active（与 --include-active 一起用）。未做任何修改。\n')
        return 2
      }
    }

    if (!apply) {
      write('未做任何修改。确认后追加 --yes 再执行。')
      return 0
    }

    const result = await store.prune(cutoff, { includeActive })
    write(`已归档 ${result.archivedRuns} 个 run，删除 ${result.deletedEvents} 条事件。`)
    return 0
  } finally {
    store.close()
  }
}

process.exitCode = await main()
