import type { AgentTool } from '@earendil-works/pi-agent-core'

import { runTool, type RuntimeContext } from '../execute.js'
import type { RegisteredTool } from '../registry.js'

/**
 * 把一个已注册工具包装成 pi 的 AgentTool。
 *
 * 适配器只做转调：治理全部留在 runTool，pi 侧不承载任何策略。
 */
export function toAgentTool(tool: RegisteredTool, ctx: RuntimeContext): AgentTool {
  return {
    name: tool.manifest.name,
    label: tool.manifest.title,
    description: tool.manifest.description,
    parameters: tool.manifest.inputSchema,
    execute: async (_toolCallId, params) => {
      const result = await runTool(ctx, { tool: tool.manifest.name, args: params as Record<string, unknown> })

      if (!result.ok) {
        throw new Error(`${result.code}: ${result.reason}`)
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result.data) }],
        details: { auditId: result.auditId, elapsedMs: result.elapsedMs },
      }
    },
  }
}
