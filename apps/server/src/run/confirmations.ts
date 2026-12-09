import { randomUUID } from 'node:crypto'

import { isTerminal } from '@eosway/lodestar-spec'
import { DEFAULT_CONFIRMATION_WAIT_MS, type ConfirmationReply } from '@eosway/lodestar-runtime'

import type { RunStore } from '../store/index.js'
import type {
  ConfirmationRequestView,
  ConfirmationSession,
  ConfirmationWiring,
  DecideResult,
  PendingConfirmation,
  RunHubContext,
  RunState,
} from './contracts.js'
import { pauseTimeout, resumeTimeout } from './wallclock.js'

/** 摘要在事件里给人看：工具名 + 前两个参数键名，参数值一律不进来（那是 `args` 的活）。 */
function defaultSummary(request: ConfirmationRequestView): string {
  const keys = Object.keys(request.args).slice(0, 2)
  return keys.length === 0 ? `调用 ${request.tool}` : `调用 ${request.tool}（${keys.join('、')}）`
}

/**
 * 开始等一次确认：进入 `AwaitingConfirmation`、落一条记录、发事件所需字段一并交回。
 *
 * 返回 `undefined` 表示这次等待没能开始（run 已中止或已不在执行态）——调用方应把它
 * 当成「取消」，而不是抛错：用户点了取消之后，运行时不该再为一次确认去打扰人。
 */
export async function beginConfirmation(
  ctx: RunHubContext,
  request: ConfirmationRequestView & { readonly expiresAt?: string }
): Promise<ConfirmationSession | undefined> {
  const state = ctx.runs.get(request.runId)
  if (state === undefined) throw new Error(`run 不在本进程：${request.runId}`)
  if (state.controller.signal.aborted || state.done) return undefined

  // 没有接缝就不进入等待：脱敏器与铸牌都从这里来，缺了它们只能先把原始入参
  // 透进事件与 `args_redacted`——那等于在「redacted」的列名下写原文。
  const wiring = ctx.confirmations
  if (wiring === undefined) {
    ctx.logger?.warn({ runId: request.runId, stepIndex: request.stepIndex }, '确认接缝未配置：不进入等待，按取消处理')
    return undefined
  }

  const now = Date.now()
  const ttlMs = Math.max(0, wiring.ttlMs ?? DEFAULT_CONFIRMATION_WAIT_MS)
  const expiresAt = request.expiresAt ?? new Date(now + ttlMs).toISOString()
  // 令牌的 exp 是分钟口径（与 `verifyConfirmation` 的 `Math.floor(now/60000)` 一致），
  // 至少取 1 分钟：0 会让刚铸出来的牌立刻被判过期。
  const ttlMinutes = Math.max(1, Math.ceil((Date.parse(expiresAt) - now) / 60_000))

  // 一个 run 同时只能有一张待决卡片。并发的第二次 `begin` 与第一次之间只隔着一个 `await`，
  // 光靠 `#transition` 的读-判-写挡不住（与 decision 24 同类的竞态）。不共享第一张卡：
  // 卡片绑定的是具体 stepIndex 与入参，借给另一次调用等于让一次批准覆盖两次调用。
  if (state.pending.size > 0) {
    ctx.logger?.warn({ runId: request.runId, stepIndex: request.stepIndex }, 'run 已有待决确认：不再挂第二张卡，按取消处理')
    return undefined
  }

  try {
    await ctx.transition(request.runId, 'AwaitingConfirmation')
  } catch (error) {
    ctx.logger?.warn({ err: error, runId: request.runId, stepIndex: request.stepIndex }, '确认请求无法进入等待：状态迁移失败')
    return undefined
  }

  // 上面那次检查与这里之间隔着一次 `await`：并发的第二次 `begin` 可能在同一处通过检查后
  // 一起走到这里。`state.pending.set` 在下面同步发生，所以这道检查能保证只有一张卡。
  if (state.pending.size > 0) return undefined

  const confirmationId = randomUUID()
  const argsRedacted = wiring.redactArgs(request.args)
  // 摘要必须用**脱敏后**的入参来渲染：模板里要是写了 `{{token}}`，渲染原文等于把敏感值送进事件流。
  const summary = wiring.summarize?.({ ...request, argsRedacted }) ?? defaultSummary(request)
  const requestedAt = new Date().toISOString()

  let settle: ((decision: ConfirmationReply) => void) | undefined
  const wait = new Promise<ConfirmationReply>((resolve) => {
    settle = resolve
  })

  const pending: PendingConfirmation = {
    id: confirmationId,
    runId: request.runId,
    stepIndex: request.stepIndex,
    tool: request.tool,
    argsHash: request.argsHash,
    actorId: request.actorId,
    riskLevel: request.riskLevel,
    expiresAt,
    ttlMinutes,
    // `settle` 在 Promise 构造里同步赋值，这里用非空断言是安全的。
    settle: (decision) => settle?.(decision),
  }
  state.pending.set(confirmationId, pending)
  // 人在看卡片：墙钟停在这里，等待结束后按剩余预算恢复。
  pauseTimeout(state)

  try {
    await ctx.store.createConfirmation({
      id: confirmationId,
      runId: request.runId,
      stepIndex: request.stepIndex,
      tool: request.tool,
      argsHash: request.argsHash,
      actorId: request.actorId,
      riskLevel: request.riskLevel,
      summary,
      requestedAt,
      expiresAt,
      // 已经算好的脱敏值直接落库：这里再脱敏一次会把 `***` 变成 `***`（看起来一样）或
      // 把 `{ token: '***' }` 的键名再遮一遍，两种都是错。脱敏只在 `argsRedacted` 那一处做。
      argsRedacted,
    })
  } catch (error) {
    // 落表失败等于这张卡没发出去：按「没人等」结掉，顺带按剩余预算恢复墙钟。
    releasePending(ctx, state, confirmationId)
    await resumeAfterConfirmation(ctx, state)
    throw error
  }

  const timer = setTimeout(
    () => {
      void expirePending(ctx, request.runId, confirmationId)
    },
    Math.max(0, Date.parse(expiresAt) - Date.now())
  )
  // 定时器不该把进程留住：测试与 CLI 里一次两分钟的等待不该变成退出阻塞。
  timer.unref?.()
  pending.timer = timer

  return { confirmationId, stepIndex: request.stepIndex, tool: request.tool, riskLevel: request.riskLevel, argsRedacted, summary, expiresAt, wait }
}

/**
 * 人的答复：两键制——`confirm` 放行，`reject` 驳回。
 *
 * 驳回**在这里收口**：写库成功即 abort 本次 run（`reason = 'user_rejected'`），不再回 Running，
 * 也不再调 `resumeAfterConfirmation`。终态仍由 `#finalizeRun` 按 run.end / stopReason 写一次。
 *
 * 取消不经过这里：调用方走 `POST /runs/:id/cancel`（`hub.cancel`），确认模块不该知道
 * HTTP 视图与 run 归属。
 */
export async function decideConfirmation(
  ctx: RunHubContext,
  input: {
    runId: string
    confirmationId: string
    decision: 'confirm' | 'reject'
    viewerId: string
  }
): Promise<DecideResult> {
  const { runId, confirmationId, decision, viewerId } = input

  const run = await ctx.store.get(runId)
  // 不区分「run 不存在」「不是你的 run」「确认不属于这个 run」：一律 404 同一种文案。
  if (!run || run.ownerId !== viewerId) return { outcome: 'confirmation_not_found' }

  const state = ctx.runs.get(runId)
  const pending = state?.pending.get(confirmationId)
  if (state === undefined || pending === undefined) {
    // 本进程没有等待者，但记录可能还在库里：查库区分「已经裁决过」与「查无此确认」。
    //
    // 先比归属、再谈写入：这个分支以前直接 `decideConfirmation(id,'expired')`，于是拿别人 run 的
    // confirmationId 打自己的路径，就能把别人的确认改成 expired——而且对方进程里的等待者还以为
    // 「别人已裁决」，定时器到点直接 return，那条 run 会卡在 AwaitingConfirmation 直到人工取消。
    // `pendingConfirmationById` 只读不写，归属不符与「查无此确认」返回同一个 404，不泄露归属。
    const pendingRecord = await ctx.store.pendingConfirmationById(confirmationId)
    if (pendingRecord !== undefined && pendingRecord.runId !== runId) return { outcome: 'confirmation_not_found' }

    // run 已经收口（取消/超时/失败/完成）且这张卡还在等：它随 run 一起失效，不该在这里补写任何结论。
    // 不补写是因为「没发生过的事不能记成事实」——取消时若写成 `cancel`，这条记录从此回答
    // 「已经有人裁决过」，而调用方会以为那次取消是「人对卡片的处置」。
    //
    // 只在记录仍在等时早退：已经裁决过的记录要走下面的条件 UPDATE，回读原结论（连点两次该得到
    // 「已确认」，不是 404）。
    if (pendingRecord !== undefined && isTerminal(run.status)) return { outcome: 'confirmation_not_found' }

    // 走到这里只剩一种情况：记录确属本 run、run 还活着、但本进程没有等待者（重启前留下的遗留行）。
    // 按超时结掉才诚实：否则它会永远占着「在等」。条件 UPDATE 只会命中仍在等的行，已裁决的行走回读分支。
    const probe = await ctx.store.decideConfirmation(confirmationId, 'expired', new Date().toISOString())
    if (!probe.applied) {
      if (probe.record === undefined || probe.record.runId !== runId) return { outcome: 'confirmation_not_found' }
      return { outcome: 'already_decided', decision: probe.record.decision }
    }
    return { outcome: 'already_decided', decision: 'expired' }
  }
  const wiring: ConfirmationWiring | undefined = ctx.confirmations
  if (wiring === undefined) return { outcome: 'unavailable' }

  // 已经过了有效期就不要再接受「确认」：令牌铸出来的 exp 只会更早，交付过去必然验不过。
  // 先把它结掉，并如实回报「已过期」，而不是让用户以为点了确认就生效。
  if (Date.parse(pending.expiresAt) <= Date.now()) {
    await expirePending(ctx, runId, confirmationId)
    return { outcome: 'already_decided', decision: 'expired' }
  }

  // 先铸牌再写裁决：铸牌失败（密钥没配好）时记录仍是「在等」，修好配置还能重试一次，
  // 而不是留下一条「已确认但没人能验」的死记录。
  let minted: string | undefined
  if (decision === 'confirm') {
    try {
      minted = wiring.mint(
        { runId: pending.runId, stepIndex: pending.stepIndex, toolName: pending.tool, argsHash: pending.argsHash, actorId: pending.actorId },
        pending.ttlMinutes
      )
    } catch (error) {
      ctx.logger?.error({ err: error, runId, confirmationId }, '确认令牌铸牌失败：密钥不可用')
      return { outcome: 'unavailable' }
    }
  }

  const nowIso = new Date().toISOString()
  // 裁决词就是两键本身：驳回不再折成 `comment`/`cancel` 两个历史词，库里一眼能看出是哪种处置。
  const kind = decision
  let applied: Awaited<ReturnType<RunStore['decideConfirmation']>>
  try {
    applied = await ctx.store.decideConfirmation(confirmationId, kind, nowIso)
  } catch (error) {
    // 撞锁等写入失败：记录仍是「在等」，这次不交付令牌（第一枚从未出门，不是可利用漏洞），
    // 也不能报 500——那是「服务器出错」，而事实是「这次没写进去，可以再试一次」。
    ctx.logger?.error({ err: error, runId, confirmationId }, '确认裁决写入失败：本次未交付，记录仍在等待')
    return { outcome: 'unavailable' }
  }
  // 并发裁决：库里先写进去的那次说了算，本次不再铸牌、不再交付。
  if (!applied.applied) return { outcome: 'already_decided', decision: applied.record?.decision }

  // 驳回即结束：写库成功这条 run 的结局就定了——把答复交出去，记下原因，
  // **不**回 Running（`resumeAfterConfirmation` 只服务于「确认后继续」）。
  //
  // abort 不能在这里发：gate 的 `onAbort` 是同步 resolve 的（`packages/lodestar-runtime/src/exec/confirm-gate.ts`
  // 里的 `settled` 守卫），此刻 abort 会抢在答复的微任务之前把这次调用的答案改写成 `cancelled`。
  // 真正的 abort 由 `#run` 的 emit 钩子在 `tool.end`（`CONFIRMATION_REJECTED`）发出之后立刻执行，
  // 来由就取自这个码——所以这里只记 `stopReason`，不再另挂一个「等工具结果」的标记。
  if (decision === 'reject') {
    releasePending(ctx, state, confirmationId)
    pending.settle({ kind: 'rejected' })
    // 无条件覆盖，不写 `??=`：裁决已经**落库**（`applied.applied === true`），库里的 `reject`
    // 就是这次 run 的结局，比任何「从码推出来的来由」都硬。先来一步的到期路径若把
    // `confirmation_expired` 写进了这个标记位（它的写库失败时仍会结掉等待），留着它就会让
    // 界面把人的驳回显示成「等到超时」，历史里也记成超时。
    state.stopReason = 'user_rejected'
    return { outcome: 'accepted', decision: kind, expiresAt: pending.expiresAt }
  }

  releasePending(ctx, state, confirmationId)
  await resumeAfterConfirmation(ctx, state)

  if (minted !== undefined) {
    // 令牌交回调用方的时刻即视为「用过」：记录 hereby 只用于事后判断，
    // 真正的验签在 runtime，重复交付由裁决的条件 UPDATE 拦住。
    try {
      await ctx.store.consumeConfirmation(confirmationId, nowIso)
    } catch (error) {
      ctx.logger?.warn({ err: error, runId, confirmationId }, '确认记录标记已使用失败')
    }
    pending.settle({ kind: 'token', token: minted })
  }

  return { outcome: 'accepted', decision: kind, expiresAt: pending.expiresAt }
}

/** 到期即拒绝：写 `expired` 记录、abort 本次 run，让 runtime 把这次调用判成 `CONFIRMATION_EXPIRED`。 */
async function expirePending(ctx: RunHubContext, runId: string, confirmationId: string): Promise<void> {
  const state = ctx.runs.get(runId)
  const pending = state?.pending.get(confirmationId)
  if (state === undefined || pending === undefined) {
    return
  }

  try {
    const result = await ctx.store.decideConfirmation(confirmationId, 'expired', new Date().toISOString())
    // 人在最后一刻确认了：以库里的结论为准，这次超时什么都不做。
    if (!result.applied) return
  } catch (error) {
    // 写不进去也照样结束这次等待：不结，那条调用会永远停在 wait 上。
    // 代价是库里留一条永远 decision IS NULL 的行（挂在随后收口的 run 上），
    // 而它也是唯一能让下面这行事件发两次的路径——正常路径靠上面的条件 UPDATE 仲裁。
    ctx.logger?.warn({ err: error, runId, confirmationId }, '确认超时写入失败，仍按超时结束这次等待')
  }

  // 到期即拒绝：卡片等完了，这条 run 也到此为止——把答复交出去，记下原因并 abort 掉任务，
  // 不再回 Running（没人再会为这张卡继续干活）。
  //
  // 先让事件流说话，再让那次调用以 `CONFIRMATION_EXPIRED` 失败返回：
  // 前端据此收起弹窗，而不是等用户点一下才「迟到地」知道过期。
  // 只在单条确认到期时发；run 级超时与取消由 `run.end` 表达，不在这里重复说一遍。
  state.emit?.({
    v: 1,
    runId,
    type: 'confirmation.expired',
    at: new Date().toISOString(),
    payload: { confirmationId, stepIndex: pending.stepIndex, tool: pending.tool },
  })

  releasePending(ctx, state, confirmationId)
  pending.settle({ kind: 'expired' })
  // 同驳回：abort 交给 `#run` 的 emit 钩子，在 `tool.end` 之后执行——
  // 先 abort 会让这次调用退化成 `CONFIRMATION_CANCELLED`，到期就看不出来了。
  state.stopReason ??= 'confirmation_expired'
}

/**
 * run 被取消或超时时把还在等的确认全部结掉。
 *
 * 这是「悬空 Promise」的唯一出口：任务正卡在 gate 的 `await` 上，abort 不会替它落地；
 * 不结它，那次调用永远等下去，循环不结束、SSE 也不收尾，收口更等不到。
 * 两个中止入口（`cancel()` 与超时定时器）都主动调它——不留「收口时再兜一次」的分支，
 * 因为那条分支没有任何用例能咬住，只会变成下一个人以为存在的保证。
 */
export async function clearPending(ctx: RunHubContext, state: RunState, decision: ConfirmationReply, reason: 'cancelled' | 'expired'): Promise<void> {
  if (state.pending.size === 0) return

  for (const [id, pending] of [...state.pending]) {
    releasePending(ctx, state, id)
    // run 被取消不是「有人裁决了这张卡」：写 `cancel` 会让这条记录从此回答「已经处理过」，
    // 而事实是没人处理——它只是随 run 一起结束了。所以取消路径不写裁决，记录留在「在等」，
    // 由 run 的终态（Cancelled）表达真相；`decideConfirmation` 遇到终态 run 会直接拒绝（404），
    // 也不会替它补写一个假的结论。
    //
    // 超时则是另一回事：那段时间真的等完了，写 `expired` 是如实记录。
    if (reason === 'expired') {
      try {
        await ctx.store.decideConfirmation(id, 'expired', new Date().toISOString())
      } catch (error) {
        ctx.logger?.warn({ err: error, runId: state.id, confirmationId: id }, '确认记录随 run 收口时写入失败')
      }
    }
    pending.settle(decision)
  }
}

function releasePending(ctx: RunHubContext, state: RunState, confirmationId: string): void {
  const pending = state.pending.get(confirmationId)
  if (pending?.timer !== undefined) clearTimeout(pending.timer)
  state.pending.delete(confirmationId)

  // 最后一张卡结掉才恢复墙钟：等待是暂停，不是取消。`#resumeTimeout` 自己会挡住
  // 收口与中止路径（`#clearPending` 也会走到这里），所以这里不写条件分支。
  if (state.pending.size === 0) resumeTimeout(ctx, state)
}

/** 等待结束后回到 Running；run 已经不在执行态时静默跳过（收口路径会处理终态）。 */
async function resumeAfterConfirmation(ctx: RunHubContext, state: RunState): Promise<void> {
  if (state.status !== 'AwaitingConfirmation' || state.done) return
  try {
    await ctx.transition(state.id, 'Running')
  } catch (error) {
    ctx.logger?.warn({ err: error, runId: state.id }, '确认结束后回到 Running 失败')
  }
}
