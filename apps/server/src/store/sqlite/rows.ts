import type { ErrorCode, Item, ItemPayload, SseEventType, TaskStatus } from '@eosway/lodestar-spec'

import type {
  ConfirmationDecisionKind,
  ConfirmationRecord,
  ConversationMessageRecord,
  ConversationRecord,
  MessageRole,
  RunEventRecord,
  RunRecord,
  ToolInvocationRecord,
} from '../types.js'

export interface RunRow {
  readonly id: string
  readonly task_id: string | null
  readonly owner_id: string
  readonly owner_name: string | null
  readonly status: string
  readonly input: string
  readonly created_at: string
  readonly started_at: string | null
  readonly ended_at: string | null
  readonly error_code: string | null
  readonly idempotency_key: string | null
  readonly conversation_id: string | null
  readonly archived_at: string | null
}

export interface EventRow {
  readonly run_id: string
  readonly seq: number
  readonly type: string
  readonly at: string
  readonly payload: string
}

export interface InvocationRow {
  readonly id: string
  readonly run_id: string
  readonly task_id: string | null
  readonly step_index: number | null
  readonly capset: string | null
  readonly capset_version: string | null
  readonly tool: string
  readonly args_hash: string
  readonly ok: number
  readonly code: string | null
  readonly actor_id: string | null
  readonly actor_name: string | null
  readonly risk_level: string | null
  readonly reason: string | null
  readonly http_status: number | null
  readonly elapsed_ms: number
  readonly created_at: string
  readonly input_payload: string | null
  readonly output_payload: string | null
  readonly provider_call_id: string | null
  readonly model_visible_text: string | null
  readonly model_visible_bytes: number | null
  readonly model_visible_truncated: number | null
  readonly result_projection: string | null
}

export interface ConversationRow {
  readonly id: string
  readonly actor_id: string
  readonly title: string | null
  readonly created_at: string
  readonly archived_at: string | null
}

export interface MessageRow {
  readonly conversation_id: string
  readonly seq: number
  readonly role: string
  readonly content: string
  readonly run_id: string | null
  readonly created_at: string
}

export interface ConfirmationRow {
  readonly confirmation_id: string
  readonly run_id: string
  readonly step_index: number
  readonly tool: string
  readonly args_hash: string
  readonly actor_id: string
  readonly risk_level: string
  readonly summary: string | null
  readonly requested_at: string
  readonly expires_at: string
  readonly decided_at: string | null
  readonly decision: string | null
  readonly consumed_at: string | null
  readonly args_redacted: string | null
}

/** `items` 一行：除 `payload` 外全部照列名（snake）。`created_at`/`completed_at` 是 epoch ms。 */
export interface ItemRow {
  readonly id: string
  readonly conversation_id: string
  readonly run_id: string | null
  readonly seq: number
  readonly type: string
  readonly role: string | null
  readonly call_id: string | null
  readonly payload: string
  readonly created_at: number
  readonly completed_at: number | null
  readonly approval_status: string | null
  readonly approval_expires_at: number | null
  readonly approval_decided_at: number | null
  readonly approval_decided_by: string | null
}

/**
 * 条目映射：**payload 原样 `JSON.parse`**。
 *
 * 不做键重排、不做 `arguments` 的 parse→stringify 往返：`function_call.arguments` 是
 * 「JSON 字符串原样」的字段（`06` §2.2），往返一次就把字节保真丢在存储层了。
 */
export function mapItem(row: ItemRow): Item {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    run_id: row.run_id ?? null,
    seq: Number(row.seq),
    type: row.type as Item['type'],
    role: (row.role as Item['role']) ?? null,
    call_id: row.call_id ?? null,
    payload: JSON.parse(row.payload) as ItemPayload,
    created_at: Number(row.created_at),
    completed_at: row.completed_at === null ? null : Number(row.completed_at),
    approval_status: (row.approval_status as Item['approval_status']) ?? null,
    approval_expires_at: row.approval_expires_at === null ? null : Number(row.approval_expires_at),
    approval_decided_at: row.approval_decided_at === null ? null : Number(row.approval_decided_at),
    approval_decided_by: row.approval_decided_by ?? null,
  }
}

/** 写库前的序列化：只 `JSON.stringify`，不碰键序（键序由调用方给的对象的插入顺序决定）。 */
export function serializePayload(payload: ItemPayload): string {
  return JSON.stringify(payload)
}

export function mapRun(row: RunRow): RunRecord {
  return {
    id: row.id,
    taskId: row.task_id ?? row.id,
    ownerId: row.owner_id,
    ownerName: row.owner_name ?? undefined,
    status: row.status as TaskStatus,
    input: row.input,
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    endedAt: row.ended_at ?? undefined,
    errorCode: (row.error_code as ErrorCode | null) ?? undefined,
    idempotencyKey: row.idempotency_key ?? undefined,
    conversationId: row.conversation_id ?? undefined,
    archivedAt: row.archived_at ?? undefined,
  }
}

export function mapConversation(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    actorId: row.actor_id,
    title: row.title ?? undefined,
    createdAt: row.created_at,
    archivedAt: row.archived_at ?? undefined,
  }
}

export function mapMessage(row: MessageRow): ConversationMessageRecord {
  return {
    conversationId: row.conversation_id,
    seq: Number(row.seq),
    role: row.role as MessageRole,
    content: row.content,
    runId: row.run_id ?? undefined,
    createdAt: row.created_at,
  }
}

export function mapEvent(row: EventRow): RunEventRecord {
  return {
    runId: row.run_id,
    seq: Number(row.seq),
    type: row.type as SseEventType,
    at: row.at,
    payload: JSON.parse(row.payload) as unknown,
  }
}

export function mapConfirmation(row: ConfirmationRow): ConfirmationRecord {
  return {
    id: row.confirmation_id,
    runId: row.run_id,
    stepIndex: Number(row.step_index),
    tool: row.tool,
    argsHash: row.args_hash,
    actorId: row.actor_id,
    riskLevel: row.risk_level,
    summary: row.summary ?? undefined,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at ?? undefined,
    decision: (row.decision as ConfirmationDecisionKind | null) ?? undefined,
    consumedAt: row.consumed_at ?? undefined,
    // 与 `input_payload` 同口径：坏 JSON / NULL 一律降级为 `undefined`，读记录不能因为一行脏数据就抛。
    argsRedacted: parseJsonColumn(row.args_redacted ?? null),
  }
}

export function mapInvocation(row: InvocationRow): ToolInvocationRecord {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id ?? undefined,
    stepIndex: row.step_index === null ? 0 : Number(row.step_index),
    capset: row.capset ?? undefined,
    capsetVersion: row.capset_version ?? undefined,
    tool: row.tool,
    argsHash: row.args_hash,
    ok: row.ok === 1,
    code: (row.code as ErrorCode | null) ?? undefined,
    actorId: row.actor_id ?? undefined,
    actorName: row.actor_name ?? undefined,
    riskLevel: row.risk_level ?? undefined,
    reason: row.reason ?? undefined,
    httpStatus: row.http_status === null ? undefined : Number(row.http_status),
    elapsedMs: Number(row.elapsed_ms),
    createdAt: row.created_at,
    inputPayload: parseInputPayload(row.input_payload),
    outputPayload: parseOutputPayload(row.output_payload),
    // 空串与 NULL 一律降级：老行没有这一列，写入侧也不会写空串。
    providerCallId: row.provider_call_id === null || row.provider_call_id === '' ? undefined : row.provider_call_id,
    // 三列同进同出：正文存在才有字节数与截断标记，缺一项就是没回填过（或老行）。
    modelVisibleText: row.model_visible_text ?? undefined,
    modelVisibleBytes: row.model_visible_bytes === null ? undefined : Number(row.model_visible_bytes),
    modelVisibleTruncated: row.model_visible_truncated === null ? undefined : row.model_visible_truncated === 1,
    // 投影在写入那一刻由结构生成（runtime 侧），这里只做搬运：坏 JSON / 形状对不上一律当没有。
    resultProjection: parseProjection(row.result_projection),
  }
}

/**
 * 投影列的形状校验：`{ action, count?, entities: [{ id, name? }] }` 对不上就整条丢掉。
 *
 * 只校验到「能安全喂给渲染层」为止：`action` 按字符串放行（runtime 将来加取值不算脏数据），
 * `count` 不是有限数就不带，`entities` 里缺 `id` 的成员丢掉——一条脏行不该让整页 500，
 * 也不该让下一轮的模型拿到半截对象。
 */
function parseProjection(raw: string | null): ToolInvocationRecord['resultProjection'] {
  const parsed = parseJsonColumn(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined

  const candidate = parsed as { action?: unknown; count?: unknown; entities?: unknown }
  if (candidate.action !== 'query' && candidate.action !== 'write') return undefined
  if (!Array.isArray(candidate.entities)) return undefined

  const entities: { id: string; name?: string }[] = []
  for (const item of candidate.entities) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as { id?: unknown; name?: unknown }
    if (typeof entry.id !== 'string' || entry.id === '') continue
    entities.push(typeof entry.name === 'string' && entry.name !== '' ? { id: entry.id, name: entry.name } : { id: entry.id })
  }

  const count = typeof candidate.count === 'number' && Number.isFinite(candidate.count) ? candidate.count : undefined
  return { action: candidate.action, ...(count === undefined ? {} : { count }), entities }
}

/**
 * `TEXT` 列里的 JSON 反序列化：坏 JSON、空串、`NULL` 一律降级为 `undefined`。
 *
 * 审计读取不能因为一行脏数据就整页 500——写入路径由我们控制，但库可能被手工改过或老版本写过。
 */
function parseJsonColumn(raw: string | null): unknown {
  if (raw === null || raw === '') return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/** 载荷的形状校验：`{ value, truncated? }` 对不上就当没有，别把半截数据喂给调用方。 */
function parseInputPayload(raw: string | null): ToolInvocationRecord['inputPayload'] {
  const parsed = parseJsonColumn(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  if (!('value' in parsed)) return undefined

  const candidate = parsed as { value: unknown; truncated?: unknown }
  // 老行没有 `truncated`：按未截断处理，而不是丢掉整条载荷。
  return { value: candidate.value, truncated: candidate.truncated === true }
}

/** 输出载荷多一层 `mode` 校验：`{ mode, value, truncated? }` 对不上就当没有。 */
function parseOutputPayload(raw: string | null): ToolInvocationRecord['outputPayload'] {
  const parsed = parseJsonColumn(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined

  const candidate = parsed as { mode?: unknown; value?: unknown; truncated?: unknown }
  if (candidate.mode !== 'summary' && candidate.mode !== 'full') return undefined
  if (!('value' in candidate)) return undefined
  return { mode: candidate.mode, value: candidate.value, truncated: candidate.truncated === true }
}
