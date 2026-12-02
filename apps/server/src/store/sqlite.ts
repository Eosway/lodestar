import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { ErrorCode, SseEventType, TaskStatus } from '@eosway/lodestar-spec'

import type { InvocationFilter, RunEventRecord, RunFilter, RunRecord, RunStore, ToolInvocationRecord } from './types.js'

interface RunRow {
  readonly id: string
  readonly task_id: string | null
  readonly owner_id: string
  readonly owner_name: string | null
  readonly status: string
  readonly input: string
  readonly created_at: string
  readonly started_at: string | null
  readonly ended_at: string | null
  readonly error_code: string | null
  readonly idempotency_key: string | null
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
  readonly task_id: string | null
  readonly step_index: number | null
  readonly purpose: string | null
  readonly capset: string | null
  readonly capset_version: string | null
  readonly tool: string
  readonly args_hash: string
  readonly ok: number
  readonly code: string | null
  readonly actor_id: string | null
  readonly actor_name: string | null
  readonly risk_level: string | null
  readonly reason: string | null
  readonly http_status: number | null
  readonly elapsed_ms: number
  readonly created_at: string
}

function mapRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    taskId: row.task_id ?? row.id,
    ownerId: row.owner_id,
    ownerName: row.owner_name ?? undefined,
    status: row.status as TaskStatus,
    input: row.input,
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
    errorCode: (row.error_code as ErrorCode | null) ?? undefined,
    idempotencyKey: row.idempotency_key ?? undefined,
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
    taskId: row.task_id ?? undefined,
    stepIndex: row.step_index === null ? 0 : Number(row.step_index),
    purpose: row.purpose ?? undefined,
    capset: row.capset ?? undefined,
    capsetVersion: row.capset_version ?? undefined,
    tool: row.tool,
    argsHash: row.args_hash,
    ok: row.ok === 1,
    code: (row.code as ErrorCode | null) ?? undefined,
    actorId: row.actor_id ?? undefined,
    actorName: row.actor_name ?? undefined,
    riskLevel: row.risk_level ?? undefined,
    reason: row.reason ?? undefined,
    httpStatus: row.http_status === null ? undefined : Number(row.http_status),
    elapsedMs: Number(row.elapsed_ms),
    createdAt: row.created_at,
  }
}

function invocationWhere(runId: string, filter: Pick<InvocationFilter, 'tool' | 'ok'>): { where: string; params: Array<string | number> } {
  const clauses = ['run_id = ?']
  const params: Array<string | number> = [runId]

  if (filter.tool !== undefined) {
    clauses.push('tool = ?')
    params.push(filter.tool)
  }
  if (filter.ok !== undefined) {
    clauses.push('ok = ?')
    params.push(filter.ok ? 1 : 0)
  }

  return { where: `WHERE ${clauses.join(' AND ')}`, params }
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
        task_id TEXT,
        owner_id TEXT NOT NULL,
        owner_name TEXT,
        status TEXT NOT NULL,
        input TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        error_code TEXT,
        idempotency_key TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_runs_owner_created ON runs(owner_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs(status, created_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(owner_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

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
        actor_id TEXT,
        actor_name TEXT,
        risk_level TEXT,
        reason TEXT,
        http_status INTEGER,
        elapsed_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
      );
    `)
    this.#ensureRunColumns()
    this.#ensureInvocationColumns()
  }

  #ensureRunColumns(): void {
    const columns = new Set((this.#db.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
    if (!columns.has('task_id')) this.#db.exec('ALTER TABLE runs ADD COLUMN task_id TEXT')
    if (!columns.has('idempotency_key')) {
      this.#db.exec('ALTER TABLE runs ADD COLUMN idempotency_key TEXT')
      this.#db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency ON runs(owner_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL`)
    }
  }

  #ensureInvocationColumns(): void {
    const columns = new Set((this.#db.prepare('PRAGMA table_info(tool_invocations)').all() as unknown as Array<{ name: string }>).map((column) => column.name))
    const additions: Array<[string, string]> = [
      ['actor_id', 'TEXT'],
      ['actor_name', 'TEXT'],
      ['risk_level', 'TEXT'],
      ['reason', 'TEXT'],
      ['http_status', 'INTEGER'],
      ['task_id', 'TEXT'],
      ['step_index', 'INTEGER'],
      ['purpose', 'TEXT'],
      ['capset', 'TEXT'],
      ['capset_version', 'TEXT'],
    ]
    for (const [name, type] of additions) {
      if (!columns.has(name)) this.#db.exec(`ALTER TABLE tool_invocations ADD COLUMN ${name} ${type}`)
    }
  }

  async create(run: RunRecord): Promise<void> {
    this.#db
      .prepare(
        `INSERT INTO runs (id, task_id, owner_id, owner_name, status, input, created_at, started_at, ended_at, error_code, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.taskId,
        run.ownerId,
        run.ownerName ?? null,
        run.status,
        run.input,
        run.createdAt,
        run.startedAt ?? null,
        run.endedAt ?? null,
        run.errorCode ?? null,
        run.idempotencyKey ?? null
      )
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

  async findByIdempotencyKey(ownerId: string, key: string): Promise<RunRecord | undefined> {
    const row = this.#db.prepare('SELECT * FROM runs WHERE owner_id = ? AND idempotency_key = ?').get(ownerId, key) as unknown as RunRow | undefined
    return row ? mapRun(row) : undefined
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

  async events(runId: string, afterSeq = 0, limit?: number): Promise<readonly RunEventRecord[]> {
    const statement =
      limit === undefined
        ? this.#db.prepare('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC')
        : this.#db.prepare('SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')

    const rows = (limit === undefined ? statement.all(runId, afterSeq) : statement.all(runId, afterSeq, Math.max(0, limit))) as unknown as EventRow[]
    return rows.map(mapEvent)
  }

  async appendToolInvocation(record: ToolInvocationRecord): Promise<void> {
    this.#db
      .prepare(
        `INSERT INTO tool_invocations (id, run_id, task_id, step_index, purpose, capset, capset_version, tool, args_hash, ok, code, actor_id, actor_name, risk_level, reason, http_status, elapsed_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.runId,
        record.taskId ?? null,
        record.stepIndex,
        record.purpose ?? null,
        record.capset ?? null,
        record.capsetVersion ?? null,
        record.tool,
        record.argsHash,
        record.ok ? 1 : 0,
        record.code ?? null,
        record.actorId ?? null,
        record.actorName ?? null,
        record.riskLevel ?? null,
        record.reason ?? null,
        record.httpStatus ?? null,
        record.elapsedMs,
        record.createdAt
      )
  }

  async toolInvocations(runId: string, filter: InvocationFilter = {}): Promise<readonly ToolInvocationRecord[]> {
    const { where, params } = invocationWhere(runId, filter)
    const paging: string[] = []
    const pagingParams: number[] = []

    if (filter.limit !== undefined) {
      paging.push('LIMIT ?')
      pagingParams.push(Math.max(0, filter.limit))
    }
    if (filter.offset !== undefined && filter.offset > 0) {
      paging.push('OFFSET ?')
      pagingParams.push(filter.offset)
    }

    const rows = this.#db
      .prepare(`SELECT * FROM tool_invocations ${where} ORDER BY created_at ASC, id ASC ${paging.join(' ')}`)
      .all(...params, ...pagingParams) as unknown as InvocationRow[]
    return rows.map(mapInvocation)
  }

  async countInvocations(runId: string, filter: Pick<InvocationFilter, 'tool' | 'ok'> = {}): Promise<number> {
    const { where, params } = invocationWhere(runId, filter)
    const row = this.#db.prepare(`SELECT COUNT(*) AS n FROM tool_invocations ${where}`).get(...params) as unknown as { n: number }
    return Number(row.n)
  }

  async prune(before: string): Promise<number> {
    const result = this.#db.prepare('DELETE FROM runs WHERE created_at < ?').run(before)
    return Number(result.changes)
  }

  close(): void {
    this.#db.close()
  }
}
