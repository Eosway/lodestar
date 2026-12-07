/**
 * 客户端声明的「可跳转页面」条目。
 *
 * 它是**提示 + 白名单**，不是任务输入：服务端拿它拼 system prompt（让模型知道有哪些页面），
 * 并在 `ui.navigate` 调用时当白名单拦（让模型跳不出去）。不落库——真正跳了哪一页记在
 * `ui.navigate` 的审计行里。
 */
export interface RouteHint {
  /** 绝对路径，以 `/` 开头。 */
  readonly path: string
  /** 展示名，只用于 prompt 与错误文案。 */
  readonly title?: string
  /** 这一页支持的 query 参数名，只作提示，不参与校验。 */
  readonly query?: readonly string[]
}
