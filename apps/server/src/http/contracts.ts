import type { FastifyBaseLogger } from 'fastify'
import type { ConfirmationCard, RouteHint } from '@eosway/lodestar-spec'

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
 * 入参校验结果：与 runtime 的 `InputCheck` 结构相同，但**不 import runtime**。
 *
 * HTTP 层只需要「过没过 + 错在哪 + 缺了什么」，把它绑到 runtime 的类型上会让路由文件
 * 反过来依赖内核实现；结构相同就够了，typecheck 会在两边漂开时红。
 */
export type FormArgumentCheck = { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[]; readonly missing?: readonly string[] }

/**
 * 路由要问注册表的全部事情：这个工具在不在、它要什么权限、它的入参怎么校验、审批卡长什么样。
 *
 * 只读视图，`compose.ts` 用 `ToolRegistry` 接上；路由因此不需要认识 `RuntimeContext`。
 */
export interface FormToolView {
  /**
   * 工具声明的权限（`manifest.permissions` 原样）。表单端点在入参校验之前用它做授权预检：
   * 缺权限的人不该靠「入参合不合法」的 400 差异探到 schema，也不该写出一张待批调用。
   */
  readonly permissions: readonly string[]
  readonly validateInput?: (value: unknown) => FormArgumentCheck
  readonly confirmation?: {
    readonly required?: boolean
    readonly ttlSeconds?: number
    readonly summaryTemplate?: string
    readonly card?: ConfirmationCard
  }
}

export interface FormToolCatalog {
  get(name: string): FormToolView | undefined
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
  /**
   * 注册表的只读视图：表单提交端点靠它判「有没有这个工具」并按资产校验入参。
   *
   * 不给就一律 404 tool_not_found：端点不能在没有注册表时假装工具存在——
   * 那会把「资产没装好」变成一条能提交、却永远批不下来的待批调用。
   */
  readonly tools?: FormToolCatalog
  /**
   * 待批调用的默认过期时长（毫秒）：资产没写 ttlSeconds 时用它。
   *
   * 与审批侧同源（APPROVAL_LIMITS.ttlMs），否则「表单提交的卡」与「机器发起的卡」
   * 会按两个不同的时限过期，面板上无法解释。
   */
  readonly approvalTtlMs?: number
}
