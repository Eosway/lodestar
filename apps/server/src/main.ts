import {
  CapsetLoadError,
  confirmationExpiry,
  confirmationSecretProblem,
  createFetchTransport,
  normalizeConfirmationSecret,
  redact,
  signConfirmation,
} from '@eosway/lodestar-runtime'
import { loadCapset } from '@eosway/lodestar-runtime/node'
import { isWriteKind } from '@eosway/lodestar-spec'
import { pino } from 'pino'

import { createAgentRunner, renderSummary } from './agent-runner.js'
import { optionalNumber, required } from './env.js'
import { createHttpServer } from './http.js'
import { createDevIdentityResolver, createHeaderIdentityResolver } from './identity.js'
import { createModelService } from './model.js'
import { parseScopePolicy, scopeLog } from './scope-policy.js'
import { RunHub } from './run-hub.js'
import { loadSchemas } from './schemas.js'
import { RunStoreAuditSink } from './store-audit.js'
import { SqliteRunStore } from './store/index.js'

const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: ['req.headers.authorization', 'authorization', '*.token', '*.accessToken', '*.authorization'],
    censor: '[redacted]',
  },
})

const backendBaseUrl = required('BACKEND_BASE_URL')
const databasePath = process.env.LODESTAR_DB_PATH ?? '.data/lodestar.db'
const store = new SqliteRunStore(databasePath)

const service = createModelService({
  baseUrl: required('MODEL_BASE_URL'),
  apiKey: required('MODEL_API_KEY'),
  modelId: required('MODEL_ID'),
  reasoning: process.env.MODEL_REASONING === 'true',
  contextWindow: optionalNumber('MODEL_CONTEXT_WINDOW'),
  maxTokens: optionalNumber('MODEL_MAX_TOKENS'),
})

const scopePolicy = parseScopePolicy(process.env.LODESTAR_SCOPE_POLICY)
if (scopePolicy === undefined) {
  logger.error({ policy: process.env.LODESTAR_SCOPE_POLICY }, 'LODESTAR_SCOPE_POLICY 只能是 require 或 off')
  process.exit(1)
}

const capset = await loadCapset({ dir: required('CAPSET_DIR'), schemas: loadSchemas(), dataScopePolicy: scopePolicy }).catch((error: unknown) => {
  if (!(error instanceof CapsetLoadError)) throw error

  // 装载失败也要先把范围盘点打出来：require 拦下的正是「哪些端点没表态」，
  // 只留一句「共 N 处问题」等于让人去翻文件。
  if (error.dataScopes !== undefined) {
    const entry = scopeLog(error.dataScopes)
    logger[entry.level](entry.fields, entry.message)
  }

  logger.error({ err: error, issues: error.issues }, '包加载失败')
  process.exit(1)
})

// 只在启动边界归一化一次：空串（compose 引用未定义变量就是空串）与纯空白等同「未配置」，
// 否则会用空密钥签、用空密钥验——空密钥等于公开密钥，模型可以自己铸牌（decision 44）。
const confirmationSecret = normalizeConfirmationSecret(process.env.LODESTAR_CONFIRMATION_SECRET)
const secretProblem = confirmationSecretProblem(confirmationSecret)

const writeTools = capset.registry.values().filter((tool) => isWriteKind(tool.manifest.kind))
if (writeTools.length > 0) {
  // 验签已就绪，铸牌未接入：目前没有任何入口能产出可信令牌，所以写工具调用必然停在
  // CONFIRMATION_REQUIRED（无令牌）或 CONFIRMATION_INVALID（有令牌但验不过/缺密钥）。
  logger.warn(
    {
      dimension: 'confirmation',
      tools: writeTools.map((tool) => tool.manifest.name),
      secret: secretProblem === undefined ? 'configured' : 'missing-or-invalid',
      secretProblem,
    },
    '确认令牌验签已就绪，铸牌尚未接入：写工具调用拿不到可信令牌，会被闸门拦下'
  )
} else if (secretProblem !== undefined) {
  logger.info({ dimension: 'confirmation', secretProblem }, '当前 capset 没有写工具，确认令牌验签未被使用')
}

for (const diagnostic of capset.diagnostics) {
  logger.warn({ kind: diagnostic.kind, source: diagnostic.source, tool: diagnostic.tool, reason: diagnostic.reason }, 'capset diagnostic')
}

if (capset.kind === 'index') {
  logger.info(
    { capset: `${capset.manifest.name}@${capset.manifest.version}`, members: capset.members.length, tools: capset.registry.names().length },
    'capset composed'
  )
  for (const member of capset.members) {
    logger.info({ dir: member.dir, member: `${member.manifest.name}@${member.manifest.version}`, tools: member.toolCount }, 'capset member loaded')
  }
}

const identityMode = process.env.IDENTITY_MODE ?? 'header'
if (identityMode !== 'header' && identityMode !== 'dev') {
  logger.error({ identityMode }, 'IDENTITY_MODE 只能是 header 或 dev')
  process.exit(1)
}
if (identityMode === 'dev' && process.env.NODE_ENV === 'production') {
  logger.error('生产环境禁止使用 IDENTITY_MODE=dev')
  process.exit(1)
}

const host = process.env.HOST ?? '127.0.0.1'
if (identityMode === 'header' && !['127.0.0.1', 'localhost', '::1'].includes(host) && process.env.TRUSTED_GATEWAY !== 'true') {
  logger.error({ host }, 'header 身份模式绑定非回环地址必须显式设置 TRUSTED_GATEWAY=true')
  process.exit(1)
}

const identity =
  identityMode === 'dev'
    ? createDevIdentityResolver({
        id: process.env.ACTOR_ID ?? 'dev-user',
        name: process.env.ACTOR_NAME,
        permissions: (process.env.ACTOR_PERMISSIONS ?? 'alarm:read').split(',').map((item) => item.trim()),
        authorization: process.env.BACKEND_AUTHORIZATION,
      })
    : createHeaderIdentityResolver()

const hub = new RunHub({
  store,
  logger,
  // 铸牌与会话记账分开放：Hub 知道「谁在等」，runtime 知道「令牌长什么样」。
  confirmations:
    confirmationSecret === undefined
      ? undefined
      : {
          // confirmationExpiry 与验签侧共用一套分钟口径：手写 floor(now/60_000)+ttl 会在分钟末尾少给一整分钟。
          mint: (binding, ttlMinutes) => signConfirmation({ ...binding, exp: confirmationExpiry(Date.now(), ttlMinutes) }, confirmationSecret),
          redactArgs: (args) => redact(args).value,
          // 模板由 capset 给、渲染在这里：Hub 只拿到一句现成的话，不关心模板语法。
          // 传进去的入参已经是脱敏后的，模板里写 `{{token}}` 也不会漏原文。
          summarize: (input) => renderSummary(capset.registry.get(input.tool)?.manifest.confirmation?.summaryTemplate, input.argsRedacted),
        },
})
await hub.reconcile()

const scopeEntry = scopeLog(capset.dataScopes)
logger[scopeEntry.level](scopeEntry.fields, scopeEntry.message)

const run = createAgentRunner({
  registry: capset.registry,
  createTransport: (identity) => createFetchTransport({ baseUrl: backendBaseUrl, authorization: () => identity.authorization }),
  audit: new RunStoreAuditSink(store),
  task: { status: 'Running', granularity: 'C2' },
  model: service.model,
  streamFn: service.streamFn,
  systemPrompt: '你是航标，一个受治理的业务执行助手。需要业务数据时必须调用工具，不要编造数字。',
  maxToolCalls: optionalNumber('LODESTAR_MAX_TOOL_CALLS') ?? 8,
  confirmationSecret,
  // 同一把密钥既用来验也用来铸：铸牌在 Hub、验签在 runtime，口径由 `signConfirmation` 统一。
  confirmations: confirmationSecret === undefined ? undefined : hub,
  readStatus: (runId) => hub.status(runId),
  logger,
})
const port = Number(process.env.PORT ?? 8080)

const app = createHttpServer({ hub, identity, createTask: run, logger, runTimeoutMs: optionalNumber('LODESTAR_RUN_TIMEOUT_MS') ?? 60000 })
const address = await app.listen({ port, host })
app.log.info(
  {
    address,
    identityMode,
    capset: `${capset.manifest.name}@${capset.manifest.version}`,
    tools: capset.registry.names().length,
    databasePath,
    host,
  },
  'lodestar-server listening'
)

let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  logger.info({ signal }, 'lodestar-server shutting down')
  await app.close()
  await hub.shutdown()
  store.close()
}

process.once('SIGINT', () => void shutdown('SIGINT'))
process.once('SIGTERM', () => void shutdown('SIGTERM'))
