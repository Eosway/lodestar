import type { SseEnvelope } from '@eosway/lodestar-spec'

/** 心跳帧：与前端约定用 `event: ping`，解析时跳过。 */
export const SSE_HEARTBEAT = 'event: ping\n\n'

/**
 * 序列化成一帧。
 *
 * 关键约束：`data:` 必须只有一行，因为前端按空行切分、只取单行 `data:`。
 */
export function toSseFrame(envelope: SseEnvelope): string {
  return `data: ${JSON.stringify(envelope)}\n\n`
}
