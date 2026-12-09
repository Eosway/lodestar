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

/**
 * 三条预算常量都用渲染后的真实字节数算（UTF-8），算式写在注释里，渲染文本一改就跟着改。
 *
 * - 单轮：t1 = 103、t2 = 71、t3 = 90 字节；省略说明 30 字节。
 * - `FULL_BYTES` = 103 + 71 + 90 = 264（三轮，没有固定前缀）
 * - `FROM_SECOND_BYTES` = 30 + 1 + 71 + 90 = 192（省略说明 + 换行 + 后两轮）
 * - `FROM_THIRD_BYTES` = 30 + 1 + 90 = 121（省略说明 + 换行 + 最后一轮）
 */
const FULL_BYTES = 264
const FROM_SECOND_BYTES = 192
const FROM_THIRD_BYTES = 121

function textOf(message: unknown): string {
  const content = (message as { content: unknown }).content
  if (typeof content === 'string') return content
  return (content as { text: string }[]).map((block) => block.text).join('')
}

describe('toAgentMessages', () => {
  it('renders a turn as user text followed by an assistant summary of steps and terminal state', () => {
    const messages = toAgentMessages([plainTurn], 1024)

    expect(messages).toEqual([
      { role: 'user', content: '第 1 轮，用户说：再查二号', timestamp: 0 },
      {
        role: 'assistant',
        content: [{ type: 'text', text: '上一轮我的回答是：rejected' }],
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
    expect(textOf(kept[0])).toBe('（更早的 1 轮已省略）\n第 2 轮，用户说：再查二号')
    expect(textOf(kept[3])).toContain('回答是：failed')
  })

  it('charges the omission note to the same budget', () => {
    // 两轮 + 说明恰好 253；少一个字节就只能留最后一轮，说明也从「1 轮」变成「2 轮」。
    expect(toAgentMessages(threeTurns, FROM_SECOND_BYTES)).toHaveLength(4)
    expect(toAgentMessages(threeTurns, FROM_SECOND_BYTES - 1)).toHaveLength(2)
  })

  it('keeps only the newest turn and names the gap when the budget is far too small', () => {
    const messages = toAgentMessages(threeTurns, FROM_THIRD_BYTES - 1)

    expect(messages).toHaveLength(2)
    expect(textOf(messages[0])).toBe('（更早的 2 轮已省略）\n第 3 轮，用户说：关掉一号')
  })

  it('keeps the newest turn even when it alone exceeds the budget', () => {
    const messages = toAgentMessages(threeTurns, 1)

    expect(messages).toHaveLength(2)
    expect(textOf(messages[1])).toContain('valve.close')
    expect(textOf(messages[1])).toContain('回答是：failed')
  })

  it('renders plain sentences: no bracket markers, no bullets, no arrows', () => {
    // 真机 A 组第二轮的「【本轮】· pump.list → ok」就是从这里续写出来的：
    // 注入面一旦长得像清单，模型就照格式接着写。所以三个标记符一个都不许留。
    const turn: HistoryTurn = {
      userText: '查一号阀房',
      steps: [
        { tool: 'pipe.searchDevices', outcome: 'ok', summary: '412ms' },
        { tool: 'valve.close', outcome: 'UPSTREAM_UNAUTHORIZED', summary: '31ms' },
        // 同一个工具在一轮里被调多次，名字只该出现一次。
        { tool: 'pipe.searchDevices', outcome: 'ok', summary: '98ms' },
      ],
      terminal: '一号阀房查完了，没有异常。',
    }

    const assistant = toAgentMessages([turn], 4096)
      .filter((message) => message.role === 'assistant')
      .map(textOf)
      .join('\n')

    for (const marker of ['【', '·', '→']) expect(assistant).not.toContain(marker)
    expect(assistant).toBe('上一轮我调用了 pipe.searchDevices、valve.close，回答是：一号阀房查完了，没有异常。')
  })

  it('says nothing about tools when the turn called none', () => {
    const assistant = toAgentMessages([plainTurn], 4096)
      .filter((message) => message.role === 'assistant')
      .map(textOf)
      .join('\n')

    expect(assistant).toBe('上一轮我的回答是：rejected')
  })

  it('opens the first kept message with the omission note, and only that one', () => {
    const messages = toAgentMessages(threeTurns, FROM_SECOND_BYTES)

    expect(textOf(messages[0])).toBe('（更早的 1 轮已省略）\n第 2 轮，用户说：再查二号')
    expect(textOf(messages[2])).toBe('第 3 轮，用户说：关掉一号')
  })

  it('keeps step summaries out of the rendered text entirely', () => {
    // `summary` 是耗时串（`${elapsedMs}ms`），不进注入面；哨兵值一旦漏出来就说明有人把它拼回去了。
    const sentinel = 'ZZ_SUMMARY_SENTINEL'
    const turn: HistoryTurn = { userText: '查一号阀房', steps: [{ tool: 'pipe.searchDevices', outcome: 'ok', summary: sentinel }], terminal: 'completed' }

    const text = toAgentMessages([turn], 4096).map(textOf).join('\n')

    expect(text).not.toContain(sentinel)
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
