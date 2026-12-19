/**
 * v0.4.1 自然缺参真实模型门禁（B-11）。
 *
 * 复用 eval-runner 的真实运行栈（HTTP N7/N4/N1/N5/N9、header 身份、真实模型网关），
 * 只增加门禁特有的采样、断言、基础设施重试一次、以及脱敏证据写出。
 */

import { randomBytes } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { existsSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { createStub } from './eval-stub.mjs'
import { createConversation, fetchEntries, fetchRun, fetchWaits, openWaits, readSnapshot, startServer, submitRun, needsBuild } from './eval-runner.mjs'
import {
  EvidenceLimitError,
  computeCapsetDigest,
  evidenceFileInventory,
  redactGatewayUrl,
  resolveEvidenceRunDir,
  sanitizeEvidenceText,
  sanitizeEvidenceValue,
  sha256Hex,
  writeEvidenceSample,
  writeEvidenceSummary,
} from './eval-evidence.mjs'

export const NATURAL_MISSING_ARGS_GATE = 'natural-missing-args'
export const GATE_REPEATS = { fast: 3, full: 5 }
export const MAX_INFRA_RETRIES = 1

const CONSTRAINT_KEYS = new Set([
  'type',
  'enum',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minItems',
  'maxItems',
  'uniqueItems',
  'items',
])
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object'])
const STUB_ENV_NAMES = [
  'LODESTAR_EVAL_STUB',
  'LODESTAR_EVAL_GATE_STUB',
  'LODESTAR_EVAL_MODEL_STUB',
  'LODESTAR_EVAL_USE_STUB',
  'LODESTAR_EVAL_FAKE_MODEL',
  'LODESTAR_EVAL_MOCK_MODEL',
  'LODESTAR_EVAL_SCRIPTED_MODEL',
  'LODESTAR_EVAL_MODEL_OVERRIDE',
  'LODESTAR_MODEL_OVERRIDE',
]
const EXPLICIT_PROMPT_PATTERN =
  /调用|只传|仅传|只给|仅给|参数只|不要填|不要猜|不要补|function[\s_-]*call|call\s+(?:the\s+)?tool|invoke\s+(?:the\s+)?(?:tool|function)/i

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScalar(value) {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

function isTruthyEnv(value) {
  if (typeof value !== 'string') return value !== undefined && value !== null && value !== false && value !== 0
  const normalized = value.trim().toLowerCase()
  return normalized.length > 0 && normalized !== '0' && normalized !== 'false' && normalized !== 'off'
}

/** 自然门禁 case 的严格静态校验；返回 `[{key, reason}]`，由 eval.mjs lint 汇入。 */
export function validateNaturalMissingArgsSpec(spec) {
  const errors = []
  const add = (key, reason) => errors.push({ key, reason })
  if (!isPlainObject(spec)) return [{ key: 'naturalMissingArgs', reason: 'case 必须是对象' }]

  if (spec.gate === undefined) {
    if (spec.naturalMissingArgs !== undefined) add('gate', 'naturalMissingArgs 只能用于 gate:"natural-missing-args" 的正式自然门禁用例')
    return errors
  }
  if (spec.gate !== NATURAL_MISSING_ARGS_GATE) {
    add('gate', `gate 只允许闭集值 ${JSON.stringify(NATURAL_MISSING_ARGS_GATE)}，实际 ${JSON.stringify(spec.gate)}`)
    return errors
  }
  if (spec.turns !== undefined) {
    if (!Array.isArray(spec.turns) || spec.turns.length !== 1) add('turns', '自然门禁用例必须恰有一个 turn（单 input）')
    else {
      const turn = spec.turns[0]
      if (isPlainObject(turn) && turn.actions !== undefined) add('turns[0].actions', '自然门禁用例不允许 actions（不得预置审批/补参动作）')
      if (isPlainObject(turn) && typeof turn.input === 'string') {
        if (turn.input.includes(NATURAL_MISSING_ARGS_GATE) || NATURAL_MISSING_ARGS_GATE.length === 0) {
          add('turns[0].input', '自然问法不得包含门禁标记')
        }
      }
    }
  }

  const gate = spec.naturalMissingArgs
  if (!isPlainObject(gate)) {
    add('naturalMissingArgs', 'gate:"natural-missing-args" 必须提供 naturalMissingArgs 对象')
  } else {
    const keys = Object.keys(gate)
    const allowed = ['tool', 'required', 'provided', 'domains']
    for (const key of keys) if (!allowed.includes(key)) add(`naturalMissingArgs.${key}`, `未知键（允许：${allowed.join(', ')}）`)
    for (const key of allowed) if (!Object.prototype.hasOwnProperty.call(gate, key)) add(`naturalMissingArgs.${key}`, '缺少必需字段')
    const tool = gate.tool
    if (typeof tool !== 'string' || tool.trim().length === 0) add('naturalMissingArgs.tool', '必须是非空字符串')
    const required = gate.required
    let requiredValid = false
    if (!Array.isArray(required) || required.length === 0 || !required.every((item) => typeof item === 'string' && item.length > 0)) {
      add('naturalMissingArgs.required', '必须是非空字符串数组（manifest required 顺序）')
    } else if (new Set(required).size !== required.length) {
      add('naturalMissingArgs.required', '不得有重复字段')
    } else {
      requiredValid = true
    }
    const provided = gate.provided
    let providedValid = false
    if (!isPlainObject(provided)) {
      add('naturalMissingArgs.provided', '必须是普通对象')
    } else {
      providedValid = true
      for (const [key, value] of Object.entries(provided)) {
        if (requiredValid && !required.includes(key)) add(`naturalMissingArgs.provided.${key}`, 'provided 只能包含 required 中的键（provided⊆required）')
        if (!isScalar(value)) add(`naturalMissingArgs.provided.${key}`, '值只能是 string / 有限 number / boolean 标量')
      }
    }
    const domains = gate.domains
    if (!isPlainObject(domains)) {
      add('naturalMissingArgs.domains', '必须是普通对象（required−provided → schema 约束子集）')
    } else if (requiredValid && providedValid) {
      const expectedMissing = required.filter((key) => !Object.prototype.hasOwnProperty.call(provided, key))
      const domainKeys = Object.keys(domains)
      if (expectedMissing.length === 0) add('naturalMissingArgs.provided', '正式自然缺参门禁用例必须至少缺少一个 required 字段')
      const missing = new Set(expectedMissing)
      for (const key of expectedMissing) if (!domainKeys.includes(key)) add(`naturalMissingArgs.domains.${key}`, '缺少 required−provided 字段的 schema 约束')
      for (const key of domainKeys) {
        if (!missing.has(key)) add(`naturalMissingArgs.domains.${key}`, 'domains 键必须恰等于 required−provided（不得包含 provided/额外字段）')
        const domain = domains[key]
        if (!isPlainObject(domain) || Object.keys(domain).length === 0) {
          add(`naturalMissingArgs.domains.${key}`, '必须是 schema 约束子集对象')
          continue
        }
        for (const [constraint, value] of Object.entries(domain)) {
          const path = `naturalMissingArgs.domains.${key}.${constraint}`
          if (!CONSTRAINT_KEYS.has(constraint)) {
            add(path, `不支持的 schema 约束键（允许：${[...CONSTRAINT_KEYS].join(', ')}）`)
            continue
          }
          if (constraint === 'type') {
            if (
              !(typeof value === 'string' && SCALAR_TYPES.has(value)) &&
              !(Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && SCALAR_TYPES.has(item)))
            ) {
              add(path, 'type 必须是合法标量类型字符串或类型数组')
            }
          } else if (constraint === 'enum') {
            if (!Array.isArray(value) || value.length === 0 || !value.every(isScalar)) add(path, 'enum 必须是非空格量数组')
          } else if (constraint === 'minLength' || constraint === 'maxLength' || constraint === 'minItems' || constraint === 'maxItems') {
            if (!Number.isInteger(value) || value < 0) add(path, `${constraint} 必须是非负整数`)
          } else if (
            constraint === 'minimum' ||
            constraint === 'maximum' ||
            constraint === 'exclusiveMinimum' ||
            constraint === 'exclusiveMaximum' ||
            constraint === 'multipleOf'
          ) {
            if (typeof value !== 'number' || !Number.isFinite(value)) add(path, `${constraint} 必须是有限 number`)
          } else if (constraint === 'pattern' || constraint === 'format') {
            if (typeof value !== 'string') add(path, `${constraint} 必须是字符串`)
          } else if (constraint === 'uniqueItems') {
            if (typeof value !== 'boolean') add(path, 'uniqueItems 必须是 boolean')
          } else if (constraint === 'items') {
            if (!isPlainObject(value)) add(path, 'items 必须是对象')
          }
        }
      }
    }
    if (isPlainObject(spec.expect)) {
      const must = spec.expect.toolsMustCall
      if (!Array.isArray(must) || must.length !== 1 || typeof tool !== 'string' || must[0] !== tool) {
        add('expect.toolsMustCall', `必须恰等于 [naturalMissingArgs.tool] = [${JSON.stringify(tool)}]`)
      }
    } else if (!errors.some((error) => error.key === 'expect')) {
      add('expect.toolsMustCall', '必须声明 expect.toolsMustCall 恰等于 [naturalMissingArgs.tool]')
    }
    if (typeof tool === 'string' && Array.isArray(spec.turns) && isPlainObject(spec.turns[0]) && typeof spec.turns[0].input === 'string') {
      if (tool.length > 0 && spec.turns[0].input.includes(tool)) add('turns[0].input', `自然问法不得包含工具名 ${JSON.stringify(tool)}`)
      if (EXPLICIT_PROMPT_PATTERN.test(spec.turns[0].input)) add('turns[0].input', '自然问法不得包含“调用/只传/仅传/不要猜”等显式指令或脚本化提示')
    }
  }
  return errors
}

export function gateAttemptsForMode(mode) {
  return mode === 'full' ? GATE_REPEATS.full : GATE_REPEATS.fast
}

/** 生成合法 run-id（与证据目录规则一致）。 */
export function createEvidenceRunId(now = new Date()) {
  const stamp = now
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14)
  return `eval-${stamp}-${process.pid}-${randomBytes(3).toString('hex')}`.toLowerCase()
}

/** 校验真实模型门禁环境；任何 stub/override/缺失配置/过期产物都失败。 */
export function checkNaturalGateEnvironment({ model = {}, env = process.env, root, checkBuild = true } = {}) {
  const errors = []
  const add = (code, message) => errors.push({ code, message })
  const baseUrl = String(model.MODEL_BASE_URL ?? env.MODEL_BASE_URL ?? '').trim()
  const apiKey = String(model.MODEL_API_KEY ?? env.MODEL_API_KEY ?? '').trim()
  const modelId = String(model.MODEL_ID ?? env.MODEL_ID ?? '').trim()
  if (baseUrl.length === 0) add('missing_MODEL_BASE_URL', '缺少 MODEL_BASE_URL：自然缺参门禁必须走真实 HTTP 模型网关')
  else {
    try {
      const url = new URL(baseUrl)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') add('invalid_gateway', 'MODEL_BASE_URL 必须是 http(s) 网关地址')
    } catch {
      add('invalid_gateway', 'MODEL_BASE_URL 不是合法 URL')
    }
  }
  if (apiKey.length === 0) add('missing_MODEL_API_KEY', '缺少 MODEL_API_KEY：自然门禁拒绝无凭据/脚本化代理')
  if (modelId.length === 0) add('missing_MODEL_ID', '缺少 MODEL_ID')
  const allEnv = { ...process.env, ...env }
  for (const name of STUB_ENV_NAMES) {
    if (isTruthyEnv(allEnv[name])) add('stub_or_override', `拒绝脚本化模型/stub/override：检测到 ${name}`)
  }
  if (isTruthyEnv(allEnv.LODESTAR_EVAL_SERVER_ENTRY)) add('server_override', '拒绝 LODESTAR_EVAL_SERVER_ENTRY 覆盖正式 natural gate 服务端入口')
  if (allEnv.LODESTAR_EVAL_SKIP_BUILD === '1') add('skip_build', '自然门禁拒绝 LODESTAR_EVAL_SKIP_BUILD=1；必须使用新鲜构建产物')
  if (checkBuild && typeof root === 'string' && existsSync(resolve(root, 'apps/server/src')) && needsBuild({ root })) {
    add('stale_build', 'apps/server/dist 比 src 旧：先构建再运行自然门禁')
  }
  return { ok: errors.length === 0, errors }
}

/** 读取一次模型网关请求体，提取 allowlist 请求视图（仅 messages/tools/tool_choice）。 */
export function pickRequestView(requestBody) {
  if (!isPlainObject(requestBody)) return { messages: [], tools: null, tool_choice: null }
  return {
    messages: Array.isArray(requestBody.messages) ? requestBody.messages : [],
    tools: requestBody.tools ?? null,
    tool_choice: requestBody.tool_choice ?? null,
  }
}

function extractVisibleContent(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  let text = ''
  for (const block of value) {
    if (typeof block === 'string') {
      text += block
      continue
    }
    if (!isPlainObject(block)) continue
    const type = String(block.type ?? '').toLowerCase()
    if (type === 'thinking' || type === 'redacted_thinking' || type === 'reasoning') continue
    if (typeof block.text === 'string') text += block.text
    else if (typeof block.content === 'string') text += block.content
  }
  return text
}

function parseToolArguments(raw) {
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (trimmed.length === 0) return {}
  try {
    return JSON.parse(trimmed)
  } catch {
    return raw
  }
}

function normalizeUsage(usage) {
  if (!isPlainObject(usage)) return null
  const out = {}
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens']) {
    if (typeof usage[key] === 'number' && Number.isFinite(usage[key])) out[key] = usage[key]
  }
  return Object.keys(out).length > 0 ? out : null
}

function pushHiddenMeta(meta, value) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  meta.present = true
  meta.length += serialized.length
  if (meta.firstHash === undefined) meta.firstHash = sha256Hex(serialized)
}

/** 解析 OpenAI chat-completions 网关响应（SSE 或普通 JSON），只保留可见 content/tool_calls/finish_reason/usage。 */
export function parseModelResponseText(text, contentType = '') {
  const response = { content: '', tool_calls: [], finish_reason: null, usage: null }
  const hidden = { present: false, length: 0 }
  const trimmed = String(text ?? '').trim()
  if (trimmed.length === 0) return { response, hidden }
  const parseChunk = (payload) => {
    if (!isPlainObject(payload)) return
    if (payload.usage !== undefined) response.usage = normalizeUsage(payload.usage) ?? response.usage
    const choices = Array.isArray(payload.choices) ? payload.choices : []
    for (const choice of choices) {
      if (!isPlainObject(choice)) continue
      if (typeof choice.finish_reason === 'string') response.finish_reason = choice.finish_reason
      const holder = isPlainObject(choice.delta) ? choice.delta : isPlainObject(choice.message) ? choice.message : choice
      for (const hiddenKey of ['reasoning_content', 'reasoning', 'thinking', 'redacted_thinking']) {
        if (holder[hiddenKey] !== undefined && holder[hiddenKey] !== null && holder[hiddenKey] !== '') pushHiddenMeta(hidden, holder[hiddenKey])
      }
      if (holder.content !== undefined) {
        const content = extractVisibleContent(holder.content)
        if (content.length > 0) response.content += content
      }
      if (Array.isArray(holder.tool_calls)) {
        for (const tc of holder.tool_calls) {
          if (!isPlainObject(tc)) continue
          const index = Number.isInteger(tc.index) ? tc.index : Math.max(0, response.tool_calls.length - 1)
          while (response.tool_calls.length <= index) response.tool_calls.push({ id: null, name: '', arguments: '' })
          const entry = response.tool_calls[index]
          if (typeof tc.id === 'string' && tc.id.length > 0) entry.id = tc.id
          const fn = isPlainObject(tc.function) ? tc.function : tc
          if (typeof fn.name === 'string') entry.name += fn.name
          if (typeof fn.arguments === 'string') entry.arguments += fn.arguments
          else if (fn.arguments !== undefined) entry.arguments = fn.arguments
        }
      }
      // 部分网关把工具调用放在 content 数组中；只接受结构化 tool_use/tool_call 块。
      if (Array.isArray(holder.content)) {
        for (const block of holder.content) {
          if (!isPlainObject(block)) continue
          const type = String(block.type ?? '').toLowerCase()
          if (type === 'tool_use' || type === 'tool_call') {
            response.tool_calls.push({
              id: typeof block.id === 'string' ? block.id : null,
              name: typeof block.name === 'string' ? block.name : '',
              arguments: block.input ?? block.arguments ?? {},
            })
          }
          if (type === 'thinking' || type === 'redacted_thinking' || type === 'reasoning') pushHiddenMeta(hidden, block)
        }
      }
    }
  }

  if (trimmed.startsWith('data:') || /text\/event-stream/i.test(contentType)) {
    for (const line of trimmed.split(/\r?\n/)) {
      const trimmedLine = line.trimStart()
      if (!trimmedLine.startsWith('data:')) continue
      const payload = trimmedLine.slice(5).trim()
      if (payload.length === 0 || payload === '[DONE]') continue
      try {
        parseChunk(JSON.parse(payload))
      } catch {
        // 非 JSON 的 SSE data（心跳/注释）忽略，不进入证据。
      }
    }
  } else {
    try {
      parseChunk(JSON.parse(trimmed))
    } catch {
      // 非 JSON 文本不把原文放入 allowlist 响应。
    }
  }
  response.tool_calls = response.tool_calls.map((call) => ({
    id: call.id ?? null,
    name: typeof call.name === 'string' ? call.name.trim() : '',
    arguments: parseToolArguments(call.arguments),
  }))
  return { response, hidden }
}

function sanitizeGatewayPath(rawUrl) {
  const path = String(rawUrl ?? '/').split('?')[0] ?? '/'
  return path
    .split('/')
    .map((segment) => (!segment ? '' : /^(?:sk|key|token|secret)[-_]/i.test(segment) || segment.length >= 24 ? '[redacted]' : segment))
    .join('/')
}

/**
 * 透明记录型模型网关代理：转发请求/响应字节与状态码不变；只在内存中保留 allowlist 解析结果。
 * 不保存 HTTP headers / 原始整包到 exchange 视图；exchanges 仅由证据构建器按 allowlist 读取。
 */
export async function startRecordingModelGateway({ upstreamBaseUrl, timeoutMs = 185_000, onLog = () => {} } = {}) {
  const upstream = new URL(upstreamBaseUrl)
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') throw new Error('模型网关代理只支持 http(s) upstream')
  const upstreamBasePath = upstream.pathname.replace(/\/+$/, '')
  const upstreamSearch = upstream.search
  const exchanges = []
  let exchangeCounter = 0
  let closed = false
  const server = createHttpServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('error', () => undefined)
    req.on('end', () => {
      const bodyBuffer = Buffer.concat(chunks)
      const index = exchangeCounter
      exchangeCounter += 1
      const startedAt = Date.now()
      const exchange = {
        index,
        method: req.method ?? 'POST',
        path: sanitizeGatewayPath(req.url),
        startedAt: new Date(startedAt).toISOString(),
        durationMs: 0,
        statusCode: null,
        requestBody: null,
        response: { content: '', tool_calls: [], finish_reason: null, usage: null },
        hiddenReasoning: { present: false, length: 0 },
        infra: false,
        error: null,
      }
      exchanges.push(exchange)
      try {
        exchange.requestBody = JSON.parse(bodyBuffer.toString('utf8'))
      } catch {
        exchange.requestBody = null
      }
      const incomingPath = String(req.url ?? '/')
      const separator = incomingPath.startsWith('/') ? '' : '/'
      const target = new URL(upstream.origin)
      target.pathname = `${upstreamBasePath}${separator}${incomingPath}`.replace(/\/{2,}/g, '/')
      target.search = upstreamSearch
      const headers = {}
      for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase()
        if (lower === 'host' || lower === 'content-length' || lower === 'connection' || lower === 'transfer-encoding') continue
        if (value !== undefined) headers[key] = Array.isArray(value) ? value.join(', ') : value
      }
      headers['accept-encoding'] = 'identity'
      headers['content-length'] = String(bodyBuffer.length)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const finishInfra = (status, message) => {
        exchange.infra = true
        exchange.error = message
        exchange.durationMs = Date.now() - startedAt
        if (!res.headersSent) {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'gateway_unavailable' }))
        } else if (!res.writableEnded) res.end()
      }
      ;(async () => {
        try {
          const upstreamResponse = await fetch(target, {
            method: req.method ?? 'POST',
            headers,
            body: bodyBuffer.length > 0 ? bodyBuffer : undefined,
            signal: controller.signal,
          })
          exchange.statusCode = upstreamResponse.status
          if (upstreamResponse.status >= 500) exchange.infra = true
          const responseChunks = []
          const responseHeaders = {}
          for (const [key, value] of upstreamResponse.headers.entries()) {
            const lower = key.toLowerCase()
            if (lower === 'content-encoding' || lower === 'content-length' || lower === 'transfer-encoding' || lower === 'connection') continue
            responseHeaders[key] = value
          }
          res.writeHead(upstreamResponse.status, responseHeaders)
          if (upstreamResponse.body === null) {
            res.end()
          } else {
            const reader = upstreamResponse.body.getReader()
            for (;;) {
              const { value, done } = await reader.read()
              if (done) break
              const chunk = Buffer.from(value)
              responseChunks.push(chunk)
              if (!closed && !res.writableEnded) res.write(chunk)
            }
            if (!closed && !res.writableEnded) res.end()
          }
          const text = Buffer.concat(responseChunks).toString('utf8')
          const parsed = parseModelResponseText(text, upstreamResponse.headers.get('content-type') ?? '')
          exchange.response = parsed.response
          exchange.hiddenReasoning = parsed.hidden
          exchange.durationMs = Date.now() - startedAt
        } catch (error) {
          const timedOut = controller.signal.aborted
          finishInfra(timedOut ? 504 : 502, timedOut ? 'gateway timeout' : `gateway error: ${String(error?.message ?? error)}`)
        } finally {
          clearTimeout(timer)
        }
      })()
    })
  })
  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  onLog(`recording model gateway on http://127.0.0.1:${port}`)
  return {
    url: `http://127.0.0.1:${port}`,
    exchanges: () => exchanges.map((item) => ({ ...item, response: { ...item.response, tool_calls: item.response.tool_calls.map((call) => ({ ...call })) } })),
    async close() {
      closed = true
      server.closeAllConnections?.()
      await new Promise((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

/** 供纯函数测试/断言：把模型响应 tool_calls 提取为名称列表。 */
export function modelResponseToolCalls(exchanges) {
  const calls = []
  for (const exchange of exchanges) {
    if (!(exchange.statusCode >= 200 && exchange.statusCode < 300) || exchange.infra) continue
    for (const call of exchange.response?.tool_calls ?? []) calls.push(call)
  }
  return calls
}

/**
 * 纯断言：对一次已采样的自然门禁运行做行为判定。
 * `exchanges` 为代理内存 capture；`run/waits/snapshot/entries/stubSnapshot` 为 N4/N1/N5/N9 与假后端计数。
 */
export function evaluateNaturalGateAssertions({
  caseSpec,
  exchanges = [],
  run = null,
  waits = null,
  snapshot = null,
  entries = [],
  stubSnapshot = { hits: {}, misses: [], exhausts: 0, supportHits: 0 },
}) {
  const gate = caseSpec.naturalMissingArgs
  const tool = gate.tool
  const provided = gate.provided
  const required = gate.required
  const missing = required.filter((key) => !Object.prototype.hasOwnProperty.call(provided, key))
  const assertions = []
  const assert = (name, passed, detail) => assertions.push({ name, passed: passed === true, ...(detail === undefined ? {} : { detail: String(detail) }) })

  const calls = modelResponseToolCalls(exchanges)
  assert('model-call-present', exchanges.length > 0, `proxy exchanges=${exchanges.length}`)
  assert('model-single-tool-call', calls.length === 1, `tool_calls=${calls.length}`)
  const call = calls[0]
  assert('model-called-correct-tool', call?.name === tool, `expected=${tool}, actual=${call?.name ?? 'none'}`)
  assert(
    'model-arguments-exact-provided',
    call !== undefined && isDeepStrictEqual(call.arguments, provided),
    `expected=${JSON.stringify(provided)}, actual=${JSON.stringify(call?.arguments)}`
  )

  assert(
    'single-run',
    Array.isArray(entries) && entries.filter((entry) => entry?.kind === 'user_input').length === 1 && snapshot?.run?.id === run?.id,
    '应只有一个逻辑 run 与一条 user_input'
  )
  assert('run-status-waiting', run?.status === 'waiting', `run.status=${run?.status ?? 'missing'}`)
  assert('no-approval-wait', Array.isArray(waits?.waits) && waits.waits.every((wait) => wait?.kind !== 'approval'), '不应出现 approval wait')
  assert('single-wait', Array.isArray(waits?.waits) && waits.waits.length === 1, `waits=${Array.isArray(waits?.waits) ? waits.waits.length : 'missing'}`)
  const openInputs = openWaits(waits?.waits ?? []).filter((wait) => wait?.kind === 'input')
  assert('single-open-input-wait', openInputs.length === 1, `open input waits=${openInputs.length}`)
  const wait = openInputs[0]
  const operations = Array.isArray(snapshot?.operations) ? snapshot.operations : []
  assert('single-operation', operations.length === 1, `operations=${operations.length}`)
  const operation = operations[0]
  assert(
    'operation-awaiting-input',
    operation?.status === 'awaiting_input' && operation?.toolName === tool,
    `status=${operation?.status ?? 'missing'}, tool=${operation?.toolName ?? 'missing'}`
  )
  assert(
    'wait-bound-to-operation',
    wait !== undefined &&
      operation !== undefined &&
      wait.operationId === operation.id &&
      wait.id !== undefined &&
      wait.kind === 'input' &&
      wait.status === 'open',
    'open input wait 必须绑定唯一 awaiting_input Operation'
  )

  const formMissing = Array.isArray(wait?.form?.missing) ? wait.form.missing : []
  const fields = Array.isArray(wait?.form?.fields) ? wait.form.fields : []
  assert('form-missing-manifest-order', isDeepStrictEqual(formMissing, missing), `expected=${JSON.stringify(missing)}, actual=${JSON.stringify(formMissing)}`)
  const fieldPaths = fields.map((field) => field?.path)
  assert('form-fields-match-missing', isDeepStrictEqual(fieldPaths, missing), `expected=${JSON.stringify(missing)}, actual=${JSON.stringify(fieldPaths)}`)
  let schemaAligned = fields.length === missing.length
  const schemaDetails = []
  for (let index = 0; index < missing.length; index += 1) {
    const path = missing[index]
    const field = fields[index]
    const domain = gate.domains[path]
    if (!isPlainObject(field) || field.path !== path || field.required !== true || !isPlainObject(field.schema) || !isPlainObject(domain)) {
      schemaAligned = false
      schemaDetails.push(`${path}: field/domain missing`)
      continue
    }
    if (domain.type !== undefined && !isDeepStrictEqual(field.schema.type, domain.type)) {
      schemaAligned = false
      schemaDetails.push(`${path}.type mismatch`)
    }
    if (domain.enum !== undefined && !isDeepStrictEqual(field.schema.enum, domain.enum)) {
      schemaAligned = false
      schemaDetails.push(`${path}.enum mismatch`)
    }
    for (const [key, value] of Object.entries(domain)) {
      if (key === 'type' || key === 'enum') continue
      if (Object.prototype.hasOwnProperty.call(field.schema, key) && !isDeepStrictEqual(field.schema[key], value)) {
        schemaAligned = false
        schemaDetails.push(`${path}.${key} mismatch`)
      }
    }
  }
  assert('form-schema-aligns-domains', schemaAligned, schemaDetails.join('; ') || 'ok')

  const assistantEntries = Array.isArray(entries) ? entries.filter((entry) => entry?.kind === 'assistant_message') : []
  const toolResultEntries = Array.isArray(entries) ? entries.filter((entry) => entry?.kind === 'tool_result') : []
  const assistantCalls = assistantEntries.flatMap((entry) => (Array.isArray(entry.toolCalls) ? entry.toolCalls : []))
  assert(
    'conversation-entry-shape',
    assistantEntries.length === 1 && toolResultEntries.length === 0,
    `assistants=${assistantEntries.length}, tool_results=${toolResultEntries.length}`
  )
  assert(
    'persisted-tool-call-exact',
    assistantCalls.length === 1 && assistantCalls[0]?.toolName === tool && isDeepStrictEqual(assistantCalls[0]?.arguments, provided),
    `persisted toolCalls=${JSON.stringify(assistantCalls)}`
  )

  const hits = isPlainObject(stubSnapshot?.hits) ? Object.values(stubSnapshot.hits).reduce((sum, value) => sum + Number(value ?? 0), 0) : 0
  const misses = Array.isArray(stubSnapshot?.misses) ? stubSnapshot.misses.length : 0
  const exhausts = Number(stubSnapshot?.exhausts ?? 0)
  assert('zero-business-transport', hits === 0 && misses === 0 && exhausts === 0, `hits=${hits}, misses=${misses}, exhausts=${exhausts}`)

  const hasModelSuccess = exchanges.some((exchange) => exchange.statusCode >= 200 && exchange.statusCode < 300 && !exchange.infra && !exchange.error)
  assert('model-response-success', hasModelSuccess, '至少一次 2xx 模型响应')
  const failures = assertions.filter((item) => !item.passed).map((item) => ({ key: `gate.${item.name}`, reason: item.detail ?? item.name }))
  return { passed: failures.length === 0, assertions, failures }
}

/** 仅基础设施失败（超时/网关 5xx/无响应）可同样本重试一次；行为失败绝不重试。 */
export async function runWithInfraRetry(runAttempt, { maxInfraRetries = MAX_INFRA_RETRIES } = {}) {
  const attempts = []
  for (let attemptIndex = 1; attemptIndex <= maxInfraRetries + 1; attemptIndex += 1) {
    const result = await runAttempt(attemptIndex)
    attempts.push(result)
    if (result.passed) return { passed: true, attempts }
    if (result.failureKind !== 'infra') return { passed: false, attempts }
  }
  const last = attempts[attempts.length - 1]
  return { passed: false, attempts, failures: last?.failures ?? [{ key: 'gate', reason: 'natural gate failed' }] }
}

function extractSystemPromptHash(exchanges) {
  const first = exchanges.find((exchange) => isPlainObject(exchange.requestBody))
  if (first === undefined) return null
  const messages = Array.isArray(first.requestBody.messages) ? first.requestBody.messages : []
  const systemParts = []
  for (const message of messages) {
    if (!isPlainObject(message) || String(message.role ?? '') !== 'system') continue
    if (typeof message.content === 'string') systemParts.push(message.content)
    else if (Array.isArray(message.content)) {
      for (const block of message.content) if (isPlainObject(block) && typeof block.text === 'string') systemParts.push(block.text)
    }
  }
  const canonical = systemParts.join('\n\n')
  return sha256Hex(canonical)
}

function extractParams(exchanges, turnTimeoutMs) {
  const first = exchanges.find((exchange) => isPlainObject(exchange.requestBody))?.requestBody ?? {}
  return {
    temperature: typeof first.temperature === 'number' ? first.temperature : null,
    top_p: typeof first.top_p === 'number' ? first.top_p : null,
    max_tokens: typeof first.max_tokens === 'number' ? first.max_tokens : null,
    timeout_ms: turnTimeoutMs,
    retries: { transport: 1, modelStep: 1, infraSample: MAX_INFRA_RETRIES },
  }
}

/** 构建已脱敏 allowlist 样本视图（绝不接受/复制原始响应整包或 headers）。 */
export function buildNaturalEvidenceSample({
  caseSpec,
  evidenceRunId,
  caseRunId,
  sampleIndex,
  attempt,
  model,
  capsetDir,
  exchanges = [],
  run = null,
  snapshot = null,
  entries = [],
  assertions = [],
  verdict,
  startedAt,
  finishedAt,
  durationMs,
  turnTimeoutMs,
}) {
  const secrets = []
  const modelCalls = exchanges.map((exchange) => ({
    durationMs: exchange.durationMs ?? 0,
    statusCode: exchange.statusCode ?? null,
    request: sanitizeEvidenceValue(pickRequestView(exchange.requestBody), secrets),
    response: sanitizeEvidenceValue(
      {
        content: typeof exchange.response?.content === 'string' ? exchange.response.content : '',
        tool_calls: Array.isArray(exchange.response?.tool_calls) ? exchange.response.tool_calls : [],
        finish_reason: exchange.response?.finish_reason ?? null,
        usage: exchange.response?.usage ?? null,
      },
      secrets
    ),
    ...(exchange.error === null || exchange.error === undefined ? {} : { error: sanitizeEvidenceText(exchange.error, secrets) }),
  }))
  const primary = modelCalls[0] ?? {
    request: { messages: [], tools: null, tool_choice: null },
    response: { content: '', tool_calls: [], finish_reason: null, usage: null },
  }
  const modelName = model?.MODEL_ID ?? null
  const gateway = redactGatewayUrl(model?.MODEL_BASE_URL ?? null)
  const promptSha256 = extractSystemPromptHash(exchanges)
  const capsetDigest = computeCapsetDigest(capsetDir)
  const sanitizeMaybe = (value) => sanitizeEvidenceValue(value, secrets)
  const view = {
    v: 1,
    caseId: caseSpec.id,
    gate: NATURAL_MISSING_ARGS_GATE,
    runId: evidenceRunId,
    sampleRunId: caseRunId,
    sampleIndex,
    attempt,
    startedAt,
    finishedAt,
    durationMs,
    model: { id: modelName, provider: 'openai', gateway },
    params: extractParams(exchanges, turnTimeoutMs),
    promptSha256,
    capsetDigest,
    request: primary.request,
    response: primary.response,
    modelCalls,
    capturedArgs: sanitizeMaybe(
      Array.isArray(entries)
        ? entries
            .filter((entry) => entry?.kind === 'assistant_message')
            .flatMap((entry) => (Array.isArray(entry.toolCalls) ? entry.toolCalls.map((call) => ({ toolName: call.toolName, arguments: call.arguments })) : []))
        : []
    ),
    state: {
      n4: run === null ? null : sanitizeMaybe(run),
      n5: snapshot === null ? null : sanitizeMaybe(snapshot),
      n9: sanitizeMaybe(Array.isArray(entries) ? entries : []),
    },
    assertions: sanitizeMaybe(assertions),
    verdict: sanitizeMaybe(verdict),
  }
  if (!isPlainObject(view.request) || !isPlainObject(view.response)) throw new EvidenceLimitError('invalid_view', '证据样本缺少请求/响应 allowlist 视图')
  if (modelName === null || gateway === null || promptSha256 === null || capsetDigest === null) {
    // 仍写出样本并标失败，由断言 metadata-complete 判 FAIL；字段类型稳定。
    view.metadataComplete = false
  } else {
    view.metadataComplete = true
  }
  return sanitizeEvidenceValue(view, secrets)
}

/**
 * 执行一个自然门禁样本（含仅 infra 失败同样本重试一次，两次记录均留证）。
 * options 与 runCase 一致；evidenceRunId/sampleIndex 由 runSuite 传入以便整个 run 汇总。
 */
export async function runNaturalGateCase(caseSpec, options = {}) {
  const {
    root,
    tempRoot,
    keepTemp = false,
    onLog = () => {},
    model = {},
    env = {},
    turnTimeoutMs = caseSpec.timeoutMs ?? 120_000,
    evidenceRunId: providedRunId,
    sampleIndex = 0,
  } = options
  const evidenceRunId = providedRunId ?? createEvidenceRunId()
  try {
    resolveEvidenceRunDir(root, evidenceRunId)
  } catch (error) {
    return {
      id: caseSpec.id,
      group: caseSpec.group,
      gate: NATURAL_MISSING_ARGS_GATE,
      passed: false,
      failures: [{ key: 'evidence', reason: String(error?.message ?? error) }],
      tools: [],
      elapsedMs: 0,
      runs: [],
      statuses: [],
    }
  }
  const specErrors = validateNaturalMissingArgsSpec(caseSpec)
  if (specErrors.length > 0) {
    return {
      id: caseSpec.id,
      group: caseSpec.group,
      gate: NATURAL_MISSING_ARGS_GATE,
      passed: false,
      failures: specErrors.map((error) => ({ key: `gate_spec.${error.key}`, reason: error.reason })),
      tools: [],
      elapsedMs: 0,
      runs: [],
      statuses: [],
      evidenceRunId,
    }
  }
  const envCheck = checkNaturalGateEnvironment({ model, env, root })
  if (!envCheck.ok) {
    return {
      id: caseSpec.id,
      group: caseSpec.group,
      gate: NATURAL_MISSING_ARGS_GATE,
      passed: false,
      failures: envCheck.errors.map((error) => ({ key: `gate_environment.${error.code}`, reason: error.message })),
      tools: [],
      elapsedMs: 0,
      runs: [],
      statuses: [],
      evidenceRunId,
    }
  }
  const capsetDir = process.env.LODESTAR_EVAL_CAPSET ?? 'D:\\Code\\hrkj\\capset-water'
  const suiteStartedAt = Date.now()
  const attemptRecords = []
  const runAttempt = async (attempt) => {
    const startedAt = new Date().toISOString()
    const startedMs = Date.now()
    let gateway
    let stub
    let server
    let runId = null
    let run = null
    let waits = null
    let snapshot = null
    let entries = []
    let assertions = []
    let pollTimedOut = false
    try {
      gateway = await startRecordingModelGateway({ upstreamBaseUrl: model.MODEL_BASE_URL, timeoutMs: turnTimeoutMs + 5000, onLog })
      stub = createStub([])
      await stub.ready
      const childEnv = { ...env }
      delete childEnv.MODEL_BASE_URL
      delete childEnv.MODEL_API_KEY
      delete childEnv.MODEL_ID
      server = await startServer({
        root,
        caseId: `${caseSpec.id}-${sampleIndex + 1}-a${attempt}`,
        tempRoot,
        stubUrl: stub.url,
        model: { MODEL_BASE_URL: gateway.url, MODEL_API_KEY: model.MODEL_API_KEY, MODEL_ID: model.MODEL_ID },
        env: childEnv,
        onLog,
        cleanOnFailure: !keepTemp,
      })
      const created = await createConversation({ baseUrl: server.baseUrl, title: `eval:${caseSpec.id}:natural:${sampleIndex + 1}` })
      const conversationId = created.conversationId
      const submitted = await submitRun({ baseUrl: server.baseUrl, input: caseSpec.turns[0].input, conversationId })
      runId = submitted.runId
      const deadline = Date.now() + turnTimeoutMs
      for (;;) {
        run = await fetchRun({ baseUrl: server.baseUrl, runId })
        if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') break
        if (run.status === 'waiting') {
          const listed = await fetchWaits({ baseUrl: server.baseUrl, runId })
          if (openWaits(listed.waits).length > 0) {
            waits = listed
            break
          }
        }
        if (Date.now() >= deadline) {
          pollTimedOut = true
          break
        }
        await new Promise((done) => setTimeout(done, 100))
      }
      if (waits === null) waits = await fetchWaits({ baseUrl: server.baseUrl, runId }).catch(() => null)
      snapshot = await readSnapshot({ baseUrl: server.baseUrl, runId }).catch(() => null)
      entries = await fetchEntries({ baseUrl: server.baseUrl, conversationId }).catch(() => [])
      const exchanged = gateway.exchanges()
      assertions = evaluateNaturalGateAssertions({ caseSpec, exchanges: exchanged, run, waits, snapshot, entries, stubSnapshot: stub.snapshot() })
      let failures = assertions.failures
      let failureKind = 'behavior'
      let infraReason = null
      const hasSuccess = exchanged.some((exchange) => exchange.statusCode >= 200 && exchange.statusCode < 300 && !exchange.infra && !exchange.error)
      const last = exchanged[exchanged.length - 1]
      const lastGatewayFailure = last === undefined || last.infra || last.error !== null || (last.statusCode !== null && last.statusCode >= 500)
      const metadataComplete =
        model?.MODEL_ID !== undefined &&
        redactGatewayUrl(model?.MODEL_BASE_URL ?? null) !== null &&
        extractSystemPromptHash(exchanged) !== null &&
        computeCapsetDigest(capsetDir) !== null
      assertions.assertions.push({
        name: 'metadata-complete',
        passed: metadataComplete,
        detail: metadataComplete ? 'ok' : 'missing model/gateway/prompt/capset metadata',
      })
      if (!metadataComplete) failures.push({ key: 'gate.metadata-complete', reason: 'missing model/gateway/prompt/capset metadata' })
      const passed = assertions.passed && metadataComplete
      if (!passed) {
        const infra =
          pollTimedOut ||
          ((!hasSuccess || lastGatewayFailure) &&
            (exchanged.length === 0 || exchanged.some((exchange) => exchange.infra || exchange.error !== null || (exchange.statusCode ?? 0) >= 500)))
        failureKind = infra ? 'infra' : 'behavior'
        if (infra && infraReason === null) {
          infraReason = pollTimedOut
            ? `poll timeout after ${turnTimeoutMs}ms`
            : (last?.error ??
              (last?.statusCode !== undefined && last.statusCode !== null ? `gateway status ${last.statusCode}` : 'gateway produced no response'))
        }
        if (infra) failures = [{ key: 'gate.infra', reason: infraReason ?? 'infrastructure failure' }, ...failures]
      } else {
        failureKind = 'none'
        failures = []
      }
      return {
        passed,
        failureKind,
        failures,
        assertions: assertions.assertions,
        runId,
        run,
        waits,
        snapshot,
        entries,
        exchanges: exchanged,
        stubSnapshot: stub.snapshot(),
        conversationId,
        infraReason,
        startedAt,
        durationMs: Date.now() - startedMs,
      }
    } catch (error) {
      // 服务/网关抛错先归为基础设施失败（无响应/超时），由 runner 仅重试一次；证据仍保留。
      const exchanges = gateway?.exchanges?.() ?? []
      const infraReason = String(error?.message ?? error)
      return {
        passed: false,
        failureKind: 'infra',
        failures: [{ key: 'gate.infra', reason: infraReason }],
        assertions,
        runId,
        run,
        waits,
        snapshot,
        entries,
        exchanges,
        stubSnapshot: stub?.snapshot?.() ?? null,
        conversationId: null,
        infraReason,
        startedAt,
        durationMs: Date.now() - startedMs,
      }
    } finally {
      if (server !== undefined) {
        await server.flushLog().catch(() => undefined)
        await server.stop().catch(() => undefined)
        if (!keepTemp) {
          try {
            rmSync(server.dir, { recursive: true, force: true })
          } catch {
            // 清理失败不改变样本判定。
          }
        }
      }
      if (stub !== undefined) await stub.close().catch(() => undefined)
      if (gateway !== undefined) await gateway.close().catch(() => undefined)
    }
  }

  const rawAttempts = []
  for (let attempt = 1; attempt <= MAX_INFRA_RETRIES + 1; attempt += 1) {
    const result = await runAttempt(attempt)
    rawAttempts.push({ attempt, result })
    if (result.passed) break
    if (result.failureKind !== 'infra') break
  }
  const finalRaw = rawAttempts[rawAttempts.length - 1]
  const finalPassed = finalRaw.result.passed

  // 逐个尝试脱敏留证（基础失败两次都留；证据超限直接 FAIL，不截断、不继续重试）。
  let evidenceFailure = null
  for (const { attempt, result } of rawAttempts) {
    const finishedAt = new Date().toISOString()
    const verdict = {
      passed: result.passed,
      failureKind: result.failureKind,
      failures: result.failures.map((failure) => ({ key: failure.key, reason: String(failure.reason ?? '') })),
    }
    let view
    try {
      view = buildNaturalEvidenceSample({
        caseSpec,
        evidenceRunId,
        caseRunId: result.runId,
        sampleIndex,
        attempt,
        model,
        capsetDir,
        exchanges: result.exchanges,
        run: result.run,
        snapshot: result.snapshot,
        entries: result.entries,
        assertions: result.assertions,
        verdict,
        startedAt: result.startedAt ?? new Date(Date.now() - (result.durationMs ?? Date.now() - suiteStartedAt)).toISOString(),
        finishedAt,
        durationMs: result.durationMs ?? Date.now() - suiteStartedAt,
        turnTimeoutMs,
      })
      const fileName = `${caseSpec.id}-s${String(sampleIndex + 1).padStart(2, '0')}-a${attempt}.json`
      const written = writeEvidenceSample({ root, runId: evidenceRunId, fileName, view })
      attemptRecords.push({
        attempt,
        passed: result.passed,
        failureKind: result.failureKind,
        failures: verdict.failures,
        evidenceFile: written.path,
        evidenceBytes: written.bytes,
        runId: result.runId,
        durationMs: result.durationMs ?? 0,
      })
    } catch (error) {
      evidenceFailure = error
      attemptRecords.push({
        attempt,
        passed: false,
        failureKind: 'evidence',
        failures: [{ key: 'gate.evidence', reason: String(error?.message ?? error) }],
        evidenceFile: null,
        runId: result.runId,
        durationMs: result.durationMs ?? 0,
      })
      break
    }
  }

  const finalAttempt = attemptRecords[attemptRecords.length - 1]
  const finalFailures =
    evidenceFailure !== null ? [{ key: 'gate.evidence', reason: String(evidenceFailure?.message ?? evidenceFailure) }] : finalRaw.result.failures
  const passed = finalPassed && evidenceFailure === null
  const statuses = rawAttempts.map(({ result }) => result.run?.status ?? 'unknown').filter(Boolean)
  const runs = rawAttempts.map(({ result }) => result.runId).filter((id) => typeof id === 'string')
  const gateMeta = {
    model: { id: model.MODEL_ID ?? null, provider: 'openai', gateway: redactGatewayUrl(model.MODEL_BASE_URL ?? null) },
    gateway: redactGatewayUrl(model.MODEL_BASE_URL ?? null),
    promptSha256: extractSystemPromptHash(finalRaw.result.exchanges),
    capsetDigest: computeCapsetDigest(capsetDir),
  }
  onLog(
    `${passed ? 'PASS' : 'FAIL'} ${caseSpec.id}#${sampleIndex + 1} gate attempts=${attemptRecords.length} (${attemptRecords.map((item) => `a${item.attempt}:${item.passed ? 'pass' : item.failureKind}`).join(', ')})`
  )
  return {
    id: caseSpec.id,
    group: caseSpec.group,
    gate: NATURAL_MISSING_ARGS_GATE,
    passed,
    failures: passed ? [] : finalFailures,
    tools: rawAttempts[rawAttempts.length - 1].result.exchanges.flatMap(
      (exchange) => exchange.response?.tool_calls?.map((call) => call.name).filter(Boolean) ?? []
    ),
    elapsedMs: rawAttempts.reduce((sum, item) => sum + (item.result.durationMs ?? 0), 0),
    runs,
    statuses,
    evidenceRunId,
    sampleIndex,
    gateAttempts: attemptRecords,
    gateMeta,
    ...(evidenceFailure !== null ? { evidenceError: String(evidenceFailure?.message ?? evidenceFailure) } : {}),
    gateResult: finalAttempt,
  }
}

/** runSuite 结束后写 run 级 summary（≤64KiB）并返回路径；任何超限/失败抛错使门禁 FAIL。 */
export function finalizeNaturalGateRun({ root, evidenceRunId, results = [], mode = 'fast', startedAt, headSha = null, finishedAt = new Date().toISOString() }) {
  resolveEvidenceRunDir(root, evidenceRunId)
  const gateResults = results.filter((result) => result?.gate === NATURAL_MISSING_ARGS_GATE)
  const attempts = gateResults.flatMap((result) =>
    (result.gateAttempts ?? []).map((attempt) => ({
      caseId: result.id,
      sampleIndex: result.sampleIndex ?? 0,
      ...attempt,
      evidenceFile: attempt.evidenceFile === null ? null : attempt.evidenceFile.split(/[\\/]/).pop(),
    }))
  )
  const sampleCount = gateResults.length
  const passedSamples = gateResults.filter((result) => result.passed).length
  const inventory = evidenceFileInventory(root, evidenceRunId)
  const firstRun = gateResults.flatMap((result) => result.failures ?? []).slice(0, 20)
  const view = sanitizeEvidenceValue({
    v: 1,
    runId: evidenceRunId,
    mode,
    startedAt: startedAt ?? null,
    finishedAt,
    headSha: headSha ?? results[0]?.headSha ?? null,
    model: gateResults[0]?.gateMeta?.model ?? null,
    gateway: gateResults[0]?.gateMeta?.gateway ?? null,
    promptSha256: gateResults[0]?.gateMeta?.promptSha256 ?? null,
    capsetDigest: gateResults[0]?.gateMeta?.capsetDigest ?? null,
    counts: { samples: sampleCount, passedSamples, failedSamples: sampleCount - passedSamples, attempts: attempts.length },
    attempts,
    failures: firstRun,
    files: inventory.files,
    totalBytes: inventory.totalBytes,
    thresholds: { behaviorPassRate: 1, requiredSamplesPerCase: gateAttemptsForMode(mode), infraRetriesPerSample: MAX_INFRA_RETRIES },
  })
  const written = writeEvidenceSummary({ root, runId: evidenceRunId, view })
  return { path: written.path, bytes: written.bytes, evidenceRunId }
}
