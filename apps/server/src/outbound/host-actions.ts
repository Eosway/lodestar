import type { ClockPort, HostAction, HostActionPort, OutboundPermissionBinding, OutboundReceipt, WriteDispatchFact } from '@eosway/lodestar-control'

import type { ControlledHttpEgress } from './http.js'
import { OutboundHttpError } from './http.js'

export interface HostActionOutboundOptions {
  readonly egress: ControlledHttpEgress
  readonly clock: ClockPort
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function sameScope(left: OutboundPermissionBinding['scope'], right: OutboundPermissionBinding['scope']): boolean {
  return left.subjectId === right.subjectId && left.domainId === right.domainId
}

function parseTarget(target: string): { readonly method: string; readonly path: string } {
  const match = /^([A-Z]+)\s+(\/\S*)$/.exec(target)
  if (match !== null) return { method: match[1]!, path: match[2]! }
  if (target.startsWith('/')) return { method: 'POST', path: target }
  throw new OutboundHttpError('target-mismatch', 'host action target must be METHOD /path')
}

function validateWrite(input: {
  readonly permission: OutboundPermissionBinding
  readonly action: Extract<HostAction, { readonly kind: 'write' }>
  readonly qualification: WriteDispatchFact
  readonly now: number
}): void {
  const { permission, action, qualification, now } = input
  if (permission.purpose !== 'host-action') throw new OutboundHttpError('purpose-mismatch', 'host action purpose mismatch')
  if (action.target !== permission.target || action.requestDigest !== permission.requestDigest) {
    throw new OutboundHttpError('target-mismatch', 'host action write binding mismatch')
  }
  if (qualification.qualificationConsumed !== true) throw new OutboundHttpError('invalid-permission', 'host action write qualification is not consumed')
  if (qualification.settled !== undefined) throw new OutboundHttpError('reuse', 'host action write already settled')
  if (!sameScope(permission.scope, qualification.scope)) throw new OutboundHttpError('invalid-permission', 'host action write scope mismatch')
  if (qualification.requestDigest !== action.requestDigest || permission.requestDigest !== qualification.requestDigest) {
    throw new OutboundHttpError('request-digest-mismatch', 'host action write digest mismatch')
  }
  if (qualification.actualTarget !== permission.target) throw new OutboundHttpError('target-mismatch', 'host action write target mismatch')
  if (!nonEmpty(qualification.dispatchId)) throw new OutboundHttpError('invalid-permission', 'host action dispatch id missing')
  if (permission.dispatchId !== qualification.dispatchId) throw new OutboundHttpError('invalid-permission', 'host action dispatch id mismatch')
  if (!nonEmpty(permission.permissionRef) || permission.permissionRef !== qualification.permissionRef) {
    throw new OutboundHttpError('invalid-permission', 'host action write permission mismatch')
  }
  if (!nonEmpty(qualification.runId) || !nonEmpty(qualification.operationId)) {
    throw new OutboundHttpError('invalid-permission', 'host action write operation context missing')
  }
  if (
    !Number.isSafeInteger(qualification.inputRevision) ||
    qualification.inputRevision < 1 ||
    !nonEmpty(qualification.capabilityRevision) ||
    !nonEmpty(qualification.bindingRevision)
  ) {
    throw new OutboundHttpError('invalid-permission', 'host action write revision context missing')
  }
  if (!nonEmpty(qualification.actualAction) || !nonEmpty(qualification.actualTarget)) {
    throw new OutboundHttpError('invalid-permission', 'host action write action missing')
  }
  const approval = qualification.approval
  if (
    permission.approval === undefined ||
    permission.approval.confirmedBy !== approval.confirmedBy ||
    permission.approval.action !== approval.action ||
    permission.approval.target !== approval.target ||
    permission.approval.normalizedInputDigest !== approval.normalizedInputDigest ||
    permission.approval.capabilityRevision !== approval.capabilityRevision ||
    permission.approval.bindingRevision !== approval.bindingRevision ||
    permission.approval.semantics !== approval.semantics ||
    permission.approval.confirmedAt !== approval.confirmedAt ||
    permission.approval.approvalDeadline !== approval.approvalDeadline ||
    permission.approval.waitId !== approval.waitId ||
    permission.approval.inputRevision !== approval.inputRevision
  ) {
    throw new OutboundHttpError('invalid-permission', 'host action approval mismatch')
  }
  if (
    approval.normalizedInputDigest !== qualification.requestDigest ||
    approval.target !== qualification.actualTarget ||
    approval.action !== qualification.actualAction ||
    approval.capabilityRevision !== qualification.capabilityRevision ||
    approval.bindingRevision !== qualification.bindingRevision
  ) {
    throw new OutboundHttpError('invalid-permission', 'host action approval binding mismatch')
  }
  if (!Number.isSafeInteger(permission.validUntil) || now >= permission.validUntil || now >= qualification.approval.approvalDeadline) {
    throw new OutboundHttpError('permission-expired', 'host action write permission expired')
  }
}

export function createHostActionOutbound(options: HostActionOutboundOptions): HostActionPort {
  const { egress, clock } = options
  return {
    async perform(request): Promise<OutboundReceipt> {
      const { permission, action, now } = request
      if (permission.purpose !== 'host-action') throw new OutboundHttpError('purpose-mismatch', 'host action purpose mismatch')
      if (!Number.isSafeInteger(permission.validUntil) || now >= permission.validUntil) {
        throw new OutboundHttpError('permission-expired', 'host action permission expired')
      }
      if (action.kind === 'navigate' || action.kind === 'draft' || action.kind === 'field-suggestion') {
        return {
          requestDigest: permission.requestDigest,
          attemptId: permission.attemptId,
          receivedAt: now,
          evidenceRef: `host:${action.kind}:${action.target}`,
        }
      }
      validateWrite({ permission, action, qualification: action.qualification, now })
      const target = parseTarget(action.target)
      const response = await egress.send({
        permission,
        request: { permission, payloadDigest: permission.requestDigest, now: clock.now() },
        expectedTarget: permission.target,
        http: { method: target.method, path: target.path, body: {} },
      })
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`host action write failed with HTTP ${response.status}`)
      }
      return {
        requestDigest: permission.requestDigest,
        attemptId: permission.attemptId,
        receivedAt: response.receivedAt,
        responseDigest: response.responseDigest,
        evidenceRef: response.evidenceRef,
      }
    },
  }
}
