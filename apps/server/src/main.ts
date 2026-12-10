import { bootstrap, reportStartupFailure } from './assembly/index.js'
import { exitProcess } from './exit.js'
import { LegacySchemaError, legacySchemaLines } from './store/sqlite/rebuild.js'

/**
 * 进程入口只剩「起」与「报错」：装配在 `assembly/compose.ts`，停机与信号在 `assembly/bootstrap.ts` 里。
 *
 * 这个文件不直接 `new` 任何组件、也不自己造 logger：
 * `bootstrap` 用「尽力解析」的 `LOG_LEVEL` 造日志（非法值不影响报错能力），
 * 启动失败的输出由 `reportStartupFailure` 打到 fd 2。
 *
 * 旧库是唯一一条**不走** `reportStartupFailure` 的失败：它不是「配置写错了」，而是一条要运维
 * 亲手决策的运维事件（备份、删库、或显式开重置）。所以它自己打三行自足的文案再退 1。
 */
export interface LegacySchemaFailureDeps {
  /** 默认是 `fd 2`；测试注入假实现来断言逐行文案。 */
  readonly write?: (line: string) => void
  readonly exit?: (code: number) => never
}

/** 旧库拒绝启动的出口：三行 + 退出码 1。 */
export function reportLegacySchemaFailure(error: LegacySchemaError, deps: LegacySchemaFailureDeps = {}): never {
  const write = deps.write ?? ((line: string) => void process.stderr.write(`${line}\n`))
  for (const line of legacySchemaLines(error)) write(line)
  const exit = deps.exit ?? exitProcess
  return exit(1)
}

await bootstrap(process.env).catch((error: unknown) => (error instanceof LegacySchemaError ? reportLegacySchemaFailure(error) : reportStartupFailure(error)))
