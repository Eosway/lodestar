import type { ErrorCode } from '@eosway/lodestar-spec'

import { normalizeConfirmationSecret, verifyConfirmation, type ConfirmationVerdict } from '../confirmation.js'
import type { RegisteredTool } from '../registry.js'
import {
  DEFAULT_CONFIRMATION_WAIT_MS,
  type ConfirmationGate,
  type ConfirmationReply,
  type ConfirmationRequest,
  type RuntimeContext,
  type ToolCall,
  type ToolRunResult,
} from './contracts.js'

/**
 * 等 gate 给答复，但**不无限等**。
 *
 * 三条收口：gate 自己 resolve/reject；`signal` 中止 → `cancelled`；到 `deadline` → `expired`。
 * 后两条是给「不理 signal、也不按时回复」的实现兜底——没有它们，第三方 gate 能让 run 永久卡死。
 */
export function awaitConfirmation(
  gate: ConfirmationGate,
  input: ConfirmationRequest,
  signal: AbortSignal,
  deadline: number,
  clock: () => number
): Promise<ConfirmationReply> {
  if (signal.aborted) return Promise.resolve({ kind: 'cancelled' })

  return new Promise<ConfirmationReply>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (apply: () => void): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      apply()
    }

    const onAbort = (): void => finish(() => resolve({ kind: 'cancelled' }))

    // gate 同步抛错也必须是**拒绝**，不能从这个构造函数里抛出去：签名是 `Promise`，同步抛会让
    // 直接调用方（不经过 `confirmGate` 的 try/catch）拿到一个既没 await 又炸了的调用。
    let pending: Promise<ConfirmationReply>
    try {
      pending = gate.request(input)
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error(String(error))))
      return
    }

    timer = setTimeout(() => finish(() => resolve({ kind: 'expired' })), Math.max(0, deadline - clock()))
    ;(timer as { unref?: () => void }).unref?.()

    signal.addEventListener('abort', onAbort, { once: true })

    // 两个分支都挂上：输掉 race 之后 gate 的 rejection 不会变成未处理的 rejection。
    void pending.then(
      (decision) => finish(() => resolve(decision)),
      (error: unknown) => finish(() => reject(error instanceof Error ? error : new Error(String(error))))
    )
  })
}

/**
 * 「为什么没拿到令牌」——错误码、短码与 `details` 三件套。
 *
 * 不直接造 `ToolRunResult`：那条路要经过 `recordFailure`，而它需要调用开始时间与原始入参，
 * 只有 `runTool` 手上才有。这里只把判定交出去，落记录仍由 `runTool` 一处完成。
 */
/** `ToolRunResult` 的失败臂：`code`/`reason` 的类型取自它，防止两处各说各话。 */
type FailureArm = Extract<ToolRunResult, { ok: false }>

interface ConfirmFailure {
  readonly code: FailureArm['code']
  readonly reason: FailureArm['reason']
  readonly details: Record<string, unknown>
}

/** 确认接缝的结局：拿到令牌，或一条失败依据。两条臂都带「等了多久」。 */
type ConfirmOutcome = { readonly ok: true; readonly waitMs: number } | { readonly ok: false; readonly failure: ConfirmFailure; readonly waitMs: number }

/** 同一次等待里「人这边」的各种收场——都只差一个短码，`{ tool }` 只写一次。 */
type WaitFailure =
  { readonly kind: 'gate-failed' } | { readonly kind: 'rejected'; readonly comment?: string } | { readonly kind: 'cancelled' } | { readonly kind: 'expired' }

const failed = (code: ErrorCode, reason: string, details: Record<string, unknown>, waitMs = 0): ConfirmOutcome => ({
  ok: false,
  failure: { code, reason, details },
  waitMs,
})

/** ① 没有令牌、也没有 gate：保持旧行为，立刻失败，不许多问一句。 */
function requiredOutcome(tool: RegisteredTool): ConfirmOutcome {
  return failed('CONFIRMATION_REQUIRED', 'CONFIRMATION_TOKEN_REQUIRED', { tool: tool.manifest.name })
}

/** ② 等人这一段没给出可用的答复：gate 坏了、被拒、被取消、到点。 */
function waitOutcome(tool: RegisteredTool, wait: WaitFailure, waitMs: number): ConfirmOutcome {
  const details = { tool: tool.manifest.name }
  switch (wait.kind) {
    case 'gate-failed':
      // gate 自己坏了，不能当成「人拒绝了」：那是两件不同的事，混起来会让人以为用户点过取消。
      // 内部串（例如 `SQLITE_BUSY: /var/data/lodestar.db is locked`）不进结果——它会流进事件、
      // 审计与模型上下文，只回一个固定短码，原串由实现方自己记到服务端日志。
      return failed('INTERNAL', 'CONFIRMATION_GATE_FAILED', { ...details, reason: 'GATE_FAILED' }, waitMs)
    case 'rejected':
      return failed(
        'CONFIRMATION_REJECTED',
        'CONFIRMATION_REJECTED_BY_ACTOR',
        {
          ...details,
          ...(wait.comment === undefined || wait.comment.length === 0 ? {} : { comment: wait.comment }),
        },
        waitMs
      )
    case 'cancelled':
      return failed('CONFIRMATION_CANCELLED', 'CONFIRMATION_CANCELLED_BY_ACTOR', details, waitMs)
    case 'expired':
      return failed('CONFIRMATION_EXPIRED', 'CONFIRMATION_WAIT_EXPIRED', details, waitMs)
  }
}

/** ③ 缺密钥不是「跳过验签」。 */
function secretOutcome(tool: RegisteredTool, waitMs: number): ConfirmOutcome {
  // 取 CONFIRMATION_INVALID 而不是 CONFIRMATION_REQUIRED —— 后者会说「请提供令牌」，
  // 而调用方已经提供了；真实原因是服务端没配密钥，属于配置问题，不该让模型反复重试同一件事。
  return failed('CONFIRMATION_INVALID', 'CONFIRMATION_SECRET_MISSING', { tool: tool.manifest.name }, waitMs)
}

/** ④ 令牌没通过验签：过期与不合法是两种不同的处置。 */
function tokenOutcome(tool: RegisteredTool, verdict: Extract<ConfirmationVerdict, { ok: false }>, waitMs: number): ConfirmOutcome {
  if (verdict.kind === 'expired') {
    return failed(
      'CONFIRMATION_EXPIRED',
      'CONFIRMATION_TOKEN_EXPIRED',
      {
        tool: tool.manifest.name,
        exp: verdict.exp,
      },
      waitMs
    )
  }
  return failed('CONFIRMATION_INVALID', `CONFIRMATION_TOKEN_${verdict.reason}`, { tool: tool.manifest.name }, waitMs)
}

/**
 * 确认闸门的编排：要令牌 → 等人 → 验签，任何一步不通就交回一条失败依据。
 *
 * 调用方只在 manifest 声明了 `confirmation.required === true` 时进来，所以这里不再重复判那件事。
 * 铸牌与验签必须用同一个摘要值：`argsDigest` 由调用方算一次传进来，两处共用。
 */
export async function confirmGate(ctx: RuntimeContext, tool: RegisteredTool, call: ToolCall, stepIndex: number, argsDigest: string): Promise<ConfirmOutcome> {
  let token = call.confirmationToken
  // 没有「等人」这一步的调用，等待时长恒为 0：调用方自己给了令牌，或压根没有 gate。
  let waitMs = 0
  if (token === undefined) {
    if (ctx.confirmation === undefined) return requiredOutcome(tool)

    // 有 gate：把「等人」这件事交给上层。runtime 不铸牌、不脱敏——只把这次调用的要素递过去，
    // 让服务端拿着它去请人确认，并决定签不签牌。
    const clock = ctx.now ?? Date.now
    const ttlMs = (tool.manifest.confirmation?.ttlSeconds ?? DEFAULT_CONFIRMATION_WAIT_MS / 1000) * 1000
    const deadline = clock() + ttlMs
    const signal = ctx.signal ?? new AbortController().signal
    // 等过多久要如实记下来：这段不进 `elapsedMs`（那里只算出站与核验），必须自己带出去。
    const waitStarted = clock()
    let reply: ConfirmationReply
    try {
      reply = await awaitConfirmation(
        ctx.confirmation,
        {
          runId: ctx.task.id,
          stepIndex,
          tool: tool.manifest.name,
          riskLevel: tool.manifest.riskLevel,
          args: call.args,
          argsHash: argsDigest,
          actorId: ctx.actor.id,
          signal,
          expiresAt: new Date(deadline).toISOString(),
        },
        signal,
        deadline,
        clock
      )
    } catch {
      // gate 自己坏了也要照实记「等过」：那几分钟只在这里，`elapsedMs` 已经开始计出站。
      waitMs = Math.max(0, clock() - waitStarted)
      return waitOutcome(tool, { kind: 'gate-failed' }, waitMs)
    }
    waitMs = Math.max(0, clock() - waitStarted)

    if (reply.kind !== 'token') return waitOutcome(tool, reply, waitMs)
    token = reply.token
  }

  // 缺密钥不是「跳过验签」：调用方明明给了令牌却无法验证，只能按失败处理。
  // 空串与纯空白同样算未配置：空密钥等于公开密钥，任何人都能铸牌（decision 44）。
  const secret = normalizeConfirmationSecret(ctx.confirmationSecret)
  if (secret === undefined) return secretOutcome(tool, waitMs)

  const verdict = verifyConfirmation(
    token,
    {
      runId: ctx.task.id,
      stepIndex,
      toolName: tool.manifest.name,
      argsHash: argsDigest,
      actorId: ctx.actor.id,
    },
    secret,
    Math.floor((ctx.now?.() ?? Date.now()) / 60_000)
  )
  if (!verdict.ok) return tokenOutcome(tool, verdict, waitMs)

  return { ok: true, waitMs }
}
