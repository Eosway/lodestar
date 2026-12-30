import { createParser } from 'eventsource-parser'
import {
  HTTP_ERROR_NUMBERS,
  RUN_EVENT_TYPES,
  isHttpErrorCode,
  describeError,
  isToolKind,
  type ArchiveConversationResponse,
  type CancelRunResponse,
  type CapabilitiesCatalogView,
  type CapabilityToolView,
  type ConversationDetail,
  type ConversationListResponse,
  type ConversationSummary,
  type CreateConversationOptions,
  type CreateConversationResponse,
  type CreateRunRequest,
  type CreateRunResponse,
  type DecisionView,
  type EntriesPageResponse,
  type InputSchemaFieldView,
  type InputSchemaView,
  type InputSubmissionView,
  type RenameConversationResponse,
  type ReauthorizeRequest,
  type ReauthorizeResponse,
  type ResumeCredentialsResponse,
  type RunEvent,
  type RunSnapshot,
  type RunView,
  type TransientDeltaFrame,
  type WaitListResponse,
} from '@eosway/lodestar-spec'

import { LodestarError, errorForStatus } from './errors.js'
import type {
  ConversationEntriesQuery,
  CreateRunOptions,
  DecideApprovalOptions,
  EventStreamCursor,
  LodestarClientOptions,
  ReconnectOptions,
  ReauthorizeRunOptions,
  RequestOptions,
  RunEventsQuery,
  SubmitFormOptions,
  SubscribeEventsOptions,
} from './types.js'

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

function responseMessage(status: number, details: unknown): string {
  if (typeof details === 'object' && details !== null && 'message' in details) {
    const message = (details as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return `Lodestar 请求失败：HTTP ${status}`
}

function hasMalformedLegacyField(body: Record<string, unknown>): boolean {
  return ['error', 'code'].some((key) => {
    if (!Object.hasOwn(body, key)) return false
    const field = body[key]
    return typeof field !== 'string' || field.length === 0 || /^\d+$/.test(field)
  })
}

function readLegacyError(status: number, text: string): LodestarError {
  let details: unknown = text
  try {
    details = JSON.parse(text) as unknown
  } catch {
    // 非 JSON 错误体保留原文
  }
  if (isRecord(details) && hasMalformedLegacyField(details)) {
    return invalidProtocolError(status)
  }
  return errorForStatus(status, responseMessage(status, details), details)
}

function invalidProtocolError(status: number): LodestarError {
  return new LodestarError('HTTP_ERROR', 'Invalid Lodestar protocol error response', { status })
}

function hasProtocolErrorFields(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && (Object.hasOwn(value, 'error') || Object.hasOwn(value, 'code'))
}

function isIdentityErrorCode(code: string): boolean {
  return code === 'missing_identity' || code === 'missing_credential' || code === 'missing_permissions' || code === 'invalid_identity'
}

function requestSignal(options: RequestOptions): AbortSignal | undefined {
  if (!options.signal && options.timeoutMs === undefined) return undefined
  if (options.signal && options.timeoutMs === undefined) return options.signal
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30000)
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function reconnectConfig(value: SubscribeEventsOptions['reconnect']): Required<ReconnectOptions> | undefined {
  if (!value) return undefined
  if (value === true) return { maxAttempts: 3, initialDelayMs: 300, maxDelayMs: 3000 }
  return {
    maxAttempts: value.maxAttempts ?? 3,
    initialDelayMs: value.initialDelayMs ?? 300,
    maxDelayMs: value.maxDelayMs ?? 3000,
  }
}

function normalizeCursor(value: string | number, name: string): number {
  const parsed = typeof value === 'string' ? (/^\d+$/.test(value) ? Number(value) : Number.NaN) : value
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new LodestarError('INVALID_ARGUMENT', `${name} must be a non-negative safe integer`)
  }
  return parsed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(body: unknown, what: string): Record<string, unknown> {
  if (!isRecord(body)) throw new LodestarError('HTTP_ERROR', `${what}响应不是对象`, { details: body })
  return body
}

function requireString(record: Record<string, unknown>, field: string, what: string): string {
  const value = record[field]
  if (typeof value !== 'string' || value.length === 0) {
    throw new LodestarError('HTTP_ERROR', `${what}响应缺少 ${field}`, { details: record })
  }
  return value
}

function requireNonNegativeInteger(value: unknown, field: string, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new LodestarError('HTTP_ERROR', `${what}响应的 ${field} 不是非负整数`, { details: value })
  }
  return value
}

function requirePositiveInteger(value: unknown, field: string, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new LodestarError('HTTP_ERROR', `${what}响应的 ${field} 不是正整数`, { details: value })
  }
  return value
}

function optionalStringArray(value: unknown, field: string, what: string): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new LodestarError('HTTP_ERROR', `${what}响应的 ${field} 不是字符串数组`, { details: value })
  }
  return value as readonly string[]
}

function requireText(record: Record<string, unknown>, field: string, what: string): string {
  const value = record[field]
  if (typeof value !== 'string') throw new LodestarError('HTTP_ERROR', `${what}响应缺少 ${field}`, { details: record })
  return value
}

function optionalNonEmptyString(record: Record<string, unknown>, field: string, what: string): string | undefined {
  const value = record[field]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw new LodestarError('HTTP_ERROR', `${what}响应的 ${field} 不是非空字符串`, { details: record })
  }
  return value
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

function requireStringList(value: unknown, field: string, what: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new LodestarError('HTTP_ERROR', `${what}响应的 ${field} 不是字符串数组`, { details: value })
  }
  return [...(value as string[])]
}

const ENUM_LABEL_MAX_CHARS = 64
const FORBIDDEN_ENUM_LABEL_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isForbiddenTextCodePoint(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xad ||
    code === 0x61c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xe0000 && code <= 0xe007f)
  )
}

function isValidEnumLabel(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.trim().length === 0) return false
  const points = Array.from(value)
  if (points.length > ENUM_LABEL_MAX_CHARS) return false
  for (const point of points) {
    const code = point.codePointAt(0) ?? 0
    if (isForbiddenTextCodePoint(code)) return false
  }
  return true
}

function buildEnumLabels(rawLabels: unknown, enumValues: readonly unknown[] | undefined): Readonly<Record<string, string>> | undefined {
  if (enumValues === undefined || typeof rawLabels !== 'object' || rawLabels === null || Array.isArray(rawLabels)) return undefined
  const source = rawLabels as Record<string, unknown>
  const labels: Record<string, string> = Object.create(null) as Record<string, string>
  const seen = new Set<string>()
  let count = 0
  for (const value of enumValues) {
    const kind = typeof value
    if (kind !== 'string' && kind !== 'number' && kind !== 'boolean') continue
    const canonical = String(value)
    if (seen.has(canonical)) continue
    seen.add(canonical)
    if (FORBIDDEN_ENUM_LABEL_KEYS.has(canonical)) continue
    if (!Object.prototype.hasOwnProperty.call(source, canonical)) continue
    const label = source[canonical]
    if (!isValidEnumLabel(label)) continue
    Object.defineProperty(labels, canonical, { value: label, enumerable: true, writable: false, configurable: false })
    count += 1
  }
  return count === 0 ? undefined : Object.freeze(labels)
}

function sanitizeInputSchemaField(value: unknown, what: string): InputSchemaFieldView {
  const record = requireRecord(value, what)
  const field: Mutable<InputSchemaFieldView> = {}
  if (record.type !== undefined) {
    if (typeof record.type !== 'string') throw new LodestarError('HTTP_ERROR', `${what}响应的 type 不是字符串`, { details: value })
    field.type = record.type
  }
  if (record.title !== undefined) {
    if (typeof record.title !== 'string') throw new LodestarError('HTTP_ERROR', `${what}响应的 title 不是字符串`, { details: value })
    field.title = record.title
  }
  if (record.description !== undefined) {
    if (typeof record.description !== 'string') throw new LodestarError('HTTP_ERROR', `${what}响应的 description 不是字符串`, { details: value })
    field.description = record.description
  }
  if (record.enum !== undefined) {
    if (!Array.isArray(record.enum)) throw new LodestarError('HTTP_ERROR', `${what}响应的 enum 不是数组`, { details: value })
    field.enum = JSON.parse(JSON.stringify(record.enum)) as unknown[]
  }
  if (record.enumLabels !== undefined) {
    const enumLabels = buildEnumLabels(record.enumLabels, field.enum)
    if (enumLabels !== undefined) field.enumLabels = enumLabels
  }
  if ('default' in record) field.default = record.default === undefined ? undefined : (JSON.parse(JSON.stringify(record.default)) as unknown)
  if (record.items !== undefined) field.items = sanitizeInputSchemaField(record.items, `${what}.items`)
  if (record.properties !== undefined) {
    const properties = requireRecord(record.properties, `${what}.properties`)
    field.properties = Object.fromEntries(Object.entries(properties).map(([name, schema]) => [name, sanitizeInputSchemaField(schema, `${what}.${name}`)]))
  }
  if (record.required !== undefined) field.required = requireStringList(record.required, 'required', what)
  if (record.additionalProperties !== undefined) {
    if (typeof record.additionalProperties !== 'boolean') {
      throw new LodestarError('HTTP_ERROR', `${what}响应的 additionalProperties 不是布尔值`, { details: value })
    }
    field.additionalProperties = record.additionalProperties
  }
  return field
}

function sanitizeInputSchema(value: unknown, what: string): InputSchemaView {
  const record = requireRecord(value, what)
  const schema: Mutable<InputSchemaView> = {}
  if (record.type !== undefined) {
    if (typeof record.type !== 'string') throw new LodestarError('HTTP_ERROR', `${what}响应的 type 不是字符串`, { details: value })
    schema.type = record.type
  }
  if (record.properties !== undefined) {
    const properties = requireRecord(record.properties, `${what}.properties`)
    schema.properties = Object.fromEntries(Object.entries(properties).map(([name, field]) => [name, sanitizeInputSchemaField(field, `${what}.${name}`)]))
  }
  if (record.required !== undefined) schema.required = requireStringList(record.required, 'required', what)
  if (record.additionalProperties !== undefined) {
    if (typeof record.additionalProperties !== 'boolean') {
      throw new LodestarError('HTTP_ERROR', `${what}响应的 additionalProperties 不是布尔值`, { details: value })
    }
    schema.additionalProperties = record.additionalProperties
  }
  return schema
}

function sanitizeCapabilityTool(value: unknown): CapabilityToolView {
  const what = '工具目录项'
  const record = requireRecord(value, what)
  const name = requireString(record, 'name', what)
  const title = requireText(record, 'title', what)
  if (!isToolKind(record.kind)) throw new LodestarError('HTTP_ERROR', `${what}响应的 kind 不合法`, { details: record })
  const tool: Mutable<CapabilityToolView> = { name, title, kind: record.kind }
  if (record.ui !== undefined) {
    const ui = requireRecord(record.ui, `${what}.ui`)
    tool.ui = { ...ui } as CapabilityToolView['ui']
  }
  if (record.inputSchema !== undefined) tool.inputSchema = sanitizeInputSchema(record.inputSchema, `${what}.inputSchema`)
  return tool
}

function requireCapabilitiesCatalog(body: unknown): CapabilitiesCatalogView {
  const record = requireRecord(body, '能力目录')
  if (!Array.isArray(record.tools)) throw new LodestarError('HTTP_ERROR', '能力目录响应缺少 tools 数组', { details: record })
  return { tools: record.tools.map(sanitizeCapabilityTool) }
}

function requireConversationSummary(value: unknown, what: string): ConversationSummary {
  const record = requireRecord(value, what)
  const archivedAt = optionalNonEmptyString(record, 'archivedAt', what)
  return {
    id: requireString(record, 'id', what),
    title: requireText(record, 'title', what),
    createdAt: requireString(record, 'createdAt', what),
    updatedAt: requireString(record, 'updatedAt', what),
    pendingApprovalCount: requireNonNegativeInteger(record.pendingApprovalCount, 'pendingApprovalCount', what),
    pendingInputCount: requireNonNegativeInteger(record.pendingInputCount, 'pendingInputCount', what),
    pendingWaitCount: requireNonNegativeInteger(record.pendingWaitCount, 'pendingWaitCount', what),
    ...(archivedAt === undefined ? {} : { archivedAt }),
  }
}

function requireConversationDetail(body: unknown): ConversationDetail {
  const record = requireRecord(body, '会话详情')
  const summary = requireConversationSummary(record.conversation, '会话详情 conversation')
  const activeRunId = optionalNonEmptyString(record.conversation as Record<string, unknown>, 'activeRunId', '会话详情 conversation')
  return { conversation: { ...summary, ...(activeRunId === undefined ? {} : { activeRunId }) } }
}

function requireConversationList(body: unknown): ConversationListResponse {
  const record = requireRecord(body, '会话列表')
  if (!Array.isArray(record.items)) throw new LodestarError('HTTP_ERROR', '会话列表响应缺少 items 数组', { details: record })
  return { items: record.items.map((item) => requireConversationSummary(item, '会话列表项')) }
}

function requireCreateConversationResponse(body: unknown): CreateConversationResponse {
  const record = requireRecord(body, '新建会话')
  return {
    conversationId: requireString(record, 'conversationId', '新建会话'),
    title: requireText(record, 'title', '新建会话'),
    createdAt: requireString(record, 'createdAt', '新建会话'),
  }
}

function requireRenameConversationResponse(body: unknown): RenameConversationResponse {
  const record = requireRecord(body, '重命名会话')
  return { conversationId: requireString(record, 'conversationId', '重命名会话'), title: requireText(record, 'title', '重命名会话') }
}

function requireArchiveConversationResponse(body: unknown): ArchiveConversationResponse {
  const record = requireRecord(body, '归档会话')
  const archivedAt = optionalNonEmptyString(record, 'archivedAt', '归档会话')
  return { conversationId: requireString(record, 'conversationId', '归档会话'), ...(archivedAt === undefined ? {} : { archivedAt }) }
}

function requireCreateRunResponse(body: unknown): CreateRunResponse {
  const record = requireRecord(body, '创建 run')
  const runId = requireString(record, 'runId', '创建 run')
  const conversationId = record.conversationId
  if (conversationId !== undefined && (typeof conversationId !== 'string' || conversationId.length === 0)) {
    throw new LodestarError('HTTP_ERROR', '创建 run 响应的 conversationId 不是非空字符串', { details: record })
  }
  if (record.replayed !== undefined && record.replayed !== true) {
    throw new LodestarError('HTTP_ERROR', '创建 run 响应的 replayed 只允许 true', { details: record })
  }
  return {
    runId,
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(record.replayed === true ? { replayed: true as const } : {}),
  }
}

function requireReauthorizeResponse(body: unknown): ReauthorizeResponse {
  const record = requireRecord(body, '续权')
  const expected = ['runId', 'blockId', 'requestRevision', 'acceptedRevision', 'deadline']
  if (!hasExactKeys(record, expected)) throw new LodestarError('HTTP_ERROR', '续权响应字段集合不合法', { details: record })
  const runId = requireString(record, 'runId', '续权')
  const blockId = requireString(record, 'blockId', '续权')
  if (!/^blk_[0-9a-f]{32}$/.test(blockId)) throw new LodestarError('HTTP_ERROR', '续权响应的 blockId 不合法', { details: record })
  const requestRevision = requirePositiveInteger(record.requestRevision, 'requestRevision', '续权')
  const acceptedRevision = requirePositiveInteger(record.acceptedRevision, 'acceptedRevision', '续权')
  const deadline = requireString(record, 'deadline', '续权')
  if (Number.isNaN(Date.parse(deadline))) throw new LodestarError('HTTP_ERROR', '续权响应的 deadline 不合法', { details: record })
  return { runId, blockId, requestRevision, acceptedRevision, deadline }
}

function requireResumeCredentialsResponse(body: unknown): ResumeCredentialsResponse {
  const record = requireRecord(body, '补交凭据')
  if (!hasExactKeys(record, ['runId', 'accepted'])) {
    throw new LodestarError('HTTP_ERROR', '补交凭据响应字段集合不合法', { details: record })
  }
  const runId = requireString(record, 'runId', '补交凭据')
  if (record.accepted !== true) {
    throw new LodestarError('HTTP_ERROR', '补交凭据响应必须 accepted:true', { details: record })
  }
  return { runId, accepted: true }
}

function requireCancelRunResponse(body: unknown): CancelRunResponse {
  const record = requireRecord(body, '取消 run')
  const runId = requireString(record, 'runId', '取消 run')
  if (record.accepted !== true) throw new LodestarError('HTTP_ERROR', '取消 run 响应必须 accepted:true', { details: record })
  const cancelRequestedAt = requireString(record, 'cancelRequestedAt', '取消 run')
  return { runId, accepted: true, cancelRequestedAt }
}

function requireWaitListResponse(body: unknown): WaitListResponse {
  const record = requireRecord(body, '等待列表')
  if (!Array.isArray(record.waits)) throw new LodestarError('HTTP_ERROR', '等待列表响应缺少 waits 数组', { details: record })
  const lastEventSeq = requireNonNegativeInteger(record.lastEventSeq, 'lastEventSeq', '等待列表')
  return { lastEventSeq, waits: record.waits as WaitListResponse['waits'] }
}

function requireWaitView(value: unknown, what: string): Record<string, unknown> {
  const wait = requireRecord(value, what)
  requireString(wait, 'id', what)
  requireString(wait, 'runId', what)
  requireString(wait, 'operationId', what)
  requireString(wait, 'status', what)
  return wait
}

function requireOperationView(value: unknown, what: string): Record<string, unknown> {
  const operation = requireRecord(value, what)
  requireString(operation, 'id', what)
  requireString(operation, 'runId', what)
  requireString(operation, 'status', what)
  return operation
}

function requireRunView(body: unknown, what = 'run'): RunView {
  const run = requireRecord(body, what)
  requireString(run, 'id', what)
  requireString(run, 'status', what)
  requireNonNegativeInteger(run.lastEventSeq, 'lastEventSeq', what)
  requireNonNegativeInteger(run.waitingCount, 'waitingCount', what)
  if (run.authorization !== undefined) {
    if (!isRecord(run.authorization) || !hasExactKeys(run.authorization, ['state', 'blockId', 'requestRevision', 'deadline'])) {
      throw new LodestarError('HTTP_ERROR', `${what}响应的 authorization 形状不合法`, { details: run.authorization })
    }
    const auth = run.authorization
    if (auth.state !== 'required' && auth.state !== 'accepted') {
      throw new LodestarError('HTTP_ERROR', `${what}响应的 authorization.state 不合法`, { details: auth })
    }
    if (typeof auth.blockId !== 'string' || !/^blk_[0-9a-f]{32}$/.test(auth.blockId)) {
      throw new LodestarError('HTTP_ERROR', `${what}响应的 authorization.blockId 不合法`, { details: auth })
    }
    requirePositiveInteger(auth.requestRevision, 'authorization.requestRevision', what)
    if (typeof auth.deadline !== 'string' || Number.isNaN(Date.parse(auth.deadline))) {
      throw new LodestarError('HTTP_ERROR', `${what}响应的 authorization.deadline 不合法`, { details: auth })
    }
  }
  return run as unknown as RunView
}

function requireSnapshot(body: unknown): RunSnapshot {
  const snapshot = requireRecord(body, '快照')
  const run = requireRunView(snapshot.run, '快照 run')
  if (!Array.isArray(snapshot.waits)) throw new LodestarError('HTTP_ERROR', '快照响应缺少 waits 数组', { details: snapshot })
  if (!Array.isArray(snapshot.operations)) throw new LodestarError('HTTP_ERROR', '快照响应缺少 operations 数组', { details: snapshot })
  const lastEventSeq = requireNonNegativeInteger(snapshot.lastEventSeq, 'lastEventSeq', '快照')
  return {
    run,
    waits: snapshot.waits.map((wait) => requireWaitView(wait, '快照等待')) as unknown as RunSnapshot['waits'],
    operations: snapshot.operations.map((operation) => requireOperationView(operation, '快照操作')) as unknown as RunSnapshot['operations'],
    lastEventSeq,
  }
}

/**
 * N2 回执只暴露 DecisionView 的字段：服务端多带的键（如历史 `runId`）不会被转交给调用方。
 */
function requireDecisionView(body: unknown): DecisionView {
  const record = requireRecord(body, '决定')
  const id = requireString(record, 'id', '决定')
  const waitId = requireString(record, 'waitId', '决定')
  const operationId = requireString(record, 'operationId', '决定')
  const inputVersion = requirePositiveInteger(record.inputVersion, 'inputVersion', '决定')
  if (record.action !== 'approve' && record.action !== 'reject') {
    throw new LodestarError('HTTP_ERROR', '决定响应的 action 不合法', { details: record })
  }
  const actorId = requireString(record, 'actorId', '决定')
  if (record.actorName !== undefined && typeof record.actorName !== 'string') {
    throw new LodestarError('HTTP_ERROR', '决定响应的 actorName 不是字符串', { details: record })
  }
  const decidedAt = requireString(record, 'decidedAt', '决定')
  return {
    id,
    waitId,
    operationId,
    inputVersion,
    action: record.action,
    actorId,
    ...(record.actorName === undefined ? {} : { actorName: record.actorName }),
    decidedAt,
  }
}

/**
 * N3 回执只暴露 InputSubmissionView 的字段：`runId` / `resumedRunId` 不是这个回执的一部分。
 */
function requireInputSubmissionView(body: unknown): InputSubmissionView {
  const record = requireRecord(body, '补参')
  const id = requireString(record, 'id', '补参')
  const waitId = requireString(record, 'waitId', '补参')
  const operationId = requireString(record, 'operationId', '补参')
  const inputVersion = requirePositiveInteger(record.inputVersion, 'inputVersion', '补参')
  const status = record.operationStatus
  if (status !== 'awaiting_input' && status !== 'awaiting_approval' && status !== 'ready') {
    throw new LodestarError('HTTP_ERROR', '补参响应的 operationStatus 不合法', { details: record })
  }
  const missing = optionalStringArray(record.missing, 'missing', '补参')
  const submittedAt = requireString(record, 'submittedAt', '补参')
  const submittedBy = requireString(record, 'submittedBy', '补参')
  return {
    id,
    waitId,
    operationId,
    inputVersion,
    operationStatus: status,
    ...(missing === undefined ? {} : { missing }),
    submittedAt,
    submittedBy,
  }
}

function requireEntriesPage(body: unknown): EntriesPageResponse {
  const record = requireRecord(body, '会话条目')
  if (!Array.isArray(record.entries)) throw new LodestarError('HTTP_ERROR', '会话条目响应缺少 entries 数组', { details: record })
  const next = record.nextAfterSeq
  if (next !== null && (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 0)) {
    throw new LodestarError('HTTP_ERROR', '会话条目响应的 nextAfterSeq 不是非负整数或 null', { details: record })
  }
  return { entries: record.entries as EntriesPageResponse['entries'], nextAfterSeq: next }
}

const TOOL_CALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const ATTEMPT_ID_PATTERN = /^(?:attempt|dispatch)_[A-Za-z0-9_-]{1,120}$/
const TOOL_NAME_PATTERN = /^[a-z][a-zA-Z0-9]*\.[a-z][a-zA-Z0-9]*$/
const HIGHLIGHT_TARGET_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key))
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  return Object.keys(record).length === expected.length && expected.every((key) => Object.prototype.hasOwnProperty.call(record, key))
}

function isBoundedId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false
  for (const point of value) {
    if (isForbiddenTextCodePoint(point.codePointAt(0) ?? 0)) return false
  }
  return true
}

function isAttemptId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && ATTEMPT_ID_PATTERN.test(value)
}

function isToolCallId(value: unknown): value is string {
  return typeof value === 'string' && TOOL_CALL_ID_PATTERN.test(value)
}

function isToolName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && TOOL_NAME_PATTERN.test(value)
}

function isToolTitle(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) return false
  const points = Array.from(value)
  if (points.length === 0 || points.length > 40) return false
  for (const point of points) {
    if (isForbiddenTextCodePoint(point.codePointAt(0) ?? 0)) return false
  }
  return true
}

function isToastText(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) return false
  const points = Array.from(value)
  if (points.length > 200) return false
  for (const point of points) {
    if (isForbiddenTextCodePoint(point.codePointAt(0) ?? 0)) return false
  }
  return true
}

function utf8ByteLength(text: string): number {
  let bytes = 0
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return bytes
}

const TRANSIENT_FRAME_MAX_BYTES = 64 * 1024

function isTransientDeltaFrame(value: unknown, runId: string): value is TransientDeltaFrame {
  if (!isRecord(value) || value.v !== 2 || typeof value.type !== 'string' || value.runId !== runId) return false
  switch (value.type) {
    case 'message.delta':
      return (
        hasOnlyKeys(value, ['v', 'type', 'runId', 'messageId', 'text', 'attemptId']) &&
        isBoundedId(value.messageId) &&
        typeof value.text === 'string' &&
        utf8ByteLength(value.text) <= TRANSIENT_FRAME_MAX_BYTES &&
        (value.attemptId === undefined || isAttemptId(value.attemptId))
      )
    case 'tool.call.generated':
      return (
        hasOnlyKeys(value, ['v', 'type', 'runId', 'attemptId', 'messageId', 'toolCallId', 'index', 'toolName', 'title']) &&
        isAttemptId(value.attemptId) &&
        isBoundedId(value.messageId) &&
        isToolCallId(value.toolCallId) &&
        typeof value.index === 'number' &&
        Number.isSafeInteger(value.index) &&
        value.index >= 0 &&
        isToolName(value.toolName) &&
        (value.title === undefined || isToolTitle(value.title))
      )
    case 'ui.highlight.issued':
      return (
        hasOnlyKeys(value, ['v', 'type', 'runId', 'attemptId', 'operationId', 'toolCallId', 'target']) &&
        isAttemptId(value.attemptId) &&
        isBoundedId(value.operationId) &&
        (value.toolCallId === undefined || isToolCallId(value.toolCallId)) &&
        typeof value.target === 'string' &&
        HIGHLIGHT_TARGET_PATTERN.test(value.target)
      )
    case 'ui.toast.issued':
      return (
        hasOnlyKeys(value, ['v', 'type', 'runId', 'attemptId', 'operationId', 'toolCallId', 'text']) &&
        isAttemptId(value.attemptId) &&
        isBoundedId(value.operationId) &&
        (value.toolCallId === undefined || isToolCallId(value.toolCallId)) &&
        isToastText(value.text)
      )
    default:
      return false
  }
}

function parseStreamReadyControl(value: unknown, runId: string): { readonly throughSeq: number; readonly terminal: boolean } | undefined {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['v', 'type', 'runId', 'throughSeq', 'terminal']) ||
    value.v !== 2 ||
    value.type !== 'stream-ready' ||
    value.runId !== runId ||
    typeof value.throughSeq !== 'number' ||
    !Number.isSafeInteger(value.throughSeq) ||
    value.throughSeq < 0 ||
    typeof value.terminal !== 'boolean'
  ) {
    return undefined
  }
  return { throughSeq: value.throughSeq, terminal: value.terminal }
}

function isRunEventEnvelope(value: unknown, runId: string): value is RunEvent {
  if (!isRecord(value)) return false
  return (
    value.v === 2 &&
    typeof value.seq === 'number' &&
    Number.isSafeInteger(value.seq) &&
    value.seq > 0 &&
    value.runId === runId &&
    typeof value.type === 'string' &&
    (RUN_EVENT_TYPES as readonly string[]).includes(value.type) &&
    typeof value.at === 'string' &&
    isRecord(value.payload)
  )
}

export class LodestarClient {
  readonly #baseUrl: string
  readonly #headers: LodestarClientOptions['headers']
  readonly #fetch: typeof fetch
  readonly #onUnauthorized: LodestarClientOptions['onUnauthorized']

  constructor(options: LodestarClientOptions) {
    // 空白 baseUrl 是配置错误，不是「用相对路径」：`''` 拼出来的是 `/runs`，会静默打到当前页面的源上。
    const baseUrl = options.baseUrl.trim()
    if (baseUrl.length === 0) throw new LodestarError('INVALID_ARGUMENT', 'baseUrl must not be blank')
    this.#baseUrl = baseUrl.replace(/\/+$/, '')
    this.#headers = options.headers
    // 默认 fetch 必须**间接**调用：`globalThis.fetch` 是带 brand check 的内建方法，
    // 裸引用之后若以别的 `this` 调用会报 `Illegal invocation`。
    this.#fetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
    this.#onUnauthorized = options.onUnauthorized
  }

  #notifyUnauthorized(): void {
    try {
      void Promise.resolve(this.#onUnauthorized?.()).catch(() => {
        // Callback failures do not change the protocol error.
      })
    } catch {
      // A synchronous callback failure has the same behavior.
    }
  }

  #protocolError(body: Record<string, unknown>, status: number): LodestarError {
    const { code, error, message, details } = body
    if (status !== 200 || !isHttpErrorCode(code) || error !== HTTP_ERROR_NUMBERS[code]) return invalidProtocolError(status)
    if (isIdentityErrorCode(code)) this.#notifyUnauthorized()
    return new LodestarError(code, typeof message === 'string' ? message : code, {
      status,
      details: { error, code, ...(typeof message === 'string' ? { message } : {}), ...(details === undefined ? {} : { details }) },
    })
  }

  async #readLegacyError(response: Response): Promise<LodestarError> {
    const failure = readLegacyError(response.status, await response.text())
    if (response.status === 401 && failure.code !== 'HTTP_ERROR') this.#notifyUnauthorized()
    return failure
  }

  /** N14：每次实时读取最小工具目录，不缓存响应。 */
  async capabilities(): Promise<CapabilitiesCatalogView> {
    const raw = await this.#request<unknown>('/capabilities', { method: 'GET' }, {})
    return requireCapabilitiesCatalog(raw)
  }

  /** N10：新建会话，响应只保留公开的回执字段。 */
  async createConversation(options: CreateConversationOptions = {}): Promise<CreateConversationResponse> {
    const title = options.title
    if (title !== undefined && typeof title !== 'string') throw new LodestarError('INVALID_ARGUMENT', 'title must be a string')
    const raw = await this.#request<unknown>('/conversations', { method: 'POST', body: JSON.stringify(title === undefined ? {} : { title }) })
    return requireCreateConversationResponse(raw)
  }

  /** N11：列出会话，query 只发调用方显式给出的 limit 与 includeArchived。 */
  async listConversations(options: { readonly limit?: number; readonly includeArchived?: boolean } = {}): Promise<ConversationListResponse> {
    const search = new URLSearchParams()
    if (options.limit !== undefined) {
      if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 200) {
        throw new LodestarError('INVALID_ARGUMENT', 'limit must be an integer between 1 and 200')
      }
      search.set('limit', String(options.limit))
    }
    if (options.includeArchived !== undefined) {
      if (typeof options.includeArchived !== 'boolean') throw new LodestarError('INVALID_ARGUMENT', 'includeArchived must be a boolean')
      search.set('includeArchived', options.includeArchived ? 'true' : 'false')
    }
    const suffix = search.toString()
    const raw = await this.#request<unknown>(`/conversations${suffix.length > 0 ? `?${suffix}` : ''}`, { method: 'GET' }, {})
    return requireConversationList(raw)
  }

  /** N12：会话详情；`activeRunId` 只在服务端给出时保留。 */
  async getConversation(conversationId: string): Promise<ConversationDetail> {
    const raw = await this.#request<unknown>(`/conversations/${encodeURIComponent(conversationId)}`, { method: 'GET' }, {})
    return requireConversationDetail(raw)
  }

  /** N13：重命名会话，body 只含 `title`。 */
  async renameConversation(conversationId: string, title: string): Promise<RenameConversationResponse> {
    if (typeof title !== 'string') throw new LodestarError('INVALID_ARGUMENT', 'title must be a string')
    const raw = await this.#request<unknown>(`/conversations/${encodeURIComponent(conversationId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    })
    return requireRenameConversationResponse(raw)
  }

  /** N13：归档或取消归档，body 只含 `archived`。 */
  async archiveConversation(conversationId: string, archived: boolean): Promise<ArchiveConversationResponse> {
    if (typeof archived !== 'boolean') throw new LodestarError('INVALID_ARGUMENT', 'archived must be a boolean')
    const raw = await this.#request<unknown>(`/conversations/${encodeURIComponent(conversationId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived }),
    })
    return requireArchiveConversationResponse(raw)
  }

  /** N7：`POST /runs`，请求体是 `CreateRunRequest`，返回 202 `CreateRunResponse`。 */
  async createRun(request: CreateRunRequest, options: CreateRunOptions = {}): Promise<CreateRunResponse> {
    const headers: Record<string, string> = {}
    if (options.idempotencyKey !== undefined) headers['idempotency-key'] = options.idempotencyKey
    const body: CreateRunRequest = {
      input: request.input,
      ...(request.routes === undefined ? {} : { routes: request.routes }),
      ...(request.conversationId === undefined ? {} : { conversationId: request.conversationId }),
    }
    const raw = await this.#request<unknown>('/runs', { method: 'POST', body: JSON.stringify(body), headers }, options)
    return requireCreateRunResponse(raw)
  }

  /**
   * 以同一幂等键重放 N7，返回原 runId（202 `replayed:true`）。
   *
   * N7 没有只读查询形态：同 key 同 body 重放，同 key 异 body 抛 409 `idempotency_key_conflict`；
   * 未命中会按 N7 创建新 run——调用方必须传回原始 `CreateRunRequest` 的全部字段。
   */
  async findRunByIdempotencyKey(key: string, request: CreateRunRequest, options: RequestOptions = {}): Promise<CreateRunResponse> {
    return this.createRun(request, { ...options, idempotencyKey: key })
  }

  /** N8：`POST /runs/:runId/cancel`；202 回执原样返回，409 `run_finished` 等错误照常抛出。 */
  async cancelRun(runId: string, options: RequestOptions = {}): Promise<CancelRunResponse> {
    const raw = await this.#request<unknown>(`/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', body: JSON.stringify({}) }, options)
    return requireCancelRunResponse(raw)
  }

  /** A04-4 第 15 路由：`POST /runs/:runId/reauthorize`，必须指定 Idempotency-Key。 */
  async reauthorizeRun(runId: string, request: ReauthorizeRequest, options: ReauthorizeRunOptions): Promise<ReauthorizeResponse> {
    if (typeof runId !== 'string' || runId.length === 0) throw new LodestarError('INVALID_ARGUMENT', 'runId must be non-empty')
    if (request === null || typeof request !== 'object' || Array.isArray(request)) {
      throw new LodestarError('INVALID_ARGUMENT', 'reauthorize request must be an object')
    }
    const keys = Object.keys(request)
    if (keys.length !== 2 || !keys.includes('blockId') || !keys.includes('requestRevision')) {
      throw new LodestarError('INVALID_ARGUMENT', 'reauthorize request must contain only blockId and requestRevision')
    }
    if (typeof request.blockId !== 'string' || !/^blk_[0-9a-f]{32}$/.test(request.blockId)) {
      throw new LodestarError('INVALID_ARGUMENT', 'blockId must be a valid block id')
    }
    if (typeof request.requestRevision !== 'number' || !Number.isSafeInteger(request.requestRevision) || request.requestRevision < 1) {
      throw new LodestarError('INVALID_ARGUMENT', 'requestRevision must be a positive safe integer')
    }
    const key = options.idempotencyKey
    if (typeof key !== 'string' || key.trim().length === 0 || key.length > 128) {
      throw new LodestarError('INVALID_ARGUMENT', 'idempotencyKey must be non-empty and at most 128 characters')
    }
    const raw = await this.#request<unknown>(
      `/runs/${encodeURIComponent(runId)}/reauthorize`,
      {
        method: 'POST',
        headers: { 'idempotency-key': key },
        body: JSON.stringify({ blockId: request.blockId, requestRevision: request.requestRevision }),
      },
      options
    )
    const result = requireReauthorizeResponse(raw)
    if (result.runId !== runId || result.blockId !== request.blockId || result.requestRevision !== request.requestRevision) {
      throw new LodestarError('HTTP_ERROR', '续权响应与原请求定位不一致', { details: raw })
    }
    return result
  }

  /** P02-50：显式补交当前 run 的业务凭据；复用 reauthorize 路径与 Idempotency-Key。 */
  async resumeRunCredentials(runId: string, options: ReauthorizeRunOptions): Promise<ResumeCredentialsResponse> {
    if (typeof runId !== 'string' || runId.length === 0) throw new LodestarError('INVALID_ARGUMENT', 'runId must be non-empty')
    const key = options?.idempotencyKey
    if (typeof key !== 'string' || key.trim().length === 0 || key.length > 128) {
      throw new LodestarError('INVALID_ARGUMENT', 'idempotencyKey must be non-empty and at most 128 characters')
    }
    const raw = await this.#request<unknown>(
      `/runs/${encodeURIComponent(runId)}/reauthorize`,
      {
        method: 'POST',
        headers: { 'idempotency-key': key },
        body: JSON.stringify({ kind: 'resume-credentials' }),
      },
      options
    )
    const result = requireResumeCredentialsResponse(raw)
    if (result.runId !== runId) {
      throw new LodestarError('HTTP_ERROR', '补交凭据响应与原 runId 不一致', { details: raw })
    }
    return result
  }

  /** N4：`GET /runs/:runId`，返回权威 `RunView`。 */
  async getRun(runId: string, options: RequestOptions = {}): Promise<RunView> {
    const raw = await this.#request<unknown>(`/runs/${encodeURIComponent(runId)}`, {}, options)
    return requireRunView(raw)
  }

  /** N5：`GET /runs/:runId/snapshot`，同一读快照里的 run / waits / operations / lastEventSeq。 */
  async getSnapshot(runId: string, options: RequestOptions = {}): Promise<RunSnapshot> {
    const raw = await this.#request<unknown>(`/runs/${encodeURIComponent(runId)}/snapshot`, {}, options)
    return requireSnapshot(raw)
  }

  /** N1：`GET /runs/:runId/waits`，含已闭合等待。 */
  async listWaits(runId: string, options: RequestOptions = {}): Promise<WaitListResponse> {
    const raw = await this.#request<unknown>(`/runs/${encodeURIComponent(runId)}/waits`, {}, options)
    return requireWaitListResponse(raw)
  }

  /** N2：`POST /runs/:runId/waits/:waitId/decision`，返回不含 runId/resumedRunId 的 `DecisionView`。 */
  async decideApproval(runId: string, waitId: string, input: DecideApprovalOptions, requestOptions: RequestOptions = {}): Promise<DecisionView> {
    const raw = await this.#request<unknown>(
      `/runs/${encodeURIComponent(runId)}/waits/${encodeURIComponent(waitId)}/decision`,
      { method: 'POST', body: JSON.stringify({ decision: input.decision }) },
      requestOptions
    )
    return requireDecisionView(raw)
  }

  /**
   * N3：`POST /runs/:runId/waits/:waitId/input`，返回不含 runId/resumedRunId 的 `InputSubmissionView`。
   *
   * 409 `idempotency_key_conflict` 等非 2xx 原样抛出，不能被当作已提交成功。
   */
  async submitForm(runId: string, waitId: string, input: SubmitFormOptions, requestOptions: RequestOptions = {}): Promise<InputSubmissionView> {
    const headers: Record<string, string> = {}
    if (input.idempotencyKey !== undefined) headers['idempotency-key'] = input.idempotencyKey
    const raw = await this.#request<unknown>(
      `/runs/${encodeURIComponent(runId)}/waits/${encodeURIComponent(waitId)}/input`,
      { method: 'POST', body: JSON.stringify({ inputVersion: input.inputVersion, values: input.values }), headers },
      requestOptions
    )
    return requireInputSubmissionView(raw)
  }

  /** N9：`GET /conversations/:conversationId/entries`，分页读会话条目。 */
  async listConversationItems(conversationId: string, query: ConversationEntriesQuery = {}, requestOptions: RequestOptions = {}): Promise<EntriesPageResponse> {
    const search = new URLSearchParams()
    if (query.afterSeq !== undefined) {
      if (!Number.isSafeInteger(query.afterSeq) || query.afterSeq < 0) {
        throw new LodestarError('INVALID_ARGUMENT', 'afterSeq must be a non-negative safe integer')
      }
      search.set('afterSeq', String(query.afterSeq))
    }
    if (query.limit !== undefined) search.set('limit', String(query.limit))
    const suffix = search.toString()
    const raw = await this.#request<unknown>(
      `/conversations/${encodeURIComponent(conversationId)}/entries${suffix.length > 0 ? `?${suffix}` : ''}`,
      {},
      requestOptions
    )
    return requireEntriesPage(raw)
  }

  /** N5 的 operations 投影。 */
  async getRunInvocations(runId: string, options: RequestOptions = {}): Promise<RunSnapshot['operations']> {
    const snapshot = await this.getSnapshot(runId, options)
    return snapshot.operations
  }

  /** 经 N6 `after` 重放持久事件：流在 `run.finished` 后结束，返回期间收到的持久事件。 */
  async getRunEvents(runId: string, query: RunEventsQuery = {}): Promise<RunEvent[]> {
    const events: RunEvent[] = []
    await this.subscribeEvents(runId, {
      ...(query.signal === undefined ? {} : { signal: query.signal }),
      ...(query.after === undefined ? {} : { after: query.after }),
      ...(query.lastEventId === undefined ? {} : { lastEventId: query.lastEventId }),
      ...(query.reconnect === undefined ? {} : { reconnect: query.reconnect }),
      onEvent: (event) => {
        events.push(event)
      },
    })
    return events
  }

  /**
   * N6：订阅 `/runs/:runId/events`。
   *
   * 只有 `event: run-event` 推进游标并回调 `onEvent`。四类瞬态帧只进 `onDelta`，
   * 既不推进游标也不参与 `seq <= snapshot.lastEventSeq` 的持久去重；`stream-ready`
   * 只通过 `onStreamReady` 标记实时窗口开始，不是持久事件。
   */
  async subscribeEvents(runId: string, options: SubscribeEventsOptions): Promise<void> {
    const reconnect = reconnectConfig(options.reconnect)
    const headerCursor = options.lastEventId === undefined ? undefined : normalizeCursor(options.lastEventId, 'lastEventId')
    const afterCursor = options.after === undefined ? undefined : normalizeCursor(options.after, 'after')
    const snapshotCursor = options.snapshotLastEventSeq === undefined ? undefined : normalizeCursor(options.snapshotLastEventSeq, 'snapshotLastEventSeq')
    let lastSeq = headerCursor === undefined ? Math.max(afterCursor ?? 0, snapshotCursor ?? 0) : Math.max(headerCursor, snapshotCursor ?? 0)
    let headerForced = headerCursor !== undefined || snapshotCursor !== undefined
    let attempt = 0
    const cursor: EventStreamCursor = {
      get cursor() {
        return lastSeq
      },
      alignTo(snapshotLastEventSeq: number): void {
        const aligned = normalizeCursor(snapshotLastEventSeq, 'snapshot.lastEventSeq')
        if (aligned > lastSeq) {
          lastSeq = aligned
          headerForced = true
        }
      },
    }
    options.onCursorReady?.(cursor)
    const reportDiagnostic = (code: 'invalid_transient_frame' | 'invalid_stream_control', event: string, reason: string): void => {
      try {
        options.onDiagnostic?.({ code, event, reason })
      } catch {
        // 诊断回调失败不影响持久流。
      }
    }

    for (;;) {
      try {
        options.onStreamReset?.()
      } catch {
        // 实时窗口复位失败不影响连接建立。
      }
      const headers = new Headers(await this.#headers?.())
      headers.set('accept', 'text/event-stream')
      const useHeader = (attempt === 0 && headerForced) || (attempt > 0 && lastSeq > 0)
      if (useHeader) headers.set('last-event-id', String(lastSeq))
      const search = new URLSearchParams()
      if (attempt === 0 && afterCursor !== undefined) search.set('after', String(afterCursor))
      const suffix = search.toString()
      const streamStartCursor = useHeader ? lastSeq : attempt === 0 ? (afterCursor ?? 0) : lastSeq

      let response: Response
      try {
        response = await this.#fetch(`${this.#baseUrl}/runs/${encodeURIComponent(runId)}/events${suffix.length > 0 ? `?${suffix}` : ''}`, {
          method: 'GET',
          headers,
          signal: options.signal,
        })
      } catch (error) {
        if (isAbort(error, options.signal)) throw new LodestarError('ABORTED', 'SSE 订阅已取消', { cause: error })
        if (reconnect && attempt < reconnect.maxAttempts) {
          await delay(Math.min(reconnect.initialDelayMs * 2 ** attempt, reconnect.maxDelayMs))
          attempt += 1
          continue
        }
        throw new LodestarError('NETWORK_ERROR', `SSE 连接失败：${describeError(error)}`, { cause: error })
      }

      if (!response.ok) {
        const error = await this.#readLegacyError(response)
        if (reconnect && error.retryable && attempt < reconnect.maxAttempts) {
          await delay(Math.min(reconnect.initialDelayMs * 2 ** attempt, reconnect.maxDelayMs))
          attempt += 1
          continue
        }
        throw error
      }
      const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (contentType === 'application/json') {
        const body: unknown = await response.json().catch(() => undefined)
        throw hasProtocolErrorFields(body) ? this.#protocolError(body, response.status) : invalidProtocolError(response.status)
      }
      if (contentType !== 'text/event-stream') {
        void response.body?.cancel().catch(() => {})
        throw new LodestarError('STREAM_ERROR', 'Invalid Lodestar event stream media type', { status: response.status })
      }
      if (!response.body) throw new LodestarError('STREAM_ERROR', 'SSE 响应没有可读流')

      let parseError: LodestarError | undefined
      let callbackError: LodestarError | undefined
      let terminalSeen = false
      let sawRetry = false
      let receivedCursor = streamStartCursor
      let ready = false
      let readyThroughSeq = 0
      let readyTerminal = false
      const parser = createParser({
        onEvent(message) {
          if (callbackError !== undefined) return
          const event = message.event ?? ''
          const hadRetry = sawRetry
          sawRetry = false
          if (event === 'ping') return

          if (event === 'message.delta' || event === 'tool.call.generated' || event === 'ui.highlight.issued' || event === 'ui.toast.issued') {
            // 瞬态帧无 id/retry，严格形状与 runId 校验失败只诊断丢弃，不推进游标也不中断持久流。
            if (message.data.length === 0 || message.id !== undefined || hadRetry || utf8ByteLength(message.data) > TRANSIENT_FRAME_MAX_BYTES) {
              reportDiagnostic('invalid_transient_frame', event, '瞬态帧不得携带 id/retry、为空或超过 64KiB 上限')
              return
            }
            let parsed: unknown
            try {
              parsed = JSON.parse(message.data) as unknown
            } catch {
              reportDiagnostic('invalid_transient_frame', event, '瞬态帧不是合法 JSON')
              return
            }
            if (!isTransientDeltaFrame(parsed, runId)) {
              reportDiagnostic('invalid_transient_frame', event, '瞬态帧形状、字符集、上限或 runId 不合法')
              return
            }
            if (!ready) {
              reportDiagnostic('invalid_transient_frame', event, '流尚未 ready，瞬态帧已丢弃')
              return
            }
            try {
              options.onDelta?.(parsed)
            } catch (error) {
              callbackError = new LodestarError('STREAM_ERROR', `SSE 回调处理失败：${describeError(error)}`, { cause: error, retryable: false })
            }
            return
          }

          if (event === 'stream-ready') {
            if (message.data.length === 0 || message.id !== undefined || hadRetry || utf8ByteLength(message.data) > TRANSIENT_FRAME_MAX_BYTES) {
              reportDiagnostic('invalid_stream_control', event, '控制标记不得携带 id/retry、为空或超过 64KiB 上限')
              return
            }
            let parsed: unknown
            try {
              parsed = JSON.parse(message.data) as unknown
            } catch {
              reportDiagnostic('invalid_stream_control', event, '控制标记不是合法 JSON')
              return
            }
            const control = parseStreamReadyControl(parsed, runId)
            if (control === undefined || ready || receivedCursor !== control.throughSeq) {
              reportDiagnostic('invalid_stream_control', event, '控制标记五键、runId、次序或水位不合法')
              return
            }
            ready = true
            readyThroughSeq = control.throughSeq
            readyTerminal = control.terminal
            try {
              options.onStreamReady?.({ throughSeq: control.throughSeq, terminal: control.terminal })
            } catch {
              // 上层实时窗口回调失败不改写流状态。
            }
            return
          }

          if (event !== 'run-event' || message.data.length === 0) return
          let parsed: unknown
          try {
            parsed = JSON.parse(message.data) as unknown
          } catch (error) {
            parseError = new LodestarError('STREAM_ERROR', 'SSE 事件不是合法 JSON', { cause: error })
            return
          }
          if (!isRunEventEnvelope(parsed, runId)) {
            parseError = new LodestarError('STREAM_ERROR', 'SSE 持久事件形状或 runId 不合法', { details: parsed })
            return
          }
          if (parsed.seq <= receivedCursor) return
          if (parsed.seq !== receivedCursor + 1) {
            parseError = new LodestarError('STREAM_ERROR', 'SSE 持久事件序号不连续')
            return
          }
          receivedCursor = parsed.seq
          if (parsed.type === 'run.finished') terminalSeen = true
          // 重复事件与 N5 快照已覆盖的更早事件都在这里被丢弃：不重复追加、不二次结算。
          // 被丢弃的 run.finished 仍是流的终态边界，所以 terminalSeen 必须先于去重记录。
          if (parsed.seq <= lastSeq) return
          try {
            options.onEvent(parsed)
          } catch (error) {
            callbackError = new LodestarError('STREAM_ERROR', `SSE 回调处理失败：${describeError(error)}`, { cause: error, retryable: false })
            return
          }
          lastSeq = parsed.seq
        },
        onRetry() {
          sawRetry = true
        },
        onError(error) {
          parseError = new LodestarError('STREAM_ERROR', `SSE 解析失败：${error.message}`, { cause: error })
        },
      })

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let done = false
      let readFailure: LodestarError | undefined
      try {
        while (!done) {
          const chunk = await reader.read()
          if (chunk.done) {
            done = true
            break
          }
          parser.feed(decoder.decode(chunk.value, { stream: true }))
          if (callbackError !== undefined) throw callbackError
          if (parseError) throw parseError
        }
        if (done) parser.feed(decoder.decode())
        if (callbackError !== undefined) throw callbackError
        if (parseError) throw parseError
      } catch (error) {
        if (isAbort(error, options.signal)) throw new LodestarError('ABORTED', 'SSE 订阅已取消', { cause: error })
        if (error instanceof LodestarError) throw error
        const failure = new LodestarError('STREAM_ERROR', `SSE 读取失败：${describeError(error)}`, { cause: error, retryable: true })
        if (!reconnect || attempt >= reconnect.maxAttempts) throw failure
        readFailure = failure
      } finally {
        if (!done) await reader.cancel().catch(() => {})
        reader.releaseLock()
      }

      if (readFailure !== undefined) {
        await delay(Math.min(reconnect!.initialDelayMs * 2 ** attempt, reconnect!.maxDelayMs))
        attempt += 1
        continue
      }

      const completedByTerminalReady = ready && readyTerminal && receivedCursor >= readyThroughSeq
      if (ready && (terminalSeen || completedByTerminalReady)) {
        options.onEnd?.({ lastEventSeq: lastSeq, terminal: true })
        return
      }

      const streamError = new LodestarError('STREAM_ERROR', '事件流在合法终局前结束', { retryable: true })
      if (!reconnect || attempt >= reconnect.maxAttempts) throw streamError
      await delay(Math.min(reconnect.initialDelayMs * 2 ** attempt, reconnect.maxDelayMs))
      attempt += 1
    }
  }

  async #request<T>(path: string, init: RequestInit = {}, options: RequestOptions = {}): Promise<T> {
    const headers = new Headers(await this.#headers?.())
    for (const [key, value] of new Headers(init.headers)) headers.set(key, value)
    headers.set('accept', 'application/json')
    if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json')

    let response: Response
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, { ...init, headers, signal: requestSignal(options) })
    } catch (error) {
      if (isAbort(error, options.signal)) throw new LodestarError('ABORTED', '请求已取消', { cause: error })
      throw new LodestarError('NETWORK_ERROR', `请求失败：${describeError(error)}`, { cause: error })
    }

    if (!response.ok) throw await this.#readLegacyError(response)

    const text = await response.text()
    if (text.length === 0) return undefined as T
    let body: unknown
    try {
      body = JSON.parse(text) as unknown
    } catch (error) {
      throw new LodestarError('HTTP_ERROR', 'Lodestar 响应不是合法 JSON', { status: response.status, details: text, cause: error })
    }
    if (hasProtocolErrorFields(body)) throw this.#protocolError(body, response.status)
    return body as T
  }
}

export function createLodestarClient(options: LodestarClientOptions): LodestarClient {
  return new LodestarClient(options)
}
