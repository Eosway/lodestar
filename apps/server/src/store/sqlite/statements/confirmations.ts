import type { DatabaseSync } from 'node:sqlite'

import type { ConfirmationDecisionKind, ConfirmationRecord } from '../../types.js'
import { mapConfirmation, type ConfirmationRow } from '../rows.js'

/**
 * `confirmations` 表的四条语句（建、读待决、裁决、消费）。
 *
 * 从 `store.ts` 切出来，是因为这四态是一个独立的小状态机：`decision IS NULL` 与
 * `consumed_at IS NULL` 是它的两个守卫，写进来的人应当能一次看完，而不是在 400 行的
 * 通用 store 里上下找。
 *
 * `runWrite` 是注入点（与 `prune.ts` 同一个理由）：写路径的错误归一只有一处实现，
 * 这里不再 import 它，免得出现第二个 `toStoreError` 入口。
 */
export interface ConfirmationStatements {
  readonly db: DatabaseSync
  readonly runWrite: (operation: string, write: () => void) => void
}

export function insertConfirmation(deps: ConfirmationStatements, record: ConfirmationRecord): void {
  deps.runWrite('createConfirmation', () => {
    deps.db
      .prepare(
        `INSERT INTO confirmations (confirmation_id, run_id, step_index, tool, args_hash, actor_id, risk_level, summary, requested_at, expires_at, args_redacted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.runId,
        record.stepIndex,
        record.tool,
        record.argsHash,
        record.actorId,
        record.riskLevel,
        record.summary ?? null,
        record.requestedAt,
        record.expiresAt,
        // 传进来时已经是脱敏后的值（Hub 侧只脱敏一次）；这里只做序列化。
        record.argsRedacted === undefined ? null : JSON.stringify(record.argsRedacted)
      )
  })
}

export function pendingConfirmation(deps: ConfirmationStatements, confirmationId: string): ConfirmationRecord | undefined {
  const row = deps.db.prepare('SELECT * FROM confirmations WHERE confirmation_id = ? AND decision IS NULL').get(confirmationId) as ConfirmationRow | undefined
  return row ? mapConfirmation(row) : undefined
}

export function pendingConfirmations(deps: ConfirmationStatements, runId: string): readonly ConfirmationRecord[] {
  const rows = deps.db
    .prepare('SELECT * FROM confirmations WHERE run_id = ? AND decision IS NULL ORDER BY requested_at ASC')
    .all(runId) as unknown as ConfirmationRow[]
  return rows.map(mapConfirmation)
}

/**
 * 判定与写入同一条 UPDATE：`decision IS NULL` 命中 0 行即别人先裁决了。
 *
 * 命中 0 行时回读一次，把「已经确认过/已超时」的那行交给调用方，端点据此回 409 并说明原因；
 * 行不存在则 `record` 为 `undefined`（404）。
 */
export function decideConfirmation(
  deps: ConfirmationStatements,
  confirmationId: string,
  decision: ConfirmationDecisionKind,
  decidedAt: string,
  comment?: string
): { readonly applied: boolean; readonly record?: ConfirmationRecord } {
  let changes = 0
  deps.runWrite('decideConfirmation', () => {
    changes = Number(
      deps.db
        .prepare('UPDATE confirmations SET decision = ?, decided_at = ?, comment = ? WHERE confirmation_id = ? AND decision IS NULL')
        .run(decision, decidedAt, comment ?? null, confirmationId).changes
    )
  })

  const row = deps.db.prepare('SELECT * FROM confirmations WHERE confirmation_id = ?').get(confirmationId) as unknown as ConfirmationRow | undefined
  return { applied: changes > 0, record: row ? mapConfirmation(row) : undefined }
}

export function consumeConfirmation(deps: ConfirmationStatements, confirmationId: string, consumedAt: string): boolean {
  let changes = 0
  deps.runWrite('consumeConfirmation', () => {
    changes = Number(
      deps.db.prepare('UPDATE confirmations SET consumed_at = ? WHERE confirmation_id = ? AND consumed_at IS NULL').run(consumedAt, confirmationId).changes
    )
  })
  return changes > 0
}
