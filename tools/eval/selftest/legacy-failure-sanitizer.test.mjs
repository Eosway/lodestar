import assert from 'node:assert/strict'
import test from 'node:test'

import {
  FAILURE_BIGINT,
  FAILURE_CIRCULAR,
  FAILURE_DEPTH_EXHAUSTED,
  FAILURE_OBJECT_EXHAUSTED,
  FAILURE_REDACTED,
  FAILURE_UNSUPPORTED,
  isForbiddenFailureKey,
  sanitizeFailureText,
  sanitizeFailureValue,
  sanitizeFailureValueWithMeta,
} from '../legacy/v1/failure-sanitizer.mjs'

test('R6 key normalization redacts the full forbidden key matrix without traversing child values', () => {
  const canary = 'CANARY-key-matrix-7f3a'
  const keys = [
    'headers',
    'Authorization',
    'proxy-authorization',
    'Cookie',
    'Set-Cookie',
    'X-API-Key',
    'x-lodestar-user',
    'X_LODESTAR_PERMISSIONS',
    'api_key',
    'apiKey',
    'api-key',
    'token',
    'tokens',
    'accessToken',
    'access_token',
    'access-token',
    'refreshToken',
    'refresh_token',
    'idToken',
    'password',
    'passwd',
    'passcode',
    'pwd',
    'pin',
    'pinCode',
    'pin_code',
    'pincode',
    'otp',
    'secret',
    'confirmationSecret',
    'confirmation_secret',
    'client_secret',
    'clientSecret',
    'client-secret',
    'secret_key',
    'secretKey',
    'webhookSecret',
    'webhook_secret',
    'apiSecret',
    'api_secret',
    'sharedSecret',
    'authToken',
    'auth_token',
    'sessionToken',
    'bearerToken',
    'passphrase',
    'signingKey',
    'encryptionKey',
    'customSecret',
    'thirdPartyClientSecret',
    'vendorWebhookSecret',
    'fooSecretKey',
    'customAuthToken',
    'userPassphrase',
    'serviceSigningKey',
    'tenantEncryptionKey',
    'credential',
    'credentials',
    'privateKey',
    'private_key',
    'signature',
    'thinkingSignature',
    'thinking_signature',
    'reasoning',
    'reasoning_content',
    'reasoning_summary',
    'thinking',
    'redacted_thinking',
    'encrypted_content',
    'hidden_reasoning',
    'chain_of_thought',
    'privateState',
    'attempt',
    'bodyHead',
    'idempotencyKey',
    '密码',
    '口令',
    '令牌',
    '密钥',
    '私钥',
    '凭据',
    '凭证',
  ]
  for (const key of keys) {
    assert.equal(isForbiddenFailureKey(key), true, key)
    const input = { outer: { [key]: { nested: canary } }, safe: 'visible' }
    const output = sanitizeFailureValue(input)
    assert.equal(output.outer[key], FAILURE_REDACTED, key)
    assert.equal(output.safe, 'visible')
    assert.equal(JSON.stringify(output).includes(canary), false, key)
  }
  for (const key of ['safe', 'toolName', 'status', 'totalTokens', 'reasoningTokens', 'timeoutMs']) {
    assert.equal(isForbiddenFailureKey(key), false, key)
  }
})

test('R6 hidden reasoning block types are removed at any depth and top level', () => {
  const types = ['thinking', 'redacted_thinking', 'reasoning', 'reasoning_summary', 'summary_text', 'encrypted_content', 'hidden_reasoning', 'chain_of_thought']
  for (const type of types) {
    const input = { before: 1, block: { type, text: 'HIDDEN-CANARY', nested: 'HIDDEN-NESTED' }, after: 2 }
    const { value, stats } = sanitizeFailureValueWithMeta(input)
    assert.deepEqual(value, { before: 1, after: 2 }, type)
    assert.equal(stats.omitted, 1)
    assert.deepEqual(sanitizeFailureValue({ type, content: 'HIDDEN-CANARY' }), null)
    assert.deepEqual(
      sanitizeFailureValue({
        list: [
          { type, content: 'HIDDEN-CANARY' },
          { type: 'output_text', text: 'visible' },
        ],
      }),
      { list: [{ type: 'output_text', text: 'visible' }] }
    )
  }
})

test('R6 explicit secrets replace raw values (length >= 4) before patterns and longest first', () => {
  const output = sanitizeFailureText('a CANARY-explicit-long-123 b CANARY-explicit-c b abc tail', {
    secrets: ['CANARY-explicit-long-123', 'CANARY-explicit-c', 'abc', 1234, null, {}],
  })
  assert.equal(output.includes('CANARY-explicit-long-123'), false)
  assert.equal(output.includes('CANARY-explicit-c'), false)
  assert.ok(output.includes(FAILURE_REDACTED))
  assert.ok(output.includes('abc'))
  assert.ok(output.endsWith('tail'))
})

test('R6 text sanitizer covers bearer/basic, headers, assignments, Chinese keys, sk/JWT, URL, PII and entropy', () => {
  const canaries = [
    'CANARY-BEARER-TOKEN-001',
    'CANARY-BASIC-TOKEN-002',
    'dXNlcjpwYXNz',
    'CANARY-COOKIE-003',
    'CANARY-APIKEY-004',
    'CANARY-PASSWORD-005',
    'CANARY-ACCESSTOKEN-006',
    'CANARY-REFRESHTOKEN-007',
    'CANARY-OTP-008',
    'CANARY-CONFIRM-009',
    'sk-CANARY1234567890abcdef',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJDQU5BUlktSldULVNVQiJ9.CANARYSIGNATURE1234567890',
    'CANARY-URL-PASS',
    'CANARY-URL-QUERY',
    'CANARY-URL-HASH',
    'CANARY-CN-PWD',
    'CANARY-CN-KOU',
    'CANARY-CN-TOKEN',
    'CANARY-CN-KEY',
    'CANARY-CN-PRIV',
    'CANARY-CN-CRED',
    'CANARY-CN-VOUCH',
    'CANARY-QJSON',
    'CANARY-QTOKEN',
    'CANARY-CLIENTSECRET',
    'CANARY-SECRETKEY',
    'CANARY-WEBHOOKSECRET',
    'CANARY-AUTHTOKEN',
    'CANARY-PASSPHRASE',
    '13812345678',
    '11010519900101123X',
    'Ab3dEf7hIj9KlMn2Op5Qr8St1Uv4Wx7Yz0Bc3De6Fg9H',
  ]
  const text = [
    'Authorization: Bearer CANARY-BEARER-TOKEN-001',
    'Proxy-Authorization: Basic CANARY-BASIC-TOKEN-002',
    'plain Bearer CANARY-BEARER-TOKEN-001',
    'plain Basic dXNlcjpwYXNz',
    'Cookie: session=CANARY-COOKIE-003; theme=dark',
    'api_key=CANARY-APIKEY-004',
    'password=CANARY-PASSWORD-005&safe=ok',
    'accessToken: CANARY-ACCESSTOKEN-006',
    'refreshToken=CANARY-REFRESHTOKEN-007',
    'otp=CANARY-OTP-008',
    'confirmationSecret=CANARY-CONFIRM-009',
    'key sk-CANARY1234567890abcdef ok',
    'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJDQU5BUlktSldULVNVQiJ9.CANARYSIGNATURE1234567890 done',
    'https://alice:CANARY-URL-PASS@example.test/path?token=CANARY-URL-QUERY&safe=ok#access_token=CANARY-URL-HASH',
    '密码：CANARY-CN-PWD 口令=CANARY-CN-KOU 令牌: CANARY-CN-TOKEN 密钥＝CANARY-CN-KEY 私钥=CANARY-CN-PRIV 凭据：CANARY-CN-CRED 凭证=CANARY-CN-VOUCH',
    '{"password":"CANARY-QJSON","token":"CANARY-QTOKEN","note":"ok"}',
    'client_secret=CANARY-CLIENTSECRET',
    'secretKey: CANARY-SECRETKEY',
    'webhookSecret=CANARY-WEBHOOKSECRET',
    'authToken: CANARY-AUTHTOKEN',
    'passphrase=CANARY-PASSPHRASE',
    'phone=13812345678 id=11010519900101123X',
    'entropy Ab3dEf7hIj9KlMn2Op5Qr8St1Uv4Wx7Yz0Bc3De6Fg9H done',
  ].join('\n')
  const output = sanitizeFailureText(text, { maxStringLength: 10000 })
  for (const canary of canaries) assert.equal(output.includes(canary), false, canary)
  for (const placeholder of [FAILURE_REDACTED, '[REDACTED_JWT]', '[REDACTED_PHONE]', '[REDACTED_ID]']) {
    assert.ok(output.includes(placeholder), placeholder)
  }
  assert.ok(output.includes('Bearer [REDACTED]'))
  assert.ok(output.includes('Basic [REDACTED]'))
  assert.ok(output.includes('safe=ok'))
  assert.ok(output.includes('note'))
  assert.ok(output.includes('done'))
  assert.ok(output.includes('https://[REDACTED]@'))
})

test('R6 structured sanitizer handles cycles, BigInt, accessors, non-plain objects, depth, width and node budgets', () => {
  let getterCalls = 0
  class Custom {
    constructor() {
      this.secret = 'CUSTOM-CANARY'
    }
  }
  const input = { safe: true, big: 123n, list: [1, true, null] }
  Object.defineProperty(input, 'danger', {
    enumerable: true,
    get() {
      getterCalls += 1
      return 'GETTER-CANARY'
    },
  })
  input.self = input
  input.custom = new Custom()
  const { value, stats } = sanitizeFailureValueWithMeta(input)
  assert.equal(getterCalls, 0)
  assert.equal(value.safe, true)
  assert.equal(value.big, FAILURE_BIGINT)
  assert.equal(value.self, FAILURE_CIRCULAR)
  assert.equal(value.custom, FAILURE_UNSUPPORTED)
  assert.deepEqual(value.list, [1, true, null])
  assert.equal(value.danger, '[ACCESSOR_OMITTED]')
  assert.equal(JSON.stringify(value).includes('CANARY'), false)
  assert.equal(stats.omitted, 1)

  const deep = { level: { level: { level: { secret: 'DEEP-CANARY' } } } }
  const limited = sanitizeFailureValueWithMeta(deep, { maxDepth: 2 })
  assert.equal(JSON.stringify(limited.value).includes('DEEP-CANARY'), false)
  assert.ok(JSON.stringify(limited.value).includes(FAILURE_DEPTH_EXHAUSTED))
  assert.equal(limited.stats.truncated, true)

  const wideArray = sanitizeFailureValueWithMeta(
    Array.from({ length: 20 }, (_, index) => index),
    { maxArrayItems: 3 }
  )
  assert.equal(wideArray.value.length, 4)
  assert.equal(wideArray.stats.truncated, true)
  const wideObjectRaw = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`key${index}`, index]))
  const wideObject = sanitizeFailureValueWithMeta(wideObjectRaw, { maxObjectKeys: 2 })
  assert.equal(wideObject.stats.objectBudgetHit, true)
  assert.equal(wideObject.value['[TRUNCATED]'], FAILURE_OBJECT_EXHAUSTED)
  const nodeLimited = sanitizeFailureValueWithMeta({ a: { b: 1 }, c: 2 }, { maxNodes: 2 })
  assert.equal(nodeLimited.stats.budgetHit, true)
  assert.ok(JSON.stringify(nodeLimited.value).includes('[TRUNCATED_NODES]'))
})

test('R6 string length budget is enforced by code points without splitting a surrogate pair', () => {
  const input = `${'密'.repeat(20)}😀tail`
  const output = sanitizeFailureText(input, { maxStringLength: 20 })
  assert.ok(Array.from(output).length <= 20)
  assert.equal(
    Array.from(output).some((char) => char === '\uFFFD'),
    false
  )
  assert.ok(output.includes('TRUNCATED'))
})
