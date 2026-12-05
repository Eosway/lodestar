/** 提意见退回的正文上限：够说清理由，又不会把事件流撑成聊天记录。 */
export const MAX_CONFIRMATION_COMMENT = 500

/** 读取提交层幂等键：缺省返回 undefined，值不合法返回 null。 */
export function readIdempotencyKey(value: string | string[] | undefined): string | undefined | null {
  if (value === undefined) return undefined
  if (Array.isArray(value)) return null
  if (value.length === 0 || value.length > 200) return null
  return value
}

/** 解析有界整数；非法值返回 undefined，由调用方回 400。 */
export function boundedInt(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined
}
