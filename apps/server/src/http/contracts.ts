import type { FastifyBaseLogger } from 'fastify'
import type { RouteHint } from '@eosway/lodestar-spec'

import type { CapabilitiesView } from '../capabilities.js'
import type { IdentityResolver, RequestIdentity } from '../identity.js'
import type { RunHub, RunTask } from '../run/index.js'

/** 每次提交可以带上的运行期选项。与 `RunStartOptions` 分开：这些是「这次提交怎么说」，不是任务的存储字段。 */
export interface CreateTaskOptions {
  /** 客户端声明的可跳转页面；缺省表示不注入提示、也不做白名单校验。 */
  readonly routes?: readonly RouteHint[]
  /** 这一轮所属的会话；缺省即独立提交。只用于事件与历史记账，**不进 prompt**。 */
  readonly conversationId?: string
  /** 这一轮由哪条待批调用触发（人拍了板）；有它时 runner 先把那次调用跑完再继续。 */
  readonly triggerItemId?: string
}

/**
 * 装配面的形状。只放类型：这个文件被 `index.ts` 与三个路由文件同时引用，
 * 定义留在 `index.ts` 会形成 `index ↔ routes` 的类型循环（装配文件当了契约宿主）。
 */
export interface HttpOptions {
  readonly hub: RunHub
  readonly identity: IdentityResolver
  readonly createTask: (runId: string, identity: RequestIdentity, options?: CreateTaskOptions) => RunTask
  readonly heartbeatMs?: number
  /** run 墙钟上限；缺省不限制。 */
  readonly runTimeoutMs?: number
  /** 一轮上下文的上限（字节）；与 runner 组装用的是同一个数，缺省取 runtime 的缺省预算。 */
  readonly contextMaxBytes?: number
  readonly logger?: boolean | FastifyBaseLogger
  /** 能力面：`GET /capabilities` 原样回出去，让运维看得出哪些工具被开关扣下了。 */
  readonly capabilities?: CapabilitiesView
}
