import { Buffer } from 'node:buffer'
import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

/** N6 SSE 单帧字节上限（含 `event:`/`data:` 外壳与 JSON 转义后的实际 UTF-8 字节）。 */
export const MAX_SSE_DELTA_FRAME_BYTES = 64 * 1024
/** 每订阅者待发瞬态队列的字节上限（另加 raw.writableLength 也要计入）。 */
export const MAX_SSE_PENDING_BYTES = 256 * 1024
/** 每订阅者待发瞬态队列的帧数上限。 */
export const MAX_SSE_PENDING_FRAMES = 256

/** 统一序列化任意瞬态帧：`event:` 名严格等于帧 type，data 为单行 JSON，无 id/retry。 */
export function serializeTransientEvent(frame: TransientDeltaFrame): string {
  return `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`
}

/** 单帧按实际 SSE 线上字节计量（含事件名、data 前缀、JSON 与空行）。 */
export function measureTransientEventBytes(frame: TransientDeltaFrame): number {
  return Buffer.byteLength(serializeTransientEvent(frame), 'utf8')
}

/** 兼容旧调用名：按帧自身 type 序列化（message.delta 帧行为不变）。 */
export function serializeMessageDeltaEvent(frame: TransientDeltaFrame): string {
  return serializeTransientEvent(frame)
}

/** 兼容旧调用名：按帧自身 type 计量。 */
export function measureMessageDeltaEventBytes(frame: TransientDeltaFrame): number {
  return measureTransientEventBytes(frame)
}
