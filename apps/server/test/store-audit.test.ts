import { describe, expect, it } from 'vitest'
import { runTool, ToolRegistry, type RuntimeContext, type Transport, type TransportRequest } from '@eosway/lodestar-runtime'
import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { RunStoreAuditSink } from '../src/store-audit.js'
import { MemoryRunStore } from '../src/store/index.js'

const run = {
  id: 'run-1',
  taskId: 'run-1',
  ownerId: 'u1',
  status: 'Running' as const,
  input: '查报警',
  createdAt: '2026-11-30T00:00:00.000Z',
}

describe('RunStoreAuditSink', () => {
  it('writes audit events into the tool invocation table', async () => {
    const store = new MemoryRunStore()
    await store.create(run)
    const sink = new RunStoreAuditSink(store)

    await sink.write({
      id: 'audit-1',
      at: '2026-11-30T00:00:01.000Z',
      actorId: 'u1',
      actorName: 'alice',
      taskId: 'run-1',
      tool: 'alarm.query',
      riskLevel: 'R0',
      ok: true,
      inputHash: 'abcd',
      elapsedMs: 12,
      stepIndex: 1,
      purpose: 'unknown',
    })

    expect(await store.toolInvocations('run-1')).toEqual([
      {
        id: 'audit-1',
        runId: 'run-1',
        taskId: 'run-1',
        stepIndex: 1,
        purpose: 'unknown',
        capset: undefined,
        capsetVersion: undefined,
        tool: 'alarm.query',
        argsHash: 'abcd',
        ok: true,
        code: undefined,
        actorId: 'u1',
        actorName: 'alice',
        riskLevel: 'R0',
        reason: undefined,
        httpStatus: undefined,
        elapsedMs: 12,
        createdAt: '2026-11-30T00:00:01.000Z',
      },
    ])
  })
})

const sampledManifest = {
  name: 'alarm.audited',
  version: '1.0.0',
  title: '带审计载荷的查询',
  description: '带审计载荷的查询。',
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
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

const sampledBinding: Binding = {
  tool: 'alarm.audited',
  request: { type: 'http', method: 'POST', path: '/api/audited', headers: { 'x-api-key': '$.apiKey' }, body: { payload: '$.payload' } },
}

describe('payloads persisted by RunStoreAuditSink', () => {
  it('the outbound token reaches neither the event nor the store, and input and output are persisted redacted', async () => {
    const calls: TransportRequest[] = []
    const transport: Transport = {
      async request(request) {
        calls.push(request)
        return { status: 200, data: { code: 0, data: { items: [{ status: 'closed' }] }, token: 'sk-live-response' } }
      },
    }

    const store = new MemoryRunStore()
    await store.create(run)
    const context: RuntimeContext = {
      registry: new ToolRegistry().register({ manifest: sampledManifest, binding: sampledBinding }),
      transport,
      audit: new RunStoreAuditSink(store),
      actor: { id: 'u1', name: 'alice', permissions: ['alarm:read'] },
      task: { id: 'run-1', status: 'Running', granularity: 'C1' },
      now: () => 1000,
    }

    await runTool(context, { tool: 'alarm.audited', args: { apiKey: 'sk-live-outbound', payload: { account: 'alice', access_token: 'sk-live-input' } } })

    // 出站确实带上了凭据：所以「库里搜不到」不是因为没发出去
    expect(calls[0]?.headers).toEqual({ 'x-api-key': 'sk-live-outbound' })
    // 出站 body 是映射后的真实形状（不是原始入参、也不是脱敏值）——
    // 脱敏只作用于审计载荷，出站请求照旧带原值，这条边界不能靠读代码相信。
    expect(calls[0]?.body).toEqual({ payload: { account: 'alice', access_token: 'sk-live-input' } })

    const rows = await store.toolInvocations('run-1')
    expect(rows).toHaveLength(1)
    const [row] = rows
    expect(row?.inputPayload).toEqual({ value: { apiKey: '***', payload: { account: 'alice', access_token: '***' } }, truncated: false })
    expect(row?.outputPayload).toEqual({ mode: 'full', value: { code: 0, data: { items: [{ status: 'closed' }] }, token: '***' }, truncated: false })

    const persisted = JSON.stringify(rows)
    for (const secret of ['sk-live-outbound', 'sk-live-input', 'sk-live-response']) {
      expect(persisted).not.toContain(secret)
    }
    // 哈希照落，且与入参一一对应
    expect(row?.argsHash).toMatch(/^[0-9a-f]{8}$/)
  })
})
