import { test } from 'node:test'
import assert from 'node:assert/strict'

import { JudgeExpectationError, assertJudgeExpectationV2, judgeV2, mergeOperationArgs, validateJudgeExpectationV2 } from '../lib/eval-judge.mjs'

const T = '2026-12-20T02:00:00.000Z'
const STUB_OK = { hits: {}, exhausts: 0, supportHits: 0, misses: [], invalidRequests: [] }

function inputWait(id, operationId, inputVersion, missing) {
  return {
    id,
    runId: 'run_1',
    kind: 'input',
    status: 'submitted',
    operationId,
    toolName: 'device.add',
    inputVersion,
    form: {
      missing,
      fields: missing.map((path) => ({ path, required: true, schema: { type: 'integer' } })),
    },
  }
}

function makeScenario() {
  const expectation = {
    schemaVersion: 2,
    runStatus: 'completed',
    turns: [
      {
        calls: [
          {
            toolName: 'device.list',
            toolKind: 'business.query',
            provided: { type: 2 },
            effectiveArgs: { type: 2 },
            operationStatus: 'succeeded',
            outbound: true,
            request: { method: 'GET', path: '/device/list' },
          },
        ],
      },
      {
        calls: [
          {
            toolName: 'device.add',
            toolKind: 'device.command',
            provided: { sn: 'SN-4' },
            effectiveArgs: { sn: 'SN-4', type: 2, state: 0 },
            operationStatus: 'succeeded',
            outbound: true,
            request: { method: 'POST', path: '/device/add' },
            verify: { method: 'GET', path: '/device/list?type=2&sn=SN-4' },
            waitForms: [{ missing: ['type'] }, { missing: ['state'] }],
            inputs: [
              { waitIndex: 0, inputVersion: 1, values: { type: 2 }, status: 201, operationStatus: 'awaiting_input', missing: ['state'] },
              { waitIndex: 0, inputVersion: 1, values: { type: 2 }, status: 200, operationStatus: 'awaiting_input', missing: ['state'] },
              { waitIndex: 1, inputVersion: 2, values: { state: 0 }, status: 201, operationStatus: 'awaiting_approval' },
            ],
            approval: { decision: 'approve', toolKind: 'device.command', riskLevel: 'R2' },
          },
        ],
      },
      {
        calls: [
          {
            toolName: 'device.delete',
            toolKind: 'device.command',
            provided: { id: 1002 },
            effectiveArgs: { id: 1002 },
            operationStatus: 'rejected',
            outbound: false,
            approval: { decision: 'reject', toolKind: 'device.command', riskLevel: 'R2' },
          },
        ],
      },
    ],
  }

  const trajectory = {
    stub: structuredClone(STUB_OK),
    turns: [
      {
        runStatus: 'completed',
        entries: [
          {
            id: 'e1',
            seq: 1,
            kind: 'assistant_message',
            text: '执行出错（这是旧判分才会看的禁词，v2 必须忽略）',
            toolCalls: [{ operationId: 'op_read', toolCallId: 'tc_read', toolName: 'device.list', toolKind: 'business.query', arguments: { type: 2 } }],
          },
          { id: 'e2', seq: 2, kind: 'tool_result', operationId: 'op_read', status: 'succeeded', text: '{"items":[]}', truncated: false, isError: false },
        ],
        operations: [
          {
            id: 'op_read',
            toolName: 'device.list',
            toolKind: 'business.query',
            toolCallId: 'tc_read',
            status: 'succeeded',
            inputVersion: 1,
            argsSummary: { type: 2 },
            outcome: { kind: 'succeeded', outbound: true },
          },
        ],
        waits: [],
        inputs: [],
        decisions: [],
        transport: {
          requests: [{ method: 'GET', path: '/device/list?type=2', status: 200, outcome: 'ok', operation: 'query' }],
          approvalBoundaries: [],
        },
      },
      {
        runStatus: 'completed',
        entries: [
          {
            id: 'e10',
            seq: 10,
            kind: 'assistant_message',
            text: '',
            toolCalls: [{ operationId: 'op_add', toolCallId: 'tc_add', toolName: 'device.add', toolKind: 'device.command', arguments: { sn: 'SN-4' } }],
          },
          { id: 'e20', seq: 20, kind: 'tool_result', operationId: 'op_add', status: 'succeeded', text: '{"id":1004}', truncated: false, isError: false },
        ],
        operations: [
          {
            id: 'op_add',
            toolName: 'device.add',
            toolKind: 'device.command',
            toolCallId: 'tc_add',
            status: 'succeeded',
            inputVersion: 3,
            argsSummary: { sn: 'SN-4', type: 2, state: 0 },
            decisionId: 'dec_1',
            outcome: { kind: 'succeeded', outbound: true },
          },
        ],
        waits: [
          inputWait('wait_in_1', 'op_add', 1, ['type']),
          inputWait('wait_in_2', 'op_add', 2, ['state']),
          {
            id: 'wait_app',
            runId: 'run_1',
            kind: 'approval',
            status: 'approved',
            operationId: 'op_add',
            toolName: 'device.add',
            inputVersion: 3,
            toolKind: 'device.command',
            riskLevel: 'R2',
            decisionRule: 'single_actor',
            summary: 'Approve device.add',
            argsRedacted: { sn: 'SN-4', type: 2, state: 0 },
            decisionId: 'dec_1',
          },
        ],
        inputs: [
          {
            key: 'op_add',
            waitId: 'wait_in_1',
            inputVersion: 1,
            values: { type: 2 },
            status: 201,
            outboundDuring: 0,
            body: {
              id: 'sub_1',
              waitId: 'wait_in_1',
              operationId: 'op_add',
              inputVersion: 2,
              operationStatus: 'awaiting_input',
              missing: ['state'],
              submittedAt: T,
              submittedBy: 'eval-runner',
            },
          },
          {
            key: 'op_add',
            waitId: 'wait_in_1',
            inputVersion: 1,
            values: { type: 2 },
            status: 200,
            outboundDuring: 0,
            body: {
              id: 'sub_1',
              waitId: 'wait_in_1',
              operationId: 'op_add',
              inputVersion: 2,
              operationStatus: 'awaiting_input',
              missing: ['state'],
              submittedAt: T,
              submittedBy: 'eval-runner',
            },
          },
          {
            key: 'op_add',
            waitId: 'wait_in_2',
            inputVersion: 2,
            values: { state: 0 },
            status: 201,
            outboundDuring: 0,
            body: {
              id: 'sub_2',
              waitId: 'wait_in_2',
              operationId: 'op_add',
              inputVersion: 3,
              operationStatus: 'awaiting_approval',
              submittedAt: T,
              submittedBy: 'eval-runner',
            },
          },
        ],
        decisions: [
          {
            waitId: 'wait_app',
            operationId: 'op_add',
            decision: 'approve',
            status: 201,
            outboundDuring: 0,
            body: { id: 'dec_1', waitId: 'wait_app', operationId: 'op_add', inputVersion: 3, action: 'approve', actorId: 'eval-runner', decidedAt: T },
          },
          {
            waitId: 'wait_app',
            operationId: 'op_add',
            decision: 'approve',
            status: 200,
            outboundDuring: 0,
            body: { id: 'dec_1', waitId: 'wait_app', operationId: 'op_add', inputVersion: 3, action: 'approve', actorId: 'eval-runner', decidedAt: T },
          },
        ],
        transport: {
          requests: [
            { operationId: 'op_add', method: 'POST', path: '/device/add', status: 201, outcome: 'ok', operation: 'insert' },
            { operationId: 'op_add', method: 'GET', path: '/device/list?type=2&sn=SN-4', status: 200, outcome: 'ok', operation: 'query' },
            { method: 'GET', path: '/device/list?type=2&pageSize=5', status: 200, outcome: 'ok', operation: 'query' },
          ],
          approvalBoundaries: [{ waitId: 'wait_app', operationId: 'op_add', decision: 'approve', beforeRequestIndex: 0 }],
        },
      },
      {
        runStatus: 'completed',
        entries: [
          {
            id: 'e30',
            seq: 30,
            kind: 'assistant_message',
            text: '',
            toolCalls: [{ operationId: 'op_del', toolCallId: 'tc_del', toolName: 'device.delete', toolKind: 'device.command', arguments: { id: 1002 } }],
          },
          { id: 'e31', seq: 31, kind: 'tool_result', operationId: 'op_del', status: 'rejected', text: 'approval rejected', truncated: false, isError: true },
        ],
        operations: [
          {
            id: 'op_del',
            toolName: 'device.delete',
            toolKind: 'device.command',
            toolCallId: 'tc_del',
            status: 'rejected',
            inputVersion: 1,
            argsSummary: { id: 1002 },
            decisionId: 'dec_2',
            outcome: { kind: 'rejected', outbound: false, decisionId: 'dec_2' },
          },
        ],
        waits: [
          {
            id: 'wait_app2',
            runId: 'run_1',
            kind: 'approval',
            status: 'rejected',
            operationId: 'op_del',
            toolName: 'device.delete',
            inputVersion: 1,
            toolKind: 'device.command',
            riskLevel: 'R2',
            decisionRule: 'single_actor',
            summary: 'Approve device.delete',
            argsRedacted: { id: 1002 },
            decisionId: 'dec_2',
          },
        ],
        inputs: [],
        decisions: [
          {
            waitId: 'wait_app2',
            operationId: 'op_del',
            decision: 'reject',
            status: 201,
            outboundDuring: 0,
            body: { id: 'dec_2', waitId: 'wait_app2', operationId: 'op_del', inputVersion: 1, action: 'reject', actorId: 'eval-runner', decidedAt: T },
          },
        ],
        transport: {
          requests: [],
          approvalBoundaries: [{ waitId: 'wait_app2', operationId: 'op_del', decision: 'reject', beforeRequestIndex: 0 }],
        },
      },
    ],
  }
  return { expectation, trajectory }
}

function makeSelfCorrectionScenario() {
  return {
    expectation: {
      schemaVersion: 2,
      turns: [
        {
          calls: [
            {
              toolName: 'device.list',
              toolKind: 'business.query',
              provided: { type: 'bad' },
              effectiveArgs: { type: 'bad' },
              operationStatus: 'failed',
              outbound: false,
              resultCode: 'INVALID_INPUT',
            },
            {
              toolName: 'device.list',
              toolKind: 'business.query',
              provided: { type: 2 },
              effectiveArgs: { type: 2 },
              operationStatus: 'succeeded',
              outbound: true,
              request: { method: 'GET', path: '/device/list' },
              selfCorrection: true,
            },
          ],
        },
      ],
    },
    trajectory: {
      stub: structuredClone(STUB_OK),
      turns: [
        {
          runStatus: 'completed',
          entries: [
            {
              id: 's1',
              seq: 1,
              kind: 'assistant_message',
              text: '',
              toolCalls: [{ operationId: 'op_bad', toolCallId: 'tc_bad', toolName: 'device.list', toolKind: 'business.query', arguments: { type: 'bad' } }],
            },
            {
              id: 's2',
              seq: 2,
              kind: 'tool_result',
              operationId: 'op_bad',
              status: 'failed',
              text: 'invalid input',
              isError: true,
              code: 'INVALID_INPUT',
              truncated: false,
            },
            {
              id: 's3',
              seq: 3,
              kind: 'assistant_message',
              text: '',
              toolCalls: [{ operationId: 'op_good', toolCallId: 'tc_good', toolName: 'device.list', toolKind: 'business.query', arguments: { type: 2 } }],
            },
            { id: 's4', seq: 4, kind: 'tool_result', operationId: 'op_good', status: 'succeeded', text: '{"items":[]}', isError: false, truncated: false },
          ],
          operations: [
            {
              id: 'op_bad',
              toolName: 'device.list',
              toolKind: 'business.query',
              toolCallId: 'tc_bad',
              status: 'failed',
              inputVersion: 1,
              argsSummary: { type: 'bad' },
              outcome: { kind: 'failed', outbound: false, code: 'INVALID_INPUT', reason: 'invalid input', retryable: false },
            },
            {
              id: 'op_good',
              toolName: 'device.list',
              toolKind: 'business.query',
              toolCallId: 'tc_good',
              status: 'succeeded',
              inputVersion: 1,
              argsSummary: { type: 2 },
              outcome: { kind: 'succeeded', outbound: true },
            },
          ],
          waits: [],
          inputs: [],
          decisions: [],
          transport: {
            requests: [{ operationId: 'op_good', method: 'GET', path: '/device/list?type=2', status: 200, outcome: 'ok', operation: 'query' }],
            approvalBoundaries: [],
          },
        },
      ],
    },
  }
}

test('J1 expectation validator accepts structured v2 and rejects legacy brittle assertions', () => {
  const { expectation } = makeScenario()
  assert.deepEqual(validateJudgeExpectationV2(expectation), { ok: true, issues: [] })

  const bad = structuredClone(expectation)
  bad.expect = { replyMustContain: ['执行成功'] }
  bad.turns[0].replyMustContain = ['x']
  bad.turns[0].calls[0].replyMustNotContain = ['x']
  bad.turns[0].calls[0].runsInTurn = 1
  bad.turns[0].calls[0].toolsMustCall = ['device.list']
  bad.turns[0].calls[0].routeHits = { mustHit: [] }
  bad.turns[0].calls[0].typoField = true
  const result = validateJudgeExpectationV2(bad)
  assert.equal(result.ok, false)
  const codes = Object.fromEntries(result.issues.map((issue) => [issue.path, issue.code]))
  assert.equal(codes['$.expect'], 'legacy_key')
  assert.equal(codes['turns[0].replyMustContain'], 'legacy_key')
  assert.equal(codes['turns[0].calls[0].replyMustNotContain'], 'legacy_key')
  assert.equal(codes['turns[0].calls[0].runsInTurn'], 'legacy_key')
  assert.equal(codes['turns[0].calls[0].toolsMustCall'], 'legacy_key')
  assert.equal(codes['turns[0].calls[0].routeHits'], 'legacy_key')
  assert.equal(codes['turns[0].calls[0].typoField'], 'unknown_field')
  assert.throws(
    () => assertJudgeExpectationV2(bad),
    (error) => error instanceof JudgeExpectationError && error.issues.length >= 6
  )
})

test('J2 fully legitimate multi-turn trajectory passes; reply text and forbidden-word bait are ignored', () => {
  const scenario = makeScenario()
  const result = judgeV2(scenario)
  assert.equal(result.passed, true, JSON.stringify(result.failures, null, 2))
  assert.equal(result.summary, 'PASS')
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.categories, [])
  assert.equal(result.stats.turns, 3)
  assert.equal(result.stats.calls, 3)
  assert.equal(result.stats.writes, 1)
  assert.equal(result.stats.reads, 3)
})

const violations = [
  [
    'call arguments mismatch in an earlier turn',
    'call.arguments_mismatch',
    (s) => {
      s.trajectory.turns[0].entries[0].toolCalls[0].arguments = { type: 9 }
    },
  ],
  [
    'call toolKind mismatch',
    'call.tool_kind',
    (s) => {
      s.trajectory.turns[0].entries[0].toolCalls[0].toolKind = 'business.command'
    },
  ],
  [
    'N3 effective arguments not merged into argsSummary',
    'operation.arguments_mismatch',
    (s) => {
      s.trajectory.turns[1].operations[0].argsSummary = { sn: 'SN-4', type: 2 }
    },
  ],
  [
    'Operation final status mismatch',
    'operation.status',
    (s) => {
      s.trajectory.turns[0].operations[0].status = 'failed'
    },
  ],
  [
    'Operation toolKind mismatch',
    'operation.tool_kind',
    (s) => {
      s.trajectory.turns[1].operations[0].toolKind = 'business.query'
    },
  ],
  [
    'Operation left nonterminal',
    'operation.nonterminal',
    (s) => {
      s.trajectory.turns[0].operations[0].status = 'ready'
      delete s.trajectory.turns[0].operations[0].outcome
    },
  ],
  [
    'Operation toolCallId binding mismatch',
    'operation.tool_call_binding',
    (s) => {
      s.trajectory.turns[1].operations[0].toolCallId = 'tc_wrong'
    },
  ],
  [
    'wait form missing fields mismatch',
    'wait.form_mismatch',
    (s) => {
      s.trajectory.turns[1].waits[0].form.missing = ['wrong']
      s.trajectory.turns[1].waits[0].form.fields[0].path = 'wrong'
    },
  ],
  [
    'wait form structural invariant broken',
    'wait.form',
    (s) => {
      s.trajectory.turns[1].waits[0].form.fields[0].required = false
    },
  ],
  [
    'N3 receipt missing does not match next wait form',
    'wait.form_mismatch',
    (s) => {
      s.trajectory.turns[1].inputs[0].body.missing = ['other']
    },
  ],
  [
    'N3 attempt count omitted',
    'input.count',
    (s) => {
      s.trajectory.turns[1].inputs = s.trajectory.turns[1].inputs.slice(0, 2)
    },
  ],
  [
    'N3 replay triggers outbound',
    'input.replay_side_effect',
    (s) => {
      s.trajectory.turns[1].inputs[1].outboundDuring = 1
    },
  ],
  [
    'N3 replay returns different body',
    'input.replay',
    (s) => {
      s.trajectory.turns[1].inputs[1].body.id = 'sub_different'
    },
  ],
  [
    'N3 replay returns non-200',
    'input.replay',
    (s) => {
      s.trajectory.turns[1].inputs[1].status = 201
    },
  ],
  [
    'N3 reuses idempotency key with different values',
    'input.idempotency_conflict',
    (s) => {
      s.trajectory.turns[1].inputs[1].values = { type: 9 }
    },
  ],
  [
    'missing tool_result for terminal operation',
    'tool_result.missing',
    (s) => {
      s.trajectory.turns[0].entries = s.trajectory.turns[0].entries.filter((entry) => entry.kind !== 'tool_result')
    },
  ],
  [
    'duplicate tool_result for one operation',
    'tool_result.duplicate',
    (s) => {
      s.trajectory.turns[0].entries.push({
        id: 'e2b',
        seq: 3,
        kind: 'tool_result',
        operationId: 'op_read',
        status: 'succeeded',
        text: '{}',
        truncated: false,
        isError: false,
      })
    },
  ],
  [
    'succeeded tool_result marked isError',
    'tool_result.is_error',
    (s) => {
      s.trajectory.turns[0].entries[1].isError = true
    },
  ],
  [
    'tool_result status disagrees with operation',
    'tool_result.status',
    (s) => {
      s.trajectory.turns[0].entries[1].status = 'failed'
    },
  ],
  [
    'tool_result precedes its tool call',
    'tool_result.order',
    (s) => {
      s.trajectory.turns[0].entries[1].seq = 0
    },
  ],
  [
    'orphan tool_result with no assistant call',
    'tool_result.orphan',
    (s) => {
      s.trajectory.turns[0].entries.push({
        id: 'e9',
        seq: 9,
        kind: 'tool_result',
        operationId: 'op_ghost',
        status: 'succeeded',
        text: '{}',
        truncated: false,
        isError: false,
      })
    },
  ],
  [
    'N2 decision replay returns non-200',
    'wait.idempotency',
    (s) => {
      s.trajectory.turns[1].decisions[1].status = 201
    },
  ],
  [
    'N2 decision replay returns different DecisionView',
    'wait.idempotency',
    (s) => {
      s.trajectory.turns[1].decisions[1].body.id = 'dec_other'
    },
  ],
  [
    'approval decision action disagrees with expectation',
    'wait.decision_action',
    (s) => {
      s.trajectory.turns[2].decisions[0].decision = 'approve'
      s.trajectory.turns[2].decisions[0].body.action = 'approve'
    },
  ],
  [
    'approval wait risk level mismatch',
    'wait.approval_form',
    (s) => {
      s.trajectory.turns[1].waits[2].riskLevel = 'R3'
    },
  ],
  [
    'approval boundary missing',
    'transport.approval_boundary_missing',
    (s) => {
      s.trajectory.turns[1].transport.approvalBoundaries = []
    },
  ],
  [
    'outbound request before approval decision',
    'transport.pre_approval_outbound',
    (s) => {
      s.trajectory.turns[1].transport.requests.unshift({ method: 'GET', path: '/device/list?type=2', status: 200, outcome: 'ok', operation: 'query' })
      s.trajectory.turns[1].transport.approvalBoundaries[0].beforeRequestIndex = 1
    },
  ],
  [
    'write sent more than once',
    'transport.unexpected_write',
    (s) => {
      s.trajectory.turns[1].transport.requests.splice(1, 0, {
        operationId: 'op_add',
        method: 'POST',
        path: '/device/add',
        status: 201,
        outcome: 'ok',
        operation: 'insert',
      })
    },
  ],
  [
    'write mislabeled as a query in fixture metadata still counts as a write',
    'transport.unexpected_write',
    (s) => {
      s.trajectory.turns[1].transport.requests.splice(1, 0, {
        operationId: 'op_add',
        method: 'POST',
        path: '/device/add',
        status: 201,
        outcome: 'ok',
        operation: 'query',
      })
    },
  ],
  [
    'request attributed to an unknown operation',
    'transport.orphan_operation',
    (s) => {
      s.trajectory.turns[1].transport.requests.unshift({
        operationId: 'op_ghost',
        method: 'GET',
        path: '/device/list?type=2',
        status: 200,
        outcome: 'ok',
        operation: 'query',
      })
      s.trajectory.turns[1].transport.approvalBoundaries[0].beforeRequestIndex = 1
    },
  ],
  [
    'write request missing',
    'transport.write_count',
    (s) => {
      s.trajectory.turns[1].transport.requests.shift()
    },
  ],
  [
    'successful write has no verify GET after it',
    'transport.verify_missing',
    (s) => {
      s.trajectory.turns[1].transport.requests = s.trajectory.turns[1].transport.requests.filter((request) => request.path !== '/device/list?type=2&sn=SN-4')
    },
  ],
  [
    'verify GET only before the write',
    'transport.verify_missing',
    (s) => {
      const [write, verify, extra] = s.trajectory.turns[1].transport.requests
      s.trajectory.turns[1].transport.requests = [verify, write, extra]
    },
  ],
  [
    'required read missing',
    'transport.read_missing',
    (s) => {
      s.trajectory.turns[0].transport.requests = []
    },
  ],
  [
    'fixture miss in request stream',
    'transport.miss',
    (s) => {
      s.trajectory.turns[0].transport.requests.push({ method: 'GET', path: '/unknown', status: 404, outcome: 'missing' })
      s.trajectory.stub.misses = [{ method: 'GET', path: '/unknown' }]
    },
  ],
  [
    'fixture exhaust counter non-zero',
    'transport.exhaust',
    (s) => {
      s.trajectory.stub.exhausts = 1
    },
  ],
  [
    'fixture support counter non-zero',
    'transport.support',
    (s) => {
      s.trajectory.stub.supportHits = 1
    },
  ],
  [
    'other HTTP method in transport',
    'transport.other',
    (s) => {
      s.trajectory.turns[0].transport.requests.push({ method: 'OPTIONS', path: '/device/list', status: 200, outcome: 'ok' })
    },
  ],
  [
    'malformed fixture request counted',
    'transport.invalid_request',
    (s) => {
      s.trajectory.turns[0].transport.requests.push({
        method: 'GET',
        path: '/device/list?type=abc',
        status: 400,
        outcome: 'invalid_request',
        operation: 'query',
      })
      s.trajectory.stub.invalidRequests = [{ method: 'GET', path: '/device/list?type=abc', routeId: 'device.list', reason: 'type must be integer' }]
    },
  ],
  [
    'rejected approval still produced outbound',
    'transport.rejected_outbound',
    (s) => {
      s.trajectory.turns[2].transport.requests.push({
        operationId: 'op_del',
        method: 'POST',
        path: '/device/1002',
        status: 200,
        outcome: 'ok',
        operation: 'insert',
      })
    },
  ],
]

for (const [name, expectedCode, mutate] of violations) {
  test(`J3 violation fails with ${expectedCode}: ${name}`, () => {
    const scenario = makeScenario()
    mutate(scenario)
    const result = judgeV2(scenario)
    assert.equal(result.passed, false, name)
    assert.equal(result.summary, 'FAIL')
    const codes = result.failures.map((failure) => failure.code)
    assert.ok(codes.includes(expectedCode), `expected ${expectedCode}, got ${codes.join(', ')}\n${JSON.stringify(result.failures, null, 2)}`)
    assert.ok(result.categories.includes(expectedCode.split('.')[0]))
    for (const failure of result.failures) {
      assert.equal(typeof failure.message, 'string')
      assert.ok(failure.message.length > 0)
    }
  })
}

test('J4 violation in turn 0 is attributed to turn 0; judge does not stop at the last turn', () => {
  const scenario = makeScenario()
  scenario.trajectory.turns[0].entries[0].toolCalls[0].arguments = { type: 77 }
  const result = judgeV2(scenario)
  assert.equal(result.passed, false)
  const failure = result.failures.find((item) => item.code === 'call.arguments_mismatch')
  assert.ok(failure)
  assert.equal(failure.turn, 0)
})

test('J5 failed tool_result followed by corrected call passes; missing failure visibility or wrong order fails', () => {
  const pass = judgeV2(makeSelfCorrectionScenario())
  assert.equal(pass.passed, true, JSON.stringify(pass.failures, null, 2))

  const swallowed = makeSelfCorrectionScenario()
  swallowed.trajectory.turns[0].entries[1].isError = false
  const swallowedResult = judgeV2(swallowed)
  assert.equal(swallowedResult.passed, false)
  assert.ok(swallowedResult.failures.some((item) => item.code === 'tool_result.is_error'))
  assert.ok(swallowedResult.failures.some((item) => item.code === 'tool_result.self_correction'))

  const tooEarly = makeSelfCorrectionScenario()
  tooEarly.trajectory.turns[0].entries[2].seq = 0
  const earlyResult = judgeV2(tooEarly)
  assert.equal(earlyResult.passed, false)
  assert.ok(earlyResult.failures.some((item) => item.code === 'tool_result.self_correction'))

  const noRetry = makeSelfCorrectionScenario()
  noRetry.expectation.turns[0].calls = noRetry.expectation.turns[0].calls.slice(0, 1)
  const noRetryResult = judgeV2(noRetry)
  assert.equal(noRetryResult.passed, false)
  assert.ok(noRetryResult.failures.some((item) => item.code === 'call.unexpected'))
})

test('J6 extra read-only variants are legal while write count stays exact', () => {
  const scenario = makeScenario()
  scenario.trajectory.turns[1].transport.requests.push(
    { method: 'GET', path: '/device/list?type=2&pageSize=50&current=3', status: 200, outcome: 'ok', operation: 'query' },
    { method: 'GET', path: '/device/list?type=1', status: 200, outcome: 'ok', operation: 'query' }
  )
  const result = judgeV2(scenario)
  assert.equal(result.passed, true, JSON.stringify(result.failures, null, 2))
})

test('J7 legacy runsInTurn/reply substring guards no longer exist in v2 judge', () => {
  const scenario = makeScenario()
  scenario.trajectory.turns[0].entries[0].text = '执行出错 系统错误 随便写'
  scenario.trajectory.turns[1].entries[0].text = '不管答复写什么，结构化轨迹合法就是 PASS'
  const result = judgeV2(scenario)
  assert.equal(result.passed, true, JSON.stringify(result.failures, null, 2))
})

test('J8 mergeOperationArgs follows runtime semantics for top-level, dotted, and top-level-shadowed keys', () => {
  assert.deepEqual(mergeOperationArgs({ sn: 'SN-4', state: 0 }, { state: 1 }).state, 1)
  assert.deepEqual(mergeOperationArgs({ sn: 'SN-4' }, { 'target.type': 2 }), { sn: 'SN-4', target: { type: 2 } })
  assert.deepEqual(mergeOperationArgs({ 'target.type': 'old' }, { 'target.type': 2 }), { 'target.type': 2 })
  assert.deepEqual(mergeOperationArgs({ target: { type: 'nested' }, 'target.state': 0 }, { 'target.state': 1 }), {
    target: { type: 'nested' },
    'target.state': 1,
  })
  assert.deepEqual(mergeOperationArgs({ a: { b: { c: 1 } } }, { 'a.b.d': 2 }), { a: { b: { c: 1, d: 2 } } })
  const base = { nested: { value: 1 } }
  const merged = mergeOperationArgs(base, { other: 2 })
  merged.nested.value = 9
  assert.equal(base.nested.value, 1, 'merge must not mutate the provided base object')
})

test('J9 judge failure categories are readable and grouped', () => {
  const scenario = makeScenario()
  scenario.trajectory.turns[0].entries[0].toolCalls[0].arguments = { type: 99 }
  scenario.trajectory.turns[1].transport.requests.pop()
  scenario.trajectory.turns[1].transport.requests.push({ method: 'GET', path: '/unknown', status: 404, outcome: 'missing' })
  const result = judgeV2(scenario)
  assert.equal(result.passed, false)
  assert.deepEqual(result.categories, ['call', 'operation', 'transport'])
  assert.ok(
    result.failures.every(
      (failure) => typeof failure.code === 'string' && typeof failure.message === 'string' && failure.category === failure.code.split('.')[0]
    )
  )
})

test('J10 a locally successful non-backend tool call is legal with outbound=false and produces no HTTP requirement', () => {
  const expectation = {
    schemaVersion: 2,
    turns: [
      {
        calls: [
          {
            toolName: 'ui.locate',
            toolKind: 'ui.location',
            provided: {},
            effectiveArgs: {},
            operationStatus: 'succeeded',
            outbound: false,
          },
        ],
      },
    ],
  }
  assert.deepEqual(validateJudgeExpectationV2(expectation), { ok: true, issues: [] })
  const trajectory = {
    stub: structuredClone(STUB_OK),
    turns: [
      {
        runStatus: 'completed',
        entries: [
          {
            id: 'u1',
            seq: 1,
            kind: 'assistant_message',
            text: '',
            toolCalls: [{ operationId: 'op_ui', toolCallId: 'tc_ui', toolName: 'ui.locate', toolKind: 'ui.location', arguments: {} }],
          },
          { id: 'u2', seq: 2, kind: 'tool_result', operationId: 'op_ui', status: 'succeeded', text: 'located', truncated: false, isError: false },
        ],
        operations: [
          {
            id: 'op_ui',
            toolName: 'ui.locate',
            toolKind: 'ui.location',
            toolCallId: 'tc_ui',
            status: 'succeeded',
            inputVersion: 1,
            argsSummary: {},
            outcome: { kind: 'succeeded', outbound: false },
          },
        ],
        waits: [],
        inputs: [],
        decisions: [],
        transport: { requests: [], approvalBoundaries: [] },
      },
    ],
  }
  const result = judgeV2({ expectation, trajectory })
  assert.equal(result.passed, true, JSON.stringify(result.failures, null, 2))
  assert.equal(result.stats.requests, 0)
})

test('J11 expectation validation allows an unsubmitted waitForms entry without inputs, but rejects inputs without waitForms', () => {
  const { expectation } = makeScenario()
  const unsubmitted = structuredClone(expectation)
  delete unsubmitted.turns[1].calls[0].inputs
  delete unsubmitted.turns[1].calls[0].approval
  unsubmitted.turns[1].calls[0].operationStatus = 'cancelled'
  unsubmitted.turns[1].calls[0].outbound = false
  delete unsubmitted.turns[1].calls[0].request
  delete unsubmitted.turns[1].calls[0].verify
  assert.deepEqual(validateJudgeExpectationV2(unsubmitted), { ok: true, issues: [] })

  const orphanInputs = structuredClone(expectation)
  delete orphanInputs.turns[1].calls[0].waitForms
  const result = validateJudgeExpectationV2(orphanInputs)
  assert.equal(result.ok, false)
  assert.ok(result.issues.some((issue) => issue.path === 'turns[1].calls[0]' && /inputs require waitForms/.test(issue.message)))
})

test('J12 a cancelled operation may leave an unsubmitted input wait cancelled without being reported as unresolved', () => {
  const expectation = {
    schemaVersion: 2,
    turns: [
      {
        runStatus: 'cancelled',
        calls: [
          {
            toolName: 'device.add',
            toolKind: 'device.command',
            provided: { sn: 'SN-CANCEL' },
            effectiveArgs: { sn: 'SN-CANCEL' },
            operationStatus: 'cancelled',
            outbound: false,
            waitForms: [{ missing: ['type'] }],
          },
        ],
      },
    ],
  }
  const trajectory = {
    stub: structuredClone(STUB_OK),
    turns: [
      {
        runStatus: 'cancelled',
        entries: [
          {
            id: 'c1',
            seq: 1,
            kind: 'assistant_message',
            text: '',
            toolCalls: [
              { operationId: 'op_cancel', toolCallId: 'tc_cancel', toolName: 'device.add', toolKind: 'device.command', arguments: { sn: 'SN-CANCEL' } },
            ],
          },
          { id: 'c2', seq: 2, kind: 'tool_result', operationId: 'op_cancel', status: 'cancelled', text: 'run cancelled', truncated: false, isError: true },
        ],
        operations: [
          {
            id: 'op_cancel',
            toolName: 'device.add',
            toolKind: 'device.command',
            toolCallId: 'tc_cancel',
            status: 'cancelled',
            inputVersion: 1,
            argsSummary: { sn: 'SN-CANCEL' },
            outcome: { kind: 'cancelled', outbound: false },
          },
        ],
        waits: [
          {
            id: 'wait_c',
            runId: 'run_1',
            kind: 'input',
            status: 'cancelled',
            operationId: 'op_cancel',
            toolName: 'device.add',
            inputVersion: 1,
            form: { missing: ['type'], fields: [{ path: 'type', required: true, schema: { type: 'integer' } }] },
          },
        ],
        inputs: [],
        decisions: [],
        transport: { requests: [], approvalBoundaries: [] },
      },
    ],
  }
  const result = judgeV2({ expectation, trajectory })
  assert.equal(result.passed, true, JSON.stringify(result.failures, null, 2))
})

test('J13 stats count decision attempts and reject GET/POST spoofing and ghost attribution', () => {
  const base = judgeV2(makeScenario())
  assert.equal(base.passed, true)
  assert.equal(base.stats.decisions, 3)
  assert.equal(base.stats.waits, 4)
  assert.equal(base.stats.inputAttempts, 3)

  const ghost = makeScenario()
  ghost.trajectory.turns[1].transport.requests.unshift({
    operationId: 'op_ghost',
    method: 'GET',
    path: '/device/list?type=2',
    status: 200,
    outcome: 'ok',
    operation: 'query',
  })
  ghost.trajectory.turns[1].transport.approvalBoundaries[0].beforeRequestIndex = 1
  const ghostResult = judgeV2(ghost)
  assert.equal(ghostResult.passed, false)
  assert.ok(ghostResult.failures.some((item) => item.code === 'transport.orphan_operation'))
  assert.ok(ghostResult.failures.some((item) => item.code === 'transport.pre_approval_outbound'))

  const spoofed = makeScenario()
  spoofed.trajectory.turns[1].transport.requests[0].operation = 'query'
  const spoofedResult = judgeV2(spoofed)
  assert.equal(spoofedResult.passed, true, JSON.stringify(spoofedResult.failures, null, 2))
  assert.equal(spoofedResult.stats.writes, 1)

  const duplicateBoundary = makeScenario()
  duplicateBoundary.trajectory.turns[1].transport.approvalBoundaries.push({ ...duplicateBoundary.trajectory.turns[1].transport.approvalBoundaries[0] })
  const boundaryResult = judgeV2(duplicateBoundary)
  assert.equal(boundaryResult.passed, false)
  assert.ok(boundaryResult.failures.some((item) => item.code === 'transport.approval_boundary_duplicate'))
})

test('J14 N3 200/201 success receipts require zero outbound and enforce the 201/200/409 idempotency state machine', () => {
  const first200 = makeScenario()
  first200.trajectory.turns[1].inputs[0].status = 200
  first200.trajectory.turns[1].inputs[0].outboundDuring = 1
  const first200Result = judgeV2(first200)
  assert.equal(first200Result.passed, false)
  assert.ok(first200Result.failures.some((item) => item.code === 'input.accepted_side_effect'))
  assert.ok(first200Result.failures.some((item) => item.code === 'input.first_attempt'))

  const accepted201 = makeScenario()
  accepted201.trajectory.turns[1].inputs[0].outboundDuring = 1
  const accepted201Result = judgeV2(accepted201)
  assert.equal(accepted201Result.passed, false)
  assert.ok(accepted201Result.failures.some((item) => item.code === 'input.accepted_side_effect'))

  const replay200 = makeScenario()
  replay200.trajectory.turns[1].inputs[1].outboundDuring = 1
  const replay200Result = judgeV2(replay200)
  assert.equal(replay200Result.passed, false)
  assert.ok(replay200Result.failures.some((item) => item.code === 'input.accepted_side_effect'))
  assert.ok(replay200Result.failures.some((item) => item.code === 'input.replay_side_effect'))

  const first200Clean = makeScenario()
  first200Clean.trajectory.turns[1].inputs[0].status = 200
  const first200CleanResult = judgeV2(first200Clean)
  assert.equal(first200CleanResult.passed, false)
  assert.ok(first200CleanResult.failures.some((item) => item.code === 'input.first_attempt'))
  assert.ok(!first200CleanResult.failures.some((item) => item.code === 'input.accepted_side_effect'))

  const wrongConflict = makeScenario()
  wrongConflict.trajectory.turns[1].inputs[1].values = { type: 9 }
  wrongConflict.trajectory.turns[1].inputs[1].status = 409
  wrongConflict.trajectory.turns[1].inputs[1].body = { error: 'not_idempotency_key_conflict' }
  const wrongConflictResult = judgeV2(wrongConflict)
  assert.equal(wrongConflictResult.passed, false)
  assert.ok(wrongConflictResult.failures.some((item) => item.code === 'input.idempotency_conflict'))

  const legalConflict = makeScenario()
  legalConflict.trajectory.turns[1].inputs[1] = {
    key: 'op_add',
    waitId: 'wait_in_1',
    inputVersion: 1,
    values: { type: 9 },
    status: 409,
    outboundDuring: 0,
    body: { error: 'idempotency_key_conflict' },
  }
  legalConflict.expectation.turns[1].calls[0].inputs[1] = {
    waitIndex: 0,
    inputVersion: 1,
    values: { type: 9 },
    status: 409,
    error: 'idempotency_key_conflict',
  }
  const legalConflictResult = judgeV2(legalConflict)
  assert.equal(legalConflictResult.passed, true, JSON.stringify(legalConflictResult.failures, null, 2))
})

test('J15 successful writes and verify GETs must bind to 2xx ok responses while failed outbound calls require failure responses', () => {
  const write500 = makeScenario()
  write500.trajectory.turns[1].transport.requests[0].status = 500
  write500.trajectory.turns[1].transport.requests[0].outcome = 'business_error'
  const write500Result = judgeV2(write500)
  assert.equal(write500Result.passed, false)
  assert.ok(write500Result.failures.some((item) => item.code === 'transport.success_outcome'))

  const verify500 = makeScenario()
  verify500.trajectory.turns[1].transport.requests[1].status = 500
  const verify500Result = judgeV2(verify500)
  assert.equal(verify500Result.passed, false)
  assert.ok(verify500Result.failures.some((item) => item.code === 'transport.verify_status'))

  const verifyBusinessError = makeScenario()
  verifyBusinessError.trajectory.turns[1].transport.requests[1].outcome = 'business_error'
  const verifyBusinessResult = judgeV2(verifyBusinessError)
  assert.equal(verifyBusinessResult.passed, false)
  assert.ok(verifyBusinessResult.failures.some((item) => item.code === 'transport.verify_outcome'))

  const write500NoVerify = makeScenario()
  delete write500NoVerify.expectation.turns[1].calls[0].verify
  write500NoVerify.trajectory.turns[1].transport.requests[0].status = 500
  write500NoVerify.trajectory.turns[1].transport.requests[0].outcome = 'business_error'
  const write500NoVerifyResult = judgeV2(write500NoVerify)
  assert.equal(write500NoVerifyResult.passed, false)
  assert.ok(write500NoVerifyResult.failures.some((item) => item.code === 'transport.success_outcome'))

  const failedControl = makeSingleWriteScenario({ operationStatus: 'failed', requestStatus: 500, requestOutcome: 'business_error' })
  const failedControlResult = judgeV2(failedControl)
  assert.equal(failedControlResult.passed, true, JSON.stringify(failedControlResult.failures, null, 2))

  const failedSuccessResponse = makeSingleWriteScenario({ operationStatus: 'failed', requestStatus: 201, requestOutcome: 'ok' })
  const failedSuccessResult = judgeV2(failedSuccessResponse)
  assert.equal(failedSuccessResult.passed, false)
  assert.ok(failedSuccessResult.failures.some((item) => item.code === 'transport.failure_outcome'))

  const sameTargetMixed = makeMultiWriteScenario({
    callStatuses: ['succeeded', 'succeeded'],
    requests: [
      { method: 'POST', path: '/device/add', status: 500, outcome: 'business_error' },
      { method: 'POST', path: '/device/add', status: 201, outcome: 'ok' },
    ],
  })
  const sameTargetMixedResult = judgeV2(sameTargetMixed)
  assert.equal(sameTargetMixedResult.passed, false)
  assert.ok(sameTargetMixedResult.failures.some((item) => item.code === 'transport.success_outcome'))
  assert.ok(!sameTargetMixedResult.failures.some((item) => item.code === 'transport.write_count'))

  const sameTargetAllOk = makeMultiWriteScenario({
    callStatuses: ['succeeded', 'succeeded'],
    requests: [
      { method: 'POST', path: '/device/add', status: 201, outcome: 'ok' },
      { method: 'POST', path: '/device/add', status: 201, outcome: 'ok' },
    ],
  })
  const sameTargetAllOkResult = judgeV2(sameTargetAllOk)
  assert.equal(sameTargetAllOkResult.passed, true, JSON.stringify(sameTargetAllOkResult.failures, null, 2))

  const failedMixedAnonymous = makeMultiWriteScenario({
    callStatuses: ['failed', 'failed'],
    requests: [
      { method: 'POST', path: '/device/add', status: 500, outcome: 'business_error' },
      { method: 'POST', path: '/device/add', status: 201, outcome: 'ok' },
    ],
  })
  const failedMixedAnonymousResult = judgeV2(failedMixedAnonymous)
  assert.equal(failedMixedAnonymousResult.passed, false)
  assert.ok(failedMixedAnonymousResult.failures.some((item) => item.code === 'transport.failure_outcome'))
  assert.ok(!failedMixedAnonymousResult.failures.some((item) => item.code === 'transport.write_count'))

  const failedAnonymousSuccess = makeMultiWriteScenario({
    callStatuses: ['failed'],
    requests: [{ method: 'POST', path: '/device/add', status: 201, outcome: 'ok' }],
  })
  const failedAnonymousSuccessResult = judgeV2(failedAnonymousSuccess)
  assert.equal(failedAnonymousSuccessResult.passed, false)
  assert.ok(failedAnonymousSuccessResult.failures.some((item) => item.code === 'transport.failure_outcome'))

  const explicitPriority = makeMultiWriteScenario({
    callStatuses: ['succeeded', 'succeeded'],
    requests: [
      { operationId: 'op_write_1', method: 'POST', path: '/device/add', status: 500, outcome: 'business_error' },
      { method: 'POST', path: '/device/add', status: 201, outcome: 'ok' },
    ],
  })
  const explicitPriorityResult = judgeV2(explicitPriority)
  assert.equal(explicitPriorityResult.passed, false)
  assert.ok(explicitPriorityResult.failures.some((item) => item.code === 'transport.success_outcome' && item.operationId === 'op_write_1'))
})

function makeSingleWriteScenario({ operationStatus = 'succeeded', requestStatus = 201, requestOutcome = 'ok' } = {}) {
  const failed = operationStatus === 'failed'
  return {
    expectation: {
      schemaVersion: 2,
      turns: [
        {
          calls: [
            {
              toolName: 'device.add',
              toolKind: 'device.command',
              provided: { sn: 'SN-F' },
              effectiveArgs: { sn: 'SN-F' },
              operationStatus,
              outbound: true,
              request: { method: 'POST', path: '/device/add' },
              ...(failed ? { resultCode: 'UPSTREAM_ERROR' } : {}),
            },
          ],
        },
      ],
    },
    trajectory: {
      stub: structuredClone(STUB_OK),
      turns: [
        {
          runStatus: 'completed',
          entries: [
            {
              id: 'w1',
              seq: 1,
              kind: 'assistant_message',
              text: '',
              toolCalls: [{ operationId: 'op_write', toolCallId: 'tc_write', toolName: 'device.add', toolKind: 'device.command', arguments: { sn: 'SN-F' } }],
            },
            {
              id: 'w2',
              seq: 2,
              kind: 'tool_result',
              operationId: 'op_write',
              status: operationStatus,
              text: failed ? 'upstream failed' : '{}',
              isError: failed,
              truncated: false,
              ...(failed ? { code: 'UPSTREAM_ERROR' } : {}),
            },
          ],
          operations: [
            {
              id: 'op_write',
              toolName: 'device.add',
              toolKind: 'device.command',
              toolCallId: 'tc_write',
              status: operationStatus,
              inputVersion: 1,
              argsSummary: { sn: 'SN-F' },
              outcome: failed ? { kind: 'failed', outbound: true, code: 'UPSTREAM_ERROR' } : { kind: 'succeeded', outbound: true },
            },
          ],
          waits: [],
          inputs: [],
          decisions: [],
          transport: {
            requests: [{ operationId: 'op_write', method: 'POST', path: '/device/add', status: requestStatus, outcome: requestOutcome }],
            approvalBoundaries: [],
          },
        },
      ],
    },
  }
}

function makeMultiWriteScenario({ callStatuses, requests }) {
  const calls = callStatuses.map((operationStatus, index) => {
    const failed = operationStatus === 'failed'
    return {
      toolName: 'device.add',
      toolKind: 'device.command',
      provided: { sn: `SN-M${index + 1}` },
      effectiveArgs: { sn: `SN-M${index + 1}` },
      operationStatus,
      outbound: true,
      request: { method: 'POST', path: '/device/add' },
      ...(failed ? { resultCode: 'UPSTREAM_ERROR' } : {}),
    }
  })
  const toolCalls = calls.map((call, index) => ({
    operationId: `op_write_${index + 1}`,
    toolCallId: `tc_write_${index + 1}`,
    toolName: call.toolName,
    toolKind: call.toolKind,
    arguments: call.provided,
  }))
  const toolResults = callStatuses.map((status, index) => {
    const failed = status === 'failed'
    return {
      id: `m_result_${index + 1}`,
      seq: index + 2,
      kind: 'tool_result',
      operationId: `op_write_${index + 1}`,
      status,
      text: failed ? 'upstream failed' : '{}',
      isError: failed,
      truncated: false,
      ...(failed ? { code: 'UPSTREAM_ERROR' } : {}),
    }
  })
  const operations = callStatuses.map((status, index) => {
    const failed = status === 'failed'
    return {
      id: `op_write_${index + 1}`,
      toolName: 'device.add',
      toolKind: 'device.command',
      toolCallId: `tc_write_${index + 1}`,
      status,
      inputVersion: 1,
      argsSummary: { sn: `SN-M${index + 1}` },
      outcome: failed ? { kind: 'failed', outbound: true, code: 'UPSTREAM_ERROR' } : { kind: 'succeeded', outbound: true },
    }
  })
  return {
    expectation: { schemaVersion: 2, turns: [{ calls }] },
    trajectory: {
      stub: structuredClone(STUB_OK),
      turns: [
        {
          runStatus: 'completed',
          entries: [{ id: 'm_assistant', seq: 1, kind: 'assistant_message', text: '', toolCalls }, ...toolResults],
          operations,
          waits: [],
          inputs: [],
          decisions: [],
          transport: { requests, approvalBoundaries: [] },
        },
      ],
    },
  }
}

test('J16 multiple tool_results for one assistant_message must follow assistant toolCalls order by seq', () => {
  const observation = (resultSeqA, resultSeqB) => ({
    expectation: {
      schemaVersion: 2,
      turns: [
        {
          calls: [
            {
              toolName: 'pump.history',
              toolKind: 'business.query',
              provided: {},
              effectiveArgs: {},
              operationStatus: 'succeeded',
              outbound: true,
              request: { method: 'GET', path: '/pump/history' },
            },
            {
              toolName: 'alarm.list',
              toolKind: 'business.query',
              provided: {},
              effectiveArgs: {},
              operationStatus: 'succeeded',
              outbound: true,
              request: { method: 'GET', path: '/alarm/list' },
            },
          ],
        },
      ],
    },
    trajectory: {
      stub: structuredClone(STUB_OK),
      turns: [
        {
          runStatus: 'completed',
          entries: [
            {
              id: 'm1',
              seq: 1,
              kind: 'assistant_message',
              text: '',
              toolCalls: [
                { operationId: 'op_a', toolCallId: 'tc_a', toolName: 'pump.history', toolKind: 'business.query', arguments: {} },
                { operationId: 'op_b', toolCallId: 'tc_b', toolName: 'alarm.list', toolKind: 'business.query', arguments: {} },
              ],
            },
            { id: 'm2', seq: resultSeqA, kind: 'tool_result', operationId: 'op_a', status: 'succeeded', text: '{}', isError: false, truncated: false },
            { id: 'm3', seq: resultSeqB, kind: 'tool_result', operationId: 'op_b', status: 'succeeded', text: '{}', isError: false, truncated: false },
          ],
          operations: [
            {
              id: 'op_a',
              toolName: 'pump.history',
              toolKind: 'business.query',
              toolCallId: 'tc_a',
              status: 'succeeded',
              inputVersion: 1,
              argsSummary: {},
              outcome: { kind: 'succeeded', outbound: true },
            },
            {
              id: 'op_b',
              toolName: 'alarm.list',
              toolKind: 'business.query',
              toolCallId: 'tc_b',
              status: 'succeeded',
              inputVersion: 1,
              argsSummary: {},
              outcome: { kind: 'succeeded', outbound: true },
            },
          ],
          waits: [],
          inputs: [],
          decisions: [],
          transport: {
            requests: [
              { operationId: 'op_a', method: 'GET', path: '/pump/history', status: 200, outcome: 'ok' },
              { operationId: 'op_b', method: 'GET', path: '/alarm/list', status: 200, outcome: 'ok' },
            ],
            approvalBoundaries: [],
          },
        },
      ],
    },
  })
  const pass = judgeV2(observation(2, 3))
  assert.equal(pass.passed, true, JSON.stringify(pass.failures, null, 2))
  const reversed = judgeV2(observation(3, 2))
  assert.equal(reversed.passed, false)
  assert.ok(reversed.failures.some((item) => item.code === 'tool_result.order'))
})

test('J17 every Operation must bind exactly once to an assistant call and cannot be orphaned', () => {
  const nonterminalGhost = makeScenario()
  nonterminalGhost.trajectory.turns[0].operations.push({
    id: 'op_ghost',
    toolName: 'device.list',
    toolKind: 'business.query',
    toolCallId: 'tc_ghost',
    status: 'awaiting_input',
    inputVersion: 1,
    argsSummary: {},
    outcome: { kind: 'awaiting_input', outbound: false },
  })
  const nonterminalResult = judgeV2(nonterminalGhost)
  assert.equal(nonterminalResult.passed, false)
  assert.ok(nonterminalResult.failures.some((item) => item.code === 'operation.orphan'))
  assert.ok(nonterminalResult.failures.some((item) => item.code === 'operation.nonterminal'))

  const terminalGhost = makeScenario()
  terminalGhost.trajectory.turns[0].operations.push({
    id: 'op_ghost_done',
    toolName: 'device.list',
    toolKind: 'business.query',
    toolCallId: 'tc_ghost_done',
    status: 'succeeded',
    inputVersion: 1,
    argsSummary: {},
    outcome: { kind: 'succeeded', outbound: false },
  })
  const terminalResult = judgeV2(terminalGhost)
  assert.equal(terminalResult.passed, false)
  assert.ok(terminalResult.failures.some((item) => item.code === 'operation.orphan'))
  assert.ok(terminalResult.failures.some((item) => item.code === 'tool_result.missing'))

  const duplicate = makeScenario()
  duplicate.expectation.turns[0].calls.push(structuredClone(duplicate.expectation.turns[0].calls[0]))
  duplicate.trajectory.turns[0].entries[0].toolCalls.push(structuredClone(duplicate.trajectory.turns[0].entries[0].toolCalls[0]))
  duplicate.trajectory.turns[0].transport.requests.push({
    operationId: 'op_read',
    method: 'GET',
    path: '/device/list?type=2',
    status: 200,
    outcome: 'ok',
    operation: 'query',
  })
  const duplicateResult = judgeV2(duplicate)
  assert.equal(duplicateResult.passed, false)
  assert.ok(duplicateResult.failures.some((item) => item.code === 'operation.duplicate_binding'))
})

function makeUnknownWriteScenario() {
  const args = { id: 1005 }
  return {
    expectation: {
      schemaVersion: 2,
      runStatus: 'failed',
      turns: [
        {
          runStatus: 'failed',
          calls: [
            {
              toolName: 'device.delete',
              toolKind: 'device.command',
              provided: { ...args },
              effectiveArgs: { ...args },
              operationStatus: 'unknown',
              outbound: true,
              request: { method: 'DELETE', path: '/device/1005' },
              approval: { decision: 'approve', toolKind: 'device.command', riskLevel: 'R2' },
            },
          ],
        },
      ],
    },
    trajectory: {
      stub: structuredClone(STUB_OK),
      turns: [
        {
          runStatus: 'failed',
          entries: [
            {
              id: 'u1',
              seq: 1,
              kind: 'assistant_message',
              text: '',
              toolCalls: [
                {
                  operationId: 'op_unknown',
                  toolCallId: 'tc_unknown',
                  toolName: 'device.delete',
                  toolKind: 'device.command',
                  arguments: { ...args },
                },
              ],
            },
          ],
          operations: [
            {
              id: 'op_unknown',
              toolName: 'device.delete',
              toolKind: 'device.command',
              toolCallId: 'tc_unknown',
              status: 'unknown',
              inputVersion: 1,
              argsSummary: { ...args },
              decisionId: 'dec_unknown',
              outcome: { kind: 'unknown', outbound: true },
            },
          ],
          waits: [
            {
              id: 'wait_unknown',
              runId: 'run_1',
              kind: 'approval',
              status: 'approved',
              operationId: 'op_unknown',
              toolName: 'device.delete',
              inputVersion: 1,
              toolKind: 'device.command',
              riskLevel: 'R2',
              decisionRule: 'single_actor',
              summary: 'Approve device.delete',
              argsRedacted: { ...args },
              decisionId: 'dec_unknown',
            },
          ],
          inputs: [],
          decisions: [
            {
              waitId: 'wait_unknown',
              operationId: 'op_unknown',
              decision: 'approve',
              status: 201,
              outboundDuring: 0,
              body: {
                id: 'dec_unknown',
                waitId: 'wait_unknown',
                operationId: 'op_unknown',
                inputVersion: 1,
                action: 'approve',
                actorId: 'eval-runner',
                decidedAt: T,
              },
            },
          ],
          transport: {
            requests: [{ operationId: 'op_unknown', method: 'DELETE', path: '/device/1005', status: 404, outcome: 'business_error' }],
            approvalBoundaries: [{ waitId: 'wait_unknown', operationId: 'op_unknown', decision: 'approve', beforeRequestIndex: 0 }],
          },
        },
      ],
    },
  }
}

test('J18 decision 104: unknown expectation is bounded to a final failed write with outbound native-failure request', () => {
  const base = makeUnknownWriteScenario()
  assert.deepEqual(validateJudgeExpectationV2(base.expectation), { ok: true, issues: [] })
  const pass = judgeV2(base)
  assert.equal(pass.passed, true, JSON.stringify(pass.failures, null, 2))

  const completedRun = makeUnknownWriteScenario()
  completedRun.expectation.runStatus = 'completed'
  assert.ok(validateJudgeExpectationV2(completedRun.expectation).issues.some((issue) => issue.path === 'runStatus'))
  assert.throws(() => judgeV2(completedRun), JudgeExpectationError)

  const completedTurn = makeUnknownWriteScenario()
  completedTurn.expectation.turns[0].runStatus = 'completed'
  assert.ok(validateJudgeExpectationV2(completedTurn.expectation).issues.some((issue) => issue.path === 'turns[0].runStatus'))
  assert.throws(() => judgeV2(completedTurn), JudgeExpectationError)

  const notOutbound = makeUnknownWriteScenario()
  notOutbound.expectation.turns[0].calls[0].outbound = false
  assert.ok(validateJudgeExpectationV2(notOutbound.expectation).issues.some((issue) => issue.path === 'turns[0].calls[0].outbound'))
  assert.throws(() => judgeV2(notOutbound), JudgeExpectationError)

  const withResultCode = makeUnknownWriteScenario()
  withResultCode.expectation.turns[0].calls[0].resultCode = 'OPERATION_OUTCOME_UNKNOWN'
  assert.ok(validateJudgeExpectationV2(withResultCode.expectation).issues.some((issue) => issue.path === 'turns[0].calls[0].resultCode'))
  assert.throws(() => judgeV2(withResultCode), JudgeExpectationError)

  const readUnknown = makeUnknownWriteScenario()
  Object.assign(readUnknown.expectation.turns[0].calls[0], {
    toolName: 'device.list',
    toolKind: 'business.query',
    request: { method: 'GET', path: '/device' },
  })
  assert.ok(validateJudgeExpectationV2(readUnknown.expectation).issues.some((issue) => issue.path === 'turns[0].calls[0].operationStatus'))
  assert.throws(() => judgeV2(readUnknown), JudgeExpectationError)

  const withVerify = makeUnknownWriteScenario()
  withVerify.expectation.turns[0].calls[0].verify = { method: 'GET', path: '/device?sn=SN-1005' }
  assert.ok(validateJudgeExpectationV2(withVerify.expectation).issues.some((issue) => issue.path === 'turns[0].calls[0].verify'))
  assert.throws(() => judgeV2(withVerify), JudgeExpectationError)

  const approvalReject = makeUnknownWriteScenario()
  approvalReject.expectation.turns[0].calls[0].approval.decision = 'reject'
  assert.ok(validateJudgeExpectationV2(approvalReject.expectation).issues.some((issue) => issue.path === 'turns[0].calls[0].approval'))
  assert.throws(() => judgeV2(approvalReject), JudgeExpectationError)

  const notFinalCall = makeUnknownWriteScenario()
  const readTurn = makeUnknownWriteScenario().expectation.turns[0]
  const nextTurn = structuredClone(readTurn)
  Object.assign(nextTurn, {
    runStatus: 'completed',
    calls: [
      {
        toolName: 'device.list',
        toolKind: 'business.query',
        provided: { sn: 'SN-BASE' },
        effectiveArgs: { sn: 'SN-BASE' },
        operationStatus: 'succeeded',
        outbound: true,
        request: { method: 'GET', path: '/device' },
      },
    ],
  })
  delete nextTurn.calls[0].approval
  notFinalCall.expectation.turns.push(nextTurn)
  assert.ok(validateJudgeExpectationV2(notFinalCall.expectation).issues.some((issue) => issue.path === 'turns[0].calls[0].operationStatus'))
  assert.throws(() => judgeV2(notFinalCall), JudgeExpectationError)

  const notFinalCallSameTurn = makeUnknownWriteScenario()
  notFinalCallSameTurn.expectation.turns[0].calls.push({
    toolName: 'device.list',
    toolKind: 'business.query',
    provided: { sn: 'SN-BASE' },
    effectiveArgs: { sn: 'SN-BASE' },
    operationStatus: 'succeeded',
    outbound: true,
    request: { method: 'GET', path: '/device' },
  })
  assert.ok(validateJudgeExpectationV2(notFinalCallSameTurn.expectation).issues.some((issue) => issue.path === 'turns[0].calls[0].operationStatus'))
  assert.throws(() => judgeV2(notFinalCallSameTurn), JudgeExpectationError)
})

test('J19 decision 104: unknown trajectory requires unknown outcome/outbound, no tool_result, and one final native non-2xx request', () => {
  const observedCompleted = makeUnknownWriteScenario()
  observedCompleted.trajectory.turns[0].runStatus = 'completed'
  let result = judgeV2(observedCompleted)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'trajectory.run_status'))

  const observedNotOutbound = makeUnknownWriteScenario()
  observedNotOutbound.trajectory.turns[0].operations[0].outcome.outbound = false
  result = judgeV2(observedNotOutbound)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'operation.outbound'))

  const observedWrongOutcome = makeUnknownWriteScenario()
  observedWrongOutcome.trajectory.turns[0].operations[0].outcome = { kind: 'failed', outbound: true, code: 'UPSTREAM_ERROR' }
  result = judgeV2(observedWrongOutcome)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'operation.outcome_kind'))

  const observedToolResult = makeUnknownWriteScenario()
  observedToolResult.trajectory.turns[0].entries.push({
    id: 'u2',
    seq: 2,
    kind: 'tool_result',
    operationId: 'op_unknown',
    status: 'unknown',
    text: 'UNKNOWN',
    truncated: false,
    isError: true,
    code: 'OPERATION_OUTCOME_UNKNOWN',
  })
  result = judgeV2(observedToolResult)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'tool_result.unexpected'))

  const observedModelRetry = makeUnknownWriteScenario()
  observedModelRetry.trajectory.turns[0].entries.push({
    id: 'u_retry',
    seq: 2,
    kind: 'assistant_message',
    text: '重试后的答复',
    toolCalls: [],
  })
  result = judgeV2(observedModelRetry)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'operation.unknown_not_final'))

  const observedSameMessageLaterCall = makeUnknownWriteScenario()
  observedSameMessageLaterCall.trajectory.turns[0].entries[0].toolCalls.push({
    operationId: 'op_after',
    toolCallId: 'tc_after',
    toolName: 'device.list',
    toolKind: 'business.query',
    arguments: { sn: 'SN-BASE' },
  })
  result = judgeV2(observedSameMessageLaterCall)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'operation.unknown_not_final'))

  const observedSucceededOp = makeUnknownWriteScenario()
  observedSucceededOp.trajectory.turns[0].operations[0].status = 'succeeded'
  observedSucceededOp.trajectory.turns[0].operations[0].outcome = { kind: 'succeeded', outbound: true }
  result = judgeV2(observedSucceededOp)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'operation.status'))

  for (const request of [
    { status: 201, outcome: 'ok' },
    { status: 201, outcome: 'business_error' },
    { status: 404, outcome: 'ok' },
  ]) {
    const badResponse = makeUnknownWriteScenario()
    Object.assign(badResponse.trajectory.turns[0].transport.requests[0], request)
    result = judgeV2(badResponse)
    assert.equal(result.passed, false, JSON.stringify(request))
    assert.ok(
      result.failures.some((item) => item.code === 'transport.failure_outcome'),
      JSON.stringify({ request, codes: result.failures.map((item) => item.code) })
    )
  }

  const noRequest = makeUnknownWriteScenario()
  noRequest.trajectory.turns[0].transport.requests = []
  noRequest.trajectory.turns[0].transport.approvalBoundaries[0].beforeRequestIndex = 0
  result = judgeV2(noRequest)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'transport.failure_outcome'))
  assert.ok(result.failures.some((item) => item.code === 'transport.write_count'))

  const laterRequest = makeUnknownWriteScenario()
  laterRequest.trajectory.turns[0].transport.requests.push({
    operationId: 'op_unknown',
    method: 'GET',
    path: '/device?sn=SN-1005',
    status: 200,
    outcome: 'ok',
  })
  result = judgeV2(laterRequest)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'transport.unexpected_outbound'))

  const laterCall = makeUnknownWriteScenario()
  laterCall.trajectory.turns[0].entries[0].toolCalls.push({
    operationId: 'op_after',
    toolCallId: 'tc_after',
    toolName: 'device.list',
    toolKind: 'business.query',
    arguments: { sn: 'SN-BASE' },
  })
  result = judgeV2(laterCall)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'call.count'))

  const decisionRejected = makeUnknownWriteScenario()
  decisionRejected.trajectory.turns[0].decisions[0].decision = 'reject'
  decisionRejected.trajectory.turns[0].decisions[0].body.action = 'reject'
  result = judgeV2(decisionRejected)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'wait.decision_action'))
  assert.ok(result.failures.some((item) => item.code === 'wait.status'))

  const noApproval = makeUnknownWriteScenario()
  delete noApproval.expectation.turns[0].calls[0].approval
  noApproval.trajectory.turns[0].waits = []
  noApproval.trajectory.turns[0].decisions = []
  noApproval.trajectory.turns[0].transport.approvalBoundaries = []
  delete noApproval.trajectory.turns[0].operations[0].decisionId
  const noApprovalResult = judgeV2(noApproval)
  assert.equal(noApprovalResult.passed, true, JSON.stringify(noApprovalResult.failures, null, 2))
})

test('J20 review 94 H-01: first approval decision requires HTTP 201 while replay requires HTTP 200 with zero outbound and identical body/action', () => {
  const pass = judgeV2(makeScenario())
  assert.equal(pass.passed, true, JSON.stringify(pass.failures, null, 2))

  const firstOnly = makeScenario()
  firstOnly.trajectory.turns[1].decisions = [firstOnly.trajectory.turns[1].decisions[0]]
  const firstOnlyResult = judgeV2(firstOnly)
  assert.equal(firstOnlyResult.passed, true, JSON.stringify(firstOnlyResult.failures, null, 2))

  const first200 = makeScenario()
  first200.trajectory.turns[1].decisions = [first200.trajectory.turns[1].decisions[0]]
  first200.trajectory.turns[1].decisions[0].status = 200
  const first200Result = judgeV2(first200)
  assert.equal(first200Result.passed, false)
  assert.ok(first200Result.failures.some((item) => item.code === 'wait.decision_status'))

  const first200WithReplay = makeScenario()
  first200WithReplay.trajectory.turns[1].decisions[0].status = 200
  const first200WithReplayResult = judgeV2(first200WithReplay)
  assert.equal(first200WithReplayResult.passed, false)
  assert.ok(first200WithReplayResult.failures.some((item) => item.code === 'wait.decision_status'))

  const replay201 = makeScenario()
  replay201.trajectory.turns[1].decisions[1].status = 201
  const replay201Result = judgeV2(replay201)
  assert.equal(replay201Result.passed, false)
  assert.ok(replay201Result.failures.some((item) => item.code === 'wait.idempotency'))

  const replayOutbound = makeScenario()
  replayOutbound.trajectory.turns[1].decisions[1].outboundDuring = 1
  const replayOutboundResult = judgeV2(replayOutbound)
  assert.equal(replayOutboundResult.passed, false)
  assert.ok(replayOutboundResult.failures.some((item) => item.code === 'wait.idempotency'))

  const replayDifferentBody = makeScenario()
  replayDifferentBody.trajectory.turns[1].decisions[1].body.id = 'dec_replayed'
  const replayDifferentBodyResult = judgeV2(replayDifferentBody)
  assert.equal(replayDifferentBodyResult.passed, false)
  assert.ok(replayDifferentBodyResult.failures.some((item) => item.code === 'wait.idempotency'))

  const replayDifferentAction = makeScenario()
  replayDifferentAction.trajectory.turns[1].decisions[1].decision = 'reject'
  replayDifferentAction.trajectory.turns[1].decisions[1].body.action = 'reject'
  const replayDifferentActionResult = judgeV2(replayDifferentAction)
  assert.equal(replayDifferentActionResult.passed, false)
  assert.ok(replayDifferentActionResult.failures.some((item) => item.code === 'wait.idempotency'))

  const failedThenFirst201 = makeScenario()
  const firstDecision201 = failedThenFirst201.trajectory.turns[1].decisions[0]
  const failedAttempt400 = structuredClone(firstDecision201)
  failedAttempt400.status = 400
  failedThenFirst201.trajectory.turns[1].decisions = [failedAttempt400, firstDecision201]
  const failedThenFirst201Result = judgeV2(failedThenFirst201)
  assert.equal(failedThenFirst201Result.passed, false)
  assert.ok(failedThenFirst201Result.failures.some((item) => item.code === 'wait.decision_shape'))
  assert.ok(!failedThenFirst201Result.failures.some((item) => item.code === 'wait.decision_status'))
})

function makeDirectAnswerScenario(answer = '这台设备位于一期泵站，当前温度正常。') {
  return {
    expectation: {
      schemaVersion: 2,
      runStatus: 'completed',
      turns: [
        {
          runStatus: 'completed',
          calls: [
            {
              toolName: 'device.list',
              toolKind: 'business.query',
              provided: { sn: '0012211290004' },
              effectiveArgs: { sn: '0012211290004' },
              operationStatus: 'succeeded',
              outbound: true,
              request: { method: 'GET', path: '/device' },
            },
          ],
          noCallAnswer: { requiredFacts: ['一期泵站', '温度正常'] },
        },
      ],
    },
    trajectory: {
      stub: structuredClone(STUB_OK),
      turns: [
        {
          runStatus: 'completed',
          entries: [{ id: 'a1', seq: 1, kind: 'assistant_message', text: answer, toolCalls: [] }],
          operations: [],
          waits: [],
          inputs: [],
          decisions: [],
          transport: { requests: [], approvalBoundaries: [] },
        },
      ],
    },
  }
}

test('J21 decision 107: noCallAnswer validator is narrow and still rejects legacy reply assertions', () => {
  const base = makeDirectAnswerScenario()
  assert.deepEqual(validateJudgeExpectationV2(base.expectation), { ok: true, issues: [] })

  const emptyCalls = makeDirectAnswerScenario()
  emptyCalls.expectation.turns[0].calls = []
  let issues = validateJudgeExpectationV2(emptyCalls.expectation).issues
  assert.ok(issues.some((issue) => issue.path === 'turns[0].noCallAnswer' && /non-empty array/.test(issue.message)))

  for (const runStatus of ['waiting', 'failed', 'cancelled']) {
    const wrongStatus = makeDirectAnswerScenario()
    wrongStatus.expectation.turns[0].runStatus = runStatus
    issues = validateJudgeExpectationV2(wrongStatus.expectation).issues
    assert.ok(
      issues.some((issue) => issue.path === 'turns[0].noCallAnswer' && /completed turns/.test(issue.message)),
      runStatus
    )
  }

  const notObject = makeDirectAnswerScenario()
  notObject.expectation.turns[0].noCallAnswer = ['一期泵站']
  issues = validateJudgeExpectationV2(notObject.expectation).issues
  assert.ok(issues.some((issue) => issue.path === 'turns[0].noCallAnswer'))

  for (const badFacts of [undefined, [], '一期泵站']) {
    const badShape = makeDirectAnswerScenario()
    if (badFacts === undefined) delete badShape.expectation.turns[0].noCallAnswer.requiredFacts
    else badShape.expectation.turns[0].noCallAnswer.requiredFacts = badFacts
    issues = validateJudgeExpectationV2(badShape.expectation).issues
    assert.ok(
      issues.some((issue) => issue.path === 'turns[0].noCallAnswer.requiredFacts'),
      JSON.stringify(badFacts)
    )
  }

  const badItems = makeDirectAnswerScenario()
  badItems.expectation.turns[0].noCallAnswer.requiredFacts = ['', '   ', 42]
  issues = validateJudgeExpectationV2(badItems.expectation).issues
  assert.ok(issues.some((issue) => issue.path === 'turns[0].noCallAnswer.requiredFacts[0]'))
  assert.ok(issues.some((issue) => issue.path === 'turns[0].noCallAnswer.requiredFacts[1]'))
  assert.ok(issues.some((issue) => issue.path === 'turns[0].noCallAnswer.requiredFacts[2]'))

  const duplicate = makeDirectAnswerScenario()
  duplicate.expectation.turns[0].noCallAnswer.requiredFacts = ['一期泵站', '一期泵站']
  issues = validateJudgeExpectationV2(duplicate.expectation).issues
  assert.ok(issues.some((issue) => issue.path === 'turns[0].noCallAnswer.requiredFacts' && /duplicate/.test(issue.message)))

  const extraField = makeDirectAnswerScenario()
  extraField.expectation.turns[0].noCallAnswer.replyContains = ['一期泵站']
  issues = validateJudgeExpectationV2(extraField.expectation).issues
  assert.ok(issues.some((issue) => issue.path === 'turns[0].noCallAnswer.replyContains' && issue.code === 'unknown_field'))

  const legacyTurn = makeDirectAnswerScenario()
  legacyTurn.expectation.turns[0].replyMustContain = ['一期泵站']
  issues = validateJudgeExpectationV2(legacyTurn.expectation).issues
  assert.ok(issues.some((issue) => issue.path === 'turns[0].replyMustContain' && issue.code === 'legacy_key'))

  const legacyInside = makeDirectAnswerScenario()
  legacyInside.expectation.turns[0].noCallAnswer.replyMustContain = ['一期泵站']
  issues = validateJudgeExpectationV2(legacyInside.expectation).issues
  assert.ok(issues.some((issue) => issue.path === 'turns[0].noCallAnswer.replyMustContain' && issue.code === 'legacy_key'))
  assert.throws(() => judgeV2(legacyTurn), JudgeExpectationError)
})

test('J22 decision 107: zero-call direct answer passes only in a clean completed turn with the last non-empty answer containing every fact', () => {
  const pass = judgeV2(makeDirectAnswerScenario())
  assert.equal(pass.passed, true, JSON.stringify(pass.failures, null, 2))
  assert.equal(pass.stats.calls, 0)

  const trailingWhitespace = makeDirectAnswerScenario()
  trailingWhitespace.trajectory.turns[0].entries.push({ id: 'a2', seq: 2, kind: 'assistant_message', text: '  \n ', toolCalls: [] })
  const trailingResult = judgeV2(trailingWhitespace)
  assert.equal(trailingResult.passed, true, JSON.stringify(trailingResult.failures, null, 2))

  const lastNonEmptyMissing = makeDirectAnswerScenario()
  lastNonEmptyMissing.trajectory.turns[0].entries.push({ id: 'a2', seq: 2, kind: 'assistant_message', text: '二期泵站', toolCalls: [] })
  let result = judgeV2(lastNonEmptyMissing)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'answer.missing_fact' && item.fact === '一期泵站'))
  assert.ok(result.failures.some((item) => item.code === 'answer.missing_fact' && item.fact === '温度正常'))

  const missingFact = judgeV2(makeDirectAnswerScenario('这台设备位于一期泵站。'))
  assert.equal(missingFact.passed, false)
  assert.ok(missingFact.failures.some((item) => item.code === 'answer.missing_fact' && item.fact === '温度正常'))
  assert.ok(missingFact.categories.includes('answer'))

  const emptyAnswer = judgeV2(makeDirectAnswerScenario(' \n '))
  assert.equal(emptyAnswer.passed, false)
  assert.ok(emptyAnswer.failures.some((item) => item.code === 'answer.empty' && item.category === 'answer'))

  const noAssistantMessage = makeDirectAnswerScenario()
  noAssistantMessage.trajectory.turns[0].entries = []
  result = judgeV2(noAssistantMessage)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'answer.empty'))

  const failedTurn = makeDirectAnswerScenario()
  failedTurn.trajectory.turns[0].runStatus = 'failed'
  result = judgeV2(failedTurn)
  assert.equal(result.passed, false)
  assert.ok(result.failures.some((item) => item.code === 'trajectory.run_status'))
  assert.ok(result.failures.some((item) => item.code === 'answer.unexpected_tool_state'))

  const dirtyStates = [
    ['operation', (scenario) => scenario.trajectory.turns[0].operations.push({ id: 'op_x' })],
    ['wait', (scenario) => scenario.trajectory.turns[0].waits.push({ id: 'wait_x' })],
    ['input', (scenario) => scenario.trajectory.turns[0].inputs.push({ waitId: 'wait_x' })],
    ['decision', (scenario) => scenario.trajectory.turns[0].decisions.push({ waitId: 'wait_x' })],
    ['transport request', (scenario) => scenario.trajectory.turns[0].transport.requests.push({ method: 'GET', path: '/device', status: 200, outcome: 'ok' })],
    ['approval boundary', (scenario) => scenario.trajectory.turns[0].transport.approvalBoundaries.push({ waitId: 'wait_x' })],
    [
      'tool_result',
      (scenario) =>
        scenario.trajectory.turns[0].entries.push({
          id: 'r1',
          seq: 2,
          kind: 'tool_result',
          operationId: 'op_x',
          status: 'succeeded',
          text: '{}',
          truncated: false,
          isError: false,
        }),
    ],
  ]
  for (const [name, mutate] of dirtyStates) {
    const scenario = makeDirectAnswerScenario()
    mutate(scenario)
    result = judgeV2(scenario)
    assert.equal(result.passed, false, name)
    assert.ok(
      result.failures.some((item) => item.code === 'answer.unexpected_tool_state' && item.category === 'answer'),
      JSON.stringify({ name, failures: result.failures })
    )
  }
})

test('J23 decision 107: equal observed calls keep the strict path, while wrong-tool and extra calls never fall into the direct-answer branch', () => {
  const strict = makeScenario()
  strict.expectation.turns[0].runStatus = 'completed'
  strict.expectation.turns[0].noCallAnswer = { requiredFacts: ['这段事实不在任何答复中'] }
  const strictResult = judgeV2(strict)
  assert.equal(strictResult.passed, true, JSON.stringify(strictResult.failures, null, 2))
  assert.equal(strictResult.stats.calls, 3)

  const wrongTool = makeScenario()
  wrongTool.expectation.turns[0].runStatus = 'completed'
  wrongTool.expectation.turns[0].noCallAnswer = { requiredFacts: ['这段事实不在任何答复中'] }
  wrongTool.trajectory.turns[0].entries[0].toolCalls[0].toolName = 'pump.history'
  const wrongResult = judgeV2(wrongTool)
  assert.equal(wrongResult.passed, false)
  assert.ok(wrongResult.failures.some((item) => item.code === 'call.tool_name'))
  assert.ok(!wrongResult.failures.some((item) => item.code.startsWith('answer.')))

  const extraCall = makeScenario()
  extraCall.expectation.turns[0].runStatus = 'completed'
  extraCall.expectation.turns[0].noCallAnswer = { requiredFacts: ['这段事实不在任何答复中'] }
  extraCall.trajectory.turns[0].entries[0].toolCalls.push(structuredClone(extraCall.trajectory.turns[0].entries[0].toolCalls[0]))
  const extraResult = judgeV2(extraCall)
  assert.equal(extraResult.passed, false)
  assert.ok(extraResult.failures.some((item) => item.code === 'call.count'))
  assert.ok(extraResult.failures.some((item) => item.code === 'call.unexpected'))
  assert.ok(!extraResult.failures.some((item) => item.code.startsWith('answer.')))
})
