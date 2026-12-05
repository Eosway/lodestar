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
  it('run 生命周期由调用方主动发出', () => {
    const translator = new EventTranslator({ runId: 'run-1', taskId: 'task-1', now: fixedNow })
    const envelope = translator.emit('run.start', { conversationId: 'c1' })

    expect(envelope).toMatchObject({ v: 1, seq: 1, runId: 'run-1', taskId: 'task-1', type: 'run.start' })
    expect(envelope.at).toBe('2026-11-30T02:00:00.000Z')
  })

  it('seq 单调递增，跨多次调用连续', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })
    translator.emit('run.start', {})
    translator.translate(textDelta)
    translator.translate(toolStart)

    expect(translator.translate(textDelta).at(0)?.seq).toBe(4)
  })

  it('只翻译文本增量，忽略思考增量', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })

    expect(translator.translate(textDelta)).toEqual([expect.objectContaining({ type: 'message.delta', payload: { text: '你好' } })])
    expect(translator.translate(thinkingDelta)).toEqual([])
  })

  it('message_end 只对 assistant 生效', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })

    expect(translator.translate(assistantEnd)[0]).toMatchObject({ type: 'message.end', payload: { text: '完成' } })
    expect(translator.translate(userEnd)).toEqual([])
  })

  it('tool.start 带上 registry 里的 kind', () => {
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

  it('tool.end 区分成功与失败', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })

    expect(translator.translate(toolEndOk)[0].payload).toMatchObject({ ok: true, elapsedMs: 12 })
    expect(translator.translate(toolEndFail)[0].payload).toMatchObject({ ok: false, elapsedMs: 30 })
  })

  it('tool.end 失败时补 code 与 reason，成功时不带', () => {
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

  it('reason 为空时省略该键，紧跟在后的 details 不进事件流', () => {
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

  it('message 开头不是已登记的码时不伪造错误码', () => {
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

  it('未登记的工具不伪造 kind', () => {
    const translator = new EventTranslator({ runId: 'run-1', registry, now: fixedNow })
    const [envelope] = translator.translate(asEvent({ type: 'tool_execution_start', toolName: 'unknown.tool', args: {} }))

    expect(envelope.payload).not.toHaveProperty('kind')
  })

  it('agent_start 不自动产生 run.start', () => {
    const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })
    expect(translator.translate(agentStart)).toEqual([])
  })
})

describe('SSE 帧', () => {
  const translator = new EventTranslator({ runId: 'run-1', now: fixedNow })
  const envelope = translator.emit('message.delta', { text: '第一行\n第二行' })
  const frame = toSseFrame(envelope)

  it('单行 data + 空行结尾', () => {
    expect(frame.startsWith('data: ')).toBe(true)
    expect(frame.endsWith('\n\n')).toBe(true)
    expect(frame.trimEnd().includes('\n')).toBe(false)
  })

  it('JSON 可回合', () => {
    const json = frame.slice('data: '.length).trimEnd()
    expect(JSON.parse(json)).toEqual(envelope)
  })

  it('心跳使用事件名前缀，便于前端跳过', () => {
    expect(SSE_HEARTBEAT).toBe('event: ping\n\n')
  })
})
