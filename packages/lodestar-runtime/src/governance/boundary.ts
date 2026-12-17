import type { AgentSliceModelToolCallFact, AgentSliceToolBoundary, AgentSliceToolResolution, OperationDispatchRequest } from '../driver/agent-slice.js'

/**
 * D.1 治理边界：每个模型调用只能绑定到本 run、当前批次已建立的 Operation
 * （operationId + inputVersion），绝不以工具名/同参/步号获取资格。含人工边界的批次全部交宿主。
 */

export type GovernanceBatchCallBinding =
  | {
      readonly toolCallId: string
      readonly toolName: string
      readonly disposition: 'dispatch'
      readonly operationId: string
      readonly inputVersion: number
      readonly runId: string
    }
  | {
      readonly toolCallId: string
      readonly toolName: string
      readonly disposition: 'host'
      readonly hostReason: string
    }

export interface GovernedToolBoundaryOptions {
  readonly runId: string
  /**
   * 宿主分发器实现：为本次模型批次建立/绑定 Operation（人工边界返回 host，不建执行资格）。
   * 返回数组必须与 calls 等长且顺序一致；运行时逐项校验 runId/操作双键/工具名，不信信任意字段。
   */
  bindBatch(calls: readonly AgentSliceModelToolCallFact[]): Promise<readonly GovernanceBatchCallBinding[]> | readonly GovernanceBatchCallBinding[]
  /** 必须交宿主的调用（如工具声明 confirmation / 人工输入边界）；命中则整批 host。 */
  requiresHost?(call: AgentSliceModelToolCallFact): boolean
}

export type GovernanceBoundaryErrorCode =
  | 'invalid_run_id'
  | 'binding_count_mismatch'
  | 'duplicate_tool_call_id'
  | 'binding_call_mismatch'
  | 'tool_not_in_loadout'
  | 'invalid_operation_id'
  | 'invalid_input_version'
  | 'operation_run_mismatch'
  | 'duplicate_operation_binding'
  | 'missing_host_reason'

export class GovernanceBoundaryError extends Error {
  readonly code: GovernanceBoundaryErrorCode

  constructor(code: GovernanceBoundaryErrorCode, message: string) {
    super(message)
    this.name = 'GovernanceBoundaryError'
    this.code = code
  }
}

const OPERATION_ID_RE = /^op_[A-Za-z0-9_-]+$/
const MAX_ID_LENGTH = 128

function dispatchRequest(binding: Extract<GovernanceBatchCallBinding, { disposition: 'dispatch' }>): OperationDispatchRequest {
  return {
    operationId: binding.operationId,
    inputVersion: binding.inputVersion,
    caller: 'agent_slice',
    ...(binding.toolCallId.length === 0 ? {} : { toolCallId: binding.toolCallId }),
  }
}

export function createGovernedToolBoundary(options: GovernedToolBoundaryOptions): AgentSliceToolBoundary {
  if (typeof options.runId !== 'string' || options.runId.length === 0) {
    throw new GovernanceBoundaryError('invalid_run_id', 'governed boundary requires a logical runId')
  }
  let loadout: ReadonlySet<string> | undefined

  return {
    bindLoadout(toolNames) {
      loadout = new Set(toolNames)
    },
    async resolveBatch(calls): Promise<readonly AgentSliceToolResolution[]> {
      const callIds = new Set<string>()
      for (const call of calls) {
        if (callIds.has(call.toolCallId)) {
          throw new GovernanceBoundaryError('duplicate_tool_call_id', `duplicate tool call id: ${call.toolCallId}`)
        }
        callIds.add(call.toolCallId)
        if (loadout !== undefined && !loadout.has(call.toolName)) {
          throw new GovernanceBoundaryError('tool_not_in_loadout', `tool is not in the bound loadout: ${call.toolName}`)
        }
      }

      const bindings = await options.bindBatch(calls)
      if (!Array.isArray(bindings) || bindings.length !== calls.length) {
        throw new GovernanceBoundaryError('binding_count_mismatch', 'bindBatch must return one binding per call, in order')
      }

      const hostReasons = new Map<number, string>()
      const resolved = new Array<AgentSliceToolResolution | undefined>(calls.length)
      const usedOperations = new Set<string>()

      for (let index = 0; index < calls.length; index += 1) {
        const call = calls[index] as AgentSliceModelToolCallFact
        const binding = bindings[index] as GovernanceBatchCallBinding
        if (binding.toolCallId !== call.toolCallId || binding.toolName !== call.toolName) {
          throw new GovernanceBoundaryError('binding_call_mismatch', `binding at index ${index} does not match the model call`)
        }
        if (loadout !== undefined && !loadout.has(binding.toolName)) {
          throw new GovernanceBoundaryError('tool_not_in_loadout', `binding tool is not in the bound loadout: ${binding.toolName}`)
        }

        if (options.requiresHost?.(call) === true) {
          hostReasons.set(index, 'host_boundary_required')
          continue
        }
        if (binding.disposition === 'host') {
          if (typeof binding.hostReason !== 'string' || binding.hostReason.length === 0) {
            throw new GovernanceBoundaryError('missing_host_reason', `host binding requires a reason at index ${index}`)
          }
          hostReasons.set(index, binding.hostReason)
          continue
        }
        if (binding.disposition !== 'dispatch') {
          throw new GovernanceBoundaryError('binding_call_mismatch', `unknown binding disposition at index ${index}`)
        }
        if (typeof binding.operationId !== 'string' || binding.operationId.length > MAX_ID_LENGTH || !OPERATION_ID_RE.test(binding.operationId)) {
          throw new GovernanceBoundaryError('invalid_operation_id', `invalid operationId at index ${index}`)
        }
        if (!Number.isSafeInteger(binding.inputVersion) || binding.inputVersion < 1) {
          throw new GovernanceBoundaryError('invalid_input_version', `invalid inputVersion at index ${index}`)
        }
        if (binding.runId !== options.runId) {
          throw new GovernanceBoundaryError('operation_run_mismatch', `operation does not belong to this run at index ${index}`)
        }
        if (usedOperations.has(binding.operationId)) {
          throw new GovernanceBoundaryError('duplicate_operation_binding', `operation bound more than once: ${binding.operationId}`)
        }
        usedOperations.add(binding.operationId)
        resolved[index] = { route: 'dispatch', request: dispatchRequest(binding) }
      }

      if (hostReasons.size > 0) {
        return calls.map((_, index) => ({
          route: 'host',
          reason: hostReasons.get(index) ?? 'batch_host_required',
        }))
      }
      return resolved as AgentSliceToolResolution[]
    },
  }
}
