import { describe, expect, it, vi } from 'vitest'

import { LodestarError, createLodestarClient, identityHeaders, type LodestarIdentity } from '../../src/index.js'

const IDENTITY: LodestarIdentity = { token: 'tok-1', id: 'u1', name: '张三', permissions: ['alarm:read', 'alarm:write'] }
const RUN_VIEW = JSON.stringify({
  id: 'run-1',
  actorId: 'u1',
  status: 'running',
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
  waitingCount: 0,
  lastEventSeq: 0,
})

interface SentRequest {
  readonly url: string
  readonly headers: Headers
}

function stubFetch(respond: (input: RequestInfo | URL, init?: RequestInit) => Response = () => new Response(RUN_VIEW, { status: 200 })) {
  const sent: SentRequest[] = []
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers) })
    return respond(input, init)
  })
  return { fetch: fetch as unknown as typeof fetch, sent }
}

describe('identityHeaders', () => {
  it('builds the three identity headers and reads the identity again before each request', async () => {
    let token = 'tok-1'
    const stub = stubFetch()
    const client = createLodestarClient({
      baseUrl: '/agent-api',
      headers: identityHeaders(() => ({ ...IDENTITY, token })),
      fetch: stub.fetch,
    })

    await client.getRun('run-1')
    token = 'tok-2'
    await client.getRun('run-1')

    // 每次请求重读：缓存一个头对象等于缓存了一次登录态。
    expect(stub.sent.map((entry) => entry.headers.get('authorization'))).toEqual(['tok-1', 'tok-2'])
    expect(stub.sent[0]?.headers.get('x-lodestar-user')).toBe('v1;id=u1;u=%E5%BC%A0%E4%B8%89')
    expect(stub.sent[0]?.headers.get('x-lodestar-permissions')).toBe('alarm:read,alarm:write')
  })

  it('accepts an async identity provider', async () => {
    const stub = stubFetch()
    const client = createLodestarClient({ baseUrl: '/agent-api', headers: identityHeaders(async () => IDENTITY), fetch: stub.fetch })

    await client.getRun('run-1')

    expect(stub.sent).toHaveLength(1)
    expect(stub.sent[0]?.headers.get('authorization')).toBe('tok-1')
  })

  it('refuses to send an anonymous request when the token is blank', async () => {
    const stub = stubFetch()
    const client = createLodestarClient({
      baseUrl: '/agent-api',
      headers: identityHeaders(() => ({ ...IDENTITY, token: '   ' })),
      fetch: stub.fetch,
    })

    // 断 code + 英文文案：文案是代码侧口径（用户可见的本地化在面板），code 才是可判别的契约。
    await expect(client.getRun('run-1')).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'the access token is missing or blank' })
    // 关键：一次 fetch 都不发。匿名请求打到后端只会换回一个 401，等于把「没登录」变成「登录过期」。
    expect(stub.sent).toHaveLength(0)
  })

  it('omits the permissions header when permissions are empty or missing', async () => {
    const stub = stubFetch()
    const withoutPermissions = createLodestarClient({
      baseUrl: '/agent-api',
      headers: identityHeaders(() => ({ token: 'tok-1', id: 'u1', name: '张三' })),
      fetch: stub.fetch,
    })
    await withoutPermissions.getRun('run-1')

    const empty = createLodestarClient({
      baseUrl: '/agent-api',
      headers: identityHeaders(() => ({ ...IDENTITY, permissions: [] })),
      fetch: stub.fetch,
    })
    await empty.getRun('run-1')

    expect(stub.sent).toHaveLength(2)
    for (const entry of stub.sent) expect(entry.headers.has('x-lodestar-permissions')).toBe(false)
  })

  it('reports an identity that never resolves to an object as unauthenticated, not as a TypeError', async () => {
    const stub = stubFetch()
    const client = createLodestarClient({
      baseUrl: '/agent-api',
      headers: identityHeaders(() => undefined as unknown as LodestarIdentity),
      fetch: stub.fetch,
    })

    const caught = await client.getRun('run-1').then(
      () => undefined,
      (error: unknown) => error as { code?: string; message?: string; name?: string }
    )
    expect(caught?.code).toBe('UNAUTHENTICATED')
    expect(caught?.message).toBe('identity() must return a LodestarIdentity object')
    expect(caught?.name).not.toBe('TypeError')
    expect(stub.sent).toHaveLength(0)
  })

  it('reports an identity missing its id or name as unauthenticated', async () => {
    const stub = stubFetch()
    const client = createLodestarClient({
      baseUrl: '/agent-api',
      headers: identityHeaders(() => ({ token: 'tok-1', id: '', name: '张三' })),
      fetch: stub.fetch,
    })

    await expect(client.getRun('run-1')).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'the identity is missing an id or a name' })
    expect(stub.sent).toHaveLength(0)
  })

  it('treats a blank name as unauthenticated, one notch stricter than the server', async () => {
    const stub = stubFetch()
    const client = createLodestarClient({
      baseUrl: '/agent-api',
      headers: identityHeaders(() => ({ token: 'tok-1', id: 'u1', name: '   ' })),
      fetch: stub.fetch,
    })

    // 服务端 `parseIdentityHeader` 只判长度不 trim，`u=' '` 那边合法；这里拼之前就拦下：
    // 发出去的服务端认不出、或者认出来也区分不了，不如在本地说清「没登录」。
    await expect(client.getRun('run-1')).rejects.toMatchObject({ code: 'UNAUTHENTICATED', message: 'the identity is missing an id or a name' })
    expect(stub.sent).toHaveLength(0)
  })

  it('is a plain HeaderProvider: usable wherever headers are accepted', () => {
    // 返回类型被 `LodestarClientOptions.headers` 钉住——这条断言让「能塞哪」在编译期就有答案。
    const provider: () => HeadersInit | Promise<HeadersInit> = identityHeaders(() => IDENTITY)
    expect(typeof provider).toBe('function')
  })
})

describe('LodestarClient identity configuration', () => {
  it('normalises the base url and refuses a blank one', async () => {
    const stub = stubFetch()
    const client = createLodestarClient({ baseUrl: ' /agent-api/ ', fetch: stub.fetch })
    await client.getRun('run-1')
    expect(stub.sent[0]?.url).toBe('/agent-api/runs/run-1')

    const caught = (() => {
      try {
        createLodestarClient({ baseUrl: '  ', fetch: stub.fetch })
        return undefined
      } catch (error) {
        return error as { code?: string; message?: string }
      }
    })()
    // 空白 baseUrl 是配置错误，不是「用相对路径」：`''` 拼出来会静默打到当前页面的源上。
    expect(caught?.code).toBe('INVALID_ARGUMENT')
    expect(caught?.message).toBe('baseUrl must not be blank')
  })

  it('notifies onUnauthorized on a 401 and still lets the caller see the body', async () => {
    let calls = 0
    const stub = stubFetch(() => new Response(JSON.stringify({ error: 'missing_credential', message: '缺少凭证' }), { status: 401 }))
    const client = createLodestarClient({
      baseUrl: '/agent-api',
      onUnauthorized: () => {
        calls += 1
      },
      fetch: stub.fetch,
    })

    const caught = await client.getRun('run-1').then(
      () => undefined,
      (error: unknown) => error as { status?: number; code?: string; details?: unknown }
    )
    expect(calls).toBe(1)
    expect(caught?.status).toBe(401)
    expect(caught?.code).toBe('missing_credential')
    expect(caught?.details).toMatchObject({ error: 'missing_credential', message: '缺少凭证' })
  })

  it('does not let a throwing onUnauthorized turn the 401 into a network error', async () => {
    let calls = 0
    const stub = stubFetch(() => new Response(JSON.stringify({ error: 'missing_credential' }), { status: 401 }))
    const client = createLodestarClient({
      baseUrl: '/agent-api',
      onUnauthorized: () => {
        calls += 1
        throw new Error('the panel router blew up')
      },
      fetch: stub.fetch,
    })

    // 通知失败不得改变这次请求的结果：仍必须是 401 + 原样正文，不能变成 NETWORK_ERROR。
    const caught = await client.getRun('run-1').then(
      () => undefined,
      (error: unknown) => error as LodestarError
    )
    expect(calls).toBe(1)
    expect(caught).toBeInstanceOf(LodestarError)
    expect(caught?.status).toBe(401)
    expect(caught?.code).toBe('missing_credential')
    expect(caught?.code).not.toBe('NETWORK_ERROR')
  })

  it('does not leave an unhandled rejection when an async onUnauthorized rejects', async () => {
    const unhandled: unknown[] = []
    const onRejection = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    try {
      const stub = stubFetch(() => new Response('{}', { status: 401 }))
      const client = createLodestarClient({
        baseUrl: '/agent-api',
        onUnauthorized: async () => {
          throw new Error('notify failed')
        },
        fetch: stub.fetch,
      })

      const caught = await client.getRun('run-1').then(
        () => undefined,
        (error: unknown) => error as { status?: number }
      )
      expect(caught?.status).toBe(401)

      // 同步 throw 由 try/catch 接住，async 回调的 reject 只能由 `.catch()` 接住——
      // 少了那一步，进程会拿到一个 unhandledRejection（生产里通常表现为一条无人处理的告警，
      // 或者在 `--unhandled-rejections=strict` 下直接终止进程）。
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  it('calls the default fetch with globalThis as its receiver, never the client instance', async () => {
    const receivers: unknown[] = []
    const original = globalThis.fetch
    // 普通函数（不是箭头）才能观察到 `this`；返回一个合法响应让请求走完。
    const spy = vi.fn(function (this: unknown) {
      receivers.push(this)
      return Promise.resolve(new Response(RUN_VIEW, { status: 200 }))
    })
    globalThis.fetch = spy as unknown as typeof fetch
    try {
      // 不传 fetch：走默认实现，这正是两份 README 示例的用法。
      const client = createLodestarClient({ baseUrl: '/agent-api' })
      await client.getRun('run-1')
    } finally {
      globalThis.fetch = original
    }

    expect(receivers).toHaveLength(1)
    // 浏览器里 `fetch` 是带 brand check 的内建方法：以 client 实例作 `this` 调用会抛
    // `TypeError: Illegal invocation`（R40 实测）。node 的 undici 不复现 brand check，
    // 所以这里断的是「调用形态」——接收者必须是 `globalThis`（等价于 `bind(globalThis)`），
    // 不能是 `this.#fetch(url, …)` 里的 client 实例。改回裸 `fetch` 引用时这条立刻红。
    expect(receivers[0]).toBe(globalThis)
  })
})
