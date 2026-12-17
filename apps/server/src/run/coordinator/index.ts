/**
 * W2b：RunCoordinator 最小骨架与普通工具执行路径。
 *
 * 仅由 assembly 协调器工厂与定向测试引用；不加入包根导出面。
 */
export {
  createRunCoordinator,
  type CoordinatorBudgets,
  type CoordinatorInput,
  type CoordinatorRunTrace,
  type ResumeRunOptions,
  type RunCoordinator,
  type RunCoordinatorOptions,
  type SubmittedRun,
} from './run-coordinator.js'
export {
  createRuntimeOperationDispatcher,
  createStepBudget,
  isWriteManifest,
  RuntimeOperationDispatcher,
  type OperationDispatchObservation,
  type RuntimeOperationDispatcherOptions,
} from './operation-dispatcher.js'
export { CoordinatorToolBoundary, type CoordinatorToolBoundaryOptions, type CreatedOperationRecord } from './tool-boundary.js'
