import { createHash } from 'node:crypto'
import type { SecretInputDigestBinding } from '@eosway/lodestar-control/persistence'

export function validSecretInputPaths(paths: unknown): paths is string[] {
  return (
    Array.isArray(paths) &&
    paths.length > 0 &&
    paths.length <= 16 &&
    paths.every((path, index) => typeof path === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(path) && (index === 0 || paths[index - 1] < path))
  )
}

export function validSecretInputGeneration(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

function encode(value: unknown, budget: { nodes: number }, depth = 0): string {
  if (--budget.nodes < 0 || depth > 32) throw new Error('invalid secret input binding')
  if (value === null || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'string' && value.length <= 65536 && !/[\uD800-\uDFFF]/u.test(value)) return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length || value.some((_, index) => !Object.hasOwn(value, index))) {
      throw new Error('invalid secret input binding')
    }
    return '[' + Array.from(value, (entry) => encode(entry, budget, depth + 1)).join(',') + ']'
  }
  if (typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const object = value as Record<string, unknown>
    return (
      '{' +
      Object.keys(object)
        .sort()
        .map((key) => encode(key, budget, depth + 1) + ':' + encode(object[key], budget, depth + 1))
        .join(',') +
      '}'
    )
  }
  throw new Error('invalid secret input binding')
}

export function secretInputDigest(binding: SecretInputDigestBinding, executionArgs: Readonly<Record<string, unknown>>): string {
  if (
    !validSecretInputGeneration(binding.generation) ||
    !validSecretInputPaths(binding.paths) ||
    !Number.isSafeInteger(binding.inputRevision) ||
    binding.inputRevision < 2 ||
    [
      binding.scope.subjectId,
      binding.scope.domainId,
      binding.runId,
      binding.operationId,
      binding.capabilityRevision,
      binding.bindingRevision,
      binding.action,
      binding.target,
    ].some((value) => typeof value !== 'string' || value.length === 0) ||
    executionArgs._action !== binding.action ||
    executionArgs._target !== binding.target ||
    binding.paths.some((path) => Object.hasOwn(executionArgs, path))
  )
    throw new Error('invalid secret input binding')
  const { _action, _target, ...ordinary } = executionArgs
  const encoded = encode(
    [
      'lodestar.governed.secret-input.v1',
      binding.scope.subjectId,
      binding.scope.domainId,
      binding.runId,
      binding.operationId,
      binding.inputRevision,
      binding.generation,
      binding.capabilityRevision,
      binding.bindingRevision,
      _action,
      _target,
      binding.paths,
      ordinary,
    ],
    { nodes: 4096 }
  )
  let bytes = 0
  for (const character of encoded) {
    const code = character.codePointAt(0)!
    bytes += code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4
    if (bytes > 65536) throw new Error('invalid secret input binding')
  }
  return createHash('sha256').update(encoded, 'utf8').digest('hex')
}
