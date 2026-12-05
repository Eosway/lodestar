import { ToolRegistry, type CompiledCapset, type RegisteredTool } from '@eosway/lodestar-runtime'
import { isWriteKind } from '@eosway/lodestar-spec'

import type { WriteToolsMode } from './env.js'
import type { CapabilitiesView } from './capabilities.js'

/** 被开关扣下的工具。`reason` 与资产声明缺失（`capabilities.diagnostics`）刻意分开，两者不能混。 */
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
 * 装配写侧开关的**全部**产物，让 `main.ts` 只剩「把结果交出去」。
 *
 * 抽出来的原因不是美观：`off` 的全部保证都挂在「交给模型的是过滤后的注册表」这一件事上，
 * 而它原本是 `main.ts` 里一行没人测得到的选择（拿 `capset.registry` 还是 `wire.registry`）。
 * 现在注册表、写类清单、能力面三处同源地从这里出，`main.ts` 不再自己挑注册表。
 */
export interface WiringResult extends WriteToolSwitchResult {
  /** 开关之后模型仍能看到的写类工具（`on` 时非空，`off` 时恒空）。 */
  readonly writeTools: readonly RegisteredTool[]
  /** `GET /capabilities` 的响应体，工具清单与诊断都取自已装配的结果。 */
  readonly capabilities: CapabilitiesView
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

/** 开关 + 能力面一次装配。`main.ts` 只调用这个，不再直接引用 `capset.registry`。 */
export function wireWriteTools(capset: CompiledCapset, mode: WriteToolsMode): WiringResult {
  const { registry, withheld } = applyWriteToolSwitch(capset.registry, mode)
  return {
    registry,
    withheld,
    writeTools: registry.values().filter((tool) => isWriteKind(tool.manifest.kind)),
    capabilities: {
      capset: `${capset.manifest.name}@${capset.manifest.version}`,
      writeTools: mode,
      tools: registry.names(),
      withheld,
      // 缺失与降级一起交出去：`degraded` 是「可用但受接口限制」，运维排查超时/条数上限
      // 靠的就是它；只报 `missing` 会让人以为没降级。
      diagnostics: capset.diagnostics.map((diagnostic) => ({
        kind: diagnostic.kind,
        tool: diagnostic.tool,
        reason: diagnostic.reason,
        source: diagnostic.source,
      })),
    },
  }
}
