import type { StreamFn } from '@earendil-works/pi-agent-core'
import type { Api, Model } from '@earendil-works/pi-ai'
import { TERMINAL_STATUSES, type SseEnvelope } from '@eosway/lodestar-spec'
import { describe, expect, it, vi } from 'vitest'

import { createAgentRunner, type AgentRunnerOptions } from '../src/agent-runner.js'
import { compose } from '../src/assembly/compose.js'
import { readSettings } from '../src/assembly/settings.js'
import type { RequestIdentity } from '../src/identity.js'
import { loadHistory } from '../src/run/history-source.js'
import { RunHub, type RunTask } from '../src/run/index.js'
import { MemoryRunStore, type ConversationRecord, type RunStore, type ToolInvocationRecord } from '../src/store/index.js'

/**
 * 多轮步 3：历史注入。
 *
 * 判据只有一条脊柱：**默认关时不产生任何字节，打开时注入的文本里只有「问、步骤摘要、结论」**。
 * 所以这里不去跑真的 pi 循环，而是把 `Agent` 桩掉记下 `initialState`——
 * 注入口的承诺就是「历史只从这里进去」，看到的就是模型看到的。
 */
const captured = vi.hoisted(() => ({ initialStates: [] as Record<string, unknown>[] }))

interface FakeAgentOptions {
  readonly initialState?: Record<string, unknown>
}

vi.mock('@earendil-works/pi-agent-core', () => {
  class FakeAgent {
    constructor(options: FakeAgentOptions) {
      captured.initialStates.push(options.initialState ?? {})
    }

    subscribe(): void {}
    abort(): void {}
    async prompt(): Promise<void> {}
  }
  return { Agent: FakeAgent }
})

const { MemoryAuditSink, ToolRegistry } = await import('@eosway/lodestar-runtime')

const identity: RequestIdentity = { actor: { id: 'u1', name: 'alice', permissions: [] } }
const fakeModel = { id: 'fake-model', provider: 'fake', api: 'openai-completions' } as unknown as Model<Api>
const transport = {
  async request() {
    return { status: 200, data: {} }
  },
}
const AT = '2026-12-01T00:00:00.000Z'

function conversation(id: string): ConversationRecord {
  return { id, actorId: 'u1', createdAt: AT }
}

function buildRunner(overrides: Partial<AgentRunnerOptions> = {}): ReturnType<typeof createAgentRunner> {
  return createAgentRunner({
    registry: new ToolRegistry(),
    createTransport: () => transport,
    audit: new MemoryAuditSink(),
    task: { status: 'Running', granularity: 'C2' },
    model: fakeModel,
    streamFn: (() => undefined) as unknown as StreamFn,
    systemPrompt: '你是航标',
    ...overrides,
  })
}

/** 打开开关时 compose 传的东西：上限来自配置，读库来自 `loadHistory`。 */
function wiring(store: RunStore, maxBytes = 8192, limits = { maxTurns: 5, maxMessages: 20 }) {
  return { maxBytes, load: (conversationId: string) => loadHistory(store, conversationId, limits) }
}

interface SeedTurn {
  readonly runId: string
  readonly question: string
  readonly answer: string
  readonly invocations?: readonly ToolInvocationRecord[]
}

async function seedTurn(store: RunStore, conversationId: string, turn: SeedTurn): Promise<void> {
  await store.appendMessages(conversationId, [
    { role: 'user', content: turn.question, runId: turn.runId, createdAt: AT },
    { role: 'assistant', content: turn.answer, runId: turn.runId, createdAt: AT },
  ])
  if ((turn.invocations ?? []).length === 0) return
  // 步骤行挂在 run 上：存储层拒绝给不存在的 run 写调用记录，所以先补那一行（已终态，不占会话）。
  await store.create({
    id: turn.runId,
    taskId: turn.runId,
    ownerId: 'u1',
    ownerName: 'alice',
    status: 'Completed',
    input: turn.question,
    createdAt: AT,
    conversationId,
  })
  for (const invocation of turn.invocations ?? []) await store.appendToolInvocation(invocation)
}

function invocation(runId: string, stepIndex: number, overrides: Partial<ToolInvocationRecord> = {}): ToolInvocationRecord {
  return { id: `${runId}-${stepIndex}`, runId, stepIndex, tool: 'alarm.close', argsHash: 'sha256:0000', ok: true, elapsedMs: 12, createdAt: AT, ...overrides }
}

interface TurnResult {
  readonly events: SseEnvelope[]
  readonly initialState: Record<string, unknown>
  readonly start: Record<string, unknown>
}

/** 跑一轮并取回「交给模型的那份 initialState」与 `run.start` 载荷。 */
async function runTurn(
  runner: ReturnType<typeof createAgentRunner>,
  runId: string,
  input: string,
  runOptions?: { conversationId?: string; routes?: readonly { path: string }[] }
): Promise<TurnResult> {
  const events: SseEnvelope[] = []
  await runner(runId, identity, runOptions as never)(input, (envelope) => events.push(envelope), new AbortController().signal)

  const initialState = captured.initialStates.at(-1) ?? {}
  const start = events.find((event) => event.type === 'run.start')?.payload as Record<string, unknown>
  return { events, initialState, start }
}

/** 注入的消息：user 文本与 assistant 文本（assistant 是内容块数组，取 text 拼起来）。 */
function injectedMessages(initialState: Record<string, unknown>): { role: string; text: string }[] {
  const messages = (initialState.messages ?? []) as { role: string; content: string | { type: string; text?: string }[] }[]
  return messages.map((message) => ({
    role: message.role,
    text: typeof message.content === 'string' ? message.content : message.content.map((block) => (typeof block.text === 'string' ? block.text : '')).join(''),
  }))
}

describe('loadHistory', () => {
  it('pairs each user message with the assistant reply that follows it, oldest first', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    await seedTurn(store, 'conv-1', { runId: 'r1', question: '第一问', answer: '第一答' })
    await seedTurn(store, 'conv-1', { runId: 'r2', question: '第二问', answer: '第二答' })

    const loaded = await loadHistory(store, 'conv-1', { maxTurns: 5, maxMessages: 20 })

    expect(loaded.turns.map((turn) => turn.userText)).toEqual(['第一问', '第二问'])
    expect(loaded.turns.map((turn) => turn.terminal)).toEqual(['第一答', '第二答'])
    expect(loaded.dropped).toBe(0)
  })

  it('keeps the newest turns and reports how many it dropped, by turn count and by message count', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    for (const index of [1, 2, 3]) await seedTurn(store, 'conv-1', { runId: `r${index}`, question: `问 ${index}`, answer: `答 ${index}` })

    const byTurns = await loadHistory(store, 'conv-1', { maxTurns: 2, maxMessages: 20 })
    expect(byTurns.turns.map((turn) => turn.userText)).toEqual(['问 2', '问 3'])
    expect(byTurns.dropped).toBe(1)

    // 轮数与条数是同一个预算的两种写法：条数更紧时按条数算（`3` 条 → 只装得下 1 轮）。
    const byMessages = await loadHistory(store, 'conv-1', { maxTurns: 5, maxMessages: 3 })
    expect(byMessages.turns.map((turn) => turn.userText)).toEqual(['问 3'])
    expect(byMessages.dropped).toBe(2)
  })

  it('carries at most five steps per turn, oldest step first, as name → outcome → projection', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    await seedTurn(store, 'conv-1', {
      runId: 'r1',
      question: '问',
      answer: '答',
      invocations: [
        invocation('r1', 2, { tool: 'alarm.list', ok: false, code: 'UPSTREAM_UNAUTHORIZED', elapsedMs: 30 }),
        invocation('r1', 1, { tool: 'alarm.close', elapsedMs: 12 }),
        invocation('r1', 3),
        invocation('r1', 4),
        invocation('r1', 5),
        invocation('r1', 6, { tool: 'alarm.page' }),
      ],
    })

    const loaded = await loadHistory(store, 'conv-1', { maxTurns: 5, maxMessages: 20 })
    const steps = loaded.turns[0]?.steps ?? []

    expect(steps).toHaveLength(5)
    // 没有投影就只剩两个键：`summary`（"12ms"）已经没用了，渲染层从未读过它。
    expect(steps[0]).toEqual({ tool: 'alarm.close', outcome: 'ok' })
    // 失败带具体错误码；没有码才退回 `failed`（这里第 6 条已被上限截掉，正是截断该发生的位置）。
    expect(steps[1]).toEqual({ tool: 'alarm.list', outcome: 'UPSTREAM_UNAUTHORIZED' })
    expect(steps.map((step) => step.tool)).not.toContain('alarm.page')
  })

  it('never carries arguments: a canary in the recorded input payload stays out of the history', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    await seedTurn(store, 'conv-1', {
      runId: 'r1',
      question: '关掉 3 号',
      answer: '已关掉',
      invocations: [invocation('r1', 1, { inputPayload: { value: { alarmId: 'S3CRET-CANARY' }, truncated: false } })],
    })

    const loaded = await loadHistory(store, 'conv-1', { maxTurns: 5, maxMessages: 20 })

    // 步骤只有两个字段：多一个就说明有载荷（或正文）搭车。
    expect(Object.keys(loaded.turns[0]?.steps[0] ?? {})).toEqual(['tool', 'outcome'])
    expect(JSON.stringify(loaded)).not.toContain('S3CRET-CANARY')
  })

  it('skips a lone message instead of inventing the other half of the turn', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    await store.appendMessages('conv-1', [{ role: 'user', content: '没有答复的问', runId: 'r1', createdAt: AT }])
    await seedTurn(store, 'conv-1', { runId: 'r2', question: '完整的一问', answer: '完整的一答' })

    const loaded = await loadHistory(store, 'conv-1', { maxTurns: 5, maxMessages: 20 })

    expect(loaded.turns.map((turn) => turn.userText)).toEqual(['完整的一问'])
  })
})

describe('the thinking level only reaches initialState when it was asked for', () => {
  it('判据 3: with no thinking level the runner writes no thinkingLevel key at all', async () => {
    const turn = await runTurn(buildRunner(), 'run-1', '第一问')

    // 结构断言而不是 `toBeUndefined()`：写 `thinkingLevel: undefined` 与不写的字节不同，
    // 而 pi 的缺省是 `off`——一旦写了这个键，每轮都会被当成「明确要求不思考」。
    expect(Object.hasOwn(turn.initialState, 'thinkingLevel')).toBe(false)
  })

  it('判据 3: when the assembly asks for a level the runner passes that exact level through', async () => {
    const turn = await runTurn(buildRunner({ thinkingLevel: 'high' }), 'run-1', '第一问')

    expect(turn.initialState.thinkingLevel).toBe('high')
  })
})

describe('the history is injected only when the switch is on', () => {
  it('when the runner gets no history wiring the second turn carries no messages key at all', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    await seedTurn(store, 'conv-1', { runId: 'r1', question: '第一问', answer: '第一答' })

    const turn = await runTurn(buildRunner(), 'run-2', '第二问', { conversationId: 'conv-1' })

    // 结构断言而不是 `toBeUndefined()`：`messages: undefined` 也会让后者通过，而那已经是
    // 另一个 initialState（pi 侧「有没有这个键」决定它走不走种子消息那条路）。
    expect(Object.hasOwn(turn.initialState, 'messages')).toBe(false)
    expect(Object.hasOwn(turn.start, 'history')).toBe(false)
  })

  it('with the switch on the second turn sees the first turn as history messages', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    await seedTurn(store, 'conv-1', { runId: 'r1', question: '报警为什么这么多', answer: '因为三号机组在检修' })

    const turn = await runTurn(buildRunner({ history: wiring(store) }), 'run-2', '那怎么处理', { conversationId: 'conv-1' })
    const messages = injectedMessages(turn.initialState)

    expect(messages).toHaveLength(2)
    expect(messages[0]?.role).toBe('user')
    expect(messages[0]?.text).toContain('第 1 轮，用户说：')
    expect(messages[0]?.text).toContain('报警为什么这么多')
    expect(messages[1]?.role).toBe('assistant')
    expect(messages[1]?.text).toContain('回答是：因为三号机组在检修')
    // 轮数与丢弃数进 run.start；字节数不进（字节裁断只有 runtime 知道）。
    expect(turn.start.history).toEqual({ turns: 1, dropped: 0 })
  })

  it('a first turn with no finished history injects nothing, not an empty array', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))

    const turn = await runTurn(buildRunner({ history: wiring(store) }), 'run-1', '第一问', { conversationId: 'conv-1' })

    expect(Object.hasOwn(turn.initialState, 'messages')).toBe(false)
    expect(Object.hasOwn(turn.start, 'history')).toBe(false)
  })
})

describe('the injected text', () => {
  it('trims the oldest turns by byte budget and says how many it left out', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    const filler = '很长的历史正文'.repeat(20)
    await seedTurn(store, 'conv-1', { runId: 'r1', question: `最早的一问 ${filler}`, answer: `最早的一答 ${filler}` })
    await seedTurn(store, 'conv-1', { runId: 'r2', question: `中间一问 ${filler}`, answer: `中间一答 ${filler}` })
    await seedTurn(store, 'conv-1', { runId: 'r3', question: '最新一问', answer: '最新一答' })

    const turn = await runTurn(buildRunner({ history: wiring(store, 120) }), 'run-4', '第四问', { conversationId: 'conv-1' })
    const messages = injectedMessages(turn.initialState)

    // 只装得下最后一轮：更早的两轮被丢，且第一句先说明丢了几轮。
    expect(messages).toHaveLength(2)
    expect(messages[0]?.text.startsWith('（更早的 2 轮已省略）')).toBe(true)
    expect(messages[0]?.text).toContain('最新一问')
    expect(messages[0]?.text).not.toContain('最早的一问')
    // 轮数留痕仍是「库里读到了 3 轮」——字节裁断发生在 runtime，服务端不猜它丢了几轮。
    expect(turn.start.history).toEqual({ turns: 3, dropped: 0 })
  })

  it('summarises the steps and never leaks the tool arguments, routes or anything else', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    await seedTurn(store, 'conv-1', {
      runId: 'r1',
      question: '关掉三号机组的告警',
      answer: '已关掉',
      invocations: [invocation('r1', 1, { tool: 'alarm.close', elapsedMs: 12, inputPayload: { value: { note: 'S3CRET-CANARY' }, truncated: false } })],
    })

    const turn = await runTurn(buildRunner({ history: wiring(store) }), 'run-2', '还有别的吗', { conversationId: 'conv-1', routes: [{ path: '/a' }] })
    const assistant = injectedMessages(turn.initialState)[1]?.text ?? ''

    // 只留工具名与结局：耗时串不进文本（对下一轮没有信息量），参数与路由更不许进。
    expect(assistant).toContain('上一轮我调用了 alarm.close')
    expect(assistant).not.toContain('12ms')
    expect(assistant).not.toContain('S3CRET-CANARY')
    // routes 是每轮一次的运行期选项：上一轮选了哪些页面，与下一轮的可跳转范围无关。
    expect(assistant).not.toContain('/a')
    expect(
      injectedMessages(turn.initialState)
        .map((message) => message.text)
        .join('')
    ).not.toContain('/a')
  })
})

describe('a failed history read only costs the history', () => {
  it('the run still completes, run.start carries no history key, and the failure is logged once', async () => {
    const warn = vi.fn()
    const runner = buildRunner({
      history: {
        maxBytes: 8192,
        load: async () => {
          throw new Error('会话消息表读不了')
        },
      },
      logger: { error: vi.fn(), warn },
    })

    const turn = await runTurn(runner, 'run-1', '第一问', { conversationId: 'conv-1' })

    expect(turn.events.at(-1)?.payload).toEqual({ status: 'completed' })
    expect(Object.hasOwn(turn.initialState, 'messages')).toBe(false)
    expect(Object.hasOwn(turn.start, 'history')).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toMatchObject({ runId: 'run-1', conversationId: 'conv-1', failure: 'historyLoad' })
  })
})

describe('the switch, read through the real assembly', () => {
  const baseEnv = {
    BACKEND_BASE_URL: 'http://backend.test',
    CAPSET_DIR: '/tmp/capset',
    MODEL_BASE_URL: 'http://model.test',
    MODEL_API_KEY: 'model-key',
    MODEL_ID: 'demo-model',
    LODESTAR_SCOPE_POLICY: 'off',
  }

  /** Fastify 只认 pino 的那几个方法（`child` 是它启动时必查的一个）。 */
  const silent = (): undefined => undefined
  const quietLogger = {
    level: 'info',
    info: silent,
    warn: silent,
    error: silent,
    debug: silent,
    fatal: silent,
    trace: silent,
    child: () => quietLogger,
  } as never

  /** 最小 capset：注入判据不看工具，只看「有没有历史键」。 */
  const capset = {
    kind: 'index',
    manifest: { name: 'demo', version: '1.0.0' },
    registry: new ToolRegistry(),
    diagnostics: [],
    members: [],
    dataScopes: { endpoints: [], undeclared: [], global: [], unsourced: [] },
  } as never

  it('with LODESTAR_HISTORY_INJECTION=off the assembled runner carries no history wiring at all', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    await seedTurn(store, 'conv-1', { runId: 'r1', question: '第一问', answer: '第一答' })

    const offEnv = { ...baseEnv, LODESTAR_HISTORY_INJECTION: 'off' }
    const composed = await compose({ settings: readSettings(offEnv).settings, capset, store, logger: quietLogger as never })
    composed.reconcileLoop.stop()

    // 开关在装配层就要关住：runner 拿到注入口才会去读库，两个键都不给＝连库都不读。
    // （S5b 起注入走条目，`items` 是新的那个键；`history` 那条要到收缩步才删。）
    expect(Object.hasOwn(composed.runnerOptions, 'items')).toBe(false)
    expect(Object.hasOwn(composed.runnerOptions, 'history')).toBe(false)

    const events: SseEnvelope[] = []
    await composed.run('run-2', identity, { conversationId: 'conv-1' })('第二问', (envelope) => events.push(envelope), new AbortController().signal)

    expect(Object.hasOwn(captured.initialStates.at(-1) ?? {}, 'messages')).toBe(false)
  })

  it('with the switch on the wiring reads the conversation’s items and hands them to the agent', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    await store.appendItemDraft({ conversationId: 'conv-1', runId: null, type: 'message', role: 'user', payload: { content: '第一问' } })

    const settings = readSettings({ ...baseEnv, LODESTAR_HISTORY_INJECTION: 'on' }).settings
    const composed = await compose({ settings, capset, store, logger: quietLogger as never })
    composed.reconcileLoop.stop()

    const wiring = composed.runnerOptions.items
    expect(wiring).toBeDefined()
    const loaded = await wiring?.load('conv-1')
    expect(loaded?.items.map((item) => item.type)).toEqual(['message'])
    expect(loaded?.overflow).toBe(false)

    // 再跑一轮：这条 user 条目必须出现在交给模型的消息里（注入口只有这一个）。
    await composed.run('run-2', identity, { conversationId: 'conv-1' })('第二问', () => {}, new AbortController().signal)
    const messages = (captured.initialStates.at(-1)?.messages ?? []) as { role: string; content: unknown }[]
    expect(messages.some((message) => JSON.stringify(message.content).includes('第一问'))).toBe(true)
  })
})

/**
 * 收敛判据：等库里的终态落地。
 *
 * 这一轮的两条消息排在终态**之前**写（`#finish`：先 `#recordConversation` 再 `finalize`），
 * 所以「终态可见」确实是「历史已可见」的屏障；`run.end` 事件还要更晚——它在终态落地之后才广播。
 */
async function waitForTerminal(store: RunStore, runId: string): Promise<void> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    const run = await store.get(runId)
    // `TERMINAL_STATUSES` 是四个终态的字面量元组，`includes` 收不下整个状态联合，先收窄。
    if (run !== undefined && (TERMINAL_STATUSES as readonly string[]).includes(run.status)) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待终态超时：${runId}`)
}

/** 生产形状的 `tool.end`：驳回/到期都是「工具失败」返回，`code` 就在载荷里。 */
function toolEnd(emit: (envelope: SseEnvelope) => void, runId: string, code: string): void {
  emit({ v: 1, runId, type: 'tool.end', at: AT, payload: { toolCallId: 'call-1', toolName: 'alarm.close', ok: false, code } } as SseEnvelope)
}

describe('the sentence a failed turn leaves in history', () => {
  const cases = [
    { name: 'a rejected confirmation', code: 'CONFIRMATION_REJECTED', phrase: '用户驳回了确认', word: 'user_rejected' },
    { name: 'an expired confirmation', code: 'CONFIRMATION_EXPIRED', phrase: '确认等待超时', word: 'confirmation_expired' },
  ] as const

  for (const { name, code, phrase, word } of cases) {
    it(`${name} is recorded with its own phrase and reason word, not as a bare cancel`, async () => {
      const store = new MemoryRunStore()
      await store.createConversation(conversation('conv-1'))
      const hub = new RunHub({ store })
      const task: RunTask = async (_input, emit) => toolEnd(emit, 'run-1', code)

      await hub.start('run-1', '关掉告警', { id: 'u1', name: 'alice' }, task, { conversationId: 'conv-1' })
      await waitForTerminal(store, 'run-1')

      const said = (await store.conversationMessages('conv-1'))[1]?.content ?? ''
      // 成分断言：措辞可以改字，词与括注不能丢（句式只由 `#incompleteSentence` 产出）。
      expect(said).toContain(phrase)
      expect(said).toContain(`（${word}）`)
      expect(said).not.toContain('cancelled）')
    })
  }

  it('a user cancel is recorded as user_cancelled', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    const hub = new RunHub({ store })
    const neverEnds: RunTask = async (_input, _emit, signal) => {
      // 取消可能赶在任务真正开跑之前：先看已中止的 signal，否则监听器永远不会被触发。
      if (signal.aborted) return
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    }

    await hub.start('run-1', '关掉告警', { id: 'u1', name: 'alice' }, neverEnds, { conversationId: 'conv-1' })
    expect(await hub.cancel('run-1', 'u1')).toBe('accepted')
    await waitForTerminal(store, 'run-1')

    const said = (await store.conversationMessages('conv-1'))[1]?.content ?? ''
    expect(said).toContain('用户结束了任务')
    expect(said).toContain('（user_cancelled）')
  })

  it('an error code gets the generic phrase plus the code, never a status word', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    const hub = new RunHub({ store })
    const task: RunTask = async (_input, emit) => {
      // 失败码来自最后一次失败的调用记录：没有那一行，收口只能退回 INTERNAL。
      await store.appendToolInvocation({
        id: 'inv-1',
        runId: 'run-1',
        stepIndex: 1,
        tool: 'alarm.query',
        argsHash: 'hash-1',
        ok: false,
        code: 'UPSTREAM_UNAUTHORIZED',
        elapsedMs: 1,
        createdAt: AT,
      })
      emit({ v: 1, runId: 'run-1', type: 'error', at: AT, payload: { code: 'UPSTREAM_UNAUTHORIZED', message: '上游 401', retryable: false } } as SseEnvelope)
      emit({ v: 1, runId: 'run-1', type: 'run.end', at: AT, payload: { status: 'failed' } } as SseEnvelope)
    }

    await hub.start('run-1', '查报警', { id: 'u1', name: 'alice' }, task, { conversationId: 'conv-1' })
    await waitForTerminal(store, 'run-1')

    const said = (await store.conversationMessages('conv-1'))[1]?.content ?? ''
    // 全组唯一一处整句断言：确认「短语 + 全角括注码 + 句号」这个形状本身没走样。
    expect(said).toBe('执行出错（UPSTREAM_UNAUTHORIZED）。')
  })

  it('a cancel with no reason at all falls back to a phrase and carries no parentheses', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    const hub = new RunHub({ store })
    // 任务自己发 cancelled 就收口、hub 没参与裁决：没有来由码，也没有错误码。
    const task: RunTask = async (_input, emit) => {
      emit({ v: 1, runId: 'run-1', type: 'run.end', at: AT, payload: { status: 'cancelled', reason: 'user_cancelled' } } as SseEnvelope)
    }

    await hub.start('run-1', '关掉告警', { id: 'u1', name: 'alice' }, task, { conversationId: 'conv-1' })
    await waitForTerminal(store, 'run-1')

    const said = (await store.conversationMessages('conv-1'))[1]?.content ?? ''
    expect(said).toContain('任务被中止，本轮结束。')
    // 状态词不是码：不许出现 `（cancelled）` 这种自己造出来的括注。
    expect(said).not.toContain('（')
  })

  it('an expired status with no reason gets its own sentence, still without parentheses', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    const hub = new RunHub({ store })
    const task: RunTask = async (_input, emit) => {
      emit({ v: 1, runId: 'run-1', type: 'run.end', at: AT, payload: { status: 'expired' } } as SseEnvelope)
    }

    await hub.start('run-1', '查报警', { id: 'u1', name: 'alice' }, task, { conversationId: 'conv-1' })
    await waitForTerminal(store, 'run-1')

    const said = (await store.conversationMessages('conv-1'))[1]?.content ?? ''
    expect(said).toContain('任务已过期，本轮结束。')
    expect(said).not.toContain('（')
  })

  it('that word then reaches the next turn as the conclusion of the failed one', async () => {
    const store = new MemoryRunStore()
    await store.createConversation(conversation('conv-1'))
    const hub = new RunHub({ store })
    const task: RunTask = async (_input, emit) => toolEnd(emit, 'run-1', 'CONFIRMATION_REJECTED')

    await hub.start('run-1', '关掉告警', { id: 'u1', name: 'alice' }, task, { conversationId: 'conv-1' })
    await waitForTerminal(store, 'run-1')

    const turn = await runTurn(buildRunner({ history: wiring(store) }), 'run-2', '那换个办法', { conversationId: 'conv-1' })
    const messages = injectedMessages(turn.initialState)

    // 被中止的一轮：用户那句话进 user 消息，回答位只有中止来由（这一轮没有工具名可报）。
    expect(messages[0]?.text).toContain('关掉告警')
    expect(messages[1]?.text).toContain('回答是：')
    expect(messages[1]?.text).toContain('用户驳回了确认')
    expect(messages[1]?.text).toContain('user_rejected')
    expect(messages[1]?.text).toContain('（user_rejected）')
  })
})
