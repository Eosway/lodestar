import { ToolRegistry } from '@eosway/lodestar-runtime'
import { isWriteKind } from '@eosway/lodestar-spec'

import type { WriteToolsMode } from './env.js'

/** 被开关扣下的工具。`reason` 与资产声明缺失（`capabilities.missing`）刻意分开，两者不能混。 */
export interface WithheldTool {
  readonly tool: string
  readonly kind: string
  readonly reason: 'WRITE_TOOLS_DISABLED'
}

export interface WriteToolSwitchResult {
  /** 交给模型的那个注册表：`off` 时写类工具已经不在里面。 */
  readonly registry: ToolRegistry
  readonly withheld: readonly WithheldTool[]
}

/**
 * 按开关从注册表里扣下写类工具。
 *
 * 必须发生在**注册表交给模型之前**：模型看不到工具名，system prompt 里也不会出现它的描述。
 * 只把「调用时拒绝」放在执行侧是不够的——模型仍然会照着它的描述去调，然后连着失败。
 *
 * `on` 时原样返回同一个注册表实例，行为与没这个开关时完全一致。
 */
export function applyWriteToolSwitch(registry: ToolRegistry, mode: WriteToolsMode): WriteToolSwitchResult {
  if (mode === 'on') return { registry, withheld: [] }

  const filtered = new ToolRegistry()
  const withheld: WithheldTool[] = []

  for (const tool of registry.values()) {
    if (isWriteKind(tool.manifest.kind)) {
      withheld.push({ tool: tool.manifest.name, kind: tool.manifest.kind, reason: 'WRITE_TOOLS_DISABLED' })
      continue
    }
    filtered.register(tool)
  }

  return { registry: filtered, withheld }
}
