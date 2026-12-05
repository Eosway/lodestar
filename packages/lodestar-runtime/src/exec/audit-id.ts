/**
 * 审计行的 id：优先用全局 crypto 的 randomUUID，取不到时退化成「时间戳 + 进程内序号」。
 *
 * 序号是执行链上唯一的可变模块状态，单独放一个文件，免得读者在错误映射里
 * 意外发现一处会被并发调用累加的变量。
 */
let auditSequence = 0

export function nextAuditId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (crypto?.randomUUID) return `audit-${crypto.randomUUID()}`

  auditSequence += 1
  return `audit-${Date.now().toString(36)}-${auditSequence.toString(36)}`
}
