import { describe, expect, it } from 'vitest'

import { createRunState, type RunState } from '../src/run/state.js'

/** 表里不列方法：函数的「复位」没有可断言的取值。 */
type Field = Exclude<keyof RunState, 'stopConfirmationTimer' | 'clearPendingConfirmation' | 'resetState' | 'resetConversation'>

interface Spec {
  /** 初始值（新建实例的取值）。 */
  initial: unknown
  /** 把它改成与初始值不同的值。 */
  set(state: RunState): void
  read(state: RunState): unknown
  /**
   * `resetState()` 之后的取值。
   *
   * 显式写出「保留」的字段也算一种声明：复位是**选择**，不是「全都清掉」——把保留项写成
   * 与初始值相同的 `undefined` 会让「本该保留的被误清」也全绿。
   */
  afterReset: unknown
}

const KEPT = Symbol('kept')

/**
 * 复位表：每个字段一行。
 *
 * 这张表的类型是 `Record<Field, Spec>`，`Field` 由 `keyof RunState` 推出——**新增一个字段，
 * 编译期就要求这里补一行**。`7604a80` 漏掉 `confirmationRemainingMs`、以及 `eventTerminal`
 * 长期没人断言，都是因为没有这样一张必须穷举的表。
 */
const TABLE: Record<Field, Spec> = {
  status: {
    initial: 'idle',
    set: (state) => {
      state.status.value = 'streaming'
    },
    read: (state) => state.status.value,
    // 它描述的是「当前这一轮处于哪个相位」，属于轮内数据：清成 `idle`。
    afterReset: 'idle',
  },
  terminal: {
    initial: undefined,
    set: (state) => {
      state.terminal.value = { authoritative: false, source: 'event', provisionalStatus: 'completed', reason: 'read-in-flight' }
    },
    read: (state) => state.terminal.value,
    afterReset: undefined,
  },
  runId: {
    initial: undefined,
    set: (state) => {
      state.runId.value = 'run-1'
    },
    read: (state) => state.runId.value,
    afterReset: undefined,
  },
  messages: {
    initial: [],
    set: (state) => {
      state.messages.value.push({ id: 'user-1', role: 'user', text: '查报警' })
    },
    read: (state) => state.messages.value,
    // **保留**：消息属于会话，不属于这一轮。每轮 `start()` 都清屏，多轮就退化成单轮——
    // 这是 `KEPT` 里唯一「不清就会让功能倒退」的一项，所以它必须在这里被显式声明成保留。
    afterReset: KEPT,
  },
  conversationId: {
    initial: undefined,
    set: (state) => {
      state.conversationId.value = 'c-1'
    },
    read: (state) => state.conversationId.value,
    // 保留：同一会话的后续几轮共用它；要换会话走 `resetConversation()`，那是另一级复位。
    afterReset: KEPT,
  },
  tools: {
    initial: [],
    set: (state) => {
      state.tools.value.push({ id: 'tool-1', name: 'alarm.query', kind: 'business.query', status: 'running' })
    },
    read: (state) => state.tools.value,
    afterReset: [],
  },
  error: {
    initial: undefined,
    set: (state) => {
      state.error.value = { code: 'STREAM_ERROR', message: '断了' }
    },
    read: (state) => state.error.value,
    afterReset: undefined,
  },
  pendingConfirmation: {
    initial: null,
    set: (state) => {
      state.pendingConfirmation.value = {
        confirmationId: 'c-1',
        stepIndex: 1,
        tool: 'alarm.close',
        riskLevel: 'R2',
        argsRedacted: {},
        summary: '关闭报警',
        expiresAt: '2026-12-06T00:02:00.000Z',
      }
    },
    read: (state) => state.pendingConfirmation.value,
    afterReset: null,
  },
  confirmationResult: {
    initial: undefined,
    set: (state) => {
      state.confirmationResult.value = { confirmationId: 'c-1', decision: 'confirm', origin: 'submitted' }
    },
    read: (state) => state.confirmationResult.value,
    afterReset: undefined,
  },
  confirmationRemainingMs: {
    initial: null,
    set: (state) => {
      state.confirmationRemainingMs.value = 42_000
    },
    read: (state) => state.confirmationRemainingMs.value,
    afterReset: null,
  },
  confirmationTimer: {
    initial: undefined,
    set: (state) => {
      state.confirmationTimer = setInterval(() => {}, 1_000)
    },
    read: (state) => state.confirmationTimer,
    // 复位顺手停表：留着一个继续写的 interval 会让下一轮带着旧数字起算。
    afterReset: undefined,
  },
  confirmationInFlight: {
    initial: undefined,
    set: (state) => {
      state.confirmationInFlight = { confirmationId: 'c-1', promise: Promise.resolve(undefined) }
    },
    read: (state) => state.confirmationInFlight,
    // 一轮的提交不可能属于下一轮：留着它会当作「同一张卡还在飞」而不再发请求。
    afterReset: undefined,
  },
  errorConfirmationId: {
    initial: undefined,
    set: (state) => {
      state.errorConfirmationId = 'c-1'
    },
    read: (state) => state.errorConfirmationId,
    afterReset: undefined,
  },
  controller: {
    initial: undefined,
    set: (state) => {
      state.controller = new AbortController()
    },
    read: (state) => state.controller,
    // 防御式清掉：现有两个调用点都在 `abortActive()` 之后，此刻它必为 `undefined`；
    // 但 `resetState()` 是公开方法，第三个调用点未必先 abort，留下的引用会指向一轮已经没人跟的 run。
    afterReset: undefined,
  },
  generation: {
    initial: 0,
    set: (state) => {
      state.generation += 1
    },
    read: (state) => state.generation,
    // **行为必需**（实测：改成复位 → 56 条红，含 `a lookup returning after the round was invalidated…`）：
    // 它是「这一代是否已作废」的唯一判据，回到 0 会让上一代的迟到回调被当成新的一代。
    afterReset: KEPT,
  },
  latestStart: {
    initial: 0,
    set: (state) => {
      state.latestStart += 1
    },
    read: (state) => state.latestStart,
    // **行为必需**（实测：改成复位 → 4 条红）：它是「第几轮」的序号，与 `generation` 正交——
    // `abortActive()` 会推进 generation，所以只有它分得出「这一轮被中止」与「用户又发了下一句」。
    afterReset: KEPT,
  },
  sawRunEnd: {
    initial: false,
    set: (state) => {
      state.sawRunEnd = true
    },
    read: (state) => state.sawRunEnd,
    afterReset: false,
  },
  eventTerminal: {
    initial: undefined,
    set: (state) => {
      state.eventTerminal = 'completed'
    },
    read: (state) => state.eventTerminal,
    // 上一轮的事件终态绝不能被下一轮当成「事件视图」：那会让仍在跑的 run 被标成已完成。
    afterReset: undefined,
  },
  streamLost: {
    initial: false,
    set: (state) => {
      state.streamLost = true
    },
    read: (state) => state.streamLost,
    afterReset: false,
  },
  reconcileInFlight: {
    initial: undefined,
    set: (state) => {
      state.reconcileInFlight = Promise.resolve()
    },
    read: (state) => state.reconcileInFlight,
    afterReset: undefined,
  },
  replayableSubmission: {
    initial: undefined,
    set: (state) => {
      state.replayableSubmission = { text: '查报警', key: 'k-1' }
    },
    read: (state) => state.replayableSubmission,
    // `start()` 在 `resetState()` 之前已把键读进局部 `replayKey`，失败分支还会写回，故这里清掉无行为差异。
    afterReset: undefined,
  },
  pendingApproval: {
    initial: null,
    set: (state) => {
      state.pendingApproval.value = { itemId: 'fc_9', tool: 'device.add', arguments: '{"id":"d1"}', expiresAtMs: 1_760_000_060_000 }
    },
    read: (state) => state.pendingApproval.value,
    // 保留：它说的是「这个会话里还有卡在等人」，属于会话；清掉会让新一轮起手就丢了审批入口。
    afterReset: KEPT,
  },
  itemsSeq: {
    initial: undefined,
    set: (state) => {
      state.itemsSeq = 7
    },
    read: (state) => state.itemsSeq,
    // 保留：增量同步的游标与 `messages` 同级；每轮清掉，下一轮就会把整段历史重新读一遍。
    afterReset: KEPT,
  },
  itemsLoaded: {
    initial: false,
    set: (state) => {
      state.itemsLoaded = true
    },
    read: (state) => state.itemsLoaded,
    // 保留：它决定「收口后要不要补同步」，与会话同寿命。
    afterReset: KEPT,
  },
}

const KEYS = Object.keys(TABLE) as Field[]

describe('createRunState', () => {
  it.each(KEYS)('%s starts at its initial value', (field) => {
    const spec = TABLE[field]
    expect(spec.read(createRunState())).toEqual(spec.initial)
  })

  it.each(KEYS)('resetState() puts %s back where the table says', (field) => {
    const spec = TABLE[field]
    const state = createRunState()
    spec.set(state)
    const before = spec.read(state)

    state.resetState()

    const after = spec.read(state)
    expect(after).toEqual(spec.afterReset === KEPT ? before : spec.afterReset)
    state.stopConfirmationTimer()
  })

  it('keeps only the two counters that must never go backwards', () => {
    const state = createRunState()
    state.generation = 3
    state.latestStart = 2

    state.resetState()

    expect(state.generation).toBe(3)
    expect(state.latestStart).toBe(2)
  })

  it('resetConversation() clears the conversation-owned fields and delegates the round ones', () => {
    const state = createRunState()
    TABLE.messages.set(state)
    TABLE.conversationId.set(state)
    TABLE.tools.set(state)
    TABLE.status.set(state)
    TABLE.error.set(state)
    TABLE.replayableSubmission.set(state)
    TABLE.pendingApproval.set(state)
    TABLE.itemsSeq.set(state)
    TABLE.itemsLoaded.set(state)

    state.resetConversation()

    expect(state.messages.value).toEqual([])
    expect(state.conversationId.value).toBeUndefined()
    // 工具卡属于某一轮的执行，切会话时一并收掉——由 `resetState()` 负责，本函数不抄第二份。
    expect(state.tools.value).toEqual([])
    // 条目投影的三样属于会话：换会话之后它们描述的是上一个会话，必须一起清。
    expect(state.pendingApproval.value).toBeNull()
    expect(state.itemsSeq).toBeUndefined()
    expect(state.itemsLoaded).toBe(false)
    expect(state.status.value).toBe('idle')
    expect(state.error.value).toBeUndefined()
    expect(state.replayableSubmission).toBeUndefined()
  })

  it('clearPendingConfirmation() drops the card and its countdown together', () => {
    const state = createRunState()
    TABLE.pendingConfirmation.set(state)
    TABLE.confirmationRemainingMs.set(state)
    TABLE.confirmationTimer.set(state)

    state.clearPendingConfirmation()

    expect(state.pendingConfirmation.value).toBeNull()
    expect(state.confirmationRemainingMs.value).toBeNull()
    expect(state.confirmationTimer).toBeUndefined()
  })
})
