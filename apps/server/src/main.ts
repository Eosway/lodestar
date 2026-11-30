import { MemoryAuditSink, CapsetLoadError, createFetchTransport } from '@eosway/lodestar-runtime'
import { loadCapset } from '@eosway/lodestar-runtime/node'

import { createAgentRunner } from './agent-runner.js'
import { optionalNumber, required } from './env.js'
import { createHttpServer } from './http.js'
import { createDevIdentityResolver, createHeaderIdentityResolver } from './identity.js'
import { createModelService } from './model.js'
import { RunHub } from './run-hub.js'
import { loadSchemas } from './schemas.js'

const backendBaseUrl = required('BACKEND_BASE_URL')

const service = createModelService({
  baseUrl: required('MODEL_BASE_URL'),
  apiKey: required('MODEL_API_KEY'),
  modelId: required('MODEL_ID'),
  reasoning: process.env.MODEL_REASONING === 'true',
  contextWindow: optionalNumber('MODEL_CONTEXT_WINDOW'),
  maxTokens: optionalNumber('MODEL_MAX_TOKENS'),
})

const capset = await loadCapset({ dir: required('CAPSET_DIR'), schemas: loadSchemas() }).catch((error: unknown) => {
  if (!(error instanceof CapsetLoadError)) throw error

  console.error(`包加载失败：${error.message}`)
  for (const issue of error.issues) console.error(`  ${issue.file}${issue.path} ${issue.message}`)
  process.exit(1)
})

for (const diagnostic of capset.diagnostics) {
  console.warn(`[capset] ${diagnostic.kind}: ${diagnostic.tool}（${diagnostic.reason}）`)
}

const identityMode = process.env.IDENTITY_MODE ?? 'header'
if (identityMode !== 'header' && identityMode !== 'dev') {
  console.error(`IDENTITY_MODE 只能是 header 或 dev：${identityMode}`)
  process.exit(1)
}
if (identityMode === 'dev' && process.env.NODE_ENV === 'production') {
  console.error('生产环境禁止使用 IDENTITY_MODE=dev')
  process.exit(1)
}

const identity =
  identityMode === 'dev'
    ? createDevIdentityResolver({
        id: process.env.ACTOR_ID ?? 'dev-user',
        name: process.env.ACTOR_NAME,
        permissions: (process.env.ACTOR_PERMISSIONS ?? 'alarm:read').split(',').map((item) => item.trim()),
        accessToken: process.env.BACKEND_TOKEN,
      })
    : createHeaderIdentityResolver()

const run = createAgentRunner({
  registry: capset.registry,
  createTransport: (identity) => createFetchTransport({ baseUrl: backendBaseUrl, token: () => identity.accessToken }),
  audit: new MemoryAuditSink(),
  task: { status: 'Running', granularity: 'C2' },
  model: service.model,
  streamFn: service.streamFn,
  systemPrompt: '你是航标，一个受治理的业务执行助手。需要业务数据时必须调用工具，不要编造数字。',
})

const hub = new RunHub()
const port = Number(process.env.PORT ?? 8080)

createHttpServer({ hub, identity, createTask: run }).listen(port, () => {
  console.log(`lodestar-server listening on http://127.0.0.1:${port}`)
  console.log(`identity: ${identityMode}`)
  console.log(`capset: ${capset.manifest.name}@${capset.manifest.version}，已注册 ${capset.registry.names().length} 个工具`)
})
