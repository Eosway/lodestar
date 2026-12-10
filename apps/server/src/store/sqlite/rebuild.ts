import type { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'

import type { DbLockLogger } from '../../db-lock.js'
import type { DestructiveMigrationSink } from './schema.js'
import { dropTable } from './schema.js'

/**
 * 旧库自动重建（`06-decision.md` D9、`08` §2 S2）。
 *
 * 判定用结构而不是版本号：**任一**旧特征（旧消息表还在、旧确认表还在、`runs` 还没有 `actor_id`）
 * 就说明这是 0.3.0 之前的库。这样的库**不迁移**——旧表里的两段散文与确认记录无法还原成条目
 * （`type`/`seq`/`call_id` 都没有来源），硬迁只会造出一批编造过的数据。所以整库清空、按新
 * schema 重建，并且把这件事**说出来**：静默删库是最难查的一类事故。
 *
 * 顺序按「先子后父」：`run_events` / `tool_invocations` 都带 `REFERENCES runs(id)`。
 * 建表段里的 `PRAGMA foreign_keys = ON` 在 `initSchema` 里，本函数跑在它之前；但顺序仍然按依赖写死，
 * 免得哪天有人把 `PRAGMA` 提前之后撞出一串外键错误。
 */
export const LEGACY_TABLES = ['conversation_messages', 'confirmations', 'run_events', 'tool_invocations', 'runs', 'conversations'] as const

export interface RebuildOptions {
  /** 写进告警字段的库路径：运维要知道**哪一个**库被重建了。 */
  readonly dbPath: string
  readonly logger?: DbLockLogger
  /**
   * 是否允许整库重建；缺省 `true`（服务端启动时的行为）。
   *
   * 只读工具（`prune-runs.mjs`）必须传 `false`：它开库是为了**看**数据，
   * 顺手把库清空再打印「未做任何修改」是最坏的一种结局。传 `false` 时旧库直接抛
   * {@link LegacySchemaError}，一行都不删。
   */
  readonly allowRebuild?: boolean
  /** 破坏性迁移的可见性出口：每张被删的表一条（`prune-runs.mjs` 用它把影响面打出来）。 */
  readonly onDestructive?: DestructiveMigrationSink
}

/**
 * 只读工具碰上旧库：拒绝重建，交给运维决定。
 *
 * 不降级成「只读旧表」——旧表的形状与 items 完全不同，读出来的东西没人能解释；
 * 也不静默退出 0——那会让「库是新的」与「根本没跑」看起来一样。
 */
export class LegacySchemaError extends Error {
  readonly code = 'LEGACY_SCHEMA'
  readonly dbPath: string
  /** 判出「这是旧库」的那些特征：启动失败的第三行要原样报给运维，不能另算一遍。 */
  readonly oldFeatures: readonly string[]

  constructor(dbPath: string, oldFeatures: readonly string[]) {
    super(
      `库 ${dbPath} 是本版本之前的旧结构（0.3.0 之前的表或列：${oldFeatures.length === 0 ? '未知' : oldFeatures.join('、')}）：本版本不做迁移——启动一次服务端完成重建，或删库后重跑。`
    )
    this.name = 'LegacySchemaError'
    this.dbPath = dbPath
    this.oldFeatures = oldFeatures
  }
}

/**
 * 拒绝启动时打给 stderr 的三行。
 *
 * 第一行说「哪个库」、第二行说「凭什么判它是旧库」、第三行给出路——排障的人只看这三行，
 * 所以它们必须自足：不要求运维再去翻日志或源码。第二行的清单复用错误对象上那份判定结果，
 * 不另算一遍（两处判定漂移的那天，报出来的特征会和实际触发重检的特征不是一个）。
 */
export function legacySchemaLines(error: LegacySchemaError): readonly [string, string, string] {
  return [
    `Lodestar 拒绝在旧库上启动：${error.dbPath}`,
    `旧特征：${error.oldFeatures.join('、')}`,
    '两条出路：备份后手工删库，或以 LODESTAR_DB_RESET=1 启动一次（会清空该库）',
  ]
}

/** 告警与报错里的库路径：绝对化，免得运维按 cwd 猜是哪一个。`:memory:` 没有路径可绝对化。 */
function displayPath(dbPath: string): string {
  return dbPath === ':memory:' ? dbPath : resolve(dbPath)
}

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as unknown as Array<{ name: string }>
  return new Set(rows.map((row) => row.name))
}

/**
 * 是否是 0.3.0 之前的库：任一条旧特征成立即是。
 *
 * 三个特征分别对应三次收缩：旧消息表（items 之前的散文）、旧确认表（审批条目之前的记录）、
 * `runs` 缺 `actor_id`（改名之前）。只看其中一个会让另两次的库漏过去——漏过去的那天，
 * `initSchema` 的 `CREATE TABLE IF NOT EXISTS` 会把旧表原样留下，读侧从此读到两种形状的行。
 */
export function legacyFeatures(db: DatabaseSync): readonly string[] {
  const features: string[] = []
  const tables = tableNames(db)
  if (tables.has('conversation_messages')) features.push('conversation_messages')
  if (tables.has('confirmations')) features.push('confirmations')
  if (tables.has('runs')) {
    const columns = new Set((db.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
    if (!columns.has('actor_id')) features.push('runs 缺 actor_id')
  }
  return features
}

export function isLegacyDatabase(db: DatabaseSync): boolean {
  return legacyFeatures(db).length > 0
}

/**
 * 旧库清空重建。返回被删掉的表名（新库返回空数组）。
 *
 * 只删这六张表：库锁文件、`WAL`/`SHM` 是 SQLite 自己的产物，不归这里管。
 */
export function rebuildLegacyDatabase(db: DatabaseSync, options: RebuildOptions): readonly string[] {
  if (!isLegacyDatabase(db)) return []
  // 拒绝重建的分支必须排在告警之前：先喊「即将重建」再抛错，读日志的人只会记住前一句。
  if (options.allowRebuild !== true) throw new LegacySchemaError(displayPath(options.dbPath), legacyFeatures(db))

  // 先告警再删：删除之后就没有「被删的是什么」可读了，而这条 warn 是事后唯一的线索。
  options.logger?.warn(
    { dbPath: displayPath(options.dbPath), droppedTables: [...LEGACY_TABLES] },
    '检测到 items 之前的旧库结构：按 D9 整库重建，旧会话数据不迁移'
  )
  for (const table of LEGACY_TABLES) dropTable(db, table, options.onDestructive)
  return LEGACY_TABLES
}
