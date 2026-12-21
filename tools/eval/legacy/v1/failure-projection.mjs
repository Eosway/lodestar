/**
 * Legacy v1 failure dump 的 strict allowlist 投影（security-review 100 R6）。
 *
 * 只读取 own data property；raw 文本/参数/回复/值/bodyHead 等不进入投影结果。
 * 这是 writer 落盘前的第一道边界，随后还会经过 failure-sanitizer 兜底与字节限额。
 */
import { readOwnData } from './failure-sanitizer.mjs'

const ENTRY_KINDS = new Set(['user_input', 'assistant_message', 'tool_result', 'run_status', 'constraint', 'error'])
const TOOL_KINDS = new Set([
  'business.query',
  'business.command',
  'device.command',
  'knowledge.retrieve',
  'ui.location',
  'ui.target',
  'ui.notice',
  'external.notify',
])
const RUN_STATUSES = new Set(['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled'])
const OPERATION_STATUSES = new Set(['succeeded', 'failed', 'rejected', 'expired', 'cancelled', 'awaiting_input', 'awaiting_approval', 'ready', 'unknown'])
const RISK_LEVELS = new Set(['R0', 'R1', 'R2', 'R3', 'R4'])
const APPROVAL_DECISIONS = new Set(['approve', 'reject', 'pending', 'unknown'])
const STUB_OPERATIONS = new Set(['query', 'insert', 'delete'])
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const SAFE_TOOL_NAME = /^[A-Za-z][A-Za-z0-9._:-]{0,63}$/
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/
const SAFE_GROUP = /^[A-E]$/
const SAFE_GATE = /^[a-z][a-z0-9-]{0,63}$/

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
  } catch {
    return false
  }
}

function arrayItems(value) {
  if (!Array.isArray(value)) return null
  let length
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, 'length')
    length = descriptor !== undefined && Number.isSafeInteger(descriptor.value) && descriptor.value >= 0 ? Math.min(descriptor.value, 100000) : 0
  } catch {
    return null
  }
  const items = []
  for (let index = 0; index < length; index += 1) {
    let descriptor
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    } catch {
      descriptor = undefined
    }
    if (descriptor !== undefined && Object.prototype.hasOwnProperty.call(descriptor, 'value')) items.push(descriptor.value)
    else items.push(undefined)
  }
  return items
}

function safeEnum(value, allowed) {
  return typeof value === 'string' && allowed.has(value) ? value : undefined
}

function safeId(value) {
  return typeof value === 'string' && SAFE_ID.test(value) ? value : undefined
}

function safeToolName(value) {
  return typeof value === 'string' && SAFE_TOOL_NAME.test(value) ? value : undefined
}

function safeCode(value) {
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : undefined
}

function safeBool(value) {
  return typeof value === 'boolean' ? value : undefined
}

function safeNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function safeStatusCode(value) {
  return Number.isSafeInteger(value) && value >= 100 && value <= 599 ? value : undefined
}

function safeMethod(value) {
  return typeof value === 'string' && /^[A-Za-z]{3,10}$/.test(value) ? value.toUpperCase() : undefined
}

function stringValue(value) {
  return typeof value === 'string' ? value : undefined
}

function define(target, key, value) {
  if (value !== undefined) Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
}

function countObjectValues(value) {
  if (!isRecord(value)) return 0
  let total = 0
  for (const key of Object.keys(value)) {
    const child = readOwnData(value, key)
    if (Number.isSafeInteger(child) && child > 0) total += child
  }
  return total
}

function projectTurn(raw, index, maxTools) {
  if (!isRecord(raw)) return { index, statuses: [], error: false }
  const output = { index }
  const statusesRaw = arrayItems(readOwnData(raw, 'statuses')) ?? []
  const statuses = statusesRaw
    .map((item) => safeEnum(item, RUN_STATUSES))
    .filter(Boolean)
    .slice(0, maxTools)
  if (statuses.length > 0) output.statuses = statuses
  const elapsedMs = safeNonNegativeInteger(readOwnData(raw, 'elapsedMs'))
  const waitedMs = safeNonNegativeInteger(readOwnData(raw, 'waitedMs'))
  define(output, 'elapsedMs', elapsedMs)
  define(output, 'waitedMs', waitedMs)
  const runIdsRaw = arrayItems(readOwnData(raw, 'runIds')) ?? []
  const runIds = runIdsRaw.map(safeId).filter(Boolean).slice(0, 10)
  if (runIds.length > 0) output.runIds = runIds
  const toolsRaw = arrayItems(readOwnData(raw, 'tools')) ?? []
  const tools = toolsRaw.map(safeToolName).filter(Boolean).slice(0, maxTools)
  if (tools.length > 0) output.tools = tools
  const entries = arrayItems(readOwnData(raw, 'entries'))
  if (entries !== null) output.entryCount = entries.length
  const approvals = arrayItems(readOwnData(raw, 'approvals'))
  if (approvals !== null) output.approvalCount = approvals.length
  const inputs = arrayItems(readOwnData(raw, 'inputs'))
  if (inputs !== null) output.inputCount = inputs.length
  const stubHits = countObjectValues(readOwnData(readOwnData(raw, 'stubHits'), 'hits'))
  if (stubHits > 0) output.stubHitCount = stubHits
  output.error = readOwnData(raw, 'error') !== undefined || readOwnData(raw, 'actionError') !== undefined
  return output
}

function projectEntry(raw, index, maxToolCalls) {
  if (!isRecord(raw)) return { index, kind: 'other' }
  const rawKind = readOwnData(raw, 'kind') ?? readOwnData(raw, 'type')
  const kind = safeEnum(rawKind, ENTRY_KINDS) ?? 'other'
  const output = { index, kind }
  if (kind === 'assistant_message') {
    const calls = arrayItems(readOwnData(raw, 'toolCalls')) ?? []
    output.toolCallCount = calls.length
    if (calls.length > 0) {
      output.toolCalls = calls.slice(0, maxToolCalls).map((call) => {
        if (!isRecord(call)) return {}
        const projected = {}
        define(projected, 'toolName', safeToolName(readOwnData(call, 'toolName') ?? readOwnData(call, 'name')))
        define(projected, 'toolKind', safeEnum(readOwnData(call, 'toolKind'), TOOL_KINDS))
        return projected
      })
    }
  } else if (kind === 'tool_result') {
    define(output, 'status', safeEnum(readOwnData(raw, 'status'), OPERATION_STATUSES))
    define(output, 'isError', safeBool(readOwnData(raw, 'isError')))
    define(output, 'truncated', safeBool(readOwnData(raw, 'truncated')))
    define(output, 'code', safeCode(readOwnData(raw, 'code')))
  } else if (kind === 'run_status') {
    define(output, 'status', safeEnum(readOwnData(raw, 'status'), RUN_STATUSES))
  }
  return output
}

function projectApproval(raw, index) {
  if (!isRecord(raw)) return { index, kind: 'approval' }
  const output = { index, kind: 'approval' }
  define(output, 'waitId', safeId(readOwnData(raw, 'waitId')))
  define(output, 'operationId', safeId(readOwnData(raw, 'operationId')))
  define(output, 'toolName', safeToolName(readOwnData(raw, 'toolName')))
  define(output, 'toolKind', safeEnum(readOwnData(raw, 'toolKind'), TOOL_KINDS))
  define(output, 'riskLevel', safeEnum(readOwnData(raw, 'riskLevel'), RISK_LEVELS))
  define(output, 'decision', safeEnum(readOwnData(raw, 'decision'), APPROVAL_DECISIONS))
  define(output, 'status', safeStatusCode(readOwnData(raw, 'status')))
  define(output, 'elapsedMs', safeNonNegativeInteger(readOwnData(raw, 'elapsedMs')))
  define(output, 'outcome', safeCode(readOwnData(raw, 'outcome')))
  output.hasBody = readOwnData(raw, 'bodyHead') !== undefined
  return output
}

function projectInput(raw, index) {
  if (!isRecord(raw)) return { index, kind: 'input' }
  const output = { index, kind: 'input' }
  define(output, 'waitId', safeId(readOwnData(raw, 'waitId')))
  define(output, 'operationId', safeId(readOwnData(raw, 'operationId')))
  define(output, 'submissionId', safeId(readOwnData(raw, 'submissionId') ?? readOwnData(raw, 'id')))
  define(output, 'inputVersion', safeNonNegativeInteger(readOwnData(raw, 'inputVersion')))
  define(output, 'status', safeStatusCode(readOwnData(raw, 'status')))
  define(output, 'submitted', safeBool(readOwnData(raw, 'submitted')))
  define(output, 'replayed', safeBool(readOwnData(raw, 'replayed')))
  define(output, 'decision', safeEnum(readOwnData(raw, 'decision'), APPROVAL_DECISIONS))
  output.hasBody = readOwnData(raw, 'bodyHead') !== undefined
  output.hasValues = readOwnData(raw, 'values') !== undefined
  output.hasIdempotencyKey = readOwnData(raw, 'idempotencyKey') !== undefined
  output.error = readOwnData(raw, 'error') !== undefined
  return output
}

function projectStub(rawStub, limits) {
  const output = { counters: {}, hits: [], misses: [] }
  let truncated = false
  const nestedCounters = readOwnData(rawStub, 'counters')
  const counters = isRecord(nestedCounters) ? nestedCounters : isRecord(rawStub) ? rawStub : {}
  const hitsObject = readOwnData(counters, 'hits')
  const hitCounts = []
  if (isRecord(hitsObject)) {
    const keys = Object.keys(hitsObject)
    if (keys.length > limits.maxStubHits) truncated = true
    for (const key of keys.slice(0, limits.maxStubHits)) {
      const count = safeNonNegativeInteger(readOwnData(hitsObject, key))
      if (count !== undefined) hitCounts.push({ key, count })
    }
  }
  output.counters.hits = hitCounts
  define(output.counters, 'exhausts', safeNonNegativeInteger(readOwnData(counters, 'exhausts')))
  define(output.counters, 'supportHits', safeNonNegativeInteger(readOwnData(counters, 'supportHits')))
  const rawHits = readOwnData(rawStub, 'hits')
  const hitsRaw = Array.isArray(rawHits) ? (arrayItems(rawHits) ?? []) : []
  if (hitsRaw.length > limits.maxStubHits) truncated = true
  output.hits = hitsRaw.slice(0, limits.maxStubHits).map((hit) => {
    if (!isRecord(hit)) return {}
    const projected = {}
    define(projected, 'method', safeMethod(readOwnData(hit, 'method')))
    define(projected, 'path', stringValue(readOwnData(hit, 'path')))
    define(projected, 'status', safeStatusCode(readOwnData(hit, 'status')))
    define(projected, 'outcome', safeCode(readOwnData(hit, 'outcome')))
    define(projected, 'routeId', safeId(readOwnData(hit, 'routeId')))
    define(projected, 'operation', safeEnum(readOwnData(hit, 'operation'), STUB_OPERATIONS))
    return projected
  })
  const missesRaw = arrayItems(readOwnData(counters, 'misses')) ?? arrayItems(readOwnData(rawStub, 'misses')) ?? []
  if (missesRaw.length > limits.maxStubHits) truncated = true
  output.misses = missesRaw.slice(0, limits.maxStubHits).map((miss) => {
    if (!isRecord(miss)) return {}
    const projected = {}
    define(projected, 'method', safeMethod(readOwnData(miss, 'method')))
    define(projected, 'path', stringValue(readOwnData(miss, 'path')))
    return projected
  })
  const invalidRaw = arrayItems(readOwnData(counters, 'invalidRequests')) ?? []
  output.invalidRequestCount = invalidRaw.length
  return { value: output, truncated }
}

/** 从不可信 facts 中只投影允许的固定字段；不返回任何 raw 文本/参数/回复/值。 */
export function projectLegacyFailureFacts({ caseId, facts, limits }) {
  const source = isRecord(facts) ? facts : {}
  const caseSpecRaw = readOwnData(source, 'caseSpec')
  const caseSpec = isRecord(caseSpecRaw) ? caseSpecRaw : {}
  const rawCaseTurns = arrayItems(readOwnData(caseSpec, 'turns'))
  const caseInfo = { id: caseId }
  define(
    caseInfo,
    'group',
    typeof readOwnData(caseSpec, 'group') === 'string' && SAFE_GROUP.test(readOwnData(caseSpec, 'group')) ? readOwnData(caseSpec, 'group') : undefined
  )
  define(
    caseInfo,
    'gate',
    typeof readOwnData(caseSpec, 'gate') === 'string' && SAFE_GATE.test(readOwnData(caseSpec, 'gate')) ? readOwnData(caseSpec, 'gate') : undefined
  )
  define(caseInfo, 'turnCount', rawCaseTurns === null ? undefined : rawCaseTurns.length)
  define(caseInfo, 'timeoutMs', safeNonNegativeInteger(readOwnData(caseSpec, 'timeoutMs')))
  define(caseInfo, 'approvalWaitMs', safeNonNegativeInteger(readOwnData(caseSpec, 'approvalWaitMs')))

  const rawEntries = arrayItems(readOwnData(source, 'entries')) ?? []
  const entries = rawEntries.slice(0, limits.maxEntries).map((entry, index) => projectEntry(entry, index, limits.maxToolCalls))
  const rawTurns = arrayItems(readOwnData(source, 'turns')) ?? []
  const turns = rawTurns.slice(0, limits.maxTurns).map((turn, index) => projectTurn(turn, index, limits.maxTools))

  const collectNested = (directKey, nestedKey) => {
    const direct = arrayItems(readOwnData(source, directKey))
    if (direct !== null) return direct
    const collected = []
    for (const turn of rawTurns) {
      if (!isRecord(turn)) continue
      const nested = arrayItems(readOwnData(turn, nestedKey)) ?? []
      collected.push(...nested)
    }
    return collected
  }
  const rawApprovals = collectNested('approvals', 'approvals')
  const rawInputs = collectNested('inputs', 'inputs')
  const approvals = rawApprovals.slice(0, limits.maxApprovals).map(projectApproval)
  const inputs = rawInputs.slice(0, limits.maxInputs).map(projectInput)
  const projectedStub = projectStub(readOwnData(source, 'stub'), limits)
  const stats = projectedStub.value

  return {
    meta: {
      case: caseInfo,
      counts: {
        entries: rawEntries.length,
        turns: rawTurns.length,
        approvals: rawApprovals.length,
        inputs: rawInputs.length,
        stubHits: stats.hits.length,
        stubMisses: stats.misses.length,
      },
    },
    entries,
    turns,
    stats,
    approvals,
    inputs,
    truncated: {
      entries: rawEntries.length > entries.length || entries.some((entry) => (entry.toolCallCount ?? 0) > limits.maxToolCalls),
      turns: rawTurns.length > turns.length,
      approvals: rawApprovals.length > approvals.length,
      inputs: rawInputs.length > inputs.length,
      stats: projectedStub.truncated,
    },
  }
}
