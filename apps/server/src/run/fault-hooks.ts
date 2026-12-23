/**
 * W4：进程级故障注入点（仅测试 DI，不经生产 env 暴露）。
 *
 * 钩子只由显式注入的测试装配提供；生产装配不传，因此零行为变化。
 */
export type RuntimeFaultPoint =
  | 'before_outbound'
  | 'after_outbound_before_persist'
  | 'after_result_before_transcript'
  | 'before_terminal_commit'
  | 'before_decision_persist'
  | 'after_decision_persist'
  | 'outbox_mid_delivery'
  | 'outbox_after_delivery'

export interface RuntimeFaultHooks {
  readonly onPoint?: (point: RuntimeFaultPoint) => void
}

export function triggerFault(hooks: RuntimeFaultHooks | undefined, point: RuntimeFaultPoint): void {
  hooks?.onPoint?.(point)
}
