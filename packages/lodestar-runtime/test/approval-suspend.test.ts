import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import {
  MemoryAuditSink,
  ToolRegistry,
  confirmationArgsDigest,
  toAgentTool,
  type ApprovalDraft,
  type RuntimeContext,
  type ToolCallRecorder,
  type ToolResultRecorder,
  type Transport,
} from '../src/index.js'

import { approvalExpiresAt, approvalRequesterFor } from '../src/exec/approval.js'

const NOW = 1_700_000_000_000

/** 需要人批的写工具：资产声明了 `confirmation.required` 与 30 秒 TTL。 */
const guardedManifest = {
  name: 'valve.close',
  version: '1.0.0',
  title: '关阀',
  description: '关闭指定阀门。',
  domain: 'valve',
  kind: 'business.command',
  granularity: 'C3',
  riskLevel: 'R1',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['valve:write'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  confirmation: { required: true, ttlSeconds: 30 },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false },
} as unknown as ToolManifest

const readManifest = {
  name: 'valve.query',
  version: '1.0.0',
  title: '查阀',
  description: '查询阀门状态。',
  domain: 'valve',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['valve:read'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false },
} as unknown as ToolManifest

const guardedBinding: Binding = { tool: 'valve.close', request: { type: 'http', method: 'POST', path: '/api/valve/close' } }
const readBinding: Binding = { tool: 'valve.query', request: { type: 'http', method: 'GET', path: '/api/valve/list' } }

const ARGS = { id: 'v-1', note: '夜间检修', nested: { force: false } }

interface Harness {
  readonly ctx: RuntimeContext
  readonly drafts: ApprovalDraft[]
  readonly callLog: string[]
  readonly transportHits: string[]
  readonly resultTexts: string[]
  readonly calls: { toolCallId: string; toolName: string; argumentsJson: string }[]
}

function harness(options: { manifest?: ToolManifest; binding?: Binding; approval?: boolean; recorder?: boolean } = {}): Harness {
  const manifest = options.manifest ?? guardedManifest
  const binding = options.binding ?? guardedBinding
  const drafts: ApprovalDraft[] = []
  const callLog: string[] = []
  const transportHits: string[] = []
  const resultTexts: string[] = []
  const calls: { toolCallId: string; toolName: string; argumentsJson: string }[] = []

  const toolCallRecorder: ToolCallRecorder = {
    recordToolCall(toolCallId, toolName, argumentsJson) {
      callLog.push('call')
      calls.push({ toolCallId, toolName, argumentsJson })
    },
  }
  const toolResultRecorder: ToolResultRecorder = {
    recordModelVisibleText(_toolCallId, text) {
      callLog.push('result')
      resultTexts.push(text)
    },
  }
  const transport: Transport = {
    request: async () => {
      transportHits.push('request')
      return { status: 200, data: { code: 0, data: { ok: true } } }
    },
  }

  const ctx: RuntimeContext = {
    registry: new ToolRegistry().register({ manifest, binding }),
    transport,
    audit: new MemoryAuditSink(),
    actor: { id: 'u1', permissions: ['valve:read', 'valve:write'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C1' },
    now: () => NOW,
    ...(options.recorder === false ? {} : { toolCallRecorder }),
    ...(options.recorder === false ? {} : { toolResultRecorder }),
    ...(options.approval === true
      ? {
          approvalRequester: {
            request: async (draft: ApprovalDraft) => {
              callLog.push('request')
              drafts.push(draft)
            },
          },
        }
      : {}),
  }

  return { ctx, drafts, callLog, transportHits, resultTexts, calls }
}

const textOf = (result: { content: { type: string; text?: string }[] }): string => result.content[0]?.text ?? ''

describe('approval suspension seam', () => {
  it('hands the approval to the host before anything is recorded or run', async () => {
    const h = harness({ approval: true })
    const result = await toAgentTool(h.ctx.registry.values()[0], h.ctx).execute('call-1', ARGS)

    // 恰一次，且先于任何记录与出站。
    expect(h.callLog).toEqual(['request'])
    expect(h.drafts).toHaveLength(1)
    expect(h.transportHits).toEqual([])

    const [draft] = h.drafts
    expect(draft?.toolCallId).toBe('call-1')
    expect(draft?.tool).toBe('valve.close')
    expect(draft?.riskLevel).toBe('R1')
    // 与 `function_call.payload.arguments` 同一份事实：可 parse，且与入参逐键相等。
    expect(JSON.parse(draft?.argumentsJson ?? '')).toStrictEqual(ARGS)
    expect(draft?.argsDigest).toBe(confirmationArgsDigest(ARGS))
    // 只看资产声明的 TTL：30 秒。
    expect(draft?.expiresAt).toBe(NOW + 30_000)

    // 这次调用没有执行：两个 recorder 都没被调，pi 拿到的是一条占位失败结果。
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe('本轮在等待审批，已结束')
  })

  it('answers CONFIRMATION_REQUIRED when no requester is wired: there is no waiting path left', async () => {
    const h = harness()
    const result = await toAgentTool(h.ctx.registry.values()[0], h.ctx).execute('call-3', ARGS)

    // 没有接缝就没有「等人」：记录 call → 验令牌 → 无令牌立刻失败。
    expect(h.callLog).toEqual(['call', 'result'])
    expect(h.transportHits).toEqual([])
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('CONFIRMATION_REQUIRED')
    // 给 pi 的 details 仍是适配器那一层的两个字段；等人没了，等待时长恒 0。
    expect(Object.keys(result.details as object).sort()).toEqual(['elapsedMs', 'waitMs'])
    expect((result.details as { waitMs: number }).waitMs).toBe(0)
  })

  it('runs, records and returns as before for a tool that needs no confirmation', async () => {
    const h = harness({ manifest: readManifest, binding: readBinding, approval: true })
    const result = await toAgentTool(h.ctx.registry.values()[0], h.ctx).execute('call-4', { room: '一号阀房' })

    expect(h.drafts).toEqual([])
    expect(h.callLog).toEqual(['call', 'result'])
    expect(h.transportHits).toEqual(['request'])
    expect(result.isError).toBeUndefined()
    expect(h.calls[0]?.toolCallId).toBe('call-4')
  })
})

describe('approvalRequesterFor', () => {
  const tool = (): { manifest: ToolManifest } => ({ manifest: guardedManifest })
  const requester = { request: async () => {} }

  it('suspends only while the call carries no approval token', () => {
    // 批准后的续做带着令牌重放同一次调用：此时**不能**再挂起，否则人批过也永远走不过去。
    expect(approvalRequesterFor(tool() as never, { tool: 'valve.close', args: {}, confirmationToken: 'tok' }, { approvalRequester: requester })).toBeUndefined()
    expect(approvalRequesterFor(tool() as never, { tool: 'valve.close', args: {} }, { approvalRequester: requester })).toBe(requester)
  })

  it('never suspends without a requester or without a required confirmation', () => {
    expect(approvalRequesterFor(tool() as never, { tool: 'valve.close', args: {} }, {})).toBeUndefined()
    expect(approvalRequesterFor({ manifest: readManifest } as never, { tool: 'valve.query', args: {} }, { approvalRequester: requester })).toBeUndefined()
  })

  it('derives the deadline from the manifest ttl, falling back to the runtime default', () => {
    expect(approvalExpiresAt(tool() as never, NOW)).toBe(NOW + 30_000)
    expect(approvalExpiresAt({ manifest: readManifest } as never, NOW)).toBe(NOW + 120_000)
  })
})
