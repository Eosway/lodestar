/**
 * A04-2 持久检查点阶段（内部模块，不进公开导出面）。
 *
 * phase 表示「下一步」，不替代 run.status 或 operations/waits 的事实权威；
 * 'authorization' 仅在 A04-3 引入，本批不写入也不解释。
 */
export const CHECKPOINT_PHASES = ['reconcile', 'wait', 'model', 'dispatch', 'finalize', 'terminal'] as const

export type CheckpointPhase = (typeof CHECKPOINT_PHASES)[number]

export const RUNNABLE_CHECKPOINT_PHASES: readonly CheckpointPhase[] = ['reconcile', 'model', 'dispatch', 'finalize']

export function isRunnableCheckpointPhase(phase: string | null | undefined): boolean {
  return phase !== null && phase !== undefined && (RUNNABLE_CHECKPOINT_PHASES as readonly string[]).includes(phase)
}

export function isTerminalCheckpointPhase(phase: string | null | undefined): boolean {
  return phase === 'terminal'
}
