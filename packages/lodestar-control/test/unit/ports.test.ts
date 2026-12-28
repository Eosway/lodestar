import { describe, expect, it } from 'vitest'

import type * as F from '../../src/facts.js'
import type { ControlPorts } from '../../src/index.js'
import type { CommittedContextQueryInput, ConversationPageQueryInput, RunEventWindowQueryInput, RunSnapshotQueryInput } from '../../src/persistence.js'
import type {
  AuthorityDecision,
  AuthorityPort,
  AuthorityRequest,
  BoundReadPort,
  BusinessReadPort,
  CapabilityResolutionResult,
  CapabilityResolver,
  ClockPort,
  ConfirmedWritePort,
  ExecutionInstancePort,
  HostAction,
  HostActionPort,
  ModelOutboundPort,
  NotificationPort,
  OutboundPermissionBinding,
  OutboundReceipt,
  RuntimeContinuationDecision,
  RuntimeExecutionOutcome,
  RuntimeExecutionPort,
} from '../../src/ports.js'

type ExpectedControlPortKeys =
  | 'admission'
  | 'scheduling'
  | 'interaction'
  | 'authorization'
  | 'operation'
  | 'progress'
  | 'queries'
  | 'authority'
  | 'capabilityResolver'
  | 'runtimeExecution'
  | 'modelOutbound'
  | 'businessRead'
  | 'confirmedWrite'
  | 'boundRead'
  | 'hostAction'
  | 'clock'
  | 'executionInstances'
  | 'notifications'

type MissingControlPortKeys = Exclude<ExpectedControlPortKeys, keyof ControlPorts>
type ExtraControlPortKeys = Exclude<keyof ControlPorts, ExpectedControlPortKeys>
type ControlPortKeysAreExact = MissingControlPortKeys extends never ? (ExtraControlPortKeys extends never ? true : false) : false
type HostWriteAction = Extract<HostAction, { readonly kind: 'write' }>
type HostWriteCarriesQualification = HostWriteAction extends { readonly qualification: F.WriteDispatchFact } ? true : false
type RuntimePortMethodsAreNeutral = keyof RuntimeExecutionPort extends 'startOrResume' | 'deliverContinuation' ? true : false

const scope: F.TrustedScope = { subjectId: 'subject-ports', domainId: 'domain-ports' }
const t0 = 2_000_000
const permission: OutboundPermissionBinding = {
  permissionRef: 'permission-1',
  scope,
  purpose: 'business-read',
  target: 'device-1',
  requestDigest: 'request-1',
  attemptId: 'attempt-1',
  validUntil: t0 + 1_000,
}
const dispatchQualification: F.WriteDispatchFact = {
  dispatchId: 'dispatch-1',
  operationId: 'operation-1',
  scope,
  runId: 'run-1',
  owner: { instanceId: 'instance-1', epoch: 1 },
  inputRevision: 1,
  capabilityRevision: 'rev-1',
  bindingRevision: 'binding-1',
  requestDigest: 'request-write-1',
  actualAction: 'device.add',
  actualTarget: 'device-1',
  approval: {
    confirmedBy: scope.subjectId,
    action: 'device.add',
    target: 'device-1',
    normalizedInputDigest: 'input-1',
    capabilityRevision: 'rev-1',
    bindingRevision: 'binding-1',
    semantics: 'confirmed-write',
    confirmedAt: t0,
    approvalDeadline: t0 + 1_000,
  },
  permissionRef: 'permission-write-1',
  consumedAt: t0,
  qualificationConsumed: true,
}

function receipt(requestDigest: F.ContentDigest, attemptId: F.AttemptId, at: F.EpochMillis): OutboundReceipt {
  return { requestDigest, attemptId, receivedAt: at, evidenceRef: 'evidence-1' }
}

describe('control external port shapes and contract doubles', () => {
  it('pins the host assembly aggregate and narrow shape invariants at type and runtime level', () => {
    const exact: ControlPortKeysAreExact = true
    const hostWrite: HostWriteCarriesQualification = true
    const neutralRuntime: RuntimePortMethodsAreNeutral = true
    expect(exact).toBe(true)
    expect(hostWrite).toBe(true)
    expect(neutralRuntime).toBe(true)
    const keys: readonly (keyof ControlPorts)[] = [
      'admission',
      'scheduling',
      'interaction',
      'authorization',
      'operation',
      'progress',
      'queries',
      'authority',
      'capabilityResolver',
      'runtimeExecution',
      'modelOutbound',
      'businessRead',
      'confirmedWrite',
      'boundRead',
      'hostAction',
      'clock',
      'executionInstances',
      'notifications',
    ]
    expect(keys).toHaveLength(18)
  })

  it('enforces explicit purpose, subject/domain, and target on query/authority shapes', () => {
    const historyQuery = {
      purpose: 'user-history',
      scope,
      conversationId: 'conv-1',
      afterSequence: 1,
      limit: 10,
    } satisfies ConversationPageQueryInput
    const contextQuery = {
      purpose: 'model-context',
      scope,
      runId: 'run-1',
      conversationId: 'conv-1',
    } satisfies CommittedContextQueryInput
    const eventQuery = {
      purpose: 'event-window',
      scope,
      runId: 'run-1',
      afterSequence: 2,
      limit: 20,
    } satisfies RunEventWindowQueryInput
    const snapshotQuery = {
      purpose: 'run-view',
      scope,
      runId: 'run-1',
    } satisfies RunSnapshotQueryInput
    const authorityRequest = {
      scope,
      purpose: 'verification',
      action: 'device.read',
      target: 'device-1',
      fieldScope: ['status'],
      now: t0,
    } satisfies AuthorityRequest
    expect(historyQuery.purpose).toBe('user-history')
    expect(contextQuery.purpose).toBe('model-context')
    expect(eventQuery.purpose).toBe('event-window')
    expect(snapshotQuery.purpose).toBe('run-view')
    expect(authorityRequest.purpose).toBe('verification')
  })

  it('keeps authority, capability, clock, instance, and notification doubles free of credentials and I/O', async () => {
    const calls: AuthorityRequest[] = []
    const authority: AuthorityPort = {
      async authorize(request): Promise<AuthorityDecision> {
        calls.push(request)
        if (request.purpose === 'host-write') return { outcome: 'denied', reason: 'write disabled' }
        if (request.purpose === 'tool') return { outcome: 'unverifiable', reason: 'authority unavailable' }
        return {
          outcome: 'granted',
          scope: request.scope,
          validUntil: request.now + 500,
          proofRef: 'proof-1',
          ...(request.fieldScope === undefined ? {} : { fieldScope: request.fieldScope }),
        }
      },
    }
    const granted = await authority.authorize({
      scope,
      purpose: 'read',
      action: 'device.read',
      target: 'device-1',
      now: t0,
    })
    expect(granted.outcome).toBe('granted')
    expect(calls).toHaveLength(1)
    expect(JSON.stringify(granted)).not.toContain('token')
    expect(JSON.stringify(granted)).not.toContain('Bearer')

    const resolver: CapabilityResolver = {
      async resolve(request): Promise<CapabilityResolutionResult> {
        if (request.mode === 'verification') return { outcome: 'incompatible', reason: 'rule mismatch' }
        if (request.mode === 'dispatch') return { outcome: 'missing' }
        return {
          outcome: 'resolved',
          value: {
            capabilityRef: request.capabilityRef,
            revision: request.capabilityRevision,
            preparableFields: ['deviceId'],
            confirmationRequired: true,
            requestMapping: {
              bindingRevision: 'binding-1',
              normalizedInputDigest: request.inputDigest,
            },
            evidenceRule: { kind: 'operation-result' },
          },
        }
      },
    }
    const prepared = await resolver.resolve({
      capsetRef: 'water-pump@0.2.0',
      capabilityRef: 'device.add',
      capabilityRevision: 'rev-1',
      mode: 'preparation',
      inputDigest: 'input-1',
    })
    expect(prepared.outcome).toBe('resolved')
    const incompatible = await resolver.resolve({
      capsetRef: 'water-pump@0.2.0',
      capabilityRef: 'device.add',
      capabilityRevision: 'rev-1',
      mode: 'verification',
      inputDigest: 'input-1',
    })
    expect(incompatible.outcome).toBe('incompatible')

    const clock: ClockPort = { now: () => t0 }
    expect(clock.now()).toBe(t0)
    const instances: ExecutionInstancePort = { isActive: async (instanceId) => instanceId === 'instance-1' }
    expect(await instances.isActive('instance-1')).toBe(true)
    expect(await instances.isActive('instance-2')).toBe(false)
    const notifications: F.CommittedEvent[] = []
    const notificationPort: NotificationPort = {
      async notifyCommitted(notification) {
        notifications.push({
          id: 'notification-1',
          scope: notification.scope,
          sequence: notification.eventSequence,
          kind: 'committed',
          committedAt: notification.committedAt,
          ...(notification.conversationId === undefined ? {} : { conversationId: notification.conversationId }),
          ...(notification.runId === undefined ? {} : { runId: notification.runId }),
        })
      },
    }
    await notificationPort.notifyCommitted({ scope, runId: 'run-1', eventSequence: 7, committedAt: t0 })
    expect(notifications).toHaveLength(1)
    expect(notifications[0]?.sequence).toBe(7)
  })

  it('keeps runtime handoff/continuation neutral and outbound ports bound to actual request facts', async () => {
    const continuations: RuntimeContinuationDecision[] = []
    const runtime: RuntimeExecutionPort = {
      async startOrResume(): Promise<RuntimeExecutionOutcome> {
        return {
          kind: 'turn-handoff',
          handoff: {
            batchId: 'batch-1',
            assistant: {
              messageId: 'assistant-1',
              toolCallIds: ['call-1'],
              contentDigest: 'digest-1',
              createdAt: t0,
            },
            results: [
              {
                toolCallId: 'call-1',
                operationId: 'operation-1',
                resultRef: 'result-1',
                conclusion: 'succeeded',
                committedAt: t0,
              },
            ],
            completion: 'tool-turn',
          },
        }
      },
      async deliverContinuation(decision) {
        continuations.push(decision)
      },
    }
    const handoff = await runtime.startOrResume({
      scope,
      runId: 'run-1',
      owner: dispatchQualification.owner,
      committedProgress: { checkpointRevision: 0, eventSequence: 0 },
      permissionRef: 'permission-1',
    })
    expect(handoff.kind).toBe('turn-handoff')
    await runtime.deliverContinuation({
      scope,
      runId: 'run-1',
      batchId: 'batch-1',
      receipt: {
        id: 'receipt-1',
        scope,
        commandId: 'commit-1',
        target: { runId: 'run-1' },
        requestDigest: 'digest-1',
        committedAt: t0,
      },
      continuation: 'continue',
    })
    expect(continuations).toHaveLength(1)
    expect(continuations[0]?.continuation).toBe('continue')

    const sent: string[] = []
    const model: ModelOutboundPort = {
      async send(request) {
        sent.push(`model:${request.permission.purpose}:${request.permission.requestDigest}`)
        return receipt(request.permission.requestDigest, request.permission.attemptId, request.now)
      },
    }
    const businessRead: BusinessReadPort = {
      async read(request) {
        sent.push(`read:${request.permission.target}`)
        return receipt(request.permission.requestDigest, request.permission.attemptId, request.now)
      },
    }
    const write: ConfirmedWritePort = {
      async dispatch(request) {
        sent.push(`write:${request.dispatchQualification.dispatchId}:${request.dispatchQualification.qualificationConsumed}`)
        return receipt(request.permission.requestDigest, request.permission.attemptId, request.now)
      },
    }
    const boundRead: BoundReadPort = {
      async readBound(request) {
        sent.push(`verify:${request.originalOperationId}:${request.readCapabilityRef}`)
        return receipt(request.permission.requestDigest, request.permission.attemptId, request.now)
      },
    }
    const hostAction: HostActionPort = {
      async perform(request) {
        sent.push(
          request.action.kind === 'write' ? `host-write:${request.action.qualification.dispatchId}` : `host-${request.action.kind}:${request.action.target}`
        )
        return receipt(request.permission.requestDigest, request.permission.attemptId, request.now)
      },
    }
    const baseRequest = { permission, payloadDigest: 'payload-1', now: t0 }
    expect((await model.send({ ...baseRequest })).requestDigest).toBe('request-1')
    expect((await businessRead.read({ ...baseRequest })).attemptId).toBe('attempt-1')
    expect((await write.dispatch({ ...baseRequest, permission: { ...permission, purpose: 'confirmed-write' }, dispatchQualification })).requestDigest).toBe(
      'request-1'
    )
    expect(
      (
        await boundRead.readBound({
          ...baseRequest,
          permission: { ...permission, purpose: 'bound-read' },
          originalOperationId: 'operation-1',
          readCapabilityRef: 'device.read',
        })
      ).requestDigest
    ).toBe('request-1')
    const navigation: HostAction = { kind: 'navigate', target: 'device-1' }
    const draft: HostAction = { kind: 'draft', target: 'device-1', draftDigest: 'draft-1' }
    const suggestion: HostAction = {
      kind: 'field-suggestion',
      target: 'device-1',
      field: 'status',
      valueDigest: 'value-1',
    }
    const hostWrite: HostAction = {
      kind: 'write',
      target: 'device-1',
      requestDigest: 'request-write-1',
      qualification: dispatchQualification,
    }
    await hostAction.perform({ permission: { ...permission, purpose: 'host-action' }, action: navigation, now: t0 })
    await hostAction.perform({ permission: { ...permission, purpose: 'host-action' }, action: draft, now: t0 })
    await hostAction.perform({ permission: { ...permission, purpose: 'host-action' }, action: suggestion, now: t0 })
    await hostAction.perform({ permission: { ...permission, purpose: 'host-action' }, action: hostWrite, now: t0 })
    expect(sent).toEqual([
      'model:business-read:request-1',
      'read:device-1',
      'write:dispatch-1:true',
      'verify:operation-1:device.read',
      'host-navigate:device-1',
      'host-draft:device-1',
      'host-field-suggestion:device-1',
      'host-write:dispatch-1',
    ])
  })
})

describe('B1 notification and binding port contract', () => {
  it('keeps notifyTerminal optional while exposing the typed binding port result union', async () => {
    const module = await import('../../src/index.js')
    const error = new module.ControlConfigurationError()
    expect(error.code).toBe('business_attempt_binding_port_required')
    const notification: import('../../src/ports.js').NotificationPort = { async notifyCommitted() {} }
    expect(notification.notifyTerminal).toBeUndefined()
    const release = () => {}
    const port: import('../../src/index.js').BusinessAttemptBindingPort = {
      async acquire(request) {
        return request.purpose === 'business-read'
          ? { kind: 'ready', handle: 'hnd-test' as never, release }
          : { kind: 'deferred', reason: 'credential-unavailable' }
      },
      release() {},
    }
    const ready = await port.acquire({
      scope,
      runId: 'run-1' as never,
      purpose: 'business-read',
      attemptId: 'attempt-1' as never,
    })
    expect(ready.kind).toBe('ready')
    if (ready.kind === 'ready') ready.release()
    expect(await port.acquire({ scope, runId: 'run-1' as never, purpose: 'confirmed-write', attemptId: 'attempt-2' as never })).toEqual({
      kind: 'deferred',
      reason: 'credential-unavailable',
    })
  })
})
