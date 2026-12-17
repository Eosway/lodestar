import type { AgentSliceModelToolCallFact, AgentSliceToolBoundary, AgentSliceToolResolution, RegisteredTool, ToolRegistry } from '@eosway/lodestar-runtime'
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

type PlannedToolCall =
  | { readonly route: 'host'; readonly reason: string }
  | {
      readonly route: 'dispatch'
      readonly call: AgentSliceModelToolCallFact
      readonly manifest: RegisteredTool['manifest']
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
    const { store, actorId, runId, registry, newId, clock } = this.#options
    // 第一阶段纯分类：任一调用需要宿主（未知/需确认）则整批交还宿主，不建立任何 Operation。
    const planned: PlannedToolCall[] = calls.map((call) => {
      const tool = registry.get(call.toolName)
      if (tool === undefined) return { route: 'host', reason: 'tool_not_found' }
      if (tool.manifest.confirmation?.required === true) return { route: 'host', reason: 'approval_required' }
      return { route: 'dispatch', call, manifest: tool.manifest }
    })
    if (planned.some((entry) => entry.route === 'host')) {
      return planned.map((entry) => ({
        route: 'host' as const,
        reason: entry.route === 'host' ? entry.reason : 'batch_host_required',
      }))
    }
    // 第二阶段：全部调用都可自动路由，才按顺序建立 Operation。
    // 存储没有批量事务 API，创建中途失败时已建立的行仍留在库中（不返回部分批、不填充 records）。
    const pending: Array<{ readonly call: AgentSliceModelToolCallFact; readonly record: CreatedOperationRecord }> = []
    for (const entry of planned) {
      if (entry.route !== 'dispatch') continue
      const { call, manifest } = entry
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
      pending.push({
        call,
        record: {
          operationId: operation.id,
          inputVersion: operation.inputVersion,
          toolName: manifest.name,
          toolKind: manifest.kind,
          arguments: { ...call.arguments },
        },
      })
    }
    for (const item of pending) this.records.set(item.call.toolCallId, item.record)
    return pending.map((item) => ({
      route: 'dispatch' as const,
      request: {
        operationId: item.record.operationId,
        inputVersion: item.record.inputVersion,
        caller: 'agent_slice' as const,
        toolCallId: item.call.toolCallId,
      },
    }))
  }
}
