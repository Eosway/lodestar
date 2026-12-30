import { randomUUID } from 'node:crypto'
import { createAgentSliceDriver, projectSessionEntries, type ProjectionSnapshot } from '@eosway/lodestar-runtime'
import type {
  ClockPort,
  ConversationId,
  ExecutionOwner,
  LifecycleModelExecutionPort,
  LifecycleModelHandoff,
  ModelContextBody,
  NormalizedRouteHint,
  ProgressPosition,
  RunId,
  TrustedScope,
} from '@eosway/lodestar-control'

import type { TransientDeltaFrame } from '@eosway/lodestar-spec'

import { createModelPreview, type PreviewLiterals } from '../http/model-preview.js'
import type { ModelService } from '../model.js'
import { createModelOutbound } from '../outbound/model.js'
import { BASE_SYSTEM_PROMPT, withCurrentTimeSection } from '../prompt.js'
import {
  buildModelRequestPayload,
  canonicalJsonV1,
  captureActualTranscript,
  createLocalStream,
  freezeValue,
  isPlainRecord,
  prepareInvalid,
  prepareRoutesMatch,
  projectManagedEntries,
  readManagedProjection,
  readModelInfo,
  sha256Utf8,
  toRuntimeEntries,
  toolCatalogRevisionV1,
  valuesEqual,
  type LifecycleModelPermit,
  type LifecycleRealModelExecutionOptions,
} from './lifecycle-model-common.js'

export { buildModelRequestPayload, canonicalJsonV1, captureActualTranscript, toolCatalogRevisionV1 }
export type {
  ClaimLifecycleModelGrant,
  LifecycleModelExecutionOptions,
  LifecycleModelGrantClaimInput,
  LifecycleModelPermit,
  LifecycleRealModelExecutionOptions,
  LifecycleSyntheticModel,
  LifecycleSyntheticModelExecutionOptions,
  LifecycleSyntheticModelInput,
} from './lifecycle-model-common.js'

type PreviewScope = { readonly scope: TrustedScope; readonly runId: RunId }
type PreviewBinding = NonNullable<LifecycleModelPermit['binding']>

/** P02-45 normal governed path: one persistent Pi instance with control-owned turn commits. */
export function createPersistentPiModelExecution(
  options: LifecycleRealModelExecutionOptions & {
    readonly clock: ClockPort
    readonly redactFormSecret?: (input: { readonly scope: TrustedScope; readonly runId: string }, text: string) => string
    readonly preview?: {
      readonly literals: (input: PreviewScope) => PreviewLiterals
      readonly offer: (input: PreviewScope, attemptId: string, frame: TransientDeltaFrame) => void
      readonly observe: (binding: PreviewBinding, eventSequence: number, invalidate: () => void) => () => void
    }
  }
): LifecycleModelExecutionPort & {
  isAttemptCurrent(scope: TrustedScope, runId: RunId, attemptId: string): boolean
  closePreview(input: PreviewScope): void
  closePreviews(): void
  stopSession(input: { readonly scope: TrustedScope; readonly runId: RunId }): Promise<void>
} {
  const preparedStates = new WeakMap<object, PersistentPreparedState>()
  const sessions = new Map<string, PersistentSession>()
  const modelSource = options.modelService.model
  const sessionKey = (scope: TrustedScope, runId: string): string => `${scope.subjectId}\u0000${scope.domainId}\u0000${runId}`

  interface Deferred<T> {
    readonly promise: Promise<T>
    resolve(value: T): void
  }
  const deferred = <T>(): Deferred<T> => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  interface PersistentPreparedState {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly routes: readonly NormalizedRouteHint[] | undefined
    readonly throughSequence: number
    readonly lastSequence: number
    readonly modelInfo: { readonly id: string; readonly provider: string; readonly api: string }
    readonly modelRef: string
    readonly contextDigest: string
    readonly toolCatalogRevision: string
    readonly snapshot: {
      readonly system: string
      readonly messages: readonly { role: string }[]
      readonly tools: readonly unknown[]
    }
    readonly projectionSnapshot: ProjectionSnapshot
    readonly prepared: {
      readonly attemptId: string
      readonly modelRef: string
      readonly contextDigest: string
      readonly toolCatalogRevision: string
    }
    consumed: boolean
  }

  interface PersistentRequestState extends PersistentPreparedState {
    readonly beforeSend: (values: {
      readonly modelRef: string
      readonly contextDigest: string
      readonly toolCatalogRevision: string
    }) =>
      | Promise<{ readonly ok: false; readonly reason: 'authority-lost' } | { readonly ok: true; readonly finalGate: () => boolean }>
      | { readonly ok: false; readonly reason: 'authority-lost' }
      | { readonly ok: true; readonly finalGate: () => boolean }
    readonly previewMessageId: string
    preview?: {
      readonly output: ReturnType<typeof createModelPreview>
      readonly current: () => boolean
      unsubscribe?: () => void
    }
    streamEntered: boolean
    responded: boolean
    actualSent: boolean
    preSendReason: 'prepared-mismatch' | 'actual-mismatch' | 'authority-lost' | undefined
  }

  interface PersistentSession {
    readonly key: string
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly modelInfo: { readonly id: string; readonly provider: string; readonly api: string }
    agent: ReturnType<NonNullable<ReturnType<typeof createAgentSliceDriver>['startSession']>>
    currentRequest: PersistentRequestState | undefined
    nextSnapshot: ProjectionSnapshot | undefined
    snapshotWaiter: ((snapshot: ProjectionSnapshot | undefined) => void) | undefined
    handoff: Deferred<LifecycleModelHandoff> | undefined
    decision: Deferred<{ readonly action: 'continue' | 'end' }> | undefined
    stopping: boolean
    ended: boolean
    done: Promise<void>
  }

  function closePreview(request: PersistentRequestState | undefined): void {
    const preview = request?.preview
    if (request === undefined || preview === undefined) return
    delete request.preview
    preview.output.close()
    try {
      preview.unsubscribe?.()
    } catch {
      // Preview teardown cannot affect a model attempt.
    }
  }

  function previewCurrent(session: PersistentSession, request: PersistentRequestState): boolean {
    const preview = request.preview
    if (preview === undefined) return false
    try {
      if (
        sessions.get(session.key) === session &&
        session.currentRequest === request &&
        request.actualSent &&
        !session.stopping &&
        !session.ended &&
        preview.current()
      )
        return true
    } catch {
      // Failed observation closes the preview only.
    }
    closePreview(request)
    return false
  }

  function armPreview(session: PersistentSession, request: PersistentRequestState, binding: PreviewBinding | undefined, finalGate: () => boolean): void {
    const previewOptions = options.preview
    const previewClock = options.modelOutbound?.clock
    if (
      previewOptions === undefined ||
      previewClock === undefined ||
      binding === undefined ||
      sessionKey(binding.scope, binding.runId) !== session.key ||
      binding.attemptId !== request.attemptId ||
      !binding.permissionRef
    )
      return
    try {
      const { scope, runId, attemptId, previewMessageId } = request
      const input = { scope, runId }
      const literals = previewOptions.literals(input)
      const output = createModelPreview({ runId, attemptId, messageId: previewMessageId }, literals, (frame) => previewOptions.offer(input, attemptId, frame))
      const current = () => previewClock.now() < binding.validUntil && finalGate() && literals.current()
      const preview: NonNullable<PersistentRequestState['preview']> = { output, current }
      request.preview = preview
      if (!previewCurrent(session, request)) return
      const unsubscribe = previewOptions.observe(binding, request.committedProgress.eventSequence, () => closePreview(request))
      if (request.preview === preview) preview.unsubscribe = unsubscribe
      else unsubscribe()
    } catch {
      closePreview(request)
    }
  }

  function observeAssistantText(session: PersistentSession): { push(delta: string): void; close(): void } | undefined {
    const request = session.currentRequest
    if (request === undefined || !previewCurrent(session, request)) return undefined
    return {
      push(delta) {
        if (!previewCurrent(session, request)) return
        const preview = request.preview
        if (preview === undefined) return
        try {
          preview.output.push(delta)
          if (!preview.output.isOpen()) closePreview(request)
        } catch {
          closePreview(request)
        }
      },
      close: () => closePreview(request),
    }
  }

  const failureMessage = (modelInfo: { readonly id: string; readonly provider: string; readonly api: string }, reason: string): Record<string, unknown> => ({
    role: 'assistant',
    content: [{ type: 'text', text: '' }],
    api: modelInfo.api,
    provider: modelInfo.provider,
    model: modelInfo.id,
    stopReason: 'error',
    errorMessage: reason,
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      totalTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  })

  const failureStream = (
    request: PersistentRequestState | undefined,
    modelInfo: { readonly id: string; readonly provider: string; readonly api: string },
    reason: 'actual-mismatch' | 'authority-lost'
  ) => {
    if (request !== undefined) request.preSendReason = reason
    const stream = createLocalStream()
    const failed = failureMessage(modelInfo, reason)
    stream.push({ type: 'start', partial: failed })
    stream.push({ type: 'done', reason: 'error', message: failed })
    return stream
  }

  const actualModel = (model: unknown): { readonly id: string; readonly provider: string; readonly api: string } | undefined => readModelInfo(model)

  const payloadDigest = (
    state: PersistentRequestState,
    actual: { readonly messages: readonly { role: string }[]; readonly system: string; readonly tools: readonly unknown[] },
    modelInfo: { readonly id: string; readonly provider: string; readonly api: string },
    modelRef: string
  ) => {
    const toolCatalogRevision = toolCatalogRevisionV1(actual.tools)
    const digest = sha256Utf8(
      canonicalJsonV1(
        buildModelRequestPayload({
          scope: state.scope,
          runId: state.runId,
          conversationId: state.conversationId,
          attemptId: state.attemptId,
          owner: state.owner,
          committedProgress: state.committedProgress,
          throughSequence: state.throughSequence,
          lastSequence: state.lastSequence,
          routes: state.routes,
          modelRef,
          toolCatalogRevision,
          system: actual.system,
          messages: actual.messages,
          tools: actual.tools,
        })
      )
    )
    return { modelInfo, modelRef, toolCatalogRevision, digest }
  }

  const takeSnapshot = (session: PersistentSession): Promise<ProjectionSnapshot | undefined> => {
    if (session.stopping) return Promise.resolve(undefined)
    const next = session.nextSnapshot
    if (next !== undefined) {
      session.nextSnapshot = undefined
      return Promise.resolve(next)
    }
    return new Promise<ProjectionSnapshot | undefined>((resolve) => {
      session.snapshotWaiter = resolve
    })
  }

  const handleFinishTurn = async (
    session: PersistentSession,
    turn: {
      readonly assistant: {
        readonly text: string
        readonly toolCalls: readonly {
          readonly toolCallId: string
          readonly toolName: string
          readonly arguments: Readonly<Record<string, unknown>>
        }[]
      }
      readonly stopReason: string
      readonly errorMessage?: string
      readonly toolCallsHandedOff: boolean
    }
  ): Promise<{ readonly action: 'continue' | 'end' }> => {
    const request = session.currentRequest
    closePreview(request)
    if (session.stopping) {
      const pending = session.handoff
      session.handoff = undefined
      pending?.resolve(
        request?.actualSent === true ? { kind: 'stopped', reason: 'aborted' } : { kind: 'pre-send', reason: request?.preSendReason ?? 'authority-lost' }
      )
      session.currentRequest = undefined
      return { action: 'end' }
    }
    if (request === undefined) {
      const pending = session.handoff
      session.handoff = undefined
      pending?.resolve({ kind: 'pre-send', reason: 'actual-mismatch' })
      return { action: 'end' }
    }
    let handoff: LifecycleModelHandoff
    if (request.preSendReason !== undefined && !request.actualSent) {
      handoff = { kind: 'pre-send', reason: request.preSendReason }
    } else if (turn.stopReason === 'aborted') {
      handoff = { kind: 'stopped', reason: 'aborted' }
    } else if (turn.stopReason === 'error') {
      handoff = { kind: 'stopped', reason: 'model-error' }
    } else if (turn.stopReason === 'length') {
      handoff = { kind: 'stopped', reason: 'model-length' }
    } else if (turn.stopReason === 'stop' || turn.stopReason === 'toolUse') {
      const redact = (text: string) => options.redactFormSecret?.({ scope: request.scope, runId: request.runId }, text) ?? text
      const containsSecret = (value: unknown): boolean => {
        if (typeof value === 'string') return redact(value) !== value
        if (value === null || typeof value !== 'object') return false
        return Object.entries(value).some(([key, item]) => redact(key) !== key || containsSecret(item))
      }
      if ((turn.assistant.toolCalls.length > 0 && !turn.toolCallsHandedOff) || containsSecret(turn.assistant.toolCalls)) {
        handoff = { kind: 'stopped', reason: 'invalid-proposal' }
      } else {
        const calls = turn.assistant.toolCalls.map((call) => ({
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          arguments: call.arguments as Readonly<Record<string, unknown>>,
        }))
        handoff = {
          kind: 'proposal',
          assistant: { entryId: calls.length > 0 ? request.previewMessageId : `entry_${randomUUID()}`, text: redact(turn.assistant.text), calls },
          attemptId: request.attemptId,
        }
      }
    } else {
      handoff = { kind: 'stopped', reason: 'invalid-proposal' }
    }
    const pendingHandoff = session.handoff
    session.handoff = undefined
    pendingHandoff?.resolve(handoff)
    const decision = deferred<{ readonly action: 'continue' | 'end' }>()
    session.decision = decision
    const result = await decision.promise
    if (session.decision === decision) session.decision = undefined
    session.currentRequest = undefined
    return result
  }

  const makeStreamFn = (session: PersistentSession) => {
    return async (_model: unknown, piContext: unknown, streamOptions?: unknown) => {
      const request = session.currentRequest
      if (session.stopping) return failureStream(request, session.modelInfo, 'authority-lost')
      if (request === undefined) return failureStream(request, session.modelInfo, 'actual-mismatch')
      if (request.streamEntered) {
        const stream = createLocalStream()
        stream.push({ type: 'error', error: new Error('duplicate stream entry') })
        return stream
      }
      request.streamEntered = true
      const initialCapture = captureActualTranscript(piContext as { readonly messages?: unknown })
      if (initialCapture === undefined) return failureStream(request, request.modelInfo, 'actual-mismatch')
      const initialModel = actualModel(_model)
      if (initialModel === undefined) return failureStream(request, request.modelInfo, 'actual-mismatch')
      const initialModelRef = canonicalJsonV1({ api: initialModel.api, model: initialModel.id, provider: initialModel.provider })
      let initialComputed: ReturnType<typeof payloadDigest>
      try {
        initialComputed = payloadDigest(request, initialCapture, initialModel, initialModelRef)
      } catch {
        return failureStream(request, request.modelInfo, 'actual-mismatch')
      }
      if (
        initialComputed.modelRef !== request.modelRef ||
        initialComputed.toolCatalogRevision !== request.toolCatalogRevision ||
        initialComputed.digest !== request.contextDigest ||
        !valuesEqual(initialCapture, request.snapshot)
      ) {
        return failureStream(request, request.modelInfo, 'actual-mismatch')
      }
      const values = {
        modelRef: initialComputed.modelRef,
        contextDigest: initialComputed.digest,
        toolCatalogRevision: initialComputed.toolCatalogRevision,
      }
      let gateResult
      try {
        gateResult = await request.beforeSend(values)
      } catch {
        return failureStream(request, request.modelInfo, 'authority-lost')
      }
      if (gateResult === null || typeof gateResult !== 'object' || gateResult.ok !== true) {
        return failureStream(request, request.modelInfo, 'authority-lost')
      }
      if (typeof gateResult.finalGate !== 'function') return failureStream(request, request.modelInfo, 'authority-lost')
      const finalGate: () => boolean = gateResult.finalGate
      if (session.stopping) return failureStream(request, request.modelInfo, 'authority-lost')
      const permit = options.claimModelGrant({ scope: request.scope, runId: request.runId, attemptId: request.attemptId })
      if (permit === undefined) return failureStream(request, request.modelInfo, 'authority-lost')
      const realBoundStream = createBoundModelStream(
        options.modelService,
        permit,
        () => {
          request.actualSent = true
          request.responded = true
          armPreview(session, request, permit.binding, finalGate)
        },
        () => failureStream(request, request.modelInfo, 'authority-lost') as never,
        options.modelOutbound === undefined
          ? undefined
          : {
              target: `/runs/${request.runId}/model/attempts/${request.attemptId}`,
              requestDigest: initialComputed.digest,
              baseUrl: options.modelOutbound.baseUrl,
              clock: options.modelOutbound.clock,
            }
      )
      const frozenActual = freezeValue({
        runId: request.runId,
        attemptId: request.attemptId,
        modelRef: initialComputed.modelRef,
        contextDigest: initialComputed.digest,
        toolCatalogRevision: initialComputed.toolCatalogRevision,
        system: initialCapture.system,
        messages: initialCapture.messages,
        tools: initialCapture.tools,
      })
      try {
        const observed = options.onModelRequest?.(frozenActual) as unknown
        if (
          observed !== null &&
          (typeof observed === 'object' || typeof observed === 'function') &&
          typeof (observed as { readonly then?: unknown }).then === 'function'
        ) {
          void Promise.resolve(observed).catch(() => {})
        }
      } catch {
        // Observer failures must not block the model request.
      }
      const finalCapture = captureActualTranscript(piContext as { readonly messages?: unknown })
      if (finalCapture === undefined) return failureStream(request, request.modelInfo, 'actual-mismatch')
      const finalModel = actualModel(_model)
      if (finalModel === undefined) return failureStream(request, request.modelInfo, 'actual-mismatch')
      const finalModelRef = canonicalJsonV1({ api: finalModel.api, model: finalModel.id, provider: finalModel.provider })
      let finalComputed: ReturnType<typeof payloadDigest>
      try {
        finalComputed = payloadDigest(request, finalCapture, finalModel, finalModelRef)
      } catch {
        return failureStream(request, request.modelInfo, 'actual-mismatch')
      }
      if (
        finalComputed.modelRef !== request.modelRef ||
        finalComputed.toolCatalogRevision !== request.toolCatalogRevision ||
        finalComputed.digest !== request.contextDigest ||
        !valuesEqual(finalCapture, request.snapshot)
      ) {
        return failureStream(request, request.modelInfo, 'actual-mismatch')
      }
      let gatePassed: boolean
      try {
        gatePassed = finalGate() === true
      } catch {
        gatePassed = false
      }
      if (!gatePassed) return failureStream(request, request.modelInfo, 'authority-lost')
      return await realBoundStream(_model as never, piContext as never, streamOptions as never)
    }
  }

  const prepare = async (input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly context: ModelContextBody
    readonly routes?: readonly NormalizedRouteHint[]
  }): Promise<
    | {
        readonly kind: 'prepared'
        readonly prepared: { readonly attemptId: string; readonly modelRef: string; readonly contextDigest: string; readonly toolCatalogRevision: string }
      }
    | { readonly kind: 'stopped'; readonly reason: 'invalid-context' | 'invalid-model' | 'projection-incomplete' }
  > => {
    const context = input.context
    if (input.scope.subjectId !== context.scope.subjectId || input.scope.domainId !== context.scope.domainId) return prepareInvalid('scope')
    if (input.runId !== context.runId) return prepareInvalid('runId')
    if (input.conversationId !== context.conversationId) return prepareInvalid('conversationId')
    if (typeof input.attemptId !== 'string' || input.attemptId.length === 0) return prepareInvalid('attemptId')
    if (!Number.isSafeInteger(context.throughSequence) || !Number.isSafeInteger(context.lastSequence) || context.throughSequence !== context.lastSequence)
      return prepareInvalid('watermark')
    if (!prepareRoutesMatch(input.routes, context)) return prepareInvalid('routes')
    if (!Array.isArray(context.entries) || context.throughSequence < 0 || context.lastSequence < 0) return prepareInvalid('watermark')
    if (context.entries.length === 0) {
      if (context.throughSequence !== 0 || context.lastSequence !== 0) return prepareInvalid('watermark')
    } else {
      const last = context.entries[context.entries.length - 1]
      if (last === undefined || last.seq !== context.throughSequence) return prepareInvalid('watermark')
    }
    if (
      !isPlainRecord(input.owner) ||
      typeof input.owner.instanceId !== 'string' ||
      input.owner.instanceId.length === 0 ||
      !Number.isSafeInteger(input.owner.epoch) ||
      input.owner.epoch < 0
    ) {
      return prepareInvalid('owner')
    }
    if (
      !isPlainRecord(input.committedProgress) ||
      !Number.isSafeInteger(input.committedProgress.checkpointRevision) ||
      input.committedProgress.checkpointRevision < 0 ||
      !Number.isSafeInteger(input.committedProgress.eventSequence) ||
      input.committedProgress.eventSequence < 0
    ) {
      return prepareInvalid('progress')
    }
    const projectionRead = readManagedProjection(context)
    if (projectionRead.kind === 'invalid') return prepareInvalid('watermark')
    let sourceEntries: readonly ModelContextBody['entries'][number][] = context.entries
    if (projectionRead.kind === 'valid') {
      const projected = projectManagedEntries(context, projectionRead.descriptor, {
        scope: input.scope,
        runId: input.runId,
        conversationId: input.conversationId,
        attemptId: input.attemptId,
        owner: input.owner,
        committedProgress: input.committedProgress,
      })
      if (projected === undefined) return prepareInvalid('watermark')
      sourceEntries = projected
    }
    const modelInfo = readModelInfo(modelSource)
    if (modelInfo === undefined) return { kind: 'stopped' as const, reason: 'invalid-model' as const }
    const entries = toRuntimeEntries(context, sourceEntries)
    const toolLoadout = options.definitions.map((definition) => ({
      name: definition.toolName,
      kind: definition.toolKind as never,
      description: definition.toolName,
      parameters: definition.modelParameters ?? definition.parameters,
    }))
    const systemPrompt = withCurrentTimeSection(BASE_SYSTEM_PROMPT, new Date(options.clock.now()).toISOString())
    const projection = projectSessionEntries(entries, {
      systemSections: [{ id: 'base', order: 0, content: systemPrompt }],
      toolLoadout,
      budget: { maxContextBytes: options.maxContextBytes ?? 256 * 1024 },
      model: { model: modelInfo.id, provider: modelInfo.provider, api: modelInfo.api },
    })
    if (projection.kind !== 'complete') return { kind: 'stopped' as const, reason: 'projection-incomplete' as const }
    const baseline = captureActualTranscript({ messages: projection.snapshot.messages })
    if (baseline === undefined) return { kind: 'stopped' as const, reason: 'projection-incomplete' as const }
    const modelRef = canonicalJsonV1({ api: modelInfo.api, model: modelInfo.id, provider: modelInfo.provider })
    const toolCatalogRevision = toolCatalogRevisionV1(baseline.tools)
    const routes = input.routes === undefined ? undefined : [...input.routes]
    const payload = buildModelRequestPayload({
      scope: input.scope,
      runId: input.runId,
      conversationId: input.conversationId,
      attemptId: input.attemptId,
      owner: input.owner,
      committedProgress: input.committedProgress,
      throughSequence: context.throughSequence,
      lastSequence: context.lastSequence,
      routes,
      modelRef,
      toolCatalogRevision,
      system: baseline.system,
      messages: baseline.messages,
      tools: baseline.tools,
    })
    const contextDigest = sha256Utf8(canonicalJsonV1(payload))
    const prepared = Object.freeze({
      attemptId: input.attemptId,
      modelRef,
      contextDigest,
      toolCatalogRevision,
    })
    const state: PersistentPreparedState = {
      scope: { subjectId: input.scope.subjectId, domainId: input.scope.domainId },
      runId: input.runId,
      conversationId: input.conversationId,
      owner: { instanceId: input.owner.instanceId, epoch: input.owner.epoch },
      committedProgress: {
        checkpointRevision: input.committedProgress.checkpointRevision,
        eventSequence: input.committedProgress.eventSequence,
      },
      attemptId: input.attemptId,
      routes,
      throughSequence: context.throughSequence,
      lastSequence: context.lastSequence,
      modelInfo,
      modelRef,
      contextDigest,
      toolCatalogRevision,
      snapshot: {
        system: baseline.system,
        messages: baseline.messages,
        tools: baseline.tools,
      },
      projectionSnapshot: projection.snapshot,
      prepared,
      consumed: false,
    }
    preparedStates.set(prepared, state)
    return { kind: 'prepared' as const, prepared }
  }

  const startOrResume = async (input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly prepared: {
      readonly attemptId: string
      readonly modelRef: string
      readonly contextDigest: string
      readonly toolCatalogRevision: string
    }
    readonly beforeSend: (values: {
      readonly modelRef: string
      readonly contextDigest: string
      readonly toolCatalogRevision: string
    }) =>
      | Promise<{ readonly ok: false; readonly reason: 'authority-lost' } | { readonly ok: true; readonly finalGate: () => boolean }>
      | { readonly ok: false; readonly reason: 'authority-lost' }
      | { readonly ok: true; readonly finalGate: () => boolean }
  }): Promise<LifecycleModelHandoff> => {
    const preparedInput = input.prepared
    if (preparedInput === null || typeof preparedInput !== 'object') return { kind: 'pre-send', reason: 'prepared-mismatch' }
    const state = preparedStates.get(preparedInput as object)
    if (state === undefined || state.consumed) return { kind: 'pre-send', reason: 'prepared-mismatch' }
    state.consumed = true
    if (
      preparedInput.attemptId !== input.attemptId ||
      preparedInput.attemptId !== state.attemptId ||
      preparedInput.modelRef !== state.modelRef ||
      preparedInput.contextDigest !== state.contextDigest ||
      preparedInput.toolCatalogRevision !== state.toolCatalogRevision ||
      input.attemptId !== state.attemptId ||
      input.scope.subjectId !== state.scope.subjectId ||
      input.scope.domainId !== state.scope.domainId ||
      input.runId !== state.runId ||
      input.conversationId !== state.conversationId ||
      input.owner.instanceId !== state.owner.instanceId ||
      input.owner.epoch !== state.owner.epoch ||
      input.committedProgress.checkpointRevision !== state.committedProgress.checkpointRevision ||
      input.committedProgress.eventSequence !== state.committedProgress.eventSequence
    ) {
      return { kind: 'pre-send', reason: 'prepared-mismatch' }
    }
    if (typeof input.beforeSend !== 'function') return { kind: 'pre-send', reason: 'authority-lost' }

    const request: PersistentRequestState = {
      ...state,
      beforeSend: input.beforeSend,
      previewMessageId: `entry_${randomUUID()}`,
      streamEntered: false,
      responded: false,
      actualSent: false,
      preSendReason: undefined,
    }
    const handoff = deferred<LifecycleModelHandoff>()
    const key = sessionKey(state.scope, state.runId)
    const session = sessions.get(key)
    if (session === undefined || session.stopping || session.ended) {
      const driver = createAgentSliceDriver()
      if (driver.startSession === undefined) return { kind: 'pre-send', reason: 'prepared-mismatch' }
      const newSession: PersistentSession = {
        key,
        scope: { subjectId: state.scope.subjectId, domainId: state.scope.domainId },
        runId: state.runId,
        modelInfo: state.modelInfo,
        agent: undefined as never,
        currentRequest: request,
        nextSnapshot: state.projectionSnapshot,
        snapshotWaiter: undefined,
        handoff,
        decision: undefined,
        stopping: false,
        ended: false,
        done: Promise.resolve(),
      }
      try {
        const handle = driver.startSession({
          initialSnapshot: state.projectionSnapshot,
          model: modelSource as never,
          streamFn: makeStreamFn(newSession) as never,
          prepareRequest: () => takeSnapshot(newSession),
          observeAssistantText: () => observeAssistantText(newSession),
          finishTurn: (turn) => handleFinishTurn(newSession, turn),
          sessionId: `pi_${state.runId}`,
        })
        newSession.agent = handle
        newSession.done = handle.done.then(
          () => {
            closePreview(newSession.currentRequest)
            newSession.ended = true
            if (!newSession.stopping) {
              const pendingHandoff = newSession.handoff
              newSession.handoff = undefined
              pendingHandoff?.resolve({ kind: 'pre-send', reason: 'actual-mismatch' })
              const pendingDecision = newSession.decision
              newSession.decision = undefined
              pendingDecision?.resolve({ action: 'end' })
            }
          },
          () => {
            closePreview(newSession.currentRequest)
            newSession.ended = true
            if (!newSession.stopping) {
              const pendingHandoff = newSession.handoff
              newSession.handoff = undefined
              pendingHandoff?.resolve({ kind: 'pre-send', reason: 'actual-mismatch' })
              const pendingDecision = newSession.decision
              newSession.decision = undefined
              pendingDecision?.resolve({ action: 'end' })
            }
          }
        )
      } catch {
        return { kind: 'pre-send', reason: 'actual-mismatch' }
      }
      sessions.set(key, newSession)
    } else {
      closePreview(session.currentRequest)
      session.currentRequest = request
      session.handoff = handoff
      if (session.snapshotWaiter !== undefined) {
        const resolve = session.snapshotWaiter
        session.snapshotWaiter = undefined
        resolve(state.projectionSnapshot)
      } else {
        session.nextSnapshot = state.projectionSnapshot
      }
    }
    return await handoff.promise
  }

  return {
    prepare,
    startOrResume,
    isAttemptCurrent(scope, runId, attemptId) {
      const session = sessions.get(sessionKey(scope, runId))
      const request = session?.currentRequest
      return session !== undefined && request !== undefined && request.attemptId === attemptId && previewCurrent(session, request)
    },
    closePreview(input) {
      closePreview(sessions.get(sessionKey(input.scope, input.runId))?.currentRequest)
    },
    closePreviews() {
      for (const session of sessions.values()) closePreview(session.currentRequest)
    },
    async deliverContinuation(input) {
      const session = sessions.get(sessionKey(input.scope, input.runId))
      if (session === undefined) return
      const decision = session.decision
      if (decision === undefined) return
      session.decision = undefined
      decision.resolve(input.continuation === 'continue' ? { action: 'continue' } : { action: 'end' })
    },
    async stopSession(input) {
      const key = sessionKey(input.scope, input.runId)
      const session = sessions.get(key)
      if (session === undefined) return
      closePreview(session.currentRequest)
      const inFlight = session.currentRequest?.actualSent === true
      session.stopping = true
      const waiter = session.snapshotWaiter
      session.snapshotWaiter = undefined
      waiter?.(undefined)
      const decision = session.decision
      session.decision = undefined
      decision?.resolve({ action: 'end' })
      if (!inFlight) {
        const pendingHandoff = session.handoff
        session.handoff = undefined
        pendingHandoff?.resolve({ kind: 'pre-send', reason: 'authority-lost' })
        try {
          session.agent.stop()
        } catch {
          // ignore abort errors
        }
      }
      try {
        await session.done
      } catch {
        // session errors are already mapped to handoff/decision
      }
      if (sessions.get(key) === session) sessions.delete(key)
    },
  }
}

/** Internal single-use Pi stream adapter; exported only for direct module-level negative coverage. */
export function createBoundModelStream(
  modelService: ModelService,
  permit: LifecycleModelPermit,
  onSent: () => void,
  rejectedModelStream: () => ReturnType<ModelService['streamFn']>,
  outbound?: {
    readonly target: string
    readonly requestDigest: string
    readonly baseUrl: string
    readonly clock: { now(): number }
  }
): ModelService['streamFn'] {
  return (model, context, streamOptions) => {
    if (!permit.consume()) return rejectedModelStream()
    onSent()
    if (outbound !== undefined && permit.binding !== undefined) {
      return createModelOutbound({ modelService, baseUrl: outbound.baseUrl, clock: outbound.clock as never }).streamFor({
        grant: permit.binding,
        target: outbound.target,
        requestDigest: outbound.requestDigest,
      })(model, context, streamOptions)
    }
    return modelService.streamFn(model, context, streamOptions)
  }
}
