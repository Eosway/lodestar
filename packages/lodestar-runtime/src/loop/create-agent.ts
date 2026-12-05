import { Agent, type StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'

import type { RuntimeContext } from '../exec/index.js'

import { toAgentTool } from './tool-adapter.js'

export interface CreateAgentOptions {
  readonly streamFn: StreamFn
  readonly model: Model<Api>
  readonly systemPrompt: string
  readonly ctx: RuntimeContext
}

/**
 * 组装 pi 的 Agent：模型与循环由 pi 负责，工具执行全部委托给 runTool。
 */
export function createAgent(options: CreateAgentOptions): Agent {
  const tools = options.ctx.registry.values().map((tool) => toAgentTool(tool, options.ctx))

  return new Agent({
    initialState: {
      systemPrompt: options.systemPrompt,
      model: options.model,
      tools,
    },
    streamFn: options.streamFn,
  })
}
