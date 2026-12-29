import { secretInputDigest, validSecretInputPaths } from './secret-input-binding.js'
import type { DatabaseSync } from 'node:sqlite'

export interface SecretInputReceipt {
  readonly v: 1
  readonly generation: string
}

interface ReceiptTarget {
  readonly operationId: string
  readonly waitId: string
  readonly submissionId: string
  readonly inputRevision: number
}

function invalidReceipt(): never {
  throw new Error('invalid secret input receipt')
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseSecretInputReceipt(raw: unknown, target: ReceiptTarget): SecretInputReceipt | undefined {
  if (typeof raw !== 'string') return invalidReceipt()
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return invalidReceipt()
  }
  if (!record(value)) return invalidReceipt()
  if (!Object.hasOwn(value, 'secretInput')) return undefined
  // The writer uses JSON.stringify; re-encoding also rejects duplicated members,
  // which JSON.parse alone accepts and silently overwrites.
  if (
    JSON.stringify(value) !== raw ||
    Object.keys(value).some(
      (key) => !['waitId', 'submissionId', 'operationId', 'inputRevision', 'operationStatus', 'receiptInput', 'secretInput'].includes(key)
    )
  )
    return invalidReceipt()
  const secret = value.secretInput
  if (
    !record(secret) ||
    Object.keys(secret).length !== 2 ||
    !Object.hasOwn(secret, 'v') ||
    !Object.hasOwn(secret, 'generation') ||
    secret.v !== 1 ||
    typeof secret.generation !== 'string' ||
    !/^[a-f0-9]{32}$/.test(secret.generation) ||
    value.operationId !== target.operationId ||
    value.waitId !== target.waitId ||
    value.submissionId !== target.submissionId ||
    value.inputRevision !== target.inputRevision ||
    value.operationStatus !== 'awaiting_approval'
  )
    return invalidReceipt()
  return { v: 1, generation: secret.generation }
}

export function readSecretInputReceipt(
  db: DatabaseSync,
  input: { readonly runId: string; readonly operationId: string; readonly actorId: string; readonly inputRevision: number }
): (SecretInputReceipt & { readonly waitId: string; readonly commandId: string; readonly receiptId: string; readonly deadline: number }) | undefined {
  const submissions = db
    .prepare(
      `SELECT s.id, s.wait_id, w.expires_at
     FROM runtime_input_submissions s
     JOIN runtime_waits w ON w.id = s.wait_id AND w.run_id = s.run_id AND w.operation_id = s.operation_id
       AND w.input_version = s.input_version AND w.kind = 'input' AND w.status = 'submitted'
     WHERE s.run_id = ? AND s.operation_id = ? AND s.input_version = ?
       AND w.actor_id = ? AND s.submitted_by = ? AND s.operation_status = 'awaiting_approval' LIMIT 2`
    )
    .all(input.runId, input.operationId, input.inputRevision - 1, input.actorId, input.actorId)
  const submission = submissions[0]
  if (
    submissions.length !== 1 ||
    submission === undefined ||
    typeof submission.wait_id !== 'string' ||
    typeof submission.id !== 'string' ||
    typeof submission.expires_at !== 'string'
  )
    return invalidReceipt()
  const deadline = Date.parse(submission.expires_at)
  if (!Number.isSafeInteger(deadline)) return invalidReceipt()
  const receipts = db
    .prepare(
      `SELECT receipt_id, command_id, result_json FROM runtime_lifecycle_receipts
     WHERE run_id = ? AND kind = 'wait.input' AND target_id = ? LIMIT 2`
    )
    .all(input.runId, submission.wait_id)
  const row = receipts[0]
  if (receipts.length !== 1 || row === undefined || typeof row.receipt_id !== 'string' || typeof row.command_id !== 'string') return invalidReceipt()
  const result = parseSecretInputReceipt(row.result_json, {
    operationId: input.operationId,
    inputRevision: input.inputRevision,
    waitId: submission.wait_id,
    submissionId: submission.id,
  })
  return result === undefined ? undefined : { ...result, deadline, waitId: submission.wait_id, commandId: row.command_id, receiptId: row.receipt_id }
}

export function assertSecretInputReceipts(db: DatabaseSync): void {
  const operations = db
    .prepare(
      `SELECT o.id, o.run_id, o.actor_id, o.tool_name, o.input_version, o.secret_fields, o.execution_args, o.args_digest,
       c.capability_revision, c.binding_revision, a.domain_id
     FROM runtime_operations o
     JOIN runtime_lifecycle_calls c ON c.run_id = o.run_id AND c.operation_id = o.id
     JOIN runtime_governance_run_admissions a ON a.run_id = o.run_id
     WHERE o.secret_fields IS NOT NULL`
    )
    .iterate()
  for (const row of operations) {
    const { id, run_id, actor_id, tool_name, input_version, secret_fields, execution_args, capability_revision, binding_revision, domain_id } = row
    if (
      typeof id !== 'string' ||
      typeof run_id !== 'string' ||
      typeof actor_id !== 'string' ||
      typeof tool_name !== 'string' ||
      typeof input_version !== 'number' ||
      typeof secret_fields !== 'string' ||
      typeof execution_args !== 'string' ||
      typeof capability_revision !== 'string' ||
      typeof binding_revision !== 'string' ||
      typeof domain_id !== 'string'
    )
      invalidReceipt()
    const paths: unknown = JSON.parse(secret_fields)
    const args: unknown = JSON.parse(execution_args)
    if (!validSecretInputPaths(paths) || !record(args) || JSON.stringify(args) !== execution_args || paths.some((path) => Object.hasOwn(args, path)))
      invalidReceipt()
    for (let revision = 2; revision <= input_version; revision++) {
      const receipt = readSecretInputReceipt(db, { runId: run_id, operationId: id, actorId: actor_id, inputRevision: revision })
      if (receipt === undefined) return invalidReceipt()
      if (
        revision === input_version &&
        row.args_digest !==
          secretInputDigest(
            {
              scope: { subjectId: actor_id, domainId: domain_id },
              runId: run_id,
              operationId: id,
              inputRevision: revision,
              paths,
              generation: receipt.generation,
              capabilityRevision: capability_revision,
              bindingRevision: binding_revision,
              action: tool_name,
              target: typeof args._target === 'string' ? args._target : '',
            },
            args
          )
      )
        invalidReceipt()
    }
  }
  if (
    db
      .prepare(
        `SELECT 1 FROM runtime_lifecycle_receipts rc
     LEFT JOIN runtime_waits w ON w.id = rc.target_id AND w.run_id = rc.run_id
     LEFT JOIN runtime_operations o ON o.id = w.operation_id AND o.run_id = w.run_id
     WHERE json_type(rc.result_json, '$.secretInput') IS NOT NULL AND (
       rc.kind <> 'wait.input' OR w.kind IS NOT 'input' OR w.status IS NOT 'submitted' OR o.secret_fields IS NULL
       OR w.input_version >= o.input_version
     ) LIMIT 1`
      )
      .get() !== undefined
  )
    invalidReceipt()
}
