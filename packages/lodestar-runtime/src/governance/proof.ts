import { createHmac, timingSafeEqual } from 'node:crypto'

import { confirmationSecretProblem, normalizeConfirmationSecret } from '../confirmation.js'

/**
 * 运行层 v2 投递证明（契约 §5.3 / E5 / C7）。
 *
 * @internal 仅宿主分发器与 `runTool` 治理链使用；token/secret 不得进入日志、事件、
 * 公开 DTO、快照、审计或客户端类型。绑定只认持久 operationId + inputVersion + argsDigest +
 * decisionId + actorId + exp，不使用 stepIndex / Agent 生命周期 / 工具名同参等价。
 */
export const OPERATION_PROOF_VERSION = 2 as const

/** @internal v2 proof 绑定字段；公开面不得再导出。 */
export interface OperationProofBinding {
  readonly v: typeof OPERATION_PROOF_VERSION
  readonly operationId: string
  readonly inputVersion: number
  readonly argsDigest: string
  readonly decisionId: string
  readonly actorId: string
  readonly exp: number
}

/** @internal 线上 token 形态；不得记录或回传前端。 */
export type OperationProofToken = string

/** @internal 验签失败原因，只用于内部排查与治理路由。 */
export type OperationProofVerifyFailureReason = 'malformed' | 'signature' | 'expired' | 'binding' | 'args'

/** @internal 验签结论。 */
export type OperationProofVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: OperationProofVerifyFailureReason }

const MAX_PROOF_TOKEN_LENGTH = 2048
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const PAYLOAD_KEYS = ['v', 'operationId', 'inputVersion', 'argsDigest', 'decisionId', 'actorId', 'exp'] as const

function secretKey(secret: string): string {
  const problem = confirmationSecretProblem(secret)
  if (problem !== undefined) throw new Error('operation proof secret is missing or invalid')
  const normalized = normalizeConfirmationSecret(secret)
  if (normalized === undefined) throw new Error('operation proof secret is missing or invalid')
  return normalized
}

/** 字段顺序固定：v→operationId→inputVersion→argsDigest→decisionId→actorId→exp。 */
function canonicalProofPayload(payload: OperationProofBinding): string {
  return JSON.stringify({
    v: payload.v,
    operationId: payload.operationId,
    inputVersion: payload.inputVersion,
    argsDigest: payload.argsDigest,
    decisionId: payload.decisionId,
    actorId: payload.actorId,
    exp: payload.exp,
  })
}

function proofMac(text: string, secret: string): Buffer {
  return createHmac('sha256', secretKey(secret)).update(text, 'utf8').digest()
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function validBindingShape(value: unknown): value is OperationProofBinding {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.v !== OPERATION_PROOF_VERSION) return false
  if (typeof record.operationId !== 'string' || record.operationId.length === 0 || record.operationId.length > 128) return false
  if (typeof record.inputVersion !== 'number' || !Number.isSafeInteger(record.inputVersion) || record.inputVersion < 1) return false
  if (typeof record.argsDigest !== 'string' || !SHA256_HEX_RE.test(record.argsDigest)) return false
  if (typeof record.decisionId !== 'string' || record.decisionId.length === 0 || record.decisionId.length > 128) return false
  if (typeof record.actorId !== 'string' || record.actorId.length === 0 || record.actorId.length > 128) return false
  if (typeof record.exp !== 'number' || !Number.isSafeInteger(record.exp) || record.exp <= 0) return false
  return true
}

/**
 * @internal 由宿主分发器签发 v2 proof；纯函数，不读时钟（exp 由调用方按 confirmationExpiry 算好）。
 * secret 缺失/超长显式抛错，绝不使用空密钥签发。
 */
export function signOperationProof(payload: OperationProofBinding, secret: string): OperationProofToken {
  if (!validBindingShape(payload)) throw new Error('invalid operation proof payload')
  const text = canonicalProofPayload(payload)
  const signature = proofMac(text, secret)
  return `${Buffer.from(text, 'utf8').toString('base64url')}.${signature.toString('base64url')}`
}

function parseProofPayload(token: OperationProofToken): OperationProofBinding | undefined {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_PROOF_TOKEN_LENGTH) return undefined
  const parts = token.split('.')
  if (parts.length !== 2) return undefined
  const [encoded, signature] = parts
  if (encoded === undefined || signature === undefined) return undefined
  if (!BASE64URL_RE.test(encoded) || !BASE64URL_RE.test(signature)) return undefined

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== PAYLOAD_KEYS.length) return undefined
  for (const key of PAYLOAD_KEYS) {
    if (!Object.hasOwn(record, key)) return undefined
  }
  if (!validBindingShape(record)) return undefined
  return {
    v: OPERATION_PROOF_VERSION,
    operationId: record.operationId,
    inputVersion: record.inputVersion,
    argsDigest: record.argsDigest,
    decisionId: record.decisionId,
    actorId: record.actorId,
    exp: record.exp,
  }
}

/**
 * @internal 只读解析 token 的 exp（尚未验签，绝不可据此放行）。
 * 宿主分发器用它从待验 token 还原 expected.exp，再交给 `verifyOperationProof` 完成完整校验。
 */
export function readOperationProofExpiry(token: OperationProofToken): number | undefined {
  return parseProofPayload(token)?.exp
}

/**
 * @internal 校验顺序固定：malformed → signature → expired → binding → args。
 * `now >= exp` 即过期；任何失败都不返回可用于资格重放的载荷。
 */
export function verifyOperationProof(
  token: OperationProofToken,
  expected: OperationProofBinding,
  secret: string,
  nowMinutes: number = Math.floor(Date.now() / 60_000)
): OperationProofVerdict {
  const payload = parseProofPayload(token)
  if (payload === undefined) return { ok: false, reason: 'malformed' }

  const text = canonicalProofPayload(payload)
  const signatureText = token.split('.')[1]
  if (signatureText === undefined) return { ok: false, reason: 'malformed' }
  const expectedMac = proofMac(text, secret)
  const providedMac = Buffer.from(signatureText, 'base64url')
  if (!sameBytes(expectedMac, providedMac)) return { ok: false, reason: 'signature' }

  if (!Number.isFinite(nowMinutes) || nowMinutes >= payload.exp) return { ok: false, reason: 'expired' }

  if (
    !validBindingShape(expected) ||
    payload.v !== expected.v ||
    payload.operationId !== expected.operationId ||
    payload.inputVersion !== expected.inputVersion ||
    payload.decisionId !== expected.decisionId ||
    payload.actorId !== expected.actorId ||
    payload.exp !== expected.exp
  ) {
    return { ok: false, reason: 'binding' }
  }

  if (payload.argsDigest !== expected.argsDigest) return { ok: false, reason: 'args' }

  return { ok: true }
}
