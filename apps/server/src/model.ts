import type { StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core'
import {
  createModels,
  createProvider,
  envApiKeyAuth,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Api,
  type Model,
  type ModelCost,
} from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'

/** 模型接入配置：由部署方注入，本文件不读环境变量。 */
export interface ModelConfig {
  readonly baseUrl: string
  readonly apiKey: string
  readonly modelId: string
  /** 模型是否支持推理；为 true 时 pi 的 thinkingLevel 才会生效。 */
  readonly reasoning?: boolean
  readonly contextWindow?: number
  readonly maxTokens?: number
  /** 每百万 token 单价；缺省为 0，此时成本统计不可用。 */
  readonly cost?: ModelCost
  /** 思考档位；缺省与不写同义（pi 那边缺省 `off`）。 */
  readonly thinking?: ThinkingLevel
  /**
   * 思考开关的写法。只有 `qwen-chat-template` 会改变模型的推理协商方式；
   * 缺省（`undefined`）＝不设 `compat`、`reasoning` 照旧，与没有这个开关之前逐字节相同。
   */
  readonly thinkingFormat?: 'qwen-chat-template'
}

export interface ModelService {
  readonly model: Model<Api>
  readonly streamFn: StreamFn
}

export function projectModelSystemAndTools(messages: readonly { role: string }[]): { readonly system: string; readonly tools: readonly unknown[] } {
  return {
    system: getCurrentSystemPrompt(messages),
    tools: getCurrentTools(messages),
  }
}

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/**
 * `qwen-chat-template` 走的 provider：**必须在 chat-completions 这条通道上**。
 *
 * 内置的 `openaiProvider()` 只挂了一个 Responses API 实现（`createProvider` 里 `single` 优先），
 * 而 `compat.thinkingFormat` 只在 `openai-completions` 实现里被读取——用内置 provider 时
 * `compat` 写了也不会生效（实测请求打的是 `/responses`，body 里没有 `chat_template_kwargs`）。
 * 所以只有开了这个格式才换成按 `model.api` 分派的 provider；其余情况仍用内置的，一个字节都不变。
 */
function qwenChatTemplateProvider() {
  return createProvider({
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    auth: { apiKey: envApiKeyAuth('OpenAI API key', ['OPENAI_API_KEY']) },
    models: [],
    api: { 'openai-completions': openAICompletionsApi() },
  })
}

/**
 * 构造 OpenAI 兼容的模型服务。
 *
 * 部署层职责：provider、模型元数据与密钥都在这里确定；
 * 引擎只接收产出的 `StreamFn`，不关心模型从哪来。
 */
export function createModelService(config: ModelConfig): ModelService {
  const qwenChatTemplate = config.thinkingFormat === 'qwen-chat-template'

  const models = createModels()
  models.setProvider(qwenChatTemplate ? qwenChatTemplateProvider() : openaiProvider())

  const model: Model<'openai-completions'> = {
    id: config.modelId,
    name: config.modelId,
    api: 'openai-completions',
    provider: 'openai',
    baseUrl: config.baseUrl.replace(/\/+$/, ''),
    input: ['text'],
    cost: config.cost ?? ZERO_COST,
    // 只有 qwen 写法才无条件把模型标成「会推理」：pi 的那个分支要求 `model.reasoning`
    // 为真才写 `chat_template_kwargs`，而它写什么由 `reasoningEffort`（＝思考档位）决定。
    reasoning: qwenChatTemplate ? true : (config.reasoning ?? false),
    contextWindow: config.contextWindow ?? 128000,
    maxTokens: config.maxTokens ?? 8192,
    // `compat` 只在 qwen 写法下出现：其余部署连这个键都不该有。
    ...(qwenChatTemplate ? { compat: { thinkingFormat: 'qwen-chat-template' as const } } : {}),
  }

  const streamFn: StreamFn = (selected, context, options) => models.streamSimple(selected, context, { ...options, apiKey: config.apiKey })

  return { model, streamFn }
}
