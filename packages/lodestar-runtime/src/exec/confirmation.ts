import type { ConfirmationDecision, ConfirmationGate, ConfirmationRequest } from './contracts.js'

/**
 * 等 gate 给答复，但**不无限等**。
 *
 * 三条收口：gate 自己 resolve/reject；`signal` 中止 → `cancelled`；到 `deadline` → `expired`。
 * 后两条是给「不理 signal、也不按时回复」的实现兜底——没有它们，第三方 gate 能让 run 永久卡死。
 */
export function awaitConfirmation(
  gate: ConfirmationGate,
  input: ConfirmationRequest,
  signal: AbortSignal,
  deadline: number,
  clock: () => number
): Promise<ConfirmationDecision> {
  if (signal.aborted) return Promise.resolve({ kind: 'cancelled' })

  // 同步抛错直接上抛给调用方，由它转成 CONFIRMATION_GATE_FAILED；这里只处理异步结果。
  const pending = gate.request(input)

  return new Promise<ConfirmationDecision>((resolve, reject) => {
    let settled = false

    const finish = (apply: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      apply()
    }

    const onAbort = (): void => finish(() => resolve({ kind: 'cancelled' }))
    const timer = setTimeout(() => finish(() => resolve({ kind: 'expired' })), Math.max(0, deadline - clock()))
    ;(timer as { unref?: () => void }).unref?.()

    signal.addEventListener('abort', onAbort, { once: true })

    // 两个分支都挂上：输掉 race 之后 gate 的 rejection 不会变成未处理的 rejection。
    void pending.then(
      (decision) => finish(() => resolve(decision)),
      (error: unknown) => finish(() => reject(error instanceof Error ? error : new Error(String(error))))
    )
  })
}
