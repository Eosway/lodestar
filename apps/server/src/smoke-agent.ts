import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { MemoryAuditSink, ToolRegistry, createAgent, createFetchTransport, type RuntimeContext } from '@eosway/lodestar-runtime'

import { optionalNumber, required } from './env.js'
import { createModelService } from './model.js'

const manifest = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
  description: '按泵站与状态查询报警记录，返回总数与明细。',
  domain: 'alarm',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['alarm:read'],
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      station: { type: 'string', description: '泵站名称，例如「一号泵站」' },
      state: { type: 'string', enum: ['unprocessed', 'processed'], description: '报警状态' },
    },
    required: ['station'],
  },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { level: 'basic' },
} as unknown as ToolManifest

const binding: Binding = {
  tool: 'alarm.query',
  request: {
    type: 'http',
    method: 'GET',
    path: '/api/alert/data/list',
    query: { station: '$.station', state: '$.state' },
  },
}

const backend = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')

  if (url.pathname !== '/api/alert/data/list') {
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ code: 404 }))
    return
  }

  const state = url.searchParams.get('state') ?? 'unprocessed'
  const items =
    state === 'unprocessed'
      ? [
          { alarmId: 'A001', station: '一号泵站', state: 'unprocessed' },
          { alarmId: 'A002', station: '一号泵站', state: 'unprocessed' },
          { alarmId: 'A003', station: '二号泵站', state: 'unprocessed' },
        ]
      : []

  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ code: 0, data: { total: items.length, query: Object.fromEntries(url.searchParams), items } }))
})

backend.listen(0, '127.0.0.1')
await once(backend, 'listening')
const port = (backend.address() as AddressInfo).port
console.log(`假后端：http://127.0.0.1:${port}`)

const service = createModelService({
  baseUrl: required('MODEL_BASE_URL'),
  apiKey: required('MODEL_API_KEY'),
  modelId: required('MODEL_ID'),
  reasoning: process.env.MODEL_REASONING === 'true',
  contextWindow: optionalNumber('MODEL_CONTEXT_WINDOW'),
  maxTokens: optionalNumber('MODEL_MAX_TOKENS'),
})

const audit = new MemoryAuditSink()
const registry = new ToolRegistry().register({ manifest, binding })

const ctx: RuntimeContext = {
  registry,
  transport: createFetchTransport({ baseUrl: `http://127.0.0.1:${port}`, token: () => 'demo-token' }),
  audit,
  actor: { id: 'u1', permissions: ['alarm:read'] },
  task: { id: 'task-1', status: 'Running', granularity: 'C2' },
}

const agent = createAgent({
  streamFn: service.streamFn,
  model: service.model,
  systemPrompt: '你是航标，一个受治理的业务执行助手。需要业务数据时必须调用工具，不要编造数字。',
  ctx,
})

agent.subscribe((event) => {
  switch (event.type) {
    case 'tool_execution_start':
      console.log(`\n[tool] ${event.toolName}(${JSON.stringify(event.args)})`)
      break
    case 'tool_execution_end':
      console.log(`[tool] ${event.toolName} → ${event.isError ? 'error' : 'ok'}`)
      break
    case 'message_update':
      if (event.assistantMessageEvent.type === 'text_delta') process.stdout.write(event.assistantMessageEvent.delta)
      break
  }
})

const prompt = process.env.MODEL_PROMPT ?? '查一下一号泵站今天有多少条未处理报警，用一句话回答。'
console.log(`提问：${prompt}\n---`)

await agent.prompt(prompt)

console.log('\n---')
console.log(`审计条数：${audit.all().length}`)
for (const event of audit.all()) {
  console.log(`  ${event.tool}  ${event.ok ? 'ok' : event.code}  ${event.elapsedMs}ms  hash=${event.inputHash}`)
}

backend.close()
