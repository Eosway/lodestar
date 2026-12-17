import { describe, expect, it } from 'vitest'

import * as spec from '../src/index.js'

/**
 * `parseItem` 的两面：六个 type 各能过一条合法的，各能被一条不合法的挡住；另外把「列与载荷分家」
 * 的三条硬约束（`role` / `call_id` / 审批四列）逐条钉住。
 *
 * 拒绝用例断言的是**错误消息**而不只是「抛了」：消息里没有字段路径的话，S2 接存储时拿到的是
 * 「Parse failed」这种无从下手的错。
 */

const NOW = 1765353600000

/** 最小合法 item 的公共骨架；`type`、`payload` 与类型专属的列由每个 type 自己给。 */
function itemOf(type: spec.ItemType, payload: spec.ItemPayload, overrides: Partial<spec.Item> = {}): spec.Item {
  return {
    id: spec.newItemId(type, 'a1'),
    conversation_id: 'c-1',
    run_id: 'r-1',
    seq: 3,
    type,
    role: null,
    call_id: null,
    payload,
    created_at: NOW,
    completed_at: null,
    approval_status: null,
    approval_expires_at: null,
    approval_decided_at: null,
    approval_decided_by: null,
    ...overrides,
  }
}

describe('parseItem accepts each item type', () => {
  it('message: role lives on the row, content in the payload', () => {
    const item = itemOf('message', { content: '四号泵没有报警。' }, { role: 'assistant' })
    const parsed = spec.parseItem(item)
    expect(parsed).toEqual(item)
    expect(parsed.role).toBe('assistant')
    expect(parsed.call_id).toBeNull()
  })

  it('function_call: arguments stays the raw JSON string, call_id on the row', () => {
    const args = '{"deviceId":"p-3","force":true}'
    const item = itemOf('function_call', { name: 'valve.close', arguments: args }, { call_id: 'call-1' })
    const parsed = spec.parseItem(item)
    expect(parsed).toEqual(item)
    // 逐字节相等，不做 parse/stringify 往返：这是「工具入参可重放」的最小证据。
    expect((parsed.payload as { arguments: string }).arguments).toBe(args)
  })

  it('function_call: the kernel writes summary and card alongside the model arguments', () => {
    // 这两个键模型不会产出，是内核在落库时补的展示信息。白名单没列它们时这条会抛
    // `payload: expected no extra keys …`——这正是它与「白名单删了也不红」的区别。
    const payload = { name: 'device.remove', arguments: '{"id":7,"sn":"SN-7"}', summary: '将物理删除设备：id=7，sn=SN-7', card: 'delete' }
    const item = itemOf('function_call', payload, { call_id: 'call-9' })
    const parsed = spec.parseItem(item)

    // 逐字段相等且键序照写入顺序：回放时卡片摘要与类别都从这条重建。
    expect(Object.keys(parsed.payload as object)).toEqual(['name', 'arguments', 'summary', 'card'])
    expect(parsed.payload).toEqual(payload)
    expect((parsed.payload as { card: string }).card).toBe('delete')
  })

  it('function_call_output: is_error is required and may be false', () => {
    const item = itemOf('function_call_output', { output: '已关闭', is_error: false }, { call_id: 'call-1' })
    const parsed = spec.parseItem(item)
    expect(parsed).toEqual(item)
    expect((parsed.payload as { is_error: boolean }).is_error).toBe(false)
  })

  it('system: no run, no role, seq may be 0', () => {
    const item = itemOf('system', { content: '你是运维助手。' }, { run_id: null, seq: 0 })
    expect(spec.parseItem(item)).toEqual(item)
  })

  it('system: sections and toolsRemoved are carried through', () => {
    const item = itemOf(
      'system',
      { content: '你是运维助手。', sections: { policy: '只读', legacy: null }, toolsRemoved: ['alarm.close'] },
      { run_id: null, seq: 1 }
    )
    const parsed = spec.parseItem(item)
    expect(parsed).toEqual(item)
    // `null` 是「删掉这一节」，不能被改写成缺键。
    expect((parsed.payload as { sections: Record<string, string | null> }).sections.legacy).toBeNull()
  })

  it('summary: uptoSeq is the源序 it covers, not its own seq', () => {
    const item = itemOf('summary', { content: '此前聊过三号泵。', uptoSeq: 42, model: 'qwen3' }, { run_id: null, seq: 43 })
    const parsed = spec.parseItem(item)
    expect(parsed).toEqual(item)
    expect((parsed.payload as { uptoSeq: number }).uptoSeq).toBe(42)
    expect(parsed.seq).toBe(43)
  })

  it('reasoning: both fields may be absent', () => {
    const item = itemOf('reasoning', {})
    const parsed = spec.parseItem(item)
    expect(parsed).toEqual(item)
    expect(Object.hasOwn(parsed.payload, 'summary')).toBe(false)
  })

  it('keeps a pending approval on a function_call', () => {
    const item = itemOf(
      'function_call',
      { name: 'valve.close', arguments: '{}' },
      { call_id: 'call-1', approval_status: 'pending', approval_expires_at: NOW + 300_000 }
    )
    const parsed = spec.parseItem(item)
    expect(parsed.approval_status).toBe('pending')
    expect(parsed.approval_expires_at).toBe(NOW + 300_000)
  })
})

describe('parseItem rejects malformed items', () => {
  it('missing required payload field names the path', () => {
    const item = itemOf('message', {} as spec.ItemPayload, { role: 'user' })
    expect(() => spec.parseItem(item)).toThrow(/payload\.content: expected string, got undefined/)
  })

  it('unknown type lists the vocabulary', () => {
    const item = { ...itemOf('message', { content: 'x' }, { role: 'user' }), type: 'tool_call' }
    expect(() => spec.parseItem(item)).toThrow(
      /^type: expected one of message\|function_call\|function_call_output\|system\|summary\|reasoning\|form_submission, got string "tool_call"$/
    )
  })

  it('arguments must be a JSON string, not an already-parsed object', () => {
    const item = itemOf('function_call', { name: 'valve.close', arguments: { deviceId: 'p-3' } as unknown as string }, { call_id: 'call-1' })
    expect(() => spec.parseItem(item)).toThrow(/payload\.arguments: expected JSON string, got object/)
  })

  it('seq must be a non-negative integer', () => {
    const negative = itemOf('message', { content: 'x' }, { role: 'user', seq: -1 })
    expect(() => spec.parseItem(negative)).toThrow(/seq: expected non-negative integer \(source order\), got number -1/)
    const fractional = itemOf('message', { content: 'x' }, { role: 'user', seq: 1.5 })
    expect(() => spec.parseItem(fractional)).toThrow(/seq: expected non-negative integer \(source order\), got number 1\.5/)
  })

  it('id must carry the prefix of its type', () => {
    const item = itemOf('message', { content: 'x' }, { role: 'user', id: 'fc_a1' })
    expect(() => spec.parseItem(item)).toThrow(/^id: expected prefix "msg_", got string "fc_a1"$/)
  })

  it('rejects an extra payload field instead of ignoring it', () => {
    const item = itemOf('message', { content: 'x', note: 'oops' } as unknown as spec.ItemPayload, { role: 'user' })
    expect(() => spec.parseItem(item)).toThrow(/payload\.note: expected no extra field \(allowed: content\)/)
  })

  it('rejects an extra top-level field instead of ignoring it', () => {
    const item = { ...itemOf('message', { content: 'x' }, { role: 'user' }), kind: 'message' }
    expect(() => spec.parseItem(item)).toThrow(/^kind: expected no extra field/)
  })

  it('rejects role on a non-message item', () => {
    const item = itemOf('function_call', { name: 'valve.close', arguments: '{}' }, { call_id: 'call-1', role: 'user' })
    expect(() => spec.parseItem(item)).toThrow(/^role: expected null \(item type function_call has no role\), got string "user"$/)
  })

  it('rejects an unknown role value', () => {
    const item = itemOf('message', { content: 'x' }, { role: 'system' as 'user' })
    expect(() => spec.parseItem(item)).toThrow(/^role: expected 'user'\|'assistant', got string "system"$/)
  })

  it('rejects call_id on a message', () => {
    const item = itemOf('message', { content: 'x' }, { role: 'user', call_id: 'call-1' })
    expect(() => spec.parseItem(item)).toThrow(/^call_id: expected null \(item type message has no call_id\), got string "call-1"$/)
  })

  it('requires call_id on function_call_output: it is the pairing key', () => {
    const item = itemOf('function_call_output', { output: 'x', is_error: false })
    expect(() => spec.parseItem(item)).toThrow(/^call_id: expected non-empty string \(required by item type function_call_output\), got null$/)
  })

  it('rejects an empty-string run_id: empty string is not a NULL sentinel', () => {
    // 放过去的话，查「没有 run 的条目」得写 `run_id IS NULL OR run_id = ''`，唯一索引上 `''` 还会互撞。
    const item = itemOf('message', { content: 'x' }, { role: 'user', run_id: '' })
    expect(() => spec.parseItem(item)).toThrow(/^run_id: expected non-empty string or null \(empty string is not a NULL sentinel\), got string ""$/)
  })

  it('requires is_error on function_call_output instead of defaulting it', () => {
    const item = itemOf('function_call_output', { output: 'x' } as spec.ItemPayload, { call_id: 'call-1' })
    expect(() => spec.parseItem(item)).toThrow(/payload\.is_error: expected boolean, got undefined/)
  })

  it('rejects a string created_at: timestamps are epoch ms', () => {
    const item = itemOf('message', { content: 'x' }, { role: 'user', created_at: '2026-12-10T00:00:00.000Z' as unknown as number })
    expect(() => spec.parseItem(item)).toThrow(/^created_at: expected non-negative integer, got string "2026-12-10T00:00:00.000Z"$/)
  })

  it('rejects an approval status on anything but function_call', () => {
    const item = itemOf('message', { content: 'x' }, { role: 'user', approval_status: 'pending' })
    expect(() => spec.parseItem(item)).toThrow(/approval_status: expected null \(only function_call carries an approval; item type is message\)/)
  })

  it('rejects approval columns on a function_call without a status', () => {
    const item = itemOf('function_call', { name: 'n', arguments: '{}' }, { call_id: 'c', approval_decided_at: NOW })
    expect(() => spec.parseItem(item)).toThrow(/^approval_decided_at: expected null \(no approval is pending or decided\), got number /)
  })

  it('rejects an unknown approval status value', () => {
    const item = itemOf('function_call', { name: 'n', arguments: '{}' }, { call_id: 'c', approval_status: 'cancelled' as spec.ApprovalStatus })
    expect(() => spec.parseItem(item)).toThrow(/approval_status: expected one of pending\|approved\|rejected\|expired\|null/)
  })

  it('rejects a missing nullable column: absent is not the same as null', () => {
    const item = itemOf('message', { content: 'x' }, { role: 'user' }) as unknown as Record<string, unknown>
    delete item.completed_at
    expect(() => spec.parseItem(item)).toThrow(/completed_at: expected non-negative integer or null, got undefined/)
  })
})

describe('newItemId', () => {
  it('joins the type prefix with the suffix', () => {
    expect(spec.newItemId('function_call_output', 'call-1')).toBe('fco_call-1')
    expect(spec.newItemId('reasoning', 'r7')).toBe('rsn_r7')
  })

  it('rejects an empty suffix', () => {
    expect(() => spec.newItemId('message', '')).toThrow(/suffix: expected non-empty string, got empty string/)
  })

  it('rejects separators and whitespace in the suffix', () => {
    expect(() => spec.newItemId('message', 'a_b')).toThrow(/suffix: expected \[A-Za-z0-9-\]\+/)
    expect(() => spec.newItemId('message', 'a b')).toThrow(/suffix: expected \[A-Za-z0-9-\]\+/)
  })

  it('every prefix is distinct so a type is readable from the id', () => {
    const prefixes = spec.ITEM_TYPES.map((type) => spec.ITEM_ID_PREFIX[type])
    expect(new Set(prefixes).size).toBe(prefixes.length)
  })
})

describe('item.appended wire contract', () => {
  it('is part of the event vocabulary', () => {
    expect(spec.SSE_EVENT_TYPES).toContain('item.appended')
  })

  it('fits SseEnvelope and the LodestarEvent union', () => {
    const payload: spec.ItemAppendedPayload = { conversationId: 'c-1', id: 'msg_a1', seq: 7, type: 'message' }
    // `satisfies` 而不是类型标注：事件名必须保持在字面量类型上，否则下面那条联合类型的断言
    // 会被拓宽成 `SseEventType` 后蒙混过关。
    const envelope = {
      v: spec.SSE_PROTOCOL_VERSION,
      seq: 1,
      runId: 'r-1',
      type: 'item.appended',
      at: '2026-12-10T00:00:00.000Z',
      payload,
    } satisfies spec.SseEnvelope<spec.ItemAppendedPayload>
    // 编译期断言：事件名决定载荷类型；写错事件名或漏字段都要在这里红。
    const event: spec.LodestarEvent = envelope
    expect(event.type).toBe('item.appended')
  })

  it('carries no body: exactly four fields, no content/output/arguments', () => {
    // 这条是 `06` §3 的机器版：工具结果正文不得广播给所有订阅者。加一个 `content` 或 `output`
    // 字段就红，因为那时正文已经发给所有订阅者，事后再收回不可能。
    const payload: spec.ItemAppendedPayload = { conversationId: 'c-1', id: 'fco_a1', seq: 9, type: 'function_call_output' }
    expect(Object.keys(payload).sort()).toEqual(['conversationId', 'id', 'seq', 'type'])
  })
})

describe('item error codes', () => {
  it('four new codes exist with their HTTP status', () => {
    expect(spec.ERROR_CODES).toContain('ITEM_NOT_FOUND')
    expect(spec.ERROR_CODES).toContain('APPROVAL_NOT_FOUND')
    expect(spec.ERROR_CODES).toContain('APPROVAL_ALREADY_DECIDED')
    expect(spec.ERROR_CODES).toContain('CONTEXT_OVERFLOW')
    expect(spec.ERROR_HTTP_STATUS.ITEM_NOT_FOUND).toBe(404)
    expect(spec.ERROR_HTTP_STATUS.APPROVAL_NOT_FOUND).toBe(404)
    expect(spec.ERROR_HTTP_STATUS.APPROVAL_ALREADY_DECIDED).toBe(409)
    expect(spec.ERROR_HTTP_STATUS.CONTEXT_OVERFLOW).toBe(413)
  })

  it('the new codes are not retryable by default', () => {
    // 404 重试没有意义；409 说明有人先决定了；413 要的是压缩历史而不是再发一遍。
    for (const code of ['ITEM_NOT_FOUND', 'APPROVAL_NOT_FOUND', 'APPROVAL_ALREADY_DECIDED', 'CONTEXT_OVERFLOW'] as const) {
      expect(spec.isRetryable(code)).toBe(false)
    }
  })
})

describe('function_call_output timing and abort code', () => {
  const outputOf = (payload: spec.ItemPayload, overrides: Partial<spec.Item> = {}) =>
    itemOf('function_call_output', payload, { call_id: 'call-1', ...overrides })

  it('accepts the three new keys and reads them back unchanged', () => {
    const payload = { output: 'cancelled before the call left', is_error: true, elapsedMs: 12, waitMs: 0, code: 'RUN_CANCELLED' }
    const parsed = spec.parseItem(outputOf(payload as spec.ItemPayload))

    expect(parsed.payload).toStrictEqual(payload)
    // 键必须在：`stripped` 与 `undefined` 是两件事，`toStrictEqual` 已经钉住了。
    expect(Object.keys(parsed.payload as object).sort()).toStrictEqual(['code', 'elapsedMs', 'is_error', 'output', 'waitMs'])
  })

  it('accepts RUN_CANCELLED as the abort code and rejects a code outside ERROR_CODES', () => {
    // 中止码写的是「这一轮被中止」，不是某次 HTTP 请求被拒——词表就是 ERROR_CODES。
    expect(() => spec.parseItem(outputOf({ output: 'x', is_error: true, code: 'RUN_CANCELLED' }))).not.toThrow()
    expect(spec.ERROR_CODES).toContain('RUN_CANCELLED')

    expect(() => spec.parseItem(outputOf({ output: 'x', is_error: true, code: 'NOPE' as spec.ErrorCode }))).toThrow(
      /^payload\.code: expected one of ERROR_CODES \(an unknown code is OUTPUT_INVALID\), got string "NOPE"$/
    )
  })

  it('rejects negative and fractional timings instead of coercing them', () => {
    expect(() => spec.parseItem(outputOf({ output: 'x', is_error: false, elapsedMs: -1 }))).toThrow(
      /^payload\.elapsedMs: expected non-negative integer, got number -1$/
    )
    expect(() => spec.parseItem(outputOf({ output: 'x', is_error: false, waitMs: 1.5 }))).toThrow(
      /^payload\.waitMs: expected non-negative integer, got number 1\.5$/
    )
  })

  it('accepts a chart projection and reads it back unchanged', () => {
    const chart = {
      kind: 'line' as const,
      title: '近 7 天',
      xLabel: '日期',
      yLabel: '台数',
      x: ['12-01', '12-02', '12-03'],
      series: [{ name: '已恢复', y: [1, 2, null] }],
      truncated: true as const,
    }
    const payload = { output: '{"ok":true}', is_error: false, chart }
    const parsed = spec.parseItem(outputOf(payload as spec.ItemPayload))

    expect(parsed.payload).toStrictEqual(payload)
    expect(Object.keys(parsed.payload as object).sort()).toStrictEqual(['chart', 'is_error', 'output'])
  })

  it('rejects a chart whose kind is outside UI_CHART_KINDS, whose x has a boolean, or whose y has a string', () => {
    const base = { kind: 'line' as const, x: ['a'], series: [{ name: 's', y: [1] }] }
    const withChart = (chart: unknown) => outputOf({ output: 'x', is_error: false, chart } as spec.ItemPayload)

    expect(() => spec.parseItem(withChart({ ...base, kind: 'radar' }))).toThrow(
      /^payload\.chart\.kind: expected one of UI_CHART_KINDS \(line \| bar \| pie \| scatter\), got string "radar"$/
    )
    expect(() => spec.parseItem(withChart({ ...base, x: [true] }))).toThrow(/^payload\.chart\.x\[0\]: expected string or number, got boolean true$/)
    expect(() => spec.parseItem(withChart({ ...base, series: [{ name: 's', y: ['1'] }] }))).toThrow(
      /^payload\.chart\.series\[0\]\.y\[0\]: expected number or null, got string "1"$/
    )
  })

  it('rejects truncated:false and a chart longer than the point ceiling', () => {
    const base = { kind: 'line' as const, x: ['a'], series: [{ name: 's', y: [1] }] }
    const withChart = (chart: unknown) => outputOf({ output: 'x', is_error: false, chart } as spec.ItemPayload)

    expect(() => spec.parseItem(withChart({ ...base, truncated: false }))).toThrow(
      /^payload\.chart\.truncated: expected true when present \(false and absent mean the same thing\), got boolean false$/
    )
    expect(() => spec.parseItem(withChart({ ...base, x: Array.from({ length: 201 }, (_, i) => i) }))).toThrow(
      /^payload\.chart\.x: expected at most 200 points, got number 201$/
    )
  })

  it('rejects a chart that breaks any of the three size bounds', () => {
    const base = { kind: 'line' as const, x: ['a'], series: [{ name: 's', y: [1] }] }
    const withChart = (chart: unknown) => outputOf({ output: 'x', is_error: false, chart } as spec.ItemPayload)

    // 曲线条数：schema 声明 ≤8，运行时也必须判。
    const many = Array.from({ length: 9 }, (_, index) => ({ name: `s${index}`, y: [index] }))
    expect(() => spec.parseItem(withChart({ ...base, series: many }))).toThrow(/^payload\.chart\.series: expected at most 8 series, got number 9$/)

    // 单个标签：按码点数，65 个字符就超。
    expect(() => spec.parseItem(withChart({ ...base, x: ['中'.repeat(65)] }))).toThrow(
      /^payload\.chart\.x\[0\]: expected at most 64 characters, got number 65$/
    )

    // 整图体积：200 点 × 64 个汉字（192 字节）= 38400 字节 > 32768。
    const fat = {
      ...base,
      x: Array.from({ length: 200 }, () => '中'.repeat(64)),
      series: [{ name: 's', y: Array.from({ length: 200 }, (_, index) => index) }],
    }
    expect(() => spec.parseItem(withChart(fat))).toThrow(/^payload\.chart: expected at most 32768 bytes when serialized, got number 3\d{4}$/)
  })

  it('accepts a chart that sits exactly under the size bounds', () => {
    // 200 点 × 16 个汉字 = 9600 字节，形状与体积都在线内。
    const chart = {
      kind: 'line' as const,
      x: Array.from({ length: 200 }, () => '中'.repeat(16)),
      series: [{ name: 's', y: Array.from({ length: 200 }, (_, index) => index) }],
    }
    expect(() => spec.parseItem(outputOf({ output: 'x', is_error: false, chart } as spec.ItemPayload))).not.toThrow()
  })

  it('still accepts an old output payload without the three keys', () => {
    const parsed = spec.parseItem(outputOf({ output: '{"code":0}', is_error: false, truncated: false }))

    expect(parsed.payload).toStrictEqual({ output: '{"code":0}', is_error: false, truncated: false })
    expect(Object.hasOwn(parsed.payload as object, 'elapsedMs')).toBe(false)
    expect(Object.hasOwn(parsed.payload as object, 'code')).toBe(false)
  })
})

describe('function_call_output missing arguments', () => {
  const outputOf = (payload: unknown) => itemOf('function_call_output', payload as spec.ItemPayload, { call_id: 'call-1' })

  it('accepts the missing list and reads it back unchanged', () => {
    const payload = { output: 'missing required arguments', is_error: true, missing: ['type', 'state'] }
    const parsed = spec.parseItem(outputOf(payload))

    expect(parsed.payload).toStrictEqual(payload)
    expect(Object.keys(parsed.payload as object).sort()).toStrictEqual(['is_error', 'missing', 'output'])
  })

  it('accepts a one-element list and a payload without the key', () => {
    expect(() => spec.parseItem(outputOf({ output: 'x', is_error: true, missing: ['type'] }))).not.toThrow()

    const parsed = spec.parseItem(outputOf({ output: 'x', is_error: false }))
    expect(Object.hasOwn(parsed.payload as object, 'missing')).toBe(false)
  })

  it('rejects a non-array missing and non-string elements', () => {
    expect(() => spec.parseItem(outputOf({ output: 'x', is_error: true, missing: 'type' }))).toThrow(
      /^payload\.missing: expected array of string, got string "type"$/
    )
    expect(() => spec.parseItem(outputOf({ output: 'x', is_error: true, missing: [1] }))).toThrow(/^payload\.missing\[0\]: expected string, got number 1$/)
  })
})

describe('vocabularies', () => {
  it('item types are the seven of the design, in order', () => {
    // 顺序也是契约的一部分：`06` §2.1 用这个顺序列 type，错误消息与文档都照它排。
    expect(spec.ITEM_TYPES).toEqual(['message', 'function_call', 'function_call_output', 'system', 'summary', 'reasoning', 'form_submission'])
    // 前缀表必须覆盖同一个集合——两处各写一遍是这张表唯一的漏洞来源。
    expect(Object.keys(spec.ITEM_ID_PREFIX).sort()).toEqual([...spec.ITEM_TYPES].sort())
  })

  it('approval statuses are the four one-way states', () => {
    expect(spec.APPROVAL_STATUSES).toEqual(['pending', 'approved', 'rejected', 'expired'])
  })

  it('run statuses are the six runtime-redesign states, the old four-value vocabulary is gone', () => {
    expect(spec.RUN_STATUSES).toEqual(['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled'])
    expect(spec.RUN_STATUSES).not.toContain('in_progress')
  })
})
