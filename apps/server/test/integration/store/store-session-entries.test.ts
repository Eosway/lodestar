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

function claimOnRunning(s: RuntimeStore, actorId: string, runId: string, opId: string, at: string) {
  const run = s.getRun(actorId, runId)
  if (run.status === 'queued') s.updateRunStatus(actorId, runId, { status: 'running', at })
  return s.claimOperation(actorId, runId, opId, at)
}

describe('runtime store: session entries', () => {
  let store: RuntimeStore
  beforeEach(() => {
    store = openRuntimeStore(':memory:')
  })
  afterEach(() => {
    store.close()
  })

  function seedConversationRun(): void {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
  }

  it('appends user input and assistant messages with seq, internal/private separation and message.completed + entry.appended events', () => {
    seedConversationRun()
    const user = store.appendSessionEntry(ACTOR, {
      id: 'entry_1',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T1,
      kind: 'user_input',
      text: '请帮我重启设备',
    })
    expect(user.entry).toEqual({ id: 'entry_1', conversationId: 'conv_1', runId: 'run_1', seq: 1, createdAt: T1, kind: 'user_input', text: '请帮我重启设备' })
    expect(user.events.map((event) => event.type)).toEqual(['entry.appended'])
    expect(user.events[0]?.seq).toBe(2)

    const assistant = store.appendSessionEntry(ACTOR, {
      id: 'entry_2',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T2,
      kind: 'assistant_message',
      attempt: 2,
      text: '正在重启，手机 13800138000 请确认',
      toolCalls: [
        {
          operationId: 'op_1',
          toolCallId: 'tc_1',
          toolName: 'device.restart',
          toolKind: 'device.command',
          arguments: { deviceId: 'd1', password: 'ToolSecret#3' },
        },
      ],
      privateState: { reasoning: '隐藏推理-canary-1', thinkingSignature: 'sig', encrypted_content: 'enc' },
    })
    expect(assistant.entry.kind).toBe('assistant_message')
    if (assistant.entry.kind === 'assistant_message') {
      expect(assistant.entry.attempt).toBe(2)
      expect(assistant.entry.privateState).toEqual({ reasoning: '隐藏推理-canary-1', thinkingSignature: 'sig', encrypted_content: 'enc' })
      expect(assistant.entry.text).not.toContain('13800138000')
      expect(assistant.entry.toolCalls[0]?.arguments.password).toBe('***')
    }
    expect(assistant.events.map((event) => event.type)).toEqual(['message.completed', 'entry.appended'])
    expect(assistant.events[0]?.seq).toBe(3)
    expect(assistant.events[1]?.seq).toBe(4)

    // 公开读：无私有字段、无隐藏推理，投影重新脱敏
    const page = store.listConversationEntriesForActor(ACTOR, 'conv_1')
    expect(page.entries).toHaveLength(2)
    expect(page.nextAfterSeq).toBeNull()
    const pageJson = JSON.stringify(page)
    expect(pageJson).not.toContain('隐藏推理-canary-1')
    expect(pageJson).not.toContain('ToolSecret#3')
    expect(pageJson).not.toContain('13800138000')
    const assistantView = page.entries[1]
    expect(assistantView?.kind).toBe('assistant_message')
    if (assistantView?.kind === 'assistant_message') {
      expect('attempt' in assistantView).toBe(false)
      expect('privateState' in assistantView).toBe(false)
      expect(assistantView.toolCalls[0]?.toolCallId).toBe('tc_1')
    }

    // 内部读：原样复原（含私有状态/attempt/脱敏后正文）
    const internal = store.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'entry_2')
    expect(internal).toEqual(assistant.entry)
    const internalPage = store.listConversationEntriesInternalForActor(ACTOR, 'conv_1')
    expect(internalPage.entries[1]).toEqual(assistant.entry)
    expect(codeOf(() => store.getSessionEntryInternalForActor(OTHER, 'conv_1', 'entry_2'))).toBe('not_owned')
    expect(codeOf(() => store.listConversationEntriesForActor(OTHER, 'conv_1'))).toBe('not_owned')
    expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_missing'))).toBe('not_found')
  })

  it('appends tool_result, system_revision and summary entries with whitelist views and internal roundtrip', () => {
    seedConversationRun()
    store.createOperation(ACTOR, {
      id: 'op_1',
      runId: 'run_1',
      toolName: 'device.restart',
      toolKind: 'device.command',
      riskLevel: 'R2',
      argsRaw: {},
      createdAt: T1,
    })
    // A-03-r1：tool_result 只能绑定到已确定终态且状态一致的操作。
    claimOnRunning(store, ACTOR, 'run_1', 'op_1', T1)
    store.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: true } })
    store.appendSessionEntry(ACTOR, { id: 'entry_1', conversationId: 'conv_1', runId: 'run_1', createdAt: T1, kind: 'user_input', text: 'u1' })
    store.appendSessionEntry(ACTOR, { id: 'entry_2', conversationId: 'conv_1', runId: 'run_1', createdAt: T1, kind: 'user_input', text: 'u2' })
    store.appendSessionEntry(ACTOR, { id: 'entry_3', conversationId: 'conv_1', runId: 'run_1', createdAt: T1, kind: 'user_input', text: 'u3' })

    const longText = `13800138000 ${'B'.repeat(9000)}`
    const toolResult = store.appendSessionEntry(ACTOR, {
      id: 'entry_4',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T2,
      kind: 'tool_result',
      operationId: 'op_1',
      status: 'succeeded',
      text: longText,
      chart: { kind: 'line', title: 't', x: ['a', 'b'], series: [{ name: 's', y: [1, 2] }] },
    })
    expect(toolResult.entry.kind).toBe('tool_result')
    if (toolResult.entry.kind === 'tool_result') {
      expect(toolResult.entry.truncated).toBe(true)
      expect(toolResult.entry.isError).toBe(false)
      expect(toolResult.entry.text).not.toContain('13800138000')
      expect(toolResult.entry.text).toContain('138****8000')
      expect(Buffer.byteLength(toolResult.entry.text, 'utf8')).toBeLessThanOrEqual(8 * 1024)
    }
    expect(toolResult.events.map((event) => event.type)).toEqual(['entry.appended'])
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_bad',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T2,
          kind: 'tool_result',
          operationId: 'op_1',
          status: 'succeeded',
          text: 'x',
          code: 'OPERATION_OUTCOME_UNKNOWN',
        })
      )
    ).toBe('unknown_outcome_not_allowed')
    // A-03：tool_result 必须关联存在、同 run、同归属的操作
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_missing_op',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T2,
          kind: 'tool_result',
          operationId: 'op_missing',
          status: 'succeeded',
          text: 'x',
        })
      )
    ).toBe('invalid_input')
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_no_run',
          conversationId: 'conv_1',
          createdAt: T2,
          kind: 'tool_result',
          operationId: 'op_1',
          status: 'succeeded',
          text: 'x',
        })
      )
    ).toBe('invalid_input')
    store.createRun(OTHER, { id: 'run_b', conversationId: 'conv_b', createdAt: T0 })
    expect(
      codeOf(() =>
        store.appendSessionEntry(OTHER, {
          id: 'entry_other_op',
          conversationId: 'conv_b',
          runId: 'run_b',
          createdAt: T2,
          kind: 'tool_result',
          operationId: 'op_1',
          status: 'succeeded',
          text: 'x',
        })
      )
    ).toBe('not_owned')
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_bad2',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T2,
          kind: 'tool_result',
          operationId: 'op_1',
          status: 'unknown' as never,
          text: 'x',
        })
      )
    ).toBe('invalid_input')

    const revision = store.appendSessionEntry(ACTOR, {
      id: 'entry_5',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T2,
      kind: 'system_revision',
      revision: 3,
      changedSections: [
        { id: 'core', order: 1 },
        { id: 'tools', order: 2 },
      ],
      toolsAdded: ['device.restart'],
      toolsRemoved: [],
    })
    expect(revision.entry.kind).toBe('system_revision')
    if (revision.entry.kind === 'system_revision') {
      expect(revision.entry.toolsAdded).toEqual(['device.restart'])
      expect('toolsRemoved' in revision.entry).toBe(false)
    }
    expect(store.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'entry_5')).toEqual(revision.entry)

    const summary = store.appendSessionEntry(ACTOR, {
      id: 'entry_6',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T3,
      kind: 'summary',
      attempt: 1,
      summaryId: 'sum_1',
      fromSeq: 1,
      toSeq: 3,
      coversCount: 3,
      strategy: 'rolling-model-v1',
      generatedAt: T3,
      model: 'm1',
      budget: 2048,
      text: '内部摘要正文-canary-2',
    })
    expect(summary.entry.kind).toBe('summary')
    if (summary.entry.kind === 'summary') {
      expect(summary.entry.attempt).toBe(1)
      expect(summary.entry.budget).toBe(2048)
      expect(summary.entry.text).toBe('内部摘要正文-canary-2')
    }
    const page = store.listConversationEntriesForActor(ACTOR, 'conv_1')
    const summaryView = page.entries[5]
    expect(summaryView).toEqual({
      id: 'entry_6',
      conversationId: 'conv_1',
      runId: 'run_1',
      seq: 6,
      createdAt: T3,
      kind: 'summary',
      summaryId: 'sum_1',
      fromSeq: 1,
      toSeq: 3,
      coversCount: 3,
      strategy: 'rolling-model-v1',
      generatedAt: T3,
      model: 'm1',
    })
    expect(JSON.stringify(page)).not.toContain('内部摘要正文-canary-2')
    expect(JSON.stringify(page)).not.toContain('"budget"')
    expect(store.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'entry_6')).toEqual(summary.entry)
    expect(store.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'entry_4')).toEqual(toolResult.entry)

    // 覆盖范围非法 → 拒绝，不消耗 seq、不推进 lastEventSeq
    const seqBefore = store.getRun(ACTOR, 'run_1').lastEventSeq
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_bad_sum',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T4,
          kind: 'summary',
          attempt: 1,
          summaryId: 'sum_bad',
          fromSeq: 1,
          toSeq: 3,
          coversCount: 2,
          strategy: 'rolling-model-v1',
          generatedAt: T4,
          budget: 100,
          text: 'x',
        })
      )
    ).toBe('summary_coverage_invalid')
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_overlap',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T4,
          kind: 'summary',
          attempt: 1,
          summaryId: 'sum_overlap',
          fromSeq: 2,
          toSeq: 4,
          coversCount: 3,
          strategy: 'rolling-model-v1',
          generatedAt: T4,
          budget: 100,
          text: 'x',
        })
      )
    ).toBe('summary_coverage_invalid')
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(seqBefore)
    expect(store.listConversationEntriesForActor(ACTOR, 'conv_1').entries).toHaveLength(6)
  })

  it('rolls back the entry and seq when the message.completed event payload exceeds 96KiB', () => {
    seedConversationRun()
    const bigToolCalls = Array.from({ length: 6000 }, (_, index) => ({
      operationId: `op_${index}`,
      toolName: 'business.query',
      toolKind: 'business.query' as const,
      arguments: {},
    }))
    const before = store.getRun(ACTOR, 'run_1').lastEventSeq
    const draft: SessionEntryDraft = {
      id: 'entry_big',
      conversationId: 'conv_1',
      runId: 'run_1',
      createdAt: T1,
      kind: 'assistant_message',
      text: '你好',
      toolCalls: bigToolCalls,
    }
    expect(codeOf(() => store.appendSessionEntry(ACTOR, draft))).toBe('event_payload_too_large')
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(before)
    expect(store.listConversationEntriesForActor(ACTOR, 'conv_1').entries).toEqual([])
    // seq 未被占用：下一次合法写入仍得到 seq 1
    const ok = store.appendSessionEntry(ACTOR, { id: 'entry_ok', conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: '第一条' })
    expect(ok.entry.seq).toBe(1)
  })

  it('rejects assistant text over 64KiB with SessionEntryError and writes nothing', () => {
    seedConversationRun()
    expect(
      codeOf(() =>
        store.appendSessionEntry(ACTOR, {
          id: 'entry_big',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T1,
          kind: 'assistant_message',
          text: 'x'.repeat(70 * 1024),
          toolCalls: [],
        })
      )
    ).toBe('assistant_text_too_large')
    expect(store.listConversationEntriesForActor(ACTOR, 'conv_1').entries).toEqual([])
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(1)
    expect(codeOf(() => store.appendSessionEntry(ACTOR, { id: 'entry_empty', conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: '   ' }))).toBe(
      'invalid_entry'
    )
    expect(
      codeOf(() => store.appendSessionEntry(ACTOR, { id: 'entry_big2', conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: 'x'.repeat(2001) }))
    ).toBe('user_input_too_large')
  })

  it('paginates entries with afterSeq/limit, computes nextAfterSeq and validates query bounds', () => {
    seedConversationRun()
    for (let i = 1; i <= 5; i += 1) {
      store.appendSessionEntry(ACTOR, { id: `entry_${i}`, conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: `m${i}` })
    }
    const first = store.listConversationEntriesForActor(ACTOR, 'conv_1', undefined, 2)
    expect(first.entries.map((entry) => entry.seq)).toEqual([1, 2])
    expect(first.nextAfterSeq).toBe(2)
    const second = store.listConversationEntriesForActor(ACTOR, 'conv_1', first.nextAfterSeq ?? 0, 2)
    expect(second.entries.map((entry) => entry.seq)).toEqual([3, 4])
    const third = store.listConversationEntriesForActor(ACTOR, 'conv_1', second.nextAfterSeq ?? 0, 2)
    expect(third.entries.map((entry) => entry.seq)).toEqual([5])
    expect(third.nextAfterSeq).toBeNull()
    const none = store.listConversationEntriesForActor(ACTOR, 'conv_1', 5, 10)
    expect(none.entries).toEqual([])
    expect(none.nextAfterSeq).toBeNull()
    for (const bad of [-1, 1.5, Number.NaN, '1' as never]) {
      expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_1', bad, 10))).toBe('invalid_after_seq')
      expect(codeOf(() => store.listConversationEntriesInternalForActor(ACTOR, 'conv_1', { afterSeq: bad }))).toBe('invalid_after_seq')
    }
    for (const bad of [0, -1, 1.5, 201, '5' as never]) {
      expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_1', 0, bad))).toBe('invalid_limit')
      expect(codeOf(() => store.listConversationEntriesInternalForActor(ACTOR, 'conv_1', { limit: bad }))).toBe('invalid_limit')
    }
  })

  it('derives conversation seq in the write transaction with COALESCE(MAX(seq),0)+1 per conversation', () => {
    store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
    store.createRun(ACTOR, { id: 'run_2', conversationId: 'conv_2', createdAt: T0 })
    store.appendSessionEntry(ACTOR, { id: 'e1', conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: 'a' })
    store.appendSessionEntry(ACTOR, { id: 'e2', conversationId: 'conv_2', createdAt: T1, kind: 'user_input', text: 'b' })
    store.appendSessionEntry(ACTOR, { id: 'e3', conversationId: 'conv_1', createdAt: T1, kind: 'user_input', text: 'c' })
    expect(store.listConversationEntriesForActor(ACTOR, 'conv_1').entries.map((entry) => entry.seq)).toEqual([1, 2])
    expect(store.listConversationEntriesForActor(ACTOR, 'conv_2').entries.map((entry) => entry.seq)).toEqual([1])
    // 会话条目 seq 与 run 事件 seq 是两套独立序号
    expect(store.getRun(ACTOR, 'run_1').lastEventSeq).toBe(1)
    // 其它 actor 不可在同一会话里追加
    expect(codeOf(() => store.appendSessionEntry(OTHER, { id: 'e4', conversationId: 'conv_2', createdAt: T1, kind: 'user_input', text: 'x' }))).toBe(
      'not_owned'
    )
  })

  it('checks conversation ownership before validating entries query bounds (anti-enumeration)', () => {
    seedConversationRun()
    expect(codeOf(() => store.listConversationEntriesForActor(OTHER, 'conv_1', -5, 0))).toBe('not_owned')
    expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_missing', -5, 0))).toBe('not_found')
    expect(codeOf(() => store.listConversationEntriesInternalForActor(OTHER, 'conv_1', { afterSeq: -1, limit: 999999 }))).toBe('not_owned')
    expect(codeOf(() => store.listConversationEntriesInternalForActor(ACTOR, 'conv_missing', { afterSeq: -1, limit: 0 }))).toBe('not_found')
    // 合法归属 + 畸形 query → 形态错误
    expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_1', -5, 0))).toBe('invalid_after_seq')
    expect(codeOf(() => store.listConversationEntriesForActor(ACTOR, 'conv_1', 0, 0))).toBe('invalid_limit')
    expect(codeOf(() => store.listConversationEntriesInternalForActor(ACTOR, 'conv_1', { afterSeq: 0.5 }))).toBe('invalid_after_seq')
    expect(codeOf(() => store.listConversationEntriesInternalForActor(ACTOR, 'conv_1', { limit: 1001 }))).toBe('invalid_limit')
  })
})
