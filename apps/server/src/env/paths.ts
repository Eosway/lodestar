import { resolve } from 'node:path'

/** 数据库路径的默认值：**相对 cwd 解析**。启动与 `prune` 脚本必须取同一个来源。 */
export const DEFAULT_DATABASE_PATH = '.data/lodestar.db'

/**
 * 一个数据库路径的三种读法：配置值、绝对路径、解析它时的 cwd。
 *
 * 为什么三样都要：相对路径在不同 cwd 下指向不同的库，而「库在哪」只有启动日志这一条线索。
 * `pnpm --filter … start` 的 cwd 是 `apps/server/`，而在仓库根跑 `node apps/server/dist/main.js`
 * 的 cwd 是仓库根——同一台机器上就是这样并存两个库的，只打相对路径等于没说。
 */
export interface DatabaseLocation {
  /** 原样保留的配置值（默认值也算）。 */
  readonly configured: string
  /** `resolve(cwd, configured)` 的结果；日志与脚本打印都用这个。 */
  readonly absolute: string
  /** 解析它时的 `process.cwd()`，让人能自己算出为什么两条命令两个库。 */
  readonly cwd: string
}

export function databaseLocation(configured: string, cwd: string = process.cwd()): DatabaseLocation {
  return { configured, absolute: resolve(cwd, configured), cwd }
}

/**
 * `prune` 脚本开头的三行：数据库绝对路径、原样配置值、cwd。
 *
 * 抽成函数是为了让它可测——脚本本身从 `dist/` 导入，测试跑源码时拿不到 dist 的新导出；
 * 而这三行正是「清理哪一个库」的唯一线索，不能只靠人肉看脚本。
 */
export function databaseBanner(location: DatabaseLocation): readonly string[] {
  return [`数据库：${location.absolute}`, `配置值：${location.configured}`, `cwd：${location.cwd}`]
}
