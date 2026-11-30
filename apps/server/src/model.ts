import type { StreamFn } from '@earendil-works/pi-agent-core'
import { createModels, type Api, type Model, type ModelCost } from '@earendil-works/pi-ai'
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
}

export interface ModelService {
  readonly model: Model<Api>
  readonly streamFn: StreamFn
}

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/**
 * 构造 OpenAI 兼容的模型服务。
 *
 * 部署层职责：provider、模型元数据与密钥都在这里确定；
 * 引擎只接收产出的 `StreamFn`，不关心模型从哪来。
 */
export function createModelService(config: ModelConfig): ModelService {
  const models = createModels()
  models.setProvider(openaiProvider())

  const model: Model<'openai-completions'> = {
    id: config.modelId,
    name: config.modelId,
    api: 'openai-completions',
    provider: 'openai',
    baseUrl: config.baseUrl.replace(/\/+$/, ''),
    input: ['text'],
    cost: config.cost ?? ZERO_COST,
    reasoning: config.reasoning ?? false,
    contextWindow: config.contextWindow ?? 128000,
    maxTokens: config.maxTokens ?? 8192,
  }

  const streamFn: StreamFn = (selected, context, options) => models.streamSimple(selected, context, { ...options, apiKey: config.apiKey })

  return { model, streamFn }
}
