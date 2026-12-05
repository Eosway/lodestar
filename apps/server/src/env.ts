export function required(name: string): string {
  const value = process.env[name]
  if (!value) {
    console.error(`缺少环境变量：${name}`)
    process.exit(1)
  }
  return value
}

export function optionalNumber(name: string): number | undefined {
  const raw = process.env[name]
  if (!raw) return undefined

  const value = Number(raw)
  if (!Number.isFinite(value)) {
    console.error(`环境变量 ${name} 不是数字：${raw}`)
    process.exit(1)
  }
  return value
}

/** 写侧开关的取值：`decision-log/18` 的基线是「写侧关闭」，所以默认 `off`。 */
export type WriteToolsMode = 'off' | 'on'

/** `LODESTAR_WRITE_TOOLS` 允许的取值，写进报错里让人照着改。 */
export const WRITE_TOOLS_VALUES: readonly WriteToolsMode[] = ['off', 'on']

/**
 * 解析 `LODESTAR_WRITE_TOOLS`：未设置或空串即 `off`；非法取值返回 `undefined`，由调用方退出。
 *
 * 与 `LODESTAR_SCOPE_POLICY` 同风格（大小写与空白不敏感）。默认必须是 `off`——
 * 写类工具背后是「后端没有设备级授权」这种事实，开关的默认值决定了默认暴露面。
 */
export function parseWriteTools(raw: string | undefined): WriteToolsMode | undefined {
  const value = raw?.trim().toLowerCase() ?? ''
  if (value === '') return 'off'
  return value === 'off' || value === 'on' ? value : undefined
}

/**
 * 读环境变量并落定取值：非法值直接退出（把非法值当 `on` 是最坏的一种宽容）。
 *
 * 报错里带上允许值，运维不用去翻 README 就知道该写什么。
 */
export function writeToolsMode(): WriteToolsMode {
  const raw = process.env.LODESTAR_WRITE_TOOLS
  const value = parseWriteTools(raw)
  if (value === undefined) {
    console.error(`环境变量 LODESTAR_WRITE_TOOLS 只能是 ${WRITE_TOOLS_VALUES.join(' 或 ')}：${String(raw)}`)
    process.exit(1)
  }
  return value
}
