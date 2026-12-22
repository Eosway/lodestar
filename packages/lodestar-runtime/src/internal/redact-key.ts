/**
 * 敏感键名判定（redact 与宿主执行回执 sanitizer 共用，避免两套词表漂移）。
 *
 * 规则：先按分隔符/camelCase 切词并小写；量词整键否决；中文片段按子串；英文按词等值；
 * 相邻词对命中 api key / private key。不得把用户值或任意子串当成敏感键。
 */
const SENSITIVE_WORDS = new Set([
  'token',
  'tokens',
  'password',
  'passwd',
  'pwd',
  'pass',
  'passphrase',
  'secret',
  'secrets',
  'authorization',
  'auth',
  'cookie',
  'session',
  'apikey',
  'credential',
  'credentials',
  'privatekey',
  'ticket',
  'sign',
  'signature',
])

const SENSITIVE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['api', 'key'],
  ['private', 'key'],
]

const SENSITIVE_CHINESE_PARTS = ['密码', '口令', '密钥', '秘钥', '私钥', '凭据', '凭证', '令牌']

const QUANTIFIER_WORDS = new Set(['max', 'min', 'count', 'total', 'length', 'size', 'limit', 'usage', 'num', 'number'])

function splitKey(key: string): string[] {
  return key
    .split(/[_\-.\s]+/)
    .flatMap((segment) => segment.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase())
}

export function isSensitiveKey(key: string): boolean {
  const words = splitKey(key)
  if (words.some((word) => QUANTIFIER_WORDS.has(word))) return false
  if (SENSITIVE_CHINESE_PARTS.some((part) => key.includes(part))) return true
  if (words.some((word) => SENSITIVE_WORDS.has(word))) return true
  return words.some((word, index) => {
    const pair = SENSITIVE_PAIRS.find(([first]) => first === word)
    return pair !== undefined && words[index + 1] === pair[1]
  })
}
