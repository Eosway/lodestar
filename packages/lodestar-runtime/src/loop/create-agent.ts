import { Agent, type AgentInitialState, type AgentMessage, type StreamFn, type ThinkingLevel } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { Item } from '@eosway/lodestar-spec'

import type { RuntimeContext } from '../exec/index.js'

import { toModelItems, type AssembleBudget } from './assemble.js'
import { toAgentTool } from './tool-adapter.js'

export interface CreateAgentOptions {
  readonly streamFn: StreamFn
  readonly model: Model<Api>
  readonly ctx: RuntimeContext
  /**
   * 会话条目：上下文**只**由它们投影，system 提示词也是其中一条 system 条目。
   *
   * 不给就是「没有上下文」：`initialState` 里连 `messages` 键都不写（不是空数组）。
   */
  readonly initialItems?: readonly Item[]
  /** 工具路由表；只在给了 `initialItems` 时生效，不进库。 */
  readonly routes?: string
  /**
   * 组装预算；不给就是 `DEFAULT_ASSEMBLE_BUDGET`，且装配与不传这个字段逐字节相同。
   *
   * 之所以要这个入口：服务端的「预检」（按 `LODESTAR_CONTEXT_MAX_BYTES` 判断放行）与这里的
   * 「真组装」必须是同一个数——两处口径不一致就会出现「预检放行、组装仍按旧值裁」。
   */
  readonly budget?: AssembleBudget
  /** 思考档位；不给就沿用 pi 的缺省（`off`），装配与不传这个字段逐字节相同。 */
  readonly thinkingLevel?: ThinkingLevel
}

/**
 * 组装 pi 的 Agent：模型与循环由 pi 负责，工具执行全部委托给 runTool。
 */
export function createAgent(options: CreateAgentOptions): Agent {
  const tools = options.ctx.registry.values().map((tool) => toAgentTool(tool, options.ctx))

  const initialState: AgentInitialState = {
    model: options.model,
    tools,
    // 思考档位只在显式给出时才写这一个键：pi 读的是 `initialState?.thinkingLevel ?? "off"`，
    // 写 `thinkingLevel: undefined` 与不写等价，但「不写」才是装配可以逐字节复述的事实。
    ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
  }

  // 上下文只有一个来源：会话条目。没有条目就没有上下文——`systemPrompt` 这条路已经删掉，
  // 提示词现在是条目流里的第一条 system 条目，不再是装配参数。
  const messages = options.initialItems === undefined ? undefined : assembleMessages(options.initialItems, options.routes, options.budget)

  return new Agent({
    initialState: messages === undefined ? initialState : { ...initialState, messages },
    streamFn: options.streamFn,
  })
}

/**
 * 条目投影：溢出由调用方转 `CONTEXT_OVERFLOW`，装配层只把事实抛出来。
 *
 * 投影里如果已经有 system 消息，pi 不会再拼 `initialState.systemPrompt` 与工具声明
 * （`pi-agent-core/dist/agent.js:33-35`）——这是对的：条目里的 system 就是那份提示词；
 * 工具声明则由 loop 在每次请求前按 `context.tools` 与转录的差追加（`agent-loop.js:217-258`）。
 */
function assembleMessages(items: readonly Item[], routes: string | undefined, budget: AssembleBudget | undefined): AgentMessage[] {
  const assembled = toModelItems(items, {
    ...(routes === undefined ? {} : { routes }),
    ...(budget === undefined ? {} : { budget }),
  })
  if (assembled.overflow) throw new RangeError('context_overflow')
  return [...assembled.messages]
}
