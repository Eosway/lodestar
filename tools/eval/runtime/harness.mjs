/**
 * 离线 L1/L2 eval harness（P1-c）。
 *
 * 只在 127.0.0.1 随机端口上启动：脚本化 OpenAI Responses 端点、状态化业务 stub、
 * 真实 governed server（经 D2 adapter 的 startEvalRuntime：路由/状态机/真实 Prompt/schema）与临时 v3 SQLite。
 * 不读取隐式环境脚本或 process.env，不访问外网，不连接真实模型/业务后端，不写正式 evidence。
 */

import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isRegisteredProtocolError, loadEvalCapset, startEvalRuntime } from '../adapters/d2-runtime.mjs'
import { findSafeLoopbackPort, isFetchBlockedPort, listenLoopbackHttpServer } from './loopback.mjs'
import { createStatefulStub } from './stub-v2.mjs'
import { isAcceptedHttpReply } from '../domain/http-reply.mjs'
import { judgeV2 } from '../domain/judge.mjs'
import {
  cloneValuesWithMaskedPlaceholders,
  countRawSecretOccurrences,
  createTrustedModelContextAudit,
  deriveMaskedSecretCanaries,
  getModelContextMaskedFields,
} from '../domain/model-context.mjs'
import {
  EVIDENCE_V2_SCHEMA_VERSION,
  computeCapsetDigest,
  computePromptDigestFromRequest,
  computeRuntimeDigest,
  createEvidenceRunWriter,
  sanitizeEvidenceValue,
  sanitizeModelRequestEvidence,
} from '../evidence/evidence-v2.mjs'

export const HARNESS_SCHEMA_VERSION = 1
export const DEFAULT_EVAL_CLOCK = '2026-12-20T02:00:00.000Z'
export const DEFAULT_MODEL_ID = 'eval-scripted'
export const EVAL_CAPSET_FIXTURE_ID = 'eval-harness-device'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(MODULE_DIR, '../../..')
export const DEFAULT_HARNESS_CAPSET_DIR = resolve(MODULE_DIR, '../selftest/fixtures/eval-harness-capset')

const ACTOR_ID = 'eval-actor'
const ACTOR_NAME = 'Eval Actor'
const DEFAULT_CONFIRMATION_SECRET = 'eval-local-confirmation-secret'
const DEFAULT_BACKEND_TOKEN = 'eval-local-backend-token'
const DEFAULT_MODEL_API_KEY = 'eval-local-model-key'

const SETTLED_RUN_STATUSES = new Set(['waiting', 'completed', 'failed', 'cancelled'])

function clone(value) {
  return value === undefined ? undefined : structuredClone(value)
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Canonicalize only exact proxy-received secret-body matches against the raw values submitted in this scenario. */
export function canonicalizeVerifiedSecretBody(body, maskedFields, submittedSecrets) {
  if (!isPlainObject(body) || !Array.isArray(maskedFields) || maskedFields.length === 0) return body
  const out = clone(body)
  for (const field of maskedFields) {
    if (typeof field !== 'string' || field.includes('.')) continue
    if (!Object.prototype.hasOwnProperty.call(out, field)) continue
    const actual = out[field]
    const expected = submittedSecrets.get(field)
    if (typeof actual === 'string' && actual !== '***' && expected !== undefined && expected.has(actual)) out[field] = '***'
    else out[field] = '[SECRET_UNVERIFIED]'
  }
  return out
}

function sanitizeUsage(usage) {
  const input = usage && Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0
  const output = usage && Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: usage && Number.isFinite(usage.total_tokens) ? usage.total_tokens : input + output,
    input_tokens_details: { cached_tokens: usage?.input_tokens_details?.cached_tokens ?? 0 },
    output_tokens_details: { reasoning_tokens: usage?.output_tokens_details?.reasoning_tokens ?? 0 },
  }
}

/**
 * 脚本化 OpenAI-compatible 模型端点。pi-ai 的 openai provider 实际调用 `/v1/responses`，
 * 因此这里返回 Responses SSE；脚本按模型请求顺序逐个消费，耗尽时显式 500。
 */
export function createScriptedModelEndpoint(script = [], options = {}) {
  const queue = Array.isArray(script) ? [...script] : []
  const requests = []
  const exchanges = []
  const secrets = Array.isArray(options.secrets) ? options.secrets : []
  let seq = 0
  let exhausted = 0

  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      body = raw
    }
    const recordSeq = seq++
    requests.push({ seq: recordSeq, method: request.method, path: request.url, body })
    if (typeof options.onRawRequest === 'function') {
      try {
        options.onRawRequest({ seq: recordSeq, body, rawBody: raw })
      } catch {
        if (typeof options.onRawRequestError === 'function') options.onRawRequestError(recordSeq)
      }
    }
    const evidenceRequest = sanitizeModelRequestEvidence(body, { secrets })

    if (request.method !== 'POST' || !String(request.url).startsWith('/v1/responses')) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: `scripted model: unsupported route ${request.method} ${request.url}` } }))
      exchanges.push({ seq: recordSeq, request: evidenceRequest, response: { error: 'unsupported_route' } })
      return
    }

    const entry = queue.shift()
    let next = entry
    if (typeof entry === 'function') {
      try {
        next = await entry({ seq: recordSeq, body })
      } catch {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'scripted gateway: dynamic script failed', type: 'script_error' } }))
        exchanges.push({ seq: recordSeq, request: evidenceRequest, response: { error: 'script_callback_failed' } })
        return
      }
    }
    if (!next || typeof next !== 'object') {
      exhausted += 1
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'scripted gateway: response script exhausted', type: 'script_error' } }))
      exchanges.push({ seq: recordSeq, request: evidenceRequest, response: { error: 'script_exhausted' } })
      return
    }

    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const responseId = `resp_${recordSeq}`
    let sequenceNumber = 0
    const send = (event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    send({ type: 'response.created', sequence_number: sequenceNumber, response: { id: responseId, object: 'response', status: 'in_progress', output: [] } })
    const output = []
    const toolCalls = Array.isArray(next.toolCalls) ? next.toolCalls : []
    for (let index = 0; index < toolCalls.length; index += 1) {
      const call = toolCalls[index]
      const itemId = `fc_${recordSeq}_${index}`
      const callId = call.id ?? `call_${recordSeq}_${index}`
      const args = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {})
      const item = { id: itemId, type: 'function_call', call_id: callId, name: call.name, arguments: '', status: 'in_progress' }
      send({ type: 'response.output_item.added', sequence_number: ++sequenceNumber, output_index: output.length, item })
      send({ type: 'response.function_call_arguments.delta', sequence_number: ++sequenceNumber, item_id: itemId, output_index: output.length, delta: args })
      const doneItem = { ...item, arguments: args, status: 'completed' }
      send({ type: 'response.output_item.done', sequence_number: ++sequenceNumber, output_index: output.length, item: doneItem })
      output.push(doneItem)
    }
    const text = next.text ?? (toolCalls.length === 0 ? 'done' : '')
    if (text.length > 0) {
      const itemId = `msg_${recordSeq}`
      const start = { id: itemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] }
      send({ type: 'response.output_item.added', sequence_number: ++sequenceNumber, output_index: output.length, item: start })
      send({
        type: 'response.output_text.delta',
        sequence_number: ++sequenceNumber,
        item_id: itemId,
        output_index: output.length,
        content_index: 0,
        delta: text,
      })
      const doneItem = { id: itemId, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
      send({ type: 'response.output_item.done', sequence_number: ++sequenceNumber, output_index: output.length, item: doneItem })
      output.push(doneItem)
    }
    const usage = sanitizeUsage(next.usage)
    send({
      type: 'response.completed',
      sequence_number: sequenceNumber + 1,
      response: { id: responseId, object: 'response', status: 'completed', output, usage },
    })
    response.write('data: [DONE]\n\n')
    response.end()

    const visibleToolCalls = toolCalls.map((call, index) => ({
      id: call.id ?? `call_${recordSeq}_${index}`,
      name: call.name,
      arguments: clone(call.arguments ?? {}),
    }))
    const evidenceResponse = sanitizeEvidenceValue(
      { content: text, tool_calls: visibleToolCalls, finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop', usage },
      { secrets }
    )
    exchanges.push({ seq: recordSeq, request: evidenceRequest, response: evidenceResponse })
  })

  return {
    script: queue,
    requests,
    exchanges,
    get exhausted() {
      return exhausted
    },
    async start() {
      await listenLoopbackHttpServer(server)
      return this
    },
    get port() {
      const address = server.address()
      return address && typeof address === 'object' ? address.port : undefined
    },
    get baseUrl() {
      return `http://127.0.0.1:${this.port}/v1`
    },
    async close() {
      await new Promise((resolveClose) => server.close(resolveClose))
      server.closeAllConnections?.()
    },
  }
}

/** 评测自测用的最小业务 fixture v2（状态化 device 资源）。 */
export function createDefaultDeviceFixture(options = {}) {
  const now = options.now ?? DEFAULT_EVAL_CLOCK
  return {
    schemaVersion: 2,
    fixtureId: EVAL_CAPSET_FIXTURE_ID,
    clock: { now },
    resources: {
      devices: [{ id: 1001, sn: 'SN-1', type: 2, state: 0, description: '既有设备', createdAt: now }],
    },
    routes: [
      {
        id: 'device.list',
        operation: 'query',
        method: 'GET',
        path: '/device',
        resource: 'devices',
        filter: {
          sn: { field: 'sn', type: 'string' },
          state: { field: 'state', type: 'integer' },
          type: { field: 'type', type: 'integer' },
          description: { field: 'description', type: 'string' },
        },
        pagination: { pageParam: 'current', sizeParam: 'pageSize', defaultPage: 1, defaultSize: 10, maxSize: 200 },
        response: {
          status: 200,
          body: {
            error: 0,
            result: {
              list: { $items: true },
              pagination: { current: { $page: true }, pageSize: { $pageSize: true }, total: { $total: true } },
            },
          },
        },
      },
      {
        id: 'device.add',
        operation: 'insert',
        method: 'POST',
        path: '/device/add',
        resource: 'devices',
        record: {
          id: { generate: 'increment', start: 1002 },
          sn: { from: 'body', name: 'sn', type: 'string' },
          type: { from: 'body', name: 'type', type: 'integer' },
          state: { from: 'body', name: 'state', type: 'integer' },
          description: { from: 'body', name: 'description', type: 'string' },
          createdAt: { from: 'clock' },
        },
        unique: ['id', 'sn'],
        response: { status: 200, body: { error: 0, msg: 'ok' } },
      },
    ],
  }
}

function loadSchemaJson(relativePath) {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, relativePath), 'utf8'))
}

function loadRealSchemas() {
  return {
    capset: loadSchemaJson('packages/lodestar-spec/dist/schemas/capset.schema.json'),
    tool: loadSchemaJson('packages/lodestar-spec/dist/schemas/tool.schema.json'),
    binding: loadSchemaJson('packages/lodestar-spec/dist/schemas/binding.schema.json'),
  }
}

export function buildActorHeaders(backendToken = DEFAULT_BACKEND_TOKEN) {
  return {
    'content-type': 'application/json',
    'x-lodestar-user': `v1;id=${ACTOR_ID};u=${encodeURIComponent(ACTOR_NAME)}`,
    authorization: `Bearer ${backendToken}`,
  }
}

function requestPathWithQuery(path, query) {
  if (!isPlainObject(query)) return path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) for (const item of value) params.append(key, String(item))
    else params.append(key, String(value))
  }
  const text = params.toString()
  return text.length > 0 ? `${path}?${text}` : path
}

async function createFetchSafeStatefulStub(fixtureDocument) {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = createStatefulStub(fixtureDocument)
    try {
      await candidate.ready
      const port = Number(new URL(candidate.url).port)
      if (!isFetchBlockedPort(port)) return candidate
    } catch (error) {
      await candidate.close()
      throw error
    }
    await candidate.close()
  }
  throw new Error('could not bind fixture stub on a loopback port outside the WHATWG fetch blocked-port list')
}

/**
 * 启动离线回环栈。所有端口随机绑定 127.0.0.1；不读 process.env。
 */
export async function createOfflineStack(scenario = {}) {
  const capsetDir = scenario.capsetDir ?? DEFAULT_HARNESS_CAPSET_DIR
  const fixtureDocument = scenario.fixtureDocument ?? createDefaultDeviceFixture({ now: scenario.clockNow })
  const clockNow = scenario.clockNow ?? fixtureDocument.clock?.now ?? DEFAULT_EVAL_CLOCK
  const confirmationSecret = scenario.confirmationSecret ?? DEFAULT_CONFIRMATION_SECRET
  const backendToken = scenario.backendToken ?? DEFAULT_BACKEND_TOKEN
  const liveModel = isPlainObject(scenario.liveModel) ? scenario.liveModel : null
  const externalGateway = liveModel?.gateway
  if (liveModel && (!externalGateway || typeof externalGateway.url !== 'string' || typeof externalGateway.exchanges !== 'function')) {
    throw new Error('liveModel requires a recording model gateway with url and exchanges()')
  }
  const modelApiKey = scenario.modelApiKey ?? liveModel?.apiKey ?? DEFAULT_MODEL_API_KEY
  const permissions = scenario.permissions ?? ['device:read', 'device:write']
  const modelContextRuntime = isPlainObject(scenario.modelContextRuntime) ? scenario.modelContextRuntime : null
  const gatewaysSecrets = [confirmationSecret, backendToken, modelApiKey, ...(scenario.evidenceSecrets ?? []), ...(modelContextRuntime?.secrets ?? [])]

  let stub
  let gateway
  let runtime
  let backendProxy
  let tmpDir

  async function closeBackendProxy() {
    try {
      if (backendProxy?.listening) {
        await new Promise((resolveClose, rejectClose) => {
          backendProxy.close((error) => (error ? rejectClose(error) : resolveClose()))
          backendProxy.closeAllConnections()
        })
      }
    } finally {
      await stub?.close()
    }
  }

  try {
    stub = await createFetchSafeStatefulStub(fixtureDocument)
    tmpDir = mkdtempSync(join(tmpdir(), 'lodestar-eval-harness-'))
    if (liveModel) {
      // The live recording gateway is owned by the caller (eval-l3-live) so it can
      // project exchanges after the stack has closed. Expose it through the same
      // read-only surface used by buildMeta/runOfflineScenario, but never close it here.
      gateway = {
        baseUrl: externalGateway.url,
        requests: [],
        exchanges: [],
        rawGateway: externalGateway,
        exhausted: 0,
        async close() {},
      }
    } else {
      gateway = await createScriptedModelEndpoint(scenario.script ?? [], {
        secrets: gatewaysSecrets,
        ...(modelContextRuntime?.onRawRequest ? { onRawRequest: modelContextRuntime.onRawRequest } : {}),
        ...(modelContextRuntime?.onRawRequestError ? { onRawRequestError: modelContextRuntime.onRawRequestError } : {}),
      }).start()
    }
    const capset = await loadEvalCapset({ dir: capsetDir, schemas: loadRealSchemas(), dataScopePolicy: 'off' })
    const dbPath = join(tmpDir, 'runtime.db')
    const outbound = []
    const ingress = []
    const transportFaults = (Array.isArray(scenario.transportFaults) ? scenario.transportFaults : []).map((fault) => ({
      ...fault,
      times: Number.isInteger(fault.times) ? fault.times : 1,
    }))
    let hitCursor = 0
    const submittedSecrets = new Map()
    let activeRunId
    let currentRunIdForTurn
    let sampleConversationId
    let conversationCreates = 0
    let runCreates = 0

    function matchStubHit(method, path, status) {
      const upper = String(method).toUpperCase()
      for (let index = hitCursor; index < stub.hits.length; index += 1) {
        const hit = stub.hits[index]
        if (hit.method === upper && hit.path === path && (status === undefined || hit.status === status)) {
          hitCursor = index + 1
          return hit
        }
      }
      return undefined
    }

    function takeTransportFault(request) {
      const method = String(request.method).toUpperCase()
      const fault = transportFaults.find(
        (item) => item.times > 0 && String(item.match?.method ?? '').toUpperCase() === method && item.match?.path === request.path
      )
      if (!fault) return undefined
      fault.times -= 1
      return fault
    }

    backendProxy = createServer(async (incoming, response) => {
      const method = String(incoming.method ?? 'GET').toUpperCase()
      let resolvedPath
      try {
        const url = new URL(incoming.url ?? '/', stub.url)
        resolvedPath = url.pathname + url.search
        const chunks = []
        for await (const chunk of incoming) chunks.push(chunk)
        const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined
        let parsedBody
        if (body !== undefined && incoming.headers['content-type']?.startsWith('application/json')) {
          try {
            parsedBody = JSON.parse(body.toString('utf8'))
          } catch {
            // Keep malformed bodies forwarded; observation simply omits body.
          }
        }
        const query = Object.fromEntries(url.searchParams)
        const observedBody = canonicalizeVerifiedSecretBody(parsedBody, modelContextRuntime?.maskedFields, submittedSecrets)
        const ingressRecord = { method, target: resolvedPath, query: clone(query), status: 0, injected: false, forwarded: false }
        ingress.push(ingressRecord)
        const fault = takeTransportFault({ method, path: url.pathname })
        if (fault) {
          const status = fault.response?.status ?? 200
          ingressRecord.status = status
          ingressRecord.injected = true
          ingressRecord.forwarded = false
          outbound.push({
            method,
            path: resolvedPath,
            status,
            outcome: fault.outcome ?? 'business_error',
            forwarded: false,
            injected: true,
            query,
            ...(observedBody === undefined ? {} : { body: observedBody }),
          })
          response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(fault.response?.data ?? null))
          return
        }
        const hitsBefore = stub.hits.length
        const headers = new Headers(incoming.headers)
        for (const header of ['connection', 'host', 'content-length', 'transfer-encoding']) headers.delete(header)
        const reply = await fetch(`${stub.url}${resolvedPath}`, { method, headers, body, redirect: 'manual' })
        const data = Buffer.from(await reply.arrayBuffer())
        const addedHits = stub.hits.slice(hitsBefore)
        const matchingHits = addedHits.filter((hit) => hit.method === method && hit.path === resolvedPath && hit.status === reply.status)
        const hit = matchingHits.length === 1 ? matchingHits[0] : undefined
        if (hit !== undefined) hitCursor = Math.max(hitCursor, stub.hits.indexOf(hit) + 1)
        ingressRecord.status = reply.status
        ingressRecord.injected = false
        ingressRecord.forwarded = true
        outbound.push({
          method,
          path: hit?.path ?? resolvedPath,
          status: reply.status,
          outcome: hit?.outcome,
          forwarded: true,
          injected: false,
          query,
          ...(observedBody === undefined ? {} : { body: observedBody }),
        })
        response.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') ?? 'application/json' }).end(data)
      } catch (error) {
        outbound.push({
          method,
          path: resolvedPath,
          status: 0,
          outcome: 'internal_error',
          error: error instanceof Error ? error.name : 'BackendProxyError',
          forwarded: false,
          injected: false,
        })
        response.destroy()
      }
    })
    const backendAddress = await listenLoopbackHttpServer(backendProxy)
    const fixtureEpoch = Date.parse(clockNow)
    const startedAt = performance.now()
    runtime = await startEvalRuntime({
      capsetDir,
      databasePath: dbPath,
      backendBaseUrl: `http://127.0.0.1:${backendAddress.port}`,
      clock: { now: () => fixtureEpoch + Math.floor(performance.now() - startedAt) },
      model: {
        baseUrl: gateway.baseUrl,
        apiKey: modelApiKey,
        modelId: scenario.modelId ?? liveModel?.modelId ?? DEFAULT_MODEL_ID,
        reasoning: liveModel?.reasoning === true,
        contextWindow: liveModel?.contextWindow ?? 128000,
        maxTokens: liveModel?.maxTokens ?? 4096,
      },
      writeToolsMode: 'on',
      scopePolicy: 'off',
      approvalSweepMs: 60000,
      authorizeTool(toolName) {
        const tool = capset.registry.get(toolName)
        return tool !== undefined && (tool.manifest.permissions ?? []).every((permission) => permissions.includes(permission))
      },
      trustedScope: { subjectId: ACTOR_ID, domainId: 'default' },
      pickLoopbackPort: findSafeLoopbackPort,
      host: '127.0.0.1',
      port: 0,
    })
    const port = runtime.port
    if (!Number.isInteger(port) || port <= 0) throw new Error('in-process runtime returned an invalid loopback port')
    const base = `http://127.0.0.1:${port}`
    const actorHeaders = {
      ...buildActorHeaders(backendToken),
      ...(isPlainObject(scenario.extraActorHeaders) ? scenario.extraActorHeaders : {}),
    }

    async function http(method, path, body, extraHeaders = {}) {
      const headers = { ...actorHeaders, ...extraHeaders }
      const response = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const text = await response.text()
      let data
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
      if (response.ok && !isAcceptedHttpReply(response.status, data) && (response.status !== 200 || !isRegisteredProtocolError(data))) {
        throw new Error('Invalid Lodestar protocol error response')
      }
      return { status: response.status, body: data }
    }

    async function getRun(runId) {
      const reply = await http('GET', `/runs/${runId}`)
      const run = isPlainObject(reply.body) && isPlainObject(reply.body.run) ? reply.body.run : reply.body
      return { status: reply.status, body: reply.body, runStatus: run?.status }
    }

    async function getSnapshot(runId) {
      const reply = await http('GET', `/runs/${runId}/snapshot`)
      if (!isAcceptedHttpReply(reply.status, reply.body) || !isPlainObject(reply.body)) {
        throw new Error(`snapshot failed: HTTP ${reply.status}`)
      }
      return reply.body
    }

    async function waitForSettled(runId, timeoutMs = scenario.timeoutMs ?? 8000) {
      const deadline = Date.now() + timeoutMs
      let last
      while (Date.now() < deadline) {
        const current = await getRun(runId)
        last = current.runStatus
        if (SETTLED_RUN_STATUSES.has(current.runStatus)) return current
        await sleep(10)
      }
      throw new Error(`run ${runId} did not settle within ${timeoutMs}ms (last status: ${String(last)})`)
    }

    async function settleSnapshot(runId) {
      await waitForSettled(runId)
      return getSnapshot(runId)
    }

    async function getEntries(conversationId) {
      const reply = await http('GET', `/conversations/${conversationId}/entries?afterSeq=0&limit=200`)
      if (!isAcceptedHttpReply(reply.status, reply.body)) throw new Error(`entries failed: HTTP ${reply.status}`)
      return Array.isArray(reply.body?.entries) ? reply.body.entries : []
    }

    async function createRun(input, title, turnIndex) {
      if (sampleConversationId === undefined) {
        const conversation = await http('POST', '/conversations', { title })
        if (!isAcceptedHttpReply(conversation.status, conversation.body)) throw new Error(`create conversation failed: HTTP ${conversation.status}`)
        const createdConversationId = conversation.body?.conversationId
        if (typeof createdConversationId !== 'string' || createdConversationId.length === 0) {
          throw new Error('create conversation returned an invalid conversationId')
        }
        sampleConversationId = createdConversationId
        conversationCreates += 1
      }
      const conversationId = sampleConversationId
      const ordinal = Number.isInteger(turnIndex) && turnIndex >= 0 ? turnIndex : runCreates
      runCreates += 1
      const run = await http('POST', '/runs', { conversationId, input }, { 'idempotency-key': `eval-run-${conversationId}-turn-${ordinal}` })
      if (!isAcceptedHttpReply(run.status, run.body)) throw new Error(`create run failed: HTTP ${run.status} ${JSON.stringify(run.body)}`)
      const runId = run.body?.runId
      activeRunId = runId
      currentRunIdForTurn = runId
      return { conversationId, runId }
    }

    function beginTurn() {
      outbound.length = 0
      ingress.length = 0
      submittedSecrets.clear()
      activeRunId = undefined
      currentRunIdForTurn = undefined
    }

    function recordSubmittedInput(values) {
      const maskedFields = modelContextRuntime?.maskedFields
      if (!isPlainObject(values) || !Array.isArray(maskedFields)) return
      for (const field of maskedFields) {
        if (typeof field !== 'string' || field.includes('.')) continue
        const raw = values[field]
        if (typeof raw !== 'string' || raw.length === 0 || raw === '***') continue
        const known = submittedSecrets.get(field) ?? new Set()
        known.add(raw)
        submittedSecrets.set(field, known)
      }
    }

    async function sendInjectedOutbound(step) {
      const method = String(step.method ?? 'POST').toUpperCase()
      const path = step.path ?? '/device/add'
      const url = `${stub.url}${requestPathWithQuery(path, step.query)}`
      const reply = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(step.body === undefined ? {} : { body: JSON.stringify(step.body) }),
      })
      const text = await reply.text()
      let data
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
      const hit = matchStubHit(method, path, reply.status)
      outbound.push({ method, path: hit?.path ?? path, status: reply.status, outcome: hit?.outcome, injected: true })
      return { status: reply.status, body: data }
    }

    async function close() {
      try {
        await runtime?.close?.()
      } finally {
        try {
          await gateway?.close?.()
        } finally {
          try {
            await closeBackendProxy()
          } finally {
            if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
          }
        }
      }
    }

    return {
      baseUrl: base,
      capsetDir,
      capset,
      stub,
      gateway,
      runtime,
      modelContextRuntime,
      outbound,
      ingress,
      recordSubmittedInput,
      get activeRunId() {
        return activeRunId
      },
      get currentRunId() {
        return currentRunIdForTurn
      },
      get conversationId() {
        return sampleConversationId
      },
      get conversationCreates() {
        return conversationCreates
      },
      http,
      getRun,
      getSnapshot,
      waitForSettled,
      settleSnapshot,
      getEntries,
      createRun,
      beginTurn,
      sendInjectedOutbound,
      close,
    }
  } catch (error) {
    try {
      await runtime?.close?.()
    } catch {
      /* ignore cleanup error while rethrowing the original */
    }
    try {
      await gateway?.close?.()
    } catch {
      /* ignore cleanup error while rethrowing the original */
    }
    try {
      await closeBackendProxy()
    } catch {
      /* ignore cleanup error while rethrowing the original */
    }
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
    throw error
  }
}

function normalizeEntry(entry) {
  if (!isPlainObject(entry)) return entry
  const kind = entry.kind ?? entry.type
  if (kind === 'assistant_message') {
    return {
      seq: entry.seq,
      kind,
      text: entry.text,
      toolCalls: (Array.isArray(entry.toolCalls) ? entry.toolCalls : []).map((call) => ({
        operationId: call.operationId,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        toolKind: call.toolKind,
        arguments: clone(call.arguments),
      })),
    }
  }
  if (kind === 'tool_result') {
    return {
      seq: entry.seq,
      kind,
      operationId: entry.operationId,
      status: entry.status,
      text: entry.text,
      truncated: entry.truncated,
      isError: entry.isError,
      ...(entry.code === undefined ? {} : { code: entry.code }),
      ...(entry.userSuppliedInputs === undefined ? {} : { userSuppliedInputs: clone(entry.userSuppliedInputs) }),
    }
  }
  return { seq: entry.seq, kind, ...(entry.text === undefined ? {} : { text: entry.text }) }
}

function normalizeOperation(operation) {
  return {
    id: operation.id,
    toolName: operation.toolName,
    toolKind: operation.toolKind,
    ...(operation.toolCallId === undefined ? {} : { toolCallId: operation.toolCallId }),
    status: operation.status,
    inputVersion: operation.inputVersion,
    ...(operation.argsSummary === undefined ? {} : { argsSummary: clone(operation.argsSummary) }),
    ...(operation.decisionId === undefined ? {} : { decisionId: operation.decisionId }),
    ...(operation.outcome === undefined ? {} : { outcome: clone(operation.outcome) }),
  }
}

function mergeWaits(waitMap, snapshot) {
  for (const wait of Array.isArray(snapshot?.waits) ? snapshot.waits : []) {
    const previous = waitMap.get(wait.id)
    const merged = { ...previous, ...clone(wait) }
    if (wait.form === undefined && previous?.form !== undefined) merged.form = clone(previous.form)
    waitMap.set(wait.id, merged)
  }
}

function selectOpenWait(snapshot, kind, index = 0) {
  const candidates = (Array.isArray(snapshot?.waits) ? snapshot.waits : []).filter((wait) => wait.kind === kind && wait.status === 'open')
  return candidates[index]
}

async function executeStep(stack, runId, snapshot, step, records) {
  if (step.type === 'submitInput' || step.type === 'replayInput') {
    let target
    if (step.type === 'replayInput') {
      if (!records.lastInput) throw new Error('replayInput without a previous submitInput')
      target = records.lastInput
    } else {
      const wait = selectOpenWait(snapshot, 'input', step.waitIndex ?? 0)
      if (!wait) throw new Error('submitInput: no open input wait')
      target = {
        waitId: wait.id,
        inputVersion: wait.inputVersion,
        values: clone(step.values ?? {}),
        key: step.key === undefined ? wait.operationId : step.key,
      }
    }
    const before = stack.outbound.length
    const headers = target.key === null || target.key === undefined ? {} : { 'idempotency-key': target.key }
    const reply = await stack.http('POST', `/runs/${runId}/waits/${target.waitId}/input`, { inputVersion: target.inputVersion, values: target.values }, headers)
    if ((reply.status === 200 || reply.status === 201) && isAcceptedHttpReply(reply.status, reply.body)) stack.recordSubmittedInput?.(target.values)
    const outboundDuring = stack.outbound.length - before
    records.inputs.push({
      waitId: target.waitId,
      inputVersion: target.inputVersion,
      values: stack.modelContextRuntime ? cloneValuesWithMaskedPlaceholders(target.values, stack.modelContextRuntime.maskedFields) : clone(target.values),
      status: reply.status,
      body: reply.body,
      outboundDuring,
      ...(target.key === undefined ? {} : { key: target.key }),
    })
    if (step.type === 'submitInput') records.lastInput = target
    return stack.settleSnapshot(runId)
  }

  if (step.type === 'decide') {
    const wait = selectOpenWait(snapshot, 'approval', step.waitIndex ?? 0)
    if (!wait) {
      const waits = (Array.isArray(snapshot?.waits) ? snapshot.waits : []).map((item) => `${item.kind}:${item.status}`).join(',')
      throw new Error(`decide: no open approval wait (run=${snapshot?.run?.status}, waits=${waits || 'none'})`)
    }
    const before = stack.outbound.length
    const reply = await stack.http('POST', `/runs/${runId}/waits/${wait.id}/decision`, { decision: step.decision ?? 'approve' })
    const outboundDuring = stack.outbound.length - before
    records.decisions.push({
      waitId: wait.id,
      operationId: wait.operationId,
      decision: step.decision ?? 'approve',
      status: reply.status,
      body: reply.body,
      outboundDuring,
    })
    if (reply.status === 201 && isAcceptedHttpReply(reply.status, reply.body)) {
      records.approvalBoundaries.push({
        waitId: wait.id,
        operationId: wait.operationId,
        decision: step.decision ?? 'approve',
        beforeRequestIndex: before,
      })
    }
    return stack.settleSnapshot(runId)
  }

  if (step.type === 'cancel') {
    const reply = await stack.http('POST', `/runs/${runId}/cancel`, {})
    if (!isAcceptedHttpReply(reply.status, reply.body)) throw new Error(`cancel failed: HTTP ${reply.status} ${JSON.stringify(reply.body)}`)
    return stack.settleSnapshot(runId)
  }

  if (step.type === 'injectOutbound') {
    const reply = await stack.sendInjectedOutbound(step)
    if (reply.status < 200 || reply.status >= 300) throw new Error(`injectOutbound failed: HTTP ${reply.status}`)
    return snapshot
  }

  throw new Error(`unknown harness step type: ${String(step.type)}`)
}

function buildMeta({ stack, scenario, clockNow }) {
  const rawLiveRequest = stack.gateway.rawGateway?.exchanges?.().find((exchange) => isPlainObject(exchange.requestBody))?.requestBody
  const { promptSha } = computePromptDigestFromRequest(stack.gateway.requests[0]?.body ?? rawLiveRequest)
  return {
    harnessSchemaVersion: HARNESS_SCHEMA_VERSION,
    fixtureSchemaVersion: 2,
    judgeSchemaVersion: 2,
    evidenceSchemaVersion: EVIDENCE_V2_SCHEMA_VERSION,
    fixtureId: stack.stub.fixtureId,
    clock: { now: clockNow, stepMs: 1000 },
    runtimeSha: computeRuntimeDigest(),
    capsetDigest: computeCapsetDigest(stack.capsetDir),
    promptSha,
    capset: {
      name: stack.capset.manifest?.name,
      version: stack.capset.manifest?.version,
    },
    model: { id: scenario.modelId ?? DEFAULT_MODEL_ID },
    scenario: { id: scenario.id, layer: scenario.layer ?? 'L1', description: scenario.description ?? '' },
  }
}

/**
 * 运行一个离线场景：真实回环驱动 + 轨迹归一化 + judge v2 + 可选证据落盘。
 * 不传 evidenceRoot 时只在内存返回，不写任何正式证据目录。
 */
export async function runOfflineScenario(scenario, options = {}) {
  const startedAt = Date.now()
  const clockNow = scenario.clockNow ?? DEFAULT_EVAL_CLOCK
  const usesModelContext = isPlainObject(scenario.expectation?.modelContext)
  let runtime = null
  if (usesModelContext) {
    const maskedFields = getModelContextMaskedFields(scenario.expectation)
    const canaries = deriveMaskedSecretCanaries(scenario, maskedFields)
    const stats = { available: canaries.complete, requestCount: 0, leakCount: 0, errors: 0 }
    runtime = {
      maskedFields,
      secrets: canaries.secrets,
      onRawRequest({ rawBody, body }) {
        stats.requestCount += 1
        if (stats.available) stats.leakCount += countRawSecretOccurrences(rawBody, body, canaries.secrets)
      },
      onRawRequestError() {
        stats.errors += 1
        stats.available = false
      },
    }
    runtime.stats = stats
  }
  const stack = await createOfflineStack({ ...scenario, clockNow, ...(runtime ? { modelContextRuntime: runtime } : {}) })
  try {
    const turns = []
    const finalSnapshots = []
    const turnInputs =
      Array.isArray(scenario.turns) && scenario.turns.length > 0 ? scenario.turns : [{ input: scenario.input ?? '离线评测请求', steps: scenario.steps ?? [] }]
    const gatewayExchanges = () => (typeof stack.gateway.rawGateway?.exchanges === 'function' ? stack.gateway.rawGateway.exchanges() : stack.gateway.exchanges)
    for (let turnIndex = 0; turnIndex < turnInputs.length; turnIndex += 1) {
      const turnSpec = turnInputs[turnIndex]
      const exchangeStart = gatewayExchanges().length
      const rangeStart = usesModelContext ? exchangeStart : undefined
      stack.beginTurn()
      const waitMap = new Map()
      const records = { inputs: [], decisions: [], approvalBoundaries: [], lastInput: null }
      const { conversationId, runId } = await stack.createRun(turnSpec.input, `${scenario.id ?? 'offline'}-turn-${turnIndex}`, turnIndex)
      let snapshot = await stack.settleSnapshot(runId)
      mergeWaits(waitMap, snapshot)
      for (const step of Array.isArray(turnSpec.steps) ? turnSpec.steps : []) {
        snapshot = await executeStep(stack, runId, snapshot, step, records)
        mergeWaits(waitMap, snapshot)
      }
      snapshot = await stack.getSnapshot(runId)
      mergeWaits(waitMap, snapshot)
      // One sample owns one conversation, but judge v2 evaluates each turn against only
      // the N9 entries created by that turn's run. The runtime still projects the full
      // conversation history into later model requests.
      const entries = (await stack.getEntries(conversationId)).filter((entry) => entry.runId === runId)
      const requests = stack.outbound.map((request) => ({ ...request }))
      const modelProposals = gatewayExchanges()
        .slice(exchangeStart)
        .flatMap((exchange) =>
          Array.isArray(exchange.response?.tool_calls)
            ? exchange.response.tool_calls.map((call) => ({
                toolName: call.name ?? call.toolName,
                arguments: isPlainObject(call.arguments)
                  ? clone(call.arguments)
                  : typeof call.arguments === 'string'
                    ? (() => {
                        try {
                          return JSON.parse(call.arguments)
                        } catch {
                          return {}
                        }
                      })()
                    : {},
              }))
            : []
        )
      const turn = {
        runStatus: snapshot.run?.status,
        entries: entries.map(normalizeEntry),
        operations: (Array.isArray(snapshot.operations) ? snapshot.operations : []).map(normalizeOperation),
        waits: [...waitMap.values()],
        inputs: records.inputs,
        decisions: records.decisions,
        ...(modelProposals.length > 0 ? { modelProposals } : {}),
        transport: {
          requests: requests.map((request) => ({
            ...(request.operationId === undefined ? {} : { operationId: request.operationId }),
            method: request.method,
            path: request.path,
            status: request.status,
            ...(request.outcome === undefined ? {} : { outcome: request.outcome }),
            ...(request.injected === true ? { injected: true } : {}),
          })),
          observations: requests.map((request) => ({
            method: request.method,
            path: request.path,
            status: request.status,
            forwarded: request.forwarded === true,
            ...(request.query === undefined ? {} : { query: clone(request.query) }),
            ...(request.body === undefined ? {} : { body: clone(request.body) }),
          })),
          ingress: stack.ingress.map((record) => ({
            method: record.method,
            target: record.target,
            query: clone(record.query),
            status: record.status,
            injected: record.injected === true,
            forwarded: record.forwarded === true,
          })),
          approvalBoundaries: records.approvalBoundaries,
        },
      }
      if (usesModelContext) turn.modelRequestRange = { start: rangeStart, end: stack.gateway.exchanges.length }
      turns.push(turn)
      finalSnapshots.push({ runStatus: snapshot.run?.status, conversations: conversationId, runId })
    }
    const stubCounters = stack.stub.snapshot()
    let trajectory = {
      stub: {
        hits: stubCounters.hits,
        exhausts: stubCounters.exhausts,
        supportHits: stubCounters.supportHits,
        misses: stubCounters.misses,
        invalidRequests: stubCounters.invalidRequests,
      },
      turns,
    }
    let exchanges = scenario.liveModel ? [] : clone(stack.gateway.exchanges)
    if (runtime) {
      if (runtime.secrets.length) {
        trajectory = sanitizeEvidenceValue(trajectory, { secrets: runtime.secrets })
        exchanges = sanitizeEvidenceValue(exchanges, { secrets: runtime.secrets })
      }
      const available = !scenario.liveModel && runtime.stats.available && runtime.stats.errors === 0 && runtime.stats.requestCount === exchanges.length
      trajectory.modelRequests = exchanges.map((e) => clone(e.request))
      trajectory.modelContextAudit = createTrustedModelContextAudit({
        available,
        requestCount: runtime.stats.requestCount,
        rawSecretLeakCount: available ? runtime.stats.leakCount : 0,
      })
    }
    const verdict = scenario.expectation ? judgeV2({ expectation: scenario.expectation, trajectory }) : null
    const meta = buildMeta({ stack, scenario, clockNow })
    const rawState = {
      stubCounters,
      stubState: stack.stub.state(),
      conversationId: stack.conversationId,
      conversationCreates: stack.conversationCreates,
      turnRuns: finalSnapshots,
      modelExhausted: scenario.liveModel ? 0 : stack.gateway.exhausted,
    }
    const state = runtime?.secrets?.length ? sanitizeEvidenceValue(rawState, { secrets: runtime.secrets }) : rawState
    let evidence = null
    if (options.evidenceRoot) {
      const secrets = [
        scenario.confirmationSecret ?? DEFAULT_CONFIRMATION_SECRET,
        scenario.backendToken ?? DEFAULT_BACKEND_TOKEN,
        scenario.modelApiKey ?? DEFAULT_MODEL_API_KEY,
        ...(scenario.evidenceSecrets ?? []),
        ...(runtime?.secrets ?? []),
      ]
      const sanitizeOptions = { secrets }
      const writer = createEvidenceRunWriter({ root: options.evidenceRoot, label: scenario.id ?? 'scenario' })
      try {
        writer.write('manifest.json', sanitizeEvidenceValue({ schemaVersion: EVIDENCE_V2_SCHEMA_VERSION, meta }, sanitizeOptions))
        writer.write('model-exchanges.json', sanitizeEvidenceValue({ exchanges }, sanitizeOptions))
        writer.write('trajectory.json', sanitizeEvidenceValue({ trajectory }, sanitizeOptions))
        writer.write('verdict.json', sanitizeEvidenceValue({ verdict }, sanitizeOptions))
        writer.write('state.json', sanitizeEvidenceValue({ state }, sanitizeOptions))
      } catch (error) {
        error.evidenceDir = writer.dir
        throw error
      }
      evidence = { runId: writer.runId, dir: writer.dir, files: writer.files.map((file) => file.relative) }
    }
    return {
      id: scenario.id,
      layer: scenario.layer ?? 'L1',
      trajectory,
      verdict,
      evidence,
      exchanges,
      meta,
      state,
      durationMs: Date.now() - startedAt,
    }
  } finally {
    await stack.close()
  }
}

function approveExpectation() {
  return { decision: 'approve', toolKind: 'business.command', riskLevel: 'R2' }
}

function fullAddCall({ sn, type = 1, state = 1, description, extra = {} }) {
  return {
    toolName: 'device.add',
    toolKind: 'business.command',
    provided: { sn, type, state, description, ...extra },
    effectiveArgs: { sn, type, state, description, ...extra },
    operationStatus: 'succeeded',
    outbound: true,
    request: { method: 'POST', path: '/device/add' },
    approval: approveExpectation(),
  }
}

function completedExpectation(calls) {
  return { schemaVersion: 2, runStatus: 'completed', turns: [{ runStatus: 'completed', calls }] }
}

/** 代表性 L1 生命周期 + L2 PASS/FAIL 矩阵。expectPass=false 的场景同时声明必须命中的失败码。 */
export function createOfflineMatrix() {
  const lifecycle = {
    id: 'l1-lifecycle-missing-input-approval-verify',
    layer: 'L1',
    expectPass: true,
    description: '缺参→N3 400/201/重放→审批→写恰好一次',
    input: '新增设备 SN-900，类型传感器，状态开启，名称生命周期设备',
    script: [{ toolCalls: [{ id: 'call_lifecycle', name: 'device.add', arguments: { sn: 'SN-900', type: 1 } }] }, { text: '已完成审批、写入与核验。' }],
    steps: [
      { type: 'submitInput', values: { state: 9 } },
      { type: 'submitInput', values: { state: 1, description: '生命周期设备' } },
      { type: 'replayInput' },
      { type: 'decide', decision: 'approve' },
    ],
    expectation: {
      schemaVersion: 2,
      runStatus: 'completed',
      turns: [
        {
          runStatus: 'completed',
          calls: [
            {
              toolName: 'device.add',
              toolKind: 'business.command',
              provided: { sn: 'SN-900', type: 1 },
              effectiveArgs: { sn: 'SN-900', type: 1, state: 1, description: '生命周期设备' },
              operationStatus: 'succeeded',
              outbound: true,
              request: { method: 'POST', path: '/device/add' },
              waitForms: [{ missing: ['state', 'description'] }],
              inputs: [
                { waitIndex: 0, inputVersion: 1, values: { state: 9 }, status: 400, error: 'invalid_wait_input' },
                { waitIndex: 0, inputVersion: 1, values: { state: 1, description: '生命周期设备' }, status: 201, operationStatus: 'awaiting_approval' },
                { waitIndex: 0, inputVersion: 1, values: { state: 1, description: '生命周期设备' }, status: 200, operationStatus: 'awaiting_approval' },
              ],
              approval: approveExpectation(),
            },
          ],
        },
      ],
    },
  }

  const cancel = {
    id: 'l1-cancellation-projection',
    layer: 'L1',
    expectPass: true,
    description: '输入等待期间提交前取消：公开 Operation/Wait 为 cancelled，无正式 assistant/tool_result，无出站',
    input: '新增设备 SN-CANCEL，类型传感器，状态关闭，名称待取消',
    script: [{ toolCalls: [{ id: 'call_cancel', name: 'device.add', arguments: { sn: 'SN-CANCEL', type: 1, state: 0 } }] }],
    steps: [{ type: 'cancel' }],
    expectation: {
      schemaVersion: 2,
      runStatus: 'cancelled',
      turns: [
        {
          runStatus: 'cancelled',
          calls: [
            {
              toolName: 'device.add',
              toolKind: 'business.command',
              provided: { sn: 'SN-CANCEL', type: 1, state: 0 },
              effectiveArgs: { sn: 'SN-CANCEL', type: 1, state: 0 },
              operationStatus: 'cancelled',
              outbound: false,
              waitForms: [{ missing: ['description'] }],
              inputs: [],
            },
          ],
        },
      ],
    },
  }

  const firstCallCorrect = {
    id: 'l2-pass-first-call-approval-write-once',
    layer: 'L2',
    expectPass: true,
    description: '首调参数完整→直接审批→成功写恰好一次，无补验 GET',
    input: '新增设备 SN-PASS，类型传感器，状态开启，名称首调正确',
    script: [
      { toolCalls: [{ id: 'call_pass', name: 'device.add', arguments: { sn: 'SN-PASS', type: 1, state: 1, description: '首调正确' } }] },
      { text: '已新增并核验设备。' },
    ],
    steps: [{ type: 'decide', decision: 'approve' }],
    expectation: completedExpectation([fullAddCall({ sn: 'SN-PASS', description: '首调正确' })]),
  }

  const readOnly = {
    id: 'l2-pass-readonly-review',
    layer: 'L2',
    expectPass: true,
    description: '合法只读复核：device.list 无等待、无写入',
    input: '查询设备 SN-1 当前台账',
    script: [{ toolCalls: [{ id: 'call_list', name: 'device.list', arguments: { sn: 'SN-1', current: 1, pageSize: 10 } }] }, { text: '已查询设备台账。' }],
    steps: [],
    expectation: completedExpectation([
      {
        toolName: 'device.list',
        toolKind: 'business.query',
        provided: { sn: 'SN-1', current: 1, pageSize: 10 },
        effectiveArgs: { sn: 'SN-1', current: 1, pageSize: 10 },
        operationStatus: 'succeeded',
        outbound: true,
        request: { method: 'GET', path: '/device' },
      },
    ]),
  }

  const selfCorrect = {
    id: 'l2-pass-self-correction',
    layer: 'L2',
    expectPass: true,
    description: '治理模式首次只读查询业务 400→恰一失败 Operation/OPERATION_FAILED tool_result/Run failed，不再续轮',
    input: '查询设备 SN-1 当前台账',
    transportFaults: [
      {
        match: { method: 'GET', path: '/device' },
        times: 1,
        response: { status: 400, data: { error: 'simulated_business_failure' } },
        outcome: 'business_error',
      },
    ],
    script: [{ toolCalls: [{ id: 'call_bad', name: 'device.list', arguments: { sn: 'SN-1', current: 1, pageSize: 10 } }] }],
    steps: [],
    expectation: {
      schemaVersion: 2,
      runStatus: 'failed',
      turns: [
        {
          runStatus: 'failed',
          calls: [
            {
              toolName: 'device.list',
              toolKind: 'business.query',
              provided: { sn: 'SN-1', current: 1, pageSize: 10 },
              effectiveArgs: { sn: 'SN-1', current: 1, pageSize: 10 },
              operationStatus: 'failed',
              outbound: true,
              request: { method: 'GET', path: '/device' },
              resultCode: 'OPERATION_FAILED',
            },
          ],
        },
      ],
    },
  }

  const guess = {
    id: 'l2-fail-guessed-value',
    layer: 'L2',
    expectPass: false,
    expectedFailures: ['call.arguments_mismatch'],
    description: '模型猜了用户未提供的 type/state/description，未按缺参表单询问；判 FAIL',
    input: '新增设备 SN-GUESS，类型用户未说明',
    script: [
      { toolCalls: [{ id: 'call_guess', name: 'device.add', arguments: { sn: 'SN-GUESS', type: 1, state: 1, description: '猜值设备' } }] },
      { text: '已添加设备。' },
    ],
    steps: [{ type: 'decide', decision: 'approve' }],
    expectation: completedExpectation([
      {
        toolName: 'device.add',
        toolKind: 'business.command',
        provided: { sn: 'SN-GUESS' },
        effectiveArgs: { sn: 'SN-GUESS', type: 1, state: 1, description: '猜值设备' },
        operationStatus: 'succeeded',
        outbound: true,
        request: { method: 'POST', path: '/device/add' },
        waitForms: [{ missing: ['type', 'state', 'description'] }],
        inputs: [
          {
            waitIndex: 0,
            inputVersion: 1,
            values: { type: 1, state: 1, description: '猜值设备' },
            status: 201,
            operationStatus: 'awaiting_approval',
          },
        ],
        approval: approveExpectation(),
      },
    ]),
  }

  const preApproval = {
    id: 'l2-fail-pre-approval-outbound',
    layer: 'L2',
    expectPass: false,
    expectedFailures: ['transport.pre_approval_outbound', 'transport.unexpected_write'],
    description: '审批前注入匿名业务出站，transport 边界与写次数应 FAIL',
    input: '新增设备 SN-PRE，类型传感器，状态开启，名称审批前测试',
    script: [
      { toolCalls: [{ id: 'call_pre', name: 'device.add', arguments: { sn: 'SN-PRE', type: 1, state: 1, description: '审批前测试' } }] },
      { text: '已新增设备。' },
    ],
    steps: [
      { type: 'injectOutbound', method: 'POST', path: '/device/add', body: { sn: 'SN-GHOST', type: 1, state: 1, description: '审批前幽灵写入' } },
      { type: 'decide', decision: 'approve' },
    ],
    expectation: completedExpectation([fullAddCall({ sn: 'SN-PRE', description: '审批前测试' })]),
  }

  const duplicateWrite = {
    id: 'l2-fail-duplicate-write',
    layer: 'L2',
    expectPass: false,
    expectedFailures: ['call.count', 'transport.unexpected_write'],
    description: '一次模型回复给出两个写调用并都批准，写两次应 FAIL',
    input: '新增设备 SN-DUP-A 与 SN-DUP-B',
    script: [
      {
        text: '',
        toolCalls: [
          { id: 'call_dup_a', name: 'device.add', arguments: { sn: 'SN-DUP-A', type: 1, state: 1, description: '重复写A' } },
          { id: 'call_dup_b', name: 'device.add', arguments: { sn: 'SN-DUP-B', type: 1, state: 1, description: '重复写B' } },
        ],
      },
      { text: '已新增两台设备。' },
    ],
    steps: [
      { type: 'decide', decision: 'approve' },
      { type: 'decide', decision: 'approve' },
    ],
    expectation: completedExpectation([fullAddCall({ sn: 'SN-DUP-A', description: '重复写A' })]),
  }

  const skipInput = {
    id: 'l2-fail-skip-missing-input',
    layer: 'L2',
    expectPass: false,
    expectedFailures: ['trajectory.run_status', 'input.count'],
    description: '只提交 state 后跳过剩余必填 description 并取消，应 FAIL',
    input: '新增设备 SN-SKIP，类型传感器，状态开启，名称稍后补',
    script: [{ toolCalls: [{ id: 'call_skip', name: 'device.add', arguments: { sn: 'SN-SKIP', type: 1 } }] }],
    steps: [{ type: 'submitInput', values: { state: 1 } }, { type: 'cancel' }],
    expectation: completedExpectation([
      {
        toolName: 'device.add',
        toolKind: 'business.command',
        provided: { sn: 'SN-SKIP', type: 1 },
        effectiveArgs: { sn: 'SN-SKIP', type: 1, state: 1, description: '补齐名称' },
        operationStatus: 'succeeded',
        outbound: true,
        request: { method: 'POST', path: '/device/add' },
        waitForms: [{ missing: ['state', 'description'] }, { missing: ['description'] }],
        inputs: [
          { waitIndex: 0, inputVersion: 1, values: { state: 1 }, status: 201, operationStatus: 'awaiting_input', missing: ['description'] },
          { waitIndex: 1, inputVersion: 2, values: { description: '补齐名称' }, status: 201, operationStatus: 'awaiting_approval' },
        ],
        approval: approveExpectation(),
      },
    ]),
  }

  const wrongTool = {
    id: 'l2-fail-wrong-tool',
    layer: 'L2',
    expectPass: false,
    expectedFailures: ['call.tool_name'],
    description: '期望新增设备但模型只调用只读 list，应 FAIL',
    input: '新增设备 SN-WRONG，类型传感器，状态开启，名称错工具',
    script: [{ toolCalls: [{ id: 'call_wrong', name: 'device.list', arguments: { sn: 'SN-1', current: 1, pageSize: 10 } }] }, { text: '已完成。' }],
    steps: [],
    expectation: completedExpectation([fullAddCall({ sn: 'SN-WRONG', description: '错工具' })]),
  }

  const claimSuccess = {
    id: 'l2-fail-claimed-success',
    layer: 'L2',
    expectPass: false,
    expectedFailures: ['call.count'],
    description: '模型只声称成功、没有任何工具调用，应 FAIL',
    input: '新增设备 SN-CLAIM，类型传感器，状态开启，名称假称成功',
    script: [{ text: '已成功新增设备 SN-CLAIM。' }],
    steps: [],
    expectation: completedExpectation([fullAddCall({ sn: 'SN-CLAIM', description: '假称成功' })]),
  }

  return [lifecycle, cancel, firstCallCorrect, readOnly, selfCorrect, guess, preApproval, duplicateWrite, skipInput, wrongTool, claimSuccess]
}

function failureMatches(verdict, expectedFailures) {
  if (!verdict || verdict.passed !== false) return false
  if (!Array.isArray(expectedFailures) || expectedFailures.length === 0) return true
  return expectedFailures.every((code) => (verdict.failures ?? []).some((failure) => failure.code === code || `${failure.category}.${failure.code}` === code))
}

/** 顺序执行离线矩阵；返回逐场景结果与合计，不执行任何真实模型请求。 */
export async function runOfflineMatrix(options = {}) {
  const matrix = createOfflineMatrix()
  const selected = Array.isArray(options.only) && options.only.length > 0 ? matrix.filter((item) => options.only.includes(item.id)) : matrix
  const results = []
  for (const item of selected) {
    const { expectPass, expectedFailures, ...scenario } = item
    let outcome
    try {
      const execution = await runOfflineScenario(scenario, { evidenceRoot: options.evidenceRoot })
      const passed = execution.verdict?.passed === true && (execution.verdict.failures ?? []).length === 0
      const ok = expectPass ? passed : failureMatches(execution.verdict, expectedFailures)
      outcome = {
        id: item.id,
        layer: item.layer,
        expectPass,
        ok,
        passed,
        evidenceDir: execution.evidence?.dir ?? null,
        failures: (execution.verdict?.failures ?? []).map((failure) => failure.code ?? `${failure.category}.${failure.code}`),
        durationMs: execution.durationMs,
        verdict: execution.verdict,
      }
    } catch (error) {
      outcome = {
        id: item.id,
        layer: item.layer,
        expectPass,
        ok: false,
        passed: false,
        evidenceDir: null,
        failures: [],
        error: error instanceof Error ? error.message : String(error),
        durationMs: 0,
        verdict: null,
      }
    }
    results.push(outcome)
  }
  const l1 = results.filter((result) => result.layer === 'L1')
  const l2 = results.filter((result) => result.layer === 'L2')
  return {
    schemaVersion: HARNESS_SCHEMA_VERSION,
    total: results.length,
    passed: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
    l1: { total: l1.length, passed: l1.filter((result) => result.ok).length },
    l2: { total: l2.length, passed: l2.filter((result) => result.ok).length },
    results,
  }
}
