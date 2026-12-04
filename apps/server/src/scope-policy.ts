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
    /** 未表态的端点数 + 没有对应 source 的出站路径数。 */
    readonly undeclared: number
    /** 真出站却没有声明的路径，格式「工具 → 路径」。 */
    readonly unsourced: readonly string[]
    readonly global: readonly string[]
  }
  readonly message: string
}

function labelOf(endpoint: DataScopeEndpoint): string {
  return endpoint.member === undefined ? endpoint.name : `${endpoint.member}:${endpoint.name}`
}

function bindingLabel(binding: UncoveredBinding): string {
  const tool = binding.member === undefined ? binding.tool : `${binding.member}:${binding.tool}`
  return `${tool} → ${binding.path}`
}

/**
 * 启动日志文案：把「几个端点没表态」与「哪些端点被标成 global」一次说清。
 *
 * 两类缺陷合起来算「未声明」：声明了但没表态、以及真出站的路径根本没声明。
 * 有未声明时用 `warn`，因为此时 `require` 一打开就装不起来；全部声明则降为 `info`。
 */
export function scopeLog(report: DataScopeReport): ScopeLog {
  const unsourced = report.unsourced.map(bindingLabel)
  const undeclared = report.undeclared.length + unsourced.length
  const globals = report.global.map(labelOf)

  const message =
    undeclared === 0
      ? `端点数据范围已全部声明：global ${globals.length} 个（收窄由业务后端按登录态判定，本进程不比对）`
      : `${undeclared} 个端点未声明 dataScope，每开 LODESTAR_SCOPE_POLICY=require 都会装载失败（收窄由业务后端按登录态判定，本进程不比对）`

  return {
    level: undeclared === 0 ? 'info' : 'warn',
    fields: { dimension: 'dataScope', undeclared, unsourced, global: globals },
    message,
  }
}
