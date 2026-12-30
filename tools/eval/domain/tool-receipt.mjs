/** v43b tool_result 执行回执 strict parser/validator；不执行内容、不展开用户 key。 */
export const TOOL_EXECUTION_RECEIPT_OPEN = '[lodestar-tool-execution-receipt:v1]'
export const TOOL_EXECUTION_RECEIPT_CLOSE = '[/lodestar-tool-execution-receipt:v1]'
export const TOOL_RECEIPT_METADATA_MAX_BYTES = 4096
export const TOOL_RESULT_TEXT_MAX_BYTES = 64 * 1024
export const TOOL_RECEIPT_PREVIEW_MARKER = '…[truncated]'
export const TOOL_RECEIPT_MAX_FIELDS = 256
export const TERMINAL_TOOL_STATUSES = ['succeeded', 'failed', 'rejected', 'expired', 'cancelled']
const plain = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
const fail = (reason) => ({ ok: false, reason })
function sameKeys(obj, expected) {
  if (!plain(obj)) return false
  const keys = Object.keys(obj)
  return keys.length === expected.length && expected.every((k, i) => keys[i] === k)
}
export function validateToolUserSuppliedInputs(metadata, expectedInputVersion = undefined) {
  if (!plain(metadata)) return fail('metadata_not_object')
  const normal = ['via', 'inputVersion', 'fields', 'truncated']
  const degraded = [...normal, 'fieldsComplete', 'fieldPathsTruncated', 'omittedFieldCount']
  const isDegraded = sameKeys(metadata, degraded)
  if (!sameKeys(metadata, normal) && !isDegraded) return fail('metadata_keys_invalid')
  if (metadata.via !== 'lodestar_wait_form') return fail('via_invalid')
  if (!Number.isSafeInteger(metadata.inputVersion) || metadata.inputVersion < 1) return fail('input_version_invalid')
  if (expectedInputVersion !== undefined && metadata.inputVersion !== expectedInputVersion) return fail('input_version_mismatch')
  if (typeof metadata.truncated !== 'boolean' || !Array.isArray(metadata.fields)) return fail('metadata_types_invalid')
  if (isDegraded) {
    if (metadata.fields.length || metadata.truncated !== true || metadata.fieldsComplete !== false || metadata.fieldPathsTruncated !== true)
      return fail('degraded_invalid')
    if (!Number.isSafeInteger(metadata.omittedFieldCount) || metadata.omittedFieldCount < 1 || metadata.omittedFieldCount > TOOL_RECEIPT_MAX_FIELDS)
      return fail('omitted_field_count_invalid')
    return { ok: true, shape: 'degraded' }
  }
  if (metadata.fields.length === 0 || metadata.fields.length > TOOL_RECEIPT_MAX_FIELDS) return fail('fields_count_invalid')
  const seen = new Set()
  for (const field of metadata.fields) {
    if (!plain(field) || typeof field.path !== 'string' || field.path.length === 0 || seen.has(field.path)) return fail('field_path_invalid')
    seen.add(field.path)
    if (sameKeys(field, ['path', 'value'])) {
      if (field.value === '***') return fail('ordinary_value_must_be_masked')
    } else if (sameKeys(field, ['path', 'masked', 'value'])) {
      if (field.masked !== true || field.value !== '***') return fail('masked_field_invalid')
    } else return fail('field_keys_invalid')
  }
  // 预览值前缀触发二次脱敏时合法输出 masked *** + truncated:true（无 preview marker）。
  if (metadata.truncated) return { ok: true, shape: 'preview' }
  return { ok: true, shape: 'complete' }
}

function skipJsonString(text, start) {
  if (text[start] !== '"') return -1
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === '\\') {
      i += 1
      continue
    }
    if (text[i] === '"') return i + 1
  }
  return -1
}
function skipJsonValue(text, start) {
  if (text[start] === '"') return skipJsonString(text, start)
  if (text[start] === '{' || text[start] === '[') {
    let depth = 0
    for (let i = start; i < text.length; i += 1) {
      if (text[i] === '"') {
        const end = skipJsonString(text, i)
        if (end < 0) return -1
        i = end - 1
        continue
      }
      if (text[i] === '{' || text[i] === '[') depth += 1
      else if (text[i] === '}' || text[i] === ']') {
        depth -= 1
        if (depth === 0) return i + 1
      }
    }
    return -1
  }
  for (let i = start; i < text.length; i += 1) if (text[i] === ',' || text[i] === '}' || text[i] === ']') return i
  return text.length
}
/** 顶层对象某 key 的原始 JSON 子串（保留服务端 canonical \\uXXXX 转义字节）。 */
export function rawTopLevelJsonProperty(jsonLine, wantedKey) {
  if (typeof jsonLine !== 'string') return undefined
  let i = 0
  while (i < jsonLine.length && /\s/.test(jsonLine[i])) i += 1
  if (jsonLine[i] !== '{') return undefined
  i += 1
  for (;;) {
    while (i < jsonLine.length && /[\s,]/.test(jsonLine[i])) i += 1
    if (jsonLine[i] === '}') return undefined
    const keyEnd = skipJsonString(jsonLine, i)
    if (keyEnd < 0) return undefined
    let key
    try {
      key = JSON.parse(jsonLine.slice(i, keyEnd))
    } catch {
      return undefined
    }
    i = keyEnd
    while (i < jsonLine.length && /\s/.test(jsonLine[i])) i += 1
    if (jsonLine[i] !== ':') return undefined
    i += 1
    while (i < jsonLine.length && /\s/.test(jsonLine[i])) i += 1
    const start = i,
      end = skipJsonValue(jsonLine, i)
    if (end < 0) return undefined
    if (key === wantedKey) return jsonLine.slice(start, end)
    i = end
  }
}
export function parseToolExecutionReceipt(text) {
  if (typeof text !== 'string' || !text.startsWith(`${TOOL_EXECUTION_RECEIPT_OPEN}\n`)) return fail('missing_prefix')
  const first = text.indexOf('\n')
  const second = text.indexOf('\n', first + 1)
  const third = text.indexOf('\n', second + 1)
  if (second < 0 || third < 0) return fail('envelope_incomplete')
  const prefix = text.slice(0, first),
    jsonLine = text.slice(first + 1, second),
    close = text.slice(second + 1, third),
    resultText = text.slice(third + 1)
  if (prefix !== TOOL_EXECUTION_RECEIPT_OPEN || close !== TOOL_EXECUTION_RECEIPT_CLOSE) return fail('envelope_marker_invalid')
  if (jsonLine.length === 0 || jsonLine.includes('\r') || jsonLine.includes('\n')) return fail('json_line_invalid')
  let payload
  try {
    payload = JSON.parse(jsonLine)
  } catch {
    return fail('receipt_json_invalid')
  }
  if (plain(payload)) {
    const keys = Object.keys(payload),
      expected = ['toolCallId', 'userSuppliedInputs', 'result']
    if (keys.length === 3 && expected.every((k) => keys.includes(k)) && !sameKeys(payload, expected)) {
      if (keys.indexOf('userSuppliedInputs') > keys.indexOf('result')) return fail('user_supplied_inputs_after_result')
      return fail('receipt_keys_invalid')
    }
  }
  if (!sameKeys(payload, ['toolCallId', 'userSuppliedInputs', 'result'])) return fail('receipt_keys_invalid')
  if (typeof payload.toolCallId !== 'string' || payload.toolCallId.length === 0) return fail('tool_call_id_invalid')
  const rawMetadata = rawTopLevelJsonProperty(jsonLine, 'userSuppliedInputs')
  if (typeof rawMetadata !== 'string') return fail('user_supplied_inputs_raw_missing')
  const metadataBytes = Buffer.byteLength(rawMetadata, 'utf8')
  if (metadataBytes > TOOL_RECEIPT_METADATA_MAX_BYTES) return fail('user_supplied_inputs_too_large')
  const checked = validateToolUserSuppliedInputs(payload.userSuppliedInputs)
  if (!checked.ok) return fail(checked.reason)
  if (!sameKeys(payload.result, ['status', 'isError', 'truncated'])) return fail('result_metadata_keys_invalid')
  if (!TERMINAL_TOOL_STATUSES.includes(payload.result.status)) return fail('result_status_invalid')
  if (typeof payload.result.isError !== 'boolean' || typeof payload.result.truncated !== 'boolean') return fail('result_metadata_types_invalid')
  if (payload.result.isError !== (payload.result.status !== 'succeeded')) return fail('result_is_error_inconsistent')
  if (Buffer.byteLength(resultText, 'utf8') > TOOL_RESULT_TEXT_MAX_BYTES) return fail('result_text_too_large')
  return {
    ok: true,
    receipt: { toolCallId: payload.toolCallId, userSuppliedInputs: payload.userSuppliedInputs, result: payload.result },
    resultText,
    metadataBytes,
    shape: checked.shape,
  }
}
export function fieldByPath(fields, path) {
  return Array.isArray(fields) ? fields.find((f) => plain(f) && f.path === path) : undefined
}
