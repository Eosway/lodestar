import { Buffer } from 'node:buffer'

import type { ApprovalStatus, Item } from '@eosway/lodestar-spec'
import { describe, expect, it } from 'vitest'

import { DEFAULT_ASSEMBLE_BUDGET, DEFAULT_RESULT_LIMITS, toModelItems } from '../src/index.js'

const T0 = 1_700_000_000_000

const base = (seq: number, type: Item['type'], payload: Item['payload']): Item => ({
  id: `it-${seq}`,
  conversation_id: 'c1',
  run_id: type === 'system' || type === 'summary' ? null : 'run-1',
  seq,
  type,
  role: null,
  call_id: null,
  payload,
  created_at: T0 + seq,
  completed_at: null,
  approval_status: null,
  approval_expires_at: null,
  approval_decided_at: null,
  approval_decided_by: null,
})

const sys = (seq: number, content: string): Item => base(seq, 'system', { content })
const user = (seq: number, content: string): Item => ({ ...base(seq, 'message', { content }), role: 'user' })
const said = (seq: number, content: string): Item => ({ ...base(seq, 'message', { content }), role: 'assistant' })
const call = (seq: number, callId: string, name: string, args: unknown, approval: ApprovalStatus | null = 'approved'): Item => ({
  ...base(seq, 'function_call', { name, arguments: JSON.stringify(args) }),
  call_id: callId,
  approval_status: approval,
})
const output = (seq: number, callId: string, text: string, isError = false): Item => ({
  ...base(seq, 'function_call_output', { output: text, is_error: isError }),
  call_id: callId,
})
const thought = (seq: number, summary: string, encrypted?: string): Item =>
  base(seq, 'reasoning', encrypted === undefined ? { summary } : { summary, encrypted_content: encrypted })
const memo = (seq: number, content: string, uptoSeq: number): Item => base(seq, 'summary', { content, uptoSeq, model: 'summary-model' })

const textOf = (message: unknown): string => JSON.stringify(message)

describe('toModelItems', () => {
  it('merges every system item into one leading system message, in seq order', () => {
    const { messages } = toModelItems([sys(0, 'BASE PROMPT'), user(3, '查阀房'), sys(4, 'DELTA INSTRUCTION'), said(5, '好')])

    expect(messages.filter((message) => message.role === 'system')).toHaveLength(1)
    expect(messages[0]).toStrictEqual({ role: 'system', content: 'BASE PROMPT\n\nDELTA INSTRUCTION', timestamp: 0 })
  })

  it('assembles a conversation with no system item into a user-only transcript', () => {
    // 「提示词是条目」的另一面：没有 system 条目就没有 system 消息，装配层不许自己补一条。
    const assembled = toModelItems([user(1, '查一号阀房')])

    expect(assembled.messages.map((message) => message.role)).toEqual(['user'])
    expect(textOf(assembled.messages[0])).toContain('查一号阀房')
    expect(assembled.overflow).toBe(false)
  })

  it('appends the routes table after the merged prompt and leaves the input untouched', () => {
    const items = [sys(0, 'BASE PROMPT'), user(1, '查阀房')]
    const before = structuredClone(items)

    const { messages } = toModelItems(items, { routes: 'ROUTES TABLE' })

    expect(messages[0]).toStrictEqual({ role: 'system', content: 'BASE PROMPT\n\nROUTES TABLE', timestamp: 0 })
    expect(items).toStrictEqual(before)
  })

  it('assembles the same items byte for byte twice', () => {
    const items = [
      sys(0, 'BASE PROMPT'),
      user(1, '查一号阀房'),
      call(2, 'call-1', 'pipe.searchDevices', { room: '一号阀房' }),
      output(3, 'call-1', 'ok'),
      said(4, '没有异常。'),
    ]

    const first = toModelItems(items)
    const second = toModelItems(items)

    expect(JSON.stringify(first.messages)).toBe(JSON.stringify(second.messages))
    expect(first.bytes).toBe(second.bytes)
    expect(first.droppedExchanges).toBe(0)
    expect(first.overflow).toBe(false)
  })

  it('maps a call and its output onto an assistant tool call plus a tool result', () => {
    const { messages, droppedExchanges } = toModelItems([
      sys(0, 'BASE PROMPT'),
      user(1, '关一号阀'),
      call(2, 'call-1', 'alarm.close', { id: 'v-1' }),
      output(3, 'call-1', 'closed', true),
    ])

    expect(droppedExchanges).toBe(0)
    expect(messages.map((message) => message.role)).toStrictEqual(['system', 'user', 'assistant', 'toolResult'])

    const assistant = messages[2]
    expect(textOf(assistant.content)).toContain('"type":"toolCall"')
    // 条目里的 `arguments` 是 JSON 字符串，pi 要对象：这里是解析后的形状，不是原串。
    expect(textOf(assistant.content)).toContain('"arguments":{"id":"v-1"}')

    expect(messages[3]).toStrictEqual({
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'alarm.close',
      content: [{ type: 'text', text: 'closed' }],
      isError: true,
      timestamp: T0 + 3,
    })
  })

  it('drops the whole exchange when a call argument string is not a JSON object', () => {
    const broken: Item = { ...base(4, 'function_call', { name: 'pipe.searchDevices', arguments: 'not-json' }), call_id: 'call-2' }

    const { messages, droppedExchanges } = toModelItems([sys(0, 'BASE PROMPT'), user(1, '查阀房'), broken, output(5, 'call-2', 'ok')])

    expect(droppedExchanges).toBe(1)
    expect(messages.map((message) => message.role)).toStrictEqual(['system'])
  })

  it('drops an exchange that carries a dangling call, and keeps the same call while it waits for approval', () => {
    const dangling = [sys(0, 'BASE PROMPT'), user(1, '关一号阀'), call(2, 'call-1', 'alarm.close', { id: 'v-1' }, null)]
    const waiting = [sys(0, 'BASE PROMPT'), user(1, '关一号阀'), call(2, 'call-1', 'alarm.close', { id: 'v-1' }, 'pending')]

    const dropped = toModelItems(dangling)
    const kept = toModelItems(waiting)

    expect(dropped.droppedExchanges).toBe(1)
    expect(dropped.messages.map((message) => message.role)).toStrictEqual(['system'])
    expect(kept.droppedExchanges).toBe(0)
    expect(kept.messages.map((message) => message.role)).toStrictEqual(['system', 'user', 'assistant'])
    expect(textOf(kept.messages[2].content)).toContain('"id":"call-1"')
  })

  it('trims whole exchanges from the oldest side and never leaves an orphan output behind', () => {
    const items: Item[] = [sys(0, 'BASE PROMPT')]
    for (let turn = 1; turn <= 8; turn += 1) {
      items.push(user(turn * 10, `第 ${turn} 轮`))
      items.push(call(turn * 10 + 1, `call-${turn}`, 'pipe.searchDevices', { turn }))
      items.push(output(turn * 10 + 2, `call-${turn}`, `ok-${turn}`))
      items.push(said(turn * 10 + 3, `第 ${turn} 轮的结果`))
    }

    const { messages, droppedExchanges, overflow } = toModelItems(items, { budget: { maxExchanges: 2, maxBytes: 8192 } })

    expect(overflow).toBe(false)
    expect(droppedExchanges).toBe(6)
    expect(messages[0].role).toBe('system')
    expect((messages[1] as { content: string }).content).toBe('第 7 轮')
    expect((messages[5] as { content: string }).content).toBe('第 8 轮')
    expect(messages).toHaveLength(9)

    const callIds = messages.flatMap((message) => (message.role === 'assistant' ? message.content : []))
    const resultIds = messages.flatMap((message) => (message.role === 'toolResult' ? [message.toolCallId] : []))
    expect(textOf(callIds)).not.toContain('call-6')
    expect(resultIds).toStrictEqual(['call-7', 'call-8'])
  })

  it('reports overflow with only the system message when the newest exchange alone blows the budget', () => {
    const { messages, bytes, droppedExchanges, overflow } = toModelItems([sys(0, 'BASE PROMPT'), user(1, 'x'.repeat(400))], {
      budget: { maxExchanges: 6, maxBytes: 200 },
    })

    expect(overflow).toBe(true)
    expect(droppedExchanges).toBe(1)
    expect(messages.map((message) => message.role)).toStrictEqual(['system'])
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(messages), 'utf8'))
  })

  it('leaves reasoning out of the context unless it is asked for', () => {
    const items = [
      sys(0, 'BASE PROMPT'),
      user(1, '关一号阀'),
      thought(2, '先看阀位'),
      call(3, 'call-1', 'alarm.close', { id: 'v-1' }),
      output(4, 'call-1', 'closed'),
    ]

    const without = toModelItems(items)
    const withThinking = toModelItems(items, { includeReasoning: true })

    expect(textOf(without.messages)).not.toContain('先看阀位')
    expect(textOf(withThinking.messages)).toContain('"type":"thinking"')
    expect(textOf(withThinking.messages)).toContain('"thinking":"先看阀位"')
  })

  it('counts a summary item in bytes without putting it into the messages', () => {
    const items = [sys(0, 'BASE PROMPT'), memo(1, '更早的对话摘要', 0), user(2, '查阀房')]

    const { messages, bytes } = toModelItems(items)
    const memoBytes = Buffer.byteLength(JSON.stringify(items[1].payload), 'utf8')

    expect(textOf(messages)).not.toContain('更早的对话摘要')
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(messages), 'utf8') + memoBytes)
  })

  it('measures bytes as the UTF-8 length of the serialized messages', () => {
    const { messages, bytes } = toModelItems([sys(0, '基础提示词'), user(1, '查一号阀房')])

    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(messages), 'utf8'))
    // 多字节正文按 UTF-8 算：字节数大于同一串的 UTF-16 长度。
    expect(bytes).toBeGreaterThan(JSON.stringify(messages).length)
  })

  it('holds two turns of real-sized results under the default budget', () => {
    // 真机形状：一轮里 3 个工具各回一条顶格结果（每条正好 DEFAULT_RESULT_LIMITS.maxBytes = 8 KiB）。
    const full = 'x'.repeat(DEFAULT_RESULT_LIMITS.maxBytes)
    const items: Item[] = [sys(0, 'BASE PROMPT')]
    for (let turn = 1; turn <= 2; turn += 1) {
      items.push(user(turn * 100, `第 ${turn} 轮，把泵站的泵、区域、报警全取出来`))
      for (let pick = 0; pick < 3; pick += 1) {
        const callId = `call-${turn}-${pick}`
        items.push(call(turn * 100 + pick * 2 + 1, callId, 'pump.list', { turn, pick }))
        items.push(output(turn * 100 + pick * 2 + 2, callId, full))
      }
      items.push(said(turn * 100 + 9, '查到了'))
    }

    const { bytes, droppedExchanges, overflow } = toModelItems(items)

    expect(overflow).toBe(false)
    expect(droppedExchanges).toBe(0)
    // 两轮共 6 条 8 KiB 结果，实测 bytes = 53007：旧缺省 8192 连一条交换都装不下，这里必须富余。
    expect(bytes).toBeGreaterThan(5 * DEFAULT_RESULT_LIMITS.maxBytes)
    expect(bytes).toBeLessThanOrEqual(DEFAULT_ASSEMBLE_BUDGET.maxBytes)
  })

  it('drops the oldest whole exchanges once the byte budget is exceeded', () => {
    // 每轮 ≈ 61 KB（实测 4 轮 243557B 装得下、5 轮 ≈ 304 KB 超）：6 轮 ≈ 366 KB ⇒ 恰丢最老 2 轮。
    const full = 'x'.repeat(DEFAULT_RESULT_LIMITS.maxBytes)
    const items: Item[] = [sys(0, 'BASE PROMPT')]
    for (let turn = 1; turn <= 6; turn += 1) {
      items.push(user(turn * 100, `第 ${turn} 轮`))
      for (let pick = 0; pick < 7; pick += 1) {
        const callId = `call-${turn}-${pick}`
        items.push(call(turn * 100 + pick * 2 + 1, callId, 'pump.list', { turn, pick }))
        items.push(output(turn * 100 + pick * 2 + 2, callId, full))
      }
    }

    const { messages, bytes, droppedExchanges, overflow } = toModelItems(items)

    expect(overflow).toBe(false)
    expect(droppedExchanges).toBe(2)
    expect(messages.flatMap((message) => (message.role === 'user' ? [message.content] : []))).toStrictEqual(['第 3 轮', '第 4 轮', '第 5 轮', '第 6 轮'])
    expect(bytes).toBeLessThanOrEqual(DEFAULT_ASSEMBLE_BUDGET.maxBytes)
    expect(messages.flatMap((message) => (message.role === 'toolResult' ? [message.toolCallId] : []))).toStrictEqual(
      ['3', '4', '5', '6'].flatMap((turn) => [0, 1, 2, 3, 4, 5, 6].map((pick) => `call-${turn}-${pick}`))
    )
  })
})
