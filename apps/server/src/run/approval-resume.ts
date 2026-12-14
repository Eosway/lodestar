import type { EventTranslator } from '@eosway/lodestar-runtime'
import { confirmationArgsDigest, confirmationExpiry, hashInput, runTool, signConfirmation, type RuntimeContext } from '@eosway/lodestar-runtime'

import type { ErrorCode, Item } from '@eosway/lodestar-spec'

import type { RunStore } from '../store/index.js'
import type { RunHubLogger } from './index.js'

/**
 * 续做写下的那条结果：正文、成败，以及**能确定的**错误码（拿不到就不带这个键）。
 */
interface ResumedOutcome {
  readonly output: string
  readonly isError: boolean
  readonly code?: ErrorCode
}

/**
 * 把人拍过板的这次调用**跑完**，再让循环接着走。
 *
 * 为什么需要它：挂起那一轮里工具一次都没执行（`approval_request` 之后循环就停了），
 * 条目里只留下一条 `pending` 的 `function_call`。批准之后必须有人真的把它执行掉，
 * 否则模型拿到的下一条永远是「没有结果」。
 *
 * 三条不能省的细节：
 *
 * 1. **令牌是必要的，不是装饰**：`runTool` 对写工具的确认闸会验签，缺令牌直接
 *    `CONFIRMATION_REQUIRED`。所以这里用服务端的密钥现铸一枚，`stepIndex` 用 0、
 *    `runId` 用**新的一轮**——令牌绑的就是「谁批的、批的是哪一次调用」，不是上一轮的账。
 * 2. **拒绝也要写 output**：模型必须看到「人驳回了」这个结果，而不是一头撞进下一轮。
 *    正文是固定的 `{"ok":false,"code":"USER_REJECTED"}`，不进工具、不计耗时。
 * 3. **事件流要补齐**：这次调用没有经过 pi，`tool.start`/`tool.end` 得由这里发，
 *    否则客户端会看到一条有 output 却没有调用的交换。`toolCallId` 沿用原条目的
 *    `call_id`，两次流（挂起那轮与被批准这轮）才指得是同一次调用。
 */
export interface ApprovalResumeOptions {
  readonly store: RunStore
  /** 铸牌密钥；未配置时批准过的写调用会因验签失败被挡下（与「没配就别放行」一致）。 */
  readonly secret?: string
  readonly logger?: RunHubLogger
}

/** 续做的结果：`undefined` 表示这一轮不是裁决触发的（照常跑）。 */
export interface ApprovalResumeOutcome {
  /** 本条条目续做了（批准或驳回都算）。 */
  readonly resumed: boolean
  /**
   * 这次续做**真的把工具跑了一遍**。
   *
   * 驳回不算：人拒绝之后工具一个字节都没执行，那一轮也就不该有「被尝试过的调用」——
   * `resolveRunStatus(attempted, succeeded)` 会据此判 Failed，而驳回是预期内的业务结果，
   * 那一轮要照常 completed（模型拿到 `{"ok":false,"code":"USER_REJECTED"}` 继续答）。
   */
  readonly executed: boolean
  /** 真跑过的那一次调用是否成功；`executed === false` 时恒为 `false`，不参与判定。 */
  readonly succeeded: boolean
}

function payloadOf(item: Item): { name?: string; arguments?: string } {
  const payload = item.payload as { name?: unknown; arguments?: unknown }
  return {
    name: typeof payload.name === 'string' ? payload.name : undefined,
    arguments: typeof payload.arguments === 'string' ? payload.arguments : undefined,
  }
}

/** 复用条目里存的入参：字符串原样留着，解析失败就当没有（不猜入参）。 */
function parseArgs(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/**
 * 在建立模型之前把这次调用结掉；返回 `undefined` 表示这一轮与裁决无关。
 *
 * 读不到条目、条目不是这次被触发的那条、或状态既非 `approved` 也非 `rejected`，都按
 * 「不续做」处理并留痕——续做是派生动作，装配错不该让整轮跑不起来。
 */
export async function resumeApprovedCall(options: {
  readonly wiring: ApprovalResumeOptions | undefined
  readonly runId: string
  readonly conversationId: string | undefined
  readonly triggerItemId: string | undefined
  readonly actorId: string
  readonly ctx: RuntimeContext
  readonly translator: EventTranslator
  readonly emit: (envelope: ReturnType<EventTranslator['translate']>[number]) => void
}): Promise<ApprovalResumeOutcome | undefined> {
  const { wiring, runId, conversationId, triggerItemId, actorId, ctx, translator, emit } = options
  if (wiring === undefined || triggerItemId === undefined || conversationId === undefined) return undefined

  const item = await wiring.store.itemById(conversationId, triggerItemId)
  if (item === undefined || item.type !== 'function_call') {
    wiring.logger?.warn({ runId, conversationId, triggerItemId, failure: 'approvalTargetMissing' }, '裁决触发的那条调用找不到：本轮按没有续做继续')
    return undefined
  }

  const { name, arguments: argumentsJson } = payloadOf(item)
  const callId = item.call_id ?? triggerItemId
  if (name === undefined || argumentsJson === undefined) {
    wiring.logger?.warn({ runId, conversationId, triggerItemId, failure: 'approvalTargetMalformed' }, '裁决条目缺工具名或入参：本轮按没有续做继续')
    return undefined
  }

  const args = parseArgs(argumentsJson)
  if (args === undefined) {
    wiring.logger?.warn({ runId, conversationId, triggerItemId, failure: 'approvalTargetMalformed' }, '裁决条目的入参不是 JSON 对象：本轮按没有续做继续')
    return undefined
  }

  const startedAt = Date.now()
  emit(
    translator.emit('tool.start', {
      toolCallId: callId,
      toolName: name,
      ...(ctx.registry.get(name)?.manifest.kind === undefined ? {} : { kind: ctx.registry.get(name)?.manifest.kind }),
      argsSummary: { hash: hashInput(args), keys: Object.keys(args).slice(0, 8) },
    })
  )

  let outcome: ResumedOutcome
  if (item.approval_status === 'rejected') {
    // 人驳回了：写一条结果就够，不碰工具。码用 spec 里的词，客户端不必再翻译一次。
    // `code` 同时写进条目 payload 顶层（`store.recordApprovalOutput`），面板据此把
    // 「被驳回」与「工具失败」分开——两种都 `is_error: true`，只有码不同。
    outcome = { output: JSON.stringify({ ok: false, code: 'USER_REJECTED' }), isError: true, code: 'USER_REJECTED' }
  } else if (item.approval_status === 'approved') {
    outcome = await executeApproved({ wiring, ctx, runId, actorId, name, args, callId })
  } else {
    wiring.logger?.warn({ runId, triggerItemId, status: item.approval_status, failure: 'approvalNotDecided' }, '裁决条目仍是待批状态：本轮按没有续做继续')
    return undefined
  }

  await wiring.store.recordApprovalOutput({
    conversationId,
    runId,
    itemId: item.id,
    callId,
    output: outcome.output,
    isError: outcome.isError,
    ...(outcome.code === undefined ? {} : { code: outcome.code }),
    completedAt: new Date().toISOString(),
  })

  emit(
    translator.emit('tool.end', {
      toolCallId: callId,
      toolName: name,
      ok: !outcome.isError,
      elapsedMs: Date.now() - startedAt,
      waitMs: 0,
    })
  )

  return item.approval_status === 'approved'
    ? { resumed: true, executed: true, succeeded: !outcome.isError }
    : { resumed: true, executed: false, succeeded: false }
}

/**
 * 执行被批准的调用，返回写进 `function_call_output` 的正文。
 *
 * 正文取工具结果的 JSON：模型读回时看到的就是它当时会看到的那份（成功是 `data`，
 * 失败是码与理由），因此「批准之后模型看到的」与「第一次就跑成功时模型看到的」同形。
 */
async function executeApproved(options: {
  readonly wiring: ApprovalResumeOptions
  readonly ctx: RuntimeContext
  readonly runId: string
  readonly actorId: string
  readonly name: string
  readonly args: Record<string, unknown>
  readonly callId: string
}): Promise<ResumedOutcome> {
  const { wiring, ctx, runId, actorId, name, args, callId } = options
  const secret = wiring.secret
  if (secret === undefined) {
    // 没有密钥就铸不出牌：这里必须失败得清楚，而不是发一个必然被验签拒掉的请求。
    return {
      output: JSON.stringify({ ok: false, code: 'CONFIRMATION_UNAVAILABLE', reason: '确认密钥未配置，无法为续做铸牌' }),
      isError: true,
      // `CONFIRMATION_UNAVAILABLE` 不是 `ERROR_CODES` 的成员：这个码只活在正文里，
      // 顶层按「拿不到确定的码就省略」处理。
    }
  }

  const ttlSeconds = ctx.registry.get(name)?.manifest.confirmation?.ttlSeconds
  const ttlMinutes = Math.max(1, Math.ceil((ttlSeconds ?? 120) / 60))

  // 令牌里的 `stepIndex` 必须与 `runTool` 内部验签时用的那个号一致（`ctx.task.id` + 步号 + 入参摘要
  // 一起绑进 HMAC）。号是 `ctx` 的步号器发的，所以这里先向它要一个、把它钉住，再交给 `runTool`：
  // 不钉住的话 `runTool` 会再要一次，令牌当场 `CONFIRMATION_TOKEN_BINDING`。
  const steps = ctx.steps
  const slot = ctx as unknown as { steps?: { next: () => number } }
  const stepIndex = steps === undefined ? 0 : steps.next()
  if (steps !== undefined) slot.steps = { next: () => stepIndex }
  try {
    const token = signConfirmation(
      {
        runId,
        stepIndex,
        toolName: name,
        argsHash: confirmationArgsDigest(args),
        actorId,
        exp: confirmationExpiry(Date.now(), ttlMinutes),
      },
      secret
    )
    // `stepIndex` 不是 `ToolCall` 的字段：序号由步号器发，这里只钉 `toolCallId`。
    // 幂等键用原调用的 `call_id`：这一轮重试（或人重复点批准）落到下游时是同一次写，
    // 下游按自己的口径去重，而不是在第二次真的再关一次。
    const result = await runTool(ctx, { tool: name, args, toolCallId: callId, confirmationToken: token, idempotencyKey: callId })
    return result.ok
      ? // 成功不带码：条目里连 `code` 这个键都不该出现。
        { output: JSON.stringify({ ok: true, data: result.data }), isError: false }
      : // 失败带工具自己给的码（`runTool` 判定的那个）；工具没给码就省略键，不拿 INTERNAL 凑。
        {
          output: JSON.stringify({ ok: false, code: result.code, reason: result.reason }),
          isError: true,
          ...(result.code === undefined ? {} : { code: result.code }),
        }
  } finally {
    // 还原步号器：同一 run 后面的调用还要继续数下去（这一步已经占掉一个号）。
    slot.steps = steps
  }
}
