import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { toAgentMessages, type HistoryTurn } from '../src/index.js'

const searchTurn: HistoryTurn = {
  userText: '查一号阀房',
  steps: [{ tool: 'pipe.searchDevices', outcome: 'ok', summary: '命中 2 台' }],
  terminal: 'completed',
}

const plainTurn: HistoryTurn = { userText: '再查二号', steps: [], terminal: 'rejected' }

const failedTurn: HistoryTurn = {
  userText: '关掉一号',
  steps: [{ tool: 'valve.close', outcome: 'error', summary: '权限不足' }],
  terminal: 'failed',
}

const threeTurns: readonly HistoryTurn[] = [searchTurn, plainTurn, failedTurn]

/** 三轮完整压出来后正好 362 字节；丢掉最早一轮（并加上省略说明）是 253 字节，只剩最后一轮是 161 字节。 */
const FULL_BYTES = 362
const FROM_SECOND_BYTES = 253
const FROM_THIRD_BYTES = 161

function textOf(message: unknown): string {
  const content = (message as { content: unknown }).content
  if (typeof content === 'string') return content
  return (content as { text: string }[]).map((block) => block.text).join('')
}

describe('toAgentMessages', () => {
  it('renders a turn as user text followed by an assistant summary of steps and terminal state', () => {
    const messages = toAgentMessages([plainTurn], 1024)

    expect(messages).toEqual([
      { role: 'user', content: '【历史第 1 轮 · 用户】再查二号', timestamp: 0 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '【历史第 1 轮 · 助手】\n结论：rejected' }],
        api: 'lodestar-history',
        provider: 'lodestar',
        model: 'history-summary',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: 0,
      },
    ])
  })

  it('keeps every turn when the whole history fits', () => {
    const messages = toAgentMessages(threeTurns, FULL_BYTES)

    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
    expect(messages.map(textOf).join('\n')).not.toContain('已省略')
  })

  it('drops the oldest turn as soon as the budget is one byte short, and notes how many were left out', () => {
    const kept = toAgentMessages(threeTurns, FULL_BYTES - 1)

    expect(kept).toHaveLength(4)
    expect(textOf(kept[0])).toBe('（更早的 1 轮已省略）\n【历史第 2 轮 · 用户】再查二号')
    expect(textOf(kept[3])).toContain('结论：failed')
  })

  it('charges the omission note to the same budget', () => {
    // 两轮 + 说明恰好 253；少一个字节就只能留最后一轮，说明也从「1 轮」变成「2 轮」。
    expect(toAgentMessages(threeTurns, FROM_SECOND_BYTES)).toHaveLength(4)
    expect(toAgentMessages(threeTurns, FROM_SECOND_BYTES - 1)).toHaveLength(2)
  })

  it('keeps only the newest turn and names the gap when the budget is far too small', () => {
    const messages = toAgentMessages(threeTurns, FROM_THIRD_BYTES - 1)

    expect(messages).toHaveLength(2)
    expect(textOf(messages[0])).toBe('（更早的 2 轮已省略）\n【历史第 3 轮 · 用户】关掉一号')
  })

  it('keeps the newest turn even when it alone exceeds the budget', () => {
    const messages = toAgentMessages(threeTurns, 1)

    expect(messages).toHaveLength(2)
    expect(textOf(messages[1])).toContain('· valve.close → error：权限不足')
    expect(textOf(messages[1])).toContain('结论：failed')
  })

  it('never claims the system prompt: history is text facts only', () => {
    const roles = toAgentMessages(threeTurns, FULL_BYTES).map((message) => message.role)

    expect(roles).not.toContain('system')
    expect(roles).not.toContain('toolResult')
  })

  it('rejects a turn that carries a field the history channel does not accept', () => {
    const smuggled = { ...searchTurn, inputPayload: { raw: '工具入参原文' } } as unknown as HistoryTurn

    expect(() => toAgentMessages([smuggled], 1024)).toThrow(TypeError)
    expect(() => toAgentMessages([smuggled], 1024)).toThrow('carries a field the history channel does not accept: inputPayload')
  })

  it('rejects a step that carries a payload field too', () => {
    const turn: HistoryTurn = { ...searchTurn, steps: [{ ...searchTurn.steps[0], outputPayload: '原文' }] } as unknown as HistoryTurn

    expect(() => toAgentMessages([turn], 1024)).toThrow('history turn 1.steps[0] carries a field the history channel does not accept: outputPayload')
  })

  it('rejects a non-string field rather than rendering undefined into the prompt', () => {
    const turn = { ...searchTurn, userText: undefined } as unknown as HistoryTurn

    expect(() => toAgentMessages([turn], 1024)).toThrow('history turn 1.userText must be a string')
  })

  it('rejects an empty turn list: no history is expressed by passing none', () => {
    expect(() => toAgentMessages([], 1024)).toThrow('history must carry at least one turn')
  })

  it('rejects a budget that is not a positive finite number', () => {
    expect(() => toAgentMessages([plainTurn], 0)).toThrow(RangeError)
    expect(() => toAgentMessages([plainTurn], Number.NaN)).toThrow('maxBytes must be a positive finite number')
    expect(() => toAgentMessages([plainTurn], Number.POSITIVE_INFINITY)).toThrow(RangeError)
  })
})

interface LedgerEntry {
  readonly symbol: string
  readonly kind: string
  readonly status: string
  readonly usedAt?: readonly string[]
}

interface Ledger {
  readonly boundary: { readonly allowedFiles: readonly string[] }
  readonly symbols: readonly LedgerEntry[]
}

const ledgerPath = fileURLToPath(new URL('../fixtures/pi-surface/pi-surface.json', import.meta.url))

/** 台账是这次新用法唯一的登记处：登记掉了，`pnpm test:contract` 才会说明为什么不能这么接。 */
describe('pi surface ledger', () => {
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as Ledger

  it('registers the history injection path as a used pi symbol', () => {
    expect(ledger.symbols.find((entry) => entry.symbol === 'AgentInitialState')).toMatchObject({ status: 'used', usedAt: ['src/loop/create-agent.ts'] })
  })

  it('keeps every pi option hook forbidden', () => {
    // 不点名具体钩子：台账里 option 类条目有一个改成非 forbidden，注入就多了一条绕过治理链的路。
    expect(ledger.symbols.filter((entry) => entry.kind === 'option').map((entry) => entry.status)).toEqual(['forbidden', 'forbidden', 'forbidden', 'forbidden'])
  })

  it('declares the history module inside the pi boundary', () => {
    expect(ledger.boundary.allowedFiles).toContain('src/loop/history.ts')
  })
})
