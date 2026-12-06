import { bindingLabel, endpointLabel, type DataScopeReport } from '@eosway/lodestar-runtime'

/**
 * 解析环境变量的那条规则在 `env/enum.ts` 的 `SCOPE_POLICY` 里（与日志级别、写侧开关共用同一个
 * 解析器）：这里只剩「拿到报表之后怎么打日志」。策略集合变化必须一次改到 runtime 的
 * `DataScopePolicy` 与 `SCOPE_POLICY.allowed` 两处。
 */
export type { DataScopePolicy as ScopePolicy } from '@eosway/lodestar-runtime'

export interface ScopeLog {
  readonly level: 'warn' | 'info'
  readonly fields: {
    readonly dimension: 'dataScope'
    /** 声明了但没表态的端点数（不含出站路径那类缺陷）。 */
    readonly undeclared: number
    /** 真出站却没有声明的端点数（按「方法 + 路径」计）。 */
    readonly unsourcedCount: number
    /** 真出站却没有声明的端点，格式「工具 → 方法 路径」。 */
    readonly unsourced: readonly string[]
    readonly global: readonly string[]
  }
  readonly message: string
}

/**
 * 启动日志文案：把「几个端点没表态」与「哪些端点被标成 global」一次说清。
 *
 * 两类缺陷分开计数、分开表述：端点没表态是「能补的声明」，出站端点没被任何 source 覆盖
 * 是「声明清单缺了一项」，混成一个「N 个端点未声明」会让人找错地方。
 * 有任何一类时用 `warn`，因为此时 `require` 一打开就装不起来；全部齐备则降为 `info`。
 */
export function scopeLog(report: DataScopeReport): ScopeLog {
  const unsourced = report.unsourced.map(bindingLabel)
  const undeclared = report.undeclared.length
  const globals = report.global.map(endpointLabel)
  const clean = undeclared === 0 && unsourced.length === 0

  const message = clean
    ? `端点数据范围已全部声明：global ${globals.length} 个（收窄由业务后端按登录态判定，本进程不比对）`
    : [
        undeclared === 0 ? undefined : `${undeclared} 个端点未声明 dataScope`,
        unsourced.length === 0 ? undefined : `${unsourced.length} 个出站端点没有被任何 source 覆盖`,
        '每开 LODESTAR_SCOPE_POLICY=require 都会装载失败（收窄由业务后端按登录态判定，本进程不比对）',
      ]
        .filter((part) => part !== undefined)
        .join('；')

  return {
    level: clean ? 'info' : 'warn',
    fields: { dimension: 'dataScope', undeclared, unsourcedCount: unsourced.length, unsourced, global: globals },
    message,
  }
}
