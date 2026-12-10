import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { EventTranslator, MemoryAuditSink, ToolRegistry, toAgentTool, type RuntimeContext, type ToolResultRecorder, type Transport } from '../src/index.js'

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

interface RecordedCall {
  readonly toolCallId: string
  readonly text: string
  readonly bytes: number
  readonly truncated: boolean
  readonly projection: unknown
}

function spyRecorder(): ToolResultRecorder & { readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  return {
    calls,
    recordModelVisibleText(toolCallId, text, bytes, truncated, projection) {
      calls.push({ toolCallId, text, bytes, truncated, projection })
    },
  }
}

function buildContext(transport: Transport, recorder?: ToolResultRecorder): RuntimeContext {
  return {
    registry: new ToolRegistry().register({ manifest, binding }),
    transport,
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', permissions: ['alarm:read'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    ...(recorder === undefined ? {} : { toolResultRecorder: recorder }),
  }
}

const dataTransport = (data: unknown): Transport => ({ request: async () => ({ status: 200, data }) })

/** 从 pi 侧回读：适配器交给 pi 的就是这个返回值，测试不比两次序列化。 */
function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content[0]?.text ?? ''
}

describe('model-visible tool result channel', () => {
  it('records exactly the text the model receives, with its UTF-8 byte count', async () => {
    const recorder = spyRecorder()
    const ctx = buildContext(dataTransport({ code: 0, data: { total: 3 } }), recorder)

    const result = await toAgentTool(ctx.registry.values()[0], ctx).execute('call-1', {})
    const text = textOf(result)

    expect(recorder.calls).toHaveLength(1)
    expect(recorder.calls[0]).toEqual({
      toolCallId: 'call-1',
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      truncated: false,
      projection: { action: 'query', count: 3, entities: [] },
    })
    expect(text).toBe(JSON.stringify({ code: 0, data: { total: 3 } }))
  })

  it('records the same text as the model when the result had to be clamped first', async () => {
    const recorder = spyRecorder()
    const rows = Array.from({ length: 500 }, (_, index) => ({ id: index }))
    const ctx = buildContext(dataTransport({ code: 0, data: { list: rows } }), recorder)

    const result = await toAgentTool(ctx.registry.values()[0], ctx).execute('call-clamped', {})
    const text = textOf(result)

    // 被 clamp 改写过形状时，「再序列化一次原始 data」与「模型看到的那份」就分叉了。
    expect(JSON.parse(text)).toMatchObject({ truncated: true })
    expect(recorder.calls[0]?.text).toBe(text)
    expect(recorder.calls[0]?.bytes).toBe(Buffer.byteLength(text, 'utf8'))
    expect(recorder.calls[0]?.truncated).toBe(true)
  })

  it('does not truncate a multi-byte result a second time: the recorded bytes can exceed 8 KiB', async () => {
    const recorder = spyRecorder()
    const ctx = buildContext(dataTransport({ code: 0, data: { text: '中'.repeat(20000) } }), recorder)

    const result = await toAgentTool(ctx.registry.values()[0], ctx).execute('call-big', {})
    const text = textOf(result)

    // clamp 是按字符切的：多字节预览序列化后远超 8 KiB。再按字节切一刀就会破坏「同源」。
    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(8 * 1024)
    expect(recorder.calls).toHaveLength(1)
    expect(recorder.calls[0]?.text).toBe(text)
    expect(recorder.calls[0]?.bytes).toBe(Buffer.byteLength(text, 'utf8'))
    expect(recorder.calls[0]?.truncated).toBe(true)
  })

  it('records the failure text as the model sees it', async () => {
    const recorder = spyRecorder()
    const ctx = buildContext(dataTransport({ code: 0 }), recorder)
    const denied: RuntimeContext = { ...ctx, actor: { id: 'u1', permissions: [] } }

    const result = await toAgentTool(denied.registry.values()[0], denied).execute('call-deny', {})
    const text = textOf(result)

    expect(result.isError).toBe(true)
    expect(text.startsWith('PERMISSION_DENIED')).toBe(true)
    expect(recorder.calls).toHaveLength(1)
    expect(recorder.calls[0]).toEqual({
      toolCallId: 'call-deny',
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      truncated: false,
      projection: { action: 'query', entities: [] },
    })
  })

  it('leaves the event stream and the tool details untouched when no recorder is given', async () => {
    const sentinel = 'ZZ_MODEL_VISIBLE_SENTINEL'
    const ctx = buildContext(dataTransport({ code: 0, data: { note: sentinel } }))

    const result = await toAgentTool(ctx.registry.values()[0], ctx).execute('call-plain', {})

    // 工具细节是落库与事件流的共同上游：多一个键就等于「正文进了事件流」。
    expect(Object.keys(result.details as object).sort()).toEqual(['auditId', 'elapsedMs', 'truncated', 'waitMs'])

    // pi 的事件类型不从这里 import：runtime 的 pi 边界只开给 allowlist 里的文件，本文件用 translate 的入参类型代替。
    type PiEvent = Parameters<EventTranslator['translate']>[0]
    const translator = new EventTranslator({ runId: 'run-1', now: () => new Date('2026-12-10T00:00:00+08:00') })
    const envelopes = translator.translate({
      type: 'tool_execution_end',
      toolCallId: 'call-plain',
      toolName: 'alarm.query',
      isError: false,
      result,
      durationMs: 12,
    } as unknown as PiEvent)

    expect(envelopes).toHaveLength(1)
    const payload = envelopes[0]?.payload as Record<string, unknown>
    expect(Object.keys(payload).sort()).toEqual(['elapsedMs', 'ok', 'toolCallId', 'toolName', 'waitMs'])
    // 事件流里不得出现结果正文，哪怕只是一段标记。
    expect(JSON.stringify(envelopes)).not.toContain(sentinel)
    expect(JSON.stringify(envelopes)).not.toContain('modelVisible')
  })
})
