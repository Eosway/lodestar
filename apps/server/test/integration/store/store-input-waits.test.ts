// 由 runtime-store.test.ts 按 store 子域拆分（Phase 2A：仅移动代码块与路径；断言/it 标题/测试逻辑未改）。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openRuntimeStore as openRealRuntimeStore, requestBodyDigest, type RuntimeStore, type SessionEntryDraft } from '../../../src/store/index.js'

const ACTOR = 'actor_a'
const OTHER = 'actor_b'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'
const T4 = '2026-01-01T00:00:04.000Z'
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

const tempDirs: string[] = []

function tempDbPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `lodestar-${prefix}-`))
  tempDirs.push(dir)
  return join(dir, 'runtime.db')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('runtime store: input waits, submissions and idempotency', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedInputOp(): void {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createOperation(ACTOR, {
      id: 'op_1',
      runId: 'run_1',
      toolName: 'report.query',
      toolKind: 'business.query',
      riskLevel: 'R0',
      status: 'awaiting_input',
      argsRaw: { deviceId: 'd1' },
      secretFieldPaths: ['password'],
      createdAt: T1,
    })
  }

  function openInput(waitId = 'wait_1'): void {
    store.openWait(ACTOR, {
      id: waitId,
      runId: 'run_1',
      operationId: 'op_1',
      kind: 'input',
      createdAt: T1,
      expiresAt: EXPIRES,
      form: {
        missing: ['reportId', 'password'],
        fields: [
          {
            path: 'reportId',
            label: '报表编号',
            schema: {
              type: 'string',
              title: '一二三四五六七八九十',
              $ref: 'https://evil.example/x',
              minimum: 1,
              'x-internal': 'canary',
              enum: ['a', 'b'],
              default: 'a',
            } as Record<string, unknown>,
          },
          { path: 'password', label: '口令', secret: true, schema: { type: 'string', description: 'd' } },
          { path: 'note', label: '备注', schema: { type: 'string' } },
        ],
      },
    })
  }

  it('sanitizes the wait form through the schema subset whitelist and marks required/secret flags', () => {
    seedInputOp()
    openInput()
    const wait = store.getWait(ACTOR, 'run_1', 'wait_1')
    expect(wait.kind).toBe('input')
    if (wait.kind !== 'input') throw new Error('expected input wait')
    expect(wait.form.missing).toEqual(['reportId', 'password'])
    const first = wait.form.fields[0]
    expect(first?.required).toBe(true)
    expect(Array.from(String(first?.schema.title))).toHaveLength(8)
    expect(first?.schema).not.toHaveProperty('$ref')
    expect(first?.schema).not.toHaveProperty('minimum')
    expect(first?.schema).not.toHaveProperty('x-internal')
    expect(first?.schema).toMatchObject({ type: 'string', enum: ['a', 'b'], default: 'a' })
    expect(wait.form.fields[1]?.secret).toBe(true)
    expect(store.getOperation(ACTOR, 'run_1', 'op_1').waitId).toBe('wait_1')
    const events = store.readRunEvents(ACTOR, 'run_1').events
    expect(events.map((event) => event.type)).toEqual(['run.status', 'operation.updated', 'wait.opened', 'operation.updated'])
  })

  it('validates inputVersion, idempotency key binding and body digest rules', () => {
    seedInputOp()
    openInput()
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: T2,
        })
      )
    ).toBe('wait_input_version_conflict')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          idempotencyKey: 'not-op',
          inputVersion: 1,
          values: {},
          submittedAt: T2,
        })
      )
    ).toBe('invalid_idempotency_key')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          idempotencyKey: 'x'.repeat(129),
          inputVersion: 1,
          values: {},
          submittedAt: T2,
        })
      )
    ).toBe('invalid_idempotency_key')
    expect(
      codeOf(() =>
        store.submitWaitInput(OTHER, 'run_1', 'wait_1', { operationStatus: 'ready', submissionId: 'inp_1', inputVersion: 1, values: {}, submittedAt: T2 })
      )
    ).toBe('not_owned')
    // 规范化摘要对键顺序不敏感
    expect(requestBodyDigest(1, { a: 1, b: { c: 2, d: 3 } })).toBe(requestBodyDigest(1, { b: { d: 3, c: 2 }, a: 1 }))
    expect(requestBodyDigest(1, { a: 1 })).not.toBe(requestBodyDigest(2, { a: 1 }))
  })

  it('submits once, bumps inputVersion, redacts secret values publicly and replays immutable idempotent requests', () => {
    seedInputOp()
    openInput()
    const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
      operationStatus: 'ready',
      submissionId: 'inp_1',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { reportId: 'r1', password: 'TopSecret#9', note: 'Bearer abcdefghijklmnop' },
      submittedAt: T2,
    })
    expect(submitted.replayed).toBe(false)
    expect(submitted.submission).toEqual({
      id: 'inp_1',
      waitId: 'wait_1',
      operationId: 'op_1',
      inputVersion: 2,
      operationStatus: 'ready',
      submittedAt: T2,
      submittedBy: ACTOR,
    })
    expect('runId' in submitted.submission).toBe(false)
    expect(submitted.wait.status).toBe('submitted')
    expect(submitted.operation.status).toBe('ready')
    expect(submitted.operation.inputVersion).toBe(2)
    expect(submitted.operation.waitId).toBeUndefined()
    expect(submitted.events.map((event) => event.type)).toEqual(['input.submitted', 'wait.closed', 'operation.updated'])
    expect(submitted.events.map((event) => event.seq)).toEqual([5, 6, 7])
    const publicJson = JSON.stringify([submitted, store.readRunEvents(ACTOR, 'run_1'), store.getRunSnapshot(ACTOR, 'run_1')])
    expect(publicJson).not.toContain('TopSecret#9')
    expect(publicJson).not.toContain('abcdefghijklmnop')

    // 同 key 不同键顺序、同值 → 重放同一回执
    const replay = store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
      operationStatus: 'ready',
      submissionId: 'inp_other',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { note: 'Bearer abcdefghijklmnop', password: 'TopSecret#9', reportId: 'r1' },
      submittedAt: T4,
    })
    expect(replay.replayed).toBe(true)
    expect(replay.submission).toEqual(submitted.submission)
    expect(replay.events).toEqual([])
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(7)
    // 同 key 不同体 → 幂等冲突
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_2',
          idempotencyKey: 'op_1',
          inputVersion: 1,
          values: { reportId: 'r2', password: 'TopSecret#9' },
          submittedAt: T4,
        })
      )
    ).toBe('idempotency_key_conflict')
    // 无幂等键 + 错误版本（≠ wait 绑定的 1）→ 版本冲突先于「已提交」闭合
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_3',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: T4,
        })
      )
    ).toBe('wait_input_version_conflict')
    // 无幂等键 + 绑定版本 1 的另一次提交 → 已提交（wait_already_submitted）
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_4',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T4,
        })
      )
    ).toBe('wait_already_submitted')
  })

  it('does not persist plaintext secret values in the redacted copy of submitted values', () => {
    const path = tempDbPath('secret')
    const fileStore = openRuntimeStore(path)
    try {
      fileStore.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      fileStore.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'report.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'awaiting_input',
        argsRaw: { deviceId: 'd1' },
        secretFieldPaths: ['password'],
        createdAt: T1,
      })
      fileStore.openWait(ACTOR, {
        id: 'wait_1',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['password'],
          fields: [
            { path: 'password', secret: true, schema: { type: 'string' } },
            { path: 'reportId', schema: { type: 'string' } },
          ],
        },
      })
      fileStore.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        inputVersion: 1,
        values: { password: 'TopSecret#9', reportId: 'r1' },
        submittedAt: T2,
      })
      const reader = new DatabaseSync(path)
      const inputRow = reader
        .prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_1') as unknown as {
        values_redacted: string
        values_internal: string
      }
      expect(JSON.parse(inputRow.values_redacted).password).toBe('***')
      expect(inputRow.values_redacted).not.toContain('TopSecret#9')
      expect(inputRow.values_internal).toContain('TopSecret#9')
      const visibleCols = (reader.prepare('PRAGMA table_info(runtime_session_entries)').all() as unknown as { name: string }[]).map((row) => row.name)
      expect(visibleCols).not.toContain('private_state')
      expect(visibleCols).not.toContain('summary_text')
      expect(visibleCols).not.toContain('assistant_attempt')
      reader.close()
    } finally {
      fileStore.close()
    }
  })

  it('rejects structured schema errors atomically and still advances only for missing-only revalidation', () => {
    seedInputOp()
    openInput()
    const eventsBefore = store.readRunEvents(ACTOR, 'run_1', { limit: 100 }).lastEventSeq
    let failed: unknown
    try {
      store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        submissionId: 'inp_bad',
        inputVersion: 1,
        values: { reportId: 'r1' },
        submittedAt: T2,
        operationStatus: 'awaiting_input',
        missing: ['password'],
        schemaErrors: [{ path: '/password', message: '长度低于允许下限', keyword: 'minLength' }],
      })
    } catch (error) {
      failed = error
    }
    expect(failed).toMatchObject({
      code: 'invalid_wait_input',
      waitInputDetails: {
        missing: ['password'],
        errors: [{ path: '/password', message: '长度低于允许下限', keyword: 'minLength' }],
      },
    })
    expect(store.getOperation(ACTOR, 'run_1', 'op_1')).toMatchObject({ status: 'awaiting_input', inputVersion: 1 })
    expect(store.getWait(ACTOR, 'run_1', 'wait_1')).toMatchObject({ status: 'open', inputVersion: 1 })
    expect(store.readRunEvents(ACTOR, 'run_1', { limit: 100 }).lastEventSeq).toBe(eventsBefore)

    const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
      submissionId: 'inp_1',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
      operationStatus: 'awaiting_input',
      missing: ['password'],
    })
    expect(submitted.submission.operationStatus).toBe('awaiting_input')
    expect(submitted.submission.missing).toEqual(['password'])
    expect(submitted.submission).not.toHaveProperty('validationErrors')
    expect(submitted.operation.status).toBe('awaiting_input')
    expect(submitted.operation.inputVersion).toBe(2)
    // 新版本上重新开新等待，绑定 version 2
    const reopened = store.openWait(ACTOR, {
      id: 'wait_2',
      runId: 'run_1',
      operationId: 'op_1',
      kind: 'input',
      createdAt: T2,
      expiresAt: EXPIRES,
      form: { missing: ['password'], fields: [{ path: 'password', secret: true, schema: { type: 'string' } }] },
    })
    expect(reopened.wait.inputVersion).toBe(2)
    expect(openedInputVersion(store)).toBe(2)
  })

  function openedInputVersion(s: RuntimeStore): number {
    return s.getWait(ACTOR, 'run_1', 'wait_2').inputVersion
  }

  it('rejects submissions after expiry and lets expired input waits close the operation', () => {
    seedInputOp()
    openInput()
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_late',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: EXPIRES,
        })
      )
    ).toBe('wait_expired')
    const closed = store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'expired', at: EXPIRES })
    expect(closed.operation.status).toBe('expired')
    expect(closed.operation.outcome).toEqual({ kind: 'expired', outbound: false, waitId: 'wait_1' })
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_late',
          inputVersion: 1,
          values: { reportId: 'r1' },
          submittedAt: T4,
        })
      )
    ).toBe('wait_expired')
  })

  it('checks run and wait ownership before validating submission body and idempotency key (anti-enumeration)', () => {
    seedInputOp()
    openInput()
    const malformed = {
      submissionId: '',
      submittedAt: 'not-a-time',
      inputVersion: 0,
      values: [] as never,
      idempotencyKey: '',
      operationStatus: 'bogus' as never,
      missing: 'x' as never,
    }
    expect(codeOf(() => store.submitWaitInput(OTHER, 'run_1', 'wait_1', malformed))).toBe('not_owned')
    expect(codeOf(() => store.submitWaitInput(ACTOR, 'run_missing', 'wait_1', malformed))).toBe('not_found')
    expect(codeOf(() => store.submitWaitInput(ACTOR, 'run_1', 'wait_missing', malformed))).toBe('not_found')
    // OTHER + 错误幂等键/畸形 body 仍返回 not_owned，不先抛 invalid_idempotency_key / invalid_wait_input
    expect(
      codeOf(() =>
        store.submitWaitInput(OTHER, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          inputVersion: 1,
          values: {},
          submittedAt: T2,
          idempotencyKey: 'wrong-key',
        })
      )
    ).toBe('not_owned')
    // 合法归属 + 畸形 body/header → invalid_*
    expect(codeOf(() => store.submitWaitInput(ACTOR, 'run_1', 'wait_1', malformed))).toBe('invalid_wait_input')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          inputVersion: 1,
          values: {},
          submittedAt: T2,
          idempotencyKey: '',
        })
      )
    ).toBe('invalid_idempotency_key')
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_1',
          inputVersion: 1,
          values: {},
          submittedAt: T2,
          idempotencyKey: 'wrong-key',
        })
      )
    ).toBe('invalid_idempotency_key')
    expect(store.getWait(ACTOR, 'run_1', 'wait_1').status).toBe('open')
  })

  it('checks inputVersion before the already-submitted closure while replaying immutable idempotent records first', () => {
    seedInputOp()
    openInput()
    store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
      operationStatus: 'ready',
      submissionId: 'inp_1',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T2,
    })
    // 已 submitted + 错版本（2 ≠ wait 绑定 1）→ 版本冲突，而不是 wait_already_submitted
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_2',
          inputVersion: 2,
          values: { reportId: 'r2' },
          submittedAt: T3,
        })
      )
    ).toBe('wait_input_version_conflict')
    // 已 submitted + 绑定版本 1 的另一次提交（无幂等记录命中）→ wait_already_submitted
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_3',
          inputVersion: 1,
          values: { reportId: 'r2' },
          submittedAt: T3,
        })
      )
    ).toBe('wait_already_submitted')
    // 不可变幂等记录优先于版本检查：同 key 同 body（哪怕之后又带 submittedAt/新版本）→ 200 重放；同 key 异 body → 幂等冲突
    const replay = store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
      operationStatus: 'ready',
      submissionId: 'inp_4',
      idempotencyKey: 'op_1',
      inputVersion: 1,
      values: { reportId: 'r1' },
      submittedAt: T4,
    })
    expect(replay.replayed).toBe(true)
    expect(replay.submission.id).toBe('inp_1')
    expect(replay.events).toEqual([])
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_5',
          idempotencyKey: 'op_1',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: T3,
        })
      )
    ).toBe('idempotency_key_conflict')
  })

  it('rejects expired waits before version conflicts for both open-past-expiry and closed-expired waits', () => {
    seedInputOp()
    openInput()
    // open 但 submittedAt 已到/过 expiresAt + 错版本 → wait_expired（到期检查先于版本）
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_late',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: EXPIRES,
        })
      )
    ).toBe('wait_expired')
    expect(store.getWait(ACTOR, 'run_1', 'wait_1').status).toBe('open')
    // 已结算为 expired + 错版本 → wait_expired（expired 状态先于版本）
    store.closeWait(ACTOR, 'run_1', 'wait_1', { status: 'expired', at: EXPIRES })
    expect(
      codeOf(() =>
        store.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
          operationStatus: 'ready',
          submissionId: 'inp_late2',
          inputVersion: 2,
          values: { reportId: 'r1' },
          submittedAt: T4,
        })
      )
    ).toBe('wait_expired')
    expect(store.getOperation(ACTOR, 'run_1', 'op_1').status).toBe('expired')
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(store.readRunEvents(ACTOR, 'run_1').events.length)
  })

  it('keeps runtime_operation_inputs immutable through schema-level UPDATE/DELETE triggers', () => {
    const path = tempDbPath('immutable-inputs')
    const fileStore = openRuntimeStore(path)
    const reader = new DatabaseSync(path)
    try {
      fileStore.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      fileStore.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'report.query',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'awaiting_input',
        argsRaw: { deviceId: 'd1' },
        secretFieldPaths: ['profile.pin'],
        createdAt: T1,
      })
      fileStore.openWait(ACTOR, {
        id: 'wait_1',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['profile.pin'],
          fields: [
            { path: 'profile.pin', secret: true, schema: { type: 'string' } },
            { path: 'reportId', schema: { type: 'string' } },
          ],
        },
      })
      const submitted = fileStore.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        idempotencyKey: 'op_1',
        inputVersion: 1,
        values: { profile: { pin: 'PinSecret#5' }, reportId: 'r1' },
        submittedAt: T2,
      })
      expect(() => reader.prepare("UPDATE runtime_operation_inputs SET values_redacted = '{}' WHERE operation_id = 'op_1'").run()).toThrow(
        /runtime_operation_inputs_immutable/
      )
      expect(() => reader.prepare("DELETE FROM runtime_operation_inputs WHERE operation_id = 'op_1'").run()).toThrow(/runtime_operation_inputs_immutable/)
      const row = reader
        .prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_1') as unknown as {
        values_redacted: string
        values_internal: string
      }
      expect(JSON.parse(row.values_redacted)).toEqual({ profile: { pin: '***' }, reportId: 'r1' })
      expect(row.values_redacted).not.toContain('PinSecret#5')
      // 插入/幂等重放不受触发器影响
      const replay = fileStore.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        operationStatus: 'ready',
        submissionId: 'inp_other',
        idempotencyKey: 'op_1',
        inputVersion: 1,
        values: { reportId: 'r1', profile: { pin: 'PinSecret#5' } },
        submittedAt: T4,
      })
      expect(replay.replayed).toBe(true)
      expect(replay.submission).toEqual(submitted.submission)
    } finally {
      reader.close()
      fileStore.close()
    }
  })
})
