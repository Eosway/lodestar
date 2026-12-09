import type { AgentEvent } from '@earendil-works/pi-agent-core'
import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { EventTranslator, SSE_HEARTBEAT, ToolRegistry, toSseFrame } from '../src/index.js'

const manifest = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
  description: '按条件查询报警。',
  domain: 'alarm',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['alarm:read'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false },
} as unknown as ToolManifest

const binding: Binding = { tool: 'alarm.query', request: { type: 'http', method: 'GET', path: '/api/alert/data/list' } }

const registry = new ToolRegistry().register({ manifest, binding })

const asEvent = (value: unknown) => value as unknown as AgentEvent

const agentStart = asEvent({ type: 'agent_start' })
const textDelta = asEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '你好' } })
const thinkingDelta = asEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '嗯' } })
const assistantEnd = asEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '完成' }] } })
const userEnd = asEvent({ type: 'message_end', message: { role: 'user', content: '提问' } })
const toolStart = asEvent({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'alarm.query', args: { station: '一号泵站' } })
const toolEndOk = asEvent({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'alarm.query', isError: false, durationMs: 12 })
const toolEndFail = asEvent({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'alarm.query', isError: true, durationMs: 30 })

const fixedNow = () => new Date('2026-11-30T10:00:00+08:00')

describe('EventTranslator', () => {
  it('the caller emits the run lifecycle events itself', () => {
    const translator = new EventTranslator({ runId: 'run-1', taskId: 'task-1', now: fixedNow })
    const envelope = translator.emit('run.start', { conversationId: 'c1' })

    expect(envelope).toMatchObject({ v: 1, seq: 1, runId: 'run-1', taskId: 'task-1', type: 'run.start' })
    expect(envelope.at).toBe('2026-11-30T02:00:00.000Z')
  })

  it('seq increases monotonically and stays continuous across calls', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })
    translator.emit('run.start', { conversationId: 'c1' })
    translator.translate(textDelta)
    translator.translate(toolStart)

    expect(translator.translate(textDelta).at(0)?.seq).toBe(4)
  })

  it('only text deltas are translated, thinking deltas are ignored', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })

    expect(translator.translate(textDelta)).toEqual([expect.objectContaining({ type: 'message.delta', payload: { text: '你好' } })])
    expect(translator.translate(thinkingDelta)).toEqual([])
  })

  it('message_end only applies to assistant messages', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })

    expect(translator.translate(assistantEnd)[0]).toMatchObject({ type: 'message.end', payload: { text: '完成' } })
    expect(translator.translate(userEnd)).toEqual([])
  })

  it('tool.start carries the kind from the registry', () => {
    const translator = new EventTranslator({ runId: 'run-1', registry, now: fixedNow })
    const [envelope] = translator.translate(toolStart)

    expect(envelope.type).toBe('tool.start')
    expect(envelope.payload).toMatchObject({
      toolCallId: 'call-1',
      toolName: 'alarm.query',
      kind: 'business.query',
      argsSummary: { keys: ['station'] },
    })
    expect(JSON.stringify(envelope.payload)).not.toContain('一号泵站')
  })

  it('tool.end distinguishes success from failure', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })

    expect(translator.translate(toolEndOk)[0].payload).toMatchObject({ ok: true, elapsedMs: 12 })
    expect(translator.translate(toolEndFail)[0].payload).toMatchObject({ ok: false, elapsedMs: 30 })
  })

  it('tool.end carries the time spent waiting for a confirmation, kept apart from elapsedMs', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })

    // 无确认的工具调用：等待时长恒 0，`elapsedMs` 就是出站 + 核验的耗时。
    expect(translator.translate(toolEndOk)[0].payload).toMatchObject({ ok: true, elapsedMs: 12, waitMs: 0 })

    const waited = translator.translate(
      asEvent({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'alarm.close',
        isError: false,
        // pi 的总墙钟：真人看着卡等了 900ms，再出站 1200ms。事件里的 `elapsedMs` 必须只报后者。
        durationMs: 2100,
        details: { auditId: 'audit-1', elapsedMs: 1200, waitMs: 900, truncated: false },
        result: { details: { auditId: 'audit-1', elapsedMs: 1200, waitMs: 900, truncated: false } },
      })
    )[0]
    // `elapsedMs` 与 `waitMs` 是两段不同的时间：1200ms 出站 + 900ms 等人。
    // 取的是适配器放在 `details.elapsedMs` 的那一段，不是 pi 的 `durationMs`。
    expect(waited.payload).toMatchObject({ ok: true, elapsedMs: 1200, waitMs: 900 })
  })

  it('falls back to the pi duration when the result carries no elapsedMs', () => {
    // 老事件（适配器还没把 `elapsedMs` 放进 details）与「适配器没跑 runTool」：此时只能用总墙钟，
    // 它不会比真实值小；有 `details.elapsedMs` 时才以它为准。
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })
    const legacy = translator.translate(
      asEvent({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'alarm.query',
        isError: false,
        durationMs: 42,
        result: { details: { waitMs: 0 } },
      })
    )[0]

    expect(legacy.payload).toMatchObject({ ok: true, elapsedMs: 42 })
  })

  it('a failed tool.end adds code and reason, a successful one omits them', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })
    const failed = translator.translate(
      asEvent({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'alarm.query',
        isError: true,
        durationMs: 30,
        result: { content: [{ type: 'text', text: "OUTPUT_INVALID: UPSTREAM_ENVELOPE_MISSING — must have required property 'code'" }], details: {} },
      })
    )[0]

    expect(failed.payload).toMatchObject({ ok: false, code: 'OUTPUT_INVALID', reason: 'UPSTREAM_ENVELOPE_MISSING' })

    // 成功的 tool.end 即使 result 文本长成「CODE: reason」也不能被当成失败码：
    // 判据只有 `isError`，不看正文里像不像错误。
    const succeeded = translator.translate(
      asEvent({
        type: 'tool_execution_end',
        toolCallId: 'call-2',
        toolName: 'alarm.query',
        isError: false,
        durationMs: 8,
        result: { content: [{ type: 'text', text: 'OUTPUT_INVALID: 后端返回体里恰好有这句' }] },
      })
    )[0]

    expect(succeeded.payload).toMatchObject({ ok: true })
    expect(succeeded.payload).not.toHaveProperty('code')
    expect(succeeded.payload).not.toHaveProperty('reason')
  })

  it('an empty reason omits the key and the details that follow stay out of the event stream', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })
    const [envelope] = translator.translate(
      asEvent({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'alarm.query',
        isError: true,
        durationMs: 30,
        result: { content: [{ type: 'text', text: 'RATE_LIMITED:  — {"retryAfterMs":1000}' }] },
      })
    )

    expect(envelope.payload).toMatchObject({ ok: false, code: 'RATE_LIMITED' })
    expect(envelope.payload).not.toHaveProperty('reason')
    // details 是给模型纠错用的定位信息，不进事件流（要看去审计表）
    expect(JSON.stringify(envelope.payload)).not.toContain('retryAfterMs')
  })

  it('a message that does not start with a registered code gets no fabricated error code', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })
    const failed = translator.translate(
      asEvent({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'alarm.query',
        isError: true,
        result: { content: [{ type: 'text', text: '额度不足: 请充值后再试' }] },
      })
    )[0]

    expect(failed.payload).toMatchObject({ ok: false })
    expect(failed.payload).not.toHaveProperty('code')
  })

  it('an unregistered tool gets no fabricated kind', () => {
    const translator = new EventTranslator({ runId: 'run-1', registry, now: fixedNow })
    const [envelope] = translator.translate(asEvent({ type: 'tool_execution_start', toolName: 'unknown.tool', args: {} }))

    expect(envelope.payload).not.toHaveProperty('kind')
  })

  it('agent_start does not produce run.start', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })
    expect(translator.translate(agentStart)).toEqual([])
  })
})

describe('SSE frames', () => {
  const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })
  const envelope = translator.emit('message.delta', { text: '第一行\n第二行' })
  const frame = toSseFrame(envelope)

  it('a single data line terminated by a blank line', () => {
    expect(frame.startsWith('data: ')).toBe(true)
    expect(frame.endsWith('\n\n')).toBe(true)
    expect(frame.trimEnd().includes('\n')).toBe(false)
  })

  it('JSON round-trips', () => {
    const json = frame.slice('data: '.length).trimEnd()
    expect(JSON.parse(json)).toEqual(envelope)
  })

  it('the heartbeat uses the event-name prefix so the frontend can skip it', () => {
    expect(SSE_HEARTBEAT).toBe('event: ping\n\n')
  })
})
