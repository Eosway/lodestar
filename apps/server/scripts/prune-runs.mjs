#!/usr/bin/env node
import path from 'node:path'
import process from 'node:process'

import { SqliteRunStore } from '../dist/index.js'

function readArg(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const databasePath = readArg('--db') ?? process.env.LODESTAR_DB_PATH ?? '.data/lodestar.db'
const days = Number(readArg('--days') ?? 30)
const apply = process.argv.includes('--yes')

if (!Number.isInteger(days) || days < 1) {
  process.stderr.write('--days 必须是正整数\n')
  process.exit(1)
}

const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
process.stdout.write(`数据库：${path.resolve(databasePath)}\n`)
process.stdout.write(`截止时间：${cutoff}，将删除创建时间更早的 run\n`)

if (!apply) {
  process.stdout.write('未做任何修改。确认后追加 --yes 再执行。\n')
  process.exit(0)
}

const store = new SqliteRunStore(databasePath)
try {
  const removed = await store.prune(cutoff)
  process.stdout.write(`已删除 ${removed} 个 run，及其事件与工具调用记录。\n`)
} finally {
  store.close()
}
