import { createHash, randomUUID } from 'node:crypto'
import { createAgentSliceDriver, projectSessionEntries, type ProjectionSnapshot, type SessionEntry } from '@eosway/lodestar-runtime'
import type {
  LifecycleModelExecutionPort,
  LifecycleModelHandoff,
  LifecycleProposedCall,
  LifecycleToolDefinition,
  ModelContextBody,
  TrustedScope,
  RunId,
  ConversationId,
  ExecutionOwner,
  ProgressPosition,
  NormalizedRouteHint,
} from '@eosway/lodestar-control'

import { projectModelSystemAndTools, type ModelService } from '../model.js'
import { createModelOutbound } from '../outbound/model.js'

export interface LifecycleSyntheticModelInput {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly attemptId: string
  readonly model: { readonly id: string; readonly provider: string; readonly api: string }
  readonly modelRef: string
  readonly contextDigest: string
  readonly toolCatalogRevision: string
  readonly system: string
  readonly messages: readonly unknown[]
  readonly tools: readonly unknown[]
}

export interface LifecycleSyntheticModel {
  readonly model: unknown
  respond(input: LifecycleSyntheticModelInput): unknown | Promise<unknown>
}

export interface LifecycleModelGrantClaimInput {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly attemptId: string
  readonly permissionRef?: string
}

export interface LifecycleModelPermit {
  consume(): boolean
  readonly binding?: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly attemptId: string
    readonly permissionRef: string
    readonly validUntil: number
  }
}

export type ClaimLifecycleModelGrant = (input: LifecycleModelGrantClaimInput) => LifecycleModelPermit | undefined

interface LifecycleModelExecutionCommonOptions {
  readonly definitions: readonly LifecycleToolDefinition[]
  readonly onModelRequest?: (input: {
    readonly runId: string
    readonly attemptId: string
    readonly modelRef: string
    readonly contextDigest: string
    readonly toolCatalogRevision: string
    readonly system: string
    readonly messages: readonly unknown[]
    readonly tools: readonly unknown[]
  }) => void
  readonly maxContextBytes?: number
}

export interface LifecycleSyntheticModelExecutionOptions extends LifecycleModelExecutionCommonOptions {
  readonly syntheticModel: LifecycleSyntheticModel
}

export interface LifecycleRealModelExecutionOptions extends LifecycleModelExecutionCommonOptions {
  readonly modelService: ModelService
  readonly claimModelGrant: ClaimLifecycleModelGrant
  readonly modelOutbound?: {
    readonly baseUrl: string
    readonly clock: { now(): number }
  }
}

export type LifecycleModelExecutionOptions = LifecycleSyntheticModelExecutionOptions | LifecycleRealModelExecutionOptions

function parseJsonObject(value: string | undefined): Record<string, unknown> {
  if (value === undefined) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function toRuntimeEntries(context: ModelContextBody, sourceEntries: readonly ModelContextBody['entries'][number][] = context.entries): SessionEntry[] {
  const entries: SessionEntry[] = []
  for (const entry of sourceEntries) {
    const base = {
      id: entry.id,
      conversationId: context.conversationId,
      seq: entry.seq,
      createdAt: entry.createdAt,
      ...(entry.runId === undefined ? {} : { runId: entry.runId }),
    }
    if (entry.kind === 'user_input') {
      const user = { ...base, kind: 'user_input', text: entry.userText ?? '' } as SessionEntry
      entries.push(user)
      continue
    }
    if (entry.kind === 'assistant_message') {
      let calls: Array<Record<string, unknown>> = []
      if (entry.assistantToolCalls !== undefined) {
        try {
          const parsed = JSON.parse(entry.assistantToolCalls) as unknown
          if (Array.isArray(parsed)) {
            calls = parsed
              .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item))
              .map((item) => ({
                operationId: String(item.operationId ?? ''),
                ...(typeof item.toolCallId === 'string' ? { toolCallId: item.toolCallId } : {}),
                toolName: String(item.toolName ?? ''),
                toolKind: typeof item.toolKind === 'string' ? item.toolKind : 'business.query',
                arguments: parseJsonObject(JSON.stringify(item.arguments ?? {})),
              }))
          }
        } catch {
          calls = []
        }
      }
      const assistant = {
        ...base,
        kind: 'assistant_message',
        text: entry.assistantText ?? '',
        toolCalls: calls,
      } as unknown as SessionEntry
      entries.push(assistant)
      continue
    }
    if (entry.kind === 'tool_result') {
      const tool = {
        ...base,
        kind: 'tool_result',
        operationId: entry.toolOperationId ?? '',
        status: entry.toolStatus ?? 'failed',
        text: entry.toolText ?? '',
        truncated: entry.toolTruncated === 1,
        isError: entry.toolIsError === 1,
        ...(entry.toolCode === undefined ? {} : { code: entry.toolCode }),
      } as unknown as SessionEntry
      entries.push(tool)
    }
  }
  return entries
}

const MANAGED_CONTEXT_PROPERTY = '__lodestarManagedContextV1'
const MANAGED_OUTCOMES = ['unknown', 'verified-succeeded', 'verified-failed', 'unattributed-succeeded', 'unattributed-failed'] as const
type ManagedProjectionOutcome = (typeof MANAGED_OUTCOMES)[number]

interface ManagedProjectionPair {
  readonly sourceRunId: string
  readonly batchId: string
  readonly assistantEntryId: string
  readonly resultEntryId: string
  readonly ordinal: number
  readonly toolCallId: string
  readonly operationId: string
  readonly dispatchId: string | null
  readonly mode: 'current-verified-success' | 'history'
  readonly outcome: ManagedProjectionOutcome
}

interface ManagedProjectionDescriptor {
  readonly v: 1
  readonly kind: 'projection'
  readonly scope: { readonly subjectId: string; readonly domainId: string }
  readonly requestRunId: string
  readonly conversationId: string
  readonly attemptId: string
  readonly owner: { readonly instanceId: string; readonly epoch: number }
  readonly position: { readonly checkpointRevision: number; readonly eventSequence: number }
  readonly throughSequence: number
  readonly pairs: readonly ManagedProjectionPair[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  if (Object.getOwnPropertyNames(record).length !== keys.length) return false
  return keys.every((key) => Object.hasOwn(record, key))
}

function isFrozenRecordWithKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isPlainRecord(value) || !Object.isFrozen(value) || !hasExactKeys(value, keys)) return false
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || !('value' in descriptor) || descriptor.get !== undefined || descriptor.set !== undefined) return false
    if (descriptor.enumerable !== true || descriptor.writable !== false || descriptor.configurable !== false) return false
  }
  return true
}

function isFrozenArray(value: unknown): value is readonly unknown[] {
  if (!Array.isArray(value) || !Object.isFrozen(value)) return false
  for (let index = 0; index < value.length; index += 1) if (!Object.hasOwn(value, index)) return false
  return Object.keys(value).length === value.length
}

function exactNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function readManagedProjection(
  context: ModelContextBody
): { readonly kind: 'absent' } | { readonly kind: 'invalid' } | { readonly kind: 'valid'; readonly descriptor: ManagedProjectionDescriptor } {
  const property = Object.getOwnPropertyDescriptor(context, MANAGED_CONTEXT_PROPERTY)
  if (property === undefined) return { kind: 'absent' }
  if (!('value' in property) || property.get !== undefined || property.set !== undefined) return { kind: 'invalid' }
  if (property.enumerable !== false || property.writable !== false || property.configurable !== false) return { kind: 'invalid' }
  const value = property.value
  const topKeys = ['v', 'kind', 'scope', 'requestRunId', 'conversationId', 'attemptId', 'owner', 'position', 'throughSequence', 'pairs'] as const
  if (!isFrozenRecordWithKeys(value, topKeys)) return { kind: 'invalid' }
  if (value.v !== 1 || value.kind !== 'projection') return { kind: 'invalid' }
  if (!exactNonEmptyText(value.requestRunId) || !exactNonEmptyText(value.conversationId) || !exactNonEmptyText(value.attemptId)) return { kind: 'invalid' }
  if (typeof value.throughSequence !== 'number' || !Number.isSafeInteger(value.throughSequence) || value.throughSequence < 0) return { kind: 'invalid' }
  const scope = value.scope
  if (!isFrozenRecordWithKeys(scope, ['subjectId', 'domainId']) || !exactNonEmptyText(scope.subjectId) || !exactNonEmptyText(scope.domainId))
    return { kind: 'invalid' }
  const owner = value.owner
  if (!isFrozenRecordWithKeys(owner, ['instanceId', 'epoch']) || !exactNonEmptyText(owner.instanceId)) return { kind: 'invalid' }
  if (typeof owner.epoch !== 'number' || !Number.isSafeInteger(owner.epoch) || owner.epoch < 1) return { kind: 'invalid' }
  const position = value.position
  if (!isFrozenRecordWithKeys(position, ['checkpointRevision', 'eventSequence'])) return { kind: 'invalid' }
  if (typeof position.checkpointRevision !== 'number' || !Number.isSafeInteger(position.checkpointRevision) || position.checkpointRevision < 0)
    return { kind: 'invalid' }
  if (typeof position.eventSequence !== 'number' || !Number.isSafeInteger(position.eventSequence) || position.eventSequence < 0) return { kind: 'invalid' }
  if (!isFrozenArray(value.pairs)) return { kind: 'invalid' }
  const pairKeys = [
    'sourceRunId',
    'batchId',
    'assistantEntryId',
    'resultEntryId',
    'ordinal',
    'toolCallId',
    'operationId',
    'dispatchId',
    'mode',
    'outcome',
  ] as const
  const pairs: ManagedProjectionPair[] = []
  for (const item of value.pairs) {
    if (!isFrozenRecordWithKeys(item, pairKeys)) return { kind: 'invalid' }
    if (
      !exactNonEmptyText(item.sourceRunId) ||
      !exactNonEmptyText(item.batchId) ||
      !exactNonEmptyText(item.assistantEntryId) ||
      !exactNonEmptyText(item.resultEntryId)
    )
      return { kind: 'invalid' }
    if (typeof item.ordinal !== 'number' || !Number.isSafeInteger(item.ordinal) || item.ordinal < 1 || item.ordinal > 256) return { kind: 'invalid' }
    if (!exactNonEmptyText(item.toolCallId) || !exactNonEmptyText(item.operationId)) return { kind: 'invalid' }
    if (item.dispatchId !== null && !exactNonEmptyText(item.dispatchId)) return { kind: 'invalid' }
    const mode = item.mode
    if (mode !== 'current-verified-success' && mode !== 'history') return { kind: 'invalid' }
    const outcome =
      typeof item.outcome === 'string' && (MANAGED_OUTCOMES as readonly string[]).includes(item.outcome)
        ? (item.outcome as ManagedProjectionOutcome)
        : undefined
    if (outcome === undefined) return { kind: 'invalid' }
    if (mode === 'current-verified-success' && outcome !== 'verified-succeeded') return { kind: 'invalid' }
    if (item.dispatchId === null && outcome !== 'unknown') return { kind: 'invalid' }
    pairs.push({
      sourceRunId: item.sourceRunId,
      batchId: item.batchId,
      assistantEntryId: item.assistantEntryId,
      resultEntryId: item.resultEntryId,
      ordinal: item.ordinal,
      toolCallId: item.toolCallId,
      operationId: item.operationId,
      dispatchId: item.dispatchId,
      mode,
      outcome,
    })
  }
  return {
    kind: 'valid',
    descriptor: {
      v: 1,
      kind: 'projection',
      scope: { subjectId: scope.subjectId, domainId: scope.domainId },
      requestRunId: value.requestRunId,
      conversationId: value.conversationId,
      attemptId: value.attemptId,
      owner: { instanceId: owner.instanceId, epoch: owner.epoch },
      position: { checkpointRevision: position.checkpointRevision, eventSequence: position.eventSequence },
      throughSequence: value.throughSequence,
      pairs,
    },
  }
}

function historyNote(pair: ManagedProjectionPair): string {
  const prefix = `历史操作记录（第 ${pair.ordinal} 项）：原工具响应未能确认。`
  if (pair.outcome === 'verified-succeeded') return `${prefix}后续绑定读核验确认操作成功。`
  if (pair.outcome === 'unknown') return `${prefix}截至本次读取仍未确认结果。`
  if (pair.outcome === 'verified-failed') return `${prefix}后续绑定读核验确认操作失败。`
  if (pair.outcome === 'unattributed-succeeded') return `${prefix}持久结论为操作成功，未归因于绑定读核验。`
  return `${prefix}持久结论为操作失败，未归因于绑定读核验。`
}

function projectManagedEntries(
  context: ModelContextBody,
  descriptor: ManagedProjectionDescriptor,
  input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly attemptId: string
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
  }
): readonly ModelContextBody['entries'][number][] | undefined {
  if (
    descriptor.scope.subjectId !== input.scope.subjectId ||
    descriptor.scope.domainId !== input.scope.domainId ||
    descriptor.requestRunId !== input.runId ||
    descriptor.conversationId !== input.conversationId ||
    descriptor.attemptId !== input.attemptId ||
    descriptor.owner.instanceId !== input.owner.instanceId ||
    descriptor.owner.epoch !== input.owner.epoch ||
    descriptor.position.checkpointRevision !== input.committedProgress.checkpointRevision ||
    descriptor.position.eventSequence !== input.committedProgress.eventSequence ||
    descriptor.throughSequence !== context.throughSequence
  ) {
    return undefined
  }
  const entriesById = new Map(context.entries.map((entry) => [entry.id, entry]))
  if (entriesById.size !== context.entries.length) return undefined
  const l28Ids = context.entries.filter((entry) => entry.kind === 'tool_result' && entry.toolCode === 'OPERATION_OUTCOME_UNKNOWN').map((entry) => entry.id)
  if (l28Ids.length !== descriptor.pairs.length) return undefined
  const covered = new Set<string>()
  const historyByAssistant = new Map<string, ManagedProjectionPair[]>()
  const currentByResult = new Map<string, ManagedProjectionPair>()
  for (const pair of descriptor.pairs) {
    if (covered.has(pair.resultEntryId)) return undefined
    covered.add(pair.resultEntryId)
    const assistant = entriesById.get(pair.assistantEntryId)
    const result = entriesById.get(pair.resultEntryId)
    if (
      assistant === undefined ||
      result === undefined ||
      assistant.kind !== 'assistant_message' ||
      result.kind !== 'tool_result' ||
      assistant.runId !== pair.sourceRunId ||
      result.runId !== pair.sourceRunId ||
      result.toolOperationId !== pair.operationId ||
      result.toolCode !== 'OPERATION_OUTCOME_UNKNOWN' ||
      result.toolText !== '操作结果不明。' ||
      result.toolIsError !== 1 ||
      result.toolTruncated !== 0 ||
      assistant.assistantToolCalls === undefined
    ) {
      return undefined
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(assistant.assistantToolCalls)
    } catch {
      return undefined
    }
    if (!Array.isArray(parsed) || pair.ordinal > parsed.length) return undefined
    const call = parsed[pair.ordinal - 1]
    if (!isPlainRecord(call) || call.toolCallId !== pair.toolCallId || call.operationId !== pair.operationId) return undefined
    if (pair.mode === 'current-verified-success') {
      currentByResult.set(pair.resultEntryId, pair)
    } else {
      const list = historyByAssistant.get(pair.assistantEntryId)
      if (list === undefined) historyByAssistant.set(pair.assistantEntryId, [pair])
      else list.push(pair)
    }
  }
  if (covered.size !== l28Ids.length || l28Ids.some((id) => !covered.has(id))) return undefined
  const historyCalls = new Map<string, Set<string>>()
  for (const [assistantId, pairs] of historyByAssistant) {
    historyCalls.set(assistantId, new Set(pairs.map((pair) => `${pair.toolCallId}\u0000${pair.operationId}`)))
  }
  const projected: ModelContextBody['entries'][number][] = []
  for (const entry of context.entries) {
    if (entry.kind === 'tool_result') {
      if (currentByResult.has(entry.id)) {
        projected.push({
          ...entry,
          toolStatus: 'succeeded',
          toolText: '原工具响应未能确认。后续绑定读核验确认操作成功。',
          toolTruncated: 0,
          toolIsError: 0,
          toolCode: undefined,
        })
      } else if (![...historyByAssistant.values()].some((pairs) => pairs.some((pair) => pair.resultEntryId === entry.id))) {
        projected.push(entry)
      }
      continue
    }
    if (entry.kind === 'assistant_message') {
      const historyPairs = historyByAssistant.get(entry.id)
      if (historyPairs === undefined) {
        projected.push(entry)
        continue
      }
      let calls: unknown[] = []
      if (entry.assistantToolCalls !== undefined) {
        try {
          const parsed = JSON.parse(entry.assistantToolCalls)
          if (Array.isArray(parsed)) calls = parsed
        } catch {
          calls = []
        }
      }
      const removed = historyCalls.get(entry.id) ?? new Set<string>()
      const keptCalls = calls.filter((raw) => {
        if (!isPlainRecord(raw)) return true
        return !removed.has(`${String(raw.toolCallId ?? '')}\u0000${String(raw.operationId ?? '')}`)
      })
      const notes = historyPairs.map((pair) => historyNote(pair))
      const original = entry.assistantText ?? ''
      projected.push({
        ...entry,
        assistantText: original.length === 0 ? notes.join('\n') : `${original}\n${notes.join('\n')}`,
        assistantToolCalls: JSON.stringify(keptCalls),
      })
      continue
    }
    projected.push(entry)
  }
  return projected
}

function createLocalStream(): {
  push(event: { readonly type: string; readonly [key: string]: unknown }): void
  result(): Promise<unknown>
  [Symbol.asyncIterator](): AsyncIterator<unknown>
} {
  const queue: unknown[] = []
  let waiter: (() => void) | undefined
  let ended = false
  let resolveFinal!: (value: unknown) => void
  const final = new Promise<unknown>((resolve) => {
    resolveFinal = resolve
  })
  return {
    push(event) {
      queue.push(event)
      if (event.type === 'done' || event.type === 'error') {
        ended = true
        resolveFinal(event.type === 'done' ? event.message : event.error)
      }
      const pending = waiter
      waiter = undefined
      pending?.()
    },
    result() {
      return final
    },
    async *[Symbol.asyncIterator]() {
      while (true) {
        if (queue.length > 0) {
          yield queue.shift()
          continue
        }
        if (ended) return
        await new Promise<void>((resolve) => {
          waiter = resolve
        })
      }
    },
  }
}

function assertUnicodeScalarString(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new Error(`lone high surrogate at ${index}`)
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error(`lone low surrogate at ${index}`)
    }
  }
}

/** Canonical JSON v1: ECMAScript finite numbers/strings, UTF-16 key order, no whitespace. */
export function canonicalJsonV1(value: unknown): string {
  const seen = new Set<object>()
  const encode = (candidate: unknown): string => {
    if (candidate === null) return 'null'
    const kind = typeof candidate
    if (kind === 'boolean') return candidate === true ? 'true' : 'false'
    if (kind === 'number') {
      if (!Number.isFinite(candidate as number)) throw new Error('non-finite number')
      return JSON.stringify(candidate as number)
    }
    if (kind === 'string') {
      assertUnicodeScalarString(candidate as string)
      return JSON.stringify(candidate as string)
    }
    if (kind !== 'object') throw new Error(`unsupported value type ${kind}`)
    const object = candidate as object
    if (seen.has(object)) throw new Error('cycle')
    seen.add(object)
    try {
      if (Array.isArray(object)) {
        const result: string[] = []
        for (let index = 0; index < object.length; index += 1) {
          if (!Object.hasOwn(object, index)) throw new Error(`sparse array hole at ${index}`)
          const element = object[index]
          if (element === undefined) throw new Error(`undefined array element at ${index}`)
          result.push(encode(element))
        }
        return `[${result.join(',')}]`
      }
      if (Object.getPrototypeOf(object) !== Object.prototype && Object.getPrototypeOf(object) !== null) {
        throw new Error('non-plain object')
      }
      if (Object.getOwnPropertySymbols(object).length > 0) throw new Error('symbol key')
      const record = object as Record<string, unknown>
      const keys = Object.keys(record)
      keys.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      const pairs: string[] = []
      for (const key of keys) {
        assertUnicodeScalarString(key)
        const descriptor = Object.getOwnPropertyDescriptor(record, key)
        if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) throw new Error('accessor property')
        const nested = record[key]
        if (nested === undefined) throw new Error('undefined object property value')
        pairs.push(`${JSON.stringify(key)}:${encode(nested)}`)
      }
      return `{${pairs.join(',')}}`
    } finally {
      seen.delete(object)
    }
  }
  return encode(value)
}

function sha256Utf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function toolCatalogRevisionV1(tools: readonly unknown[]): string {
  return sha256Utf8(canonicalJsonV1(tools))
}

export function buildModelRequestPayload(args: {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly conversationId: ConversationId
  readonly attemptId: string
  readonly owner: ExecutionOwner
  readonly committedProgress: ProgressPosition
  readonly throughSequence: number
  readonly lastSequence: number
  readonly routes: readonly NormalizedRouteHint[] | undefined
  readonly modelRef: string
  readonly toolCatalogRevision: string
  readonly system: string
  readonly messages: readonly unknown[]
  readonly tools: readonly unknown[]
}): Record<string, unknown> {
  return {
    v: 1,
    kind: 'lodestar.lifecycle.model-request',
    scope: args.scope,
    runId: args.runId,
    conversationId: args.conversationId,
    attemptId: args.attemptId,
    owner: args.owner,
    position: args.committedProgress,
    context: {
      throughSequence: args.throughSequence,
      lastSequence: args.lastSequence,
      routes: args.routes === undefined ? null : args.routes,
    },
    modelRef: args.modelRef,
    toolCatalogRevision: args.toolCatalogRevision,
    system: args.system,
    messages: args.messages,
    tools: args.tools,
  }
}

function captureJsonSafeMessages(raw: unknown): readonly { role: string }[] {
  if (!Array.isArray(raw)) throw new Error('messages must be an array')
  const seen = new Set<object>()
  const clone = (value: unknown): unknown => {
    if (value === null) return null
    const kind = typeof value
    if (kind === 'boolean') return value
    if (kind === 'number') {
      if (!Number.isFinite(value as number)) throw new Error('non-finite number')
      return value
    }
    if (kind === 'string') {
      assertUnicodeScalarString(value as string)
      return value
    }
    if (kind !== 'object') throw new Error(`unsupported value type ${kind}`)
    const object = value as object
    if (seen.has(object)) throw new Error('cycle')
    seen.add(object)
    try {
      if (Array.isArray(object)) {
        const result: unknown[] = []
        for (let index = 0; index < object.length; index += 1) {
          if (!Object.hasOwn(object, index)) throw new Error(`sparse array hole at ${index}`)
          const element = object[index]
          if (element === undefined) throw new Error(`undefined array element at ${index}`)
          result.push(clone(element))
        }
        return result
      }
      if (Object.getPrototypeOf(object) !== Object.prototype && Object.getPrototypeOf(object) !== null) {
        throw new Error('non-plain object')
      }
      if (Object.getOwnPropertySymbols(object).length > 0) throw new Error('symbol key')
      const record = object as Record<string, unknown>
      const output: Record<string, unknown> = {}
      for (const key of Object.keys(record)) {
        const descriptor = Object.getOwnPropertyDescriptor(record, key)
        if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) throw new Error('accessor property')
        const value = record[key]
        if (value === undefined) continue
        output[key] = clone(value)
      }
      return output
    } finally {
      seen.delete(object)
    }
  }
  return clone(raw) as readonly { role: string }[]
}

export function captureActualTranscript(piContext: {
  readonly messages?: unknown
}): { readonly messages: readonly { role: string }[]; readonly system: string; readonly tools: readonly unknown[] } | undefined {
  try {
    const raw = piContext.messages
    if (!Array.isArray(raw)) return undefined
    const messages = captureJsonSafeMessages(raw)
    const { system, tools } = projectModelSystemAndTools(messages)
    return { messages, system, tools }
  } catch {
    return undefined
  }
}

function prepareInvalid(_reason: 'scope' | 'runId' | 'conversationId' | 'attemptId' | 'watermark' | 'routes' | 'owner' | 'progress') {
  return { kind: 'stopped' as const, reason: 'invalid-context' as const }
}

function normalizedRouteValue(route: unknown): { readonly path: string; readonly title?: string; readonly query?: readonly string[] } | undefined {
  if (!isPlainRecord(route)) return undefined
  const keys = Object.keys(route)
  if (keys.some((key) => key !== 'path' && key !== 'title' && key !== 'query')) return undefined
  if (typeof route.path !== 'string') return undefined
  if (route.title !== undefined && typeof route.title !== 'string') return undefined
  if (route.query !== undefined) {
    if (!Array.isArray(route.query) || !route.query.every((entry) => typeof entry === 'string')) return undefined
  }
  return {
    path: route.path,
    ...(route.title === undefined ? {} : { title: route.title }),
    ...(route.query === undefined ? {} : { query: [...route.query] }),
  }
}

function sameRouteValue(left: unknown, right: unknown): boolean {
  const l = normalizedRouteValue(left)
  const r = normalizedRouteValue(right)
  if (l === undefined || r === undefined) return false
  if (l.path !== r.path || l.title !== r.title) return false
  const lq = l.query
  const rq = r.query
  if (lq === undefined || rq === undefined) return lq === rq
  if (lq.length !== rq.length) return false
  for (let index = 0; index < lq.length; index += 1) if (lq[index] !== rq[index]) return false
  return true
}

function prepareRoutesMatch(inputRoutes: readonly NormalizedRouteHint[] | undefined, context: ModelContextBody): boolean {
  if (inputRoutes === undefined) return !Object.hasOwn(context, 'routes')
  const contextRoutes = (context as { readonly routes?: unknown }).routes
  if (!Array.isArray(inputRoutes) || !Array.isArray(contextRoutes) || inputRoutes.length !== contextRoutes.length) return false
  for (let index = 0; index < inputRoutes.length; index += 1) {
    if (!sameRouteValue(inputRoutes[index], contextRoutes[index])) return false
  }
  return true
}

function readModelInfo(value: unknown): { readonly id: string; readonly provider: string; readonly api: string } | undefined {
  if (!isPlainRecord(value)) return undefined
  if (typeof value.id !== 'string' || value.id.length === 0) return undefined
  if (typeof value.provider !== 'string' || value.provider.length === 0) return undefined
  if (typeof value.api !== 'string' || value.api.length === 0) return undefined
  return { id: value.id, provider: value.provider, api: value.api }
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) if (!valuesEqual(left[index], right[index])) return false
    return true
  }
  if (isPlainRecord(left) && isPlainRecord(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      if (!Object.hasOwn(right, key)) return false
      if (!valuesEqual(left[key], right[key])) return false
    }
    return true
  }
  return false
}

function freezeValue<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) {
    for (const item of value) freezeValue(item)
  } else {
    for (const item of Object.values(value as Record<string, unknown>)) freezeValue(item)
  }
  return Object.freeze(value)
}

interface PreparedState {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly conversationId: ConversationId
  readonly owner: ExecutionOwner
  readonly committedProgress: ProgressPosition
  readonly attemptId: string
  readonly routes: readonly NormalizedRouteHint[] | undefined
  readonly throughSequence: number
  readonly lastSequence: number
  readonly modelInfo: { readonly id: string; readonly provider: string; readonly api: string }
  readonly modelRef: string
  readonly contextDigest: string
  readonly toolCatalogRevision: string
  readonly snapshot: {
    readonly system: string
    readonly messages: readonly { role: string }[]
    readonly tools: readonly unknown[]
  }
  readonly prepared: {
    readonly attemptId: string
    readonly modelRef: string
    readonly contextDigest: string
    readonly toolCatalogRevision: string
  }
  consumed: boolean
  streamEntered: boolean
  responded: boolean
  actualSent: boolean
  preSendReason: 'prepared-mismatch' | 'actual-mismatch' | 'authority-lost' | undefined
}

/**
 * P02-30 single-turn adapter around the frozen runtime driver. Every tool
 * batch resolves to host handoff and the dispatcher always rejects; the
 * control layer alone decides how to persist and execute the proposal.
 */
export function createLifecycleModelExecution(options: LifecycleModelExecutionOptions): LifecycleModelExecutionPort {
  const preparedStates = new WeakMap<object, PreparedState>()
  const realOptions = 'modelService' in options ? options : undefined
  const syntheticOptions = realOptions === undefined ? (options as LifecycleSyntheticModelExecutionOptions) : undefined
  const modelSource = realOptions === undefined ? syntheticOptions!.syntheticModel.model : realOptions.modelService.model

  const prepare = async (input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly context: ModelContextBody
    readonly routes?: readonly NormalizedRouteHint[]
  }) => {
    const context = input.context
    if (input.scope.subjectId !== context.scope.subjectId || input.scope.domainId !== context.scope.domainId) return prepareInvalid('scope')
    if (input.runId !== context.runId) return prepareInvalid('runId')
    if (input.conversationId !== context.conversationId) return prepareInvalid('conversationId')
    if (typeof input.attemptId !== 'string' || input.attemptId.length === 0) return prepareInvalid('attemptId')
    if (!Number.isSafeInteger(context.throughSequence) || !Number.isSafeInteger(context.lastSequence) || context.throughSequence !== context.lastSequence)
      return prepareInvalid('watermark')
    if (!prepareRoutesMatch(input.routes, context)) return prepareInvalid('routes')
    if (!Array.isArray(context.entries) || context.throughSequence < 0 || context.lastSequence < 0) return prepareInvalid('watermark')
    if (context.entries.length === 0) {
      if (context.throughSequence !== 0 || context.lastSequence !== 0) return prepareInvalid('watermark')
    } else {
      const last = context.entries[context.entries.length - 1]
      if (last === undefined || last.seq !== context.throughSequence) return prepareInvalid('watermark')
    }
    if (
      !isPlainRecord(input.owner) ||
      typeof input.owner.instanceId !== 'string' ||
      input.owner.instanceId.length === 0 ||
      !Number.isSafeInteger(input.owner.epoch) ||
      input.owner.epoch < 0
    ) {
      return prepareInvalid('owner')
    }
    if (
      !isPlainRecord(input.committedProgress) ||
      !Number.isSafeInteger(input.committedProgress.checkpointRevision) ||
      input.committedProgress.checkpointRevision < 0 ||
      !Number.isSafeInteger(input.committedProgress.eventSequence) ||
      input.committedProgress.eventSequence < 0
    ) {
      return prepareInvalid('progress')
    }
    const projectionRead = readManagedProjection(context)
    if (projectionRead.kind === 'invalid') return prepareInvalid('watermark')
    let sourceEntries: readonly ModelContextBody['entries'][number][] = context.entries
    if (projectionRead.kind === 'valid') {
      const projected = projectManagedEntries(context, projectionRead.descriptor, {
        scope: input.scope,
        runId: input.runId,
        conversationId: input.conversationId,
        attemptId: input.attemptId,
        owner: input.owner,
        committedProgress: input.committedProgress,
      })
      if (projected === undefined) return prepareInvalid('watermark')
      sourceEntries = projected
    }
    const modelInfo = readModelInfo(modelSource)
    if (modelInfo === undefined) return { kind: 'stopped' as const, reason: 'invalid-model' as const }
    const entries = toRuntimeEntries(context, sourceEntries)
    const toolLoadout = options.definitions.map((definition) => ({
      name: definition.toolName,
      kind: definition.toolKind as never,
      description: definition.toolName,
      parameters: definition.parameters,
    }))
    const projection = projectSessionEntries(entries, {
      systemSections: [],
      toolLoadout,
      budget: { maxContextBytes: options.maxContextBytes ?? 256 * 1024 },
      model: { model: modelInfo.id, provider: modelInfo.provider, api: modelInfo.api },
    })
    if (projection.kind !== 'complete') return { kind: 'stopped' as const, reason: 'projection-incomplete' as const }
    const baseline = captureActualTranscript({ messages: projection.snapshot.messages })
    if (baseline === undefined) return { kind: 'stopped' as const, reason: 'projection-incomplete' as const }
    const modelRef = canonicalJsonV1({ api: modelInfo.api, model: modelInfo.id, provider: modelInfo.provider })
    const toolCatalogRevision = toolCatalogRevisionV1(baseline.tools)
    const routes = input.routes === undefined ? undefined : [...input.routes]
    const payload = buildModelRequestPayload({
      scope: input.scope,
      runId: input.runId,
      conversationId: input.conversationId,
      attemptId: input.attemptId,
      owner: input.owner,
      committedProgress: input.committedProgress,
      throughSequence: context.throughSequence,
      lastSequence: context.lastSequence,
      routes,
      modelRef,
      toolCatalogRevision,
      system: baseline.system,
      messages: baseline.messages,
      tools: baseline.tools,
    })
    const contextDigest = sha256Utf8(canonicalJsonV1(payload))
    const prepared = Object.freeze({
      attemptId: input.attemptId,
      modelRef,
      contextDigest,
      toolCatalogRevision,
    })
    const state: PreparedState = {
      scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
      runId: input.runId,
      conversationId: input.conversationId,
      owner: { instanceId: input.owner.instanceId, epoch: input.owner.epoch },
      committedProgress: {
        checkpointRevision: input.committedProgress.checkpointRevision,
        eventSequence: input.committedProgress.eventSequence,
      },
      attemptId: input.attemptId,
      routes,
      throughSequence: context.throughSequence,
      lastSequence: context.lastSequence,
      modelInfo,
      modelRef,
      contextDigest,
      toolCatalogRevision,
      snapshot: {
        system: baseline.system,
        messages: baseline.messages,
        tools: baseline.tools,
      },
      prepared,
      consumed: false,
      streamEntered: false,
      responded: false,
      actualSent: false,
      preSendReason: undefined,
    }
    preparedStates.set(prepared, state)
    return { kind: 'prepared' as const, prepared }
  }

  const startOrResume = async (input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly prepared: {
      readonly attemptId: string
      readonly modelRef: string
      readonly contextDigest: string
      readonly toolCatalogRevision: string
    }
    readonly beforeSend: (values: {
      readonly modelRef: string
      readonly contextDigest: string
      readonly toolCatalogRevision: string
    }) =>
      | Promise<{ readonly ok: false; readonly reason: 'authority-lost' } | { readonly ok: true; readonly finalGate: () => boolean }>
      | { readonly ok: false; readonly reason: 'authority-lost' }
      | { readonly ok: true; readonly finalGate: () => boolean }
  }): Promise<LifecycleModelHandoff> => {
    const preparedInput = input.prepared
    if (preparedInput === null || typeof preparedInput !== 'object') return { kind: 'pre-send', reason: 'prepared-mismatch' }
    const state = preparedStates.get(preparedInput as object)
    if (state === undefined || state.consumed) return { kind: 'pre-send', reason: 'prepared-mismatch' }
    state.consumed = true
    if (
      preparedInput.attemptId !== input.attemptId ||
      preparedInput.attemptId !== state.attemptId ||
      preparedInput.modelRef !== state.modelRef ||
      preparedInput.contextDigest !== state.contextDigest ||
      preparedInput.toolCatalogRevision !== state.toolCatalogRevision ||
      input.attemptId !== state.attemptId ||
      input.scope.subjectId !== state.scope.subjectId ||
      input.scope.domainId !== state.scope.domainId ||
      input.runId !== state.runId ||
      input.conversationId !== state.conversationId ||
      input.owner.instanceId !== state.owner.instanceId ||
      input.owner.epoch !== state.owner.epoch ||
      input.committedProgress.checkpointRevision !== state.committedProgress.checkpointRevision ||
      input.committedProgress.eventSequence !== state.committedProgress.eventSequence
    ) {
      return { kind: 'pre-send', reason: 'prepared-mismatch' }
    }
    if (typeof input.beforeSend !== 'function') return { kind: 'pre-send', reason: 'authority-lost' }

    const failureMessage = (reason: 'actual-mismatch' | 'authority-lost'): Record<string, unknown> => ({
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      api: state.modelInfo.api,
      provider: state.modelInfo.provider,
      model: state.modelInfo.id,
      stopReason: 'error',
      errorMessage: reason,
      timestamp: Date.now(),
      usage: {
        input: 0,
        output: 0,
        totalTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    })
    const failureStream = (reason: 'actual-mismatch' | 'authority-lost') => {
      state.preSendReason = reason
      const stream = createLocalStream()
      const failed = failureMessage(reason)
      stream.push({ type: 'start', partial: failed })
      stream.push({ type: 'done', reason: 'error', message: failed })
      return stream
    }
    const actualModel = (model: unknown): { readonly id: string; readonly provider: string; readonly api: string } | undefined => readModelInfo(model)
    const payloadDigest = (
      actual: { readonly messages: readonly { role: string }[]; readonly system: string; readonly tools: readonly unknown[] },
      modelInfo: { readonly id: string; readonly provider: string; readonly api: string },
      modelRef: string
    ) => {
      const toolCatalogRevision = toolCatalogRevisionV1(actual.tools)
      const digest = sha256Utf8(
        canonicalJsonV1(
          buildModelRequestPayload({
            scope: state.scope,
            runId: state.runId,
            conversationId: state.conversationId,
            attemptId: state.attemptId,
            owner: state.owner,
            committedProgress: state.committedProgress,
            throughSequence: state.throughSequence,
            lastSequence: state.lastSequence,
            routes: state.routes,
            modelRef,
            toolCatalogRevision,
            system: actual.system,
            messages: actual.messages,
            tools: actual.tools,
          })
        )
      )
      return { modelInfo, modelRef, toolCatalogRevision, digest }
    }

    const streamFn = async (_model: unknown, piContext: unknown, streamOptions?: unknown) => {
      if (state.streamEntered) {
        const stream = createLocalStream()
        stream.push({ type: 'error', error: new Error('duplicate stream entry') })
        return stream
      }
      state.streamEntered = true
      const initialCapture = captureActualTranscript(piContext as { readonly messages?: unknown })
      if (initialCapture === undefined) return failureStream('actual-mismatch')
      const initialModel = actualModel(_model)
      if (initialModel === undefined) return failureStream('actual-mismatch')
      const initialModelRef = canonicalJsonV1({ api: initialModel.api, model: initialModel.id, provider: initialModel.provider })
      let initialComputed: ReturnType<typeof payloadDigest>
      try {
        initialComputed = payloadDigest(initialCapture, initialModel, initialModelRef)
      } catch {
        return failureStream('actual-mismatch')
      }
      if (
        initialComputed.modelRef !== state.modelRef ||
        initialComputed.toolCatalogRevision !== state.toolCatalogRevision ||
        initialComputed.digest !== state.contextDigest ||
        !valuesEqual(initialCapture, state.snapshot)
      ) {
        return failureStream('actual-mismatch')
      }
      const values = {
        modelRef: initialComputed.modelRef,
        contextDigest: initialComputed.digest,
        toolCatalogRevision: initialComputed.toolCatalogRevision,
      }
      let gateResult
      try {
        gateResult = await input.beforeSend(values)
      } catch {
        return failureStream('authority-lost')
      }
      if (gateResult === null || typeof gateResult !== 'object' || gateResult.ok !== true) return failureStream('authority-lost')
      if (typeof gateResult.finalGate !== 'function') return failureStream('authority-lost')
      const finalGate: () => boolean = gateResult.finalGate
      let realBoundStream: ReturnType<typeof createBoundModelStream> | undefined
      if (realOptions !== undefined) {
        const permit = realOptions.claimModelGrant({ scope: state.scope, runId: state.runId, attemptId: state.attemptId })
        if (permit === undefined) return failureStream('authority-lost')
        realBoundStream = createBoundModelStream(
          realOptions.modelService,
          permit,
          () => {
            state.actualSent = true
            state.responded = true
          },
          () => failureStream('authority-lost') as never,
          realOptions.modelOutbound === undefined
            ? undefined
            : {
                target: `/runs/${state.runId}/model/attempts/${state.attemptId}`,
                requestDigest: initialComputed.digest,
                baseUrl: realOptions.modelOutbound.baseUrl,
                clock: realOptions.modelOutbound.clock,
              }
        )
      }
      const frozenActual = freezeValue({
        runId: state.runId,
        attemptId: state.attemptId,
        modelRef: initialComputed.modelRef,
        contextDigest: initialComputed.digest,
        toolCatalogRevision: initialComputed.toolCatalogRevision,
        system: initialCapture.system,
        messages: initialCapture.messages,
        tools: initialCapture.tools,
      })
      try {
        const observed = options.onModelRequest?.(frozenActual) as unknown
        if (
          observed !== null &&
          (typeof observed === 'object' || typeof observed === 'function') &&
          typeof (observed as { readonly then?: unknown }).then === 'function'
        ) {
          void Promise.resolve(observed).catch(() => {})
        }
      } catch {
        // Observer failures must not block the model request.
      }
      const finalCapture = captureActualTranscript(piContext as { readonly messages?: unknown })
      if (finalCapture === undefined) return failureStream('actual-mismatch')
      const finalModel = actualModel(_model)
      if (finalModel === undefined) return failureStream('actual-mismatch')
      const finalModelRef = canonicalJsonV1({ api: finalModel.api, model: finalModel.id, provider: finalModel.provider })
      let finalComputed: ReturnType<typeof payloadDigest>
      try {
        finalComputed = payloadDigest(finalCapture, finalModel, finalModelRef)
      } catch {
        return failureStream('actual-mismatch')
      }
      if (
        finalComputed.modelRef !== state.modelRef ||
        finalComputed.toolCatalogRevision !== state.toolCatalogRevision ||
        finalComputed.digest !== state.contextDigest ||
        !valuesEqual(finalCapture, state.snapshot)
      ) {
        return failureStream('actual-mismatch')
      }
      let gatePassed: boolean
      try {
        gatePassed = finalGate() === true
      } catch {
        gatePassed = false
      }
      if (!gatePassed) return failureStream('authority-lost')
      if (realOptions !== undefined) {
        return await realBoundStream!(_model as never, piContext as never, streamOptions as never)
      }
      state.actualSent = true
      state.responded = true
      const stream = createLocalStream()
      void Promise.resolve(
        syntheticOptions!.syntheticModel.respond({
          scope: state.scope,
          runId: state.runId,
          attemptId: state.attemptId,
          model: finalModel,
          modelRef: finalComputed.modelRef,
          contextDigest: finalComputed.digest,
          toolCatalogRevision: finalComputed.toolCatalogRevision,
          system: finalCapture.system,
          messages: finalCapture.messages,
          tools: finalCapture.tools,
        })
      ).then(
        (rawMessage) => {
          const message = rawMessage as { readonly stopReason?: string; readonly content?: unknown }
          stream.push({ type: 'start', partial: message })
          const reason =
            message.stopReason === 'toolUse'
              ? 'toolUse'
              : message.stopReason === 'length'
                ? 'length'
                : message.stopReason === 'aborted'
                  ? 'aborted'
                  : message.stopReason === 'error'
                    ? 'error'
                    : 'stop'
          stream.push({ type: 'done', reason, message })
        },
        () => {
          const failed = {
            role: 'assistant',
            content: [{ type: 'text', text: '' }],
            api: state.modelInfo.api,
            provider: state.modelInfo.provider,
            model: state.modelInfo.id,
            stopReason: 'error',
            errorMessage: 'synthetic model error',
            timestamp: Date.now(),
            usage: {
              input: 0,
              output: 0,
              totalTokens: 0,
              cacheRead: 0,
              cacheWrite: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          }
          stream.push({ type: 'start', partial: failed })
          stream.push({ type: 'done', reason: 'error', message: failed })
        }
      )
      return stream
    }
    let result
    try {
      result = await createAgentSliceDriver().run({
        projection: {
          systemSections: [],
          system: state.snapshot.system,
          tools: state.snapshot.tools as never,
          messages: state.snapshot.messages as never,
          model: { model: state.modelInfo.id, provider: state.modelInfo.provider, api: state.modelInfo.api },
        },
        model: modelSource as never,
        streamFn: streamFn as never,
        coordinator: { reportFact() {} },
        toolBoundary: {
          resolveBatch(calls) {
            return calls.map(() => ({ route: 'host' as const, reason: 'control-batch-handoff' }))
          },
        },
        dispatcher: {
          async dispatch() {
            return { outcome: 'not_dispatched', operationId: '', inputVersion: 1, reason: 'control-batch-handoff' } as never
          },
        },
        assistantEntryId: `entry_${randomUUID()}`,
      })
    } catch {
      if (!state.actualSent) return { kind: 'pre-send', reason: state.preSendReason ?? 'actual-mismatch' }
      return { kind: 'stopped', reason: 'invalid-proposal' }
    }
    if (!state.actualSent) return { kind: 'pre-send', reason: state.preSendReason ?? 'actual-mismatch' }
    if (result.status === 'model_length') return { kind: 'stopped', reason: 'model-length' }
    if (result.status === 'model_error') return { kind: 'stopped', reason: 'model-error' }
    if (result.status === 'aborted') return { kind: 'stopped', reason: 'aborted' }
    if (result.status !== 'turn' || result.assistant === undefined) return { kind: 'stopped', reason: 'invalid-proposal' }
    if (result.toolBatch !== undefined && result.toolBatch.disposition !== 'host_required') {
      return { kind: 'stopped', reason: 'invalid-proposal' }
    }
    const assistantCalls = result.assistant.toolCalls ?? []
    if (result.toolBatch !== undefined) {
      const batchIds = result.toolBatch.calls.map((call) => call.toolCallId)
      if (batchIds.length !== assistantCalls.length) return { kind: 'stopped', reason: 'invalid-proposal' }
      for (let index = 0; index < batchIds.length; index += 1) {
        if (batchIds[index] !== assistantCalls[index]!.toolCallId) return { kind: 'stopped', reason: 'invalid-proposal' }
      }
    }
    const calls: LifecycleProposedCall[] = assistantCalls.map((call) => ({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      arguments: call.arguments as Readonly<Record<string, unknown>>,
    }))
    const handoff: LifecycleModelHandoff = {
      kind: 'proposal',
      assistant: {
        entryId: `entry_${randomUUID()}`,
        text: result.assistant.text,
        calls,
      },
      attemptId: state.attemptId,
    }
    return handoff
  }

  return {
    prepare,
    startOrResume,
    async deliverContinuation(input) {
      void input
    },
  }
}

/** P02-45 normal governed path: one persistent Pi instance with control-owned turn commits. */
export function createPersistentPiModelExecution(options: LifecycleRealModelExecutionOptions): LifecycleModelExecutionPort & {
  stopSession(input: { readonly scope: TrustedScope; readonly runId: RunId }): Promise<void>
} {
  const preparedStates = new WeakMap<object, PersistentPreparedState>()
  const sessions = new Map<string, PersistentSession>()
  const modelSource = options.modelService.model
  const sessionKey = (scope: TrustedScope, runId: string): string => `${scope.subjectId}\u0000${scope.domainId}\u0000${runId}`

  interface Deferred<T> {
    readonly promise: Promise<T>
    resolve(value: T): void
  }
  const deferred = <T>(): Deferred<T> => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  interface PersistentPreparedState {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly routes: readonly NormalizedRouteHint[] | undefined
    readonly throughSequence: number
    readonly lastSequence: number
    readonly modelInfo: { readonly id: string; readonly provider: string; readonly api: string }
    readonly modelRef: string
    readonly contextDigest: string
    readonly toolCatalogRevision: string
    readonly snapshot: {
      readonly system: string
      readonly messages: readonly { role: string }[]
      readonly tools: readonly unknown[]
    }
    readonly projectionSnapshot: ProjectionSnapshot
    readonly prepared: {
      readonly attemptId: string
      readonly modelRef: string
      readonly contextDigest: string
      readonly toolCatalogRevision: string
    }
    consumed: boolean
  }

  interface PersistentRequestState extends PersistentPreparedState {
    readonly beforeSend: (values: {
      readonly modelRef: string
      readonly contextDigest: string
      readonly toolCatalogRevision: string
    }) =>
      | Promise<{ readonly ok: false; readonly reason: 'authority-lost' } | { readonly ok: true; readonly finalGate: () => boolean }>
      | { readonly ok: false; readonly reason: 'authority-lost' }
      | { readonly ok: true; readonly finalGate: () => boolean }
    streamEntered: boolean
    responded: boolean
    actualSent: boolean
    preSendReason: 'prepared-mismatch' | 'actual-mismatch' | 'authority-lost' | undefined
  }

  interface PersistentSession {
    readonly key: string
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly modelInfo: { readonly id: string; readonly provider: string; readonly api: string }
    agent: ReturnType<NonNullable<ReturnType<typeof createAgentSliceDriver>['startSession']>>
    currentRequest: PersistentRequestState | undefined
    nextSnapshot: ProjectionSnapshot | undefined
    snapshotWaiter: ((snapshot: ProjectionSnapshot | undefined) => void) | undefined
    handoff: Deferred<LifecycleModelHandoff> | undefined
    decision: Deferred<{ readonly action: 'continue' | 'end' }> | undefined
    stopping: boolean
    ended: boolean
    done: Promise<void>
  }

  const failureMessage = (modelInfo: { readonly id: string; readonly provider: string; readonly api: string }, reason: string): Record<string, unknown> => ({
    role: 'assistant',
    content: [{ type: 'text', text: '' }],
    api: modelInfo.api,
    provider: modelInfo.provider,
    model: modelInfo.id,
    stopReason: 'error',
    errorMessage: reason,
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      totalTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  })

  const failureStream = (
    request: PersistentRequestState | undefined,
    modelInfo: { readonly id: string; readonly provider: string; readonly api: string },
    reason: 'actual-mismatch' | 'authority-lost'
  ) => {
    if (request !== undefined) request.preSendReason = reason
    const stream = createLocalStream()
    const failed = failureMessage(modelInfo, reason)
    stream.push({ type: 'start', partial: failed })
    stream.push({ type: 'done', reason: 'error', message: failed })
    return stream
  }

  const actualModel = (model: unknown): { readonly id: string; readonly provider: string; readonly api: string } | undefined => readModelInfo(model)

  const payloadDigest = (
    state: PersistentRequestState,
    actual: { readonly messages: readonly { role: string }[]; readonly system: string; readonly tools: readonly unknown[] },
    modelInfo: { readonly id: string; readonly provider: string; readonly api: string },
    modelRef: string
  ) => {
    const toolCatalogRevision = toolCatalogRevisionV1(actual.tools)
    const digest = sha256Utf8(
      canonicalJsonV1(
        buildModelRequestPayload({
          scope: state.scope,
          runId: state.runId,
          conversationId: state.conversationId,
          attemptId: state.attemptId,
          owner: state.owner,
          committedProgress: state.committedProgress,
          throughSequence: state.throughSequence,
          lastSequence: state.lastSequence,
          routes: state.routes,
          modelRef,
          toolCatalogRevision,
          system: actual.system,
          messages: actual.messages,
          tools: actual.tools,
        })
      )
    )
    return { modelInfo, modelRef, toolCatalogRevision, digest }
  }

  const takeSnapshot = (session: PersistentSession): Promise<ProjectionSnapshot | undefined> => {
    if (session.stopping) return Promise.resolve(undefined)
    const next = session.nextSnapshot
    if (next !== undefined) {
      session.nextSnapshot = undefined
      return Promise.resolve(next)
    }
    return new Promise<ProjectionSnapshot | undefined>((resolve) => {
      session.snapshotWaiter = resolve
    })
  }

  const handleFinishTurn = async (
    session: PersistentSession,
    turn: {
      readonly assistant: {
        readonly text: string
        readonly toolCalls: readonly {
          readonly toolCallId: string
          readonly toolName: string
          readonly arguments: Readonly<Record<string, unknown>>
        }[]
      }
      readonly stopReason: string
      readonly errorMessage?: string
      readonly toolCallsHandedOff: boolean
    }
  ): Promise<{ readonly action: 'continue' | 'end' }> => {
    const request = session.currentRequest
    if (session.stopping) {
      const pending = session.handoff
      session.handoff = undefined
      pending?.resolve(
        request?.actualSent === true ? { kind: 'stopped', reason: 'aborted' } : { kind: 'pre-send', reason: request?.preSendReason ?? 'authority-lost' }
      )
      session.currentRequest = undefined
      return { action: 'end' }
    }
    if (request === undefined) {
      const pending = session.handoff
      session.handoff = undefined
      pending?.resolve({ kind: 'pre-send', reason: 'actual-mismatch' })
      return { action: 'end' }
    }
    let handoff: LifecycleModelHandoff
    if (request.preSendReason !== undefined && !request.actualSent) {
      handoff = { kind: 'pre-send', reason: request.preSendReason }
    } else if (turn.stopReason === 'aborted') {
      handoff = { kind: 'stopped', reason: 'aborted' }
    } else if (turn.stopReason === 'error') {
      handoff = { kind: 'stopped', reason: 'model-error' }
    } else if (turn.stopReason === 'length') {
      handoff = { kind: 'stopped', reason: 'model-length' }
    } else if (turn.stopReason === 'stop' || turn.stopReason === 'toolUse') {
      if (turn.assistant.toolCalls.length > 0 && !turn.toolCallsHandedOff) {
        handoff = { kind: 'stopped', reason: 'invalid-proposal' }
      } else {
        const calls = turn.assistant.toolCalls.map((call) => ({
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          arguments: call.arguments as Readonly<Record<string, unknown>>,
        }))
        handoff = {
          kind: 'proposal',
          assistant: { entryId: `entry_${randomUUID()}`, text: turn.assistant.text, calls },
          attemptId: request.attemptId,
        }
      }
    } else {
      handoff = { kind: 'stopped', reason: 'invalid-proposal' }
    }
    const pendingHandoff = session.handoff
    session.handoff = undefined
    pendingHandoff?.resolve(handoff)
    const decision = deferred<{ readonly action: 'continue' | 'end' }>()
    session.decision = decision
    const result = await decision.promise
    if (session.decision === decision) session.decision = undefined
    session.currentRequest = undefined
    return result
  }

  const makeStreamFn = (session: PersistentSession) => {
    return async (_model: unknown, piContext: unknown, streamOptions?: unknown) => {
      const request = session.currentRequest
      if (session.stopping) return failureStream(request, session.modelInfo, 'authority-lost')
      if (request === undefined) return failureStream(request, session.modelInfo, 'actual-mismatch')
      if (request.streamEntered) {
        const stream = createLocalStream()
        stream.push({ type: 'error', error: new Error('duplicate stream entry') })
        return stream
      }
      request.streamEntered = true
      const initialCapture = captureActualTranscript(piContext as { readonly messages?: unknown })
      if (initialCapture === undefined) return failureStream(request, request.modelInfo, 'actual-mismatch')
      const initialModel = actualModel(_model)
      if (initialModel === undefined) return failureStream(request, request.modelInfo, 'actual-mismatch')
      const initialModelRef = canonicalJsonV1({ api: initialModel.api, model: initialModel.id, provider: initialModel.provider })
      let initialComputed: ReturnType<typeof payloadDigest>
      try {
        initialComputed = payloadDigest(request, initialCapture, initialModel, initialModelRef)
      } catch {
        return failureStream(request, request.modelInfo, 'actual-mismatch')
      }
      if (
        initialComputed.modelRef !== request.modelRef ||
        initialComputed.toolCatalogRevision !== request.toolCatalogRevision ||
        initialComputed.digest !== request.contextDigest ||
        !valuesEqual(initialCapture, request.snapshot)
      ) {
        return failureStream(request, request.modelInfo, 'actual-mismatch')
      }
      const values = {
        modelRef: initialComputed.modelRef,
        contextDigest: initialComputed.digest,
        toolCatalogRevision: initialComputed.toolCatalogRevision,
      }
      let gateResult
      try {
        gateResult = await request.beforeSend(values)
      } catch {
        return failureStream(request, request.modelInfo, 'authority-lost')
      }
      if (gateResult === null || typeof gateResult !== 'object' || gateResult.ok !== true) {
        return failureStream(request, request.modelInfo, 'authority-lost')
      }
      if (typeof gateResult.finalGate !== 'function') return failureStream(request, request.modelInfo, 'authority-lost')
      const finalGate: () => boolean = gateResult.finalGate
      if (session.stopping) return failureStream(request, request.modelInfo, 'authority-lost')
      const permit = options.claimModelGrant({ scope: request.scope, runId: request.runId, attemptId: request.attemptId })
      if (permit === undefined) return failureStream(request, request.modelInfo, 'authority-lost')
      const realBoundStream = createBoundModelStream(
        options.modelService,
        permit,
        () => {
          request.actualSent = true
          request.responded = true
        },
        () => failureStream(request, request.modelInfo, 'authority-lost') as never,
        options.modelOutbound === undefined
          ? undefined
          : {
              target: `/runs/${request.runId}/model/attempts/${request.attemptId}`,
              requestDigest: initialComputed.digest,
              baseUrl: options.modelOutbound.baseUrl,
              clock: options.modelOutbound.clock,
            }
      )
      const frozenActual = freezeValue({
        runId: request.runId,
        attemptId: request.attemptId,
        modelRef: initialComputed.modelRef,
        contextDigest: initialComputed.digest,
        toolCatalogRevision: initialComputed.toolCatalogRevision,
        system: initialCapture.system,
        messages: initialCapture.messages,
        tools: initialCapture.tools,
      })
      try {
        const observed = options.onModelRequest?.(frozenActual) as unknown
        if (
          observed !== null &&
          (typeof observed === 'object' || typeof observed === 'function') &&
          typeof (observed as { readonly then?: unknown }).then === 'function'
        ) {
          void Promise.resolve(observed).catch(() => {})
        }
      } catch {
        // Observer failures must not block the model request.
      }
      const finalCapture = captureActualTranscript(piContext as { readonly messages?: unknown })
      if (finalCapture === undefined) return failureStream(request, request.modelInfo, 'actual-mismatch')
      const finalModel = actualModel(_model)
      if (finalModel === undefined) return failureStream(request, request.modelInfo, 'actual-mismatch')
      const finalModelRef = canonicalJsonV1({ api: finalModel.api, model: finalModel.id, provider: finalModel.provider })
      let finalComputed: ReturnType<typeof payloadDigest>
      try {
        finalComputed = payloadDigest(request, finalCapture, finalModel, finalModelRef)
      } catch {
        return failureStream(request, request.modelInfo, 'actual-mismatch')
      }
      if (
        finalComputed.modelRef !== request.modelRef ||
        finalComputed.toolCatalogRevision !== request.toolCatalogRevision ||
        finalComputed.digest !== request.contextDigest ||
        !valuesEqual(finalCapture, request.snapshot)
      ) {
        return failureStream(request, request.modelInfo, 'actual-mismatch')
      }
      let gatePassed: boolean
      try {
        gatePassed = finalGate() === true
      } catch {
        gatePassed = false
      }
      if (!gatePassed) return failureStream(request, request.modelInfo, 'authority-lost')
      return await realBoundStream(_model as never, piContext as never, streamOptions as never)
    }
  }

  const prepare = async (input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly context: ModelContextBody
    readonly routes?: readonly NormalizedRouteHint[]
  }): Promise<
    | {
        readonly kind: 'prepared'
        readonly prepared: { readonly attemptId: string; readonly modelRef: string; readonly contextDigest: string; readonly toolCatalogRevision: string }
      }
    | { readonly kind: 'stopped'; readonly reason: 'invalid-context' | 'invalid-model' | 'projection-incomplete' }
  > => {
    const context = input.context
    if (input.scope.subjectId !== context.scope.subjectId || input.scope.domainId !== context.scope.domainId) return prepareInvalid('scope')
    if (input.runId !== context.runId) return prepareInvalid('runId')
    if (input.conversationId !== context.conversationId) return prepareInvalid('conversationId')
    if (typeof input.attemptId !== 'string' || input.attemptId.length === 0) return prepareInvalid('attemptId')
    if (!Number.isSafeInteger(context.throughSequence) || !Number.isSafeInteger(context.lastSequence) || context.throughSequence !== context.lastSequence)
      return prepareInvalid('watermark')
    if (!prepareRoutesMatch(input.routes, context)) return prepareInvalid('routes')
    if (!Array.isArray(context.entries) || context.throughSequence < 0 || context.lastSequence < 0) return prepareInvalid('watermark')
    if (context.entries.length === 0) {
      if (context.throughSequence !== 0 || context.lastSequence !== 0) return prepareInvalid('watermark')
    } else {
      const last = context.entries[context.entries.length - 1]
      if (last === undefined || last.seq !== context.throughSequence) return prepareInvalid('watermark')
    }
    if (
      !isPlainRecord(input.owner) ||
      typeof input.owner.instanceId !== 'string' ||
      input.owner.instanceId.length === 0 ||
      !Number.isSafeInteger(input.owner.epoch) ||
      input.owner.epoch < 0
    ) {
      return prepareInvalid('owner')
    }
    if (
      !isPlainRecord(input.committedProgress) ||
      !Number.isSafeInteger(input.committedProgress.checkpointRevision) ||
      input.committedProgress.checkpointRevision < 0 ||
      !Number.isSafeInteger(input.committedProgress.eventSequence) ||
      input.committedProgress.eventSequence < 0
    ) {
      return prepareInvalid('progress')
    }
    const projectionRead = readManagedProjection(context)
    if (projectionRead.kind === 'invalid') return prepareInvalid('watermark')
    let sourceEntries: readonly ModelContextBody['entries'][number][] = context.entries
    if (projectionRead.kind === 'valid') {
      const projected = projectManagedEntries(context, projectionRead.descriptor, {
        scope: input.scope,
        runId: input.runId,
        conversationId: input.conversationId,
        attemptId: input.attemptId,
        owner: input.owner,
        committedProgress: input.committedProgress,
      })
      if (projected === undefined) return prepareInvalid('watermark')
      sourceEntries = projected
    }
    const modelInfo = readModelInfo(modelSource)
    if (modelInfo === undefined) return { kind: 'stopped' as const, reason: 'invalid-model' as const }
    const entries = toRuntimeEntries(context, sourceEntries)
    const toolLoadout = options.definitions.map((definition) => ({
      name: definition.toolName,
      kind: definition.toolKind as never,
      description: definition.toolName,
      parameters: definition.parameters,
    }))
    const projection = projectSessionEntries(entries, {
      systemSections: [],
      toolLoadout,
      budget: { maxContextBytes: options.maxContextBytes ?? 256 * 1024 },
      model: { model: modelInfo.id, provider: modelInfo.provider, api: modelInfo.api },
    })
    if (projection.kind !== 'complete') return { kind: 'stopped' as const, reason: 'projection-incomplete' as const }
    const baseline = captureActualTranscript({ messages: projection.snapshot.messages })
    if (baseline === undefined) return { kind: 'stopped' as const, reason: 'projection-incomplete' as const }
    const modelRef = canonicalJsonV1({ api: modelInfo.api, model: modelInfo.id, provider: modelInfo.provider })
    const toolCatalogRevision = toolCatalogRevisionV1(baseline.tools)
    const routes = input.routes === undefined ? undefined : [...input.routes]
    const payload = buildModelRequestPayload({
      scope: input.scope,
      runId: input.runId,
      conversationId: input.conversationId,
      attemptId: input.attemptId,
      owner: input.owner,
      committedProgress: input.committedProgress,
      throughSequence: context.throughSequence,
      lastSequence: context.lastSequence,
      routes,
      modelRef,
      toolCatalogRevision,
      system: baseline.system,
      messages: baseline.messages,
      tools: baseline.tools,
    })
    const contextDigest = sha256Utf8(canonicalJsonV1(payload))
    const prepared = Object.freeze({
      attemptId: input.attemptId,
      modelRef,
      contextDigest,
      toolCatalogRevision,
    })
    const state: PersistentPreparedState = {
      scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
      runId: input.runId,
      conversationId: input.conversationId,
      owner: { instanceId: input.owner.instanceId, epoch: input.owner.epoch },
      committedProgress: {
        checkpointRevision: input.committedProgress.checkpointRevision,
        eventSequence: input.committedProgress.eventSequence,
      },
      attemptId: input.attemptId,
      routes,
      throughSequence: context.throughSequence,
      lastSequence: context.lastSequence,
      modelInfo,
      modelRef,
      contextDigest,
      toolCatalogRevision,
      snapshot: {
        system: baseline.system,
        messages: baseline.messages,
        tools: baseline.tools,
      },
      projectionSnapshot: projection.snapshot,
      prepared,
      consumed: false,
    }
    preparedStates.set(prepared, state)
    return { kind: 'prepared' as const, prepared }
  }

  const startOrResume = async (input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly prepared: {
      readonly attemptId: string
      readonly modelRef: string
      readonly contextDigest: string
      readonly toolCatalogRevision: string
    }
    readonly beforeSend: (values: {
      readonly modelRef: string
      readonly contextDigest: string
      readonly toolCatalogRevision: string
    }) =>
      | Promise<{ readonly ok: false; readonly reason: 'authority-lost' } | { readonly ok: true; readonly finalGate: () => boolean }>
      | { readonly ok: false; readonly reason: 'authority-lost' }
      | { readonly ok: true; readonly finalGate: () => boolean }
  }): Promise<LifecycleModelHandoff> => {
    const preparedInput = input.prepared
    if (preparedInput === null || typeof preparedInput !== 'object') return { kind: 'pre-send', reason: 'prepared-mismatch' }
    const state = preparedStates.get(preparedInput as object)
    if (state === undefined || state.consumed) return { kind: 'pre-send', reason: 'prepared-mismatch' }
    state.consumed = true
    if (
      preparedInput.attemptId !== input.attemptId ||
      preparedInput.attemptId !== state.attemptId ||
      preparedInput.modelRef !== state.modelRef ||
      preparedInput.contextDigest !== state.contextDigest ||
      preparedInput.toolCatalogRevision !== state.toolCatalogRevision ||
      input.attemptId !== state.attemptId ||
      input.scope.subjectId !== state.scope.subjectId ||
      input.scope.domainId !== state.scope.domainId ||
      input.runId !== state.runId ||
      input.conversationId !== state.conversationId ||
      input.owner.instanceId !== state.owner.instanceId ||
      input.owner.epoch !== state.owner.epoch ||
      input.committedProgress.checkpointRevision !== state.committedProgress.checkpointRevision ||
      input.committedProgress.eventSequence !== state.committedProgress.eventSequence
    ) {
      return { kind: 'pre-send', reason: 'prepared-mismatch' }
    }
    if (typeof input.beforeSend !== 'function') return { kind: 'pre-send', reason: 'authority-lost' }

    const request: PersistentRequestState = {
      ...state,
      beforeSend: input.beforeSend,
      streamEntered: false,
      responded: false,
      actualSent: false,
      preSendReason: undefined,
    }
    const handoff = deferred<LifecycleModelHandoff>()
    const key = sessionKey(state.scope, state.runId)
    const session = sessions.get(key)
    if (session === undefined || session.stopping || session.ended) {
      const driver = createAgentSliceDriver()
      if (driver.startSession === undefined) return { kind: 'pre-send', reason: 'prepared-mismatch' }
      const newSession: PersistentSession = {
        key,
        scope: { subjectId: state.scope.subjectId, domainId: state.scope.domainId },
        runId: state.runId,
        modelInfo: state.modelInfo,
        agent: undefined as never,
        currentRequest: request,
        nextSnapshot: state.projectionSnapshot,
        snapshotWaiter: undefined,
        handoff,
        decision: undefined,
        stopping: false,
        ended: false,
        done: Promise.resolve(),
      }
      try {
        const handle = driver.startSession({
          initialSnapshot: state.projectionSnapshot,
          model: modelSource as never,
          streamFn: makeStreamFn(newSession) as never,
          prepareRequest: () => takeSnapshot(newSession),
          finishTurn: (turn) => handleFinishTurn(newSession, turn),
          sessionId: `pi_${state.runId}`,
        })
        newSession.agent = handle
        newSession.done = handle.done.then(
          () => {
            newSession.ended = true
            if (!newSession.stopping) {
              const pendingHandoff = newSession.handoff
              newSession.handoff = undefined
              pendingHandoff?.resolve({ kind: 'pre-send', reason: 'actual-mismatch' })
              const pendingDecision = newSession.decision
              newSession.decision = undefined
              pendingDecision?.resolve({ action: 'end' })
            }
          },
          () => {
            newSession.ended = true
            if (!newSession.stopping) {
              const pendingHandoff = newSession.handoff
              newSession.handoff = undefined
              pendingHandoff?.resolve({ kind: 'pre-send', reason: 'actual-mismatch' })
              const pendingDecision = newSession.decision
              newSession.decision = undefined
              pendingDecision?.resolve({ action: 'end' })
            }
          }
        )
      } catch {
        return { kind: 'pre-send', reason: 'actual-mismatch' }
      }
      sessions.set(key, newSession)
    } else {
      session.currentRequest = request
      session.handoff = handoff
      if (session.snapshotWaiter !== undefined) {
        const resolve = session.snapshotWaiter
        session.snapshotWaiter = undefined
        resolve(state.projectionSnapshot)
      } else {
        session.nextSnapshot = state.projectionSnapshot
      }
    }
    return await handoff.promise
  }

  return {
    prepare,
    startOrResume,
    async deliverContinuation(input) {
      const session = sessions.get(sessionKey(input.scope, input.runId))
      if (session === undefined) return
      const decision = session.decision
      if (decision === undefined) return
      session.decision = undefined
      decision.resolve(input.continuation === 'continue' ? { action: 'continue' } : { action: 'end' })
    },
    async stopSession(input) {
      const key = sessionKey(input.scope, input.runId)
      const session = sessions.get(key)
      if (session === undefined) return
      const inFlight = session.currentRequest?.actualSent === true
      session.stopping = true
      const waiter = session.snapshotWaiter
      session.snapshotWaiter = undefined
      waiter?.(undefined)
      const decision = session.decision
      session.decision = undefined
      decision?.resolve({ action: 'end' })
      if (!inFlight) {
        const pendingHandoff = session.handoff
        session.handoff = undefined
        pendingHandoff?.resolve({ kind: 'pre-send', reason: 'authority-lost' })
        try {
          session.agent.stop()
        } catch {
          // ignore abort errors
        }
      }
      try {
        await session.done
      } catch {
        // session errors are already mapped to handoff/decision
      }
      if (sessions.get(key) === session) sessions.delete(key)
    },
  }
}

/** Internal single-use Pi stream adapter; exported only for direct module-level negative coverage. */
export function createBoundModelStream(
  modelService: ModelService,
  permit: LifecycleModelPermit,
  onSent: () => void,
  rejectedModelStream: () => ReturnType<ModelService['streamFn']>,
  outbound?: {
    readonly target: string
    readonly requestDigest: string
    readonly baseUrl: string
    readonly clock: { now(): number }
  }
): ModelService['streamFn'] {
  return (model, context, streamOptions) => {
    if (!permit.consume()) return rejectedModelStream()
    onSent()
    if (outbound !== undefined && permit.binding !== undefined) {
      return createModelOutbound({ modelService, baseUrl: outbound.baseUrl, clock: outbound.clock as never }).streamFor({
        grant: permit.binding,
        target: outbound.target,
        requestDigest: outbound.requestDigest,
      })(model, context, streamOptions)
    }
    return modelService.streamFn(model, context, streamOptions)
  }
}
