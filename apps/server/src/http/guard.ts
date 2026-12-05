/**
 * HTTP 层的两道闸门：先验身份，再验归属。
 *
 * ## 归属判据一共有五处，分布规则是「经 hub 的由 hub 判、直读 store 的由 guard 或 WHERE 判」
 *
 * 1. `http/guard.ts` 的 `requireOwnedRun` + `ownsRun`：路由自己直读 `hub.store.get` 的（run 详情、
 *    事件历史、审计分页、SSE 开头那次读）走这里。
 * 2. `run/hub.ts:197`（`cancel`）：判据与它授权的动作同处——判完立刻要用 `state.controller`
 *    （只存在于 hub 的内存态）去中止，两者分居两个文件就得把那个对象交出去。
 *    注意：**不是**「run 只活在内存里、库里还没有」——`start` 先 `store.create`（`run/hub.ts:84`）
 *    再 `#runs.set`（`:110`），而 `cancel` 自己第一行就是 `store.get`，那个状态从未出现；
 *    也**不是** TOCTOU——`ownerId` 建后不可变（`run/hub.ts:87`），全仓没有删除 run 行的路径。
 * 3. `run/confirmations.ts:161`（`decideConfirmation`）：归属按**确认记录**判（先按 id 查记录、
 *    再比 owner），与 run 归属是两件事，所以错误码是 `confirmation_not_found`。
 * 4. `run/events.ts:92`（`subscribe`）：同理——订阅接着就要读 `state.events` 回放内存缓冲，
 *    判据与那个动作同处。
 * 5. `store/sqlite/store.ts:158/193`：列表与按键查询在 SQL 的 `WHERE owner_id = ?` 里过滤，
 *    判据在语句里，不在这里。
 *
 * 一句话：**判据与它授权的动作同处**。跨过 hub 去判，会把 hub 的内存状态当成不存在；
 * 在 hub 里判 HTTP 的东西，会让 hub 学会路由的知识。这条线不是「谁调用得少」。
 */

import type { IncomingMessage } from 'node:http'

import type { FastifyReply } from 'fastify'

import { IdentityError, type IdentityResolver, type RequestIdentity } from '../identity.js'
import type { RunHub } from '../run/index.js'
import type { RunRecord } from '../store/index.js'

/**
 * 身份闸门：401 的顺序是「身份 → 凭证 → 权限」，四个错误码由 `IdentityError.code` 决定。
 * 解析器不在每一处重写这套顺序，是这个文件存在的理由。
 */
export function requireIdentity(identity: IdentityResolver, request: IncomingMessage, reply: FastifyReply): RequestIdentity | undefined {
  try {
    return identity.resolve(request)
  } catch (error) {
    if (!(error instanceof IdentityError)) throw error

    reply.code(401).header('www-authenticate', 'Lodestar').send({ error: error.code, message: error.message })
    return undefined
  }
}

/**
 * 归属判据：真/假只回答「这条 run 是不是这个身份的」。
 *
 * 不在这里理解归档：归档之后每条路由给出的答案不一样（详情 200 带 `archived: true`、
 * 事件流 404 `run_archived`、审计照旧返回），那是路由的知识，塞进守卫它就不再是守卫。
 */
export function ownsRun(run: RunRecord | undefined, identity: RequestIdentity): run is RunRecord {
  return run !== undefined && run.ownerId === identity.actor.id
}

/**
 * 读出 run 并确认归属；不是自己的（或不存在）一律 404 `run_not_found`——
 * 刻意不让调用方区分「不存在」与「不是你的」，否则这个端点就成了存在性探针。
 */
export async function requireOwnedRun(hub: RunHub, identity: RequestIdentity, runId: string, reply: FastifyReply): Promise<RunRecord | undefined> {
  const run = await hub.store.get(runId)
  if (!ownsRun(run, identity)) {
    reply.code(404).send({ error: 'run_not_found' })
    return undefined
  }

  return run
}
