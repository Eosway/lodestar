import { LodestarError } from '@eosway/lodestar-client/contract'

/**
 * 一次提交一个键，本轮的至多一次重试复用同一个。
 *
 * 跨轮复用另有规则（见 `replayableSubmission`）：只有「上一轮没拿到响应」且「文本完全相同」才复用。
 *
 * `crypto.randomUUID` 只在安全上下文（https / localhost）里存在；非安全上下文退化成
 * 时间戳 + 随机串，仍满足「同一轮内唯一、跨轮不同」的用途——服务端只拿它做去重，不验强度。
 */
export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/**
 * 只有「没拿到任何 HTTP 响应」才值得重试。
 *
 * 请求可能已经到达服务端（写进去了、响应丢了），用同一个提交键重放由服务端去重；
 * 有 HTTP 状态码的错误（4xx/5xx）说明服务端已经表态，重试只会把同一个拒绝再演一遍。
 */
export function withoutResponse(caught: unknown): boolean {
  return caught instanceof LodestarError && caught.code === 'NETWORK_ERROR'
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
