import { LodestarError, type EventStreamCursor, type LodestarClient } from '@eosway/lodestar-client'
import {
  isRunTerminal,
  type ApprovalWaitView,
  type ArchiveConversationResponse,
  type CancelRunResponse,
  type CreateRunRequest,
  type DecisionAction,
  type DecisionView,
  type InputSubmissionView,
  type InputWaitView,
  type OperationView,
  type RenameConversationResponse,
  type RunEvent,
  type RunFailure,
  type RunSnapshot,
  type RunStatus,
  type RunTerminalStatus,
  type RunView,
  type SessionEntryView,
  type TransientDeltaFrame,
  type WaitView,
} from '@eosway/lodestar-spec'
import { computed, getCurrentScope, onScopeDispose, ref, shallowRef } from 'vue'

import type {
  AttachRunOptions,
  LodestarMessage,
  LodestarPendingToolCall,
  LodestarStreamingMessage,
  LodestarToolState,
  LodestarUiError,
  RestoreConversationOptions,
  StartRunOptions,
  SubmitFormOptions,
  UseLodestarTaskRun,
  UseLodestarTaskRunOptions,
} from './types.js'

import { buildToolStates, projectEntries, uiError } from './run/index.js'

const HISTORY_PAGE_LIMIT = 100
const HISTORY_MAX_PAGES = 50

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

function isAborted(caught: unknown): boolean {
  return (caught instanceof LodestarError && caught.code === 'ABORTED') || (caught instanceof Error && caught.name === 'AbortError')
}

function lastEntrySeq(entries: readonly SessionEntryView[]): number | undefined {
  let last: number | undefined
  for (const entry of entries) {
    if (last === undefined || entry.seq > last) last = entry.seq
  }
  return last
}

interface ActiveSession {
  readonly generation: number
  conversationId?: string
  runId: string
  readonly controller: AbortController
  cursor?: EventStreamCursor
  snapshotReady: boolean
  committed: boolean
  cancelled: boolean
  readonly follow: boolean
  readonly buffer: Array<{ readonly event: RunEvent; readonly live: boolean }>
  readonly deltas: TransientDeltaFrame[]
  lastAppliedSeq: number
  snapshot?: RunSnapshot
  entries: SessionEntryView[]
  streamError?: LodestarUiError
  live: boolean
  streamEnded: boolean
  terminalPending?: boolean
  activeAttemptId?: string
  readonly retiredAttempts: Set<string>
  readonly takenOverToolCalls: Set<string>
  readonly seenActions: { readonly navigate: Set<string>; readonly highlight: Set<string>; readonly toast: Set<string> }
}

type CommitMode = 'replace' | 'attach' | 'start'
type UiActionKind = 'navigate' | 'highlight' | 'toast'

export function useLodestarTaskRun(client: LodestarClient, options: UseLodestarTaskRunOptions = {}): UseLodestarTaskRun {
  const run = shallowRef<RunView | undefined>()
  const runId = ref<string | undefined>()
  const conversationId = ref<string | undefined>()
  const messages = ref<LodestarMessage[]>([])
  const streaming = ref<Record<string, LodestarStreamingMessage>>({})
  const operations = ref<OperationView[]>([])
  const waits = ref<WaitView[]>([])
  const historyEntries = ref<SessionEntryView[]>([])
  const decisions = ref<Record<string, DecisionView>>({})
  const submissions = ref<Record<string, InputSubmissionView>>({})
  const waitErrors = ref<Record<string, LodestarUiError>>({})
  const error = ref<LodestarUiError | undefined>()
  const pendingToolMap = ref<Record<string, LodestarPendingToolCall>>({})

  let generation = 0
  let active: ActiveSession | undefined
  let staging: ActiveSession | undefined
  let pendingEcho: LodestarMessage | undefined
  const completedMessages = new Map<string, LodestarMessage>()
  let pendingEchoCounter = 0
  let historyToken = 0
  let historyAppliedToken = 0
  const entryMessageIds = new Map<string, string>()
  let followInFlight: { readonly generation: number; promise: Promise<void> } | undefined
  const followHandled = new Set<string>()

  const status = computed<RunStatus | undefined>(() => run.value?.status)
  const terminalStatus = computed<RunTerminalStatus | undefined>(() => {
    const current = status.value
    return current !== undefined && isRunTerminal(current) ? current : undefined
  })
  const isTerminal = computed<boolean>(() => terminalStatus.value !== undefined)
  const cancelling = computed<boolean>(() => {
    const current = status.value
    return run.value?.cancelRequestedAt !== undefined && current !== undefined && !isRunTerminal(current)
  })
  const failure = computed<RunFailure | undefined>(() => run.value?.failure)
  const lastEventSeq = computed<number>(() => run.value?.lastEventSeq ?? 0)
  const streamingMessages = computed<LodestarStreamingMessage[]>(() => Object.values(streaming.value))
  const projection = computed(() => projectEntries(historyEntries.value))
  const tools = computed<LodestarToolState[]>(() => buildToolStates(operations.value, waits.value, projection.value))
  const pendingToolCalls = computed<LodestarPendingToolCall[]>(() =>
    Object.values(pendingToolMap.value).sort(
      (left, right) => left.index - right.index || left.messageId.localeCompare(right.messageId) || left.toolCallId.localeCompare(right.toolCallId)
    )
  )
  const approvalWaits = computed<ApprovalWaitView[]>(() => waits.value.filter((wait): wait is ApprovalWaitView => wait.kind === 'approval'))
  const inputWaits = computed<InputWaitView[]>(() => waits.value.filter((wait): wait is InputWaitView => wait.kind === 'input'))

  function stale(myGeneration: number): boolean {
    return myGeneration !== generation
  }

  function clearStreaming(): void {
    streaming.value = {}
  }

  function clearStreamingForRun(targetRunId: string): void {
    const remaining = Object.fromEntries(Object.entries(streaming.value).filter(([, message]) => message.runId !== targetRunId))
    if (Object.keys(remaining).length !== Object.keys(streaming.value).length) streaming.value = remaining
  }

  function clearPendingToolCalls(): void {
    pendingToolMap.value = {}
  }

  function removePendingToolCall(toolCallId: string): void {
    if (!Object.prototype.hasOwnProperty.call(pendingToolMap.value, toolCallId)) return
    const next = { ...pendingToolMap.value }
    delete next[toolCallId]
    pendingToolMap.value = next
  }

  function markTakenOver(session: ActiveSession, toolCallId: string | undefined): void {
    if (toolCallId === undefined) return
    session.takenOverToolCalls.add(toolCallId)
    removePendingToolCall(toolCallId)
  }

  function resetSeenActions(session: ActiveSession): void {
    session.seenActions.navigate.clear()
    session.seenActions.highlight.clear()
    session.seenActions.toast.clear()
  }

  function emitUiAction(session: ActiveSession, kind: UiActionKind, operationId: string, invoke: () => void): void {
    const seen = session.seenActions[kind]
    if (seen.has(operationId)) return
    seen.add(operationId)
    try {
      invoke()
    } catch {
      // 应用回调失败不能打断事件流处理。
    }
  }

  function activateToolAttempt(session: ActiveSession, attemptId: string): boolean {
    if (session.activeAttemptId === attemptId) return true
    if (session.retiredAttempts.has(attemptId)) return false
    if (session.activeAttemptId !== undefined) {
      const retired = session.activeAttemptId
      session.retiredAttempts.add(retired)
      const remaining = Object.entries(streaming.value).filter(([, message]) => message.runId !== session.runId || message.attemptId !== retired)
      if (remaining.length !== Object.keys(streaming.value).length) streaming.value = Object.fromEntries(remaining)
    }
    session.activeAttemptId = attemptId
    clearPendingToolCalls()
    resetSeenActions(session)
    return true
  }

  function clearWaitFeedback(): void {
    decisions.value = {}
    submissions.value = {}
    waitErrors.value = {}
  }

  function abortSessions(): void {
    if (staging !== undefined) {
      staging.cancelled = true
      staging.controller.abort()
      staging = undefined
    }
    if (active !== undefined) {
      active.cancelled = true
      active.controller.abort()
      active = undefined
    }
  }

  function stopActive(): void {
    generation += 1
    abortSessions()
    followInFlight = undefined
  }

  // 入口先领代并中止上一轮订阅；公开屏幕保留到 commit 成功后才替换。
  function beginGeneration(): number {
    const next = (generation += 1)
    abortSessions()
    if (followInFlight !== undefined && followInFlight.generation !== next) followInFlight = undefined
    return next
  }

  function createStaging(myGeneration: number, targetConversationId: string | undefined, follow: boolean): ActiveSession {
    const session: ActiveSession = {
      generation: myGeneration,
      ...(targetConversationId === undefined ? {} : { conversationId: targetConversationId }),
      runId: '',
      controller: new AbortController(),
      snapshotReady: false,
      committed: false,
      cancelled: false,
      follow,
      buffer: [],
      deltas: [],
      lastAppliedSeq: 0,
      entries: [],
      live: false,
      streamEnded: false,
      retiredAttempts: new Set<string>(),
      takenOverToolCalls: new Set<string>(),
      seenActions: { navigate: new Set<string>(), highlight: new Set<string>(), toast: new Set<string>() },
    }
    staging = session
    return session
  }

  function isCurrentStaging(session: ActiveSession): boolean {
    return staging === session && !session.cancelled && !stale(session.generation)
  }

  function releaseStaging(session: ActiveSession): void {
    if (staging === session) staging = undefined
    if (!session.committed) {
      session.cancelled = true
      session.controller.abort()
    }
  }

  function dropConversationView(): void {
    historyEntries.value = []
    messages.value = []
    pendingEcho = undefined
    completedMessages.clear()
    entryMessageIds.clear()
    clearStreaming()
    clearPendingToolCalls()
  }

  function clearRunScoped(): void {
    run.value = undefined
    operations.value = []
    waits.value = []
    clearWaitFeedback()
    clearPendingToolCalls()
  }

  function clearAll(): void {
    stopActive()
    runId.value = undefined
    conversationId.value = undefined
    clearRunScoped()
    dropConversationView()
    followHandled.clear()
    error.value = undefined
  }

  function applySnapshot(snapshot: RunSnapshot, preserveConversation: boolean): void {
    if (!preserveConversation) {
      const snapshotConversation = snapshot.run.conversationId
      if (snapshotConversation !== conversationId.value) {
        conversationId.value = snapshotConversation
        dropConversationView()
      }
    }
    run.value = snapshot.run
    if (isRunTerminal(snapshot.run.status)) clearStreamingForRun(snapshot.run.id)
    waits.value = [...snapshot.waits]
    operations.value = [...snapshot.operations]
    if (active !== undefined) {
      for (const operation of snapshot.operations) markTakenOver(active, operation.toolCallId)
    }
    clearPendingToolCalls()
  }

  function applyHistory(entries: readonly SessionEntryView[]): void {
    historyEntries.value = [...entries]
    const projectedConversation = projectEntries(entries)
    const projected = projectedConversation.messages.map((message) => {
      if (message.role !== 'assistant') return message
      const known = entryMessageIds.get(message.id)
      return known === undefined ? message : { ...message, messageId: known }
    })
    const merged = [...projected]
    for (const [entryId, completed] of [...completedMessages.entries()]) {
      const landed = projected.some(
        (message) =>
          message.id === entryId || (completed.messageId !== undefined && (message.id === completed.messageId || message.messageId === completed.messageId))
      )
      if (landed) completedMessages.delete(entryId)
      else merged.push(completed)
    }
    let next = merged
    if (pendingEcho !== undefined) {
      const landed = merged.some((message) => message.role === 'user' && message.text === pendingEcho?.text && message.runId === pendingEcho?.runId)
      if (landed) pendingEcho = undefined
      else next = [...projected, pendingEcho]
    }
    messages.value = next
    const settled = new Set<string>()
    for (const message of projected) {
      if (message.role !== 'assistant') continue
      settled.add(message.id)
      if (message.messageId !== undefined) settled.add(message.messageId)
    }
    const remaining = Object.fromEntries(Object.entries(streaming.value).filter(([key]) => !settled.has(key)))
    streaming.value = remaining
    if (active !== undefined) {
      for (const call of projectedConversation.calls) markTakenOver(active, call.toolCallId)
    }
  }

  async function fetchAllEntries(targetConversationId: string, startAfterSeq?: number): Promise<SessionEntryView[]> {
    const entries: SessionEntryView[] = []
    let afterSeq = startAfterSeq
    for (let pageNumber = 0; pageNumber < HISTORY_MAX_PAGES; pageNumber += 1) {
      const page = await client.listConversationItems(targetConversationId, {
        ...(afterSeq === undefined ? {} : { afterSeq }),
        limit: HISTORY_PAGE_LIMIT,
      })
      entries.push(...page.entries)
      if (page.nextAfterSeq === null) return entries
      if (afterSeq !== undefined && page.nextAfterSeq <= afterSeq) {
        throw new LodestarError('HTTP_ERROR', 'N9 pagination cursor did not advance')
      }
      if (page.nextAfterSeq === afterSeq) {
        throw new LodestarError('HTTP_ERROR', 'N9 pagination cursor did not advance')
      }
      afterSeq = page.nextAfterSeq
    }
    throw new LodestarError('HTTP_ERROR', 'N9 pagination exceeded max pages')
  }

  async function syncEntries(myGeneration: number): Promise<void> {
    const targetConversationId = conversationId.value
    if (targetConversationId === undefined) return
    const token = (historyToken += 1)
    try {
      const entries = await fetchAllEntries(targetConversationId)
      if (stale(myGeneration) || conversationId.value !== targetConversationId || token < historyAppliedToken) return
      historyAppliedToken = token
      applyHistory(entries)
    } catch (caught) {
      if (stale(myGeneration) || conversationId.value !== targetConversationId || token < historyAppliedToken || isAborted(caught)) return
      error.value = uiError(caught)
    }
  }

  function applyDelta(session: ActiveSession, frame: TransientDeltaFrame): void {
    if (frame.runId !== runId.value) return
    if (run.value !== undefined && isRunTerminal(run.value.status)) return
    if (frame.type === 'message.delta') {
      if (frame.attemptId !== undefined && !activateToolAttempt(session, frame.attemptId)) return
      const settled = messages.value.some(
        (message) => message.role === 'assistant' && (message.id === frame.messageId || message.messageId === frame.messageId)
      )
      if (settled) return
      const existing = streaming.value[frame.messageId]
      const resetForAttempt =
        existing !== undefined && frame.attemptId !== undefined && existing.attemptId !== undefined && frame.attemptId !== existing.attemptId
      const attemptId = frame.attemptId ?? existing?.attemptId
      streaming.value = {
        ...streaming.value,
        [frame.messageId]: {
          messageId: frame.messageId,
          runId: frame.runId,
          text: `${resetForAttempt ? '' : (existing?.text ?? '')}${frame.text}`,
          ...(attemptId === undefined ? {} : { attemptId }),
        },
      }
      return
    }
    if (!activateToolAttempt(session, frame.attemptId)) return
    switch (frame.type) {
      case 'tool.call.generated': {
        if (session.takenOverToolCalls.has(frame.toolCallId)) return
        if (operations.value.some((operation) => operation.toolCallId === frame.toolCallId)) {
          markTakenOver(session, frame.toolCallId)
          return
        }
        const placeholder: LodestarPendingToolCall = {
          toolCallId: frame.toolCallId,
          runId: frame.runId,
          attemptId: frame.attemptId,
          messageId: frame.messageId,
          index: frame.index,
          toolName: frame.toolName,
          ...(frame.title === undefined ? {} : { title: frame.title }),
        }
        pendingToolMap.value = { ...pendingToolMap.value, [frame.toolCallId]: placeholder }
        return
      }
      case 'ui.highlight.issued': {
        emitUiAction(session, 'highlight', frame.operationId, () => options.onHighlight?.(frame))
        return
      }
      case 'ui.toast.issued': {
        emitUiAction(session, 'toast', frame.operationId, () => options.onToast?.(frame))
        return
      }
    }
  }

  function applyDecisionReceipt(receipt: DecisionView): void {
    decisions.value = { ...decisions.value, [receipt.waitId]: receipt }
    waits.value = waits.value.map((wait): WaitView => {
      if (wait.id !== receipt.waitId || wait.status !== 'open' || wait.kind !== 'approval') return wait
      return {
        ...wait,
        status: receipt.action === 'approve' ? 'approved' : 'rejected',
        decisionId: receipt.id,
        resolvedAt: receipt.decidedAt,
      }
    })
  }

  function applySubmissionReceipt(receipt: InputSubmissionView): void {
    submissions.value = { ...submissions.value, [receipt.waitId]: receipt }
    const validationFailed = (receipt.missing?.length ?? 0) > 0
    if (validationFailed) return
    waits.value = waits.value.map((wait): WaitView =>
      wait.kind === 'input' && wait.id === receipt.waitId && wait.status === 'open' ? { ...wait, status: 'submitted', resolvedAt: receipt.submittedAt } : wait
    )
  }

  function upsertWait(wait: WaitView): void {
    const index = waits.value.findIndex((candidate) => candidate.id === wait.id)
    if (index >= 0) {
      const next = [...waits.value]
      next[index] = wait
      waits.value = next
    } else {
      waits.value = [...waits.value, wait]
    }
  }

  function upsertOperation(operation: OperationView): void {
    const index = operations.value.findIndex((candidate) => candidate.id === operation.id)
    if (index >= 0) {
      const next = [...operations.value]
      next[index] = operation
      operations.value = next
    } else {
      operations.value = [...operations.value, operation]
    }
  }

  function scheduleFollow(myGeneration: number, finishedRunId: string): Promise<void> | undefined {
    const session = active
    if (session === undefined || session.runId !== finishedRunId || !session.follow) return undefined
    if (followInFlight !== undefined) return followInFlight.promise
    const key = `${myGeneration}:${finishedRunId}`
    if (followHandled.has(key)) return undefined
    const targetConversationId = conversationId.value ?? run.value?.conversationId
    if (targetConversationId === undefined) return undefined
    followHandled.add(key)
    const flight: { readonly generation: number; promise: Promise<void> } = { generation: myGeneration, promise: Promise.resolve() }
    const promise = (async () => {
      try {
        if (stale(myGeneration) || active !== session) return
        let detail
        try {
          detail = await client.getConversation(targetConversationId)
        } catch (caught) {
          if (!stale(myGeneration) && active === session && !isAborted(caught)) error.value = uiError(caught)
          return
        }
        if (stale(myGeneration) || active !== session) return
        const nextRunId = detail.conversation.activeRunId
        if (nextRunId === undefined || nextRunId === finishedRunId) return
        await attachFollowedRun(nextRunId)
      } finally {
        if (followInFlight === flight) followInFlight = undefined
      }
    })()
    flight.promise = promise
    followInFlight = flight
    return promise
  }

  async function refreshRunAuthority(myGeneration: number, targetRunId: string, exposeError: boolean): Promise<void> {
    try {
      const view = await client.getRun(targetRunId)
      if (stale(myGeneration) || runId.value !== targetRunId) return
      const currentStatus = run.value?.status
      // run.finished 已经给出终态时，不允许更旧的 RunView 把它降回非终态。
      if (currentStatus !== undefined && isRunTerminal(currentStatus) && !isRunTerminal(view.status)) return
      run.value = view
      if (isRunTerminal(view.status)) {
        clearStreamingForRun(targetRunId)
        clearPendingToolCalls()
        void scheduleFollow(myGeneration, targetRunId)
      }
    } catch (caught) {
      if (exposeError && !stale(myGeneration) && !isAborted(caught)) error.value = uiError(caught)
    }
  }

  async function reconcileAfterFinish(myGeneration: number, targetRunId: string): Promise<void> {
    await refreshRunAuthority(myGeneration, targetRunId, false)
    if (stale(myGeneration)) return
    await syncEntries(myGeneration)
  }

  const terminalReconciles = new Map<string, Promise<void>>()
  const terminalReconciled = new Set<string>()
  function scheduleTerminalReconcile(myGeneration: number, targetRunId: string): Promise<void> | undefined {
    const key = `${myGeneration}:${targetRunId}`
    if (terminalReconciled.has(key)) return undefined
    const existing = terminalReconciles.get(key)
    if (existing !== undefined) return existing
    const promise: Promise<void> = (async () => {
      if (stale(myGeneration)) return
      await reconcileAfterFinish(myGeneration, targetRunId)
      if (!stale(myGeneration)) terminalReconciled.add(key)
    })().finally(() => {
      terminalReconciles.delete(key)
    })
    terminalReconciles.set(key, promise)
    return promise
  }

  function applyPersistent(session: ActiveSession, event: RunEvent, live: boolean): void {
    if (session.cancelled || !session.committed || active !== session || session.runId !== runId.value) return
    // 持久事件只按自己的 seq 推进游标；重复事件不重复追加、不二次结算。
    if (event.seq <= session.lastAppliedSeq) return
    session.lastAppliedSeq = event.seq
    if (run.value !== undefined && event.seq > run.value.lastEventSeq) {
      run.value = { ...run.value, lastEventSeq: event.seq }
    }

    switch (event.type) {
      case 'run.status': {
        const payload = event.payload
        if (run.value === undefined) {
          void refreshRunAuthority(session.generation, session.runId, false)
          break
        }
        const previous = run.value
        const { authorization: _ignoredAuthorization, cancelRequestedAt: _ignoredCancel, ...baseRun } = previous
        void _ignoredAuthorization
        void _ignoredCancel
        run.value = {
          ...baseRun,
          status: payload.status,
          waitingCount: payload.waitingCount,
          updatedAt: event.at,
          ...(payload.cancelRequestedAt === undefined ? {} : { cancelRequestedAt: payload.cancelRequestedAt }),
          ...(payload.authorization === undefined ? {} : { authorization: payload.authorization }),
        }
        break
      }
      case 'run.finished': {
        const payload = event.payload
        if (run.value !== undefined) {
          run.value = {
            ...run.value,
            status: payload.status,
            updatedAt: event.at,
            endedAt: run.value.endedAt ?? event.at,
            ...(payload.answer === undefined ? {} : { answer: payload.answer }),
            ...(payload.failure === undefined ? {} : { failure: payload.failure }),
            ...(payload.cancelRequestedAt === undefined ? {} : { cancelRequestedAt: payload.cancelRequestedAt }),
          }
        }
        // run.finished 是终态边界：该 run 未落定的瞬态气泡一律作废，其他 run 的气泡不受影响。
        clearStreamingForRun(session.runId)
        clearPendingToolCalls()
        if (run.value !== undefined) {
          const { authorization: _ignoredAuthorization, ...baseRun } = run.value
          void _ignoredAuthorization
          run.value = baseRun
        }
        session.terminalPending = true
        const reconcileGeneration = session.generation
        const reconcileRunId = session.runId
        queueMicrotask(() => {
          if (stale(reconcileGeneration)) return
          const current = active
          if (current === undefined || current.runId !== reconcileRunId) return
          void scheduleTerminalReconcile(reconcileGeneration, reconcileRunId)
        })
        break
      }
      case 'message.completed': {
        const payload = event.payload
        entryMessageIds.set(payload.entryId, payload.messageId)
        const message: LodestarMessage = {
          id: payload.entryId,
          messageId: payload.messageId,
          role: 'assistant',
          text: payload.text,
          runId: event.runId,
          createdAt: event.at,
          ...(conversationId.value === undefined ? {} : { conversationId: conversationId.value }),
        }
        for (const call of payload.toolCalls ?? []) markTakenOver(session, call.toolCallId)
        completedMessages.set(payload.entryId, message)
        const index = messages.value.findIndex((candidate) => candidate.id === payload.entryId)
        if (index >= 0) {
          const next = [...messages.value]
          next[index] = message
          messages.value = next
        } else {
          messages.value = [...messages.value, message]
        }
        const remaining = { ...streaming.value }
        delete remaining[payload.messageId]
        streaming.value = remaining
        void syncEntries(session.generation)
        break
      }
      case 'operation.updated': {
        upsertOperation(event.payload.operation)
        markTakenOver(session, event.payload.operation.toolCallId)
        break
      }
      case 'wait.opened':
      case 'wait.closed': {
        upsertWait(event.payload.wait)
        break
      }
      case 'decision.recorded': {
        applyDecisionReceipt(event.payload.decision)
        break
      }
      case 'input.submitted': {
        applySubmissionReceipt(event.payload.submission)
        break
      }
      case 'entry.appended': {
        void syncEntries(session.generation)
        break
      }
      case 'ui.navigate.issued': {
        if (!live) break
        emitUiAction(session, 'navigate', event.payload.operationId, () => options.onNavigate?.(event.payload))
        break
      }
    }
  }

  function commitStaged(session: ActiveSession, mode: CommitMode, pendingEchoCandidate?: LodestarMessage): void {
    if (!isCurrentStaging(session)) return
    const snapshot = session.snapshot
    staging = undefined
    if (mode === 'replace') {
      dropConversationView()
      clearRunScoped()
    } else if (mode === 'attach') {
      const snapshotConversation = snapshot?.run.conversationId
      if (snapshotConversation !== conversationId.value) {
        dropConversationView()
        clearRunScoped()
      } else {
        // 同一会话内切换到另一个 run：保留会话视图，只替换 run 作用域。
        clearRunScoped()
      }
    } else {
      const sameConversation = session.conversationId !== undefined && session.conversationId === conversationId.value
      clearRunScoped()
      if (sameConversation) clearStreaming()
      else dropConversationView()
    }

    session.committed = true
    session.snapshotReady = true
    active = snapshot === undefined ? undefined : session
    resetSeenActions(session)
    conversationId.value = session.conversationId
    run.value = snapshot?.run
    runId.value = snapshot === undefined ? undefined : session.runId
    if (snapshot !== undefined) {
      waits.value = [...snapshot.waits]
      operations.value = [...snapshot.operations]
      for (const operation of snapshot.operations) markTakenOver(session, operation.toolCallId)
      session.lastAppliedSeq = snapshot.lastEventSeq
      session.cursor?.alignTo(snapshot.lastEventSeq)
    }
    if (pendingEchoCandidate !== undefined) pendingEcho = pendingEchoCandidate
    const token = (historyToken += 1)
    historyAppliedToken = token
    applyHistory(session.entries)
    const buffered = [...session.buffer]
    session.buffer.length = 0
    for (const entry of buffered) applyPersistent(session, entry.event, entry.live)
    const deltas = [...session.deltas]
    session.deltas.length = 0
    for (const frame of deltas) applyDelta(session, frame)
    if (session.streamError !== undefined) {
      error.value = session.streamError
      session.streamEnded = true
    }
    if (
      (session.terminalPending || run.value?.status === 'completed' || run.value?.status === 'failed' || run.value?.status === 'cancelled') &&
      session.streamEnded
    ) {
      void scheduleTerminalReconcile(session.generation, session.runId)
    } else if (session.streamError !== undefined) {
      void scheduleTerminalReconcile(session.generation, session.runId)
    }
  }

  function startSubscription(session: ActiveSession, targetRunId: string, attachOptions: AttachRunOptions): void {
    void client
      .subscribeEvents(targetRunId, {
        ...(attachOptions.lastEventId === undefined ? {} : { lastEventId: attachOptions.lastEventId }),
        ...(attachOptions.after === undefined ? {} : { after: attachOptions.after }),
        ...(attachOptions.reconnect === undefined ? {} : { reconnect: attachOptions.reconnect }),
        signal: session.controller.signal,
        onStreamReset: () => {
          if (session.cancelled) return
          session.live = false
          session.deltas.length = 0
          if (session.committed && active === session) {
            clearStreamingForRun(targetRunId)
            clearPendingToolCalls()
          }
        },
        onStreamReady: (ready) => {
          if (session.cancelled) return
          session.live = ready.terminal ? false : true
        },
        onEnd: () => {
          if (session.cancelled) return
          session.live = false
          session.streamEnded = true
          if (session.committed) void scheduleTerminalReconcile(session.generation, targetRunId)
        },
        onCursorReady: (cursor) => {
          if (session.cancelled) return
          session.cursor = cursor
          if (session.committed && session.snapshotReady) cursor.alignTo(session.lastAppliedSeq)
        },
        onDelta: (frame) => {
          if (session.cancelled) return
          if (!session.committed) {
            if (stale(session.generation) || staging !== session || frame.runId !== targetRunId) return
            session.deltas.push(frame)
            return
          }
          if (active !== session || frame.runId !== targetRunId) return
          applyDelta(session, frame)
        },
        onEvent: (event) => {
          if (session.cancelled) return
          if (!session.committed) {
            if (stale(session.generation) || staging !== session || event.runId !== targetRunId) return
            session.buffer.push({ event, live: session.live })
            return
          }
          if (active !== session || event.runId !== targetRunId) return
          applyPersistent(session, event, session.live)
        },
      })
      .catch((caught: unknown) => {
        if (session.cancelled) return
        if (!session.committed) {
          if (stale(session.generation) || staging !== session || isAborted(caught)) return
          session.streamError = uiError(caught)
          return
        }
        if (active !== session || isAborted(caught)) return
        session.streamEnded = true
        error.value = uiError(caught)
        void scheduleTerminalReconcile(session.generation, targetRunId)
      })
  }

  async function stageRun(
    session: ActiveSession,
    targetRunId: string,
    attachOptions: AttachRunOptions,
    conversationSource?: { readonly conversationId: string | undefined },
    prefetchedEntries?: readonly SessionEntryView[]
  ): Promise<void> {
    session.runId = targetRunId
    startSubscription(session, targetRunId, attachOptions)
    const snapshot = await client.getSnapshot(targetRunId)
    if (!isCurrentStaging(session)) return
    session.snapshot = snapshot
    session.lastAppliedSeq = snapshot.lastEventSeq
    const targetConversationId = conversationSource !== undefined ? conversationSource.conversationId : snapshot.run.conversationId
    if (targetConversationId === undefined) delete session.conversationId
    else session.conversationId = targetConversationId
    if (targetConversationId !== undefined) {
      let entries: SessionEntryView[]
      const lastPrefetched = prefetchedEntries === undefined ? undefined : lastEntrySeq(prefetchedEntries)
      if (prefetchedEntries !== undefined && lastPrefetched !== undefined) {
        const extra = await fetchAllEntries(targetConversationId, lastPrefetched)
        const extraLast = lastEntrySeq(extra)
        entries = extraLast !== undefined && extraLast > lastPrefetched ? [...prefetchedEntries, ...extra] : [...prefetchedEntries]
      } else {
        entries = await fetchAllEntries(targetConversationId)
      }
      if (!isCurrentStaging(session)) return
      session.entries = entries
    }
  }

  async function start(input: string, startOptions: StartRunOptions = {}): Promise<void> {
    const myGeneration = beginGeneration()
    error.value = undefined
    const targetConversationId = startOptions.conversationId ?? conversationId.value
    const request: CreateRunRequest = {
      input,
      ...(startOptions.routes === undefined ? {} : { routes: startOptions.routes }),
      ...(targetConversationId === undefined ? {} : { conversationId: targetConversationId }),
    }
    const key = startOptions.idempotencyKey ?? newIdempotencyKey()
    let created
    try {
      try {
        created = await client.createRun(request, { idempotencyKey: key })
      } catch (caught) {
        // 只有「没拿到 HTTP 响应」才用同 key 同 body 走 N7 重放；4xx/5xx 是服务端明确表态。
        if (!(caught instanceof LodestarError) || caught.code !== 'NETWORK_ERROR') throw caught
        if (stale(myGeneration)) return
        created = await client.findRunByIdempotencyKey(key, request)
      }
    } catch (caught) {
      if (stale(myGeneration) || isAborted(caught)) return
      error.value = uiError(caught)
      return
    }
    if (stale(myGeneration)) return

    const session = createStaging(myGeneration, created.conversationId, true)
    try {
      await stageRun(session, created.runId, {}, { conversationId: created.conversationId })
      if (!isCurrentStaging(session)) return
      pendingEchoCounter += 1
      const echo: LodestarMessage = {
        id: `pending_user_${pendingEchoCounter}`,
        role: 'user',
        text: input,
        runId: created.runId,
        pending: true,
        ...(created.conversationId === undefined ? {} : { conversationId: created.conversationId }),
      }
      commitStaged(session, 'start', echo)
    } catch (caught) {
      if (stale(myGeneration) || session.cancelled) return
      releaseStaging(session)
      if (!isAborted(caught)) error.value = uiError(caught)
    }
  }

  async function attachRun(targetRunId: string, attachOptions: AttachRunOptions = {}): Promise<void> {
    const myGeneration = beginGeneration()
    error.value = undefined
    if (typeof targetRunId !== 'string' || targetRunId.trim().length === 0) {
      error.value = { code: 'INVALID_ARGUMENT', message: 'runId must not be blank' }
      return
    }
    const session = createStaging(myGeneration, undefined, true)
    try {
      await stageRun(session, targetRunId, attachOptions)
      if (!isCurrentStaging(session)) return
      commitStaged(session, 'attach')
    } catch (caught) {
      if (stale(myGeneration) || session.cancelled) return
      releaseStaging(session)
      if (!isAborted(caught)) error.value = uiError(caught)
    }
  }

  async function attachFollowedRun(nextRunId: string): Promise<void> {
    const myGeneration = beginGeneration()
    error.value = undefined
    const targetConversationId = conversationId.value ?? run.value?.conversationId
    const session = createStaging(myGeneration, targetConversationId, true)
    try {
      await stageRun(session, nextRunId, {}, targetConversationId === undefined ? undefined : { conversationId: targetConversationId })
      if (!isCurrentStaging(session)) return
      commitStaged(session, 'attach')
    } catch (caught) {
      if (stale(myGeneration) || session.cancelled) return
      releaseStaging(session)
      if (!isAborted(caught)) error.value = uiError(caught)
    }
  }

  async function restoreConversation(targetConversationId: string, restoreOptions: RestoreConversationOptions = {}): Promise<void> {
    const myGeneration = beginGeneration()
    error.value = undefined
    if (typeof targetConversationId !== 'string' || targetConversationId.trim().length === 0) {
      error.value = { code: 'INVALID_ARGUMENT', message: 'conversationId must not be blank' }
      return
    }
    const resume = restoreOptions.resume !== false
    const session = createStaging(myGeneration, targetConversationId, resume)
    try {
      const first = await client.getConversation(targetConversationId)
      if (!isCurrentStaging(session)) return
      const firstActive = first.conversation.activeRunId
      if (resume && firstActive !== undefined) {
        await stageRun(session, firstActive, {}, { conversationId: targetConversationId })
        if (!isCurrentStaging(session)) return
        commitStaged(session, 'replace')
        return
      }
      const entries = await fetchAllEntries(targetConversationId)
      if (!isCurrentStaging(session)) return
      session.entries = entries
      if (resume) {
        const second = await client.getConversation(targetConversationId)
        if (!isCurrentStaging(session)) return
        const nextActive = second.conversation.activeRunId
        if (nextActive !== undefined) {
          await stageRun(session, nextActive, {}, { conversationId: targetConversationId }, session.entries)
          if (!isCurrentStaging(session)) return
          commitStaged(session, 'replace')
          return
        }
        const lastSeq = lastEntrySeq(session.entries)
        if (lastSeq !== undefined) {
          const extra = await fetchAllEntries(targetConversationId, lastSeq)
          if (!isCurrentStaging(session)) return
          const extraLast = lastEntrySeq(extra)
          if (extraLast !== undefined && extraLast > lastSeq) session.entries = [...session.entries, ...extra]
        }
      }
      commitStaged(session, 'replace')
    } catch (caught) {
      if (stale(myGeneration) || session.cancelled) return
      releaseStaging(session)
      if (!isAborted(caught)) error.value = uiError(caught)
    }
  }

  async function newConversation(): Promise<string | undefined> {
    const myGeneration = beginGeneration()
    error.value = undefined
    try {
      const created = await client.createConversation()
      if (stale(myGeneration)) return undefined
      dropConversationView()
      clearRunScoped()
      runId.value = undefined
      conversationId.value = created.conversationId
      historyToken += 1
      historyAppliedToken = historyToken
      return created.conversationId
    } catch (caught) {
      if (stale(myGeneration) || isAborted(caught)) return undefined
      error.value = uiError(caught)
      return undefined
    }
  }

  async function renameConversation(targetConversationId: string, title: string): Promise<RenameConversationResponse | undefined> {
    error.value = undefined
    try {
      return await client.renameConversation(targetConversationId, title)
    } catch (caught) {
      error.value = uiError(caught)
      return undefined
    }
  }

  async function archiveConversation(targetConversationId: string, archived: boolean): Promise<ArchiveConversationResponse | undefined> {
    error.value = undefined
    try {
      return await client.archiveConversation(targetConversationId, archived)
    } catch (caught) {
      error.value = uiError(caught)
      return undefined
    }
  }

  async function decideApproval(waitId: string, decision: DecisionAction): Promise<DecisionView | undefined> {
    error.value = undefined
    const myGeneration = generation
    const targetRunId = runId.value
    if (targetRunId === undefined) {
      error.value = { code: 'INVALID_ARGUMENT', message: 'No active run to decide on' }
      return undefined
    }
    try {
      const receipt = await client.decideApproval(targetRunId, waitId, { decision })
      if (stale(myGeneration) || runId.value !== targetRunId) return undefined
      applyDecisionReceipt(receipt)
      const nextWaitErrors = { ...waitErrors.value }
      delete nextWaitErrors[waitId]
      waitErrors.value = nextWaitErrors
      return receipt
    } catch (caught) {
      if (stale(myGeneration) || runId.value !== targetRunId) return undefined
      const failureInfo = uiError(caught)
      error.value = failureInfo
      waitErrors.value = { ...waitErrors.value, [waitId]: failureInfo }
      if (caught instanceof LodestarError && caught.code === 'run_finished') {
        void refreshRunAuthority(myGeneration, targetRunId, false)
      }
      return undefined
    }
  }

  async function submitForm(
    waitId: string,
    values: Readonly<Record<string, unknown>>,
    submitOptions: SubmitFormOptions = {}
  ): Promise<InputSubmissionView | undefined> {
    error.value = undefined
    const myGeneration = generation
    const targetRunId = runId.value
    if (targetRunId === undefined) {
      error.value = { code: 'INVALID_ARGUMENT', message: 'No active run to submit input to' }
      return undefined
    }
    const wait = waits.value.find((candidate) => candidate.id === waitId)
    const inputVersion = submitOptions.inputVersion ?? wait?.inputVersion
    if (inputVersion === undefined) {
      error.value = { code: 'INVALID_ARGUMENT', message: 'No inputVersion available for this wait' }
      return undefined
    }
    const idempotencyKey = submitOptions.idempotencyKey ?? wait?.operationId
    try {
      const receipt = await client.submitForm(targetRunId, waitId, {
        inputVersion,
        values,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      })
      if (stale(myGeneration) || runId.value !== targetRunId) return undefined
      applySubmissionReceipt(receipt)
      const nextWaitErrors = { ...waitErrors.value }
      delete nextWaitErrors[waitId]
      waitErrors.value = nextWaitErrors
      return receipt
    } catch (caught) {
      if (stale(myGeneration) || runId.value !== targetRunId) return undefined
      const failureInfo = uiError(caught)
      // 409 idempotency_key_conflict 等 HTTP 失败是编程错误：不写 submissions、不把等待标为已提交。
      error.value = failureInfo
      waitErrors.value = { ...waitErrors.value, [waitId]: failureInfo }
      return undefined
    }
  }

  async function cancel(): Promise<CancelRunResponse | undefined> {
    error.value = undefined
    const myGeneration = generation
    const targetRunId = runId.value
    if (targetRunId === undefined) return undefined
    try {
      const receipt = await client.cancelRun(targetRunId)
      if (stale(myGeneration) || runId.value !== targetRunId) return undefined
      if (run.value !== undefined) {
        run.value = { ...run.value, cancelRequestedAt: receipt.cancelRequestedAt }
      }
      return receipt
    } catch (caught) {
      if (stale(myGeneration) || runId.value !== targetRunId) return undefined
      error.value = uiError(caught)
      if (caught instanceof LodestarError && caught.code === 'run_finished') {
        void refreshRunAuthority(myGeneration, targetRunId, false)
      }
      return undefined
    }
  }

  function stop(): void {
    void cancel()
  }

  async function reconcile(): Promise<void> {
    const myGeneration = generation
    const targetRunId = runId.value
    if (targetRunId === undefined) return
    try {
      const snapshot = await client.getSnapshot(targetRunId)
      if (stale(myGeneration) || runId.value !== targetRunId) return
      const session = active
      if (session !== undefined && session.runId === targetRunId) {
        if (snapshot.lastEventSeq < session.lastAppliedSeq) return
        applySnapshot(snapshot, true)
        session.lastAppliedSeq = snapshot.lastEventSeq
        session.snapshotReady = true
        session.cursor?.alignTo(snapshot.lastEventSeq)
      } else {
        applySnapshot(snapshot, true)
      }
      await syncEntries(myGeneration)
      if (stale(myGeneration) || runId.value !== targetRunId) return
      await refreshRunAuthority(myGeneration, targetRunId, true)
    } catch (caught) {
      if (!stale(myGeneration) && runId.value === targetRunId && !isAborted(caught)) error.value = uiError(caught)
    }
  }

  function reset(): void {
    clearAll()
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      stopActive()
    })
  }

  return {
    client,
    status,
    terminalStatus,
    isTerminal,
    run,
    runId,
    conversationId,
    cancelling,
    failure,
    lastEventSeq,
    messages,
    streamingMessages,
    tools,
    pendingToolCalls,
    waits,
    approvalWaits,
    inputWaits,
    operations,
    decisions,
    submissions,
    waitErrors,
    error,
    start,
    stop,
    cancel,
    reset,
    attachRun,
    newConversation,
    restoreConversation,
    renameConversation,
    archiveConversation,
    decideApproval,
    submitForm,
    reconcile,
  }
}
