import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** 规范化（键按字典序）JSON 序列化：用于幂等请求体摘要，键顺序不同视为同一请求体。 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'bigint') return JSON.stringify(value.toString())
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return 'null'
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined && typeof record[key] !== 'function' && typeof record[key] !== 'symbol')
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function requestBodyDigest(inputVersion: number, values: Record<string, unknown>): string {
  return sha256Hex(canonicalJson({ inputVersion, values }))
}
