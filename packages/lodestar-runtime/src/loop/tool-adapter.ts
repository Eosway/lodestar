import type { AgentTool } from '@earendil-works/pi-agent-core'
import { isWriteKind } from '@eosway/lodestar-spec'

import { confirmationArgsDigest } from '../confirmation.js'
import { approvalExpiresAt, approvalRequesterFor } from '../exec/approval.js'
import { runTool, type RuntimeContext } from '../exec/index.js'
import { precheckCall } from '../exec/run.js'
import type { RegisteredTool } from '../registry.js'
import type { AgentToolDetails, AgentToolFailureDetails } from '../tool-details.js'

import { clampToolResult } from './tool-result.js'
import { projectToolResult } from './tool-projection.js'

/**
 * 把失败详情带进工具错误，模型才能按字段纠正重试。
 *
 * 两种可带信息：
 * - `details.errors`：校验类失败的逐条问题（模型要按字段改）；
 * - `details.hint`：一句话的排查方向（例如「上游回的是 HTML，先查基地址」）。没有它，模型只能
 *   看到 `UPSTREAM_NOT_JSON: NON_JSON_CONTENT_TYPE` 这种码，最自然的反应是换个参数再试一次。
 */
function describeFailure(code: string, reason: string, details?: Record<string, unknown>): string {
  const hint = typeof details?.hint === 'string' && details.hint.length > 0 ? ` — ${details.hint}` : ''
  const errors = details?.errors
  if (!Array.isArray(errors) || errors.length === 0) return `${code}: ${reason}${hint}`

  return `${code}: ${reason} — ${errors.map((item) => String(item)).join('; ')}${hint}`
}

/**
 * 从 `runTool` 的失败 details 里取缺参清单。
 *
 * 只认 `details.missingArgs` 这一个键，且只做形状过滤：非数组、空数组、非字符串项一律当「没有」。
 * 不读 `details.missing`——那是授权层「缺的权限名」的键（`packages/lodestar-core/src/authorize.ts:35`），
 * 同名读过一次就出过 0.3.7 线上事故：权限被拒被当成缺参，`run.end.needsInput: true`。
 * 刻意**不**做成「从任意 details 提任意字段」的通用工具——通用化之后，读方就会开始按
 * 字段名字符串去 `details` 里摸东西，那正是本仓已经踩过的坑（改名后静默退回旧口径）。
 */
function missingOf(details: Record<string, unknown> | undefined): readonly string[] | undefined {
  const missing = details?.missingArgs
  if (!Array.isArray(missing) || missing.length === 0) return undefined

  const names = missing.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return names.length === 0 ? undefined : names
}

/**
 * 每个 ctx 的工具调用序号。
 *
 * 幂等键由循环侧合成：模型既不该也不能提供它。同一个 ctx 里第 n 次调用得到 `run:<taskId>:<n>`，
 * 既能让后端把重放认成同一次调用，也不会因为跨 run 复用而串号。
 */
const callCounters = new WeakMap<RuntimeContext, number>()

function nextIdempotencyKey(ctx: RuntimeContext): string {
  const seq = (callCounters.get(ctx) ?? 0) + 1
  callCounters.set(ctx, seq)
  return `run:${ctx.task.id}:${seq}`
}

/**
 * 交给 pi 的入参 schema：只去掉**顶层** `required`。
 *
 * 为什么必须去掉：pi 在调我们的 `execute` 之前先按同一份 schema 校验
 * （`@earendil-works/pi-agent-core/dist/agent-loop.js:498` 的 `validateToolArguments`），
 * 缺必填字段的调用会被它就地换成一条英文错误结果（同文件 `:532-537` 的
 * `createErrorToolResult(message)`）：`execute` 根本不执行，内核的 `validateInput` 看不到这次调用，
 * `missing` 到不了 `tool.end`，`function_call` / `function_call_output` 条目也一条不写。
 * 缺参提示要由内核给（带字段名、与面板同一份口径），所以必须让这次调用真的落地——
 * **执法者只有内核的 `validateInput`**。
 *
 * 只删顶层：`type` / `properties` / `enum` / `additionalProperties` 原样保留，嵌套子 schema 的
 * `required`（例如数组项的字段）一律不动——那是结构描述，不是「本次调用要凑齐哪几个键」。
 * 没有顶层 `required` 时连对象都不多造，直接把入参本身交回去。
 *
 * 影响面：模型看到的工具声明也是这份 schema（`@earendil-works/pi-ai/dist/utils/transcript.js:106`
 * 的 `toToolDeclaration` 只做一次 JSON 往返），所以「哪些字段必填」不再是提示词的一部分，
 * 缺参改由内核回 `missing` 说清——这是所有工具的模型侧变化，不只写工具。
 */
function inputSchemaForPi(schema: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(schema, 'required')) return schema

  // 浅拷贝后删键：不碰调用方传进来的那份 schema（面板出表单、装载期编译校验器都在读它）。
  const rest: Record<string, unknown> = { ...schema }
  delete rest.required
  return rest
}

/**
 * 把一个已注册工具包装成 pi 的 AgentTool。
 *
 * 适配器只做转调与上下文预算：治理全部留在 runTool，pi 侧不承载任何策略。
 */
export function toAgentTool(tool: RegisteredTool, ctx: RuntimeContext): AgentTool {
  return {
    name: tool.manifest.name,
    label: tool.manifest.title,
    description: tool.manifest.description,
    parameters: inputSchemaForPi(tool.manifest.inputSchema),
    execute: async (toolCallId, params) => {
      // 带上 pi 的调用 id：`ui.navigate` 的载荷要用它把指令挂到工具卡上，
      // 丢掉它就只能另造一个 id，前端两套键对不齐。
      const base = { tool: tool.manifest.name, args: params as Record<string, unknown>, toolCallId }
      const requester = approvalRequesterFor(tool, base, ctx)

      // 到确认处结束本轮：不记 call、不记结果、不调 runTool——这次调用压根没执行，
      // 写一条 output 会让重放出来的条目序假装它跑过。宿主在 request 里 abort，
      // 循环才会真的停（pi 没有暂停原语，工具里抛错只会变成一条 isError 结果继续跑）。
      // 返回的这条结果不会被当成真实工具结果落库，它只是让 pi 的这一步有个返回值。
      //
      // **先预检、再请求审批**：缺权限、缺必填、工具不存在、执行平面/组合不允许的写调用，
      // 注定在 runTool 里失败，不该先弹一张确认卡让用户点批准。预检不通过时这里什么都不做，
      // 落到下面的 `recordToolCall` → `runTool`：由 runTool（执法者，自己也会再判一次）
      // 给出同一个失败、写审计与 `function_call` 条目，`tool.end` 照常带 code/reason/missing。
      if (requester !== undefined && precheckCall(ctx, base).ok) {
        await requester.request({
          toolCallId,
          tool: tool.manifest.name,
          riskLevel: tool.manifest.riskLevel,
          argumentsJson: JSON.stringify(params),
          argsDigest: confirmationArgsDigest(params),
          expiresAt: approvalExpiresAt(tool, (ctx.now ?? Date.now)()),
        })
        return { content: [{ type: 'text', text: '本轮在等待审批，已结束' }], details: {}, isError: true }
      }

      // 这次调用要在工具**执行之前**交出去：`function_call` 条目必须早于它的 output 落库，
      // 否则重放出来的条目序与模型当时看到的序对不上。序列化只做一次——下面给 runTool 的
      // 仍是同一个 `params`，`argumentsJson` 与它同源，实现方原样存即可。
      ctx.toolCallRecorder?.recordToolCall(toolCallId, tool.manifest.name, JSON.stringify(params))

      const result = await runTool(ctx, {
        ...base,
        // 只给写类带键：读请求不需要标识，也不该凭空多一个出站头。
        ...(isWriteKind(tool.manifest.kind) ? { idempotencyKey: nextIdempotencyKey(ctx) } : {}),
      })

      if (!result.ok) {
        // 失败也是「工具跑完了」，不是「适配器崩了」：用 `isError: true` 的返回值交给 pi，
        // 而不是抛错。抛错会让 pi 走 `createErrorToolResult(error.message)`，只留一段文本、
        // 丢掉 `details`——`waitMs` 就从那里消失，`tool.end` 只能报 0，与「取消/超时也照实记」
        // 的承诺相反。pi 的 `AgentToolResult.isError` 就是为这条路径准备的。
        // `elapsedMs` 与成功臂同一个口径（闸门之后的「出站 + 核验」），只是失败时它通常很小或为 0：
        // 少了它，翻译层就会退回 pi 的 `durationMs`（含确认停留），同一个字段在成败两条路径上变成两个意思。
        const missing = missingOf(result.details)
        const failureDetails: AgentToolFailureDetails = {
          elapsedMs: result.elapsedMs,
          waitMs: result.waitMs,
          // 缺参清单原样透传（不做文本推导）：只认内核 details 的 `missingArgs`（入参校验失败独有），
          // 写进 pi 结果的 `details.missingArgs`，由翻译层再映射成 `tool.end.missing`。
          ...(missing === undefined ? {} : { missingArgs: missing }),
        }
        // 模型看到的正文只算一次：落库与返回值共用同一个字符串，才谈得上「同源」。
        // 失败结果没走 clamp，截断标记恒为 false；投影只有 action（没有结果可抽实体）。
        const text = describeFailure(result.code, result.reason, result.details)
        ctx.toolResultRecorder?.recordModelVisibleText(
          toolCallId,
          text,
          Buffer.byteLength(text, 'utf8'),
          false,
          projectToolResult(undefined, tool.manifest.kind),
          // 计时与 `tool.end` 读的是同一个对象：落库的耗时和事件里的耗时不会各算一份。
          failureDetails,
          // 失败臂没有图表投影（成功臂才带 `chart`），第 7 参显式留空，第 8 参才是缺参清单。
          undefined,
          // 第 8 参：缺参清单（与 `tool.end.missing` 同源，同一个 `missing` 对象）。
          // 不是缺参的失败这里是 `undefined`——不是 `[]`：空数组会被读成「查过了，没缺」。
          missing
        )
        return {
          content: [{ type: 'text' as const, text }],
          details: failureDetails,
          isError: true,
        }
      }

      const clamped = clampToolResult(result.data)
      // 成功臂的正文就是这个值序列化后的结果：不要为了落库再 stringify 一次，两条路径会分叉。
      const text = JSON.stringify(clamped.value)

      // `waitMs` 只有跑过确认闸门的调用才非 0：翻译层据此在 `tool.end` 里说明「其中多少时间在等人」。
      // `chart` 是有界投影（≤200 点），原样放行：翻译层直接装进事件，不做二次处理。
      // 形状声明在 `tool-details.ts`，读方（`stream/translate.ts`）引同一份：这里改名就编译报错。
      // 计时只造一份：`details` 里给 pi，同一个对象也给 recorder，落库值与事件值不可能分叉。
      const timing = { elapsedMs: result.elapsedMs, waitMs: result.waitMs }
      const details: AgentToolDetails = {
        auditId: result.auditId,
        ...timing,
        truncated: clamped.truncated,
        ...(result.chart === undefined ? {} : { chart: result.chart }),
      }

      // `truncated` 直接取 clamp 的判定：这里再按字节数判一次，多字节正文会被二次切短。
      // 投影取 clamp **之前**的结构：裁剪会把 `data.list` 挪成 `items`，模型看到的条数也该照实说。
      ctx.toolResultRecorder?.recordModelVisibleText(
        toolCallId,
        text,
        Buffer.byteLength(text, 'utf8'),
        clamped.truncated,
        projectToolResult(result.data, tool.manifest.kind),
        // 就是上面 `details` 里的那一份计时（同一个对象），`tool.end` 读的也是它。
        timing,
        // 同一张图：面板从条目重放要画它，事件流那份只是实时用。
        details.chart
      )

      return {
        content: [{ type: 'text', text }],
        details,
      }
    },
  }
}
