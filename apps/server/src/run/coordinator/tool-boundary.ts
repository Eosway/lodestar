import type { AgentSliceModelToolCallFact, AgentSliceToolBoundary, AgentSliceToolResolution, ToolRegistry } from '@eosway/lodestar-runtime'
import type { ToolKind } from '@eosway/lodestar-spec'

import type { RuntimeStore } from '../../store/runtime/index.js'

/** 一个已建立 Operation 的模型工具调用：会话条目与后续配对都以它为锚。 */
export interface CreatedOperationRecord {
  readonly operationId: string
  readonly inputVersion: number
  readonly toolName: string
  readonly toolKind: ToolKind
  readonly arguments: Readonly<Record<string, unknown>>
}

export interface CoordinatorToolBoundaryOptions {
  readonly store: RuntimeStore
  readonly actorId: string
  readonly runId: string
  readonly registry: ToolRegistry
  readonly newId: (prefix: string) => string
  readonly clock: () => string
}

/**
 * W2b 的普通工具边界：只有注册表内、且不需要人工确认的工具才整批路由到 dispatch。
 * 需要确认的工具与未知工具路由 host（人工等待属 W3b，本阶段不执行）。
 *
 * 工具执行前 pi 会先调用 resolveBatch，因此 Operation 在这里建立；Driver 只在整轮结束时
 * 报告 assistant_message / tool_batch 事实，会话条目由协调器按事实顺序提交。
 */
export class CoordinatorToolBoundary implements AgentSliceToolBoundary {
  readonly records = new Map<string, CreatedOperationRecord>()
  readonly #options: CoordinatorToolBoundaryOptions

  constructor(options: CoordinatorToolBoundaryOptions) {
    this.#options = options
  }

  resolveBatch(calls: readonly AgentSliceModelToolCallFact[]): readonly AgentSliceToolResolution[] {
    return calls.map((call) => this.#resolve(call))
  }

  #resolve(call: AgentSliceModelToolCallFact): AgentSliceToolResolution {
    const { store, actorId, runId, registry, newId, clock } = this.#options
    const tool = registry.get(call.toolName)
    if (tool === undefined) return { route: 'host', reason: 'tool_not_found' }
    const manifest = tool.manifest
    if (manifest.confirmation?.required === true) return { route: 'host', reason: 'approval_required' }

    const operationId = newId('op')
    const { operation } = store.createOperation(actorId, {
      id: operationId,
      runId,
      toolName: manifest.name,
      toolKind: manifest.kind,
      riskLevel: manifest.riskLevel,
      status: 'ready',
      argsRaw: { ...call.arguments },
      createdAt: clock(),
    })
    this.records.set(call.toolCallId, {
      operationId: operation.id,
      inputVersion: operation.inputVersion,
      toolName: manifest.name,
      toolKind: manifest.kind,
      arguments: { ...call.arguments },
    })
    const request = {
      operationId: operation.id,
      inputVersion: operation.inputVersion,
      caller: 'agent_slice' as const,
      toolCallId: call.toolCallId,
    }
    return { route: 'dispatch', request }
  }
}
