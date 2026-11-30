import { normalizeContext, type Context, type ModelCost } from '@earendil-works/pi-ai'

import { createModelService } from './model.js'

function required(name: string): string {
  const value = process.env[name]
  if (!value) {
    console.error(`缺少环境变量：${name}`)
    process.exit(1)
  }
  return value
}

function optionalNumber(name: string): number | undefined {
  const raw = process.env[name]
  if (!raw) return undefined

  const value = Number(raw)
  if (!Number.isFinite(value)) {
    console.error(`环境变量 ${name} 不是数字：${raw}`)
    process.exit(1)
  }
  return value
}

function readCost(): ModelCost | undefined {
  const input = optionalNumber('MODEL_COST_INPUT')
  const output = optionalNumber('MODEL_COST_OUTPUT')
  if (input === undefined && output === undefined) return undefined

  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: optionalNumber('MODEL_COST_CACHE_READ') ?? 0,
    cacheWrite: optionalNumber('MODEL_COST_CACHE_WRITE') ?? 0,
  }
}

const reasoning = process.env.MODEL_REASONING === 'true'
const service = createModelService({
  baseUrl: required('MODEL_BASE_URL'),
  apiKey: required('MODEL_API_KEY'),
  modelId: required('MODEL_ID'),
  reasoning,
  contextWindow: optionalNumber('MODEL_CONTEXT_WINDOW'),
  maxTokens: optionalNumber('MODEL_MAX_TOKENS'),
  cost: readCost(),
})

const prompt = process.env.MODEL_PROMPT ?? '用一句话介绍你自己'
const context: Context = { messages: [{ role: 'user', content: prompt, timestamp: Date.now() }] }

console.log(`模型：${service.model.id}`)
console.log(`地址：${service.model.baseUrl}`)
console.log(`推理：${reasoning ? '开' : '关'}`)
console.log(`上下文：${service.model.contextWindow}  maxTokens: ${service.model.maxTokens}`)
console.log(`提问：${prompt}`)
console.log('---')

const stream = await service.streamFn(service.model, normalizeContext(context))
for await (const event of stream) {
  if (event.type === 'text_delta') process.stdout.write(event.delta)
}

const message = await stream.result()
console.log('')
console.log('---')
console.log(`stopReason: ${message.stopReason}`)
console.log(`usage: ${JSON.stringify(message.usage)}`)
