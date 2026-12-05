import { isIP } from 'node:net'

import {
  CapsetLoadError,
  confirmationExpiry,
  confirmationSecretState,
  CONFIRMATION_SECRET_MAX_BYTES,
  createFetchTransport,
  normalizeConfirmationSecret,
  redact,
  signConfirmation,
  type ConfirmationSecretState,
  type RegisteredTool,
  type ToolRegistry,
  type Transport,
} from '@eosway/lodestar-runtime'
import { loadCapset as loadCapsetFromDisk } from '@eosway/lodestar-runtime/node'
import type { FastifyInstance } from 'fastify'

/** 装载产物的类型从装载函数本身取：装配与装卸载必须共用同一份定义，不从第二个入口再声明一次。 */
export type LoadedCapset = Awaited<ReturnType<typeof loadCapsetFromDisk>>

import { createAgentRunner, renderSummary, type AgentRunnerOptions } from './agent-runner.js'
import {
  databaseLocation,
  DEFAULT_DATABASE_PATH,
  EnvError,
  readBoundedInteger,
  readNonBlank,
  readOptionalBoundedInteger,
  readRequired,
  readWriteTools,
  type EnvSource,
  type WriteToolsMode,
} from './env.js'
import type { CapabilitiesView } from './capabilities.js'
import { createHttpServer } from './http.js'
import { createDevIdentityResolver, createHeaderIdentityResolver, type IdentityResolver, type RequestIdentity } from './identity.js'
import { DatabaseLockedError } from './db-lock.js'
import { createLogger, DEFAULT_LOG_LEVEL, logLevelErrorMessage, parseLogLevel, type ServerLogger } from './logging.js'
import { createModelService, type ModelConfig } from './model.js'
import { parseScopePolicy, scopeLog, type ScopePolicy } from './scope-policy.js'
import { RunHub, type ConfirmationWiring, type RunTask } from './run/index.js'
import { startReconcileLoop, type ReconcileLoop, type ReconcileScheduler } from './reconcile-loop.js'
import { loadSchemas } from './schemas.js'
import { RunStoreAuditSink } from './store-audit.js'
import { SqliteRunStore, type RunStore } from './store/index.js'
import { wireWriteTools, type WithheldTool } from './write-tools.js'

export type { ServerLogger }

import type { Writable } from 'node:stream'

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
  readonly settings: ServerSettings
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
function readDevAllowPublic(env: EnvSource): boolean {
  const raw = env[DEV_ALLOW_PUBLIC]
  if (raw === undefined) return false
  const value = raw.trim().toLowerCase()
  if (value === '' || value === '0' || value === 'false') return false
  if (value === '1' || value === 'true') return true
  throw new EnvError(`${DEV_ALLOW_PUBLIC} 只能是 1 或 true（留空或设为 0/false 表示不开启）`, {
    variable: DEV_ALLOW_PUBLIC,
    value: raw,
  })
}

/**
 * 纯配置解析：只读传入的 env，不做任何 I/O，也不退出进程。
 *
 * 这是「非法配置必须死在开库之前」的落点：`new SqliteRunStore(path)` 一构造就建表落盘，
 * 校验晚于它就会留下一个建好表的空库。启动边界先调它，再建库。
 *
 * 空白与缺省是两件事（decision 35 的既有约定：空密钥等于公开密钥）：
 * - 未设置 → 用默认值，不吭声；
 * - 空白（`PORT=` 这种引用未定义变量的常见形态）→ 用默认值，但**必须**留一条 warning，
 *   因为「运维以为配了值、实际没配」正是这类变量最危险的地方；
 * - 非空且非法 → `EnvError`，一行文案点名变量与允许范围。
 */
export function readSettings(env: EnvSource): ParsedSettings {
  const warnings: string[] = []

  const required = readRequiredAll(env)
  const backendBaseUrl = required.BACKEND_BASE_URL
  const capsetDir = required.CAPSET_DIR

  const scopePolicy = parseScopePolicy(env.LODESTAR_SCOPE_POLICY)
  if (scopePolicy === undefined) {
    throw new EnvError('LODESTAR_SCOPE_POLICY 只能是 require 或 off', {
      variable: 'LODESTAR_SCOPE_POLICY',
      policy: env.LODESTAR_SCOPE_POLICY,
    })
  }

  const writeToolsMode = readWriteTools(env)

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
  if (identityMode === 'header' && !isLoopbackHost(host) && env.TRUSTED_GATEWAY !== 'true') {
    throw new EnvError('header 身份模式绑定非回环地址必须显式设置 TRUSTED_GATEWAY=true', { host, variable: 'HOST' })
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

  const logLevel = parseLogLevel(env.LOG_LEVEL)
  if (logLevel === undefined) {
    throw new EnvError(logLevelErrorMessage(env.LOG_LEVEL), { variable: 'LOG_LEVEL', value: env.LOG_LEVEL })
  }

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
      logLevel,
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
        reasoning: env.MODEL_REASONING === 'true',
        contextWindow: readOptionalBoundedInteger(env, 'MODEL_CONTEXT_WINDOW'),
        maxTokens: readOptionalBoundedInteger(env, 'MODEL_MAX_TOKENS'),
      },
    },
    warnings,
  }
}

export interface ComposeInput {
  /** 已解析的配置。`compose` 不读 env、不重解析——否则「空白回退」这类 warning 会被算两次。 */
  readonly settings: ServerSettings
  readonly capset: LoadedCapset
  readonly store: RunStore
  readonly logger: ServerLogger
  /** 注入定时器：周期对账的用例不该等真实时钟。 */
  readonly scheduler?: ReconcileScheduler
}

/** 装配产物：全部依赖都在这里，测试不需要起端口也不需要模型。 */
export interface Composed {
  readonly settings: ServerSettings
  readonly store: RunStore
  readonly hub: RunHub
  readonly run: (runId: string, identity: RequestIdentity) => RunTask
  /** runner 实际拿到的配置：断言「审计 sink / 注册表 / 确认会话」接线用的就是它。 */
  readonly runnerOptions: AgentRunnerOptions
  /** 已装配、未 listen 的服务。 */
  readonly app: FastifyInstance
  readonly registry: ToolRegistry
  readonly withheld: readonly WithheldTool[]
  readonly writeTools: readonly RegisteredTool[]
  readonly writeToolsMode: WriteToolsMode
  readonly identity: IdentityResolver
  readonly createTransport: (identity: RequestIdentity) => Transport
  readonly audit: RunStoreAuditSink
  readonly confirmationSecret?: string
  /** 确认装配，只算一次：hub 与 runner 看到的必须是同一个（或者同为 undefined）。 */
  readonly confirmations?: ConfirmationWiring
  readonly capabilities: CapabilitiesView
  readonly runTimeoutMs: number
  readonly maxToolCalls: number
  /** 周期对账句柄：关停链路里要 `stop()`，否则定时器会在库关掉之后继续 tick。 */
  readonly reconcileLoop: ReconcileLoop
}

/**
 * 纯装配：注入 capset、store、logger 与 env，产出全部运行期组件。
 *
 * 不读 `process.env`、不建库、不 listen、不注册信号——这样测试才能造出
 * 「含写工具 / 含 degraded 诊断 / 预置非终态 run」的夹具，并直接断言接线。
 */
export async function compose(input: ComposeInput): Promise<Composed> {
  const { settings, capset, store, logger } = input

  // 扣下发生在注册表交给模型之前：注册表、写类清单、能力面三处都取自 `wire`，这是唯一入口。
  const wire = wireWriteTools(capset, settings.writeToolsMode)
  const { registry, withheld, writeTools } = wire

  if (settings.writeToolsMode === 'off') {
    logger.info(
      { dimension: 'writeTools', mode: 'off', withheld: withheld.map((entry) => entry.tool) },
      withheld.length === 0 ? '写侧：关闭（本 capset 没有写类工具）' : `写侧：关闭（已从注册表扣下 ${withheld.length} 个写类工具，模型看不到）`
    )
  } else {
    logger.warn(
      { dimension: 'writeTools', mode: 'on', tools: writeTools.map((tool) => tool.manifest.name) },
      '写侧：开启（写类工具可用，能否落地仍取决于确认闸门与权限头）'
    )
  }

  // 密钥状态只写分类：`secretProblem` 原文带字节数，等于把「密钥多长」写进日志，
  // 而运维要判断的只是「配没配、是不是超了」。
  const secretState = settings.confirmationSecretState
  if (writeTools.length > 0) {
    // 验签已就绪，铸牌未接入：目前没有入口能产出可信令牌，写工具调用必然停在
    // CONFIRMATION_REQUIRED（无令牌）或 CONFIRMATION_INVALID（有令牌但验不过/缺密钥）。
    logger.warn(
      {
        dimension: 'confirmation',
        tools: writeTools.map((tool) => tool.manifest.name),
        secret: secretState,
      },
      '确认令牌验签已就绪，铸牌尚未接入：写工具调用拿不到可信令牌，会被闸门拦下'
    )
  } else if (withheld.length > 0) {
    // 与「capset 本来就没有写工具」区分开：这里的写工具是被开关拿掉的，不是不存在。
    logger.info({ dimension: 'confirmation', withheld: withheld.map((entry) => entry.tool) }, '写侧关闭：写工具未进入注册表，确认令牌验签不会参与')
  } else if (secretState !== 'configured') {
    logger.info({ dimension: 'confirmation', secret: secretState }, '当前 capset 没有写工具，确认令牌验签未被使用')
  }

  for (const diagnostic of capset.diagnostics) {
    logger.warn({ kind: diagnostic.kind, source: diagnostic.source, tool: diagnostic.tool, reason: diagnostic.reason }, 'capset diagnostic')
  }

  if (capset.kind === 'index') {
    logger.info(
      {
        capset: `${capset.manifest.name}@${capset.manifest.version}`,
        members: capset.members.length,
        tools: registry.names().length,
      },
      'capset composed'
    )
    for (const member of capset.members) {
      logger.info({ dir: member.dir, member: `${member.manifest.name}@${member.manifest.version}`, tools: member.toolCount }, 'capset member loaded')
    }
  }

  const identity: IdentityResolver =
    settings.identityMode === 'dev'
      ? createDevIdentityResolver({
          id: settings.devIdentity.id,
          name: settings.devIdentity.name,
          permissions: [...settings.devIdentity.permissions],
          authorization: settings.devIdentity.authorization,
        })
      : createHeaderIdentityResolver()

  // 铸牌与会话记账分开放：Hub 知道「谁在等」，runtime 知道「令牌长什么样」。
  // 只在这里算一次：`confirmationSecret` 为 undefined 时两边必须同时缺席。
  const secret = settings.confirmationSecret
  const confirmations: ConfirmationWiring | undefined =
    secret === undefined
      ? undefined
      : {
          // confirmationExpiry 与验签侧共用一套分钟口径：手写 floor(now/60_000)+ttl 会在分钟末尾少给一整分钟。
          mint: (binding, ttlMinutes) => signConfirmation({ ...binding, exp: confirmationExpiry(Date.now(), ttlMinutes) }, secret),
          redactArgs: (args) => redact(args).value,
          // 模板由 capset 给、渲染在这里：Hub 只拿到一句现成的话，不关心模板语法。
          // 传进去的入参已经是脱敏后的，模板里写 `{{token}}` 也不会漏原文。
          // 用扣下写工具之后的注册表：被开关拿掉的工具本来就调不到，摘要也不需要它的模板。
          summarize: (view) => renderSummary(registry.get(view.tool)?.manifest.confirmation?.summaryTemplate, view.argsRedacted),
        }

  const hub = new RunHub({ store, logger, confirmations })
  // 启动即收口：上一个进程留下的非终态 run 必须在这里收掉，不能指望「第一次请求时再说」。
  const startupReconcile = await hub.reconcile()
  logger.info(
    { dimension: 'reconcile', trigger: 'startup', settled: startupReconcile.settled, remainingAtLeast: startupReconcile.remainingAtLeast },
    '启动对账完成'
  )
  // 之后按周期继续收：孤儿 run 不只在重启后出现，客户端在「创建阶段被中止」也会留下它。
  // 定时器放在装配的**最后**（`createHttpServer` 之后）：排上之后的任何一步抛错，
  // 都会把它留成一个没人停的定时器——而 `bootstrap` 那时候还拿不到 `Composed`。

  const scopeEntry = scopeLog(capset.dataScopes)
  logger[scopeEntry.level](scopeEntry.fields, scopeEntry.message)

  const createTransport = (requestIdentity: RequestIdentity): Transport =>
    createFetchTransport({ baseUrl: settings.backendBaseUrl, authorization: () => requestIdentity.authorization })

  const service = createModelService(settings.model)
  const audit = new RunStoreAuditSink(store)

  const runnerOptions: AgentRunnerOptions = {
    // 扣下写工具之后的注册表：runner 用它生成 system prompt 与工具清单，写类工具的
    // 名字与描述都不会出现在模型眼前（这正是「扣下要发生在交给模型之前」的落点）。
    registry,
    createTransport,
    audit,
    task: { status: 'Running', granularity: 'C2' },
    model: service.model,
    streamFn: service.streamFn,
    systemPrompt: '你是航标，一个受治理的业务执行助手。需要业务数据时必须调用工具，不要编造数字。',
    maxToolCalls: settings.maxToolCalls,
    // 同一把密钥既用来验也用来铸：铸牌在 Hub、验签在 runtime，口径由 `signConfirmation` 统一。
    confirmationSecret: secret,
    confirmations: confirmations === undefined ? undefined : hub,
    readStatus: (runId) => hub.status(runId),
    logger,
  }

  const run = createAgentRunner(runnerOptions)

  const app = createHttpServer({
    hub,
    identity,
    createTask: run,
    logger,
    runTimeoutMs: settings.runTimeoutMs,
    // 运维要能看出「这些工具是被开关扣下的」，而不是只看到工具少了。
    // 能力面在 `wireWriteTools` 里装配：工具清单取过滤后的注册表，诊断含 missing 与 degraded。
    capabilities: wire.capabilities,
  })

  // 装配的最后一步：从这里到 `return` 之间没有任何可能抛错的调用，所以「定时器已排上
  // 却没人停」这个窗口在结构上不存在（`compose` 抛错时定时器一定还没排）。
  const reconcileLoop = startReconcileLoop({
    reconcile: () => hub.reconcile(),
    intervalMs: settings.reconcileIntervalMs,
    logger,
    ...(input.scheduler === undefined ? {} : { scheduler: input.scheduler }),
  })
  if (settings.reconcileIntervalMs > 0) {
    logger.info({ dimension: 'reconcile', intervalMs: settings.reconcileIntervalMs }, '周期对账已启用')
  }

  return {
    settings,
    store,
    hub,
    run,
    runnerOptions,
    app,
    registry,
    withheld,
    writeTools,
    writeToolsMode: settings.writeToolsMode,
    identity,
    createTransport,
    audit,
    confirmationSecret: secret,
    confirmations,
    capabilities: wire.capabilities,
    runTimeoutMs: settings.runTimeoutMs,
    maxToolCalls: settings.maxToolCalls,
    reconcileLoop,
  }
}

/** 监听实现：测试注入假实现，生产用 fastify 自己的。 */
export type ListenFn = (app: FastifyInstance, options: { readonly port: number; readonly host: string }) => Promise<string>

export interface BootstrapDeps {
  readonly logger?: ServerLogger
  readonly listen?: ListenFn
  /** 注入装载结果：启动链路的测试不该依赖磁盘上的 capset 夹具。 */
  readonly loadCapset?: (settings: ServerSettings) => Promise<LoadedCapset>
  /** 注入库工厂：用来断言「半成品回收失败不许盖掉原始错误」。 */
  readonly openStore?: (databasePath: string) => SqliteRunStore
  /** 测试里关掉信号注册：`process.once` 会挂住句柄。 */
  readonly signals?: boolean
  /** 注入定时器：周期对账的用例不该等真实时钟。 */
  readonly scheduler?: ReconcileScheduler
}

export interface Bootstrapped {
  readonly composed: Composed
  readonly address: string
  readonly close: () => Promise<void>
}

/**
 * 启动边界：读配置 → 建库 → 装载 capset → `compose` → listen → 信号。
 *
 * 配置错误以 `EnvError` 抛出（此时还没建库）；装载错误打完成本盘点后原样抛出。
 * 退出码与最终文案由 `main.ts` 决定，本函数不调用 `process.exit`。
 */
export async function bootstrap(env: EnvSource, deps: BootstrapDeps = {}): Promise<Bootstrapped> {
  // 日志级别先按「尽力解析」拿到：配置非法的报错要靠这个 logger 打出来，
  // 而严格校验在 `readSettings` 里（那时才允许抛 `EnvError`）。
  const logger = deps.logger ?? createLogger({ level: parseLogLevel(env.LOG_LEVEL) ?? DEFAULT_LOG_LEVEL })
  const parsed = readSettings(env)
  const { settings } = parsed

  // 空白按「未配置」回退：回退本身不危险，静默才危险，所以每条都留一行 warn。
  for (const warning of parsed.warnings) logger.warn({ dimension: 'settings' }, warning)

  let store: SqliteRunStore | undefined
  let app: FastifyInstance | undefined
  let started: Composed | undefined
  try {
    const openStore = deps.openStore ?? ((databasePath: string) => new SqliteRunStore(databasePath, { lock: logger }))
    store = openStore(settings.databasePath)
    const opened = store

    const load =
      deps.loadCapset ??
      ((loaded: ServerSettings) => loadCapsetFromDisk({ dir: loaded.capsetDir, schemas: loadSchemas(), dataScopePolicy: loaded.scopePolicy }))

    const capset = await load(settings).catch((error: unknown) => {
      if (!(error instanceof CapsetLoadError)) throw error

      // 装载失败也要先把范围盘点打出来：require 拦下的正是「哪些端点没表态」，
      // 只留一句「共 N 处问题」等于让人去翻文件。
      if (error.dataScopes !== undefined) {
        const entry = scopeLog(error.dataScopes)
        logger[entry.level](entry.fields, entry.message)
      }

      logger.error({ err: error, issues: error.issues }, '包加载失败')
      throw error
    })

    const built = await compose({ settings, capset, store: opened, logger, ...(deps.scheduler === undefined ? {} : { scheduler: deps.scheduler }) })
    started = built
    app = built.app

    const listen: ListenFn = deps.listen ?? ((server, options) => server.listen(options))
    const address = await listen(built.app, { port: settings.port, host: settings.host })

    // 用注入的 logger（而不是 `app.log`）：启动行是「这次启动发生了什么」，
    // 与请求无关；走注入 logger 才能被测试与运维的同一个采集口看到。
    const location = databaseLocation(settings.databasePath)
    logger.info(
      {
        address,
        identityMode: settings.identityMode,
        capset: `${capset.manifest.name}@${capset.manifest.version}`,
        tools: built.registry.names().length,
        // 绝对路径 + 原样配置值 + cwd：相对路径那条日志等于没说（同一台机器上两条启动命令就是两个库）。
        databasePath: location.absolute,
        configuredDatabasePath: location.configured,
        cwd: location.cwd,
        host: settings.host,
      },
      'lodestar-server listening'
    )

    let shuttingDown = false
    const close = async (): Promise<void> => {
      if (shuttingDown) return
      shuttingDown = true

      // 三件事必须都试一遍：`app.close()` 抛错时如果直接往外抛，hub 还在跑任务、库句柄还开着，
      // 而 `shuttingDown` 已置位，再调一次会直接 return——等于永远关不掉（Windows 上表现为 db 文件 EPERM）。
      // 只保留第一个错误往外抛：后续失败的「关闭也失败了」不该盖掉真正的起因。
      let failure: unknown
      // 先停周期对账：库马上要关，定时器再 tick 一次只会拿到已关闭的句柄。
      // `stop()` 幂等且不等待在飞的一轮（那一轮会自己失败并被丢弃），所以可以放在最前面。
      try {
        built.reconcileLoop.stop()
      } catch (error) {
        failure = error
      }
      try {
        await built.app.close()
      } catch (error) {
        failure = error
      }
      try {
        await built.hub.shutdown()
      } catch (error) {
        failure ??= error
      }
      try {
        opened.close()
      } catch (error) {
        failure ??= error
      }
      if (failure !== undefined) throw failure
    }

    if (deps.signals !== false) {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => {
          logger.info({ signal }, 'lodestar-server shutting down')
          void close()
        })
      }
    }

    return { composed: built, address, close }
  } catch (error) {
    // 半成品回收：`compose` / `listen` 抛错时，已建的库与已 listen 的 app 必须关掉，
    // 否则 Windows 上会留下锁住的 db 句柄（测试里见过 EBUSY）。
    // 回收失败只吞掉——原始错误才是要报出去的那条，不能被「关闭也失败了」盖掉。
    // 周期对账必须先停：`compose` 已经起来了但 listen 失败时，定时器还在这条库上 tick。
    try {
      started?.reconcileLoop.stop()
    } catch {
      // 停不掉的定时器没有补救动作，原始错误优先。
    }
    if (app !== undefined) await app.close().catch(() => {})
    await releaseQuietly(store)
    throw error
  }
}

/** 尽力关掉已开的库：失败不抛，调用方正在往外抛原始错误。 */
async function releaseQuietly(store: SqliteRunStore | undefined): Promise<void> {
  if (store === undefined) return
  try {
    store.close()
  } catch {
    // 库句柄已经坏了（例如构造中途失败）：没有可补救的动作，也不该覆盖原始错误。
  }
}

export interface StartupFailureDeps {
  /** 启动失败的输出通道。默认 fd 2：只收 stderr 的部署也必须看得见。 */
  readonly destination?: Writable
  /** 退出函数；测试注入以免真的结束进程。 */
  readonly exit?: (code: number) => never
}

/**
 * 启动失败的出口：进程退出码只有 1 与 0，文案里必须点名是哪个变量。
 *
 * 走 stderr（fd 2）而不是默认 stdout：`logger.error` 的级别不会改变流向，
 * 而启动失败属于错误路径，不该依赖读者知道去哪个流里找。
 * `EnvError` 只打一行（字段 + 文案），不打堆栈——配置错没有堆栈可看。
 */
export function reportStartupFailure(error: unknown, deps: StartupFailureDeps = {}): never {
  const logger = createLogger({ level: 'error', destination: deps.destination ?? process.stderr })
  if (error instanceof EnvError) logger.error(error.fields ?? {}, error.message)
  // 库被占用不是配置错，但同样是「启动就该失败」：文案要直接出现在 stderr 首行，不能埋进 err 对象里。
  else if (error instanceof DatabaseLockedError) logger.error({ lockPath: error.lockPath, pid: error.pid, holder: error.holder }, error.message)
  else logger.error({ err: error }, '启动失败')

  const exit: (code: number) => never = deps.exit ?? ((code: number) => process.exit(code))
  exit(1)
}
