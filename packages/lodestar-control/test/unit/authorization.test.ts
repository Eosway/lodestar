import { describe, expect, it, vi } from 'vitest'

import { createLifecycleAuthorization, createResumeContextLedger, type AuthorityPort, type TrustedResourceRequest, type TrustedScope } from '../../src/index.js'

const scope: TrustedScope = { subjectId: 'subject_auth' as never, domainId: 'domain_auth' as never }
const runId = 'run_auth' as never

function ctx(current: () => boolean = () => true): TrustedResourceRequest {
  return { scope, authorizationRef: 'req-auth' as never, isCurrent: current }
}

function grantedAuthority(): AuthorityPort {
  return {
    async authorize(request) {
      return {
        outcome: 'granted',
        scope: request.scope,
        validUntil: request.now + 10_000,
        proofRef: 'proof-auth',
        fieldScope: request.fieldScope,
      }
    },
  }
}

function makeState(status: 'open' | 'resumed' = 'open') {
  const deadline = 20_000
  return {
    runId,
    conversationId: 'conv_auth',
    scope,
    status: 'running',
    checkpointRevision: 3,
    eventSequence: 2,
    openRound: {
      id: 'round_auth',
      revision: status === 'open' ? 1 : 2,
      status,
      deadline,
      firstBlockedAt: 1_000,
      nextStep: 'model.request',
      checkpointRevision: 3,
      blockId: `blk_${'a'.repeat(32)}`,
      ...(status === 'open' ? {} : { acceptedRevision: 2 }),
    },
    openWaits: [],
    calls: [],
  }
}

function baseDeps(
  options: {
    readonly state?: ReturnType<typeof makeState>
    readonly latest?: unknown
    readonly existing?: unknown
    readonly wake?: boolean
    readonly resumeResult?: unknown
  } = {}
) {
  const state = options.state ?? makeState('open')
  const ledger = createResumeContextLedger()
  const blockId = `blk_${'a'.repeat(32)}`
  const minted =
    options.state?.openRound.status === 'resumed' ? ledger.mint({ scope, runId, roundId: 'round_auth', requestRevision: 1, validUntil: 20_000 }) : undefined
  const lifecycle = {
    async readLifecycleRunState() {
      return { ok: true as const, value: state }
    },
    async readAuthorizationState() {
      return { ok: true as const, value: options.latest ?? null }
    },
    async readAuthorizationResumeReceipt() {
      return { ok: true as const, value: options.existing ?? null }
    },
    async resumeAuthorization(input: Record<string, unknown>) {
      return {
        ok: true as const,
        value: {
          acceptedRevision: input.acceptedRevision,
          deadline: 20_000,
          wakeScheduler: options.wake ?? true,
        },
      }
    },
  }
  const executionAuthority = {
    async authorizeRunExecution() {
      return {
        outcome: 'granted' as const,
        scope,
        runId,
        roundId: 'round_auth',
        requestRevision: 1,
        pendingStep: 'model.request',
        checkpointRevision: 3,
        proofRef: 'exec-proof',
        grantValidUntil: 15_000,
      }
    },
  }
  return {
    ledger,
    minted,
    blockId,
    authorization: createLifecycleAuthorization({
      clock: { now: () => 5_000 },
      authority: grantedAuthority(),
      authorization: { recordAuthorizationBlock: vi.fn(), resolveAuthorizationDeadline: vi.fn() } as never,
      lifecycle: lifecycle as never,
      ledger,
      executionAuthority: executionAuthority as never,
    }),
  }
}

describe('B1 authorization reauthorize replay facts', () => {
  it('accepts a fresh open round with replayed:false and preserves wakeScheduler', async () => {
    const deps = baseDeps({ wake: true })
    const blockId = deps.blockId
    const result = await deps.authorization.reauthorize(ctx(), {
      runId,
      blockId,
      requestRevision: 1,
      commandId: 'cmd-fresh',
    })
    expect(result).toMatchObject({ kind: 'accepted', wakeScheduler: true, replayed: false })
  })

  it('returns replayed:true with wakeScheduler:false for a matching replay receipt without reminting', async () => {
    const state = makeState('resumed')
    const probe = baseDeps({ state })
    const context = probe.minted!
    const blockId = probe.blockId
    const deps = baseDeps({
      state,
      latest: { id: 'round_auth', status: 'resumed', blockId, revision: 2, progress: { checkpointRevision: 4, eventSequence: 2 } },
      existing: {
        roundId: 'round_auth',
        acceptedRevision: 2,
        contextRef: context.contextRef,
        publicResume: { runId, blockId, requestRevision: 1 },
      },
    })
    // Keep the replay ledger entry aligned with the existing receipt.
    deps.ledger.mint({ scope, runId, roundId: 'round_auth', requestRevision: 1, validUntil: 20_000 })
    const mutableLedger = deps.ledger
    const entry = mutableLedger.list().at(-1)!
    const existing = {
      roundId: 'round_auth',
      acceptedRevision: 2,
      contextRef: entry.contextRef,
      publicResume: { runId, blockId, requestRevision: 1 },
    }
    const lifecycle = {
      async readLifecycleRunState() {
        return { ok: true as const, value: state }
      },
      async readAuthorizationState() {
        return {
          ok: true as const,
          value: { id: 'round_auth', status: 'resumed', blockId, revision: 2, progress: { checkpointRevision: 4, eventSequence: 2 } },
        }
      },
      async readAuthorizationResumeReceipt() {
        return { ok: true as const, value: existing }
      },
      async resumeAuthorization(input: Record<string, unknown>) {
        return { ok: true as const, value: { acceptedRevision: input.acceptedRevision, deadline: 20_000, wakeScheduler: true } }
      },
    }
    const replay = createLifecycleAuthorization({
      clock: { now: () => 5_000 },
      authority: grantedAuthority(),
      authorization: { recordAuthorizationBlock: vi.fn(), resolveAuthorizationDeadline: vi.fn() } as never,
      lifecycle: lifecycle as never,
      ledger: mutableLedger,
      executionAuthority: {
        async authorizeRunExecution() {
          return {
            outcome: 'granted' as const,
            scope,
            runId,
            roundId: 'round_auth',
            requestRevision: 1,
            pendingStep: 'model.request',
            checkpointRevision: 3,
            proofRef: 'exec-proof',
            grantValidUntil: 15_000,
          }
        },
      } as never,
    })
    const result = await replay.reauthorize(ctx(), { runId, blockId, requestRevision: 1, commandId: 'cmd-replay' })
    expect(result).toMatchObject({ kind: 'accepted', wakeScheduler: false, replayed: true })
  })

  it('stays fail-closed when the context is no longer current', async () => {
    const deps = baseDeps()
    await expect(
      deps.authorization.reauthorize(
        ctx(() => false),
        { runId, blockId: deps.blockId, requestRevision: 1, commandId: 'cmd-stale' }
      )
    ).resolves.toEqual({ kind: 'not-found', resource: 'run' })
  })
})
