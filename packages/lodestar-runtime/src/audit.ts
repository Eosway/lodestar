import type { ErrorCode, RiskLevel } from '@eosway/lodestar-spec'

/** 审计事件：一次工具调用的最小留痕。 */
export interface AuditEvent {
  readonly id: string
  readonly at: string
  readonly actorId: string
  readonly actorName?: string
  readonly taskId?: string
  readonly tool: string
  /**
   * 这次调用**属于**哪一档风险。
   *
   * 只有拿到能力集里的工具句柄才有值：未知工具名（`NOT_FOUND`、闸门拦下的未知名）没有清单可读，
   * 这里必须留空而不是填 `R0`——`R0` 是「已判定为低风险」，写成它会让风险筛选把一次越界尝试
   * 当成正常低危调用。
   */
  readonly riskLevel?: RiskLevel
  readonly ok: boolean
  readonly code?: ErrorCode
  readonly reason?: string
  readonly details?: Record<string, unknown>
  readonly httpStatus?: number
  readonly inputHash: string
  readonly elapsedMs: number
  /** 本次 run 内的调用序号，从 1 开始；0 表示未提供计数器。 */
  readonly stepIndex: number
  /**
   * `logInput: true` 时落**脱敏后**的工具入参；`false` / 缺省时不存在。
   *
   * 采的是模型给出的入参（与 `inputHash` 同一对象），不是 compose 之后的出站请求。
   * `truncated` 表示 `value` 已因超过 `REDACT_MAX_BYTES` 退化成字符串，消费方不必靠后缀猜。
   */
  readonly input?: { readonly value: unknown; readonly truncated: boolean }
  /**
   * `logOutput !== false` 时落输出：`summary` 只给顶层键与字节数，`full` 给脱敏后的值。
   *
   * 采的是成功判定之后、`extract` 之前的原始响应体，不含响应头；失败路径（4xx/5xx、
   * 成功断言不成立）同样采——审计里最需要看的就是那时后端回了什么。
   */
  readonly output?: { readonly mode: 'summary' | 'full'; readonly value: unknown; readonly truncated: boolean }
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
