import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import { SqliteRunStore } from '../src/store/index.js'
import type { DestructiveMigration } from '../src/store/sqlite/schema.js'

/**
 * `DROP COLUMN` 是不可逆的结构迁移，而 `--dry-run` 也照样开库（要读同一份数据算计划数）。
 *
 * 两条路都要让运维看见：开库前把语句与受影响行数打到 stderr，收尾时不能再说「未做任何修改」。
 * 判据只认「语句原文 + 行数」，因为那才是运维据以判断要不要继续的东西。
 */
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function tempDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-${name}-`))
  dirs.push(dir)
  return dir
}

function columnNames(path: string, table: string): string[] {
  const probe = new DatabaseSync(path)
  try {
    return (probe.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>).map((column) => column.name)
  } finally {
    probe.close()
  }
}

describe('S1: an irreversible migration is announced before it runs', () => {
  it('reports the statement and the non-NULL row count before dropping the old column', () => {
    const path = join(tempDir('destructive'), 'runs.db')
    // 造一个「老库」：先用当前 schema 建库，再把 0.3.0 之前那一列加回去并写值。
    const first = new SqliteRunStore(path, { lock: false })
    first.close()
    const raw = new DatabaseSync(path)
    raw.exec('PRAGMA foreign_keys = OFF')
    raw.exec('ALTER TABLE confirmations ADD COLUMN comment TEXT')
    raw.exec(
      `INSERT INTO confirmations (confirmation_id, run_id, step_index, tool, args_hash, actor_id, risk_level, requested_at, expires_at, comment)
       VALUES ('c1','r1',0,'alarm.close','h','u1','medium','t1','t2','先看一眼再关'),
              ('c2','r1',1,'alarm.close','h','u1','medium','t1','t2',NULL)`
    )
    raw.close()

    const seen: DestructiveMigration[] = []
    const store = new SqliteRunStore(path, {
      lock: false,
      onDestructiveMigration: (migration) => {
        // 告警必须在语句执行**之前**发出：此刻那一列还在，行数才有意义。
        expect(columnNames(path, 'confirmations')).toContain('comment')
        seen.push(migration)
      },
    })
    store.close()

    expect(seen).toEqual([
      {
        statement: 'ALTER TABLE confirmations DROP COLUMN comment',
        table: 'confirmations',
        column: 'comment',
        affectedRows: 1,
      },
    ])
    expect(columnNames(path, 'confirmations')).not.toContain('comment')
  })

  it('says "except the structural migrations above" instead of "nothing was changed" in dry-run', () => {
    const root = tempDir('prune-migration')
    mkdirSync(join(root, 'scripts'))
    for (const name of ['prune-runs.mjs', 'prune-lock.mjs']) {
      cpSync(join(process.cwd(), 'scripts', name), join(root, 'scripts', name))
    }
    mkdirSync(join(root, 'dist'))
    // 桩 store：只做开库时该做的两件事——要那个破坏性迁移出口，并在开库过程中报一条迁移。
    writeFileSync(
      join(root, 'dist', 'index.js'),
      `
export const DEFAULT_DATABASE_PATH = '.data/lodestar.db'
export const databaseLocation = (configured) => ({ absolute: configured, configured, cwd: process.cwd() })
export const databaseBanner = (location) => [\`数据库：\${location.absolute}\`]

export class SqliteRunStore {
  constructor(_path, options) {
    if (typeof options?.onDestructiveMigration !== 'function') throw new Error('MISSING_DESTRUCTIVE_SINK')
    options.onDestructiveMigration({
      statement: 'ALTER TABLE confirmations DROP COLUMN comment',
      table: 'confirmations',
      column: 'comment',
      affectedRows: 2,
    })
  }
  prunePlan() { return { runs: 0, events: 0, byStatus: {}, activeRuns: [] } }
  prune() { return { archivedRuns: 0, deletedEvents: 0 } }
  close() {}
}
`
    )

    const result = spawnSync(process.execPath, [join(root, 'scripts', 'prune-runs.mjs'), '--db', 'x.db'], {
      cwd: root,
      encoding: 'utf8',
    })

    expect(result.status).toBe(0)
    expect(result.stderr).toContain('ALTER TABLE confirmations DROP COLUMN comment')
    expect(result.stderr).toContain('confirmations.comment 非 NULL 行数：2')
    expect(result.stdout).toContain('除上述结构迁移外未做任何修改')
    // 旧措辞是整行「未做任何修改。…」：迁移已经动过库，这句话不能再单独出现。
    expect(result.stdout).not.toMatch(/^未做任何修改/m)
  })
})
