import type { CapsetDiagnostic } from '@eosway/lodestar-runtime'
import type { ToolKind } from '@eosway/lodestar-spec'

/** 被扣下的工具：`reason` 指向环境开关，和资产声明诊断（`diagnostics`）是两件事。 */
export interface WithheldCapability {
  readonly tool: string
  /** 与同一响应里的 `diagnostics.kind` 用同一套联合，别在这里退回 `string`。 */
  readonly kind: ToolKind
  readonly reason: string
}

export interface CapabilitiesView {
  readonly capset: string
  readonly writeTools: 'off' | 'on'
  /** 模型真正能看到的工具名。 */
  readonly tools: readonly string[]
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
