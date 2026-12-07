import { resolvePath } from '@eosway/lodestar-core'
import type { ToolChartPayload, UiChartHint } from '@eosway/lodestar-spec'

/**
 * 一张图最多画多少个点。
 *
 * 上限的意义不是「省内存」而是「事件流不失控」：一张图最多 8 条曲线 × 200 点 ≈ 1600 个数字，
 * 一条 SSE 帧还在几十 KB 量级；再多的点屏幕上本来也画不出来（像素比点少）。
 */
export const CHART_MAX_POINTS = 200

/**
 * 从工具 manifest 的 `ui` 里取图表声明。
 *
 * asset 侧的 `ui` 是开放的（现有资产在用 `card`/`title`），所以这里只认**形状对得上**的
 * `chart`，对不上当作没声明——宁可不出图，也不要按半个声明去猜。
 */
export function chartHintOf(ui: Record<string, unknown> | undefined): UiChartHint | undefined {
  const chart = ui?.chart
  if (typeof chart !== 'object' || chart === null) return undefined

  const { kind, x, series } = chart as Record<string, unknown>
  if (typeof kind !== 'string' || typeof x !== 'string' || !Array.isArray(series)) return undefined

  const entries: { name: string; y: string }[] = []
  for (const entry of series) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const { name, y } = entry as Record<string, unknown>
    if (typeof name !== 'string' || typeof y !== 'string') return undefined
    entries.push({ name, y })
  }

  return chart as UiChartHint
}

/**
 * 按路径取出一列值。
 *
 * 复用 binding `extract` 的同一套语法（`$.a.b` / `$.a[*].b`）：`resolvePath` 对 `[*]` 做展开，
 * 对普通路径返回单元素数组。两种形态在这里统一成「一列」——路径直接指到数组时取数组本身。
 * 路径写错（`resolvePath` 抛错）当作取不到，不外抛：一条声明错的图表不该让工具调用失败。
 */
function resolveColumn(data: unknown, path: string): unknown[] | undefined {
  let resolved: unknown[]
  try {
    resolved = resolvePath(data, path)
  } catch {
    return undefined
  }

  if (resolved.length === 1 && Array.isArray(resolved[0])) return resolved[0]
  // `resolvePath` 对「键不存在」返回 `[undefined]`：那是没取到，不是「一列 null」。
  if (resolved.length === 1 && resolved[0] === undefined) return undefined
  return resolved.length === 0 ? undefined : resolved
}

/** 横轴只收标量：字符串或有限数字。数字字符串**不**转——横轴标签保持原样更忠实。 */
function readAxis(value: unknown): string | number | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  return undefined
}

/**
 * 纵轴取值：数字照收，**数字字符串转 number**。
 *
 * 后端很多数值字段是字符串（`"790.00"`），不转的话整张图全是 `null`——这是这条通道最容易漏的一步。
 * 转不了的写 `null` 而不是 0：0 是一个合法数据点，`null` 才是「这个点没有值」。
 */
function readValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null

  const text = value.trim()
  if (text.length === 0) return null

  const parsed = Number(text)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * 散点的横轴必须是数值列：`scatter` 的语义就是「x 参与坐标」。
 *
 * 标签当数值轴画会让点等距排开（`2026-07-17 00:00:00`、`2026-07-18 00:00:00` 看起来距离相等），
 * 那正是「看着对、实则全错」。有一个转不出来就整张不发——**不**降级成 line/bar，也**不**只丢坏点：
 * 丢掉一部分会让轴类型与数据不一致，比没图更误导。
 */
function numericAxis(values: (string | number)[]): number[] | undefined {
  const numbers: number[] = []
  for (const value of values) {
    const parsed = readValue(value)
    if (parsed === null) return undefined
    numbers.push(parsed)
  }
  return numbers
}

/**
 * 把一份上游响应投影成有界图表数据。
 *
 * 返回 `undefined` 的几种情况都是「发不出图」：没声明 `series`、横轴取不到或不是标量列、
 * 某条曲线的路径取不到、`scatter` 的横轴不是纯数值列。**绝不发空图**——空坐标系比没有图更让人以为数据是 0。
 */
export function projectChart(data: unknown, chart: UiChartHint, maxPoints: number = CHART_MAX_POINTS): ToolChartPayload | undefined {
  if (chart.series.length === 0 || maxPoints <= 0) return undefined

  const axis = resolveColumn(data, chart.x)
  if (axis === undefined) return undefined

  let xs: (string | number)[] = []
  for (const item of axis) {
    const value = readAxis(item)
    // 横轴有一个点画不出来就整张不发：跳过会让各列的下标错位，补空会让图说谎。
    if (value === undefined) return undefined
    xs.push(value)
  }

  if (chart.kind === 'scatter') {
    const numbers = numericAxis(xs)
    if (numbers === undefined) return undefined
    xs = numbers
  }

  const series: { name: string; y: (number | null)[] }[] = []
  for (const entry of chart.series) {
    const column = resolveColumn(data, entry.y)
    if (column === undefined) return undefined
    series.push({ name: entry.name, y: column.map(readValue) })
  }

  const truncated = xs.length > maxPoints
  const points = truncated ? maxPoints : xs.length

  return {
    kind: chart.kind,
    ...(chart.title === undefined ? {} : { title: chart.title }),
    x: xs.slice(0, points),
    // 长度以横轴为准：短的补 `null`（这个点没有值），长的截掉（没有横轴位置放它）。
    series: series.map((entry) => ({
      name: entry.name,
      y: Array.from({ length: points }, (_, index) => entry.y[index] ?? null),
    })),
    ...(chart.xLabel === undefined ? {} : { xLabel: chart.xLabel }),
    ...(chart.yLabel === undefined ? {} : { yLabel: chart.yLabel }),
    ...(truncated ? { truncated: true as const } : {}),
  }
}
