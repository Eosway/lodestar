import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import type { SchemaSet } from '@eosway/lodestar-runtime'

const require = createRequire(import.meta.url)

/**
 * 契约 Schema 所在目录：**源码优先，构建产物回退**。
 *
 * 反过来写（dist 优先）有一个安静的失败形态：改了 `src/schemas` 但没重建时，
 * 测试经 vitest 别名走源码，服务却读旧的 dist —— 出现「测试全绿、线上按旧契约跑」。
 * `a943e99` 那次收紧（读类 `audit` 必须显式声明）正是这种方向：陈旧 dist 会让服务继续
 * 接受 `audit: {}`，而 schema 用例全绿。
 *
 * 发布布局只带 `dist`（`src` 不在包内），所以回退顺序是 src → dist。构建产物本身是否最新
 * 应在流水线里校验（构建后 `git diff --exit-code dist/schemas`），不该由这个函数承担。
 */
export function resolveSchemaDir(): string {
  const root = dirname(require.resolve('@eosway/lodestar-spec/package.json'))
  const source = join(root, 'src', 'schemas')
  return existsSync(source) ? source : join(root, 'dist', 'schemas')
}

function read(name: string): object {
  return JSON.parse(readFileSync(join(resolveSchemaDir(), name), 'utf8')) as object
}

/** 读取 `lodestar-spec` 自带的契约 Schema。 */
export function loadSchemas(): SchemaSet {
  return {
    capset: read('capset.schema.json'),
    tool: read('tool.schema.json'),
    binding: read('binding.schema.json'),
  }
}
