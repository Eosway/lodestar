import { randomUUID } from 'node:crypto'
import { createAgentSliceDriver, projectSessionEntries } from '@eosway/lodestar-runtime'
import type {
  ConversationId,
  ExecutionOwner,
  LifecycleModelExecutionPort,
  LifecycleModelHandoff,
  LifecycleProposedCall,
  ModelContextBody,
  NormalizedRouteHint,
  ProgressPosition,
  RunId,
  TrustedScope,
} from '@eosway/lodestar-control'

import { createBoundModelStream } from '../../../src/assembly/lifecycle-driver.js'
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
  type LifecycleModelExecutionOptions,
  type LifecycleSyntheticModelExecutionOptions,
} from '../../../src/assembly/lifecycle-model-common.js'

interface PreparedState {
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
  readonly prepared: {
    readonly attemptId: string
    readonly modelRef: string
    readonly contextDigest: string
    readonly toolCatalogRevision: string
  }
  consumed: boolean
  streamEntered: boolean
  responded: boolean
  actualSent: boolean
  preSendReason: 'prepared-mismatch' | 'actual-mismatch' | 'authority-lost' | undefined
}

/**
 * P02-30 single-turn adapter around the frozen runtime driver. Every tool
 * batch resolves to host handoff and the dispatcher always rejects; the
 * control layer alone decides how to persist and execute the proposal.
 */

export function createLifecycleModelExecution(options: LifecycleModelExecutionOptions): LifecycleModelExecutionPort {
  const preparedStates = new WeakMap<object, PreparedState>()
  const realOptions = 'modelService' in options ? options : undefined
  const syntheticOptions = realOptions === undefined ? (options as LifecycleSyntheticModelExecutionOptions) : undefined
  const modelSource = realOptions === undefined ? syntheticOptions!.syntheticModel.model : realOptions.modelService.model

  const prepare = async (input: {
    readonly scope: TrustedScope
    readonly runId: RunId
    readonly conversationId: ConversationId
    readonly owner: ExecutionOwner
    readonly committedProgress: ProgressPosition
    readonly attemptId: string
    readonly context: ModelContextBody
    readonly routes?: readonly NormalizedRouteHint[]
  }) => {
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
      parameters: definition.parameters,
    }))
    const projection = projectSessionEntries(entries, {
      systemSections: [],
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
    const state: PreparedState = {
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
      prepared,
      consumed: false,
      streamEntered: false,
      responded: false,
      actualSent: false,
      preSendReason: undefined,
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

    const failureMessage = (reason: 'actual-mismatch' | 'authority-lost'): Record<string, unknown> => ({
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      api: state.modelInfo.api,
      provider: state.modelInfo.provider,
      model: state.modelInfo.id,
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
    const failureStream = (reason: 'actual-mismatch' | 'authority-lost') => {
      state.preSendReason = reason
      const stream = createLocalStream()
      const failed = failureMessage(reason)
      stream.push({ type: 'start', partial: failed })
      stream.push({ type: 'done', reason: 'error', message: failed })
      return stream
    }
    const actualModel = (model: unknown): { readonly id: string; readonly provider: string; readonly api: string } | undefined => readModelInfo(model)
    const payloadDigest = (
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

    const streamFn = async (_model: unknown, piContext: unknown, streamOptions?: unknown) => {
      if (state.streamEntered) {
        const stream = createLocalStream()
        stream.push({ type: 'error', error: new Error('duplicate stream entry') })
        return stream
      }
      state.streamEntered = true
      const initialCapture = captureActualTranscript(piContext as { readonly messages?: unknown })
      if (initialCapture === undefined) return failureStream('actual-mismatch')
      const initialModel = actualModel(_model)
      if (initialModel === undefined) return failureStream('actual-mismatch')
      const initialModelRef = canonicalJsonV1({ api: initialModel.api, model: initialModel.id, provider: initialModel.provider })
      let initialComputed: ReturnType<typeof payloadDigest>
      try {
        initialComputed = payloadDigest(initialCapture, initialModel, initialModelRef)
      } catch {
        return failureStream('actual-mismatch')
      }
      if (
        initialComputed.modelRef !== state.modelRef ||
        initialComputed.toolCatalogRevision !== state.toolCatalogRevision ||
        initialComputed.digest !== state.contextDigest ||
        !valuesEqual(initialCapture, state.snapshot)
      ) {
        return failureStream('actual-mismatch')
      }
      const values = {
        modelRef: initialComputed.modelRef,
        contextDigest: initialComputed.digest,
        toolCatalogRevision: initialComputed.toolCatalogRevision,
      }
      let gateResult
      try {
        gateResult = await input.beforeSend(values)
      } catch {
        return failureStream('authority-lost')
      }
      if (gateResult === null || typeof gateResult !== 'object' || gateResult.ok !== true) return failureStream('authority-lost')
      if (typeof gateResult.finalGate !== 'function') return failureStream('authority-lost')
      const finalGate: () => boolean = gateResult.finalGate
      let realBoundStream: ReturnType<typeof createBoundModelStream> | undefined
      if (realOptions !== undefined) {
        const permit = realOptions.claimModelGrant({ scope: state.scope, runId: state.runId, attemptId: state.attemptId })
        if (permit === undefined) return failureStream('authority-lost')
        realBoundStream = createBoundModelStream(
          realOptions.modelService,
          permit,
          () => {
            state.actualSent = true
            state.responded = true
          },
          () => failureStream('authority-lost') as never,
          realOptions.modelOutbound === undefined
            ? undefined
            : {
                target: `/runs/${state.runId}/model/attempts/${state.attemptId}`,
                requestDigest: initialComputed.digest,
                baseUrl: realOptions.modelOutbound.baseUrl,
                clock: realOptions.modelOutbound.clock,
              }
        )
      }
      const frozenActual = freezeValue({
        runId: state.runId,
        attemptId: state.attemptId,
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
      if (finalCapture === undefined) return failureStream('actual-mismatch')
      const finalModel = actualModel(_model)
      if (finalModel === undefined) return failureStream('actual-mismatch')
      const finalModelRef = canonicalJsonV1({ api: finalModel.api, model: finalModel.id, provider: finalModel.provider })
      let finalComputed: ReturnType<typeof payloadDigest>
      try {
        finalComputed = payloadDigest(finalCapture, finalModel, finalModelRef)
      } catch {
        return failureStream('actual-mismatch')
      }
      if (
        finalComputed.modelRef !== state.modelRef ||
        finalComputed.toolCatalogRevision !== state.toolCatalogRevision ||
        finalComputed.digest !== state.contextDigest ||
        !valuesEqual(finalCapture, state.snapshot)
      ) {
        return failureStream('actual-mismatch')
      }
      let gatePassed: boolean
      try {
        gatePassed = finalGate() === true
      } catch {
        gatePassed = false
      }
      if (!gatePassed) return failureStream('authority-lost')
      if (realOptions !== undefined) {
        return await realBoundStream!(_model as never, piContext as never, streamOptions as never)
      }
      state.actualSent = true
      state.responded = true
      const stream = createLocalStream()
      void Promise.resolve(
        syntheticOptions!.syntheticModel.respond({
          scope: state.scope,
          runId: state.runId,
          attemptId: state.attemptId,
          model: finalModel,
          modelRef: finalComputed.modelRef,
          contextDigest: finalComputed.digest,
          toolCatalogRevision: finalComputed.toolCatalogRevision,
          system: finalCapture.system,
          messages: finalCapture.messages,
          tools: finalCapture.tools,
        })
      ).then(
        (rawMessage) => {
          const message = rawMessage as { readonly stopReason?: string; readonly content?: unknown }
          stream.push({ type: 'start', partial: message })
          const reason =
            message.stopReason === 'toolUse'
              ? 'toolUse'
              : message.stopReason === 'length'
                ? 'length'
                : message.stopReason === 'aborted'
                  ? 'aborted'
                  : message.stopReason === 'error'
                    ? 'error'
                    : 'stop'
          stream.push({ type: 'done', reason, message })
        },
        () => {
          const failed = {
            role: 'assistant',
            content: [{ type: 'text', text: '' }],
            api: state.modelInfo.api,
            provider: state.modelInfo.provider,
            model: state.modelInfo.id,
            stopReason: 'error',
            errorMessage: 'synthetic model error',
            timestamp: Date.now(),
            usage: {
              input: 0,
              output: 0,
              totalTokens: 0,
              cacheRead: 0,
              cacheWrite: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
          }
          stream.push({ type: 'start', partial: failed })
          stream.push({ type: 'done', reason: 'error', message: failed })
        }
      )
      return stream
    }
    let result
    try {
      result = await createAgentSliceDriver().run({
        projection: {
          systemSections: [],
          system: state.snapshot.system,
          tools: state.snapshot.tools as never,
          messages: state.snapshot.messages as never,
          model: { model: state.modelInfo.id, provider: state.modelInfo.provider, api: state.modelInfo.api },
        },
        model: modelSource as never,
        streamFn: streamFn as never,
        coordinator: { reportFact() {} },
        toolBoundary: {
          resolveBatch(calls) {
            return calls.map(() => ({ route: 'host' as const, reason: 'control-batch-handoff' }))
          },
        },
        dispatcher: {
          async dispatch() {
            return { outcome: 'not_dispatched', operationId: '', inputVersion: 1, reason: 'control-batch-handoff' } as never
          },
        },
        assistantEntryId: `entry_${randomUUID()}`,
      })
    } catch {
      if (!state.actualSent) return { kind: 'pre-send', reason: state.preSendReason ?? 'actual-mismatch' }
      return { kind: 'stopped', reason: 'invalid-proposal' }
    }
    if (!state.actualSent) return { kind: 'pre-send', reason: state.preSendReason ?? 'actual-mismatch' }
    if (result.status === 'model_length') return { kind: 'stopped', reason: 'model-length' }
    if (result.status === 'model_error') return { kind: 'stopped', reason: 'model-error' }
    if (result.status === 'aborted') return { kind: 'stopped', reason: 'aborted' }
    if (result.status !== 'turn' || result.assistant === undefined) return { kind: 'stopped', reason: 'invalid-proposal' }
    if (result.toolBatch !== undefined && result.toolBatch.disposition !== 'host_required') {
      return { kind: 'stopped', reason: 'invalid-proposal' }
    }
    const assistantCalls = result.assistant.toolCalls ?? []
    if (result.toolBatch !== undefined) {
      const batchIds = result.toolBatch.calls.map((call) => call.toolCallId)
      if (batchIds.length !== assistantCalls.length) return { kind: 'stopped', reason: 'invalid-proposal' }
      for (let index = 0; index < batchIds.length; index += 1) {
        if (batchIds[index] !== assistantCalls[index]!.toolCallId) return { kind: 'stopped', reason: 'invalid-proposal' }
      }
    }
    const calls: LifecycleProposedCall[] = assistantCalls.map((call) => ({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      arguments: call.arguments as Readonly<Record<string, unknown>>,
    }))
    const handoff: LifecycleModelHandoff = {
      kind: 'proposal',
      assistant: {
        entryId: `entry_${randomUUID()}`,
        text: result.assistant.text,
        calls,
      },
      attemptId: state.attemptId,
    }
    return handoff
  }

  return {
    prepare,
    startOrResume,
    async deliverContinuation(input) {
      void input
    },
  }
}
