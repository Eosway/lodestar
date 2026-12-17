import type { AgentSliceModelToolCallFact, AgentSliceToolBoundary, AgentSliceToolResolution, RegisteredTool, ToolRegistry } from '@eosway/lodestar-runtime'
import { confirmationArgsDigest } from '@eosway/lodestar-runtime'
import type { ToolKind } from '@eosway/lodestar-spec'

import { deriveSecretFieldPaths, type CreateOperationInput, type RuntimeStore } from '../../store/runtime/index.js'

/** 一个已建立 Operation 的模型工具调用：会话条目与后续配对都以它为锚。 */
export interface CreatedOperationRecord {
  readonly operationId: string
  readonly inputVersion: number
  readonly toolName: string
  readonly toolKind: ToolKind
  readonly arguments: Readonly<Record<string, unknown>>
}

export interface PlannedWaitableCall {
  readonly call: AgentSliceModelToolCallFact
  readonly manifest: RegisteredTool['manifest']
  readonly missing: readonly string[]
  readonly requiresApproval: boolean
}

export type CoordinatorHostPlan =
  { readonly kind: 'wait'; readonly calls: readonly PlannedWaitableCall[] } | { readonly kind: 'unresolvable'; readonly reason: string }

export interface CoordinatorToolBoundaryOptions {
  readonly store: RuntimeStore
  readonly actorId: string
  readonly runId: string
  readonly registry: ToolRegistry
  readonly newId: (prefix: string) => string
  readonly clock: () => string
}

type PlannedToolCall =
  | { readonly route: 'unresolvable'; readonly reason: string }
  | {
      readonly route: 'wait'
      readonly planned: PlannedWaitableCall
    }
  | {
      readonly route: 'dispatch'
      readonly call: AgentSliceModelToolCallFact
      readonly manifest: RegisteredTool['manifest']
    }

/**
 * W3b 工具边界：全自动可立即执行批次仍在 pi 工具循环内逐项分发；缺参/需确认批次整批交还协调器，
 * 由协调器在同一事务建立 Operation 与会话条目，再进入等待或恢复路径。
 */
export class CoordinatorToolBoundary implements AgentSliceToolBoundary {
  readonly records = new Map<string, CreatedOperationRecord>()
  #hostPlan: CoordinatorHostPlan | undefined
  readonly #options: CoordinatorToolBoundaryOptions

  constructor(options: CoordinatorToolBoundaryOptions) {
    this.#options = options
  }

  get hostPlan(): CoordinatorHostPlan | undefined {
    return this.#hostPlan
  }

  resolveBatch(calls: readonly AgentSliceModelToolCallFact[]): readonly AgentSliceToolResolution[] {
    const { store, actorId, runId, registry, newId, clock } = this.#options
    this.#hostPlan = undefined
    const planned: PlannedToolCall[] = calls.map((call) => {
      const tool = registry.get(call.toolName)
      if (tool === undefined) return { route: 'unresolvable', reason: 'tool_not_found' }
      const check = tool.validateInput?.(call.arguments) ?? { ok: true as const }
      if (!check.ok) {
        const missing = check.missing ?? []
        if (missing.length === 0) return { route: 'unresolvable', reason: 'invalid_arguments' }
        return {
          route: 'wait',
          planned: { call, manifest: tool.manifest, missing: [...missing], requiresApproval: tool.manifest.confirmation?.required === true },
        }
      }
      if (tool.manifest.confirmation?.required === true) {
        return { route: 'wait', planned: { call, manifest: tool.manifest, missing: [], requiresApproval: true } }
      }
      return { route: 'dispatch', call, manifest: tool.manifest }
    })
    // 未注册工具或结构错误：整批交还宿主，由协调器显式失败，不建立任何 Operation。
    if (planned.some((entry) => entry.route === 'unresolvable')) {
      const first = planned.find((entry) => entry.route === 'unresolvable')
      const reason = first !== undefined && first.route === 'unresolvable' ? first.reason : 'unresolvable_batch'
      this.#hostPlan = { kind: 'unresolvable', reason }
      return planned.map(() => ({ route: 'host' as const, reason }))
    }
    // 任一调用需要等待（缺参或人工审批）：整批交还协调器，等待期间不执行任何调用。
    if (planned.some((entry) => entry.route === 'wait')) {
      const waitCalls: PlannedWaitableCall[] = planned.map((entry, index) =>
        entry.route === 'wait'
          ? entry.planned
          : entry.route === 'dispatch'
            ? { call: entry.call, manifest: entry.manifest, missing: [], requiresApproval: entry.manifest.confirmation?.required === true }
            : (() => {
                throw new Error(`unexpected unresolvable call at ${index}`)
              })()
      )
      this.#hostPlan = { kind: 'wait', calls: waitCalls }
      return planned.map(() => ({ route: 'host' as const, reason: 'wait_required' }))
    }
    // 全部可立即执行：单事务创建 Operation，再交给 pi 工具循环执行。
    const operationInputs: CreateOperationInput[] = []
    const dispatchEntries: Array<{ readonly call: AgentSliceModelToolCallFact; readonly manifest: RegisteredTool['manifest'] }> = []
    for (const entry of planned) {
      if (entry.route !== 'dispatch') continue
      const { call, manifest } = entry
      const secretPaths = deriveSecretFieldPaths(manifest.inputSchema)
      operationInputs.push({
        id: newId('op'),
        runId,
        toolName: manifest.name,
        toolKind: manifest.kind,
        ...(manifest.riskLevel === undefined ? {} : { riskLevel: manifest.riskLevel }),
        status: 'ready',
        argsRaw: { ...call.arguments },
        ...(secretPaths.length === 0 ? {} : { secretFieldPaths: secretPaths }),
        ...(manifest.confirmation?.required === true ? { argsDigest: confirmationArgsDigest(call.arguments) } : {}),
        createdAt: clock(),
      })
      dispatchEntries.push({ call, manifest })
    }
    const applied = store.applyToolBatch(actorId, runId, { operations: operationInputs })
    const pending: CreatedOperationRecord[] = applied.operations.map((operation, index) => {
      const entry = dispatchEntries[index]!
      return {
        operationId: operation.id,
        inputVersion: operation.inputVersion,
        toolName: entry.manifest.name,
        toolKind: entry.manifest.kind,
        arguments: { ...entry.call.arguments },
      }
    })
    for (let index = 0; index < dispatchEntries.length; index += 1) {
      this.records.set(dispatchEntries[index]!.call.toolCallId, pending[index]!)
    }
    return dispatchEntries.map((entry, index) => ({
      route: 'dispatch' as const,
      request: {
        operationId: pending[index]!.operationId,
        inputVersion: pending[index]!.inputVersion,
        caller: 'agent_slice' as const,
        toolCallId: entry.call.toolCallId,
      },
    }))
  }
}
