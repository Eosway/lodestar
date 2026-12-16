import type { ToolCallRecorder, ToolResultRecorder } from '@eosway/lodestar-runtime'
import type { ConfirmationCard, ErrorCode, Item, ToolChartPayload } from '@eosway/lodestar-spec'

import type { RunStore } from './types.js'
import { renderSummary } from '../run/summary-template.js'

/** 只用到 `warn`：与 `RunHubLogger`/`DbLockLogger` 同形，不引 Fastify 的类型。 */
export interface ItemsRecorderLogger {
  warn(payload: unknown, message: string): void
}

export interface ItemsRecorderOptions {
  readonly store: RunStore
  readonly logger?: ItemsRecorderLogger
  /**
   * 条目**写成功后**的回调（`item.appended` 的唯一来源）。
   *
   * 为什么不在这里直接发事件：这个模块不认识 Hub，也不该认识——它只管落库。
   * 装配方把它接到 `hub.itemAppended` 上，事件流与条目流因此永远是同一个写入者触发的。
   */
  readonly onAppended?: (item: Item) => void
  /**
   * 问「这个工具的确认策略是什么」——只为摘要与卡类别。
   *
   * 为什么是查询函数而不是注册表：本模块的职责只有落库，认识 `ToolRegistry` 就会把
   * 「谁有权限被展示」这类判断拖进来。装配方从 registry 里取值，这里只负责问一次。
   */
  readonly confirmationOf?: (tool: string) => { readonly summaryTemplate?: string; readonly card?: ConfirmationCard } | undefined
}

/**
 * 把一次工具调用写成一对照条目：`function_call`（模型要了什么）与 `function_call_output`
 * （工具给了什么）。
 *
 * 三条硬约束决定了它长这样：
 *
 * 1. **同步入队、按 runId 串行**：`recordToolCall` 在工具执行前同步调用（runtime 的契约），
 *    而写库是异步的。若并发写，`function_call` 与它的 output 可能换序——重放出来的条目序
 *    就与模型当时看到的序对不上。一条 Promise 链保证同一 run 内先入先写。
 * 2. **失败不抛**：这个回调挂在工具执行的路径上。同步抛会中断那次工具调用，异步拒绝会变成
 *    无人处理的 rejection。条目是这一轮的**可读副本**，写不进去只该少一条，不该坏事。
 * 3. **独立提交的 run 不写条目**：`conversationId` 为空就没有条目流可挂，查一次记住即可
 *    （run 的 `conversationId` 一旦写定就不会改）。
 *
 * `is_error` 的来源：`recordModelVisibleText` 拿不到成败（runtime 的接口里没有这个字段），
 * 而审计事件有——`runTool` 在返回结果**之前** `await ctx.audit.write({ok})`，所以审计先到、
 * 正文后到。两条信息在这里按 `(runId, toolCallId)` 汇合。
 */
export interface ItemsRecorder {
  /** 每次工具调用一份（runId 收在闭包里，runtime 只递 `toolCallId`）。 */
  toolCall(runId: string): ToolCallRecorder
  /** 工具结果正文：只入队 `function_call_output`，`tool_invocations` 那一路另有 recorder。 */
  toolResult(runId: string): ToolResultRecorder
  /**
   * 审计写完这次调用的成败后通知在这里；未知调用记下也不错、收到即用。
   *
   * `code` 是审计事件里那个错误码（`USER_REJECTED`、工具自身的 `INTERNAL`……）。它**原样**
   * 进 `function_call_output.payload.code` 顶层：`is_error` 只能说出「失败了」，
   * 说不出「是人驳回的」还是「工具自己抛的」，而面板要区别对待这两种。
   */
  noteOutcome(runId: string, toolCallId: string, ok: boolean, code?: ErrorCode): void
  /**
   * 这一 run 里第 N 次调用（`stepIndex` 从 1 起）的 provider 调用 id。
   *
   * 这是**直接记账**而不是回推：`recordToolCall` 在每次调用执行前带着 id 进来，按到达顺序
   * 记下来即可，不必再去事件流里数第 N 条 `tool.start`（pi 并行派发时那个数不可靠）。
   * 拿不到就返回 `undefined`（独立提交、或调用还没开始）。
   */
  toolCallIdOf(runId: string, stepIndex: number): string | undefined
}

export function createItemsRecorder(options: ItemsRecorderOptions): ItemsRecorder {
  const { store, logger } = options

  /** runId → 该 run 的写入链。链尾永远是一个「已 catch 过」的 Promise，不会断。 */
  const queues = new Map<string, Promise<void>>()
  /** runId → 会话 id（`undefined` = 独立提交，不写条目）。查一次就够，run 不会改会话。 */
  const conversations = new Map<string, string | undefined>()
  /** `(runId, toolCallId)` → 成败与码；由审计侧填，由正文侧消费后删除。 */
  const outcomes = new Map<string, { readonly ok: boolean; readonly code?: ErrorCode }>()
  /** runId → 该 run 的调用 id，按到达顺序（第 N 条 = `stepIndex` N）。 */
  const callIds = new Map<string, string[]>()

  const outcomeKey = (runId: string, toolCallId: string): string => `${runId}\u0000${toolCallId}`

  function enqueue(runId: string, task: () => Promise<void>): void {
    const previous = queues.get(runId) ?? Promise.resolve()
    // 链上每一步都吞掉自己的错误：一条失败不该把这一轮后面的条目全卡死。
    const next = previous.then(task).catch((error: unknown) => {
      logger?.warn({ err: error, runId, failure: 'itemWrite' }, '工具条目写入失败：这一轮的条目流少一条')
    })
    queues.set(runId, next)
  }

  async function conversationOf(runId: string): Promise<string | undefined> {
    const cached = conversations.get(runId)
    if (cached !== undefined || conversations.has(runId)) return cached
    const run = await store.get(runId)
    const conversationId = run?.conversationId
    conversations.set(runId, conversationId)
    return conversationId
  }

  return {
    toolCall(runId: string): ToolCallRecorder {
      return {
        recordToolCall(toolCallId: string, toolName: string, argumentsJson: string): void {
          const ids = callIds.get(runId) ?? []
          ids.push(toolCallId)
          callIds.set(runId, ids)
          // 摘要与卡类别取自工具清单：模板是资产方写的，参数是模型写的，拼这一步只在内核做一次。
          // 两条都是在**入队之前**同步算好：写库是异步的，而 `argumentsJson` 之后就拿不到了。
          const policy = options.confirmationOf?.(toolName)
          const summary = policy?.summaryTemplate === undefined ? undefined : renderSummary(policy.summaryTemplate, argumentsJson)
          if (policy?.summaryTemplate !== undefined && summary === undefined) {
            // 只报「谁、为什么」，**不带参数原文**：参数可能含设备号、人名甚至凭据。
            logger?.warn(
              { tool: toolName, reason: 'template-unresolved', failure: 'summaryRender' },
              '确认卡摘要渲染不出来：模板占位符没有全部命中，条目里不写摘要'
            )
          }
          enqueue(runId, async () => {
            const conversationId = await conversationOf(runId)
            if (conversationId === undefined) return
            const item = await store.appendItemDraft({
              conversationId,
              runId,
              type: 'function_call',
              callId: toolCallId,
              // `arguments` 是 JSON 字符串**原样**（`06` §2.2）：runtime 只序列化了一次，
              // 这里不再 parse、不再 stringify，否则「与交给工具的对象同源」就不成立了。
              payload: {
                name: toolName,
                arguments: argumentsJson,
                // 两个键都只在有值时出现：`summary: undefined` 会让 `Object.hasOwn` 为真，
                // 面板就会去读一个空值并显示成空摘要——那比没有这个键更难判断。
                ...(summary === undefined ? {} : { summary }),
                ...(policy?.card === undefined ? {} : { card: policy.card }),
              },
            })
            options.onAppended?.(item)
          })
        },
      }
    },

    toolResult(runId: string): ToolResultRecorder {
      return {
        /**
         * 第 5 个参数（`projection`）留空：保结构投影落在 `tool_invocations` 那一路
         * （`store/tool-result-recorder.ts`），条目流里只放模型看到的正文与计时。
         *
         * `timing` 与 SSE `tool.end` 的 `elapsedMs`/`waitMs` 是同一份数据（runtime 传的是
         * 同一个 `details` 对象），所以面板上的耗时与条目里的耗时不会各算一份。
         */
        recordModelVisibleText(
          toolCallId: string,
          text: string,
          _bytes: number,
          truncated: boolean,
          _projection?: unknown,
          timing?: { readonly elapsedMs: number; readonly waitMs: number },
          chart?: ToolChartPayload,
          missing?: readonly string[]
        ): void {
          enqueue(runId, async () => {
            const conversationId = await conversationOf(runId)
            if (conversationId === undefined) return
            const key = outcomeKey(runId, toolCallId)
            const outcome = outcomes.get(key)
            outcomes.delete(key)
            if (outcome === undefined) {
              // 没有审计侧的成败（嵌入方没接审计时才会这样）。按成功记并留痕：
              // 少写一条 output 会让装配把整个交换整块丢掉——那比一个可能错的标志更糟。
              logger?.warn({ runId, toolCallId, failure: 'toolOutcomeMissing' }, '没等到这次工具调用的成败：条目按成功记')
            }
            const ok = outcome?.ok ?? true
            const item = await store.appendItemDraft({
              conversationId,
              runId,
              type: 'function_call_output',
              callId: toolCallId,
              // `is_error` 必须与返回给 pi 的 `isError` 一致：两者都来自 `runTool` 的 `ok`。
              payload: {
                output: text,
                is_error: ok === false,
                ...(truncated ? { truncated: true } : {}),
                // 计时恒写：面板要按它画「每个工具耗时」，缺键会让那一行没有时间可写。
                // 宿主没给计时（老嵌入方）时写 0——**不要**省略这个键，省略与「0 毫秒」在
                // 消费端是两种不同的状态（前者要回落到「未知」，后者是可显示的真实值）。
                elapsedMs: timing === undefined ? 0 : timing.elapsedMs,
                // 确认等待只在真的等过时出现：没走过确认的调用不该凭空多一个 `waitMs: 0`。
                ...(timing !== undefined && timing.waitMs > 0 ? { waitMs: timing.waitMs } : {}),
                // 图表只跟成功的结果走：失败臂没有结果可画，图是展示投影、不是错误详情。
                ...(chart === undefined || ok === false ? {} : { chart }),
                // 顶层 `code`：成功调用**不得**出现这个键（连 `code: undefined` 都不行——
                // 那会让 `Object.hasOwn` 为真，面板就会去读一个空值）。所以整条键靠展开加。
                ...(outcome?.code === undefined ? {} : { code: outcome.code }),
                // 缺参名单只跟真的缺了必填项的调用走：成功、类型错、权限拒、其它失败臂
                // runtime 都不传（不是 `[]`），空数组与未传一样不设键——与 `code` 同一规矩。
                // 原样搬，不改写、不排序：表单按 `tool.end.missing` 的同序核对。
                ...(missing === undefined || missing.length === 0 ? {} : { missing }),
              },
            })
            options.onAppended?.(item)
          })
        },
      }
    },

    noteOutcome(runId: string, toolCallId: string, ok: boolean, code?: ErrorCode): void {
      outcomes.set(outcomeKey(runId, toolCallId), code === undefined ? { ok } : { ok, code })
    },

    toolCallIdOf(runId: string, stepIndex: number): string | undefined {
      if (stepIndex < 1) return undefined
      return callIds.get(runId)?.[stepIndex - 1]
    },
  }
}
