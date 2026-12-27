import type { ClockPort, TrustedScope } from '@eosway/lodestar-control'

import type { ModelService } from '../model.js'
import { createControlledHttpEgress } from './http.js'

export interface ModelOutboundGrantBinding {
  readonly scope: TrustedScope
  readonly runId: string
  readonly attemptId: string
  readonly permissionRef: string
  readonly validUntil: number
}

export interface ModelOutboundOptions {
  readonly modelService: ModelService
  readonly baseUrl: string
  readonly clock: ClockPort
}

export interface ModelOutbound {
  readonly streamFor: (input: {
    readonly grant: ModelOutboundGrantBinding
    readonly target: string
    readonly requestDigest: string
  }) => ModelService['streamFn']
}

export function createModelOutbound(options: ModelOutboundOptions): ModelOutbound {
  const egress = createControlledHttpEgress({ baseUrl: options.baseUrl, clock: options.clock })
  return {
    streamFor(input) {
      let streamUsed = false
      const permission = {
        permissionRef: input.grant.permissionRef,
        scope: { subjectId: input.grant.scope.subjectId, domainId: input.grant.scope.domainId },
        purpose: 'model' as const,
        target: input.target,
        requestDigest: input.requestDigest,
        attemptId: input.grant.attemptId,
        validUntil: input.grant.validUntil,
      }
      const fetchImpl = egress.fetchFor({
        permission,
        request: { permission, payloadDigest: input.requestDigest, now: options.clock.now() },
        expectedTarget: input.target,
      })
      return (model, context, streamOptions) => {
        if (streamUsed) throw new Error('controlled model stream reused')
        streamUsed = true
        return options.modelService.streamFn(model, context, {
          ...(streamOptions ?? {}),
          fetch: fetchImpl,
          maxRetries: 0,
        } as never)
      }
    },
  }
}
