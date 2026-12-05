import type { FastifyBaseLogger } from 'fastify'

import type { CapabilitiesView } from '../capabilities.js'
import type { IdentityResolver, RequestIdentity } from '../identity.js'
import type { RunHub, RunTask } from '../run/index.js'

/**
 * 装配面的形状。只放类型：这个文件被 `index.ts` 与三个路由文件同时引用，
 * 定义留在 `index.ts` 会形成 `index ↔ routes` 的类型循环（装配文件当了契约宿主）。
 */
export interface HttpOptions {
  readonly hub: RunHub
  readonly identity: IdentityResolver
  readonly createTask: (runId: string, identity: RequestIdentity) => RunTask
  readonly heartbeatMs?: number
  /** run 墙钟上限；缺省不限制。 */
  readonly runTimeoutMs?: number
  readonly logger?: boolean | FastifyBaseLogger
  /** 能力面：`GET /capabilities` 原样回出去，让运维看得出哪些工具被开关扣下了。 */
  readonly capabilities?: CapabilitiesView
}
