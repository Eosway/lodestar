import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { MemoryAuditSink, ToolRegistry, createAgent, createFetchTransport, type RuntimeContext } from '@eosway/lodestar-runtime'

import { optionalPositiveInteger, required } from '../env/index.js'
import { createModelService } from '../model.js'
import { demoTool } from './demo-tool.js'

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
  contextWindow: optionalPositiveInteger('MODEL_CONTEXT_WINDOW'),
  maxTokens: optionalPositiveInteger('MODEL_MAX_TOKENS'),
})

const audit = new MemoryAuditSink()
// 手工注册的注册项没有编译过的 `validateOutput`：按约定「缺省即不校验」，这里是有意的（冒烟只跑 demo 工具，
// 它的 outputSchema 是 `{}`，校验也不会拦任何东西）。契约检查走 `compileCapset` 那条装载路径。
const registry = new ToolRegistry().register(demoTool)

const ctx: RuntimeContext = {
  registry,
  transport: createFetchTransport({ baseUrl: `http://127.0.0.1:${port}`, authorization: () => 'Bearer demo-token' }),
  audit,
  actor: { id: 'u1', permissions: ['alarm:read'] },
  task: { id: 'task-1', status: 'Running', granularity: 'C2' },
}

const agent = createAgent({
  streamFn: service.streamFn,
  model: service.model,
  ctx,
  initialItems: [
    {
      id: 'sys_smoke',
      conversation_id: 'smoke',
      run_id: null,
      seq: 0,
      type: 'system',
      role: null,
      call_id: null,
      payload: { content: '你是航标，一个受治理的业务执行助手。需要业务数据时必须调用工具，不要编造数字。' },
      created_at: 0,
      completed_at: null,
      approval_status: null,
      approval_expires_at: null,
      approval_decided_at: null,
      approval_decided_by: null,
    },
  ],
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
