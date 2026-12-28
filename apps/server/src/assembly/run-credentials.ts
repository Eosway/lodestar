import { createHash, randomUUID } from 'node:crypto'

import type {
  BusinessAttemptBindingDiscard,
  BusinessAttemptBindingHandle,
  BusinessAttemptBindingPort,
  BusinessAttemptBindingRequest,
  BusinessAttemptBindingResult,
  RunId,
  TrustedScope,
} from '@eosway/lodestar-control'

type BindingPurpose = BusinessAttemptBindingRequest['purpose']

interface CredentialStage {
  readonly id: string
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly authorization: string
  accepted: boolean
  discarded: boolean
}

interface CurrentBinding {
  readonly token: string
  readonly fingerprint: string
  readonly generation: number
  readonly acceptedSeq: number
  readonly requestId: string
}

interface AttemptSnapshot {
  readonly key: string
  readonly scopeKey: string
  readonly runKey: string
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly purpose: BindingPurpose
  readonly attemptId: string
  readonly dispatchId?: string
  readonly operationId?: string
  readonly token: string
  readonly fingerprint: string
  readonly generation: number
  readonly acceptedSeq: number
  readonly requestId: string
  released: boolean
  hadHandle: boolean
}

interface ActiveHandleRecord {
  readonly handle: BusinessAttemptBindingHandle
  readonly snapshotKey: string
  readonly runKey: string
  readonly purpose: BindingPurpose
  readonly attemptId: string
  readonly dispatchId?: string
}

interface SuppressionRecord {
  readonly key: string
  readonly scopeKey: string
  readonly scope: TrustedScope
  readonly runKey: string
  readonly runId: RunId
  readonly purpose?: BindingPurpose
  readonly dispatchId?: string
  readonly attemptId?: string
  readonly generation?: number
  readonly fingerprint: string
  readonly reason?: string
}

interface HandleIdentity {
  readonly snapshotKey: string
  readonly scopeKey: string
  readonly runKey: string
  readonly purpose: BindingPurpose
  readonly attemptId: string
  readonly dispatchId?: string
  readonly generation: number
  readonly fingerprint: string
}

interface TerminalVerifyGrant {
  readonly key: string
  readonly scopeKey: string
  readonly runKey: string
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly dispatchId: string
  readonly token: string
  readonly fingerprint: string
  readonly generation: number
  readonly acceptedSeq: number
  readonly requestId: string
}

export interface HeldVerificationCleanupReference {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly dispatchId: string
  readonly kind: 'terminal-grant' | 'snapshot' | 'suppression'
  readonly attemptId?: string
  readonly generation: number
  readonly fingerprint: string
}

export interface RunCredentialBindingsOptions {
  readonly clock?: { now(): number }
  readonly logger?: {
    warn(fields: Record<string, unknown>, message: string): void
  }
}

export interface RunCredentialRejectionInput {
  readonly scope: TrustedScope
  readonly runId: RunId
  readonly purpose?: BindingPurpose
  readonly attemptId?: string
  readonly dispatchId?: string
  readonly authorization?: string
  readonly token?: string
  readonly reason?: string
}

export class RunCredentialBindings implements BusinessAttemptBindingPort {
  readonly #logger?: RunCredentialBindingsOptions['logger']
  readonly #stages = new Map<string, CredentialStage>()
  readonly #currents = new Map<string, CurrentBinding>()
  readonly #snapshots = new Map<string, AttemptSnapshot>()
  readonly #snapshotByAttempt = new Map<string, AttemptSnapshot>()
  readonly #handles = new Map<BusinessAttemptBindingHandle, ActiveHandleRecord>()
  readonly #handleIdentities = new Map<BusinessAttemptBindingHandle, HandleIdentity>()
  readonly #suppressions = new Map<string, SuppressionRecord>()
  readonly #terminalVerifies = new Map<string, TerminalVerifyGrant>()
  readonly #retiredDispatches = new Set<string>()
  #generation = 0
  #acceptedSeq = 0
  #closed = false

  constructor(options: RunCredentialBindingsOptions = {}) {
    this.#logger = options.logger
  }

  #scopeKey(scope: TrustedScope): string {
    return `${scope.subjectId}\u0000${scope.domainId}`
  }

  #runKey(scope: TrustedScope, runId: RunId | string): string {
    return `${this.#scopeKey(scope)}\u0000${runId}`
  }

  #snapshotKey(scope: TrustedScope, runId: RunId | string, purpose: BindingPurpose, attemptId: string): string {
    return `${this.#runKey(scope, runId)}\u0000${purpose}\u0000${attemptId}`
  }

  #terminalKey(runKey: string, dispatchId: string): string {
    return `${runKey}\u0000${dispatchId}`
  }

  #fingerprint(authorization: string): string {
    return createHash('sha256').update(authorization, 'utf8').digest('hex')
  }

  #validAuthorization(authorization: unknown): authorization is string {
    return typeof authorization === 'string' && authorization.trim().length > 0
  }

  stage(scope: TrustedScope, runId: RunId, authorization: string): CredentialStage | undefined {
    if (this.#closed || !this.#validAuthorization(authorization)) return undefined
    const id = `stage_${randomUUID()}`
    const record: CredentialStage = {
      id,
      scope: { subjectId: scope.subjectId, domainId: scope.domainId },
      runId,
      authorization,
      accepted: false,
      discarded: false,
    }
    this.#stages.set(id, record)
    return record
  }

  createStage(scope: TrustedScope, runId: RunId, authorization: string): CredentialStage | undefined {
    return this.stage(scope, runId, authorization)
  }

  accept(stage: CredentialStage | string | undefined): boolean {
    if (this.#closed || stage === undefined) return false
    const record = typeof stage === 'string' ? this.#stages.get(stage) : this.#stages.get(stage.id)
    if (record === undefined || record.discarded) return false
    if (record.accepted) return true
    record.accepted = true
    this.#generation += 1
    this.#acceptedSeq += 1
    this.#currents.set(this.#runKey(record.scope, record.runId), {
      token: record.authorization,
      fingerprint: this.#fingerprint(record.authorization),
      generation: this.#generation,
      acceptedSeq: this.#acceptedSeq,
      requestId: record.id,
    })
    return true
  }

  acceptStage(stage: CredentialStage | string | undefined): boolean {
    return this.accept(stage)
  }

  discard(stage: CredentialStage | string | undefined): void {
    if (stage === undefined) return
    const id = typeof stage === 'string' ? stage : stage.id
    const record = this.#stages.get(id)
    if (record !== undefined) {
      record.discarded = true
      this.#stages.delete(id)
    }
  }

  discardStage(stage: CredentialStage | string | undefined): void {
    this.discard(stage)
  }

  bind(scope: TrustedScope, runId: RunId, authorization: string): void {
    if (this.#closed || !this.#validAuthorization(authorization)) return
    const record = this.stage(scope, runId, authorization)
    if (record !== undefined) this.accept(record)
  }

  async withCredential<T>(scope: TrustedScope, runId: RunId, authorization: string, fn: () => Promise<T> | T): Promise<T> {
    const record = this.stage(scope, runId, authorization)
    try {
      const result = await fn()
      if (record !== undefined) this.accept(record)
      return result
    } catch (error) {
      this.discard(record)
      throw error
    }
  }

  #suppressionKey(scopeKey: string, runKey: string, purpose: BindingPurpose | undefined, dispatchId: string | undefined, fingerprint: string): string {
    const target = dispatchId === undefined ? 'no-dispatch' : `dispatch:${dispatchId}`
    return `${scopeKey}\u0000${runKey}\u0000${purpose ?? 'any'}\u0000${target}\u0000${fingerprint}`
  }

  #isSuppressed(input: {
    readonly scopeKey: string
    readonly runKey: string
    readonly dispatchId?: string
    readonly fingerprint: string
    readonly purpose?: BindingPurpose
  }): boolean {
    if (input.dispatchId !== undefined) {
      for (const record of this.#suppressions.values()) {
        if (
          record.runKey === input.runKey &&
          record.dispatchId === input.dispatchId &&
          record.fingerprint === input.fingerprint &&
          (record.purpose === undefined || input.purpose === undefined || record.purpose === input.purpose)
        ) {
          return true
        }
      }
      return false
    }
    for (const record of this.#suppressions.values()) {
      if (record.runKey === input.runKey && record.fingerprint === input.fingerprint) return true
    }
    return false
  }

  resolve(
    inputOrScope:
      | {
          readonly scope: TrustedScope
          readonly runId: RunId | string
          readonly purpose?: BindingPurpose
          readonly attemptId: string
          readonly dispatchId?: string
          readonly operationId?: string
        }
      | TrustedScope,
    runId?: string,
    attemptId?: string,
    purpose?: BindingPurpose,
    dispatchId?: string
  ): string | undefined {
    if (this.#closed) return undefined
    const input =
      typeof inputOrScope === 'object' && 'scope' in inputOrScope
        ? inputOrScope
        : {
            scope: inputOrScope as TrustedScope,
            runId: runId ?? '',
            attemptId: attemptId ?? '',
            ...(purpose === undefined ? {} : { purpose }),
            ...(dispatchId === undefined ? {} : { dispatchId }),
          }
    if (!this.#validAuthorization(input.attemptId)) return undefined
    const selectedPurpose: BindingPurpose = input.purpose ?? 'business-read'
    const scopeKey = this.#scopeKey(input.scope)
    const runKey = this.#runKey(input.scope, input.runId)
    if (selectedPurpose === 'bound-read' && input.dispatchId !== undefined && this.#retiredDispatches.has(this.#terminalKey(runKey, input.dispatchId))) {
      return undefined
    }
    const key = this.#snapshotKey(input.scope, input.runId, selectedPurpose, input.attemptId)
    let snapshot = this.#snapshots.get(key)
    if (snapshot !== undefined) {
      if (snapshot.released) return undefined
      if (
        this.#isSuppressed({
          scopeKey,
          runKey,
          fingerprint: snapshot.fingerprint,
          ...(snapshot.dispatchId === undefined ? {} : { dispatchId: snapshot.dispatchId }),
          purpose: selectedPurpose,
        })
      ) {
        return undefined
      }
      return snapshot.token
    }
    let source:
      | {
          readonly token: string
          readonly fingerprint: string
          readonly generation: number
          readonly acceptedSeq: number
          readonly requestId: string
        }
      | undefined = this.#currents.get(runKey)
    if (source === undefined && selectedPurpose === 'bound-read' && input.dispatchId !== undefined) {
      source = this.#terminalVerifies.get(this.#terminalKey(runKey, input.dispatchId))
    }
    if (source === undefined) return undefined
    if (
      this.#isSuppressed({
        scopeKey,
        runKey,
        fingerprint: source.fingerprint,
        ...(input.dispatchId === undefined ? {} : { dispatchId: input.dispatchId }),
        purpose: selectedPurpose,
      })
    ) {
      return undefined
    }
    snapshot = {
      key,
      scopeKey,
      runKey,
      scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
      runId: input.runId as RunId,
      purpose: selectedPurpose,
      attemptId: input.attemptId,
      ...(input.dispatchId === undefined ? {} : { dispatchId: input.dispatchId }),
      ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      token: source.token,
      fingerprint: source.fingerprint,
      generation: source.generation,
      acceptedSeq: source.acceptedSeq,
      requestId: source.requestId,
      released: false,
      hadHandle: false,
    }
    this.#snapshots.set(key, snapshot)
    this.#snapshotByAttempt.set(`${runKey}\u0000${selectedPurpose}\u0000${input.attemptId}\u0000${input.dispatchId ?? ''}`, snapshot)
    return snapshot.token
  }

  async acquire(request: BusinessAttemptBindingRequest): Promise<BusinessAttemptBindingResult> {
    if (this.#closed) return { kind: 'deferred', reason: 'credential-unavailable' }
    if (
      typeof request !== 'object' ||
      request === null ||
      !this.#validAuthorization(request.runId) ||
      !this.#validAuthorization(request.attemptId) ||
      (request.purpose !== 'business-read' && request.purpose !== 'confirmed-write' && request.purpose !== 'bound-read')
    ) {
      return { kind: 'deferred', reason: 'credential-unavailable' }
    }
    const scopeKey = this.#scopeKey(request.scope)
    const runKey = this.#runKey(request.scope, request.runId)
    if (request.purpose === 'bound-read' && request.dispatchId !== undefined && this.#retiredDispatches.has(this.#terminalKey(runKey, request.dispatchId))) {
      return { kind: 'deferred', reason: 'credential-unavailable' }
    }
    const key = this.#snapshotKey(request.scope, request.runId, request.purpose, request.attemptId)
    let snapshot = this.#snapshots.get(key)
    if (snapshot !== undefined) {
      if (snapshot.released) return { kind: 'deferred', reason: 'credential-unavailable' }
      if (
        this.#isSuppressed({
          scopeKey,
          runKey,
          fingerprint: snapshot.fingerprint,
          ...(request.dispatchId === undefined ? {} : { dispatchId: request.dispatchId }),
          purpose: request.purpose,
        })
      ) {
        return { kind: 'deferred', reason: 'credential-unavailable' }
      }
    } else {
      let source:
        | {
            readonly token: string
            readonly fingerprint: string
            readonly generation: number
            readonly acceptedSeq: number
            readonly requestId: string
          }
        | undefined = this.#currents.get(runKey)
      if (source === undefined && request.purpose === 'bound-read' && request.dispatchId !== undefined) {
        source = this.#terminalVerifies.get(this.#terminalKey(runKey, request.dispatchId))
      }
      if (source === undefined) return { kind: 'deferred', reason: 'credential-unavailable' }
      if (
        this.#isSuppressed({
          scopeKey,
          runKey,
          fingerprint: source.fingerprint,
          ...(request.dispatchId === undefined ? {} : { dispatchId: request.dispatchId }),
          purpose: request.purpose,
        })
      ) {
        return { kind: 'deferred', reason: 'credential-unavailable' }
      }
      snapshot = {
        key,
        scopeKey,
        runKey,
        scope: { subjectId: request.scope.subjectId, domainId: request.scope.domainId },
        runId: request.runId,
        purpose: request.purpose,
        attemptId: request.attemptId,
        ...(request.dispatchId === undefined ? {} : { dispatchId: request.dispatchId }),
        ...(request.operationId === undefined ? {} : { operationId: request.operationId }),
        token: source.token,
        fingerprint: source.fingerprint,
        generation: source.generation,
        acceptedSeq: source.acceptedSeq,
        requestId: source.requestId,
        released: false,
        hadHandle: false,
      }
      this.#snapshots.set(key, snapshot)
      this.#snapshotByAttempt.set(`${runKey}\u0000${request.purpose}\u0000${request.attemptId}\u0000${request.dispatchId ?? ''}`, snapshot)
    }
    const handle = `bnd_${randomUUID()}` as BusinessAttemptBindingHandle
    this.#handles.set(handle, {
      handle,
      snapshotKey: key,
      runKey,
      purpose: request.purpose,
      attemptId: request.attemptId,
      ...(request.dispatchId === undefined ? {} : { dispatchId: request.dispatchId }),
    })
    this.#handleIdentities.set(handle, {
      snapshotKey: key,
      scopeKey,
      runKey,
      purpose: request.purpose,
      attemptId: request.attemptId,
      ...(request.dispatchId === undefined ? {} : { dispatchId: request.dispatchId }),
      generation: snapshot.generation,
      fingerprint: snapshot.fingerprint,
    })
    snapshot.hadHandle = true
    let released = false
    return {
      kind: 'ready',
      handle,
      release: () => {
        if (released) return
        released = true
        this.release(handle)
      },
    }
  }

  release(handle: BusinessAttemptBindingHandle): void {
    const record = this.#handles.get(handle)
    if (record === undefined) return
    this.#handles.delete(handle)
    const snapshot = this.#snapshots.get(record.snapshotKey)
    if (snapshot === undefined) return
    let remaining = 0
    for (const active of this.#handles.values()) {
      if (active.snapshotKey === record.snapshotKey) remaining += 1
    }
    if (remaining === 0 && snapshot.hadHandle) {
      if (snapshot.released) this.#removeSnapshot(record.snapshotKey)
      else snapshot.released = true
    }
  }

  releaseAll(): number {
    let count = 0
    for (const handle of [...this.#handles.keys()]) {
      const before = this.#handles.size
      this.release(handle)
      if (this.#handles.size < before) count += 1
    }
    return count
  }

  #removeSnapshot(snapshotKey: string): void {
    this.#snapshots.delete(snapshotKey)
    for (const [key, snapshot] of this.#snapshotByAttempt) {
      if (snapshot.key === snapshotKey) this.#snapshotByAttempt.delete(key)
    }
    for (const [handle, identity] of this.#handleIdentities) {
      if (identity.snapshotKey === snapshotKey && !this.#handles.has(handle)) this.#handleIdentities.delete(handle)
    }
  }

  #retireSnapshotIfPresent(snapshotKey: string): void {
    const snapshot = this.#snapshots.get(snapshotKey)
    if (snapshot === undefined) return
    snapshot.released = true
    const active = [...this.#handles.values()].some((handle) => handle.snapshotKey === snapshotKey)
    if (!active) this.#removeSnapshot(snapshotKey)
  }

  #retireDispatch(
    scope: TrustedScope,
    runId: RunId,
    dispatchId?: string,
    filter?:
      | {
          readonly kind: 'reference-set'
          readonly references: readonly HeldVerificationCleanupReference[]
        }
      | {
          readonly kind: 'identity'
          readonly attemptId?: string
          readonly generation?: number
          readonly fingerprint?: string
        }
  ): boolean {
    const runKey = this.#runKey(scope, runId)
    const current = this.#currents.get(runKey)
    const protectGeneration = filter === undefined && current !== undefined ? current.generation : undefined
    const referenceMatches = (
      kind: HeldVerificationCleanupReference['kind'],
      entry: { readonly generation?: number; readonly fingerprint?: string; readonly attemptId?: string; readonly dispatchId?: string }
    ): boolean => {
      if (filter === undefined) return true
      if (filter.kind === 'identity') {
        if (filter.generation !== undefined) {
          return entry.generation !== undefined && entry.generation <= filter.generation
        }
        if (filter.fingerprint !== undefined && entry.fingerprint !== filter.fingerprint) return false
        if (filter.attemptId !== undefined && entry.attemptId !== undefined && entry.attemptId !== filter.attemptId) return false
        return true
      }
      return filter.references.some((reference) => {
        if (reference.kind !== kind) return false
        if (reference.generation !== entry.generation) return false
        if (reference.fingerprint !== entry.fingerprint) return false
        if (reference.attemptId !== undefined && entry.attemptId !== undefined && reference.attemptId !== entry.attemptId) return false
        return true
      })
    }
    let changed = false
    for (const [key, grant] of [...this.#terminalVerifies]) {
      if (grant.runKey !== runKey) continue
      if (dispatchId !== undefined && grant.dispatchId !== dispatchId) continue
      if (!referenceMatches('terminal-grant', { generation: grant.generation, fingerprint: grant.fingerprint })) continue
      if (protectGeneration !== undefined && grant.generation >= protectGeneration) continue
      this.#terminalVerifies.delete(key)
      changed = true
    }
    for (const [key, suppression] of [...this.#suppressions]) {
      if (suppression.runKey !== runKey) continue
      if (dispatchId !== undefined) {
        if (suppression.dispatchId !== dispatchId) continue
      } else if (suppression.purpose !== 'bound-read') continue
      if (!referenceMatches('suppression', suppression)) continue
      if (protectGeneration !== undefined && suppression.generation !== undefined && suppression.generation >= protectGeneration) continue
      this.#suppressions.delete(key)
      changed = true
    }
    for (const [key, snapshot] of [...this.#snapshots]) {
      if (snapshot.runKey !== runKey || snapshot.purpose !== 'bound-read') continue
      if (dispatchId !== undefined && snapshot.dispatchId !== dispatchId) continue
      if (!referenceMatches('snapshot', snapshot)) continue
      if (protectGeneration !== undefined && snapshot.generation >= protectGeneration) continue
      this.#retireSnapshotIfPresent(key)
      changed = true
    }
    if (dispatchId !== undefined) {
      this.#retiredDispatches.add(this.#terminalKey(runKey, dispatchId))
    }
    return changed
  }

  #discardAttempt(scope: TrustedScope, runId: RunId, dispatchId: string, target: BusinessAttemptBindingDiscard): void {
    const runKey = this.#runKey(scope, runId)
    let identity: HandleIdentity | undefined
    if (target.handle !== undefined) {
      const candidate = this.#handleIdentities.get(target.handle)
      if (
        candidate !== undefined &&
        candidate.runKey === runKey &&
        candidate.purpose === 'bound-read' &&
        candidate.dispatchId === dispatchId &&
        (target.attemptId === undefined || candidate.attemptId === target.attemptId)
      ) {
        identity = candidate
      }
    }
    const snapshotKeys = new Set<string>()
    if (identity !== undefined) {
      const snapshot = this.#snapshots.get(identity.snapshotKey)
      if (
        snapshot !== undefined &&
        snapshot.runKey === runKey &&
        snapshot.purpose === 'bound-read' &&
        snapshot.dispatchId === dispatchId &&
        snapshot.attemptId === identity.attemptId &&
        snapshot.generation === identity.generation &&
        snapshot.fingerprint === identity.fingerprint
      ) {
        snapshotKeys.add(identity.snapshotKey)
      }
    } else if (target.handle === undefined && target.attemptId !== undefined) {
      for (const [key, snapshot] of this.#snapshots) {
        if (snapshot.runKey === runKey && snapshot.purpose === 'bound-read' && snapshot.dispatchId === dispatchId && snapshot.attemptId === target.attemptId) {
          snapshotKeys.add(key)
        }
      }
    }
    for (const snapshotKey of snapshotKeys) {
      this.#retireSnapshotIfPresent(snapshotKey)
    }
    const attemptId = identity?.attemptId ?? target.attemptId
    if (attemptId === undefined) return
    for (const [key, suppression] of [...this.#suppressions]) {
      if (suppression.runKey !== runKey || suppression.dispatchId !== dispatchId) continue
      if (suppression.attemptId !== attemptId) continue
      if (identity !== undefined && suppression.fingerprint !== identity.fingerprint) continue
      if (identity !== undefined && suppression.generation !== undefined && suppression.generation !== identity.generation) continue
      this.#suppressions.delete(key)
    }
  }

  verificationCleanupReferences(): readonly HeldVerificationCleanupReference[] {
    const references: HeldVerificationCleanupReference[] = []
    for (const grant of this.#terminalVerifies.values()) {
      references.push({
        scope: { subjectId: grant.scope.subjectId, domainId: grant.scope.domainId },
        runId: grant.runId,
        dispatchId: grant.dispatchId,
        kind: 'terminal-grant',
        generation: grant.generation,
        fingerprint: grant.fingerprint,
      })
    }
    for (const snapshot of this.#snapshots.values()) {
      if (snapshot.purpose !== 'bound-read' || snapshot.dispatchId === undefined) continue
      references.push({
        scope: { subjectId: snapshot.scope.subjectId, domainId: snapshot.scope.domainId },
        runId: snapshot.runId,
        dispatchId: snapshot.dispatchId,
        kind: 'snapshot',
        attemptId: snapshot.attemptId,
        generation: snapshot.generation,
        fingerprint: snapshot.fingerprint,
      })
    }
    for (const suppression of this.#suppressions.values()) {
      if (suppression.purpose !== 'bound-read' || suppression.dispatchId === undefined) continue
      if (suppression.generation === undefined) continue
      references.push({
        scope: { subjectId: suppression.scope.subjectId, domainId: suppression.scope.domainId },
        runId: suppression.runId,
        dispatchId: suppression.dispatchId,
        kind: 'suppression',
        ...(suppression.attemptId === undefined ? {} : { attemptId: suppression.attemptId }),
        generation: suppression.generation,
        fingerprint: suppression.fingerprint,
      })
    }
    return references
  }

  retireVerificationCleanupReferences(scope: TrustedScope, runId: RunId, dispatchId: string, references: readonly HeldVerificationCleanupReference[]): boolean {
    return this.#retireDispatch(scope, runId, dispatchId, { kind: 'reference-set', references })
  }

  releaseVerify(scope: TrustedScope, runId: RunId, dispatchId?: string): void {
    this.#retireDispatch(scope, runId, dispatchId)
  }

  completeVerification(scope: TrustedScope, runId: RunId, dispatchId: string): void {
    this.releaseVerify(scope, runId, dispatchId)
  }

  discardVerification(scope: TrustedScope, runId: RunId, dispatchId: string, target?: BusinessAttemptBindingDiscard): void {
    if (target === undefined) {
      this.#retireDispatch(scope, runId, dispatchId)
      return
    }
    if (target.terminateDispatch === true) {
      if (target.handle !== undefined) {
        const identity = this.#handleIdentities.get(target.handle)
        if (
          identity !== undefined &&
          identity.runKey === this.#runKey(scope, runId) &&
          identity.purpose === 'bound-read' &&
          identity.dispatchId === dispatchId &&
          (target.attemptId === undefined || identity.attemptId === target.attemptId)
        ) {
          this.#retireDispatch(scope, runId, dispatchId, {
            kind: 'identity',
            attemptId: identity.attemptId,
            generation: identity.generation,
            fingerprint: identity.fingerprint,
          })
          return
        }
      }
      if (target.attemptId !== undefined) {
        this.#retireDispatch(scope, runId, dispatchId, { kind: 'identity', attemptId: target.attemptId })
        return
      }
      this.#retireDispatch(scope, runId, dispatchId)
      return
    }
    this.#discardAttempt(scope, runId, dispatchId, target)
  }

  recordRejection(input: RunCredentialRejectionInput): boolean {
    if (input === null || typeof input !== 'object') return false
    const scopeKey = this.#scopeKey(input.scope)
    const runKey = this.#runKey(input.scope, input.runId)
    let snapshot: AttemptSnapshot | undefined
    if (input.attemptId !== undefined) {
      snapshot = [...this.#snapshots.values()].find((candidate) => {
        if (candidate.runKey !== runKey || candidate.attemptId !== input.attemptId) return false
        if (input.purpose !== undefined && candidate.purpose !== input.purpose) return false
        if (input.dispatchId !== undefined && candidate.dispatchId !== undefined && candidate.dispatchId !== input.dispatchId) return false
        return true
      })
    } else if (input.dispatchId !== undefined) {
      snapshot = [...this.#snapshots.values()].find(
        (candidate) =>
          candidate.runKey === runKey && candidate.dispatchId === input.dispatchId && (input.purpose === undefined || candidate.purpose === input.purpose)
      )
    }
    const rawToken = input.authorization ?? input.token
    const fingerprint = snapshot !== undefined ? snapshot.fingerprint : this.#validAuthorization(rawToken) ? this.#fingerprint(rawToken) : undefined
    if (fingerprint === undefined) return false
    const purpose = input.purpose ?? snapshot?.purpose
    const dispatchId = input.dispatchId ?? snapshot?.dispatchId
    const attemptId = input.attemptId ?? snapshot?.attemptId
    const generation = snapshot?.generation ?? this.#currents.get(runKey)?.generation
    const key = this.#suppressionKey(scopeKey, runKey, purpose, dispatchId, fingerprint)
    this.#suppressions.set(key, {
      key,
      scopeKey,
      scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
      runKey,
      runId: input.runId,
      ...(purpose === undefined ? {} : { purpose }),
      ...(dispatchId === undefined ? {} : { dispatchId }),
      ...(attemptId === undefined ? {} : { attemptId }),
      ...(generation === undefined ? {} : { generation }),
      fingerprint,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    })
    try {
      this.#logger?.warn({ dimension: 'outbound', reason: 'authorization_rejected' }, '业务出站凭据被拒绝')
    } catch {
      // Logging must never change the rejection outcome.
    }
    return true
  }

  lateRejection(input: RunCredentialRejectionInput): boolean {
    return this.recordRejection(input)
  }

  isSuppressed(
    input:
      | {
          readonly scope: TrustedScope
          readonly runId: RunId
          readonly dispatchId?: string
          readonly purpose?: BindingPurpose
          readonly authorization?: string
          readonly token?: string
          readonly fingerprint?: string
          readonly attemptId?: string
        }
      | TrustedScope,
    runId?: string,
    dispatchId?: string,
    authorization?: string,
    purpose?: BindingPurpose
  ): boolean {
    const record =
      typeof input === 'object' && input !== null && 'scope' in input
        ? input
        : {
            scope: input as TrustedScope,
            runId: (runId ?? '') as RunId,
            ...(dispatchId === undefined ? {} : { dispatchId }),
            ...(authorization === undefined ? {} : { authorization }),
            ...(purpose === undefined ? {} : { purpose }),
          }
    const runKey = this.#runKey(record.scope, record.runId)
    let fingerprint = record.fingerprint
    if (fingerprint === undefined) {
      const raw = record.authorization ?? record.token
      if (this.#validAuthorization(raw)) fingerprint = this.#fingerprint(raw)
    }
    if (fingerprint === undefined && record.attemptId !== undefined) {
      const snapshot = [...this.#snapshots.values()].find((candidate) => candidate.runKey === runKey && candidate.attemptId === record.attemptId)
      fingerprint = snapshot?.fingerprint
    }
    if (fingerprint === undefined) return false
    return this.#isSuppressed({
      scopeKey: this.#scopeKey(record.scope),
      runKey,
      ...(record.dispatchId === undefined ? {} : { dispatchId: record.dispatchId }),
      ...(record.purpose === undefined ? {} : { purpose: record.purpose }),
      fingerprint,
    })
  }

  clearRun(scope: TrustedScope, runId: RunId): void {
    const runKey = this.#runKey(scope, runId)
    this.#currents.delete(runKey)
    for (const key of [...this.#retiredDispatches]) {
      if (key.startsWith(`${runKey}\u0000`)) this.#retiredDispatches.delete(key)
    }
    for (const [key, grant] of this.#terminalVerifies) {
      if (grant.runKey === runKey) this.#terminalVerifies.delete(key)
    }
    for (const [key, snapshot] of this.#snapshots) {
      if (snapshot.runKey !== runKey) continue
      this.#snapshots.delete(key)
    }
    for (const [handle, active] of this.#handles) {
      if (active.runKey === runKey) {
        this.#handles.delete(handle)
        this.#handleIdentities.delete(handle)
      }
    }
    for (const [key, suppression] of this.#suppressions) {
      if (suppression.runKey === runKey) this.#suppressions.delete(key)
    }
    for (const [id, stage] of this.#stages) {
      if (this.#runKey(stage.scope, stage.runId) === runKey) {
        stage.discarded = true
        this.#stages.delete(id)
      }
    }
  }

  onRunTerminal(scope: TrustedScope, runId: RunId, _status?: 'completed' | 'failed' | 'cancelled', qualifiedDispatchIds?: readonly string[]): void {
    const runKey = this.#runKey(scope, runId)
    const scopeKey = this.#scopeKey(scope)
    const current = this.#currents.get(runKey)
    const keepDispatches = new Set<string>()
    if (qualifiedDispatchIds !== undefined) {
      for (const dispatchId of qualifiedDispatchIds) {
        if (typeof dispatchId === 'string' && dispatchId.length > 0) keepDispatches.add(dispatchId)
      }
    } else {
      for (const snapshot of this.#snapshots.values()) {
        if (snapshot.runKey !== runKey || snapshot.dispatchId === undefined) continue
        if (snapshot.purpose === 'bound-read' || snapshot.purpose === 'confirmed-write') keepDispatches.add(snapshot.dispatchId)
      }
    }
    if (qualifiedDispatchIds !== undefined) {
      for (const [key, grant] of this.#terminalVerifies) {
        if (grant.runKey === runKey && !keepDispatches.has(grant.dispatchId)) this.#terminalVerifies.delete(key)
      }
    }
    for (const dispatchId of keepDispatches) {
      const key = this.#terminalKey(runKey, dispatchId)
      const existing = this.#terminalVerifies.get(key)
      const snapshot = [...this.#snapshots.values()].find(
        (candidate) =>
          candidate.runKey === runKey && candidate.dispatchId === dispatchId && (candidate.purpose === 'bound-read' || candidate.purpose === 'confirmed-write')
      )
      const source = snapshot ?? current ?? existing
      if (source === undefined) continue
      this.#terminalVerifies.set(key, {
        key,
        scopeKey,
        runKey,
        scope: { subjectId: scope.subjectId, domainId: scope.domainId },
        runId,
        dispatchId,
        token: source.token,
        fingerprint: source.fingerprint,
        generation: source.generation,
        acceptedSeq: source.acceptedSeq,
        requestId: source.requestId,
      })
    }
    this.#currents.delete(runKey)
    for (const [key, snapshot] of this.#snapshots) {
      if (snapshot.runKey !== runKey) continue
      if (snapshot.purpose === 'bound-read' && snapshot.dispatchId !== undefined && keepDispatches.has(snapshot.dispatchId)) continue
      for (const [handle, active] of this.#handles) {
        if (active.snapshotKey === key) this.#handles.delete(handle)
      }
      snapshot.released = true
      this.#snapshots.delete(key)
    }
    for (const [handle, active] of this.#handles) {
      if (active.runKey !== runKey) continue
      if (active.purpose === 'bound-read' && active.dispatchId !== undefined && keepDispatches.has(active.dispatchId)) continue
      this.#handles.delete(handle)
    }
    for (const [key, suppression] of this.#suppressions) {
      if (suppression.runKey !== runKey) continue
      if (suppression.purpose === 'bound-read' && suppression.dispatchId !== undefined && keepDispatches.has(suppression.dispatchId)) continue
      this.#suppressions.delete(key)
    }
    for (const [id, stage] of this.#stages) {
      if (this.#runKey(stage.scope, stage.runId) === runKey) {
        stage.discarded = true
        this.#stages.delete(id)
      }
    }
  }

  terminalCleanup(scope: TrustedScope, runId: RunId, status?: 'completed' | 'failed' | 'cancelled'): void {
    this.onRunTerminal(scope, runId, status)
  }

  invalidate(scope?: TrustedScope, runId?: RunId): void {
    if (scope === undefined) {
      this.#currents.clear()
      this.#snapshots.clear()
      this.#snapshotByAttempt.clear()
      this.#terminalVerifies.clear()
      this.#retiredDispatches.clear()
      for (const stage of this.#stages.values()) stage.discarded = true
      this.#stages.clear()
      for (const handle of [...this.#handles.keys()]) this.#handles.delete(handle)
      this.#handleIdentities.clear()
      this.#suppressions.clear()
      return
    }
    if (runId === undefined) {
      const scopeKey = this.#scopeKey(scope)
      for (const key of [...this.#currents.keys()]) {
        if (key.startsWith(`${scopeKey}\u0000`)) this.#currents.delete(key)
      }
      for (const [key, snapshot] of this.#snapshots) {
        if (snapshot.scopeKey !== scopeKey) continue
        this.#snapshots.delete(key)
      }
      for (const [key, grant] of this.#terminalVerifies) {
        if (grant.scopeKey === scopeKey) this.#terminalVerifies.delete(key)
      }
      for (const [key, suppression] of this.#suppressions) {
        if (suppression.scopeKey === scopeKey) this.#suppressions.delete(key)
      }
      for (const key of [...this.#retiredDispatches]) {
        if (key.startsWith(`${scopeKey}\u0000`)) this.#retiredDispatches.delete(key)
      }
      for (const [handle, active] of this.#handles) {
        if (active.runKey.startsWith(`${scopeKey}\u0000`)) {
          this.#handles.delete(handle)
          this.#handleIdentities.delete(handle)
        }
      }
      for (const [handle, identity] of this.#handleIdentities) {
        if (identity.scopeKey === scopeKey) this.#handleIdentities.delete(handle)
      }
      for (const [id, stage] of this.#stages) {
        if (this.#scopeKey(stage.scope) === scopeKey) {
          stage.discarded = true
          this.#stages.delete(id)
        }
      }
      return
    }
    this.clearRun(scope, runId)
  }

  close(): void {
    if (this.#closed) {
      this.#suppressions.clear()
      return
    }
    this.#closed = true
    this.releaseAll()
    this.#currents.clear()
    this.#snapshots.clear()
    this.#snapshotByAttempt.clear()
    this.#terminalVerifies.clear()
    this.#retiredDispatches.clear()
    this.#handles.clear()
    this.#handleIdentities.clear()
    this.#suppressions.clear()
    for (const stage of this.#stages.values()) stage.discarded = true
    this.#stages.clear()
  }

  clear(): void {
    this.close()
  }

  generationOf(scope: TrustedScope, runId: RunId): number {
    return this.#currents.get(this.#runKey(scope, runId))?.generation ?? 0
  }

  currentCount(): number {
    return this.#currents.size
  }

  snapshotCount(): number {
    return this.#snapshots.size
  }

  activeHandleCount(): number {
    return this.#handles.size
  }

  suppressionCount(): number {
    return this.#suppressions.size
  }

  terminalVerifyCount(): number {
    return this.#terminalVerifies.size
  }

  inspect(): {
    readonly closed: boolean
    readonly currents: number
    readonly snapshots: number
    readonly activeHandles: number
    readonly suppressions: number
    readonly terminalVerifications: number
    readonly stages: number
  } {
    return {
      closed: this.#closed,
      currents: this.#currents.size,
      snapshots: this.#snapshots.size,
      activeHandles: this.#handles.size,
      suppressions: this.#suppressions.size,
      terminalVerifications: this.#terminalVerifies.size,
      stages: this.#stages.size,
    }
  }
}

export function createRunCredentialBindings(options?: RunCredentialBindingsOptions): RunCredentialBindings {
  return new RunCredentialBindings(options)
}

/** Internal hand-off used by composition; never exported from package roots. */
export function bindRunCredential(bindings: RunCredentialBindings, scope: TrustedScope, runId: RunId, authorization: string): void {
  bindings.bind(scope, runId, authorization)
}
