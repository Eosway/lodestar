/**
 * `@eosway/lodestar-server` 的公开面：在自有进程里挂起 v0.4 运行时 API。
 *
 * W5c 起只有一条默认路径：RuntimeStore + RunCoordinator + WaitService + N1–N9 HTTP。
 * 不再导出 RunHub / MemoryRunStore / SqliteRunStore / 旧 createHttpServer：旧路径已退场。
 *
 * 最小用法（`createRuntimeHttpServer` 返回 Fastify 实例，不自建、也不吃外部实例）：
 *
 * ```ts
 * import { createDevIdentityResolver, createRuntimeHttpServer, openRuntimeStore } from '@eosway/lodestar-server'
 *
 * const store = openRuntimeStore('./lodestar.db')
 * // 通过 compose 或自建 coordinator / waits 后装配 N1–N9；生产入口是 main.ts/bootstrap。
 * ```
 */

export type { CapabilitiesView, CapabilityTool, WithheldCapability } from './capabilities.js'
export type { ComposeInput, Composed, CoordinatorRuntimeOverrides, LoadedCapset } from './assembly/compose.js'
export { compose } from './assembly/compose.js'
export type { ServerLogger } from './logging.js'
export { createRuntimeHttpServer } from './http/runtime-routes.js'
export type { RuntimeHttpOptions } from './http/runtime-routes.js'
export { createDevIdentityResolver, createHeaderIdentityResolver, IdentityError } from './identity.js'
export type { DevIdentityOptions, IdentityErrorCode, IdentityResolver, RequestIdentity } from './identity.js'
export { DeltaBus } from './run/delta-bus.js'
export { WaitService, WaitServiceError } from './run/waits/index.js'
export type { WaitServiceOptions, WaitWireErrorCode } from './run/waits/index.js'
export { openRuntimeStore } from './store/runtime/index.js'
export type { OpenRuntimeStoreOptions, RuntimeStore } from './store/runtime/index.js'
export type { CoordinatorBudgets, RunCoordinator, RunCoordinatorOptions } from './run/coordinator/index.js'
