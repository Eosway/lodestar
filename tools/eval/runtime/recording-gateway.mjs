/** 透明记录型模型网关（v2 runtime 与 legacy gate 共用，无状态/无内部产品依赖）。 */
import { createServer as createHttpServer } from 'node:http'

import { listenLoopbackHttpServer } from './loopback.mjs'
import { sha256Hex } from '../evidence/shared.mjs'

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
  if (trimmed.length === 0) return { response, hidden, invalid: true, invalidReason: 'empty_body' }
  let invalidReason = null
  let parsedChunkCount = 0
  const responseItems = new Map()
  let responsesMode = false
  let responseStatus = null
  let responseIncompleteReason = null
  const ensureResponseItem = (index) => {
    let slot = responseItems.get(index)
    if (slot === undefined) {
      slot = { type: '', id: null, callId: null, name: '', content: '', args: '', hasFull: false }
      responseItems.set(index, slot)
    }
    return slot
  }
  const pushReasoningHidden = (item) => {
    if (!isPlainObject(item)) return
    for (const key of ['summary', 'content', 'encrypted_content', 'text']) {
      if (item[key] !== undefined && item[key] !== null && item[key] !== '') pushHiddenMeta(hidden, item[key])
    }
  }
  const extractResponsesMessageText = (content) => {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    let out = ''
    for (const block of content) {
      if (!isPlainObject(block)) continue
      const blockType = String(block.type ?? '').toLowerCase()
      if (blockType === 'output_text' || blockType === 'text') {
        if (typeof block.text === 'string') out += block.text
      } else if (blockType === 'refusal') {
        if (typeof block.refusal === 'string') out += block.refusal
        else if (typeof block.text === 'string') out += block.text
      } else if (blockType === 'reasoning' || blockType === 'redacted_thinking' || blockType === 'thinking') {
        pushHiddenMeta(hidden, block)
      }
    }
    return out
  }
  const applyFullResponseItem = (index, item) => {
    if (!isPlainObject(item)) return
    const itemType = typeof item.type === 'string' ? item.type : ''
    if (itemType === 'reasoning') {
      responsesMode = true
      pushReasoningHidden(item)
      return
    }
    responsesMode = true
    const slot = ensureResponseItem(index)
    slot.type = itemType
    slot.hasFull = true
    if (typeof item.id === 'string') slot.id = item.id
    if (typeof item.call_id === 'string' && item.call_id.length > 0) slot.callId = item.call_id
    if (typeof item.name === 'string') slot.name = item.name
    if (itemType === 'message') {
      slot.content = extractResponsesMessageText(item.content)
    } else if (itemType === 'function_call' || itemType === 'custom_tool_call') {
      const raw = itemType === 'custom_tool_call' ? item.input : item.arguments
      if (typeof raw === 'string' || isPlainObject(raw)) slot.args = raw
    }
  }
  const applyFullResponse = (payload) => {
    if (!isPlainObject(payload)) return
    responsesMode = true
    if (typeof payload.status === 'string') responseStatus = payload.status
    if (isPlainObject(payload.incomplete_details) && typeof payload.incomplete_details.reason === 'string') {
      responseIncompleteReason = payload.incomplete_details.reason
    }
    if (payload.usage !== undefined) response.usage = normalizeUsage(payload.usage) ?? response.usage
    if (Array.isArray(payload.output)) {
      for (let index = 0; index < payload.output.length; index += 1) applyFullResponseItem(index, payload.output[index])
    }
  }
  const handleResponsesEvent = (payload) => {
    const type = typeof payload.type === 'string' ? payload.type : ''
    responsesMode = true
    const index = Number.isInteger(payload.output_index) ? payload.output_index : 0
    if (type === 'response.output_item.added') {
      const item = payload.item
      if (isPlainObject(item)) {
        if (item.type === 'reasoning') {
          pushReasoningHidden(item)
        } else {
          const slot = ensureResponseItem(index)
          if (typeof item.type === 'string') slot.type = item.type
          if (typeof item.id === 'string') slot.id = item.id
          if (typeof item.call_id === 'string' && item.call_id.length > 0) slot.callId = item.call_id
          if (typeof item.name === 'string') slot.name = item.name
        }
      }
      return
    }
    if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
      const delta = typeof payload.delta === 'string' ? payload.delta : ''
      if (delta.length > 0) ensureResponseItem(index).content += delta
      return
    }
    if (type === 'response.output_text.done') {
      const slot = ensureResponseItem(index)
      if (typeof payload.text === 'string') slot.content = payload.text
      return
    }
    if (type === 'response.function_call_arguments.delta' || type === 'response.custom_tool_call_input.delta') {
      const delta = typeof payload.delta === 'string' ? payload.delta : ''
      if (delta.length > 0) ensureResponseItem(index).args += delta
      return
    }
    if (type === 'response.function_call_arguments.done') {
      if (typeof payload.arguments === 'string') ensureResponseItem(index).args = payload.arguments
      return
    }
    if (type === 'response.custom_tool_call_input.done') {
      if (typeof payload.input === 'string' || isPlainObject(payload.input)) ensureResponseItem(index).args = payload.input
      return
    }
    if (type === 'response.output_item.done') {
      applyFullResponseItem(index, payload.item)
      return
    }
    if (
      type === 'response.reasoning_summary_text.delta' ||
      type === 'response.reasoning_text.delta' ||
      type === 'response.reasoning_summary_text.done' ||
      type === 'response.reasoning_text.done' ||
      type === 'response.reasoning_summary_part.done'
    ) {
      if (payload.delta !== undefined) pushHiddenMeta(hidden, payload.delta)
      else if (payload.text !== undefined) pushHiddenMeta(hidden, payload.text)
      else if (payload.part !== undefined) pushHiddenMeta(hidden, payload.part)
      return
    }
    if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
      applyFullResponse(payload.response ?? payload)
      if (type === 'response.completed')
        responseStatus = isPlainObject(payload.response) && typeof payload.response.status === 'string' ? payload.response.status : 'completed'
      else if (type === 'response.incomplete') responseStatus = 'incomplete'
      else responseStatus = 'failed'
      return
    }
    if (type === 'response.failed' || type === 'response.error' || type === 'error') {
      responseStatus = 'failed'
      return
    }
  }
  const parseChunk = (payload) => {
    if (!isPlainObject(payload)) return false
    if (payload.object === 'response' && Array.isArray(payload.output)) {
      applyFullResponse(payload)
      return true
    }
    if (typeof payload.type === 'string' && (payload.type.startsWith('response.') || payload.type === 'error')) {
      handleResponsesEvent(payload)
      return true
    }
    if (!Array.isArray(payload.choices)) return false
    if (payload.usage !== undefined) response.usage = normalizeUsage(payload.usage) ?? response.usage
    const choices = payload.choices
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
    return true
  }

  if (trimmed.startsWith('data:') || /text\/event-stream/i.test(contentType) || /^\s*event:/m.test(trimmed)) {
    let parseFailed = false
    let sawDataPayload = false
    for (const line of trimmed.split(/\r?\n/)) {
      const trimmedLine = line.trimStart()
      if (!trimmedLine.startsWith('data:')) continue
      const payload = trimmedLine.slice(5).trim()
      if (payload.length === 0 || payload === '[DONE]') continue
      sawDataPayload = true
      try {
        if (parseChunk(JSON.parse(payload))) parsedChunkCount += 1
      } catch {
        // 不保留原文，但必须把解析失败传给上层 fail-closed。
        parseFailed = true
      }
    }
    if (parseFailed) invalidReason = 'malformed_json'
    else if (parsedChunkCount === 0) invalidReason = sawDataPayload ? 'unrecognized_response' : 'empty_response'
  } else {
    try {
      if (parseChunk(JSON.parse(trimmed))) parsedChunkCount += 1
      else invalidReason = 'unrecognized_response'
    } catch {
      // 非 JSON 文本不把原文放入 allowlist 响应，但标记为无法解析。
      invalidReason = 'malformed_json'
    }
  }
  if (responsesMode) {
    let content = ''
    const toolCalls = []
    const slots = Array.from(responseItems.entries())
      .sort((left, right) => left[0] - right[0])
      .map((entry) => entry[1])
    for (const slot of slots) {
      if (slot.type === 'message') content += slot.content
      else if (slot.type === 'function_call' || slot.type === 'custom_tool_call') {
        toolCalls.push({ id: slot.callId ?? slot.id ?? null, name: slot.name, arguments: slot.args ?? '' })
      }
    }
    response.content = content
    response.tool_calls = toolCalls.map((call) => ({
      id: call.id ?? null,
      name: typeof call.name === 'string' ? call.name.trim() : '',
      arguments: parseToolArguments(call.arguments),
    }))
    if (responseStatus === 'completed') {
      response.finish_reason = response.tool_calls.length > 0 ? 'tool_calls' : 'stop'
    } else if (responseStatus === 'incomplete') {
      response.finish_reason =
        responseIncompleteReason === 'max_output_tokens' ? 'length' : responseIncompleteReason === 'content_filter' ? 'content_filter' : 'incomplete'
    } else if (responseStatus === 'failed') {
      response.finish_reason = 'failed'
    } else if (response.tool_calls.length > 0) {
      response.finish_reason = 'tool_calls'
    }
  } else {
    response.tool_calls = response.tool_calls.map((call) => ({
      id: call.id ?? null,
      name: typeof call.name === 'string' ? call.name.trim() : '',
      arguments: parseToolArguments(call.arguments),
    }))
  }
  if (invalidReason === null) {
    const hasVisibleOutput = response.content.length > 0 || response.tool_calls.length > 0
    // A legal empty assistant message is distinguishable from a broken stream by an explicit
    // terminal finish_reason; neither content, tool_calls nor finish_reason means no response.
    if (!hasVisibleOutput && response.finish_reason === null) invalidReason = 'empty_response'
  }
  return { response, hidden, invalid: invalidReason !== null, invalidReason }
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
        invalidResponse: false,
        invalidReason: null,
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
          exchange.invalidResponse = parsed.invalid === true
          exchange.invalidReason = parsed.invalidReason ?? null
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
  const address = await listenLoopbackHttpServer(server)
  const port = typeof address === 'object' && address !== null ? address.port : 0
  if (!Number.isInteger(port) || port <= 0) throw new Error('recording model gateway failed to bind a loopback port')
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
