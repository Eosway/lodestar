/**
 * 跑批器的等待动作（`turns[].actions`）、N1–N9 客户端形状与 `runsInTurn`。
 *
 * 全部跑在 `node:http` 假内核上：这里验的是跑批器自身的 HTTP 调用与解析，不是模型会不会用工具。
 * 假内核照 W5 收口后的契约搭：
 *
 * 1. 身份是 header 模式三件套，缺一即 401。
 * 2. N2 决定与 N3 补参都在**同一个 run** 内继续，响应是 DecisionView / InputSubmissionView，没有 runId。
 * 3. 旧路由（/capabilities、/items、/items/:id/approval、/forms）只回 404 `not_found`；N10 POST /conversations 是现行产品会话入口。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import {
  actorHeaders,
  cancelRun,
  createConversation,
  decideWait,
  driveTurn,
  fetchEntries,
  fetchRun,
  fetchWaits,
  judgeCase,
  openApprovalWaits,
  openWaits,
  pollRun,
  readRunEvents,
  readSnapshot,
  submitRun,
  submitWaitInput,
  waitForReady,
} from '../lib/eval-runner.mjs'
import { listenLoopbackHttpServer } from '../lib/eval-loopback.mjs'

const APPROVAL_TURN = {
  input: '新增一台设备',
  actions: [{ on: 'pendingApproval', decision: 'approve' }],
}

const INPUT_TURN = {
  input: '新增设备但缺少型号',
  actions: [{ on: 'pendingInput', values: { deviceId: 'D-1' } }],
}

function createFakeKernel(options = {}) {
  const {
    pendingsPerRun = 0,
    alwaysPending = false,
    holdRunning = false,
    legacyDecisionResponse = false,
    spoofRunIdOnDecision = false,
    inputWait = false,
    spoofRunIdOnInput = false,
    entryPageSize = 200,
    paginationMode = 'normal',
    sseMode = 'normal',
  } = options

  const state = {
    runs: new Map(),
    waits: new Map(),
    operations: new Map(),
    entries: [],
    conversations: new Map(),
    decisions: new Map(),
    submissions: new Map(),
    runSeq: 0,
    conversationSeq: 0,
    waitSeq: 0,
    opSeq: 0,
    entrySeq: 0,
    decisionSeq: 0,
    submissionSeq: 0,
    runsPosted: 0,
    requests: [],
    oldRouteHits: [],
    unauthorized: [],
    decisionPosts: [],
    inputPosts: [],
    sseRequests: [],
  }
  const now = () => new Date().toISOString()
  const expiresAt = () => new Date(Date.now() + 60_000).toISOString()
  const openWaitsFor = (runId) => [...state.waits.values()].filter((wait) => wait.runId === runId && wait.status === 'open')
  const createConversationRecord = (body) => {
    state.conversationSeq += 1
    const conversation = {
      id: `conv_${state.conversationSeq}`,
      title: typeof body.title === 'string' ? body.title.trim() : '测试会话',
      createdAt: now(),
    }
    state.conversations.set(conversation.id, conversation)
    return conversation
  }

  const addEntry = (run, fields) => {
    state.entrySeq += 1
    const entry = {
      id: `entry_${state.entrySeq}`,
      conversationId: run.conversationId,
      runId: run.id,
      seq: state.entrySeq,
      createdAt: now(),
      ...fields,
    }
    state.entries.push(entry)
    return entry
  }

  const addEvent = (run, type, payload) => {
    run.lastEventSeq += 1
    run.updatedAt = now()
    return { v: 2, seq: run.lastEventSeq, runId: run.id, type, at: now(), payload }
  }

  const runView = (run) => {
    const view = {
      id: run.id,
      conversationId: run.conversationId,
      actorId: 'eval-runner',
      status: run.status,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      startedAt: run.startedAt,
      waitingCount: openWaitsFor(run.id).length,
      lastEventSeq: run.lastEventSeq,
    }
    if (run.endedAt !== undefined) view.endedAt = run.endedAt
    if (run.cancelRequestedAt !== undefined) view.cancelRequestedAt = run.cancelRequestedAt
    if (run.status === 'completed') {
      const last = [...state.entries]
        .reverse()
        .find((entry) => entry.runId === run.id && entry.kind === 'assistant_message' && typeof entry.text === 'string' && entry.text.length > 0)
      if (last !== undefined) view.answer = last.text
    }
    return view
  }

  const completeRun = (run) => {
    run.status = 'completed'
    run.endedAt = now()
    run.updatedAt = run.endedAt
    addEvent(run, 'run.status', { status: 'completed', waitingCount: 0 })
    addEvent(run, 'run.finished', { status: 'completed' })
  }

  const createWait = (run, kind, toolName) => {
    state.waitSeq += 1
    state.opSeq += 1
    const createdAt = now()
    const waitId = `wait_${state.waitSeq}`
    const operationId = `op_${state.opSeq}`
    const operation = {
      id: operationId,
      runId: run.id,
      toolName,
      toolKind: kind === 'approval' ? 'write' : 'read',
      riskLevel: 'medium',
      status: kind === 'approval' ? 'awaiting_approval' : 'awaiting_input',
      inputVersion: 1,
      argsSummary: '{}',
      createdAt,
      updatedAt: createdAt,
      waitId,
    }
    const wait = {
      id: waitId,
      kind,
      runId: run.id,
      operationId,
      toolName,
      status: 'open',
      inputVersion: 1,
      createdAt,
      expiresAt: expiresAt(),
      ...(kind === 'approval' ? { card: { title: '确认操作', summary: '测试待批' } } : { form: { fields: [{ name: 'deviceId', required: true }] } }),
    }
    state.operations.set(operationId, operation)
    state.waits.set(waitId, wait)
    addEntry(run, {
      kind: 'assistant_message',
      text: '',
      toolCalls: [{ operationId, toolCallId: `call_${operationId}`, toolName, toolKind: operation.toolKind, arguments: '{}' }],
    })
    addEvent(run, 'wait.opened', { waitId, operationId, kind })
    run.status = 'waiting'
    run.updatedAt = now()
    addEvent(run, 'run.status', { status: 'waiting', waitingCount: openWaitsFor(run.id).length })
    return wait
  }

  const createRun = (body) => {
    state.runSeq += 1
    const runId = `run_${state.runSeq}`
    const createdAt = now()
    const conversationId = typeof body.conversationId === 'string' && body.conversationId.length > 0 ? body.conversationId : `conv_local_${runId}`
    if (!state.conversations.has(conversationId)) {
      state.conversations.set(conversationId, { id: conversationId, title: '测试会话', createdAt })
    }
    const run = { id: runId, conversationId, status: 'queued', createdAt, updatedAt: createdAt, startedAt: createdAt, lastEventSeq: 0 }
    state.runs.set(runId, run)
    addEntry(run, { kind: 'user_input', text: String(body.input ?? '') })

    if (holdRunning) {
      run.status = 'running'
      addEvent(run, 'run.status', { status: 'running', waitingCount: 0 })
      return run
    }
    if (inputWait) {
      createWait(run, 'input', 'device.add')
      return run
    }
    const count = alwaysPending ? 1 : pendingsPerRun
    if (count > 0) {
      for (let index = 0; index < count; index += 1) createWait(run, 'approval', 'device.add')
      return run
    }
    addEntry(run, { kind: 'assistant_message', text: '已完成。' })
    completeRun(run)
    return run
  }

  const resolveApproval = (run, wait, op, decision, view) => {
    wait.status = decision === 'approve' ? 'approved' : 'rejected'
    wait.resolvedAt = now()
    op.status = decision === 'approve' ? 'succeeded' : 'rejected'
    op.decisionId = view.id
    op.updatedAt = now()
    addEntry(run, {
      kind: 'tool_result',
      operationId: op.id,
      status: decision === 'approve' ? 'succeeded' : 'rejected',
      text: decision === 'approve' ? '工具执行成功' : '用户驳回',
      truncated: false,
      isError: decision !== 'approve',
    })
    addEntry(run, { kind: 'assistant_message', text: decision === 'approve' ? '已批准并执行。' : '已驳回，未执行。' })
    if (alwaysPending) {
      createWait(run, 'approval', 'device.add')
    } else if (openWaitsFor(run.id).length === 0) {
      completeRun(run)
    }
  }

  const resolveInput = (run, wait, op, values) => {
    state.submissionSeq += 1
    const submission = {
      id: `sub_${state.submissionSeq}`,
      waitId: wait.id,
      operationId: wait.operationId,
      inputVersion: wait.inputVersion + 1,
      operationStatus: 'ready',
      submittedAt: now(),
      submittedBy: 'eval-runner',
    }
    state.submissions.set(`${wait.id}:${wait.inputVersion}`, submission)
    wait.status = 'submitted'
    wait.resolvedAt = now()
    op.status = 'succeeded'
    op.updatedAt = now()
    addEntry(run, {
      kind: 'tool_result',
      operationId: op.id,
      status: 'succeeded',
      text: `补参已提交 ${JSON.stringify(values)}`,
      truncated: false,
      isError: false,
    })
    addEntry(run, { kind: 'assistant_message', text: '已补齐参数并执行。' })
    if (openWaitsFor(run.id).length === 0) completeRun(run)
    return submission
  }

  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', () => {
      const method = request.method ?? 'GET'
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      state.requests.push(`${method} ${path}${url.search}`)

      const send = (status, payload) => {
        const text = JSON.stringify(payload)
        response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
        response.end(text)
      }

      const user = request.headers['x-lodestar-user']
      const auth = request.headers.authorization
      const permissions = request.headers['x-lodestar-permissions']
      if (
        typeof user !== 'string' ||
        !user.startsWith('v1;id=') ||
        typeof auth !== 'string' ||
        auth.length === 0 ||
        typeof permissions !== 'string' ||
        permissions.length === 0
      ) {
        state.unauthorized.push(`${method} ${path}`)
        return send(401, { error: 'missing_identity' })
      }

      const isOldRoute =
        path === '/capabilities' || path === '/forms' || /^\/conversations\/[^/]+\/forms$/.test(path) || /^\/conversations\/[^/]+\/items(?:\/|$)/.test(path)
      if (isOldRoute) {
        state.oldRouteHits.push(`${method} ${path}`)
        return send(404, { error: 'not_found' })
      }

      let parsed = {}
      if (raw.length > 0) {
        try {
          parsed = JSON.parse(raw)
        } catch {
          return send(400, { error: 'invalid_json' })
        }
      }

      if (method === 'POST' && path === '/conversations') {
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return send(400, { error: 'invalid_body' })
        if (Object.keys(parsed).some((key) => key !== 'title')) return send(400, { error: 'invalid_body' })
        if (parsed.title !== undefined) {
          if (typeof parsed.title !== 'string') return send(400, { error: 'invalid_title' })
          const trimmed = parsed.title.trim()
          if (trimmed.length === 0 || Array.from(trimmed).length > 100) return send(400, { error: 'invalid_title' })
        }
        const conversation = createConversationRecord(parsed)
        return send(201, { conversationId: conversation.id, title: conversation.title, createdAt: conversation.createdAt })
      }

      if (method === 'POST' && path === '/runs') {
        state.runsPosted += 1
        if (parsed.conversationId !== undefined) {
          if (typeof parsed.conversationId !== 'string' || parsed.conversationId.length === 0) return send(400, { error: 'invalid_input' })
          if (!state.conversations.has(parsed.conversationId)) return send(404, { error: 'conversation_not_found' })
        }
        const run = createRun(parsed)
        return send(202, parsed.conversationId === undefined ? { runId: run.id } : { runId: run.id, conversationId: run.conversationId })
      }

      const decisionMatch = /^\/runs\/([^/]+)\/waits\/([^/]+)\/decision$/.exec(path)
      if (method === 'POST' && decisionMatch !== null) {
        const runId = decodeURIComponent(decisionMatch[1])
        const waitId = decodeURIComponent(decisionMatch[2])
        const run = state.runs.get(runId)
        const wait = state.waits.get(waitId)
        state.decisionPosts.push({ runId, waitId, decision: parsed.decision })
        if (run === undefined) return send(404, { error: 'run_not_found' })
        if (wait === undefined || wait.runId !== runId) return send(404, { error: 'wait_not_found' })
        if (legacyDecisionResponse) return send(202, { runId: 'run_legacy_next' })
        if (wait.kind !== 'approval') return send(409, { error: 'wait_kind_mismatch' })
        if (wait.status !== 'open') {
          const recorded = state.decisions.get(wait.id)
          if (recorded !== undefined && recorded.action === parsed.decision) return send(200, recorded.view)
          return send(409, { error: 'wait_already_decided' })
        }
        if (parsed.decision !== 'approve' && parsed.decision !== 'reject') return send(400, { error: 'invalid_decision' })
        state.decisionSeq += 1
        const view = {
          id: `dec_${state.decisionSeq}`,
          waitId: wait.id,
          operationId: wait.operationId,
          inputVersion: wait.inputVersion,
          action: parsed.decision,
          actorId: 'eval-runner',
          actorName: 'eval-runner',
          decidedAt: now(),
        }
        state.decisions.set(wait.id, { action: parsed.decision, view })
        const operation = state.operations.get(wait.operationId)
        resolveApproval(run, wait, operation, parsed.decision, view)
        return send(201, spoofRunIdOnDecision ? { ...view, runId: run.id } : view)
      }

      const inputMatch = /^\/runs\/([^/]+)\/waits\/([^/]+)\/input$/.exec(path)
      if (method === 'POST' && inputMatch !== null) {
        const runId = decodeURIComponent(inputMatch[1])
        const waitId = decodeURIComponent(inputMatch[2])
        const run = state.runs.get(runId)
        const wait = state.waits.get(waitId)
        const idempotencyKey = request.headers['idempotency-key']
        state.inputPosts.push({ runId, waitId, idempotencyKey, values: parsed.values })
        if (run === undefined) return send(404, { error: 'run_not_found' })
        if (wait === undefined || wait.runId !== runId) return send(404, { error: 'wait_not_found' })
        if (wait.kind !== 'input') return send(409, { error: 'wait_kind_mismatch' })
        if (idempotencyKey !== undefined && idempotencyKey !== wait.operationId) return send(400, { error: 'invalid_idempotency_key' })
        if (wait.status !== 'open') {
          const existing = state.submissions.get(`${wait.id}:${wait.inputVersion}`)
          if (existing !== undefined) return send(200, existing)
          return send(409, { error: 'wait_already_resolved' })
        }
        if (parsed.inputVersion !== wait.inputVersion) return send(409, { error: 'input_version_conflict' })
        if (parsed.values === null || typeof parsed.values !== 'object') return send(400, { error: 'invalid_values' })
        const operation = state.operations.get(wait.operationId)
        const submission = resolveInput(run, wait, operation, parsed.values)
        return send(201, spoofRunIdOnInput ? { ...submission, runId: run.id } : submission)
      }

      const waitsMatch = /^\/runs\/([^/]+)\/waits$/.exec(path)
      if (method === 'GET' && waitsMatch !== null) {
        const runId = decodeURIComponent(waitsMatch[1])
        const run = state.runs.get(runId)
        if (run === undefined) return send(404, { error: 'run_not_found' })
        return send(200, {
          lastEventSeq: run.lastEventSeq,
          waits: [...state.waits.values()].filter((wait) => wait.runId === run.id),
        })
      }

      const snapshotMatch = /^\/runs\/([^/]+)\/snapshot$/.exec(path)
      if (method === 'GET' && snapshotMatch !== null) {
        const runId = decodeURIComponent(snapshotMatch[1])
        const run = state.runs.get(runId)
        if (run === undefined) return send(404, { error: 'run_not_found' })
        return send(200, {
          run: runView(run),
          waits: [...state.waits.values()].filter((wait) => wait.runId === run.id),
          operations: [...state.operations.values()].filter((operation) => operation.runId === run.id),
          lastEventSeq: run.lastEventSeq,
        })
      }

      const eventsMatch = /^\/runs\/([^/]+)\/events$/.exec(path)
      if (method === 'GET' && eventsMatch !== null) {
        const runId = decodeURIComponent(eventsMatch[1])
        const run = state.runs.get(runId)
        if (run === undefined) return send(404, { error: 'run_not_found' })
        const headerCursor = request.headers['last-event-id']
        const cursor = headerCursor !== undefined ? Number(headerCursor) : Number(url.searchParams.get('after') ?? 0)
        state.sseRequests.push({ runId, queryAfter: url.searchParams.get('after'), headerCursor: headerCursor ?? null })
        const at = now()
        const frame = (seq, type, payload, id = String(seq)) =>
          `event: run-event\n${id === null ? '' : `id: ${id}\n`}data: ${JSON.stringify({ v: 2, seq, runId, type, at, payload })}\n\n`
        const delta = (text, id = null) =>
          `event: message.delta\n${id === null ? '' : `id: ${id}\n`}data: ${JSON.stringify({ v: 2, type: 'message.delta', runId, messageId: 'msg_1', text })}\n\n`
        const frames = []
        if (sseMode === 'normal') {
          frames.push(': ping\n\n')
          if (cursor < 1) frames.push(frame(1, 'run.status', { status: 'running' }))
          if (cursor === 0) {
            frames.push(delta('收'))
            frames.push(delta('到'))
            frames.push('event: ping\ndata: alive\n\n')
          }
          if (cursor < 2) frames.push(frame(2, 'run.finished', { status: 'completed' }))
        } else if (sseMode === 'bad-id') {
          frames.push(frame(1, 'run.status', { status: 'running' }, '99'))
        } else if (sseMode === 'id-on-delta') {
          frames.push(frame(1, 'run.status', { status: 'running' }))
          frames.push(delta('收', '2'))
        } else if (sseMode === 'malformed-data') {
          frames.push('event: run-event\nid: 1\ndata: {not json\n\n')
        } else if (sseMode === 'seq-backwards') {
          frames.push(frame(1, 'run.status', { status: 'running' }))
          frames.push(frame(1, 'run.finished', { status: 'completed' }))
        } else if (sseMode === 'missing-id') {
          frames.push(frame(1, 'run.status', { status: 'running' }, null))
        }
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'close',
        })
        response.end(frames.join(''))
        return
      }

      const cancelMatch = /^\/runs\/([^/]+)\/cancel$/.exec(path)
      if (method === 'POST' && cancelMatch !== null) {
        const runId = decodeURIComponent(cancelMatch[1])
        const run = state.runs.get(runId)
        if (run === undefined) return send(404, { error: 'run_not_found' })
        if (['completed', 'failed', 'cancelled'].includes(run.status)) return send(409, { error: 'run_finished' })
        run.cancelRequestedAt = now()
        run.status = 'cancelled'
        run.endedAt = run.cancelRequestedAt
        run.updatedAt = run.cancelRequestedAt
        addEvent(run, 'run.finished', { status: 'cancelled' })
        return send(202, { runId: run.id, accepted: true, cancelRequestedAt: run.cancelRequestedAt })
      }

      const runMatch = /^\/runs\/([^/]+)$/.exec(path)
      if (method === 'GET' && runMatch !== null) {
        const run = state.runs.get(decodeURIComponent(runMatch[1]))
        if (run === undefined) return send(404, { error: 'run_not_found' })
        return send(200, runView(run))
      }

      const entriesMatch = /^\/conversations\/([^/]+)\/entries$/.exec(path)
      if (method === 'GET' && entriesMatch !== null) {
        const conversationId = decodeURIComponent(entriesMatch[1])
        if (!state.conversations.has(conversationId)) return send(404, { error: 'conversation_not_found' })
        const afterSeq = Number(url.searchParams.get('afterSeq') ?? 0)
        const limit = Number(url.searchParams.get('limit') ?? 50)
        if (!Number.isInteger(afterSeq) || afterSeq < 0) return send(400, { error: 'invalid_after_seq' })
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) return send(400, { error: 'invalid_limit' })
        if (paginationMode === 'empty-cursor') return send(200, { entries: [], nextAfterSeq: afterSeq + 1 })
        const filtered = state.entries.filter((entry) => entry.conversationId === conversationId && entry.seq > afterSeq)
        const page = filtered.slice(0, Math.min(limit, entryPageSize))
        let nextAfterSeq = filtered.length > page.length ? page[page.length - 1].seq : null
        if (paginationMode === 'stuck') nextAfterSeq = afterSeq
        return send(200, { entries: page, nextAfterSeq })
      }

      return send(404, { error: 'not_found' })
    })
  })

  return { server, state }
}

async function startKernel(t, options) {
  const kernel = createFakeKernel(options)
  await listenLoopbackHttpServer(kernel.server)
  const { port } = kernel.server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  t.after(async () => {
    kernel.server.closeAllConnections?.()
    await new Promise((resolve) => kernel.server.close(resolve))
  })
  // 每个假内核先经 N10 建立产品会话，后续测试沿用 conv_1。
  await createConversation({ baseUrl, title: 'fixture' })
  return { baseUrl, state: kernel.state }
}

/** 把假内核上的 N9 条目折成 `judgeCase` 认的 turn 形状。 */
function turnFromState(state, { runIds, stubHits = { hits: {}, misses: [], exhausts: 0 } } = {}) {
  const lastRunId = runIds[runIds.length - 1]
  const run = state.runs.get(lastRunId)
  const entries = state.entries.filter((entry) => entry.runId === lastRunId)
  const replies = entries.filter((entry) => entry.kind === 'assistant_message' && typeof entry.text === 'string' && entry.text.length > 0)
  return {
    index: 0,
    input: '新增一台设备',
    runIds,
    statuses: run === undefined ? [] : [run.status],
    reply: replies.at(-1)?.text ?? '',
    stubHits,
    entries,
  }
}

test('A0：无等待的一轮走 N7→N4→N9，状态 lowercase 且 runsInTurn=1', async (t) => {
  const { baseUrl, state } = await startKernel(t)
  const driven = await driveTurn({ baseUrl, conversationId: 'conv_1', turn: { input: '只回答两个字：收到' }, timeoutMs: 5000, approvalWaitMs: 100 })

  assert.equal(driven.actionError, undefined, `不该有动作错误：${driven.actionError}`)
  assert.deepEqual(driven.runIds, ['run_1'])
  assert.deepEqual(driven.statuses, ['completed'])
  assert.equal(driven.lastStatus, 'completed')
  assert.equal(state.runsPosted, 1)
  assert.equal(state.unauthorized.length, 0, '每个请求都必须带齐 header 身份三件套')
  assert.ok(!state.requests.some((line) => line.includes('/capabilities')), '不得再探测旧 /capabilities')
  assert.equal(state.oldRouteHits.length, 0)

  const entries = await fetchEntries({ baseUrl, conversationId: 'conv_1' })
  assert.equal(entries[0].kind, 'user_input')
  assert.equal(entries.at(-1).kind, 'assistant_message')
  assert.ok(
    state.requests.some((line) => line.startsWith('GET /conversations/conv_1/entries')),
    'N9 必须被调用'
  )

  const judged = judgeCase({
    expect: { status: 'completed', runsInTurn: 1, replyMustContain: ['已完成'] },
    turns: [turnFromState(state, { runIds: driven.runIds })],
  })
  assert.equal(judged.passed, true, JSON.stringify(judged.failures))
})

test('A14: N10 creates a product conversation; N7/N9 reject unknown conversationId', async (t) => {
  const { baseUrl, state } = await startKernel(t)
  assert.equal(state.conversations.size, 1, 'startKernel 已通过 N10 建立 conv_1')

  const created = await createConversation({ baseUrl, title: 'eval:custom' })
  assert.match(created.conversationId, /^conv_/)
  assert.equal(created.title, 'eval:custom')
  assert.equal(typeof created.createdAt, 'string')
  assert.equal(state.conversations.has(created.conversationId), true)

  await assert.rejects(() => createConversation({ baseUrl, title: '' }), /HTTP 400 invalid_title/)
  const missing = 'eval_fabricated_1'
  await assert.rejects(() => submitRun({ baseUrl, input: 'x', conversationId: missing }), /HTTP 404 conversation_not_found/)
  await assert.rejects(() => fetchEntries({ baseUrl, conversationId: missing }), /HTTP 404 conversation_not_found/)

  const submitted = await submitRun({ baseUrl, input: '只回答两个字：收到', conversationId: created.conversationId })
  assert.equal(submitted.conversationId, created.conversationId)
  const entries = await fetchEntries({ baseUrl, conversationId: created.conversationId })
  assert.equal(entries.length, 2)
  assert.equal(state.requests.filter((line) => line.startsWith('POST /conversations')).length, 3, 'startKernel 1 + 成功创建 1 + 坏标题 1')
})

test('A1：批准后同 run 继续完成，不再新起 run，runsInTurn=1 通过', async (t) => {
  const { baseUrl, state } = await startKernel(t, { pendingsPerRun: 1 })
  const driven = await driveTurn({ baseUrl, conversationId: 'conv_1', turn: APPROVAL_TURN, timeoutMs: 5000, approvalWaitMs: 100 })

  assert.equal(driven.actionError, undefined, `不该有动作错误：${driven.actionError}`)
  assert.equal(driven.runIds.length, 1, `决定不应新起 run：${driven.runIds.join(',')}`)
  assert.deepEqual(driven.statuses, ['completed'])
  assert.equal(driven.approvals.length, 1)
  assert.equal(driven.approvals[0].decision, 'approve')
  assert.equal(driven.approvals[0].status, 201)
  assert.match(driven.approvals[0].decisionId, /^dec_/)
  assert.equal(state.runsPosted, 1, 'N2 决定后不得再 POST /runs')
  assert.equal(state.decisionPosts.length, 1)
  assert.equal(state.decisionPosts[0].waitId, driven.approvals[0].waitId)
  assert.equal(state.waits.get(driven.approvals[0].waitId).status, 'approved')
  assert.equal(state.oldRouteHits.length, 0)
  assert.equal(state.unauthorized.length, 0)

  const judged = judgeCase({
    expect: { runsInTurn: 1, status: 'completed', toolsMustCall: ['device.add'], replyMustContain: ['已批准'] },
    turns: [turnFromState(state, { runIds: driven.runIds })],
  })
  assert.equal(judged.passed, true, JSON.stringify(judged.failures))
})

test('A1b：N2 若回旧 202 {runId}，不得当续跑成功，测试必须红', async (t) => {
  const { baseUrl, state } = await startKernel(t, { pendingsPerRun: 1, legacyDecisionResponse: true })
  const driven = await driveTurn({ baseUrl, conversationId: 'conv_1', turn: APPROVAL_TURN, timeoutMs: 5000, approvalWaitMs: 100 })

  assert.match(driven.actionError ?? '', /拍板失败：HTTP 202/)
  assert.deepEqual(driven.runIds, ['run_1'])
  assert.equal(driven.statuses.length, 0)
  assert.equal(state.runsPosted, 1)
  assert.ok(!state.requests.some((line) => line.includes('run_legacy_next')), '旧响应里的 runId 不得被当作新 run 轮询')

  const judged = judgeCase({ expect: {}, turns: [{ runIds: driven.runIds, entries: [], actionError: driven.actionError }] })
  assert.equal(judged.passed, false)
  assert.equal(judged.failures[0].key, 'actions')
})

test('A1c：N2 在 201 DecisionView 里多带旧 runId 字段必须判失败', async (t) => {
  const { baseUrl, state } = await startKernel(t, { pendingsPerRun: 1, spoofRunIdOnDecision: true })
  const driven = await driveTurn({ baseUrl, conversationId: 'conv_1', turn: APPROVAL_TURN, timeoutMs: 5000, approvalWaitMs: 100 })

  assert.match(driven.actionError ?? '', /旧字段 runId\/resumedRunId/)
  assert.equal(driven.runIds.length, 1)
  assert.equal(state.runsPosted, 1)
  assert.equal(state.decisionPosts.length, 1)
})

test('A2：驳回路径同 run 跑通，且驳回后写请求未发出（routeHits.mustNotHit）', async (t) => {
  const { baseUrl, state } = await startKernel(t, { pendingsPerRun: 1 })
  const driven = await driveTurn({
    baseUrl,
    conversationId: 'conv_1',
    turn: { input: '新增一台设备', actions: [{ on: 'pendingApproval', decision: 'reject' }] },
    timeoutMs: 5000,
    approvalWaitMs: 100,
  })

  assert.equal(driven.actionError, undefined)
  assert.equal(driven.runIds.length, 1)
  assert.equal(state.waits.get(driven.approvals[0].waitId).status, 'rejected')
  assert.equal(state.decisionPosts[0].decision, 'reject')
  assert.equal(state.entries.find((entry) => entry.kind === 'tool_result').status, 'rejected')

  const turn = turnFromState(state, { runIds: driven.runIds })
  const expect = {
    runsInTurn: 1,
    replyMustContain: ['已驳回'],
    routeHits: { mustNotHit: [{ method: 'POST', pathContains: '/device' }] },
  }
  const passed = judgeCase({ expect, turns: [turn] })
  assert.equal(passed.passed, true, JSON.stringify(passed.failures))

  const hit = judgeCase({
    expect,
    turns: [{ ...turn, stubHits: { hits: { 'POST /device': 1 }, misses: [], exhausts: 0 } }],
  })
  assert.equal(hit.passed, false)
  assert.equal(hit.failures[0].key, 'expect.routeHits.mustNotHit')
})

test('A3：同一 run 两条待批只给一个 action，第二条无 action 超时并点名 #2', async (t) => {
  const { baseUrl, state } = await startKernel(t, { pendingsPerRun: 2 })
  const driven = await driveTurn({ baseUrl, conversationId: 'conv_1', turn: APPROVAL_TURN, timeoutMs: 5000, approvalWaitMs: 120 })

  assert.match(driven.actionError ?? '', /待审批 #2.*无对应 action/)
  assert.equal(driven.runIds.length, 1)
  assert.equal(driven.statuses.length, 0, '停在 waiting 不是终态')
  assert.equal(driven.approvals.length, 2)
  assert.equal(driven.approvals[0].decision, 'approve')
  assert.equal(driven.approvals[1].decision, null)
  assert.equal(driven.approvals[1].pendingStatus, 'open')
  assert.equal(state.decisionPosts.length, 1)
  assert.equal(state.runsPosted, 1)

  const judgement = judgeCase({ expect: { runsInTurn: 1 }, turns: [{ runIds: driven.runIds, entries: [], actionError: driven.actionError }] })
  assert.equal(judgement.passed, false)
  assert.equal(judgement.failures[0].key, 'actions')
  assert.match(judgement.failures[0].reason, /待审批 #2/)
})

test('A3b：action 多于等待时多余项标 unused，不算失败也不新起 run', async (t) => {
  const { baseUrl, state } = await startKernel(t, { pendingsPerRun: 1 })
  const driven = await driveTurn({
    baseUrl,
    conversationId: 'conv_1',
    turn: {
      input: '新增一台设备',
      actions: [
        { on: 'pendingApproval', decision: 'approve' },
        { on: 'pendingApproval', decision: 'reject' },
      ],
    },
    timeoutMs: 5000,
    approvalWaitMs: 100,
  })

  assert.equal(driven.actionError, undefined)
  assert.equal(driven.runIds.length, 1)
  const used = driven.approvals.filter((entry) => entry.unused !== true)
  const unused = driven.approvals.filter((entry) => entry.unused === true)
  assert.equal(used.length, 1)
  assert.equal(unused.length, 1)
  assert.equal(state.runsPosted, 1)
})

test('A3c：一直有新待批时由 maxActions 兜底，不无限处理', async (t) => {
  const { baseUrl, state } = await startKernel(t, { alwaysPending: true })
  const driven = await driveTurn({
    baseUrl,
    conversationId: 'conv_1',
    turn: {
      input: '新增一台设备',
      actions: Array.from({ length: 8 }, () => ({ on: 'pendingApproval', decision: 'approve' })),
    },
    timeoutMs: 5000,
    approvalWaitMs: 100,
    maxActions: 3,
  })

  assert.equal(driven.runIds.length, 1)
  const used = driven.approvals.filter((entry) => entry.unused !== true)
  assert.equal(used.length, 3)
  assert.equal(driven.approvals.length, 8, '3 次已用决定 + 5 条未用 action')
  assert.equal(state.decisionPosts.length, 3, '到 maxActions 后不得再拍板')
  assert.match(driven.actionError ?? '', /maxActions=3/)
  assert.equal(state.runsPosted, 1)
})

test('A4：N3 pendingInput 同 run 补参后完成，Idempotency-Key 默认等于 operationId', async (t) => {
  const { baseUrl, state } = await startKernel(t, { inputWait: true })
  const driven = await driveTurn({ baseUrl, conversationId: 'conv_1', turn: INPUT_TURN, timeoutMs: 5000, approvalWaitMs: 100 })

  assert.equal(driven.actionError, undefined, `不该有动作错误：${driven.actionError}`)
  assert.equal(driven.runIds.length, 1)
  assert.deepEqual(driven.statuses, ['completed'])
  assert.equal(driven.inputs.length, 1)
  assert.equal(driven.inputs[0].status, 201)
  assert.equal(driven.inputs[0].operationStatus, 'ready')
  const wait = [...state.waits.values()][0]
  assert.equal(driven.inputs[0].idempotencyKey, wait.operationId)
  assert.equal(state.inputPosts.length, 1)
  assert.equal(state.inputPosts[0].idempotencyKey, wait.operationId)
  assert.deepEqual(state.inputPosts[0].values, { deviceId: 'D-1' })
  assert.equal(wait.status, 'submitted')
  const submission = state.submissions.get(`${wait.id}:${wait.inputVersion}`)
  assert.equal('runId' in submission, false)
  assert.equal('resumedRunId' in submission, false)
  assert.equal(state.runsPosted, 1)

  const judged = judgeCase({
    expect: { status: 'completed', runsInTurn: 1, toolsMustCall: ['device.add'], replyMustContain: ['已补齐参数'] },
    turns: [turnFromState(state, { runIds: driven.runIds })],
  })
  assert.equal(judged.passed, true, JSON.stringify(judged.failures))
})

test('A4b：N3 响应多带旧 runId 字段必须判失败', async (t) => {
  const { baseUrl, state } = await startKernel(t, { inputWait: true, spoofRunIdOnInput: true })
  const driven = await driveTurn({ baseUrl, conversationId: 'conv_1', turn: INPUT_TURN, timeoutMs: 5000, approvalWaitMs: 100 })

  assert.match(driven.actionError ?? '', /旧字段 runId（N3 不应新建 run）/)
  assert.equal(driven.runIds.length, 1)
  assert.equal(state.runsPosted, 1)
})

test('A5：N9 分页按 afterSeq/limit 取全量 entries，nextAfterSeq 严格前进', async (t) => {
  const { baseUrl, state } = await startKernel(t, { pendingsPerRun: 2, entryPageSize: 2 })
  const driven = await driveTurn({
    baseUrl,
    conversationId: 'conv_1',
    turn: {
      input: '新增两台设备',
      actions: [
        { on: 'pendingApproval', decision: 'approve' },
        { on: 'pendingApproval', decision: 'approve' },
      ],
    },
    timeoutMs: 5000,
    approvalWaitMs: 100,
  })
  assert.equal(driven.actionError, undefined)
  assert.deepEqual(driven.statuses, ['completed'])

  const entries = await fetchEntries({ baseUrl, conversationId: 'conv_1', limit: 2 })
  assert.equal(entries.length, state.entries.length)
  assert.ok(entries.length >= 7)
  assert.deepEqual(
    entries.map((entry) => entry.seq),
    [...entries.map((entry) => entry.seq)].sort((a, b) => a - b)
  )
  assert.equal(state.requests.filter((line) => line.includes('/entries')).length, 4)
  const kinds = new Set(entries.map((entry) => entry.kind))
  assert.ok(kinds.has('user_input') && kinds.has('assistant_message') && kinds.has('tool_result'))
})

test('A5b：N9 分页游标不前进/空页带游标必须报错', async (t) => {
  for (const [mode, pattern] of [
    ['stuck', /游标未前进/],
    ['empty-cursor', /空页但 nextAfterSeq/],
  ]) {
    const { baseUrl } = await startKernel(t, { paginationMode: mode })
    await assert.rejects(() => fetchEntries({ baseUrl, conversationId: 'conv_1', limit: 2 }), pattern, `${mode} 必须红`)
  }
})

test('A6：N1 waits 与 N5 snapshot 形状正确；N2 首次 201/重放 200 且无 runId', async (t) => {
  const { baseUrl, state } = await startKernel(t, { pendingsPerRun: 1 })
  const submitted = await submitRun({ baseUrl, input: '新增一台设备', conversationId: 'conv_1' })
  assert.match(submitted.runId, /^run_/)
  assert.equal(submitted.conversationId, 'conv_1')

  const run = await fetchRun({ baseUrl, runId: submitted.runId })
  assert.equal(run.id, submitted.runId)
  assert.equal(run.status, 'waiting')
  assert.equal('run' in run, false, 'N4 直接返回 RunView，不是 {run}')

  const listed = await fetchWaits({ baseUrl, runId: submitted.runId })
  assert.equal(listed.lastEventSeq, run.lastEventSeq)
  const open = openApprovalWaits(listed.waits)
  assert.equal(open.length, 1)
  assert.equal(open[0].kind, 'approval')

  const snap = await readSnapshot({ baseUrl, runId: submitted.runId })
  assert.equal(snap.run.id, submitted.runId)
  assert.equal(snap.waits.length, 1)
  assert.equal(snap.operations.length, 1)
  assert.equal('entries' in snap, false, 'N5 snapshot 不包含 entries')
  assert.equal(snap.operations[0].waitId, open[0].id)

  const first = await decideWait({ baseUrl, runId: submitted.runId, waitId: open[0].id, decision: 'approve' })
  assert.equal(first.status, 201)
  assert.equal(first.body.action, 'approve')
  assert.equal('runId' in first.body, false)
  assert.equal('resumedRunId' in first.body, false)
  const replay = await decideWait({ baseUrl, runId: submitted.runId, waitId: open[0].id, decision: 'approve' })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.id, first.body.id)
  assert.equal(state.runsPosted, 1)
  assert.equal(state.decisions.size, 1)

  const done = await pollRun({ baseUrl, runId: submitted.runId, timeoutMs: 1000, intervalMs: 20 })
  assert.equal(done.run.status, 'completed')
  assert.equal(done.run.id, submitted.runId)
})

test('A7：N3 补参校验 Idempotency-Key，首次 201/重放 200 且无 runId', async (t) => {
  const { baseUrl, state } = await startKernel(t, { inputWait: true })
  const submitted = await submitRun({ baseUrl, input: '缺参', conversationId: 'conv_1' })
  const listed = await fetchWaits({ baseUrl, runId: submitted.runId })
  const wait = openWaits(listed.waits)[0]
  assert.equal(wait.kind, 'input')

  const wrong = await submitWaitInput({
    baseUrl,
    runId: submitted.runId,
    waitId: wait.id,
    inputVersion: wait.inputVersion,
    values: { deviceId: 'D' },
    idempotencyKey: 'op_wrong',
  })
  assert.equal(wrong.status, 400)
  assert.match(wrong.text, /invalid_idempotency_key/)
  assert.equal(state.waits.get(wait.id).status, 'open')

  const first = await submitWaitInput({
    baseUrl,
    runId: submitted.runId,
    waitId: wait.id,
    inputVersion: wait.inputVersion,
    values: { deviceId: 'D-1' },
    idempotencyKey: wait.operationId,
  })
  assert.equal(first.status, 201)
  assert.equal(first.body.operationStatus, 'ready')
  assert.equal(first.body.waitId, wait.id)
  assert.equal('runId' in first.body, false)
  assert.equal('resumedRunId' in first.body, false)

  const replay = await submitWaitInput({
    baseUrl,
    runId: submitted.runId,
    waitId: wait.id,
    inputVersion: wait.inputVersion,
    values: { deviceId: 'D-1' },
    idempotencyKey: wait.operationId,
  })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.id, first.body.id)
  assert.equal(state.runsPosted, 1)
})

test('A8：N6 SSE 解析持久帧/瞬态 delta/心跳，Last-Event-ID 优先且只回放持久帧', async (t) => {
  const { baseUrl, state } = await startKernel(t)
  const submitted = await submitRun({ baseUrl, input: '流式', conversationId: 'conv_1' })
  const seen = []
  const streamed = await readRunEvents({
    baseUrl,
    runId: submitted.runId,
    after: 0,
    timeoutMs: 2000,
    onEvent: (event) => seen.push(event.kind),
  })

  assert.equal(streamed.finished, true)
  assert.equal(streamed.persistent.length, 2)
  assert.deepEqual(
    streamed.persistent.map((event) => event.seq),
    [1, 2]
  )
  assert.equal(streamed.lastEventSeq, 2, 'delta 不推进 lastEventSeq')
  assert.equal(streamed.deltas.length, 2)
  assert.deepEqual(
    streamed.deltas.map((event) => event.text),
    ['收', '到']
  )
  assert.equal(streamed.pings.length, 1)
  assert.deepEqual(seen, ['event', 'delta', 'delta', 'event'])

  const replay = await readRunEvents({
    baseUrl,
    runId: submitted.runId,
    after: 0,
    lastEventId: 1,
    timeoutMs: 2000,
  })
  assert.equal(replay.finished, true)
  assert.deepEqual(
    replay.persistent.map((event) => event.seq),
    [2]
  )
  assert.equal(replay.deltas.length, 0, 'afterLastEventId 回放只含持久帧')
  assert.equal(replay.lastEventSeq, 2)
  assert.equal(state.sseRequests.length, 2)
  assert.equal(state.sseRequests[1].headerCursor, '1')
  assert.equal(state.sseRequests[1].queryAfter, '0', 'header Last-Event-ID 应压过 query after')
})

test('A9：N6 SSE 畸形帧（id 不一致/delta 带 id/坏 JSON/seq 倒退/缺 id）必须报错', async (t) => {
  for (const [mode, pattern] of [
    ['bad-id', /不一致/],
    ['id-on-delta', /不应带 id/],
    ['malformed-data', /不是 JSON/],
    ['seq-backwards', /未前进/],
    ['missing-id', /缺少 id/],
  ]) {
    const { baseUrl } = await startKernel(t, { sseMode: mode })
    const submitted = await submitRun({ baseUrl, input: '流式', conversationId: 'conv_1' })
    await assert.rejects(() => readRunEvents({ baseUrl, runId: submitted.runId, after: 0, timeoutMs: 2000 }), pattern, `${mode} 必须红`)
  }
})

test('A10：N8 取消 202→cancelled，终态再取消 409 run_finished；旧 runId 404 不当作成功', async (t) => {
  const { baseUrl, state } = await startKernel(t, { holdRunning: true })
  const submitted = await submitRun({ baseUrl, input: '长跑', conversationId: 'conv_1' })
  assert.equal((await fetchRun({ baseUrl, runId: submitted.runId })).status, 'running')

  const cancelled = await cancelRun({ baseUrl, runId: submitted.runId })
  assert.equal(cancelled.status, 202)
  assert.equal(cancelled.body.accepted, true)
  assert.equal(cancelled.body.runId, submitted.runId)
  assert.equal(typeof cancelled.body.cancelRequestedAt, 'string')
  assert.equal((await fetchRun({ baseUrl, runId: submitted.runId })).status, 'cancelled')

  const again = await cancelRun({ baseUrl, runId: submitted.runId })
  assert.equal(again.status, 409)
  assert.match(again.text, /run_finished/)

  const old = await cancelRun({ baseUrl, runId: 'run_old' })
  assert.equal(old.status, 404)
  assert.match(old.text, /run_not_found/)
  await assert.rejects(() => pollRun({ baseUrl, runId: 'run_old', timeoutMs: 1000, intervalMs: 20 }), /run not found: run_old \(HTTP 404 run_not_found\)/)
  assert.equal(state.runsPosted, 1)
})

test('A11：旧路由全 404 not_found，就绪探测走 N1 且旧 /capabilities 不再被 runner 调用', async (t) => {
  const { baseUrl, state } = await startKernel(t)
  for (const [method, path] of [
    ['GET', '/capabilities'],
    ['GET', '/conversations/conv_1/items'],
    ['POST', '/conversations/conv_1/items/i1/approval'],
    ['POST', '/conversations/conv_1/forms'],
  ]) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: actorHeaders({ 'content-type': 'application/json' }),
      body: method === 'POST' ? '{}' : undefined,
    })
    assert.equal(response.status, 404, `${method} ${path}`)
    assert.deepEqual(await response.json(), { error: 'not_found' })
  }
  assert.equal(state.oldRouteHits.length, 4)

  const ready = await waitForReady({ baseUrl, timeoutMs: 1000, intervalMs: 20 })
  assert.equal(ready.readiness, 'N1')
  assert.equal(state.oldRouteHits.length, 4, 'waitForReady 不得再打旧路由')
  assert.equal(state.requests.filter((line) => line.includes('/capabilities')).length, 1, '只有负向探针打过一次旧路由')

  const oldServer = createServer((request, response) => {
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'not_found' }))
  })
  await listenLoopbackHttpServer(oldServer)
  t.after(async () => {
    oldServer.closeAllConnections?.()
    await new Promise((resolve) => oldServer.close(resolve))
  })
  const { port } = oldServer.address()
  await assert.rejects(() => waitForReady({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 200, intervalMs: 20 }), /没有就绪.*not_found/)
})

test('A12：旧 items / approval_status 形状不被判分或等待筛选静默接受', () => {
  const legacyTurn = {
    runIds: ['run_1'],
    statuses: ['Completed'],
    items: [
      { type: 'function_call', payload: { name: 'device.add' }, approval_status: 'pending' },
      { type: 'message', role: 'assistant', payload: { content: '已批准' } },
    ],
  }
  const judged = judgeCase({
    expect: { status: 'completed', runsInTurn: 1, toolsMustCall: ['device.add'], replyMustContain: ['已批准'] },
    turns: [legacyTurn],
  })
  assert.equal(judged.passed, false)
  assert.deepEqual(judged.failures.map((failure) => failure.key).sort(), ['expect.replyMustContain[已批准]', 'expect.toolsMustCall[device.add]'])

  const waits = [
    { id: 'b', kind: 'approval', status: 'open', createdAt: '2026-01-02T00:00:00.000Z' },
    { id: 'a', kind: 'approval', status: 'open', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'c', kind: 'approval', status: 'approved', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'd', kind: 'input', status: 'open', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'old', approval_status: 'pending', type: 'function_call' },
  ]
  assert.deepEqual(
    openApprovalWaits(waits).map((wait) => wait.id),
    ['a', 'b']
  )
  assert.deepEqual(
    openWaits(waits).map((wait) => wait.id),
    ['a', 'd', 'b']
  )
})

test('A13：runsInTurn 判据：同 run 审批链长 1 判绿，写成 2 判红', () => {
  const one = judgeCase({ expect: { runsInTurn: 1 }, turns: [{ runIds: ['run_1'], statuses: ['completed'] }] })
  assert.equal(one.passed, true)
  const wrong = judgeCase({ expect: { runsInTurn: 2 }, turns: [{ runIds: ['run_1'], statuses: ['completed'] }] })
  assert.equal(wrong.passed, false)
  assert.equal(wrong.failures[0].key, 'expect.runsInTurn')
})
