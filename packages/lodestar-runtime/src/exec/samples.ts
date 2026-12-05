import { evaluateAssertion } from '@eosway/lodestar-core'

import { redact, summarizeOutput } from '../redact.js'
import type { RegisteredTool } from '../registry.js'

export function safeAssertion(data: unknown, assertion: Parameters<typeof evaluateAssertion>[1]): boolean {
  try {
    return evaluateAssertion(data, assertion)
  } catch {
    return false
  }
}

export interface InputSample {
  readonly input?: { readonly value: unknown; readonly truncated: boolean }
  readonly redactFailed: boolean
}

/**
 * 入参采样：只按 manifest 的 `audit.logInput` 决定，采的是模型给出的 `call.args`
 * （与 `inputHash` 同一对象，哈希与载荷永远对得上）。
 *
 * 成功路径、失败路径与步数闸门都调这一份判断；闸门传的也是真实句柄（decision 32），
 * 所以「要不要采」不会因为从哪条路径进来而不同。
 *
 * 脱敏自己就是「可能抛错」的一步（敌意 `toJSON`、`BigInt`），所以这里兜住：
 * 失败退化成「只落哈希」，由调用方把 `redact_failed` 追加进 `reason`。
 */
export function sampleInput(tool: RegisteredTool | undefined, args: unknown): InputSample {
  if (tool?.manifest.audit?.logInput !== true) return { redactFailed: false }
  try {
    const redacted = redact(args)
    return { input: { value: redacted.value, truncated: redacted.truncated }, redactFailed: false }
  } catch {
    return { redactFailed: true }
  }
}

export interface OutputSample {
  readonly output?: { readonly mode: 'summary' | 'full'; readonly value: unknown; readonly truncated: boolean }
  readonly redactFailed: boolean
}

/** 输出采样：`false`/缺省不落、`'summary'` 只落键与字节、`true` 落脱敏值。成功与失败路径共用。 */
export function sampleOutput(tool: RegisteredTool | undefined, data: unknown): OutputSample {
  const mode = tool?.manifest.audit?.logOutput
  if (mode === undefined || mode === false) return { redactFailed: false }
  if (mode === 'summary') {
    // `summarizeOutput` 内部要 `JSON.stringify`，环引用与 `BigInt` 都会抛（review 19 的 L2 有探针）。
    // 与 `'full'` 及 `sampleInput` 同一降级口径：审计不能因为「摘要算不出来」整条消失，
    // 失败退化成「只落哈希」，由调用方把 `redact_failed` 追加进 `reason`。
    try {
      return { output: { mode: 'summary', value: summarizeOutput(data), truncated: false }, redactFailed: false }
    } catch {
      return { redactFailed: true }
    }
  }
  try {
    const redacted = redact(data)
    return { output: { mode: 'full', value: redacted.value, truncated: redacted.truncated }, redactFailed: false }
  } catch {
    return { redactFailed: true }
  }
}

/** 脱敏失败只追加到 `reason`：审计不能因为这个失败而缺失，也不为此新造 ErrorCode。 */
export function withRedactFlag(reason: string | undefined, failed: boolean): string | undefined {
  if (!failed) return reason
  return reason === undefined ? 'redact_failed' : `${reason}:redact_failed`
}
