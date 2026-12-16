import { createHash, randomUUID } from 'node:crypto'

import { TERMINAL_STATUSES, newItemId, type Item } from '@eosway/lodestar-spec'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { APPROVAL_LIMITS } from '../env/enum.js'
import { BASE_SYSTEM_PROMPT } from '../prompt.js'
import { defaultConversationTitle } from '../run/hub.js'
import { renderSummary } from '../run/summary-template.js'
import type { ConversationRecord, FormCallResult, RunStore } from '../store/index.js'
import { requireIdentity } from './guard.js'
import type { HttpOptions } from './contracts.js'
import { MAX_CONVERSATION_TITLE, boundedInt, readConversationTitle, readIdempotencyKey } from './parse.js'
import { conversationBusy } from './routes-runs.js'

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
      title: title ?? defaultConversationTitle(now),
      createdAt: now.toISOString(),
    }
    // 会话与它的首条 `system`（`seq=0`）同一事务：只有会话没有 system，这个会话就永远缺
    // 第一条源序，`/items` 的第一个字节也就不是它该有的那个（`06` §2.5 不变式 1）。
    await options.hub.store.createConversationWithSystem(conversation, {
      conversationId: conversation.id,
      runId: null,
      type: 'system',
      payload: { content: BASE_SYSTEM_PROMPT },
    })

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
    const conversations = await options.hub.store.listConversations({
      actorId: identity.actor.id,
      limit,
      includeArchived: query.includeArchived === 'true',
    })

    // 两个派生字段一次聚合拿到（`GROUP BY`，不是逐行回查）：列表最多 200 行，
    // 每行一次查询就是 200 次往返，而这个端点会被面板反复轮询。
    const activity = await options.hub.store.conversationActivity(conversations.map((conversation) => conversation.id))

    return {
      items: conversations.map((conversation) => {
        const stats = activity.get(conversation.id)
        return {
          ...conversation,
          // 0 也要在：缺键与「真的没有待批」在客户端是两种状态（前者是版本不匹配）。
          pendingApprovalCount: stats?.pendingApprovalCount ?? 0,
          // 没有条目时回落到会话自己的创建时间：列表永远要有一个「最近活动」可排序。
          updatedAt: new Date(stats?.lastItemAt ?? Date.parse(conversation.createdAt)).toISOString(),
        }
      }),
    }
  })

  app.get('/conversations/:conversationId', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const conversation = await requireOwnedConversation(options, identity.actor.id, request, reply)
    if (!conversation) return

    // 0 也要在：字段缺失与「真的没有待审批」在客户端是两种完全不同的状态（前者是版本不匹配）。
    const pending = Math.max(0, Math.trunc(await options.hub.store.pendingApprovalCount(conversation.id)))
    // 有没有正在跑的一轮：面板靠它决定「切回这个会话时要不要 attach 续订阅」。
    // 只查 run，不看待批——挂起等审批的那一轮**已经收口**（completed），不是 active。
    const active = await options.hub.store.findActiveRunByConversation(conversation.id)

    return {
      conversation: {
        ...conversation,
        pendingApprovalCount: pending,
        // 没有在跑的 run 时**该键缺席**（与 `archivedAt` 同一约定）：写 `undefined`/`null`
        // 在 JSON 里是两种不同的谎——前者会被序列化抹掉但让类型变成「必有」，
        // 后者明确告诉客户端「有一个 id 叫 null」。
        ...(active === undefined ? {} : { activeRunId: active.id }),
      },
    }
  })

  /**
   * 条目流：`seq` 升序，游标分页，`nextAfter` 是**本次最后一条**（不是最后一条可见的）。
   *
   * `nextAfter` 取原始页尾而不是过滤后页尾：这一页里若有一条 assistant 消息还不可见，
   * 把游标停在它前面会让客户端永远卡在同一页（它下次还会被过滤掉）。
   */
  /**
   * 改名：只改标题，且只改自己的会话。
   *
   * 三段与卡面一致：形状非法 400 `invalid_title` → 不是本人 404 `conversation_not_found`（不区分
   * 「没有这个会话」与「不归你」，与会话详情同一口径）→ 命中后 200 回新标题。
   */
  app.patch('/conversations/:conversationId', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const body = (request.body ?? {}) as { title?: unknown; archived?: unknown }
    const hasTitle = Object.hasOwn(body, 'title')
    const hasArchived = Object.hasOwn(body, 'archived')
    // 一次只改一件事：两个都给就拒绝。半成功（标题改了、归档没改）会让调用方以为整体失败再重试，
    // 而重试只会再改一次标题——这种「部分生效」比直接 400 难查得多。
    if (hasTitle === hasArchived) {
      return reply.code(400).send({
        error: 'invalid_body',
        message: 'body 必须且只能包含 title 或 archived 之一',
      })
    }

    if (hasArchived) {
      if (typeof body.archived !== 'boolean') {
        return reply.code(400).send({ error: 'invalid_archived', message: 'body.archived 必须是布尔值' })
      }
      const conversation = await requireOwnedConversation(options, identity.actor.id, request, reply)
      if (conversation === undefined) return

      const archived = await options.hub.store.archiveConversation(conversation.id, identity.actor.id, body.archived)
      if (!archived) {
        // 读与写之间会话被删掉（或换了主人）：按「不存在」收口，而不是回一个成功却没改到任何行。
        return reply.code(404).send({ error: 'conversation_not_found' })
      }
      // 归档时回**库里那个时刻**（不是在这里另取一个 now）：响应与后续列表读到的必须是同一个值。
      const updated = await options.hub.store.getConversation(conversation.id)
      return reply.code(200).send({
        conversationId: conversation.id,
        // 取消归档时该键缺席（与 `archivedAt` 在详情里的约定一致）：`null` 是「有一个值叫 null」。
        ...(updated?.archivedAt === undefined ? {} : { archivedAt: updated.archivedAt }),
      })
    }

    const title = readConversationTitle(body.title)
    // `undefined`（没带 title）与 `null`（形状不对）同样拒绝：PATCH 的语义就是「给定这个值」。
    if (title === undefined || title === null) {
      return reply.code(400).send({
        error: 'invalid_title',
        message: `body.title 必须是 1-${MAX_CONVERSATION_TITLE} 字符的非空字符串`,
      })
    }

    const conversation = await requireOwnedConversation(options, identity.actor.id, request, reply)
    if (conversation === undefined) return

    const renamed = await options.hub.store.renameConversation(conversation.id, title.trim(), identity.actor.id)
    if (!renamed) {
      // 读与写之间会话被删掉（或换了主人）：按「不存在」收口，而不是回一个成功却没改到任何行。
      return reply.code(404).send({ error: 'conversation_not_found' })
    }

    return reply.code(200).send({ conversationId: conversation.id, title: title.trim() })
  })

  app.get('/conversations/:conversationId/items', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const conversation = await requireOwnedConversation(options, identity.actor.id, request, reply)
    if (!conversation) return

    const query = request.query as { afterSeq?: string; limit?: string }
    // 缺省从「第一条之前」开始：`items.seq` 从 0 起，缺省 0 会把首条 system 永久跳过。
    const afterSeq = query.afterSeq === undefined ? -1 : boundedInt(query.afterSeq, 0, MAX_SEQ)
    if (afterSeq === undefined) return reply.code(400).send({ error: 'invalid_after_seq', message: 'afterSeq 必须是 0 以上的整数' })

    const limit = query.limit === undefined ? DEFAULT_LIMIT : boundedInt(query.limit, 1, MAX_LIMIT)
    if (limit === undefined) return reply.code(400).send({ error: 'invalid_limit', message: 'limit 必须是 1-200 的整数' })

    const page = await options.hub.store.items(conversation.id, { afterSeq, limit })
    const visible = await visibleItems(options.hub.store, page)
    const last = page[page.length - 1]
    return { items: visible, nextAfter: last === undefined ? null : last.seq }
  })

  /**
   * 人对一条待批调用拍板：`approve` 直接接着把它跑完，`reject` 只写一条驳回结果。
   *
   * 四种拒绝的理由各不相同，形态也不同：会话不是你的（404）、条目不存在或不是本会话的
   * `function_call`（404）、已经有人拍过板（409，带当时的 run）、会话里还有活着的轮次（409）。
   * 顺序是判据的一部分——先报「你没权限/没有这条」再报「已经决定过了」，越权和重复才分得开。
   */
  /**
   * 人填表 → 待批调用（I1/I2/I3）。
   *
   * 这一步**不建 run**：表交上来只是「把这次调用排成待批」，批准时才开那一轮。所以端点
   * 回的是两条条目的 id 与 `seq`，没有 runId——有 runId 反而是假的（那一轮还不存在）。
   *
   * 三处守卫的顺序是按「用户最先要知道什么」排的：会话不是你的（404）、body 形状不对
   * （400）、没有这个工具（404）、**缺工具声明的权限（403）**、入参不合资产（400）、两条写不进去（500）。
   * 授权预检必须排在入参校验之前，且 403 分支一条都不写（连 `form_submission` 也不写）——
   * 确认卡只为此刻可通过的调用产生，无权限的人也不该从 400 的差异里探到 schema。
   * 参数值一律不回显、不写日志——里面有敏感字段，回显等于把它复制到日志与抓包里（I3）。
   */
  app.post('/conversations/:conversationId/forms', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const conversation = await requireOwnedConversation(options, identity.actor.id, request, reply)
    if (!conversation) return

    const parsed = readFormBody(request.body)
    if (parsed === undefined) {
      return reply.code(400).send({ error: 'invalid_body', message: 'body 只能有 tool（字符串）与 values（对象）两个键' })
    }

    const clientKey = readIdempotencyKey(request.headers['idempotency-key'])
    if (clientKey === null) {
      return reply.code(400).send({ error: 'invalid_idempotency_key', message: 'Idempotency-Key 只能是非空字符串（不超过 200 字符）' })
    }

    const tool = options.tools?.get(parsed.tool)
    if (tool === undefined) return reply.code(404).send({ error: 'tool_not_found' })

    // 授权预检：排在入参校验之前（无权限的人不该从「入参合不合法」的差异里探到 schema），
    // 且在这里直接返回——不调 `createFormCall`、不写日志、不回显 values。
    // 403 的 `error` 用 spec `ERROR_CODES` 里已有的领域码 `PERMISSION_DENIED`（**不新增 wire 码**：
    // 小写 snake 字面量会被 `scripts/check-wire-codes.mjs` 当成新 wire 码计数，大写领域码不会；
    // 且 client 的 `bodyCode` 本来就认 `ERROR_CODES`，`errorForStatus(403, …)` 返回 `PERMISSION_DENIED`，
    // `details`（整个 body）原样保留，`missing` 仍读得到）。
    const missingPermissions = tool.permissions.filter((permission) => !identity.actor.permissions.includes(permission))
    if (missingPermissions.length > 0) {
      // `missing` 按工具声明的权限顺序（filter 保序），不排序：资产怎么写的就怎么回。
      return reply.code(403).send({ error: 'PERMISSION_DENIED', missing: missingPermissions })
    }

    const checked = tool.validateInput?.(parsed.values)
    if (checked !== undefined && !checked.ok) {
      return reply.code(400).send({
        error: 'invalid_arguments',
        message: 'values 不符合这个工具的输入 schema',
        details: { errors: checked.errors, ...(checked.missing === undefined ? {} : { missing: checked.missing }) },
      })
    }

    // 同一把幂等键在同一会话里必须给出同一个 call_id：判重靠库里的 call_id，而不是进程内缓存，
    // 所以换进程、换实例也成立（判据 F4 的第二半就是用新 store 验这一点）。
    const callId =
      clientKey === undefined
        ? newItemId('function_call', randomUUID())
        : newItemId('function_call', createHash('sha256').update(`${conversation.id}\u0000${clientKey}`).digest('hex').slice(0, 32))

    const confirmation = tool.confirmation
    const ttlMs = confirmation?.ttlSeconds === undefined ? (options.approvalTtlMs ?? APPROVAL_LIMITS.ttlMs) : confirmation.ttlSeconds * 1000
    const summary = confirmation?.summaryTemplate === undefined ? undefined : renderSummary(confirmation.summaryTemplate, JSON.stringify(parsed.values))

    let written: FormCallResult
    try {
      written = await options.hub.store.createFormCall({
        conversationId: conversation.id,
        runId: null,
        tool: parsed.tool,
        values: parsed.values,
        callId,
        ...(summary === undefined ? {} : { summary }),
        ...(confirmation?.card === undefined ? {} : { card: confirmation.card }),
        expiresAt: Date.now() + ttlMs,
        ...(clientKey === undefined ? {} : { clientKey }),
      })
    } catch (error) {
      // 只记「哪条工具、哪个会话」，不记 values：那张表里可能就是现场密码。
      request.log.warn({ conversationId: conversation.id, tool: parsed.tool, failure: 'formWrite' }, '表单提交没能落库')
      throw error
    }

    // 无论新建还是幂等命中，日志里都只出现 id 与工具名（values 里可能就是现场密码）。
    // 日志写失败不许改变结果：条目已经落库了，这时候回 500 会让客户端以为没提交成功而重发。
    try {
      request.log.warn({ conversationId: conversation.id, tool: parsed.tool, formItemId: written.formItem.id }, '表单提交已落库')
    } catch {
      // 吞掉：日志是旁路，不是判据。
    }
    return reply.code(written.created ? 201 : 200).send({ formItemId: written.formItem.id, itemId: written.callItem.id, seq: written.callItem.seq })
  })
  app.post('/conversations/:conversationId/items/:itemId/approval', async (request, reply) => {
    const identity = requireIdentity(options.identity, request.raw, reply)
    if (!identity) return

    const conversation = await requireOwnedConversation(options, identity.actor.id, request, reply)
    if (!conversation) return

    const { itemId } = request.params as { itemId: string }
    const body = request.body as { decision?: unknown } | undefined
    const decision = body?.decision
    if (decision !== 'approve' && decision !== 'reject') {
      return reply.code(400).send({ error: 'invalid_decision', message: 'body.decision 只能是 approve 或 reject' })
    }

    // 归属与类型一起判：别人的条目、非本会话的条目、不是 `function_call` 的条目共用 404，
    // 客户端据此只需要一种处理，攻击面也不因为「存在但类型不对」而多一个可枚举信号。
    const item = await options.hub.store.itemById(conversation.id, itemId)
    if (item === undefined || item.type !== 'function_call') {
      return reply.code(404).send({ error: 'approval_not_found' })
    }
    if (item.approval_status !== 'pending') {
      return reply.code(409).send({ error: 'approval_already_decided' })
    }

    // 忙线判在「已经决定过了」之后：一条早已拍过板的条目被重复提交时，用户要看到的是
    // 「已经批过了」，而不是「会话正忙」——后者会让人以为这次点击没生效。
    // 只挡「还有一轮在跑」，不挡「还有别的调用在等批」——后者里可能就有正在拍的这一条。
    const busy = await conversationBusy(options.hub.store, conversation.id, { ignorePendingApprovals: true })
    if (busy !== undefined) return reply.code(409).send(busy)

    const runId = randomUUID()
    const outcome = await options.hub.store.decideApprovalAndCreateRun({
      conversationId: conversation.id,
      itemId,
      decision,
      actorId: identity.actor.id,
      runId,
      now: new Date().toISOString(),
    })
    if (outcome.outcome === 'not_found') return reply.code(404).send({ error: 'approval_not_found' })
    if (outcome.outcome === 'already_decided') {
      // 上面的预检与这次写入之间可能有人抢先：这时不建新轮，把当时那一轮交回去。
      return reply.code(409).send({ error: 'approval_already_decided' })
    }

    await options.hub.start(
      runId,
      '',
      { id: identity.actor.id, name: identity.actor.name },
      options.createTask(runId, identity, { conversationId: conversation.id, triggerItemId: itemId }),
      {
        timeoutMs: options.runTimeoutMs,
        conversationId: conversation.id,
        triggerItemId: itemId,
        ...(item.run_id === null ? {} : { previousRunId: item.run_id }),
        // 裁决那次事务已经把这一轮的行写好了，`start` 不能再建一次。
        rowCreated: true,
      }
    )

    return reply.code(202).send({ runId })
  })
}

/**
 * 交换级可见性（`06` §2.4）里本卡管得着的一条：assistant 的 `message` 在 run 终态之后才可见。
 *
 * 防的是「半成品助手文本」：`#finish` 先写下 assistant 条目再落终态，两次写之间有一个窗口，
 * 这个窗口里 `/items` 不该把还在长的那句话当成结论。
 *
 * run 行查不到时**照常返回**：写 assistant 消息的前提就是那一轮已经跑完，查不到是库被外部
 * 动过——这种情况下藏掉用户自己的历史，比展示一条本该可见的消息更糟。
 */
/**
 * 读表单 body：只认 `tool` 与 `values` 两个键，别的一律 400（I1 的「客户端不要自己造 callId」）。
 *
 * 多一个键就整体拒绝而不是忽略：忽略会让客户端以为「我带的值生效了」，而实际被丢掉的那一项
 * 可能正是它想覆盖的 `callId`——那是最危险的一种静默。
 */
function readFormBody(body: unknown): { tool: string; values: Record<string, unknown> } | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined
  const record = body as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'tool' && key !== 'values') return undefined
  }

  const tool = record.tool
  if (typeof tool !== 'string' || tool.length === 0) return undefined

  const values = record.values
  if (values === null || typeof values !== 'object' || Array.isArray(values)) return undefined
  return { tool, values: values as Record<string, unknown> }
}
async function visibleItems(store: RunStore, items: readonly Item[]): Promise<readonly Item[]> {
  // 同一请求内按 runId 缓存：一页里常常连着几条同一轮的消息，没必要每条都查一次库。
  const terminal = new Map<string, boolean>()
  const visible: Item[] = []

  for (const item of items) {
    const assistantMessage = item.type === 'message' && item.role === 'assistant'
    if (assistantMessage && item.run_id !== null) {
      let done = terminal.get(item.run_id)
      if (done === undefined) {
        const run = await store.get(item.run_id)
        done = run === undefined || (TERMINAL_STATUSES as readonly string[]).includes(run.status)
        terminal.set(item.run_id, done)
      }
      if (!done) continue
    }
    visible.push(item)
  }

  return visible
}

/** 缺省标题的形态与生成都收在 `run/hub.ts`：`isDefaultConversationTitle` 要在首轮输入时认它。 */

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
