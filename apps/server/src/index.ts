/**
 * `@eosway/lodestar-server` 的公开面：**在你自己的进程里挂起 run API**。
 *
 * 这个包是 `private` 的、不发布 `d.ts`，仓内也没有第二个包依赖它；包根存在的唯一理由是
 * 「部署方想复用服务层，而不是运行 `main.ts`」。所以这里只导出那条路径需要的东西：
 *
 * 1. `createHttpServer` + `HttpOptions`：把 run/事件/能力面挂到一个 Fastify 实例上；
 *    其中 `createTask` 是**你插入自己的执行器**的接缝——`main.ts` 里的 `assembly/` 是参考实现，
 *    想换模型、换循环或换执行后端时，只需实现 `RunTask` 这一个函数签名；
 * 2. `RunHub` 及其选项/日志类型：HTTP 层驱动的对象，部署方可以自己造（例如换 store）；
 * 3. 两个 store 实现与 `RunStore` 契约：`SqliteRunStore` 是默认，`MemoryRunStore` 给测试与演示，
 *    第三方的存储实现照 `RunStore` 写；
 * 4. 身份解析器与 `IdentityError`：`HttpOptions.identity` 的两种现成实现，以及调用方需要
 *    区分的那一类错误（映射成 401 时要看 `code`）。
 *
 * **不导出**：环境变量解析（`env/*`）、进程退出、`bootstrap`、`main` 装配、capset 装载、
 * agent runner、模型工厂、终态判定纯函数。它们要么只在进程内部有意义（退出码、装配顺序），
 * 要么是 `assembly/` 的实现细节；需要的人应当从具体模块导入，而不是让包根承诺一个
 * 自己也不会维护的面。`apps/server/test/export-surface.test.ts` 钉住这份名单。
 *
 * 最小用法（`createHttpServer` 返回 Fastify 实例，不自建、也不吃外部实例）：
 *
 * ```ts
 * import { createDevIdentityResolver, createHttpServer, MemoryRunStore, RunHub } from '@eosway/lodestar-server'
 *
 * const hub = new RunHub({ store: new MemoryRunStore() })
 * const identity = createDevIdentityResolver({ id: 'u1', permissions: ['alarm:read'] })
 * const app = createHttpServer({
 *   hub,
 *   identity,
 *   createTask: () => async () => {}, // 你的执行器；见 assembly/ 的参考实现
 *   logger: false,
 * })
 * const address = await app.listen({ port: 0, host: '127.0.0.1' })
 * ```
 */

export type { CapabilitiesView, CapabilityTool, WithheldCapability } from './capabilities.js'
export { createHttpServer } from './http/index.js'
export type { CreateTaskOptions, HttpOptions } from './http/index.js'
export { createDevIdentityResolver, createHeaderIdentityResolver, IdentityError } from './identity.js'
export type { DevIdentityOptions, IdentityErrorCode, IdentityResolver, RequestIdentity } from './identity.js'
export { RunHub } from './run/index.js'
export type { RunHubLogger, RunHubOptions, RunTask } from './run/index.js'
export { MemoryRunStore, SqliteRunStore } from './store/index.js'
export type { RunRecord, RunStore } from './store/index.js'
