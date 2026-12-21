// 由 runtime-store.test.ts 按 store 子域拆分（Phase 2A：仅移动代码块与路径；断言/it 标题/测试逻辑未改）。
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  createRuntimeStore as createRealRuntimeStore,
  openRuntimeStore as openRealRuntimeStore,
  type RuntimeStore,
  type RuntimeStoreLogger,
  type SessionEntryDraft,
} from '../../../src/store/index.js'

const ACTOR = 'actor_a'
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:00:01.000Z'
const T2 = '2026-01-01T00:00:02.000Z'
const T3 = '2026-01-01T00:00:03.000Z'
const T4 = '2026-01-01T00:00:04.000Z'
const EXPIRES = '2026-01-01T00:10:00.000Z'

/** W6b 之前的旧用例默认显式 conversationId 会隐式建会话；这里仅在旧用例夹具中预建产品会话，保持其原测试焦点。 */
function ensureLegacyProductConversation(store: RuntimeStore, actorId: string, conversationId: string, createdAt: string): void {
  try {
    store.createConversation(actorId, { id: conversationId, title: conversationId, createdAt })
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'conflict') throw error
  }
}

function withLegacyConversationCompat<T extends RuntimeStore>(target: T): T {
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'createRun') {
        return (actorId: string, input: { id: string; conversationId?: string; createdAt: string }) => {
          if (input.conversationId !== undefined) ensureLegacyProductConversation(obj, actorId, input.conversationId, input.createdAt)
          return obj.createRun(actorId, input)
        }
      }
      if (prop === 'appendSessionEntry') {
        return (actorId: string, draft: SessionEntryDraft, options?: Parameters<RuntimeStore['appendSessionEntry']>[2]) => {
          if (!draft.conversationId.startsWith('conv_local_')) {
            ensureLegacyProductConversation(obj, actorId, draft.conversationId, draft.createdAt)
          }
          return obj.appendSessionEntry(actorId, draft, options)
        }
      }
      const value = Reflect.get(obj, prop, obj)
      return typeof value === 'function' ? value.bind(obj) : value
    },
  }) as T
}

function createRuntimeStore(...args: Parameters<typeof createRealRuntimeStore>): RuntimeStore {
  return withLegacyConversationCompat(createRealRuntimeStore(...args))
}

function openRuntimeStore(...args: Parameters<typeof openRealRuntimeStore>): RuntimeStore {
  return withLegacyConversationCompat(openRealRuntimeStore(...args))
}

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'NO_CODE')
  }
  throw new Error('expected function to throw')
}

function claimOnRunning(s: RuntimeStore, actorId: string, runId: string, opId: string, at: string) {
  const run = s.getRun(actorId, runId)
  if (run.status === 'queued') s.updateRunStatus(actorId, runId, { status: 'running', at })
  return s.claimOperation(actorId, runId, opId, at)
}

describe('runtime store: fix-3 bounded secret masking and structural field preservation', () => {
  it('keeps masked summaries, charts, args, audit captures, evidence and submissions within their UTF-8 size bounds', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const created = s.createOperation(ACTOR, {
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

      claimOnRunning(s, ACTOR, 'run_1', 'op_1', T1)
      const bigX = Array.from({ length: 200 }, () => `1 ${'x'.repeat(70)}`)
      const bigChart = {
        kind: 'bar' as const,
        // 掩码后标题 28000 字节（未超过 32KiB），叠加 200 个 x 点后超限，迫使包内裁剪并置 truncated。
        title: '1 '.repeat(7000),
        x: bigX,
        series: [{ name: '1 series', y: bigX.map(() => 1) }],
      }
      const settled = s.settleOperation(ACTOR, 'run_1', 'op_1', {
        at: T2,
        outcome: { kind: 'succeeded', outbound: true },
        result: { summary: '1 '.repeat(5000), chart: bigChart },
      })
      const outcome = settled.operation.outcome
      expect(outcome?.kind).toBe('succeeded')
      if (outcome?.kind === 'succeeded') {
        const result = outcome.result
        expect(result?.summary?.endsWith('…（截断）')).toBe(true)
        expect(Buffer.byteLength(result?.summary ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024)
        expect(result?.summary).not.toContain('1 ')
        const chart = result?.chart
        expect(chart).toBeDefined()
        expect(chart?.kind).toBe('bar')
        expect(chart?.truncated).toBe(true)
        expect(chart?.title).toMatch(/^\*\*\* /)
        expect(chart?.series[0]?.name).toBe('*** series')
        expect(chart?.x.every((item) => typeof item === 'string' && item.startsWith('*** '))).toBe(true)
        expect(Buffer.byteLength(JSON.stringify(chart), 'utf8')).toBeLessThanOrEqual(32 * 1024)
      }

      const audit = s.appendAudit(ACTOR, {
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
      expect(typeof audit.input?.value).toBe('string')
      expect(Buffer.byteLength(String(audit.input?.value), 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(String(audit.input?.value).endsWith('…（截断）')).toBe(true)
      expect(String(audit.input?.value)).not.toContain('1 ')
      expect(audit.output?.truncated).toBe(true)
      expect(Buffer.byteLength(String(audit.output?.value), 'utf8')).toBeLessThanOrEqual(8 * 1024)

      const evidence = s.recordToolEvidence(ACTOR, {
        id: 'ev_big',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        kind: 'result',
        ok: true,
        outbound: true,
        reason: '1 '.repeat(200),
        summary: '1 '.repeat(5000),
        chart: bigChart,
        createdAt: T2,
      })
      expect(evidence.summary?.endsWith('…（截断）')).toBe(true)
      expect(Buffer.byteLength(evidence.summary ?? '', 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(evidence.truncated).toBe(true)
      expect(evidence.chart?.kind).toBe('bar')
      expect(evidence.chart?.truncated).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(evidence.chart), 'utf8')).toBeLessThanOrEqual(32 * 1024)
      expect(evidence.reason).not.toContain('1 ')

      const entry = s.appendSessionEntry(ACTOR, {
        id: 'tr_big',
        conversationId: 'conv_1',
        runId: 'run_1',
        createdAt: T3,
        kind: 'tool_result',
        operationId: 'op_1',
        status: 'succeeded',
        text: '1 '.repeat(5000),
        chart: bigChart,
      })
      expect(entry.entry.kind).toBe('tool_result')
      if (entry.entry.kind === 'tool_result') {
        expect(entry.entry.status).toBe('succeeded')
        expect(entry.entry.truncated).toBe(true)
        expect(Buffer.byteLength(entry.entry.text, 'utf8')).toBeLessThanOrEqual(8 * 1024)
        expect(entry.entry.chart?.kind).toBe('bar')
        expect(entry.entry.chart?.truncated).toBe(true)
        expect(Buffer.byteLength(JSON.stringify(entry.entry.chart), 'utf8')).toBeLessThanOrEqual(32 * 1024)
      }

      s.createOperation(ACTOR, {
        id: 'op_submit',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { pin: '1' },
        secretFieldPaths: ['pin'],
        createdAt: T3,
      })
      s.openWait(ACTOR, {
        id: 'wait_submit',
        runId: 'run_1',
        operationId: 'op_submit',
        kind: 'input',
        createdAt: T3,
        expiresAt: EXPIRES,
        form: {
          missing: ['pin'],
          fields: [
            { path: 'pin', secret: true, schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
          ],
        },
      })
      s.submitWaitInput(ACTOR, 'run_1', 'wait_submit', {
        operationStatus: 'ready',
        submissionId: 'inp_big',
        idempotencyKey: 'op_submit',
        inputVersion: 1,
        values: { pin: '1', note: '1 '.repeat(5000) },
        submittedAt: T4,
      })
      const valuesRow = db
        .prepare('SELECT values_redacted FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_submit') as unknown as {
        values_redacted: string
      }
      const parsedValues = JSON.parse(valuesRow.values_redacted) as { truncated?: boolean; preview?: string }
      expect(Buffer.byteLength(valuesRow.values_redacted, 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(parsedValues.truncated).toBe(true)
      expect(String(parsedValues.preview)).toContain('***')
      expect(String(parsedValues.preview)).not.toContain('"pin":"1"')
    } finally {
      s.close()
    }
  })

  it('preserves chart.kind and masks only display free text when the secret equals a structural enum value', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const created = s.createOperation(ACTOR, {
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
      claimOnRunning(s, ACTOR, 'run_1', 'op_bar', T1)
      const settled = s.settleOperation(ACTOR, 'run_1', 'op_bar', {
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
      const outcome = settled.operation.outcome
      expect(outcome?.kind).toBe('succeeded')
      if (outcome?.kind === 'succeeded') {
        expect(outcome.result?.summary).toBe('*** result summary')
        expect(outcome.result?.chart).toEqual({
          kind: 'bar',
          title: '*** chart title',
          x: ['*** point', 'ok'],
          xLabel: '*** x',
          yLabel: '*** y',
          series: [{ name: '*** series', y: [1, 2] }],
        })
      }
      if (settled.event.type === 'operation.updated') {
        expect(settled.event.payload.operation.outcome?.kind).toBe('succeeded')
      }
      const chartRow = db.prepare('SELECT outcome_result_chart FROM runtime_operations WHERE id = ?').get('op_bar') as unknown as {
        outcome_result_chart: string
      }
      expect(JSON.parse(chartRow.outcome_result_chart).kind).toBe('bar')
      expect(chartRow.outcome_result_chart).not.toContain('bar chart title')

      const evidence = s.recordToolEvidence(ACTOR, {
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
      expect(evidence.reason).toBe('*** evidence reason')
      expect(evidence.summary).toBe('*** evidence summary')
      expect(evidence.chart).toEqual({ kind: 'bar', title: '*** evidence title', x: ['***', 'plain'], series: [{ name: '*** name', y: [1, 2] }] })
      const evidenceRow = db.prepare('SELECT chart_json FROM runtime_tool_evidence WHERE id = ?').get('ev_bar') as unknown as { chart_json: string }
      expect(JSON.parse(evidenceRow.chart_json).kind).toBe('bar')
      expect(evidenceRow.chart_json).not.toContain('bar evidence title')

      const entry = s.appendSessionEntry(ACTOR, {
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
      expect(entry.entry.kind).toBe('tool_result')
      if (entry.entry.kind === 'tool_result') {
        expect(entry.entry.text).toBe('*** tool text')
        expect(entry.entry.chart).toEqual({ kind: 'bar', title: '*** result title', x: ['***'], series: [{ name: '*** name', y: [1] }] })
      }
      const page = s.listConversationEntriesForActor(ACTOR, 'conv_1')
      const view = page.entries.find((item) => item.id === 'tr_bar')
      expect(view?.kind).toBe('tool_result')
      if (view?.kind === 'tool_result') expect(view.chart?.kind).toBe('bar')
    } finally {
      s.close()
    }
  })

  it('preserves tool call ids, toolName and toolKind while masking argument free text for secrets such as command or op_1', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.command',
        toolKind: 'business.command',
        riskLevel: 'R2',
        argsRaw: { pin: 'op_1' },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const message = s.appendSessionEntry(
        ACTOR,
        {
          id: 'msg_1',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T1,
          kind: 'assistant_message',
          attempt: 1,
          text: 'run command for op_1 now',
          toolCalls: [
            {
              operationId: 'op_1',
              toolCallId: 'call_1',
              toolName: 'device.command',
              toolKind: 'business.command',
              arguments: { kind: 'status', status: 'pending', note: 'run command for op_1 now' },
            },
          ],
        },
        { redaction: { secretValues: ['command', 'op_1'] } }
      )
      expect(message.entry.kind).toBe('assistant_message')
      if (message.entry.kind === 'assistant_message') {
        expect(message.entry.text).toBe('run *** for *** now')
        const call = message.entry.toolCalls[0]
        expect(call).toMatchObject({
          operationId: 'op_1',
          toolCallId: 'call_1',
          toolName: 'device.command',
          toolKind: 'business.command',
        })
        expect(call?.arguments).toEqual({ kind: 'status', status: 'pending', note: 'run *** for *** now' })
      }

      claimOnRunning(s, ACTOR, 'run_1', 'op_1', T1)
      s.settleOperation(ACTOR, 'run_1', 'op_1', { at: T2, outcome: { kind: 'succeeded', outbound: true } })
      const toolResult = s.appendSessionEntry(ACTOR, {
        id: 'tr_1',
        conversationId: 'conv_1',
        runId: 'run_1',
        createdAt: T2,
        kind: 'tool_result',
        operationId: 'op_1',
        status: 'succeeded',
        text: 'op_1 done',
      })
      expect(toolResult.entry.kind).toBe('tool_result')
      if (toolResult.entry.kind === 'tool_result') expect(toolResult.entry.text).toBe('*** done')

      const page = s.listConversationEntriesForActor(ACTOR, 'conv_1')
      const assistantView = page.entries.find((entry) => entry.id === 'msg_1')
      const toolView = page.entries.find((entry) => entry.id === 'tr_1')
      expect(assistantView?.kind).toBe('assistant_message')
      expect(toolView?.kind).toBe('tool_result')
      if (assistantView?.kind === 'assistant_message' && toolView?.kind === 'tool_result') {
        const call = assistantView.toolCalls[0]
        expect(call).toMatchObject({
          operationId: 'op_1',
          toolCallId: 'call_1',
          toolName: 'device.command',
          toolKind: 'business.command',
        })
        expect(call?.arguments).toEqual({ kind: 'status', status: 'pending', note: 'run *** for *** now' })
        expect(call?.operationId).toBe(toolView.operationId)
        expect(toolView.text).toBe('*** done')
      }
    } finally {
      s.close()
    }
  })

  it('preserves generic argument keys and field-directed wait form schema structure while masking all secret-bearing string leaves', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const rawArgs = {
        pin: 'command',
        alt: 'bar',
        kind: 'bar',
        status: 'command',
        action: 'query',
        mode: 'live',
        note: 'bar command query',
        nested: { status: 'bar', kind: 'command', note: 'bar nested command' },
      }
      const created = s.createOperation(ACTOR, {
        id: 'op_struct',
        runId: 'run_1',
        toolName: 'device.command',
        toolKind: 'business.command',
        riskLevel: 'R2',
        argsRaw: rawArgs,
        secretFieldPaths: ['pin', 'alt'],
        createdAt: T1,
      })
      const argsSummary = created.operation.argsSummary ?? {}
      expect(Object.keys(argsSummary)).toEqual(['pin', 'alt', 'kind', 'status', 'action', 'mode', 'note', 'nested'])
      expect(argsSummary).toEqual({
        pin: '***',
        alt: '***',
        kind: '***',
        status: '***',
        action: 'query',
        mode: 'live',
        note: '*** *** query',
        nested: { status: '***', kind: '***', note: '*** nested ***' },
      })
      expect(JSON.stringify(argsSummary)).not.toContain('bar')
      expect(JSON.stringify(argsSummary)).not.toContain('command')
      expect(created.operation.toolKind).toBe('business.command')
      expect(s.readOperationExecutionArgs(ACTOR, 'run_1', 'op_struct')).toEqual(rawArgs)

      s.createOperation(ACTOR, {
        id: 'op_form',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'business.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { pin: 'string' },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const opened = s.openWait(ACTOR, {
        id: 'wait_form',
        runId: 'run_1',
        operationId: 'op_form',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['string field missing'],
          fields: [
            {
              path: 'string',
              label: 'string label',
              secret: true,
              schema: {
                type: 'string',
                title: 'string title',
                enum: ['bar', 'string', 'ok'],
                default: 'string',
                properties: { string: { type: 'string', default: 'string' } },
                required: ['string'],
              },
            },
          ],
        },
      })
      expect(opened.wait.kind).toBe('input')
      if (opened.wait.kind === 'input') {
        expect(opened.wait.form.missing).toEqual(['*** field missing'])
        const field = opened.wait.form.fields[0]
        expect(field?.path).toBe('string')
        expect(field?.label).toBe('*** label')
        expect(field?.schema.type).toBe('string')
        expect(field?.schema.enum).toEqual(['bar', '***', 'ok'])
        expect(field?.schema.default).toBe('***')
        expect(field?.schema.required).toEqual(['string'])
        expect(field?.schema.title).toBe('*** titl')
        const properties = field?.schema.properties as Record<string, Record<string, unknown>> | undefined
        expect(Object.keys(properties ?? {})).toEqual(['string'])
        expect(properties?.string?.type).toBe('string')
        expect(properties?.string?.default).toBe('***')
      }
    } finally {
      s.close()
    }
  })

  it('handles circular argument structures without stack overflow while masking free text', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const args: Record<string, unknown> = { kind: 'status', note: 'secret command payload', items: [{ note: 'command nested' }] }
      args.self = args
      const result = s.appendSessionEntry(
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
      s.close()
    }
  })
})

describe('runtime store: fix-2 short/numeric secret masking and tool_result status binding', () => {
  it('keeps ids, timestamps, statuses and non-secret fields intact for a one-character pin while still masking sensitive summaries and reasons', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const created = s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: {
          device: 'd1',
          deviceId: 'd1',
          pin: '1',
          note: 'pin=1 please check step 1',
          issuedAt: '2026-01-01T00:00:01.000Z',
        },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const expectedArgs = {
        device: 'd1',
        deviceId: 'd1',
        pin: '***',
        note: 'pin=*** please check step ***',
        issuedAt: '2026-01-01T00:00:01.000Z',
      }
      expect(created.operation.id).toBe('op_1')
      expect(created.operation.runId).toBe('run_1')
      expect(created.operation.status).toBe('awaiting_input')
      expect(created.operation.toolKind).toBe('device.command')
      expect(created.operation.createdAt).toBe(T1)
      expect(created.operation.updatedAt).toBe(T1)
      expect(created.operation.argsSummary).toEqual(expectedArgs)
      expect(created.event.type).toBe('operation.updated')
      expect(created.event.at).toBe(T1)
      if (created.event.type === 'operation.updated') {
        const payloadOp = created.event.payload.operation
        expect(payloadOp.id).toBe('op_1')
        expect(payloadOp.runId).toBe('run_1')
        expect(payloadOp.createdAt).toBe(T1)
        expect(payloadOp.updatedAt).toBe(T1)
        expect(payloadOp.status).toBe('awaiting_input')
        expect(payloadOp.toolKind).toBe('device.command')
        expect(payloadOp.argsSummary).toEqual(expectedArgs)
        expect(JSON.stringify(created.event.payload)).not.toContain('"pin":"1"')
      }
      const storedOpEvent = s.readRunEvents(ACTOR, 'run_1').events.find((event) => event.type === 'operation.updated')
      expect(storedOpEvent?.at).toBe(T1)
      if (storedOpEvent?.type === 'operation.updated') {
        expect(storedOpEvent.payload.operation.id).toBe('op_1')
        expect(storedOpEvent.payload.operation.createdAt).toBe(T1)
        expect(storedOpEvent.payload.operation.argsSummary).toEqual(expectedArgs)
      }

      const opened = s.openWait(ACTOR, {
        id: 'wait_1',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['pin (1)'],
          fields: [
            { path: 'pin', secret: true, schema: { type: 'string', default: '1' } },
            { path: 'device', schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
          ],
        },
      })
      expect(opened.wait.id).toBe('wait_1')
      expect(opened.wait.runId).toBe('run_1')
      expect(opened.wait.operationId).toBe('op_1')
      expect(opened.wait.createdAt).toBe(T1)
      expect(opened.wait.expiresAt).toBe(EXPIRES)
      expect(opened.wait.status).toBe('open')
      if (opened.wait.kind === 'input') {
        expect(opened.wait.form.missing).toEqual(['pin (***)'])
        expect(opened.wait.form.fields[0]?.path).toBe('pin')
        expect(opened.wait.form.fields[0]?.schema.default).toBe('***')
      }
      expect(opened.events.map((event) => event.type)).toEqual(['wait.opened', 'operation.updated'])
      if (opened.events[0]?.type === 'wait.opened') {
        expect(opened.events[0].at).toBe(T1)
        expect(opened.events[0].payload.wait.id).toBe('wait_1')
        expect(opened.events[0].payload.wait.runId).toBe('run_1')
        expect(opened.events[0].payload.wait.operationId).toBe('op_1')
        expect(opened.events[0].payload.wait.expiresAt).toBe(EXPIRES)
      }
      if (opened.events[1]?.type === 'operation.updated') {
        expect(opened.events[1].payload.operation.id).toBe('op_1')
        expect(opened.events[1].payload.operation.waitId).toBe('wait_1')
      }

      const submitted = s.submitWaitInput(ACTOR, 'run_1', 'wait_1', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        idempotencyKey: 'op_1',
        inputVersion: 1,
        values: { pin: '1', device: 'd1', note: 'retry pin 1 now' },
        submittedAt: T2,
      })
      expect(submitted.submission.id).toBe('inp_1')
      expect(submitted.submission.waitId).toBe('wait_1')
      expect(submitted.submission.operationId).toBe('op_1')
      expect(submitted.submission.inputVersion).toBe(2)
      expect(submitted.submission.submittedAt).toBe(T2)
      expect(submitted.submission.operationStatus).toBe('ready')
      expect(submitted.wait.id).toBe('wait_1')
      expect(submitted.wait.status).toBe('submitted')
      expect(submitted.wait.resolvedAt).toBe(T2)
      expect(submitted.operation.id).toBe('op_1')
      expect(submitted.operation.status).toBe('ready')
      expect(submitted.operation.inputVersion).toBe(2)
      expect(submitted.operation.updatedAt).toBe(T2)
      expect(submitted.events.map((event) => event.type)).toEqual(['input.submitted', 'wait.closed', 'operation.updated'])
      if (submitted.events[0]?.type === 'input.submitted') {
        expect(submitted.events[0].at).toBe(T2)
        expect(submitted.events[0].payload.submission.id).toBe('inp_1')
        expect(submitted.events[0].payload.submission.submittedAt).toBe(T2)
        expect(submitted.events[0].payload.submission.inputVersion).toBe(2)
      }
      if (submitted.events[1]?.type === 'wait.closed') {
        expect(submitted.events[1].payload.wait.id).toBe('wait_1')
        expect(submitted.events[1].payload.wait.resolvedAt).toBe(T2)
        expect(submitted.events[1].payload.wait.status).toBe('submitted')
      }
      if (submitted.events[2]?.type === 'operation.updated') {
        expect(submitted.events[2].payload.operation.id).toBe('op_1')
        expect(submitted.events[2].payload.operation.status).toBe('ready')
        expect(submitted.events[2].payload.operation.updatedAt).toBe(T2)
      }
      const inputRow = db
        .prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_1') as unknown as { values_redacted: string; values_internal: string }
      expect(JSON.parse(inputRow.values_redacted)).toEqual({ pin: '***', device: 'd1', note: 'retry pin *** now' })
      expect(JSON.parse(inputRow.values_internal)).toEqual({ pin: '1', device: 'd1', note: 'retry pin 1 now' })

      // 审批等待：短 secret 下 summary/argsRedacted 仍按字段与边界掩码，id/时间戳完整。
      s.createOperation(ACTOR, {
        id: 'op_2',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: { pin: '1', device: 'd1', note: 'pin=1' },
        secretFieldPaths: ['pin'],
        createdAt: T2,
      })
      const approval = s.openWait(ACTOR, {
        id: 'wait_2',
        runId: 'run_1',
        operationId: 'op_2',
        kind: 'approval',
        createdAt: T2,
        expiresAt: EXPIRES,
        summary: '重启设备 d1 需 PIN 1 于 2026-01-01T00:00:02.000Z 前确认',
        argsRedacted: { pin: '1', device: 'd1', note: 'pin=1' },
      })
      if (approval.wait.kind === 'approval') {
        expect(approval.wait.summary).toBe('重启设备 d1 需 PIN *** 于 2026-01-01T00:00:02.000Z 前确认')
        expect(approval.wait.argsRedacted).toEqual({ pin: '***', device: 'd1', note: 'pin=***' })
      }
      expect(approval.wait.id).toBe('wait_2')
      expect(approval.wait.expiresAt).toBe(EXPIRES)
      expect(approval.wait.operationId).toBe('op_2')
      expect(approval.operation.id).toBe('op_2')
      expect(approval.events[0]?.at).toBe(T2)
      const decided = s.decideWait(ACTOR, 'run_1', 'wait_2', { decisionId: 'dec_1', action: 'approve', actorName: '审批人 1 号', decidedAt: T3 })
      expect(decided.decision.id).toBe('dec_1')
      expect(decided.decision.waitId).toBe('wait_2')
      expect(decided.decision.operationId).toBe('op_2')
      expect(decided.decision.decidedAt).toBe(T3)
      expect(decided.decision.actorName).toBe('审批人 *** 号')
      expect(decided.wait.id).toBe('wait_2')
      expect(decided.wait.status).toBe('approved')
      expect(decided.wait.resolvedAt).toBe(T3)
      expect(decided.operation.id).toBe('op_2')
      expect(decided.operation.status).toBe('ready')
      expect(decided.operation.updatedAt).toBe(T3)
      expect(decided.events.map((event) => event.type)).toEqual(['decision.recorded', 'wait.closed', 'operation.updated'])
      if (decided.events[0]?.type === 'decision.recorded') {
        expect(decided.events[0].at).toBe(T3)
        expect(decided.events[0].payload.decision.id).toBe('dec_1')
        expect(decided.events[0].payload.decision.decidedAt).toBe(T3)
      }
      if (decided.events[1]?.type === 'wait.closed') {
        expect(decided.events[1].payload.wait.id).toBe('wait_2')
        expect(decided.events[1].payload.wait.resolvedAt).toBe(T3)
      }
      if (decided.events[2]?.type === 'operation.updated') {
        expect(decided.events[2].payload.operation.id).toBe('op_2')
        expect(decided.events[2].payload.operation.updatedAt).toBe(T3)
      }
      const storedEvents = s.readRunEvents(ACTOR, 'run_1').events
      const replayedOp = storedEvents.filter((event) => event.type === 'operation.updated').at(-1)
      if (replayedOp?.type === 'operation.updated') {
        expect(replayedOp.payload.operation.id).toBe('op_2')
        expect(replayedOp.payload.operation.status).toBe('ready')
      }
    } finally {
      s.close()
    }
  })

  it('collects numeric, boolean and array secret leaves for free-text masking while keeping structured fields and internal values intact', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const rawArgs = {
        device: 'd1',
        profile: { pin: 1234, note: 'bad pin 1234 at 2026-01-01T00:00:01.000Z' },
        otp: [123456, 654321],
        flag: true,
        codes: [77, 88],
      }
      const created = s.createOperation(ACTOR, {
        id: 'op_f',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: rawArgs,
        secretFieldPaths: ['profile.pin', 'otp', 'flag', 'codes'],
        createdAt: T1,
      })
      const expectedArgs = {
        device: 'd1',
        profile: { pin: '***', note: 'bad pin *** at 2026-01-01T00:00:01.000Z' },
        otp: '***',
        flag: '***',
        codes: '***',
      }
      expect(created.operation.argsSummary).toEqual(expectedArgs)
      const createdJson = JSON.stringify(created)
      for (const canary of ['1234', '123456', '654321', '77', '88']) expect(createdJson).not.toContain(canary)
      if (created.event.type === 'operation.updated') {
        expect(created.event.payload.operation.id).toBe('op_f')
        expect(created.event.payload.operation.argsSummary).toEqual(expectedArgs)
      }
      // 内部列保留数值/布尔原类型，公开摘要为掩码。
      const opRow = db.prepare('SELECT execution_args, secret_fields FROM runtime_operations WHERE id = ?').get('op_f') as unknown as {
        execution_args: string
        secret_fields: string
      }
      expect(JSON.parse(opRow.execution_args)).toEqual(rawArgs)
      expect(JSON.parse(opRow.secret_fields)).toEqual(['profile.pin', 'otp', 'flag', 'codes'])
      expect(s.readOperationExecutionArgs(ACTOR, 'run_1', 'op_f')).toEqual(rawArgs)

      claimOnRunning(s, ACTOR, 'run_1', 'op_f', T1)
      const reason = 'bad pin 1234 otp 123456 flag true codes 77 88 at 2026-01-01T00:00:01.000Z'
      const settled = s.settleOperation(ACTOR, 'run_1', 'op_f', {
        at: T2,
        outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason, retryable: false },
      })
      const expectedReason = 'bad pin *** otp *** flag *** codes *** *** at 2026-01-01T00:00:01.000Z'
      const outcome = settled.operation.outcome
      expect(outcome?.kind).toBe('failed')
      if (outcome?.kind === 'failed') expect(outcome.reason).toBe(expectedReason)
      if (settled.event.type === 'operation.updated') {
        const payloadOutcome = settled.event.payload.operation.outcome
        expect(payloadOutcome?.kind).toBe('failed')
        if (payloadOutcome?.kind === 'failed') expect(payloadOutcome.reason).toBe(expectedReason)
        expect(settled.event.at).toBe(T2)
      }
      const outcomeRow = db.prepare('SELECT outcome_reason FROM runtime_operations WHERE id = ?').get('op_f') as unknown as { outcome_reason: string }
      expect(outcomeRow.outcome_reason).toBe(expectedReason)
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1').events)).not.toMatch(/1234|123456|654321/)

      const evidence = s.recordToolEvidence(ACTOR, {
        id: 'ev_f',
        runId: 'run_1',
        operationId: 'op_f',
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
      expect(evidence.reason).toBe('pin *** flag *** reason')
      expect(evidence.summary).toBe('device d1 pin *** otp *** at 2026-01-01T00:00:01.000Z')
      expect(evidence.chart?.title).toBe('pin ***')
      expect(evidence.chart?.x).toEqual(['d1', '***'])
      expect(evidence.chart?.series[0]?.name).toBe('flag ***')
      expect(JSON.stringify(s.getToolEvidence(ACTOR, 'ev_f'))).toBe(JSON.stringify(evidence))
      const evidenceRow = db.prepare('SELECT reason, summary, chart_json FROM runtime_tool_evidence WHERE id = ?').get('ev_f') as unknown as {
        reason: string
        summary: string
        chart_json: string
      }
      expect(evidenceRow.reason).toBe('pin *** flag *** reason')
      expect(evidenceRow.summary).not.toMatch(/1234|123456/)
      expect(evidenceRow.chart_json).not.toMatch(/1234|123456/)

      const audit = s.appendAudit(ACTOR, {
        id: 'aud_f',
        runId: 'run_1',
        operationId: 'op_f',
        inputVersion: 1,
        createdAt: T2,
        at: T2,
        outbound: true,
        ok: true,
        httpStatus: 200,
        inputHash: 'h-fix2',
        elapsedMs: 1,
        reason: 'audit pin 1234',
        logInput: true,
        rawInput: {
          device: 'd1',
          profile: { pin: 1234 },
          otp: 123456,
          flag: true,
          note: 'pin 1234 otp 123456 flag true at 2026-01-01T00:00:01.000Z',
        },
        logOutput: true,
        rawOutput: { ok: true, pin: 1234, message: 'bad pin 1234' },
        details: { phase: 'dispatch', operationId: 'op_f' },
      })
      expect(audit.reason).toBe('audit pin ***')
      expect(audit.input?.value).toEqual({
        device: 'd1',
        profile: { pin: '***' },
        otp: '***',
        flag: '***',
        note: 'pin *** otp *** flag *** at 2026-01-01T00:00:01.000Z',
      })
      // 非敏感布尔/数字字段（ok:true）不得被布尔/数值 secret 字面量误伤。
      expect(audit.output?.value).toEqual({ ok: true, pin: '***', message: 'bad pin ***' })
      expect(audit.details).toEqual({ phase: 'dispatch', operationId: 'op_f' })
      expect(JSON.stringify(s.getAudit(ACTOR, 'aud_f'))).not.toMatch(/1234|123456/)
      const auditRow = db.prepare('SELECT reason, input_json, output_json FROM runtime_audit_log WHERE id = ?').get('aud_f') as unknown as {
        reason: string
        input_json: string
        output_json: string
      }
      expect(auditRow.reason).toBe('audit pin ***')
      expect(auditRow.input_json).not.toMatch(/1234|123456/)
      expect(auditRow.output_json).not.toMatch(/1234/)

      // 审批等待与输入提交：数值/布尔/嵌套数组 secret 在自由文本与结构化出口均掩码，时间戳与 d1 保留。
      const approvalOpArgs = { device: 'd1', profile: { pin: 4321 }, otp: [555555, 777777], flag: false, codes: [91, 92] }
      s.createOperation(ACTOR, {
        id: 'op_a',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: approvalOpArgs,
        secretFieldPaths: ['profile.pin', 'otp', 'flag', 'codes'],
        createdAt: T2,
      })
      const approval = s.openWait(ACTOR, {
        id: 'wait_a',
        runId: 'run_1',
        operationId: 'op_a',
        kind: 'approval',
        createdAt: T2,
        expiresAt: EXPIRES,
        summary: '请确认 d1 的 pin 4321 otp 555555 标志 false 时间 2026-01-01T00:00:01.000Z',
        argsRedacted: {
          device: 'd1',
          profile: { pin: 4321 },
          otp: [555555, 777777],
          flag: false,
          codes: [91, 92],
          note: 'pin 4321 otp 555555 flag false codes 91 92',
        },
      })
      if (approval.wait.kind === 'approval') {
        expect(approval.wait.summary).toBe('请确认 d1 的 pin *** otp *** 标志 *** 时间 2026-01-01T00:00:01.000Z')
        expect(approval.wait.argsRedacted).toEqual({
          device: 'd1',
          profile: { pin: '***' },
          otp: '***',
          flag: '***',
          codes: '***',
          note: 'pin *** otp *** flag *** codes *** ***',
        })
      }
      expect(approval.wait.id).toBe('wait_a')
      expect(approval.wait.createdAt).toBe(T2)
      expect(approval.wait.expiresAt).toBe(EXPIRES)
      const waitRow = db.prepare('SELECT summary, args_redacted FROM runtime_waits WHERE id = ?').get('wait_a') as unknown as {
        summary: string
        args_redacted: string
      }
      expect(waitRow.summary).not.toMatch(/4321|555555/)
      expect(waitRow.args_redacted).not.toMatch(/4321|555555|777777/)
      expect(JSON.stringify(approval)).not.toMatch(/4321|555555|777777/)

      s.createOperation(ACTOR, {
        id: 'op_i',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: approvalOpArgs,
        secretFieldPaths: ['profile.pin', 'otp', 'flag', 'codes'],
        createdAt: T2,
      })
      const inputWait = s.openWait(ACTOR, {
        id: 'wait_i',
        runId: 'run_1',
        operationId: 'op_i',
        kind: 'input',
        createdAt: T2,
        expiresAt: EXPIRES,
        form: {
          missing: ['profile.pin (4321)'],
          fields: [
            { path: 'profile.pin', secret: true, schema: { type: 'number' } },
            { path: 'otp', schema: { type: 'array' } },
            { path: 'flag', schema: { type: 'boolean' } },
            { path: 'codes', schema: { type: 'array' } },
            { path: 'device', schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
          ],
        },
      })
      if (inputWait.wait.kind === 'input') {
        expect(inputWait.wait.form.missing).toEqual(['profile.pin (***)'])
        expect(inputWait.wait.form.fields[0]?.path).toBe('profile.pin')
      }
      const submittedValues = {
        profile: { pin: 2468 },
        otp: [666666],
        flag: false,
        codes: [93, 94],
        device: 'd1',
        note: 'retry pin 2468 otp 666666 flag false codes 93 94 at 2026-01-01T00:00:01.000Z',
      }
      const submitted = s.submitWaitInput(ACTOR, 'run_1', 'wait_i', {
        operationStatus: 'ready',
        submissionId: 'inp_i',
        idempotencyKey: 'op_i',
        inputVersion: 1,
        values: submittedValues,
        submittedAt: T3,
      })
      expect(submitted.submission.id).toBe('inp_i')
      expect(submitted.submission.operationId).toBe('op_i')
      expect(submitted.submission.operationStatus).toBe('ready')
      expect(submitted.submission.inputVersion).toBe(2)
      expect(submitted.submission.submittedAt).toBe(T3)
      expect(submitted.wait.status).toBe('submitted')
      expect(submitted.operation.status).toBe('ready')
      expect(submitted.operation.inputVersion).toBe(2)
      const valuesRow = db
        .prepare('SELECT values_redacted, values_internal FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_i') as unknown as { values_redacted: string; values_internal: string }
      const expectedRedactedValues = {
        profile: { pin: '***' },
        otp: '***',
        flag: '***',
        codes: '***',
        device: 'd1',
        note: 'retry pin *** otp *** flag *** codes *** *** at 2026-01-01T00:00:01.000Z',
      }
      expect(JSON.parse(valuesRow.values_redacted)).toEqual(expectedRedactedValues)
      expect(JSON.parse(valuesRow.values_internal)).toEqual(submittedValues)
      expect(JSON.stringify(submitted.submission)).not.toMatch(/2468|666666|93|94/)
      const submittedEvent = submitted.events.find((event) => event.type === 'input.submitted')
      expect(submittedEvent?.at).toBe(T3)
      if (submittedEvent?.type === 'input.submitted') {
        expect(submittedEvent.payload.submission.id).toBe('inp_i')
        expect(submittedEvent.payload.submission.submittedAt).toBe(T3)
        expect(JSON.stringify(submittedEvent.payload)).not.toMatch(/2468|666666|93|94/)
      }
    } finally {
      s.close()
    }
  })

  it('rejects tool_result entries unless the bound operation is in the same determined terminal status', () => {
    const s = openRuntimeStore(':memory:')
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      const appendToolResult = (id: string, operationId: string, status: string) =>
        s.appendSessionEntry(ACTOR, {
          id,
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T2,
          kind: 'tool_result',
          operationId,
          status: status as never,
          text: 'tool result text',
        })
      const codeOfToolResult = (id: string, operationId: string, status: string) => codeOf(() => appendToolResult(id, operationId, status))

      // unknown：任何已确定终态 draft 均拒绝，且不写条目、不产生 entry.appended。
      s.createOperation(ACTOR, { id: 'op_unknown', runId: 'run_1', toolName: 't', toolKind: 'business.command', riskLevel: 'R3', argsRaw: {}, createdAt: T1 })
      claimOnRunning(s, ACTOR, 'run_1', 'op_unknown', T1)
      s.settleOperation(ACTOR, 'run_1', 'op_unknown', { at: T2, outcome: { kind: 'unknown', outbound: true, reason: 'transport_lost' } })
      expect(codeOfToolResult('tr_u1', 'op_unknown', 'succeeded')).toBe('invalid_input')
      expect(codeOfToolResult('tr_u2', 'op_unknown', 'failed')).toBe('invalid_input')
      expect(codeOfToolResult('tr_u3', 'op_unknown', 'cancelled')).toBe('invalid_input')
      expect(s.listConversationEntriesForActor(ACTOR, 'conv_1').entries).toEqual([])
      expect(s.readRunEvents(ACTOR, 'run_1').events.some((event) => event.type === 'entry.appended')).toBe(false)

      // ready / dispatching / awaiting_input / awaiting_approval 均不是已确定终态。
      s.createOperation(ACTOR, { id: 'op_ready', runId: 'run_1', toolName: 't', toolKind: 'business.query', riskLevel: 'R0', argsRaw: {}, createdAt: T1 })
      expect(codeOfToolResult('tr_ready', 'op_ready', 'succeeded')).toBe('invalid_input')
      s.createOperation(ACTOR, { id: 'op_disp', runId: 'run_1', toolName: 't', toolKind: 'business.command', riskLevel: 'R2', argsRaw: {}, createdAt: T1 })
      claimOnRunning(s, ACTOR, 'run_1', 'op_disp', T1)
      expect(codeOfToolResult('tr_disp', 'op_disp', 'succeeded')).toBe('invalid_input')
      s.createOperation(ACTOR, {
        id: 'op_aw_input',
        runId: 'run_1',
        toolName: 't',
        toolKind: 'business.query',
        riskLevel: 'R0',
        status: 'awaiting_input',
        argsRaw: {},
        createdAt: T1,
      })
      expect(codeOfToolResult('tr_aw_input', 'op_aw_input', 'succeeded')).toBe('invalid_input')
      s.createOperation(ACTOR, {
        id: 'op_aw_approval',
        runId: 'run_1',
        toolName: 't',
        toolKind: 'business.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: {},
        createdAt: T1,
      })
      expect(codeOfToolResult('tr_aw_approval', 'op_aw_approval', 'succeeded')).toBe('invalid_input')

      // succeeded：状态不匹配拒绝，匹配允许。
      s.createOperation(ACTOR, { id: 'op_succ', runId: 'run_1', toolName: 't', toolKind: 'business.command', riskLevel: 'R1', argsRaw: {}, createdAt: T1 })
      claimOnRunning(s, ACTOR, 'run_1', 'op_succ', T1)
      s.settleOperation(ACTOR, 'run_1', 'op_succ', { at: T2, outcome: { kind: 'succeeded', outbound: true } })
      expect(codeOfToolResult('tr_succ_bad', 'op_succ', 'failed')).toBe('invalid_input')
      const succEntry = appendToolResult('tr_succ_ok', 'op_succ', 'succeeded')
      expect(succEntry.entry.kind).toBe('tool_result')
      if (succEntry.entry.kind === 'tool_result') expect(succEntry.entry.status).toBe('succeeded')

      // failed：状态不匹配拒绝，匹配允许。
      s.createOperation(ACTOR, { id: 'op_fail', runId: 'run_1', toolName: 't', toolKind: 'business.command', riskLevel: 'R1', argsRaw: {}, createdAt: T1 })
      claimOnRunning(s, ACTOR, 'run_1', 'op_fail', T1)
      s.settleOperation(ACTOR, 'run_1', 'op_fail', {
        at: T2,
        outcome: { kind: 'failed', outbound: true, code: 'TIMEOUT', reason: 'x', retryable: false },
      })
      expect(codeOfToolResult('tr_fail_bad', 'op_fail', 'succeeded')).toBe('invalid_input')
      const failEntry = appendToolResult('tr_fail_ok', 'op_fail', 'failed')
      if (failEntry.entry.kind === 'tool_result') expect(failEntry.entry.status).toBe('failed')

      // rejected：等待审批拒绝后只允许 rejected 条目。
      s.createOperation(ACTOR, {
        id: 'op_rej',
        runId: 'run_1',
        toolName: 't',
        toolKind: 'business.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: {},
        createdAt: T1,
      })
      s.openWait(ACTOR, {
        id: 'wait_rej',
        runId: 'run_1',
        operationId: 'op_rej',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: 's',
        argsRedacted: {},
      })
      s.decideWait(ACTOR, 'run_1', 'wait_rej', { decisionId: 'dec_rej', action: 'reject', decidedAt: T2 })
      expect(s.getOperation(ACTOR, 'run_1', 'op_rej').status).toBe('rejected')
      expect(codeOfToolResult('tr_rej_bad', 'op_rej', 'expired')).toBe('invalid_input')
      const rejEntry = appendToolResult('tr_rej_ok', 'op_rej', 'rejected')
      if (rejEntry.entry.kind === 'tool_result') expect(rejEntry.entry.status).toBe('rejected')

      // expired / cancelled：等待关闭后只允许同状态条目。
      s.createOperation(ACTOR, {
        id: 'op_exp',
        runId: 'run_1',
        toolName: 't',
        toolKind: 'business.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: {},
        createdAt: T1,
      })
      s.openWait(ACTOR, {
        id: 'wait_exp',
        runId: 'run_1',
        operationId: 'op_exp',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: 's',
        argsRedacted: {},
      })
      s.closeWait(ACTOR, 'run_1', 'wait_exp', { status: 'expired', at: EXPIRES })
      expect(codeOfToolResult('tr_exp_bad', 'op_exp', 'cancelled')).toBe('invalid_input')
      const expEntry = appendToolResult('tr_exp_ok', 'op_exp', 'expired')
      if (expEntry.entry.kind === 'tool_result') expect(expEntry.entry.status).toBe('expired')
      s.createOperation(ACTOR, {
        id: 'op_cancel',
        runId: 'run_1',
        toolName: 't',
        toolKind: 'business.command',
        riskLevel: 'R2',
        status: 'awaiting_approval',
        argsRaw: {},
        createdAt: T1,
      })
      s.openWait(ACTOR, {
        id: 'wait_cancel',
        runId: 'run_1',
        operationId: 'op_cancel',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: 's',
        argsRedacted: {},
      })
      s.closeWait(ACTOR, 'run_1', 'wait_cancel', { status: 'cancelled', at: T2 })
      expect(codeOfToolResult('tr_cancel_bad', 'op_cancel', 'expired')).toBe('invalid_input')
      const cancelEntry = appendToolResult('tr_cancel_ok', 'op_cancel', 'cancelled')
      if (cancelEntry.entry.kind === 'tool_result') expect(cancelEntry.entry.status).toBe('cancelled')

      // 只落库了 5 条匹配终态的条目；所有被拒尝试均未写入。
      const ids = s.listConversationEntriesForActor(ACTOR, 'conv_1').entries.map((entry) => entry.id)
      expect(ids).toEqual(['tr_succ_ok', 'tr_fail_ok', 'tr_rej_ok', 'tr_exp_ok', 'tr_cancel_ok'])
    } finally {
      s.close()
    }
  })
})

describe('runtime store: fix-4 literal masking coverage and form masking order', () => {
  it('masks secret literals in every generic argument, wait, audit, evidence and session payload while preserving structural keys', () => {
    const logs: string[] = []
    const logger: RuntimeStoreLogger = { warn: (fields, message) => logs.push(JSON.stringify({ fields, message })) }
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db, { logger })
    try {
      const SECRET = 'S3cr3t-Token-7f3a9'
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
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
      const created = s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw,
        secretFieldPaths: ['token'],
        createdAt: T1,
      })
      const argsSummary = created.operation.argsSummary ?? {}
      expect(Object.keys(argsSummary)).toEqual(['token', 'path', 'device', 'status', 'action', 'mode', 'code', 'kind', 'note'])
      expect(argsSummary).toEqual({
        token: '***',
        path: '/api/v1/***/refresh',
        device: 'sensor ***',
        status: '***',
        action: '***',
        mode: '***',
        code: '***',
        kind: 'provider_error',
        note: 'note ***',
      })
      expect(JSON.stringify(created)).not.toContain(SECRET)
      expect(JSON.stringify(created.event.payload)).not.toContain(SECRET)
      if (created.event.type === 'operation.updated') {
        expect(created.event.payload.operation.id).toBe('op_1')
        expect(created.event.payload.operation.status).toBe('ready')
        expect(created.event.payload.operation.toolKind).toBe('device.command')
        expect(created.event.payload.operation.argsSummary).toEqual(argsSummary)
      }
      expect(JSON.stringify(s.getOperation(ACTOR, 'run_1', 'op_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.listOperations(ACTOR, 'run_1'))).not.toContain(SECRET)
      const operationRow = db.prepare('SELECT args_summary FROM runtime_operations WHERE id = ?').get('op_1') as unknown as {
        args_summary: string
      }
      expect(operationRow.args_summary).not.toContain(SECRET)

      // 审批等待：summary 与 argsRedacted 的自由文本全部掩码，等待结构字段保持原值
      s.createOperation(ACTOR, {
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
      const approval = s.openWait(ACTOR, {
        id: 'wait_2',
        runId: 'run_1',
        operationId: 'op_2',
        kind: 'approval',
        createdAt: T1,
        expiresAt: EXPIRES,
        summary: `confirm ${SECRET}`,
        argsRedacted: {
          path: `/dialog/${SECRET}`,
          device: `sensor ${SECRET}`,
          status: SECRET,
          note: `note ${SECRET}`,
          kind: 'provider_error',
        },
        card: 'transition',
      })
      expect(JSON.stringify(approval)).not.toContain(SECRET)
      if (approval.wait.kind === 'approval') {
        expect(approval.wait.summary).toBe('confirm ***')
        expect(approval.wait.card).toBe('transition')
        expect(approval.wait.argsRedacted).toEqual({
          path: '/dialog/***',
          device: 'sensor ***',
          status: '***',
          note: 'note ***',
          kind: 'provider_error',
        })
      }
      const waitRow = db.prepare('SELECT summary, args_redacted FROM runtime_waits WHERE id = ?').get('wait_2') as unknown as {
        summary: string
        args_redacted: string
      }
      expect(JSON.stringify(waitRow)).not.toContain(SECRET)

      // 输入提交：values_redacted 的通用字段全部掩码，结构化状态/操作快照不受短/长 secret 影响
      s.createOperation(ACTOR, {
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
      s.openWait(ACTOR, {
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
            { path: 'status', schema: { type: 'string' } },
            { path: 'note', schema: { type: 'string' } },
            { path: 'kind', schema: { type: 'string' } },
          ],
        },
      })
      const submitted = s.submitWaitInput(ACTOR, 'run_1', 'wait_3', {
        operationStatus: 'ready',
        submissionId: 'inp_1',
        idempotencyKey: 'op_3',
        inputVersion: 1,
        values: {
          token: SECRET,
          path: `/val/${SECRET}`,
          device: `sensor ${SECRET}`,
          status: SECRET,
          note: `note ${SECRET}`,
          kind: 'provider_error',
        },
        submittedAt: T2,
      })
      expect(JSON.stringify(submitted)).not.toContain(SECRET)
      if (submitted.wait.kind === 'input') expect(submitted.wait.status).toBe('submitted')
      expect(submitted.submission.operationStatus).toBe('ready')
      expect(submitted.operation.status).toBe('ready')
      const inputRow = db
        .prepare('SELECT values_redacted FROM runtime_operation_inputs WHERE operation_id = ? AND input_version = 2')
        .get('op_3') as unknown as { values_redacted: string }
      expect(inputRow.values_redacted).not.toContain(SECRET)
      expect(JSON.parse(inputRow.values_redacted)).toEqual({
        token: '***',
        path: '/val/***',
        device: 'sensor ***',
        status: '***',
        note: 'note ***',
        kind: 'provider_error',
      })

      // 审计：reason/actorName/decidedBy/input/output/details 的通用值全部掩码，白名单键名与结构字段保持
      const audit = s.appendAudit(ACTOR, {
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
        rawInput: {
          path: `/callbacks/${SECRET}`,
          device: `sensor ${SECRET}`,
          status: SECRET,
          note: `note ${SECRET}`,
          kind: 'provider_error',
        },
        logOutput: true,
        rawOutput: {
          message: `echo ${SECRET}`,
          path: `/out/${SECRET}`,
          device: `sensor ${SECRET}`,
          status: SECRET,
          kind: 'provider_error',
        },
        details: { phase: `phase ${SECRET}`, keys: `keys ${SECRET}`, capset: `cap ${SECRET}` },
      })
      expect(JSON.stringify(audit)).not.toContain(SECRET)
      expect(audit.reason).toBe('reason ***')
      expect(audit.actorName).toBe('operator ***')
      expect(audit.decidedBy).toBe('approver ***')
      expect(audit.ok).toBe(true)
      expect(audit.httpStatus).toBe(200)
      expect(audit.input).toEqual({
        value: {
          path: '/callbacks/***',
          device: 'sensor ***',
          status: '***',
          note: 'note ***',
          kind: 'provider_error',
        },
        truncated: false,
      })
      expect(audit.output).toEqual({
        mode: 'full',
        value: {
          message: 'echo ***',
          path: '/out/***',
          device: 'sensor ***',
          status: '***',
          kind: 'provider_error',
        },
        truncated: false,
      })
      expect(audit.details).toEqual({ phase: 'phase ***', keys: 'keys ***', capset: 'cap ***' })
      expect(JSON.stringify(s.getAudit(ACTOR, 'aud_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.listAudits(ACTOR, 'run_1'))).not.toContain(SECRET)
      const auditRow = db
        .prepare('SELECT reason, actor_name, decided_by, input_json, output_json, details_json FROM runtime_audit_log WHERE id = ?')
        .get('aud_1') as unknown as Record<string, unknown>
      expect(JSON.stringify(auditRow)).not.toContain(SECRET)

      // 证据：summary 自由文本全部掩码，reason 与图表展示字段掩码，chart.kind 保持原值
      const evidence = s.recordToolEvidence(ACTOR, {
        id: 'ev_1',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        kind: 'result',
        ok: true,
        outbound: true,
        reason: `evidence reason ${SECRET}`,
        summary: `evidence summary ${SECRET}`,
        chart: {
          kind: 'bar',
          title: `chart ${SECRET}`,
          x: [`x ${SECRET}`, 'plain'],
          series: [{ name: `series ${SECRET}`, y: [1, 2] }],
        },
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
      expect(JSON.stringify(s.getToolEvidence(ACTOR, 'ev_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.listToolEvidence(ACTOR, 'run_1'))).not.toContain(SECRET)
      const evidenceRow = db.prepare('SELECT reason, summary, chart_json FROM runtime_tool_evidence WHERE id = ?').get('ev_1') as unknown as Record<
        string,
        unknown
      >
      expect(JSON.stringify(evidenceRow)).not.toContain(SECRET)

      // 助手消息：arguments 中的通用字段全部掩码，operationId/toolCallId/toolName/toolKind 配对字段保持原值
      const message = s.appendSessionEntry(
        ACTOR,
        {
          id: 'msg_1',
          conversationId: 'conv_1',
          runId: 'run_1',
          createdAt: T3,
          kind: 'assistant_message',
          attempt: 1,
          text: `assistant ${SECRET}`,
          toolCalls: [
            {
              operationId: 'op_1',
              toolCallId: 'call_1',
              toolName: 'device.restart',
              toolKind: 'device.command',
              arguments: {
                path: `/asst/${SECRET}`,
                device: `sensor ${SECRET}`,
                status: SECRET,
                note: `note ${SECRET}`,
                kind: 'provider_error',
              },
            },
          ],
        },
        { redaction: { secretValues: [SECRET] } }
      )
      expect(JSON.stringify(message)).not.toContain(SECRET)
      expect(message.events.map((event) => event.type)).toEqual(['message.completed', 'entry.appended'])
      if (message.entry.kind === 'assistant_message') {
        const call = message.entry.toolCalls[0]
        expect(call?.operationId).toBe('op_1')
        expect(call?.toolCallId).toBe('call_1')
        expect(call?.toolName).toBe('device.restart')
        expect(call?.toolKind).toBe('device.command')
        expect(call?.arguments).toEqual({
          path: '/asst/***',
          device: 'sensor ***',
          status: '***',
          note: 'note ***',
          kind: 'provider_error',
        })
      }
      expect(JSON.stringify(s.getSessionEntryInternalForActor(ACTOR, 'conv_1', 'msg_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.listConversationEntriesForActor(ACTOR, 'conv_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1'))).not.toContain(SECRET)
      expect(JSON.stringify(s.getRunSnapshot(ACTOR, 'run_1'))).not.toContain(SECRET)

      // 被拒绝的写入只触发白名单日志，日志中同样不含 secret
      expect(
        codeOf(() =>
          s.recordToolEvidence(ACTOR, {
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
      s.close()
    }
  })

  it('redacts long secrets before clipping wait form title and description so no prefix leaks at the clip boundary', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      const SECRET = 'S3cr3t-Token-4d9e1'
      const PREFIX = 'S3cr3t-'
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        status: 'awaiting_input',
        argsRaw: { pin: SECRET },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      // description 中 secret 从第 116 个字符开始，跨过 120 字符裁剪边界；旧实现先裁剪会泄漏 secret 前缀 'S3cr3'。
      const description = `${'D'.repeat(115)}${SECRET} tail`
      const opened = s.openWait(ACTOR, {
        id: 'wait_1',
        runId: 'run_1',
        operationId: 'op_1',
        kind: 'input',
        createdAt: T1,
        expiresAt: EXPIRES,
        form: {
          missing: ['pin'],
          fields: [
            {
              path: 'pin',
              label: `label ${SECRET}`,
              secret: true,
              schema: { type: 'string', title: `${SECRET} title`, description },
            },
          ],
        },
      })
      const viewJson = JSON.stringify(opened)
      expect(viewJson).not.toContain(SECRET)
      expect(viewJson).not.toContain(PREFIX)
      expect(viewJson).not.toContain('S3cr3')
      if (opened.wait.kind === 'input') {
        const field = opened.wait.form.fields[0]
        expect(field?.path).toBe('pin')
        expect(field?.label).toBe('label ***')
        expect(field?.schema.type).toBe('string')
        expect(field?.schema.title).toBe('*** titl')
        expect(field?.schema.description).toBe(`${'D'.repeat(115)}*** t`)
        expect(String(field?.schema.description).length).toBe(120)
      }
      const formRow = db.prepare('SELECT form_json FROM runtime_waits WHERE id = ?').get('wait_1') as unknown as { form_json: string }
      expect(formRow.form_json).not.toContain(SECRET)
      expect(formRow.form_json).not.toContain(PREFIX)
      expect(JSON.stringify(s.getWait(ACTOR, 'run_1', 'wait_1'))).not.toContain(PREFIX)
      expect(JSON.stringify(s.readRunEvents(ACTOR, 'run_1'))).not.toContain(PREFIX)
      expect(JSON.stringify(s.getRunSnapshot(ACTOR, 'run_1'))).not.toContain(PREFIX)
    } finally {
      s.close()
    }
  })

  it('bounds the whole audit capture JSON column for quote-heavy truncated values', () => {
    const db = new DatabaseSync(':memory:')
    const s = createRuntimeStore(db)
    try {
      s.createRun(ACTOR, { id: 'run_1', conversationId: 'conv_1', createdAt: T0 })
      s.createOperation(ACTOR, {
        id: 'op_1',
        runId: 'run_1',
        toolName: 'device.restart',
        toolKind: 'device.command',
        riskLevel: 'R2',
        argsRaw: { pin: '1' },
        secretFieldPaths: ['pin'],
        createdAt: T1,
      })
      const quoteHeavy = '"\\\\'.repeat(3000)
      const audit = s.appendAudit(ACTOR, {
        id: 'aud_q',
        runId: 'run_1',
        operationId: 'op_1',
        inputVersion: 1,
        createdAt: T2,
        at: T2,
        outbound: true,
        ok: true,
        inputHash: 'h',
        elapsedMs: 1,
        logInput: true,
        rawInput: { pin: '1', q: quoteHeavy },
        logOutput: true,
        rawOutput: { pin: '1', q: quoteHeavy },
      })
      expect(audit.input?.truncated).toBe(true)
      expect(Buffer.byteLength(String(audit.input?.value), 'utf8')).toBeLessThanOrEqual(8 * 1024)
      expect(String(audit.input?.value)).not.toContain('"pin":"1"')
      expect(JSON.stringify(audit)).not.toContain('"pin":"1"')
      expect(JSON.stringify(s.getAudit(ACTOR, 'aud_q'))).not.toContain('"pin":"1"')
      const row = db.prepare('SELECT input_json, output_json FROM runtime_audit_log WHERE id = ?').get('aud_q') as unknown as {
        input_json: string
        output_json: string
      }
      for (const column of [row.input_json, row.output_json]) {
        expect(Buffer.byteLength(column, 'utf8')).toBeLessThanOrEqual(8 * 1024)
        const parsed = JSON.parse(column) as { value: string; truncated: boolean }
        expect(parsed.truncated).toBe(true)
        expect(typeof parsed.value).toBe('string')
        expect(parsed.value.endsWith('…（截断）')).toBe(true)
        expect(parsed.value).not.toContain('"pin":"1"')
      }
    } finally {
      s.close()
    }
  })
})
