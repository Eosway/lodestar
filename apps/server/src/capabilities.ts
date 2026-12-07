import type { CapsetDiagnostic } from '@eosway/lodestar-runtime'
import type { ToolKind, UiHint } from '@eosway/lodestar-spec'

/** 被扣下的工具：`reason` 指向环境开关，和资产声明诊断（`diagnostics`）是两件事。 */
export interface WithheldCapability {
  readonly tool: string
  /** 与同一响应里的 `diagnostics.kind` 用同一套联合，别在这里退回 `string`。 */
  readonly kind: ToolKind
  readonly reason: string
}

/**
 * 能力面里的一个工具。
 *
 * 从 `string[]` 换成对象，是因为消费方需要的不止名字：面板要显示中文标题，审计/运维要按类别筛，
 * 渲染器要知道这个结果该怎么画。三者都在 manifest 里，再让每个消费方自己去查一遍等于把
 * 「工具清单」这个事实拆成三处。
 */
export interface CapabilityTool {
  readonly name: string
  /** 工具 manifest 的 `title`。不拿 `name` 顶替：`alarm.query` 对运维不是可读的。 */
  readonly title: string
  readonly kind: ToolKind
  /** 只在工具声明了 `ui` 时出现。它是渲染提示，不是执行语义——不带它照常能调。 */
  readonly ui?: UiHint
}

export interface CapabilitiesView {
  readonly capset: string
  readonly writeTools: 'off' | 'on'
  /** 模型真正能看到的工具清单：名字、标题、类别，以及声明过的渲染提示。 */
  readonly tools: readonly CapabilityTool[]
  readonly withheld: readonly WithheldCapability[]
  /**
   * 资产层面的诊断：`missing`（声明了但能力缺失）、`degraded`（可用但受接口限制，如超时、条数上限）、
   * `member-missing`（索引里的成员包缺文件）。与 `withheld` 分列——「工具少了」和「查询只回 50 条」
   * 是两种不同的解释。
   *
   * 用 runtime 公开的 `CapsetDiagnostic`（`kind` 是联合）而不是手抄内联结构：手抄会把联合抹成
   * `string`，消费方从此看不到有哪几种 kind。
   */
  readonly diagnostics: ReadonlyArray<CapsetDiagnostic>
}
