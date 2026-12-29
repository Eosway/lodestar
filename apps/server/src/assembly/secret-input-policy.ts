import type { RegisteredTool } from '@eosway/lodestar-capset'
import { isWriteKind } from '@eosway/lodestar-spec'

import { deriveSecretFieldPaths, projectedWaitInputSafe } from '../protocol/public-input-schema.js'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function marked(value: Record<string, unknown>): boolean {
  return value.secret === true || value.writeOnly === true || value.format === 'password' || value['x-secret'] === true
}

export function withoutFormSecrets(schema: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  if (!record(schema.properties)) return schema
  const hidden = Object.entries(schema.properties)
    .filter(([, field]) => record(field) && marked(field))
    .map(([key]) => key)
  if (hidden.length === 0) return schema
  return {
    ...schema,
    properties: Object.fromEntries(Object.entries(schema.properties).filter(([key]) => !hidden.includes(key))),
    ...(Array.isArray(schema.required) ? { required: schema.required.filter((key) => !hidden.includes(key)) } : {}),
  }
}

export function secretInputPolicy(tool: RegisteredTool) {
  const { manifest, binding } = tool
  const schema = manifest.inputSchema
  const paths = deriveSecretFieldPaths(schema).sort()
  if (
    paths.length === 0 ||
    paths.length > 16 ||
    manifest.executionPlane !== 'backend' ||
    !isWriteKind(manifest.kind) ||
    manifest.confirmation?.required !== true ||
    !['POST', 'PUT', 'PATCH', 'DELETE'].includes(binding.request.method) ||
    schema.type !== 'object' ||
    schema.additionalProperties !== false ||
    !record(schema.properties) ||
    !Array.isArray(schema.required) ||
    !record(binding.request.body)
  )
    return undefined
  const ordinarySchema = withoutFormSecrets(schema)
  if (!projectedWaitInputSafe(ordinarySchema, {})) return undefined
  const declared = schema.properties
  const required: readonly unknown[] = schema.required
  const bodyMapping = binding.request.body
  const fields = []
  const selectors: Array<{ readonly path: string; readonly bodyKey: string }> = []
  for (const path of paths) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(path)) return undefined
    const field = declared[path]
    if (!record(field) || !marked(field) || field.type !== 'string' || !required.includes(path)) return undefined
    const { minLength, maxLength } = field
    if (
      typeof minLength !== 'number' ||
      !Number.isSafeInteger(minLength) ||
      minLength < 1 ||
      typeof maxLength !== 'number' ||
      !Number.isSafeInteger(maxLength) ||
      maxLength < minLength ||
      maxLength > 1024
    )
      return undefined
    const references = (expression: unknown): boolean =>
      typeof expression === 'string' && (expression === '$.' + path || expression.startsWith('$.' + path + '.') || expression.startsWith('$.' + path + '['))
    if (
      [binding.request.pathParams, binding.request.query, binding.request.headers, binding.verify?.args].some((mapping) =>
        Object.values(mapping ?? {}).some(references)
      )
    )
      return undefined
    const matches = Object.entries(bodyMapping).filter(([, expression]) => references(expression))
    if (matches.length !== 1 || matches[0]?.[1] !== '$.' + path || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(matches[0][0])) return undefined
    selectors.push({ path, bodyKey: matches[0][0] })
    fields.push({ path, required: true as const, secret: true as const, schema: { type: 'string', minLength, maxLength } })
  }
  return {
    paths,
    selectors,
    fields,
    ordinarySchema,
    validate(ordinary: Readonly<Record<string, unknown>>, values: Readonly<Record<string, string>>): boolean {
      if (
        tool.validateInput === undefined ||
        Object.keys(values).length !== paths.length ||
        !paths.every((path) => Object.hasOwn(values, path) && typeof values[path] === 'string') ||
        !projectedWaitInputSafe(ordinarySchema, ordinary)
      )
        return false
      return tool.validateInput({ ...ordinary, ...values }).ok
    },
  }
}
