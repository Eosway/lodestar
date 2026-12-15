/**
 * 跑批器的审批动作（`turns[].actions`）与 `runsInTurn`。
 *
 * 全部跑在 `node:http` 假内核上：这里要验的是「跑批器会不会自己把审批拍掉、并按 run 链数 run」，
 * 不是模型会不会调用写工具。真机那一次在卡面 A6 里单独做，测试里不留「需要模型」的用例——
 * 否则 `node --test` 的结果会随模型心情变色。
 *
 * 假内核照着真内核的两条语义搭：
 *
 * 1. **等审批时那一轮已经结束**：run 停在终态、条目留在 `approval_status='pending'`
 *    （`apps/server/src/http/routes-runs.ts:211-229` 的忙线注释就是这么写的）。
 * 2. **拍板会另起一轮**，`previous_run_id` 指回留下待批的 run
 *    （`apps/server/src/http/routes-conversations.ts:266-279`）。所以一轮的 run 数靠这条链数。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { driveTurn, judgeCase, pendingApprovals, decideApproval } from '../lib/eval-runner.mjs'

/**
 * 假内核。`pendingsPerRun` 控制「一轮留下几条待批」——多条时用于测「action 不够」。
 *
 * 每次拍板都会新起一个 run（`previousRunId` 指向留下待批的那个），并写一条
 * `function_call_output`：批准是 `{"ok":true}`，驳回是 `{"ok":false,"code":"USER_REJECTED"}`。
 */
function createFakeKernel({ pendingsPerRun = 1, wrongChain = false, alwaysPending = false } = {}) {
  const state = { runs: new Map(), items: [], runSeq: 0, itemSeq: 0, approvalPosts: [], runsPosted: 0 }
  const now = () => new Date().toISOString()

  const addItem = (runId, fields) => {
    state.itemSeq += 1
    const item = {
      id: `it_${state.itemSeq}`,
      conversation_id: 'conv_1',
      run_id: runId,
      seq: state.itemSeq - 1,
      role: null,
      call_id: null,
      approval_status: null,
      approval_expires_at: null,
      ...fields,
    }
    state.items.push(item)
    return item
  }

  const addRun = (previousRunId) => {
    state.runSeq += 1
    const run = { id: `run_${state.runSeq}`, conversationId: 'conv_1', status: 'Completed', previousRunId, startedAt: now(), endedAt: now() }
    state.runs.set(run.id, run)
    return run
  }

  const leavePendings = (run) => {
    const count = alwaysPending ? 1 : pendingsPerRun
    for (let index = 0; index < count; index += 1) {
      addItem(run.id, {
        type: 'function_call',
        call_id: `call_${run.id}_${index}`,
        payload: { name: 'device.add', arguments: '{}' },
        approval_status: 'pending',
        approval_expires_at: Date.now() + 60_000,
      })
    }
  }

  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      const send = (status, payload) => {
        const text = JSON.stringify(payload)
        response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
        response.end(text)
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname

      if (request.method === 'POST' && path === '/runs') {
        state.runsPosted += 1
        const run = addRun(null)
        leavePendings(run)
        return send(202, { runId: run.id })
      }

      const runMatch = /^\/runs\/([^/]+)$/.exec(path)
      if (request.method === 'GET' && runMatch !== null) {
        const run = state.runs.get(runMatch[1])
        if (run === undefined) return send(404, { error: 'run_not_found' })
        return send(200, { run, usage: { input: 1, output: 1, modelCalls: 1 } })
      }

      const itemsMatch = /^\/conversations\/([^/]+)\/items$/.exec(path)
      if (request.method === 'GET' && itemsMatch !== null) {
        const last = state.items[state.items.length - 1]
        return send(200, { items: state.items, nextAfter: last === undefined ? null : last.seq })
      }

      const approvalMatch = /^\/conversations\/([^/]+)\/items\/([^/]+)\/approval$/.exec(path)
      if (request.method === 'POST' && approvalMatch !== null) {
        const parsed = body.length === 0 ? {} : JSON.parse(body)
        const item = state.items.find((candidate) => candidate.id === approvalMatch[2])
        state.approvalPosts.push({ itemId: approvalMatch[2], decision: parsed.decision })
        if (item === undefined) return send(404, { error: 'approval_not_found' })
        if (item.approval_status !== 'pending') return send(409, { error: 'approval_already_decided' })

        item.approval_status = parsed.decision === 'approve' ? 'approved' : 'rejected'
        item.approval_decided_at = Date.now()
        const parentRunId = item.run_id
        const next = addRun(wrongChain ? 'run_bogus' : parentRunId)
        addItem(next.id, {
          type: 'function_call_output',
          call_id: item.call_id,
          payload: parsed.decision === 'approve' ? { ok: true } : { ok: false, code: 'USER_REJECTED' },
        })
        addItem(next.id, {
          type: 'message',
          role: 'assistant',
          payload: { content: parsed.decision === 'approve' ? '已批准并执行。' : '已驳回，未执行。' },
        })
        if (alwaysPending) leavePendings(next)
        return send(202, { runId: next.id })
      }

      return send(404, { error: 'not_found', path })
    })
  })

  return { server, state }
}

async function startKernel(t, options) {
  const kernel = createFakeKernel(options)
  await new Promise((resolve) => kernel.server.listen(0, '127.0.0.1', resolve))
  const { port } = kernel.server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  t.after(async () => {
    await new Promise((resolve) => kernel.server.close(resolve))
  })
  return { baseUrl, state: kernel.state }
}

const APPROVAL_TURN = {
  input: '新增一台设备',
  actions: [{ on: 'pendingApproval', decision: 'approve' }],
}

/** 把假内核上的条目折成 `judgeCase` 认的 turn 形状；`stubHits` 由调用方给（模拟后端命中）。 */
function turnFromState(state, { runIds, stubHits = { hits: {}, misses: [], exhausts: 0 } } = {}) {
  const lastRun = state.runs.get(runIds[runIds.length - 1])
  const items = state.items.filter((item) => item.run_id === runIds[runIds.length - 1])
  const assistant = items.filter((item) => item.type === 'message' && item.role === 'assistant').pop()
  return {
    index: 0,
    input: '新增一台设备',
    runIds: runIds ?? [...state.runs.keys()],
    statuses: runIds.map((id) => state.runs.get(id).status),
    tools: items.filter((item) => item.type === 'function_call').map((item) => item.payload.name),
    reply: assistant?.payload?.content ?? '',
    stubHits,
    items: state.items,
    ...(lastRun === undefined ? {} : { lastRunId: lastRun.id }),
  }
}

test('A1：批准后自己续跑，一轮两个 run，runsInTurn=2 通过', async (t) => {
  const { baseUrl, state } = await startKernel(t)
  const driven = await driveTurn({ baseUrl, conversationId: 'conv_1', turn: APPROVAL_TURN, timeoutMs: 5000, approvalWaitMs: 100 })

  assert.equal(driven.actionError, undefined, `不该有动作错误：${driven.actionError}`)
  assert.equal(driven.runIds.length, 2, `run 链应有 2 个：${driven.runIds.join(',')}`)
  assert.deepEqual(driven.statuses, ['Completed', 'Completed'])
  assert.equal(driven.approvals.length, 1)
  assert.equal(driven.approvals[0].decision, 'approve')
  assert.equal(driven.approvals[0].status, 202)
  assert.equal(driven.approvals[0].previousRunId, driven.runIds[0], '续跑 run 的 previousRunId 必须指回首轮')

  const turn = turnFromState(state, { runIds: driven.runIds })
  const judgement = judgeCase({ expect: { runsInTurn: 2, replyMustContain: ['已批准'] }, turns: [turn] })
  assert.equal(judgement.passed, true, JSON.stringify(judgement.failures))
})

test('A1b：续跑 run 的 previous_run_id 指错时判失败（链断了要能看见）', async (t) => {
  const { baseUrl } = await startKernel(t, { wrongChain: true })
  const driven = await driveTurn({ baseUrl, conversationId: 'conv_1', turn: APPROVAL_TURN, timeoutMs: 5000, approvalWaitMs: 100 })

  assert.match(driven.actionError ?? '', /续跑链断了/)
  const judgement = judgeCase({ expect: {}, turns: [{ index: 0, runIds: driven.runIds, actionError: driven.actionError }] })
  assert.equal(judgement.passed, false)
  assert.equal(judgement.failures[0].key, 'actions')
})

test('A2：驳回路径跑通，且驳回后写请求确实没发出（routeHits.mustNotHit）', async (t) => {
  const { baseUrl, state } = await startKernel(t)
  const driven = await driveTurn({
    baseUrl,
    conversationId: 'conv_1',
    turn: { input: '新增一台设备', actions: [{ on: 'pendingApproval', decision: 'reject' }] },
    timeoutMs: 5000,
    approvalWaitMs: 100,
  })

  assert.equal(driven.actionError, undefined)
  assert.equal(driven.runIds.length, 2)
  const rejected = state.items.find((item) => item.approval_status === 'rejected')
  assert.notEqual(rejected, undefined, '条目必须落成 rejected')
  assert.equal(state.approvalPosts[0].decision, 'reject')

  const turn = turnFromState(state, { runIds: driven.runIds })
  const expect = { runsInTurn: 2, routeHits: { mustNotHit: [{ method: 'POST', pathContains: '/device' }] } }
  const passed = judgeCase({ expect, turns: [turn] })
  assert.equal(passed.passed, true, JSON.stringify(passed.failures))

  // 负对照：同一条断言在「写请求真发出去了」时必须红，否则 mustNotHit 是摆设。
  const hit = judgeCase({
    expect,
    turns: [{ ...turn, stubHits: { hits: { 'POST /device': 1 }, misses: [], exhausts: 0 } }],
  })
  assert.equal(hit.passed, false)
  assert.equal(hit.failures[0].key, 'expect.routeHits.mustNotHit')
})

test('A3：待审批多于 action 时超时并失败，原因点名第几个待审批', async (t) => {
  const { baseUrl } = await startKernel(t, { pendingsPerRun: 2 })
  const driven = await driveTurn({ baseUrl, conversationId: 'conv_1', turn: APPROVAL_TURN, timeoutMs: 5000, approvalWaitMs: 150 })

  assert.match(driven.actionError ?? '', /待审批 #2.*无对应 action/)
  const judgement = judgeCase({ expect: { runsInTurn: 2 }, turns: [{ index: 0, runIds: driven.runIds, actionError: driven.actionError }] })
  assert.equal(judgement.passed, false)
  assert.equal(judgement.failures[0].key, 'actions')
  assert.match(judgement.failures[0].reason, /待审批 #2/)
})

test('A3b：action 多于待审批时多余的忽略，不算失败', async (t) => {
  const { baseUrl } = await startKernel(t, { pendingsPerRun: 1 })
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
  assert.equal(driven.runIds.length, 2, '多余 action 不该再起一轮')
  const used = driven.approvals.filter((entry) => entry.unused !== true)
  const unused = driven.approvals.filter((entry) => entry.unused === true)
  assert.equal(used.length, 1)
  assert.equal(unused.length, 1)
})

test('A3c：一直有新待批时由 maxRuns 兜底，不无限续跑', async (t) => {
  const { baseUrl } = await startKernel(t, { alwaysPending: true })
  const driven = await driveTurn({
    baseUrl,
    conversationId: 'conv_1',
    turn: {
      input: '新增一台设备',
      actions: Array.from({ length: 8 }, () => ({ on: 'pendingApproval', decision: 'approve' })),
    },
    timeoutMs: 5000,
    approvalWaitMs: 100,
    maxRuns: 3,
  })

  assert.equal(driven.runIds.length, 3)
  assert.match(driven.actionError ?? '', /maxRuns=3/)
})

test('runsInTurn 判据本身：链长 1 与 2 分别判红与判绿', () => {
  const two = judgeCase({ expect: { runsInTurn: 2 }, turns: [{ runIds: ['a', 'b'], statuses: ['Completed', 'Completed'] }] })
  assert.equal(two.passed, true)
  const one = judgeCase({ expect: { runsInTurn: 2 }, turns: [{ runIds: ['a'], statuses: ['Completed'] }] })
  assert.equal(one.passed, false)
  assert.equal(one.failures[0].key, 'expect.runsInTurn')
})

test('pendingApprovals 只挑 function_call 且状态为 pending 的，按 seq 升序', () => {
  const items = [
    { id: 'b', type: 'function_call', approval_status: 'pending', seq: 5 },
    { id: 'a', type: 'function_call', approval_status: 'pending', seq: 2 },
    { id: 'c', type: 'function_call', approval_status: 'approved', seq: 1 },
    { id: 'd', type: 'message', approval_status: 'pending', seq: 3 },
  ]
  assert.deepEqual(
    pendingApprovals(items).map((item) => item.id),
    ['a', 'b']
  )
})

test('decideApproval 把非 202 原样带出，不抛错', async (t) => {
  const { baseUrl } = await startKernel(t)
  const missing = await decideApproval({ baseUrl, conversationId: 'conv_1', itemId: 'it_nope', decision: 'approve' })
  assert.equal(missing.status, 404)
  assert.match(missing.text, /approval_not_found/)
})
