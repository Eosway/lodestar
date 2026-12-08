import { describe, expect, it } from 'vitest'

import type { Binding, ToolManifest } from '@eosway/lodestar-capset'

import { MemoryAuditSink, ToolRegistry, runTool, type ConfirmationReply, type RuntimeContext, type Transport } from '../src/index.js'

import { admitWrite } from '../src/exec/write-slot.js'

const readManifest = {
  name: 'alarm.query',
  version: '1.0.0',
  title: '查询报警',
  description: '按条件查询报警。',
  domain: 'alarm',
  kind: 'business.query',
  granularity: 'C1',
  riskLevel: 'R0',
  executionPlane: 'backend',
  reversibility: 'reversible',
  permissions: ['alarm:read'],
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
  timeoutMs: 10000,
  retry: { maxAttempts: 0 },
  audit: { logInput: false },
} as unknown as ToolManifest

/** 需要确认的写工具：今天它会在闸门里停住，正是「写调用看起来串行」的来源。 */
const gatedWriteManifest = {
  ...readManifest,
  name: 'alarm.close',
  title: '关闭报警',
  kind: 'business.command',
  granularity: 'C2',
  riskLevel: 'R2',
  reversibility: 'compensatable',
  permissions: ['alarm:read', 'alarm:close'],
  idempotency: { required: true },
  confirmation: { required: true },
  audit: { logInput: true, logOutput: true },
} as unknown as ToolManifest

/** 免确认的写工具：写锁不能只靠「会停在闸门」这个副作用兜着。 */
const plainWriteManifest = {
  ...gatedWriteManifest,
  name: 'alarm.dispatch',
  title: '报警派单',
  permissions: ['alarm:read', 'alarm:dispatch'],
  confirmation: undefined,
} as unknown as ToolManifest

const readBinding: Binding = {
  tool: 'alarm.query',
  request: { type: 'http', method: 'GET', path: '/api/alert/data/list' },
}
const gatedBinding: Binding = {
  tool: 'alarm.close',
  request: { type: 'http', method: 'POST', path: '/api/alert/data/close' },
}
const plainBinding: Binding = {
  tool: 'alarm.dispatch',
  request: { type: 'http', method: 'POST', path: '/api/alert/dispatch' },
}

function buildContext(options: {
  confirmation?: RuntimeContext['confirmation']
  transport?: Transport
  audit?: RuntimeContext['audit']
  maxToolCalls?: number
  steps?: RuntimeContext['steps']
}): RuntimeContext {
  const registry = new ToolRegistry()
    .register({ manifest: readManifest, binding: readBinding })
    .register({ manifest: gatedWriteManifest, binding: gatedBinding })
    .register({ manifest: plainWriteManifest, binding: plainBinding })

  let counter = 0
  return {
    registry,
    transport: options.transport ?? {
      async request() {
        return { status: 200, data: { code: 0 } }
      },
    },
    audit: options.audit ?? new MemoryAuditSink(),
    actor: { id: 'u1', permissions: ['alarm:read', 'alarm:close', 'alarm:dispatch'] },
    task: { id: 'task-1', status: 'Running', granularity: 'C3' },
    confirmationSecret: 'write-slot-test-secret',
    steps: options.steps ?? { next: () => (counter += 1) },
    ...(options.maxToolCalls === undefined ? {} : { maxToolCalls: options.maxToolCalls }),
    ...(options.confirmation === undefined ? {} : { confirmation: options.confirmation }),
  }
}

/** 一个可以手动了结的闸门：拿到它就能确定「第一笔写还在等」。 */
function manualGate() {
  let release: (reply: ConfirmationReply) => void = () => {}
  let entered: () => void = () => {}
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })

  const gate: NonNullable<RuntimeContext['confirmation']> = {
    request() {
      entered()
      return new Promise<ConfirmationReply>((resolve) => {
        release = resolve
      })
    },
  }

  return {
    gate,
    /** 等到第一笔写真的停进闸门。 */
    waitUntilWaiting: () => started,
    finish: (reply: ConfirmationReply) => release(reply),
  }
}

describe('writes are serialized per run', () => {
  it('rejects a second write while the first one is still unsettled', async () => {
    const manual = manualGate()
    const ctx = buildContext({ confirmation: manual.gate })

    const first = runTool(ctx, { tool: 'alarm.close', args: {}, idempotencyKey: 'run:task-1:1' })
    await manual.waitUntilWaiting()

    const second = await runTool(ctx, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-1:2' })
    expect(second).toMatchObject({
      ok: false,
      code: 'PRECONDITION_FAILED',
      reason: 'WRITE_IN_FLIGHT',
      // 指向在飞那笔：谁占着写槽要能定位到具体工具与步号，只看「有冲突」没法排查。
      details: {
        holderTool: 'alarm.close',
        holderStepIndex: 1,
        hint: 'a second write cannot start until the first one settles: alarm.close at step 1 is still in flight',
      },
    })

    manual.finish({ kind: 'cancelled' })
    await expect(first).resolves.toMatchObject({ ok: false, reason: 'CONFIRMATION_CANCELLED_BY_ACTOR' })
  })

  it('frees the slot when the waiting write is cancelled', async () => {
    const manual = manualGate()
    const ctx = buildContext({ confirmation: manual.gate })

    const first = runTool(ctx, { tool: 'alarm.close', args: {}, idempotencyKey: 'run:task-1:1' })
    await manual.waitUntilWaiting()
    manual.finish({ kind: 'cancelled' })
    await expect(first).resolves.toMatchObject({ ok: false, reason: 'CONFIRMATION_CANCELLED_BY_ACTOR' })

    // 槽位在 finally 里注销：被取消的那笔不该继续挡着下一笔写。
    const next = await runTool(ctx, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-1:2' })
    expect(next).toMatchObject({ ok: true })
  })

  it('frees the slot when the call throws instead of returning a result', async () => {
    const audit = new MemoryAuditSink()
    let throwOnce = true
    const brokenAudit: RuntimeContext['audit'] = {
      async write(event) {
        if (throwOnce) {
          throwOnce = false
          throw new Error('audit sink is down')
        }
        await audit.write(event)
      },
    }
    const ctx = buildContext({ audit: brokenAudit })

    await expect(runTool(ctx, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-1:1' })).rejects.toThrow('audit sink is down')

    // 异常也必须经过 finally：这条是「写槽被永久占住」最容易发生的位置。
    const next = await runTool(ctx, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-1:2' })
    expect(next).toMatchObject({ ok: true })
  })

  it('lets reads run in parallel: only writes take the slot', async () => {
    const ctx = buildContext({
      transport: {
        async request() {
          await new Promise((resolve) => setTimeout(resolve, 5))
          return { status: 200, data: { code: 0, data: { total: 3 } } }
        },
      },
    })

    // 一次 assistant 消息发多个查询是常态（真机见过 8 个并发）：读类一个都不该被拒。
    const results = await Promise.all([
      runTool(ctx, { tool: 'alarm.query', args: {} }),
      runTool(ctx, { tool: 'alarm.query', args: {} }),
      runTool(ctx, { tool: 'alarm.query', args: {} }),
    ])
    expect(results.every((result) => result.ok)).toBe(true)
  })

  it('accepts the next write once the previous one settled', async () => {
    const ctx = buildContext({})

    const first = await runTool(ctx, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-1:1' })
    expect(first).toMatchObject({ ok: true })

    const second = await runTool(ctx, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-1:2' })
    expect(second).toMatchObject({ ok: true })
  })

  it('keeps runs independent: another run has its own slot', async () => {
    const manual = manualGate()
    const busy = buildContext({ confirmation: manual.gate })
    const other = buildContext({})

    const first = runTool(busy, { tool: 'alarm.close', args: {}, idempotencyKey: 'run:task-1:1' })
    await manual.waitUntilWaiting()

    const parallel = await runTool(other, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-2:1' })
    expect(parallel).toMatchObject({ ok: true })

    manual.finish({ kind: 'cancelled' })
    await expect(first).resolves.toMatchObject({ ok: false })
  })

  /**
   * 检查顺序本身就是行为：写槽必须在授权/组合/入参**之后**才占。
   * 反过来（先占槽再授权）会让「一笔权限被拒的写」把槽永久占住，之后的写全被拒——
   * 而只要没有这一条，六条用例全绿也看不出来。
   */
  it('does not hold the slot for a write that authorization rejects', async () => {
    // 同一个 ctx 对象上先后两笔：`{ ...ctx }` 会换一把锁，这个用例就测不到顺序了。
    // 权限只给 `alarm.dispatch`，于是 `alarm.close` 在授权处被拒（不占槽），下一笔写必须能走。
    const ctx = buildContext({})
    ;(ctx as { actor: RuntimeContext['actor'] }).actor = { id: 'u1', permissions: ['alarm:read', 'alarm:dispatch'] }

    const rejected = await runTool(ctx, { tool: 'alarm.close', args: {}, idempotencyKey: 'run:task-1:1' })
    expect(rejected).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' })

    const next = await runTool(ctx, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-1:2' })
    expect(next).toMatchObject({ ok: true })
  })

  it('does not hold the slot for a write the step budget rejects', async () => {
    // 计数器故意先报一个大步号（越过上限）再报 1：这样同一 ctx 上「上一笔被 STEP_LIMIT 拒、
    // 下一笔能继续」是可观察的。若被拒的那笔占了槽，第二笔会变成 WRITE_IN_FLIGHT。
    let step = 0
    const ctx = buildContext({
      maxToolCalls: 3,
      steps: { next: () => ((step += 1) === 1 ? 99 : 1) },
    })

    const rejected = await runTool(ctx, { tool: 'alarm.close', args: {}, idempotencyKey: 'run:task-1:1' })
    expect(rejected).toMatchObject({ ok: false, code: 'STEP_LIMIT', reason: 'TOOL_CALL_LIMIT_EXCEEDED' })

    const next = await runTool(ctx, { tool: 'alarm.dispatch', args: {}, idempotencyKey: 'run:task-1:2' })
    expect(next).toMatchObject({ ok: true })
  })

  /**
   * `release()` 的身份判断不是死代码：迟到的释放（前一笔在别人已经占槽之后才注销）不能把
   * 后来那笔的槽删掉，否则并行写检查会提前松手。直接调 `admitWrite` 才构造得出这个时序。
   */
  it('ignores a late release from a write that no longer holds the slot', () => {
    const ctx = buildContext({})

    const first = admitWrite(ctx, gatedWriteManifest, 1)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    first.release()

    const second = admitWrite(ctx, gatedWriteManifest, 2)
    expect(second.ok).toBe(true)
    if (!second.ok) return

    // 迟到的那一次释放：槽位属于第二笔，不能被第一笔的 release 删掉。
    first.release()
    const third = admitWrite(ctx, plainWriteManifest, 3)
    expect(third).toMatchObject({ ok: false, holder: { tool: 'alarm.close', stepIndex: 2 } })

    second.release()
    expect(admitWrite(ctx, plainWriteManifest, 4)).toMatchObject({ ok: true })
  })
})
