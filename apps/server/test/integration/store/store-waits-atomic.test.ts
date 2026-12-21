// 由 runtime-store.test.ts 按 store 子域拆分（Phase 2A：仅移动代码块与路径；断言/it 标题/测试逻辑未改）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openRuntimeStore as openRealRuntimeStore, type RuntimeStore, type SessionEntryDraft } from '../../../src/store/index.js'

const ACTOR = 'actor_a'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const EXPIRES = '2026-01-01T00:10:00.000Z'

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

describe('runtime store: W3W4 fix-1 atomic waits and replay order', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedInputOperation(runId = 'run_1', operationId = 'op_1'): void {
    store.createRun(ACTOR, { id: runId, conversationId: `conv_${runId}`, createdAt: T0 })
    store.createOperation(ACTOR, {
      id: operationId,
      runId,
      toolName: 'device.configure',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_input',
      argsRaw: { deviceId: 'd1' },
      createdAt: T1,
    })
    store.openWait(ACTOR, {
      id: `wait_${runId}`,
      runId,
      operationId,
      kind: 'input',
      createdAt: T1,
      expiresAt: EXPIRES,
      form: { missing: ['reportId'], fields: [{ path: 'reportId', required: true, schema: { type: 'string' } }] },
    })
  }

  it('submits an input and opens the next wait in one transaction, rolling back both on an invalid next wait', () => {
    seedInputOperation()
    const before = store.readRunEvents(ACTOR, 'run_1').events.length
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
          operationStatus: 'awaiting_input',
          missing: ['pin'],
          submissionId: 'inp_bad',
          idempotencyKey: 'op_1',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T2,
          nextWait: {
            id: 'wait_bad',
            runId: 'run_1',
            operationId: 'op_1',
            kind: 'input',
            createdAt: T2,
            expiresAt: T1,
            form: { missing: ['pin'], fields: [{ path: 'pin', required: true, schema: { type: 'string' } }] },
          },
        })
      )
    ).toBe('invalid_input')
    expect(store.getWait(ACTOR, 'run_1', 'wait_run_1')).toMatchObject({ status: 'open', inputVersion: 1 })
    expect(store.listWaits(ACTOR, 'run_1')).toHaveLength(1)
    expect(store.getOperation(ACTOR, 'run_1', 'op_1')).toMatchObject({ status: 'awaiting_input', inputVersion: 1, waitId: 'wait_run_1' })
    expect(store.readRunEvents(ACTOR, 'run_1').events).toHaveLength(before)

    const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_run_1', {
      operationStatus: 'awaiting_input',
      missing: ['pin'],
      submissionId: 'inp_1',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
      nextWait: {
        id: 'wait_2',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T2,
        expiresAt: EXPIRES,
        form: { missing: ['pin'], fields: [{ path: 'pin', required: true, schema: { type: 'string' } }] },
      },
    })
    expect(submitted.replayed).toBe(false)
    expect(submitted.waitOpened).toMatchObject({ id: 'wait_2', status: 'open', inputVersion: 2 })
    expect(store.getWait(ACTOR, 'run_1', 'wait_run_1').status).toBe('submitted')
    expect(store.getOperation(ACTOR, 'run_1', 'op_1')).toMatchObject({ status: 'awaiting_input', inputVersion: 2, waitId: 'wait_2' })
    expect(store.listWaits(ACTOR, 'run_1').map((wait) => `${wait.id}:${wait.status}`)).toEqual(['wait_run_1:submitted', 'wait_2:open'])
    expect(store.readRunEvents(ACTOR, 'run_1').events.map((event) => event.type)).toEqual(expect.arrayContaining(['input.submitted', 'wait.opened']))
  })

  it('commits operations, assistant entry and waits in one applyToolBatch transaction, rolling back everything if a wait is invalid', () => {
    store.createRun(ACTOR, { id: 'run_b', conversationId: 'conv_b', createdAt: T0 })
    store.updateRunStatus(ACTOR, 'run_b', { status: 'running', at: T1 })
    const operation = {
      id: 'op_a',
      runId: 'run_b',
      toolName: 'device.configure',
      toolKind: 'device.command' as const,
      riskLevel: 'R2' as const,
      status: 'awaiting_input' as const,
      argsRaw: {},
      createdAt: T1,
    }
    const applied = store.applyToolBatch(ACTOR, 'run_b', {
      operations: [operation],
      entries: [
        {
          draft: {
            id: 'entry_a',
            conversationId: 'conv_b',
            createdAt: T1,
            runId: 'run_b',
            kind: 'assistant_message' as const,
            text: '',
            toolCalls: [{ operationId: 'op_a', toolName: 'device.configure', toolKind: 'device.command' as const, arguments: {} }],
          },
        },
      ],
      waits: [
        {
          id: 'wait_a',
          runId: 'run_b',
          operationId: 'op_a',
          kind: 'input' as const,
          createdAt: T1,
          expiresAt: EXPIRES,
          form: { missing: ['token'], fields: [{ path: 'token', required: true as const, schema: { type: 'string' } }] },
        },
      ],
    })
    expect(applied.waits).toMatchObject([{ id: 'wait_a', status: 'open' }])
    expect(applied.operations).toMatchObject([{ id: 'op_a', waitId: 'wait_a' }])
    expect(applied.entries).toMatchObject([{ id: 'entry_a', kind: 'assistant_message' }])
    const eventsBefore = store.readRunEvents(ACTOR, 'run_b').events.length

    expect(
      codeOf(() =>
        store.applyToolBatch(ACTOR, 'run_b', {
          operations: [
            {
              ...operation,
              id: 'op_b',
              argsRaw: {},
            },
          ],
          entries: [
            {
              draft: {
                id: 'entry_b',
                conversationId: 'conv_b',
                createdAt: T1,
                runId: 'run_b',
                kind: 'assistant_message',
                text: 'partial',
                toolCalls: [{ operationId: 'op_b', toolName: 'device.configure', toolKind: 'device.command', arguments: {} }],
              },
            },
          ],
          waits: [
            {
              id: 'wait_b',
              runId: 'run_b',
              operationId: 'op_b',
              kind: 'input',
              createdAt: T1,
              expiresAt: T0,
              form: { missing: ['token'], fields: [{ path: 'token', required: true, schema: { type: 'string' } }] },
            },
          ],
        })
      )
    ).toBe('invalid_input')
    expect(store.listOperations(ACTOR, 'run_b').map((item) => item.id)).toEqual(['op_a'])
    expect(store.listWaits(ACTOR, 'run_b').map((item) => item.id)).toEqual(['wait_a'])
    const entries = store.listConversationEntriesInternalForActor(ACTOR, 'conv_b', { limit: 100 }).entries
    expect(entries.map((entry) => entry.id)).toEqual(['entry_a'])
    expect(store.readRunEvents(ACTOR, 'run_b').events).toHaveLength(eventsBefore)
  })

  it('replays decideWait and submitWaitInput before validating server-generated fields', () => {
    store.createRun(ACTOR, { id: 'run_ap', conversationId: 'conv_ap', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: 'op_ap',
      runId: 'run_ap',
      toolName: 'device.add',
      toolKind: 'device.command',
      riskLevel: 'R2',
      status: 'awaiting_approval',
      argsRaw: { deviceId: 'd1' },
      createdAt: T1,
    })
    store.openWait(ACTOR, {
      id: 'wait_ap',
      runId: 'run_ap',
      operationId: 'op_ap',
      kind: 'approval',
      createdAt: T1,
      expiresAt: EXPIRES,
      summary: '确认执行工具 新增设备',
      argsRedacted: { deviceId: 'd1' },
    })
    const first = store.decideWait(ACTOR, 'run_ap', 'wait_ap', { decisionId: 'dec_1', action: 'approve', decidedAt: T2 })
    expect(first.replayed).toBe(false)
    const replay = store.decideWait(ACTOR, 'run_ap', 'wait_ap', { decisionId: '', action: 'approve', decidedAt: 'bad-time' })
    expect(replay.replayed).toBe(true)
    expect(replay.decision.id).toBe('dec_1')
    expect(replay.events).toEqual([])

    seedInputOperation('run_in', 'op_in')
    const submitted = store.submitWaitInput(ACTOR, 'run_in', 'wait_run_in', {
      operationStatus: 'ready',
      submissionId: 'inp_1',
      idempotencyKey: 'op_in',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
    })
    expect(submitted.replayed).toBe(false)
    const replayInput = store.submitWaitInput(ACTOR, 'run_in', 'wait_run_in', {
      submissionId: '',
      idempotencyKey: 'op_in',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: 'not-a-time',
    })
    expect(replayInput.replayed).toBe(true)
    expect(replayInput.submission.id).toBe('inp_1')
    expect(replayInput.events).toEqual([])
  })

  it('requires explicit server-side validation status for a new ready submission', () => {
    seedInputOperation('run_req', 'op_req')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_req', 'wait_run_req', {
          operationId: 'ignored',
          submissionId: 'inp_req',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T2,
        } as never)
      )
    ).toBe('invalid_wait_input')
    expect(store.getWait(ACTOR, 'run_req', 'wait_run_req').status).toBe('open')
    expect(store.getOperation(ACTOR, 'run_req', 'op_req').inputVersion).toBe(1)
  })
})
