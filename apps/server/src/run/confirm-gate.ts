import type { ConfirmationGate, ConfirmationReply } from '@eosway/lodestar-runtime'
import type { ConfirmationRequiredPayload, SseEnvelope } from '@eosway/lodestar-spec'

import type { ConfirmationRequestView, ConfirmationSession } from './index.js'

/** 谁在等、等到什么时候——由 RunHub 记账；runner 只负责把材料递过去、把事件发出去。 */
export interface ConfirmationSessions {
  beginConfirmation(request: ConfirmationRequestView & { readonly expiresAt?: string }): Promise<ConfirmationSession | undefined>
}

/** 事件出口的最小形状：`EventTranslator` 直接满足，测试可以给个假的。 */
export interface ConfirmationEventSink {
  emit(type: 'confirmation.required', payload: ConfirmationRequiredPayload): SseEnvelope
}

/**
 * 渲染 `confirmation.summaryTemplate`：支持 `{{参数名}}`（点号取嵌套字段）。
 *
 * 解析不到的占位符**原样保留**：宁可让人看见「模板没填好」，也不要静默渲染成空串——
 * 后者会让一句「确认关闭 {{alarmId}}」变成「确认关闭」，看起来像数据丢了。
 */
export function renderSummary(template: string | undefined, args: unknown): string | undefined {
  if (template === undefined) return undefined
  const text = template.trim()
  if (text.length === 0) return undefined

  return text.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (placeholder: string, path: string) => {
    const value = path
      .split('.')
      .reduce<unknown>((current, key) => (typeof current === 'object' && current !== null ? (current as Record<string, unknown>)[key] : undefined), args)
    if (value === undefined || value === null) return placeholder
    return typeof value === 'object' ? JSON.stringify(value) : String(value)
  })
}

/**
 * 把「请人确认」接到事件流与记账方上。
 *
 * 事件里的 `stepIndex`/工具/摘要全部取自 `session`（与落表同一份），
 * 不在这里重新计算：弹出的号与令牌绑定的号必须是同一个，否则下一轮循环推进后
 * 令牌立刻失效，用户会看到二次弹窗。
 */
export function createConfirmationGate(options: {
  readonly runId: string
  readonly sessions: ConfirmationSessions
  readonly sink: ConfirmationEventSink
  readonly emit: (envelope: SseEnvelope) => void
  readonly signal: AbortSignal
}): ConfirmationGate {
  return {
    async request(request) {
      // 已经中止的 run 不该再打扰人：直接按取消交回去，让既有取消路径收口。
      if (options.signal.aborted) return { kind: 'cancelled' }

      const session = await options.sessions.beginConfirmation({
        runId: options.runId,
        stepIndex: request.stepIndex,
        tool: request.tool,
        riskLevel: request.riskLevel,
        args: request.args,
        argsHash: request.argsHash,
        actorId: request.actorId,
        expiresAt: request.expiresAt,
      })
      // 没能进入等待（状态已不允许）也按取消处理：这次调用不会再被放行。
      if (session === undefined) return { kind: 'cancelled' }

      options.emit(
        options.sink.emit('confirmation.required', {
          confirmationId: session.confirmationId,
          stepIndex: session.stepIndex,
          tool: session.tool,
          riskLevel: session.riskLevel,
          argsRedacted: session.argsRedacted,
          summary: session.summary,
          expiresAt: session.expiresAt,
        })
      )
      return settleOnAbort(options.signal, session.wait)
    },
  }
}

/**
 * 等待期间 run 被中止时，让 `session.wait` 立刻以取消结算。
 *
 * 不造第二条取消语义：结果仍是 `{ kind: 'cancelled' }`，与「已中止 → `beginConfirmation`
 * 返回 undefined → gate 当取消」是同一条出口；这里只是把「等」提前结束，不等 ttl。
 * 记账侧由 `RunHub.cancel()` 负责把那条待确认记录结掉，所以这里不必回写。
 */
function settleOnAbort(signal: AbortSignal, wait: Promise<ConfirmationReply>): Promise<ConfirmationReply> {
  if (signal.aborted) return Promise.resolve({ kind: 'cancelled' })

  return new Promise<ConfirmationReply>((resolve, reject) => {
    let settled = false
    const finish = (apply: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      apply()
    }
    const onAbort = (): void => finish(() => resolve({ kind: 'cancelled' }))

    signal.addEventListener('abort', onAbort, { once: true })
    void wait.then(
      (decision) => finish(() => resolve(decision)),
      (error: unknown) => finish(() => reject(error instanceof Error ? error : new Error(String(error))))
    )
  })
}
