import { describe, expect, it } from 'vitest'

import { REDACT_MAX_BYTES, SUMMARY_MAX_KEYS, redact, summarizeOutput } from '../src/index.js'

describe('redact 敏感键', () => {
  it('键名切词后命中敏感词时整值替换，不看原值类型', () => {
    const result = redact({
      token: 'sk-live-1',
      access_token: 'sk-live-2',
      password: 123456,
      x_api_key: { nested: 'deep' },
      Authorization: 'Bearer abc',
      cookie: ['a=1', 'b=2'],
      sessionId: 'sess-1',
      credential: null,
      signature: 'sig-1',
      // 不敏感的键保持原样
      alarmIds: ['A001'],
    })

    expect(result.value).toEqual({
      token: '***',
      access_token: '***',
      password: '***',
      x_api_key: '***',
      Authorization: '***',
      cookie: '***',
      sessionId: '***',
      credential: '***',
      signature: '***',
      alarmIds: ['A001'],
    })
    expect(result.truncated).toBe(false)
  })

  it('嵌套对象与数组逐元素处理', () => {
    const result = redact({
      outer: { inner: { secret: 'x', keep: 'ok' } },
      list: [{ token: 't1' }, 'plain'],
    })

    expect(result.value).toEqual({
      outer: { inner: { secret: '***', keep: 'ok' } },
      list: [{ token: '***' }, 'plain'],
    })
  })
})

describe('redact 文本打码', () => {
  it('手机号保留前 3 后 4', () => {
    expect(redact({ note: '联系 13812345678 尽快' }).value).toEqual({ note: '联系 138****5678 尽快' })
  })

  it('身份证保留前 6 后 2，大小写 x 都认', () => {
    expect(redact('11010119900307123X').value).toBe('110101********3X')
    expect(redact('110101199003071234').value).toBe('110101********34')
  })

  it('Bearer 之后的 token 整段打码，邮箱与长数字不动', () => {
    const result = redact({
      note: '用 Bearer sk-live-abcdef 调一下',
      contact: 'ops@example.com',
      deviceId: '8601234567890123',
    })

    expect(result.value).toEqual({
      note: '用 Bearer *** 调一下',
      // 邮箱与长数字故意不打码：设备编号这类纯数字长 ID 被误伤的代价更高
      contact: 'ops@example.com',
      deviceId: '8601234567890123',
    })
  })

  it('散文里的 basic/bearer 不被打码：不是凭据形状，也没有凭据语境', () => {
    const result = redact({
      plan: 'this is a basic plan',
      prose: 'bearer of good news',
      settings: 'basic settings',
      frontend: 'Basic authentication',
      // 同一段话里真有凭据时，只有凭据被打掉
      mixed: 'we use a basic plan with Basic dXNlcjpwYXNz',
    })

    expect(result.value).toEqual({
      plan: 'this is a basic plan',
      prose: 'bearer of good news',
      settings: 'basic settings',
      frontend: 'Basic authentication',
      mixed: 'we use a basic plan with Basic ***',
    })
  })

  it('短的凭据段也打码：形状或语境任一成立即可', () => {
    const result = redact({
      // 形状：base64 的 `=` 填充
      padded: 'Basic YQ==',
      // 形状：纯数字 token
      digits: 'Bearer 1234567',
      // 语境：出现在 Authorization 之后，再短也算凭据
      contextual: 'Authorization: Basic abc',
      proxy: 'proxy-authorization=Bearer abc',
    })

    expect(result.value).toEqual({
      padded: 'Basic ***',
      digits: 'Bearer ***',
      contextual: 'Authorization: Basic ***',
      proxy: 'proxy-authorization=Bearer ***',
    })
  })

  it('纯小写长串与 JSON 头语境里的短凭据同样打码', () => {
    const result = redact({
      // 十六进制 / base32 密钥是纯小写，靠「长度 ≥ 16」兜住
      hex: 'Bearer abcdefabcdefabcdef',
      base32: 'Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      // 语境判据要穿过 JSON 的两个分隔符
      json: 'headers: { authorization: "Bearer abc" }',
      quoted: '"authorization": "Bearer abc"',
      second: 'Authorization: Basic abc Bearer def',
    })

    expect(result.value).toEqual({
      hex: 'Bearer ***',
      base32: 'Bearer ***',
      json: 'headers: { authorization: "Bearer ***" }',
      quoted: '"authorization": "Bearer ***"',
      second: 'Authorization: Basic *** Bearer ***',
    })
  })

  it('Basic 之后的 base64 同样整段打码', () => {
    const result = redact({
      note: 'Authorization: Basic dXNlcjpwYXNz 之后还有正文',
      // 键名不能带 auth/credential 之类词，否则会先被键级规则整个打成 ***，测不到值级规则
      probe: 'Basic YWRtaW46c2VjcmV0',
      // 只认两种 scheme：别的 scheme 与它后面的占位不能被打成 ***（否则会丢审计信息）
      digest: 'Digest username="u"',
    })

    expect(result.value).toEqual({
      note: 'Authorization: Basic *** 之后还有正文',
      probe: 'Basic ***',
      digest: 'Digest username="u"',
    })
  })

  it('只处理字符串值，不做跨字段猜测', () => {
    // 数字不是字符串：不动（避免把普通数字误当地址/号码）
    expect(redact({ phoneNumber: 13812345678 }).value).toEqual({ phoneNumber: 13812345678 })
  })

  it('语境判据要有界：散文里的 authorization 不算，超出窗口的也不算', () => {
    const far = `Authorization: Basic abc123 ${'x'.repeat(80)} Bearer abc`
    const result = redact({
      // 提到了 authorization，但没有分隔符——不是请求头，只是散文
      model: 'the authorization model allows Bearer of good news',
      // 下面两条钉的是「分隔符判断」，**不是**词边界：这两个子串即使去掉 \b 也匹配不上，
      // 因为它们后面紧跟的是 `,`/` of`，不满足 `authorization\s*[:=]`。
      re: 'reauthorization, then Bearer abc',
      plural: 'Authorizations of users: Bearer abc',
      // 真正的词边界判据：`preauthorization:` 带分隔符，只有去掉 \b 才会被当成语境
      // （去掉后 64 字符窗口内命中，`Bearer abc` 会被打成 `***`）。
      prefixed: 'preauthorization: zzzzzzzzzz Bearer abc',
      // 真请求头之后 80 字符外的 scheme 不再算语境（形状也不成立：纯小写短串）
      far,
    })

    expect(result.value).toEqual({
      model: 'the authorization model allows Bearer of good news',
      re: 'reauthorization, then Bearer abc',
      plural: 'Authorizations of users: Bearer abc',
      // 词边界守住了：`preauthorization` 里的子串不算关键字，短小写凭据没有形状也没有语境
      prefixed: 'preauthorization: zzzzzzzzzz Bearer abc',
      // 头里那个凭据按「语境」打码；窗口外那个纯小写短串既无形状也无语境，原样留下
      far: `Authorization: Basic *** ${'x'.repeat(80)} Bearer abc`,
    })
  })
})

describe('redact 边界', () => {
  it('null / undefined / Date 原样', () => {
    const at = new Date('2026-01-01T00:00:00.000Z')
    expect(redact(null)).toEqual({ value: null, truncated: false })
    expect(redact(undefined)).toEqual({ value: undefined, truncated: false })
    expect((redact({ at }).value as { at: Date }).at).toBe(at)
  })

  it('环引用不炸，打印成占位符', () => {
    const cyclic: Record<string, unknown> = { name: 'a' }
    cyclic.self = cyclic

    expect(redact(cyclic).value).toEqual({ name: 'a', self: '[循环引用]' })
  })

  it('超过上限时截断成字符串，结尾带标记且不超预算', () => {
    const result = redact({ blob: 'x'.repeat(REDACT_MAX_BYTES * 2) })

    expect(result.truncated).toBe(true)
    expect(typeof result.value).toBe('string')
    expect((result.value as string).endsWith('…（截断）')).toBe(true)
    // 截断按 UTF-8 字节算，且把标记的字节也算进预算
    expect(Buffer.byteLength(result.value as string, 'utf8')).toBeLessThanOrEqual(REDACT_MAX_BYTES)
  })

  it('恰好在上限内的值不截断', () => {
    const payload = { blob: 'x'.repeat(1000) }
    const result = redact(payload)

    expect(result.truncated).toBe(false)
    expect(result.value).toEqual(payload)
  })
})

describe('summarizeOutput', () => {
  it('只给顶层键与字节数', () => {
    const data = { code: 0, data: { items: [{ status: 'closed' }] } }
    const summary = summarizeOutput(data)

    expect(summary.keys).toEqual(['code', 'data'])
    expect(summary.bytes).toBe(Buffer.byteLength(JSON.stringify(data), 'utf8'))
    // 值一律不保留
    expect(JSON.stringify(summary)).not.toContain('closed')
  })

  it('数组与非对象给空键列表', () => {
    expect(summarizeOutput([1, 2, 3]).keys).toEqual([])
    expect(summarizeOutput('text').keys).toEqual([])
    expect(summarizeOutput(null).keys).toEqual([])
  })

  it('键名有硬上限：宽表只留前 32 个，并明确标记被截过', () => {
    const wide = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`col${index}`, index]))
    const summary = summarizeOutput(wide)

    expect(summary.keys).toHaveLength(SUMMARY_MAX_KEYS)
    expect(summary.keys[0]).toBe('col0')
    expect(summary.keys.at(-1)).toBe('col31')
    // 只靠长度猜不出「正好 32 个」与「超过 32 个」，所以必须有这个标记。
    expect(summary.keysTruncated).toBe(true)

    const exact = summarizeOutput(Object.fromEntries(Array.from({ length: SUMMARY_MAX_KEYS }, (_, index) => [`col${index}`, index])))
    expect(exact.keys).toHaveLength(SUMMARY_MAX_KEYS)
    expect(exact.keysTruncated).toBe(false)
  })

  it('键名截断不影响 bytes：它记的是原文体积，不是留下的键名体积', () => {
    const wide = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`col${index}`, index]))
    expect(summarizeOutput(wide).bytes).toBe(Buffer.byteLength(JSON.stringify(wide), 'utf8'))
  })
})

describe('redact 键名切词', () => {
  it('业务字段里的 sign/assign 片段不误伤', () => {
    const result = redact({
      designId: 'D-1',
      assignee: 'alice',
      assignment: { id: 'AS-1' },
      signalName: 'over-temp',
      signatureless: 'plain',
    })

    expect(result.value).toEqual({
      designId: 'D-1',
      assignee: 'alice',
      assignment: { id: 'AS-1' },
      signalName: 'over-temp',
      signatureless: 'plain',
    })
  })

  it('camelCase 与分隔符切出的词照样命中', () => {
    const result = redact({
      accessToken: 't1',
      refresh_token: 't2',
      'x-api-key': 'k1',
      privateKey: 'pk-1',
      userPwd: 'p1',
      signature: 's1',
      ticket: 'T-1',
      passphrase: 'pp',
    })

    expect(result.value).toEqual({
      accessToken: '***',
      refresh_token: '***',
      'x-api-key': '***',
      privateKey: '***',
      userPwd: '***',
      signature: '***',
      ticket: '***',
      passphrase: '***',
    })
  })

  it('相邻词组合不越过词边界：apikey 命中，apix 不命中', () => {
    expect(redact({ apikey: 'k' }).value).toEqual({ apikey: '***' })
    expect(redact({ apiKeyHash: 'h' }).value).toEqual({ apiKeyHash: '***' })
    expect(redact({ apix: 'keep' }).value).toEqual({ apix: 'keep' })
    expect(redact({ private: 'keep', key: '***' }).value).toEqual({ private: 'keep', key: '***' })
  })

  it('中文键按子串命中，英文缩写不被连带', () => {
    const result = redact({
      登录密码: 'p1',
      用户口令: 'p2',
      接口密钥: 'k1',
      accessToken凭证: 'c1',
      会话令牌: 't1',
      // 英文侧仍按词等值判定：这些都不是敏感键
      secretary: 'keep',
      签名人: 'keep',
      设备编号: '8601234567890123',
    })

    expect(result.value).toEqual({
      登录密码: '***',
      用户口令: '***',
      接口密钥: '***',
      accessToken凭证: '***',
      会话令牌: '***',
      secretary: 'keep',
      签名人: 'keep',
      设备编号: '8601234567890123',
    })
  })
})

describe('量词否决：描述数量的键不是凭据', () => {
  it('数量与上限字段原样保留，数值既不是星号也不是别的脱敏符', () => {
    const result = redact({
      maxTokens: 1024,
      max_tokens: 7,
      tokenCount: 5,
      totalTokens: 12,
      tokenUsage: 3,
      maxTokenCount: 9,
      token_limit: 2048,
      requestSize: 12345,
    })

    expect(result.value).toEqual({
      maxTokens: 1024,
      max_tokens: 7,
      tokenCount: 5,
      totalTokens: 12,
      tokenUsage: 3,
      maxTokenCount: 9,
      token_limit: 2048,
      requestSize: 12345,
    })

    // 单独钉 maxTokens：只断言「不是 `***`」的话，将来换成别的脱敏符会空过。
    const kept = (result.value as { maxTokens: unknown }).maxTokens
    expect(kept).toBe(1024)
    expect(kept).not.toBe('***')
    expect(kept).not.toBe('[redacted]')
    expect(result.truncated).toBe(false)
  })

  it('业务键仍原样保留：`*Key` 不是凭据，把它盖掉等于丢排障信息', () => {
    const result = redact({
      idempotencyKey: 'run:task-1:1',
      partitionKey: 'p-1',
      cacheKey: 'c-1',
      deviceKey: 'dev-9',
      publicKey: 'pub-1',
      keyCount: 3,
    })

    expect(result.value).toEqual({
      idempotencyKey: 'run:task-1:1',
      partitionKey: 'p-1',
      cacheKey: 'c-1',
      deviceKey: 'dev-9',
      publicKey: 'pub-1',
      keyCount: 3,
    })
  })

  it('量词只否决它所在的那个键，同一对象里别的凭据照盖', () => {
    const result = redact({ maxTokens: 1024, accessToken: 't-1', sessionId: 's-1', apiKeyHash: 'h-1' })

    expect(result.value).toEqual({
      maxTokens: 1024,
      accessToken: '***',
      sessionId: '***',
      apiKeyHash: '***',
    })
  })

  it('量词按词等值比较，不做子串：`account` 不等于 `count`', () => {
    // accountToken 切出 ['account','token']，没有量词词，所以照旧打码。
    expect(redact({ accountToken: 't-1' }).value).toEqual({ accountToken: '***' })
    expect(redact({ countable: 'keep' }).value).toEqual({ countable: 'keep' })
  })

  it('该盖的一个都不丢：R4 里靠「任一词命中」的键仍全部打码', () => {
    const result = redact({
      apikey: 'k',
      privatekey: 'pk',
      sessionId: 's',
      session_id: 's',
      apiKeyHash: 'h',
      sign: 'sig',
      auth: 'a',
      'x-auth': 'a',
      credentials: 'c',
      ticket: 'T-1',
    })

    expect(result.value).toEqual({
      apikey: '***',
      privatekey: '***',
      sessionId: '***',
      session_id: '***',
      apiKeyHash: '***',
      sign: '***',
      auth: '***',
      'x-auth': '***',
      credentials: '***',
      ticket: '***',
    })
  })
})
