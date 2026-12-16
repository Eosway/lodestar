import type { ToolChartPayload } from '@eosway/lodestar-spec'

/**
 * 适配器写进 pi 工具结果 `details` 的载荷（成功臂）。
 *
 * **唯一来源**：`loop/tool-adapter.ts` 负责写、`stream/translate.ts` 负责读，两边都引这里。
 * 以前读方是按字段名字符串去 `details` 里取值，写方改个名（比如 `elapsedMs` → `durationMs`）
 * 读方只会静默退回「含确认等待」的旧口径，测试还全绿；现在改名在 `tsc` 阶段就报错。
 *
 * 注意 `details` 是 pi 的自由字段：任何工具都可以往里塞东西，所以读方仍把它当**不可信输入**
 * 逐字段做类型判断——共享类型管的是「我们两边说的是不是同一个名字」，不是「值是安全的」。
 */
export interface AgentToolDetails {
  readonly auditId: string
  /** 闸门之后的「出站 + 核验」耗时；确认等待单独记在 `waitMs`。 */
  readonly elapsedMs: number
  /** 在确认闸门里等人的时长；没跑过闸门就是 0。 */
  readonly waitMs: number
  /** 工具结果的正文被截断过（`clampToolResult` 的结论）。 */
  readonly truncated: boolean
  /** 有界图表投影（≤200 点）；没声明 `ui.chart` 时整个键不出现。 */
  readonly chart?: ToolChartPayload
}

/**
 * 失败臂的 `details`。
 *
 * 两个时间字段与成功臂同义，口径必须一致——否则 `tool.end.elapsedMs` 会在成功时表示「出站 + 核验」、
 * 在失败时退回 pi 的墙钟（含确认停留），面板上同一个位置出现两个含义：
 * - `elapsedMs`：闸门之后的「出站 + 核验」耗时；闸门之前就失败（步数上限、授权、入参、确认被拒）时为 0；
 * - `waitMs`：在确认闸门里等人的时长。
 *
 * 失败臂没有 `auditId`/`truncated`/`chart`：那三样只属于「跑完并有结果」的那次调用。
 */
export interface AgentToolFailureDetails {
  readonly elapsedMs: number
  readonly waitMs: number
  /**
   * 缺了哪几个必填字段（去重、保入参校验报告的顺序）。
   *
   * 只在「这次失败就是缺参」时出现；类型错与其它失败都**没有这个键**——空数组会被读成
   * 「查过、没缺」，与「不是缺参」是两件事。它是面板出填表卡的唯一依据，
   * 所以值必须来自内核的 `InputCheck.missing`，不能从错误正文里抠。
   *
   * 键名是 `missingArgs`：`details.missing` 已经是授权层「缺的权限名」的口径
   * （`packages/lodestar-core/src/authorize.ts:35`），同名会让读方把权限名当成缺的入参
   * （0.3.7 线上事故）。公开事件字段 `tool.end.missing` 的名字与语义不受影响。
   */
  readonly missingArgs?: readonly string[]
}

export type AgentToolResultDetails = AgentToolDetails | AgentToolFailureDetails

/**
 * 从 pi 回传的工具结果里取出 `details`。
 *
 * 入参是 pi 的 `unknown` 结果：形状不合（没有 `details`、不是对象）时返回 `undefined`，
 * 调用方按「取不到」处理。返回的是**未校验的部分视图**——字段名字由本模块保证一致，
 * 值的类型仍要调用方逐字段判断（`details` 里可以是任何东西）。
 */
export function readAgentToolDetails(value: unknown): Readonly<Partial<AgentToolDetails>> | undefined {
  if (typeof value !== 'object' || value === null) return undefined

  const details = (value as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined

  return details as Partial<AgentToolDetails>
}
