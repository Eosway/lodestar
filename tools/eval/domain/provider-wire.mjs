/** Provider wire -> 原生 tool result {toolCallId,toolName,nativeIsError,text}（纯函数，不改 pi-ai）。 */
export const PROVIDER_WIRE_KINDS = Object.freeze(['openai-responses', 'openai-chat', 'anthropic-messages', 'google-gemini', 'google-interactions'])
function text(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content)
  return content
    .map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : typeof p?.content === 'string' ? p.content : ''))
    .filter(Boolean)
    .join('\n')
}
function responses(body) {
  const names = new Map(),
    out = []
  const input = Array.isArray(body?.input) ? body.input : []
  for (const i of input) if ((i?.type === 'function_call' || i?.type === 'custom_tool_call') && typeof i.call_id === 'string') names.set(i.call_id, i.name)
  for (const i of input)
    if (i?.type === 'function_call_output' || i?.type === 'custom_tool_call_output')
      out.push({
        provider: 'openai-responses',
        toolCallId: i.call_id ?? null,
        toolName: names.get(i.call_id) ?? null,
        nativeIsError: undefined,
        text: text(i.output),
      })
  return out
}
function chat(body) {
  const names = new Map(),
    out = [],
    msgs = Array.isArray(body?.messages) ? body.messages : []
  for (const m of msgs) for (const c of m?.tool_calls ?? []) if (typeof c?.id === 'string') names.set(c.id, c.function?.name)
  for (const m of msgs)
    if (m?.role === 'tool')
      out.push({
        provider: 'openai-chat',
        toolCallId: m.tool_call_id ?? null,
        toolName: m.name ?? names.get(m.tool_call_id) ?? null,
        nativeIsError: undefined,
        text: text(m.content),
      })
  return out
}
function anthropic(body) {
  const names = new Map(),
    out = [],
    msgs = Array.isArray(body?.messages) ? body.messages : []
  for (const m of msgs)
    for (const b of Array.isArray(m?.content) ? m.content : []) if (b?.type === 'tool_use' && typeof b.id === 'string') names.set(b.id, b.name)
  for (const m of msgs)
    for (const b of Array.isArray(m?.content) ? m.content : [])
      if (b?.type === 'tool_result')
        out.push({
          provider: 'anthropic-messages',
          toolCallId: b.tool_use_id ?? null,
          toolName: names.get(b.tool_use_id) ?? null,
          nativeIsError: b.is_error === true,
          text: text(b.content),
        })
  return out
}
function gemini(body) {
  const out = []
  for (const c of body?.contents ?? [])
    for (const p of c?.parts ?? []) {
      const r = p?.functionResponse
      if (!r) continue
      const payload = r.response ?? r
      const err = Object.prototype.hasOwnProperty.call(payload, 'error')
      out.push({
        provider: 'google-gemini',
        toolCallId: r.id ?? null,
        toolName: r.name ?? null,
        nativeIsError: err,
        text: err ? text(payload.error) : text(payload.output),
      })
    }
  return out
}
function interactions(body) {
  const out = []
  for (const i of Array.isArray(body?.input) ? body.input : Array.isArray(body?.steps) ? body.steps : [])
    if (i?.type === 'function_result')
      out.push({
        provider: 'google-interactions',
        toolCallId: i.call_id ?? null,
        toolName: i.name ?? null,
        nativeIsError: i.is_error === true,
        text: text(i.result),
      })
  return out
}
export function extractProviderToolResults(provider, body) {
  const map = {
    'openai-responses': responses,
    'openai-chat': chat,
    'anthropic-messages': anthropic,
    'google-gemini': gemini,
    'google-interactions': interactions,
  }
  if (!map[provider]) throw new Error(`unsupported provider wire kind: ${String(provider)}`)
  return map[provider](body)
}
