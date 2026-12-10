import { describe, expect, it } from 'vitest'

import { toAgentMessages, type HistoryTurn } from '../src/index.js'

/** 今天（改动前）的渲染结果，逐字抄下来当黄金串：老数据只能与它逐字节相同。 */
const GOLDEN_ONE_TOOL = '上一轮我调用了 pipe.searchDevices，回答是：completed'
const GOLDEN_TWO_TOOLS = '上一轮我调用了 pipe.searchDevices、valve.close，回答是：一号阀房查完了，没有异常。'

const legacyOneTool: HistoryTurn = { userText: '查一号阀房', steps: [{ tool: 'pipe.searchDevices', outcome: 'ok' }], terminal: 'completed' }

const legacyTwoTools: HistoryTurn = {
  userText: '查一号阀房',
  steps: [
    { tool: 'pipe.searchDevices', outcome: 'ok' },
    { tool: 'valve.close', outcome: 'UPSTREAM_UNAUTHORIZED' },
  ],
  terminal: '一号阀房查完了，没有异常。',
}

const projectedTurn: HistoryTurn = {
  userText: '查三期泵',
  steps: [{ tool: 'alarm.query', outcome: 'ok', projection: { action: 'query', count: 8, entities: [{ id: 'p-3', name: '三期3号泵' }] } }],
  terminal: '三期3号泵下有三条未处理报警。',
}

const expectedAssistant = (turn: HistoryTurn): string =>
  toAgentMessages([turn], 4096)
    .filter((message) => message.role === 'assistant')
    .map((message) => (message as { content: { text: string }[] }).content[0]!.text)
    .join('')

describe('history rendering with a tool result projection', () => {
  it('puts the entities and the count in parentheses, and never the raw JSON', () => {
    const text = expectedAssistant(projectedTurn)

    expect(text).toBe('上一轮我调用了 alarm.query（三期3号泵，8 条），回答是：三期3号泵下有三条未处理报警。')
    expect(text).toContain('8 条')
    expect(text).toContain('三期3号泵')
    // 回放只渲染投影：结果正文（JSON）一个字都不该进来。
    expect(text).not.toContain('{"')
  })

  it('renders a step without a projection exactly as it does today', () => {
    expect(expectedAssistant(legacyOneTool)).toBe(GOLDEN_ONE_TOOL)
    expect(expectedAssistant(legacyTwoTools)).toBe(GOLDEN_TWO_TOOLS)
  })

  it('leaves a step without a projection untouched even when a sibling carries one', () => {
    const mixed: HistoryTurn = {
      userText: '查一号阀房',
      steps: [
        { tool: 'pipe.searchDevices', outcome: 'ok', projection: { action: 'query', count: 2, entities: [{ id: 'p-1', name: '一号泵' }] } },
        { tool: 'valve.close', outcome: 'UPSTREAM_UNAUTHORIZED' },
      ],
      terminal: '一号阀房查完了，没有异常。',
    }

    expect(expectedAssistant(mixed)).toBe('上一轮我调用了 pipe.searchDevices（一号泵，2 条）、valve.close，回答是：一号阀房查完了，没有异常。')
  })

  it('merges repeated calls of the same tool into one name with the entities and counts added up', () => {
    const repeated: HistoryTurn = {
      userText: '查两台泵',
      steps: [
        { tool: 'alarm.query', outcome: 'ok', projection: { action: 'query', count: 8, entities: [{ id: 'p-3', name: '三期3号泵' }] } },
        {
          tool: 'alarm.query',
          outcome: 'ok',
          projection: {
            action: 'query',
            count: 5,
            entities: [
              { id: 'p-4', name: '四期4号泵' },
              { id: 'p-3', name: '三期3号泵' },
            ],
          },
        },
      ],
      terminal: '两台泵都有报警。',
    }

    // 同一个 id 只出一次；条数相加（8 + 5）；名字只出现一次。
    expect(expectedAssistant(repeated)).toBe('上一轮我调用了 alarm.query（三期3号泵、四期4号泵，13 条），回答是：两台泵都有报警。')
  })

  it('prefers the entity name and falls back to the id', () => {
    const unnamed: HistoryTurn = {
      userText: '查',
      steps: [{ tool: 'alarm.query', outcome: 'ok', projection: { action: 'query', entities: [{ id: 'p-3' }] } }],
      terminal: '只有编号。',
    }

    expect(expectedAssistant(unnamed)).toBe('上一轮我调用了 alarm.query（p-3），回答是：只有编号。')
  })

  it('writes no parentheses when the projection says nothing', () => {
    const empty: HistoryTurn = {
      userText: '查',
      steps: [{ tool: 'alarm.query', outcome: 'ok', projection: { action: 'query', entities: [] } }],
      terminal: '什么都没有。',
    }

    expect(expectedAssistant(empty)).toBe('上一轮我调用了 alarm.query，回答是：什么都没有。')
  })

  it('still trims whole turns against maxBytes when the projections make the text longer', () => {
    const t1: HistoryTurn = {
      userText: '查三期泵',
      steps: [{ tool: 'alarm.query', outcome: 'ok', projection: { action: 'query', count: 8, entities: [{ id: 'p-3', name: '三期3号泵' }] } }],
      terminal: '三期3号泵下有三条未处理报警。',
    }
    const t2: HistoryTurn = { userText: '再看四号', steps: [], terminal: '四号泵没有报警。' }
    const t3: HistoryTurn = {
      userText: '那就关掉三号',
      steps: [{ tool: 'valve.close', outcome: 'ok', projection: { action: 'write', entities: [{ id: 'v-1', name: '三号阀' }] } }],
      terminal: '已经关掉了。',
    }

    // 后两轮渲染后的字节（黄金串，UTF-8）：恰好装下 → 丢第一轮；少一字节 → 再丢一轮。
    const encoder = new TextEncoder()
    const bytes = (text: string): number => encoder.encode(text).length
    const lastTwo =
      bytes('（更早的 1 轮已省略）') +
      1 +
      bytes('第 2 轮，用户说：再看四号') +
      bytes('上一轮我的回答是：四号泵没有报警。') +
      bytes('第 3 轮，用户说：那就关掉三号') +
      bytes('上一轮我调用了 valve.close（三号阀），回答是：已经关掉了。')

    expect(toAgentMessages([t1, t2, t3], lastTwo)).toHaveLength(4)
    expect(toAgentMessages([t1, t2, t3], lastTwo - 1)).toHaveLength(2)
  })
})
