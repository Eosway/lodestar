/**
 * 前端渲染提示。
 *
 * 这些字段只**声明**「这个工具的结果该怎么画」，不参与执行：运行时不出站、不核验，
 * 渲染器由面板负责（B-4）。所以它们出现在这里而不是运行时包里——它们是工具契约的一部分，
 * 和设备名、字段名一样属于「不得写进语义契约」的例外项：它们描述的是**展示**，不是后端接口。
 *
 * 取舍：`chart` 里的坐标只写路径，不写聚合方式。要不要算平均、要不要排序属于渲染器的决定，
 * 写进契约就等于把某个面板的实现钉进资产。
 */

export const UI_CHART_KINDS = ['line', 'bar', 'scatter'] as const

export type UiChartKind = (typeof UI_CHART_KINDS)[number]

export interface UiChartSeries {
  /** 图例名。 */
  readonly name: string
  /** 纵轴取值路径：与 binding 的 `extract` 同一套语法（`$.a.b` 或 `$.a[*].b`）。 */
  readonly y: string
}

export interface UiChartHint {
  readonly kind: UiChartKind
  readonly title?: string
  /** 横轴取值路径，与 `series[].y` 同语法。 */
  readonly x: string
  readonly series: readonly UiChartSeries[]
  readonly xLabel?: string
  readonly yLabel?: string
}

export interface UiHint {
  readonly chart?: UiChartHint
  /**
   * 其它展示字段原样透传（现有资产已经在用 `card: 'table' | 'kv'` 与 `title`）。
   *
   * 契约只约束 `chart`：把它收紧成封闭对象会让那些资产装载失败，而「卡片长什么样」
   * 本来就是渲染器的自由度，不该由内核替它们裁决。
   */
  readonly [key: string]: unknown
}
