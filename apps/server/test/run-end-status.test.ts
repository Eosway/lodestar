import { RUN_END_STATUSES, type RunEndStatus } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import { createEmit } from '../src/run/events.js'
import type { RunState } from '../src/run/contracts.js'
import { MemoryRunStore } from '../src/store/index.js'

/**
 * 词表的一致性由编译器守：少一个值就缺键，多一个值就多键。
 *
 * 这张表是「手抄的那几份」的尸体——本地写一份三值联合类型时，`expired` 在这里就编译不过。
 */
const RUN_END_KEYS: Record<RunEndStatus, true> = { completed: true, failed: true, cancelled: true, expired: true }

describe('run.end 的终态词表', () => {
  it('server 认的终态与 spec 的 RUN_END_STATUSES 是同一组', () => {
    expect(Object.keys(RUN_END_KEYS).sort()).toEqual([...RUN_END_STATUSES].sort())
  })

  it('every status spec allows lands on the state, and an unknown one does not', () => {
    for (const status of RUN_END_STATUSES) {
      const state = fakeState()
      const emit = createEmit({ store: new MemoryRunStore(), state, onFailed: () => {} })

      emit({ v: 1, runId: state.id, type: 'run.end', at: new Date().toISOString(), payload: { status } })

      expect(state.runEndStatus).toBe(status)
    }

    const state = fakeState()
    const emit = createEmit({ store: new MemoryRunStore(), state, onFailed: () => {} })
    emit({ v: 1, runId: state.id, type: 'run.end', at: new Date().toISOString(), payload: { status: 'bogus' } })

    expect(state.runEndStatus).toBeUndefined()
  })
})

/** 只为这处直测造一个最小的 run 现场：其余字段 `createEmit` 不读。 */
function fakeState(): RunState {
  return {
    id: 'run-1',
    // 这一轮没有会话，`input` 不会被读；留着是因为 `RunState` 必填（终态写历史要用它）。
    input: '查报警',
    owner: { id: 'u1', name: 'alice' },
    events: [],
    listeners: new Set(),
    endListeners: new Set(),
    controller: new AbortController(),
    pending: new Map(),
    status: 'Running',
    eventWrites: Promise.resolve(),
    finished: Promise.resolve(),
    done: false,
  }
}
