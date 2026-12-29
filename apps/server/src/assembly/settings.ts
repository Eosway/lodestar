import { isIP } from 'node:net'

import { confirmationSecretState, CONFIRMATION_SECRET_MAX_BYTES, normalizeConfirmationSecret, type ConfirmationSecretState } from '@eosway/lodestar-runtime'

import {
  APPROVAL_LIMITS,
  APPROVAL_SWEEP_RANGE,
  CONTEXT_LIMITS,
  CONTEXT_MAX_BYTES_RANGE,
  APPROVAL_TTL_RANGE,
  DEFAULT_DATABASE_PATH,
  DEFAULT_RUNTIME_MODE,
  EnvError,
  LOG_LEVEL,
  MODEL_THINKING,
  MODEL_THINKING_FORMAT,
  readBoundedInteger,
  readNonBlank,
  readOptionalBoundedInteger,
  readRequired,
  requireEnum,
  SCOPE_POLICY,
  WRITE_TOOLS,
  type EnvSource,
  type RuntimeMode,
  type WriteToolsMode,
} from '../env/index.js'
import type { ModelConfig } from '../model.js'
import type { ScopePolicy } from '../scope-policy.js'

export type IdentityMode = 'header' | 'dev'

/** dev 身份模式下的固定身份：四个字段都在 `readSettings` 里归一化，`compose` 只消费。 */
export interface DevIdentitySettings {
  readonly id: string
  readonly name?: string
  /** 已按 `,` 切分并 trim 过；空串与空白项已被丢弃。 */
  readonly permissions: readonly string[]
  readonly authorization?: string
}

/** 从注入的 env 解析出来的全部配置。解析会失败（抛 `EnvError`），装配本身不会。 */
export interface ServerSettings {
  readonly backendBaseUrl: string
  readonly capsetDir: string
  readonly databasePath: string
  readonly host: string
  readonly port: number
  readonly identityMode: IdentityMode
  readonly scopePolicy: ScopePolicy
  readonly writeToolsMode: WriteToolsMode
  readonly confirmationSecret?: string
  /** 启动日志能写的那两种状态（`configured`/`missing-or-invalid`）：只说分类，不泄露密钥与长度。 */
  readonly confirmationSecretState: ConfirmationSecretState
  readonly runTimeoutMs: number
  readonly maxToolCalls: number
  /** 周期对账的间隔（毫秒）：`0` = 只跑启动那一次，与改造前行为一致。 */
  readonly reconcileIntervalMs: number
  /** 待审批条目的存活时长（毫秒）：资产没显式写 `ttlSeconds` 时用它。 */
  readonly approvalTtlMs: number
  /** 到期扫描的周期（毫秒）。 */
  readonly approvalSweepMs: number
  /** 一轮上下文的上限（字节）：组装与 HTTP 预检共用的同一个数。 */
  readonly contextMaxBytes: number
  /** 是否允许在旧 schema 上整库重建：默认否，默认路径上遇到旧库**拒绝启动**。 */
  readonly logLevel: string
  readonly devIdentity: DevIdentitySettings
  readonly model: ModelConfig
}

/**
 * `readSettings` 的两段产物：`settings` 是配置，`warnings` 是「按未配置处理」的记录。
 *
 * `warnings` 不挂在 `ServerSettings` 上：配置对象只描述配置，表现层（打几条日志、什么级别）
 * 由启动边界决定。两者分开后，`compose` 只需要 `settings`，不会顺手把日志也打了。
 */
export interface ParsedSettings {
  readonly settings: ServerSettings & { readonly runtimeMode: RuntimeMode }
  readonly warnings: readonly string[]
}

/**
 * 必填环境变量清单：`readSettings` 按这份表逐个校验，缺一个就在解析期失败。
 *
 * **必须有单点定义**：漏一个必填项的真实后果是「先建库、再在别处炸」或者「服务照常起来、第一次调用才失败」，
 * 两种都不会在日志里留下与配置有关的线索。新增必填项请只改这里——
 * `compose.test.ts` 里有一条用例断言「测试表与这份常量同集合」，改了不同步就会红。
 */
export const REQUIRED_ENV_VARS = ['BACKEND_BASE_URL', 'CAPSET_DIR', 'MODEL_BASE_URL', 'MODEL_API_KEY', 'MODEL_ID'] as const

export type RequiredEnvVar = (typeof REQUIRED_ENV_VARS)[number]

/** 逐个读必填变量：缺任何一个都抛 `EnvError`，文案点名变量（运维只看这一行）。 */
function readRequiredAll(env: EnvSource): Record<RequiredEnvVar, string> {
  const values = {} as Record<RequiredEnvVar, string>
  for (const name of REQUIRED_ENV_VARS) values[name] = readRequired(env, name)
  return values
}

/**
 * 监听地址是不是回环。
 *
 * **不做字符串前缀匹配**：`127.0.0.1.evil.com` 以 `127.0.0.1` 开头却不是回环，`0.0.0.0` 也不是
 * 「本机」而是所有网卡。判据分三层：
 *
 * - IP 字面量（`node:net` 的 `isIP`）：IPv4 首段 `127` 即 `127.0.0.0/8`；IPv6 只有 `::1`；
 * - `localhost`（大小写不敏感）；
 * - `[::1]` 这种带方括号的写法按等价的 `::1` 处理（它是 URL 里的 IPv6 字面量形式）。
 *
 * 其它一律**不是**回环，包括 `::`（IPv6 不限地址的等价物）、空串与任何主机名。
 * 主机名**不做 DNS 解析**：解析会引入网络依赖与超时，而这是启动期的纯配置判定。
 */
export function isLoopbackHost(host: string): boolean {
  const name = host.trim()
  const bare = name.startsWith('[') && name.endsWith(']') ? name.slice(1, -1) : name
  const family = isIP(bare)
  if (family === 4) return bare.split('.')[0] === '127'
  if (family === 6) return bare === '::1' || bare === '0:0:0:0:0:0:0:1'
  return bare.toLowerCase() === 'localhost'
}

/** dev 身份对网络公开所需的显式 opt-in：空白/未设置一律视为「没有 opt-in」。 */
const DEV_ALLOW_PUBLIC = 'LODESTAR_DEV_ALLOW_PUBLIC'

/**
 * `setInterval` 能吃下的最大延迟（2^31-1 毫秒）。
 *
 * 超过它 Node 会把延迟**静默钳成 1ms**，只在 stderr 留一条 `TimeoutOverflowWarning`：
 * 运维写「一小时」写成 `3600000000`，得到的是每毫秒对账一次。按「误用该被拒绝」在解析期挡掉。
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/**
 * 解析 opt-in 开关：`1`/`true`（大小写与首尾空白不敏感）为真，`0`/`false`/空为假，
 * 其它取值直接失败——猜错了就是「以为开了、其实没开」或反过来，比报错更糟。
 */
function readOptIn(variable: string, raw: string | undefined, offMeaning: string): boolean {
  if (raw === undefined) return false
  const value = raw.trim().toLowerCase()
  if (value === '' || value === '0' || value === 'false') return false
  if (value === '1' || value === 'true') return true
  throw new EnvError(`${variable} 只能是 1 或 true（留空或设为 0/false 表示${offMeaning}）`, {
    variable,
    value: raw,
  })
}

function readDevAllowPublic(env: EnvSource): boolean {
  return readOptIn(DEV_ALLOW_PUBLIC, env[DEV_ALLOW_PUBLIC], '不开启')
}

function readRuntimeMode(env: EnvSource): RuntimeMode {
  const raw = env.LODESTAR_RUNTIME_MODE
  if (raw === undefined) return DEFAULT_RUNTIME_MODE
  if (raw === 'ordinary' || raw === 'governed') return raw
  throw new EnvError('环境变量 LODESTAR_RUNTIME_MODE 只能是 ordinary 或 governed', {
    variable: 'LODESTAR_RUNTIME_MODE',
    value: raw,
  })
}

/**
 * 纯配置解析：只读传入的 env，不做任何 I/O，也不退出进程。
 *
 * 这是「非法配置必须死在开库之前」的落点：旧仓储构造即建表落盘，
 * 校验晚于它就会留下一个建好表的空库。启动边界先调它，再建库。
 *
 * 空白与缺省是两件事（decision 35 的既有约定：空密钥等于公开密钥）：
 * - 未设置 → 用默认值，不吭声；
 * - 空白（`PORT=` 这种引用未定义变量的常见形态）→ 用默认值，但**必须**留一条 warning，
 *   因为「运维以为配了值、实际没配」正是这类变量最危险的地方；
 * - 非空且非法 → `EnvError`，一行文案点名变量与允许范围。
 */
export function readSettings(env: EnvSource, entry: 'legacy' | 'governed' = 'legacy'): ParsedSettings {
  const warnings: string[] = []

  const required = readRequiredAll(env)
  const backendBaseUrl = required.BACKEND_BASE_URL
  const capsetDir = required.CAPSET_DIR

  const scopePolicy = requireEnum(env, SCOPE_POLICY, env.LODESTAR_SCOPE_POLICY)

  const writeToolsMode = requireEnum(env, WRITE_TOOLS, env.LODESTAR_WRITE_TOOLS)

  const modelThinkingFormat = requireEnum(env, MODEL_THINKING_FORMAT, env.LODESTAR_MODEL_THINKING_FORMAT)
  const modelThinking = requireEnum(env, MODEL_THINKING, env.LODESTAR_MODEL_THINKING)
  const modelReasoning = env.MODEL_REASONING === 'true'
  // 「以为开了其实没开」的典型配置：要了档位，但两条能把它送出去的写法都不在——
  // 既没开推理（Responses 的 `reasoning:{effort}` 只在 `model.reasoning` 为真时才发），
  // format 也是 `none`（chat template 那条路不走，就没有 `chat_template_kwargs`）。
  // 反过来的组合都合法：写了 format、档位留缺省 off = 明确地不思考；开了推理、档位缺省 = `effort:'none'`。
  if (modelThinking !== 'off' && !modelReasoning && modelThinkingFormat === 'none') {
    throw new EnvError(
      '思考档位没有任何一条写法能把它送出去：设 MODEL_REASONING=true（走 Responses 的 reasoning.effort），' +
        '或设 LODESTAR_MODEL_THINKING_FORMAT=qwen-chat-template（走 chat_template_kwargs）',
      {
        variable: 'LODESTAR_MODEL_THINKING',
        thinking: modelThinking,
        thinkingFormat: modelThinkingFormat,
        reasoning: modelReasoning,
      }
    )
  }

  const identityMode = env.IDENTITY_MODE ?? 'header'
  if (identityMode !== 'header' && identityMode !== 'dev') {
    throw new EnvError('IDENTITY_MODE 只能是 header 或 dev', { variable: 'IDENTITY_MODE', identityMode })
  }
  if (identityMode === 'dev' && env.NODE_ENV === 'production') {
    throw new EnvError('生产环境禁止使用 IDENTITY_MODE=dev', { variable: 'IDENTITY_MODE', nodeEnv: env.NODE_ENV })
  }

  // 监听地址：空白没有合理含义——`HOST=' '` 会一路过校验、建库、装 capset，最后在 listen 才炸，
  // 而那正是本文件要消灭的「非法配置晚于副作用」形态。dev 与 header 两种模式都按硬失败处理。
  const host = readNonBlank(env, 'HOST', '127.0.0.1')
  const trustedGateway = entry === 'governed' ? env.LODESTAR_GOVERNED_TRUSTED_GATEWAY : env.TRUSTED_GATEWAY
  if (identityMode === 'header' && !isLoopbackHost(host) && trustedGateway !== 'true') {
    const gatewayVariable = entry === 'governed' ? 'LODESTAR_GOVERNED_TRUSTED_GATEWAY' : 'TRUSTED_GATEWAY'
    throw new EnvError(`header 身份模式绑定非回环地址必须显式设置 ${gatewayVariable}=true`, {
      host,
      variable: entry === 'governed' ? gatewayVariable : 'HOST',
    })
  }

  // dev 身份**不看请求头**：谁能连上来，谁就是配置里的那个 actor（连同它的权限）。
  // 所以绑非回环地址等于「把这张固定身份发给整个网络」，必须显式 opt-in。
  // 这条与上面 header 分支的守卫是两件事，不合并：header 模式绑非回环是在要求真实身份头，
  // dev 模式绑非回环是在免鉴权；将来改一条规则不该波及另一条。
  if (identityMode === 'dev' && !isLoopbackHost(host)) {
    if (!readDevAllowPublic(env)) {
      throw new EnvError(
        `dev 身份模式绑定非回环地址 ${host} 会把配置里的 actor 直接交给任何能连上来的客户端（dev 解析器不看请求头，连上即是该 actor 及其全部权限）；` +
          `默认不公开是因为它通常只是本地调试用，容器里 NODE_ENV 常常不设，拦不住；` +
          `确实要在网络上用 dev 身份，请显式设置 ${DEV_ALLOW_PUBLIC}=1`,
        { variable: 'HOST', host, identityMode, optIn: DEV_ALLOW_PUBLIC }
      )
    }
    warnings.push(`dev 身份对网络公开（HOST=${host}，${DEV_ALLOW_PUBLIC}=1）：任何能连上来的客户端都会成为配置里的 actor 及其全部权限`)
  }

  // 端口是唯一能「静默改变服务对外形态」的配置：`Number('')` 是 0，Node 会分配随机端口，
  // 日志照打 listening，运维以为在 8080。所以它必须是整数且落在 1..65535。
  const port = readBoundedInteger(env, 'PORT', 8080, { min: 1, max: 65535 }, warnings)
  // 墙钟与步数上限：负数/0 都只会变成「永不超时」「一个工具都不许调」这类静默故障。
  const runTimeoutMs = readBoundedInteger(env, 'LODESTAR_RUN_TIMEOUT_MS', 60_000, { min: 1 }, warnings)
  const maxToolCalls = readBoundedInteger(env, 'LODESTAR_MAX_TOOL_CALLS', 8, { min: 1 }, warnings)
  // 周期对账：`0` 是「只跑启动那一次」的显式写法（保留旧行为），不是「非法」。
  // 上界取 Node 定时器的最大延迟：`setInterval` 超过 2^31-1 会被**静默钳成 1ms**
  // （只在 stderr 留一条 `TimeoutOverflowWarning`），那是「误用被兜住」，宁可解析期拒绝。
  const reconcileIntervalMs = readBoundedInteger(env, 'LODESTAR_RECONCILE_INTERVAL_MS', 0, { min: 0, max: MAX_TIMER_DELAY_MS }, warnings)

  // 审批的两个时间量：上下界都不许放开（见 `APPROVAL_LIMITS` 的注释），
  // 越界说明配置的人以为这两个数是「随便填的毫秒」——必须当场拒绝。
  const approvalTtlMs = readBoundedInteger(env, 'LODESTAR_APPROVAL_TTL_MS', APPROVAL_LIMITS.ttlMs, APPROVAL_TTL_RANGE, warnings)
  const approvalSweepMs = readBoundedInteger(env, 'LODESTAR_APPROVAL_SWEEP_MS', APPROVAL_LIMITS.sweepMs, APPROVAL_SWEEP_RANGE, warnings)
  // 上下文上限：组装（`toModelItems` 的 `budget.maxBytes`）与 HTTP 预检用同一个数，
  // 否则会出现「预检放行、真组装溢出」的两套说法。
  const contextMaxBytes = readBoundedInteger(env, 'LODESTAR_CONTEXT_MAX_BYTES', CONTEXT_LIMITS.maxBytes, CONTEXT_MAX_BYTES_RANGE, warnings)

  const logLevel = requireEnum(env, LOG_LEVEL, env.LOG_LEVEL)
  const runtimeMode = readRuntimeMode(env)

  // 空串（引用未定义变量就是空串）与纯空白等同「未配置」：空密钥等于公开密钥，模型可以自己铸牌。
  const confirmationSecret = normalizeConfirmationSecret(env.LODESTAR_CONFIRMATION_SECRET)

  // 超长密钥的后果是「验签一直失败、日志里只有一条验签失败」——配错的方向看不出来，
  // 所以长度在解析期就拦下（库侧还会再查一次，那是库的自我保护，两处断言同一条边界）。
  if (confirmationSecret !== undefined) {
    const bytes = Buffer.byteLength(confirmationSecret, 'utf8')
    if (bytes > CONFIRMATION_SECRET_MAX_BYTES) {
      throw new EnvError(`环境变量 LODESTAR_CONFIRMATION_SECRET 长度 ${bytes} 字节，超过上限 ${CONFIRMATION_SECRET_MAX_BYTES} 字节`, {
        variable: 'LODESTAR_CONFIRMATION_SECRET',
        limit: CONFIRMATION_SECRET_MAX_BYTES,
        bytes,
      })
    }
  }

  // dev 身份的四个字段在这里归一化：`compose` 只消费 `settings`，不再回头读 env。
  const permissions = (env.ACTOR_PERMISSIONS ?? 'alarm:read')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)

  return {
    settings: {
      backendBaseUrl,
      capsetDir,
      databasePath: readNonBlank(env, 'LODESTAR_DB_PATH', DEFAULT_DATABASE_PATH),
      host,
      port,
      identityMode,
      scopePolicy,
      writeToolsMode,
      confirmationSecret,
      confirmationSecretState: confirmationSecretState(confirmationSecret),
      runTimeoutMs,
      maxToolCalls,
      reconcileIntervalMs,
      approvalTtlMs,
      approvalSweepMs,
      contextMaxBytes,
      logLevel,
      runtimeMode,
      devIdentity: {
        // 未设置才用默认；显式写成空白等于「配了一个没有名字的身份」，属于配置错误。
        id: identityMode === 'dev' ? readNonBlank(env, 'ACTOR_ID', 'dev-user') : (env.ACTOR_ID ?? 'dev-user'),
        name: env.ACTOR_NAME,
        permissions,
        authorization: env.BACKEND_AUTHORIZATION,
      },
      model: {
        baseUrl: required.MODEL_BASE_URL,
        apiKey: required.MODEL_API_KEY,
        modelId: required.MODEL_ID,
        reasoning: modelReasoning,
        contextWindow: readOptionalBoundedInteger(env, 'MODEL_CONTEXT_WINDOW'),
        maxTokens: readOptionalBoundedInteger(env, 'MODEL_MAX_TOKENS'),
        // 档位只在真正要思考时才出现这个键：写 `thinking: 'off'` 与不写语义相同，
        // 但「不写」才是下游能逐字节复述的事实（见旧装配的条件展开）。
        ...(modelThinking === 'off' ? {} : { thinking: modelThinking }),
        ...(modelThinkingFormat === 'none' ? {} : { thinkingFormat: modelThinkingFormat }),
      },
    },
    warnings,
  }
}
