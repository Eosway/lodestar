import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

/**
 * 生产唯一的开库方式是脚本里的 `createSqliteStoreOpener`；其余用例都注入自己的 `openStore`，
 * 从不经过它（R27 M1：把 opener 的 `lock: {…}` 换成 `lock: false` 仍全绿）。
 *
 * 这里用「stub-dist 子进程」：复制 `scripts/*.mjs`，在临时目录写一个 `dist/index.js` 桩，
 * 桩里的 `SqliteRunStore` 只做两件事——
 * 1. 断言调用方**确实要了锁**（`options.lock.warn` 是函数），否则抛 `MISSING_LOCK_OPTION`；
 * 2. 借 `warn` 把脚本的 stderr 接线跑一遍，再抛 `DATABASE_LOCKED`。
 * 不需要 `pnpm build`，也不用模拟真实锁文件的副作用（桩不写任何文件）。
 */
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const STUB_DIST = `
export const DEFAULT_DATABASE_PATH = '.data/lodestar.db'
export const databaseLocation = (configured) => ({ absolute: configured, configured, cwd: process.cwd() })
export const databaseBanner = (location) => [\`数据库：\${location.absolute}\`]

export class SqliteRunStore {
  constructor(path, options) {
    if (typeof options?.lock?.warn !== 'function') throw new Error('MISSING_LOCK_OPTION')
    options.lock.warn({ dimension: 'database-lock' }, '接管陈旧锁（pid 999 已不在）')
    throw Object.assign(new Error(\`数据库 \${path} 已被进程 999 占用\`), { code: 'DATABASE_LOCKED', pid: 999, lockPath: \`\${path}.lock\` })
  }
}
`

function scaffold(): { root: string; script: string } {
  const root = mkdtempSync(join(tmpdir(), 'lodestar-opener-'))
  dirs.push(root)
  // 只复制脚本本体（`cpSync` 的 filter 也会过滤目录，写「只留 .mjs」会把整个目录滤掉）。
  mkdirSync(join(root, 'scripts'))
  for (const name of ['prune-runs.mjs', 'prune-lock.mjs']) {
    cpSync(join(process.cwd(), 'scripts', name), join(root, 'scripts', name))
  }
  mkdirSync(join(root, 'dist'))
  writeFileSync(join(root, 'dist', 'index.js'), STUB_DIST)
  return { root, script: join(root, 'scripts', 'prune-runs.mjs') }
}

describe('the production wiring of the prune script (createSqliteStoreOpener)', () => {
  it('requests the lock, routes its warning to stderr, and turns the refusal into exit code 3', () => {
    const { root, script } = scaffold()

    const result = spawnSync(process.execPath, [script, '--db', 'x.db'], { cwd: root, encoding: 'utf8' })

    // 退出码走的是「直接执行分支」的 `process.exitCode = await main(...)` 接线。
    expect(result.status).toBe(3)
    // 两行都在 stderr：第一行来自 opener 的 `lock.warn` 接线，第二行来自 `describeLockFailure`。
    expect(result.stderr).toContain('警告：接管陈旧锁（pid 999 已不在）')
    expect(result.stderr).toContain('服务或另一个进程正在写这个库（进程 999）')
    // 桩不写锁文件：这是「脚本怎么处理拒绝」的用例，不该顺手制造真实副作用。
    expect(readdirSync(root).filter((name) => name.endsWith('.lock'))).toEqual([])
  })

  it('the script asks with the real database lock path instead of inventing one', () => {
    const { root, script } = scaffold()

    const result = spawnSync(process.execPath, [script, '--db', 'somewhere/runs.db'], { cwd: root, encoding: 'utf8' })

    expect(result.status).toBe(3)
    expect(result.stderr).toContain('锁文件 somewhere/runs.db.lock')
  })

  /**
   * 直接执行的判据不能要求「argv[1] 与 import.meta.url 字面相等」：Node 把模块 URL 解析成真实路径，
   * 而 argv[1] 是调用方写的字符串。macOS 的 `/var` → `/private/var` 符号链接让两者在 CI 上必然不等，
   * 脚本于是以 0 退出、什么都不做（现象：`expected +0 to be 3`）。这条用例从**符号链接目录**里调用，
   * 让「argv[1] 不是真实路径」成为常态，而不依赖某台机器的 /tmp 恰好是链接。
   */
  it('still recognises itself when invoked through a symlinked path', () => {
    const { root, script } = scaffold()
    const linkRoot = mkdtempSync(join(tmpdir(), 'lodestar-opener-link-'))
    dirs.push(linkRoot)
    const linked = join(linkRoot, 'via-link')
    symlinkSync(root, linked, process.platform === 'win32' ? 'junction' : 'dir')

    const result = spawnSync(process.execPath, [join(linked, 'scripts', 'prune-runs.mjs'), '--db', 'x.db'], {
      cwd: linked,
      encoding: 'utf8',
    })

    expect(result.status).toBe(3)
    expect(result.stderr).toContain('服务或另一个进程正在写这个库（进程 999）')
    void script
  })
})
