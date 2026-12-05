import { afterEach, describe, expect, it, vi } from 'vitest'

import { createModelService, type ModelConfig } from '../src/model.js'

const baseConfig: ModelConfig = {
  baseUrl: 'https://model.test/v1',
  apiKey: 'sk-test-model-key',
  modelId: 'demo-model',
}

interface CapturedRequest {
  readonly url: string
  readonly method: string
  readonly authorization: string | null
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
