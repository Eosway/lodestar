import type { DataScopePolicy } from '@eosway/lodestar-runtime'

import { EnvError } from './errors.js'
import type { EnvSource } from './readers.js'

/**
 * 一个枚举型环境变量的全部事实：变量名、允许值、缺省值、非法值时给人看的话。
 *
 * 三件事必须同时在场，否则「允许值」与「报错里列的允许值」会各自漂移——
 * 那正是收口前的样子：三个解析器各写一遍 `includes`，三句文案各写一遍允许值。
 */
export interface EnumSetting<T extends string> {
  readonly variable: string
  readonly allowed: readonly T[]
  /** 未设置或空白时的取值。空白与缺省同义（枚举没有「写了但空着」这种第三种意图）。 */
  readonly fallback: T
  /** 非法取值的文案：逐字保留，运维照着这句话改配置。 */
  readonly describe: (raw: string | undefined) => string
  /**
   * `EnvError.fields` 里放原值时用的键名；默认 `value`。
   *
   * 允许改键名是为了保留既有的结构化日志字段（数据范围策略一直用 `policy`），
   * 但**不允许省略原值**：`fields` 自己在这里拼，调用点就没有「忘记传」的可能。
   */
  readonly fieldKey?: string
}

/** 写侧开关的取值：`decision-log/18` 的基线是「写侧关闭」，所以默认 `off`。 */
export type WriteToolsMode = 'off' | 'on'

/** `LODESTAR_WRITE_TOOLS` 允许的取值，写进报错里让人照着改。 */
export const WRITE_TOOLS_VALUES: readonly WriteToolsMode[] = ['off', 'on']

/** pino 认可的级别名。写错一个字母在旧实现里会在模块作用域抛整段堆栈，运维看不出是配置错。 */
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const

export type LogLevel = (typeof LOG_LEVELS)[number]

/** 未设置 `LOG_LEVEL` 时的取值。改它等于改默认日志量，不要把告警降级成日志。 */
export const DEFAULT_LOG_LEVEL: LogLevel = 'info'

/** 数据范围策略：`require` 缺声明即装载失败；`off` 只统计。 */
export const SCOPE_POLICY: EnumSetting<DataScopePolicy> = {
  variable: 'LODESTAR_SCOPE_POLICY',
  allowed: ['require', 'off'],
  fallback: 'require',
  fieldKey: 'policy',
  describe: (raw) => `LODESTAR_SCOPE_POLICY 只能是 require 或 off：${String(raw)}`,
}

/** 写侧开关的解析事实。默认必须是 `off`——写类工具背后是「后端没有设备级授权」这种事实。 */
export const WRITE_TOOLS: EnumSetting<WriteToolsMode> = {
  variable: 'LODESTAR_WRITE_TOOLS',
  allowed: WRITE_TOOLS_VALUES,
  fallback: 'off',
  describe: (raw) => `环境变量 LODESTAR_WRITE_TOOLS 只能是 ${WRITE_TOOLS_VALUES.join(' 或 ')}：${String(raw)}`,
}

/**
 * 历史注入开关的取值：默认 `on`。
 *
 * 真机 A/B 对照（`.local/inbox/e2e-multiturn-rc1.md`）：同一句「那 4 号呢」，`on` 时 8 次工具调用
 * 并查出 4 号，`off` 时零调用、只反问「没接到前面那句」。面板是按多轮做的，默认不给历史
 * 等于把多轮做成「问一答一」，所以**缺省给历史**；要回到单轮语义得显式写 `off`。
 */
export type HistoryInjectionMode = 'off' | 'on'

export const HISTORY_INJECTION_VALUES: readonly HistoryInjectionMode[] = ['off', 'on']

/** `LODESTAR_HISTORY_INJECTION` 的解析事实。与 `WRITE_TOOLS` 同形，但两者互不影响。 */
export const HISTORY_INJECTION: EnumSetting<HistoryInjectionMode> = {
  variable: 'LODESTAR_HISTORY_INJECTION',
  allowed: HISTORY_INJECTION_VALUES,
  fallback: 'on',
  describe: (raw) => `环境变量 LODESTAR_HISTORY_INJECTION 只能是 ${HISTORY_INJECTION_VALUES.join(' 或 ')}：${String(raw)}`,
}

/**
 * 历史注入的三个上限缺省值（decision 53 §3.2：上限不许硬编码在调用点）。
 *
 * 放在这里而不是 `run/`：配置的默认值属于启动边界，运行期模块只该消费它——
 * 否则「换个默认值」要同时改解析器与文档两处，且没有任何测试会发现它们漂移了。
 */
export const HISTORY_LIMITS = { maxTurns: 5, maxMessages: 20, maxBytes: 8192 } as const

/**
 * 审批的两个时间量：到期时限与扫描周期，缺省与上下界都在这里。
 *
 * 上下界不是装饰：TTL 上界取一天，是为了让「忘批的卡」最多挂一天就被系统收掉；
 * 扫描周期的下界取 1 秒，是因为每次扫描要开一次写事务，毫秒级周期会把库的写锁
 * 变成常热状态，而到期本身不需要那个精度。
 */
export const APPROVAL_LIMITS = { ttlMs: 600_000, sweepMs: 60_000 } as const

export const APPROVAL_TTL_RANGE = { min: 1, max: 86_400_000 } as const

export const APPROVAL_SWEEP_RANGE = { min: 1_000, max: 3_600_000 } as const

/**
 * 思考开关的「写法」：`none` 表示这个网关不吃 chat template 参数，一字不改地按老样子发请求。
 *
 * 现在只有 `qwen-chat-template` 一种有效写法（vLLM 上的 Qwen 系）：实测顶层 `enable_thinking`
 * 与 `reasoning_effort` 都被静默忽略（200，但 reasoning tokens 照旧），只有请求体里的
 * `chat_template_kwargs` 生效。所以这里不给「qwen」这种看起来更像、实际无效的选项。
 */
export type ModelThinkingFormat = 'none' | 'qwen-chat-template'

export const MODEL_THINKING_FORMAT_VALUES: readonly ModelThinkingFormat[] = ['none', 'qwen-chat-template']

/** `LODESTAR_MODEL_THINKING_FORMAT` 的解析事实。缺省 `none`：不设就是「与加这个开关之前逐字节相同」。 */
export const MODEL_THINKING_FORMAT: EnumSetting<ModelThinkingFormat> = {
  variable: 'LODESTAR_MODEL_THINKING_FORMAT',
  allowed: MODEL_THINKING_FORMAT_VALUES,
  fallback: 'none',
  describe: (raw) => `环境变量 LODESTAR_MODEL_THINKING_FORMAT 只能是 ${MODEL_THINKING_FORMAT_VALUES.join(' 或 ')}：${String(raw)}`,
}

/**
 * 思考档位。
 *
 * **只收 `low`/`medium`/`high`**：`xhigh`/`max` 在 pi 里只有模型带 `thinkingLevelMap` 时才放行，
 * 我们没设映射，`clampThinkingLevel` 会把它们静默降成 `high`——收窄枚举比留一个悄悄降级的档位诚实；
 * `minimal` 同样不在这里。
 *
 * 这三档在 `qwen-chat-template` 这条路上发出的是**完全相同的请求**：那个分支的
 * `enable_thinking` 是布尔（`!!options.reasoningEffort`），没有强度参数。留三档是因为它同时是
 * `AgentState.thinkingLevel`——在 Responses 通道上它会被 pi 译成 `reasoning:{effort}`（前提是
 * `model.reasoning` 为真，即 `MODEL_REASONING=true`），在那条路上三档才有强弱。
 * **别把它说成「qwen 写法上三档有强弱之分」。**
 */
export type ModelThinking = 'off' | 'low' | 'medium' | 'high'

export const MODEL_THINKING_VALUES: readonly ModelThinking[] = ['off', 'low', 'medium', 'high']

/** `LODESTAR_MODEL_THINKING` 的解析事实。缺省 `off`：不思考是缺省，思考要显式要。 */
export const MODEL_THINKING: EnumSetting<ModelThinking> = {
  variable: 'LODESTAR_MODEL_THINKING',
  allowed: MODEL_THINKING_VALUES,
  fallback: 'off',
  describe: (raw) => `环境变量 LODESTAR_MODEL_THINKING 只能是 ${MODEL_THINKING_VALUES.join(' / ')}：${String(raw)}`,
}

/** 日志级别的解析事实。大小写与空白不敏感，与两个同族变量保持同一种读法。 */
export const LOG_LEVEL: EnumSetting<LogLevel> = {
  variable: 'LOG_LEVEL',
  allowed: LOG_LEVELS,
  fallback: DEFAULT_LOG_LEVEL,
  describe: (raw) => `环境变量 LOG_LEVEL 只能是 ${LOG_LEVELS.join(' / ')}：${String(raw)}`,
}

/**
 * 三个枚举共用的**唯一**解析器：大小写与空白不敏感；未设置或空白 → `fallback`；非法 → `undefined`。
 *
 * 返回 `undefined` 而不是抛错，是因为同一个变量在两个时机被读：启动最早的 logger 要「尽力」
 * （非法也不能把进程炸在模块作用域），而 `readSettings` 要「严格」（非法即 `EnvError`）。
 * 两者对非法值的处理不同，判定只该有一份——那就是这里。
 */
export function readEnum<T extends string>(env: EnvSource, setting: EnumSetting<T>): T | undefined {
  const value = env[setting.variable]?.trim().toLowerCase() ?? ''
  if (value === '') return setting.fallback
  return (setting.allowed as readonly string[]).includes(value) ? (value as T) : undefined
}

/**
 * 严格版：非法即抛 `EnvError`（启动期校验用；脚本边界的退出版在 `script.ts`）。
 *
 * `raw` 必填、`fields` 由这里拼：`fields` 曾是可选的，于是下一处新枚举照样能忘传——
 * 结构化日志里就只剩 `variable`、没有「谁填的什么」。现在调用点只可能传错值，
 * 不可能忘记。
 */
export function requireEnum<T extends string>(env: EnvSource, setting: EnumSetting<T>, raw: string | undefined): T {
  const value = readEnum(env, setting)
  if (value === undefined) {
    throw new EnvError(setting.describe(env[setting.variable]), { variable: setting.variable, [setting.fieldKey ?? 'value']: raw })
  }
  return value
}
