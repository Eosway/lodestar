import type { ErrorCode, RiskLevel } from '@eosway/lodestar-spec'

/** 审计事件：一次工具调用的最小留痕。 */
export interface AuditEvent {
  readonly id: string
  readonly at: string
  readonly actorId: string
  readonly actorName?: string
  readonly taskId?: string
  readonly tool: string
  readonly riskLevel: RiskLevel
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly reason?: string
  readonly details?: Record<string, unknown>
  readonly httpStatus?: number
  readonly inputHash: string
  readonly elapsedMs: number
  /** 本次 run 内的调用序号，从 1 开始；0 表示未提供计数器。 */
  readonly stepIndex: number
  /** 步骤目的；第一阶段固定为 unknown。 */
  readonly purpose?: string
  /** 工具来源能力集与版本，仅组合加载时存在。 */
  readonly capset?: string
  readonly capsetVersion?: string
}

export interface AuditSink {
  write(event: AuditEvent): void | Promise<void>
}

/** 内存审计：用于本地运行与测试。 */
export class MemoryAuditSink implements AuditSink {
  readonly #events: AuditEvent[] = []

  write(event: AuditEvent): void {
    this.#events.push(event)
  }

  all(): readonly AuditEvent[] {
    return this.#events
  }

  clear(): void {
    this.#events.length = 0
  }
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`

  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`
}

/** 参数指纹：稳定序列化后取 FNV-1a，避免审计里落原始参数。 */
export function hashInput(value: unknown): string {
  const text = stableStringify(value)
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
