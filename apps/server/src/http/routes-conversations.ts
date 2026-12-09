import { randomUUID } from 'node:crypto'

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import type { ConversationRecord } from '../store/index.js'
import { requireIdentity } from './guard.js'
import type { HttpOptions } from './contracts.js'
import { MAX_CONVERSATION_TITLE, boundedInt, readConversationTitle } from './parse.js'

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
/** `afterSeq` 的上界：`seq` 是 SQLite 的 INTEGER，越界值直接判非法而不是回空页。 */
const MAX_SEQ = 2_147_483_647

/**
 * 会话面：创建、列表、详情、消息。
 *
 * 读取的三条都按 actor 限定，且**都不返回 `routes`**——页面清单是每轮提交的运行期选项，
 * 不进会话（存下来就等于让会话绑死某个前端版本）。
 *
 * 创建只接受 `title`：会话归属一律取自 identity，body 里没有任何 actor 字段的读取点，
 * 客户端也就没有伪造归属的入口。id 与缺省标题由服务端铸。
 */
export function registerConversationRoutes(app: FastifyInstance, options: HttpOptions): void {
  app.post('/conversations', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const body = request.body as { title?: unknown } | undefined
    const title = readConversationTitle(body?.title)
    if (title === null) {
      return reply.code(400).send({
        error: 'invalid_title',
        message: `body.title 必须是 1-${MAX_CONVERSATION_TITLE} 字符的非空字符串`,
      })
    }

    const now = new Date()
    const conversation: ConversationRecord = {
      id: randomUUID(),
      // 归属只来自 identity：body 里若带了 actorId 之类的字段，这里根本没有读它的地方。
      actorId: identity.actor.id,
      title: title ?? defaultTitle(now),
      createdAt: now.toISOString(),
    }
    await options.hub.store.createConversation(conversation)

    return reply.code(201).send({ conversationId: conversation.id, title: conversation.title, createdAt: conversation.createdAt })
  })

  app.get('/conversations', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const query = request.query as { limit?: string; includeArchived?: string }
    const limit = query.limit === undefined ? DEFAULT_LIMIT : boundedInt(query.limit, 1, MAX_LIMIT)
    if (limit === undefined) return reply.code(400).send({ error: 'invalid_limit', message: 'limit 必须是 1-200 的整数' })
    if (query.includeArchived !== undefined && query.includeArchived !== 'true' && query.includeArchived !== 'false') {
      return reply.code(400).send({ error: 'invalid_include_archived', message: 'includeArchived 只能是 true 或 false' })
    }

    // 归属过滤发生在查询里（`actorId`），不是取回后再筛：后者会让别人的会话占满 limit 窗口。
    const items = await options.hub.store.listConversations({
      actorId: identity.actor.id,
      limit,
      includeArchived: query.includeArchived === 'true',
    })
    return { items }
  })

  app.get('/conversations/:conversationId', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const conversation = await requireOwnedConversation(options, identity.actor.id, request, reply)
    if (!conversation) return

    return { conversation }
  })

  app.get('/conversations/:conversationId/messages', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const conversation = await requireOwnedConversation(options, identity.actor.id, request, reply)
    if (!conversation) return

    const query = request.query as { afterSeq?: string; limit?: string }
    const afterSeq = query.afterSeq === undefined ? 0 : boundedInt(query.afterSeq, 0, MAX_SEQ)
    if (afterSeq === undefined) return reply.code(400).send({ error: 'invalid_after_seq', message: 'afterSeq 必须是 0 以上的整数' })

    const limit = query.limit === undefined ? DEFAULT_LIMIT : boundedInt(query.limit, 1, MAX_LIMIT)
    if (limit === undefined) return reply.code(400).send({ error: 'invalid_limit', message: 'limit 必须是 1-200 的整数' })

    const items = await options.hub.store.conversationMessages(conversation.id, afterSeq, limit)
    return { items }
  })
}

/**
 * 缺省标题：「新会话」+ 服务端本地时间（分钟级）。
 *
 * 用本地时间而不是 UTC：标题是给人看的，同一台机器上的运维看到的时间应当与日志一致；
 * 取到分钟为止，免得列表里全是带毫秒的噪声。
 */
function defaultTitle(at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `新会话 ${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/**
 * 取本人的会话；不存在与不是本人的一律 404 `conversation_not_found`。
 *
 * 两种原因共用同一个码：区分它们就等于告诉调用方「这个 id 存在，只是不归你」，
 * 而会话 id 不该能被这样探测。与 `requireOwnedRun` 同一口径。
 */
async function requireOwnedConversation(
  options: HttpOptions,
  actorId: string,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<ConversationRecord | undefined> {
  const { conversationId } = request.params as { conversationId: string }
  const conversation = await options.hub.store.getConversation(conversationId)
  if (conversation === undefined || conversation.actorId !== actorId) {
    void reply.code(404).send({ error: 'conversation_not_found' })
    return undefined
  }
  return conversation
}
