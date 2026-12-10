#!/usr/bin/env node
/**
 * 清理脚本：默认只做 dry-run，打印「将归档多少 run、删多少事件、按状态分布」。
 *
 * 归档是逻辑删除——`runs` 行与 `tool_invocations` 都保留（详情与审计仍可读），只清 `run_events`。
 * 非终态 run 默认不碰；确实要一并归档时必须同时给 `--include-active` 与 `--confirm-active`。
 *
 * 注意 `--include-active` 的代价：仍在执行的 run 的事件也会被清掉，之后 hub 继续写会从新的
 * seq 累积，审计会出现断档。这是显式选择的结果，不做拦截。
 *
 * 库锁：打开库时会先抢 `<db>.lock`（与 `apps/server/src/db-lock.ts` 同一判据）。服务在跑时抢不到
 * → 以非零码退出，不自动接管活着的锁。**dry-run 也抢锁**：它读的是同一份数据，读到一半被写会给出
 * 错的计划数——所以「只想看看」不是绕过排他的理由。
 *
 * 结构说明：`main()` 是纯逻辑（参数、注入的 `openStore` 与 `layout`、两个输出流）。这样「抢不到锁
 * 怎么退」能被测试真的调用——CI 里 `pnpm test` 跑在 `pnpm build` 之前，直接 spawn 这个脚本会因为
 * 缺少 `dist/` 而失败。所有对 `dist/` 的依赖都在直接执行的那一支里动态 import。
 */
import { realpathSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describeLockFailure } from './prune-lock.mjs'

/**
 * @param {{
 *   argv: readonly string[],
 *   env: Record<string, string | undefined>,
 *   openStore: (databasePath: string, onDestructiveMigration?: (change: { statement: string, table: string, column: string, affectedRows: number }) => void) => { prunePlan: Function, prune: Function, close: Function },
 *   layout: {
 *     defaultPath: string,
 *     location: (configured: string) => { absolute: string, configured: string, cwd: string },
 *     banner: (location: { absolute: string, configured: string, cwd: string }) => readonly string[],
 *   },
 *   stdout?: { write(chunk: string): unknown },
 *   stderr?: { write(chunk: string): unknown },
 * }} options
 */
export async function main({ argv, env, openStore, layout, stdout = process.stdout, stderr = process.stderr }) {
  const readArg = (name) => {
    const index = argv.indexOf(name)
    return index >= 0 ? argv[index + 1] : undefined
  }

  // 与启动同一条解析：默认值取启动的常量，绝对路径由同一个函数算（都在 `layout` 里注入）。
  // 这里**必须**把绝对路径打出来：清理脚本静默按 cwd 找库时，清错库比跑错库严重。
  const databasePath = readArg('--db') ?? env.LODESTAR_DB_PATH ?? layout.defaultPath
  const days = Number(readArg('--days') ?? 30)
  const apply = argv.includes('--yes')
  const includeActive = argv.includes('--include-active')
  const confirmActive = argv.includes('--confirm-active')

  const write = (line) => {
    stdout.write(`${line}\n`)
  }

  if (!Number.isInteger(days) || days < 1) {
    stderr.write('--days 必须是正整数\n')
    return 1
  }

  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  for (const line of layout.banner(layout.location(databasePath))) write(line)
  write(`截止时间：${cutoff}`)
  write(`范围：${includeActive ? '终态 + 非终态（--include-active）' : '仅终态 run（默认）'}`)
  if (!apply) write('说明：dry-run 也抢占库锁——读计划时同样排他，否则读到一半被写会给出错的计划数。')

  let store
  // 开库本身会跑迁移，其中两条 `DROP COLUMN` 是不可逆的。它们不归这个脚本决定，但必须让运维
  // 看见：`--dry-run` 也开库（读计划数必须开），所以「只想看看」并不等于「什么都没改」。
  const migrations = []
  const noteMigration = (change) => {
    migrations.push(change)
    stderr.write(`警告：本次打开数据库会执行不可逆的结构迁移：${change.statement}（${change.table}.${change.column} 非 NULL 行数：${change.affectedRows}）\n`)
  }

  try {
    // 抢锁发生在 `new DatabaseSync` 之前：抢不到时连库都不会被打开，更不会改动任何行。
    store = openStore(databasePath, noteMigration)
  } catch (error) {
    const failure = describeLockFailure(error)
    if (failure !== undefined) {
      stderr.write(`${failure.message}\n`)
      return failure.exitCode
    }
    // 旧库：本脚本拒绝重建（`allowRebuild: false`）。原样抛出只会让运维读一段栈，
    // 这里换成一句话 + 非零码——它要的动作是「启动一次服务端或删库」，不是「修脚本」。
    if (error?.code === 'LEGACY_SCHEMA') {
      stderr.write(`${error.message}\n`)
      return 2
    }
    throw error
  }

  // 「未做任何修改」只在真的什么都没动时才成立：迁移是另一件事，不能靠这句话盖过去。
  const untouched = () => (migrations.length === 0 ? '未做任何修改' : '除上述结构迁移外未做任何修改')

  try {
    const plan = await store.prunePlan(cutoff, { includeActive })

    // 两个数都要为 0 才算「无事可做」：归档谓词与删事件谓词不同源，`runs=0` 而 `events>0`
    // （上次中断留下的残事件）是正常可达的状态，早退会把它当成「无影响」直接放过。
    if (plan.runs === 0 && plan.events === 0) {
      write(`没有符合条件的 run，也没有待清理的事件，${untouched()}。`)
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
        stderr.write(`存在非终态 run：确认要一并归档，请追加 --confirm-active（与 --include-active 一起用）。${untouched()}。\n`)
        return 2
      }
    }

    if (!apply) {
      write(`${untouched()}。确认后追加 --yes 再执行。`)
      return 0
    }

    const result = await store.prune(cutoff, { includeActive })
    write(`已归档 ${result.archivedRuns} 个 run，删除 ${result.deletedEvents} 条事件。`)
    return 0
  } finally {
    // close() 同时释放库锁（task-123），所以释放只需要这一个出口。
    store.close()
  }
}

/**
 * 生产装配：真库 + 库锁，陈旧锁被接管时把 warn 打到 stderr。
 * `dist/` 在这里动态 import：只有真的执行命令时才需要构建产物。
 */
export async function createSqliteStoreOpener(stderr) {
  const { SqliteRunStore } = await import('../dist/index.js')
  return (databasePath, onDestructiveMigration) =>
    new SqliteRunStore(databasePath, {
      lock: {
        warn(_fields, message) {
          stderr.write(`警告：${message}\n`)
        },
      },
      // 只读工具绝不允许整库重建：开库是为了看数据，顺手清空再打印「未做任何修改」是最坏的结局。
      // 旧库在这里抛 `LegacySchemaError`，由 `main` 转成一句话 + 非零退出码。
      allowRebuild: false,
      ...(onDestructiveMigration === undefined ? {} : { onDestructiveMigration }),
    })
}

/**
 * 只在被直接执行时跑；被 import 时不动 `process.exitCode`。
 *
 * 不能直接比较 `import.meta.url === pathToFileURL(process.argv[1]).href`：Node 把 ESM 模块 URL
 * **解析成真实路径**，而 `process.argv[1]` 是调用方写的那个字符串。macOS 上 `os.tmpdir()` 给的
 * `/var/folders/...` 是 `/private/var/...` 的符号链接，两者不相等，脚本于是什么都不做、以 0 退出——
 * 这正是 macOS CI 上那两条用例拿到 `expected +0 to be 3` 的原因。所以两边都过 `realpathSync`。
 */
function invokedDirectly() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    // 任何一边取不到真实路径（文件被删除、权限异常）时退回字面比较，宁可漏跑也不误跑。
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
}

if (invokedDirectly()) {
  const dist = await import('../dist/index.js')
  const layout = {
    defaultPath: dist.DEFAULT_DATABASE_PATH,
    location: (configured) => dist.databaseLocation(configured),
    banner: (location) => dist.databaseBanner(location),
  }
  process.exitCode = await main({
    argv: process.argv,
    env: process.env,
    layout,
    openStore: await createSqliteStoreOpener(process.stderr),
  })
}
