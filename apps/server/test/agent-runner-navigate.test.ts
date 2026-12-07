import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it, vi } from 'vitest'

import type { RuntimeContext } from '@eosway/lodestar-runtime'

import { createAgentRunner } from '../src/agent-runner.js'
import type { RequestIdentity } from '../src/identity.js'

/**
 * 把 `createAgent` 换成一个在 `prompt()` 里调用 `ctx.navigate` 的桩。
 *
 * 真实的 `ui.navigate` 是 `runTool` 在执行工具时调用这个端口的；这里要钉的是**接线**：
 * 端口存在、接到事件流上、并且按 `runTool` 的时序落在 `tool.start` 与 `tool.end` 之间。
 * 工具语义本身由 `packages/lodestar-runtime/test/navigate-plane.test.ts` 覆盖。
 */
const captured = vi.hoisted(() => ({ ctx: undefined as RuntimeContext | undefined }))

vi.mock('@eosway/lodestar-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@eosway/lodestar-runtime')>()
  return {
    ...actual,
    createAgent: (options: { ctx: RuntimeContext }) => {
      captured.ctx = options.ctx
      return {
        subscribe: () => undefined,
        abort: () => undefined,
        prompt: async (): Promise<void> => {
          // 模拟「工具调用中」：runTool 在这里调端口，然后 pi 才发 tool_execution_end。
          captured.ctx?.navigate?.({ toolCallId: 'call-1', route: 'alarm-detail', query: { id: 'A1' } })
        },
      }
    },
  }
})

const { MemoryAuditSink, ToolRegistry } = await import('@eosway/lodestar-runtime')

const identity: RequestIdentity = { actor: { id: 'u1', name: 'alice', permissions: [] } }
const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>

function runner(): (runId: string, identity: RequestIdentity) => (input: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal) => Promise<void> {
  return createAgentRunner({
    registry: new ToolRegistry(),
    createTransport: () => ({ request: async () => ({ status: 200, data: {} }) }),
    audit: new MemoryAuditSink(),
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn: (() => undefined) as unknown as StreamFn,
    systemPrompt: '你是航标',
  })
}

describe('the navigation port reaches the event stream', () => {
  it('a navigation emitted during the run lands between run.start and run.end with its own seq', async () => {
    const events: SseEnvelope[] = []

    await runner()('run-1', identity)('打开报警详情', (envelope) => events.push(envelope), new AbortController().signal)

    expect(events.map((event) => event.type)).toEqual(['run.start', 'ui.navigate', 'run.end'])
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3])
    expect(events[1]?.payload).toEqual({ toolCallId: 'call-1', route: 'alarm-detail', query: { id: 'A1' } })
    // 事件属于同一条 run：seq 之外再钉一次 runId，免得面板把两条流拼在一起。
    expect(events.every((event) => event.runId === 'run-1')).toBe(true)
  })

  it('the context handed to the agent really has the port, so runTool can hand the payload over', async () => {
    await runner()('run-1', identity)('打开报警详情', () => undefined, new AbortController().signal)

    expect(typeof captured.ctx?.navigate).toBe('function')
  })
})
