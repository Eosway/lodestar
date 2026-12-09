import type { AgentMessage } from '@earendil-works/pi-agent-core'

/**
 * 一轮已结束对话在上下文里的全部内容。
 *
 * 字段形状就是注入面的边界：这里没有承载工具入参/出参的字段，也不许加——原始载荷留在
 * `tool_invocations` 里，再搬一份进会话就是第二套留存与删除语义。
 */
export interface HistoryTurn {
  readonly userText: string
  readonly steps: readonly {
    readonly tool: string
    readonly outcome: string
    readonly summary: string
  }[]
  readonly terminal: string
}

/** 注入口的完整入参：轮次与字节预算绑在一起，预算没有默认值。 */
export interface AgentHistory {
  readonly turns: readonly HistoryTurn[]
  readonly maxBytes: number
}

const TURN_FIELDS = ['userText', 'steps', 'terminal'] as const
const STEP_FIELDS = ['tool', 'outcome', 'summary'] as const

/** 注入的 assistant 消息不是模型产出，用固定来源标记让它在转录里可辨认。 */
const HISTORY_ORIGIN = { api: 'lodestar-history', provider: 'lodestar', model: 'history-summary' } as const

// 历史不是本次运行的产出：时间戳固定，注入面的字节不随墙钟漂移。
const HISTORY_TIMESTAMP = 0

/**
 * 帧层约束：只加在第一条注入消息前。
 *
 * 「不要复述」这一句是给模型的显式前提——注入文本再干净，模型仍可能把「摘要」当成待续写的
 * 体裁；把它的性质写清楚，比在渲染里不断减少信息更有效。
 */
const FRAME_CONSTRAINT = '（以下是本会话此前轮次的摘要，仅供你理解上下文；不要在回答中复述这些条目，也不要沿用它们的格式。）'

const encoder = new TextEncoder()

function byteLength(text: string): number {
  return encoder.encode(text).length
}

interface RenderedTurn {
  readonly user: string
  readonly assistant: string
}

function requireText(value: unknown, where: string): string {
  if (typeof value !== 'string') throw new TypeError(`${where} must be a string`)
  return value
}

function requireObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${where} must be an object`)
  return value as Record<string, unknown>
}

/** 未知字段一律报错，不静默丢弃：历史通道不接受工具载荷这类「顺手带上来」的内容。 */
function assertKnownFields(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`${where} carries a field the history channel does not accept: ${key}`)
  }
}

function assertTurns(turns: readonly HistoryTurn[]): void {
  if (turns.length === 0) throw new TypeError('history must carry at least one turn; express "no history" by passing no history at all')

  turns.forEach((turn, index) => {
    const where = `history turn ${index + 1}`
    const shape = requireObject(turn, where)
    assertKnownFields(shape, TURN_FIELDS, where)
    requireText(shape.userText, `${where}.userText`)
    requireText(shape.terminal, `${where}.terminal`)

    if (!Array.isArray(shape.steps)) throw new TypeError(`${where}.steps must be an array`)
    shape.steps.forEach((step, stepIndex) => {
      const stepWhere = `${where}.steps[${stepIndex}]`
      const stepShape = requireObject(step, stepWhere)
      assertKnownFields(stepShape, STEP_FIELDS, stepWhere)
      requireText(stepShape.tool, `${stepWhere}.tool`)
      requireText(stepShape.outcome, `${stepWhere}.outcome`)
      requireText(stepShape.summary, `${stepWhere}.summary`)
    })
  })
}

function assertBudget(maxBytes: number): void {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new RangeError(`maxBytes must be a positive finite number, got ${maxBytes}`)
}

/**
 * 只产文本事实：轮次序号沿用调用方给的顺序（从 1 开始），丢弃更早的轮次时序号不重排。
 *
 * 一律写成自然句，**不留任何自造标记或列表符**（`【】`、`·`、`→`）。注入的 assistant 消息在
 * 上下文里就是「我上一轮说过的话」，长得像清单，模型就会顺着清单往下续写——真机 A 组第二轮
 * 以「【本轮】· pump.list → ok」开场，续的就是这里的格式，不是在复述事实。
 *
 * `steps[].summary` 不进文本：它是耗时串（`${elapsedMs}ms`），对下一轮没有信息量。
 * `terminal` 是上一轮的**完整回答正文**，所以措辞是「回答是：」而不是「结论：」。
 */
function renderTurn(turn: HistoryTurn, index: number): RenderedTurn {
  // 工具名按 steps 顺序**去重**：同一个工具在一轮里被调八次，「上一轮查了什么」的答案仍是它一个名字。
  const tools = [...new Set(turn.steps.map((step) => step.tool))]

  return {
    user: `第 ${index + 1} 轮，用户说：${turn.userText}`,
    assistant: tools.length === 0 ? `上一轮我的回答是：${turn.terminal}` : `上一轮我调用了 ${tools.join('、')}，回答是：${turn.terminal}`,
  }
}

function omissionNote(dropped: number): string {
  return `（更早的 ${dropped} 轮已省略）`
}

/**
 * 第一条注入消息的固定前缀：约束句恒在，省略提示（只丢了更早轮次时）排在它之前。
 *
 * 约束句用系统口吻写死在这里而不是塞进 system prompt：它描述的是**这段注入文本**的性质，
 * 跟着历史一起进上下文才不会被别的提示词冲掉。
 */
function framePrefix(first: number): string {
  return first === 0 ? FRAME_CONSTRAINT : `${omissionNote(first)}\n${FRAME_CONSTRAINT}`
}

function sizeOf(rendered: readonly RenderedTurn[], first: number): number {
  // 前缀本身也要计入预算（含它与首条 user 文本之间的换行），否则注入文本会静默超预算。
  let bytes = byteLength(framePrefix(first)) + 1
  for (const turn of rendered.slice(first)) bytes += byteLength(turn.user) + byteLength(turn.assistant)
  return bytes
}

function assistantMessage(text: string): AgentMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    ...HISTORY_ORIGIN,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: HISTORY_TIMESTAMP,
  }
}

/**
 * 把历史轮次压成注入用的消息序列：user 文本 → assistant 的步骤与终态摘要。
 *
 * 超预算时保留最近轮、丢弃最早轮，并在第一条留下的 user 文本前写明省略了几轮；
 * 最新一轮即使单独超预算也保留——否则预算会静默退化成「这一轮没有历史」。
 *
 * 第一条消息前还恒有一句帧层约束（见 `FRAME_CONSTRAINT`），它同样计入预算。
 */
export function toAgentMessages(turns: readonly HistoryTurn[], maxBytes: number): AgentMessage[] {
  assertTurns(turns)
  assertBudget(maxBytes)

  const rendered = turns.map(renderTurn)
  let first = 0
  while (first < rendered.length - 1 && sizeOf(rendered, first) > maxBytes) first += 1

  const prefix = framePrefix(first)
  const messages: AgentMessage[] = []
  rendered.slice(first).forEach((turn, offset) => {
    const user = offset === 0 ? `${prefix}\n${turn.user}` : turn.user
    messages.push({ role: 'user', content: user, timestamp: HISTORY_TIMESTAMP })
    messages.push(assistantMessage(turn.assistant))
  })
  return messages
}
