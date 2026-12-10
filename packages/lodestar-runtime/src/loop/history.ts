import type { AgentMessage } from '@earendil-works/pi-agent-core'

import type { ToolResultProjection } from './tool-projection.js'

/**
 * 一轮已结束对话在上下文里的全部内容。
 *
 * 字段形状就是注入面的边界：这里没有承载工具入参/出参的字段，也不许加——原始载荷留在
 * `tool_invocations` 里，再搬一份进会话就是第二套留存与删除语义。`projection` 是例外，
 * 因为它是**有界语义投影**（谁、几条），不是载荷本身。
 */
export interface HistoryTurn {
  readonly userText: string
  readonly steps: readonly {
    readonly tool: string
    readonly outcome: string
    readonly projection?: ToolResultProjection
  }[]
  readonly terminal: string
}

/** 注入口的完整入参：轮次与字节预算绑在一起，预算没有默认值。 */
export interface AgentHistory {
  readonly turns: readonly HistoryTurn[]
  readonly maxBytes: number
}

const TURN_FIELDS = ['userText', 'steps', 'terminal'] as const
const STEP_FIELDS = ['tool', 'outcome', 'projection'] as const
const PROJECTION_FIELDS = ['action', 'count', 'entities'] as const
const ENTITY_FIELDS = ['id', 'name'] as const

/** 注入的 assistant 消息不是模型产出，用固定来源标记让它在转录里可辨认。 */
const HISTORY_ORIGIN = { api: 'lodestar-history', provider: 'lodestar', model: 'history-summary' } as const

// 历史不是本次运行的产出：时间戳固定，注入面的字节不随墙钟漂移。
const HISTORY_TIMESTAMP = 0

/** 合并多次调用后仍然只留 5 个指代锚点：历史里再多也读不出「那 4 号是谁」。 */
const MAX_PROJECTION_ENTITIES = 5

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

/** 投影也是注入面的一部分：形状与 `ToolResultProjection` 同源，多一个键同样不接收。 */
function assertProjection(value: unknown, where: string): void {
  const shape = requireObject(value, where)
  assertKnownFields(shape, PROJECTION_FIELDS, where)

  if (shape.action !== 'query' && shape.action !== 'write') throw new TypeError(`${where}.action must be "query" or "write"`)
  if (shape.count !== undefined && typeof shape.count !== 'number') throw new TypeError(`${where}.count must be a number`)

  if (!Array.isArray(shape.entities)) throw new TypeError(`${where}.entities must be an array`)
  shape.entities.forEach((entity, index) => {
    const entityWhere = `${where}.entities[${index}]`
    const entityShape = requireObject(entity, entityWhere)
    assertKnownFields(entityShape, ENTITY_FIELDS, entityWhere)
    requireText(entityShape.id, `${entityWhere}.id`)
    if (entityShape.name !== undefined) requireText(entityShape.name, `${entityWhere}.name`)
  })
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
      if (stepShape.projection !== undefined) assertProjection(stepShape.projection, `${stepWhere}.projection`)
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
 * `terminal` 是上一轮的**完整回答正文**，所以措辞是「回答是：」而不是「结论：」。
 * 工具结果只以投影进文本（谁、几条），**不回灌 JSON**：正文留在存储里，回放不复述载荷。
 */
function renderTurn(turn: HistoryTurn, index: number): RenderedTurn {
  const calls = summarizeTools(turn.steps)

  return {
    user: `第 ${index + 1} 轮，用户说：${turn.userText}`,
    assistant: calls.length === 0 ? `上一轮我的回答是：${turn.terminal}` : `上一轮我调用了 ${calls.join('、')}，回答是：${turn.terminal}`,
  }
}

/** 同一工具的多次调用合并成一句话：名字只出现一次，括号里的内容累加。 */
function summarizeTools(steps: readonly HistoryTurn['steps'][number][]): string[] {
  const order: string[] = []
  const grouped = new Map<string, { readonly names: string[]; readonly ids: Set<string>; count: number | undefined }>()

  for (const step of steps) {
    if (!grouped.has(step.tool)) {
      order.push(step.tool)
      grouped.set(step.tool, { names: [], ids: new Set(), count: undefined })
    }
    const group = grouped.get(step.tool)!
    // 老数据（没有投影）不动这个词条：它的括号内容保持为空，渲染出来与今天逐字节相同。
    if (step.projection === undefined) continue
    if (step.projection.count !== undefined) group.count = (group.count ?? 0) + step.projection.count
    for (const entity of step.projection.entities) {
      if (group.ids.has(entity.id)) continue
      group.ids.add(entity.id)
      group.names.push(entity.name ?? entity.id)
    }
  }

  return order.map((tool) => {
    const group = grouped.get(tool)!
    const detail = describeGroup(group.names, group.count)
    return detail === undefined ? tool : `${tool}（${detail}）`
  })
}

/** 括号内容：实体名在前、条数在后；两样都没有就**不写括号**（不做空括号）。 */
function describeGroup(names: readonly string[], count: number | undefined): string | undefined {
  const parts: string[] = []
  if (names.length > 0) parts.push(names.slice(0, MAX_PROJECTION_ENTITIES).join('、'))
  if (count !== undefined) parts.push(`${count} 条`)
  return parts.length === 0 ? undefined : parts.join('，')
}

function omissionNote(dropped: number): string {
  return `（更早的 ${dropped} 轮已省略）`
}

function sizeOf(rendered: readonly RenderedTurn[], first: number): number {
  let bytes = first === 0 ? 0 : byteLength(omissionNote(first)) + 1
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
 */
export function toAgentMessages(turns: readonly HistoryTurn[], maxBytes: number): AgentMessage[] {
  assertTurns(turns)
  assertBudget(maxBytes)

  const rendered = turns.map(renderTurn)
  let first = 0
  while (first < rendered.length - 1 && sizeOf(rendered, first) > maxBytes) first += 1

  const note = first === 0 ? undefined : omissionNote(first)
  const messages: AgentMessage[] = []
  rendered.slice(first).forEach((turn, offset) => {
    const user = offset === 0 && note !== undefined ? `${note}\n${turn.user}` : turn.user
    messages.push({ role: 'user', content: user, timestamp: HISTORY_TIMESTAMP })
    messages.push(assistantMessage(turn.assistant))
  })
  return messages
}
