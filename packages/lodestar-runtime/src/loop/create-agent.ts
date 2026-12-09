import { Agent, type AgentInitialState, type StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'

import type { RuntimeContext } from '../exec/index.js'

import { toAgentMessages, type AgentHistory } from './history.js'
import { toAgentTool } from './tool-adapter.js'

export interface CreateAgentOptions {
  readonly streamFn: StreamFn
  readonly model: Model<Api>
  readonly systemPrompt: string
  readonly ctx: RuntimeContext
  /** 同会话的历史与字节预算；不给就是「没有历史」，装配与不传之前逐字节相同。 */
  readonly history?: AgentHistory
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
  }

  // 历史只从 initialState.messages 进去：systemPrompt 与 tools 仍是转录的首条 system 消息。
  // 没有历史时这个字段一个字节都不写——「空数组等于没传」只是 pi 1.8.0 的实现细节，装配不押在它上面。
  const messages = options.history === undefined ? undefined : toAgentMessages(options.history.turns, options.history.maxBytes)

  return new Agent({
    initialState: messages === undefined ? initialState : { ...initialState, messages },
    streamFn: options.streamFn,
  })
}
