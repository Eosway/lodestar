import { resolve } from 'node:path'

/** 环境变量来源：`compose` 只看这个对象，不直接读 `process.env`，装配才能在测试里注入。 */
export type EnvSource = Readonly<Record<string, string | undefined>>

/** 环境配置错误。抛出而不是退出：退出码与文案由启动边界（`main.ts`）统一决定。 */
export class EnvError extends Error {
  readonly fields?: Record<string, unknown>

  constructor(message: string, fields?: Record<string, unknown>) {
    super(message)
    this.name = 'EnvError'
    this.fields = fields
  }
}

export function readRequired(env: EnvSource, name: string): string {
  const value = env[name]
  if (!value) throw new EnvError(`缺少环境变量：${name}`, { variable: name })
  return value
}

/**
 * 读一个可为小数的可选数值。**只用于成本这类允许小数的量**（`MODEL_COST_INPUT=0.0005`）。
 *
 * 令牌上限、上下文窗口这类「必须是正整数」的量走 {@link readOptionalBoundedInteger}：
 * 同一个文件里两套数值解析是病根，`Number(' ')` 是 0、`Number('1e3')` 是 1000，
 * 而 `contextWindow <= 0` 在 pi 里意味着「不限制」——越界配置反而关掉了压缩。
 */
export function readOptionalNumber(env: EnvSource, name: string): number | undefined {
  const raw = env[name]
  if (!raw) return undefined

  const value = Number(raw)
  if (!Number.isFinite(value)) throw new EnvError(`环境变量 ${name} 不是数字：${raw}`, { variable: name, value: raw })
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

/** 数据库路径的默认值：**相对 cwd 解析**。启动与 `prune` 脚本必须取同一个来源。 */
export const DEFAULT_DATABASE_PATH = '.data/lodestar.db'

/**
 * 一个数据库路径的三种读法：配置值、绝对路径、解析它时的 cwd。
 *
 * 为什么三样都要：相对路径在不同 cwd 下指向不同的库，而「库在哪」只有启动日志这一条线索。
 * `pnpm --filter … start` 的 cwd 是 `apps/server/`，而在仓库根跑 `node apps/server/dist/main.js`
 * 的 cwd 是仓库根——同一台机器上就是这样并存两个库的，只打相对路径等于没说。
 */
export interface DatabaseLocation {
  /** 原样保留的配置值（默认值也算）。 */
  readonly configured: string
  /** `resolve(cwd, configured)` 的结果；日志与脚本打印都用这个。 */
  readonly absolute: string
  /** 解析它时的 `process.cwd()`，让人能自己算出为什么两条命令两个库。 */
  readonly cwd: string
}

export function databaseLocation(configured: string, cwd: string = process.cwd()): DatabaseLocation {
  return { configured, absolute: resolve(cwd, configured), cwd }
}

/**
 * `prune` 脚本开头的三行：数据库绝对路径、原样配置值、cwd。
 *
 * 抽成函数是为了让它可测——脚本本身从 `dist/` 导入，测试跑源码时拿不到 dist 的新导出；
 * 而这三行正是「清理哪一个库」的唯一线索，不能只靠人肉看脚本。
 */
export function databaseBanner(location: DatabaseLocation): readonly string[] {
  return [`数据库：${location.absolute}`, `配置值：${location.configured}`, `cwd：${location.cwd}`]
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

export function required(name: string): string {
  try {
    return readRequired(process.env, name)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

export function optionalNumber(name: string): number | undefined {
  try {
    return readOptionalNumber(process.env, name)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}

/** 可选正整数的脚本版：非法值直接退出（脚本没有「报错给人改」的通道）。 */
export function optionalPositiveInteger(name: string): number | undefined {
  try {
    return readOptionalBoundedInteger(process.env, name)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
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

/** 非法取值的报错文案：报错里带上允许值，运维不用去翻 README 就知道该写什么。 */
export function writeToolsErrorMessage(raw: string | undefined): string {
  return `环境变量 LODESTAR_WRITE_TOOLS 只能是 ${WRITE_TOOLS_VALUES.join(' 或 ')}：${String(raw)}`
}

/** 从注入的 env 里读并落定取值；非法抛 `EnvError`（装配层用，不退出进程）。 */
export function readWriteTools(env: EnvSource): WriteToolsMode {
  const raw = env.LODESTAR_WRITE_TOOLS
  const value = parseWriteTools(raw)
  if (value === undefined) throw new EnvError(writeToolsErrorMessage(raw), { variable: 'LODESTAR_WRITE_TOOLS', value: raw })
  return value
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
    console.error(writeToolsErrorMessage(raw))
    process.exit(1)
  }
  return value
}
