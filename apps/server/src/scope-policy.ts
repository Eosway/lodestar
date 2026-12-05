import type { DataScopeEndpoint, DataScopeReport, UncoveredBinding } from '@eosway/lodestar-runtime'

/**
 * 数据范围表决策略。
 *
 * 只决定装载期要不要因为「端点没表态」而失败，运行期不做任何比对：
 * 结果集是否按调用者收窄由业务后端按自己的登录态判定（decision-log/34）。
 */
export type ScopePolicy = 'require' | 'off'

/** 解析环境变量：未设置或空串即 `require`；非法取值返回 `undefined`，由调用方决定退出。 */
export function parseScopePolicy(raw: string | undefined): ScopePolicy | undefined {
  const value = raw?.trim().toLowerCase() ?? ''
  if (value === '') return 'require'
  return value === 'require' || value === 'off' ? value : undefined
}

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

function labelOf(endpoint: DataScopeEndpoint): string {
  return endpoint.member === undefined ? endpoint.name : `${endpoint.member}:${endpoint.name}`
}

function bindingLabel(binding: UncoveredBinding): string {
  const prefix = binding.member === undefined ? '' : `${binding.member}:`
  const tools = binding.tools.map((tool) => `${prefix}${tool}`).join('、')
  return `${tools} → ${binding.method} ${binding.path}`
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
  const globals = report.global.map(labelOf)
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
