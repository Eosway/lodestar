import { describe, expect, it } from 'vitest'
import type { AuthorityDecision, AuthorityRequest, AuthorityPort, ClockPort } from '../../src/ports.js'
import type {
  GovernedAccessPersistence,
  GovernedAdmissionPersistence,
  GovernedCreateConversationInput,
  GovernedAcceptRunInput,
  ReceiptRecord,
  ReceiptTarget,
} from '../../src/persistence.js'
import { createAdmission, type CreateConversationCommand, type RunAdmissionCommand } from '../../src/admission.js'
import type { TrustedResourceRequest } from '../../src/resource-access.js'

const scope = { subjectId: 'user-1', domainId: 'domain-1' }
const digest = (char: string) => char.repeat(64)

function fixture() {
  let now = 1000
  let revoked = false
  const calls: AuthorityRequest[] = []
  let decision: (request: AuthorityRequest) => AuthorityDecision = (request) => ({
    outcome: 'granted',
    scope: request.scope,
    validUntil: request.now + 60_000,
    proofRef: 'proof',
    fieldScope: request.fieldScope,
  })
  const authority: AuthorityPort = {
    async authorize(request) {
      calls.push(request)
      return decision(request)
    },
  }
  const clock: ClockPort = { now: () => now }
  const writes: string[] = []
  const receipts = new Map<string, ReceiptRecord>()
  let receiptTarget: ReceiptTarget | null = null
  let nextCreateWrite: 'committed' | 'receipt-exists' = 'committed'
  let nextAcceptWrite: 'committed' | 'receipt-exists' | 'archived' = 'committed'
  let titleAtCreate = 'Original title'
  const access: GovernedAccessPersistence = {
    async readResourceAccess(input) {
      writes.push(`access:${input.target.kind}`)
      return {
        ok: true,
        value: {
          scope: input.scope,
          admitted: true,
          kind: 'conversation',
          conversation: { id: 'conv-1', binding: { state: 'bound', scope: input.scope }, createdAt: 1, sequence: 0 },
        } as never,
      }
    },
    async findReceiptTarget() {
      writes.push('findReceipt')
      return { ok: true, value: receiptTarget }
    },
    async readReceipt(input) {
      writes.push('readReceipt')
      const value = receipts.get(`${input.kind}:${input.commandId}`)
      if (value === undefined) return { ok: false, failure: { kind: 'not-found', message: 'missing' } }
      return { ok: true, value }
    },
  }
  const admission: GovernedAdmissionPersistence = {
    async createConversation(input: GovernedCreateConversationInput) {
      writes.push('createConversation')
      if (nextCreateWrite === 'receipt-exists') return { ok: true, value: { kind: 'receipt-exists' } }
      return {
        ok: true,
        value: {
          kind: 'committed',
          value: {
            conversation: { id: 'conv-new', binding: { state: 'bound', scope: input.scope }, createdAt: input.now, sequence: 0 },
            receipt: {
              id: 'rcpt-1',
              scope: input.scope,
              commandId: input.commandId,
              target: { conversationId: 'conv-new' },
              requestDigest: input.requestDigest,
              committedAt: input.now,
            },
            event: { id: 'evt-1', scope: input.scope, conversationId: 'conv-new', sequence: 1, kind: 'conversation.created', committedAt: input.now },
            wakeScheduler: false,
          },
        },
      }
    },
    async acceptRun(input: GovernedAcceptRunInput) {
      writes.push(`acceptRun:${input.target.kind}`)
      if (nextAcceptWrite === 'receipt-exists') return { ok: true, value: { kind: 'receipt-exists' } }
      if (nextAcceptWrite === 'archived') return { ok: true, value: { kind: 'archived' } }
      return {
        ok: true,
        value: {
          kind: 'committed',
          value: {
            conversation: { id: 'conv-1', binding: { state: 'bound', scope: input.scope }, createdAt: 1, sequence: 1 },
            run: {
              id: 'run-1',
              conversationId: 'conv-1',
              scope: input.scope,
              state: 'accepted',
              admissionSequence: 1,
              checkpointRevision: 0,
              createdAt: input.now,
            },
            progress: { checkpointRevision: 0, eventSequence: 2 },
            receipt: {
              id: 'rcpt-run',
              scope: input.scope,
              commandId: input.commandId,
              target: { conversationId: 'conv-1', runId: 'run-1' },
              requestDigest: input.request.requestDigest,
              committedAt: input.now,
            },
            events: [],
            wakeScheduler: false,
          },
        },
      }
    },
  }
  const app = createAdmission({ authority, clock, access, admission })
  const ctx: TrustedResourceRequest = { scope, authorizationRef: 'auth-ref', isCurrent: () => !revoked }
  return {
    app,
    ctx,
    calls,
    writes,
    receipts,
    setDecision: (fn: typeof decision) => {
      decision = fn
    },
    setReceiptTarget: (target: ReceiptTarget | null) => {
      receiptTarget = target
    },
    setNextAcceptWrite: (value: typeof nextAcceptWrite) => {
      nextAcceptWrite = value
    },
    setNextCreateWrite: (value: typeof nextCreateWrite) => {
      nextCreateWrite = value
    },
    advance: (ms: number) => {
      now += ms
    },
    revoke: () => {
      revoked = true
    },
    setTitle: (value: string) => {
      titleAtCreate = value
    },
    getTitle: () => titleAtCreate,
  }
}

const createCommand: CreateConversationCommand = { commandId: 'cmd-1', title: 'Hello', requestDigest: digest('a'), now: 1000 }
const runCommand = (target: RunAdmissionCommand['target']): RunAdmissionCommand => ({
  commandId: 'cmd-r',
  target,
  text: 'hi',
  requestDigest: digest('b'),
  now: 1000,
})

describe('P02-20 control admission', () => {
  it('creates explicitly with command proof before receipt lookup and write', async () => {
    const f = fixture()
    const result = await f.app.createConversation(f.ctx, createCommand)
    expect(result.kind).toBe('ok')
    expect(f.writes).toEqual(['findReceipt', 'createConversation'])
    expect(f.calls[0]).toMatchObject({ purpose: 'read', action: 'conversation.create', target: '/conversations/new' })
    expect(f.calls[0]?.fieldScope).toEqual(expect.arrayContaining(['command.title', 'reply.conversationId', 'reply.title', 'reply.createdAt']))
  })

  it('replays create with independent current replay proof, immutable title/time and digest comparison', async () => {
    const f = fixture()
    f.setReceiptTarget({ kind: 'conversation.create', conversationId: 'conv-orig' })
    f.receipts.set('conversation.create:cmd-1', {
      target: { kind: 'conversation.create', conversationId: 'conv-orig' },
      receipt: { id: 'rcpt-orig', scope, commandId: 'cmd-1', target: { conversationId: 'conv-orig' }, requestDigest: digest('a'), committedAt: 900 },
      title: 'Original title',
      createdAt: 900,
    })
    const result = await f.app.createConversation(f.ctx, createCommand)
    expect(result.kind).toBe('ok')
    if (result.kind === 'ok') {
      expect(result.value.kind).toBe('replayed')
      expect(result.value.receipt).toEqual({ conversationId: 'conv-orig', title: 'Original title', createdAt: 900 })
    }
    expect(f.calls.map((c) => c.action)).toEqual(['conversation.create', 'conversation.create.replay'])
    expect(f.writes).toEqual(['findReceipt', 'readReceipt'])
    const conflict = await f.app.createConversation(f.ctx, { ...createCommand, requestDigest: digest('f') })
    expect(conflict).toEqual({ kind: 'idempotency-conflict' })
  })

  it('rejects implicit accept when conversation.create command.title proof is missing or second proof fails with zero write', async () => {
    const f = fixture()
    let index = 0
    f.setDecision((request) => {
      index += 1
      if (index === 2) return { outcome: 'granted', scope: request.scope, validUntil: request.now + 10, proofRef: 'p', fieldScope: ['wrong'] }
      return { outcome: 'granted', scope: request.scope, validUntil: request.now + 10, proofRef: 'p', fieldScope: request.fieldScope }
    })
    const result = await f.app.acceptRun(f.ctx, runCommand({ kind: 'new-conversation', title: 'Implicit' }))
    expect(result.kind).toBe('not-found')
    expect(f.writes).not.toContain('acceptRun:new-conversation')
    expect(f.calls[1]).toMatchObject({ action: 'conversation.create', target: '/conversations/new', fieldScope: ['command.title'] })
  })

  it('checks first proof still valid after second proof await', async () => {
    const f = fixture()
    let index = 0
    f.setDecision((request) => {
      index += 1
      if (index === 2) f.advance(100)
      return {
        outcome: 'granted',
        scope: request.scope,
        validUntil: index === 1 ? request.now + 1 : request.now + 100,
        proofRef: 'p',
        fieldScope: request.fieldScope,
      }
    })
    const originalAuthorize = f.calls
    void originalAuthorize
    const result = await f.app.acceptRun(f.ctx, runCommand({ kind: 'new-conversation', title: 'Implicit' }))
    expect(result.kind).toBe('not-found')
    expect(f.writes).not.toContain('acceptRun:new-conversation')
  })

  it('accepts existing conversation with required route run.accept proof and maps archived', async () => {
    const f = fixture()
    const ok = await f.app.acceptRun(f.ctx, runCommand({ kind: 'existing-conversation', conversationId: 'conv-1' }))
    expect(ok.kind).toBe('ok')
    expect(f.calls[0]).toMatchObject({ action: 'run.accept', target: '/conversations/conv-1/runs' })
    const archived = fixture()
    archived.setNextAcceptWrite('archived')
    expect((await archived.app.acceptRun(archived.ctx, runCommand({ kind: 'existing-conversation', conversationId: 'conv-1' }))).kind).toBe('archived')
  })

  it('replays Run after independently re-authorizing original conversation and original Run', async () => {
    const f = fixture()
    f.setReceiptTarget({ kind: 'run.accept', conversationId: 'conv-orig', runId: 'run-orig' })
    f.receipts.set('run.accept:cmd-r', {
      target: { kind: 'run.accept', conversationId: 'conv-orig', runId: 'run-orig' },
      receipt: {
        id: 'rcpt-r',
        scope,
        commandId: 'cmd-r',
        target: { conversationId: 'conv-orig', runId: 'run-orig' },
        requestDigest: digest('b'),
        committedAt: 900,
      },
    })
    const result = await f.app.acceptRun(f.ctx, runCommand({ kind: 'existing-conversation', conversationId: 'conv-1' }))
    expect(result.kind).toBe('ok')
    if (result.kind === 'ok') {
      expect(result.value.kind).toBe('replayed')
      expect(result.value.receipt).toEqual({ runId: 'run-orig', conversationId: 'conv-orig' })
    }
    expect(f.calls.map((c) => c.action)).toEqual(['run.accept', 'run.accept.replay.conversation', 'run.accept.replay.run'])
    expect(f.calls[1]?.target).toBe('/conversations/conv-orig')
    expect(f.calls[2]?.target).toBe('/runs/run-orig')
    expect(f.calls[2]?.fieldScope).toEqual(['reply.runId', 'reply.conversationId', 'reply.replayed'])
  })

  it('rejects expired or revoked replay proofs before returning receipt or writing', async () => {
    const f = fixture()
    f.setReceiptTarget({ kind: 'run.accept', conversationId: 'conv-orig', runId: 'run-orig' })
    f.receipts.set('run.accept:cmd-r', {
      target: { kind: 'run.accept', conversationId: 'conv-orig', runId: 'run-orig' },
      receipt: {
        id: 'rcpt-r',
        scope,
        commandId: 'cmd-r',
        target: { conversationId: 'conv-orig', runId: 'run-orig' },
        requestDigest: digest('b'),
        committedAt: 900,
      },
    })
    let index = 0
    f.setDecision((request) => {
      index += 1
      return {
        outcome: 'granted',
        scope: request.scope,
        validUntil: index === 2 ? request.now : request.now + 100,
        proofRef: 'p',
        fieldScope: request.fieldScope,
      }
    })
    expect((await f.app.acceptRun(f.ctx, runCommand({ kind: 'existing-conversation', conversationId: 'conv-1' }))).kind).toBe('not-found')
    expect(f.writes).toEqual(['access:conversation', 'findReceipt'])
    const revoked = fixture()
    revoked.revoke()
    expect((await revoked.app.createConversation(revoked.ctx, createCommand)).kind).toBe('not-found')
    expect(revoked.calls).toEqual([])
    expect(revoked.writes).toEqual([])
  })

  it('checks existing Run target ownership for existing-target precheck without writes', async () => {
    const f = fixture()
    expect((await f.app.inspectExistingRunTarget(f.ctx, 'conv-1')).kind).toBe('ok')
    expect(f.writes).toEqual(['access:conversation'])
    expect(f.calls[0]).toMatchObject({
      action: 'run.accept',
      target: '/conversations/conv-1/runs',
      fieldScope: ['command.input', 'command.routes', 'command.conversationId', 'reply.runId', 'reply.conversationId', 'reply.replayed'],
    })
    expect((await f.app.checkRunAdmission(f.ctx, runCommand({ kind: 'existing-conversation', conversationId: 'conv-1' }))).kind).toBe('ok')
  })

  it('B1 admission facts keep wakeScheduler false for committed and replayed runs', async () => {
    const committed = fixture()
    const first = await committed.app.acceptRun(committed.ctx, runCommand({ kind: 'existing-conversation', conversationId: 'conv-1' }))
    expect(first.kind).toBe('ok')
    if (first.kind === 'ok') {
      expect(first.value.kind).toBe('committed')
      expect(first.value.wakeScheduler).toBe(false)
    }
    const replayed = fixture()
    replayed.setReceiptTarget({ kind: 'run.accept', conversationId: 'conv-orig', runId: 'run-orig' })
    replayed.receipts.set('run.accept:cmd-r', {
      target: { kind: 'run.accept', conversationId: 'conv-orig', runId: 'run-orig' },
      receipt: {
        id: 'rcpt-r',
        scope,
        commandId: 'cmd-r',
        target: { conversationId: 'conv-orig', runId: 'run-orig' },
        requestDigest: digest('b'),
        committedAt: 900,
      },
    })
    const result = await replayed.app.acceptRun(replayed.ctx, runCommand({ kind: 'existing-conversation', conversationId: 'conv-1' }))
    expect(result.kind).toBe('ok')
    if (result.kind === 'ok') {
      expect(result.value.kind).toBe('replayed')
      expect(result.value.wakeScheduler).toBe(false)
    }
  })
})
