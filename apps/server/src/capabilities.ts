/** 被扣下的工具：`reason` 指向环境开关，和资产声明诊断（`diagnostics`）是两件事。 */
export interface WithheldCapability {
  readonly tool: string
  readonly kind: string
  readonly reason: string
}

export interface CapabilitiesView {
  readonly capset: string
  readonly writeTools: 'off' | 'on'
  /** 模型真正能看到的工具名。 */
  readonly tools: readonly string[]
  readonly withheld: readonly WithheldCapability[]
  /**
   * 资产层面的诊断：`missing`（声明了但能力缺失）与 `degraded`（可用但受接口限制，如超时、条数上限）。
   * 与 `withheld` 分列——「工具少了」和「查询只回 50 条」是两种不同的解释。
   */
  readonly diagnostics: ReadonlyArray<{ readonly kind: string; readonly tool?: string; readonly reason?: string; readonly source?: string }>
}
