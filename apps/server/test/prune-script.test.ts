import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

/**
 * `prune-runs.mjs` 从 `dist/` 导入，测试跑源码时拿不到它的导出，所以这里只能钉「它用的是哪套解析」。
 *
 * 这三条都是这次修的东西，而且每一条都能单独造成「清理了另一个库」：
 * 自己写死默认值（与启动的默认值分叉）、自己 `path.resolve`（绕过同一个函数）、
 * 不打绝对路径（运维看不出清的是哪个文件）。
 */
const SCRIPT = readFileSync(join(process.cwd(), 'scripts', 'prune-runs.mjs'), 'utf8')

describe('database resolution in the prune script', () => {
  it('the default comes from the same constant the server uses instead of a second hardcoded copy', () => {
    expect(SCRIPT).toContain('DEFAULT_DATABASE_PATH')
    expect(SCRIPT).not.toContain("'.data/lodestar.db'")
  })

  it('the absolute path comes from databaseLocation instead of being assembled in the script', () => {
    expect(SCRIPT).toContain('databaseLocation(')
    expect(SCRIPT).not.toContain('path.resolve(')
    expect(SCRIPT).not.toContain("from 'node:path'")
  })

  it('prints the three database lines: absolute path, configured value, and cwd', () => {
    expect(SCRIPT).toContain('databaseBanner(')
  })
})
