import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/**
 * 确认令牌：把一次「人批准过的调用」钉死到这次调用的参数上（decision 35）。
 *
 * 本轮只有验签，没有铸令牌：没有审批界面就没有可信的铸牌入口，自己铸给自己签等于没有确认。
 * `signConfirmation` 存在是为了让铸牌那一侧将来只调这一个函数，也为了让验签有对照物可测。
 *
 * 令牌本身是 `base64url(载荷 JSON).base64url(HMAC-SHA256)`。把载荷放进令牌不是为了保密
 * （它本来就不含敏感内容），而是因为 `exp` 必须能由验签方从令牌里读到——否则「过期」无从判断。
 */

/** 令牌绑定到这一次调用：这五个字段任何一项变了，令牌即失效。 */
export interface ConfirmationBinding {
  readonly runId: string
  readonly stepIndex: number
  readonly toolName: string
  /**
   * 模型给出的入参摘要：**密码学摘要**（`confirmationArgsDigest`，SHA-256）。
   *
   * 与审计的 `inputHash`（FNV-1a 32 位指纹）是两个东西，不共用：指纹只要够区分，
   * 令牌绑定的摘要要抗碰撞——32 位碰撞空间在模型可控输入下是秒级的（decision 44）。
   */
  readonly argsHash: string
  readonly actorId: string
}

/** 载荷 = 绑定的五个字段 + 过期时刻。 */
export interface ConfirmationPayload extends ConfirmationBinding {
  /** 分钟级 Unix 时间：`now < exp` 视为有效，等于 `exp` 即过期。 */
  readonly exp: number
}

/** 验签失败的原因，只用于排查，不进对外错误码（对外一律 `CONFIRMATION_INVALID`）。 */
export type ConfirmationInvalidReason = 'MALFORMED' | 'SIGNATURE' | 'BINDING' | 'ARGS'

export type ConfirmationVerdict =
  | { readonly ok: true; readonly payload: ConfirmationPayload }
  | { readonly ok: false; readonly kind: 'expired'; readonly exp: number }
  | { readonly ok: false; readonly kind: 'invalid'; readonly reason: ConfirmationInvalidReason }

/** 令牌载荷上限：超过这个长度的串根本不该走到 HMAC 与解析。 */
const MAX_TOKEN_LENGTH = 2048

/**
 * 密钥上限（字节）。超长密钥并不更安全，只会让「配错了」更难看出来。
 *
 * **单点定义**：库侧（`confirmationSecretProblem`）与启动侧（`apps/server` 的 `readSettings`）共用这一个值；
 * 两处各有用例断言同一条边界 64，改这里必须两处同时绿。
 */
export const CONFIRMATION_SECRET_MAX_BYTES = 64

/**
 * 把参数递归按 key 排序后序列化。
 *
 * 同一组参数不同插入顺序必须得到同一摘要，否则「同一句话被批准过」会因为对象字面量的写法不同而失效。
 * 数组顺序**不**排序：`[A,B]` 与 `[B,A]` 是不同的调用。
 */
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
    // `undefined` 值本来就会被 `JSON.stringify` 丢掉，这里先丢，保证两条路径结果一致。
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  for (const [key, item] of entries) parts.push(`${JSON.stringify(key)}:${canonicalArgs(item, seen)}`)
  seen.delete(value)

  return `{${parts.join(',')}}`
}

/**
 * 确认令牌绑定的参数摘要（SHA-256，十六进制）。
 *
 * 名字里带 `confirmation`：它与审计的 `inputHash`（FNV-1a 32 位）不是一类东西，混用会让最便宜的
 * 那个决定最贵的边界。32 位摘要在模型可控的入参上约 1 秒就能撞出一对（decision 44）。
 */
export function confirmationArgsDigest(args: unknown): string {
  return createHash('sha256').update(canonicalArgs(args), 'utf8').digest('hex')
}

/**
 * 密钥归一化：空串、纯空白一律等同「未配置」。
 *
 * `LODESTAR_CONFIRMATION_SECRET=`（compose 引用未定义变量就是空串）以前会被当成「已配置」，
 * 于是用空密钥签、用空密钥验——空密钥等于公开密钥，模型能自己铸牌。两侧都 trim，
 * 保证 `' abc '` 与 `'abc'` 是同一把钥匙。
 */
export function normalizeConfirmationSecret(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

/**
 * 启动期校验密钥是否可用：返回 `undefined` 表示可用，否则返回给人看的问题描述。
 *
 * 未配置不是「不启用验签」，而是「验签无法执行」：调用方给了令牌却验不了，
 * 只能按失败处理（见 `execute.ts` 闸门）。静默放行等于把确认环节删掉。
 */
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

/**
 * 把密钥归类成启动日志能写的那两种状态。
 *
 * 日志里写 `secretProblem` 原文会带出字节数（`长度 65 字节…`），那已经是「密钥有多长」的信息；
 * 运维只需要知道「配没配」，分类足够，且不会随日志外泄。
 *
 * 这里**没有** `too-long`：超长密钥在解析期（`apps/server/src/compose.ts` 的 `readSettings`）
 * 就抛 `EnvError` 了，启动根本走不到打日志这一步。留一个真实路径上不可达的分支，
 * 会让人以为那条路被验证过。
 */
export function confirmationSecretState(secret: string | undefined): ConfirmationSecretState {
  return normalizeConfirmationSecret(secret) === undefined ? 'missing-or-invalid' : 'configured'
}

/** 载荷的规范化原文：字段顺序固定，避免「同样内容、不同键序」签出不同结果。 */
function canonical(payload: ConfirmationPayload): string {
  return JSON.stringify({
    v: 1,
    runId: payload.runId,
    stepIndex: payload.stepIndex,
    toolName: payload.toolName,
    argsHash: payload.argsHash,
    actorId: payload.actorId,
    exp: payload.exp,
  })
}

function mac(text: string, secret: string): Buffer {
  const key = normalizeConfirmationSecret(secret)
  // 到这里为空说明调用方漏了闸门：宁可直接失败，也不要用空密钥悄悄签出一个「人人可铸」的令牌。
  if (key === undefined) throw new Error('确认密钥为空：按未配置处理，不得用于签名或验签')
  return createHmac('sha256', key).update(text, 'utf8').digest()
}

/**
 * 铸牌时刻的 `exp`：分钟级 Unix 时间，保证令牌**至少在 `ttlMinutes` 内**仍然有效。
 *
 * 不能写成 `Math.floor(now / 60_000) + ttlMinutes`：那样会丢掉当前分钟里已经走过的余量。
 * 在 `xx:xx:59.9` 铸一枚 1 分钟的牌，`floor` 得到的 `exp` 只比当前分钟大 1，令牌活 0.1 秒就过期。
 * 向上取整到「now + ttl 之后的那一分钟」，多出来的余量最多不到一分钟，方向是可用的那一侧。
 */
export function confirmationExpiry(nowMs: number, ttlMinutes: number): number {
  return Math.ceil((nowMs + ttlMinutes * 60_000) / 60_000)
}
/** 铸一枚令牌。纯函数：不读时钟，`exp` 由调用方算好传进来。 */
export function signConfirmation(payload: ConfirmationPayload, secret: string): string {
  const text = canonical(payload)
  return `${Buffer.from(text, 'utf8').toString('base64url')}.${mac(text, secret).toString('base64url')}`
}

function parsePayload(token: string): ConfirmationPayload | undefined {
  const parts = token.split('.')
  if (parts.length !== 2) return undefined

  const [encoded, signature] = parts
  if (encoded.length === 0 || signature.length === 0) return undefined

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }

  if (typeof parsed !== 'object' || parsed === null) return undefined
  const value = parsed as Record<string, unknown>
  if (value.v !== 1) return undefined
  if (typeof value.runId !== 'string' || value.runId.length === 0) return undefined
  if (typeof value.stepIndex !== 'number' || !Number.isInteger(value.stepIndex)) return undefined
  if (typeof value.toolName !== 'string' || value.toolName.length === 0) return undefined
  if (typeof value.argsHash !== 'string' || value.argsHash.length === 0) return undefined
  if (typeof value.actorId !== 'string' || value.actorId.length === 0) return undefined
  if (typeof value.exp !== 'number' || !Number.isInteger(value.exp)) return undefined

  // 只回填认得的字段：多出来的键不参与后续比较，也不回传给调用方。
  return {
    runId: value.runId,
    stepIndex: value.stepIndex,
    toolName: value.toolName,
    argsHash: value.argsHash,
    actorId: value.actorId,
    exp: value.exp,
  }
}

function sameSignature(left: Buffer, right: Buffer): boolean {
  // `timingSafeEqual` 对长度不等会抛错，先比长度不泄露内容、只泄露长度。
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * 验签。校验顺序与 decision 35 一致：存在性（调用方判）→ 验签 → `exp` → 绑定字段 → `argsHash`。
 *
 * 纯函数：不读时钟，`nowMinutes` 由调用方给（测试里因此不需要假时钟）。
 */
export function verifyConfirmation(
  token: string,
  binding: ConfirmationBinding,
  secret: string,
  nowMinutes: number = Math.floor(Date.now() / 60_000)
): ConfirmationVerdict {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return { ok: false, kind: 'invalid', reason: 'MALFORMED' }

  const payload = parsePayload(token)
  if (payload === undefined) return { ok: false, kind: 'invalid', reason: 'MALFORMED' }

  const expected = mac(canonical(payload), secret)
  const provided = Buffer.from(token.split('.')[1], 'base64url')
  if (!sameSignature(expected, provided)) return { ok: false, kind: 'invalid', reason: 'SIGNATURE' }

  // 先验签再看时间：过期的令牌如果签名不对，应当报「不匹配」而不是「过期」——
  // 前者说明有人动过令牌，后者只说明人批得早。
  if (nowMinutes >= payload.exp) return { ok: false, kind: 'expired', exp: payload.exp }

  if (
    payload.runId !== binding.runId ||
    payload.stepIndex !== binding.stepIndex ||
    payload.toolName !== binding.toolName ||
    payload.actorId !== binding.actorId
  ) {
    return { ok: false, kind: 'invalid', reason: 'BINDING' }
  }

  if (payload.argsHash !== binding.argsHash) return { ok: false, kind: 'invalid', reason: 'ARGS' }

  return { ok: true, payload }
}
