import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { ErrorCode, SseEventType, TaskStatus } from '@eosway/lodestar-spec'

import type { RunEventRecord, RunFilter, RunRecord, RunStore, ToolInvocationRecord } from './types.js'

interface RunRow {
  readonly id: string
  readonly owner_id: string
  readonly owner_name: string | null
  readonly status: string
  readonly input: string
  readonly created_at: string
  readonly started_at: string | null
  readonly ended_at: string | null
  readonly error_code: string | null
}

interface EventRow {
  readonly run_id: string
  readonly seq: number
  readonly type: string
  readonly at: string
  readonly payload: string
}

interface InvocationRow {
  readonly id: string
  readonly run_id: string
  readonly tool: string
  readonly args_hash: string
  readonly ok: number
  readonly code: string | null
  readonly elapsed_ms: number
  readonly created_at: string
}

function mapRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    ownerId: row.owner_id,
    ownerName: row.owner_name ?? undefined,
    status: row.status as TaskStatus,
    input: row.input,
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
    errorCode: (row.error_code as ErrorCode | null) ?? undefined,
  }
}

function mapEvent(row: EventRow): RunEventRecord {
  return {
    runId: row.run_id,
    seq: Number(row.seq),
    type: row.type as SseEventType,
    at: row.at,
    payload: JSON.parse(row.payload) as unknown,
  }
}

function mapInvocation(row: InvocationRow): ToolInvocationRecord {
  return {
    id: row.id,
    runId: row.run_id,
    tool: row.tool,
    argsHash: row.args_hash,
    ok: row.ok === 1,
    code: (row.code as ErrorCode | null) ?? undefined,
    elapsedMs: Number(row.elapsed_ms),
    createdAt: row.created_at,
  }
}

function ensureParent(path: string): void {
  if (path === ':memory:') return
  mkdirSync(dirname(path), { recursive: true })
}

/**
 * SQLite RunStore：单机第一阶段实现。
 *
 * 使用 node:sqlite，不引入原生扩展依赖；接口保持异步，后续可换 PostgreSQL/MySQL。
 */
export class SqliteRunStore implements RunStore {
  readonly #db: DatabaseSync

  constructor(path: string) {
    ensureParent(path)
    this.#db = new DatabaseSync(path)
    this.#db.exec('PRAGMA foreign_keys = ON')
    this.#db.exec('PRAGMA journal_mode = WAL')
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        owner_name TEXT,
        status TEXT NOT NULL,
        input TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        error_code TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_runs_owner_created ON runs(owner_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS run_events (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (run_id, seq),
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tool_invocations (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        ok INTEGER NOT NULL,
        code TEXT,
        elapsed_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );
    `)
  }

  async create(run: RunRecord): Promise<void> {
    this.#db
      .prepare(
        `INSERT INTO runs (id, owner_id, owner_name, status, input, created_at, started_at, ended_at, error_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(run.id, run.ownerId, run.ownerName ?? null, run.status, run.input, run.createdAt, run.startedAt ?? null, run.endedAt ?? null, run.errorCode ?? null)
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    const row = this.#db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow | undefined
    return row ? mapRun(row) : undefined
  }

  async list(filter: RunFilter = {}): Promise<readonly RunRecord[]> {
    const clauses: string[] = []
    const params: Array<string | number> = []

    if (filter.ownerId !== undefined) {
      clauses.push('owner_id = ?')
      params.push(filter.ownerId)
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?')
      params.push(filter.status)
    }

    const limit = Math.max(0, Math.min(filter.limit ?? 50, 200))
    params.push(limit)
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.#db.prepare(`SELECT * FROM runs ${where} ORDER BY created_at DESC LIMIT ?`).all(...params) as unknown as RunRow[]

    return rows.map(mapRun)
  }

  async updateStatus(runId: string, status: TaskStatus, patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}): Promise<RunRecord> {
    const current = await this.get(runId)
    if (!current) throw new Error(`run 不存在：${runId}`)

    const next: RunRecord = { ...current, ...patch, status }
    this.#db
      .prepare('UPDATE runs SET status = ?, started_at = ?, ended_at = ?, error_code = ? WHERE id = ?')
      .run(next.status, next.startedAt ?? null, next.endedAt ?? null, next.errorCode ?? null, runId)

    return next
  }

  async appendEvent(event: RunEventRecord): Promise<void> {
    this.#db
      .prepare('INSERT INTO run_events (run_id, seq, type, at, payload) VALUES (?, ?, ?, ?, ?)')
      .run(event.runId, event.seq, event.type, event.at, JSON.stringify(event.payload))
  }

  async events(runId: string, afterSeq = 0): Promise<readonly RunEventRecord[]> {
    const rows = this.#db.prepare('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC').all(runId, afterSeq) as unknown as EventRow[]
    return rows.map(mapEvent)
  }

  async appendToolInvocation(record: ToolInvocationRecord): Promise<void> {
    this.#db
      .prepare(
        `INSERT INTO tool_invocations (id, run_id, tool, args_hash, ok, code, elapsed_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(record.id, record.runId, record.tool, record.argsHash, record.ok ? 1 : 0, record.code ?? null, record.elapsedMs, record.createdAt)
  }

  async toolInvocations(runId: string): Promise<readonly ToolInvocationRecord[]> {
    const rows = this.#db.prepare('SELECT * FROM tool_invocations WHERE run_id = ? ORDER BY created_at ASC').all(runId) as unknown as InvocationRow[]
    return rows.map(mapInvocation)
  }

  close(): void {
    this.#db.close()
  }
}
