import { SUMMARY_STRATEGIES, type SessionEntry, type SummaryEntry } from './types.js'

export type SummaryCoverageViolation =
  | 'invalid_range'
  | 'self_or_future'
  | 'cross_conversation'
  | 'missing_entries'
  | 'non_contiguous'
  | 'count_mismatch'
  | 'overlap'
  | 'invalid_strategy'
  | 'duplicate_summary_id'

export type SummaryCoverageValidation = { readonly ok: true } | { readonly ok: false; readonly reason: SummaryCoverageViolation; readonly detail: string }

function fail(reason: SummaryCoverageViolation, detail: string): SummaryCoverageValidation {
  return { ok: false, reason, detail }
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value > 0
}

function isSummary(value: SessionEntry): value is SummaryEntry {
  return value.kind === 'summary'
}

/**
 * 摘要覆盖校验纯函数（W1b 冻结；W1c 落库事务与 W2a 投影共用）。
 *
 * 规则：
 * - 策略必须在 SUMMARY_STRATEGIES 闭集内；
 * - fromSeq/toSeq 是同一 conversation 内已提交的连续条目范围，coversCount 与条数一致；
 * - toSeq 必须小于摘要自身 seq（不得覆盖未来条目或自身）；
 * - 与其他摘要的原始范围不得重叠，除非一方覆盖了另一方的摘要条目（分层再摘要）。
 */
export function validateSummaryCoverage(entry: SummaryEntry, entries: readonly SessionEntry[]): SummaryCoverageValidation {
  if (!(SUMMARY_STRATEGIES as readonly string[]).includes(entry.strategy)) {
    return fail('invalid_strategy', `unknown summary strategy: ${String(entry.strategy)}`)
  }
  if (!isPositiveInteger(entry.fromSeq) || !isPositiveInteger(entry.toSeq) || entry.fromSeq > entry.toSeq) {
    return fail('invalid_range', `invalid summary range ${String(entry.fromSeq)}..${String(entry.toSeq)}`)
  }
  if (!isPositiveInteger(entry.seq) || entry.toSeq >= entry.seq || entry.fromSeq >= entry.seq) {
    return fail('self_or_future', `summary seq ${String(entry.seq)} must be greater than covered range ${entry.fromSeq}..${entry.toSeq}`)
  }

  const rangeLength = entry.toSeq - entry.fromSeq + 1
  if (!isPositiveInteger(entry.coversCount) || entry.coversCount !== rangeLength) {
    return fail('count_mismatch', `coversCount ${String(entry.coversCount)} does not match range length ${rangeLength}`)
  }

  const inRange: SessionEntry[] = []
  for (const other of entries) {
    if (other.id === entry.id) continue
    if (other.seq < entry.fromSeq || other.seq > entry.toSeq) continue
    if (other.conversationId !== entry.conversationId) {
      return fail('cross_conversation', `entry ${other.id} in range belongs to conversation ${other.conversationId}`)
    }
    inRange.push(other)
  }

  // 仅看同一会话内位于范围内的条目；跨会话条目在上面已被拒。
  const covered = inRange.filter((other) => other.conversationId === entry.conversationId)
  const coveredCount = covered.length

  const seqs = new Set(covered.map((other) => other.seq))
  let firstFound = Number.POSITIVE_INFINITY
  let lastFound = -1
  for (const seq of seqs) {
    if (seq < firstFound) firstFound = seq
    if (seq > lastFound) lastFound = seq
  }
  if (coveredCount === 0 || firstFound !== entry.fromSeq || lastFound !== entry.toSeq) {
    return fail('missing_entries', `range ${entry.fromSeq}..${entry.toSeq} is not fully present in committed entries`)
  }
  if (seqs.size !== rangeLength) {
    return fail('non_contiguous', `covered entries for ${entry.fromSeq}..${entry.toSeq} have gaps`)
  }
  if (coveredCount !== entry.coversCount) {
    return fail('count_mismatch', `coversCount ${entry.coversCount} does not match actual covered entries ${coveredCount}`)
  }

  for (const other of entries) {
    if (!isSummary(other) || other.id === entry.id) continue
    if (other.summaryId === entry.summaryId) {
      return fail('duplicate_summary_id', `duplicate summaryId ${entry.summaryId}`)
    }
    if (other.conversationId !== entry.conversationId) continue
    const overlaps = entry.fromSeq <= other.toSeq && other.fromSeq <= entry.toSeq
    if (!overlaps) continue
    const subsumes = (entry.fromSeq <= other.seq && other.seq <= entry.toSeq) || (other.fromSeq <= entry.seq && entry.seq <= other.toSeq)
    if (!subsumes) {
      return fail('overlap', `summary range ${entry.fromSeq}..${entry.toSeq} overlaps ${other.fromSeq}..${other.toSeq} without subsumption`)
    }
  }

  return { ok: true }
}

/**
 * 摘要的有效覆盖闭包：原始范围加上范围内嵌套摘要自身覆盖的范围。
 * 调用前应先通过 `validateSummaryCoverage`（非法输入返回空集合并避免递归）。
 */
export function summaryCoverageClosure(
  entry: SummaryEntry,
  entriesBySeq: ReadonlyMap<number, SessionEntry>,
  memo: Map<string, Set<number>> = new Map(),
  visiting: Set<string> = new Set()
): Set<number> {
  const cached = memo.get(entry.id)
  if (cached !== undefined) return new Set(cached)
  if (visiting.has(entry.id)) return new Set()
  visiting.add(entry.id)

  const covered = new Set<number>()
  for (let seq = entry.fromSeq; seq <= entry.toSeq; seq += 1) {
    covered.add(seq)
    const inner = entriesBySeq.get(seq)
    if (inner === undefined || inner.kind !== 'summary' || inner.id === entry.id) continue
    for (const innerSeq of summaryCoverageClosure(inner, entriesBySeq, memo, visiting)) covered.add(innerSeq)
  }
  visiting.delete(entry.id)
  memo.set(entry.id, new Set(covered))
  return covered
}
