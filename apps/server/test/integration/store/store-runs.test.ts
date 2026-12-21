// 由 runtime-store.test.ts 按 store 子域拆分（Phase 2A：仅移动代码块与路径；断言/it 标题/测试逻辑未改）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openRuntimeStore as openRealRuntimeStore, type RuntimeStore, type SessionEntryDraft } from '../../../src/store/index.js'

const ACTOR = 'actor_a'
const OTHER = 'actor_b'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'
const T4 = '2026-01-01T00:00:04.000Z'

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

describe('runtime store: runs', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  it('creates a queued run with seq 1 run.status event and no null keys', () => {
    const { run, event } = store.createRun(ACTOR, { id: 'run_1', createdAt: T0 })
    expect(run).toEqual({
      id: 'run_1',
      actorId: ACTOR,
      status: 'queued',
      createdAt: T0,
      updatedAt: T0,
      waitingCount: 0,
      lastEventSeq: 1,
    })
    expect('conversationId' in run).toBe(false)
    expect('startedAt' in run).toBe(false)
    expect('endedAt' in run).toBe(false)
    expect('failure' in run).toBe(false)
    expect(event).toEqual({ v: 2, seq: 1, runId: 'run_1', type: 'run.status', at: T0, payload: { status: 'queued', waitingCount: 0 } })
  })

  it('enforces ownership with distinguishable not_found / not_owned and never leaks another actor view', () => {
    store.createRun(ACTOR, { id: 'run_1', createdAt: T0 })
    expect(codeOf(() => store.getRun(OTHER, 'run_1'))).toBe('not_owned')
    expect(codeOf(() => store.getRun(ACTOR, 'run_missing'))).toBe('not_found')
    expect(codeOf(() => store.getRunSnapshot(OTHER, 'run_1'))).toBe('not_owned')
    expect(codeOf(() => store.updateRunStatus(OTHER, 'run_1', { status: 'running', at: T1 }))).toBe('not_owned')
  })

  it('allows only one active run per conversation and permits a new one after terminal', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    expect(codeOf(() => store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_1', createdAt: T1 }))).toBe('active_run_exists')
    // 不同会话互不影响
    store.createRun(ACTOR, { id: 'run_3', conversationId: 'conv_2', createdAt: T1 })
    expect(codeOf(() => store.createRun(OTHER, { id: 'run_x', conversationId: 'conv_1', createdAt: T1 }))).toBe('not_owned')
    store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: '完成', at: T2 })
    const next = store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_1', createdAt: T3 })
    expect(next.run.status).toBe('queued')
    expect(next.event.seq).toBe(1)
  })

  it('reports duplicate run id as conflict instead of active_run_exists', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: 'ok', at: T1 })
    // 终态后复用同一 run id：主键冲突 → conflict
    expect(codeOf(() => store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T2 }))).toBe('conflict')
    // 无会话的同 id 冲突同样是 conflict
    store.createRun(ACTOR, { id: 'run_2', createdAt: T1 })
    expect(codeOf(() => store.createRun(ACTOR, { id: 'run_2', createdAt: T2 }))).toBe('conflict')
    // 同会话不同 id 的活动 run 冲突仍是 active_run_exists
    store.createRun(ACTOR, { id: 'run_3', conversationId: 'conv_3', createdAt: T1 })
    expect(codeOf(() => store.createRun(ACTOR, { id: 'run_4', conversationId: 'conv_3', createdAt: T2 }))).toBe('active_run_exists')
  })

  it('transitions non-terminal statuses, emits run.finished once and rejects terminal rewrites', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    const running = store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T1 })
    expect(running.run.startedAt).toBe(T1)
    expect(running.event.type).toBe('run.status')
    const waiting = store.updateRunStatus(ACTOR, 'run_1', { status: 'waiting', at: T2, cancelRequestedAt: T2 })
    expect(waiting.run.cancelRequestedAt).toBe(T2)
    expect(waiting.event.payload).toEqual({ status: 'waiting', waitingCount: 0, cancelRequestedAt: T2 })
    const completed = store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', answer: '最终答复', at: T3 })
    expect(completed.run.status).toBe('completed')
    expect(completed.run.answer).toBe('最终答复')
    expect(completed.run.endedAt).toBe(T3)
    expect(completed.run.cancelRequestedAt).toBe(T2)
    expect(completed.event.type).toBe('run.finished')
    expect(completed.event.payload).toEqual({ status: 'completed', answer: '最终答复', cancelRequestedAt: T2 })
    expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'cancelled', at: T4 }))).toBe('run_terminal')
    expect(completed.run.lastEventSeq).toBe(4)
    expect(store.readRunEvents(ACTOR, 'run_1').events.map((event) => event.seq)).toEqual([1, 2, 3, 4])
  })

  it('validates failure shape and keeps cancelRequestedAt through terminal states', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'failed', at: T1 }))).toBe('invalid_input')
    expect(
      codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'completed', failure: { code: 'INTERNAL', message: 'x', retryable: false }, at: T1 }))
    ).toBe('invalid_input')
    expect(codeOf(() => store.updateRunStatus(ACTOR, 'run_1', { status: 'running', answer: 'x', at: T1 }))).toBe('invalid_input')
    const failed = store.updateRunStatus(ACTOR, 'run_1', {
      status: 'failed',
      at: T2,
      cancelRequestedAt: T1,
      failure: { code: 'UPSTREAM_UNAVAILABLE', message: '上游不可达', retryable: true },
    })
    expect(failed.run.failure).toEqual({ code: 'UPSTREAM_UNAVAILABLE', message: '上游不可达', retryable: true })
    expect(failed.event.payload).toEqual({
      status: 'failed',
      failure: { code: 'UPSTREAM_UNAVAILABLE', message: '上游不可达', retryable: true },
      cancelRequestedAt: T1,
    })
  })
})
