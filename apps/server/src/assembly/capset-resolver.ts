import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import type { LifecycleEvidenceRule, LifecycleToolDefinition } from '@eosway/lodestar-control'
import type { CapabilityResolution, CapabilityResolutionRequest, CapabilityResolutionResult, CapabilityResolver } from '@eosway/lodestar-control'
import type { CompiledCapset, RegisteredTool, ToolRegistry } from '@eosway/lodestar-capset'
import { applyMapping, fillPath } from '@eosway/lodestar-runtime'

import { secretInputPolicy } from './secret-input-policy.js'
import { sha256Canonical } from '../outbound/http.js'
import { projectPublicInputSchema, projectedWaitInputSafe } from '../protocol/public-input-schema.js'

export interface RealCapsetTooling {
  readonly capsetRef: string
  readonly registry: ToolRegistry
  readonly definitions: readonly LifecycleToolDefinition[]
  readonly resolver: CapabilityResolver
  readonly toolFor: (toolName: string) => RegisteredTool | undefined
  readonly definitionFor: (toolName: string) => LifecycleToolDefinition | undefined
  readonly buildHttp: (toolName: string, args: Readonly<Record<string, unknown>>, actorId: string, taskId: string) => ResolvedHttpCall
  readonly buildVerifyHttp: (
    originalToolName: string,
    readCapabilityRef: string,
    originalArgs: Readonly<Record<string, unknown>>,
    actorId: string,
    taskId: string
  ) => ResolvedHttpCall & { readonly expect: NonNullable<Binding['verify']>['expect'] }
  readonly evidenceRuleFor: (toolName: string) => LifecycleEvidenceRule
}

interface BuiltTransportRequest {
  readonly method: string
  readonly path: string
  readonly query?: Record<string, unknown>
  readonly headers?: Record<string, string>
  readonly body?: unknown
  readonly timeoutMs?: number
}

function buildTransportRequest(binding: Binding, args: Record<string, unknown>, actorId: string, taskId: string, timeoutMs: number): BuiltTransportRequest {
  const context = { args, actor: { id: actorId }, task: { id: taskId } }
  const headers = applyMapping(binding.request.headers as Record<string, unknown> | undefined, context) as Record<string, string> | undefined
  const pathParams = applyMapping(binding.request.pathParams, context) ?? {}
  const query = applyQueryDefaults(applyMapping(binding.request.query, context), binding.request.queryDefaults)
  const body = applyMapping(binding.request.body, context)
  return {
    method: binding.request.method,
    path: fillPath(binding.request.path, pathParams),
    ...(headers === undefined ? {} : { headers }),
    ...(query === undefined ? {} : { query }),
    ...(body === undefined ? {} : { body }),
    timeoutMs,
  }
}

function applyQueryDefaults(query: Record<string, unknown> | undefined, defaults: Binding['request']['queryDefaults']): Record<string, unknown> | undefined {
  if (query === undefined || defaults === undefined) return query
  let result = query
  for (const key of Object.keys(defaults)) {
    if (!Object.hasOwn(defaults, key)) continue
    const current = Object.hasOwn(result, key) ? result[key] : undefined
    if (current !== undefined) continue
    if (result === query) result = { ...query }
    Object.defineProperty(result, key, {
      value: defaults[key],
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return result
}

export interface ResolvedHttpCall {
  readonly toolName: string
  readonly method: string
  readonly path: string
  readonly query?: Record<string, unknown>
  readonly headers?: Record<string, string>
  readonly body?: unknown
  readonly timeoutMs: number
  readonly target: string
  readonly successWhen?: unknown
  readonly extract?: Record<string, string>
  readonly binding: Binding
  readonly manifest: ToolManifest
  readonly bindingRevision: string
  readonly validateOutput?: (value: unknown) => { readonly ok: true } | { readonly ok: false; readonly error: string }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function inputFieldsOf(manifest: ToolManifest): readonly string[] {
  const properties = isRecord(manifest.inputSchema) ? manifest.inputSchema.properties : undefined
  if (!isRecord(properties)) return ['arguments']
  const fields: string[] = []
  const seen = new Set<string>()
  for (const key of Object.keys(properties)) {
    if (key.length === 0 || seen.has(key)) continue
    seen.add(key)
    fields.push(key)
  }
  return fields.length > 0 ? fields : ['arguments']
}

export function bindingRevisionOf(binding: Binding): string {
  return sha256Canonical(binding)
}

function evidenceRuleOf(binding: Binding): LifecycleEvidenceRule {
  return binding.verify === undefined ? { kind: 'operation-result' } : { kind: 'bound-read', readCapabilityRef: binding.verify.tool }
}

function targetOf(binding: Binding): string {
  return `${binding.request.method} ${binding.request.path}`
}

function inputChecker(tool: RegisteredTool, secrets: ReturnType<typeof secretInputPolicy>): LifecycleToolDefinition['checkInput'] {
  const validate = tool.validateInput
  if (validate === undefined) return undefined
  const inputSchema = tool.manifest.inputSchema
  const properties = tool.manifest.inputSchema.properties
  return (args, options) => {
    const result = validate(args)
    if (result.ok) {
      if (options?.mode === 'projected-submit' && !projectedWaitInputSafe(inputSchema, args)) return { kind: 'invalid' }
      return { kind: 'valid' }
    }
    if (result.errors.length > 0 || result.missing.length === 0 || !isRecord(properties)) return { kind: 'invalid' }
    const pendingOrdinary = result.missing.filter((path) => secrets?.paths.includes(path) !== true)
    if (!projectedWaitInputSafe(secrets?.ordinarySchema ?? inputSchema, args, pendingOrdinary)) return { kind: 'invalid' }
    if (secrets !== undefined && !secrets.paths.every((path) => result.missing.includes(path))) return { kind: 'invalid' }
    const { schema } = projectPublicInputSchema(tool.manifest.inputSchema)
    const projected = schema.properties
    if (!isRecord(projected)) return { kind: 'invalid' }
    const fields: Array<Readonly<Record<string, unknown>>> = []
    for (const path of result.missing) {
      const secretField = secrets?.fields.find((field) => field.path === path)
      if (secretField !== undefined) {
        fields.push(secretField)
        continue
      }
      const field = Object.hasOwn(projected, path) ? projected[path] : undefined
      if (
        path.includes('.') ||
        !isRecord(field) ||
        (field.type !== 'string' && field.type !== 'integer' && field.type !== 'number' && field.type !== 'boolean')
      ) {
        return { kind: 'invalid' }
      }
      fields.push({
        path,
        required: true,
        schema: field,
        ...(typeof field.title === 'string' ? { label: field.title } : {}),
      })
    }
    return { kind: 'missing', form: { missing: result.missing, fields } }
  }
}

function definitionOf(tool: RegisteredTool): LifecycleToolDefinition {
  const secrets = secretInputPolicy(tool)
  const checkInput = inputChecker(tool, secrets)
  return {
    toolName: tool.manifest.name,
    toolKind: tool.manifest.kind,
    riskLevel: tool.manifest.riskLevel,
    capabilityRef: tool.manifest.name,
    capabilityRevision: tool.manifest.version,
    bindingRevision: bindingRevisionOf(tool.binding),
    parameters: tool.manifest.inputSchema,
    ...(secrets === undefined
      ? {}
      : { modelParameters: secrets.ordinarySchema, secretInput: { paths: secrets.paths, fields: secrets.fields, validate: secrets.validate } }),
    target: targetOf(tool.binding),
    confirmation: tool.manifest.confirmation?.required === true,
    ...(checkInput === undefined ? {} : { checkInput }),
  }
}

export function createCapsetTooling(input: { readonly capset: CompiledCapset; readonly registry?: ToolRegistry }): RealCapsetTooling {
  const registry = input.registry ?? input.capset.registry
  const actualCapsetRef = `${input.capset.manifest.name}@${input.capset.manifest.version}`
  const definitions = registry.values().map(definitionOf)
  const definitionsByName = new Map(definitions.map((definition) => [definition.toolName, definition] as const))
  const contracts = new Map<
    string,
    {
      readonly capabilityRef: string
      readonly capabilityRevision: string
      readonly bindingRevision: string
      readonly preparableFields: readonly string[]
      readonly confirmationRequired: boolean
      readonly evidenceRule: LifecycleEvidenceRule
    }
  >()
  const knownRefs = new Set<string>()
  for (const tool of registry.values()) {
    const fields = inputFieldsOf(tool.manifest)
    const key = `${tool.manifest.name}\u0000${tool.manifest.version}`
    knownRefs.add(tool.manifest.name)
    if (contracts.has(key)) {
      contracts.set(key, {
        capabilityRef: tool.manifest.name,
        capabilityRevision: tool.manifest.version,
        bindingRevision: '',
        preparableFields: fields,
        confirmationRequired: tool.manifest.confirmation?.required === true,
        evidenceRule: evidenceRuleOf(tool.binding),
      })
      continue
    }
    contracts.set(key, {
      capabilityRef: tool.manifest.name,
      capabilityRevision: tool.manifest.version,
      bindingRevision: bindingRevisionOf(tool.binding),
      preparableFields: fields,
      confirmationRequired: tool.manifest.confirmation?.required === true,
      evidenceRule: evidenceRuleOf(tool.binding),
    })
  }

  const resolver: CapabilityResolver = {
    async resolve(request: CapabilityResolutionRequest): Promise<CapabilityResolutionResult> {
      if (request.capsetRef !== 'lifecycle' && request.capsetRef !== actualCapsetRef) return { outcome: 'missing' }
      const key = `${request.capabilityRef}\u0000${request.capabilityRevision}`
      const contract = contracts.get(key)
      if (contract === undefined) {
        return knownRefs.has(request.capabilityRef) ? { outcome: 'incompatible', reason: 'capability-revision-mismatch' } : { outcome: 'missing' }
      }
      if (contract.bindingRevision.length === 0) return { outcome: 'incompatible', reason: 'ambiguous-capability-contract' }
      const value: CapabilityResolution = {
        capabilityRef: contract.capabilityRef,
        revision: contract.capabilityRevision,
        preparableFields: [...contract.preparableFields],
        confirmationRequired: contract.confirmationRequired,
        requestMapping: {
          bindingRevision: contract.bindingRevision,
          normalizedInputDigest: request.inputDigest,
        },
        evidenceRule: contract.evidenceRule,
      }
      return { outcome: 'resolved', value }
    },
  }

  const toolFor = (toolName: string): RegisteredTool | undefined => registry.get(toolName)
  const definitionFor = (toolName: string): LifecycleToolDefinition | undefined => definitionsByName.get(toolName)
  const buildHttp = (toolName: string, args: Readonly<Record<string, unknown>>, actorId: string, taskId: string): ResolvedHttpCall => {
    const tool = toolFor(toolName)
    if (tool === undefined) throw new Error(`capset tool not found: ${toolName}`)
    const built = buildTransportRequest(tool.binding, args as Record<string, unknown>, actorId, taskId, tool.manifest.timeoutMs)
    return {
      toolName,
      method: built.method,
      path: built.path,
      ...(built.query === undefined ? {} : { query: built.query }),
      ...(built.headers === undefined ? {} : { headers: built.headers }),
      ...(built.body === undefined ? {} : { body: built.body }),
      timeoutMs: tool.manifest.timeoutMs,
      target: targetOf(tool.binding),
      ...(tool.binding.request.successWhen === undefined ? {} : { successWhen: tool.binding.request.successWhen }),
      ...(tool.binding.request.extract === undefined ? {} : { extract: tool.binding.request.extract }),
      binding: tool.binding,
      manifest: tool.manifest,
      bindingRevision: bindingRevisionOf(tool.binding),
      ...(tool.validateOutput === undefined ? {} : { validateOutput: tool.validateOutput }),
    }
  }
  const buildVerifyHttp: RealCapsetTooling['buildVerifyHttp'] = (originalToolName, readCapabilityRef, originalArgs, actorId, taskId) => {
    const readTool = toolFor(readCapabilityRef)
    if (readTool === undefined) throw new Error(`verify read capability not found: ${readCapabilityRef}`)
    if (readTool.binding.verify !== undefined) throw new Error('verify read capability must not declare its own verify')
    const original = toolFor(originalToolName)
    const verify = original?.binding.verify
    if (verify === undefined || verify.tool !== readCapabilityRef)
      throw new Error('verify specification does not bind the original tool to the read capability')
    const verifyArgs =
      applyMapping(verify.args, {
        args: originalArgs as Record<string, unknown>,
        actor: { id: actorId },
        task: { id: taskId },
      }) ?? {}
    const built = buildTransportRequest(readTool.binding, verifyArgs, actorId, taskId, readTool.manifest.timeoutMs)
    return {
      toolName: readCapabilityRef,
      method: built.method,
      path: built.path,
      ...(built.query === undefined ? {} : { query: built.query }),
      ...(built.headers === undefined ? {} : { headers: built.headers }),
      ...(built.body === undefined ? {} : { body: built.body }),
      timeoutMs: readTool.manifest.timeoutMs,
      target: targetOf(readTool.binding),
      ...(readTool.binding.request.successWhen === undefined ? {} : { successWhen: readTool.binding.request.successWhen }),
      ...(readTool.binding.request.extract === undefined ? {} : { extract: readTool.binding.request.extract }),
      binding: readTool.binding,
      manifest: readTool.manifest,
      bindingRevision: bindingRevisionOf(readTool.binding),
      ...(readTool.validateOutput === undefined ? {} : { validateOutput: readTool.validateOutput }),
      expect: verify.expect,
    }
  }
  return {
    capsetRef: actualCapsetRef,
    registry,
    definitions,
    resolver,
    toolFor,
    definitionFor,
    buildHttp,
    buildVerifyHttp,
    evidenceRuleFor: (toolName) => {
      const tool = toolFor(toolName)
      if (tool === undefined) throw new Error(`capset tool not found: ${toolName}`)
      return evidenceRuleOf(tool.binding)
    },
  }
}
