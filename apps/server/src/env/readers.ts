import { EnvError } from './errors.js'

/** 环境变量来源：`compose` 只看这个对象，不直接读 `process.env`，装配才能在测试里注入。 */
export type EnvSource = Readonly<Record<string, string | undefined>>

export function readRequired(env: EnvSource, name: string): string {
  const value = env[name]
  if (!value) throw new EnvError(`缺少环境变量：${name}`, { variable: name })
  return value
}

/**
 * 读一个「必须非空白」的字符串配置：未设置 → 默认值；空白 → `EnvError`，不回退。
 *
 * 持久化路径没有合理的临时值：`new DatabaseSync('')` 是**连接关闭即删除的私有临时库**，
 * 服务照跑、照写，重启后数据全空，唯一线索只有启动行 `databasePath: ""`。
 * 所以这里的空白与缺省不是一件事——缺省用默认路径，空白必须死。
 */
export function readNonBlank(env: EnvSource, name: string, fallback: string): string {
  const raw = env[name]
  if (raw === undefined) return fallback

  const text = raw.trim()
  if (text === '') {
    throw new EnvError(`环境变量 ${name} 不能为空：空白与缺省不是一件事，这里没有可回退的临时值`, { variable: name, value: raw })
  }
  return text
}

export interface BoundedIntegerRange {
  readonly min: number
  readonly max?: number
}

/**
 * 读一个有上下界的整数（端口、墙钟、步数上限）。三种输入三种下场：
 *
 * - **未设置** → 默认值，不吭声（缺省是设计允许的）；
 * - **空白**（`PORT=` 这种引用未定义变量的常见形态）→ 默认值 + 一条 warning。
 *   空白与缺省是两件事：运维写了这个变量就说明他以为配了值（decision 35 的既有约定：
 *   空密钥等于公开密钥，同一个 `.env` 不能有两套规则）；
 * - **非空且非法**（`abc` / `0` / `-5` / `70000`）→ `EnvError`，早于开库。
 */
export function readBoundedInteger(env: EnvSource, name: string, fallback: number, range: BoundedIntegerRange, warnings: string[]): number {
  const raw = env[name]
  if (raw === undefined) return fallback

  const text = raw.trim()
  if (text === '') {
    warnings.push(`环境变量 ${name} 为空，按未配置处理，回退到 ${fallback}`)
    return fallback
  }

  const allowed = range.max === undefined ? `不小于 ${range.min} 的整数` : `${range.min}..${range.max} 的整数`
  // 先按字面量卡一遍：`Number('0x10')`、`Number('1e3')`、`Number(' 12 ')` 都能过 `Number`，
  // 但「端口写成十六进制/科学计数」几乎一定是配置事故，宁可拒绝。
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN
  if (!Number.isSafeInteger(value) || value < range.min || (range.max !== undefined && value > range.max)) {
    throw new EnvError(`环境变量 ${name} 必须是${allowed}：${raw}`, { variable: name, value: raw, allowed })
  }
  return value
}

/**
 * 读一个可选的正整数：**未设置或空白 → `undefined`**（静默，与 `PORT` 那类「回退默认值并 warn」不同：
 * 这些量没有默认值，回退的是「不设置」本身），**非空且非法 → `EnvError`**。
 *
 * 与 {@link readBoundedInteger} 共用同一套字面量检查：`' '`/`'1e3'`/`'0x10'`/`'-5'`/`'0'` 一律拒绝。
 */
export function readOptionalBoundedInteger(env: EnvSource, name: string, range: BoundedIntegerRange = { min: 1 }): number | undefined {
  const raw = env[name]
  if (raw === undefined) return undefined

  const text = raw.trim()
  // 空白按「未配置」：这些变量没有默认值，回退到 undefined 就是它们的缺省形态。
  if (text === '') return undefined

  const allowed = range.max === undefined ? `不小于 ${range.min} 的整数` : `${range.min}..${range.max} 的整数`
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN
  if (!Number.isSafeInteger(value) || value < range.min || (range.max !== undefined && value > range.max)) {
    throw new EnvError(`环境变量 ${name} 必须是${allowed}：${raw}`, { variable: name, value: raw, allowed })
  }
  return value
}
