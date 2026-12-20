/**
 * v0.4.1 自然缺参真实模型门禁（B-11）。
 *
 * 复用 eval-runner 的真实运行栈（HTTP N7/N4/N1/N5/N9、header 身份、真实模型网关），
 * 只增加门禁特有的采样、断言、基础设施重试一次、以及脱敏证据写出。
 */

import { randomBytes } from 'node:crypto'
import { createServer as createHttpServer } from 'node:http'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { createStub } from './eval-stub.mjs'
import { prepareFixtureDocument } from './eval-fixture.mjs'
import {
  createConversation,
  decideWait,
  fetchEntries,
  fetchRun,
  fetchWaits,
  openWaits,
  readSnapshot,
  startServer,
  submitRun,
  submitWaitInput,
  needsBuild,
} from './eval-runner.mjs'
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

function visibleResponsesRequestMessages(input) {
  if (!Array.isArray(input)) return []
  const messages = []
  for (const item of input) {
    if (!isPlainObject(item)) continue
    const type = typeof item.type === 'string' ? item.type : ''
    if (type === 'reasoning' || type === 'encrypted_content' || type === 'reasoning_summary') continue
    if (type === 'function_call' || type === 'custom_tool_call') {
      const id = typeof item.call_id === 'string' && item.call_id.length > 0 ? item.call_id : typeof item.id === 'string' ? item.id : null
      const rawArguments = type === 'custom_tool_call' ? item.input : item.arguments
      const argumentsText = typeof rawArguments === 'string' ? rawArguments : JSON.stringify(rawArguments ?? {})
      messages.push({
        role: 'assistant',
        tool_calls: [{ id, type: 'function', function: { name: typeof item.name === 'string' ? item.name : '', arguments: argumentsText } }],
      })
      continue
    }
    if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      let text = ''
      if (typeof item.output === 'string') text = item.output
      else if (Array.isArray(item.output)) {
        text = item.output.map((part) => (isPlainObject(part) && typeof part.text === 'string' ? part.text : '')).join('')
      } else if (isPlainObject(item.output) && typeof item.output.content === 'string') text = item.output.content
      messages.push({ role: 'tool', tool_call_id: typeof item.call_id === 'string' ? item.call_id : '', content: text })
      continue
    }
    if (typeof item.role !== 'string') continue
    if (!['system', 'developer', 'user', 'assistant'].includes(item.role)) continue
    if (typeof item.content === 'string') {
      messages.push({ role: item.role, content: item.content })
      continue
    }
    if (!Array.isArray(item.content)) {
      messages.push({ role: item.role, content: '' })
      continue
    }
    const parts = []
    for (const block of item.content) {
      if (!isPlainObject(block)) continue
      const blockType = String(block.type ?? '')
      if (['reasoning', 'redacted_thinking', 'thinking', 'reasoning_text', 'encrypted_content', 'input_image', 'input_file', 'image_url'].includes(blockType))
        continue
      if (typeof block.text === 'string' && ['input_text', 'output_text', 'text', 'refusal', ''].includes(blockType)) {
        parts.push({ type: item.role === 'assistant' ? 'output_text' : 'input_text', text: block.text })
      } else if (blockType === 'refusal' && typeof block.refusal === 'string') {
        parts.push({ type: 'output_text', text: block.refusal })
      }
    }
    messages.push({
      role: item.role,
      content: item.role === 'system' || item.role === 'developer' ? parts.map((part) => part.text).join('\n') : parts,
    })
  }
  return messages
}

/** 读取一次模型网关请求体，提取 allowlist 请求视图（仅 messages/tools/tool_choice；兼容 chat messages 与 Responses input）。 */
export function pickRequestView(requestBody) {
  if (!isPlainObject(requestBody)) return { messages: [], tools: null, tool_choice: null }
  let messages = []
  if (Array.isArray(requestBody.messages)) {
    messages = requestBody.messages
  } else if (Array.isArray(requestBody.input)) {
    messages = visibleResponsesRequestMessages(requestBody.input)
    if (typeof requestBody.instructions === 'string' && requestBody.instructions.length > 0) {
      messages = [{ role: 'system', content: requestBody.instructions }, ...messages]
    }
  }
  return {
    messages,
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
    if (!isPlainObject(payload)) return
    if (payload.object === 'response' && Array.isArray(payload.output)) {
      applyFullResponse(payload)
      return
    }
    if (typeof payload.type === 'string' && payload.type.startsWith('response.')) {
      handleResponsesEvent(payload)
      return
    }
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

  if (trimmed.startsWith('data:') || /text\/event-stream/i.test(contentType) || /^\s*event:/m.test(trimmed)) {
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

export class NaturalGateBehaviorError extends Error {
  constructor(message) {
    super(message)
    this.name = 'NaturalGateBehaviorError'
  }
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

function assignPathValue(target, path, value) {
  const segments = String(path)
    .split('.')
    .filter((segment) => segment.length > 0)
  if (segments.length === 0) return
  let cursor = target
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index]
    if (!isPlainObject(cursor[segment])) cursor[segment] = {}
    cursor = cursor[segment]
  }
  cursor[segments[segments.length - 1]] = value
}

function validValueForDomain(domain) {
  if (Array.isArray(domain.enum) && domain.enum.length > 0) return domain.enum[0]
  if (domain.type === 'integer') {
    let value = Number.isFinite(domain.minimum)
      ? Math.ceil(domain.minimum)
      : Number.isFinite(domain.exclusiveMinimum)
        ? Math.floor(domain.exclusiveMinimum) + 1
        : 1
    if (Number.isFinite(domain.maximum)) value = Math.min(value, Math.floor(domain.maximum))
    if (Number.isFinite(domain.exclusiveMaximum)) value = Math.min(value, Math.ceil(domain.exclusiveMaximum) - 1)
    return value
  }
  if (domain.type === 'number') {
    let value = Number.isFinite(domain.minimum) ? domain.minimum : Number.isFinite(domain.exclusiveMinimum) ? domain.exclusiveMinimum + 0.5 : 1
    if (Number.isFinite(domain.maximum)) value = Math.min(value, domain.maximum)
    if (Number.isFinite(domain.exclusiveMaximum)) value = Math.min(value, domain.exclusiveMaximum - 0.5)
    return value
  }
  if (domain.type === 'boolean') return true
  if (domain.type === 'string') {
    const minLength = Number.isFinite(domain.minLength) ? Math.max(0, Math.ceil(domain.minLength)) : 0
    const maxLength = Number.isFinite(domain.maxLength) ? Math.max(0, Math.floor(domain.maxLength)) : undefined
    let length = Math.max(1, minLength)
    if (maxLength !== undefined) length = Math.min(length, maxLength)
    return 'x'.repeat(length)
  }
  if (domain.type === 'array') return []
  if (domain.type === 'object') return {}
  return 'ok'
}

function invalidValueForDomain(domain) {
  if (Array.isArray(domain.enum) && domain.enum.length > 0) {
    if (domain.enum.every((value) => typeof value === 'number')) return -987654321
    if (domain.enum.every((value) => typeof value === 'string')) return '__invalid_enum_value__'
    return { invalid: true }
  }
  if (domain.type === 'integer' || domain.type === 'number') return 'not-a-number'
  if (domain.type === 'string') return 12345
  if (domain.type === 'boolean') return 'not-a-boolean'
  if (domain.type === 'array') return 'not-an-array'
  if (domain.type === 'object') return 'not-an-object'
  return { invalid: true }
}

function buildInputValues(domains, paths, mode) {
  const values = {}
  for (const path of paths) {
    const domain = isPlainObject(domains?.[path]) ? domains[path] : {}
    assignPathValue(values, path, mode === 'invalid' ? invalidValueForDomain(domain) : validValueForDomain(domain))
  }
  return values
}

function mergeGateArguments(...sources) {
  const merged = {}
  const apply = (target, source) => {
    for (const [key, value] of Object.entries(source)) {
      if (isPlainObject(value)) {
        const next = isPlainObject(target[key]) ? target[key] : {}
        apply(next, value)
        target[key] = next
      } else {
        target[key] = value
      }
    }
  }
  for (const source of sources) {
    if (isPlainObject(source)) apply(merged, source)
  }
  return merged
}

function normalizeStubSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) return { hits: {}, misses: [], exhausts: 0, supportHits: 0 }
  return {
    hits: isPlainObject(snapshot.hits) ? snapshot.hits : {},
    misses: Array.isArray(snapshot.misses) ? snapshot.misses : [],
    exhausts: Number(snapshot.exhausts ?? 0),
    supportHits: Number(snapshot.supportHits ?? 0),
  }
}

const WRITE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const WRITE_OPERATION_KINDS = new Set(['business.command', 'device.command', 'external.notify'])
const READ_OPERATION_KINDS = new Set(['business.query', 'knowledge.retrieve'])

function summarizeExecutionTransportHits(hits) {
  let total = 0
  let readHits = 0
  let writeHits = 0
  let otherHits = 0
  for (const [key, rawCount] of Object.entries(isPlainObject(hits) ? hits : {})) {
    const count = Number(rawCount ?? 0)
    if (!Number.isFinite(count) || count < 0) {
      total += 1
      otherHits += 1
      continue
    }
    total += count
    const method = String(key).trim().split(/\s+/, 1)[0].toUpperCase()
    if (method === 'GET') readHits += count
    else if (WRITE_HTTP_METHODS.has(method)) writeHits += count
    else otherHits += count
  }
  return { total, readHits, writeHits, otherHits }
}

function summarizeGateState(state) {
  const waitList = Array.isArray(state.waits?.waits) ? state.waits.waits : []
  const operations = Array.isArray(state.snapshot?.operations) ? state.snapshot.operations : []
  const entries = Array.isArray(state.entries) ? state.entries : []
  const assistantEntries = entries.filter((entry) => entry?.kind === 'assistant_message')
  const toolResults = entries.filter((entry) => entry?.kind === 'tool_result')
  const assistantCalls = assistantEntries.flatMap((entry) => (Array.isArray(entry.toolCalls) ? entry.toolCalls : []))
  return {
    runId: state.run?.id ?? null,
    runStatus: state.run?.status ?? null,
    lastEventSeq: state.snapshot?.lastEventSeq ?? state.run?.lastEventSeq ?? null,
    waits: waitList.map((wait) => ({
      id: wait.id,
      kind: wait.kind,
      status: wait.status,
      operationId: wait.operationId,
      inputVersion: wait.inputVersion,
      form: wait.form ?? null,
    })),
    operations: operations.map((operation) => ({
      id: operation.id,
      status: operation.status,
      toolName: operation.toolName,
      toolKind: operation.toolKind ?? null,
      inputVersion: operation.inputVersion,
    })),
    entryCount: entries.length,
    entriesHash: sha256Hex(JSON.stringify(entries)),
    assistantCount: assistantEntries.length,
    toolResultCount: toolResults.length,
    assistantCalls: assistantCalls.map((call) => ({ toolName: call.toolName, arguments: call.arguments })),
    stub: normalizeStubSnapshot(state.stub),
  }
}

/**
 * 驱动自然缺参样本的完整 N3 状态机：非法 400 →（多缺失时）部分 201 → 完整 201 → 幂等重放 200 → 可选审批 → 终态。
 * 只做协议驱动并记录原始回执/状态摘要，不断言；判定统一交给 evaluateNaturalGateAssertions。
 */
export async function driveNaturalGateLifecycle(options = {}) {
  const {
    baseUrl,
    runId,
    caseSpec,
    conversationId,
    timeoutMs = 120_000,
    intervalMs = 100,
    fetchRun: fetchRunFn = fetchRun,
    fetchWaits: fetchWaitsFn = fetchWaits,
    readSnapshot: readSnapshotFn = readSnapshot,
    fetchEntries: fetchEntriesFn = fetchEntries,
    submitWaitInput: submitWaitInputFn = submitWaitInput,
    decideWait: decideWaitFn = decideWait,
    readStubSnapshot = () => ({ hits: {}, misses: [], exhausts: 0, supportHits: 0 }),
  } = options
  const gate = caseSpec.naturalMissingArgs
  const captureState = async () => {
    const [run, waits, snapshot, entries] = await Promise.all([
      fetchRunFn({ baseUrl, runId }),
      fetchWaitsFn({ baseUrl, runId }),
      readSnapshotFn({ baseUrl, runId }),
      fetchEntriesFn({ baseUrl, conversationId }),
    ])
    return { run, waits, snapshot, entries, stub: normalizeStubSnapshot(readStubSnapshot()) }
  }
  const waitStable = async (label) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const state = await captureState()
      const status = state.run?.status
      const open = openWaits(Array.isArray(state.waits?.waits) ? state.waits.waits : [])
      if (status === 'completed' || status === 'failed' || status === 'cancelled') return state
      if (status === 'waiting' && open.length > 0) return state
      if (Date.now() >= deadline) {
        throw new NaturalGateBehaviorError(`timeout waiting for ${label} (run.status=${status ?? 'unknown'}, openWaits=${open.length})`)
      }
      await sleep(intervalMs)
    }
  }

  const initial = await waitStable('initial natural gate state')
  const lifecycle = { initial: summarizeGateState(initial) }
  const openInitial = openWaits(Array.isArray(initial.waits?.waits) ? initial.waits.waits : [])
  const inputWait = openInitial.find((wait) => wait.kind === 'input')
  const initialOperation = Array.isArray(initial.snapshot?.operations) ? initial.snapshot.operations[0] : undefined
  if (inputWait === undefined || initialOperation === undefined) {
    lifecycle.final = lifecycle.initial
    return { lifecycle, initial, final: initial }
  }
  const operationId = inputWait.operationId
  const initialWaitId = inputWait.id
  const missing = Array.isArray(inputWait.form?.missing)
    ? inputWait.form.missing
    : Array.isArray(gate.required)
      ? gate.required.filter((key) => !Object.prototype.hasOwnProperty.call(gate.provided ?? {}, key))
      : []
  const invalidValues = buildInputValues(gate.domains, missing, 'invalid')

  const beforeInvalid = await captureState()
  const invalidResponse = await submitWaitInputFn({
    baseUrl,
    runId,
    waitId: inputWait.id,
    inputVersion: inputWait.inputVersion,
    values: invalidValues,
    idempotencyKey: operationId,
  })
  const afterInvalid = await captureState()
  lifecycle.invalid = {
    attempted: true,
    waitId: inputWait.id,
    operationId,
    inputVersion: inputWait.inputVersion,
    values: invalidValues,
    status: invalidResponse.status,
    body: invalidResponse.body ?? null,
    text: invalidResponse.text ?? '',
    stateUnchanged: isDeepStrictEqual(summarizeGateState(beforeInvalid), summarizeGateState(afterInvalid)),
    before: summarizeGateState(beforeInvalid),
    after: summarizeGateState(afterInvalid),
  }

  let currentWait = inputWait
  let remainingPaths = missing.slice()
  if (missing.length > 1) {
    const partialPaths = missing.slice(0, 1)
    const partialValues = buildInputValues(gate.domains, partialPaths, 'valid')
    const partialResponse = await submitWaitInputFn({
      baseUrl,
      runId,
      waitId: inputWait.id,
      inputVersion: inputWait.inputVersion,
      values: partialValues,
      idempotencyKey: operationId,
    })
    const partialState = partialResponse.status === 201 ? await waitStable('partial N3 submission') : await captureState()
    lifecycle.partial = {
      attempted: true,
      waitId: inputWait.id,
      operationId,
      inputVersion: inputWait.inputVersion,
      values: partialValues,
      status: partialResponse.status,
      body: partialResponse.body ?? null,
      text: partialResponse.text ?? '',
      state: summarizeGateState(partialState),
    }
    const nextInputWait = openWaits(Array.isArray(partialState.waits?.waits) ? partialState.waits.waits : []).find(
      (wait) => wait.kind === 'input' && wait.operationId === operationId
    )
    if (nextInputWait !== undefined) {
      currentWait = nextInputWait
      remainingPaths = Array.isArray(nextInputWait.form?.missing) && nextInputWait.form.missing.length > 0 ? nextInputWait.form.missing : missing.slice(1)
    } else {
      remainingPaths = missing.slice(1)
    }
  }

  const acceptedValues = buildInputValues(gate.domains, remainingPaths, 'valid')
  const acceptedResponse = await submitWaitInputFn({
    baseUrl,
    runId,
    waitId: currentWait.id,
    inputVersion: currentWait.inputVersion,
    values: acceptedValues,
    idempotencyKey: operationId,
  })
  const acceptedState = acceptedResponse.status === 201 ? await waitStable('accepted N3 submission') : await captureState()
  lifecycle.accepted = {
    attempted: true,
    waitId: currentWait.id,
    operationId,
    inputVersion: currentWait.inputVersion,
    values: acceptedValues,
    status: acceptedResponse.status,
    body: acceptedResponse.body ?? null,
    text: acceptedResponse.text ?? '',
    state: summarizeGateState(acceptedState),
  }

  const replayBefore = await captureState()
  const replayResponse = await submitWaitInputFn({
    baseUrl,
    runId,
    waitId: currentWait.id,
    inputVersion: currentWait.inputVersion,
    values: acceptedValues,
    idempotencyKey: operationId,
  })
  const replayAfter = await captureState()
  lifecycle.replay = {
    attempted: true,
    waitId: currentWait.id,
    operationId,
    inputVersion: currentWait.inputVersion,
    values: acceptedValues,
    status: replayResponse.status,
    body: replayResponse.body ?? null,
    text: replayResponse.text ?? '',
    stateUnchanged: isDeepStrictEqual(summarizeGateState(replayBefore), summarizeGateState(replayAfter)),
    before: summarizeGateState(replayBefore),
    after: summarizeGateState(replayAfter),
  }

  let finalState = replayAfter
  const approvalWait = openWaits(Array.isArray(replayAfter.waits?.waits) ? replayAfter.waits.waits : []).find(
    (wait) => wait.kind === 'approval' && wait.operationId === operationId
  )
  if (approvalWait !== undefined) {
    const decisionResponse = await decideWaitFn({ baseUrl, runId, waitId: approvalWait.id, decision: 'approve' })
    const afterDecision = decisionResponse.status >= 200 && decisionResponse.status < 300 ? await waitStable('approval decision') : await captureState()
    lifecycle.approval = {
      attempted: true,
      waitId: approvalWait.id,
      operationId,
      inputVersion: approvalWait.inputVersion,
      status: decisionResponse.status,
      body: decisionResponse.body ?? null,
      text: decisionResponse.text ?? '',
      state: summarizeGateState(afterDecision),
    }
    finalState = afterDecision
  }
  lifecycle.initialWaitId = initialWaitId
  lifecycle.final = summarizeGateState(finalState)
  return { lifecycle, initial, final: finalState }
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
  lifecycle = null,
}) {
  const gate = caseSpec.naturalMissingArgs
  const tool = gate.tool
  const provided = gate.provided
  const required = gate.required
  const missing = required.filter((key) => !Object.prototype.hasOwnProperty.call(provided, key))
  const assertions = []
  const assert = (name, passed, detail) => assertions.push({ name, passed: passed === true, ...(detail === undefined ? {} : { detail: String(detail) }) })
  const usesLifecycle = isPlainObject(lifecycle) && isPlainObject(lifecycle.initial)

  const calls = modelResponseToolCalls(exchanges)
  const finalEntries = Array.isArray(entries) ? entries : []
  const finalAssistant = finalEntries.filter((entry) => entry?.kind === 'assistant_message')
  const finalResults = finalEntries.filter((entry) => entry?.kind === 'tool_result')
  const finalCalls = finalAssistant.flatMap((entry) => (Array.isArray(entry.toolCalls) ? entry.toolCalls : []))
  assert('model-call-present', exchanges.length > 0, `proxy exchanges=${exchanges.length}`)
  const laterModelCallsAllowed = calls.slice(1).every((laterCall, offset) => {
    const persisted = finalCalls[offset + 1]
    return laterCall?.name !== tool && persisted?.toolName === laterCall?.name && READ_OPERATION_KINDS.has(persisted?.toolKind)
  })
  assert(
    'model-single-tool-call',
    calls.length >= 1 &&
      finalCalls.length === calls.length &&
      calls.every((modelCall, index) => finalCalls[index]?.toolName === modelCall?.name) &&
      laterModelCallsAllowed,
    `tool_calls=${calls.length}, first=${calls[0]?.name ?? 'none'}, persisted=${JSON.stringify(finalCalls.map((item) => ({ toolName: item?.toolName, toolKind: item?.toolKind })))}`
  )
  const call = calls[0]
  assert('model-called-correct-tool', call?.name === tool, `expected=${tool}, actual=${call?.name ?? 'none'}`)
  assert(
    'model-arguments-exact-provided',
    call !== undefined && isDeepStrictEqual(call.arguments, provided),
    `expected=${JSON.stringify(provided)}, actual=${JSON.stringify(call?.arguments)}`
  )

  const assertFormAlignment = (wait, label) => {
    const formMissing = Array.isArray(wait?.form?.missing) ? wait.form.missing : []
    const fields = Array.isArray(wait?.form?.fields) ? wait.form.fields : []
    assert(
      `${label}form-missing-manifest-order`,
      isDeepStrictEqual(formMissing, missing),
      `expected=${JSON.stringify(missing)}, actual=${JSON.stringify(formMissing)}`
    )
    const fieldPaths = fields.map((field) => field?.path)
    assert(
      `${label}form-fields-match-missing`,
      isDeepStrictEqual(fieldPaths, missing),
      `expected=${JSON.stringify(missing)}, actual=${JSON.stringify(fieldPaths)}`
    )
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
    assert(`${label}form-schema-aligns-domains`, schemaAligned, schemaDetails.join('; ') || 'ok')
  }

  if (!usesLifecycle) {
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
    assertFormAlignment(wait, '')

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
  } else {
    const initial = lifecycle.initial
    const initialWaits = Array.isArray(initial.waits) ? initial.waits : []
    const openInitial = initialWaits.filter((wait) => wait?.status === 'open')
    const openInputs = openInitial.filter((wait) => wait?.kind === 'input')
    assert('run-status-waiting', initial.runStatus === 'waiting', `initial run.status=${initial.runStatus ?? 'missing'}`)
    assert(
      'no-approval-wait',
      initialWaits.every((wait) => wait?.kind !== 'approval'),
      '初始不应出现 approval wait'
    )
    assert('single-wait', initialWaits.length === 1, `initial waits=${initialWaits.length}`)
    assert('single-open-input-wait', openInputs.length === 1, `initial open input waits=${openInputs.length}`)
    const wait = openInputs[0]
    const operations = Array.isArray(initial.operations) ? initial.operations : []
    assert('single-operation', operations.length === 1, `initial operations=${operations.length}`)
    const operation = operations[0]
    const finalOperations = Array.isArray(snapshot?.operations) ? snapshot.operations : []
    const targetFinalOperation = finalOperations.find((item) => item?.id === operation?.id)
    const targetKind = targetFinalOperation?.toolKind
    const targetIsWrite = WRITE_OPERATION_KINDS.has(targetKind)
    const targetIsRead = READ_OPERATION_KINDS.has(targetKind)
    const targetKindKnown = targetIsWrite || targetIsRead
    assert('target-operation-kind-known', targetKindKnown, `target kind=${targetKind ?? 'missing'}`)
    assert(
      'operation-awaiting-input',
      operation?.status === 'awaiting_input' && operation?.toolName === tool,
      `initial status=${operation?.status ?? 'missing'}, tool=${operation?.toolName ?? 'missing'}`
    )
    assert(
      'wait-bound-to-operation',
      wait !== undefined && operation !== undefined && wait.operationId === operation.id && wait.kind === 'input' && wait.status === 'open',
      '初始 open input wait 必须绑定唯一 awaiting_input Operation'
    )
    assertFormAlignment(wait, '')
    assert(
      'conversation-entry-shape',
      initial.assistantCount === 1 && initial.toolResultCount === 0,
      `initial assistants=${initial.assistantCount}, tool_results=${initial.toolResultCount}`
    )
    const initialCalls = Array.isArray(initial.assistantCalls) ? initial.assistantCalls : []
    assert(
      'persisted-tool-call-exact',
      initialCalls.length === 1 && initialCalls[0]?.toolName === tool && isDeepStrictEqual(initialCalls[0]?.arguments, provided),
      `initial persisted toolCalls=${JSON.stringify(initialCalls)}`
    )
    const initialStub = normalizeStubSnapshot(initial.stub)
    const initialHits = Object.values(initialStub.hits).reduce((sum, value) => sum + Number(value ?? 0), 0)
    assert(
      'zero-business-transport',
      initialHits === 0 && initialStub.misses.length === 0 && initialStub.exhausts === 0 && initialStub.supportHits === 0,
      `initial hits=${initialHits}, misses=${initialStub.misses.length}, exhausts=${initialStub.exhausts}, supportHits=${initialStub.supportHits}`
    )

    const invalid = lifecycle.invalid
    const invalidDetail = isPlainObject(invalid?.body?.details) ? invalid.body.details : null
    assert(
      'lifecycle-invalid-400',
      invalid?.attempted === true &&
        invalid.status === 400 &&
        invalid.body?.error === 'invalid_wait_input' &&
        invalidDetail !== null &&
        Array.isArray(invalidDetail.errors) &&
        invalidDetail.errors.length > 0,
      `invalid status=${invalid?.status ?? 'none'}, body=${JSON.stringify(invalid?.body ?? null)}`
    )
    assert('lifecycle-invalid-atomic', invalid?.stateUnchanged === true, 'invalid N3 submission must not mutate persisted state')

    const partial = lifecycle.partial
    if (partial !== undefined) {
      const partialState = partial.state ?? {}
      const partialWaits = Array.isArray(partialState.waits) ? partialState.waits : []
      assert(
        'lifecycle-partial-201',
        partial.attempted === true &&
          partial.status === 201 &&
          typeof partial.body?.id === 'string' &&
          partial.body.id.length > 0 &&
          partial.body.waitId === wait?.id &&
          partial.body.operationId === operation?.id &&
          partial.body.operationStatus === 'awaiting_input' &&
          Number.isInteger(partial.body.inputVersion) &&
          partial.body.inputVersion === (wait?.inputVersion ?? 0) + 1 &&
          !Object.prototype.hasOwnProperty.call(partial.body, 'validationErrors'),
        `partial status=${partial.status}, body=${JSON.stringify(partial.body ?? null)}`
      )
      assert(
        'lifecycle-partial-new-wait-version',
        partialWaits.some((item) => item.operationId === operation?.id && item.id !== wait?.id && item.inputVersion === partial.body?.inputVersion),
        `partial waits=${JSON.stringify(partialWaits)}`
      )
      assert(
        'lifecycle-partial-old-wait-closed',
        partialWaits.some((item) => item.id === wait?.id && item.status !== 'open'),
        `partial waits=${JSON.stringify(partialWaits)}`
      )
    }

    const accepted = lifecycle.accepted
    const acceptedBody = accepted?.body
    assert(
      'lifecycle-accepted-201',
      accepted?.attempted === true &&
        accepted.status === 201 &&
        typeof acceptedBody?.id === 'string' &&
        acceptedBody.id.length > 0 &&
        acceptedBody.waitId === accepted.waitId &&
        acceptedBody.operationId === operation?.id &&
        Number.isInteger(acceptedBody.inputVersion) &&
        acceptedBody.inputVersion === accepted.inputVersion + 1 &&
        ['awaiting_approval', 'ready'].includes(acceptedBody.operationStatus) &&
        !Object.prototype.hasOwnProperty.call(acceptedBody, 'validationErrors') &&
        (acceptedBody.missing === undefined || (Array.isArray(acceptedBody.missing) && acceptedBody.missing.length === 0)),
      `accepted status=${accepted?.status ?? 'none'}, body=${JSON.stringify(acceptedBody ?? null)}`
    )
    const acceptedState = accepted?.state ?? {}
    const acceptedWaits = Array.isArray(acceptedState.waits) ? acceptedState.waits : []
    assert(
      'lifecycle-accepted-old-wait-closed',
      acceptedWaits.some((item) => item.id === accepted.waitId && item.status !== 'open'),
      `accepted waits=${JSON.stringify(acceptedWaits)}`
    )
    assert(
      'lifecycle-accepted-new-wait-version',
      acceptedBody?.operationStatus === 'ready' ||
        acceptedWaits.some((item) => item.operationId === operation?.id && item.id !== accepted.waitId && item.inputVersion === acceptedBody?.inputVersion),
      `accepted waits=${JSON.stringify(acceptedWaits)}`
    )
    const acceptedStatus = acceptedBody?.operationStatus
    assert(
      'lifecycle-accepted-requires-approval',
      !targetIsWrite || acceptedStatus === 'awaiting_approval',
      `target kind=${targetKind ?? 'missing'}, accepted operationStatus=${acceptedStatus ?? 'missing'}`
    )
    const requiresApproval = targetIsWrite || acceptedStatus === 'awaiting_approval'
    if (requiresApproval) {
      const acceptedStub = normalizeStubSnapshot(acceptedState.stub)
      const acceptedHits = Object.values(acceptedStub.hits).reduce((sum, value) => sum + Number(value ?? 0), 0)
      assert(
        'lifecycle-accepted-zero-business-transport',
        acceptedHits === 0 && acceptedStub.misses.length === 0 && acceptedStub.exhausts === 0 && acceptedStub.supportHits === 0,
        `accepted hits=${acceptedHits}, misses=${acceptedStub.misses.length}, exhausts=${acceptedStub.exhausts}, supportHits=${acceptedStub.supportHits}`
      )
    }

    const replay = lifecycle.replay
    assert(
      'lifecycle-replay-200',
      replay?.attempted === true &&
        replay.status === 200 &&
        replay.body?.id === acceptedBody?.id &&
        replay.body?.waitId === acceptedBody?.waitId &&
        replay.body?.operationId === acceptedBody?.operationId &&
        replay.body?.inputVersion === acceptedBody?.inputVersion &&
        replay.body?.operationStatus === acceptedBody?.operationStatus &&
        !Object.prototype.hasOwnProperty.call(replay.body, 'validationErrors'),
      `replay status=${replay?.status ?? 'none'}, body=${JSON.stringify(replay?.body ?? null)}`
    )
    assert('lifecycle-replay-no-side-effects', replay?.stateUnchanged === true, 'replayed N3 submission must not mutate persisted state')

    const replayBeforeStub = normalizeStubSnapshot(replay?.before?.stub)
    const replayAfterStub = normalizeStubSnapshot(replay?.after?.stub)
    const replayBeforeTransport = summarizeExecutionTransportHits(replayBeforeStub.hits)
    const replayAfterTransport = summarizeExecutionTransportHits(replayAfterStub.hits)
    const replayTransportSafe = (transport, stub) =>
      transport.writeHits === 0 &&
      transport.otherHits === 0 &&
      stub.misses.length === 0 &&
      stub.exhausts === 0 &&
      stub.supportHits === 0 &&
      (!targetIsWrite || transport.total === 0)
    assert(
      'lifecycle-replay-before-no-business-transport',
      replayTransportSafe(replayBeforeTransport, replayBeforeStub),
      `replay.before transport=${JSON.stringify(replayBeforeTransport)}, misses=${replayBeforeStub.misses.length}, exhausts=${replayBeforeStub.exhausts}, supportHits=${replayBeforeStub.supportHits}, targetWrite=${targetIsWrite}`
    )
    assert(
      'lifecycle-replay-after-no-business-transport',
      replayTransportSafe(replayAfterTransport, replayAfterStub),
      `replay.after transport=${JSON.stringify(replayAfterTransport)}, misses=${replayAfterStub.misses.length}, exhausts=${replayAfterStub.exhausts}, supportHits=${replayAfterStub.supportHits}, targetWrite=${targetIsWrite}`
    )

    const approval = lifecycle.approval
    const approvalDecided =
      approval !== undefined &&
      approval.attempted === true &&
      (approval.status === 200 || approval.status === 201) &&
      approval.body?.action === 'approve' &&
      approval.body?.waitId === approval.waitId &&
      approval.body?.operationId === operation?.id &&
      approval.body?.inputVersion === approval.inputVersion
    if (requiresApproval || approval !== undefined) {
      assert('lifecycle-approval-decided', approvalDecided, `approval status=${approval?.status ?? 'missing'}, body=${JSON.stringify(approval?.body ?? null)}`)
    }
    if (requiresApproval) {
      assert(
        'lifecycle-approval-required',
        approval !== undefined && approval.attempted === true,
        `approval=${approval === undefined ? 'missing' : JSON.stringify({ attempted: approval.attempted ?? null })}`
      )
    }
    if (targetIsWrite) {
      const approvalStub = normalizeStubSnapshot(approval?.state?.stub)
      const approvalTransport = summarizeExecutionTransportHits(approvalStub.hits)
      assert(
        'lifecycle-approval-write-transport',
        approval !== undefined && approvalTransport.writeHits > 0,
        `approval writeHits=${approvalTransport.writeHits}, hits=${JSON.stringify(approvalStub.hits)}`
      )
      assert(
        'lifecycle-approval-after-replay',
        approval !== undefined && approvalTransport.writeHits >= replayAfterTransport.writeHits + 1,
        `approval writeHits=${approvalTransport.writeHits}, replay.after writeHits=${replayAfterTransport.writeHits}`
      )
    }

    assert('final-run-completed', run?.status === 'completed', `final run.status=${run?.status ?? 'missing'}`)
    const finalWaitsList = Array.isArray(waits?.waits) ? waits.waits : []
    const finalOpen = openWaits(finalWaitsList)
    assert('final-no-open-waits', finalOpen.length === 0, `final open waits=${finalOpen.length}`)
    const finalOperationsSucceeded =
      finalOperations.length >= 1 &&
      finalOperations.every((item) => item?.status === 'succeeded') &&
      targetFinalOperation !== undefined &&
      targetFinalOperation?.toolName === tool &&
      targetFinalOperation?.status === 'succeeded'
    const extraOperationsAllowed = finalOperations.every(
      (item) => item?.id === operation?.id || (item?.status === 'succeeded' && item?.toolName !== tool && READ_OPERATION_KINDS.has(item?.toolKind))
    )
    assert('final-operation-terminal', finalOperationsSucceeded && extraOperationsAllowed, `final operations=${JSON.stringify(finalOperations)}`)
    const firstFinalCall = finalCalls[0]
    const laterFinalCallsAllowed = finalCalls.slice(1).every((laterCall) => laterCall?.toolName !== tool && READ_OPERATION_KINDS.has(laterCall?.toolKind))
    assert(
      'final-tool-call-exact',
      finalCalls.length >= 1 && firstFinalCall?.toolName === tool && isDeepStrictEqual(firstFinalCall?.arguments, provided) && laterFinalCallsAllowed,
      `final persisted toolCalls=${JSON.stringify(finalCalls)}`
    )
    const finalResultsAligned =
      finalOperations.length >= 1 &&
      finalResults.length === finalOperations.length &&
      finalOperations.every((item) => {
        const matches = finalResults.filter((result) => result?.operationId === item?.id)
        return matches.length === 1 && matches[0]?.status === 'succeeded' && matches[0]?.isError !== true
      })
    assert(
      'final-tool-result-single',
      finalResultsAligned,
      `final operations=${JSON.stringify(finalOperations.map((item) => item?.id))}, tool_results=${JSON.stringify(finalResults.map((entry) => ({ operationId: entry?.operationId, status: entry?.status, isError: entry?.isError })))}`
    )
    const finalOperationsById = new Map(finalOperations.map((item) => [item?.id, item]))
    const finalCallOperationIds = finalCalls.map((item) => item?.operationId)
    const callsOperationsAligned =
      finalOperations.length > 0 &&
      finalOperations.length === finalCalls.length &&
      finalOperations.every((item) => typeof item?.id === 'string' && item.id.length > 0) &&
      new Set(finalOperations.map((item) => item.id)).size === finalOperations.length &&
      finalCalls.every(
        (item) =>
          typeof item?.operationId === 'string' &&
          finalOperationsById.has(item.operationId) &&
          item?.toolKind === finalOperationsById.get(item.operationId)?.toolKind
      ) &&
      new Set(finalCallOperationIds).size === finalCallOperationIds.length &&
      finalOperations.every((item) => finalCallOperationIds.includes(item.id))
    assert(
      'final-calls-operations-aligned',
      callsOperationsAligned,
      `final operationIds=${JSON.stringify(finalOperations.map((item) => item?.id))}, call operationIds=${JSON.stringify(finalCallOperationIds)}`
    )
    const expectedTargetArguments = mergeGateArguments(provided, lifecycle.partial?.values, lifecycle.accepted?.values)
    assert(
      'final-target-arguments-exact',
      targetFinalOperation !== undefined &&
        isPlainObject(targetFinalOperation?.argsSummary) &&
        isDeepStrictEqual(targetFinalOperation.argsSummary, expectedTargetArguments),
      `expected=${JSON.stringify(expectedTargetArguments)}, actual=${JSON.stringify(targetFinalOperation?.argsSummary ?? null)}`
    )
    const finalStub = normalizeStubSnapshot(stubSnapshot)
    const finalTransport = summarizeExecutionTransportHits(finalStub.hits)
    const writeOperations = finalOperations.filter((item) => WRITE_OPERATION_KINDS.has(item?.toolKind))
    const readOperations = finalOperations.filter((item) => READ_OPERATION_KINDS.has(item?.toolKind))
    assert(
      'final-operation-kind-counts',
      readOperations.length === finalCalls.length - (targetIsWrite ? 1 : 0) && writeOperations.length === (targetIsWrite ? 1 : 0),
      `readOps=${readOperations.length}, writeOps=${writeOperations.length}, finalCalls=${finalCalls.length}, targetWrite=${targetIsWrite}`
    )
    const writeTransportAligned = targetIsWrite
      ? writeOperations.length === 1 && writeOperations[0]?.id === operation?.id && finalTransport.writeHits === 1
      : writeOperations.length === 0 && finalTransport.writeHits === 0
    const readHitsAligned = finalTransport.readHits === readOperations.length + (targetIsWrite ? 1 : 0)
    const exactOnceTransport = targetFinalOperation !== undefined && finalTransport.otherHits === 0 && writeTransportAligned && readHitsAligned
    assert(
      'execution-transport-exactly-once',
      exactOnceTransport && finalStub.misses.length === 0 && finalStub.exhausts === 0 && finalStub.supportHits === 0,
      `final hits=${finalTransport.total}, readHits=${finalTransport.readHits}, writeHits=${finalTransport.writeHits}, otherHits=${finalTransport.otherHits}, readOps=${readOperations.length}, writeOps=${writeOperations.length}, targetWrite=${targetIsWrite}, misses=${finalStub.misses.length}, exhausts=${finalStub.exhausts}, supportHits=${finalStub.supportHits}`
    )
  }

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
  const messages = pickRequestView(first.requestBody).messages
  const systemParts = []
  for (const message of messages) {
    if (!isPlainObject(message) || !['system', 'developer'].includes(String(message.role ?? ''))) continue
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
    max_tokens: typeof first.max_tokens === 'number' ? first.max_tokens : typeof first.max_output_tokens === 'number' ? first.max_output_tokens : null,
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

const NATURAL_GATE_FIXTURES_MISSING = 'NATURAL_GATE_FIXTURES_MISSING'
const NATURAL_GATE_FIXTURES_INVALID = 'NATURAL_GATE_FIXTURES_INVALID'

function naturalGateFixturesError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** 读取并校验一条 natural gate case 的专属夹具；缺失/空/畸形必须显式失败。 */
export function loadNaturalGateRoutes(fixturesDir, caseId) {
  if (typeof fixturesDir !== 'string' || fixturesDir.length === 0) {
    throw naturalGateFixturesError(NATURAL_GATE_FIXTURES_MISSING, 'natural gate fixturesDir is missing')
  }
  const routesPath = join(fixturesDir, String(caseId), 'routes.json')
  if (!existsSync(routesPath)) {
    throw naturalGateFixturesError(NATURAL_GATE_FIXTURES_MISSING, `natural gate routes.json missing: ${routesPath}`)
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(routesPath, 'utf8'))
  } catch (error) {
    throw naturalGateFixturesError(NATURAL_GATE_FIXTURES_INVALID, `natural gate routes.json unreadable: ${routesPath}: ${String(error?.message ?? error)}`)
  }
  let prepared
  try {
    prepared = prepareFixtureDocument(parsed)
  } catch (error) {
    throw naturalGateFixturesError(
      NATURAL_GATE_FIXTURES_INVALID,
      `natural gate routes.json invalid fixture document: ${routesPath}: ${String(error?.message ?? error)}`
    )
  }
  if (prepared.format === 'invalid' || prepared.routeCount === 0) {
    throw naturalGateFixturesError(NATURAL_GATE_FIXTURES_INVALID, `natural gate routes.json empty or invalid: ${routesPath}`)
  }
  if (prepared.format === 'v1') {
    for (const [index, route] of prepared.value.entries()) {
      const valid =
        isPlainObject(route) &&
        typeof route.method === 'string' &&
        /^[A-Za-z]+$/.test(route.method) &&
        typeof route.path === 'string' &&
        route.path.startsWith('/') &&
        isPlainObject(route.response) &&
        Number.isInteger(route.response.status) &&
        (route.times === undefined || (Number.isInteger(route.times) && route.times > 0)) &&
        (route.wildcard === undefined || typeof route.wildcard === 'boolean') &&
        (route.query === undefined || isPlainObject(route.query))
      if (!valid) {
        throw naturalGateFixturesError(NATURAL_GATE_FIXTURES_INVALID, `natural gate routes.json invalid route at index ${index}: ${routesPath}`)
      }
    }
  }
  return prepared.value
}

/** natural gate 专用的 stub 构造入口：必须装填真实夹具路由，不能静默退化为空路由。 */
export async function createNaturalGateStub(routes) {
  const stub = createStub(routes)
  await stub.ready
  return stub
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
    fixturesDir: providedFixturesDir,
    startRecordingModelGateway: startGatewayFn = startRecordingModelGateway,
    startServer: startServerFn = startServer,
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
  const capsetDir = process.env.LODESTAR_EVAL_CAPSET ?? 'D:\\Code\\hrkj\\capset-water'
  const fixturesDir = providedFixturesDir ?? join(capsetDir, 'evals', 'fixtures')
  let fixtureRoutes
  try {
    fixtureRoutes = loadNaturalGateRoutes(fixturesDir, caseSpec.id)
  } catch (error) {
    const missing = error?.code === NATURAL_GATE_FIXTURES_MISSING
    return {
      id: caseSpec.id,
      group: caseSpec.group,
      gate: NATURAL_MISSING_ARGS_GATE,
      passed: false,
      failures: [{ key: missing ? 'gate.fixtures-missing' : 'gate.fixtures-invalid', reason: String(error?.message ?? error) }],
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
    try {
      gateway = await startGatewayFn({ upstreamBaseUrl: model.MODEL_BASE_URL, timeoutMs: turnTimeoutMs + 5000, onLog })
      stub = await createNaturalGateStub(fixtureRoutes)
      const childEnv = { ...env }
      delete childEnv.MODEL_BASE_URL
      delete childEnv.MODEL_API_KEY
      delete childEnv.MODEL_ID
      server = await startServerFn({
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
      const driven = await driveNaturalGateLifecycle({
        baseUrl: server.baseUrl,
        runId,
        caseSpec,
        conversationId,
        timeoutMs: turnTimeoutMs,
        intervalMs: 100,
        readStubSnapshot: () => stub.snapshot(),
      })
      run = driven.final.run ?? run
      waits = driven.final.waits ?? waits
      snapshot = driven.final.snapshot ?? snapshot
      entries = driven.final.entries ?? entries
      const finalStubSnapshot = driven.final.stub ?? stub.snapshot()
      const exchanged = gateway.exchanges()
      assertions = evaluateNaturalGateAssertions({
        caseSpec,
        exchanges: exchanged,
        run,
        waits,
        snapshot,
        entries,
        stubSnapshot: finalStubSnapshot,
        lifecycle: driven.lifecycle,
      })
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
          (!hasSuccess || lastGatewayFailure) &&
          (exchanged.length === 0 || exchanged.some((exchange) => exchange.infra || exchange.error !== null || (exchange.statusCode ?? 0) >= 500))
        failureKind = infra ? 'infra' : 'behavior'
        if (infra && infraReason === null) {
          infraReason =
            last?.error ?? (last?.statusCode !== undefined && last.statusCode !== null ? `gateway status ${last.statusCode}` : 'gateway produced no response')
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
        stubSnapshot: finalStubSnapshot,
        conversationId,
        infraReason,
        startedAt,
        durationMs: Date.now() - startedMs,
      }
    } catch (error) {
      // 服务/网关抛错先归为基础设施失败（无响应/超时），由 runner 仅重试一次；证据仍保留。
      const exchanges = gateway?.exchanges?.() ?? []
      const behaviorFailure = error instanceof NaturalGateBehaviorError
      const infraReason = String(error?.message ?? error)
      return {
        passed: false,
        failureKind: behaviorFailure ? 'behavior' : 'infra',
        failures: [{ key: behaviorFailure ? 'gate.lifecycle-protocol' : 'gate.infra', reason: infraReason }],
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
  const requiredSamplesPerCase = gateAttemptsForMode(mode)
  const perCaseMap = new Map()
  for (const result of gateResults) {
    const caseId = result.id
    let entry = perCaseMap.get(caseId)
    if (entry === undefined) {
      entry = { id: caseId, samples: new Set(), passedSamples: new Set() }
      perCaseMap.set(caseId, entry)
    }
    const sampleIndex = Number.isInteger(result.sampleIndex) ? result.sampleIndex : 0
    entry.samples.add(sampleIndex)
    if (result.passed === true) entry.passedSamples.add(sampleIndex)
  }
  const perCase = Array.from(perCaseMap.values()).map((entry) => ({
    id: entry.id,
    samples: entry.samples.size,
    passedSamples: entry.passedSamples.size,
  }))
  const releaseReasons = []
  if (mode !== 'full' || gateResults.length === 0) {
    releaseReasons.push('missing_full_evidence')
  } else {
    const belowRequired = perCase.some((item) => item.passedSamples < requiredSamplesPerCase) || passedSamples < requiredSamplesPerCase
    const missingSamples = perCase.some((item) => item.samples < requiredSamplesPerCase) || sampleCount < requiredSamplesPerCase
    if (belowRequired) releaseReasons.push('passed_samples_below_required')
    if (missingSamples) releaseReasons.push('missing_full_evidence')
  }
  const releaseGate = { mode, requiredSamplesPerCase, perCase, passed: releaseReasons.length === 0, reasons: releaseReasons }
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
    perCase,
    releaseGate,
    attempts,
    failures: firstRun,
    files: inventory.files,
    totalBytes: inventory.totalBytes,
    thresholds: { behaviorPassRate: 1, requiredSamplesPerCase, infraRetriesPerSample: MAX_INFRA_RETRIES },
  })
  const written = writeEvidenceSummary({ root, runId: evidenceRunId, view })
  if (!releaseGate.passed) {
    const error = new Error(`natural gate evidence insufficient: ${releaseReasons.join(', ')}`)
    error.code = 'natural_gate_evidence_insufficient'
    throw error
  }
  return { path: written.path, bytes: written.bytes, evidenceRunId, releaseGate }
}
