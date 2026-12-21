import { describe, expect, it } from 'vitest'

import type { SessionEntryView } from '@eosway/lodestar-spec'

import {
  ASSISTANT_TEXT_MAX_BYTES,
  EVENT_PAYLOAD_MAX_BYTES,
  FORBIDDEN_SESSION_ENTRY_FIELDS,
  SESSION_ENTRY_FIELD_SENSITIVITY,
  SESSION_ENTRY_KINDS,
  SessionEntryError,
  SUMMARY_STRATEGIES,
  SUMMARY_TEXT_MAX_BYTES,
  TOOL_ARGUMENTS_MAX_BYTES,
  TOOL_RESULT_CHART_MAX_BYTES,
  TOOL_RESULT_CHART_MAX_POINTS,
  TOOL_RESULT_CHART_MAX_SERIES,
  TOOL_RESULT_OUTCOMES,
  TOOL_RESULT_TEXT_MAX_BYTES,
  USER_INPUT_MAX_CHARS,
  createAssistantMessageEntry,
  createSummaryEntry,
  createToolResultEntry,
  createUserInputEntry,
  redact,
  redactArguments,
  redactApprovalSummary,
  redactToolProjection,
  sanitizeToolChart,
  toSessionEntryView,
  validateEventPayload,
  validateSummaryCoverage,
  type AssistantMessageEntry,
  type ForbiddenSessionEntryField,
  type SessionEntry,
  type SummaryEntry,
  type SummaryEntryInput,
  type SummaryStrategy,
} from '../../src/index.js'

const AT = '2026-12-18T00:00:00.000Z'

function base(seq: number, conversationId = 'conv_1'): { id: string; conversationId: string; seq: number; createdAt: string } {
  return { id: `ent_${seq}`, conversationId, seq, createdAt: new Date(Date.UTC(2026, 11, 18, 0, 0, seq)).toISOString() }
}

function coverageEntries(seqs: readonly number[], conversationId = 'conv_1'): SessionEntry[] {
  return seqs.map((seq) => ({ ...base(seq, conversationId), kind: 'user_input', text: `message ${seq}` }) as SessionEntry)
}

function rawSummary(seq: number, fromSeq: number, toSeq: number, overrides: Partial<SummaryEntry> = {}): SummaryEntry {
  return {
    ...base(seq),
    kind: 'summary',
    runId: 'run_1',
    attempt: 1,
    summaryId: 'sum_1',
    fromSeq,
    toSeq,
    coversCount: toSeq - fromSeq + 1,
    strategy: 'rolling-model-v1',
    generatedAt: AT,
    model: 'deepseek-chat',
    budget: 1024,
    text: 'SUMMARY_BODY_CANARY',
    ...overrides,
  }
}

// 类型级断言：私有推理键与禁用凭证键永远不能成为公开视图/持久条目字段。
type NoPrivateInView = Extract<'reasoning' | 'thinkingSignature' | 'encrypted_content' | 'privateState', keyof SessionEntryView> extends never ? true : false
const noPrivateInView: NoPrivateInView = true
type NoForbiddenFields = Extract<keyof SessionEntry, ForbiddenSessionEntryField> extends never ? true : false
const noForbiddenFields: NoForbiddenFields = true
type NoHttpSummaryKeys = Extract<'values' | 'body' | 'formValues' | 'toolArguments' | 'privateState', keyof SummaryEntryInput> extends never ? true : false
const noHttpSummaryKeys: NoHttpSummaryKeys = true

describe('W1b session entry types & sensitivity table', () => {
  it('freezes closed sets, limits and the sensitivity table', () => {
    expect(noPrivateInView).toBe(true)
    expect(noForbiddenFields).toBe(true)
    expect(noHttpSummaryKeys).toBe(true)
    expect(SESSION_ENTRY_KINDS).toEqual(['user_input', 'assistant_message', 'tool_result', 'system_revision', 'summary'])
    expect(TOOL_RESULT_OUTCOMES).toEqual(['succeeded', 'failed', 'rejected', 'expired', 'cancelled'])
    expect(TOOL_RESULT_OUTCOMES).not.toContain('unknown')
    expect(SUMMARY_STRATEGIES).toEqual(['rolling-model-v1', 'hierarchical-model-v1'])
    expect(TOOL_RESULT_TEXT_MAX_BYTES).toBe(8 * 1024)
    expect(TOOL_RESULT_CHART_MAX_BYTES).toBe(32 * 1024)
    expect(TOOL_RESULT_CHART_MAX_POINTS).toBe(200)
    expect(TOOL_RESULT_CHART_MAX_SERIES).toBe(8)
    expect(ASSISTANT_TEXT_MAX_BYTES).toBe(64 * 1024)
    expect(SUMMARY_TEXT_MAX_BYTES).toBe(64 * 1024)
    expect(EVENT_PAYLOAD_MAX_BYTES).toBe(96 * 1024)
    expect(TOOL_ARGUMENTS_MAX_BYTES).toBe(8 * 1024)
    expect(USER_INPUT_MAX_CHARS).toBe(2000)

    const row = (entryKind: string, field: string) => SESSION_ENTRY_FIELD_SENSITIVITY.find((item) => item.entryKind === entryKind && item.field === field)
    expect(row('assistant_message', 'text')?.sensitivity).toBe('owner-visible')
    expect(row('assistant_message', 'privateState')?.sensitivity).toBe('server-internal')
    expect(row('assistant_message', 'privateState.reasoning')?.sensitivity).toBe('server-internal')
    expect(row('assistant_message', 'privateState.thinkingSignature')?.sensitivity).toBe('server-internal')
    expect(row('assistant_message', 'privateState.encrypted_content')?.sensitivity).toBe('server-internal')
    expect(row('assistant_message', 'toolCalls[].arguments')?.sensitivity).toBe('owner-visible')
    expect(row('tool_result', 'text')?.sensitivity).toBe('owner-visible')
    expect(row('tool_result', 'chart')?.sensitivity).toBe('owner-visible')
    expect(row('system_revision', 'changedSections')?.sensitivity).toBe('owner-visible')
    expect(row('summary', 'text')?.sensitivity).toBe('server-internal')
    expect(row('summary', 'budget')?.sensitivity).toBe('server-internal')
    expect(row('summary', 'attempt')?.sensitivity).toBe('server-internal')
    expect(row('summary', 'strategy')?.sensitivity).toBe('owner-visible')
    for (const field of ['proofToken', 'OperationProofBinding', 'confirmationSecret', 'Authorization', 'secretFormValues']) {
      expect(row('*', field)?.sensitivity).toBe('secret-never-store')
    }
    expect(FORBIDDEN_SESSION_ENTRY_FIELDS).toEqual(expect.arrayContaining(['proofToken', 'OperationProofBinding', 'confirmationSecret', 'Authorization']))
  })
})

describe('W1b hidden assistant private state isolation (B1)', () => {
  it('keeps private reasoning in privateState only and never in view/log serialization', () => {
    const entry = createAssistantMessageEntry({
      ...base(2),
      attempt: 1,
      text: '我会先检查设备状态。',
      toolCalls: [
        {
          operationId: 'op_1',
          toolCallId: 'call_1',
          toolName: 'device.add',
          toolKind: 'business.command',
          arguments: {
            deviceId: 'dev-1',
            password: 'ARG_PASSWORD_CANARY',
            nested: { apiKey: 'ARG_KEY_CANARY', phone: '13812345678' },
          },
          argsSummary: { password: 'SUMMARY_SECRET_CANARY', note: '联系 13812345678' },
          argsRedacted: { token: 'ARGS_REDACTED_CANARY', tokenCount: 3 },
        },
      ],
      privateState: {
        reasoning: 'REASONING_CANARY_7f',
        thinkingSignature: 'THINKING_SIG_CANARY_9a',
        encrypted_content: 'ENC_CANARY_3c',
      },
    })

    // 私有状态只存独立字段；可见字段不含 secret/私有金丝雀。
    expect(entry.privateState).toEqual({
      reasoning: 'REASONING_CANARY_7f',
      thinkingSignature: 'THINKING_SIG_CANARY_9a',
      encrypted_content: 'ENC_CANARY_3c',
    })
    expect(JSON.stringify({ text: entry.text, toolCalls: entry.toolCalls })).not.toMatch(
      /CANARY_7f|CANARY_9a|CANARY_3c|ARG_PASSWORD_CANARY|ARG_KEY_CANARY|SUMMARY_SECRET_CANARY|ARGS_REDACTED_CANARY/
    )
    expect(entry.toolCalls[0]!.argsSummary).toEqual({ password: '***', note: '联系 138****5678' })
    expect(entry.toolCalls[0]!.argsRedacted).toEqual({ token: '***', tokenCount: 3 })

    const view = toSessionEntryView(entry)
    const serializedView = JSON.stringify(view)
    for (const canary of [
      'REASONING_CANARY_7f',
      'THINKING_SIG_CANARY_9a',
      'ENC_CANARY_3c',
      'ARG_PASSWORD_CANARY',
      'ARG_KEY_CANARY',
      'SUMMARY_SECRET_CANARY',
      'ARGS_REDACTED_CANARY',
      'privateState',
      'thinkingSignature',
      'encrypted_content',
    ]) {
      expect(serializedView).not.toContain(canary)
    }
    expect(Object.keys(view).sort()).toEqual(['conversationId', 'createdAt', 'id', 'kind', 'seq', 'text', 'toolCalls'])
    const assistantView = view as Extract<SessionEntryView, { kind: 'assistant_message' }>
    expect(Object.keys(assistantView.toolCalls[0]!).sort()).toEqual(['arguments', 'operationId', 'toolCallId', 'toolKind', 'toolName'])
    expect(assistantView.toolCalls[0]!.arguments).toEqual({
      deviceId: 'dev-1',
      password: '***',
      nested: { apiKey: '***', phone: '138****5678' },
    })

    // 日志出口（redact）与运行时额外注入的禁用/私有字段都不出现在序列化结果里。
    expect(JSON.stringify(redact(view).value)).not.toMatch(/CANARY_7f|CANARY_9a|CANARY_3c/)
    const tainted = {
      ...entry,
      reasoning: 'TOP_LEVEL_REASONING_CANARY',
      encrypted_content: 'TOP_LEVEL_ENC_CANARY',
      proofToken: 'TOP_LEVEL_PROOF_CANARY',
      confirmationSecret: 'TOP_LEVEL_CONFIRM_CANARY',
      authorization: 'Bearer TOP_LEVEL_AUTH_CANARY',
    } as unknown as AssistantMessageEntry
    const taintedViews = JSON.stringify([toSessionEntryView(tainted)])
    expect(taintedViews).not.toMatch(/TOP_LEVEL_REASONING_CANARY|TOP_LEVEL_ENC_CANARY|TOP_LEVEL_PROOF_CANARY|TOP_LEVEL_CONFIRM_CANARY|TOP_LEVEL_AUTH_CANARY/)
  })

  it('re-redacts raw visible fields when projecting bypassed entries into view', () => {
    const raw = {
      ...base(2),
      kind: 'assistant_message',
      text: '联系 13812345678',
      toolCalls: [
        {
          operationId: 'op_1',
          toolName: 'device.add',
          toolKind: 'business.command',
          arguments: { password: 'RAW_VIEW_PASSWORD_CANARY', note: '联系 13812345678' },
        },
      ],
    } as unknown as AssistantMessageEntry
    const serialized = JSON.stringify(toSessionEntryView(raw))
    expect(serialized).not.toContain('RAW_VIEW_PASSWORD_CANARY')
    expect(serialized).not.toContain('13812345678')
    expect(serialized).toContain('138****5678')
  })
})

describe('W1b summary coverage validation and host-only summary entry (B2/C4)', () => {
  const entries = coverageEntries([1, 2, 3, 4, 5])

  it('accepts contiguous same-conversation coverage including hierarchical subsumption', () => {
    const valid = rawSummary(6, 1, 4, { coversCount: 4 })
    expect(validateSummaryCoverage(valid, entries)).toEqual({ ok: true })

    const first = rawSummary(6, 1, 3, { summaryId: 'sum_first', id: 'ent_sum_first' })
    const second = rawSummary(7, 4, 6, { summaryId: 'sum_second', id: 'ent_sum_second', coversCount: 3 })
    const withFirst = [...entries, first]
    expect(validateSummaryCoverage(first, [...withFirst, second])).toEqual({ ok: true })
    expect(validateSummaryCoverage(second, withFirst)).toEqual({ ok: true })

    const subsuming = rawSummary(7, 2, 6, { summaryId: 'sum_subsuming', id: 'ent_sum_subsuming', coversCount: 5 })
    expect(validateSummaryCoverage(subsuming, withFirst)).toEqual({ ok: true })
  })

  it('rejects cross-conversation, out-of-bounds, self/future, overlap, non-contiguous and count violations', () => {
    const crossEntries: SessionEntry[] = [...coverageEntries([1, 2]), ...coverageEntries([3], 'conv_other')]
    expect(validateSummaryCoverage(rawSummary(4, 1, 3, { coversCount: 3 }), crossEntries)).toMatchObject({
      ok: false,
      reason: 'cross_conversation',
    })

    expect(validateSummaryCoverage(rawSummary(4, 2, 4, { coversCount: 3 }), entries)).toMatchObject({ ok: false, reason: 'self_or_future' })
    expect(validateSummaryCoverage(rawSummary(20, 1, 10, { coversCount: 10 }), entries)).toMatchObject({ ok: false, reason: 'missing_entries' })

    const withGap = coverageEntries([1, 2, 4, 5])
    expect(validateSummaryCoverage(rawSummary(6, 1, 5, { coversCount: 5 }), withGap)).toMatchObject({ ok: false, reason: 'non_contiguous' })

    const first = rawSummary(6, 1, 3, { summaryId: 'sum_a', id: 'ent_sum_a' })
    const overlapping = rawSummary(7, 2, 4, { summaryId: 'sum_b', id: 'ent_sum_b', coversCount: 3 })
    expect(validateSummaryCoverage(overlapping, [...entries, first])).toMatchObject({ ok: false, reason: 'overlap' })

    expect(validateSummaryCoverage(rawSummary(6, 1, 3, { coversCount: 2 }), entries)).toMatchObject({ ok: false, reason: 'count_mismatch' })
    expect(validateSummaryCoverage(rawSummary(6, 0, 2, { coversCount: 3 }), entries)).toMatchObject({ ok: false, reason: 'invalid_range' })
    expect(validateSummaryCoverage(rawSummary(6, 3, 2, { coversCount: 0 }), entries)).toMatchObject({ ok: false, reason: 'invalid_range' })
    expect(validateSummaryCoverage(rawSummary(6, 1, 3, { coversCount: 3, strategy: 'free-form' as unknown as SummaryStrategy }), entries)).toMatchObject({
      ok: false,
      reason: 'invalid_strategy',
    })

    const duplicateA = rawSummary(6, 1, 3, { summaryId: 'sum_dup', id: 'ent_dup_a' })
    const duplicateB = rawSummary(7, 4, 5, { summaryId: 'sum_dup', id: 'ent_dup_b', coversCount: 2 })
    expect(validateSummaryCoverage(duplicateB, [...entries, duplicateA])).toMatchObject({ ok: false, reason: 'duplicate_summary_id' })
  })

  it('creates immutable summary entries only with complete source fields and valid coverage', () => {
    const before = JSON.stringify(entries)
    const summary = createSummaryEntry(
      {
        ...base(6),
        runId: 'run_1',
        attempt: 2,
        summaryId: 'sum_1',
        fromSeq: 1,
        toSeq: 4,
        coversCount: 4,
        strategy: 'rolling-model-v1',
        generatedAt: AT,
        model: 'deepseek-chat',
        budget: 4096,
        text: '摘要正文 SUMMARY_BODY_CANARY 联系 13812345678',
      },
      entries
    )
    expect(JSON.stringify(entries)).toBe(before)
    expect(Object.isFrozen(summary)).toBe(true)
    expect(summary).toMatchObject({
      kind: 'summary',
      summaryId: 'sum_1',
      runId: 'run_1',
      attempt: 2,
      fromSeq: 1,
      toSeq: 4,
      coversCount: 4,
      strategy: 'rolling-model-v1',
      generatedAt: AT,
      model: 'deepseek-chat',
      budget: 4096,
    })
    expect(summary.text).toContain('138****5678')
    expect(summary.text).not.toContain('13812345678')

    const view = toSessionEntryView(summary)
    expect(view).toMatchObject({
      kind: 'summary',
      id: 'ent_6',
      conversationId: 'conv_1',
      runId: 'run_1',
      seq: 6,
      summaryId: 'sum_1',
      fromSeq: 1,
      toSeq: 4,
      coversCount: 4,
      strategy: 'rolling-model-v1',
      generatedAt: AT,
      model: 'deepseek-chat',
    })
    expect(view).not.toHaveProperty('text')
    expect(view).not.toHaveProperty('budget')
    expect(view).not.toHaveProperty('attempt')
    expect(JSON.stringify(view)).not.toContain('SUMMARY_BODY_CANARY')
    expect(JSON.stringify(view)).not.toContain('13812345678')

    const optioned = createSummaryEntry(
      {
        ...base(6),
        runId: 'run_1',
        attempt: 1,
        summaryId: 'sum_optioned',
        fromSeq: 1,
        toSeq: 4,
        coversCount: 4,
        strategy: 'rolling-model-v1',
        generatedAt: AT,
        budget: 4096,
        text: '摘要正文 SUMMARY_SECRET_CANARY_abc 联系 13912345678',
      },
      entries,
      { secretValues: ['SUMMARY_SECRET_CANARY_abc'] }
    )
    expect(optioned.text).not.toContain('SUMMARY_SECRET_CANARY_abc')
    expect(optioned.text).not.toContain('13912345678')
    expect(optioned.text).toContain('***')
    expect(optioned.text).toContain('139****5678')

    // 覆盖不合法/体积超限/策略不在闭集：抛错且不写覆盖标记、原条目不动。
    for (const invalid of [
      { fromSeq: 0, toSeq: 4, coversCount: 5, seq: 6 },
      { fromSeq: 1, toSeq: 7, coversCount: 7, seq: 7 },
      { fromSeq: 1, toSeq: 4, coversCount: 3, seq: 6 },
    ]) {
      expect(() =>
        createSummaryEntry(
          {
            ...base(invalid.seq),
            runId: 'run_1',
            attempt: 1,
            summaryId: 'sum_invalid',
            fromSeq: invalid.fromSeq,
            toSeq: invalid.toSeq,
            coversCount: invalid.coversCount,
            strategy: 'rolling-model-v1',
            generatedAt: AT,
            budget: 4096,
            text: 'x',
          },
          entries
        )
      ).toThrowError(SessionEntryError)
    }
    expect(JSON.stringify(entries)).toBe(before)

    expect(() =>
      createSummaryEntry(
        {
          ...base(6),
          runId: 'run_1',
          attempt: 1,
          summaryId: 'sum_invalid',
          fromSeq: 1,
          toSeq: 4,
          coversCount: 4,
          strategy: 'free-form' as unknown as SummaryStrategy,
          generatedAt: AT,
          budget: 4096,
          text: 'x',
        },
        entries
      )
    ).toThrowError(/invalid_strategy/)

    expect(() =>
      createSummaryEntry(
        {
          ...base(6),
          runId: 'run_1',
          attempt: 1,
          summaryId: 'sum_too_large',
          fromSeq: 1,
          toSeq: 4,
          coversCount: 4,
          strategy: 'rolling-model-v1',
          generatedAt: AT,
          budget: 4096,
          text: 'x'.repeat(SUMMARY_TEXT_MAX_BYTES + 1),
        },
        entries
      )
    ).toThrowError(/summary\.text exceeds/)
  })
})

describe('W1b single redaction boundary, approvals, tool results and limits', () => {
  const options = { secretValues: ['FORM_SECRET_CANARY_9f3a'], secretKeys: ['pinField'] }

  it('redacts approval summary, argsRedacted and tool projection entity id/name', () => {
    const args = {
      deviceId: 'dev-1',
      password: 'APPROVAL_PASSWORD_CANARY',
      pinField: 'APPROVAL_PIN_CANARY',
      note: '联系 13812345678，确认码 FORM_SECRET_CANARY_9f3a',
      headers: { Authorization: 'Bearer APPROVAL_AUTH_CANARY_1234567890' },
    }
    const redactedArgs = redactArguments(args, options)
    const renderedFromRedacted = `将执行设备 ${JSON.stringify(redactedArgs)}`
    const summary = redactApprovalSummary(renderedFromRedacted, options)
    const renderedRaw = `将执行设备 ${JSON.stringify({
      note: '联系 13812345678，确认码 FORM_SECRET_CANARY_9f3a',
      headers: { Authorization: 'Bearer APPROVAL_AUTH_CANARY_1234567890' },
    })}`
    const summaryFromRaw = redactApprovalSummary(renderedRaw, options)
    for (const output of [JSON.stringify(redactedArgs), summary]) {
      expect(output).not.toMatch(/APPROVAL_PASSWORD_CANARY|APPROVAL_PIN_CANARY|FORM_SECRET_CANARY_9f3a|APPROVAL_AUTH_CANARY_1234567890|13812345678/)
    }
    expect(summaryFromRaw).not.toMatch(/FORM_SECRET_CANARY_9f3a|APPROVAL_AUTH_CANARY_1234567890|13812345678/)
    expect(summary).toContain('138****5678')
    expect(summaryFromRaw).toContain('138****5678')

    const projection = redactToolProjection(
      {
        action: 'query',
        count: 2,
        entities: [{ id: '设备-13812345678', name: '泵站 FORM_SECRET_CANARY_9f3a' }, { id: 'dev-2' }],
      },
      options
    )
    expect(JSON.stringify(projection)).not.toMatch(/13812345678|FORM_SECRET_CANARY_9f3a/)
    expect(projection.entities[0]).toEqual({ id: '设备-138****5678', name: '泵站 ***' })
    expect(projection.entities[1]).toEqual({ id: 'dev-2' })
  })

  it('enforces tool result 8 KiB boundary with explicit truncated semantics and redacts text', () => {
    const exact = createToolResultEntry({ ...base(3), operationId: 'op_1', status: 'succeeded', text: 'a'.repeat(8192) })
    expect(exact.truncated).toBe(false)
    expect(Buffer.byteLength(exact.text, 'utf8')).toBe(8192)

    const over = createToolResultEntry({ ...base(3), operationId: 'op_1', status: 'succeeded', text: 'a'.repeat(8193) })
    expect(over.truncated).toBe(true)
    expect(Buffer.byteLength(over.text, 'utf8')).toBeLessThanOrEqual(8192)
    expect(over.text.endsWith('…（截断）')).toBe(true)

    const multibyte = createToolResultEntry({ ...base(3), operationId: 'op_1', status: 'failed', text: '中'.repeat(3000), code: 'INTERNAL' })
    expect(multibyte.truncated).toBe(true)
    expect(multibyte.isError).toBe(true)
    expect(Buffer.byteLength(multibyte.text, 'utf8')).toBeLessThanOrEqual(8192)
    expect(multibyte.text.endsWith('…（截断）')).toBe(true)
    expect(multibyte.text).not.toContain('\uFFFD')

    const sensitive = createToolResultEntry(
      {
        ...base(4),
        operationId: 'op_2',
        status: 'succeeded',
        text: `Authorization: Bearer TOOLRESULT_AUTH_CANARY_1234567890 手机 13812345678 表单 FORM_SECRET_CANARY_9f3a pinField=TOOLRESULT_PIN_CANARY`,
      },
      options
    )
    expect(sensitive.text).not.toMatch(/TOOLRESULT_AUTH_CANARY_1234567890|13812345678|FORM_SECRET_CANARY_9f3a|TOOLRESULT_PIN_CANARY/)
    expect(sensitive.text).toContain('138****5678')
    expect(sensitive.text).not.toContain('Bearer TOOLRESULT_AUTH_CANARY_1234567890')
    const view = toSessionEntryView(sensitive)
    expect(JSON.stringify(view)).not.toMatch(/TOOLRESULT_AUTH_CANARY_1234567890|FORM_SECRET_CANARY_9f3a|TOOLRESULT_PIN_CANARY/)
  })

  it('rejects unknown write outcome and OPERATION_OUTCOME_UNKNOWN on ToolResultEntry', () => {
    expect(() =>
      createToolResultEntry({
        ...base(3),
        operationId: 'op_1',
        status: 'unknown' as unknown as (typeof TOOL_RESULT_OUTCOMES)[number],
        text: 'should not exist',
      })
    ).toThrowError(/must be one of/)
    expect(() =>
      createToolResultEntry({
        ...base(3),
        operationId: 'op_1',
        status: 'failed',
        code: 'OPERATION_OUTCOME_UNKNOWN',
        text: 'should not exist',
      })
    ).toThrowError(/OPERATION_OUTCOME_UNKNOWN/)
    const rawUnknown = {
      ...base(3),
      kind: 'tool_result',
      operationId: 'op_1',
      status: 'unknown',
      text: 'x',
      truncated: false,
      isError: true,
    } as unknown as SessionEntry
    expect(() => toSessionEntryView(rawUnknown)).toThrowError(SessionEntryError)
  })

  it('enforces assistant 64 KiB boundary by explicit failure (never silent truncation)', () => {
    const exact = createAssistantMessageEntry({ ...base(2), text: 'a'.repeat(ASSISTANT_TEXT_MAX_BYTES), toolCalls: [] })
    expect(Buffer.byteLength(exact.text, 'utf8')).toBe(ASSISTANT_TEXT_MAX_BYTES)
    expect(() => createAssistantMessageEntry({ ...base(2), text: 'a'.repeat(ASSISTANT_TEXT_MAX_BYTES + 1), toolCalls: [] })).toThrowError(
      /assistant visible text exceeds/
    )
    expect(() =>
      toSessionEntryView({
        ...base(2),
        kind: 'assistant_message',
        text: '中'.repeat(22000),
        toolCalls: [],
      } as unknown as AssistantMessageEntry)
    ).toThrowError(/assistant visible text exceeds/)
  })

  it('redacts and bounds charts to 32 KiB / 200 points / 8 series with explicit truncated flag', () => {
    const maskedOptions = { secretValues: ['CHART_SECRET_CANARY_7c2d'] }
    const chart = {
      kind: 'line' as const,
      title: '报表 13812345678 CHART_SECRET_CANARY_7c2d',
      x: Array.from({ length: 250 }, (_, index) => (index === 0 ? '13812345678' : `点-${index}`)),
      series: Array.from({ length: 9 }, (_, index) => ({
        name: `系列 ${index} 13812345678 ${'S'.repeat(700)}`,
        y: Array.from({ length: 250 }, (_, point) => point + index),
      })),
      xLabel: '日期 CHART_SECRET_CANARY_7c2d',
      yLabel: '数值 13812345678',
    }
    const sanitized = sanitizeToolChart(chart, maskedOptions)
    expect(sanitized).toBeDefined()
    expect(sanitized!.x.length).toBeLessThanOrEqual(200)
    expect(sanitized!.series.length).toBeLessThanOrEqual(8)
    expect(sanitized!.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(sanitized), 'utf8')).toBeLessThanOrEqual(32 * 1024)
    expect(sanitized!.title).toContain('138****5678')
    expect(JSON.stringify(sanitized)).not.toMatch(/13812345678|CHART_SECRET_CANARY_7c2d/)

    const entry = createToolResultEntry(
      {
        ...base(4),
        operationId: 'op_chart',
        status: 'succeeded',
        text: 'ok',
        chart,
      },
      maskedOptions
    )
    expect(entry.chart).toBeDefined()
    expect(entry.chart!.x.length).toBeLessThanOrEqual(200)
    expect(entry.chart!.series.length).toBeLessThanOrEqual(8)
    expect(Buffer.byteLength(JSON.stringify(entry.chart), 'utf8')).toBeLessThanOrEqual(32 * 1024)
    expect(JSON.stringify(toSessionEntryView(entry))).not.toMatch(/13812345678|CHART_SECRET_CANARY_7c2d/)

    // 32 KiB 字节上限：系列名/标签总字节超过上限时按点裁剪，并显式带 truncated。
    const wide = sanitizeToolChart({
      kind: 'line',
      x: Array.from({ length: 250 }, () => 'X'.repeat(64)),
      series: Array.from({ length: 8 }, (_, index) => ({
        name: `${index}-${'N'.repeat(2300)}`,
        y: Array.from({ length: 250 }, () => index),
      })),
    })
    expect(wide).toBeDefined()
    expect(wide!.x.length).toBeLessThan(200)
    expect(wide!.series.length).toBe(8)
    expect(wide!.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(wide), 'utf8')).toBeLessThanOrEqual(32 * 1024)

    // 单点也放不下：不发坏图（chart 缺省），但必须把 truncated 置真，不能让截断静默。
    const dropped = createToolResultEntry({
      ...base(5),
      operationId: 'op_huge_chart',
      status: 'succeeded',
      text: 'ok',
      chart: { kind: 'line', title: 'T'.repeat(40000), x: [1], series: [{ name: 'a', y: [1] }] },
    })
    expect(dropped.chart).toBeUndefined()
    expect(dropped.truncated).toBe(true)
  })

  it('enforces 96 KiB serialized event payload boundary with redaction and explicit failure', () => {
    // {"data":""} is 11 UTF-8 bytes.
    const exact = validateEventPayload({ data: 'x'.repeat(EVENT_PAYLOAD_MAX_BYTES - 11) })
    expect(exact).toMatchObject({ ok: true, bytes: EVENT_PAYLOAD_MAX_BYTES })
    if (exact.ok) expect(exact.payload).toEqual({ data: 'x'.repeat(EVENT_PAYLOAD_MAX_BYTES - 11) })

    const over = validateEventPayload({ data: 'x'.repeat(EVENT_PAYLOAD_MAX_BYTES - 10) })
    expect(over).toEqual({ ok: false, signal: 'event_payload_too_large', bytes: EVENT_PAYLOAD_MAX_BYTES + 1, maxBytes: EVENT_PAYLOAD_MAX_BYTES })
    expect(over).not.toHaveProperty('payload')

    const redacted = validateEventPayload({ data: '联系 13812345678 表单 FORM_SECRET_CANARY_9f3a', password: 'EVENT_PASSWORD_CANARY' }, options)
    expect(redacted.ok).toBe(true)
    if (redacted.ok) {
      expect(JSON.stringify(redacted.payload)).not.toMatch(/13812345678|FORM_SECRET_CANARY_9f3a|EVENT_PASSWORD_CANARY/)
      expect(JSON.stringify(redacted.payload)).toContain('138****5678')
    }
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const cyclic = validateEventPayload(circular)
    expect(cyclic).toMatchObject({ ok: true })
    if (cyclic.ok) expect(JSON.stringify(cyclic.payload)).toContain('[循环引用]')
  })

  it('preserves user input limit semantics without ellipsis markers', () => {
    const accepted = createUserInputEntry({ ...base(1), text: '你'.repeat(USER_INPUT_MAX_CHARS) })
    expect(accepted.text.length).toBe(USER_INPUT_MAX_CHARS)
    expect(accepted.text).not.toContain('…')
    expect(() => createUserInputEntry({ ...base(1), text: '你'.repeat(USER_INPUT_MAX_CHARS + 1) })).toThrowError(/exceeds 2000/)
    expect(() => createUserInputEntry({ ...base(1), text: '   ' })).toThrowError(/non-empty/)
  })
})
