import { createHash } from 'node:crypto'

/** 密钥上限（字节）。库侧与启动侧共用这一个值，单点定义。 */
export const CONFIRMATION_SECRET_MAX_BYTES = 64

function canonicalArgs(value: unknown, seen: Set<object> = new Set()): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (seen.has(value)) throw new Error('确认摘要：参数含循环引用，无法规范化')

  seen.add(value)
  const parts: string[] = []
  if (Array.isArray(value)) {
    for (const item of value) parts.push(canonicalArgs(item, seen))
    seen.delete(value)
    return `[${parts.join(',')}]`
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  for (const [key, item] of entries) parts.push(`${JSON.stringify(key)}:${canonicalArgs(item, seen)}`)
  seen.delete(value)

  return `{${parts.join(',')}}`
}

/** 确认令牌绑定的参数摘要（SHA-256，十六进制）。 */
export function confirmationArgsDigest(args: unknown): string {
  return createHash('sha256').update(canonicalArgs(args), 'utf8').digest('hex')
}

/** 密钥归一化：空串、纯空白一律等同「未配置」。 */
export function normalizeConfirmationSecret(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

/** 启动期校验密钥是否可用：返回 `undefined` 表示可用，否则返回问题描述。 */
export function confirmationSecretProblem(secret: string | undefined): string | undefined {
  const normalized = normalizeConfirmationSecret(secret)
  if (normalized === undefined) {
    return '未配置：写工具的确认令牌一律按验签失败处理（CONFIRMATION_INVALID），铸牌功能尚未接入'
  }

  const bytes = Buffer.byteLength(normalized, 'utf8')
  if (bytes > CONFIRMATION_SECRET_MAX_BYTES) return `长度 ${bytes} 字节，超过上限 ${CONFIRMATION_SECRET_MAX_BYTES} 字节`

  return undefined
}

/** 启动日志用的密钥状态分类：只说状态，不带密钥本身、也不带字节数。 */
export type ConfirmationSecretState = 'configured' | 'missing-or-invalid'

export function confirmationSecretState(secret: string | undefined): ConfirmationSecretState {
  return normalizeConfirmationSecret(secret) === undefined ? 'missing-or-invalid' : 'configured'
}

export function confirmationExpiry(nowMs: number, ttlMinutes: number): number {
  return Math.ceil((nowMs + ttlMinutes * 60_000) / 60_000)
}
