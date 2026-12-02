import { isTerminal } from '@eosway/lodestar-spec'

import { RunAlreadyTerminalError } from './errors.js'
import type { InvocationFilter, InvocationPage, RunEventRecord, RunFilter, RunRecord, RunStore, ToolInvocationRecord } from './types.js'

function copyRun(run: RunRecord): RunRecord {
  return { ...run }
}

function copyEvent(event: RunEventRecord): RunEventRecord {
  return { ...event }
}

function copyInvocation(record: ToolInvocationRecord): ToolInvocationRecord {
  return { ...record }
}

/** 内存实现：用于单测与本地运行；进程退出即丢。 */
export class MemoryRunStore implements RunStore {
  readonly #runs = new Map<string, RunRecord>()
  readonly #events = new Map<string, RunEventRecord[]>()
  readonly #invocations = new Map<string, ToolInvocationRecord[]>()
  readonly #idempotency = new Map<string, string>()

  async create(run: RunRecord): Promise<void> {
    if (this.#runs.has(run.id)) throw new Error(`run 已存在：${run.id}`)
    this.#runs.set(run.id, copyRun(run))
    if (run.idempotencyKey !== undefined) this.#idempotency.set(`${run.ownerId}\u0000${run.idempotencyKey}`, run.id)
    this.#events.set(run.id, [])
    this.#invocations.set(run.id, [])
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    const run = this.#runs.get(runId)
    return run ? copyRun(run) : undefined
  }

  async list(filter: RunFilter = {}): Promise<readonly RunRecord[]> {
    const limit = filter.limit ?? 50
    return [...this.#runs.values()]
      .filter((run) => (filter.ownerId === undefined || run.ownerId === filter.ownerId) && (filter.status === undefined || run.status === filter.status))
      .sort((left, right) => (left.createdAt < right.createdAt ? 1 : left.createdAt > right.createdAt ? -1 : 0))
      .slice(0, Math.max(0, limit))
      .map(copyRun)
  }

  async findByIdempotencyKey(ownerId: string, key: string): Promise<RunRecord | undefined> {
    const runId = this.#idempotency.get(`${ownerId}\u0000${key}`)
    if (runId === undefined) return undefined

    const run = this.#runs.get(runId)
    return run ? copyRun(run) : undefined
  }

  /** 与 sqlite 实现同一契约：终态不可回退，run 不存在抛错、已终态抛 `RunAlreadyTerminalError`。 */
  async updateStatus(
    runId: string,
    status: RunRecord['status'],
    patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}
  ): Promise<RunRecord> {
    const current = this.#runs.get(runId)
    if (!current) throw new Error(`run 不存在：${runId}`)
    if (isTerminal(current.status)) throw new RunAlreadyTerminalError(runId)

    const next = { ...current, ...patch, status }
    this.#runs.set(runId, next)
    return copyRun(next)
  }

  /** 判定与写入之间没有 await，内存实现里天然原子。 */
  async finalize(runId: string, status: RunRecord['status'], patch: Partial<Pick<RunRecord, 'startedAt' | 'endedAt' | 'errorCode'>> = {}): Promise<boolean> {
    const current = this.#runs.get(runId)
    if (!current) throw new Error(`run 不存在：${runId}`)
    if (isTerminal(current.status)) return false

    this.#runs.set(runId, { ...current, ...patch, status })
    return true
  }

  async appendEvent(event: RunEventRecord): Promise<void> {
    const events = this.#events.get(event.runId)
    if (!events) throw new Error(`run 不存在：${event.runId}`)
    if (events.some((item) => item.seq === event.seq)) throw new Error(`事件 seq 重复：${event.runId}#${event.seq}`)
    events.push(copyEvent(event))
  }

  async events(runId: string, afterSeq = 0, limit?: number): Promise<readonly RunEventRecord[]> {
    const events = (this.#events.get(runId) ?? [])
      .filter((event) => event.seq > afterSeq)
      .sort((left, right) => left.seq - right.seq)
      .map(copyEvent)

    return limit === undefined ? events : events.slice(0, Math.max(0, limit))
  }

  async appendToolInvocation(record: ToolInvocationRecord): Promise<void> {
    const invocations = this.#invocations.get(record.runId)
    if (!invocations) throw new Error(`run 不存在：${record.runId}`)
    invocations.push(copyInvocation(record))
  }

  async toolInvocations(runId: string, filter: InvocationFilter = {}): Promise<readonly ToolInvocationRecord[]> {
    const items = this.#matching(runId, filter)

    const offset = Math.max(0, filter.offset ?? 0)
    const sliced = filter.limit === undefined ? items.slice(offset) : items.slice(offset, offset + Math.max(0, filter.limit))
    return sliced.map(copyInvocation)
  }

  async countInvocations(runId: string, filter: Pick<InvocationFilter, 'tool' | 'ok'> = {}): Promise<number> {
    return this.#matching(runId, filter).length
  }

  /** 一次同步遍历算完 `items` 与 `total`，中间没有 await，不存在并发插队的窗口。 */
  async invocationsPage(runId: string, filter: InvocationFilter = {}): Promise<InvocationPage> {
    const items = this.#matching(runId, filter)

    const offset = Math.max(0, filter.offset ?? 0)
    const sliced = filter.limit === undefined ? items.slice(offset) : items.slice(offset, offset + Math.max(0, filter.limit))
    return { items: sliced.map(copyInvocation), total: items.length }
  }

  #matching(runId: string, filter: Pick<InvocationFilter, 'tool' | 'ok'>): ToolInvocationRecord[] {
    return (this.#invocations.get(runId) ?? [])
      .filter((record) => (filter.tool === undefined || record.tool === filter.tool) && (filter.ok === undefined || record.ok === filter.ok))
      .sort((left, right) => (left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0))
  }

  async prune(before: string): Promise<number> {
    let removed = 0
    for (const [id, run] of [...this.#runs]) {
      if (run.createdAt >= before) continue
      this.#runs.delete(id)
      if (run.idempotencyKey !== undefined) this.#idempotency.delete(`${run.ownerId}\u0000${run.idempotencyKey}`)
      this.#events.delete(id)
      this.#invocations.delete(id)
      removed += 1
    }
    return removed
  }
}
