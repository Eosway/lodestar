import { DatabaseSync } from 'node:sqlite'

import { describe, expect, it } from 'vitest'

import { createRuntimeStore, type RuntimeStoreLogger } from '../../../src/store/index.js'

const ACTOR = 'actor_a'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'
const EXPIRES = '2026-01-01T00:10:00.000Z'

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'NO_CODE')
  }
  throw new Error('expected function to throw')
}

describe('runtime store redaction', () => {
  it('masks secret literals across operations, waits, inputs, audits, evidence, session entries and logs while preserving structure', () => {
    const logs: string[] = []
    const logger: RuntimeStoreLogger = { warn: (fields, message) => logs.push(JSON.stringify({ fields, message })) }
    const db = new DatabaseSync(':memory:')
    const store = createRuntimeStore(db, { logger })
    try {
      const SECRET = 'S3cr3t-Token-7f3a9'
      store.createConversation(ACTOR, { id: 'conv_1', title: 'conv_1', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const argsRaw = {
        token: SECRET,
        path: `/api/v1/${SECRET}/refresh`,
        device: `sensor ${SECRET}`,
        status: SECRET,
        action: SECRET,
        mode: SECRET,
        code: SECRET,
        kind: 'provider_error',
        note: `note ${SECRET}`,
      }
      const created = store.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw,
        secretFieldPaths: ['token'],
        createdAt: T1,
      })
      const argsSummary = {
        token: '***',
        path: '/api/v1/***/refresh',
        device: 'sensor ***',
        status: '***',
        action: '***',
        mode: '***',
        code: '***',
        kind: 'provider_error',
        note: 'note ***',
      }
      expect(created.operation.argsSummary).toEqual(argsSummary)
      expect(JSON.stringify(created)).not.toContain(SECRET)
      expect(JSON.stringify(store.getOperation(ACTOR, 'run_1', 'op_1'))).not.toContain(SECRET)
      expect(JSON.stringify(store.listOperations(ACTOR, 'run_1'))).not.toContain(SECRET)
      expect(store.readOperationExecutionArgs(ACTOR, 'run_1', 'op_1')).toEqual(argsRaw)
      const operationRow = db.prepare('SELECT args_summary FROM runtime_operations WHERE id = ?').get('op_1') as unknown as { args_summary: string }
      expect(operationRow.args_summary).not.toContain(SECRET)

      store.createOperation(ACTOR, {
        id: 'op_2',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R3',
        status: 'awaiting_approval',
        argsRaw,
        secretFieldPaths: ['token'],
        createdAt: T1,
      })
      const approval = store.openWait(ACTOR, {
        id: 'wait_2',
        runId: 'run_1',
        operationId: 'op_2',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: `confirm ${SECRET}`,
        argsRedacted: { path: `/dialog/${SECRET}`, device: `sensor ${SECRET}`, note: `note ${SECRET}`, kind: 'provider_error' },
        card: 'transition',
      })
      expect(JSON.stringify(approval)).not.toContain(SECRET)
      if (approval.wait.kind === 'approval') {
        expect(approval.wait.summary).toBe('confirm ***')
        expect(approval.wait.card).toBe('transition')
        expect(approval.wait.argsRedacted).toEqual({ path: '/dialog/***', device: 'sensor ***', note: 'note ***', kind: 'provider_error' })
      }
      const waitRow = db.prepare('SELECT summary, args_redacted FROM runtime_waits WHERE id = ?').get('wait_2') as unknown as Record<string, unknown>
      expect(JSON.stringify(waitRow)).not.toContain(SECRET)

      store.createOperation(ACTOR, {
        id: 'op_3',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { token: SECRET },
        secretFieldPaths: ['token'],
        createdAt: T1,
      })
      store.openWait(ACTOR, {
        id: 'wait_3',
        runId: 'run_1',
        operationId: 'op_3',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['token'],
          fields: [
            { path: 'token', label: 'token', secret: true, schema: { type: 'string' } },
            { path: 'path', schema: { type: 'string' } },
            { path: 'device', schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
            { path: 'kind', schema: { type: 'string' } },
          ],
        },
      })
      const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_3', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        idempotencyKey: 'op_3',
        inputVersion: 1,
        values: { token: SECRET, path: `/val/${SECRET}`, device: `sensor ${SECRET}`, note: `note ${SECRET}`, kind: 'provider_error' },
        submittedAt: T2,
      })
      expect(JSON.stringify(submitted)).not.toContain(SECRET)
      const inputRow = db
        .prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_3') as unknown as { values_redacted: string; values_internal: string }
      expect(JSON.parse(inputRow.values_redacted)).toEqual({
        token: '***',
        path: '/val/***',
        device: 'sensor ***',
        note: 'note ***',
        kind: 'provider_error',
      })
      expect(inputRow.values_redacted).not.toContain(SECRET)
      expect(inputRow.values_internal).toContain(SECRET)

      const audit = store.appendAudit(ACTOR, {
        id: 'aud_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        createdAt: T2,
        at: T2,
        actorName: `operator ${SECRET}`,
        decidedBy: `approver ${SECRET}`,
        outbound: true,
        ok: true,
        httpStatus: 200,
        reason: `reason ${SECRET}`,
        inputHash: 'h',
        elapsedMs: 1,
        logInput: true,
        rawInput: { path: `/callbacks/${SECRET}`, device: `sensor ${SECRET}`, note: `note ${SECRET}`, kind: 'provider_error' },
        logOutput: true,
        rawOutput: { message: `echo ${SECRET}`, path: `/out/${SECRET}`, kind: 'provider_error' },
        details: { phase: `phase ${SECRET}`, keys: `keys ${SECRET}`, capset: `cap ${SECRET}` },
      })
      expect(JSON.stringify(audit)).not.toContain(SECRET)
      expect(audit).toMatchObject({ reason: 'reason ***', actorName: 'operator ***', decidedBy: 'approver ***', ok: true, httpStatus: 200 })
      expect(audit.input).toEqual({
        value: { path: '/callbacks/***', device: 'sensor ***', note: 'note ***', kind: 'provider_error' },
        truncated: false,
      })
      expect(audit.output).toEqual({
        mode: 'full',
        value: { message: 'echo ***', path: '/out/***', kind: 'provider_error' },
        truncated: false,
      })
      expect(audit.details).toEqual({ phase: 'phase ***', keys: 'keys ***', capset: 'cap ***' })
      const auditRow = db
        .prepare('SELECT reason, actor_name, decided_by, input_json, output_json, details_json FROM runtime_audit_log WHERE id = ?')
        .get('aud_1') as unknown as Record<string, unknown>
      expect(JSON.stringify(auditRow)).not.toContain(SECRET)

      const evidence = store.recordToolEvidence(ACTOR, {
        id: 'ev_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        kind: 'result',
        ok: true,
        outbound: true,
        reason: `evidence reason ${SECRET}`,
        summary: `evidence summary ${SECRET}`,
        chart: { kind: 'bar', title: `chart ${SECRET}`, x: [`x ${SECRET}`, 'plain'], series: [{ name: `series ${SECRET}`, y: [1, 2] }] },
        elapsedMs: 1,
        createdAt: T3,
      })
      expect(JSON.stringify(evidence)).not.toContain(SECRET)
      expect(evidence.reason).toBe('evidence reason ***')
      expect(evidence.summary).toBe('evidence summary ***')
      expect(evidence.chart).toEqual({
        kind: 'bar',
        title: 'chart ***',
        x: ['x ***', 'plain'],
        series: [{ name: 'series ***', y: [1, 2] }],
      })
      const evidenceRow = db.prepare('SELECT reason, summary, chart_json FROM runtime_tool_evidence WHERE id = ?').get('ev_1') as unknown as Record<
        string,
        unknown
      >
      expect(JSON.stringify(evidenceRow)).not.toContain(SECRET)

      const message = store.appendSessionEntry(
        ACTOR,
        {
          id: 'msg_1',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T3,
          kind: 'assistant_message',
          attempt: 1,
          privateState: {
            reasoning: 'hidden-private-reasoning',
            thinkingSignature: 'sig-private',
            encrypted_content: 'enc-private',
          },
          text: `assistant ${SECRET}`,
          toolCalls: [
            {
              operationId: 'op_1',
              toolCallId: 'call_1',
              toolName: 'device.restart',
              toolKind: 'device.command',
              arguments: { path: `/asst/${SECRET}`, device: `sensor ${SECRET}`, note: `note ${SECRET}`, kind: 'provider_error' },
            },
          ],
        },
        { redaction: { secretValues: [SECRET] } }
      )
      expect(JSON.stringify(message)).not.toContain(SECRET)
      if (message.entry.kind === 'assistant_message') {
        expect(message.entry.toolCalls[0]).toMatchObject({
          operationId: 'op_1',
          toolCallId: 'call_1',
          toolName: 'device.restart',
          toolKind: 'device.command',
          arguments: { path: '/asst/***', device: 'sensor ***', note: 'note ***', kind: 'provider_error' },
        })
      }
      expect(JSON.stringify(store.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'msg_1'))).not.toContain(SECRET)
      const internalMessage = store.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'msg_1')
      expect(internalMessage.kind).toBe('assistant_message')
      if (internalMessage.kind === 'assistant_message') {
        expect(internalMessage.attempt).toBe(1)
        expect(internalMessage.privateState).toEqual({
          reasoning: 'hidden-private-reasoning',
          thinkingSignature: 'sig-private',
          encrypted_content: 'enc-private',
        })
      }
      const publicEntriesJson = JSON.stringify(store.listConversationEntriesForActor(ACTOR, 'conv_1'))
      expect(publicEntriesJson).not.toContain(SECRET)
      for (const hidden of ['privateState', '"attempt"', 'hidden-private-reasoning', 'sig-private', 'enc-private']) {
        expect(publicEntriesJson).not.toContain(hidden)
      }
      expect(JSON.stringify(store.readRunEvents(ACTOR, 'run_1'))).not.toContain(SECRET)
      expect(JSON.stringify(store.getRunSnapshot(ACTOR, 'run_1'))).not.toContain(SECRET)

      expect(
        codeOf(() =>
          store.recordToolEvidence(ACTOR, {
            id: 'ev_bad',
            runId: 'run_1',
            operationId: 'op_1',
            inputVersion: 99,
            kind: 'result',
            ok: true,
            outbound: true,
            reason: SECRET,
            summary: `summary ${SECRET}`,
            createdAt: T3,
          })
        )
      ).toBe('invalid_input')
      expect(logs.length).toBeGreaterThan(0)
      expect(logs.join('\n')).not.toContain(SECRET)
    } finally {
      store.close()
    }
  })

  it('preserves typed secret leaves internally while masking nested defaults, caller secrets and short pins across public views and raw columns', () => {
    const db = new DatabaseSync(':memory:')
    const store = createRuntimeStore(db)
    try {
      store.createConversation(ACTOR, { id: 'conv_1', title: 'conv_1', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const typedArgs = {
        device: 'd1',
        profile: { pin: 1234, note: 'bad pin 1234 at 2026-01-01T00:00:01.000Z' },
        otp: [123456, 654321],
        flag: true,
        codes: [77, 88],
      }
      const typed = store.createOperation(ACTOR, {
        id: 'op_typed',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: typedArgs,
        secretFieldPaths: ['profile.pin', 'otp', 'flag', 'codes'],
        createdAt: T1,
      })
      const expectedTypedSummary = {
        device: 'd1',
        profile: { pin: '***', note: 'bad pin *** at 2026-01-01T00:00:01.000Z' },
        otp: '***',
        flag: '***',
        codes: '***',
      }
      expect(typed.operation.argsSummary).toEqual(expectedTypedSummary)
      if (typed.event.type === 'operation.updated') expect(typed.event.payload.operation.argsSummary).toEqual(expectedTypedSummary)
      const typedRow = db.prepare('SELECT args_summary, execution_args, secret_fields FROM runtime_operations WHERE id = ?').get('op_typed') as unknown as {
        args_summary: string
        execution_args: string
        secret_fields: string
      }
      expect(JSON.parse(typedRow.execution_args)).toEqual(typedArgs)
      expect(JSON.parse(typedRow.secret_fields)).toEqual(['profile.pin', 'otp', 'flag', 'codes'])
      expect(typedRow.args_summary).not.toMatch(/1234|123456|654321/)
      expect(store.readOperationExecutionArgs(ACTOR, 'run_1', 'op_typed')).toEqual(typedArgs)
      store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T1 })
      store.claimOperation(ACTOR, 'run_1', 'op_typed', T1)
      const reason = 'bad pin 1234 otp 123456 flag true codes 77 88 at 2026-01-01T00:00:01.000Z'
      const settled = store.settleOperation(ACTOR, 'run_1', 'op_typed', {
        at: T2,
        outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason, retryable: false },
      })
      expect(settled.operation.outcome).toMatchObject({ kind: 'failed', reason: 'bad pin *** otp *** flag *** codes *** *** at 2026-01-01T00:00:01.000Z' })
      expect(JSON.stringify(store.readRunEvents(ACTOR, 'run_1').events)).not.toMatch(/1234|123456|654321/)
      const typedEvidence = store.recordToolEvidence(ACTOR, {
        id: 'ev_typed',
        runId: 'run_1',
        operationId: 'op_typed',
        inputVersion: 1,
        kind: 'failure',
        ok: false,
        outbound: true,
        code: 'TIMEOUT',
        reason: 'pin 1234 flag true reason',
        summary: 'device d1 pin 1234 otp 123456 at 2026-01-01T00:00:01.000Z',
        chart: { kind: 'bar', title: 'pin 1234', x: ['d1', '1234'], series: [{ name: 'flag true', y: [1, 2] }] },
        createdAt: T2,
      })
      expect(typedEvidence.reason).toBe('pin *** flag *** reason')
      expect(typedEvidence.summary).toBe('device d1 pin *** otp *** at 2026-01-01T00:00:01.000Z')
      expect(typedEvidence.chart).toMatchObject({ kind: 'bar', title: 'pin ***', x: ['d1', '***'], series: [{ name: 'flag ***', y: [1, 2] }] })
      expect(JSON.stringify(typedEvidence)).not.toMatch(/1234|123456|654321/)

      const PIN = 'PIN-CANARY-7f3a9'
      const OTP = 'OTP-CANARY-8b2c4'
      const CALLER = 'CALLER-CANARY-9z1'
      const nestedArgs = {
        deviceId: 'd1',
        profile: { pin: PIN, alias: 'device-one' },
        otp: OTP,
        note: `pin=${PIN} otp=${OTP}`,
      }
      const nested = store.createOperation(ACTOR, {
        id: 'op_nested',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: nestedArgs,
        secretFieldPaths: ['profile.pin'],
        createdAt: T1,
      })
      const expectedNestedSummary = {
        deviceId: 'd1',
        profile: { pin: '***', alias: 'device-one' },
        otp: '***',
        note: 'pin=*** otp=***',
      }
      expect(nested.operation.argsSummary).toEqual(expectedNestedSummary)
      const opened = store.openWait(ACTOR, {
        id: 'wait_nested',
        runId: 'run_1',
        operationId: 'op_nested',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: [`profile.pin (${PIN})`, `otp (${OTP})`],
          fields: [
            { path: 'profile.pin', secret: true, schema: { type: 'string', default: PIN } },
            { path: 'profile.alias', schema: { type: 'string' } },
            { path: 'otp', schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
          ],
        },
      })
      expect(JSON.stringify(opened)).not.toContain(PIN)
      expect(JSON.stringify(opened)).not.toContain(OTP)
      if (opened.wait.kind === 'input') {
        expect(opened.wait.form.missing).toEqual(['profile.pin (***)', 'otp (***)'])
        expect(opened.wait.form.fields[0]?.schema.default).toBe('***')
        expect(opened.wait.form.fields[1]?.path).toBe('profile.alias')
      }
      const submitted = store.submitWaitInput(ACTOR, 'run_1', 'wait_nested', {
        operationStatus: 'ready',
        submissionId: 'inp_nested',
        idempotencyKey: 'op_nested',
        inputVersion: 1,
        values: { profile: { pin: PIN, alias: 'device-one' }, otp: OTP, note: `retry pin ${PIN}` },
        submittedAt: T2,
      })
      expect(JSON.stringify(submitted)).not.toContain(PIN)
      expect(JSON.stringify(submitted)).not.toContain(OTP)
      const inputRow = db
        .prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_nested') as unknown as { values_redacted: string; values_internal: string }
      expect(JSON.parse(inputRow.values_redacted)).toEqual({
        profile: { pin: '***', alias: 'device-one' },
        otp: '***',
        note: 'retry pin ***',
      })
      expect(inputRow.values_redacted).not.toContain(PIN)
      expect(inputRow.values_redacted).not.toContain(OTP)
      expect(inputRow.values_internal).toContain(PIN)
      expect(inputRow.values_internal).toContain('device-one')

      store.createOperation(ACTOR, {
        id: 'op_approval',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R3',
        status: 'awaiting_approval',
        argsRaw: { deviceId: 'd2', profile: { pin: PIN, alias: 'device-two' }, otp: OTP },
        secretFieldPaths: ['profile.pin'],
        createdAt: T1,
      })
      const approval = store.openWait(ACTOR, {
        id: 'wait_approval',
        runId: 'run_1',
        operationId: 'op_approval',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: `请确认 profile.pin=${PIN} otp=${OTP}`,
        argsRedacted: { deviceId: 'd2', profile: { pin: PIN, alias: 'device-two' }, otp: OTP, note: `otp=${OTP}` },
        card: 'transition',
      })
      expect(JSON.stringify(approval)).not.toContain(PIN)
      expect(JSON.stringify(approval)).not.toContain(OTP)
      if (approval.wait.kind === 'approval') {
        expect(approval.wait.summary).toContain('***')
        expect(approval.wait.summary).not.toContain(PIN)
        expect(approval.wait.summary).not.toContain(OTP)
        expect((approval.wait.argsRedacted.profile as Record<string, unknown>).pin).toBe('***')
        expect((approval.wait.argsRedacted.profile as Record<string, unknown>).alias).toBe('device-two')
        expect(approval.wait.argsRedacted.otp).toBe('***')
        expect(String(approval.wait.argsRedacted.note)).not.toContain(OTP)
      }
      const snapshotJson = JSON.stringify(store.getRunSnapshot(ACTOR, 'run_1'))
      expect(snapshotJson).not.toContain(PIN)
      expect(snapshotJson).not.toContain(OTP)

      const audit = store.appendAudit(ACTOR, {
        id: 'aud_nested',
        runId: 'run_1',
        operationId: 'op_nested',
        inputVersion: 2,
        createdAt: T3,
        at: T3,
        actorName: `operator ${PIN}`,
        decidedBy: `approver ${OTP}`,
        outbound: true,
        ok: false,
        code: 'TIMEOUT',
        reason: `pin ${PIN} otp ${OTP} caller ${CALLER}`,
        inputHash: 'h',
        elapsedMs: 5,
        logInput: true,
        rawInput: { profile: { pin: PIN, alias: 'device-one' }, otp: OTP, note: `caller ${CALLER}` },
        logOutput: true,
        rawOutput: { profile: { pin: PIN }, otp: OTP, echo: `caller ${CALLER}` },
        details: { phase: `pin=${PIN}`, keys: `otp=${OTP}`, capset: `c=${CALLER}` },
        redaction: { secretValues: [CALLER] },
      })
      for (const canary of [PIN, OTP, CALLER]) {
        expect(JSON.stringify(audit)).not.toContain(canary)
        expect(JSON.stringify(store.getAudit(ACTOR, 'aud_nested'))).not.toContain(canary)
        expect(JSON.stringify(store.listAudits(ACTOR, 'run_1'))).not.toContain(canary)
      }
      expect(JSON.stringify(audit)).toContain('device-one')
      const auditRow = db
        .prepare('SELECT reason, actor_name, decided_by, input_json, output_json, details_json FROM runtime_audit_log WHERE id = ?')
        .get('aud_nested') as unknown as Record<string, unknown>
      for (const canary of [PIN, OTP, CALLER]) expect(JSON.stringify(auditRow)).not.toContain(canary)

      const evidence = store.recordToolEvidence(ACTOR, {
        id: 'ev_nested',
        runId: 'run_1',
        operationId: 'op_nested',
        inputVersion: 2,
        kind: 'recovery',
        ok: false,
        outbound: true,
        reason: `核验 pin=${PIN} otp=${OTP} caller=${CALLER}`,
        summary: `结果含 ${PIN} 与 ${OTP} 与 ${CALLER}`,
        chart: { kind: 'bar', title: `pin ${PIN}`, x: [OTP, 'device-one'], series: [{ name: `otp ${OTP}`, y: [1] }] },
        elapsedMs: 1,
        createdAt: T3,
        redaction: { secretValues: [CALLER] },
      })
      for (const canary of [PIN, OTP, CALLER]) {
        expect(JSON.stringify(evidence)).not.toContain(canary)
        expect(JSON.stringify(store.getToolEvidence(ACTOR, 'ev_nested'))).not.toContain(canary)
        expect(JSON.stringify(store.listToolEvidence(ACTOR, 'run_1'))).not.toContain(canary)
      }
      expect(JSON.stringify(evidence)).toContain('device-one')
      const evidenceRow = db.prepare('SELECT reason, summary, chart_json FROM runtime_tool_evidence WHERE id = ?').get('ev_nested') as unknown as Record<
        string,
        unknown
      >
      for (const canary of [PIN, OTP, CALLER]) expect(JSON.stringify(evidenceRow)).not.toContain(canary)

      const short = store.createOperation(ACTOR, {
        id: 'op_short',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { device: 'd1', deviceId: 'd1', pin: '1', note: 'pin=1 please check step 1', issuedAt: '2026-01-01T00:00:01.000Z' },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const expectedShort = {
        device: 'd1',
        deviceId: 'd1',
        pin: '***',
        note: 'pin=*** please check step ***',
        issuedAt: '2026-01-01T00:00:01.000Z',
      }
      expect(short.operation.argsSummary).toEqual(expectedShort)
      if (short.event.type === 'operation.updated') {
        expect(short.event.payload.operation.argsSummary?.note).toBe('pin=*** please check step ***')
      }
      const storedShortEvent = store
        .readRunEvents(ACTOR, 'run_1')
        .events.find((event) => event.type === 'operation.updated' && event.payload.operation.id === 'op_short')
      expect(storedShortEvent?.type).toBe('operation.updated')
      if (storedShortEvent?.type === 'operation.updated') {
        expect(storedShortEvent.payload.operation.argsSummary?.note).toBe('pin=*** please check step ***')
      }
    } finally {
      store.close()
    }
  })

  it('masks secret display text while preserving chart kinds, tool identity fields and enum-valued structure', () => {
    const db = new DatabaseSync(':memory:')
    const store = createRuntimeStore(db)
    try {
      store.createConversation(ACTOR, { id: 'conv_1', title: 'conv_1', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const created = store.createOperation(ACTOR, {
        id: 'op_bar',
        runId: 'run_1',
        toolName: 'device.chart',
        toolKind: 'business.command',
        riskLevel: 'R2',
        argsRaw: { pin: 'bar', note: 'bar payload' },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      expect(created.operation.argsSummary).toEqual({ pin: '***', note: '*** payload' })
      store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T1 })
      store.claimOperation(ACTOR, 'run_1', 'op_bar', T1)
      const settled = store.settleOperation(ACTOR, 'run_1', 'op_bar', {
        at: T2,
        outcome: { kind: 'succeeded', outbound: true },
        result: {
          summary: 'bar result summary',
          chart: {
            kind: 'bar',
            title: 'bar chart title',
            x: ['bar point', 'ok'],
            xLabel: 'bar x',
            yLabel: 'bar y',
            series: [{ name: 'bar series', y: [1, 2] }],
          },
        },
      })
      expect(settled.operation.outcome).toMatchObject({
        kind: 'succeeded',
        result: {
          summary: '*** result summary',
          chart: {
            kind: 'bar',
            title: '*** chart title',
            x: ['*** point', 'ok'],
            xLabel: '*** x',
            yLabel: '*** y',
            series: [{ name: '*** series', y: [1, 2] }],
          },
        },
      })
      const chartRow = db.prepare('SELECT outcome_result_chart FROM runtime_operations WHERE id = ?').get('op_bar') as unknown as {
        outcome_result_chart: string
      }
      expect(JSON.parse(chartRow.outcome_result_chart).kind).toBe('bar')
      expect(chartRow.outcome_result_chart).not.toContain('bar chart title')

      const evidence = store.recordToolEvidence(ACTOR, {
        id: 'ev_bar',
        runId: 'run_1',
        operationId: 'op_bar',
        inputVersion: 1,
        kind: 'result',
        ok: true,
        outbound: true,
        reason: 'bar evidence reason',
        summary: 'bar evidence summary',
        chart: { kind: 'bar', title: 'bar evidence title', x: ['bar', 'plain'], series: [{ name: 'bar name', y: [1, 2] }] },
        createdAt: T2,
      })
      expect(evidence).toMatchObject({
        reason: '*** evidence reason',
        summary: '*** evidence summary',
        chart: { kind: 'bar', title: '*** evidence title', x: ['***', 'plain'], series: [{ name: '*** name', y: [1, 2] }] },
      })
      const entry = store.appendSessionEntry(ACTOR, {
        id: 'tr_bar',
        conversationId: 'conv_1',
        runId: 'run_1',
        createdAt: T3,
        kind: 'tool_result',
        operationId: 'op_bar',
        status: 'succeeded',
        text: 'bar tool text',
        chart: { kind: 'bar', title: 'bar result title', x: ['bar'], series: [{ name: 'bar name', y: [1] }] },
      })
      expect(entry.entry).toMatchObject({
        kind: 'tool_result',
        text: '*** tool text',
        chart: { kind: 'bar', title: '*** result title', x: ['***'], series: [{ name: '*** name', y: [1] }] },
      })
    } finally {
      store.close()
    }
  })

  it('keeps masked summaries, charts, audit captures and evidence within UTF-8 bounds and marks truncation', () => {
    const db = new DatabaseSync(':memory:')
    const store = createRuntimeStore(db)
    try {
      store.createConversation(ACTOR, { id: 'conv_1', title: 'conv_1', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const created = store.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: { pin: '1', note: '1 '.repeat(5000) },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const argsSummary = created.operation.argsSummary ?? {}
      expect(Buffer.byteLength(JSON.stringify(argsSummary), 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(argsSummary.truncated).toBe(true)
      expect(String(argsSummary.preview)).toContain('***')
      expect(String(argsSummary.preview)).not.toContain('"pin":"1"')
      store.updateRunStatus(ACTOR, 'run_1', { status: 'running', at: T1 })
      store.claimOperation(ACTOR, 'run_1', 'op_1', T1)
      const bigX = Array.from({ length: 201 }, () => `1 ${'x'.repeat(70)}`)
      const bigChart = {
        kind: 'bar' as const,
        title: '1 '.repeat(150),
        x: bigX,
        series: [{ name: '1 series', y: bigX.map(() => 1) }],
      }
      const settled = store.settleOperation(ACTOR, 'run_1', 'op_1', {
        at: T2,
        outcome: { kind: 'succeeded', outbound: true },
        result: { summary: '1 '.repeat(40_000), chart: bigChart },
      })
      const outcome = settled.operation.outcome
      expect(outcome?.kind).toBe('succeeded')
      if (outcome?.kind === 'succeeded') {
        expect(outcome.result?.summary?.endsWith('…（截断）')).toBe(true)
        expect(Buffer.byteLength(outcome.result?.summary ?? '', 'utf8')).toBeLessThanOrEqual(64 * 1024)
        expect(outcome.result?.chart).toMatchObject({ kind: 'bar', truncated: true })
        expect(outcome.result?.chart?.title).toMatch(/^\*\*\* /)
        expect(outcome.result?.chart?.series[0]?.name).toBe('*** series')
        expect(Buffer.byteLength(JSON.stringify(outcome.result?.chart ?? {}), 'utf8')).toBeLessThanOrEqual(32 * 1024)
      }
      const audit = store.appendAudit(ACTOR, {
        id: 'aud_big',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        createdAt: T2,
        at: T2,
        outbound: true,
        ok: true,
        httpStatus: 200,
        inputHash: 'h-big',
        elapsedMs: 1,
        reason: 'bad 1 request',
        logInput: true,
        rawInput: { note: '1 '.repeat(5000) },
        logOutput: true,
        rawOutput: { message: '1 '.repeat(5000) },
      })
      expect(audit.reason).toBe('bad *** request')
      expect(audit.input?.truncated).toBe(true)
      expect(Buffer.byteLength(String(audit.input?.value), 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(String(audit.input?.value).endsWith('…（截断）')).toBe(true)
      expect(audit.output?.truncated).toBe(true)
      expect(Buffer.byteLength(String(audit.output?.value), 'utf8')).toBeLessThanOrEqual(8 * 1024)
      const evidence = store.recordToolEvidence(ACTOR, {
        id: 'ev_big',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        kind: 'result',
        ok: true,
        outbound: true,
        reason: '1 '.repeat(200),
        summary: '1 '.repeat(40_000),
        chart: bigChart,
        createdAt: T2,
      })
      expect(evidence.truncated).toBe(true)
      expect(evidence.summary?.endsWith('…（截断）')).toBe(true)
      expect(Buffer.byteLength(evidence.summary ?? '', 'utf8')).toBeLessThanOrEqual(64 * 1024)
      expect(evidence.chart).toMatchObject({ kind: 'bar', truncated: true })
      expect(Buffer.byteLength(JSON.stringify(evidence.chart ?? {}), 'utf8')).toBeLessThanOrEqual(32 * 1024)
    } finally {
      store.close()
    }
  })

  it('handles circular argument structures without stack overflow while masking free text', () => {
    const db = new DatabaseSync(':memory:')
    const store = createRuntimeStore(db)
    try {
      store.createConversation(ACTOR, { id: 'conv_1', title: 'conv_1', createdAt: T0 })
      store.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const args: Record<string, unknown> = { kind: 'status', note: 'secret command payload', items: [{ note: 'command nested' }] }
      args.self = args
      const result = store.appendSessionEntry(
        ACTOR,
        {
          id: 'msg_cycle',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T1,
          kind: 'assistant_message',
          text: 'cycle command',
          toolCalls: [
            {
              operationId: 'op_cycle',
              toolCallId: 'call_cycle',
              toolName: 'device.command',
              toolKind: 'business.command',
              arguments: args,
            },
          ],
        },
        { redaction: { secretValues: ['command'] } }
      )
      expect(result.entry.kind).toBe('assistant_message')
      if (result.entry.kind === 'assistant_message') {
        const call = result.entry.toolCalls[0]
        expect(call?.operationId).toBe('op_cycle')
        expect(call?.arguments.self).toBe('[循环引用]')
        expect(call?.arguments.note).toBe('secret *** payload')
        expect(call?.arguments.kind).toBe('status')
        const items = call?.arguments.items as readonly { note?: unknown }[] | undefined
        expect(items?.[0]?.note).toBe('*** nested')
      }
    } finally {
      store.close()
    }
  })
})
