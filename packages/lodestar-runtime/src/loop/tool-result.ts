/** 单次工具结果进入模型上下文前的预算。 */
export interface ToolResultLimits {
  readonly maxItems: number
  readonly maxBytes: number
}

export const DEFAULT_RESULT_LIMITS: ToolResultLimits = { maxItems: 20, maxBytes: 8 * 1024 }

export interface ClampedResult {
  readonly value: unknown
  readonly truncated: boolean
}

interface TruncatedField {
  readonly field: string
  readonly total: number
  readonly shown: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/** 递归裁剪对象中的超长数组，记录被裁剪的字段路径。 */
function clampNode(value: unknown, limits: ToolResultLimits, path: string, fields: TruncatedField[]): unknown {
  if (Array.isArray(value)) {
    if (value.length <= limits.maxItems) return value
    fields.push({ field: path, total: value.length, shown: limits.maxItems })
    return value.slice(0, limits.maxItems)
  }

  if (!isPlainObject(value)) return value

  const next: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    next[key] = clampNode(item, limits, path.length === 0 ? key : `${path}.${key}`, fields)
  }
  return next
}

function finish(value: unknown, truncated: boolean, limits: ToolResultLimits): ClampedResult {
  let text: string
  try {
    text = JSON.stringify(value) ?? 'null'
  } catch {
    return { value: { truncated: true, reason: 'unserializable' }, truncated: true }
  }

  if (byteLength(text) <= limits.maxBytes) return { value, truncated }

  return {
    value: {
      truncated: true,
      reason: 'size',
      limitBytes: limits.maxBytes,
      totalBytes: byteLength(text),
      preview: text.slice(0, limits.maxBytes),
    },
    truncated: true,
  }
}

/**
 * 把工具结果裁剪到上下文预算内。
 *
 * 超限时保留结构与总数并显式标注，避免模型把截断后的条数当成真实总量。
 */
export function clampToolResult(value: unknown, limits: ToolResultLimits = DEFAULT_RESULT_LIMITS): ClampedResult {
  if (Array.isArray(value)) {
    if (value.length <= limits.maxItems) return finish(value, false, limits)

    const shaped = { items: value.slice(0, limits.maxItems), total: value.length, shown: limits.maxItems, truncated: true }
    return finish(shaped, true, limits)
  }

  const fields: TruncatedField[] = []
  const clamped = clampNode(value, limits, '', fields)

  if (fields.length === 0) return finish(value, false, limits)

  return finish({ ...(clamped as Record<string, unknown>), truncated: true, fields }, true, limits)
}
