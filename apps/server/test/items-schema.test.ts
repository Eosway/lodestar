import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import type { Item } from '@eosway/lodestar-spec'

import { MemoryRunStore, SqliteRunStore } from '../src/store/index.js'

const tempDirs: string[] = []

/** 内存实现没有 `close`：收尾按可选方法调，别为它造一个空方法。 */
function closeQuietly(store: object): void {
  ;(store as { close?: () => void }).close?.()
}

async function tempDb(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lodestar-items-'))
  tempDirs.push(dir)
  return join(dir, 'runs.db')
}

afterEach(async () => {
  // Windows 上刚关掉的库文件偶尔还被句柄占着，删不到不是测试失败。
  for (const dir of tempDirs.splice(0)) {
    try {
      await rm(dir, { recursive: true, force: true })
    } catch {
      // 留着让系统自己清。
    }
  }
})

let nextSeq = 0

/** 一条 `message` 条目：绝大多数用例只需要一个合法行。 */
function messageItem(overrides: Partial<Item> = {}): Item {
  nextSeq += 1
  return {
    id: `msg_${nextSeq}`,
    conversation_id: 'c1',
    run_id: 'run-1',
    seq: nextSeq,
    type: 'message',
    role: 'user',
    call_id: null,
    payload: { content: '查报警' },
    created_at: 1_700_000_000_000 + nextSeq,
    completed_at: null,
    approval_status: null,
    approval_expires_at: null,
    approval_decided_at: null,
    approval_decided_by: null,
    ...overrides,
  }
}

function outputItem(overrides: Partial<Item> = {}): Item {
  nextSeq += 1
  return {
    id: `fco_${nextSeq}`,
    conversation_id: 'c1',
    run_id: 'run-1',
    seq: nextSeq,
    type: 'function_call_output',
    role: null,
    call_id: 'call-1',
    payload: { output: '{"ok":true}', is_error: false },
    created_at: 1_700_000_000_000 + nextSeq,
    completed_at: null,
    approval_status: null,
    approval_expires_at: null,
    approval_decided_at: null,
    approval_decided_by: null,
    ...overrides,
  }
}

describe('items 表的 DDL（06 §2.1）', () => {
  it('creates the fourteen columns of 06 §2.1 plus the form anchor, in that order, and the two runs columns', async () => {
    const path = await tempDb()
    const store = new SqliteRunStore(path)
    store.close()

    const db = new DatabaseSync(path)
    try {
      const columns = (db.prepare('PRAGMA table_info(items)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
      expect(columns).toEqual([
        'id',
        'conversation_id',
        'run_id',
        'seq',
        'type',
        'role',
        'call_id',
        'payload',
        'created_at',
        'completed_at',
        'approval_status',
        'approval_expires_at',
        'approval_decided_at',
        'approval_decided_by',
        // S6 追加：人填表那次调用的幂等锚，恒可空（其余来路的条目没有来源）。
        'source_item_id',
      ])

      // `runs` 的列集合恰等于 `06` §2.3：收缩步（S11b）删掉 `input`/`task_id`/`owner_name`，
      // `owner_id` 改名 `actor_id`，多一列少一列都算契约漂移。
      const runColumns = (db.prepare('PRAGMA table_info(runs)').all() as unknown as Array<{ name: string }>).map((column) => column.name)
      expect(runColumns).toEqual([
        'id',
        'conversation_id',
        'actor_id',
        'status',
        'error_code',
        'trigger_item_id',
        'previous_run_id',
        'idempotency_key',
        'model',
        'created_at',
        'started_at',
        'ended_at',
        'archived_at',
        // 用量五列（0.4.0 包一部件①）：追加在表尾，与 `ensureRunColumns` 的 `ADD COLUMN` 落位一致——
        // 新建的库与从旧库补列得到的库因此是同一个列序。
        'usage_input',
        'usage_output',
        'usage_cache_read',
        'usage_cache_write',
        'model_calls',
        // 缺参收口标记（s7）：同样追加在表尾，老库经 `ensureRunColumns` 补列后列序一致。
        'needs_input',
      ])
    } finally {
      db.close()
    }
  })

  it('creates three indexes, and only the two uniqueness-bearing ones are unique', async () => {
    const path = await tempDb()
    const store = new SqliteRunStore(path)
    store.close()

    const db = new DatabaseSync(path)
    try {
      const indexes = db.prepare('PRAGMA index_list(items)').all() as unknown as Array<{ name: string; unique: number; partial: number }>
      const byName = new Map(indexes.map((index) => [index.name, index]))

      expect(byName.get('idx_items_conversation_seq')?.unique).toBe(1)
      expect(byName.get('idx_items_call_output')?.unique).toBe(1)
      expect(byName.get('idx_items_call_output')?.partial).toBe(1)
      expect(byName.get('idx_items_approval_pending')?.unique).toBe(0)
      expect(byName.get('idx_items_approval_pending')?.partial).toBe(1)
    } finally {
      db.close()
    }
  })

  it('the pending-approval query plan hits the partial index instead of scanning the table', async () => {
    const path = await tempDb()
    const store = new SqliteRunStore(path)
    await store.appendItem(messageItem({ approval_status: 'pending' }))
    store.close()

    const db = new DatabaseSync(path)
    try {
      const plan = (
        db.prepare("EXPLAIN QUERY PLAN SELECT * FROM items WHERE conversation_id = ? AND approval_status = 'pending'").all('c1') as unknown as Array<{
          detail: string
        }>
      )
        .map((row) => row.detail)
        .join(' | ')
      expect(plan).toContain('idx_items_approval_pending')
    } finally {
      db.close()
    }
  })
})

describe.each([
  ['MemoryRunStore', () => new MemoryRunStore()],
  ['SqliteRunStore', undefined],
] as const)('%s 的 items 写入语义', (_name, make) => {
  it('a second function_call_output with the same call_id is ignored, and the table keeps exactly one row', async () => {
    const path = await tempDb()
    const store = make === undefined ? new SqliteRunStore(path) : make()
    try {
      expect(await store.appendItem(outputItem({ id: 'fco_a', call_id: 'call-9' }))).toBe(true)
      expect(await store.appendItem(outputItem({ id: 'fco_b', call_id: 'call-9' }))).toBe(false)

      const stored = await store.items('c1')
      expect(stored).toHaveLength(1)
      expect(stored[0]?.id).toBe('fco_a')
    } finally {
      closeQuietly(store)
    }
  })

  it('keeps function_call.arguments byte-for-byte, including CJK and escapes', async () => {
    const path = await tempDb()
    const store = make === undefined ? new SqliteRunStore(path) : make()
    try {
      const args = '{"q":"3号泵 \\"三期\\" \\n 报警","n":1}'
      const item = messageItem({ type: 'function_call', role: null, call_id: 'call-1', payload: { name: 'alarm.query', arguments: args } })
      expect(await store.appendItem(item)).toBe(true)

      const read = await store.itemById('c1', item.id)
      expect(read?.payload).toEqual({ name: 'alarm.query', arguments: args })
      expect((read?.payload as { arguments: string }).arguments).toBe(args)
    } finally {
      closeQuietly(store)
    }
  })

  it('filters by cursor and type, and pages by seq order', async () => {
    const path = await tempDb()
    const store = make === undefined ? new SqliteRunStore(path) : make()
    try {
      const first = messageItem({ seq: 1 })
      const second = outputItem({ seq: 2, call_id: 'call-2' })
      const third = messageItem({ seq: 3, role: 'assistant', payload: { content: '好了' } })
      for (const item of [third, first, second]) expect(await store.appendItem(item)).toBe(true)

      expect((await store.items('c1')).map((item) => item.seq)).toEqual([1, 2, 3])
      expect((await store.items('c1', { afterSeq: 1 })).map((item) => item.seq)).toEqual([2, 3])
      expect((await store.items('c1', { types: ['message'] })).map((item) => item.seq)).toEqual([1, 3])
      expect(await store.items('c1', { types: [] })).toEqual([])
      expect((await store.items('c1', { limit: 2 })).map((item) => item.seq)).toEqual([1, 2])
    } finally {
      closeQuietly(store)
    }
  })

  it('counts only the pending approvals, and itemById does not cross conversations', async () => {
    const path = await tempDb()
    const store = make === undefined ? new SqliteRunStore(path) : make()
    try {
      const pending = messageItem({ type: 'function_call', role: null, call_id: 'call-1', payload: { name: 'x', arguments: '{}' }, approval_status: 'pending' })
      const approved = messageItem({
        type: 'function_call',
        role: null,
        call_id: 'call-2',
        payload: { name: 'y', arguments: '{}' },
        approval_status: 'approved',
      })
      expect(await store.appendItem(pending)).toBe(true)
      expect(await store.appendItem(approved)).toBe(true)

      expect(await store.pendingApprovalCount('c1')).toBe(1)
      expect(await store.pendingApprovalCount('other')).toBe(0)

      expect(await store.itemById('c1', pending.id)).toMatchObject({ id: pending.id })
      expect(await store.itemById('other', pending.id)).toBeUndefined()
    } finally {
      closeQuietly(store)
    }
  })
})

describe('items 的两个实现给同一个答案（判据 6）', () => {
  it('returns identical rows for the same fixture', async () => {
    const path = await tempDb()
    const sqlite = new SqliteRunStore(path)
    const memory = new MemoryRunStore()
    try {
      const fixture: Item[] = [
        messageItem({ seq: 1, id: 'msg_1', payload: { content: '第一问' } }),
        outputItem({ seq: 2, id: 'fco_1', call_id: 'call-1', payload: { output: '{"ok":true}', is_error: false } }),
        messageItem({ seq: 3, id: 'msg_3', role: 'assistant', payload: { content: '回答是：好的' } }),
        messageItem({ seq: 4, id: 'msg_4', type: 'system', role: null, run_id: null, payload: { content: '你是航标' } }),
      ]
      for (const item of fixture) {
        expect(await sqlite.appendItem(item)).toBe(true)
        expect(await memory.appendItem(item)).toBe(true)
      }

      for (const filter of [undefined, { afterSeq: 2 }, { limit: 2 }, { types: ['message'] as const }]) {
        expect(await memory.items('c1', filter)).toEqual(await sqlite.items('c1', filter))
      }
      expect(await memory.pendingApprovalCount('c1')).toBe(await sqlite.pendingApprovalCount('c1'))
    } finally {
      sqlite.close()
    }
  })
})
