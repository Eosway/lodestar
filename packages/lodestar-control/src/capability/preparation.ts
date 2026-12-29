import type {
  CapabilityRef,
  CapabilityRevision,
  ContentDigest,
  LifecycleEvidenceRule,
  LifecyclePlannedCallInput,
  LifecycleWaitSpec,
  OperationId,
  Revision,
} from '../facts.js'
import type { CapabilityResolver } from '../ports.js'
import type { TrustedResourceRequest } from '../resource-access.js'
import type { ClockPort } from '../ports.js'
import { localDigest, localId } from '../lifecycle.js'

interface AbortSignalLike {
  readonly aborted: boolean
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: 'abort', listener: () => void): void
}

export interface LifecycleCheckInputOptions {
  /** projected-submit: 新投影表单合并提交校验；proposal（缺省）：提案阶段完整参数与缺参判定。 */
  readonly mode?: 'proposal' | 'projected-submit'
}

export interface LifecycleToolDefinition {
  readonly toolName: string
  readonly toolKind: string
  readonly riskLevel: string
  readonly capabilityRef: string
  readonly capabilityRevision: CapabilityRevision
  readonly bindingRevision: string
  readonly parameters: Readonly<Record<string, unknown>>
  readonly secretInput?: {
    readonly paths: readonly string[]
    readonly fields: readonly Readonly<Record<string, unknown>>[]
    readonly validate: (ordinary: Readonly<Record<string, unknown>>, values: Readonly<Record<string, string>>) => boolean
  }
  readonly modelParameters?: Readonly<Record<string, unknown>>
  readonly target?: string
  readonly inputFields?: readonly string[]
  readonly confirmation?: boolean
  readonly checkInput?: (
    args: Readonly<Record<string, unknown>>,
    options?: LifecycleCheckInputOptions
  ) => { readonly kind: 'valid' | 'invalid' } | { readonly kind: 'missing'; readonly form: NonNullable<LifecycleWaitSpec['form']> }
}

export interface LifecycleProposedCall {
  readonly toolCallId: string
  readonly toolName: string
  readonly arguments: Readonly<Record<string, unknown>>
}

export interface PreparedCall {
  readonly call: LifecyclePlannedCallInput
  readonly order: number
  readonly definition: LifecycleToolDefinition
}

export type PreparationResult =
  | { readonly ok: true; readonly calls: readonly PreparedCall[]; readonly initialWait?: LifecycleWaitSpec }
  | { readonly ok: false; readonly reason: 'invalid-proposal' | 'incompatible' }

function digestJson(value: unknown): ContentDigest {
  return localDigest(JSON.stringify(value))
}

/**
 * Currency checks never propagate host errors: a throwing `isCurrent` proves
 * nothing and is treated as lost authority.
 */
function isCurrentSafe(ctx: TrustedResourceRequest): boolean {
  try {
    return ctx.isCurrent() === true
  } catch {
    return false
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isUniqueStringList(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isNonEmptyString(entry) || seen.has(entry)) return false
    seen.add(entry)
  }
  return true
}

function isProvableEvidenceRuleReference(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (!(code >= 9 && code <= 13) && code !== 32) return true
  }
  return false
}

/**
 * The exact evidence rule closed set shared by preparation, first-submit
 * rechecks and dispatch consumption. `operation-result` carries no read
 * reference, `bound-read` carries one non-blank (ASCII 9-13/32 only counts as
 * blank) capability reference compared verbatim.
 */
export function provableEvidenceRule(value: unknown): LifecycleEvidenceRule | undefined {
  if (!isRecord(value)) return undefined
  if (value.kind === 'operation-result') {
    return value.readCapabilityRef === undefined ? { kind: 'operation-result' } : undefined
  }
  if (value.kind === 'bound-read') {
    if (!isProvableEvidenceRuleReference(value.readCapabilityRef)) return undefined
    return { kind: 'bound-read', readCapabilityRef: value.readCapabilityRef as CapabilityRef }
  }
  return undefined
}

/** Exact rule equality: same kind and, for bound-read, the same unaltered read capability. */
export function sameEvidenceRule(left: LifecycleEvidenceRule, right: unknown): right is LifecycleEvidenceRule {
  const rule = provableEvidenceRule(right)
  if (rule === undefined) return false
  if (rule.kind !== left.kind) return false
  if (rule.kind === 'bound-read' && left.kind === 'bound-read') return rule.readCapabilityRef === left.readCapabilityRef
  return true
}

export interface ValidatedResolution {
  readonly capabilityRef: string
  readonly revision: string
  readonly confirmationRequired: boolean
  readonly bindingRevision: string
  readonly evidenceRule: LifecycleEvidenceRule
}

/**
 * A resolved capability contract is only trusted when every declared axis is
 * provable against the frozen tool definition and the exact planned input.
 * Any missing, malformed or contradicting declaration rejects the whole
 * proposal before any durable plan, wait, approval or outbound can exist.
 */
export function validateResolution(definition: LifecycleToolDefinition, inputDigest: ContentDigest, value: unknown): ValidatedResolution | undefined {
  if (!isRecord(value)) return undefined
  if (value.capabilityRef !== definition.capabilityRef) return undefined
  if (value.revision !== definition.capabilityRevision) return undefined
  if (!isUniqueStringList(value.preparableFields)) return undefined
  if (typeof value.confirmationRequired !== 'boolean') return undefined
  if (!isRecord(value.requestMapping)) return undefined
  if (!isNonEmptyString(value.requestMapping.bindingRevision)) return undefined
  if (value.requestMapping.normalizedInputDigest !== inputDigest) return undefined
  const evidenceRule = provableEvidenceRule(value.evidenceRule)
  if (evidenceRule === undefined) return undefined
  return {
    capabilityRef: value.capabilityRef,
    revision: value.revision,
    confirmationRequired: value.confirmationRequired,
    bindingRevision: value.requestMapping.bindingRevision,
    evidenceRule,
  }
}

function forbiddenInputKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
  return (
    key.startsWith('_') ||
    normalized.includes('password') ||
    normalized.includes('secret') ||
    normalized.includes('token') ||
    normalized.includes('authorization') ||
    normalized.includes('cookie') ||
    normalized.includes('credential') ||
    normalized.includes('apikey')
  )
}

export function validateArguments(parameters: Readonly<Record<string, unknown>>, args: Readonly<Record<string, unknown>>, allowMissing = false): boolean {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return false
  const containsCredentialValue = (value: unknown): boolean => {
    if (typeof value === 'string') return /^(sk-|Bearer\s)/i.test(value) || /^[A-Za-z0-9+/=]{64,}$/.test(value)
    if (Array.isArray(value)) return value.some(containsCredentialValue)
    if (typeof value === 'object' && value !== null) {
      return Object.entries(value).some(([key, nested]) => forbiddenInputKey(key) || containsCredentialValue(nested))
    }
    return false
  }
  if (containsCredentialValue(args)) return false
  const required = !allowMissing && Array.isArray(parameters.required) ? parameters.required : []
  for (const key of required) {
    if (typeof key === 'string' && !(key in args)) return false
  }
  if (parameters.additionalProperties === false && parameters.properties && typeof parameters.properties === 'object') {
    const allowed = new Set(Object.keys(parameters.properties as Record<string, unknown>))
    for (const key of Object.keys(args)) if (!allowed.has(key)) return false
  }
  if (parameters.properties && typeof parameters.properties === 'object') {
    const properties = parameters.properties as Record<string, Record<string, unknown>>
    for (const [key, value] of Object.entries(args)) {
      const schema = properties[key]
      if (schema === undefined) continue
      if (typeof schema.type === 'string') {
        const type = schema.type
        if (type === 'string' && typeof value !== 'string') return false
        if (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) return false
        if (type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value))) return false
        if (type === 'boolean' && typeof value !== 'boolean') return false
        if (type === 'array' && !Array.isArray(value)) return false
        if (type === 'object' && (typeof value !== 'object' || value === null || Array.isArray(value))) return false
      }
      if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false
      if (typeof schema.pattern === 'string' && typeof value === 'string' && !new RegExp(schema.pattern).test(value)) return false
    }
  }
  return true
}

export async function prepareProposalCalls(input: {
  readonly ctx: TrustedResourceRequest
  readonly runId: string
  readonly inputRevision: Revision
  readonly proposal: readonly LifecycleProposedCall[]
  readonly definitions: readonly LifecycleToolDefinition[]
  readonly resolver: CapabilityResolver
  readonly clock: ClockPort
  readonly waitDeadline?: number
  readonly signal?: AbortSignalLike
  readonly onPending?: (promise: Promise<unknown>) => void
}): Promise<PreparationResult> {
  if (!isCurrentSafe(input.ctx)) return { ok: false, reason: 'invalid-proposal' }
  const definitions = new Map(input.definitions.map((definition) => [definition.toolName, definition] as const))
  const seen = new Set<string>()
  const calls: PreparedCall[] = []
  let initialWait: LifecycleWaitSpec | undefined
  let preparedSecretInput = false
  for (let index = 0; index < input.proposal.length; index += 1) {
    const proposed = input.proposal[index]!
    if (
      typeof proposed.toolCallId !== 'string' ||
      proposed.toolCallId.length === 0 ||
      typeof proposed.toolName !== 'string' ||
      proposed.toolName.length === 0 ||
      seen.has(proposed.toolCallId)
    ) {
      return { ok: false, reason: 'invalid-proposal' }
    }
    seen.add(proposed.toolCallId)
    const definition = definitions.get(proposed.toolName)
    if (definition === undefined) return { ok: false, reason: 'invalid-proposal' }
    if (definition.secretInput !== undefined) {
      if (preparedSecretInput || definition.secretInput.paths.some((key) => Object.hasOwn(proposed.arguments, key))) {
        return { ok: false, reason: 'invalid-proposal' }
      }
      preparedSecretInput = true
    }
    const check = definition.checkInput?.(proposed.arguments)
    if (
      check?.kind === 'invalid' ||
      (check?.kind === 'missing' && check.form.missing.some((key) => forbiddenInputKey(key) && definition.secretInput?.paths.includes(key) !== true)) ||
      !validateArguments(definition.parameters, proposed.arguments, check?.kind === 'missing')
    ) {
      return { ok: false, reason: 'invalid-proposal' }
    }
    const argsDigest = digestJson({ toolName: definition.toolName, arguments: proposed.arguments })
    type Resolution = Awaited<ReturnType<typeof input.resolver.resolve>>
    let resolution: Resolution
    try {
      const pending = input.resolver.resolve({
        capsetRef: 'lifecycle',
        capabilityRef: definition.capabilityRef,
        capabilityRevision: definition.capabilityRevision,
        mode: 'preparation',
        inputDigest: argsDigest,
      })
      input.onPending?.(pending)
      resolution =
        input.signal === undefined
          ? await pending
          : await new Promise<Resolution>((resolve, reject) => {
              const signal = input.signal
              if (signal === undefined || signal.aborted) {
                resolve({ outcome: 'missing' } as unknown as Resolution)
                return
              }
              const onAbort = (): void => resolve({ outcome: 'missing' } as unknown as Resolution)
              signal.addEventListener('abort', onAbort, { once: true })
              pending.then(
                (value) => {
                  signal.removeEventListener('abort', onAbort)
                  resolve(value)
                },
                (error: unknown) => {
                  signal.removeEventListener('abort', onAbort)
                  reject(error instanceof Error ? error : new Error('resolver failed'))
                }
              )
            })
    } catch {
      return { ok: false, reason: 'invalid-proposal' }
    }
    if (input.signal?.aborted === true) return { ok: false, reason: 'invalid-proposal' }
    if (resolution.outcome !== 'resolved') {
      return { ok: false, reason: resolution.outcome === 'missing' ? 'invalid-proposal' : 'incompatible' }
    }
    const validated = validateResolution(definition, argsDigest, resolution.value)
    if (validated === undefined) return { ok: false, reason: 'incompatible' }
    if (!isCurrentSafe(input.ctx)) return { ok: false, reason: 'invalid-proposal' }
    if (check?.kind === 'missing' && validated.confirmationRequired && definition.confirmation !== true) {
      // 初次缺参解析已要求确认但静态未承诺：无持久确认下限，创建计划前失败关闭。
      return { ok: false, reason: 'invalid-proposal' }
    }
    const operationId = localId('op') as OperationId
    const waitId = localId('wait')
    let wait: LifecycleWaitSpec | null = null
    if (check?.kind === 'missing') {
      wait = {
        waitId,
        operationId,
        kind: 'input',
        inputRevision: input.inputRevision,
        ...(input.waitDeadline !== undefined ? { deadline: input.waitDeadline } : {}),
        form: check.form,
        summary: `${definition.toolName} input`,
      }
    } else if (definition.confirmation === true || validated.confirmationRequired) {
      wait = {
        waitId,
        operationId,
        kind: 'confirmation',
        inputRevision: input.inputRevision,
        ...(input.waitDeadline !== undefined ? { deadline: input.waitDeadline } : {}),
        summary: `${definition.toolName} confirmation`,
        argsRedacted: proposed.arguments,
      }
    } else if (definition.inputFields !== undefined && definition.inputFields.length > 0) {
      wait = {
        waitId,
        operationId,
        kind: 'input',
        inputRevision: input.inputRevision,
        ...(input.waitDeadline !== undefined ? { deadline: input.waitDeadline } : {}),
        form: { missing: [...definition.inputFields], fields: [] },
        summary: `${definition.toolName} input`,
        argsRedacted: proposed.arguments,
      }
    }
    const planned: LifecyclePlannedCallInput = {
      toolCallId: proposed.toolCallId,
      operationId,
      toolName: definition.toolName,
      toolKind: definition.toolKind,
      riskLevel: definition.riskLevel,
      inputRevision: input.inputRevision,
      argsSummary: JSON.stringify({ tool: definition.toolName }),
      argsDigest,
      executionArgs: JSON.stringify(proposed.arguments),
      ...(definition.secretInput === undefined ? {} : { secretInputPaths: definition.secretInput.paths }),
      capabilityRef: validated.capabilityRef,
      capabilityRevision: validated.revision as CapabilityRevision,
      bindingRevision: validated.bindingRevision,
      evidenceRule: validated.evidenceRule,
      actualAction: definition.toolName,
      actualTarget: definition.target ?? validated.capabilityRef,
      wait,
    }
    calls.push({ call: planned, order: index + 1, definition })
    if (wait !== null && initialWait === undefined) initialWait = wait
  }
  if (!isCurrentSafe(input.ctx)) return { ok: false, reason: 'invalid-proposal' }
  return { ok: true, calls, ...(initialWait !== undefined ? { initialWait } : {}) }
}

export function buildWaitForCall(
  call: LifecyclePlannedCallInput,
  kind: 'input' | 'confirmation',
  deadline: number,
  fields?: readonly string[]
): LifecycleWaitSpec {
  return kind === 'input'
    ? {
        waitId: localId('wait'),
        operationId: call.operationId,
        kind,
        inputRevision: call.inputRevision,
        deadline,
        form: { missing: fields ?? [], fields: [] },
        argsRedacted: {},
      }
    : {
        waitId: localId('wait'),
        operationId: call.operationId,
        kind,
        inputRevision: call.inputRevision,
        deadline,
        summary: call.toolName,
        argsRedacted: {},
      }
}
