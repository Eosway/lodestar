import { MemoryAuditSink, CapsetLoadError, createFetchTransport, loadCapset } from '@eosway/lodestar-runtime'

import { createAgentRunner } from './agent-runner.js'
import { optionalNumber, required } from './env.js'
import { createHttpServer } from './http.js'
import { createModelService } from './model.js'
import { RunHub } from './run-hub.js'
import { loadSchemas } from './schemas.js'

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

const permissions = (process.env.ACTOR_PERMISSIONS ?? 'alarm:read').split(',').map((item) => item.trim())

const run = createAgentRunner({
  registry: capset.registry,
  transport: createFetchTransport({ baseUrl: required('BACKEND_BASE_URL'), token: () => process.env.BACKEND_TOKEN }),
  audit: new MemoryAuditSink(),
  actor: { id: process.env.ACTOR_ID ?? 'dev-user', permissions },
  task: { status: 'Running', granularity: 'C2' },
  model: service.model,
  streamFn: service.streamFn,
  systemPrompt: '你是航标，一个受治理的业务执行助手。需要业务数据时必须调用工具，不要编造数字。',
})

const hub = new RunHub()
const port = Number(process.env.PORT ?? 8080)

createHttpServer({ hub, createTask: run }).listen(port, () => {
  console.log(`lodestar-server listening on http://127.0.0.1:${port}`)
  console.log(`capset: ${capset.manifest.name}@${capset.manifest.version}，已注册 ${capset.registry.names().length} 个工具`)
})
