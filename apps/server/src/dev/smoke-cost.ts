import type { EnvSource } from '../env/index.js'

/**
 * 与 pi 的 `ModelCost` 结构相同（四项每百万 token 单价）。
 *
 * 不直接 `import` 那个类型：pi 的引用面由 `test/contract/pi-surface.test.ts` 的 ledger 管着，
 * 这个文件凭「只是读环境变量」没有资格进那份清单，结构兼容即可。
 */
export interface CostTable {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

const COST_PATTERN = /^\d+(?:\.\d+)?$/

/**
 * 成本这类**允许小数**的可选数值：`MODEL_COST_INPUT=0.0005`。
 *
 * 只在 smoke 脚本里用，所以放在这里而不是 `env.ts`——`env.ts` 只留整数族，
 * 「同一个文件两套数值解析」正是 R19 那条 `' '` → 0 的来源。
 *
 * 口径与本仓其它数值配置一致：
 * - 未设置 / 空白 → `undefined`（**不是 0**：空白是「没配」，不是「免费」）；
 * - 只认看得懂的字面量（`/^\d+(\.\d+)?$/`），`'1e3'`、`'0x10'`、`'abc'` 一律拒绝；
 * - 负数拒绝：成本为负没有物理意义。
 */
export function readCostNumber(env: EnvSource, name: string): number | undefined {
  const raw = env[name]
  if (raw === undefined) return undefined

  const text = raw.trim()
  if (text === '') return undefined

  const value = COST_PATTERN.test(text) ? Number(text) : Number.NaN
  if (!Number.isFinite(value)) throw new Error(`环境变量 ${name} 必须是非负小数：${raw}`)
  return value
}

/**
 * 从环境读成本：四项都未配置时返回 `undefined`（不传 `cost`）。
 *
 * 注意下游的可见形状：`createModelService` 在 `cost` 缺省时回落 `ZERO_COST`，
 * 所以 `service.model.cost` 的数值与「显式写 0」相同。差别在**语义**——我们不替部署方
 * 声明「这个模型免费」。但要看清边界：这个区分**今天没有任何观察者**——`compose.ts` 的
 * model 配置不带 cost 字段，生产恒为 `undefined`，runs 表、事件与 `/capabilities` 都不落成本。
 * 所以本函数只在 smoke 脚本里产生真实效果；`readCost()` 的「未配置」语义将来若要被
 * 计费代码用到，得先把 cost 接进装配（那一步没做）。
 */
export function readCost(env: EnvSource): CostTable | undefined {
  const input = readCostNumber(env, 'MODEL_COST_INPUT')
  const output = readCostNumber(env, 'MODEL_COST_OUTPUT')
  if (input === undefined && output === undefined) return undefined

  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: readCostNumber(env, 'MODEL_COST_CACHE_READ') ?? 0,
    cacheWrite: readCostNumber(env, 'MODEL_COST_CACHE_WRITE') ?? 0,
  }
}
