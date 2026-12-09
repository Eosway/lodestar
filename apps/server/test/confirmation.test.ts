import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'
import { CONFIRMATION_RECORD_KINDS, type ConfirmationExpiredPayload, type SseEnvelope, type TaskStatus } from '@eosway/lodestar-spec'
import type { FastifyInstance } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

import {
  MemoryAuditSink,
  ToolRegistry,
  confirmationExpiry,
  confirmationArgsDigest,
  redact,
  runTool,
  signConfirmation,
  type ConfirmationReply,
  type ConfirmationGate,
  type RuntimeContext,
  type ToolRunResult,
  type Transport,
  type TransportRequest,
} from '@eosway/lodestar-runtime'

import { createConfirmationGate, renderSummary, type ConfirmationSessions } from '../src/run/confirm-gate.js'
import { createHttpServer } from '../src/http/index.js'
import { createHeaderIdentityResolver } from '../src/identity.js'
import { RunHub } from '../src/run/index.js'
import { resolveTerminalOutcome } from '../src/run/terminal.js'
import { MemoryRunStore, SqliteRunStore, CONFIRMATION_DECISIONS, type RunStore } from '../src/store/index.js'

const SECRET = 'confirmation-test-secret'
const RUN_ID = 'run-1'

const alice = {
  authorization: 'Bearer alice-token',
  'x-lodestar-user': 'v1;id=u1;u=alice',
  'x-lodestar-permissions': 'alarm:close',
}

const bob = {
  authorization: 'Bearer bob-token',
  'x-lodestar-user': 'v1;id=u2;u=bob',
  'x-lodestar-permissions': 'alarm:close',
}

const closeManifest = {
  name: 'alarm.close',
  version: '1.0.0',
  title: '关闭报警',
  description: '把指定报警置为已处置。',
  domain: 'alarm',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  executionPlane: 'backend',
  reversibility: 'compensatable',
  permissions: ['alarm:close'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  semantics: { effect: '关闭报警' },
  confirmation: { required: true, ttlSeconds: 120 },
  idempotency: { required: true },
  timeoutMs: 15000,
  retry: { maxAttempts: 0 },
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

const closeBinding: Binding = {
  tool: 'alarm.close',
  request: {
    type: 'http',
    method: 'POST',
    path: '/api/alert/data/close',
    body: { ids: '$.items[*].alarmId', handleResult: '$.handleResult' },
    successWhen: { path: '$.code', equals: 0 },
  },
}

/** `token` 是故意放进参数里的敏感值：确认事件里必须是脱敏后的样子。 */
const ARGS = { items: [{ alarmId: 'A001' }], handleResult: 'fixed', token: 'sk-live-confirmation' }

interface Harness {
  readonly hub: RunHub
  readonly store: RunStore
  readonly app: FastifyInstance
  readonly requests: TransportRequest[]
  readonly results: ToolRunResult[]
  readonly decisions: ConfirmationReply[]
  /** 铸牌时收到的绑定与有效期口径：用来钉住「令牌绑的是哪一轮、过期按什么单位算」。 */
  readonly minted: Array<{ readonly stepIndex: number; readonly ttlMinutes: number }>
  /** 每次铸牌实际算出的 `exp`（分钟级 Unix 时间）：用来钉住 ttl 的单位与上界。 */
  readonly expiries: number[]
  start(options?: { readonly timeoutMs?: number }): Promise<boolean>
}

/**
 * 尽量贴近生产的装配：Hub 负责记账与铸牌、任务侧走真实的 `runTool`；
 * 铸牌用 `signConfirmation`、脱敏用 `redact()`，与 `main.ts` 同源。
 */
function createHarness(
  options: {
    readonly ttlMs?: number
    readonly summaryTemplate?: string
    readonly store?: RunStore
    readonly ttlSeconds?: number
    readonly forwardExpiresAt?: boolean
  } = {}
): Harness {
  const store: RunStore = options.store ?? new MemoryRunStore()
  const requests: TransportRequest[] = []
  const results: ToolRunResult[] = []
  const decisions: ConfirmationReply[] = []
  const minted: Array<{ stepIndex: number; ttlMinutes: number }> = []
  const expiries: number[] = []
  const ttlSeconds = options.ttlSeconds ?? 120
  const manifest =
    options.summaryTemplate === undefined
      ? options.ttlSeconds === undefined
        ? closeManifest
        : ({ ...closeManifest, confirmation: { required: true, ttlSeconds } } as unknown as ToolManifest)
      : ({
          ...closeManifest,
          confirmation: { required: true, ttlSeconds, summaryTemplate: options.summaryTemplate },
        } as unknown as ToolManifest)

  const hub = new RunHub({
    store,
    confirmations: {
      ttlMs: options.ttlMs,
      mint: (binding, ttlMinutes) => {
        minted.push({ stepIndex: binding.stepIndex, ttlMinutes })
        const exp = confirmationExpiry(Date.now(), ttlMinutes)
        expiries.push(exp)
        return signConfirmation({ ...binding, exp }, SECRET)
      },
      redactArgs: (args) => redact(args).value,
      // 与 `main.ts` 同源：模板来自 capset，渲染在这里，喂进去的是脱敏后的入参。
      summarize: (input) => renderSummary(manifest.confirmation?.summaryTemplate, input.argsRedacted),
    },
  })

  const transport: Transport = {
    async request(request) {
      requests.push(request)
      return { status: 200, data: { code: 0, data: { ids: ['A001'] } } }
    },
  }

  const task = buildTask({ hub, transport, requests, results, decisions, manifest, forwardExpiresAt: options.forwardExpiresAt })
  const app = createHttpServer({ hub, identity: createHeaderIdentityResolver(), heartbeatMs: 60_000, logger: false, createTask: () => task })

  return {
    hub,
    store,
    app,
    requests,
    results,
    decisions,
    minted,
    expiries,
    start: (startOptions) => hub.start(RUN_ID, '关闭报警', { id: 'u1', name: 'alice' }, task, startOptions ?? {}),
  }
}

function buildTask(input: {
  readonly hub: RunHub
  readonly transport: Transport
  readonly requests: TransportRequest[]
  readonly results: ToolRunResult[]
  readonly decisions: ConfirmationReply[]
  readonly manifest: ToolManifest
  /** 把 runtime 按 `ttlSeconds` 算出的 `expiresAt` 转给 Hub：生产路径就是这样。 */
  readonly forwardExpiresAt?: boolean
}) {
  return async (_prompt: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal): Promise<void> => {
    let seq = 0
    const send = (type: SseEnvelope['type'], payload: unknown): void => {
      seq += 1
      emit({ v: 1, seq, runId: RUN_ID, type, at: new Date().toISOString(), payload } as SseEnvelope)
    }

    send('run.start', { conversationId: RUN_ID, actor: { id: 'u1', name: 'alice' } })

    const gate: ConfirmationGate = {
      async request(request) {
        const session = await input.hub.beginConfirmation({
          runId: RUN_ID,
          stepIndex: request.stepIndex,
          tool: request.tool,
          riskLevel: request.riskLevel,
          args: request.args,
          argsHash: request.argsHash,
          actorId: request.actorId,
          expiresAt: input.forwardExpiresAt === true ? request.expiresAt : undefined,
          // 默认不转发 `request.expiresAt`：那是 runtime 按 `ttlSeconds`（120 秒）算的提示值，
          // 转发过来会让「等待多久」由 capset 决定，harness 里的 `ttlMs` 就失效了。
          // 提示值优先这件事另有用例单独钉（见「gate 给的 expiresAt 优先」）。
        })
        if (session === undefined) return { kind: 'cancelled' }

        send('confirmation.required', {
          confirmationId: session.confirmationId,
          stepIndex: session.stepIndex,
          tool: session.tool,
          riskLevel: session.riskLevel,
          argsRedacted: session.argsRedacted,
          summary: session.summary,
          expiresAt: session.expiresAt,
        })
        const decision = await session.wait
        input.decisions.push(decision)
        return decision
      },
    }

    let step = 0
    const ctx: RuntimeContext = {
      steps: { next: () => (step += 1) },
      registry: new ToolRegistry().register({ manifest: input.manifest, binding: closeBinding }),
      transport: input.transport,
      audit: new MemoryAuditSink(),
      actor: { id: 'u1', name: 'alice', permissions: ['alarm:close'] },
      task: { id: RUN_ID, status: 'Running', granularity: 'C3' },
      confirmationSecret: SECRET,
      confirmation: gate,
      signal,
    }

    const result = await runTool(ctx, { tool: 'alarm.close', args: ARGS, idempotencyKey: 'idem-1' })
    input.results.push(result)
    // 生产里工具结果先落地、收口钩子在 tool.end 之后才 abort；用例同样先交结果，
    // 否则那条「等工具结果再收口」的顺序就无从咬住。
    // 载荷照抄生产形状（runtime 的 `translate.ts` 只在失败时补 `code`/`reason`）：收口钩子只认这个码，
    // 少了它，这个假任务就等于绕开了生产的中止路径。
    send('tool.end', {
      toolCallId: 'call-1',
      toolName: 'alarm.close',
      ok: result.ok,
      ...(result.ok ? {} : { code: result.code, reason: result.reason }),
    })
    // 终态与生产同源：`resolveTerminalOutcome` 决定 status/reason，`reason` 有值才写进载荷。
    // 用法例自己拼一份「status 由 signal 猜」的规则，就测不到 run.end 的字节形状了。
    const outcome = resolveTerminalOutcome({ aborted: signal.aborted, reason: signal.reason, attempted: 1, succeeded: result.ok ? 1 : 0 })
    if (outcome.error !== undefined) send('error', { code: outcome.error.code, message: outcome.error.message, retryable: false })
    send('run.end', outcome.reason === undefined ? { status: outcome.status } : { status: outcome.status, reason: outcome.reason })
  }
}

async function waitFor<T>(read: () => T | undefined, missing: string, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${missing}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

interface RequiredPayload {
  readonly confirmationId: string
  readonly stepIndex: number
  readonly tool: string
  readonly riskLevel: string
  readonly argsRedacted: unknown
  readonly summary: string
  readonly expiresAt: string
}

/** 等到 `confirmation.required` 出现，返回它的载荷。 */
async function waitForConfirmation(hub: RunHub): Promise<RequiredPayload> {
  const event = await waitFor(() => hub.readHistory(RUN_ID)?.find((item) => item.type === 'confirmation.required'), `${RUN_ID} 的 confirmation.required`)
  return event.payload as RequiredPayload
}

function decide(app: FastifyInstance, confirmationId: string, payload: Record<string, unknown>, headers = alice) {
  return app.inject({ method: 'POST', url: `/runs/${RUN_ID}/confirmations/${confirmationId}`, headers, payload })
}

describe('in-session confirmation: minting end to end', () => {
  it('confirming mints a verifiable token, the tool really goes outbound, and the run settles as Completed', async () => {
    const harness = createHarness()
    await harness.start()

    const payload = await waitForConfirmation(harness.hub)
    // 三处同一个 stepIndex：事件、落表、令牌绑定（runTool 里 `steps.next()` 给的是 1）。
    expect(payload.stepIndex).toBe(1)
    expect(payload.tool).toBe('alarm.close')
    expect(payload.riskLevel).toBe('R2')
    // 事件里的入参是脱敏后的样子：原文 token 不该出现在事件里。
    expect(payload.argsRedacted).toMatchObject({ token: '***' })
    expect(JSON.stringify(payload.argsRedacted)).not.toContain('sk-live-confirmation')
    expect(payload.summary).toContain('alarm.close')

    const pending = await harness.store.pendingConfirmationById(payload.confirmationId)
    expect(pending?.stepIndex).toBe(1)
    expect(pending?.expiresAt).toBe(payload.expiresAt)
    // 落表的入参也是脱敏后的那一份：崩溃后靠它复原「模型想写什么」，原文不进库。
    expect(pending?.argsRedacted).toMatchObject({ token: '***', items: [{ alarmId: 'A001' }] })
    expect(JSON.stringify(pending?.argsRedacted)).not.toContain('sk-live-confirmation')

    const response = await decide(harness.app, payload.confirmationId, { decision: 'confirm' })
    expect(response.statusCode).toBe(202)
    expect(response.json()).toMatchObject({ confirmationId: payload.confirmationId, decision: 'confirm' })

    await harness.hub.shutdown(2000)

    expect(harness.results).toHaveLength(1)
    expect(harness.results[0].ok).toBe(true)
    expect(harness.requests).toHaveLength(1)
    // 铸牌时绑的就是这一轮（stepIndex 1），有效期口径是分钟（ttlSeconds 120 → 2 分钟）。
    // 写成秒口径（120）会让令牌活 120 分钟，虽然不报错，但那是另一个约定。
    expect(harness.minted).toEqual([{ stepIndex: 1, ttlMinutes: 2 }])
    expect((await harness.store.get(RUN_ID))?.status).toBe('Completed')
  })

  it('a window under a minute still mints a one-minute token, since zero minutes would be born expired', async () => {
    // `ttlSeconds` 给 30 秒时，`ceil(30_000 / 60_000)` 是 1；若下界写成 0，令牌的 `exp`
    // 就等于当前分钟，验签当场判过期——用户点了确认却什么也没发生。
    const harness = createHarness({ ttlMs: 30_000 })
    await harness.start()

    const payload = await waitForConfirmation(harness.hub)
    const response = await decide(harness.app, payload.confirmationId, { decision: 'confirm' })
    expect(response.statusCode).toBe(202)

    await harness.hub.shutdown(2000)

    expect(harness.minted).toEqual([{ stepIndex: 1, ttlMinutes: 1 }])
    // 铸出来的牌当下必须验得过，否则「确认」等于没确认。
    expect(harness.results[0].ok).toBe(true)
  })
  it('a large ttl of 3600 seconds mints in minutes: exp is not before now plus ttl and not more than a minute past it', async () => {
    // 只断言「exp > now」抓不到把秒当成分这类错误（3600 秒会成为 3600 分钟的活期）；
    // 上下界一起钉：下界保证令牌至少活满 ttl，上界保证余量不超过一分钟（向上取整的量级）。
    // `ttlSeconds` 的契约上限是 3600，换算成分钟口径就是 60。
    const harness = createHarness({ ttlSeconds: 3600, forwardExpiresAt: true })
    const nowMinutes = Math.floor(Date.now() / 60_000)
    await harness.start()

    const payload = await waitForConfirmation(harness.hub)
    const response = await decide(harness.app, payload.confirmationId, { decision: 'confirm' })
    expect(response.statusCode).toBe(202)
    await harness.hub.shutdown(2000)

    expect(harness.minted).toEqual([{ stepIndex: 1, ttlMinutes: 60 }])
    const exp = harness.expiries[0]
    expect(exp).toBeGreaterThanOrEqual(nowMinutes + 60)
    expect(exp).toBeLessThanOrEqual(nowMinutes + 60 + 1)
    // 铸出来的牌当下必须验得过：大 ttl 也不能因为单位换算把 exp 算到过去。
    expect(harness.results[0].ok).toBe(true)
  })

  it('a rejection ends the run as Cancelled/user_rejected and ignores the comment field', async () => {
    const harness = createHarness()
    await harness.start()

    const payload = await waitForConfirmation(harness.hub)
    // 0.3.0 起确认接口没有理由字段：多发的 `comment` 被忽略，不进库、不进事件，也不报错。
    const response = await decide(harness.app, payload.confirmationId, { decision: 'reject', comment: '要同时派单' })
    expect(response.statusCode).toBe(202)
    expect(response.json()).toMatchObject({ confirmationId: payload.confirmationId, decision: 'reject' })

    await harness.hub.shutdown(2000)

    expect(harness.requests).toHaveLength(0)
    // 驳回的答复先交出去、abort 挂在 tool.end 之后：这次调用拿到的是「被驳回」，
    // 而不是被中止（abort 再早一步就会被 gate 的 onAbort 抢答，改写成 CANCELLED）。
    expect(harness.results).toHaveLength(1)
    expect(harness.results[0].ok).toBe(false)
    if (!harness.results[0].ok) {
      expect(harness.results[0].code).toBe('CONFIRMATION_REJECTED')
      expect(harness.results[0].reason).toBe('CONFIRMATION_REJECTED_BY_ACTOR')
    }

    // 旧断言是 Failed：那是「驳回 = 一次失败的工具调用」的语义；现在驳回就是终结这次 run，
    // Cancelled 且不带 errorCode 才是真相（它不是系统故障）。
    const saved = await harness.store.get(RUN_ID)
    expect(saved?.status).toBe('Cancelled')
    expect(saved?.errorCode).toBeUndefined()

    const ends = (await harness.store.events(RUN_ID)).filter((event) => event.type === 'run.end')
    expect(ends).toHaveLength(1)
    expect(ends[0].payload).toEqual({ status: 'cancelled', reason: 'user_rejected' })

    // 再裁决一次拿回当时的结论与意见：同一确认只能裁决一次。
    const again = await harness.store.decideConfirmation(payload.confirmationId, 'confirm', new Date().toISOString())
    expect(again.applied).toBe(false)
    // 旧断言是 'comment' 且带理由：现在库里只有 `reject`，理由一栏不再写入。
    expect(again.record?.decision).toBe('reject')
    // 理由一栏已随列一起删除：记录上根本不该再有这个字段。
    expect(Object.hasOwn(again.record ?? {}, 'comment')).toBe(false)
  })

  it('a capset summaryTemplate renders the summary and receives the redacted args', async () => {
    const harness = createHarness({ summaryTemplate: '确认关闭 {{items.0.alarmId}}，令 `{{token}}` 作废（{{missingKey}}）' })
    await harness.start()

    const payload = await waitForConfirmation(harness.hub)
    expect(payload.summary).toBe('确认关闭 A001，令 `***` 作废（{{missingKey}}）')

    const response = await decide(harness.app, payload.confirmationId, { decision: 'reject' })
    expect(response.statusCode).toBe(202)
    await harness.hub.shutdown(2000)
  })

  it('renderSummary: an empty template yields no summary and unmatched placeholders stay as written', () => {
    expect(renderSummary(undefined, { a: 1 })).toBeUndefined()
    expect(renderSummary('   ', { a: 1 })).toBeUndefined()
    expect(renderSummary('关闭 {{a}} / {{nope}}', { a: 1 })).toBe('关闭 1 / {{nope}}')
    // 对象值走 JSON：不展开成 `[object Object]`，排查时还能看出结构。
    expect(renderSummary('{{a}}', { a: { b: 2 } })).toBe('{"b":2}')
  })
})

describe('in-session confirmation: people and time', () => {
  it('a timeout records expired and the runtime receives expired instead of waiting forever', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({
      store,
      confirmations: {
        ttlMs: 20,
        mint: (binding, ttlMinutes) => signConfirmation({ ...binding, exp: confirmationExpiry(Date.now(), ttlMinutes) }, SECRET),
        redactArgs: (args) => redact(args).value,
      },
    })

    let captured = ''
    const decision = await new Promise<ConfirmationReply>((resolve, reject) => {
      const task = async (): Promise<void> => {
        const session = await hub.beginConfirmation({
          runId: RUN_ID,
          stepIndex: 1,
          tool: 'alarm.close',
          riskLevel: 'R2',
          args: ARGS,
          argsHash: confirmationArgsDigest(ARGS),
          actorId: 'u1',
        })
        if (session === undefined) {
          reject(new Error('没能进入等待'))
          return
        }
        captured = session.confirmationId
        resolve(await session.wait)
      }
      void hub.start(RUN_ID, '关闭报警', { id: 'u1' }, task).catch(reject)
    })

    expect(decision).toEqual({ kind: 'expired' })
    // 记录里的结论也必须落成 expired，而不是一条永远「还在等」的行。
    const again = await store.decideConfirmation(captured, 'confirm', new Date().toISOString())
    expect(again.applied).toBe(false)
    expect(again.record?.decision).toBe('expired')
  })

  it('an expired card whose task never emits run.end still settles as Cancelled, not Completed', async () => {
    // 到期已经 abort 了这条 run，但如果任务自己没来得及发 run.end，
    // 收口就不能默认「什么都没说 = 成功」——那会把一次到期记成 Completed。
    const store = new MemoryRunStore()
    const hub = new RunHub({
      store,
      confirmations: { ttlMs: 20, mint: () => 'unused', redactArgs: (args) => args },
    })

    await hub.start(RUN_ID, '关闭报警', { id: 'u1' }, async (): Promise<void> => {
      const session = await hub.beginConfirmation({
        runId: RUN_ID,
        stepIndex: 1,
        tool: 'alarm.close',
        riskLevel: 'R2',
        args: ARGS,
        argsHash: confirmationArgsDigest(ARGS),
        actorId: 'u1',
      })
      await session?.wait
      // 到此直接返回：没有 run.end，也没有 error 帧。
    })
    await hub.shutdown(2000)

    const run = await store.get(RUN_ID)
    expect(run?.status).toBe('Cancelled')
    expect(run?.errorCode).toBeUndefined()
    // 任务一个字都没发，所以事件里也就没有 run.end。
    expect((await store.events(RUN_ID)).map((event) => event.type)).not.toContain('run.end')
  })

  it('without a confirmation gate there is no wait: no record, no transition, and the call returns as cancelled', async () => {
    // 接缝缺失时若照旧进入等待，脱敏器与铸牌都不在，`args_redacted` 只能落原文——
    // 列名叫 redacted 而内容是原文，比不支持确认更糟。
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })

    let outcome: unknown = 'unset'
    // `start` 只负责登记并把 run 跑起来（`state.finished` 才是那次执行），所以这里等收口。
    await hub.start(RUN_ID, '关闭报警', { id: 'u1' }, async (): Promise<void> => {
      outcome = await hub.beginConfirmation({
        runId: RUN_ID,
        stepIndex: 1,
        tool: 'alarm.close',
        riskLevel: 'R2',
        args: ARGS,
        argsHash: confirmationArgsDigest(ARGS),
        actorId: 'u1',
      })
    })
    await hub.shutdown(2000)

    expect(outcome).toBeUndefined()
    // 没有记录，也就没有「永远在等」的行。
    expect(await store.listPendingConfirmations(RUN_ID)).toHaveLength(0)
    const run = await store.get(RUN_ID)
    expect(run?.status).not.toBe('AwaitingConfirmation')
  })
  it('a confirmation expiring emits confirmation.expired with the stored fields, before that call fails', async () => {
    const harness = createHarness({ ttlMs: 30 })
    await harness.start()

    // 在事件到达的那一刻数一下「结果已经落地了没有」：这条事件的意义是「先让事件流说话」，
    // 等到调用失败返回再发，弹窗就只能在用户下一次操作时才知道过期。
    const observed: Array<{ payload: ConfirmationExpiredPayload; resultsSoFar: number }> = []
    const subscription = await harness.hub.subscribe(RUN_ID, 'u1')
    expect(subscription).toBeDefined()
    subscription?.attach(
      (event) => {
        if (event.type === 'confirmation.expired') observed.push({ payload: event.payload as ConfirmationExpiredPayload, resultsSoFar: harness.results.length })
      },
      () => {}
    )

    await harness.hub.shutdown(2000)
    subscription?.unsubscribe()

    expect(observed).toHaveLength(1)
    const { payload } = observed[0]
    expect(observed[0].resultsSoFar).toBe(0)
    expect(payload.stepIndex).toBe(1)
    expect(payload.tool).toBe('alarm.close')

    // 载荷里的三个字段必须与落表记录同源，而不是重新算一遍。
    const readBack = await harness.store.decideConfirmation(payload.confirmationId, 'confirm', new Date().toISOString())
    expect(readBack.applied).toBe(false)
    expect(readBack.record?.decision).toBe('expired')
    expect(readBack.record?.stepIndex).toBe(payload.stepIndex)
    expect(readBack.record?.tool).toBe(payload.tool)

    // 事件先说话，答复随后交回调用（到期即拒绝），abort 挂在 tool.end 之后：
    // 这次调用拿到的是「等超时了」，run.end 再补上这一来由。
    expect(harness.results[0].ok).toBe(false)
    if (!harness.results[0].ok) {
      expect(harness.results[0].code).toBe('CONFIRMATION_EXPIRED')
      expect(harness.results[0].reason).toBe('CONFIRMATION_WAIT_EXPIRED')
    }

    // 落库顺序也要对：过期事件必须排在 run.end 之前，否则前端可能在收弹窗时读不到它。
    const stored = await harness.store.events(RUN_ID)
    const types = stored.map((event) => event.type)
    expect(types.indexOf('confirmation.expired')).toBeGreaterThanOrEqual(0)
    expect(types.indexOf('confirmation.expired')).toBeLessThan(types.indexOf('run.end'))

    const ends = stored.filter((event) => event.type === 'run.end')
    expect(ends).toHaveLength(1)
    expect(ends[0].payload).toEqual({ status: 'cancelled', reason: 'confirmation_expired' })
  })

  it('cancelling a run does not emit confirmation.expired, since run.end says it', async () => {
    const harness = createHarness({ ttlMs: 60_000 })
    await harness.start()
    await waitForConfirmation(harness.hub)

    expect(await harness.hub.cancel(RUN_ID, 'u1')).toBe('accepted')
    await harness.hub.shutdown(2000)

    const events = await harness.store.events(RUN_ID)
    expect(events.map((event) => event.type)).toContain('confirmation.required')
    expect(events.map((event) => event.type)).not.toContain('confirmation.expired')
    // 挂起的那次调用必须被结掉，否则循环不结束。
    expect(harness.decisions).toEqual([{ kind: 'cancelled' }])
  })

  it('the run timeout is paused during the wait: no error{TIMEOUT} on expiry, and the run settles after confirming', async () => {
    const harness = createHarness({ ttlMs: 60_000 })
    await harness.start({ timeoutMs: 40 })
    const payload = await waitForConfirmation(harness.hub)

    // 等过原截止时间：暂停语义下这段时间不计入 run 的墙钟，run 不该被 abort。
    await new Promise((resolve) => setTimeout(resolve, 150))

    const events = await harness.store.events(RUN_ID)
    expect(events.map((event) => event.type)).not.toContain('confirmation.expired')
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    expect(harness.decisions).toEqual([])
    expect((await harness.store.get(RUN_ID))?.status).toBe('AwaitingConfirmation')

    await decide(harness.app, payload.confirmationId, { decision: 'confirm' })
    await harness.hub.shutdown(2000)

    const saved = await harness.store.get(RUN_ID)
    expect(saved?.status).toBe('Completed')
    expect(saved?.errorCode).toBeUndefined()
  })

  it('the expiresAt from the gate wins over the default TTL, so the caller decides how long to wait', async () => {
    const store = new MemoryRunStore()
    const minted: Array<{ stepIndex: number; ttlMinutes: number }> = []
    const hub = new RunHub({
      store,
      confirmations: {
        ttlMs: 60_000,
        mint: (binding, ttlMinutes) => {
          minted.push({ stepIndex: binding.stepIndex, ttlMinutes })
          return signConfirmation({ ...binding, exp: confirmationExpiry(Date.now(), ttlMinutes) }, SECRET)
        },
        redactArgs: (args) => redact(args).value,
      },
    })

    let release: () => void = () => {}
    const parked = new Promise<void>((resolve) => {
      release = resolve
    })
    await hub.start(RUN_ID, '关闭报警', { id: 'u1' }, async () => {
      await parked
    })

    // 提示值是 +90 秒：按缺省 TTL（60 秒）算会得到 1 分钟，按提示值算是 2 分钟。
    const hint = new Date(Date.now() + 90_000).toISOString()
    const session = await hub.beginConfirmation({
      runId: RUN_ID,
      stepIndex: 1,
      tool: 'alarm.close',
      riskLevel: 'R2',
      args: ARGS,
      argsHash: confirmationArgsDigest(ARGS),
      actorId: 'u1',
      expiresAt: hint,
    })
    expect(session?.expiresAt).toBe(hint)

    const confirmationId = session?.confirmationId ?? ''
    expect((await hub.decideConfirmation(RUN_ID, confirmationId, 'confirm', 'u1')).outcome).toBe('accepted')
    expect(minted).toEqual([{ stepIndex: 1, ttlMinutes: 2 }])

    release()
    await hub.shutdown(2000)
  })

  it('confirming after expiry mints nothing and refuses as expired instead of handing out a token that cannot verify', async () => {
    const store = new MemoryRunStore()
    const minted: string[] = []
    const hub = new RunHub({
      store,
      confirmations: {
        ttlMs: 60_000,
        mint: (binding, ttlMinutes) => {
          minted.push(`${binding.toolName}@${binding.stepIndex}`)
          return signConfirmation({ ...binding, exp: confirmationExpiry(Date.now(), ttlMinutes) }, SECRET)
        },
        redactArgs: (args) => redact(args).value,
      },
    })

    let captured = ''
    let expiresAt = ''
    let decision: ConfirmationReply | undefined
    const task = async (): Promise<void> => {
      const session = await hub.beginConfirmation({
        runId: RUN_ID,
        stepIndex: 1,
        tool: 'alarm.close',
        riskLevel: 'R2',
        args: ARGS,
        argsHash: confirmationArgsDigest(ARGS),
        actorId: 'u1',
      })
      if (session === undefined) return
      captured = session.confirmationId
      expiresAt = session.expiresAt
      decision = await session.wait
    }
    void hub.start(RUN_ID, '关闭报警', { id: 'u1' }, task)
    await waitFor(() => (captured === '' ? undefined : captured), 'confirmationId')

    // 只把墙上的时钟推过 expiresAt，不推定时器：这正是「超时回调还没轮到、人已经点了确认」的窗口。
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(Date.parse(expiresAt) + 1_000))
      const result = await hub.decideConfirmation(RUN_ID, captured, 'confirm', 'u1')
      expect(result).toEqual({ outcome: 'already_decided', decision: 'expired' })
      expect(minted).toEqual([])
    } finally {
      vi.useRealTimers()
    }

    await hub.shutdown(2000)
    // 运行时拿到的是「过期」而不是「确认了」：否则它会拿一张铸不出来的令牌去出站。
    expect(decision).toEqual({ kind: 'expired' })
    const record = await store.pendingConfirmationById(captured)
    expect(record).toBeUndefined()
  })

  it('deciding twice keeps the first verdict and returns it unchanged', async () => {
    const harness = createHarness()
    await harness.start()

    const payload = await waitForConfirmation(harness.hub)
    expect((await decide(harness.app, payload.confirmationId, { decision: 'confirm' })).statusCode).toBe(202)

    const second = await decide(harness.app, payload.confirmationId, { decision: 'reject' })
    expect(second.statusCode).toBe(409)
    expect(second.json()).toEqual({ error: 'confirmation_already_decided', decision: 'confirm' })

    await harness.hub.shutdown(2000)
  })

  it('a run owned by someone else, an unknown confirmation, and an illegal decision each fail distinctly', async () => {
    const harness = createHarness()
    await harness.start()
    const payload = await waitForConfirmation(harness.hub)

    // 别人的 run 与「查无此确认」返回同一个 404：两者都是「你看不到这个东西」，
    // 分开报会把「这个 confirmationId 存在」这件事漏给不该知道的人。
    const foreign = await decide(harness.app, payload.confirmationId, { decision: 'confirm' }, bob)
    expect(foreign.statusCode).toBe(404)
    expect(foreign.json()).toEqual({ error: 'confirmation_not_found' })

    const missing = await decide(harness.app, `missing-${randomUUID()}`, { decision: 'confirm' })
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toEqual({ error: 'confirmation_not_found' })

    const invalid = await decide(harness.app, payload.confirmationId, { decision: 'approve' })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json()).toMatchObject({ error: 'invalid_decision' })

    // 旧用例测过「comment 不能超过 500 字符」：0.3.0 起这个字段整个没有语义了，
    // 超长也照样忽略——不报 400，更不许因为一个多余字段把用户的裁决挡回去。
    // 这一次调用就是那张卡的驳回本身。
    const tooLong = await decide(harness.app, payload.confirmationId, { decision: 'reject', comment: 'x'.repeat(501) })
    expect(tooLong.statusCode).toBe(202)
    expect(tooLong.json()).toMatchObject({ decision: 'reject' })

    // 同一张卡再裁决一次：仍然 409，而且理由一栏从头到尾都是空的。
    const twice = await decide(harness.app, payload.confirmationId, { decision: 'reject' })
    expect(twice.statusCode).toBe(409)
    await harness.hub.shutdown(2000)
    expect(Object.hasOwn((await harness.store.pendingConfirmationById(payload.confirmationId)) ?? {}, 'comment')).toBe(false)
  })
})

describe('in-session confirmation: cancellation and dangling promises', () => {
  it('cancelling during the wait settles the gate promise and closes the run as Cancelled', async () => {
    const harness = createHarness()
    await harness.start()
    await waitForConfirmation(harness.hub)

    const response = await harness.app.inject({ method: 'POST', url: `/runs/${RUN_ID}/cancel`, headers: alice })
    expect(response.statusCode).toBe(202)

    // 这一行如果挂住，就是「悬空 Promise」：那次调用永远等不到结论，run 也收不了尾。
    await harness.hub.shutdown(2000)

    expect(harness.results).toHaveLength(1)
    expect(harness.results[0].ok).toBe(false)
    if (!harness.results[0].ok) expect(harness.results[0].code).toBe('CONFIRMATION_CANCELLED')
    expect((await harness.store.get(RUN_ID))?.status).toBe('Cancelled')
  })

  it('a waiting confirmation is not closed by the run timeout: only a decision, a cancel, or card expiry may close it', async () => {
    const harness = createHarness({ ttlMs: 60_000 })
    await harness.start({ timeoutMs: 40 })
    await waitForConfirmation(harness.hub)

    // 旧语义下这里会等来「超时结掉确认 + Failed/TIMEOUT」；现在等待暂停墙钟，两种都不该发生。
    await harness.hub.shutdown(2000)

    expect(harness.decisions).toEqual([])
    const saved = await harness.store.get(RUN_ID)
    expect(saved?.status).toBe('AwaitingConfirmation')
    expect(saved?.errorCode).toBeUndefined()

    // 悬空 Promise 的出口仍在：取消必须让那次调用落地并收口。
    await harness.hub.cancel(RUN_ID, 'u1')
    await harness.hub.shutdown(2000)
    expect(harness.decisions).toEqual([{ kind: 'cancelled' }])
    expect((await harness.store.get(RUN_ID))?.status).toBe('Cancelled')
  })

  it('cancelling during the wait leaves the record undecided: nobody has decided anything', async () => {
    const harness = createHarness()
    await harness.start()
    const payload = await waitForConfirmation(harness.hub)

    await harness.hub.cancel(RUN_ID, 'u1')
    await harness.hub.shutdown(2000)

    // 这一行是缺陷的靶心：把取消写成 `cancel` 会让这条记录从此回答「已经有人裁决过」，
    // 而事实是没人处理它——它只是随 run 一起结束了。
    const saved = await harness.store.pendingConfirmationById(payload.confirmationId)
    // 必须先证明「记录还在」：`pendingConfirmationById` 会过滤已裁决行，缺陷存在时它返回
    // `undefined`，下面三条 `saved?.x` 全部恒真，用例等于没测。
    expect(saved).toBeDefined()
    expect(saved?.id).toBe(payload.confirmationId)
    expect(saved?.decision).toBeUndefined()
    expect(Object.hasOwn(saved ?? {}, 'comment')).toBe(false)
    expect(saved?.decidedAt).toBeUndefined()
    expect((await harness.store.get(RUN_ID))?.status).toBe('Cancelled')
  })

  it('a decision that arrives after the run was cancelled is refused and does not decide the record', async () => {
    const harness = createHarness()
    await harness.start()
    const payload = await waitForConfirmation(harness.hub)
    await harness.hub.cancel(RUN_ID, 'u1')
    await harness.hub.shutdown(2000)

    const late = await decide(harness.app, payload.confirmationId, { decision: 'confirm' })
    expect(late.statusCode).toBe(404)
    expect(late.json()).toMatchObject({ error: 'confirmation_not_found' })

    // 拒绝是拒绝，不是「替他记一笔」：记录必须还是没被裁决，也不能因为这次请求变成 expired。
    const saved = await harness.store.pendingConfirmationById(payload.confirmationId)
    expect(saved?.decision).toBeUndefined()
  })

  it('confirmation.required stays readable from the history endpoint after the run ends, matching the record', async () => {
    const harness = createHarness()
    await harness.start()
    const payload = await waitForConfirmation(harness.hub)
    await decide(harness.app, payload.confirmationId, { decision: 'confirm' })
    await harness.hub.shutdown(2000)

    const history = await harness.app.inject({ method: 'GET', url: `/runs/${RUN_ID}/events/history`, headers: alice })
    expect(history.statusCode).toBe(200)
    const items = history.json().items as Array<{ type: string; payload: { confirmationId?: string; stepIndex?: number } }>
    const event = items.find((item) => item.type === 'confirmation.required')
    expect(event?.payload).toMatchObject({ confirmationId: payload.confirmationId, stepIndex: payload.stepIndex })
  })
})

describe('createConfirmationGate uses one session for both events and bookkeeping', () => {
  const request = {
    runId: RUN_ID,
    stepIndex: 7,
    tool: 'alarm.close',
    riskLevel: 'R2' as const,
    args: ARGS,
    argsHash: confirmationArgsDigest(ARGS),
    actorId: 'u1',
    // runtime 的契约要求这两项：等待有边界（`signal` 可中止、`expiresAt` 是截止）。
    // 门本身不读 `expiresAt`（过期由服务端记录决定），这里给一个不会被触发的值即可。
    signal: new AbortController().signal,
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  }

  function session() {
    const decision: ConfirmationReply = { kind: 'token', token: 'signed' }
    return {
      confirmationId: 'conf-1',
      // 故意与请求里的 7 不同：事件必须取 session 的号，不能拿请求里的重算。
      stepIndex: 8,
      tool: 'alarm.close',
      riskLevel: 'R2' as const,
      argsRedacted: { token: '***' },
      summary: '调用 alarm.close',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      wait: Promise.resolve(decision),
    }
  }

  const sink = {
    emit: (type: 'confirmation.required', payload: unknown) => ({ v: 1 as const, seq: 9, runId: RUN_ID, type, at: new Date().toISOString(), payload }),
  }

  it('emitted event fields come from the session, and the returned decision is the session decision', async () => {
    const emitted: Array<{ type: string; payload: Record<string, unknown> }> = []
    const gate = createConfirmationGate({
      runId: RUN_ID,
      sessions: { beginConfirmation: async () => session() } as unknown as ConfirmationSessions,
      sink: sink as never,
      emit: (envelope) => emitted.push({ type: envelope.type, payload: envelope.payload as Record<string, unknown> }),
      signal: new AbortController().signal,
    })

    await expect(gate.request(request)).resolves.toEqual({ kind: 'token', token: 'signed' })
    expect(emitted).toHaveLength(1)
    expect(emitted[0].type).toBe('confirmation.required')
    expect(emitted[0].payload).toMatchObject({ confirmationId: 'conf-1', stepIndex: 8, tool: 'alarm.close', riskLevel: 'R2' })
    // 事件里的入参用 session 那份（已脱敏），不是请求里的原文。
    expect(JSON.stringify(emitted[0].payload)).not.toContain('sk-live-confirmation')
  })

  it('an aborted run stops bothering people, and a call that never reached the wait returns as cancelled', async () => {
    const aborted = new AbortController()
    aborted.abort('cancelled')

    const gate = createConfirmationGate({
      runId: RUN_ID,
      sessions: {
        beginConfirmation: async () => {
          throw new Error('不该被调用')
        },
      },
      sink: sink as never,
      emit: () => {},
      signal: aborted.signal,
    })
    await expect(gate.request(request)).resolves.toEqual({ kind: 'cancelled' })

    const notStarted = createConfirmationGate({
      runId: RUN_ID,
      sessions: { beginConfirmation: async () => undefined },
      sink: sink as never,
      emit: () => {},
      signal: new AbortController().signal,
    })
    await expect(notStarted.request(request)).resolves.toEqual({ kind: 'cancelled' })
  })

  it('aborting the run during the wait settles the gate as cancelled right away instead of waiting for the ttl', async () => {
    // 生产实现必须响应 `signal`（S2 的契约）：只靠 runtime 侧兜底等于把等待交给超时，
    // 用户点了取消却要等 120 秒才看到结果。
    const controller = new AbortController()
    let released: (() => void) | undefined
    const gate = createConfirmationGate({
      runId: RUN_ID,
      sessions: {
        beginConfirmation: async () => ({
          ...session(),
          // 永不自结算：这条用例只测 gate 自己会不会在 abort 时收口。
          wait: new Promise<ConfirmationReply>((resolve) => {
            released = () => resolve({ kind: 'expired' })
          }),
        }),
      },
      sink: sink as never,
      emit: () => {},
      signal: controller.signal,
    })

    const started = Date.now()
    const pending = gate.request(request)
    // 让 gate 先进入等待（`beginConfirmation` 是异步的），再中止。
    await new Promise((resolve) => setTimeout(resolve, 10))
    controller.abort('cancelled')

    await expect(pending).resolves.toEqual({ kind: 'cancelled' })
    expect(Date.now() - started).toBeLessThan(1000)
    // 收口仍然是同一条取消出口：事后 session 自己结算也不会改写结果。
    released?.()
  })
})

/** 与生产同源的铸牌/脱敏装配，只把 store 与 runId 交给调用方。 */
function buildHub(store: RunStore, minted: Array<{ stepIndex: number; ttlMinutes: number }>): RunHub {
  return new RunHub({
    store,
    confirmations: {
      mint: (binding, ttlMinutes) => {
        minted.push({ stepIndex: binding.stepIndex, ttlMinutes })
        return signConfirmation({ ...binding, exp: confirmationExpiry(Date.now(), ttlMinutes) }, SECRET)
      },
      redactArgs: (args) => redact(args).value,
      summarize: (input) => renderSummary(undefined, input.argsRedacted),
    },
  })
}

/** 一个只发 run.start、然后一直等到被中止的任务：给「直接调 beginConfirmation」的用例留出 run 状态。 */
function idleTask(runId: string, actorId: string) {
  return async (_prompt: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal): Promise<void> => {
    emit({
      v: 1,
      seq: 1,
      runId,
      type: 'run.start',
      at: new Date().toISOString(),
      payload: { conversationId: runId, actor: { id: actorId, name: actorId } },
    } as SseEnvelope)
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve()
        return
      }
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
    emit({ v: 1, seq: 2, runId, type: 'run.end', at: new Date().toISOString(), payload: { status: 'cancelled' } } as SseEnvelope)
  }
}

/** 一张卡片后收口的任务：用来在同一个 store 上造出「两个 run 各有一张待决卡」。 */
function cardTask(runId: string, actorId: string, hub: RunHub, awaited: ConfirmationReply[]) {
  return async (_prompt: string, emit: (envelope: SseEnvelope) => void, signal: AbortSignal): Promise<void> => {
    let seq = 0
    const send = (type: SseEnvelope['type'], payload: unknown): void => {
      seq += 1
      emit({ v: 1, seq, runId, type, at: new Date().toISOString(), payload } as SseEnvelope)
    }
    send('run.start', { conversationId: runId, actor: { id: actorId, name: actorId } })

    const session = await hub.beginConfirmation({
      runId,
      stepIndex: 1,
      tool: 'alarm.close',
      riskLevel: 'R2',
      args: ARGS,
      argsHash: confirmationArgsDigest(ARGS),
      actorId,
    })
    if (session === undefined) {
      send('run.end', { status: 'cancelled' })
      return
    }
    const decision = await session.wait
    awaited.push(decision)
    send('tool.end', { toolCallId: 'call-1', toolName: 'alarm.close', ok: decision.kind === 'token' })
    const outcome = resolveTerminalOutcome({ aborted: signal.aborted, reason: signal.reason, attempted: 1, succeeded: decision.kind === 'token' ? 1 : 0 })
    send('run.end', outcome.reason === undefined ? { status: outcome.status } : { status: outcome.status, reason: outcome.reason })
  }
}

/**
 * 等到 Hub 真正把 run 跑起来：`start()` 返回时 `#run` 才刚被排上（状态还是 Created），
 * 紧接着 `beginConfirmation` 会撞上状态机。判据用「不再是 Created」而不是「就是 Running」，
 * 因为卡片可能在两次轮询之间就已把状态推进到 AwaitingConfirmation。
 */
async function untilStarted(store: RunStore, runId: string): Promise<void> {
  const deadline = Date.now() + 2000
  for (;;) {
    if ((await store.get(runId))?.status !== 'Created') return
    if (Date.now() > deadline) throw new Error(`等待超时：${runId} 没有启动`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** 等到某个 run 落下一张待决确认卡，返回那条记录。 */
async function untilPending(store: RunStore, runId: string): Promise<{ id: string; runId: string; decision?: string }> {
  const deadline = Date.now() + 2000
  for (;;) {
    const [record] = await store.listPendingConfirmations(runId)
    if (record !== undefined) return record
    if (Date.now() > deadline) throw new Error(`等待超时：${runId} 没有待决确认`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

class FlakyDecisionStore extends MemoryRunStore {
  /** 接下来多少次 `decideConfirmation` 直接抛错（模拟撞锁）。 */
  failDecisions = 0

  override async decideConfirmation(...args: Parameters<MemoryRunStore['decideConfirmation']>) {
    if (this.failDecisions > 0) {
      this.failDecisions -= 1
      throw new Error('SQLITE_BUSY: database is locked')
    }
    return super.decideConfirmation(...args)
  }
}

describe('in-session confirmation: write semantics for ownership, write failures, and concurrency', () => {
  it('posting a confirmation id that belongs to another run to your own run returns 404 and leaves that record pending', async () => {
    const store = new MemoryRunStore()
    const minted: Array<{ stepIndex: number; ttlMinutes: number }> = []
    const decisionsA: ConfirmationReply[] = []
    const decisionsB: ConfirmationReply[] = []
    const hubA = buildHub(store, minted)
    const hubB = buildHub(store, minted)

    await hubA.start('run-a', 'alice', { id: 'u1', name: 'alice' }, cardTask('run-a', 'u1', hubA, decisionsA))
    await hubB.start('run-b', 'bob', { id: 'u2', name: 'bob' }, cardTask('run-b', 'u2', hubB, decisionsB))
    // start() 只把 #run 排上，任务真正开跑前状态还是 Created。
    await untilStarted(store, 'run-a')
    await untilStarted(store, 'run-b')

    const cardB = await untilPending(store, 'run-b')
    const confirmationIdB = cardB.id

    // u1 用自己的 run-a 路径 + run-b 的确认 id：归属不符，与「查无此确认」同一个 404。
    const foreign = await hubA.decideConfirmation('run-a', confirmationIdB, 'confirm', 'u1')
    expect(foreign).toEqual({ outcome: 'confirmation_not_found' })

    // 关键断言：对方那条记录没有被改成 expired——否则 run-b 的定时器到点会以为「别人已裁决」
    // 直接 return，那条 run 就卡在 AwaitingConfirmation 直到人工取消。
    const recordB = await store.pendingConfirmationById(confirmationIdB)
    expect(recordB?.runId).toBe('run-b')
    expect(recordB?.decision).toBeUndefined()
    expect((await store.listPendingConfirmations('run-b')).map((record) => record.id)).toEqual([confirmationIdB])
    expect(decisionsB).toEqual([])

    // run-b 的卡片还能正常裁决，证明它没被那次跨 run 探针毁掉。
    expect(await hubB.decideConfirmation('run-b', confirmationIdB, 'confirm', 'u2')).toMatchObject({ outcome: 'accepted' })

    await hubA.cancel('run-a', 'u1')
    await hubA.shutdown(2000)
    await hubB.shutdown(2000)
  })

  it('a minted token with a locked decision write returns 503 rather than 500 and mints no second token', async () => {
    const store = new FlakyDecisionStore()
    store.failDecisions = 1
    const harness = createHarness({ store })
    await harness.start()
    const payload = await waitForConfirmation(harness.hub)

    const failed = await decide(harness.app, payload.confirmationId, { decision: 'confirm' })
    expect(failed.statusCode).toBe(503)
    expect(failed.json()).toMatchObject({ error: 'confirmation_unavailable' })
    // 这次调用只铸了一枚：写库失败后没有重试铸牌，也没有把令牌交出去。
    expect(harness.minted).toHaveLength(1)
    expect((await store.pendingConfirmationById(payload.confirmationId))?.decision).toBeUndefined()

    // 记录仍在等，所以「修好之后重试」是真的能过——503 说的是「稍后重试」，不是「作废」。
    const retry = await decide(harness.app, payload.confirmationId, { decision: 'confirm' })
    expect(retry.statusCode).toBe(202)
    expect(harness.minted).toHaveLength(2)
    await harness.hub.shutdown(2000)
  })

  it('concurrent begins attach one pending card per run', async () => {
    const store = new MemoryRunStore()
    const minted: Array<{ stepIndex: number; ttlMinutes: number }> = []
    const hub = buildHub(store, minted)
    await hub.start('run-1', 'alice', { id: 'u1', name: 'alice' }, idleTask('run-1', 'u1'))
    await untilStarted(store, 'run-1')

    const request = {
      runId: 'run-1',
      stepIndex: 1,
      tool: 'alarm.close',
      riskLevel: 'R2' as const,
      args: ARGS,
      argsHash: confirmationArgsDigest(ARGS),
      actorId: 'u1',
    }
    const [first, second] = await Promise.all([hub.beginConfirmation(request), hub.beginConfirmation(request)])

    expect([first, second].filter((session) => session !== undefined)).toHaveLength(1)
    expect(await store.listPendingConfirmations('run-1')).toHaveLength(1)

    const session = first ?? second
    await hub.decideConfirmation('run-1', session!.confirmationId, 'reject', 'u1')
    await hub.shutdown(2000)
  })
})

/**
 * 记录每一次状态迁移的 store。
 *
 * `resumeAfterConfirmation` 是确认收尾里唯一会写 `Running` 的路径，而 `#transition` 只写库、
 * 不发事件（服务端没有 `task.update` 生产者），所以「有没有回到 Running」只能从写口看。
 */
class TransitionRecorder extends MemoryRunStore {
  readonly transitions: Array<{ runId: string; status: TaskStatus }> = []

  override async updateStatus(...args: Parameters<MemoryRunStore['updateStatus']>): Promise<void> {
    this.transitions.push({ runId: args[0], status: args[1] })
    return super.updateStatus(...args)
  }
}

describe('the confirmation endpoint speaks exactly two keys', () => {
  it('the write vocabulary is the spec three words and the record vocabulary keeps the legacy words readable', () => {
    // 写侧词表只有一个真相源（spec）：三个词，旧词一条都不许回来。
    // 去掉 'reject' 时 tsc 也会红（写库参数收窄成三值联合），但这里要让它运行时也红。
    expect(CONFIRMATION_DECISIONS).toEqual(['confirm', 'reject', 'expired'])
    // comment / cancel 是老行里的词：读侧全集必须仍然认得出，否则界面上变成「未知结论」。
    expect(CONFIRMATION_RECORD_KINDS).toEqual(expect.arrayContaining(['comment', 'cancel', 'expired']))
    // 两套词不许混：记录全集不是写词表。
    expect(CONFIRMATION_DECISIONS).not.toContain('comment')
    expect(CONFIRMATION_DECISIONS).not.toContain('cancel')
  })

  it('reject is accepted and the 202 echoes the normalized decision', async () => {
    const harness = createHarness()
    await harness.start()
    const payload = await waitForConfirmation(harness.hub)

    const response = await decide(harness.app, payload.confirmationId, { decision: 'reject' })
    expect(response.statusCode).toBe(202)
    expect(response.json()).toEqual({ confirmationId: payload.confirmationId, decision: 'reject', expiresAt: payload.expiresAt })

    await harness.hub.shutdown(2000)
  })

  it('reject needs no reason: an empty body is enough', async () => {
    const harness = createHarness()
    await harness.start()
    const payload = await waitForConfirmation(harness.hub)

    const response = await decide(harness.app, payload.confirmationId, { decision: 'reject' })
    expect(response.statusCode).toBe(202)

    await harness.hub.shutdown(2000)
    // 不带理由也照样落成裁决：理由是可选的，不是驳回的前提。
    const again = await harness.store.decideConfirmation(payload.confirmationId, 'confirm', new Date().toISOString())
    expect(again.record?.decision).toBe('reject')
    // 理由一栏已随列一起删除：记录上根本不该再有这个字段。
    expect(Object.hasOwn(again.record ?? {}, 'comment')).toBe(false)
  })

  it('the comment decision word is gone: it is a 400 and nothing moves', async () => {
    const harness = createHarness()
    await harness.start()
    const payload = await waitForConfirmation(harness.hub)

    // 0.3.0 起了：`comment` 不再是 decision 的值（字段仍在，只是必须与 `reject` 一起传）。
    // 旧断言期待 202 且折成 reject——那是别名还活着的语义，现在已经作废。
    const response = await decide(harness.app, payload.confirmationId, { decision: 'comment', comment: '  ' })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toMatchObject({ error: 'invalid_decision' })
    expect((response.json() as { message: string }).message).toContain('confirm 或 reject')

    // 400 没有动那张卡：它还在等，库里这一行的 decision 仍是 NULL。
    const pending = await harness.store.listPendingConfirmations(RUN_ID)
    expect(pending.map((record) => record.id)).toContain(payload.confirmationId)
    expect((await harness.store.pendingConfirmationById(payload.confirmationId))?.decision).toBeUndefined()

    // run 也还在跑：没有工具结果、没有 run.end，任务没有被 abort。
    expect(harness.results).toHaveLength(0)
    expect((await harness.store.get(RUN_ID))?.status).toBe('AwaitingConfirmation')
    expect((await harness.store.events(RUN_ID)).filter((event) => event.type === 'run.end')).toHaveLength(0)

    await harness.hub.shutdown(2000)
  })

  it('cancel is not a decision word here: it is a 400 and the cancel endpoint still stops the run', async () => {
    const harness = createHarness()
    await harness.start()
    const payload = await waitForConfirmation(harness.hub)

    const canceled = await decide(harness.app, payload.confirmationId, { decision: 'cancel' })
    expect(canceled.statusCode).toBe(400)
    expect(canceled.json()).toMatchObject({ error: 'invalid_decision' })
    // 400 没有动那张卡：取消必须从它自己的端点走。
    expect(await harness.store.pendingConfirmationById(payload.confirmationId)).toBeDefined()

    const stop = await harness.app.inject({ method: 'POST', url: `/runs/${RUN_ID}/cancel`, headers: alice })
    expect(stop.statusCode).toBe(202)
    await harness.hub.shutdown(2000)
    expect((await harness.store.get(RUN_ID))?.status).toBe('Cancelled')
  })
})

describe('the three ways a run ends as Cancelled carry distinct reasons', () => {
  async function reasonOf(options: { readonly ttlMs?: number }, act: (harness: Harness, confirmationId: string) => Promise<void>): Promise<unknown> {
    const harness = createHarness({ ttlMs: options.ttlMs ?? 60_000 })
    await harness.start()
    const payload = await waitForConfirmation(harness.hub)
    await act(harness, payload.confirmationId)
    await harness.hub.shutdown(2000)

    const ends = (await harness.store.events(RUN_ID)).filter((event) => event.type === 'run.end')
    expect(ends).toHaveLength(1)
    return (ends[0].payload as { reason?: unknown }).reason
  }

  it('reject, cancel and expiry produce user_rejected, user_cancelled and confirmation_expired', async () => {
    const rejected = await reasonOf({}, async (harness, confirmationId) => {
      expect((await decide(harness.app, confirmationId, { decision: 'reject' })).statusCode).toBe(202)
    })
    const cancelled = await reasonOf({}, async (harness) => {
      expect((await harness.app.inject({ method: 'POST', url: `/runs/${RUN_ID}/cancel`, headers: alice })).statusCode).toBe(202)
    })
    // 什么都不做，让卡片自己到期：这是第三条路径，也是它唯一能被触发的方式。
    const expired = await reasonOf({ ttlMs: 30 }, async () => {})

    expect([rejected, cancelled, expired]).toEqual(['user_rejected', 'user_cancelled', 'confirmation_expired'])
    expect(new Set([rejected, cancelled, expired]).size).toBe(3)
  })

  /**
   * `run.end` 是视图，库里的 `runs.status` 才是权威：任务被确认级 abort 打断、却没来得及发
   * `run.end`（事件没写进去、或任务在收口前就被打断）时，收口仍要认这次中止的真相。
   *
   * 上面那条「hub 自己等到期」的用例走不到这里：那条路上 `expirePending` 会显式写
   * `stopReason`。真正只剩收口钩子这一处的，是 hub 根本没裁决过的到期（runtime 自己的 gate
   * 等到期）再叠上「任务没发 run.end」——那时唯一的记录点就是 emit 钩子里那句
   * `stopReason ??= reason`。把它删掉，这里会一路走到 `Verifying → Completed`，把一次中止说成成功。
   */
  it('an expiry the hub never decided still lands Cancelled when the task never emits run.end', async () => {
    const store = new MemoryRunStore()
    const hub = new RunHub({ store })
    await hub.start(RUN_ID, '关闭报警', { id: 'u1', name: 'alice' }, async (_input, emit) => {
      emit({
        v: 1,
        seq: 1,
        runId: RUN_ID,
        type: 'run.start',
        at: new Date().toISOString(),
        payload: { conversationId: RUN_ID, actor: { id: 'u1', name: 'alice' } },
      } as SseEnvelope)
      // 工具结果带确认级失败码：收口钩子在 `tool.end` 之后中止这次 run；之后任务直接正常结束，
      // **不发** `run.end`——终态就只能由库按中止来由收口，而不是抄某条事件。
      emit({
        v: 1,
        seq: 2,
        runId: RUN_ID,
        type: 'tool.end',
        at: new Date().toISOString(),
        payload: { toolCallId: 'call-1', toolName: 'alarm.close', ok: false, code: 'CONFIRMATION_EXPIRED', reason: 'CONFIRMATION_WAIT_EXPIRED' },
      } as SseEnvelope)
    })
    await hub.shutdown(2000)

    expect((await store.get(RUN_ID))?.status).toBe('Cancelled')
    // 事件视图里确实没有 run.end：上面那条断言不是被某条事件带对的。
    expect((await store.events(RUN_ID)).filter((event) => event.type === 'run.end')).toEqual([])
  })
})

const verdictStores: Array<[string, () => Promise<{ store: RunStore; close: () => Promise<void> }>]> = [
  ['MemoryRunStore', async () => ({ store: new MemoryRunStore(), close: async () => {} })],
  [
    'SqliteRunStore',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'lodestar-decide-once-'))
      const store = new SqliteRunStore(join(dir, 'runs.db'))
      return {
        store,
        close: async () => {
          store.close()
          await rm(dir, { recursive: true, force: true })
        },
      }
    },
  ],
]

describe.each(verdictStores)('a verdict only takes effect once (%s)', (_name, make) => {
  it('two concurrent rejects leave exactly one accepted and one already_decided, and one stored verdict', async () => {
    const { store, close } = await make()
    try {
      const harness = createHarness({ store })
      await harness.start()
      const payload = await waitForConfirmation(harness.hub)

      // 绕开 HTTP 直调 hub：端点只是转发，真正的互斥在 store 的条件写入上。
      const results = await Promise.all([
        harness.hub.decideConfirmation(RUN_ID, payload.confirmationId, 'reject', 'u1'),
        harness.hub.decideConfirmation(RUN_ID, payload.confirmationId, 'reject', 'u1'),
      ])
      // 这行打印是交付证据：报告里贴「恰一个 accepted」的原始形状。
      // eslint-disable-next-line no-console -- 判据 7 要求把并发结果打印出来存档
      console.log(`[判据7 ${_name}]`, JSON.stringify(results.map((item) => ({ outcome: item.outcome, decision: item.decision }))))

      expect(results.filter((item) => item.outcome === 'accepted')).toHaveLength(1)
      expect(results.filter((item) => item.outcome === 'already_decided')).toHaveLength(1)
      expect(results.find((item) => item.outcome === 'already_decided')?.decision).toBe('reject')

      await harness.hub.shutdown(2000)

      const readBack = await store.decideConfirmation(payload.confirmationId, 'confirm', new Date().toISOString())
      expect(readBack.applied).toBe(false)
      expect(readBack.record?.decision).toBe('reject')
      expect((await store.get(RUN_ID))?.status).toBe('Cancelled')
    } finally {
      await close()
    }
  })
})

describe('a rejected or expired card never moves the run back to Running', () => {
  const cases: Array<{ readonly name: string; readonly ttlMs: number; readonly act: (harness: Harness, confirmationId: string) => Promise<void> }> = [
    {
      name: 'reject',
      ttlMs: 60_000,
      act: async (harness, confirmationId) => {
        expect((await decide(harness.app, confirmationId, { decision: 'reject' })).statusCode).toBe(202)
      },
    },
    { name: 'expiry', ttlMs: 30, act: async () => {} },
  ]

  for (const item of cases) {
    it(`after ${item.name} the only transitions are Planning→Running→AwaitingConfirmation`, async () => {
      const store = new TransitionRecorder()
      const harness = createHarness({ store, ttlMs: item.ttlMs })
      await harness.start()
      const payload = await waitForConfirmation(harness.hub)
      await item.act(harness, payload.confirmationId)
      await harness.hub.shutdown(2000)

      // 若 `resumeAfterConfirmation` 还被调用，这里会多一条 Running（第二次进入执行态）。
      expect(store.transitions.map((transition) => transition.status)).toEqual(['Planning', 'Running', 'AwaitingConfirmation'])
      expect((await store.get(RUN_ID))?.status).toBe('Cancelled')
      // 终态只写一次：事件里也只有一个 run.end。
      expect((await store.events(RUN_ID)).filter((event) => event.type === 'run.end')).toHaveLength(1)
    })
  }
})
