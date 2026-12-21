// 由 runtime-store.test.ts 按 store 子域拆分（Phase 2A：仅移动代码块与路径；断言/it 标题/测试逻辑未改）。
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createRuntimeStore as createRealRuntimeStore,
  openRuntimeStore as openRealRuntimeStore,
  type RuntimeStore,
  type SessionEntryDraft,
} from '../../../src/store/index.js'

const ACTOR = 'actor_a'
const OTHER = 'actor_b'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'

/** W6b 之前的旧用例默认显式 conversationId 会隐式建会话；这里仅在旧用例夹具中预建产品会话，保持其原测试焦点。 */
function ensureLegacyProductConversation(store: RuntimeStore, actorId: string, conversationId: string, createdAt: string): void {
  try {
    store.createConversation(actorId, { id: conversationId, title: conversationId, createdAt })
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'conflict') throw error
  }
}

function withLegacyConversationCompat<T extends RuntimeStore>(target: T): T {
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'createRun') {
        return (actorId: string, input: { id: string; conversationId?: string; createdAt: string }) => {
          if (input.conversationId !== undefined) ensureLegacyProductConversation(obj, actorId, input.conversationId, input.createdAt)
          return obj.createRun(actorId, input)
        }
      }
      if (prop === 'appendSessionEntry') {
        return (actorId: string, draft: SessionEntryDraft, options?: Parameters<RuntimeStore['appendSessionEntry']>[2]) => {
          if (!draft.conversationId.startsWith('conv_local_')) {
            ensureLegacyProductConversation(obj, actorId, draft.conversationId, draft.createdAt)
          }
          return obj.appendSessionEntry(actorId, draft, options)
        }
      }
      const value = Reflect.get(obj, prop, obj)
      return typeof value === 'function' ? value.bind(obj) : value
    },
  }) as T
}

function createRuntimeStore(...args: Parameters<typeof createRealRuntimeStore>): RuntimeStore {
  return withLegacyConversationCompat(createRealRuntimeStore(...args))
}

function openRuntimeStore(...args: Parameters<typeof openRealRuntimeStore>): RuntimeStore {
  return withLegacyConversationCompat(openRealRuntimeStore(...args))
}

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'NO_CODE')
  }
  throw new Error('expected function to throw')
}

describe('runtime store: event replay', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  it('returns strictly increasing +1 events, supports afterSeq/limit replay and validates bounds', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T1 })
    store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T2 })
    store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T3 })
    const all = store.readRunEvents(ACTOR, 'run_1')
    expect(all.events.map((event) => event.seq)).toEqual([1, 2, 3, 4])
    expect(all.lastEventSeq).toBe(4)
    expect(all.events.every((event) => event.runId === 'run_1' && event.v === 2)).toBe(true)
    const after = store.readRunEvents(ACTOR, 'run_1', { afterSeq: 2, limit: 1 })
    expect(after.events.map((event) => event.seq)).toEqual([3])
    expect(after.lastEventSeq).toBe(4)
    expect(store.readRunEvents(ACTOR, 'run_1', { afterSeq: 4 }).events).toEqual([])
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_1', { afterSeq: -1 }))).toBe('invalid_after_seq')
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_1', { afterSeq: 0.5 }))).toBe('invalid_after_seq')
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_1', { limit: 0 }))).toBe('invalid_limit')
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_1', { limit: 1001 }))).toBe('invalid_limit')
    expect(codeOf(() => store.readRunEvents(OTHER, 'run_1'))).toBe('not_owned')
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_missing'))).toBe('not_found')
  })

  it('checks run ownership before validating event replay bounds (anti-enumeration)', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    expect(codeOf(() => store.readRunEvents(OTHER, 'run_1', { afterSeq: -1, limit: 0 }))).toBe('not_owned')
    expect(codeOf(() => store.readRunEvents(ACTOR, 'run_missing', { afterSeq: -1, limit: 100000 }))).toBe('not_found')
  })

  it('snapshot returns waits and operations ordered by createdAt then id with matching lastEventSeq', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, { id: 'op_b', runId: 'run_1', toolName: 't', toolKind: 'business.query', argsRaw: {}, createdAt: T2 })
    store.createOperation(ACTOR, { id: 'op_a', runId: 'run_1', toolName: 't', toolKind: 'business.query', argsRaw: {}, createdAt: T2 })
    store.createOperation(ACTOR, { id: 'op_c', runId: 'run_1', toolName: 't', toolKind: 'business.query', argsRaw: {}, createdAt: T1 })
    const snapshot = store.getRunSnapshot(ACTOR, 'run_1')
    expect(snapshot.operations.map((op) => op.id)).toEqual(['op_c', 'op_a', 'op_b'])
    expect(snapshot.lastEventSeq).toBe(store.getRun(ACTOR, 'run_1').lastEventSeq)
    expect(snapshot.lastEventSeq).toBe(4)
    expect(snapshot.waits).toEqual([])
  })

  it('wraps an existing connection via createRuntimeStore without touching schema when ensureSchema is false', () => {
    const db = new DatabaseSync(':memory:')
    const bare = createRuntimeStore(db, { ensureSchema: false })
    expect(() => bare.getRun(ACTOR, 'run_1')).toThrow()
    // ensureSchema 缺省 true 时同一连接可用
    db.close()
    const db2 = new DatabaseSync(':memory:')
    const wrapped = createRuntimeStore(db2)
    wrapped.createRun(ACTOR, { id: 'run_1', createdAt: T0 })
    expect(wrapped.getRun(ACTOR, 'run_1').id).toBe('run_1')
    wrapped.close()
    expect(() => wrapped.getRun(ACTOR, 'run_1')).toThrow()
  })
})
