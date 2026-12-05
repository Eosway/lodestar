import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

/** 示例工具：等 capset 加载层落地后由 manifest 驱动，当前先硬编码。 */
export const demoTool = {
  manifest: {
    name: 'alarm.query',
    version: '1.0.0',
    title: '查询报警',
    description: '按泵站与状态查询报警记录，返回总数与明细。',
    domain: 'alarm',
    kind: 'business.query',
    granularity: 'C1',
    riskLevel: 'R0',
    executionPlane: 'backend',
    reversibility: 'reversible',
    permissions: ['alarm:read'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        station: { type: 'string', description: '泵站名称，例如「一号泵站」' },
        state: { type: 'string', enum: ['unprocessed', 'processed'], description: '报警状态' },
      },
      required: ['station'],
    },
    outputSchema: { type: 'object' },
    timeoutMs: 10000,
    retry: { maxAttempts: 0 },
    audit: { logInput: true },
  } as unknown as ToolManifest,
  binding: {
    tool: 'alarm.query',
    request: {
      type: 'http',
      method: 'GET',
      path: '/api/alert/data/list',
      query: { station: '$.station', state: '$.state' },
    },
  } as Binding,
}
