import type { AgentTool } from '@earendil-works/pi-agent-core'

import { runTool, type RuntimeContext } from '../execute.js'
import type { RegisteredTool } from '../registry.js'

import { clampToolResult } from './tool-result.js'

/** 把失败详情带进工具错误，模型才能按字段纠正重试。 */
function describeFailure(code: string, reason: string, details?: Record<string, unknown>): string {
  const errors = details?.errors
  if (!Array.isArray(errors) || errors.length === 0) return `${code}: ${reason}`

  return `${code}: ${reason} — ${errors.map((item) => String(item)).join('; ')}`
}

/**
 * 把一个已注册工具包装成 pi 的 AgentTool。
 *
 * 适配器只做转调与上下文预算：治理全部留在 runTool，pi 侧不承载任何策略。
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
        throw new Error(describeFailure(result.code, result.reason, result.details))
      }

      const clamped = clampToolResult(result.data)

      return {
        content: [{ type: 'text', text: JSON.stringify(clamped.value) }],
        details: { auditId: result.auditId, elapsedMs: result.elapsedMs, truncated: clamped.truncated },
      }
    },
  }
}
