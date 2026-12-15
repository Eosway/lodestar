import { ToolRegistry, type CompiledCapset, type RegisteredTool } from '@eosway/lodestar-runtime'
import { isWriteKind, projectInputSchema, type ToolKind, type UiHint } from '@eosway/lodestar-spec'

import type { WriteToolsMode } from './env/index.js'
import type { RunHubLogger } from './logging.js'
import type { CapabilityTool, CapabilitiesView } from './capabilities.js'

/** 被开关扣下的工具。`reason` 与资产声明缺失（`capabilities.diagnostics`）刻意分开，两者不能混。 */
export interface WithheldTool {
  readonly tool: string
  readonly kind: ToolKind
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

export interface WireWriteToolsOptions {
  /**
   * 能力面被裁过要留痕：面板拿到的字段定义与资产原文不等，是运维必须看得见的事实。
   *
   * 缺省不打：单测与嵌入方不该被日志绑住（与 `RunHub`/`DbLock` 同一约定——有就报，没有就静默）。
   */
  readonly logger?: RunHubLogger
}

/**
 * 一个工具在能力面里的样子：名字、标题、类别、输入字段定义，声明过才带渲染提示。
 *
 * `inputSchema` **恒在**：`manifest.inputSchema` 在 capset 契约里是必填（`tool.ts:84`），
 * 所以没有「这个工具没有输入」与「没声明」的区分问题——只有投影本身可能被裁。
 */
function capabilityTool(tool: RegisteredTool, logger?: RunHubLogger): CapabilityTool {
  const manifest = tool.manifest
  const ui = manifest.ui
  // 投影是 spec 的纯函数：裁剪口径只能有一处，否则面板看到的字段与服务端理解的字段会分叉。
  const projection = projectInputSchema(manifest.inputSchema)
  if (projection.truncated) {
    logger?.warn({ tool: manifest.name, bytes: projection.bytes }, '能力面里的输入 schema 被裁过：面板拿到的字段定义与资产原文不等')
  }

  return {
    name: manifest.name,
    title: manifest.title,
    kind: manifest.kind,
    // capset 的 `ToolBase.ui` 仍是 `Record<string, unknown>`（装载期 schema 已校验形状），
    // 这里是唯一的类型收窄点：不在出口处再验一遍形状，两套判定迟早分叉。
    // 没声明就不出现这个键——`{}` 与「没有」对消费方是两件事。
    ...(ui === undefined ? {} : { ui: ui as UiHint }),
    inputSchema: projection.view,
  }
}

/** 开关 + 能力面一次装配。`main.ts` 只调用这个，不再直接引用 `capset.registry`。 */
export function wireWriteTools(capset: CompiledCapset, mode: WriteToolsMode, options: WireWriteToolsOptions = {}): WiringResult {
  const { registry, withheld } = applyWriteToolSwitch(capset.registry, mode)
  return {
    registry,
    withheld,
    writeTools: registry.values().filter((tool) => isWriteKind(tool.manifest.kind)),
    capabilities: {
      capset: `${capset.manifest.name}@${capset.manifest.version}`,
      writeTools: mode,
      tools: registry.values().map((tool) => capabilityTool(tool, options.logger)),
      withheld,
      // 缺失与降级一起交出去：`degraded` 是「可用但受接口限制」，运维排查超时/条数上限
      // 靠的就是它；只报 `missing` 会让人以为没降级。
      // 直接交 `capset.diagnostics`：`CapsetDiagnostic`（kind/source/tool/reason）与
      // `CapabilitiesView.diagnostics` 同形，逐字段重抄只会多一处会忘记同步的映射。
      diagnostics: capset.diagnostics,
    },
  }
}
