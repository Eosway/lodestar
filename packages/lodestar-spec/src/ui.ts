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

/**
 * 支持的图形：`line`/`bar`（x 是「第几个」）、`scatter`（x 是「多少」，纯 x/y 点集）、
 * `pie`（只有一个系列）。
 *
 * 判据一句话：**line/bar 的 x 是「第几个」，scatter 的 x 是「多少」**。两个不能互换——
 * 把标签轴当数值轴画，等距刻度就成了误导；把数值轴当标签轴画，散点就成了等距排列。
 *
 * 不做：每系列自带 x、点对解构、多边形区域、双 y 轴、堆叠、custom 系列。这些的判据是
 * 「面板必须重新解释数据形状才能画」——那就不是提示，是把渲染器的实现钉进资产。
 */
export const UI_CHART_KINDS = ['line', 'bar', 'pie', 'scatter'] as const

export type UiChartKind = (typeof UI_CHART_KINDS)[number]

export interface UiChartSeries {
  /** 图例名。 */
  readonly name: string
  /** 纵轴取值路径：与 binding 的 `extract` 同一套语法（`$.a.b` 或 `$.a[*].b`）。 */
  readonly y: string
}

export interface UiChartHint {
  /**
   * `pie` 时 `series` 必须恰好一条：饼图只有一个数据系列，多条在 ECharts 里是叠加的同心环，
   * 看着有图实则只画得出一部分——装载期报错比让面板随便挑一条诚实。
   *
   * `scatter` 的 `x` 必须是数值列（契约层不校验：装载期拿不到样例数据，拦不了）；
   * `x` 与各 `series[].y` 逐点对应，长度不一致时短的那列补 `null`。
   */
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
