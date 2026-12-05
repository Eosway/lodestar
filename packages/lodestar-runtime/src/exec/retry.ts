import type { ToolManifest } from '@eosway/lodestar-capset'
import type { ErrorCode } from '@eosway/lodestar-spec'

/**
 * 未声明 `retryableCodes` 时的默认可重试面。
 *
 * 必须与历史硬编码的「429 / ≥500」完全等价：`httpErrorCode` 把 429 归到 `RATE_LIMITED`、把 5xx 归到
 * `UPSTREAM_UNAVAILABLE`，所以这两个码就是那两档，不是顺手扩大的集合。
 */
const DEFAULT_RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set(['RATE_LIMITED', 'UPSTREAM_UNAVAILABLE'])

/** 声明即**替换**默认，不是并集：收紧（只想重试 503）必须表达得出来。 */
export function retryableCodesOf(manifest: ToolManifest): ReadonlySet<ErrorCode> {
  const declared = manifest.retry.retryableCodes
  return declared === undefined ? DEFAULT_RETRYABLE_CODES : new Set(declared)
}
