import type { InputSchemaView } from './input-schema.js'
import type { ToolKind } from './kind.js'
import type { UiHint } from './ui.js'

/**
 * 能力面诊断的一条：资产声明了但能力缺失、可用但受接口限制、索引里的成员包缺文件。
 *
 * 它是服务端内部诊断形状的一部分：`CapabilitiesView` 不再作为 N14 的公开响应体，
 * N14 返回 `CapabilitiesCatalogView`（见 `conversations.ts`）。runtime 的 `CapsetDiagnostic`
 * 是它的类型别名（那边加了 `kind` 联合，值域一致），服务端内部沿用这一份，别再各自手抄。
 */
export interface CapsetDiagnosticView {
  readonly kind: 'degraded' | 'missing' | 'member-missing'
  /** 成员目录；单包资产不设置。 */
  readonly source?: string
  readonly tool?: string
  readonly reason: string
}

/** 能力面里的一个工具：名字、中文标题、类别，以及声明过的渲染提示与输入字段。 */
export interface CapabilityToolView {
  readonly name: string
  readonly title: string
  readonly kind: ToolKind
  /** 只在工具声明了 `ui` 时出现；它是渲染提示，不是执行语义。 */
  readonly ui?: UiHint
  /**
   * 面板出表单要的字段定义（`projectInputSchema` 的有界投影）。
   *
   * 可选：没有 `inputSchema` 的工具不带这个键，而不是给一个空对象——空对象会被读成
   * 「这个工具没有输入」，与「没声明」是两件事。
   */
  readonly inputSchema?: InputSchemaView
}

/** 被环境开关扣下的工具。 */
export interface WithheldCapabilityView {
  readonly tool: string
  readonly kind: ToolKind
  readonly reason: string
}

/**
 * 服务端内部诊断形状，**不是** N14 的公开响应体：N14 返回 `CapabilitiesCatalogView`
 * （见 `conversations.ts`），只含最小 `tools` 目录，不带本接口的
 * `capset`/`writeTools`/`withheld`/`diagnostics`。
 *
 * 注意 `writeTools` 是**启动配置**（`off`/`on`），不是这次请求的开关——同一进程内它不会变。
 */
export interface CapabilitiesView {
  readonly capset: string
  readonly writeTools: 'off' | 'on'
  /** 模型真正能看到的工具清单。 */
  readonly tools: readonly CapabilityToolView[]
  readonly withheld: readonly WithheldCapabilityView[]
  readonly diagnostics: ReadonlyArray<CapsetDiagnosticView>
}
