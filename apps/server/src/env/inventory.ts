/**
 * 环境变量说明书。
 *
 * 这张表不参与读取——读取仍然在 `assembly/settings.ts`、`env/enum.ts`、`dev/*` 里。
 * 它存在的理由只有一个：让「有哪些变量、哪个必填、缺省是什么、给谁用」有一处可查，
 * 而不是靠 grep 26 个 `env.X` 自己拼。
 *
 * **这张表与代码的一致性由 `apps/server/test/env-inventory.test.ts` 扫描保证**：
 * 少写一个（代码里读了、表里没有）或者多写一个（表里有、代码里没人读）都会红。
 * 它不检查行为——缺省值、必填性仍由各自的解析器决定；表里的 `default` 是**说明**，
 * 与解析器的默认值之间只有少数几处（`SCOPE_POLICY.fallback` 这类单一来源常量）有用例互指。
 */

import { APPROVAL_LIMITS, HISTORY_INJECTION, HISTORY_LIMITS, MODEL_THINKING, MODEL_THINKING_FORMAT } from './enum.js'

/** 变量分组：只看名字不容易判断「这个变量影响什么」，分组让说明书可用。 */
export type EnvGroup = 'model' | 'access' | 'storage' | 'service' | 'confirmation' | 'dev'

export interface EnvVarEntry {
  readonly name: string
  readonly group: EnvGroup
  /** 缺失即启动失败（`REQUIRED_ENV_VARS`）。 */
  readonly required: boolean
  /** 未设置时的取值；没有缺省值（可选）或缺省值由脚本各自决定（`dev`）时不写。 */
  readonly default?: string | number
  /** 一句话说明：它改变什么、配错会怎样。 */
  readonly purpose: string
}

export const ENV_INVENTORY: readonly EnvVarEntry[] = [
  // ── 模型：pi 的调用参数。除 `MODEL_PROMPT`/`MODEL_COST_*` 外都由 `readSettings` 读取。
  { name: 'MODEL_BASE_URL', group: 'model', required: true, purpose: '模型网关基地址；写错会在第一次调用时才暴露，故放在必填清单里。' },
  { name: 'MODEL_API_KEY', group: 'model', required: true, purpose: '模型网关的密钥；缺失时启动失败，避免服务起来但一次也问不动模型。' },
  { name: 'MODEL_ID', group: 'model', required: true, purpose: '模型标识（如 deepseek-chat）；与 baseUrl 一起决定请求打到哪。' },
  { name: 'MODEL_REASONING', group: 'model', required: false, default: 'false', purpose: '是否开启推理模式：只认 `true`，其它取值一律按关闭处理。' },
  {
    name: 'LODESTAR_MODEL_THINKING_FORMAT',
    group: 'model',
    required: false,
    default: MODEL_THINKING_FORMAT.fallback,
    purpose: '思考开关的写法：`none` 什么都不发（与加这个开关之前逐字节相同），`qwen-chat-template` 才把 `chat_template_kwargs` 写进请求体。',
  },
  {
    name: 'LODESTAR_MODEL_THINKING',
    group: 'model',
    required: false,
    default: MODEL_THINKING.fallback,
    purpose:
      '思考档位：`off` 不思考，`low`/`medium`/`high` 逐级加长思考。要把它送出去必须有一条写法：`MODEL_REASONING=true`（走 Responses 的 `reasoning.effort`）或 `LODESTAR_MODEL_THINKING_FORMAT=qwen-chat-template`（走 `chat_template_kwargs`）；两条都没有时启动即失败。',
  },
  { name: 'MODEL_CONTEXT_WINDOW', group: 'model', required: false, purpose: '上下文窗口（正整数）；不设则用 pi 的缺省，设错会被解析期拒绝。' },
  { name: 'MODEL_MAX_TOKENS', group: 'model', required: false, purpose: '单次生成的最大 token 数（正整数）；不设则用 pi 的缺省。' },
  { name: 'MODEL_PROMPT', group: 'dev', required: false, purpose: '仅 `dev/smoke*` 脚本使用的一次性提示词；两个脚本各有自己的缺省句。' },
  { name: 'MODEL_COST_INPUT', group: 'dev', required: false, purpose: '仅 smoke 脚本：输入侧每百万 token 单价（允许小数）；只影响脚本里的成本估算。' },
  { name: 'MODEL_COST_OUTPUT', group: 'dev', required: false, purpose: '仅 smoke 脚本：输出侧每百万 token 单价；只影响脚本里的成本估算。' },
  { name: 'MODEL_COST_CACHE_READ', group: 'dev', required: false, purpose: '仅 smoke 脚本：缓存读取单价；缺省 0。' },
  { name: 'MODEL_COST_CACHE_WRITE', group: 'dev', required: false, purpose: '仅 smoke 脚本：缓存写入单价；缺省 0。' },

  // ── 接入：后端地址、身份与监听边界。
  { name: 'BACKEND_BASE_URL', group: 'access', required: true, purpose: 'capset 里工具指向的后端基地址；缺失时启动失败（否则每次调用都在拼一个空地址）。' },
  {
    name: 'BACKEND_AUTHORIZATION',
    group: 'access',
    required: false,
    purpose: '透传给后端的 Authorization 头（原样，不加 Bearer）；只在资产需要固定凭据时设置。',
  },
  {
    name: 'IDENTITY_MODE',
    group: 'access',
    required: false,
    default: 'header',
    purpose: '身份来源：`header`（默认，读请求头）或 `dev`（固定身份，不看请求头）；生产环境禁止 dev。',
  },
  { name: 'NODE_ENV', group: 'access', required: false, purpose: '仅用于一条守卫：`production` 下禁止 `IDENTITY_MODE=dev`。' },
  {
    name: 'TRUSTED_GATEWAY',
    group: 'access',
    required: false,
    default: 'false',
    purpose: 'header 模式绑定非回环地址时必须为 `true`：声明前面有可信网关在补身份头。',
  },
  {
    name: 'LODESTAR_DEV_ALLOW_PUBLIC',
    group: 'access',
    required: false,
    default: 'false',
    purpose: 'dev 身份绑定非回环地址的显式 opt-in：只认 `1`/`true`，开了等于把固定 actor 发给整个网络。',
  },
  { name: 'HOST', group: 'access', required: false, default: '127.0.0.1', purpose: '监听地址；空白是配置错误（会在解析期失败，不是回退到默认）。' },
  { name: 'ACTOR_ID', group: 'access', required: false, default: 'dev-user', purpose: 'dev 身份的模式下使用的 actor id；header 模式下不读。' },
  { name: 'ACTOR_NAME', group: 'access', required: false, purpose: 'dev 身份的可选显示名；header 模式下不读。' },
  {
    name: 'ACTOR_PERMISSIONS',
    group: 'access',
    required: false,
    default: 'alarm:read',
    purpose: 'dev 身份的权限清单（逗号分隔，空白项丢弃）；header 模式下权限来自请求头。',
  },

  // ── 存储。
  {
    name: 'LODESTAR_DB_PATH',
    group: 'storage',
    required: false,
    default: '.data/lodestar.db',
    purpose: 'SQLite 库文件路径（相对 cwd）；空白是配置错误，不会退化成内存库。',
  },

  // ── 服务：监听、日志、重试与预算、能力集。
  { name: 'PORT', group: 'service', required: false, default: 8080, purpose: '监听端口；必须是 1..65535 的整数（`0` 会让 Node 随机分配而日志照打）。' },
  { name: 'LOG_LEVEL', group: 'service', required: false, default: 'info', purpose: 'pino 日志级别（七个标准级别）；非法值在解析期失败。' },
  { name: 'CAPSET_DIR', group: 'service', required: true, purpose: 'capset 目录；缺失时启动失败（没有能力集的服务器没有工具可调）。' },
  {
    name: 'LODESTAR_SCOPE_POLICY',
    group: 'service',
    required: false,
    default: 'require',
    purpose: '数据范围闸门：`require` 要求每个端点声明 `dataScope`，`off` 只统计不拦。',
  },
  { name: 'LODESTAR_WRITE_TOOLS', group: 'service', required: false, default: 'off', purpose: '写类工具开关：`off` 时写工具不注册给模型，`on` 才放开。' },
  // ── 多轮历史注入：默认开启，三个上限各自可配（`decision 53 §3.2`）。
  {
    name: 'LODESTAR_HISTORY_INJECTION',
    group: 'service',
    required: false,
    default: HISTORY_INJECTION.fallback,
    purpose: '历史注入开关：`on` 才把同会话已结束轮次读回来拼进上下文；`off` 时这一轮与注入功能出现之前逐字节相同。',
  },
  {
    name: 'LODESTAR_HISTORY_MAX_TURNS',
    group: 'service',
    required: false,
    default: HISTORY_LIMITS.maxTurns,
    purpose: '注入的历史最多几轮（正整数）；更早的轮次被丢弃，注入文本开头会注明省略了几轮。',
  },
  {
    name: 'LODESTAR_HISTORY_MAX_MESSAGES',
    group: 'service',
    required: false,
    default: HISTORY_LIMITS.maxMessages,
    purpose: '注入的历史最多几条消息（不小于 2 的整数，一轮恒为两条）；与轮数上限取更紧的那个。',
  },
  {
    name: 'LODESTAR_HISTORY_MAX_BYTES',
    group: 'service',
    required: false,
    default: HISTORY_LIMITS.maxBytes,
    purpose: '注入文本的字节预算（正整数）；超预算时从最早的轮次开始丢，最新一轮永远保留。',
  },
  {
    name: 'LODESTAR_RUN_TIMEOUT_MS',
    group: 'service',
    required: false,
    default: 60000,
    purpose: '单次 run 的墙钟预算（毫秒，正整数）；到点中止并落 `TIMEOUT`。',
  },
  {
    name: 'LODESTAR_MAX_TOOL_CALLS',
    group: 'service',
    required: false,
    default: 8,
    purpose: '单次 run 的调用次数预算（正整数）；按发起次数计，被槽拒绝的也算。',
  },
  {
    name: 'LODESTAR_RECONCILE_INTERVAL_MS',
    group: 'service',
    required: false,
    default: 0,
    purpose: '周期对账间隔（毫秒）；`0` 表示只在启动时对账一次。上界是 Node 定时器的 2^31-1。',
  },

  // ── 审批到期：待批条目的存活时限与扫描周期。
  {
    name: 'LODESTAR_APPROVAL_TTL_MS',
    group: 'service',
    required: false,
    default: APPROVAL_LIMITS.ttlMs,
    purpose: '待审批条目的存活时长（毫秒，1…86400000）；资产没显式写 `ttlSeconds` 时用它，到点由 sweeper 收成 `expired`。',
  },
  {
    name: 'LODESTAR_APPROVAL_SWEEP_MS',
    group: 'service',
    required: false,
    default: APPROVAL_LIMITS.sweepMs,
    purpose: '审批到期扫描周期（毫秒，1000…3600000）；每次扫描把已过期的待批条目收成 `expired` 并补一条 `CONFIRMATION_EXPIRED` 结果。',
  },

  // ── 确认闸门。
  {
    name: 'LODESTAR_CONFIRMATION_SECRET',
    group: 'confirmation',
    required: false,
    purpose: '确认令牌的 HMAC 密钥（≤64 字节）；未设置时需要确认的调用一律拒绝，不静默放行。',
  },
]

/** 分组，按「读说明书的人会先找哪一类」排序。 */
export const ENV_GROUPS: readonly EnvGroup[] = ['model', 'access', 'storage', 'service', 'confirmation', 'dev']
