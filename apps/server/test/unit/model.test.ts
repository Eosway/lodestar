import { afterEach, describe, expect, it, vi } from 'vitest'

import { createModelService, type ModelConfig } from '../../src/model.js'

const baseConfig: ModelConfig = {
  baseUrl: 'https://model.test/v1',
  apiKey: 'sk-test-model-key',
  modelId: 'demo-model',
}

interface CapturedRequest {
  readonly url: string
  readonly method: string
  readonly authorization: string | null
  /** 请求体原文：思考开关的判据只能在这里看（服务端对错写法一律 200，静默忽略）。 */
  readonly body: string
}

/** 假上游：记下实际请求，回一个最小的 SSE 流（够 pi 把流建起来就行）。 */
function captureFetch(): { requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    requests.push({
      url: request.url,
      method: init?.method ?? request.method,
      authorization: request.headers.get('authorization'),
      body: await request.text(),
    })
    return new Response('data: [DONE]\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  return { requests }
}

/** 把流跑到结束：既触发真实请求，也让 pi 的解析路径跑一遍。 */
async function drain(stream: unknown): Promise<void> {
  const iterable = stream as AsyncIterable<unknown>
  for await (const _event of iterable) {
    // 事件内容不是本卡的断言对象
  }
}

const context = { messages: [{ role: 'user', content: 'ping' }] } as never

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createModelService: trailing slash normalization, asserted on the actual request URL', () => {
  it('with or without a trailing slash the upstream URL is identical and the path contains no double slash', async () => {
    const withSlash = captureFetch()
    const first = createModelService({ ...baseConfig, baseUrl: 'https://model.test/v1/' })
    await drain(first.streamFn(first.model, context, {}))

    const withoutSlash = captureFetch()
    const second = createModelService({ ...baseConfig, baseUrl: 'https://model.test/v1' })
    await drain(second.streamFn(second.model, context, {}))

    expect(withSlash.requests).toHaveLength(1)
    expect(withoutSlash.requests).toHaveLength(1)
    // 断言真实 URL：改实现（例如只 trim 掉一个斜杠、或干脆不归一）会在这里红。
    expect(withSlash.requests[0]?.url).toBe(withoutSlash.requests[0]?.url)
    const url = new URL(withSlash.requests[0]?.url ?? '')
    // pi 1.7 的 openai provider 打的是 /responses，不是 /chat/completions；这里钉的是「baseUrl 之后只接一段路径」。
    expect(url.pathname).toBe('/v1/responses')
    expect(withSlash.requests[0]?.url).not.toContain('/v1//')
  })

  it('several trailing slashes normalize too: https://model.test/v1/// resolves to the same URL as one', async () => {
    const many = captureFetch()
    const service = createModelService({ ...baseConfig, baseUrl: 'https://model.test/v1///' })
    await drain(service.streamFn(service.model, context, {}))

    expect(new URL(many.requests[0]?.url ?? '').pathname).toBe('/v1/responses')
  })
})

describe('createModelService: four default values', () => {
  it('contextWindow defaults to 128000, maxTokens to 8192, reasoning to false, and cost to all zeros', () => {
    const { model } = createModelService(baseConfig)

    expect(model.contextWindow).toBe(128000)
    expect(model.maxTokens).toBe(8192)
    expect(model.reasoning).toBe(false)
    expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  })

  it('explicit settings are not overridden: defaults are a fallback, not constants', () => {
    const { model } = createModelService({
      ...baseConfig,
      contextWindow: 32_000,
      maxTokens: 1024,
      reasoning: true,
      cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 },
    })

    expect(model.contextWindow).toBe(32_000)
    expect(model.maxTokens).toBe(1024)
    expect(model.reasoning).toBe(true)
    expect(model.cost).toEqual({ input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 })
  })
})

describe('createModelService: streamFn is callable', () => {
  it('one call to streamFn does not throw, returns an iterable stream, and really issues the request', async () => {
    const { requests } = captureFetch()
    const { model, streamFn } = createModelService(baseConfig)

    const stream = streamFn(model, context, {})
    expect(stream).toBeDefined()
    expect(typeof (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]).toBe('function')

    await expect(drain(stream)).resolves.toBeUndefined()
    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).toBe('POST')
  })
})

/**
 * 思考开关。
 *
 * 这个网关对错写法一律回 200（顶层 `enable_thinking`、`reasoning_effort` 都被静默忽略），
 * 所以判据只能看**请求体**：`chat_template_kwargs` 出现或没出现、里面的布尔是哪一档。
 */
describe('createModelService: the thinking switch, asserted on the request body', () => {
  /** 今天（没有这个开关时）发出去的两个 body，逐字钉住——判据 1、2 的「逐字节不变」就是它们。 */
  const TODAY_PLAIN =
    '{"model":"demo-model","input":[{"role":"user","content":[{"type":"input_text","text":"ping"}]}],"stream":true,"store":false,"max_output_tokens":8192}'
  const TODAY_REASONING =
    '{"model":"demo-model","input":[{"role":"user","content":[{"type":"input_text","text":"ping"}]}],"stream":true,"store":false,"max_output_tokens":8192,"reasoning":{"effort":"none"}}'

  async function bodyOf(config: ModelConfig, options: Record<string, unknown> = {}): Promise<CapturedRequest> {
    const { requests } = captureFetch()
    const service = createModelService(config)
    await drain(service.streamFn(service.model, context, options as never))
    expect(requests).toHaveLength(1)
    return requests[0] as CapturedRequest
  }

  it('判据 1: with neither new env set the model keeps today’s metadata and the body has no chat_template_kwargs', async () => {
    const service = createModelService(baseConfig)
    expect(service.model.compat).toBeUndefined()
    expect(service.model.reasoning).toBe(false)

    const request = await bodyOf(baseConfig)
    expect(request.body).toBe(TODAY_PLAIN)
    expect(request.body).not.toContain('chat_template_kwargs')
  })

  it('判据 2: MODEL_REASONING=true changes nothing either — byte for byte the body today already sends', async () => {
    // `MODEL_REASONING=true` 只把 `model.reasoning` 打开（今天就是这样），不碰 `compat`。
    expect(createModelService({ ...baseConfig, reasoning: true }).model.compat).toBeUndefined()
    const request = await bodyOf({ ...baseConfig, reasoning: true })

    // 写 `thinkingLevel` 就会把每轮从 `thinking:{type:'disabled'}` 变成 enabled；这里逐字钉住今天的 body。
    expect(request.body).toBe(TODAY_REASONING)
    expect(request.body).not.toContain('chat_template_kwargs')
  })

  it('判据 1: MODEL_REASONING=true + thinking=high on the Responses channel sends reasoning.effort=high', async () => {
    // 档位由 pi 的 Agent 以 `reasoning` 传进 streamFn；`model.reasoning` 为真时 responses adapter
    // 才会把它写成 `reasoning:{effort}`（并把 encrypted_content 要回来）。
    const request = await bodyOf({ ...baseConfig, reasoning: true }, { reasoning: 'high' })

    expect(request.url).toContain('/v1/responses')
    const body = JSON.parse(request.body) as Record<string, unknown>
    expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' })
    expect(body.include).toEqual(['reasoning.encrypted_content'])
  })

  it('判据 2: MODEL_REASONING=true with no level sends reasoning.effort=none', async () => {
    const request = await bodyOf({ ...baseConfig, reasoning: true })

    expect(request.url).toContain('/v1/responses')
    expect(JSON.parse(request.body).reasoning).toEqual({ effort: 'none' })
  })

  it('判据 4: qwen-chat-template with no thinking level sends enable_thinking:false and marks the model as reasoning', async () => {
    const config: ModelConfig = { ...baseConfig, thinkingFormat: 'qwen-chat-template' }
    const service = createModelService(config)

    expect(service.model.reasoning).toBe(true)
    expect(service.model.compat).toEqual({ thinkingFormat: 'qwen-chat-template' })

    const request = await bodyOf(config)
    expect(request.url).toContain('/chat/completions')
    // 恰为这两个键：`preserve_thinking` 是这个分支写死的常量，多一个少一个都不是这条路由。
    expect(JSON.parse(request.body).chat_template_kwargs).toEqual({ enable_thinking: false, preserve_thinking: true })
  })

  it('判据 5: the same wiring with thinking=high flips enable_thinking to true', async () => {
    const config: ModelConfig = { ...baseConfig, thinkingFormat: 'qwen-chat-template', thinking: 'high' }
    // 档位本身不改模型的元数据（`compat`/`reasoning` 只看写法）：它由 pi 的 Agent 以 `reasoning`
    // 传进 streamFn（`clampThinkingLevel` 之后），请求体里的差别全部来自那一处。
    expect(createModelService(config).model.compat).toEqual({ thinkingFormat: 'qwen-chat-template' })

    // 档位由 pi 的 Agent 以 `reasoning` 传进 streamFn（`clampThinkingLevel` 之后）。
    const request = await bodyOf(config, { reasoning: 'high' })
    expect(JSON.parse(request.body).chat_template_kwargs).toEqual({ enable_thinking: true, preserve_thinking: true })
  })

  it('the three thinking levels send the identical request on this route: enable_thinking is a boolean, not an effort', async () => {
    const levels = ['low', 'medium', 'high'] as const
    const bodies: string[] = []
    for (const level of levels) {
      const request = await bodyOf({ ...baseConfig, thinkingFormat: 'qwen-chat-template', thinking: level }, { reasoning: level })
      bodies.push(request.body)
    }
    // 三档在这里没有强弱之分——留三档是为了 `AgentState.thinkingLevel` 与将来的 effort 提供方。
    expect(new Set(bodies).size).toBe(1)
  })
})
