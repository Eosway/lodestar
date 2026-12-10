import { Agent, type AgentInitialState, type AgentMessage, type StreamFn, type ThinkingLevel } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { Item } from '@eosway/lodestar-spec'

import type { RuntimeContext } from '../exec/index.js'

import { toModelItems } from './assemble.js'
import { toAgentMessages, type AgentHistory } from './history.js'
import { toAgentTool } from './tool-adapter.js'

export interface CreateAgentOptions {
  readonly streamFn: StreamFn
  readonly model: Model<Api>
  readonly systemPrompt: string
  readonly ctx: RuntimeContext
  /** 同会话的历史与字节预算；不给就是「没有历史」，装配与不传之前逐字节相同。 */
  readonly history?: AgentHistory
  /** 会话条目：给出时上下文完全由它们投影，这是新装配面。 */
  readonly initialItems?: readonly Item[]
  /** 工具路由表；只在给了 `initialItems` 时生效，不进库。 */
  readonly routes?: string
  /** 思考档位；不给就沿用 pi 的缺省（`off`），装配与不传这个字段逐字节相同。 */
  readonly thinkingLevel?: ThinkingLevel
}

/**
 * 组装 pi 的 Agent：模型与循环由 pi 负责，工具执行全部委托给 runTool。
 */
export function createAgent(options: CreateAgentOptions): Agent {
  const tools = options.ctx.registry.values().map((tool) => toAgentTool(tool, options.ctx))

  const initialState: AgentInitialState = {
    systemPrompt: options.systemPrompt,
    model: options.model,
    tools,
    // 思考档位只在显式给出时才写这一个键：pi 读的是 `initialState?.thinkingLevel ?? "off"`，
    // 写 `thinkingLevel: undefined` 与不写等价，但「不写」才是装配可以逐字节复述的事实。
    ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
  }

  // 上下文只有一个来源：给了会话条目就按条目投影，否则退回旧的历史注入。
  // 两者同时给时以 `initialItems` 为准（条目是落库事实，历史是它的上一代投影）；这个优先级
  // 是过渡期的约定，收敛步会删掉 `history` 这条路。
  const messages = options.initialItems === undefined ? legacyMessages(options.history) : assembleMessages(options.initialItems, options.routes)

  return new Agent({
    initialState: messages === undefined ? initialState : { ...initialState, messages },
    streamFn: options.streamFn,
  })
}

/** 旧历史注入：没有历史时一个字节都不写。 */
function legacyMessages(history: AgentHistory | undefined): AgentMessage[] | undefined {
  return history === undefined ? undefined : toAgentMessages(history.turns, history.maxBytes)
}

/**
 * 条目投影：溢出由调用方转 `CONTEXT_OVERFLOW`，装配层只把事实抛出来。
 *
 * 投影里如果已经有 system 消息，pi 不会再拼 `initialState.systemPrompt` 与工具声明
 * （`pi-agent-core/dist/agent.js:33-35`）——这是对的：条目里的 system 就是那份提示词；
 * 工具声明则由 loop 在每次请求前按 `context.tools` 与转录的差追加（`agent-loop.js:217-258`）。
 */
function assembleMessages(items: readonly Item[], routes: string | undefined): AgentMessage[] {
  const assembled = toModelItems(items, routes === undefined ? {} : { routes })
  if (assembled.overflow) throw new RangeError('context_overflow')
  return [...assembled.messages]
}
