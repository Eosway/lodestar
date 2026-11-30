import { normalizeContext, type Context } from '@earendil-works/pi-ai'

import { createModelService } from './model.js'

function required(name: string): string {
  const value = process.env[name]
  if (!value) {
    console.error(`缺少环境变量：${name}`)
    process.exit(1)
  }
  return value
}

const service = createModelService({
  baseUrl: required('MODEL_BASE_URL'),
  apiKey: required('MODEL_API_KEY'),
  modelId: required('MODEL_ID'),
})

const prompt = process.env.MODEL_PROMPT ?? '用一句话介绍你自己'
const context: Context = { messages: [{ role: 'user', content: prompt, timestamp: Date.now() }] }

console.log(`模型：${service.model.id}`)
console.log(`地址：${service.model.baseUrl}`)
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
